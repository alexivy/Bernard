/** Isolated read-only SDK helper. Never starts query(), resumes, or mutates a session. */
import {createHash} from 'node:crypto';
import {readdir, lstat, realpath, stat} from 'node:fs/promises';
import {join} from 'node:path';
import {getSessionInfo, getSessionMessages} from '@anthropic-ai/claude-agent-sdk';
import {normalizeClaude, summary, DETAIL_LIMIT, MAX_ITEMS} from './normalize.mjs';

const fingerprint = item => createHash('sha256').update(JSON.stringify(item)).digest('hex').slice(0, 24);
const error = (code, message, status = 422) => {throw Object.assign(new Error(message), {code, status});};
const stamp = info => [info.dev, info.ino, info.size, info.mtimeMs].join(':');
async function transcript(sessionId) {
  const projects = join(process.env.CLAUDE_CONFIG_DIR, 'projects');
  let info; try {info = await lstat(projects);} catch (failure) {if (failure.code === 'ENOENT') return; throw failure;}
  if (info.isSymbolicLink() || !info.isDirectory() || await realpath(projects) !== projects) error('SESSION_OUTSIDE_INSTANCE', 'Claude 会话目录不符合实例隔离要求。', 403);
  const folders = await readdir(projects, {withFileTypes: true});
  if (folders.length > 4096) error('SESSION_ENTRY_LIMIT', '原生项目目录超过本版查找上限。');
  let found;
  for (const folder of folders) {
    if (folder.isSymbolicLink()) error('SESSION_OUTSIDE_INSTANCE', 'Claude 会话目录包含符号链接。', 403);
    if (!folder.isDirectory()) continue;
    const file = join(projects, folder.name, sessionId + '.jsonl');
    let current; try {current = await lstat(file);} catch (failure) {if (failure.code === 'ENOENT') continue; throw failure;}
    if (current.isSymbolicLink() || !current.isFile() || current.nlink !== 1 || await realpath(file) !== file) error('SESSION_OUTSIDE_INSTANCE', 'Claude 会话文件不符合实例隔离要求。', 403);
    if (current.size > 32 * 1024 * 1024) error('SESSION_SIZE_LIMIT', '会话超过本版 32 MiB 读取上限。');
    if (found) error('SESSION_FORMAT_INVALID', '同一原生会话存在多个候选文件，暂不能展示。');
    found = {file, version: stamp(current)};
  }
  return found;
}
async function run(input) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(input.sessionId) || typeof input.cwd !== 'string') error('SESSION_REFERENCE_INVALID', '任务未关联有效的 Claude 会话。');
  const source = await transcript(input.sessionId);
  const info = await getSessionInfo(input.sessionId, {dir: input.cwd});
  if (info?.fileSize > 32 * 1024 * 1024) error('SESSION_SIZE_LIMIT', '会话超过本版 32 MiB 读取上限。');
  const messages = await getSessionMessages(input.sessionId, {dir: input.cwd, includeSystemMessages: true});
  if (source && source.version !== stamp(await stat(source.file))) error('SESSION_BUSY', '会话正在写入，请稍后刷新。', 409);
  if (!Array.isArray(messages) || messages.length > MAX_ITEMS) error('SESSION_ENTRY_LIMIT', '会话记录数量超过本版读取上限。');
  if (messages.some(item => item.session_id !== input.sessionId || typeof item.uuid !== 'string')) error('SESSION_FORMAT_INVALID', 'Claude 会话记录的身份或格式无效。');
  const records = normalizeClaude(messages);
  if (input.order !== 'asc') records.reverse();
  if (input.ref) {
    const record = records.find(item => item.id === input.ref);
    if (!record) error('ENTRY_NOT_FOUND', '过程记录已变化，请刷新当前页。', 404);
    if (input.fingerprint && input.fingerprint !== fingerprint(record)) error('SESSION_CHANGED', '过程内容已经更新，请刷新当前页。', 409);
    return {id: record.id, text: record.text.slice(0, DETAIL_LIMIT), truncated: Boolean(record.truncated), limit: DETAIL_LIMIT};
  }
  let offset = 0;
  if (input.state?.after !== undefined) {
    const index = records.findIndex(item => item.id === input.state.after);
    if (index < 0) error('SESSION_CHANGED', '历史记录已经变化，请返回最新过程。', 409);
    offset = index + 1;
  }
  const selected = records.slice(offset, offset + input.limit);
  return {items: selected.map(item => ({...summary(item), fingerprint: fingerprint(item)})), after: offset + selected.length < records.length ? selected.at(-1).id : null,
    next_cursor: null, order: input.order === 'asc' ? 'asc' : 'desc', source: 'native-history', ...(!messages.length ? {notice: '原生会话暂无可读取记录；这不代表任务未执行。'} : {})};
}
let bytes = 0, chunks = [];
for await (const chunk of process.stdin) {bytes += chunk.length; if (bytes > 16384) {process.stdout.write(JSON.stringify({error: {code: 'INVALID_REQUEST', message: '历史读取参数超过上限。', status: 400}})); process.exit(0);} chunks.push(chunk);}
try {process.stdout.write(JSON.stringify(await run(JSON.parse(Buffer.concat(chunks).toString('utf8')))));}
catch (failure) {process.stdout.write(JSON.stringify({error: {code: failure.code?.startsWith('SESSION_') || ['ENTRY_NOT_FOUND'].includes(failure.code) ? failure.code : 'CLAUDE_READ_FAILED', message: failure.code?.startsWith('SESSION_') || failure.code === 'ENTRY_NOT_FOUND' ? failure.message : 'Claude 历史读取失败。', status: failure.status || 422}}));}
