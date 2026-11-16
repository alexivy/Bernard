import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,mkdirSync,symlinkSync,writeFileSync,existsSync,readdirSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {BranchProcess} from '../runtime/branch-process.ts';
import {SubagentExecutor} from '../runtime/subagent-worker.ts';
import {TaskStore} from '../src/store.ts';
import {createAdmissionSchema} from '../runtime/admission-store.ts';
import {Type} from 'typebox';
import {
  createAgentSession,DefaultResourceLoader,ModelRuntime,SessionManager,SettingsManager,defineTool,
  type ExtensionFactory,type ExtensionContext,
} from '@earendil-works/pi-coding-agent';
import {createBernardMem,bernardMemReview,type BernardMemPreparedReview} from '../src/bernard-mem/index.ts';
import {MemoryStore} from '@bernard/mem';
import {reviewSnapshot,reviewToolWrite} from '../src/bernard-mem/review.ts';
import {fakeResponses,type Payload} from './fake-responses.ts';

const input=(p:Payload)=>JSON.stringify(p.input);
const review=(p:Payload)=>input(p).includes('[BERNARD_MEMORY_REVIEW]');
const knowledge={id:'export-pagination',kind:'knowledge',title:'分页导出',introduction:'合成接口的已验证分页方法',
  topics:['work#implementation'],body:'合成测试中按next_cursor取到空值；完成后核对总数。'};
async function open(baseUrl:string,role:'main'|'worker'|'router'|'ihub'|'a2a'='worker',extensions:ExtensionFactory[]=[],ownedTools=true){
  const root=mkdtempSync(join(tmpdir(),'bernard-review-')),rulesRoot=join(root,'rules');
  mkdirSync(join(root,'agent'));
  if(ownedTools)mkdirSync(join(rulesRoot,'workshop','tools'),{recursive:true});
  const seed=new MemoryStore(join(root,'memory'));seed.saveTopic('work#implementation','编写、修改代码及验证实现。');seed.close();
  const settings=SettingsManager.inMemory({retry:{enabled:false},compaction:{enabled:false,keepRecentTokens:64,reserveTokens:2000}});
  const runtime=await ModelRuntime.create({authPath:join(root,'agent','auth.json'),modelsPath:null,allowModelNetwork:false,refreshOnCreate:false});
  runtime.registerProvider('review-fixture',{api:'openai-responses',apiKey:'synthetic-key',baseUrl,models:[{
    id:'branch-model',name:'branch-model',reasoning:true,input:['text'],contextWindow:128000,maxTokens:4096,
    cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}]});
  const loader=new DefaultResourceLoader({cwd:root,agentDir:join(root,'agent'),settingsManager:settings,
    noExtensions:true,noSkills:true,noContextFiles:true,noPromptTemplates:true,noThemes:true,
    extensionFactories:[createBernardMem({root:join(root,'memory'),
      toolsRoot:ownedTools?join(rulesRoot,'workshop/tools'):undefined,role}),...extensions]});
  await loader.reload();
  const {session}=await createAgentSession({cwd:root,modelRuntime:runtime,model:runtime.getModel('review-fixture','branch-model'),
    thinkingLevel:'low',settingsManager:settings,resourceLoader:loader,sessionManager:SessionManager.create(root,join(root,'sessions'))});
  await session.bindExtensions({mode:'json'});
  const capsules=new Set<BernardMemPreparedReview>();
  const prepare=()=>{
    const handle=bernardMemReview(session.sessionId);assert.ok(handle);
    const previous=process.env.PI_CODING_AGENT_DIR;process.env.PI_CODING_AGENT_DIR=join(root,'agent');
    try{const prepared=handle.prepare();assert.ok(prepared);capsules.add(prepared);return prepared;}
    finally{if(previous===undefined)delete process.env.PI_CODING_AGENT_DIR;else process.env.PI_CODING_AGENT_DIR=previous;}
  };
  let stopped=false;
  const shutdown=async()=>{if(stopped)return;stopped=true;await session.extensionRunner.emit({type:'session_shutdown',reason:'quit'});session.dispose();};
  return {session,root,rulesRoot,prepare,shutdown,review:(signal=new AbortController().signal)=>prepare().run(signal),
    async close(){await Promise.all([...capsules].map(c=>c.dispose()));await shutdown();}};
}
async function until(condition:()=>boolean){const end=Date.now()+10000;while(!condition()){if(Date.now()>end)throw Error('timeout');await new Promise(r=>setTimeout(r,10));}}

