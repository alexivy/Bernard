import {open, realpath, stat} from 'node:fs/promises';
import {realpathSync} from 'node:fs';
import {join, resolve, relative, isAbsolute} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {CodexAppServer} from '../../codex/plugins/bernard-codex/lib/app-server.mjs';
import {nativeCodexConfigArgs} from '../../codex/plugins/bernard-codex/lib/native-model.mjs';
import {assertNativeProfile} from '../../../core/agent/runtime/native-environment.mjs';
import {nativeLaunch} from '../../codex/plugins/bernard-codex/lib/native-launch.mjs';
import {normalizePi, normalizeCodex, summary, DETAIL_LIMIT, MAX_ITEMS} from './normalize.mjs';
import {normalizeRouteAttempts} from './route-attempts.mjs';

const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_RECORD_BYTES = 4 * 1024 * 1024;
const MAX_ENTRIES = 50000;
const TIMEOUT_MS = 12000;
const executors = new Set(['pi-subagents-sdk', 'codex-cli', 'claude-code']);

export class ReaderError extends Error {
  constructor(code, message, status = 422) {super(message); this.name = 'ReaderError'; this.code = code; this.status = status;}
}
const fail = (code, message, status) => {throw new ReaderError(code, message, status);};
const stamp = info => [info.dev, info.ino, info.size, info.mtimeMs].join(':');
const binding = task => createHash('sha256').update(String(task.id) + '\0' + String(task.session_file) + '\0' + JSON.stringify([task.native_scope || null,task.native_projection||null])).digest('hex').slice(0, 24);
const fingerprint = item => createHash('sha256').update(JSON.stringify(item)).digest('hex').slice(0, 24);
const token = (task, data) => Buffer.from(JSON.stringify({v: 1, b: binding(task), ...data})).toString('base64url');
function decode(task, input) {
  if (typeof input !== 'string' || input.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(input)) fail('INVALID_CURSOR', '过程游标无效。', 400);
  let value; try {value = JSON.parse(Buffer.from(input, 'base64url').toString('utf8'));} catch {fail('INVALID_CURSOR', '过程游标无效。', 400);}
  if (value?.v !== 1 || value.b !== binding(task)) fail('SESSION_CHANGED', '会话已经变化，请刷新当前任务。', 409);
  return value;
}
function within(root, file) {const rel = relative(root, file); return rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);}
function nativeEnvironment(root, kind) {
  const home = join(root, '.bernard/home');
  try {assertNativeProfile(root, kind);} catch {fail('NATIVE_PROFILE_INVALID', '实例原生配置目录不符合隔离要求。');}
  // Deliberately do not inherit provider credentials, model settings, hooks, or
  // daily-client environment. No .env loading and no directory creation here.
  const env = {};
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'LANG', 'LC_ALL', 'TERMUX_VERSION', 'PREFIX']) if (process.env[key]) env[key] = process.env[key];
  return {...env, HOME: home, USERPROFILE: home, CODEX_HOME: join(home, '.codex'), CLAUDE_CONFIG_DIR: join(home, '.claude'),
    XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), XDG_DATA_HOME: join(home, '.local/share'),
    XDG_STATE_HOME: join(home, '.local/state'), TMPDIR: join(root, '.bernard/tmp'), TMP: join(root, '.bernard/tmp'), TEMP: join(root, '.bernard/tmp')};
}
function sessionId(task) {
  const prefix = task.executor === 'codex-cli' ? 'codex-native://' : 'claude-native://';
  const value = String(task.session_file || '');
  if (!value.startsWith(prefix) || !/^[A-Za-z0-9_-]{1,160}$/.test(value.slice(prefix.length))) fail('SESSION_REFERENCE_INVALID', '任务未关联有效的原生会话。');
  return value.slice(prefix.length);
}
function validateTask(task) {
  if (!task || typeof task.id !== 'string' || !executors.has(task.executor)) fail('UNSUPPORTED_EXECUTOR', '当前任务没有受支持的执行器。');
}
function detail(record) {return {id: record.id, text: record.text.slice(0, DETAIL_LIMIT), truncated: Boolean(record.truncated || record.text.length > DETAIL_LIMIT), limit: DETAIL_LIMIT};}
function pageRecords(task, records, state, limit, notice, order = 'desc') {
  let offset = 0;
  if (state?.after !== undefined) {
    const found = records.findIndex(item => item.id === state.after);
    if (found < 0) fail('SESSION_CHANGED', '历史记录已经变化，请返回最新过程。', 409);
    offset = found + 1;
  }
  const selected = records.slice(offset, offset + limit);
  return {items: selected.map(item => summary(item, token(task, {id: item.id, fingerprint: fingerprint(item)}))),
    next_cursor: offset + selected.length < records.length ? token(task, {after: selected.at(-1).id, order}) : null,
    order, source: 'native-history', ...(notice ? {notice} : {})};
}

