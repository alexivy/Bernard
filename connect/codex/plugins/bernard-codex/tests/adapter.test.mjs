import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, cpSync, writeFileSync, readFileSync, rmSync, symlinkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { ROOT, loadConfig, hash } from '../lib/config.mjs';
import { openMemory, verifyBackend, loadEntry } from '../lib/backend.mjs';
import { callTool, TOOLS } from '../lib/tools.mjs';
import { handleHook } from '../hooks/run.mjs';
import { loadTurn } from '../lib/context.mjs';

const temp = mkdtempSync(join(tmpdir(), 'bernard-codex-test-'));
const source = process.env.BERNARD_CODEX_TEST_BACKEND || resolve(ROOT, '../../../../core/agent');
after(() => rmSync(temp, { recursive: true, force: true }));
let seq = 0;
async function fixture(mode = 'active') {
  const root = join(temp, String(++seq)); mkdirSync(root);
  const bernard = join(root, 'bernard'); cpSync(source, bernard, { recursive: true });
  const memoryLink=join(bernard,'node_modules/@bernard/mem');
  mkdirSync(resolve(memoryLink,'..'),{recursive:true});rmSync(memoryLink,{recursive:true,force:true});
  symlinkSync(resolve(fileURLToPath(import.meta.resolve('@bernard/mem')),'../..'),memoryLink,'dir');
  const pkg = JSON.parse(readFileSync(join(bernard, 'package.json'), 'utf8'));
  pkg.version = JSON.parse(readFileSync(join(ROOT, 'backend-contract.json'), 'utf8')).bernardVersion;
  writeFileSync(join(bernard, 'package.json'), JSON.stringify(pkg));
  const truman = join(root, 'Bernard-mem');
  for (const rel of ['AGENTS.md','charter/principles.md','charter/evolution/policy.md','workshop/WORKSHOP.md','pi/BERNARD_ENTRY.md']) {
    mkdirSync(resolve(truman, rel, '..'), { recursive: true }); writeFileSync(join(truman, rel), 'fixture rule: ' + rel);
  }
  const state = join(root, 'state'); mkdirSync(state);
  const memoryRoot = join(state, 'memory');
  const { MemoryStore } = await import('@bernard/mem');
  const store = new MemoryStore(memoryRoot);
  const id = store.source('fixture', 'user', '用户明确确认的固定能力测试', 1, true);
  store.saveTopic('system#phone-pi','合成实例的 Pi 能力与配置。');
  store.remember({ id: 'bernard-main', kind: 'knowledge', title: '能力', introduction: '固定能力', topics: ['system#phone-pi'],
    body: '已核实使用Pi执行任务。', source_ids: [id] }, 'seed');
  mkdirSync(join(memoryRoot,'knowledge'));writeFileSync(join(memoryRoot,'knowledge/bernard-main.md'),store.exportMarkdown('bernard-main').content);store.close();
  const filename = join(root, 'config.json');
  writeFileSync(filename, JSON.stringify({ schema: 1, mode, executor: 'pi-subagents-sdk', bernardRoot: bernard,
    bernardState: state, bernardMemRoot: truman, memoryRoot, pluginState: join(root, 'plugin-state') }));
  return loadConfig(filename);
}
async function turn(config, session = 'session-one', id = 'turn-one', prompt = '请研究并继续这件事') {
  const result = await handleHook(config, { hook_event_name: 'UserPromptSubmit', session_id: session, turn_id: id, prompt });
  const text = result.hookSpecificOutput?.additionalContext || '';
  return { result, text, ref: text.match(/turn_ref=([a-f0-9]{64})/)?.[1], source: text.match(/source_id=([a-f0-9]{64})/)?.[1] };
}
async function broker(config, handler) {
  config.brokerSocket = process.platform === 'win32' ? '\\\\.\\pipe\\phcodex-' + hash(config.bernardState).slice(0, 16) : join(temp, 's-' + seq);
  const server = createServer(socket => {
    let buf = ''; socket.setEncoding('utf8');
    socket.on('data', data => { buf += data; if (!buf.includes('\n')) return;
      Promise.resolve(handler(JSON.parse(buf.split('\n')[0]))).then(data => socket.end(JSON.stringify({ ok: true, data }) + '\n'))
        .catch(() => socket.end(JSON.stringify({ ok: false, error: 'fixture error' }) + '\n')); });
  });
  await new Promise((ok, fail) => { server.once('error', fail); server.listen(config.brokerSocket, ok); });
  return () => new Promise(ok => server.close(ok));
}
test('staged hooks do nothing and writes never reach a broker or memory store', async () => {
  const c = await fixture('staged');
  assert.deepEqual(await handleHook(c, { hook_event_name: 'UserPromptSubmit' }), {});
  await assert.rejects(callTool(c, 'tada_tasks', { op: 'submit', message: 'x' }, '1'), { code: 'INTEGRATION_STAGED' });
  await assert.rejects(callTool(c, 'bernard_mem_memory', { op: 'topics' }, '1'), { code: 'INTEGRATION_STAGED' });
  const result = await callTool(c, 'bernard_mem_context', { op: 'status' }, '1');
  assert.equal(result.integration_enabled, false); assert.equal(result.executor, 'pi-subagents-sdk');
});
test('readonly queries do not repair Markdown or mutate SQLite', async () => {
  const c = await fixture('read-only'); const file = join(c.memoryRoot, 'knowledge/bernard-main.md');
  writeFileSync(file, 'sentinel: do not repair in read-only');
  const before = hash(readFileSync(join(c.memoryRoot, 'memory.sqlite')));
  const data = await callTool(c, 'bernard_mem_memory', { op: 'search', topics: ['system#phone-pi'] }, '1');
  const topics = await callTool(c, 'bernard_mem_memory', { op: 'topics' }, 'topics');
  assert.deepEqual(topics.topics,[{name:'system#phone-pi',introduction:'合成实例的 Pi 能力与配置。'}]);
  assert.equal(data.total, 1); assert.equal(readFileSync(file, 'utf8'), 'sentinel: do not repair in read-only');
  assert.equal(hash(readFileSync(join(c.memoryRoot, 'memory.sqlite'))), before);
  await assert.rejects(callTool(c, 'bernard_mem_memory', { op: 'remember', id: 'x' }, '2'), { code: 'READ_ONLY' });
  await assert.rejects(callTool(c, 'bernard_mem_memory', { op: 'save_topic', topic: 'work#new', introduction: '合成说明。' }, 'new-topic'), { code: 'READ_ONLY' });
  await assert.rejects(callTool(c, 'tada_tasks', { op: 'submit', message: 'x' }, '3'), { code: 'READ_ONLY' });
});
test('standalone memory does not import old files from its current rules directory',async()=>{
  const c=await fixture('read-only'),file=join(c.bernardMemRoot,'workshop/knowledge/external.md');
  const old='---\ntopics: system#external\nintroduction: SYNTHETIC_EXTERNAL_RULES_KNOWLEDGE\n---\n# External synthetic knowledge\nOld synthetic body.';
  mkdirSync(resolve(file,'..'),{recursive:true});writeFileSync(file,old);
  const found=await callTool(c,'bernard_mem_memory',{op:'search',query:'SYNTHETIC_EXTERNAL_RULES_KNOWLEDGE'},'legacy-search');
  assert.equal(found.total,0);
  const topics=await callTool(c,'bernard_mem_memory',{op:'topics'},'legacy-topics');
  assert.ok(!topics.topics.some(topic=>topic.name==='system#external'));
  await assert.rejects(callTool(c,'bernard_mem_memory',{op:'read',id:'reference:knowledge/external.md'},'legacy-read'),{code:'MEMORY_ID_INVALID'});
  assert.equal(readFileSync(file,'utf8'),old);
  const close=await broker(c,()=>({executor:c.executor}));
  try{
    const status=await callTool(c,'bernard_mem_context',{op:'status'},'memory-paths');
    assert.equal(status.memory_root,realpathSync(c.memoryRoot));assert.equal(Object.hasOwn(status,'rules_root'),false);
    assert.equal(Object.hasOwn(status,'reference_root'),false);
  }finally{await close();}
});
test('backend contract changes and Codex executor configuration fail closed', async () => {
  const c = await fixture(); writeFileSync(join(c.bernardRoot, 'runtime/task-interface.ts'), '// drift');
  assert.throws(() => verifyBackend(c), { code: 'BACKEND_CONTRACT_CHANGED' });
  const raw = JSON.parse(readFileSync(c.filename)); raw.executor = 'codex'; writeFileSync(c.filename, JSON.stringify(raw));
  assert.throws(() => loadConfig(c.filename), { code: 'INVALID_CONFIG' });
});