test('worker review saves knowledge without changing the branch answer, history or subsequent context',async()=>{
  let steps=0,businessCalls=0;
  const topic='work#pagination',introduction='分页读取与导出；不包括界面样式。';
  let beforeEntries='',beforeContext='',beforeFile='';
  const server=await fakeResponses(p=>{
    if(!review(p))return {text:'ORIGINAL_BRANCH_RESULT'};
    const step=steps++;
    if(step===0){
      beforeEntries=JSON.stringify(parent.session.sessionManager.getEntries());
      beforeContext=JSON.stringify(parent.session.messages);
      beforeFile=readFileSync(parent.session.sessionFile!,'utf8');
    }
    if(step===0)return {tool:{name:'business',args:{}}}; // Must remain unavailable.
    if(step===1)return {tool:{name:'bernard_mem_memory',args:{op:'save_topic',topic,introduction}}};
    if(step===2)return {tool:{name:'bernard_mem_memory',args:{op:'topics'}}};
    if(step===3){assert.match(input(p),/分页读取与导出；不包括界面样式/);return {tool:{name:'bernard_mem_memory',args:{op:'remember',...knowledge,topics:[topic]}}};}
    return {text:'REVIEW_ONLY_RESULT'};
  });
  const parent=await open(server.baseUrl,'worker',[pi=>{
    pi.registerTool(defineTool({name:'business',label:'synthetic business',description:'synthetic side effect',parameters:Type.Object({}),
      execute:async()=>{businessCalls++;return {content:[],details:{}};}}));
  }]);
  try{
    await parent.session.prompt('SYNTHETIC_PAGINATION_TASK');
    assert.equal(parent.session.getLastAssistantText(),'ORIGINAL_BRANCH_RESULT');
    assert.equal(server.requests.filter(review).length,0,'business output is ready before review starts');
    const prepared=parent.prepare(),signal=new AbortController().signal;
    await Promise.all([prepared.run(signal),prepared.run(signal)]);
    assert.equal(parent.session.messages.filter(m=>m.role==='assistant').length,1);
    const serialized=JSON.stringify(parent.session.sessionManager.getEntries());
    assert.ok(!serialized.includes('BERNARD_MEMORY_REVIEW'));assert.ok(!serialized.includes('REVIEW_ONLY_RESULT'));
    assert.ok(!serialized.includes('export-pagination'));assert.equal(businessCalls,0);
    assert.equal(serialized,beforeEntries);assert.equal(JSON.stringify(parent.session.messages),beforeContext);assert.equal(readFileSync(parent.session.sessionFile!,'utf8'),beforeFile);
    const memory=new MemoryStore(join(parent.root,'memory'));
    assert.equal(memory.read(knowledge.id).body,knowledge.body);
    const metric=memory.db.prepare('SELECT data FROM metrics').all().map(row=>JSON.parse(String(row.data))).filter(row=>row.kind==='memory_review');
    assert.equal(metric.length,1);assert.equal(metric[0].state,'completed');memory.close();
    const reviewRequests=server.requests.filter(review);
    assert.equal(reviewRequests.length,5);
    assert.ok(reviewRequests.every(p=>p.model==='branch-model'));
    assert.ok(reviewRequests.every(p=>!p.tools?.some(t=>['business','bash','tada_tasks','bernard_branch_status'].includes(t.name))));
    steps=100;
    await parent.session.prompt('NEXT_ORIGINAL_TURN');
    const next=server.requests.find(p=>!review(p)&&input(p).includes('NEXT_ORIGINAL_TURN'))!;
    assert.ok(!input(next).includes('REVIEW_ONLY_RESULT'));assert.ok(!input(next).includes('BERNARD_MEMORY_REVIEW'));
  }finally{await parent.close();await server.close();}
});

