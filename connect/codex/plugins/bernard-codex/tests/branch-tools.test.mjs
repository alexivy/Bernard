import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,symlinkSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {MemoryStore} from '@bernard/mem';
import {createBranchTools} from '../lib/branch-tools.mjs';
import {loadConfig} from '../lib/config.mjs';

const source=fileURLToPath(new URL('../../../../../core/agent',import.meta.url));
function fixture(extra={}){
  const cwd=mkdtempSync(join(tmpdir(),'codex-branch-tools-')),memoryRoot=join(cwd,'Bernard'),rulesRoot=join(cwd,'rules');
  for(const name of ['pi/BERNARD_ENTRY.md']){
    mkdirSync(join(rulesRoot,name,'..'),{recursive:true});writeFileSync(join(rulesRoot,name),'synthetic rule '+name);
  }
  mkdirSync(join(rulesRoot,'workshop'),{recursive:true});
  const store=new MemoryStore(memoryRoot);store.saveTopic('work#implementation','编写、修改代码及验证实现。');store.close();
  return {cwd,memoryRoot,rulesRoot,tools:createBranchTools({bernardRoot:source,cwd,memoryRoot,rulesRoot,...extra})};
}
const context={sessionId:'synthetic-thread',turnId:'synthetic-turn',callId:'synthetic-call'};
let callSequence=0;
const invoke=(tools,tool,args,ctx={})=>tools.execute({tool,arguments:args},{...context,callId:'synthetic-call-'+(++callSequence),...ctx});
const body=result=>JSON.parse(result.contentItems[0].text);
const knowledge={id:'synthetic-branch-memory',kind:'knowledge',title:'合成知识',introduction:'直接验证的合成规则',body:'仅用于测试的稳定事实。',topics:['work#implementation']};

test('Codex and Claude shared branch catalogs never expose main chat history',async()=>{
 const f=fixture();try{
  assert.equal(f.tools.definitions('branch').some(tool=>tool.name==='bernard_chat_history'),false);
  assert.equal(f.tools.definitions('review').some(tool=>tool.name==='bernard_chat_history'),false);
  const denied=await invoke(f.tools,'bernard_chat_history',{op:'search',pattern:'synthetic'});
  assert.equal(denied.success,false);assert.equal(body(denied).error.code,'BRANCH_TOOL_FORBIDDEN');
 }finally{f.tools.close?.();}
});

test('Codex branch and review tools require Topic introductions and return them for selection and recall',async()=>{
  const f=fixture(),topic='work#pagination',introduction='按游标读取与导出数据，不含页面样式。';
  try{
    const missing=await invoke(f.tools,'bernard_mem_memory',{op:'save_topic',topic});
    assert.equal(missing.success,false);assert.equal(body(missing).error.code,'MEMORY_TOPIC_INTRODUCTION_REQUIRED');
    const unknown=await invoke(f.tools,'bernard_mem_memory',{op:'remember',...knowledge,topics:[topic]});
    assert.equal(unknown.success,false);assert.equal(body(unknown).error.effect,'none');
    const saved=await invoke(f.tools,'bernard_mem_memory',{op:'save_topic',topic,introduction},{...context,review:true});
    assert.equal(saved.success,true);assert.equal(body(saved).introduction,introduction);
    const listed=body(await invoke(f.tools,'bernard_mem_memory',{op:'topics'}));
    assert.deepEqual(listed.topics.find(item=>item.name===topic),{name:topic,introduction});
    assert.equal((await invoke(f.tools,'bernard_mem_memory',{op:'remember',...knowledge,topics:[topic]})).success,true);
    const found=body(await invoke(f.tools,'bernard_mem_memory',{op:'search',topics:[topic]}));
    assert.equal(found.documents[0].id,knowledge.id);
  }finally{await f.tools.close();}
});