test('configuration accepts only the current memory-root field without old-name aliases', async () => {
  const c = await fixture();
  const current = JSON.parse(readFileSync(c.filename));
  for (const old of ['bernardMenRoot', 'trumanRoot']) {
    const raw = { ...current, [old]: current.bernardMemRoot };
    delete raw.bernardMemRoot;
    writeFileSync(c.filename, JSON.stringify(raw));
    assert.throws(() => loadConfig(c.filename), { code: 'INVALID_CONFIG' });
  }
  writeFileSync(c.filename,JSON.stringify({...current,referenceRoot:current.bernardMemRoot}));
  assert.throws(()=>loadConfig(c.filename),{code:'INVALID_CONFIG'});
});
test('startup loads rules only and knowledge updates do not inject a fixed memory', async () => {
  const c = await fixture();
  const first = await handleHook(c, { hook_event_name: 'SessionStart', session_id: 's' });
  assert.ok(!first.hookSpecificOutput.additionalContext.includes('已核实使用Pi'));
  assert.match(first.hookSpecificOutput.additionalContext, /新事项启动协议/);
  assert.match(first.hookSpecificOutput.additionalContext, /自迭代规则/);
  assert.ok(first.hookSpecificOutput.additionalContext.includes(JSON.stringify(c.memoryRoot)));
  assert.ok(!first.hookSpecificOutput.additionalContext.includes('fixture rule: pi/BERNARD_ENTRY'));
  assert.ok(!/手机|Windows Bernard-mem/.test(first.hookSpecificOutput.additionalContext));
  const a = await turn(c, 's', 'one'); assert.match(a.text, /未变化/);
  const m = await openMemory(c, true); const prior = m.read('bernard-main');
  m.remember({ ...prior, body: '主人已确认的新长期约定' }, 'next'); m.close();
  const b = await turn(c, 's', 'two'); assert.match(b.text,/未变化/);assert.ok(!b.text.includes('主人已确认的新长期约定'));
  const read=await callTool(c,'bernard_mem_memory',{op:'read',id:'bernard-main'},'explicit-read');
  assert.equal(read.body,'主人已确认的新长期约定');
  writeFileSync(join(c.bernardMemRoot,'pi/BERNARD_ENTRY.md'),'changed fixture rule');
  assert.match((await turn(c,'s','three')).text,/未变化/);
});
test('unused legacy files do not block or refresh the injected rules', async () => {
  const c=await fixture();
  for(const rel of ['AGENTS.md','charter/principles.md','charter/evolution/policy.md','workshop/WORKSHOP.md'])rmSync(join(c.bernardMemRoot,rel));
  const loaded=loadEntry(c);
  assert.deepEqual(Object.keys(loaded.checked).sort(),['api_version','files','prompt_hash','prompt_version']);
  assert.equal(loaded.checked.files.length,3);
  const first=await handleHook(c,{hook_event_name:'SessionStart',session_id:'legacy-independent'});
  assert.match(first.hookSpecificOutput.additionalContext,/新事项启动协议/);
  assert.deepEqual(await handleHook(c,{hook_event_name:'PreToolUse',session_id:'legacy-independent'}),{});
  for(const rel of ['AGENTS.md','charter/principles.md','charter/evolution/policy.md','workshop/WORKSHOP.md'])
    writeFileSync(join(c.bernardMemRoot,rel),'x'.repeat(131073));
  assert.deepEqual(loadEntry(c).checked,loaded.checked);
  assert.match((await turn(c,'legacy-independent','changed-unused')).text,/未变化/);
});
test('missing packaged charter and invalid shared-root configuration block hook execution', async () => {
  const c = await fixture(),packageRoot=resolve(fileURLToPath(import.meta.resolve('@bernard/mem')),'../..');
  const isolated=join(temp,'missing-charter-'+seq);mkdirSync(isolated);
  for(const name of ['dist','adapters','bin','prompts','package.json'])cpSync(join(packageRoot,name),join(isolated,name),{recursive:true});
  writeFileSync(join(isolated,'prompts/charter/principles.md'),'');
  const result=spawnSync(process.execPath,[join(isolated,'bin/bernard-mem.mjs'),'hook','--client','codex','--root',c.memoryRoot],{input:JSON.stringify({hook_event_name:'SessionStart',session_id:'synthetic'}),encoding:'utf8'});
  assert.equal(result.status,0);assert.equal(JSON.parse(result.stdout).continue,false);assert.match(JSON.parse(result.stdout).stopReason,/MEMORY_PROMPT_INVALID/);
  const invalid={...c,memoryRoot:'relative'};
  assert.throws(()=>loadEntry(invalid),{code:'MEMORY_ROOT_INVALID'});
  const out = await handleHook(invalid, { hook_event_name: 'PreToolUse', session_id: 's' });
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny'); assert.equal(out.continue, undefined);
  assert.equal((await turn(invalid)).result.decision, 'block');
});
test('user evidence has metadata only; stale or fabricated turn references cannot dispatch', async () => {
  const c = await fixture(); const one = await turn(c, 's', 'one', '用户明确确认手机的约定');
  assert.equal(loadTurn(c, one.ref).session_id, 's');
  const memory = await openMemory(c);
  assert.equal(memory.sourceMetadata(one.source).role, 'user');
  assert.equal(memory.db.prepare("SELECT text FROM sources WHERE id=?").get(one.source).text, '');memory.close();
  await assert.rejects(callTool(c, 'bernard_mem_history', { op: 'read', id: one.source }, '1'), {code:'UNKNOWN_TOOL'});
  await turn(c, 's', 'two'); assert.throws(() => loadTurn(c, one.ref), { code: 'STALE_TURN' });
  assert.throws(() => loadTurn(c, 'f'.repeat(64)), { code: 'MISSING_TURN' });
});
test('task submissions are idempotent per real turn and use only the Pi broker', async () => {
  const c = await fixture(); const seen = []; const jobs = new Map();
  const close = await broker(c, data => {
    seen.push(data);
    if (data.op === 'health') return { executor: 'pi-subagents-sdk', max_active_branches: 3 };
    if (data.op === 'submit') { if (!jobs.has(data.id)) jobs.set(data.id, data); return { accepted: true }; }
    if (data.op === 'route') return { status: 'completed', tasks: [{ status: 'completed', result: 'PI_OK' }] };
    return {};
  });
  try {
    const t = await turn(c); const args = { op: 'submit', message: '执行无副作用检查', turn_ref: t.ref };
    const a = await callTool(c, 'tada_tasks', args, 'call1'); const b = await callTool(c, 'tada_tasks', args, 'call2');
    assert.equal(a.read_task, b.read_task); assert.equal(jobs.size, 1); assert.equal(a.business_completed, false);
    const [origin] = [...jobs.values()].map(j => j.origin);
    assert.equal(origin.channel, 'codex:session-one'); assert.equal(origin.role, 'a2a'); assert.equal(origin.project, '');
    assert.equal(origin.confirmation, undefined);
    const read = await callTool(c, 'tada_tasks', { op: 'read', read_task: a.read_task }, 'r');
    assert.equal(read.tasks[0].result, 'PI_OK');
    const t2 = await turn(c, 'session-one', 'turn-two');
    await callTool(c, 'tada_tasks', { ...args, turn_ref: t2.ref }, 'call3'); assert.equal(jobs.size, 2);
    assert.ok(seen.every(j => ['health','submit','route'].includes(j.op)));
  } finally { await close(); }
});
test('lost submit response exposes the original receipt and read recovers without another submit', async () => {
  const c=await fixture();const t=await turn(c,'lost-session','lost-turn','synthetic request');let submissions=0;
  const server=createServer(socket=>socket.once('data',raw=>{
    const data=JSON.parse(String(raw));
    if(data.op==='submit'){submissions++;socket.end('null\n');return;}
    socket.end(JSON.stringify({ok:true,data:data.op==='health'?{executor:c.executor}:{route_id:data.id,status:'completed',tasks:[]}})+'\n');
  }));
  await new Promise(resolve=>server.listen(c.brokerSocket,resolve));
  try{
    let failure;
    await assert.rejects(callTool(c,'tada_tasks',{op:'submit',message:'synthetic request',turn_ref:t.ref},'lost'),error=>{
      failure=error;return error.code==='BROKER_PROTOCOL_ERROR';
    });
    assert.equal(failure.context.effect,'unknown');assert.equal(failure.context.retryable,false);assert.match(failure.context.read_task,/^route:codex-/);
    const read=await callTool(c,'tada_tasks',{op:'read',read_task:failure.context.read_task},'read');
    assert.equal(read.status,'completed');assert.equal(submissions,1);
  }finally{await new Promise(resolve=>server.close(resolve));}
});