test('native review auto-compaction remains in the temporary session',async()=>{
  let steps=0,summaries=0,before='';
  const server=await fakeResponses(p=>{
    if(!p.tools?.length){summaries++;return {text:'Synthetic compaction summary; preserve the internal review task.'};}
    if(!review(p))return {text:'ORIGINAL_ANSWER'};
    if(!before)before=readFileSync(parent.session.sessionFile!,'utf8');
    if(steps++===0)return {tool:{name:'bernard_mem_memory',args:{op:'remember',...knowledge}},inputTokens:127000};
    return {text:'REVIEW_ONLY_FINISHED'};
  });
  const parent=await open(server.baseUrl);
  try{
    await parent.session.prompt('EARLIER_CONTEXT '.repeat(300));
    assert.equal(parent.session.getLastAssistantText(),'ORIGINAL_ANSWER');
    await parent.review();
    assert.ok(summaries>0,'real Pi compaction should call the summary model');
    assert.ok(steps>=2,'the isolated review should continue its own task after compaction');
    assert.equal(parent.session.getLastAssistantText(),'ORIGINAL_ANSWER');
    assert.equal(readFileSync(parent.session.sessionFile!,'utf8'),before);
    assert.ok(!parent.session.sessionManager.getEntries().some(e=>e.type==='compaction'));
    const memory=new MemoryStore(join(parent.root,'memory'));
    const metrics=memory.db.prepare('SELECT data FROM metrics').all().map(row=>JSON.parse(String(row.data)));
    assert.ok(metrics.find(row=>row.kind==='memory_review'&&row.state==='completed'&&row.compactions>0));
    assert.equal(memory.read(knowledge.id).body,knowledge.body);memory.close();
  }finally{await parent.close();await server.close();}
});

test('review snapshots retain current edits and compaction without reviving raw history or aliasing entries',()=>{
  const original=SessionManager.inMemory();
  original.appendMessage({role:'user',content:'RAW_OLD_HISTORY',timestamp:1});
  const kept=original.appendMessage({role:'user',content:'old retained value',timestamp:2});
  original.appendCompaction('ORIGINAL_SUMMARY',kept,100);
  original.appendContextEdit(kept,{content:'corrected current value'});
  const before=JSON.stringify(original.getEntries());
  const copy=reviewSnapshot({cwd:process.cwd(),sessionManager:original} as unknown as ExtensionContext);
  assert.notEqual(copy.getSessionId(),original.getSessionId());assert.equal(copy.isPersisted(),false);
  assert.deepEqual(copy.buildSessionProjection().messages,original.buildSessionProjection().messages);
  assert.ok(!JSON.stringify(copy.getEntries()).includes('RAW_OLD_HISTORY'));
  assert.ok(!JSON.stringify(copy.getEntries()).includes('old retained value'));
  copy.appendCompaction('REVIEW_SUMMARY',null,50);
  const entry=copy.getEntries().find(e=>e.type==='message');
  if(entry?.type==='message'&&entry.message.role==='user')entry.message.content='copy mutation';
  assert.equal(JSON.stringify(original.getEntries()),before);
});

test('review file writes stay in the reusable-tool directory and refuse symlink redirects',()=>{
  const root=mkdtempSync(join(tmpdir(),'review-path-')),tools=join(root,'workshop','tools');
  mkdirSync(tools,{recursive:true});mkdirSync(join(root,'outside'));
  symlinkSync(join(root,'outside'),join(tools,'redirect'));
  assert.equal(reviewToolWrite(tools,root,join(tools,'export.py')),true);
  assert.equal(reviewToolWrite(tools,root,join(root,'project.py')),false);
  assert.equal(reviewToolWrite(tools,root,join(tools,'redirect','bad.py')),false);
  assert.equal(reviewToolWrite(tools,tools,'~/project.py'),false);
  assert.equal(reviewToolWrite(tools,tools,'@'+join(tools,'export.py')),false);
});

test('review can preserve a verified script in workshop/tools but cannot edit its original project',async()=>{
  let step=0;
  const server=await fakeResponses(p=>{
    if(!review(p))return {text:'Original script was verified in the synthetic task.'};
    if(step++===0)return {tool:{name:'read',args:{path:join(parent.root,'verified-export.py')}}};
    if(step===2)return {tool:{name:'write',args:{path:join(parent.root,'verified-export.py'),content:'unwanted project edit'}}};
    if(step===3)return {tool:{name:'write',args:{path:join(parent.rulesRoot,'workshop/tools/export.py'),content:'print("synthetic export")\n'}}};
    return {text:'internal script saved'};
  });
  const parent=await open(server.baseUrl);
  const original='print("synthetic export")\n';writeFileSync(join(parent.root,'verified-export.py'),original);
  try{
    await parent.session.prompt('The synthetic export script has passed its task verification.');
    assert.equal(parent.session.getLastAssistantText(),'Original script was verified in the synthetic task.');
    await parent.review();
    assert.equal(readFileSync(join(parent.root,'verified-export.py'),'utf8'),original);
    assert.equal(readFileSync(join(parent.rulesRoot,'workshop/tools/export.py'),'utf8'),original);
    assert.equal(parent.session.getLastAssistantText(),'Original script was verified in the synthetic task.');
  }finally{await parent.close();await server.close();}
});

