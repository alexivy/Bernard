import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync} from 'node:fs';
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
  const store=new MemoryStore(memoryRoot);
  store.saveTopic('work#implementation','编写、修改代码及验证实现。');
  store.saveTopic('work#pagination','按游标读取与导出数据，不含页面样式。');
  store.remember({id:'synthetic-branch-memory',kind:'knowledge',title:'合成知识',introduction:'直接验证的合成规则',body:'仅用于测试的稳定事实。',topics:['work#pagination']});
  store.saveMatter({id:'synthetic-matter',title:'合成事项',introduction:'测试事项',body:'事项正文',status:'processing',topics:['work#implementation']});
  store.saveAsset({id:'synthetic-tool',type:'script',title:'合成脚本',introduction:'只读测试脚本',body:'脚本说明',topics:['work#implementation'],verification:'verified',files:[{path:'run.sh',content:'echo ok\n',executable:true}]});
  store.close();
  return {cwd,memoryRoot,rulesRoot,tools:createBranchTools({bernardRoot:source,cwd,memoryRoot,rulesRoot,...extra})};
}
const context={sessionId:'synthetic-thread',turnId:'synthetic-turn',callId:'synthetic-call'};
let callSequence=0;
const invoke=(tools,tool,args,ctx={})=>tools.execute({tool,arguments:args},{...context,callId:'synthetic-call-'+(++callSequence),...ctx});
const body=result=>JSON.parse(result.contentItems[0].text);

test('Codex and Claude shared branch catalogs never expose main chat history, context stats, or write tools',async()=>{
 const f=fixture();try{
  const branchNames=f.tools.definitions('branch').map(tool=>tool.name);
  const reviewNames=f.tools.definitions('review').map(tool=>tool.name);
  assert.equal(branchNames.includes('bernard_chat_history'),false);
  assert.equal(branchNames.includes('bernard_mem_context'),false);
  assert.equal(branchNames.includes('bernard_verified_tool'),false);
  assert.deepEqual(reviewNames.sort(),['bernard_mem_memory','bernard_review_read']);
  const memTool=f.tools.definitions('branch').find(tool=>tool.name==='bernard_mem_memory');
  assert.deepEqual(memTool.inputSchema.properties.op.enum,['topics','search','read','revisions']);
  const denied=await invoke(f.tools,'bernard_chat_history',{op:'search',pattern:'synthetic'});
  assert.equal(denied.success,false);assert.equal(body(denied).error.code,'BRANCH_TOOL_FORBIDDEN');
 }finally{await f.tools.close?.();}
});

test('branch and review tools read knowledge, matter, and tool assets while rejecting all memory mutations',async()=>{
  const f=fixture();
  try{
    assert.ok(f.tools.instructions.includes('只读'));
    assert.equal(f.tools.instructions.includes('新事项启动协议'),false);
    const listed=body(await invoke(f.tools,'bernard_mem_memory',{op:'topics'}));
    assert.ok(listed.topics.some(item=>item.name==='work#pagination'));
    const found=body(await invoke(f.tools,'bernard_mem_memory',{op:'search',topics:['work#pagination']}));
    assert.equal(found.documents[0].id,'synthetic-branch-memory');
    assert.equal(body(await invoke(f.tools,'bernard_mem_memory',{op:'read',id:'synthetic-branch-memory'})).body,'仅用于测试的稳定事实。');
    assert.equal(body(await invoke(f.tools,'bernard_mem_memory',{op:'revisions',id:'synthetic-branch-memory'})).revisions.length,1);
    assert.equal(body(await invoke(f.tools,'bernard_mem_memory',{op:'read',entity:'matter',id:'synthetic-matter'})).body,'事项正文');
    assert.equal(body(await invoke(f.tools,'bernard_mem_memory',{op:'read',entity:'tool',id:'synthetic-tool',file:'run.sh'})).body,'echo ok\n');

    for(const mode of [{},{review:true}]){
      for(const op of ['save_topic','remember','delete','restore','delete_topic','replace_topic','mark_consolidation']){
        const denied=await invoke(f.tools,'bernard_mem_memory',{op,id:'x',topic:'work#x'},mode);
        assert.equal(denied.success,false);
        assert.equal(body(denied).error.code,'MEMORY_READ_ONLY');
      }
    }
    const ctxDenied=await invoke(f.tools,'bernard_mem_context',{op:'status'});
    assert.equal(ctxDenied.success,false);assert.equal(body(ctxDenied).error.code,'BRANCH_TOOL_FORBIDDEN');
  }finally{await f.tools.close();}
});