async function readPi(root, task) {
  const candidate = resolve(root, String(task.session_file));
  let file; try {file = await realpath(candidate);} catch {fail('SESSION_NOT_FOUND', '原生会话文件尚未生成或已不可用。', 404);}
  if (!within(root, file)) fail('SESSION_OUTSIDE_INSTANCE', '会话文件不在当前实例内。', 403);
  const handle = await open(file, 'r');
  try {
    const before = await handle.stat();
    if (!before.isFile()) fail('SESSION_REFERENCE_INVALID', '原生会话不是普通文件。');
    if (before.size > MAX_FILE_BYTES) fail('SESSION_SIZE_LIMIT', '会话超过本版 32 MiB 读取上限。');
    const bytes = Buffer.alloc(Math.min(MAX_FILE_BYTES + 1, before.size + 1));
    let offset = 0;
    while (offset < bytes.length) {const {bytesRead} = await handle.read(bytes, offset, bytes.length - offset, offset); if (!bytesRead) break; offset += bytesRead;}
    const after = await handle.stat();
    if (stamp(before) !== stamp(after)) fail('SESSION_BUSY', '会话正在写入，请稍后刷新。', 409);
    const body = bytes.subarray(0, offset).toString('utf8'), lines = body.split('\n');
    let notice;
    if (lines.at(-1)?.trim()) {
      if (Buffer.byteLength(lines.at(-1)) > MAX_RECORD_BYTES) fail('RECORD_SIZE_LIMIT', '单条原生记录超过本版读取上限。');
      try {JSON.parse(lines.at(-1));} catch {lines.pop(); notice = '最后一条记录尚未完整写入，已暂时略过。';}
    }
    const entries = [], parents = new Map(); let header, leaf;
    for (const line of lines) {
      if (!line) continue;
      if (Buffer.byteLength(line) > MAX_RECORD_BYTES) fail('RECORD_SIZE_LIMIT', '单条原生记录超过本版读取上限。');
      let item; try {item = JSON.parse(line);} catch {fail('SESSION_FORMAT_INVALID', '原生会话存在无法解析的完整记录。');}
      if (!header) {if (item.type !== 'session' || item.version !== 3) fail('SESSION_VERSION_UNSUPPORTED', '当前仅支持 Pi v3 会话格式。'); header = item; continue;}
      if (entries.length >= MAX_ENTRIES) fail('SESSION_ENTRY_LIMIT', '会话记录数量超过本版读取上限。');
      if (typeof item.id !== 'string' || parents.has(item.id) || item.parentId !== null && !parents.has(item.parentId)) fail('SESSION_GRAPH_INVALID', '原生会话链不完整，暂不能展示。');
      parents.set(item.id, item); entries.push(item); leaf = item.id;
    }
    if (!header) return {records: [], notice: '会话尚无完整记录。'};
    const active = [];
    for (let id = leaf; id; id = parents.get(id)?.parentId) active.push(parents.get(id));
    let selected=active.reverse();
    if(task.native_scope){
      const scope=task.native_scope;
      if(typeof scope.session_id!=='string'||typeof scope.start_entry_id!=='string'||scope.session_id.length>160||scope.start_entry_id.length>160)
        fail('SESSION_SCOPE_INVALID','本轮原生会话关联无效。',422);
      if(header.id!==scope.session_id)fail('SESSION_CHANGED','原生会话身份已变化，请重新读取记录。',409);
      const start=selected.findIndex(entry=>entry.id===scope.start_entry_id&&entry.type==='message'&&entry.message?.role==='user');
      if(start<0)fail('SESSION_SCOPE_UNAVAILABLE','当前有效会话链中没有本轮起点；无法可靠定位本轮过程。',404);
      const next=selected.findIndex((entry,index)=>index>start&&entry.type==='message'&&entry.message?.role==='user');
      selected=selected.slice(start,next<0?undefined:next);
    }
    return {records: (task.native_projection==='route-attempts'?normalizeRouteAttempts(selected):normalizePi(selected)).reverse(), notice};
  } finally {await handle.close();}
}