test('review failures leave the completed branch result intact and are recorded',async()=>{
  const server=await fakeResponses(p=>{
    if(review(p))throw Error('synthetic review outage');
    return {text:'VALID_BRANCH_RESULT'};
  });
  const parent=await open(server.baseUrl);
  try{
    await parent.session.prompt('synthetic task');
    assert.equal(parent.session.getLastAssistantText(),'VALID_BRANCH_RESULT');
    await assert.rejects(parent.review());
    assert.equal(parent.session.getLastAssistantText(),'VALID_BRANCH_RESULT');
    const memory=new MemoryStore(join(parent.root,'memory'));
    const metric=memory.db.prepare('SELECT data FROM metrics').all().map(row=>JSON.parse(String(row.data))).find(row=>row.kind==='memory_review');
    assert.equal(metric.state,'failed');memory.close();
  }finally{await parent.close();await server.close();}
});

test('review without a configured tools directory does not acquire file writers',async()=>{
  const server=await fakeResponses(p=>{
    if(!review(p))return {text:'normal answer'};
    assert.ok(!p.tools?.some(tool=>['write','edit'].includes(tool.name)));
    return {text:'nothing to save'};
  });
  const parent=await open(server.baseUrl,'worker',[],false);
  try{
    await parent.session.prompt('synthetic task');
    assert.equal(parent.session.getLastAssistantText(),'normal answer');
    await parent.review();
    assert.ok(!existsSync(join(parent.rulesRoot,'workshop/tools')));
    assert.equal(parent.session.getLastAssistantText(),'normal answer');
    assert.equal(server.requests.filter(review).length,1);
  }finally{await parent.close();await server.close();}
});

test('host abort cancels its post-business review and never copies review output back',async()=>{
  let started=false;
  const server=await fakeResponses(p=>{
    if(review(p)){started=true;return {text:'REVIEW_SHOULD_BE_ABORTED',delay:1000};}
    return {text:'BUSINESS_RESULT'};
  });
  const parent=await open(server.baseUrl);
  try{
    await parent.session.prompt('synthetic task');
    assert.equal(parent.session.getLastAssistantText(),'BUSINESS_RESULT');
    const abort=new AbortController(),pending=parent.review(abort.signal);
    await until(()=>started);abort.abort();await assert.rejects(pending);
    const memory=new MemoryStore(join(parent.root,'memory'));
    const metric=memory.db.prepare('SELECT data FROM metrics').all().map(row=>JSON.parse(String(row.data))).find(row=>row.kind==='memory_review');
    assert.equal(metric.state,'aborted');memory.close();
    assert.ok(!JSON.stringify(parent.session.messages).includes('REVIEW_SHOULD_BE_ABORTED'));
  }finally{await parent.close();await server.close();}
});