test('foreign origin and incompatible task parameters cannot be injected', async () => {
  const c = await fixture();
  await assert.rejects(callTool(c, 'tada_tasks', { op: 'submit', message: 'x', role: 'front' }, '1'), { code: 'INVALID_ARGUMENTS' });
  await assert.rejects(callTool(c, 'tada_tasks', { op: 'query', message: 'x' }, '1'));
  await assert.rejects(callTool(c, 'tada_tasks', { op: 'read', read_task: '../secret', query: 'x' }, '1'));
});
test('executor mismatch is detected before accepting a task', async () => {
  const c = await fixture(); const close = await broker(c, () => ({ executor: 'codex' }));
  try {
    const t = await turn(c);
    await assert.rejects(callTool(c, 'tada_tasks', { op: 'submit', message: 'x', turn_ref: t.ref }, '1'), { code: 'EXECUTOR_MISMATCH' });
  } finally { await close(); }
});
test('knowledge writes need neither sources nor expected version and preserve revisions', async () => {
  const c = await fixture();
  const args = { op: 'remember', id: 'project-memory', kind: 'knowledge', title: '项目记忆', topics: ['system#phone-pi'],
    introduction: '经用户确认的项目记忆方式', body: '用户确认采用本地长期记忆。' };
  assert.equal((await callTool(c, 'bernard_mem_memory', args, '1')).revision, 1);
  assert.equal((await callTool(c, 'bernard_mem_memory', args, '2')).revision, 2);
  assert.equal((await callTool(c, 'bernard_mem_memory', { ...args, body: 'updated' }, '3')).revision, 3);
  assert.equal((await callTool(c, 'bernard_mem_memory', { ...args, id: 'optional-source', source_ids: Array.from({length:35},(_,i)=>'unregistered-'+i) }, '4')).saved,true);
  assert.equal((await callTool(c,'bernard_mem_memory',{op:'restore',id:args.id,revision:1},'restore')).revision,4);
  assert.equal((await callTool(c,'bernard_mem_memory',args,'return-to-old-content')).revision,5);
  await assert.rejects(callTool(c, 'bernard_mem_memory', { ...args, id: 'reference:knowledge/x.md' }, '5'), /知识ID/);
});
test('PostToolUse records generic success evidence without storing tool bodies or treating secrets as valid evidence', async () => {
  const c = await fixture();
  const event = { hook_event_name: 'PostToolUse', session_id: 's', turn_id: 't', tool_use_id: 'a', tool_name: 'Bash',
    tool_input: { command: 'pwd' }, tool_response: { exit_code: 0, output: '/home/test' } };
  const result = await handleHook(c, event); assert.match(result.hookSpecificOutput.additionalContext, /来源状态记录=true/);
  const sec = await handleHook(c, { ...event, tool_use_id: 'b', tool_response: { exit_code: 0, output: 'api_key=abcdefghijklmno' } });
  assert.match(sec.hookSpecificOutput.additionalContext, /来源状态记录=false/);
  const mcp = await handleHook(c, { ...event, tool_use_id: 'c', tool_name: 'mcp__example__query_records', tool_response: { content: [{ type: 'text', text: 'synthetic-tool-result-987654321' }] } });
  assert.match(mcp.hookSpecificOutput.additionalContext, /来源状态记录=true/);
  const memory = await openMemory(c); const all = memory.db.prepare('SELECT * FROM sources').all(); memory.close();
  assert.ok(all.every(source => source.text === ''));assert.ok(!JSON.stringify(all).includes('987654321')); assert.ok(!JSON.stringify(all).includes('abcdefghijklmno'));
});
test('staged MCP protocol initializes and tools discovery works without backend use', async () => {
  const c = await fixture('staged'); rmSync(c.bernardRoot, { recursive: true });
  const node = process.platform === 'android' && /\/linker(?:64)?$/.test(process.execPath) ?
    join(process.env.PREFIX || '/data/data/com.termux/files/usr', 'bin/node') : process.execPath;
  const child = spawn(node, [join(ROOT, 'mcp/server.mjs')], { env: { ...process.env, BERNARD_CODEX_CONFIG: c.filename }, stdio: ['pipe','pipe','pipe'] });
  let buf = '', stderr = ''; const pending = new Map(); let next = 0;
  child.stderr.on('data', b => { stderr += b; });
  child.stdout.on('data', b => { buf += b; let i; while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1); const msg = JSON.parse(line); pending.get(msg.id)?.(msg); pending.delete(msg.id);
  } });
  const rpc = (method, params = {}) => new Promise((ok, fail) => {
    const id = ++next; const timer = setTimeout(() => fail(new Error('MCP timeout: ' + stderr)), 5000);
    pending.set(id, msg => { clearTimeout(timer); ok(msg); }); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  try {
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'test', version: '1' }, capabilities: {} });
    assert.equal(init.result.serverInfo.name, 'bernard-codex');
    assert.deepEqual((await rpc('tools/list')).result.tools.map(x => x.name), TOOLS.map(x => x.name));
    const blocked = await rpc('tools/call', { name: 'tada_tasks', arguments: { op: 'submit', message: 'do not execute' } });
    assert.equal(blocked.result.isError, true); assert.match(blocked.result.content[0].text, /INTEGRATION_STAGED/);
    assert.match((await rpc('resources/read', { uri: 'bernard://bernard-mem/entry' })).result.contents[0].text, /staged/);
  } finally { child.stdin.end(); await new Promise(ok => child.once('exit', ok)); }
});