test('branch memory uses only its instance database while current rules and reusable tools remain separate',async()=>{
  const f=fixture(),oldFiles=new Map([
    ['workshop/knowledge/legacy.md','---\ntopics: system#external\nintroduction: SYNTHETIC_OLD_KNOWLEDGE\n---\n# Legacy synthetic knowledge\nOld synthetic body.'],
    ['workshop/notebook/legacy.md','---\ntopics: system#external\nintroduction: SYNTHETIC_OLD_NOTEBOOK\n---\n# Legacy synthetic notebook\nOld synthetic notebook.'],
    ['workshop/topics/topic_category_system.md','---\ntopics:\n  - name: system#external\n    introduction: SYNTHETIC_OLD_TOPIC\n---\n'],
    ['workshop/worklog.csv','id,topics,introduction\nsynthetic-old-task,system#external,SYNTHETIC_OLD_WORKLOG\n'],
  ]);
  for(const [relative,text] of oldFiles){const file=join(f.rulesRoot,relative);mkdirSync(join(file,'..'),{recursive:true});writeFileSync(file,text);}
  try{
    assert.ok(f.tools.instructions.includes('新事项启动协议'));assert.ok(f.tools.instructions.includes('自迭代规则'));
    assert.ok(f.tools.definitions('review').some(tool=>tool.name==='bernard_verified_tool'));
    assert.deepEqual(body(await invoke(f.tools,'bernard_mem_memory',{op:'search'})).documents,[]);
    assert.ok(!body(await invoke(f.tools,'bernard_mem_memory',{op:'topics'})).topics.some(topic=>topic.name==='system#external'));
    const old=await invoke(f.tools,'bernard_mem_memory',{op:'read',id:'reference:knowledge/legacy.md'});
    assert.equal(old.success,false);assert.equal(body(old).error.code,'MEMORY_ID_INVALID');
    const topic='work#current',introduction='当前实例中直接验证的事项。';
    assert.equal((await invoke(f.tools,'bernard_mem_memory',{op:'save_topic',topic,introduction},{...context,review:true})).success,true);
    assert.equal((await invoke(f.tools,'bernard_mem_memory',{op:'remember',...knowledge,topics:[topic]})).success,true);
    assert.equal(body(await invoke(f.tools,'bernard_mem_memory',{op:'read',id:knowledge.id})).body,knowledge.body);
    assert.deepEqual(body(await invoke(f.tools,'bernard_mem_memory',{op:'search'})).documents.map(document=>document.id),[knowledge.id]);
    assert.deepEqual(body(await invoke(f.tools,'bernard_mem_memory',{op:'topics'})).topics.find(item=>item.name===topic),{name:topic,introduction});
    for(const [relative,text] of oldFiles)assert.equal(readFileSync(join(f.rulesRoot,relative),'utf8'),text);
  }finally{await f.tools.close();}
});

test('branch tools write the same MemoryStore and preserve optional source semantics while review denies restore/report',async()=>{
  let report;
  const f=fixture({report:async(value,binding)=>{report={value,binding};return {accepted:true};}});
  const saved=await invoke(f.tools,'bernard_mem_memory',{op:'remember',...knowledge,source_ids:Array.from({length:1100},(_,i)=>'optional-'+i)});
  assert.equal(saved.success,true);assert.equal(body(saved).revision,1);
  const read=await invoke(f.tools,'bernard_mem_memory',{op:'read',id:knowledge.id});assert.equal(body(read).body,knowledge.body);
  assert.equal((await invoke(f.tools,'bernard_branch_status',{kind:'progress',background:'synthetic work',message:'synthetic progress'})).success,true);
  assert.equal(report.binding.sessionId,context.sessionId);assert.ok(!Object.hasOwn(report.value,'task_id'));
  assert.equal((await invoke(f.tools,'bernard_branch_status',{kind:'progress',background:'synthetic work',message:'x',task_id:'forged'})).success,false);
  assert.equal((await invoke(f.tools,'tada_tasks',{op:'submit',message:'unexpected'})).success,false);
  assert.equal((await invoke(f.tools,'bernard_mem_memory',{op:'restore',id:knowledge.id,revision:1},{...context,review:true})).success,false);
  assert.equal((await invoke(f.tools,'bernard_branch_status',{kind:'progress',background:'x',message:'x'},{...context,review:true})).success,false);
  assert.equal((await invoke(f.tools,'bernard_mem_memory',{op:'remember',...knowledge},{...context,review:true,callId:'review-write'})).success,true);
  assert.equal((await invoke(f.tools,'bernard_mem_memory',{op:'restore',id:knowledge.id,revision:1},{...context,callId:'branch-restore'})).success,true);
  const store=new MemoryStore(f.memoryRoot);assert.equal(store.read(knowledge.id).revision,3);store.close();f.tools.close();
});

test('native source references retain fingerprints and role context without transcript bodies',async()=>{
  const f=fixture(),text='synthetic user data that must not become a transcript archive';
  const id=await f.tools.recordSource({threadId:context.sessionId,turnId:context.turnId,itemId:'native-item',role:'user',text,timestamp:12});
  const store=new MemoryStore(f.memoryRoot),ref=store.sourceMetadata(id);
  assert.equal(ref.role,'context');assert.equal(ref.entry_id,context.turnId+'/native-item');assert.equal(ref.session_file,'codex-native://'+context.sessionId);
  assert.ok(ref.fingerprint);assert.ok(!JSON.stringify(ref).includes(text));assert.equal(store.db.prepare('SELECT text FROM sources WHERE id=?').get(id).text,'');
  const full=await f.tools.recordSource({threadId:context.sessionId,turnId:context.turnId,itemId:'native-turn/native-item',role:'toolResult',text:'synthetic result',timestamp:13});
  assert.equal(store.sourceMetadata(full).entry_id,'native-turn/native-item');
  store.close();f.tools.close();
});