test('prepared review freezes the final settled projection and survives business session shutdown',async()=>{
  const server=await fakeResponses(p=>{
    if(!review(p))return {text:'FINAL_BUSINESS_RESULT'};
    assert.match(input(p),/SETTLED_EFFECTIVE_CONTEXT/);
    assert.ok(!input(p).includes('RAW_BEFORE_SETTLE'));
    assert.ok(!input(p).includes('LATER_UNRELATED_CONTEXT'));
    if(!input(p).includes('function_call_output'))return {tool:{name:'bernard_mem_memory',args:{op:'remember',...knowledge}}};
    return {text:'CAPSULE_REVIEW_ONLY'};
  });
  const parent=await open(server.baseUrl,'worker',[pi=>{
    pi.on('agent_before_settle',(_event,context)=>{
      const user=context.sessionManager.getBranch().findLast(entry=>entry.type==='message'&&entry.message.role==='user');
      assert.ok(user);
      return {entries:[{type:'context_edit',targetId:user.id,replacement:{content:'SETTLED_EFFECTIVE_CONTEXT'}}]};
    });
  }]);
  try{
    await parent.session.prompt('RAW_BEFORE_SETTLE');
    assert.equal(parent.session.getLastAssistantText(),'FINAL_BUSINESS_RESULT');
    assert.equal(server.requests.filter(review).length,0);
    const prepared=parent.prepare(),sessionId=parent.session.sessionId;
    parent.session.sessionManager.appendMessage({role:'user',content:'LATER_UNRELATED_CONTEXT',timestamp:999});
    await parent.session.abort();await parent.shutdown();
    assert.equal(bernardMemReview(sessionId),undefined,'session shutdown removes the registry entry');
    await prepared.run(new AbortController().signal);
    const memory=new MemoryStore(join(parent.root,'memory'));
    assert.equal(memory.read(knowledge.id).body,knowledge.body);memory.close();
    assert.ok(!readFileSync(parent.session.sessionFile!,'utf8').includes('CAPSULE_REVIEW_ONLY'));
    await prepared.dispose();await assert.rejects(prepared.run(new AbortController().signal),/memory_review_closed/);
  }finally{await parent.close();await server.close();}
});

test('preparation defers auth/runtime setup and freezes only the selected provider profile',async()=>{
  let original:ExtensionContext|undefined,handedOff=false,authCalls=0,proxyCalls=0;
  const server=await fakeResponses(p=>({text:review(p)?'OWNED_RUNTIME_REVIEW':'BUSINESS_BEFORE_AUTH'}));
  const parent=await open(server.baseUrl,'worker',[pi=>{pi.on('session_start',(_event,context)=>{original=context;});}]);
  const before=new Set(readdirSync(tmpdir()).filter(name=>name.startsWith('bernard-review-models-')));
  try{
    await parent.session.prompt('synthetic provider ownership task');
    assert.equal(parent.session.getLastAssistantText(),'BUSINESS_BEFORE_AUTH');
    assert.ok(original?.model);const model=original.model,backing=original.modelRegistry.getProvider(model.provider)!;
    original.modelRegistry.registerProvider({id:model.provider,name:'synthetic-owned-provider',getModels:()=>[model],
      auth:{apiKey:{name:'synthetic auth',check:async()=>({type:'api_key',source:'synthetic check'}),
        resolve:async()=>{assert.ok(handedOff,'credential work must happen after handoff');authCalls++;return {auth:{apiKey:'synthetic-owned-key'},source:'synthetic own runtime'};}}},
      stream:(...args)=>backing.stream(...args),streamSimple:(effective,context,options)=>{
        proxyCalls++;assert.equal(options?.apiKey,'synthetic-owned-key');
        assert.equal(options?.headers?.['X-Profile'],'FROZEN_PROFILE');assert.equal(options?.headers?.['X-Model'],'FROZEN_MODEL');
        return backing.streamSimple(effective,context,options);
      }});
    const profile=join(parent.root,'agent','models.json');
    writeFileSync(profile,JSON.stringify({providers:{[model.provider]:{baseUrl:server.baseUrl,api:'openai-responses',headers:{'X-Profile':'FROZEN_PROFILE'},
      models:[{id:model.id,headers:{'X-Model':'FROZEN_MODEL'}}]},unrelated:{apiKey:'OTHER_ROLE_MUST_NOT_BE_COPIED'}}}));
    const prepared=parent.prepare();
    assert.equal(authCalls,0);assert.equal(proxyCalls,0);
    assert.deepEqual(readdirSync(tmpdir()).filter(name=>name.startsWith('bernard-review-models-')&&!before.has(name)),[]);
    // Neither changed config nor any stale registry facade may influence run.
    writeFileSync(profile,JSON.stringify({providers:{unrelated:{apiKey:'LATER_CONFIG_ONLY'}}}));
    original.modelRegistry.getApiKeyAndHeaders=async()=>{throw Error('stale original auth facade');};
    original.modelRegistry.getRegisteredProviderConfig=()=>{throw Error('stale original provider facade');};
    await parent.shutdown();handedOff=true;await prepared.run(new AbortController().signal);
    assert.ok(authCalls>0);assert.equal(proxyCalls,1);
    const directories=readdirSync(tmpdir()).filter(name=>name.startsWith('bernard-review-models-')&&!before.has(name));assert.equal(directories.length,1);
    const directory=join(tmpdir(),directories[0]),frozenFile=join(directory,'models.json');
    assert.equal(statSync(frozenFile).mode&0o777,0o600);
    const frozen=JSON.parse(readFileSync(frozenFile,'utf8'));assert.deepEqual(Object.keys(frozen.providers),[model.provider]);
    assert.ok(!readFileSync(frozenFile,'utf8').includes('OTHER_ROLE_MUST_NOT_BE_COPIED'));
    await prepared.dispose();assert.equal(existsSync(directory),false);
  }finally{await parent.close();await server.close();}
});

