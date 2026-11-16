#!/usr/bin/env node
import { createConnection } from 'node:net';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';

process.umask(0o077);
const endpoint = process.env.BERNARD_CODEX_TOOL_SOCKET, token = process.env.BERNARD_CODEX_TOOL_TOKEN;
const maxBytes = 16 * 1024 * 1024, peerId = randomUUID(), pending = new Map(), versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
let initialized = false;
const send = value => {
  const line = JSON.stringify(value);
  process.stdout.write((Buffer.byteLength(line) <= maxBytes ? line : JSON.stringify({ jsonrpc: '2.0', id: value.id ?? null, error: { code: -32001, message: 'Bernard tool response is too large.' } })) + '\n');
};
const error = (id, code, message) => send({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
function hostRequest(request, signal) {
  return new Promise((resolve, reject) => {
    if (!endpoint || !token || signal?.aborted) { reject(Error('Bridge unavailable.')); return; }
    const socket = createConnection(endpoint); let input = '', bytes = 0, settled = false; const decoder = new StringDecoder('utf8');
    const finish = (failure, value) => {
      if (settled) return; settled = true; signal?.removeEventListener('abort', abort); socket.destroy(); failure ? reject(failure) : resolve(value);
    };
    const abort = () => finish(Error('Bridge call cancelled.'));
    signal?.addEventListener('abort', abort, { once: true });
    socket.on('error', () => finish(Error('Bridge disconnected.')));
    socket.on('close', () => { if (!settled) finish(Error('Bridge response missing.')); });
    socket.on('connect', () => {
      const line = JSON.stringify({ ...request, token });
      if (Buffer.byteLength(line) > maxBytes) finish(Error('Bridge request too large.'));
      else socket.write(line + '\n');
    });
    socket.on('data', chunk => {
      bytes += chunk.length; if (bytes > maxBytes) { finish(Error('Bridge response too large.')); return; }
      input += decoder.write(chunk); const end = input.indexOf('\n'); if (end < 0) return;
      try { const result = JSON.parse(input.slice(0, end)); result.ok ? finish(undefined, result.value) : finish(Error('Bridge rejected request.')); }
      catch { finish(Error('Bridge response invalid.')); }
    });
  });
}
function mcpContent(items) {
  return items.map(item => {
    if (item.type === 'inputText') return { type: 'text', text: String(item.text || '') };
    const url = item.type === 'inputImage' ? item.imageUrl : item.type === 'inputAudio' ? item.audioUrl : undefined;
    const match = typeof url === 'string' && /^data:([^;,]+);base64,([\s\S]*)$/.exec(url);
    if (match) return { type: item.type === 'inputImage' ? 'image' : 'audio', mimeType: match[1], data: match[2] };
    if (typeof url === 'string') return { type: 'text', text: url };
    return { type: 'text', text: 'Unsupported Bernard tool output.' };
  });
}
async function handle(message) {
  if (!message || Array.isArray(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return error(message?.id, -32600, 'Invalid request.');
  if (message.method === 'notifications/cancelled') { pending.get(message.params?.requestId)?.abort(); return; }
  if (message.id === undefined) return;
  const id = message.id;
  if (message.method === 'initialize') {
    if (initialized) return error(id, -32600, 'Already initialized.');
    if (!endpoint || !token) return error(id, -32002, 'Bernard tool bridge is unavailable.');
    initialized = true; send({ jsonrpc: '2.0', id, result: { protocolVersion: versions.includes(message.params?.protocolVersion) ? message.params.protocolVersion : versions[0],
      capabilities: { tools: {} }, serverInfo: { name: 'bernard-branch-tools', version: '0.1.0' } } }); return;
  }
  if (!initialized) return error(id, -32002, 'Server not initialized.');
  if (message.method === 'ping') { send({ jsonrpc: '2.0', id, result: {} }); return; }
  if (!['tools/list', 'tools/call'].includes(message.method)) return error(id, -32601, 'Method not found.');
  if (pending.has(id) || pending.size >= 16) return error(id, -32000, 'Too many or duplicate active requests.');
  const controller = new AbortController(); pending.set(id, controller);
  try {
    const result = await hostRequest(message.method === 'tools/list' ? { op: 'list' } : {
      op: 'call', tool: message.params?.name, arguments: message.params?.arguments ?? {}, callId: peerId + ':' + String(id),
      ...(message.params?._meta?{nativeMeta:message.params._meta}:{}),
    }, controller.signal);
    if (controller.signal.aborted) return;
    send({ jsonrpc: '2.0', id, result: message.method === 'tools/list' ? result : { content: mcpContent(result.contentItems || []), isError: !result.success } });
  } catch {
    if (!controller.signal.aborted) {
      if (message.method === 'tools/list') error(id, -32001, 'Bernard tool catalog is unavailable.');
      else send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'Bernard tool call could not be completed. Its effect may be unknown; do not blindly retry writes.' }] } });
    }
  } finally { pending.delete(id); }
}
const decoder = new StringDecoder('utf8'); let input = '';
process.stdin.on('data', chunk => {
  input += decoder.write(chunk);
  let end;
  while ((end = input.indexOf('\n')) >= 0) {
    const line = input.slice(0, end); input = input.slice(end + 1);
    if (Buffer.byteLength(line) > maxBytes) { error(null, -32600, 'Input too large.'); process.exitCode = 1; process.stdin.destroy(); return; }
    if (!line.trim()) continue;
    let message;
    try { message = JSON.parse(line); } catch { error(null, -32700, 'Parse error.'); continue; }
    void handle(message).catch(() => error(message.id, -32603, 'Bernard MCP request failed.'));
  }
  if (Buffer.byteLength(input) > maxBytes) { error(null, -32600, 'Input too large.'); process.exitCode = 1; process.stdin.destroy(); }
});
process.stdin.on('end', () => { for (const controller of pending.values()) controller.abort(); });
