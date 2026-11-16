import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, appendFileSync, symlinkSync, realpathSync, truncateSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {createNativeReaders} from '../lib/native-readers.mjs';
import {normalizePi, normalizeClaude, normalizeCodex, displayJSON, MAX_ITEMS} from '../lib/normalize.mjs';

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'observer-native-')));
  for (const dir of ['.bernard/agent', '.bernard/home/.codex', '.bernard/home/.claude', '.bernard/tmp']) mkdirSync(join(root, dir), {recursive: true});
  return {root, task: {id: 'synthetic-task', title: 'Synthetic', executor: 'pi-subagents-sdk', session_file: join(root, '.bernard/agent/session.jsonl'), cwd: root, revision: 1}};
}
function piSession(task, entries) {writeFileSync(task.session_file, [{type: 'session', version: 3, id: randomUUID()}, ...entries].map(v => JSON.stringify(v) + '\n').join(''));}

test('Pi tools are paired, forked-away messages are hidden, details are lazy and task-bound', async () => {
  const {root, task} = fixture();
  piSession(task, [
    {id: 'system', parentId: null, type: 'message', message: {role: 'system', content: 'synthetic-system-secret'}},
    {id: 'old', parentId: 'system', type: 'message', message: {role: 'assistant', content: [{type: 'text', text: 'forked-away'}]}},
    {id: 'user', parentId: 'system', type: 'message', message: {role: 'user', content: 'synthetic task'}},
    {id: 'call', parentId: 'user', type: 'message', message: {role: 'assistant', content: [{type: 'toolCall', id: 'call-1', name: 'bash', arguments: {command: 'synthetic command'}}]}},
    {id: 'result', parentId: 'call', type: 'message', message: {role: 'toolResult', toolCallId: 'call-1', toolName: 'bash', content: [{type: 'text', text: 'synthetic output'}]}},
    {id: 'answer', parentId: 'result', type: 'message', message: {role: 'assistant', content: [{type: 'text', text: 'synthetic result'}]}},
  ]);
  const reader = createNativeReaders({root}), before = readFileSync(task.session_file);
  const page = await reader.readPage(task, {limit: 2});
  assert.equal(page.items.length, 2); assert.equal(page.items[0].kind, 'assistant'); assert(page.next_cursor);
  assert.equal(page.items[1].kind, 'tool'); assert.equal(page.items[1].status, 'completed');
  assert(!JSON.stringify(page).includes('forked-away')); assert(!JSON.stringify(page).includes('system-secret')); assert(!('text' in page.items[0]));
  const detail = await reader.readDetail(task, page.items[1].ref); assert(detail.text.includes('参数')); assert(detail.text.includes('synthetic output'));
  const second = await reader.readPage(task, {cursor: page.next_cursor, limit: 2}); assert.equal(second.items[0].kind, 'user'); assert.equal(second.next_cursor, null);
  await assert.rejects(reader.readDetail({...task, id: 'other-task'}, page.items[0].ref), {code: 'SESSION_CHANGED'});
  assert.deepEqual(readFileSync(task.session_file), before); await reader.close();
});

test('Pi preview/detail limits, pending JSONL tails, invalid limits and external symlinks are handled', async () => {
  const {root, task} = fixture();
  piSession(task, [{id: 'a', parentId: null, type: 'message', message: {role: 'assistant', content: [{type: 'text', text: 'x'.repeat(80000)}]}}]);
  appendFileSync(task.session_file, '{"partial');
  const reader = createNativeReaders({root}), page = await reader.readPage(task);
  assert(page.notice); assert.equal(page.items[0].preview.length, 600); assert.equal(page.items[0].truncated, true);
  const detail = await reader.readDetail(task, page.items[0].ref); assert.equal(detail.text.length, 16000); assert.equal(detail.truncated, true);
  await assert.rejects(reader.readPage(task, {limit: 31}), {code: 'INVALID_LIMIT'});
  const outside = mkdtempSync(join(tmpdir(), 'observer-outside-')), file = join(outside, 'private.jsonl'); writeFileSync(file, 'synthetic-only');
  const link = join(root, '.bernard/agent/link.jsonl'); symlinkSync(file, link);
  await assert.rejects(reader.readPage({...task, session_file: link}), {code: 'SESSION_OUTSIDE_INSTANCE'});
  await reader.close();
});