test('disposing a prepared capsule cancels and awaits an active review',async()=>{
  let started=false;
  const server=await fakeResponses(p=>{
    if(review(p)){started=true;return {text:'DISPOSED_REVIEW_ONLY',delay:1000};}
    return {text:'COMPLETED_BEFORE_DISPOSE'};
  });
  const parent=await open(server.baseUrl);
  try{
    await parent.session.prompt('synthetic task');
    const prepared=parent.prepare(),pending=prepared.run(new AbortController().signal);
    const rejected=assert.rejects(pending);
    await until(()=>started);await prepared.dispose();await rejected;
    assert.equal(parent.session.getLastAssistantText(),'COMPLETED_BEFORE_DISPOSE');
    const memory=new MemoryStore(join(parent.root,'memory'));
    const metric=memory.db.prepare('SELECT data FROM metrics').all().map(row=>JSON.parse(String(row.data))).find(row=>row.kind==='memory_review');
    assert.equal(metric.state,'aborted');memory.close();
  }finally{await parent.close();await server.close();}
});

test('real Pi child returns cold-verifiable business output before its explicit review command',async()=>{
  const root=mkdtempSync(join(tmpdir(),'pi-memory-handoff-')),agentDir=join(root,'agent'),memoryRoot=join(root,'Bernard');
  mkdirSync(agentDir,{recursive:true});
  const seed=new MemoryStore(memoryRoot);seed.saveTopic('work#implementation','合成测试知识');seed.close();
  writeFileSync(join(memoryRoot,'ENVIRONMENT.md'),'Synthetic memory review integration only.');
  let holdReview=false;
  const server=await fakeResponses(p=>{
    if(!review(p))return {text:'COLD_VERIFIED_BUSINESS_RESULT'};
    if(holdReview)return {text:'ABORTED_CHILD_REVIEW_ONLY',delay:1000};
    if(!input(p).includes('function_call_output'))return {tool:{name:'bernard_mem_memory',args:{op:'remember',...knowledge}}};
    return {text:'CHILD_REVIEW_ONLY'};
  });
  writeFileSync(join(agentDir,'settings.json'),JSON.stringify({defaultProvider:'review-fixture',defaultModel:'branch-model'}));
  writeFileSync(join(agentDir,'models.json'),JSON.stringify({providers:{'review-fixture':{api:'openai-responses',apiKey:'synthetic-key',baseUrl:server.baseUrl,
    models:[{id:'branch-model',name:'branch-model',reasoning:true,input:['text'],contextWindow:128000,maxTokens:4096,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}]}}}));
  writeFileSync(join(agentDir,'auth.json'),'{}');
  const env={...process.env,PI_CODING_AGENT_DIR:agentDir,BERNARD_ROLE:'worker',BERNARD_RUN_ROOT:root,BERNARD_MEM_MEMORY_ROOT:memoryRoot,
    BERNARD_AGENT_STATE:join(root,'state'),BERNARD_RULES_ROOT:'',BERNARD_ENV_FILE:join(root,'absent.env'),
    BERNARD_GUARD_EXTENSION:fileURLToPath(new URL('../../extensions/pi-guard.ts',import.meta.url))};
  const child=new BranchProcess({cwd:root,env,onRequest:async()=>({bound:true,verified:true})});
  try{
    await child.request('initialize',{cwd:root,configCwd:root,title:'synthetic review handoff',thinking:'off',workerPrompt:'Synthetic task only.',sessionDir:join(root,'sessions')});
    const result=await child.request('run',{prompt:'Synthetic post-handoff review task.'},0);
    assert.equal(result.text,'COLD_VERIFIED_BUSINESS_RESULT');
    assert.equal(server.requests.filter(review).length,0);
    const business=readFileSync(result.file,'utf8');
    const cold=new BranchProcess({cwd:root,env});
    try{
      const scanned=await cold.request('evidence',{file:result.file,deliveries:[],expectedResult:result.text});
      assert.equal(scanned.resultVerified,true);assert.equal(scanned.latest.version,result.version);
    }finally{await cold.stop();}
    assert.deepEqual(await child.request('review',{},0),{reviewed:true});
    assert.equal(readFileSync(result.file,'utf8'),business);
    const memory=new MemoryStore(memoryRoot);assert.equal(memory.read(knowledge.id).body,knowledge.body);memory.close();
    await assert.rejects(child.request('review',{},0),/pi_memory_review_not_ready/);
    // Exercise the public Worker hook too: its run must finish both cold scans
    // before the simulated upstream business handoff invokes review.
    const keys=['PI_CODING_AGENT_DIR','BERNARD_ROLE','BERNARD_RUN_ROOT','BERNARD_MEM_MEMORY_ROOT','BERNARD_AGENT_STATE','BERNARD_RULES_ROOT','BERNARD_ENV_FILE','BERNARD_GUARD_EXTENSION'] as const;
    const previous=new Map(keys.map(key=>[key,process.env[key]]));for(const key of keys)process.env[key]=env[key];
    const store=new TaskStore(join(root,'tasks.sqlite'),root,join(root,'work'));createAdmissionSchema(store.db);
    const executor=new SubagentExecutor(store,{cwd:root,stateRoot:join(root,'state'),workerThinking:'off'} as any,{} as any,{} as any);
    let worker:Awaited<ReturnType<typeof executor.factory>>|undefined;
    try{
      await executor.initialize();
      const job=store.dispatch([{op:'start',title:'synthetic worker handoff',instruction:'Synthetic memory review task.'}])[0];
      assert.ok(store.claim(job.id,job.revision));worker=await executor.factory(store.get(job.id)!);
      const beforeReview=server.requests.filter(review).length;
      const text=await worker.run(store.requirements(job.id),job.revision);
      assert.equal(text,'COLD_VERIFIED_BUSINESS_RESULT');assert.equal(server.requests.filter(review).length,beforeReview);
      const native=readFileSync(worker.sessionFile!,'utf8');
      assert.ok(store.finish(job.id,job.revision,text,null));
      await worker.review!(new AbortController().signal);
      assert.ok(server.requests.filter(review).length>beforeReview);
      assert.equal(readFileSync(worker.sessionFile!,'utf8'),native);assert.equal(store.get(job.id)!.result,text);
      await assert.rejects(worker.review!(new AbortController().signal),/pi_memory_review_not_ready/);
      await worker.dispose();
      const cancelled=store.dispatch([{op:'start',title:'synthetic worker review cancellation',instruction:'Synthetic abort-only task.'}])[0];
      assert.ok(store.claim(cancelled.id,cancelled.revision));worker=await executor.factory(store.get(cancelled.id)!);
      const cancelledText=await worker.run(store.requirements(cancelled.id),cancelled.revision);
      assert.ok(store.finish(cancelled.id,cancelled.revision,cancelledText,null));
      const requests=server.requests.filter(review).length,abort=new AbortController();holdReview=true;
      const cancelledReview=assert.rejects(worker.review!(abort.signal));
      await until(()=>server.requests.filter(review).length>requests);abort.abort();await cancelledReview;
      assert.equal(store.get(cancelled.id)!.status,'completed');assert.equal(store.get(cancelled.id)!.result,cancelledText);
      assert.ok(!readFileSync(worker.sessionFile!,'utf8').includes('ABORTED_CHILD_REVIEW_ONLY'));
    }finally{
      await worker?.dispose();await executor.close();store.close();
      for(const [key,value]of previous)if(value===undefined)delete process.env[key];else process.env[key]=value;
    }
  }finally{await child.stop();await server.close();}
});

test('main, router, iHub and A2A sessions do not acquire branch reviews',async()=>{
  const server=await fakeResponses(()=>({text:'ordinary reply'}));
  try{
    for(const role of ['main','router','ihub','a2a'] as const){
      const parent=await open(server.baseUrl,role);
      try{await parent.session.prompt('synthetic request');}finally{await parent.close();}
    }
    assert.equal(server.requests.length,4);assert.ok(server.requests.every(p=>!review(p)));
  }finally{await server.close();}
});