test('branch memory uses only its instance database and ignores legacy rules files',async()=>{
  const f=fixture(),oldFiles=new Map([
    ['workshop/knowledge/legacy.md','---\ntopics: system#external\nintroduction: SYNTHETIC_OLD_KNOWLEDGE\n---\n# Legacy synthetic knowledge\nOld synthetic body.'],
  ]);
  for(const [relative,text] of oldFiles){const file=join(f.rulesRoot,relative);mkdirSync(join(file,'..'),{recursive:true});writeFileSync(file,text);}
  try{
    assert.ok(!body(await invoke(f.tools,'bernard_mem_memory',{op:'topics'})).topics.some(topic=>topic.name==='system#external'));
    const old=await invoke(f.tools,'bernard_mem_memory',{op:'read',id:'reference:knowledge/legacy.md'});
    assert.equal(old.success,false);assert.equal(body(old).error.code,'MEMORY_ID_INVALID');
    for(const [relative,text] of oldFiles)assert.equal(readFileSync(join(f.rulesRoot,relative),'utf8'),text);
  }finally{await f.tools.close();}
});

test('branch status report works in branch mode and is blocked in review mode; bernard_review_read reads local files safely',async()=>{
  let report;
  const f=fixture({report:async(value,binding)=>{report={value,binding};return {accepted:true};}});
  try{
    assert.equal((await invoke(f.tools,'bernard_branch_status',{kind:'progress',background:'synthetic work',message:'synthetic progress'})).success,true);
    assert.equal(report.binding.sessionId,context.sessionId);assert.ok(!Object.hasOwn(report.value,'task_id'));
    assert.equal((await invoke(f.tools,'bernard_branch_status',{kind:'progress',background:'synthetic work',message:'x',task_id:'forged'})).success,false);
    assert.equal((await invoke(f.tools,'tada_tasks',{op:'submit',message:'unexpected'})).success,false);
    assert.equal((await invoke(f.tools,'bernard_branch_status',{kind:'progress',background:'x',message:'x'},{...context,review:true})).success,false);
    const sourcePath=join(f.cwd,'verified.py');writeFileSync(sourcePath,'print("synthetic success")\n');
    const readRes=await invoke(f.tools,'bernard_review_read',{path:sourcePath},{...context,review:true});
    assert.equal(readRes.success,true);assert.match(body(readRes).text,/synthetic success/);
    const verifiedToolDenied=await invoke(f.tools,'bernard_verified_tool',{source_path:sourcePath,relative_path:'export.py'},{...context,review:true});
    assert.equal(verifiedToolDenied.success,false);assert.equal(body(verifiedToolDenied).error.code,'BRANCH_TOOL_FORBIDDEN');
  }finally{await f.tools.close();}
});

test('explicit instance memory root overrides the old independent plugin derivation without activating writes',async()=>{
  const f=fixture(),configFile=join(f.cwd,'config.json');
  writeFileSync(configFile,JSON.stringify({schema:1,mode:'staged',executor:'codex-cli',bernardRoot:source,bernardState:join(f.cwd,'.bernard/agent'),bernardMemRoot:f.rulesRoot,pluginState:join(f.cwd,'plugin')}));
  const keys=['BERNARD_MEM_MEMORY_ROOT','BERNARD_MEM_REFERENCE_ROOT','BERNARD_RUN_ROOT','BERNARD_CODEX_ACCESS'],old=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
  try{
    process.env.BERNARD_RUN_ROOT=f.cwd;process.env.BERNARD_MEM_MEMORY_ROOT=f.memoryRoot;process.env.BERNARD_CODEX_ACCESS='active';
    process.env.BERNARD_MEM_REFERENCE_ROOT=join(f.cwd,'unused-old-reference');
    const loaded=loadConfig(configFile);assert.equal(loaded.memoryRoot,f.memoryRoot);assert.equal(loaded.mode,'staged');
    assert.equal(Object.hasOwn(loaded,'referenceRoot'),false);
    delete process.env.BERNARD_MEM_MEMORY_ROOT;assert.equal(loadConfig(configFile).memoryRoot,resolve(f.cwd,'Bernard'));
  }finally{for(const key of keys)if(old[key]===undefined)delete process.env[key];else process.env[key]=old[key];await f.tools.close();}
});