test('same assistant message.id does not discard Claude blocks; tool_result user frames are tools', () => {
  const messages = [
    {uuid: 'u1', type: 'user', message: {content: 'synthetic user'}},
    {uuid: 'a1', type: 'assistant', message: {id: 'shared', content: [{type: 'thinking', thinking: 'synthetic thought'}]}},
    {uuid: 'a2', type: 'assistant', message: {id: 'shared', content: [{type: 'text', text: 'synthetic text'}]}},
    {uuid: 'a3', type: 'assistant', message: {id: 'shared', content: [{type: 'tool_use', id: 'tool-1', name: 'Read', input: {file_path: '/synthetic'}}]}},
    {uuid: 'u2', type: 'user', message: {content: [{type: 'tool_result', tool_use_id: 'tool-1', content: 'synthetic tool output'}]}},
    {uuid: 'sys', type: 'system', message: {subtype: 'compact_boundary'}},
  ];
  const records = normalizeClaude(messages);
  assert.equal(records.filter(r => r.kind === 'user').length, 1);
  assert(records.some(r => r.kind === 'thinking')); assert(records.some(r => r.kind === 'assistant'));
  const tool = records.find(r => r.kind === 'tool'); assert.equal(tool.status, 'completed'); assert(tool.text.includes('synthetic tool output'));
  assert(records.some(r => r.kind === 'system' && r.title.includes('压缩')));
});

test('Codex public pages use only read calls, retain file/tool detail, and validate references', async () => {
  const {root, task: initial} = fixture(), task = {...initial, executor: 'codex-cli', session_file: 'codex-native://synthetic-thread'};
  const requests = [], options = [];
  const factory = input => {options.push(input); return {start: async () => {}, close: async () => {}, request: async (method, params) => {
    requests.push({method, params}); if (method === 'thread/read') return {thread: {id: 'synthetic-thread'}}; assert.equal(method, 'thread/items/list');
    return params.cursor ? {data: [{turnId: 't', item: {id: 'u', type: 'userMessage', content: [{type: 'text', text: 'synthetic original'}]}}], nextCursor: null} :
      {data: [{turnId: 't', item: {id: 'cmd', type: 'commandExecution', command: 'synthetic', aggregatedOutput: 'synthetic output', exitCode: 0, status: 'completed'}}, {turnId: 't', item: {id: 'file', type: 'fileChange', changes: [{path: '/synthetic', diff: '+synthetic'}], status: 'completed'}}], nextCursor: 'older'};
  }};};
  const reader = createNativeReaders({root, codexFactory: factory});
  const page = await reader.readPage(task, {limit: 2}); assert.equal(page.items.length, 2); assert(page.next_cursor);
  const result = await reader.readDetail(task, page.items[0].ref); assert(result.text.includes('退出码：0')); assert(result.text.includes('synthetic output'));
  const second = await reader.readPage(task, {cursor: page.next_cursor, limit: 2}); assert.equal(second.items[0].kind, 'user'); assert.equal(second.next_cursor, null);
  assert(options.every(o => o.env.CODEX_HOME === join(root, '.bernard/home/.codex')));
  assert(options.every(o => JSON.stringify(o.args) === JSON.stringify(['-c', 'cli_auth_credentials_store="file"'])));
  assert(options.every(o => !o.env.OPENAI_API_KEY && !o.env.BERNARD_MAIN_INGRESS_TOKEN));
  assert(requests.every(r => !/start|resume|fork|interrupt/.test(r.method)));
  await reader.close();
});

