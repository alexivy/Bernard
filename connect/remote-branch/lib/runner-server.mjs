import { randomUUID } from 'node:crypto';
import { closeSync, openSync, readSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import {
  MAX_ARTIFACT_CHUNK_BYTES,
  MAX_INSTRUCTION_BYTES,
  MAX_LONG_POLL_WAIT_MS,
  MAX_REMOTE_RPC_BYTES,
  REMOTE_BRANCH_PROTOCOL_VERSION,
  resolveRunnerAuthToken,
  resolveWorkspaceDir,
  validateRunnerConfig,
  verifySecret,
} from './protocol.mjs';
import { RunnerStore } from './runner-store.mjs';
import { createRemoteCodexDriver } from './codex-driver.mjs';

const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'interrupted']);

function readBodyLimited(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(Error('payload_too_large'), { status: 413, error_code: 'payload_too_large' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', err => reject(err));
  });
}

function sendJson(res, status, body) {
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(payload.length),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function groupAlive(pid) {
  if (process.platform === 'win32' || !Number.isInteger(pid) || pid <= 1) return false;
  try { process.kill(-pid, 0); return true; }
  catch (err) { return err.code === 'EPERM'; }
}

export function createRemoteRunnerServer({
  config: rawConfig,
  env = process.env,
  store: providedStore,
  drivers: providedDrivers,
} = {}) {
  const config = validateRunnerConfig(rawConfig);
  const expectedToken = resolveRunnerAuthToken({
    id: config.runner_id,
    auth_token: config.auth_token,
    auth_token_env: config.auth_token_env,
    auth_token_file: config.auth_token_file,
  }, env);
  const store = providedStore || new RunnerStore(join(config.state_dir, 'runner.sqlite'));
  const recovered = store.recoverOnStartup();

  const drivers = new Map();
  if (providedDrivers) {
    for (const [k, v] of Object.entries(providedDrivers)) drivers.set(k, v);
  } else if (config.allowed_executors.includes('codex-cli')) {
    drivers.set('codex-cli', createRemoteCodexDriver({ config, baseEnv: env }));
  }

  const liveRuns = new Map(); // work_id -> { abort: AbortController, promise, pidGroup }
  const liveInteractions = new Map(); // interaction_id -> { resolve, reject, timer, cleanup }
  let closing = false;

  const availableWorkspaceNames = () => Object.keys(config.workspaces || {});

  function settleLiveInteraction(interactionId, err, response) {
    const entry = liveInteractions.get(interactionId);
    if (!entry) return;
    liveInteractions.delete(interactionId);
    clearTimeout(entry.timer);
    entry.cleanup?.();
    err ? entry.reject(err) : entry.resolve(response);
  }

  function createInteractionWaiter({ workId, parentRevision, kind, summary, choices, payload, signal }) {
    if (signal?.aborted) return Promise.reject(Error('interaction_aborted'));
    const interactionId = randomUUID();
    const record = store.createInteraction({
      interactionId,
      workId,
      parentRevision,
      kind,
      summary,
      choices,
      payload,
      ttlMs: config.interaction_ttl_ms,
    });
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        store.closeInteraction(interactionId, 'cancelled');
        settleLiveInteraction(interactionId, Error('interaction_cancelled'));
      };
      const timer = setTimeout(() => {
        store.closeInteraction(interactionId, 'expired');
        const denyChoice = (record.choices || []).find(c => ['deny', 'cancel', 'decline', 'stop'].includes(c.id))
          || (record.choices || []).at(-1);
        settleLiveInteraction(interactionId, null, {
          decision: denyChoice?.id || 'cancel',
          text: '原生交互等待超时，按拒绝处理。',
        });
      }, config.interaction_ttl_ms);
      timer.unref();
      const cleanup = () => signal?.removeEventListener('abort', onAbort);
      liveInteractions.set(interactionId, { resolve, reject, timer, cleanup });
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  function validateInteractionResponse(interaction, input) {
    const decision = typeof input?.decision === 'string' ? input.decision.trim() : '';
    if (!decision || !interaction.choices.some(c => c.id === decision)) {
      throw Object.assign(Error('invalid_interaction_choice'), { status: 400, error_code: 'invalid_choice' });
    }
    const response = { decision };
    if (input.text !== undefined) {
      if (typeof input.text !== 'string' || input.text.length > 64000) {
        throw Object.assign(Error('interaction_text_too_large'), { status: 400, error_code: 'invalid_reply' });
      }
      response.text = input.text;
    }
    if (input.payload !== undefined) {
      if (JSON.stringify(input.payload).length > 64000) {
        throw Object.assign(Error('interaction_payload_too_large'), { status: 400, error_code: 'invalid_reply' });
      }
      // Only structured elicitation form payloads are forwarded; never accept arbitrary permission escalation overrides.
      if (interaction.kind === 'input') response.payload = input.payload;
    }
    return response;
  }

  function startBackgroundRun(runRow, { instruction, nativeOptions, runtime, driver }) {
    const abort = new AbortController();
    const live = { abort, pidGroup: null, promise: null };
    liveRuns.set(runRow.work_id, live);

    live.promise = (async () => {
      try {
        const outcome = await driver.run({
          workId: runRow.work_id,
          parentRevision: runRow.parent_revision,
          title: runRow.title,
          instruction,
          workspaceDir: runRow.workspace_dir,
          outputDir: runRow.output_dir,
          nativeOptions,
          runtime,
          signal: abort.signal,
          onPidGroup: pid => {
            live.pidGroup = pid;
            store.setPidGroup(runRow.work_id, pid);
          },
          onSessionId: sid => store.setSessionId(runRow.work_id, sid),
          onProgress: msg => {
            if (!abort.signal.aborted && msg) {
              store.appendEvent(runRow.work_id, runRow.parent_revision, 'progress', { message: msg });
            }
          },
          requestInteraction: req => createInteractionWaiter({
            workId: runRow.work_id,
            parentRevision: runRow.parent_revision,
            ...req,
          }),
          onArtifacts: items => {
            for (const item of items) {
              store.recordArtifact({
                workId: runRow.work_id,
                parentRevision: runRow.parent_revision,
                ...item,
              });
            }
          },
        });
        store.cancelWorkInteractions(runRow.work_id, 'work_completed');
        if (store.finishRun(runRow.work_id, 'completed', { resultText: outcome.text })) {
          store.appendEvent(runRow.work_id, runRow.parent_revision, 'completed', {
            message: outcome.text,
            plan_only: !!outcome.planOnly,
            session_id: outcome.sessionId || null,
          });
        }
      } catch (err) {
        store.cancelWorkInteractions(runRow.work_id, abort.signal.aborted ? 'cancelled' : 'failed');
        const cancelled = abort.signal.aborted || err?.code === 'REMOTE_CANCELLED';
        const status = cancelled ? 'cancelled' : 'failed';
        const message = String(err?.message || err || (cancelled ? '任务已取消。' : '远端执行失败。'));
        if (store.finishRun(runRow.work_id, status, { error: message })) {
          store.appendEvent(runRow.work_id, runRow.parent_revision, status, { error: message });
        }
      } finally {
        liveRuns.delete(runRow.work_id);
      }
    })();
  }

  async function handleOp(body, reqSignal) {
    const op = String(body.op || '');
    if (body.version !== REMOTE_BRANCH_PROTOCOL_VERSION) {
      throw Object.assign(Error('remote_protocol_version_mismatch'), { status: 400, error_code: 'protocol_version_mismatch' });
    }
    if (op === 'remote_handshake') {
      return {
        version: REMOTE_BRANCH_PROTOCOL_VERSION,
        kind: 'runner',
        no_main: true,
        runner_id: config.runner_id,
        description: config.description,
        capabilities: { signed_requests: false, tls: false, long_poll: true, artifacts: ['markdown', 'html'] },
        executors: config.allowed_executors.filter(ex => drivers.has(ex)),
        workspaces: availableWorkspaceNames(),
        max_concurrent: config.max_concurrent,
      };
    }
    if (op === 'remote_submit') {
      if (closing) throw Object.assign(Error('runner_closing'), { status: 503, error_code: 'runner_closing' });
      const workId = typeof body.work_id === 'string' && body.work_id.trim() ? body.work_id.trim() : '';
      const parentInstanceId = typeof body.parent_instance_id === 'string' && body.parent_instance_id.trim() ? body.parent_instance_id.trim() : '';
      const parentTaskId = typeof body.parent_task_id === 'string' && body.parent_task_id.trim() ? body.parent_task_id.trim() : '';
      const parentRevision = Number(body.parent_revision);
      const executor = typeof body.executor === 'string' ? body.executor.trim() : '';
      const title = typeof body.title === 'string' ? body.title.trim() : '';
      const instruction = typeof body.instruction === 'string' ? body.instruction : '';
      if (!workId || !parentInstanceId || !parentTaskId || !Number.isSafeInteger(parentRevision) || parentRevision < 1) {
        throw Object.assign(Error('remote_submit_identity_invalid'), { status: 400, error_code: 'invalid_submit' });
      }
      if (!title || title.length > 240 || !instruction.trim() || Buffer.byteLength(instruction, 'utf8') > MAX_INSTRUCTION_BYTES) {
        throw Object.assign(Error('remote_submit_payload_invalid'), { status: 400, error_code: 'invalid_submit' });
      }
      // Idempotent replay for the same work_id
      const existing = store.getRun(workId);
      if (existing) {
        if (existing.parent_instance_id !== parentInstanceId || existing.parent_task_id !== parentTaskId) {
          throw Object.assign(Error('remote_work_id_conflict'), { status: 409, error_code: 'work_id_conflict' });
        }
        return {
          accepted: true,
          deduped: true,
          work_id: workId,
          status: existing.status,
          latest_seq: store.latestSeq(workId),
          pending_interactions: store.pendingInteractions(workId),
        };
      }
      if (!config.allowed_executors.includes(executor) || !drivers.has(executor)) {
        throw Object.assign(Error('remote_executor_not_allowed:' + executor), { status: 403, error_code: 'executor_not_allowed' });
      }
      const driver = drivers.get(executor);
      const nativeOptions = isObj(body.native_options) ? body.native_options : {};
      // Validate executor native options & permissions synchronously before allocating slots.
      try {
        driver.validateSubmit({ native_options: nativeOptions, runtime: body.runtime });
      } catch (err) {
        throw Object.assign(Error(String(err?.message || err)), { status: 400, error_code: String(err?.message || 'invalid_native_options') });
      }
      let workspace;
      try {
        workspace = resolveWorkspaceDir(config, nativeOptions.workspace, workId);
      } catch (err) {
        throw Object.assign(Error(String(err?.message || err)), { status: 400, error_code: String(err?.message || 'invalid_workspace') });
      }
      if (store.activeRunCount() >= config.max_concurrent) {
        throw Object.assign(Error('remote_runner_busy'), { status: 429, error_code: 'peer_busy' });
      }
      if (store.hasActiveWorkspace(workspace.workspaceDir)) {
        throw Object.assign(Error('remote_workspace_busy'), { status: 429, error_code: 'workspace_busy' });
      }
      const outputDir = join(config.state_dir, 'runs', workId, 'v' + parentRevision);
      const runRow = store.createRun({
        work_id: workId,
        parent_instance_id: parentInstanceId,
        parent_task_id: parentTaskId,
        parent_revision: parentRevision,
        executor,
        title,
        workspace_key: workspace.workspaceKey,
        workspace_dir: workspace.workspaceDir,
        output_dir: outputDir,
      });
      startBackgroundRun(runRow, { instruction, nativeOptions, runtime: body.runtime, driver });
      return {
        accepted: true,
        deduped: false,
        work_id: workId,
        status: 'running',
        workspace: workspace.workspaceKey,
        latest_seq: store.latestSeq(workId),
        pending_interactions: [],
      };
    }
    if (op === 'remote_poll_events') {
      const workId = typeof body.work_id === 'string' ? body.work_id.trim() : '';
      const run = store.getRun(workId);
      if (!run) throw Object.assign(Error('remote_work_not_found'), { status: 404, error_code: 'work_not_found' });
      const afterSeq = Math.max(0, Number(body.after_seq) || 0);
      const limit = Math.max(1, Math.min(200, Number(body.limit) || 50));
      const waitMs = Math.max(0, Math.min(MAX_LONG_POLL_WAIT_MS, Number(body.wait_ms) || 0));
      store.expireStaleInteractions(workId);
      let events = store.pollEvents(workId, afterSeq, limit);
      if (!events.length && waitMs > 0 && run.status === 'running' && !closing) {
        await store.waitForChange(workId, waitMs, reqSignal);
        store.expireStaleInteractions(workId);
        events = store.pollEvents(workId, afterSeq, limit);
      }
      const current = store.getRun(workId);
      return {
        work_id: workId,
        status: current.status,
        events,
        latest_seq: store.latestSeq(workId),
        pending_interactions: store.pendingInteractions(workId),
      };
    }
    if (op === 'remote_get_work_state') {
      const workId = typeof body.work_id === 'string' ? body.work_id.trim() : '';
      const run = store.getRun(workId);
      if (!run) {
        return { work_id: workId, status: 'missing', active_children: 0, latest_seq: 0, pending_interactions: [], artifacts: [] };
      }
      store.expireStaleInteractions(workId);
      const live = liveRuns.get(workId);
      const activeChildren = live || (run.pid_group && groupAlive(Number(run.pid_group))) ? 1 : 0;
      return {
        work_id: workId,
        status: run.status,
        executor: run.executor,
        workspace: run.workspace_key,
        latest_seq: store.latestSeq(workId),
        active_children: activeChildren,
        pending_interactions: store.pendingInteractions(workId),
        artifacts: store.listArtifacts(workId),
        result_text: run.result_text || null,
        error: run.error || null,
      };
    }
    if (op === 'remote_reply_question') {
      const workId = typeof body.work_id === 'string' ? body.work_id.trim() : '';
      const interactionId = typeof body.interaction_id === 'string' ? body.interaction_id.trim() : '';
      const existing = store.getInteraction(interactionId);
      if (!existing || existing.work_id !== workId) {
        throw Object.assign(Error('question_stale'), { status: 409, error_code: 'question_stale' });
      }
      const response = validateInteractionResponse(existing, body);
      const saved = store.respondInteraction(interactionId, response);
      if (!saved.accepted) {
        throw Object.assign(Error(saved.reason || 'question_stale'), { status: 409, error_code: 'question_stale' });
      }
      settleLiveInteraction(interactionId, null, response);
      return { accepted: true, interaction_id: interactionId, decision: response.decision };
    }
    if (op === 'remote_cancel') {
      const workId = typeof body.work_id === 'string' ? body.work_id.trim() : '';
      const run = store.getRun(workId);
      if (!run) return { work_id: workId, status: 'missing', already_terminal: true };
      if (TERMINAL.has(run.status)) {
        return { work_id: workId, status: run.status, already_terminal: true };
      }
      store.cancelWorkInteractions(workId, 'cancelled');
      const live = liveRuns.get(workId);
      if (live) {
        live.abort.abort();
        await Promise.race([live.promise, new Promise(r => setTimeout(r, 5000).unref())]);
      } else {
        if (run.pid_group && groupAlive(Number(run.pid_group))) {
          try { process.kill(-Number(run.pid_group), 'SIGTERM'); } catch {}
        }
        if (store.finishRun(workId, 'cancelled', { error: String(body.reason || '上级取消任务。') })) {
          store.appendEvent(workId, run.parent_revision, 'cancelled', { error: String(body.reason || '上级取消任务。') });
        }
      }
      const after = store.getRun(workId);
      return { work_id: workId, status: after.status, already_terminal: false };
    }
    if (op === 'remote_fetch_artifact') {
      const workId = typeof body.work_id === 'string' ? body.work_id.trim() : '';
      const artifactId = typeof body.artifact_id === 'string' ? body.artifact_id.trim() : '';
      const art = store.getArtifact(artifactId);
      if (!art || art.work_id !== workId) {
        throw Object.assign(Error('artifact_not_found'), { status: 404, error_code: 'artifact_not_found' });
      }
      const offset = Math.max(0, Number(body.offset) || 0);
      const length = Math.max(1, Math.min(MAX_ARTIFACT_CHUNK_BYTES, Number(body.length) || MAX_ARTIFACT_CHUNK_BYTES));
      if (offset > art.size) throw Object.assign(Error('artifact_offset_invalid'), { status: 400, error_code: 'invalid_offset' });
      const toRead = Math.min(length, art.size - offset);
      const buf = Buffer.alloc(toRead);
      if (toRead > 0) {
        const fd = openSync(art.path, 'r');
        try { readSync(fd, buf, 0, toRead, offset); } finally { closeSync(fd); }
      }
      return {
        artifact_id: art.artifact_id,
        name: art.name,
        format: art.format,
        size: art.size,
        sha256: art.sha256,
        offset,
        length: toRead,
        eof: offset + toRead >= art.size,
        data_base64: buf.toString('base64'),
      };
    }
    throw Object.assign(Error('remote_op_unsupported:' + op), { status: 400, error_code: 'unsupported_op' });
  }

  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      sendJson(res, 200, { ok: true, runner_id: config.runner_id, version: REMOTE_BRANCH_PROTOCOL_VERSION });
      return;
    }
    if (req.method !== 'POST' || req.url !== '/rpc') {
      sendJson(res, 404, { ok: false, error_code: 'not_found', error: 'Not found' });
      return;
    }
    const reqAbort = new AbortController();
    req.on('close', () => { if (!res.writableEnded) reqAbort.abort(); });
    try {
      const raw = await readBodyLimited(req, MAX_REMOTE_RPC_BYTES);
      let body;
      try { body = JSON.parse(raw); } catch {
        sendJson(res, 400, { ok: false, error_code: 'invalid_json', error: 'Invalid JSON request body.' });
        return;
      }
      if (!isObj(body) || !verifySecret(body.token, expectedToken)) {
        sendJson(res, 401, { ok: false, error_code: 'auth_failed', error: 'Authentication failed.' });
        return;
      }
      const data = await handleOp(body, reqAbort.signal);
      sendJson(res, 200, { ok: true, data });
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 500;
      const error_code = String(err?.error_code || (status === 500 ? 'internal_error' : 'remote_error'));
      sendJson(res, status, { ok: false, error_code, error: String(err?.message || err) });
    }
  });

  return {
    config,
    store,
    recovered,
    server,
    async listen() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.listen.port, config.listen.host, () => {
          server.removeListener('error', reject);
          resolve();
        });
      });
      const addr = server.address();
      return { host: addr.address, port: addr.port, url: `http://${addr.address}:${addr.port}` };
    },
    async close() {
      if (closing) return;
      closing = true;
      for (const live of liveRuns.values()) live.abort.abort();
      for (const [id] of [...liveInteractions]) settleLiveInteraction(id, Error('runner_closed'));
      await Promise.allSettled([...liveRuns.values()].map(l => l.promise));
      await new Promise(resolve => server.close(() => resolve()));
      store.close();
    },
  };
}
