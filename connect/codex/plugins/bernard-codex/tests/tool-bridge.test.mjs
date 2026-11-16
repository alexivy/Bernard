import test from 'node:test';
import assert from 'node:assert/strict';
import { createConnection } from 'node:net';
import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { createToolBridge } from '../lib/tool-bridge.mjs';

const definition = { type: 'function', name: 'bernard_probe', description: 'Synthetic host tool', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false } };
function hostRequest(env, value) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(env.BERNARD_CODEX_TOOL_SOCKET); let input = '';
    socket.on('connect', () => socket.write(JSON.stringify(value) + '\n'));
    socket.on('error', reject); socket.on('data', bytes => { input += bytes; if (!input.includes('\n')) return; socket.destroy(); resolve(JSON.parse(input.split('\n')[0])); });
  });
}
function stdio(config) {
  const child = spawn(config.command, config.args, { cwd: config.cwd, env: { ...process.env, ...config.env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let input = '', serial = 0; const pending = new Map();
  child.stdout.on('data', bytes => { input += bytes; let end; while ((end = input.indexOf('\n')) >= 0) {
    const message = JSON.parse(input.slice(0, end)); input = input.slice(end + 1); const callback = pending.get(message.id); if (callback) { pending.delete(message.id); message.error ? callback.reject(message.error) : callback.resolve(message.result); }
  } });
  return { child, request(method, params) { return new Promise((resolve, reject) => { const id = ++serial; pending.set(id, { resolve, reject }); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); }); },
    close() { child.stdin.end(); child.kill('SIGTERM'); return new Promise(resolve => child.exitCode !== null ? resolve() : child.once('exit', resolve)); } };
}

test('private tool bridge requires its capability and enforces the current host tool catalog', async () => {
  const calls = []; let allowed = true;
  const bridge = await createToolBridge({ definitions: () => allowed ? [definition] : [], approvedTools: ['bernard_probe'], environment: { SYNTHETIC_SECRET: 'must-not-copy' },
    execute: async params => { calls.push(params); return { success: true, contentItems: [{ type: 'inputText', text: 'host result' }] }; } });
  const config = bridge.config['mcp_servers.bernard_branch'], env = config.env;
  try {
    assert.ok(!JSON.stringify(config).includes('must-not-copy'));
    assert.equal(config.default_tools_approval_mode, undefined); assert.deepEqual(config.tools, { bernard_probe: { approval_mode: 'approve' } });
    if (process.platform !== 'win32') assert.equal(statSync(env.BERNARD_CODEX_TOOL_SOCKET).mode & 0o777, 0o600);
    assert.equal((await hostRequest(env, { token: 'wrong', op: 'list' })).code, 'BRIDGE_AUTH_REQUIRED');
    assert.equal((await hostRequest(env, { token: env.BERNARD_CODEX_TOOL_TOKEN, op: 'list' })).value.tools[0].name, 'bernard_probe');
    const request = { token: env.BERNARD_CODEX_TOOL_TOKEN, op: 'call', tool: 'bernard_probe', arguments: { text: 'synthetic' }, callId: 'native-call', threadId: 'forged-thread', taskId: 'forged-task' };
    assert.equal((await hostRequest(env, request)).value.success, true);
    assert.deepEqual(calls[0], { tool: 'bernard_probe', arguments: { text: 'synthetic' }, callId: 'native-call' });
    allowed = false;
    assert.equal((await hostRequest(env, request)).value.success, false); assert.equal(calls.length, 1);
  } finally { await bridge.close(); }
  await assert.rejects(createToolBridge({ definitions: () => [definition], execute: async () => {}, approvedTools: ['unselected'] }), /configured tools/);
});

test('MCP stdio reuses the host callback and converts text and image outputs without business identity arguments', async () => {
  const calls = [], bridge = await createToolBridge({ definitions: () => [definition], execute: async params => {
    calls.push(params); return { success: true, contentItems: [{ type: 'inputText', text: '中文结果' }, { type: 'inputImage', imageUrl: 'data:image/png;base64,c3ludGhldGlj' }] };
  } });
  const peer = stdio(bridge.config['mcp_servers.bernard_branch']);
  try {
    const initialized = await peer.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'synthetic-test', version: '1' } });
    assert.equal(initialized.serverInfo.name, 'bernard-branch-tools');
    assert.equal((await peer.request('tools/list', {})).tools[0].name, 'bernard_probe');
    const output = await peer.request('tools/call', { name: 'bernard_probe', arguments: { text: 'synthetic' } });
    assert.equal(output.isError, false); assert.equal(output.content[0].text, '中文结果'); assert.equal(output.content[1].type, 'image');
    assert.equal(calls.length, 1); assert.ok(calls[0].callId); assert.equal(calls[0].threadId, undefined); assert.equal(calls[0].taskId, undefined);
    await assert.rejects(peer.request('unavailable', {}), error => error.code === -32601);
  } finally { await peer.close(); await bridge.close(); }
});
