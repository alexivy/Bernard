#!/usr/bin/env node
// Dependency-free stdio MCP transport. All task execution stays in the existing broker.
import { TOOLS, callTool, instructions } from '../lib/tools.mjs';
import { loadConfig, ROOT } from '../lib/config.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sanitize } from '../lib/context.mjs';

process.umask(0o077);
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
let initialized = false, input = Buffer.alloc(0), active = 0;
const pending = new Map();
const send = value => {
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text) > 2000000) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: value.id ?? null,
      error: { code: -32001, message: '响应过大，请缩小查询或分页读取。' } }) + '\n');
  } else process.stdout.write(text + '\n');
};
const error = (id, code, message, data) => send({ jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data ? { data } : {}) } });
async function handle(message) {
  if (!message || Array.isArray(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string')
    return error(message?.id, -32600, 'Invalid Request');
  if (message.method === 'notifications/cancelled') {
    pending.get(message.params?.requestId)?.abort(); return;
  }
  if (message.id === undefined) return;
  const id = message.id;
  if (message.method === 'initialize') {
    if (initialized) return error(id, -32600, 'Already initialized');
    const config = loadConfig();
    const result = { protocolVersion: versions.includes(message.params?.protocolVersion) ? message.params.protocolVersion : versions[0],
      capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'bernard-codex', version },
      instructions: await instructions(config) };
    initialized = true; send({ jsonrpc: '2.0', id, result }); return;
  }
  if (!initialized) return error(id, -32002, 'Server not initialized');
  if (message.method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
  if (message.method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
  if (message.method === 'resources/list') return send({ jsonrpc: '2.0', id, result: {
    resources: [{ uri: 'bernard://bernard-mem/entry', name: 'Bernard-mem instance entry', mimeType: 'text/plain' }] } });
  if (message.method === 'resources/templates/list') return send({ jsonrpc: '2.0', id, result: { resourceTemplates: [] } });
  if (message.method === 'resources/read') {
    if (message.params?.uri !== 'bernard://bernard-mem/entry') return error(id, -32602, 'Unknown resource');
    return send({ jsonrpc: '2.0', id, result: { contents: [{ uri: message.params.uri,
      mimeType: 'text/plain', text: await instructions(loadConfig()) }] } });
  }
  if (message.method !== 'tools/call') return error(id, -32601, 'Method not found');
  if (active >= 16 || pending.has(id)) return error(id, -32000, 'Too many or duplicate pending requests');
  const controller = new AbortController(); pending.set(id, controller); active++;
  try {
    const result = await callTool(loadConfig(), message.params?.name, message.params?.arguments ?? {}, String(id), controller.signal);
    if (!controller.signal.aborted) send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false } });
  } catch (e) {
    if (!controller.signal.aborted) send({ jsonrpc: '2.0', id, result: { isError: true,
      content: [{ type: 'text', text: JSON.stringify({ error: { code: e.code || 'ADAPTER_ERROR', message: sanitize(String(e.message), 1800).text,
        retryable: false, effect: 'unknown', recovery: '核对参数、接入配置或服务状态；不要盲目重试写入。', ...(e.context || {}) } }) }] } });
  } finally { pending.delete(id); active--; }
}
process.stdin.on('data', chunk => {
  input = Buffer.concat([input, chunk]);
  if (input.length > 1000000) { error(null, -32600, 'Input too large'); process.exit(1); }
  let index;
  while ((index = input.indexOf(10)) >= 0) {
    const line = input.subarray(0, index); input = input.subarray(index + 1);
    if (!line.toString('utf8').trim()) continue;
    let message;
    try { message = JSON.parse(line.toString('utf8')); } catch { error(null, -32700, 'Parse error'); continue; }
    void handle(message).catch(e => error(message.id, -32603, 'Plugin initialization or request failed: ' + sanitize(String(e.message), 1800).text,
      { code: e.code || 'PLUGIN_INITIALIZATION_FAILED', recovery: '检查插件配置、规则文件及后端版本契约；修复后重新连接。' }));
  }
});
process.stdin.on('end', () => { for (const controller of pending.values()) controller.abort(); });