test('Codex ascending pages and details retain the same native direction', async () => {
  const {root, task: initial} = fixture(), task = {...initial, executor: 'codex-cli', session_file: 'codex-native://synthetic-thread'};
  const directions = [];
  const reader = createNativeReaders({root, codexFactory: () => ({start: async () => {}, close: async () => {}, request: async (method, params) => {
    if (method === 'thread/read') return {thread: {id: 'synthetic-thread'}};
    directions.push(params.sortDirection);
    return params.cursor ? {data: [{turnId:'t',item:{id:'b',type:'agentMessage',text:'later'}}]} : {data:[{turnId:'t',item:{id:'a',type:'agentMessage',text:'earlier'}}],nextCursor:'next'};
  }})});
  const first = await reader.readPage(task, {order:'asc',limit:1});
  const second = await reader.readPage(task, {order:'asc',limit:1,cursor:first.next_cursor});
  assert.equal(first.items[0].preview,'earlier');assert.equal(second.items[0].preview,'later');
  assert.equal((await reader.readDetail(task, first.items[0].ref)).text,'earlier');
  assert.deepEqual(directions,['asc','asc','asc']);
  await assert.rejects(reader.readPage(task,{order:'desc',cursor:first.next_cursor}),{code:'INVALID_CURSOR'});
  await reader.close();
});

test('Codex fallback paginates inside full turns instead of losing long-turn items', async () => {
  const {root, task: initial} = fixture(), task = {...initial, executor: 'codex-cli', session_file: 'codex-native://synthetic-thread'};
  const requests = [];
  const reader = createNativeReaders({root, codexFactory: () => ({start: async () => {}, close: async () => {}, request: async method => {
    requests.push(method); if (method === 'thread/read') return {thread: {id: 'synthetic-thread'}}; if (method === 'thread/items/list') throw Object.assign(Error('synthetic'), {rpcCode: -32601});
    return {data: [{id: 'turn', items: Array.from({length: 35}, (_, i) => ({id: 'item-' + i, type: 'agentMessage', text: 'synthetic ' + i}))}], nextCursor: null};
  }})});
  const page = await reader.readPage(task); assert.equal(page.items.length, 30); assert(page.next_cursor);
  const second = await reader.readPage(task, {cursor: page.next_cursor}); assert.equal(second.items.length, 5); assert.equal(second.next_cursor, null);
  assert.equal(requests.filter(v => v === 'thread/items/list').length, 1); await reader.close();
});

test('bounded projections retain truncation flags for nested payloads and omit media bodies', () => {
  const records = normalizeCodex([{turnId: 't', item: {id: 'u', type: 'userMessage', content: [{type: 'text', text: 'x'.repeat(20000)}, {type: 'inputImage', imageUrl: 'data:image/png;base64,' + 'a'.repeat(20000)}]}},
    {turnId: 't', item: {id: 'm', type: 'mcpToolCall', arguments: {large: 'a'.repeat(50000)}, result: {secret: 'b'.repeat(50000)}}}]);
  assert(records.every(item => item.text.length <= 16000)); assert(records.every(item => item.truncated));
  assert(!JSON.stringify(records).includes('data:image'));
  const json = displayJSON(Array.from({length: 100}, (_, i) => i)); assert.equal(json.truncated, true);
  assert(!displayJSON({data: 'secret-inline-media'}).text.includes('secret-inline-media'));
  const pi = normalizePi([{id: 'x', type: 'message', message: {role: 'assistant', content: [{type: 'toolCall', id: 'c', arguments: Array.from({length: 100}, (_, i) => i)}]}}]);
  assert.equal(pi[0].truncated, true);
});

