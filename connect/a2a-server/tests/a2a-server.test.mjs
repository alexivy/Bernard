import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createNetServer } from 'node:net';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { TaskStore } from '../../../core/agent/src/store.ts';
import { MainIngress } from '../../../core/agent/runtime/main-ingress.ts';
import { UpstreamIngress } from '../../../core/agent/runtime/upstream-ingress.ts';
import { createA2AServer } from '../lib/server.mjs';
import { createBrokerClient } from '../lib/broker-client.mjs';

const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII=';

async function createTestHarness(onMainRun, { syncWaitMs = 5000 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'bernard-a2a-test-'));
  const stateDir = join(dir, 'state');
  const socketPath = join(dir, 'broker.sock');
  const a2aToken = 'a2a-internal-capability-token-0123456789';
  const peerToken = 'peer-secret-token-0123456789abcdef';

  const store = new TaskStore(join(dir, 'tasks.sqlite'), dir, join(dir, 'branch'));
  const upstream = new UpstreamIngress({
    store,
    stateDir,
    memoryRoot: join(dir, 'Bernard'),
    a2aToken,
    instanceId: 'test-bernard',
  });

  const selectedScopes = [];
  const recordedRuns = [];
  let activeIngress;

  const runner = {
    async state() { return { sessionId: 'sess-one', sessionFile: join(dir, 'one.jsonl') }; },
    async select(scope) { selectedScopes.push(scope); },
    async close() {},
    async control() { return { ok: true }; },
    async run(command, emit) {
      const idx = recordedRuns.length;
      recordedRuns.push({ message: command.message, images: command.images || [] });
      emit({ type: 'agent_start' });
      const outcome = await onMainRun({ index: idx, command, upstream, ingress: activeIngress });
      const text = outcome?.text ?? 'ok';
      emit({ type: 'agent_end', messages: [{ role: 'assistant', content: [{ type: 'text', text }] }] });
      emit({ type: 'agent_settled' });
      return text;
    },
  };

  let currentBinding;
  const ingress = new MainIngress({
    db: store.db,
    root: dir,
    token: 'main-ingress-token-0123456789abcdef',
    project: 'bernard',
    routes: [{ channel: 'feishu:owner', origin: 'feishu:owner' }],
    runner,
    prepare(_route, _prompt, binding) {
      currentBinding = binding;
      activeIngress.beginExecution(binding.execution);
    },
    validatePrompt(id) {
      return { ok: true, session_id: 'sess-one', turn_id: `entry-${id}` };
    },
    deliver: async () => {},
    onUpstreamApproved: (turnId, routeChannel, finalText, isReview) => upstream.onMainTurnApproved(turnId, routeChannel, finalText, isReview),
    onUpstreamReview: (turnId, routeChannel, taskId) => upstream.bindReviewTurn(turnId, routeChannel, taskId),
    onUpstreamFailed: (turnId, routeChannel, error) => upstream.onMainTurnFailed(turnId, routeChannel, error),
  });
  activeIngress = ingress;
  // Auto-seal every turn in this lightweight harness
  const origRun = runner.run.bind(runner);
  runner.run = async (command, emit) => {
    const text = await origRun(command, emit);
    if (currentBinding) {
      ingress.publishPreview(currentBinding.execution, {
        op: 'main_stream',
        action: 'seal_final',
        input_version: 1,
        entry: `entry-${currentBinding.id}`,
        text,
      });
    }
    return text;
  };

  upstream.bind({ main: ingress, artifacts: ingress.artifacts });

  const sockServer = createNetServer(sock => {
    let buf = '';
    sock.on('data', async chunk => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const req = JSON.parse(line);
          const data = await upstream.handleRpc(req);
          sock.write(JSON.stringify({ ok: true, data }) + '\n');
        } catch (err) {
          sock.write(JSON.stringify({ ok: false, error: err?.message || String(err) }) + '\n');
        }
      }
    });
  });
  await new Promise(resolve => sockServer.listen(socketPath, resolve));

  const broker = createBrokerClient({ socketPath, token: a2aToken });
  const a2a = createA2AServer({
    config: {
      enabled: true,
      host: '127.0.0.1',
      port: 0,
      syncWaitMs,
      socket: socketPath,
      instanceName: 'Test Bernard',
      peers: [{ id: 'agent-alpha', name: 'Agent Alpha', token: peerToken }],
      agentCardOverrides: {},
    },
    broker,
  });
  const { port } = await a2a.listen();
  const baseUrl = `http://127.0.0.1:${port}`;

  async function rpc(method, params, token = peerToken) {
    const res = await fetch(`${baseUrl}/`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params }),
    });
    return { status: res.status, json: await res.json() };
  }

  return {
    baseUrl,
    peerToken,
    rpc,
    upstream,
    recordedRuns,
    selectedScopes,
    async close() {
      await a2a.close();
      await ingress.close();
      await new Promise(resolve => sockServer.close(resolve));
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('Agent Card, Bearer auth, sync message/send, inline image+file parts, and One Session', async () => {
  const h = await createTestHarness(async ({ command }) => {
    assert.match(command.message, /\[BERNARD_A2A_REQUEST\]/);
    assert.match(command.message, /Agent Alpha/);
    return { text: `收到并已处理：images=${(command.images || []).length}` };
  });

  try {
    // 1. Agent Card
    const cardRes = await fetch(`${h.baseUrl}/.well-known/agent-card.json`);
    assert.equal(cardRes.status, 200);
    const card = await cardRes.json();
    assert.equal(card.protocolVersion, '0.3.0');
    assert.equal(card.capabilities.streaming, true);
    assert.equal(card.capabilities.pushNotifications, false);
    assert.match(card.name, /Test Bernard/);

    // 2. Unauthorized rejected
    const unauth = await h.rpc('message/send', { message: { kind: 'message', messageId: 'm0', role: 'user', parts: [{ kind: 'text', text: 'hi' }] } }, 'wrong-token');
    assert.equal(unauth.status, 401);

    // 3. Reject remote file URI (SSRF boundary)
    const uriRes = await h.rpc('message/send', {
      message: {
        kind: 'message',
        messageId: 'm-uri',
        role: 'user',
        parts: [{ kind: 'file', file: { name: 'x.txt', mimeType: 'text/plain', uri: 'http://169.254.169.254/latest' } }],
      },
    });
    assert.equal(uriRes.status, 200);
    assert.ok(uriRes.json.error, 'remote URI must be rejected');

    // 4. Sync message/send with text + PNG image + inline text file
    const fileContent = Buffer.from('hello from external agent file', 'utf8').toString('base64');
    const sendRes = await h.rpc('message/send', {
      message: {
        kind: 'message',
        messageId: 'm1',
        role: 'user',
        contextId: 'ctx-1',
        parts: [
          { kind: 'text', text: '请帮我分析这张图和日志' },
          { kind: 'file', file: { name: 'shot.png', mimeType: 'image/png', bytes: TINY_PNG_B64 } },
          { kind: 'file', file: { name: 'app.log', mimeType: 'text/plain', bytes: fileContent } },
        ],
      },
    });
    assert.equal(sendRes.status, 200);
    assert.equal(sendRes.json.error, undefined);
    const task = sendRes.json.result;
    assert.equal(task.kind, 'task');
    assert.equal(task.contextId, 'ctx-1');
    assert.equal(task.status.state, 'completed');
    assert.match(task.status.message.parts[0].text, /images=1/);

    // Verify image was passed to main and both files persisted on disk
    assert.equal(h.recordedRuns.length, 1);
    assert.equal(h.recordedRuns[0].images.length, 1);
    assert.equal(h.recordedRuns[0].images[0].mimeType, 'image/png');
    const pathMatches = [...h.recordedRuns[0].message.matchAll(/"local_path":"([^"]+)"/g)].map(m => m[1]);
    assert.equal(pathMatches.length, 2);
    for (const p of pathMatches) assert.equal(existsSync(p), true);

    // Verify One Session scope
    assert.deepEqual(h.selectedScopes, ['main']);

    // 5. tasks/get reads durable broker state
    const getRes = await h.rpc('tasks/get', { id: task.id });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.json.result.status.state, 'completed');
    assert.match(getRes.json.result.status.message.parts[0].text, /images=1/);
  } finally {
    await h.close();
  }
});

test('input-required question flow, message/stream SSE with artifact, and tasks/cancel', async () => {
  let latestWorkId = '';
  const h = await createTestHarness(async ({ command, upstream }) => {
    const match = /"work_id":"([^"]+)"/.exec(command.message);
    latestWorkId = match[1];
    const work = upstream.getWork(latestWorkId);

    if (command.message.includes('NEED_CLARIFY')) {
      upstream.reportFromMain('turn-q', work.route_channel, 'call-q1', {
        op: 'question',
        work_id: latestWorkId,
        message: '请问要输出中文还是英文？',
      });
      return { text: '' };
    }
    if (command.message.includes('中文即可')) {
      upstream.reportFromMain('turn-a', work.route_channel, 'call-art1', {
        op: 'artifact',
        work_id: latestWorkId,
        message: '已生成中文报告',
        candidate: { title: '分析报告', summary: '简要结论', format: 'markdown', content: '# 报告正文\n一切正常。' },
      });
      upstream.reportFromMain('turn-a', work.route_channel, 'call-done1', {
        op: 'complete',
        work_id: latestWorkId,
        message: '中文报告已交付。',
      });
      return { text: '' };
    }
    if (command.message.includes('LONG_STREAM')) {
      setTimeout(() => {
        upstream.reportFromMain('turn-s', work.route_channel, 'call-p1', {
          op: 'progress',
          work_id: latestWorkId,
          message: '正在分析中...',
        });
      }, 40);
      setTimeout(() => {
        upstream.reportFromMain('turn-s', work.route_channel, 'call-art2', {
          op: 'artifact',
          work_id: latestWorkId,
          message: '产出 HTML',
          candidate: { title: '看板', summary: '仪表盘', format: 'html', entry: 'index.html', files: { 'index.html': '<h1>OK</h1>' } },
        });
      }, 80);
      setTimeout(() => {
        upstream.reportFromMain('turn-s', work.route_channel, 'call-done2', {
          op: 'complete',
          work_id: latestWorkId,
          message: '流式任务完成。',
        });
      }, 120);
      return { text: '' };
    }
    if (command.message.includes('STAY_RUNNING')) {
      return { text: '' };
    }
    return { text: 'done' };
  }, { syncWaitMs: 300 });

  try {
    // 1. Question -> input-required -> reply with same taskId -> completed + artifact
    const qRes = await h.rpc('message/send', {
      message: { kind: 'message', messageId: 'q1', role: 'user', contextId: 'ctx-q', parts: [{ kind: 'text', text: 'NEED_CLARIFY' }] },
    });
    const qTask = qRes.json.result;
    assert.equal(qTask.status.state, 'input-required');
    assert.match(qTask.status.message.parts[0].text, /中文还是英文/);

    const aRes = await h.rpc('message/send', {
      message: { kind: 'message', messageId: 'q2', role: 'user', taskId: qTask.id, contextId: 'ctx-q', parts: [{ kind: 'text', text: '中文即可' }] },
    });
    const aTask = aRes.json.result;
    assert.equal(aTask.status.state, 'completed');
    assert.match(aTask.status.message.parts[0].text, /中文报告已交付/);
    assert.equal(aTask.artifacts.length, 1);
    assert.equal(aTask.artifacts[0].name, '分析报告');

    // 2. message/stream SSE
    const sseRes = await fetch(`${h.baseUrl}/`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${h.peerToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'sse-1',
        method: 'message/stream',
        params: {
          message: { kind: 'message', messageId: 's1', role: 'user', contextId: 'ctx-s', parts: [{ kind: 'text', text: 'LONG_STREAM' }] },
        },
      }),
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/);
    const rawSse = await sseRes.text();
    const events = rawSse
      .split('\n\n')
      .map(block => block.trim())
      .filter(Boolean)
      .map(block => JSON.parse(block.replace(/^data:\s*/, '')).result);
    assert.ok(events.some(e => e.kind === 'task' && e.status.state === 'working'));
    assert.ok(events.some(e => e.kind === 'status-update' && e.status.state === 'working' && e.status.message?.parts?.[0]?.text.includes('正在分析中')));
    assert.ok(events.some(e => e.kind === 'artifact-update' && e.artifact.name === '看板'));
    assert.ok(events.some(e => e.kind === 'status-update' && e.final === true && e.status.state === 'completed'));

    // 3. Long task sync timeout returns working, then tasks/cancel transitions to canceled
    const stayRes = await h.rpc('message/send', {
      message: { kind: 'message', messageId: 'c1', role: 'user', parts: [{ kind: 'text', text: 'STAY_RUNNING' }] },
    });
    const stayTask = stayRes.json.result;
    assert.equal(stayTask.status.state, 'working');

    const cancelRes = await h.rpc('tasks/cancel', { id: stayTask.id });
    assert.equal(cancelRes.json.result.status.state, 'canceled');

    // Cancel again -> taskNotCancelable error
    const cancelAgain = await h.rpc('tasks/cancel', { id: stayTask.id });
    assert.ok(cancelAgain.json.error);
  } finally {
    await h.close();
  }
});
