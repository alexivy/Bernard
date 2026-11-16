import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer, request as httpRequest } from 'node:http';
import { fakeResponses } from '../../../../../core/agent/tests/fake-responses.ts';
import { CodexAppServer } from '../lib/app-server.mjs';
import { CodexSession, codexSessionRef } from '../lib/codex-session.mjs';

test('original Codex public sessions preserve branch history, native receipts and steering across restart', {
  skip: process.env.BERNARD_TEST_CODEX_PROTOCOL !== '1', timeout: 60000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'bernard-public-codex-')), home = join(root, 'home'), codexHome = join(home, '.codex');
  mkdirSync(codexHome, { recursive: true });
  let phase = 'business', nativeSession, releaseTool, toolStarted, compactCalls = 0;
  const counts = new Map(), toolCalls = [];
  const model = await fakeResponses(() => {
    const count = counts.get(phase) || 0; counts.set(phase, count + 1);
    if (count === 0 && phase !== 'resumed') return { tool: { name: 'bernard_probe', args: { phase } } };
    return { text: phase === 'review' ? 'INTERNAL_REVIEW_ONLY' : 'ORIGINAL_BUSINESS_ANSWER' };
  });
  const gateway = createServer(async (req, res) => {
    if (req.url === '/v1/responses/compact') {
      for await (const _ of req) {} compactCalls++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'synthetic-compact', object: 'response.compaction', created_at: 1,
        output: [{ type: 'compaction', encrypted_content: 'synthetic_opaque_compaction' }],
        usage: { input_tokens: 120, output_tokens: 30, total_tokens: 150 } })); return;
    }
    const outgoing = httpRequest(new URL(req.url, new URL(model.baseUrl).origin), { method: req.method, headers: req.headers }, response => { res.writeHead(response.statusCode, response.headers); response.pipe(res); });
    outgoing.on('error', () => res.writeHead(502).end()); req.pipe(outgoing);
  });
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
  const baseUrl = 'http://127.0.0.1:' + gateway.address().port + '/v1';
  writeFileSync(join(codexHome, 'config.toml'), `model="gpt-5.4"\nmodel_provider="synthetic"\nweb_search="disabled"\n[model_providers.synthetic]\nname="Synthetic local"\nbase_url=${JSON.stringify(baseUrl)}\nwire_api="responses"\nrequires_openai_auth=false\n[analytics]\nenabled=false\n`);
  const env = { PATH: process.env.PATH, HOME: home, CODEX_HOME: codexHome, TMPDIR: root, NO_PROXY: '127.0.0.1,localhost' };
  const makeClient = () => new CodexAppServer({ command: process.env.BERNARD_TEST_CODEX_COMMAND || 'codex', cwd: root, env,
    onTool: async params => {
      toolCalls.push({ threadId: params.threadId, turnId: params.turnId, callId: params.callId });
      if (phase === 'steering') { toolStarted?.(); await new Promise(resolve => { releaseTool = resolve; }); }
      return { success: true, contentItems: [{ type: 'inputText', text: 'synthetic tool succeeded' }] };
    } });
  let client = makeClient(), session = new CodexSession(client);
  const envelope = id => `[BERNARD_TEAM_DELIVERY ${id}]\nsynthetic complete envelope ${id}\n[/BERNARD_TEAM_DELIVERY ${id}]`;
  try {
    await client.start();
    const started = await session.startThread({ cwd: root, model: 'gpt-5.4', modelProvider: 'synthetic', approvalPolicy: 'never', sandbox: 'workspace-write',
      dynamicTools: [{ type: 'function', name: 'bernard_probe', description: 'Synthetic Bernard protocol test', inputSchema: { type: 'object', properties: { phase: { type: 'string' } }, required: ['phase'], additionalProperties: false } }] });
    const threadId = nativeSession = started.thread.id;
    const first = await session.runTurn({ threadId, input: [{ type: 'text', text: envelope(1) }], clientUserMessageId: 'synthetic-client-1' });
    assert.equal(first.status, 'completed'); assert.equal(first.text, 'ORIGINAL_BUSINESS_ANSWER');
    const query = { threadId, sessionRef: codexSessionRef(threadId), deliveries: [{ id: 1, clientId: 'synthetic-client-1', text: envelope(1) }] };
    const receipt = (await session.lookupReceipts(query)).get(1); assert.ok(receipt); assert.equal(receipt.session_id, threadId);
    const before = await client.request('thread/read', { threadId, includeTurns: true }), originalBytes = readFileSync(before.thread.path, 'utf8');
    phase = 'review'; const fork = await session.forkThread({ threadId });
    assert.equal(fork.thread.ephemeral, true); assert.notEqual(fork.thread.id, threadId); assert.ok(!fork.thread.path);
    const reviewed = await session.runTurn({ threadId: fork.thread.id, input: [{ type: 'text', text: 'SYNTHETIC_INTERNAL_REVIEW' }] });
    assert.equal(reviewed.status, 'completed'); assert.equal(reviewed.text, 'INTERNAL_REVIEW_ONLY');
    let unsubscribe; const requestsBeforeCompact = model.requests.length;
    const compacted = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { unsubscribe?.(); reject(Error('native compaction did not finish')); }, 10000);
      unsubscribe = client.subscribe(event => {
        if (event.params?.threadId !== fork.thread.id) return;
        if (event.method === 'turn/completed') { clearTimeout(timer); unsubscribe(); event.params.turn.status === 'completed' ? resolve() : reject(Error('native compaction failed')); }
      });
    });
    await session.compact(fork.thread.id); await compacted;
    assert.ok(compactCalls + model.requests.length > requestsBeforeCompact, 'native compaction must invoke the synthetic provider');
    assert.equal((await session.runTurn({ threadId: fork.thread.id, input: [{ type: 'text', text: 'SYNTHETIC_REVIEW_AFTER_COMPACTION' }] })).status, 'completed');
    const after = await client.request('thread/read', { threadId, includeTurns: true });
    assert.deepEqual(after.thread.turns, before.thread.turns); assert.equal(readFileSync(after.thread.path, 'utf8'), originalBytes);
    assert.ok(!JSON.stringify(after.thread.turns).includes('INTERNAL_REVIEW_ONLY'));
    phase = 'steering'; const beganTool = new Promise(resolve => { toolStarted = resolve; });
    const running = session.runTurn({ threadId, input: [{ type: 'text', text: envelope(2) }], clientUserMessageId: 'synthetic-client-2' });
    await beganTool;
    await assert.rejects(session.steer({ threadId, expectedTurnId: 'wrong-native-turn', input: [{ type: 'text', text: 'wrong target' }] }), { code: 'CODEX_REQUEST_REJECTED', effect: 'none' });
    const steered = await session.steer({ threadId, input: [{ type: 'text', text: envelope(3) }], clientUserMessageId: 'synthetic-client-3' });
    assert.equal(steered.turnId, session.activeTurnId(threadId)); releaseTool();
    assert.equal((await running).status, 'completed');
    const allQueries = { threadId, deliveries: [1, 2, 3].map(id => ({ id, clientId: 'synthetic-client-' + id, text: envelope(id) })) };
    assert.equal((await session.lookupReceipts(allQueries)).size, 3);
    await assert.rejects(session.steer({ threadId, expectedTurnId: steered.turnId, input: [{ type: 'text', text: 'late input' }] }), { code: 'CODEX_REQUEST_REJECTED', effect: 'none' });
    session.dispose(); await client.close(); client = makeClient(); session = new CodexSession(client); await client.start();
    await session.resumeThread({ threadId, approvalPolicy: 'never', sandbox: 'workspace-write' });
    assert.equal((await session.lookupReceipts(allQueries)).size, 3, 'persisted receipt markers must survive native process restart');
    phase = 'resumed'; const resumed = await session.runTurn({ threadId, input: [{ type: 'text', text: 'SYNTHETIC_RESUME' }] });
    assert.equal(resumed.status, 'completed'); assert.notEqual(resumed.turnId, first.turnId);
    const legacy = await session.startThread({ cwd: root, model: 'gpt-5.4', modelProvider: 'synthetic', historyMode: 'legacy', approvalPolicy: 'never', sandbox: 'workspace-write' });
    const legacyRun = await session.runTurn({ threadId: legacy.thread.id, input: [{ type: 'text', text: envelope(4) }], clientUserMessageId: 'synthetic-client-4' });
    assert.equal(legacyRun.status, 'completed');
    assert.equal((await session.lookupReceipts({ threadId: legacy.thread.id, deliveries: [{ id: 4, clientId: 'synthetic-client-4', text: envelope(4) }] })).size, 1);
    assert.ok(toolCalls.some(call => call.threadId === threadId)); assert.ok(toolCalls.some(call => call.threadId === fork.thread.id));
    assert.ok(toolCalls.every(call => call.turnId && call.callId));
    assert.ok(model.requests.every(request => !JSON.stringify(request.input).includes('wrong target')));
  } finally { releaseTool?.(); session.dispose(); await client.close(); gateway.closeAllConnections(); await new Promise(resolve => gateway.close(resolve)); await model.close(); }
});