test('Claude helper reads a synthetic official transcript in isolated profile without a model', async () => {
  const {root, task: initial} = fixture(), sid = randomUUID(), task = {...initial, executor: 'claude-code', session_file: 'claude-native://' + sid};
  const directory = join(root, '.bernard/home/.claude/projects', root.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(directory, {recursive: true});
  const user = {parentUuid: null, isSidechain: false, cwd: root, sessionId: sid, version: 'synthetic', type: 'user', uuid: randomUUID(), timestamp: '2026-01-01T00:00:00.000Z', message: {role: 'user', content: 'synthetic original'}};
  const assistant = {parentUuid: user.uuid, isSidechain: false, cwd: root, sessionId: sid, version: 'synthetic', type: 'assistant', uuid: randomUUID(), timestamp: '2026-01-01T00:00:01.000Z', message: {id: 'synthetic-assistant', role: 'assistant', content: [{type: 'text', text: 'synthetic complete'}], stop_reason: 'end_turn'}};
  writeFileSync(join(directory, sid + '.jsonl'), [user, assistant].map(v => JSON.stringify(v) + '\n').join(''));
  const reader = createNativeReaders({root}), page = await reader.readPage(task);
  assert.equal(page.items.length, 2); assert.equal(page.items[0].kind, 'assistant'); assert(page.items[0].preview.includes('synthetic complete'));
  const result = await reader.readDetail(task, page.items[0].ref); assert.equal(result.text, 'synthetic complete');
  await reader.close();
});

test('oversized source and changed detail snapshots reject bounded reads explicitly', async () => {
  const {root, task} = fixture(), reader = createNativeReaders({root});
  piSession(task, [{id: 'a', parentId: null, type: 'message', message: {role: 'assistant', content: [{type: 'text', text: 'before'}]}}]);
  const page = await reader.readPage(task);
  piSession(task, [{id: 'a', parentId: null, type: 'message', message: {role: 'assistant', content: [{type: 'text', text: 'after'}]}}]);
  await assert.rejects(reader.readDetail(task, page.items[0].ref), {code: 'SESSION_CHANGED'});
  truncateSync(task.session_file, 32 * 1024 * 1024 + 1);
  await assert.rejects(reader.readPage(task), {code: 'SESSION_SIZE_LIMIT'});
  await reader.close();
});

test('native profiles and Claude transcript symlinks cannot redirect observation outside the instance', async () => {
  const {root, task: original} = fixture(), sid = randomUUID(), outside = mkdtempSync(join(tmpdir(), 'observer-external-profile-'));
  const secret = join(outside, 'synthetic.jsonl'); writeFileSync(secret, 'synthetic-only');
  const projects = join(root, '.bernard/home/.claude/projects'), directory = join(projects, 'synthetic-project'); mkdirSync(directory, {recursive: true});
  symlinkSync(secret, join(directory, sid + '.jsonl'));
  const reader = createNativeReaders({root});
  await assert.rejects(reader.readPage({...original, executor: 'claude-code', session_file: 'claude-native://' + sid}), {code: 'SESSION_OUTSIDE_INSTANCE'});
  symlinkSync(secret, join(root, '.bernard/home/.codex/auth.json'));
  await assert.rejects(reader.readPage({...original, executor: 'codex-cli', session_file: 'codex-native://synthetic-thread'}), {code: 'NATIVE_PROFILE_INVALID'});
  await reader.close();
});

test('closing a reader immediately aborts and settles a deferred Claude helper', async () => {
  const {root, task: original} = fixture(), sid = randomUUID(); let kills = 0, child;
  const reader = createNativeReaders({root, spawnProcess: () => {
    child = new EventEmitter(); child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => {kills++; return true;}; return child;
  }});
  const pending = reader.readPage({...original, executor: 'claude-code', session_file: 'claude-native://' + sid});
  const rejected = assert.rejects(pending, {code: 'READER_CLOSED'});
  await reader.close(); await rejected; assert.equal(kills, 1);
  child.stdout.write(JSON.stringify({items: [], after: null})); child.emit('close', 0);
  assert.equal(kills, 1);
});

test('projection limits reject explicitly rather than silently losing later messages', () => {
  const many = Array.from({length: MAX_ITEMS + 1}, (_, i) => ({uuid: 'u-' + i, type: 'assistant', message: {content: 'synthetic'}}));
  assert.throws(() => normalizeClaude(many), {code: 'SESSION_ENTRY_LIMIT', status: 422});
  const content = Array.from({length: 129}, () => ({type: 'text', text: 'synthetic'}));
  assert.throws(() => normalizeClaude([{uuid: 'u', type: 'assistant', message: {content}}]), {code: 'SESSION_ENTRY_LIMIT'});
  assert.throws(() => normalizePi([{id: 'u', type: 'message', message: {role: 'assistant', content}}]), {code: 'SESSION_ENTRY_LIMIT'});
});
