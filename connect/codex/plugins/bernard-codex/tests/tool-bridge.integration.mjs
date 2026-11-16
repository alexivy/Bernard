import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fakeResponses } from '../../../../../core/agent/tests/fake-responses.ts';
import { CodexAppServer } from '../lib/app-server.mjs';
import { CodexSession } from '../lib/codex-session.mjs';
import { createToolBridge } from '../lib/tool-bridge.mjs';

test('an existing native legacy thread resumes with self-owned MCP tools without rewriting its history or template', {
  skip: process.env.BERNARD_TEST_CODEX_PROTOCOL !== '1', timeout: 45000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'bernard-codex-mcp-')), home = join(root, 'home'), codexHome = join(home, '.codex');
  mkdirSync(codexHome, { recursive: true });
  let phase = 'legacy', count = 0, callbackCalls = 0, toolsSeen = [], toolName, searchOutput, toolOutput;
  const model = await fakeResponses(payload => {
    if (phase === 'legacy') return { text: 'ORIGINAL_LEGACY_CONTEXT' };
    searchOutput = payload.input.filter(item => item.type === 'tool_search_output');
    toolOutput = payload.input.filter(item => item.type === 'function_call_output');
    const namespace = searchOutput.flatMap(item => item.tools || []).find(tool => tool.type === 'namespace' && tool.tools?.some(item => item.name === 'bernard_probe'));
    const selected = namespace?.tools.find(tool => tool.name === 'bernard_probe') || (payload.tools || []).find(tool => tool.name?.includes('bernard_probe'));
    toolsSeen = (payload.tools || []).map(tool => tool.name || tool);
    if (count++ === 0) return { toolSearch: { query: 'bernard_probe', limit: 1 } };
    if (selected && !payload.input.some(item => item.type === 'function_call' && item.name === selected.name)) {
      toolName = selected.name; return { tool: { name: selected.name, ...(namespace ? { namespace: namespace.name } : {}), args: { text: 'synthetic input' } } };
    }
    return { text: 'RESUMED_WITH_BERNARD_TOOLS' };
  });
  writeFileSync(join(codexHome, 'config.toml'), `model="gpt-5.4"\nmodel_provider="synthetic"\nweb_search="disabled"\n[model_providers.synthetic]\nname="Synthetic local"\nbase_url=${JSON.stringify(model.baseUrl)}\nwire_api="responses"\nrequires_openai_auth=false\n[analytics]\nenabled=false\n`);
  const env = { PATH: process.env.PATH, HOME: home, CODEX_HOME: codexHome, TMPDIR: root, NO_PROXY: '127.0.0.1,localhost' };
  const makeClient = () => new CodexAppServer({ command: process.env.BERNARD_TEST_CODEX_COMMAND || 'codex', cwd: root, env });
  let client = makeClient(), session = new CodexSession(client), bridge;
  try {
    await client.start();
    const original = await session.startThread({ cwd: root, model: 'gpt-5.4', modelProvider: 'synthetic', historyMode: 'legacy', approvalPolicy: 'never', sandbox: 'workspace-write' });
    const threadId = original.thread.id;
    assert.equal((await session.runTurn({ threadId, input: [{ type: 'text', text: 'SYNTHETIC_EXISTING_CLI_THREAD' }] })).status, 'completed');
    const before = await client.request('thread/read', { threadId, includeTurns: true });
    session.dispose(); await client.close();
    bridge = await createToolBridge({ cwd: root, environment: env, approvedTools: ['bernard_probe'],
      definitions: () => [{ type: 'function', name: 'bernard_probe', description: 'Self-owned Bernard test tool', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false } }],
      execute: async params => { assert.equal(params.tool, 'bernard_probe'); assert.deepEqual(params.arguments, { text: 'synthetic input' }); callbackCalls++;
        return { success: true, contentItems: [{ type: 'inputText', text: 'synthetic host tool result' }] }; } });
    phase = 'mcp'; client = makeClient(); session = new CodexSession(client); await client.start();
    const resumed = await session.resumeThread({ threadId, cwd: root, approvalPolicy: 'never', sandbox: 'workspace-write', config: bridge.config });
    assert.equal(resumed.thread.id, threadId);
    const result = await session.runTurn({ threadId, input: [{ type: 'text', text: 'SYNTHETIC_CONTINUE_WITH_BERNARD_PLUGIN' }] });
    assert.equal(result.status, 'completed'); assert.equal(result.text, 'RESUMED_WITH_BERNARD_TOOLS');
    assert.equal(callbackCalls, 1, 'native tool catalog: ' + JSON.stringify(toolsSeen) + ' search output: ' + JSON.stringify(searchOutput) + ' tool output: ' + JSON.stringify(toolOutput));
    assert.match(toolName, /bernard_probe/);
    const after = await client.request('thread/read', { threadId, includeTurns: true });
    assert.equal(after.thread.id, threadId); assert.deepEqual(after.thread.turns[0], before.thread.turns[0]);
    assert.ok(JSON.stringify(after.thread.turns).includes('ORIGINAL_LEGACY_CONTEXT'));
    assert.ok(model.requests.filter((_request, i) => i > 0).every(request => JSON.stringify(request.input).includes('ORIGINAL_LEGACY_CONTEXT')));
  } finally { session.dispose(); await client.close(); await bridge?.close(); await model.close(); }
});