test('source references and metrics reuse an open store without repairing all knowledge on each event',async()=>{
  const f=fixture();
  await invoke(f.tools,'bernard_mem_memory',{op:'remember',...knowledge});
  await f.tools.recordSource({threadId:context.sessionId,turnId:context.turnId,itemId:'first',role:'context',text:'synthetic initial reference',timestamp:20});
  const projection=join(f.memoryRoot,'knowledge',knowledge.id+'.md');
  const exporter=MemoryStore.open(f.memoryRoot,{create:false});mkdirSync(join(f.memoryRoot,'knowledge'),{recursive:true});writeFileSync(projection,exporter.exportMarkdown(knowledge.id).content);exporter.close();
  writeFileSync(projection,'SYNTHETIC_PROJECTION_SENTINEL');
  await Promise.all([
    f.tools.recordSource({threadId:context.sessionId,turnId:context.turnId,itemId:'second',role:'toolResult',text:'synthetic next reference',timestamp:21}),
    f.tools.metric({kind:'synthetic-source-metric'}),
  ]);
  assert.equal(readFileSync(projection,'utf8'),'SYNTHETIC_PROJECTION_SENTINEL');
  await f.tools.close();
  const store=new MemoryStore(f.memoryRoot);
  assert.equal(store.db.prepare('SELECT count(*) AS total FROM source_refs').get().total,2);
  assert.equal(store.db.prepare('SELECT count(*) AS total FROM metrics').get().total,1);store.close();
  assert.equal(await f.tools.recordSource({threadId:context.sessionId,role:'context',text:'closed source'}),undefined);
});

test('verified tool saves require a current read and stay in the owned directory without symlink traversal',async()=>{
  const f=fixture(),sourcePath=join(f.cwd,'verified.py'),target=join(f.memoryRoot,'tools/export.py');
  writeFileSync(sourcePath,'print("synthetic success")\n');
  const copy={source_path:sourcePath,relative_path:'export.py'};
  assert.equal((await invoke(f.tools,'bernard_verified_tool',copy)).success,false);
  assert.equal((await invoke(f.tools,'bernard_review_read',{path:sourcePath})).success,true);
  assert.equal((await invoke(f.tools,'bernard_verified_tool',{...copy,relative_path:'../../outside.py'})).success,false);
  assert.equal((await invoke(f.tools,'bernard_verified_tool',copy)).success,true);
  assert.equal(readFileSync(target,'utf8'),readFileSync(sourcePath,'utf8'));
  const outside=join(f.cwd,'outside');mkdirSync(outside);symlinkSync(outside,join(f.memoryRoot,'tools/redirect'));
  assert.equal((await invoke(f.tools,'bernard_verified_tool',{...copy,relative_path:'redirect/bad.py'})).success,false);
  writeFileSync(sourcePath,'changed source\n');assert.equal((await invoke(f.tools,'bernard_verified_tool',copy)).success,false);
  await invoke(f.tools,'bernard_review_read',{path:sourcePath});assert.equal((await invoke(f.tools,'bernard_verified_tool',copy)).success,true);
  assert.equal(readFileSync(target,'utf8'),'changed source\n');f.tools.close();
});

test('an instance without a rules root does not expose a reusable-tool writer',()=>{
  const f=fixture();const tools=createBranchTools({bernardRoot:source,memoryRoot:f.memoryRoot,cwd:f.cwd});
  assert.ok(!tools.definitions('review').some(tool=>tool.name==='bernard_verified_tool'));tools.close();f.tools.close();
});

test('explicit instance memory root overrides the old independent plugin derivation without activating writes',()=>{
  const f=fixture(),configFile=join(f.cwd,'config.json');
  writeFileSync(configFile,JSON.stringify({schema:1,mode:'staged',executor:'codex-cli',bernardRoot:source,bernardState:join(f.cwd,'.bernard/agent'),bernardMemRoot:f.rulesRoot,pluginState:join(f.cwd,'plugin')}));
  const keys=['BERNARD_MEM_MEMORY_ROOT','BERNARD_MEM_REFERENCE_ROOT','BERNARD_RUN_ROOT','BERNARD_CODEX_ACCESS'],old=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
  try{
    process.env.BERNARD_RUN_ROOT=f.cwd;process.env.BERNARD_MEM_MEMORY_ROOT=f.memoryRoot;process.env.BERNARD_CODEX_ACCESS='active';
    process.env.BERNARD_MEM_REFERENCE_ROOT=join(f.cwd,'unused-old-reference');
    const loaded=loadConfig(configFile);assert.equal(loaded.memoryRoot,f.memoryRoot);assert.equal(loaded.mode,'staged');
    assert.equal(Object.hasOwn(loaded,'referenceRoot'),false);
    delete process.env.BERNARD_MEM_MEMORY_ROOT;assert.equal(loadConfig(configFile).memoryRoot,resolve(f.cwd,'Bernard'));
  }finally{for(const key of keys)if(old[key]===undefined)delete process.env[key];else process.env[key]=old[key];f.tools.close();}
});
