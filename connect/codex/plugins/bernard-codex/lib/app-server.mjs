import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { nativeLaunch } from './native-launch.mjs';

export class CodexProtocolError extends Error {
  constructor(code, message, details = {}) { super(message); this.name = 'CodexProtocolError'; this.code = code; Object.assign(this, details); }
}
const aborted = () => new CodexProtocolError('CODEX_ABORTED', 'Codex request aborted.', { effect: 'unknown' });

/** Stdio transport for the unmodified public Codex App Server protocol.
 * It does not load credentials, alter native templates, or retain transcripts. */
export class CodexAppServer {
  constructor({ command = 'codex', args = [], cwd, env = process.env, spawnProcess = spawn,
    onTool, onRequest, onEvent, onStderr, requestTimeoutMs = 30000,
    maxMessageBytes = 16 * 1024 * 1024, closeTimeoutMs = 5000 } = {}) {
    Object.assign(this, { command, args, cwd, env, spawnProcess, onTool, onRequest, onStderr,
      requestTimeoutMs, maxMessageBytes, closeTimeoutMs });
    this.listeners = new Set(onEvent ? [onEvent] : []); this.pending = new Map(); this.toolCalls = new Map();
    this.serial = 0; this.closed = false; this.started = false; this.child = undefined;
  }
  get connected() { return this.started && !this.closed; }
  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  async start() {
    if (this.starting) return this.starting;
    if (this.closed) throw new CodexProtocolError('CODEX_CLOSED', 'Codex App Server is closed.', { effect: 'none' });
    this.starting = this._start(); return this.starting;
  }
  async _start() {
    const launch = nativeLaunch(this.command, [...this.args, 'app-server', '--stdio'], this.env);
    const child = this.child = this.spawnProcess(launch.command, launch.args, {
      cwd: this.cwd, env: launch.env, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32',
    });
    this.exited = new Promise(resolve => { this.resolveExit = resolve; });
    const decoder = new StringDecoder('utf8'); let buffer = '';
    child.stdout.on('data', bytes => {
      if (this.closed) return;
      buffer += decoder.write(bytes);
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        if (Buffer.byteLength(line) > this.maxMessageBytes) { this._fail(new CodexProtocolError('CODEX_FRAME_LIMIT', 'Codex protocol frame exceeds the configured limit.', { effect: 'unknown' })); return; }
        if (!line.trim()) continue;
        let message;
        try { message = JSON.parse(line); } catch {
          this._fail(new CodexProtocolError('CODEX_PROTOCOL_INVALID', 'Codex emitted invalid protocol JSON.', { effect: 'unknown' })); return;
        }
        this._message(message);
      }
      if (Buffer.byteLength(buffer) > this.maxMessageBytes) this._fail(new CodexProtocolError('CODEX_FRAME_LIMIT', 'Codex protocol frame exceeds the configured limit.', { effect: 'unknown' }));
    });
    child.stderr.on('data', bytes => { try { this.onStderr?.(bytes.toString('utf8')); } catch { /* Diagnostics do not change transport state. */ } });
    child.stdin.on('error', () => this._fail(new CodexProtocolError('CODEX_DISCONNECTED', 'Codex App Server input disconnected.', { effect: 'unknown' })));
    child.on('error', () => this._fail(new CodexProtocolError('CODEX_LAUNCH_FAILED', 'Codex App Server could not be started.', { effect: 'none' })));
    child.on('exit', (code, signal) => {
      this.resolveExit?.({ code, signal });
      this._fail(new CodexProtocolError('CODEX_DISCONNECTED', 'Codex App Server exited.', { effect: 'unknown', exitCode: code, signal }));
    });
    try {
      const result = await this.request('initialize', { clientInfo: { name: 'bernard_executor', version: '0.1.0' }, capabilities: { experimentalApi: true } });
      this.notify('initialized', {}); this.started = true; return result;
    } catch (error) { await this.close(); throw error; }
  }
  _write(value) {
    if (this.closed || !this.child?.stdin?.writable) throw new CodexProtocolError('CODEX_CLOSED', 'Codex App Server is not connected.', { effect: 'none' });
    const line = JSON.stringify(value);
    if (Buffer.byteLength(line) > this.maxMessageBytes) throw new CodexProtocolError('CODEX_FRAME_LIMIT', 'Outgoing Codex protocol frame exceeds the configured limit.', { effect: 'none' });
    this.child.stdin.write(line + '\n');
  }
  notify(method, params) { this._write({ method, params }); }
  request(method, params = {}, { signal, timeoutMs = this.requestTimeoutMs } = {}) {
    if (/^thread\/(?:start|resume|fork)$/.test(method) && ['baseInstructions', 'developerInstructions', 'history'].some(key => Object.hasOwn(params, key)))
      return Promise.reject(new CodexProtocolError('CODEX_TEMPLATE_OVERRIDE', 'Bernard does not replace Codex native templates or inject raw history.', { effect: 'none' }));
    if (signal?.aborted) return Promise.reject(aborted());
    return new Promise((resolve, reject) => {
      const id = ++this.serial;
      let timer;
      const finish = (error, result) => {
        clearTimeout(timer); signal?.removeEventListener('abort', cancel); this.pending.delete(id);
        error ? reject(error) : resolve(result);
      };
      const cancel = () => finish(aborted());
      this.pending.set(id, { finish, method });
      if (timeoutMs > 0) timer = setTimeout(() => finish(new CodexProtocolError('CODEX_REQUEST_TIMEOUT', 'Codex protocol request timed out: ' + method, { method, effect: 'unknown' })), timeoutMs);
      signal?.addEventListener('abort', cancel, { once: true });
      try { this._write({ id, method, params }); } catch (error) { finish(error); }
    });
  }
  _message(message) {
    if (message.id !== undefined && !message.method) {
      const request = this.pending.get(message.id);
      if (!request) return;
      const error = message.error ? new CodexProtocolError('CODEX_REQUEST_REJECTED', String(message.error.message || 'Codex rejected the request.'), {
        method: request.method, rpcCode: message.error.code,
        effect: [-32600, -32601, -32602].includes(message.error.code) ? 'none' : 'unknown',
      }) : undefined;
      request.finish(error, message.result); return;
    }
    if (message.id !== undefined && message.method) { void this._serverRequest(message); return; }
    if (typeof message.method !== 'string') return;
    if(message.method==='serverRequest/resolved'){
      const requestId=message.params?.requestId,pending=this.toolCalls.get(requestId);
      if(pending){this.toolCalls.delete(requestId);pending.abort(new CodexProtocolError('CODEX_NATIVE_REQUEST_RESOLVED','The native request is no longer pending.',{effect:'none'}));}
    }
    for (const listener of this.listeners) {
      try { Promise.resolve(listener(message)).catch(() => {}); } catch { /* A consumer cannot break another session's transport. */ }
    }
  }
  async _serverRequest(message) {
    const aborter = new AbortController(); this.toolCalls.set(message.id, aborter);
    try {
      let result;
      if (message.method === 'item/tool/call' && this.onTool) result = await this.onTool(message.params, aborter.signal);
      else if (this.onRequest) result = await this.onRequest(message.method, message.params, aborter.signal, {id:message.id});
      else {
        this._write({ id: message.id, error: { code: -32601, message: 'Unsupported Bernard executor client request.' } }); return;
      }
      if (message.method === 'item/tool/call' && (!result || !Array.isArray(result.contentItems) || typeof result.success !== 'boolean'))
        throw new CodexProtocolError('CODEX_TOOL_RESULT_INVALID', 'Bernard tool did not return the public dynamic-tool response shape.');
      if (!this.closed&&!aborter.signal.aborted) this._write({ id: message.id, result });
    } catch {
      if (!this.closed&&!aborter.signal.aborted) {
        try {
          if (message.method === 'item/tool/call') this._write({ id: message.id, result: { success: false, contentItems: [{ type: 'inputText', text: 'Bernard executor tool failed or is not available for this thread.' }] } });
          else this._write({ id: message.id, error: { code: -32603, message: 'Bernard executor client request failed.' } });
        } catch { /* The close path rejects pending work. */ }
      }
    } finally { this.toolCalls.delete(message.id); }
  }
  _fail(error) {
    if (this.closed) return;
    this.closed = true;
    for (const pending of [...this.pending.values()]) pending.finish(error);
    for (const aborter of this.toolCalls.values()) aborter.abort(); this.toolCalls.clear();
    for (const listener of this.listeners) { try { Promise.resolve(listener({ method: 'bernard/disconnected', params: { code: error.code } })).catch(() => {}); } catch {} }
    this._kill('SIGTERM');
  }
  _kill(signal) {
    if (!this.child || this.child.exitCode !== null && this.child.exitCode !== undefined) return;
    try {
      if (process.platform !== 'win32' && Number.isInteger(this.child.pid)) process.kill(-this.child.pid, signal);
      else this.child.kill(signal);
    } catch { try { this.child.kill(signal); } catch { /* Already exited. */ } }
  }
  async close() {
    if (!this.child) { this.closed = true; return; }
    this._fail(new CodexProtocolError('CODEX_CLOSED', 'Codex App Server closed.', { effect: 'unknown' }));
    try { this.child.stdin.end(); } catch {}
    if (this.child.exitCode !== null && this.child.exitCode !== undefined) return;
    let timer;
    await Promise.race([this.exited, new Promise(resolve => { timer = setTimeout(() => {
      this._kill('SIGKILL'); resolve();
    }, this.closeTimeoutMs); })]);
    clearTimeout(timer);
  }
}
