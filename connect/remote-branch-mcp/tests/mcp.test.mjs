import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  REMOTE_BRANCH_PROTOCOL_VERSION,
  REMOTE_BRANCH_TOOL_NAMES,
  RemoteBranchClient,
  RemoteRpcError,
  loadMcpConfig,
  readPrivateTokenFile,
  startMcpServer,
  verifySecret,
  workIdFor,
} from '../dist/index.js';
import { parseCliArgs } from '../bin/remote-branch-mcp.mjs';

const BIN_PATH = fileURLToPath(new URL('../bin/remote-branch-mcp.mjs', import.meta.url));
const VALID_TOKEN = 'test-runner-secret-token-0123456789abcdef';

/**
 * Lightweight self-contained fake B-side Remote Runner HTTP server.
 * Supports all 10 protocol v1 ops, real long-polling with abort notifications,
 * pending interactions, steering receipts, resume revisions, and chunked artifacts.
 */
function createFakeRunner({
  runnerId = 'dev-mac',
  token = VALID_TOKEN,
  executors = ['codex-cli', 'antigravity-cli'],
  workspaces = ['my-repo', 'docs-repo'],
  maxConcurrent = 4,
} = {}) {
  const works = new Map();
  const waiters = new Map(); // work_id -> Set<() => void>
  const abortedPolls = [];
  const recordedOps = [];

  const notifyWork = (workId) => {
    const set = waiters.get(workId);
    if (!set) return;
    for (const fn of [...set]) fn();
  };

  const addEvent = (work, type, payload = {}) => {
    work.latestSeq += 1;
    work.events.push({
      seq: work.latestSeq,
      work_id: work.work_id,
      parent_revision: work.parent_revision,
      type,
      payload,
      created_at: Date.now(),
    });
    notifyWork(work.work_id);
  };

  const waitForUpdate = (workId, waitMs, signal) =>
    new Promise((resolve) => {
      if (signal?.aborted) {
        abortedPolls.push(workId);
        resolve();
        return;
      }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const set = waiters.get(workId);
        if (set) {
          set.delete(finish);
          if (set.size === 0) waiters.delete(workId);
        }
        resolve();
      };
      const onAbort = () => {
        abortedPolls.push(workId);
        finish();
      };
      let set = waiters.get(workId);
      if (!set) {
        set = new Set();
        waiters.set(workId, set);
      }
      set.add(finish);
      const timer = setTimeout(finish, waitMs);
      timer.unref();
      signal?.addEventListener('abort', onAbort, { once: true });
    });

  const sendJson = (res, status, body) => {
    const buf = Buffer.from(JSON.stringify(body), 'utf8');
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(buf.length),
    });
    res.end(buf);
  };

  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      sendJson(res, 200, { ok: true, runner_id: runnerId, version: REMOTE_BRANCH_PROTOCOL_VERSION });
      return;
    }
    if (req.method !== 'POST' || req.url !== '/rpc') {
      sendJson(res, 404, { ok: false, error_code: 'not_found', error: 'Not found' });
      return;
    }

    const reqAbort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) reqAbort.abort();
    });

    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      sendJson(res, 400, { ok: false, error_code: 'invalid_json', error: 'Invalid JSON' });
      return;
    }

    if (!verifySecret(body.token, token)) {
      sendJson(res, 401, { ok: false, error_code: 'auth_failed', error: 'Authentication failed.' });
      return;
    }

    const op = String(body.op || '');
    recordedOps.push({ op, body });

    if (body.version !== REMOTE_BRANCH_PROTOCOL_VERSION) {
      sendJson(res, 400, { ok: false, error_code: 'protocol_version_mismatch', error: 'Version mismatch' });
      return;
    }

    if (op === 'remote_handshake') {
      sendJson(res, 200, {
        ok: true,
        data: {
          version: REMOTE_BRANCH_PROTOCOL_VERSION,
          kind: 'runner',
          no_main: true,
          runner_id: runnerId,
          description: `Fake runner ${runnerId}`,
          capabilities: {
            signed_requests: false,
            tls: false,
            long_poll: true,
            artifacts: true,
            steer: true,
            resume: true,
            delivery_ack: true,
          },
          executors,
          workspaces,
          max_concurrent: maxConcurrent,
        },
      });
      return;
    }

    if (op === 'remote_submit') {
      const existing = works.get(body.work_id);
      if (existing) {
        sendJson(res, 200, {
          ok: true,
          data: {
            accepted: true,
            deduped: true,
            work_id: existing.work_id,
            status: existing.status,
            workspace: existing.workspace,
            latest_seq: existing.latestSeq,
            pending_interactions: existing.pendingInteractions,
          },
        });
        return;
      }
      const work = {
        work_id: body.work_id,
        parent_instance_id: body.parent_instance_id,
        parent_task_id: body.parent_task_id,
        parent_revision: body.parent_revision,
        executor: body.executor,
        title: body.title,
        instruction: body.instruction,
        workspace: body.native_options?.workspace || '20261213/defaultwork',
        status: 'running',
        session_id: `sess-${body.work_id.slice(-8)}`,
        resumable: true,
        latestSeq: 0,
        events: [],
        pendingInteractions: [],
        deliveries: new Map(),
        artifacts: new Map(),
        result_text: null,
        error: null,
      };
      works.set(work.work_id, work);
      addEvent(work, 'started', { message: 'Work started' });

      // Scripted behaviors based on instruction keywords for deterministic tests.
      if (body.instruction.includes('[FAST_COMPLETE]')) {
        setTimeout(() => {
          if (work.status !== 'running') return;
          const reportBuf = Buffer.from('# Final Report\nAll checks passed.\n', 'utf8');
          const sha = createHash('sha256').update(reportBuf).digest('hex');
          work.artifacts.set('art-report', {
            artifact_id: 'art-report',
            name: 'report.md',
            format: 'markdown',
            size: reportBuf.length,
            sha256: sha,
            data: reportBuf,
          });
          work.status = 'completed';
          work.result_text = 'Fast task completed cleanly.';
          addEvent(work, 'completed', { message: work.result_text });
        }, 40).unref();
      } else if (body.instruction.includes('[NEEDS_APPROVAL]')) {
        setTimeout(() => {
          if (work.status !== 'running') return;
          work.pendingInteractions.push({
            interaction_id: 'int-approve-1',
            work_id: work.work_id,
            parent_revision: work.parent_revision,
            kind: 'approval',
            summary: 'Run npm test in my-repo?',
            choices: [
              { id: 'approve', label: 'Approve' },
              { id: 'deny', label: 'Deny' },
            ],
          });
          addEvent(work, 'interaction_requested', { interaction_id: 'int-approve-1' });
        }, 30).unref();
      } else if (body.instruction.includes('[PROGRESS_THEN_DONE]')) {
        setTimeout(() => {
          if (work.status === 'running') addEvent(work, 'progress', { message: 'Step 1 running' });
        }, 30).unref();
        setTimeout(() => {
          if (work.status !== 'running') return;
          work.status = 'completed';
          work.result_text = 'Multi-step work finished.';
          addEvent(work, 'completed', { message: work.result_text });
        }, 90).unref();
      }

      sendJson(res, 200, {
        ok: true,
        data: {
          accepted: true,
          deduped: false,
          work_id: work.work_id,
          status: work.status,
          workspace: work.workspace,
          latest_seq: work.latestSeq,
          pending_interactions: work.pendingInteractions,
        },
      });
      return;
    }

    if (op === 'remote_poll_events') {
      const work = works.get(body.work_id);
      if (!work) {
        sendJson(res, 404, { ok: false, error_code: 'work_not_found', error: 'Work not found' });
        return;
      }
      const afterSeq = Math.max(0, Number(body.after_seq) || 0);
      const limit = Math.max(1, Math.min(200, Number(body.limit) || 50));
      const waitMs = Math.max(0, Math.min(20_000, Number(body.wait_ms) || 0));

      let events = work.events.filter((e) => e.seq > afterSeq).slice(0, limit);
      if (events.length === 0 && waitMs > 0 && work.status === 'running') {
        await waitForUpdate(work.work_id, waitMs, reqAbort.signal);
        if (reqAbort.signal.aborted) {
          if (!res.writableEnded) res.end();
          return;
        }
        events = work.events.filter((e) => e.seq > afterSeq).slice(0, limit);
      }

      sendJson(res, 200, {
        ok: true,
        data: {
          work_id: work.work_id,
          status: work.status,
          events,
          latest_seq: work.latestSeq,
          pending_interactions: work.pendingInteractions,
        },
      });
      return;
    }

    if (op === 'remote_get_work_state') {
      const work = works.get(body.work_id);
      if (!work) {
        sendJson(res, 200, {
          ok: true,
          data: {
            work_id: body.work_id,
            status: 'missing',
            latest_seq: 0,
            active_children: 0,
            pending_interactions: [],
            artifacts: [],
            result_text: null,
            error: null,
          },
        });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        data: {
          work_id: work.work_id,
          status: work.status,
          executor: work.executor,
          workspace: work.workspace,
          parent_revision: work.parent_revision,
          session_id: work.session_id,
          resumable: work.resumable,
          latest_seq: work.latestSeq,
          active_children: work.status === 'running' ? 1 : 0,
          pending_interactions: work.pendingInteractions,
          artifacts: [...work.artifacts.values()].map(({ data: _d, corruptSha: _c, ...meta }) => meta),
          result_text: work.result_text,
          error: work.error,
        },
      });
      return;
    }

    if (op === 'remote_reply_question') {
      const work = works.get(body.work_id);
      if (!work) {
        sendJson(res, 409, { ok: false, error_code: 'question_stale', error: 'Work not found' });
        return;
      }
      const idx = work.pendingInteractions.findIndex((item) => item.interaction_id === body.interaction_id);
      if (idx < 0) {
        sendJson(res, 409, { ok: false, error_code: 'question_stale', error: 'Interaction stale' });
        return;
      }
      const interaction = work.pendingInteractions[idx];
      if (!interaction.choices.some((c) => c.id === body.decision)) {
        sendJson(res, 400, { ok: false, error_code: 'invalid_choice', error: 'Invalid choice' });
        return;
      }
      work.pendingInteractions.splice(idx, 1);
      addEvent(work, 'interaction_replied', {
        interaction_id: body.interaction_id,
        decision: body.decision,
        text: body.text,
      });
      setTimeout(() => {
        if (work.status !== 'running') return;
        work.status = 'completed';
        work.result_text = `Completed after decision=${body.decision}${body.text ? ` (${body.text})` : ''}`;
        addEvent(work, 'completed', { message: work.result_text });
      }, 25).unref();

      sendJson(res, 200, {
        ok: true,
        data: { accepted: true, interaction_id: body.interaction_id, decision: body.decision },
      });
      return;
    }

    if (op === 'remote_steer') {
      const work = works.get(body.work_id);
      if (!work) {
        sendJson(res, 404, { ok: false, error_code: 'work_not_found', error: 'Work not found' });
        return;
      }
      if (body.parent_revision !== work.parent_revision) {
        sendJson(res, 409, { ok: false, error_code: 'revision_mismatch', error: 'Revision mismatch' });
        return;
      }
      const existing = work.deliveries.get(body.delivery_key);
      if (existing) {
        sendJson(res, 200, {
          ok: true,
          data: {
            accepted: true,
            deduped: true,
            status: existing.status,
            delivery_key: body.delivery_key,
            work_id: work.work_id,
            receipt: existing.receipt,
          },
        });
        return;
      }
      const record = {
        status: 'acked',
        receipt: { acked_at: Date.now(), revision: body.parent_revision, text_length: body.text.length },
      };
      work.deliveries.set(body.delivery_key, record);
      addEvent(work, 'steered', { delivery_key: body.delivery_key, text: body.text });
      sendJson(res, 200, {
        ok: true,
        data: {
          accepted: true,
          deduped: false,
          status: record.status,
          delivery_key: body.delivery_key,
          work_id: work.work_id,
          receipt: record.receipt,
        },
      });
      return;
    }

    if (op === 'remote_inspect_delivery') {
      const work = works.get(body.work_id);
      if (!work) {
        sendJson(res, 404, { ok: false, error_code: 'work_not_found', error: 'Work not found' });
        return;
      }
      const delivery = work.deliveries.get(body.delivery_key);
      if (!delivery) {
        sendJson(res, 200, {
          ok: true,
          data: { work_id: work.work_id, delivery_key: body.delivery_key, status: 'missing', receipt: null },
        });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        data: {
          work_id: work.work_id,
          delivery_key: body.delivery_key,
          status: delivery.status,
          receipt: delivery.receipt,
        },
      });
      return;
    }

    if (op === 'remote_resume') {
      const work = works.get(body.work_id);
      if (!work) {
        sendJson(res, 404, { ok: false, error_code: 'work_not_found', error: 'Work not found' });
        return;
      }
      if (body.parent_revision === work.parent_revision && work.status === 'running') {
        sendJson(res, 200, {
          ok: true,
          data: {
            accepted: true,
            deduped: true,
            work_id: work.work_id,
            parent_revision: work.parent_revision,
            status: work.status,
            workspace: work.workspace,
            latest_seq: work.latestSeq,
            pending_interactions: work.pendingInteractions,
          },
        });
        return;
      }
      work.parent_revision = body.parent_revision;
      work.title = body.title;
      work.instruction = body.instruction;
      work.status = 'running';
      work.result_text = null;
      work.error = null;
      addEvent(work, 'resumed', { revision: work.parent_revision, instruction: body.instruction });

      if (body.instruction.includes('[FAST_RESUME]')) {
        setTimeout(() => {
          if (work.status !== 'running') return;
          work.status = 'completed';
          work.result_text = `Resumed rev ${work.parent_revision} complete.`;
          addEvent(work, 'completed', { message: work.result_text });
        }, 30).unref();
      }

      sendJson(res, 200, {
        ok: true,
        data: {
          accepted: true,
          deduped: false,
          work_id: work.work_id,
          parent_revision: work.parent_revision,
          status: work.status,
          workspace: work.workspace,
          latest_seq: work.latestSeq,
          pending_interactions: work.pendingInteractions,
        },
      });
      return;
    }

    if (op === 'remote_cancel') {
      const work = works.get(body.work_id);
      if (!work) {
        sendJson(res, 200, { ok: true, data: { work_id: body.work_id, status: 'missing', already_terminal: true } });
        return;
      }
      const already = ['completed', 'failed', 'cancelled', 'interrupted'].includes(work.status);
      if (!already) {
        work.status = 'cancelled';
        work.error = body.reason || 'Cancelled by caller';
        work.pendingInteractions = [];
        addEvent(work, 'cancelled', { error: work.error });
      }
      sendJson(res, 200, { ok: true, data: { work_id: work.work_id, status: work.status, already_terminal: already } });
      return;
    }

    if (op === 'remote_fetch_artifact') {
      const work = works.get(body.work_id);
      const art = work?.artifacts.get(body.artifact_id);
      if (!art) {
        sendJson(res, 404, { ok: false, error_code: 'artifact_not_found', error: 'Artifact not found' });
        return;
      }
      const offset = Math.max(0, Number(body.offset) || 0);
      const length = Math.max(1, Number(body.length) || 1024 * 1024);
      const slice = art.data.subarray(offset, Math.min(art.data.length, offset + length));
      sendJson(res, 200, {
        ok: true,
        data: {
          artifact_id: art.artifact_id,
          name: art.name,
          format: art.format,
          size: art.data.length,
          sha256: art.corruptSha || art.sha256,
          offset,
          length: slice.length,
          eof: offset + slice.length >= art.data.length,
          data_base64: slice.toString('base64'),
        },
      });
      return;
    }

    sendJson(res, 400, { ok: false, error_code: 'unsupported_op', error: `Unsupported op: ${op}` });
  });

  return {
    server,
    works,
    abortedPolls,
    recordedOps,
    attachArtifact(workId, { artifact_id, name, format = 'markdown', content, corruptSha } = {}) {
      const work = works.get(workId);
      assert.ok(work, `Work ${workId} must exist`);
      const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
      work.artifacts.set(artifact_id, {
        artifact_id,
        name,
        format,
        size: buf.length,
        sha256: createHash('sha256').update(buf).digest('hex'),
        data: buf,
        ...(corruptSha ? { corruptSha } : {}),
      });
    },
    async listen() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.removeListener('error', reject);
          resolve();
        });
      });
      const addr = server.address();
      return `http://127.0.0.1:${addr.port}`;
    },
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/** Lightweight stdio MCP test harness over PassThrough streams. */
function createMcpHarness(serverOptions) {
  const input = new PassThrough();
  const output = new PassThrough();
  const pendingWaiters = new Map();
  const unsolicited = [];
  let lineBuf = '';

  output.on('data', (chunk) => {
    lineBuf += chunk.toString('utf8');
    let nl;
    while ((nl = lineBuf.indexOf('\n')) >= 0) {
      const raw = lineBuf.slice(0, nl).trim();
      lineBuf = lineBuf.slice(nl + 1);
      if (!raw) continue;
      const msg = JSON.parse(raw);
      const key = msg.id !== undefined ? JSON.stringify(msg.id) : null;
      if (key !== null && pendingWaiters.has(key)) {
        const resolve = pendingWaiters.get(key);
        pendingWaiters.delete(key);
        resolve(msg);
      } else {
        unsolicited.push(msg);
      }
    }
  });

  const serverPromise = startMcpServer({ ...serverOptions, input, output });
  let nextId = 1;

  const request = (method, params, explicitId) => {
    const id = explicitId !== undefined ? explicitId : nextId++;
    const key = JSON.stringify(id);
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingWaiters.delete(key);
        reject(new Error(`MCP request ${method} (id=${key}) timed out`));
      }, 10_000);
      timer.unref();
      pendingWaiters.set(key, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
    const payload = { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) };
    input.write(`${JSON.stringify(payload)}\n`);
    return { id, promise };
  };

  const notify = (method, params) => {
    const payload = { jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) };
    input.write(`${JSON.stringify(payload)}\n`);
  };

  const initialize = async (protocolVersion = '2025-11-25') => {
    const { promise } = request('initialize', {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    const res = await promise;
    notify('notifications/initialized', {});
    return res;
  };

  const callTool = async (name, args = {}) => {
    const { promise } = request('tools/call', { name, arguments: args });
    const res = await promise;
    assert.ok(res.result, `Expected tool result, got: ${JSON.stringify(res)}`);
    const parsed = JSON.parse(res.result.content[0].text);
    return { rpc: res, result: res.result, data: parsed };
  };

  const close = async () => {
    input.end();
    await serverPromise;
  };

  return { input, output, request, notify, initialize, callTool, close, unsolicited };
}

test('protocol: workIdFor deterministic hash and readPrivateTokenFile POSIX vs Windows check', () => {
  const id1 = workIdFor('caller-a', 'task-123');
  const id2 = workIdFor('caller-a', 'task-123');
  const expected = 'rmw-' + createHash('sha256').update('caller-a\0task-123').digest('hex').slice(0, 24);
  assert.equal(id1, expected);
  assert.equal(id1, id2);
  assert.notEqual(id1, workIdFor('caller-a', 'task-124'));

  const dir = mkdtempSync(join(tmpdir(), 'rmcp-tok-'));
  try {
    const tokFile = join(dir, 'token.txt');
    writeFileSync(tokFile, `${VALID_TOKEN}\n`, { mode: 0o644 });
    chmodSync(tokFile, 0o644);

    // POSIX rejects 0o644
    assert.throws(() => readPrivateTokenFile(tokFile, 'darwin'), /auth_token_file_unsafe|0600/);
    // Windows skips 0o077 permission check
    assert.equal(readPrivateTokenFile(tokFile, 'win32'), VALID_TOKEN);

    chmodSync(tokFile, 0o600);
    assert.equal(readPrivateTokenFile(tokFile, 'darwin'), VALID_TOKEN);

    // Symlink token file rejected on all platforms
    const linkFile = join(dir, 'token-link.txt');
    symlinkSync(tokFile, linkFile);
    assert.throws(() => readPrivateTokenFile(linkFile, 'win32'), /auth_token_file_unsafe|non-symlink/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('config: supports remote-runners.json file mode, single-runner env mode, caller_id precedence, and CLI parsing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rmcp-cfg-'));
  try {
    const tokFile = join(dir, 'runner.tok');
    writeFileSync(tokFile, VALID_TOKEN, { mode: 0o600 });
    chmodSync(tokFile, 0o600);

    const cfgPath = join(dir, 'remote-runners.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        runners: [
          {
            id: 'dev-mac',
            enabled: true,
            description: 'Dev Mac',
            url: 'http://127.0.0.1:9870/',
            auth_token_env: 'TEST_MAC_TOKEN',
            executors: ['codex-cli'],
            workspaces: ['my-repo'],
            max_inflight: 4,
          },
          {
            id: 'win-box',
            enabled: true,
            url: 'http://127.0.0.1:9871',
            auth_token_file: tokFile,
            executors: ['antigravity-cli'],
          },
          {
            id: 'disabled-runner',
            enabled: false,
            url: 'http://127.0.0.1:9872',
            auth_token_env: 'UNSET_DISABLED_TOKEN',
            executors: ['codex-cli'],
          },
        ],
      }),
    );

    const fileCfg = loadMcpConfig({
      configPath: cfgPath,
      callerId: 'cli-caller',
      artifactDir: dir,
      env: { TEST_MAC_TOKEN: VALID_TOKEN, REMOTE_BRANCH_MCP_CALLER_ID: 'env-caller' },
    });
    assert.equal(fileCfg.source, 'file');
    assert.equal(fileCfg.callerId, 'cli-caller');
    assert.equal(fileCfg.artifactDir, dir);
    assert.deepEqual(fileCfg.runners.map((r) => r.id), ['dev-mac', 'win-box']);
    assert.equal(fileCfg.runners[0].url, 'http://127.0.0.1:9870');
    assert.deepEqual(fileCfg.disabledRunnerIds, ['disabled-runner']);

    // Single-runner env mode
    const envCfg = loadMcpConfig({
      env: {
        REMOTE_RUNNER_URL: 'http://127.0.0.1:9900',
        REMOTE_RUNNER_TOKEN: VALID_TOKEN,
        REMOTE_RUNNER_ID: 'lab-pc',
        REMOTE_RUNNER_EXECUTORS: 'codex-cli,antigravity-cli',
        REMOTE_RUNNER_WORKSPACES: 'alpha,beta',
        REMOTE_BRANCH_MCP_CALLER_ID: 'env-caller-01',
      },
    });
    assert.equal(envCfg.source, 'env');
    assert.equal(envCfg.callerId, 'env-caller-01');
    assert.equal(envCfg.runners.length, 1);
    assert.equal(envCfg.runners[0].id, 'lab-pc');
    assert.deepEqual(envCfg.runners[0].executors, ['codex-cli', 'antigravity-cli']);
    assert.deepEqual(envCfg.runners[0].workspaces, ['alpha', 'beta']);

    // Missing config error
    assert.throws(() => loadMcpConfig({ env: {} }), (err) => err instanceof RemoteRpcError && err.code === 'remote_mcp_config_missing');

    // CLI args parsing
    const parsed = parseCliArgs(['--config', cfgPath, '--caller-id=me-1', '--artifact-dir', dir]);
    assert.equal(parsed.configPath, cfgPath);
    assert.equal(parsed.callerId, 'me-1');
    assert.equal(parsed.artifactDir, dir);
    assert.equal(parseCliArgs(['-h']).help, true);
    assert.throws(() => parseCliArgs(['--bogus']), /Unknown option/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP e2e: initialize, ping, tools/list, and all 8 tools lifecycle (list, submit, wait, interaction, steer, resume, cancel, artifact)', async () => {
  const runner = createFakeRunner({ runnerId: 'dev-mac' });
  const runnerUrl = await runner.listen();
  const tmpDir = mkdtempSync(join(tmpdir(), 'rmcp-e2e-'));
  const artifactDir = join(tmpDir, 'artifacts');
  mkdirSync(artifactDir, { recursive: true });

  const config = loadMcpConfig({
    callerId: 'test-caller',
    artifactDir,
    env: {},
    validateTokens: false,
    configPath: (() => {
      const p = join(tmpDir, 'runners.json');
      writeFileSync(
        p,
        JSON.stringify({
          runners: [
            {
              id: 'dev-mac',
              enabled: true,
              description: 'Local test runner',
              url: runnerUrl,
              auth_token: VALID_TOKEN,
              executors: ['codex-cli', 'antigravity-cli'],
              workspaces: ['my-repo'],
            },
            {
              id: 'offline-box',
              enabled: true,
              description: 'Unreachable runner',
              url: 'http://127.0.0.1:1',
              auth_token: VALID_TOKEN,
              executors: ['codex-cli'],
            },
            {
              id: 'paused-box',
              enabled: false,
              url: 'http://127.0.0.1:2',
              auth_token: VALID_TOKEN,
              executors: ['codex-cli'],
            },
          ],
        }),
      );
      return p;
    })(),
  });

  // Use small chunk & inline limits on client to exercise multi-chunk + inline truncation cleanly.
  const client = new RemoteBranchClient(config, {
    artifactChunkBytes: 16,
    maxInlineArtifactBytes: 64,
  });
  const mcp = createMcpHarness({ client });

  try {
    // 1. Pre-init call rejected with -32002, ping allowed
    const pingRes = await mcp.request('ping').promise;
    assert.deepEqual(pingRes.result, {});
    const preInit = await mcp.request('tools/list').promise;
    assert.equal(preInit.error.code, -32002);

    // 2. Initialize & tools/list
    const initRes = await mcp.initialize('2025-11-25');
    assert.equal(initRes.result.protocolVersion, '2025-11-25');
    assert.equal(initRes.result.serverInfo.name, '@bernard/remote-branch-mcp');
    assert.match(initRes.result.instructions, /test-caller/);
    assert.match(initRes.result.instructions, /remote_list_runners/);

    const listRes = await mcp.request('tools/list').promise;
    assert.deepEqual(
      listRes.result.tools.map((t) => t.name),
      [...REMOTE_BRANCH_TOOL_NAMES],
    );

    // 3. Tool 1: remote_list_runners (all + filtered)
    const allRunners = await mcp.callTool('remote_list_runners', {});
    assert.equal(allRunners.result.isError, false);
    assert.equal(allRunners.data.caller_id, 'test-caller');
    assert.equal(allRunners.data.runners.length, 2);
    const macSummary = allRunners.data.runners.find((r) => r.runner_id === 'dev-mac');
    const offlineSummary = allRunners.data.runners.find((r) => r.runner_id === 'offline-box');
    assert.equal(macSummary.reachable, true);
    assert.equal(macSummary.capabilities.steer, true);
    assert.deepEqual(macSummary.workspaces, ['my-repo', 'docs-repo']);
    assert.equal(offlineSummary.reachable, false);
    assert.ok(offlineSummary.error.code);

    const oneRunner = await mcp.callTool('remote_list_runners', { runner_id: 'dev-mac' });
    assert.equal(oneRunner.data.runners.length, 1);
    assert.equal(oneRunner.data.runners[0].runner_id, 'dev-mac');

    // 4. Tool 2 & 3: remote_submit (with wait_seconds) + idempotent replay + remote_wait (0 non-blocking & terminal)
    const fast = await mcp.callTool('remote_submit', {
      runner_id: 'dev-mac',
      executor: 'codex-cli',
      title: 'Fast Report',
      instruction: '[FAST_COMPLETE] generate report',
      workspace: 'my-repo',
      task_id: 'task-fast-1',
      wait_seconds: 5,
    });
    assert.equal(fast.result.isError, false);
    assert.equal(fast.data.work_id, workIdFor('test-caller', 'task-fast-1'));
    assert.equal(fast.data.status, 'completed');
    assert.equal(fast.data.is_terminal, true);
    assert.equal(fast.data.workspace, 'my-repo');
    assert.equal(fast.data.result_text, 'Fast task completed cleanly.');
    assert.equal(fast.data.artifacts.length, 1);
    assert.equal(fast.data.artifacts[0].artifact_id, 'art-report');

    // Idempotent replay
    const replay = await mcp.callTool('remote_submit', {
      runner_id: 'dev-mac',
      executor: 'codex-cli',
      title: 'Fast Report',
      instruction: '[FAST_COMPLETE] generate report',
      workspace: 'my-repo',
      task_id: 'task-fast-1',
    });
    assert.equal(replay.data.deduped, true);
    assert.equal(replay.data.work_id, fast.data.work_id);

    // Non-blocking remote_wait (wait_seconds: 0)
    const snap = await mcp.callTool('remote_wait', {
      runner_id: 'dev-mac',
      work_id: fast.data.work_id,
      after_seq: 0,
      wait_seconds: 0,
    });
    assert.equal(snap.data.status, 'completed');
    assert.equal(snap.data.result_text, 'Fast task completed cleanly.');
    assert.ok(snap.data.events.length >= 2);

    // 5. Tool 8: remote_fetch_artifact (multi-chunk inline, atomic save inside artifactDir, truncation, SHA mismatch, path security)
    const inlineArt = await mcp.callTool('remote_fetch_artifact', {
      runner_id: 'dev-mac',
      work_id: fast.data.work_id,
      artifact_id: 'art-report',
    });
    assert.equal(inlineArt.result.isError, false);
    assert.equal(inlineArt.data.verified_sha256, true);
    assert.equal(inlineArt.data.truncated, false);
    assert.equal(inlineArt.data.content, '# Final Report\nAll checks passed.\n');

    // Save inside configured artifactDir via relative path
    const savedArt = await mcp.callTool('remote_fetch_artifact', {
      runner_id: 'dev-mac',
      work_id: fast.data.work_id,
      artifact_id: 'art-report',
      save_path: 'nested/report.md',
    });
    assert.equal(savedArt.result.isError, false);
    assert.equal(savedArt.data.verified_sha256, true);
    assert.equal(readFileSync(savedArt.data.saved_path, 'utf8'), '# Final Report\nAll checks passed.\n');

    // Large artifact inline truncation + hint
    runner.attachArtifact(fast.data.work_id, {
      artifact_id: 'art-large',
      name: 'large.md',
      content: 'A'.repeat(180),
    });
    const largeInline = await mcp.callTool('remote_fetch_artifact', {
      runner_id: 'dev-mac',
      work_id: fast.data.work_id,
      artifact_id: 'art-large',
    });
    assert.equal(largeInline.result.isError, false);
    assert.equal(largeInline.data.truncated, true);
    assert.equal(largeInline.data.returned_bytes, 64);
    assert.match(largeInline.data.hint, /save_path/);

    // SHA-256 mismatch rejection
    runner.attachArtifact(fast.data.work_id, {
      artifact_id: 'art-corrupt',
      name: 'corrupt.md',
      content: 'tampered payload',
      corruptSha: '0'.repeat(64),
    });
    const corrupt = await mcp.callTool('remote_fetch_artifact', {
      runner_id: 'dev-mac',
      work_id: fast.data.work_id,
      artifact_id: 'art-corrupt',
    });
    assert.equal(corrupt.result.isError, true);
    assert.equal(corrupt.data.error.code, 'artifact_sha256_mismatch');

    // Path traversal & escape & symlink escape rejected
    const traversal = await mcp.callTool('remote_fetch_artifact', {
      runner_id: 'dev-mac',
      work_id: fast.data.work_id,
      artifact_id: 'art-report',
      save_path: '../escape.md',
    });
    assert.equal(traversal.result.isError, true);
    assert.equal(traversal.data.error.code, 'artifact_path_traversal');

    const outside = await mcp.callTool('remote_fetch_artifact', {
      runner_id: 'dev-mac',
      work_id: fast.data.work_id,
      artifact_id: 'art-report',
      save_path: join(tmpDir, 'outside.md'),
    });
    assert.equal(outside.result.isError, true);
    assert.equal(outside.data.error.code, 'artifact_path_outside_dir');

    const outsideDir = join(tmpDir, 'real-outside');
    mkdirSync(outsideDir);
    symlinkSync(outsideDir, join(artifactDir, 'escape-link'));
    const symlinkEscape = await mcp.callTool('remote_fetch_artifact', {
      runner_id: 'dev-mac',
      work_id: fast.data.work_id,
      artifact_id: 'art-report',
      save_path: 'escape-link/pwn.md',
    });
    assert.equal(symlinkEscape.result.isError, true);
    assert.ok(['artifact_path_outside_dir', 'artifact_symlink_denied'].includes(symlinkEscape.data.error.code));

    // 6. Tool 4: remote_reply_interaction
    const approvalWork = await mcp.callTool('remote_submit', {
      runner_id: 'dev-mac',
      executor: 'antigravity-cli',
      title: 'Approval Flow',
      instruction: '[NEEDS_APPROVAL] run test suite',
    });
    assert.equal(approvalWork.data.status, 'running');

    const waitForInt = await mcp.callTool('remote_wait', {
      runner_id: 'dev-mac',
      work_id: approvalWork.data.work_id,
      after_seq: approvalWork.data.latest_seq,
      wait_seconds: 5,
    });
    assert.equal(waitForInt.data.pending_interactions.length, 1);
    assert.equal(waitForInt.data.pending_interactions[0].interaction_id, 'int-approve-1');

    const reply = await mcp.callTool('remote_reply_interaction', {
      runner_id: 'dev-mac',
      work_id: approvalWork.data.work_id,
      interaction_id: 'int-approve-1',
      decision: 'approve',
      text: 'Go ahead',
    });
    assert.equal(reply.result.isError, false);
    assert.equal(reply.data.accepted, true);
    assert.equal(reply.data.decision, 'approve');

    let afterReply = await mcp.callTool('remote_wait', {
      runner_id: 'dev-mac',
      work_id: approvalWork.data.work_id,
      after_seq: waitForInt.data.latest_seq,
      wait_seconds: 5,
    });
    if (!afterReply.data.is_terminal) {
      afterReply = await mcp.callTool('remote_wait', {
        runner_id: 'dev-mac',
        work_id: approvalWork.data.work_id,
        after_seq: afterReply.data.latest_seq,
        wait_seconds: 5,
      });
    }
    assert.equal(afterReply.data.status, 'completed');
    assert.match(afterReply.data.result_text, /decision=approve/);

    // 7. Tool 6: remote_resume (default revision auto +1)
    const resumed = await mcp.callTool('remote_resume', {
      runner_id: 'dev-mac',
      work_id: approvalWork.data.work_id,
      instruction: '[FAST_RESUME] continue with phase 2',
      wait_seconds: 5,
    });
    assert.equal(resumed.result.isError, false);
    assert.equal(resumed.data.parent_revision, 2);
    assert.equal(resumed.data.status, 'completed');
    assert.match(resumed.data.result_text, /Resumed rev 2 complete/);

    // 8. Tool 5 & 7: remote_steer (default revision auto-lookup) + client.inspectDelivery + remote_cancel
    const longWork = await mcp.callTool('remote_submit', {
      runner_id: 'dev-mac',
      executor: 'codex-cli',
      title: 'Long Running Task',
      instruction: 'stay running until cancelled',
    });
    assert.equal(longWork.data.status, 'running');

    // Steer without revision -> auto queries work state (parent_revision: 1)
    const steered = await mcp.callTool('remote_steer', {
      runner_id: 'dev-mac',
      work_id: longWork.data.work_id,
      text: 'Focus on edge cases first.',
      delivery_key: 'steer-key-1',
    });
    assert.equal(steered.result.isError, false);
    assert.equal(steered.data.accepted, true);
    assert.equal(steered.data.parent_revision, 1);
    assert.equal(steered.data.delivery_key, 'steer-key-1');
    assert.equal(steered.data.status, 'acked');

    const delivery = await client.inspectDelivery({
      runner_id: 'dev-mac',
      work_id: longWork.data.work_id,
      delivery_key: 'steer-key-1',
    });
    assert.equal(delivery.status, 'acked');

    // Cancel running work + idempotent second cancel
    const cancelled = await mcp.callTool('remote_cancel', {
      runner_id: 'dev-mac',
      work_id: longWork.data.work_id,
      reason: 'User stopped task',
    });
    assert.equal(cancelled.result.isError, false);
    assert.equal(cancelled.data.status, 'cancelled');
    assert.equal(cancelled.data.already_terminal, false);

    const cancelledAgain = await mcp.callTool('remote_cancel', {
      runner_id: 'dev-mac',
      work_id: longWork.data.work_id,
    });
    assert.equal(cancelledAgain.data.already_terminal, true);

    // 9. Structured error responses
    const unknownRunner = await mcp.callTool('remote_cancel', {
      runner_id: 'does-not-exist',
      work_id: 'rmw-000000000000000000000000',
    });
    assert.equal(unknownRunner.result.isError, true);
    assert.equal(unknownRunner.data.error.code, 'runner_not_found');

    const disabledRunner = await mcp.callTool('remote_cancel', {
      runner_id: 'paused-box',
      work_id: 'rmw-000000000000000000000000',
    });
    assert.equal(disabledRunner.result.isError, true);
    assert.equal(disabledRunner.data.error.code, 'runner_disabled');

    const badWait = await mcp.callTool('remote_wait', {
      runner_id: 'dev-mac',
      work_id: fast.data.work_id,
      wait_seconds: 99,
    });
    assert.equal(badWait.result.isError, true);
    assert.equal(badWait.data.error.code, 'invalid_arguments');

    const unknownTool = await mcp.request('tools/call', { name: 'no_such_tool', arguments: {} }).promise;
    assert.equal(unknownTool.error.code, -32602);
  } finally {
    await mcp.close();
    await runner.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('MCP e2e: notifications/cancelled aborts in-flight remote_wait long poll promptly', async () => {
  const runner = createFakeRunner({ runnerId: 'dev-mac' });
  const runnerUrl = await runner.listen();
  const config = loadMcpConfig({
    callerId: 'cancel-tester',
    env: {
      REMOTE_RUNNER_URL: runnerUrl,
      REMOTE_RUNNER_TOKEN: VALID_TOKEN,
      REMOTE_RUNNER_ID: 'dev-mac',
    },
  });
  const mcp = createMcpHarness({ config });

  try {
    await mcp.initialize('2025-11-25');
    const sub = await mcp.callTool('remote_submit', {
      runner_id: 'dev-mac',
      executor: 'codex-cli',
      title: 'Idle Work',
      instruction: 'wait indefinitely',
    });

    const startedAt = Date.now();
    const pendingWait = mcp.request('tools/call', {
      name: 'remote_wait',
      arguments: {
        runner_id: 'dev-mac',
        work_id: sub.data.work_id,
        after_seq: sub.data.latest_seq,
        wait_seconds: 20,
      },
    });

    // Give the long-poll HTTP request a moment to reach the runner, then send notifications/cancelled.
    await new Promise((r) => setTimeout(r, 80));
    mcp.notify('notifications/cancelled', { requestId: pendingWait.id, reason: 'Client cancelled wait' });

    const res = await pendingWait.promise;
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs < 3000, `Expected cancellation under 3s, took ${elapsedMs}ms`);
    assert.equal(res.result.isError, true);
    const body = JSON.parse(res.result.content[0].text);
    assert.equal(body.error.code, 'aborted');

    // Confirm runner actually observed the HTTP disconnect/abort.
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(runner.abortedPolls.includes(sub.data.work_id), 'Runner should observe aborted long poll');
  } finally {
    await mcp.close();
    await runner.close();
  }
});

test('artifact save_path security without --artifact-dir + auth failure + response size & concurrency protection', async () => {
  const runner = createFakeRunner({ runnerId: 'dev-mac', token: VALID_TOKEN });
  const runnerUrl = await runner.listen();
  const tmpDir = mkdtempSync(join(tmpdir(), 'rmcp-sec-'));

  try {
    // 1. Save path without --artifact-dir: absolute allowed, relative / .. / symlink denied
    const configNoDir = loadMcpConfig({
      callerId: 'sec-caller',
      env: {
        REMOTE_RUNNER_URL: runnerUrl,
        REMOTE_RUNNER_TOKEN: VALID_TOKEN,
        REMOTE_RUNNER_ID: 'dev-mac',
      },
    });
    const client = new RemoteBranchClient(configNoDir);
    const sub = await client.submit({
      runner_id: 'dev-mac',
      executor: 'codex-cli',
      title: 'Artifact Security',
      instruction: '[FAST_COMPLETE] report',
      wait_seconds: 5,
    });
    assert.equal(sub.status, 'completed');

    await assert.rejects(
      () => client.fetchArtifact({ runner_id: 'dev-mac', work_id: sub.work_id, artifact_id: 'art-report', save_path: 'rel.md' }),
      (err) => err instanceof RemoteRpcError && err.code === 'artifact_save_path_not_absolute',
    );
    await assert.rejects(
      () => client.fetchArtifact({ runner_id: 'dev-mac', work_id: sub.work_id, artifact_id: 'art-report', save_path: `${tmpDir}/../bad.md` }),
      (err) => err instanceof RemoteRpcError && err.code === 'artifact_path_traversal',
    );

    const targetDir = join(tmpDir, 'real-dir');
    mkdirSync(targetDir);
    const validAbs = join(targetDir, 'sub', 'ok.md');
    const saved = await client.fetchArtifact({
      runner_id: 'dev-mac',
      work_id: sub.work_id,
      artifact_id: 'art-report',
      save_path: validAbs,
    });
    assert.equal(saved.saved_path, validAbs);
    assert.equal(readFileSync(validAbs, 'utf8'), '# Final Report\nAll checks passed.\n');

    // 2. Auth failure (wrong token -> 401 auth_failed)
    const badAuthConfig = loadMcpConfig({
      callerId: 'bad-auth',
      env: {
        REMOTE_RUNNER_URL: runnerUrl,
        REMOTE_RUNNER_TOKEN: 'wrong-token-value-0123456789abcdef',
        REMOTE_RUNNER_ID: 'dev-mac',
      },
    });
    const badClient = new RemoteBranchClient(badAuthConfig);
    await assert.rejects(
      () => badClient.submit({ runner_id: 'dev-mac', executor: 'codex-cli', title: 'Fail', instruction: 'nope' }),
      (err) => err instanceof RemoteRpcError && err.code === 'auth_failed' && err.status === 401,
    );

    // 3. Response size protection & concurrency protection in startMcpServer
    const mcp = createMcpHarness({
      config: configNoDir,
      maxConcurrent: 1,
      maxResponseBytes: 1200,
    });
    try {
      await mcp.initialize('2024-11-05');

      // tools/list exceeds 1200 bytes -> -32001 response too large
      const tooBig = await mcp.request('tools/list').promise;
      assert.equal(tooBig.error.code, -32001);

      // Concurrency protection: 1 in-flight long poll + 2nd concurrent request -> -32000
      const idle = await mcp.callTool('remote_submit', {
        runner_id: 'dev-mac',
        executor: 'codex-cli',
        title: 'Hold Slot',
        instruction: 'stay running',
      });
      const first = mcp.request('tools/call', {
        name: 'remote_wait',
        arguments: { runner_id: 'dev-mac', work_id: idle.data.work_id, after_seq: idle.data.latest_seq, wait_seconds: 10 },
      });
      await new Promise((r) => setTimeout(r, 40));
      const second = await mcp.request('ping').promise;
      assert.equal(second.error.code, -32000);

      // Cancel the first request so shutdown is instant
      mcp.notify('notifications/cancelled', { requestId: first.id });
      const firstRes = await first.promise;
      assert.equal(firstRes.result.isError, true);
    } finally {
      await mcp.close();
    }
  } finally {
    await runner.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CLI bin: --help prints usage and stdio spawn handles initialize + remote_list_runners', async () => {
  // 1. --help
  const helpOut = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN_PATH, '--help'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`--help exited with ${code}`));
    });
  });
  assert.match(helpOut, /@bernard\/remote-branch-mcp/);
  assert.match(helpOut, /--artifact-dir/);

  // 2. Live stdio spawn against fake runner
  const runner = createFakeRunner({ runnerId: 'spawn-mac' });
  const runnerUrl = await runner.listen();
  try {
    const child = spawn(process.execPath, [BIN_PATH, '--caller-id', 'spawn-caller'], {
      env: {
        ...process.env,
        REMOTE_RUNNER_URL: runnerUrl,
        REMOTE_RUNNER_TOKEN: VALID_TOKEN,
        REMOTE_RUNNER_ID: 'spawn-mac',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const responses = [];
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });

    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'cli-test', version: '1.0.0' },
        },
      }) + '\n',
    );
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'remote_list_runners', arguments: {} },
      }) + '\n',
    );
    child.stdin.end();

    const exitCode = await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', resolve);
    });
    assert.equal(exitCode, 0);
    assert.equal(responses.length, 2);
    assert.equal(responses[0].id, 1);
    assert.equal(responses[1].id, 2);
    const listData = JSON.parse(responses[1].result.content[0].text);
    assert.equal(listData.caller_id, 'spawn-caller');
    assert.equal(listData.runners[0].runner_id, 'spawn-mac');
    assert.equal(listData.runners[0].reachable, true);
  } finally {
    await runner.close();
  }
});