function readClaudeHelper({root, task, state, limit, ref, fingerprint, order, signal, spawnProcess = spawn}) {
  if (signal?.aborted) fail('READER_CLOSED', '观察器已经关闭。', 503);
  const environment = nativeEnvironment(root, 'claude');
  const command = nativeLaunch(process.execPath, ['--max-old-space-size=192', fileURLToPath(new URL('./claude-reader-host.mjs', import.meta.url))], environment);
  return new Promise((resolveResult, rejectResult) => {
    const child = spawnProcess(command.command, command.args, {cwd: root, env: command.env, stdio: ['pipe', 'pipe', 'pipe']});
    let bytes = 0, output = [], settled = false;
    const finish = (error, value) => {if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', aborted); child.kill(); error ? rejectResult(error) : resolveResult(value);};
    const aborted = () => finish(new ReaderError('READER_CLOSED', '观察器已经关闭。', 503));
    const timer = setTimeout(() => finish(new ReaderError('NATIVE_READ_TIMEOUT', '原生历史读取超时，请稍后重试。', 503)), TIMEOUT_MS);
    signal?.addEventListener('abort', aborted, {once: true});
    child.stdout.on('data', data => {bytes += data.length; if (bytes > MAX_FRAME_BYTES) finish(new ReaderError('NATIVE_PAGE_LIMIT', '原生历史页面超过读取上限。')); else output.push(data);});
    child.stderr.resume();
    child.on('error', () => finish(new ReaderError('CLAUDE_READER_UNAVAILABLE', 'Claude 历史读取组件不可用。', 503)));
    child.stdin.on('error', () => finish(new ReaderError('CLAUDE_READER_UNAVAILABLE', 'Claude 历史读取组件不可用。', 503)));
    child.on('close', code => {
      if (settled) return;
      if (code !== 0) return finish(new ReaderError('CLAUDE_READ_FAILED', 'Claude 历史读取失败或触及内存上限。', 503));
      let value; try {value = JSON.parse(Buffer.concat(output).toString('utf8'));} catch {return finish(new ReaderError('NATIVE_PAGE_INVALID', '原生历史响应格式无效。'));}
      if (value.error) return finish(new ReaderError(value.error.code || 'CLAUDE_READ_FAILED', value.error.message || 'Claude 历史读取失败。', value.error.status || 422));
      finish(undefined, value);
    });
    child.stdin.end(JSON.stringify({sessionId: sessionId(task), cwd: task.cwd, state, limit, ref, fingerprint, order}));
  });
}

export function createNativeReaders({root, codexCommand = 'codex', codexFactory = options => new CodexAppServer(options), claudeRead = readClaudeHelper, spawnProcess} = {}) {
  const instanceRoot = realpathSync(resolve(root)); let closed = false;
  const activeClients = new Set(), activeHelpers = new Map();
  async function claude(task, options) {
    const controller = new AbortController();
    const pending = claudeRead({root: instanceRoot, task, ...options, signal: controller.signal, spawnProcess});
    activeHelpers.set(controller, pending);
    try {return await pending;} finally {activeHelpers.delete(controller);}
  }
  async function codexPage(task, state, limit, order = 'desc') {
    const threadId = sessionId(task), client = codexFactory({command: codexCommand, args: nativeCodexConfigArgs(), cwd: instanceRoot, env: nativeEnvironment(instanceRoot, 'codex'), requestTimeoutMs: TIMEOUT_MS, maxMessageBytes: MAX_FRAME_BYTES});
    activeClients.add(client);
    try {
      await client.start();
      // Loading persisted metadata is read-only; a separate app-server has not
      // necessarily seen the running broker's thread yet. Never use resume.
      const metadata = await client.request('thread/read', {threadId});
      if (metadata?.thread?.id && metadata.thread.id !== threadId) fail('SESSION_REFERENCE_INVALID', 'Codex 返回了其它会话的元数据。');
      if (metadata?.thread?.path) {
        let path, info;
        try {path = await realpath(metadata.thread.path); info = await stat(path);} catch {fail('SESSION_NOT_FOUND', 'Codex 原生会话文件已不可用。', 404);}
        if (!within(join(instanceRoot, '.bernard/home/.codex'), path) || path !== metadata.thread.path) fail('SESSION_OUTSIDE_INSTANCE', 'Codex 会话文件不在当前实例内。', 403);
        if (!info.isFile() || info.size > MAX_FILE_BYTES) fail('SESSION_SIZE_LIMIT', 'Codex 会话超过本版读取上限。');
      }
      const nativeCursor = state?.nativeCursor, offset = state?.offset ?? 0;
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > MAX_ITEMS || nativeCursor !== undefined && (typeof nativeCursor !== 'string' || nativeCursor.length > 2048)) fail('INVALID_CURSOR', '过程游标无效。', 400);
      let page, mode = state?.mode || 'items';
      if (mode !== 'items' && mode !== 'turns') fail('INVALID_CURSOR', '过程游标无效。', 400);
      if (mode === 'items') {
        try {page = await client.request('thread/items/list', {threadId, limit, sortDirection: order, ...(nativeCursor ? {cursor: nativeCursor} : {})});}
        catch (error) {if (error.rpcCode !== -32601) throw error; mode = 'turns';}
      }
      let entries;
      if (mode === 'turns') {
        page = await client.request('thread/turns/list', {threadId, limit: 5, itemsView: 'full', sortDirection: order, ...(nativeCursor ? {cursor: nativeCursor} : {})});
        if (!Array.isArray(page?.data)) fail('NATIVE_PAGE_INVALID', 'Codex 历史响应格式无效。');
        entries = page.data.flatMap(turn => { const items = (turn.items || []).map(item => ({item, turnId: turn.id})); return order === 'desc' ? items.reverse() : items; });
      } else entries = page?.data;
      if (!Array.isArray(entries) || entries.length > MAX_ITEMS) fail('NATIVE_PAGE_INVALID', 'Codex 历史响应格式无效或超过上限。');
      const selected = entries.slice(offset, offset + limit), start = {mode, ...(nativeCursor ? {nativeCursor} : {}), offset};
      const records = normalizeCodex(selected);
      const next = offset + limit < entries.length ? {...start, offset: offset + limit} : page.nextCursor ? {mode, nativeCursor: page.nextCursor, offset: 0} : null;
      if (next && next.nativeCursor === nativeCursor && next.offset === offset) fail('NATIVE_CURSOR_INVALID', 'Codex 历史游标没有推进。');
      return {records, next, start};
    } catch (error) {
      if (error instanceof ReaderError) throw error;
      throw new ReaderError(error.code === 'CODEX_LAUNCH_FAILED' ? 'CODEX_READER_UNAVAILABLE' : 'CODEX_READ_FAILED', 'Codex 历史读取不可用；请检查实例原生配置与 CLI 版本。', 503);
    } finally {activeClients.delete(client); await client.close().catch(() => {});}
  }
  return {
    async readPage(task, {cursor = null, limit = 30, order = 'desc'} = {}) {
      if (closed) fail('READER_CLOSED', '观察器已经关闭。', 503);
      validateTask(task);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 30) fail('INVALID_LIMIT', '每页过程数量须为 1 到 30。', 400);
      if (!['asc', 'desc'].includes(order)) fail('INVALID_ORDER', '过程排序无效。', 400);
      const state = cursor ? decode(task, cursor) : null;
      if (state && (state.order || 'desc') !== order) fail('INVALID_CURSOR', '过程排序已改变，请重新读取。', 400);
      if (!task.session_file) return {items: [], next_cursor: null, source: 'native-history', order, notice: '任务尚未生成原生会话。'};
      if (task.executor === 'pi-subagents-sdk') {
        const {records, notice} = await readPi(instanceRoot, task); return pageRecords(task, order === 'asc' ? records.reverse() : records, state, limit, notice, order);
      }
      if (task.executor === 'claude-code') {
        const value = await claude(task, {state, limit, order});
        const {after, ...page} = value;
        return {...page, items: value.items.map(item => ({...item, ref: token(task, {id: item.id, fingerprint: item.fingerprint})})), next_cursor: after ? token(task, {after, order}) : null};
      }
      const {records, start, next} = await codexPage(task, state, limit, order);
      return {items: records.map(item => summary(item, token(task, {id: item.id, page: start, pageLimit: limit, order, fingerprint: fingerprint(item)}))), next_cursor: next ? token(task, {...next, order}) : null, order, source: 'native-history'};
    },
    async readDetail(task, ref) {
      if (closed) fail('READER_CLOSED', '观察器已经关闭。', 503);
      validateTask(task); const value = decode(task, ref);
      if (typeof value.id !== 'string' || value.id.length > 512) fail('INVALID_REFERENCE', '过程记录引用无效。', 400);
      if (task.executor === 'claude-code') return claude(task, {ref: value.id, fingerprint: value.fingerprint});
      let records;
      if (task.executor === 'pi-subagents-sdk') ({records} = await readPi(instanceRoot, task));
      else ({records} = await codexPage(task, value.page, Number.isSafeInteger(value.pageLimit) && value.pageLimit > 0 && value.pageLimit <= 30 ? value.pageLimit : 30, value.order || 'desc'));
      const record = records.find(item => item.id === value.id);
      if (!record) fail('ENTRY_NOT_FOUND', '过程记录已变化，请刷新当前页。', 404);
      if (value.fingerprint && value.fingerprint !== fingerprint(record)) fail('SESSION_CHANGED', '过程内容已经更新，请刷新当前页。', 409);
      return detail(record);
    },
    async close() {
      closed = true;
      for (const controller of activeHelpers.keys()) controller.abort();
      await Promise.allSettled([...activeHelpers.values(), ...[...activeClients].map(client => client.close())]);
      activeClients.clear(); activeHelpers.clear();
    },
  };
}
