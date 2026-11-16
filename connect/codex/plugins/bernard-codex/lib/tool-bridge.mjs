import { createServer } from 'node:net';
import { mkdtempSync, chmodSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { nativeLaunch } from './native-launch.mjs';
import { StringDecoder } from 'node:string_decoder';

const failure = () => ({ success: false, contentItems: [{ type: 'inputText', text: 'Bernard tool bridge rejected the request or the tool is unavailable in this execution mode.' }] });

/** A private MCP front end for the same host-bound tools used by the executor.
 * Native metadata is only a correlation hint: execute must match it against
 * trusted native notifications before deriving any thread privileges. */
export async function createToolBridge({ definitions, execute, cwd, environment = process.env,
  maxFrameBytes = 16 * 1024 * 1024, maxActive = 16, approvedTools = [] } = {}) {
  if (typeof definitions !== 'function' || typeof execute !== 'function') throw Error('Tool bridge needs host definitions and executor callbacks.');
  const initialCatalog = await definitions();
  if (!Array.isArray(initialCatalog) || !Array.isArray(approvedTools) || new Set(approvedTools).size !== approvedTools.length ||
    approvedTools.some(name => typeof name !== 'string' || !initialCatalog.some(tool => tool.name === name)))
    throw Error('Tool bridge approvals must refer to its configured tools.');
  // Keep the extra suffix short: macOS Unix sockets have a small path limit.
  const directory = mkdtempSync(join(tmpdir(), 'bt-')); chmodSync(directory, 0o700);
  const endpoint = process.platform === 'win32' ? '\\\\.\\pipe\\bernard-tools-' + randomUUID() : join(directory, 's');
  const token = randomBytes(32).toString('hex'), expected = Buffer.from(token), sockets = new Set(), work = new Set();
  let closed = false, active = 0;
  const server = createServer(socket => {
    if (closed) { socket.destroy(); return; }
    sockets.add(socket); socket.on('error', () => {}); socket.setTimeout(10000, () => socket.destroy());
    let bytes = 0, input = '', handled = false; const decoder = new StringDecoder('utf8');
    const aborter = new AbortController();
    socket.on('close', () => { sockets.delete(socket); aborter.abort(); });
    const respond = value => {
      if (socket.destroyed) return;
      const line = JSON.stringify(value);
      socket.end(Buffer.byteLength(line) <= maxFrameBytes ? line + '\n' : JSON.stringify({ ok: false, code: 'BRIDGE_FRAME_LIMIT' }) + '\n');
    };
    socket.on('data', chunk => {
      if (handled) return;
      bytes += chunk.length;
      if (bytes > maxFrameBytes) { handled = true; respond({ ok: false, code: 'BRIDGE_FRAME_LIMIT' }); return; }
      input += decoder.write(chunk); const end = input.indexOf('\n'); if (end < 0) return;
      handled = true; socket.setTimeout(0);
      const task = (async () => {
        let request;
        try { request = JSON.parse(input.slice(0, end)); } catch { respond({ ok: false, code: 'BRIDGE_REQUEST_INVALID' }); return; }
        input = '';
        const supplied = typeof request.token === 'string' ? Buffer.from(request.token) : Buffer.alloc(0);
        if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) { respond({ ok: false, code: 'BRIDGE_AUTH_REQUIRED' }); return; }
        if (closed || active >= maxActive) { respond({ ok: false, code: 'BRIDGE_BUSY' }); return; }
        active++;
        try {
          const catalog = await definitions();
          if (!Array.isArray(catalog)) throw Error('Invalid tool definitions.');
          if (request.op === 'list') {
            const tools = catalog.map(tool => {
              if (typeof tool.name !== 'string' || !tool.inputSchema || typeof tool.inputSchema !== 'object') throw Error('Invalid tool definition.');
              return { name: tool.name, description: String(tool.description || tool.name), inputSchema: tool.inputSchema,
                ...(tool.annotations ? { annotations: tool.annotations } : {}) };
            });
            respond({ ok: true, value: { tools } }); return;
          }
          if (request.op !== 'call' || typeof request.tool !== 'string' || typeof request.callId !== 'string' ||
            !request.callId || request.callId.length > 300 || !catalog.some(tool => tool.name === request.tool)) {
            respond({ ok: true, value: failure() }); return;
          }
          if (!request.arguments || typeof request.arguments !== 'object' || Array.isArray(request.arguments)) { respond({ ok: true, value: failure() }); return; }
          const result = await execute({ tool: request.tool, arguments: request.arguments, callId: request.callId,
            ...(request.nativeMeta?{nativeMeta:request.nativeMeta}:{}) }, aborter.signal);
          if (!result || typeof result.success !== 'boolean' || !Array.isArray(result.contentItems)) throw Error('Invalid host tool result.');
          respond({ ok: true, value: result });
        } catch { respond({ ok: true, value: failure() }); }
        finally { active--; }
      })();
      work.add(task); void task.finally(() => work.delete(task)).catch(() => socket.destroy());
    });
  });
  try { await new Promise((resolve, reject) => { server.once('error', reject); server.listen(endpoint, resolve); }); }
  catch (error) { rmSync(directory, { recursive: true, force: true }); throw error; }
  if (process.platform !== 'win32') chmodSync(endpoint, 0o600);
  const launchEnvironment = Object.fromEntries(['PATH', 'PREFIX', 'TERMUX_VERSION', 'SHELL', 'LD_PRELOAD']
    .filter(key => typeof environment[key] === 'string').map(key => [key, environment[key]]));
  const launch = nativeLaunch(process.execPath, [fileURLToPath(new URL('./tool-bridge-stdio.mjs', import.meta.url))], launchEnvironment);
  return {
    config: { 'mcp_servers.bernard_branch': { command: launch.command, args: launch.args, cwd: cwd || process.cwd(),
      env: { ...launch.env, BERNARD_CODEX_TOOL_SOCKET: endpoint, BERNARD_CODEX_TOOL_TOKEN: token },
      enabled: true, tool_timeout_sec: 600,
      ...(approvedTools.length ? { tools: Object.fromEntries(approvedTools.map(name => [name, { approval_mode: 'approve' }])) } : {}) } },
    async close() {
      if (closed) return; closed = true;
      for (const socket of sockets) socket.destroy();
      await Promise.allSettled([...work]); await new Promise(resolve => server.close(resolve));
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
