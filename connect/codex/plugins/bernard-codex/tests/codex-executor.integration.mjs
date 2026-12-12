import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,readdirSync,appendFileSync,existsSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createCodexExecutor} from '../lib/codex-executor.mjs';
import {CodexAppServer} from '../lib/app-server.mjs';
import {TaskStore} from '../../../../../core/agent/src/store.ts';
import {installOriginTables} from '../../../../../core/agent/runtime/task-origins.ts';
import {createAdmissionSchema} from '../../../../../core/agent/runtime/admission-store.ts';
import {BranchReportHost} from '../../../../../core/agent/runtime/branch-reports.ts';
import {MemoryStore} from '@bernard/mem';
import {fakeResponses} from '../../../../../core/agent/tests/fake-responses.ts';
import {TeamMessages} from '../../../../../core/agent/runtime/team-messages.ts';
import {recordTaskNativeExecutorOptions,getBoundNativeExecutorOptions,bindNativeExecutorOptions} from '../../../../../core/agent/runtime/native-execution-options.mjs';

const repo=resolve(fileURLToPath(new URL('../../../../../',import.meta.url)));
async function fixture(reply,{nativeOptions,taskNativeOptions,interactions,nativeSetup}={}){
  const root=mkdtempSync('/private/tmp/bernard-codex-executor-'),state=join(root,'.bernard/agent'),home=join(root,'.bernard/home'),rules=join(home,'Bernard-mem');
  mkdirSync(join(home,'.codex'),{recursive:true});mkdirSync(join(root,'Bernard'),{recursive:true});mkdirSync(join(root,'config'));
  writeFileSync(join(root,'Bernard/ENVIRONMENT.md'),'Synthetic local test environment.');
  for(const rel of ['pi/BERNARD_ENTRY.md']){
    mkdirSync(resolve(rules,rel,'..'),{recursive:true});writeFileSync(join(rules,rel),'Synthetic rule '+rel);
  }
  const server=await fakeResponses(reply),store=new TaskStore(join(state,'tasks.sqlite'),root,join(root,'branch'));
  installOriginTables(store);createAdmissionSchema(store.db);
  const config={cwd:root,stateRoot:join(state,'pi')},reports=new BranchReportHost(store,config);
  const environment={PATH:process.env.PATH,HOME:home,CODEX_HOME:join(home,'.codex'),TMPDIR:root,NO_PROXY:'127.0.0.1,localhost',
    BERNARD_RUN_ROOT:root,BERNARD_SOURCE_ROOT:repo,BERNARD_BRANCH_MODEL_API_KEY:'synthetic-key',
    BERNARD_MEM_MEMORY_ROOT:join(root,'Bernard'),BERNARD_RULES_ROOT:rules};
  writeFileSync(join(home,'.codex/config.toml'),`model="gpt-5.4"\nmodel_provider="synthetic"\nmodel_reasoning_effort="low"\ncli_auth_credentials_store="file"\n[model_providers.synthetic]\nname="Synthetic native provider"\nbase_url=${JSON.stringify(server.baseUrl)}\nenv_key="NATIVE_CODEX_API_KEY"\nwire_api="responses"\nrequires_openai_auth=false\nrequest_max_retries=0\nstream_max_retries=0\n`);
  writeFileSync(join(root,'config/.env'),'NATIVE_CODEX_API_KEY=synthetic-key\n');
  if(nativeOptions)writeFileSync(join(root,'config/native-executors.json'),JSON.stringify({'codex-cli':nativeOptions}));
  if(nativeSetup)await nativeSetup({root,home,configFile:join(home,'.codex/config.toml')});
  const launches=[],nativeEvents=[],nativeCalls=[],nativeConfig=readFileSync(join(home,'.codex/config.toml'),'utf8');
  const executor=createCodexExecutor({store,config,state,reportHost:reports,
    appServerFactory:options=>{
      launches.push(options);
      const client=new CodexAppServer({...options,command:process.env.BERNARD_TEST_CODEX_COMMAND||'codex',
        onEvent:event=>{nativeEvents.push(event);options.onEvent?.(event);}});
      const request=client.request.bind(client);
      client.request=async(method,params,...rest)=>{
        const observed=/^thread\/(start|resume|fork)$/.test(method)?{method,keys:Object.keys(params),sandbox:params.sandbox,approvalPolicy:params.approvalPolicy,
          config:{shell:params.config?.['features.shell_tool'],apps:params.config?.['features.apps'],plugins:params.config?.['features.plugins']}}:undefined;
        if(observed)nativeCalls.push(observed);
        const result=await request(method,params,...rest);
        if(observed)observed.accepted={sandbox:result.sandbox,approvalPolicy:result.approvalPolicy};
        return result;
      };
      return client;},
    memoryRoot:join(root,'Bernard'),rulesRoot:rules,environment,interactions});
  const job=store.dispatch([{op:'start',title:'Synthetic Codex branch',instruction:'Perform the synthetic task.'}])[0];
  if(taskNativeOptions)recordTaskNativeExecutorOptions(store,job,taskNativeOptions);
  const origin={role:'front',channel:'synthetic:owner',project:'synthetic-project'};
  store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job.id,JSON.stringify(origin));
  store.claim(job.id,job.revision);
  return {root,store,executor,server,job,reports,origin,launches,nativeConfig,nativeEvents,nativeCalls,async close(){await executor.close();store.close();await server.close();}};
}
function enqueue(f,message,{replyTo,session}={}){
  const messages=new TeamMessages(f.store.db);
  const id=messages.accept({producer_key:'synthetic:'+message,sender_kind:'main',origin:f.origin,kind:'reply',background:'Synthetic follow-up input',message,
    ...(replyTo?{in_reply_to:replyTo}:{})});
  messages.acceptPlan(id,{deliveries:[{target_kind:'task',target_id:f.job.id,target_revision:f.job.revision,executor:'codex-cli',
    background:'Synthetic follow-up input',message,...(session?{target_session:session}:{}),...(replyTo?{reply_to_message_id:replyTo}:{})}],task_actions:[]},'synthetic',{});
  return f.store.db.prepare('SELECT * FROM team_deliveries WHERE message_id=?').get(id);
}
async function until(check){const end=Date.now()+15000;while(!check()){if(Date.now()>end)throw Error('synthetic integration deadline');await new Promise(resolve=>setTimeout(resolve,10));}}
const review=p=>JSON.stringify(p.input).includes('[BERNARD_MEMORY_REVIEW]');
function nativeTool(p,name,args){
  const namespaces=[...(p.tools||[]),...p.input.filter(item=>item.type==='tool_search_output').flatMap(item=>item.tools||[])].filter(tool=>tool.type==='namespace');
  for(const namespace of namespaces){const tool=namespace.tools.find(tool=>tool.name===name||tool.name?.endsWith('__'+name));if(tool)return {tool:{name:tool.name,namespace:namespace.name,args}};}
  const tool=p.tools?.find(tool=>tool.name===name||tool.name?.endsWith('__'+name));
  return tool?{tool:{name:tool.name,args}}:{toolSearch:{query:name,limit:1}};
}
// Host lifecycle coverage uses only in-process native doubles and a local
// bridge. It runs by default, without a Codex binary, provider or model call.
async function lifecycleFixture(options={}){
  const root=mkdtempSync('/private/tmp/codex-review-lifecycle-'),state=join(root,'.bernard/agent');
  mkdirSync(join(root,'.bernard/home/.codex'),{recursive:true});
  const store=new TaskStore(join(state,'tasks.sqlite'),root,join(root,'branch'));
  installOriginTables(store);createAdmissionSchema(store.db);
  let job=store.dispatch([{op:'start',title:'Synthetic lifecycle',instruction:'Synthetic business only.'}])[0];
  if(options.resume){store.setSession(job.id,'codex-native://business');job=store.get(job.id);}
  if(options.runtimeSnapshot)job.runtime_snapshot=options.runtimeSnapshot;
  store.claim(job.id,1);
  const output=join(state,'codex-runs',job.id,'v1'),proof=join(root,'native-proof');writeFileSync(proof,'native evidence');
  const f={root,store,job,output,clients:[],sources:[],metrics:[],toolCalls:[],forks:[],turns:[],closed:{tools:0,capabilities:0,session:0},
    forkStarted:Promise.withResolvers(),reviewStarted:Promise.withResolvers(),startStarted:Promise.withResolvers()};
  const emit=event=>f.branch.settings.onEvent(event);
  const capabilities={config:{},reviewConfig:{'features.shell_tool':false,'web_search':'disabled','features.apps':false,'features.plugins':false},
    definitions:[{name:'native_business',inputSchema:{type:'object',properties:{}}}],
    execute:async(_params,context)=>{f.toolCalls.push(context);return {success:true,contentItems:[]};},
    close:async()=>{f.closed.capabilities++;}};
  const businessThread=options.startThreadId||'business',native={
    startThread:async params=>{f.startParams=params;return {thread:{id:businessThread},model:options.startModel!==undefined?options.startModel:(params.model||'synthetic-native'),reasoningEffort:options.startReasoning!==undefined?options.startReasoning:(params.config?.model_reasoning_effort??null)};},
    resumeThread:async params=>{f.resumeParams=params;return {thread:{id:'business'},model:options.resumeModel||'gpt-frozen',reasoningEffort:options.resumeReasoning||'high'};},
    forkThread:async params=>{f.forks.push(params);f.forkStarted.resolve();return options.fork?options.fork(f,params):{thread:{id:'review'}};},
    runTurn:async params=>{
      f.turns.push(params);
      if(params.threadId==='review'){f.reviewStarted.resolve();return options.review?options.review(f,params):{status:'completed',text:'PRIVATE_REVIEW',turnId:'review-turn'};}
      emit({method:'turn/started',params:{threadId:params.threadId,turn:{id:'business-turn'}}});
      await options.business?.(f,params);
      emit({method:'item/completed',params:{threadId:params.threadId,turnId:'business-turn',item:{id:'native-user',type:'userMessage',content:params.input}}});
      emit({method:'turn/completed',params:{threadId:params.threadId,turn:{id:'business-turn',status:'completed'}}});
      return options.businessResult||{status:'completed',text:'  ORIGINAL_BUSINESS  ',turnId:'business-turn'};
    },
    lookupReceipts:async({deliveries,sessionRef,threadId})=>new Map(deliveries.map(d=>[d.id,{executor:'codex-cli',session_id:threadId,session_file:sessionRef,
      entry_id:'business-turn/native-user',native_turn_id:'business-turn',native_item_id:'native-user',client_id:d.clientId}])),
    interrupt:async()=>({}),dispose:()=>{f.closed.session++;},
  };
  f.executor=createCodexExecutor({store,config:{cwd:root,stateRoot:join(state,'pi')},state,memoryRoot:join(root,'memory'),environment:{PATH:process.env.PATH},
    capabilityLoader:async()=>capabilities,sessionFactory:()=>native,
    toolsFactory:settings=>{f.toolsSettings=settings;return {
      instructions:'SYNTHETIC_RULES',reviewPrompt:'[BERNARD_MEMORY_REVIEW]',
      definitions:mode=>[{name:'bernard_mem_memory',inputSchema:{type:'object',properties:{}}},...(mode==='review'?[]:[{name:'bernard_branch_status',inputSchema:{type:'object',properties:{}}}])],
      recordSource:async value=>{f.sources.push(value);await options.sourceWrite?.(f,value);},recordPrompt:async()=>{},
      execute:async(_params,context)=>{f.toolCalls.push(context);return {success:true,contentItems:[]};},
      metric:async value=>{f.metrics.push(value);},close:async()=>{f.closed.tools++;},
    };},
    appServerFactory:settings=>{
      const branch=!!settings.onTool;
      const client={settings,connected:false,closed:false,
        async start(){if((branch?'branch':'discovery')===options.startStage){f.startStarted.resolve();await options.start(f,client);}this.connected=true;},
        async close(){this.closed=true;this.connected=false;},
        async request(method){
          if(method==='config/read')return {config:{model:'synthetic-native'}};
          if(method==='thread/read')return {thread:{id:'business',path:proof}};
          if(method==='hooks/list'){
            const command=JSON.parse(settings.args.find(arg=>arg.startsWith('hooks.SessionStart=')).match(/command=("(?:[^"\\]|\\.)*")/)[1]);
            return {data:[{errors:[],hooks:Object.entries({sessionStart:'session_start',subagentStart:'subagent_start',userPromptSubmit:'user_prompt_submit',preToolUse:'pre_tool_use',postToolUse:'post_tool_use'}).map(([eventName,event])=>({
              source:'sessionFlags',command,eventName,key:`/<session-flags>/config.toml:${event}:0:0`,sourcePath:'/<session-flags>/config.toml',
              handlerType:'command',timeoutSec:10,enabled:true,isManaged:false,async:false,matcher:null,additionalContextLimit:null,currentHash:'sha256:'+'a'.repeat(64),trustStatus:'trusted',
            }))}]};
          }
          throw Error('Unexpected synthetic RPC '+method);
        },
      };
      f.clients.push(client);if(branch)f.branch=client;return client;
    }});
  f.create=async()=>f.worker=await f.executor.factory(job);
  f.row=()=>store.db.prepare('SELECT * FROM codex_runs WHERE task_id=? AND revision=1').get(job.id);
  f.bridgePath=()=>f.startParams.config['mcp_servers.bernard_branch'].env.BERNARD_CODEX_TOOL_SOCKET;
  f.events=()=>readFileSync(join(output,'events.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
  f.close=async()=>{await f.worker?.dispose();await f.executor.close();store.close();rmSync(root,{recursive:true,force:true});};
  return f;
}

test('Codex new threads use the frozen model and reasoning while retaining the native provider',{timeout:5000},async()=>{
  const f=await lifecycleFixture({runtimeSnapshot:{executor:'codex-cli',resolved_model:'gpt-frozen',resolved_native_reasoning:{reasoningEffort:'high'}}});
  try{
    await f.create();const result=await f.worker.run([{revision:1,action:'start',text:'Synthetic business only.'}],1);
    assert.equal(result,'ORIGINAL_BUSINESS');
    assert.equal(f.startParams.model,'gpt-frozen');assert.equal(f.startParams.modelProvider,'openai');
    assert.equal(f.startParams.reasoningEffort,undefined);assert.equal(f.startParams.config?.model_reasoning_effort,'high');
    assert.equal(f.turns[0].collaborationMode,undefined);
  }finally{await f.close();}
});

test('Codex falls back with a warning when reasoningEffort is not honored, while still rejecting model mismatch',{timeout:5000},async()=>{
  const f=await lifecycleFixture({startReasoning:null,runtimeSnapshot:{executor:'codex-cli',resolved_model:'gpt-frozen',resolved_native_reasoning:{reasoningEffort:'medium'}}});
  try{
    await f.create();const result=await f.worker.run([{revision:1,action:'start',text:'Synthetic fallback check.'}],1);
    assert.equal(result,'ORIGINAL_BUSINESS');
    assert.equal(f.startParams.config?.model_reasoning_effort,'medium');
    const lines=readFileSync(join(f.output,'events.jsonl'),'utf8').trim().split('\n').map(l=>JSON.parse(l));
    const warn=lines.find(entry=>entry.type==='runtime/warning'&&entry.code==='codex_reasoning_effort_fallback');
    assert.ok(warn,'Expected codex_reasoning_effort_fallback warning in events.jsonl');
    assert.equal(warn.requested,'medium');assert.equal(warn.effective,null);
  }finally{await f.close();}

  const badModel=await lifecycleFixture({startModel:'gpt-other',runtimeSnapshot:{executor:'codex-cli',resolved_model:'gpt-frozen',resolved_native_reasoning:{reasoningEffort:'medium'}}});
  try{
    await badModel.create();
    await assert.rejects(()=>badModel.worker.run([{revision:1,action:'start',text:'Model mismatch.'}],1),/codex_runtime_binding_mismatch/);
  }finally{await badModel.close();}
});

test('Codex resume keeps the native thread binding and verifies it against the frozen snapshot',{timeout:5000},async()=>{
  const f=await lifecycleFixture({resume:true,runtimeSnapshot:{executor:'codex-cli',resolved_model:'gpt-frozen',resolved_native_reasoning:{reasoningEffort:'high'}}});
  try{
    await f.create();await f.worker.run([{revision:1,action:'resume',text:'Continue synthetic work.'}],1);
    assert.equal(f.resumeParams.model,undefined);assert.equal(f.resumeParams.modelProvider,undefined);assert.equal(f.resumeParams.reasoningEffort,undefined);
  }finally{await f.close();}
});

test('Codex starts a new native thread when a revision changes the frozen runtime',{timeout:5000},async()=>{
  const f=await lifecycleFixture({resume:true,resumeModel:'gpt-old',resumeReasoning:'low',startThreadId:'business-v2',runtimeSnapshot:{executor:'codex-cli',resolved_model:'gpt-frozen',resolved_native_reasoning:{reasoningEffort:'high'}}});
  try{
    await f.create();await f.worker.run([{revision:1,action:'resume',text:'Continue with the new runtime.'}],1);
    assert.equal(f.resumeParams.model,undefined);assert.equal(f.resumeParams.reasoningEffort,undefined);
    assert.equal(f.startParams.model,'gpt-frozen');assert.equal(f.startParams.config?.model_reasoning_effort,'high');
    assert.equal(f.turns[0].threadId,'business-v2');assert.equal(f.store.get(f.job.id).session_file,'codex-native://business-v2');
  }finally{await f.close();}
});

test('Codex business completion precedes explicit isolated review and retains owned resources',{timeout:5000},async()=>{
  const f=await lifecycleFixture({business:async f=>{
    assert.equal((await f.branch.settings.onTool({threadId:'business',turnId:'business-turn',callId:'active',tool:'bernard_mem_memory',arguments:{}})).success,true);
  },review:async f=>{
    const call={threadId:'review',turnId:'review-turn',callId:'review-call',tool:'bernard_mem_memory',arguments:{}};
    assert.equal((await f.branch.settings.onTool(call)).success,true);
    assert.equal(f.toolCalls.at(-1).mode,'review');assert.equal(f.toolCalls.at(-1).signal.aborted,false);
    assert.equal((await f.branch.settings.onTool({...call,tool:'native_business'})).success,false);
    assert.equal((await f.branch.settings.onTool({...call,threadId:'business'})).success,false);
    await assert.rejects(f.branch.settings.onRequest('item/commandExecution/requestApproval',call,new AbortController().signal,{id:'review-approval'}),/native_host_request_unbound/);
    return {status:'completed',text:'PRIVATE_REVIEW'};
  },fork:async f=>{
    const hook=JSON.parse(readFileSync(join(f.output,'hook.json'),'utf8'));
    assert.equal(hook.mode,'review');assert.equal(hook.businessActive,false);
    assert.equal(f.row().status,'completed');assert.equal(f.store.get(f.job.id).status,'completed');
    return {thread:{id:'review'}};
  }});
  try{
    const worker=await f.create();
    await assert.rejects(worker.review(new AbortController().signal),/codex_business_not_completed/);
    f.origin={role:'a2a',channel:'a2a:synthetic-owner',project:'synthetic-project',notification_policy:'final_only'};
    const delivery=enqueue(f,'SYNTHETIC_LIFECYCLE_SOURCE');
    const result=await worker.run(f.store.requirements(f.job.id),1),original={...f.row()};
    assert.equal(result,'ORIGINAL_BUSINESS');assert.equal(original.status,'completed');assert.equal(original.error,null);
    assert.equal(readFileSync(join(f.output,'final.txt'),'utf8'),result);assert.equal(f.forks.length,0);assert.equal(f.turns.length,1);
    assert.ok(f.branch.connected);assert.ok(existsSync(f.bridgePath()));assert.deepEqual(f.closed,{tools:0,capabilities:0,session:0});
    assert.ok(f.sources.some(source=>source.itemId==='business-turn/native-user'||source.itemId==='native-user'));
    assert.equal(f.toolCalls[0].signal.aborted,true,'settled business cancels already-started business tools');
    assert.equal(f.executor.messageContext(f.store.get(f.job.id)).origin.role,'a2a');
    assert.deepEqual(f.executor.messageContext(f.store.get(f.job.id)).related,[delivery.message_id]);
    const late={threadId:'business',turnId:'business-turn',callId:'late',tool:'bernard_mem_memory',arguments:{}};
    assert.equal((await f.branch.settings.onTool(late)).success,false);
    await assert.rejects(f.branch.settings.onRequest('item/commandExecution/requestApproval',late,new AbortController().signal,{id:'late-approval'}),/native_host_request_unbound/);
    f.store.finish(f.job.id,1,result,join(f.output,'final.txt'));
    const context=f.executor.messageContext(f.store.get(f.job.id));
    await worker.review(new AbortController().signal);await worker.review(new AbortController().signal);
    assert.equal(f.forks.length,1);assert.equal(f.turns.length,2);assert.equal(f.forks[0].sandbox,'read-only');assert.equal(f.forks[0].approvalPolicy,'never');
    assert.equal(f.forks[0].config['features.shell_tool'],false);assert.equal(f.turns[1].threadId,'review');assert.equal(f.turns[1].model,f.turns[0].model);
    assert.deepEqual(f.executor.messageContext(f.store.get(f.job.id)),context);
    assert.deepEqual({...f.row()},original);assert.equal(f.store.get(f.job.id).result,result);
    assert.equal(readFileSync(join(f.output,'final.txt'),'utf8'),result);assert.equal(f.toolsSettings.status().review.state,'completed');
    assert.equal((await f.branch.settings.onTool({...late,threadId:'review'})).success,false,'finished review cannot use memory tools');
    assert.equal(f.metrics.filter(metric=>metric.kind==='memory_review').length,1);
    await worker.dispose();await worker.dispose();assert.ok(!existsSync(f.bridgePath()));assert.ok(f.clients.every(client=>client.closed));
    assert.deepEqual(f.closed,{tools:1,capabilities:1,session:1});
  }finally{await f.close();}
});

test('Codex review errors are recorded and thrown without changing completed business or retrying',{timeout:5000},async()=>{
  for(const stage of ['fork','review']){
    const f=await lifecycleFixture({[stage]:async()=>{throw Error('synthetic review failure');}});
    try{
      const worker=await f.create();assert.equal(await worker.run([],1),'ORIGINAL_BUSINESS');const original={...f.row()};
      f.store.finish(f.job.id,1,'ORIGINAL_BUSINESS',join(f.output,'final.txt'));
      await assert.rejects(worker.review(new AbortController().signal),/synthetic review failure/);
      await assert.rejects(worker.review(new AbortController().signal),/synthetic review failure/);
      assert.deepEqual({...f.row()},original);assert.equal(f.store.get(f.job.id).status,'completed');assert.equal(f.store.get(f.job.id).error,null);
      assert.equal(readFileSync(join(f.output,'final.txt'),'utf8'),'ORIGINAL_BUSINESS');assert.equal(f.forks.length,1);
      assert.equal(f.turns.filter(turn=>turn.threadId==='business').length,1);
      assert.ok(f.events().some(event=>event.type==='memory_review'&&event.state==='failed'&&event.last_error==='synthetic review failure'));
      assert.ok(f.metrics.some(metric=>metric.state==='failed'&&metric.last_error==='synthetic review failure'));
      await assert.rejects(worker.run([],1),/codex_run_already_started_or_disposed/);
    }finally{await f.close();}
  }
});

test('Codex cancellation releases unresolved review startup/turn and preserves immutable business',{timeout:5000},async()=>{
  for(const stage of ['fork','review'])for(const stop of ['signal','abort','dispose','close']){
    const f=await lifecycleFixture({[stage]:()=>new Promise(()=>{})});
    try{
      const worker=await f.create();await worker.run([],1);const original={...f.row()},aborter=new AbortController();
      const pending=worker.review(aborter.signal),rejected=assert.rejects(pending);
      await f[stage==='fork'?'forkStarted':'reviewStarted'].promise;
      if(stop==='signal')aborter.abort();else await (stop==='close'?f.executor.close():worker[stop]());
      await rejected;await worker.dispose();
      assert.equal(f.toolsSettings.status().review.state,'aborted');assert.deepEqual({...f.row()},original);
      assert.equal(readFileSync(join(f.output,'final.txt'),'utf8'),'ORIGINAL_BUSINESS');assert.ok(!existsSync(f.bridgePath()));
      assert.ok(f.clients.every(client=>client.closed));assert.deepEqual(f.closed,{tools:1,capabilities:1,session:1});
      assert.ok(f.events().some(event=>event.type==='memory_review'&&event.state==='aborted'));
    }finally{await f.close();}
  }
});

test('Codex dispose while awaiting superior acceptance never starts review',{timeout:5000},async()=>{
  for(const preabort of [false,true]){
    const f=await lifecycleFixture();
    try{
      const worker=await f.create();await worker.run([],1);const original={...f.row()};
      if(preabort){const aborter=new AbortController();aborter.abort();await assert.rejects(worker.review(aborter.signal));}
      await worker.dispose();assert.equal(f.forks.length,0);assert.deepEqual({...f.row()},original);
      assert.ok(!existsSync(f.bridgePath()));assert.deepEqual(f.closed,{tools:1,capabilities:1,session:1});
    }finally{await f.close();}
  }
});

test('Codex startup failure and cancellation close partial ownership',{timeout:5000},async()=>{
  for(const startStage of ['discovery','branch'])for(const hangs of [false,true]){
    const f=await lifecycleFixture({startStage,start:()=>hangs?new Promise(()=>{}):Promise.reject(Error('synthetic startup failure'))});
    try{
      const worker=await f.create(),run=worker.run([],1),rejected=assert.rejects(run);
      await f.startStarted.promise;if(hangs)await worker.dispose();await rejected;await worker.dispose();
      assert.ok(f.clients.every(client=>client.closed));assert.equal(f.forks.length,0);assert.equal(existsSync(join(f.output,'final.txt')),false);
      assert.deepEqual(f.closed,startStage==='branch'?{tools:1,capabilities:1,session:1}:{tools:0,capabilities:0,session:0});
      if(startStage==='branch')assert.ok(!existsSync(join(f.output,'hook.json'))||JSON.parse(readFileSync(join(f.output,'hook.json'),'utf8')).businessActive===false);
    }finally{await f.close();}
  }
});

test('Codex unsuccessful or empty native business cannot start review',{timeout:5000},async()=>{
  for(const businessResult of [{status:'failed',text:'failed native answer',error:{message:'native failure'}},{status:'completed',text:'   '}]){
    const f=await lifecycleFixture({businessResult});
    try{
      const worker=await f.create();await assert.rejects(worker.run([],1));
      await assert.rejects(worker.review(new AbortController().signal),/codex_business_not_completed/);
      assert.equal(f.row().status,'failed');assert.equal(existsSync(join(f.output,'final.txt')),false);assert.equal(f.forks.length,0);
      assert.ok(!existsSync(f.bridgePath()));assert.deepEqual(f.closed,{tools:1,capabilities:1,session:1});
    }finally{await f.close();}
  }
});

test('Codex superseded review is rejected and old disposal preserves the newer live entry',{timeout:5000},async()=>{
  const f=await lifecycleFixture();let successor;
  try{
    const worker=await f.create();await worker.run([],1);const original={...f.row()};
    const updated=f.store.dispatch([{op:'update',task_id:f.job.id,instruction:'Synthetic successor.'}])[0];
    successor=await f.executor.factory(updated);
    const delivery={target_id:f.job.id},before=f.executor.deliveryState(delivery);
    await assert.rejects(worker.review(new AbortController().signal),/codex_review_superseded/);await worker.dispose();
    assert.deepEqual(f.executor.deliveryState(delivery),before);assert.equal(f.forks.length,0);assert.deepEqual({...f.row()},original);
  }finally{await successor?.dispose();await f.close();}
});

test('real Codex executor writes shared knowledge and reviews in isolation through public tools',
  {skip:process.env.BERNARD_TEST_CODEX_PROTOCOL!=='1',timeout:60000},async()=>{
    let steps=0,reviewCalls=0;
    const f=await fixture(p=>{
      if(review(p)){reviewCalls++;return {text:'INTERNAL_ONLY_REVIEW_RESULT'};}
      if(steps===0){const response=nativeTool(p,'bernard_mem_memory',{op:'save_topic',topic:'work#implementation',introduction:'编写、修改代码及验证实现。'});if(response.tool)steps++;return response;}
      if(steps===1){const response=nativeTool(p,'bernard_mem_memory',{op:'topics'});if(response.tool)steps++;return response;}
      if(steps===2){assert.match(JSON.stringify(p.input),/编写、修改代码及验证实现/);const response=nativeTool(p,'bernard_mem_memory',{op:'remember',id:'synthetic-codex-fact',kind:'knowledge',
        title:'Synthetic fact',introduction:'Synthetic verified result',topics:['work#implementation'],body:'The synthetic workflow is verified.'});if(response.tool)steps++;return response;}
      if(steps===3){const response=nativeTool(p,'bernard_mem_memory',{op:'read',id:'synthetic-codex-fact'});if(response.tool)steps++;return response;}
      assert.match(JSON.stringify(p.input),/The synthetic workflow is verified/);
      return {text:'ORIGINAL_BUSINESS_RESULT'};
    });
    let worker;
    try{
      worker=await f.executor.factory(f.job);
      const text=await worker.run(f.store.requirements(f.job.id),f.job.revision);
      assert.equal(text,'ORIGINAL_BUSINESS_RESULT');assert.equal(reviewCalls,0);
      assert.equal(readFileSync(join(f.root,'.bernard/agent/codex-runs',f.job.id,'v1/final.txt'),'utf8'),text);
      await worker.review(new AbortController().signal);assert.ok(reviewCalls>0);
      assert.ok(f.launches.length>=2,'native discovery and the branch own separate original app-server clients');
      for(const launch of f.launches){
        const assignments=launch.args.filter((_,i)=>i>0&&launch.args[i-1]==='-c');
        assert.ok(assignments.includes('cli_auth_credentials_store="file"'));
        assert.ok(assignments.every(arg=>! /^(?:model(?:=|_providers\.|_provider=|_reasoning)|openai_base_url=|chatgpt_base_url=)/.test(arg)),
          'Bernard must not replace native model, provider, reasoning or model endpoints');
        assert.equal(launch.env.HOME,join(f.root,'.bernard/home'));assert.equal(launch.env.CODEX_HOME,join(f.root,'.bernard/home/.codex'));
        for(const key of ['BERNARD_BRANCH_MODEL_API_KEY','BERNARD_LLM_PROXY','OPENAI_API_KEY'])assert.equal(launch.env[key],undefined);
      }
      assert.ok(f.launches.some(launch=>launch.env.NATIVE_CODEX_API_KEY==='synthetic-key'));
      assert.equal(readFileSync(join(f.root,'.bernard/home/.codex/config.toml'),'utf8').slice(0,f.nativeConfig.length),f.nativeConfig,
        'native Hook trust may be appended; model and credential configuration must be preserved');
      assert.ok(f.server.requests.every(request=>request.model==='gpt-5.4'));
      assert.match(worker.sessionFile,/^codex-native:\/\//);
      const memory=new MemoryStore(join(f.root,'Bernard'));
      assert.equal(memory.read('synthetic-codex-fact').body,'The synthetic workflow is verified.');
      assert.ok(memory.usageStats().ai_body_reads.some(row=>row.id==='synthetic-codex-fact'&&row.reads>0));
      assert.ok(memory.listEvents().events.some(row=>row.operation==='prompt_prepared'));
      memory.close();
      const principles=readFileSync(join(repo,'core/bernard-mem/prompts/charter/principles.md'),'utf8');
      assert.ok(JSON.stringify(f.server.requests[0].input).includes(JSON.stringify(principles.trim()).slice(1,-1)));
      assert.equal(readFileSync(join(f.root,'.bernard/agent/codex-runs',f.job.id,'v1/final.txt'),'utf8'),text);
      const calls=f.server.requests;
      assert.ok(calls.every(call=>!call.tools?.some(tool=>tool.name==='tada_tasks')));
      assert.ok(!JSON.stringify(calls.find(call=>!review(call))).includes('INTERNAL_ONLY_REVIEW_RESULT'));
    }finally{await worker?.dispose();await f.close();}
  });

test('Codex first input consumes multiple queued envelopes and stores native receipt evidence once',
  {skip:process.env.BERNARD_TEST_CODEX_PROTOCOL!=='1',timeout:60000},async()=>{
    const f=await fixture(p=>({text:review(p)?'INTERNAL_REVIEW':'BUSINESS_COMPLETE'}));let worker;
    try{
      const a=enqueue(f,'SYNTHETIC_FIRST_SUPPLEMENT'),b=enqueue(f,'SYNTHETIC_SECOND_SUPPLEMENT');
      worker=await f.executor.factory(f.job);
      assert.equal(f.executor.sessionRef({...f.job,session_file:worker.sessionFile}),undefined,'pending reference must never bind a delivery');
      assert.equal(await worker.run(f.store.requirements(f.job.id),1),'BUSINESS_COMPLETE');
      const rows=[a,b].map(d=>f.store.db.prepare('SELECT * FROM team_deliveries WHERE delivery_id=?').get(d.delivery_id));
      assert.ok(rows.every(row=>row.status==='delivered'));assert.equal(JSON.parse(rows[0].receipt).entry_id,JSON.parse(rows[1].receipt).entry_id);
      const business=f.server.requests.filter(p=>!review(p));assert.equal(business.length,1);
      for(const text of ['SYNTHETIC_FIRST_SUPPLEMENT','SYNTHETIC_SECOND_SUPPLEMENT'])assert.equal(JSON.stringify(business[0].input).split(text).length-1,1);
    }finally{await worker?.dispose();await f.close();}
  });

test('Codex live follow-up uses native steer and a lost delivery ACK is recovered from native evidence',
  {skip:process.env.BERNARD_TEST_CODEX_PROTOCOL!=='1',timeout:60000},async()=>{
    let started=false;
    const f=await fixture(p=>{
      if(review(p))return {text:'INTERNAL_REVIEW'};
      if(JSON.stringify(p.input).includes('SYNTHETIC_RUNNING_SUPPLEMENT'))return {text:'BUSINESS_AFTER_STEER'};
      started=true;return {text:'FIRST_INTERMEDIATE',delay:500};
    });let worker;
    try{
      worker=await f.executor.factory(f.job);const run=worker.run(f.store.requirements(f.job.id),1);
      await until(()=>started);
      const d=enqueue(f,'SYNTHETIC_RUNNING_SUPPLEMENT',{session:f.store.get(f.job.id).session_file});
      assert.equal(await f.executor.acceptDelivery(d,()=>{},()=>true),'inflight');
      assert.equal(await run,'BUSINESS_AFTER_STEER');
      let saved=f.store.db.prepare('SELECT * FROM team_deliveries WHERE delivery_id=?').get(d.delivery_id);assert.equal(saved.status,'delivered');
      f.store.db.prepare("UPDATE team_deliveries SET status='inflight',receipt=NULL WHERE delivery_id=?").run(d.delivery_id);
      await worker.dispose();worker=undefined;
      saved=f.store.db.prepare('SELECT * FROM team_deliveries WHERE delivery_id=?').get(d.delivery_id);
      const before=f.server.requests.length,receipt=await f.executor.inspectDelivery(saved);assert.ok(receipt);
      f.executor.ackDelivery(saved,receipt);assert.equal(f.server.requests.length,before,'recovering ACK must not call a model or reinject input');
    }finally{await worker?.dispose();await f.close();}
  });

test('Codex question reports pause through the common host and resume the same task revision and native thread',
  {skip:process.env.BERNARD_TEST_CODEX_PROTOCOL!=='1',timeout:60000},async()=>{
    let answered=false,questionSent=false;
    const f=await fixture(p=>{
      if(review(p))return {text:'INTERNAL_REVIEW'};
      if(answered)return {text:'BUSINESS_WITH_ANSWER'};
      if(!questionSent){const result=nativeTool(p,'bernard_branch_status',{kind:'question',background:'Synthetic question context',message:'SYNTHETIC_QUESTION'});if(result.tool)questionSent=true;return result;}
      return {text:'WAITING_FOR_ANSWER'};
    });let worker;
    try{
      worker=await f.executor.factory(f.job);
      await assert.rejects(worker.run(f.store.requirements(f.job.id),1),{code:'WAITING_FOR_USER'});
      const question=f.store.get(f.job.id);assert.ok(question.waiting_message_id);const session=question.session_file;
      f.store.db.prepare("UPDATE tasks SET status='paused',error='SYNTHETIC_QUESTION' WHERE id=?").run(f.job.id);
      await worker.dispose();worker=undefined;
      const d=enqueue(f,'SYNTHETIC_OWNER_ANSWER',{replyTo:question.waiting_message_id,session});
      assert.equal(await f.executor.acceptDelivery(d,()=>{},()=>false),'waiting_capacity');
      assert.equal(f.store.get(f.job.id).status,'paused');
      assert.equal(await f.executor.acceptDelivery(d,()=>{},()=>true),'waiting_executor');
      assert.equal(f.store.get(f.job.id).revision,1);assert.equal(f.store.get(f.job.id).session_file,session);
      f.store.claim(f.job.id,1);answered=true;
      worker=await f.executor.factory(f.store.get(f.job.id));
      assert.equal(await worker.run([],1),'BUSINESS_WITH_ANSWER');assert.equal(worker.sessionFile,session);
      assert.equal(f.store.db.prepare('SELECT status FROM team_deliveries WHERE delivery_id=?').get(d.delivery_id).status,'delivered');
    }finally{await worker?.dispose();await f.close();}
  });

test('an uncertain prior Codex delivery is parked without changing its native attempt or reinjecting content',
  {skip:process.env.BERNARD_TEST_CODEX_PROTOCOL!=='1',timeout:60000},async()=>{
    const f=await fixture(p=>({text:review(p)?'INTERNAL_REVIEW':'BUSINESS_COMPLETE'}));let worker;
    try{
      worker=await f.executor.factory(f.job);await worker.run(f.store.requirements(f.job.id),1);await worker.dispose();worker=undefined;
      const old=f.store.get(f.job.id),d=enqueue(f,'SYNTHETIC_UNCERTAIN_INPUT',{session:old.session_file});
      const attempt=JSON.stringify({run:'previous-native-run',input:'unconfirmed-native-client-id'});
      f.store.db.prepare("UPDATE team_deliveries SET status='inflight',inflight_run_id=? WHERE delivery_id=?").run(attempt,d.delivery_id);
      const before=f.server.requests.length;
      worker=await f.executor.factory(old);await worker.run([],1);
      const after=f.store.db.prepare('SELECT * FROM team_deliveries WHERE delivery_id=?').get(d.delivery_id);
      assert.equal(after.status,'blocked');assert.equal(after.blocked_reason,'session_evidence_unavailable');assert.equal(after.inflight_run_id,attempt);
      assert.ok(f.server.requests.slice(before).every(p=>!JSON.stringify(p.input).includes('SYNTHETIC_UNCERTAIN_INPUT')));
    }finally{await worker?.dispose();await f.close();}
  });

test('native review loop protection interrupts only the review and preserves the completed business result',
  {skip:process.env.BERNARD_TEST_CODEX_PROTOCOL!=='1',timeout:60000},async()=>{
    let calls=0;
    const f=await fixture(p=>{
      if(!review(p))return {text:'BUSINESS_RESULT_BEFORE_REVIEW_LOOP'};
      if(++calls>14)throw Error('Review loop guard did not stop repeated calls.');
      return nativeTool(p,'bernard_mem_memory',{op:'topics'});
    });let worker;
    try{
      worker=await f.executor.factory(f.job);
      assert.equal(await worker.run(f.store.requirements(f.job.id),1),'BUSINESS_RESULT_BEFORE_REVIEW_LOOP');
      await assert.rejects(worker.review(new AbortController().signal),/复盘|内部/);
      assert.equal(f.store.db.prepare('SELECT status FROM codex_runs WHERE task_id=?').get(f.job.id).status,'completed');
      const output=join(f.root,'.bernard/agent/codex-runs',f.job.id,'v1');
      const states=readdirSync(join(output,'sessions')).map(file=>JSON.parse(readFileSync(join(output,'sessions',file),'utf8')));
      assert.ok(states.some(state=>state.mode==='review'&&state.aborted));
      assert.ok(states.some(state=>state.mode==='branch'&&!state.aborted));
      assert.ok(calls<=10);
      const memory=new MemoryStore(join(f.root,'Bernard'));
      const metrics=memory.db.prepare('SELECT data FROM metrics').all().map(row=>JSON.parse(row.data));
      assert.ok(metrics.some(row=>row.kind==='memory_review'&&row.state==='failed'));memory.close();
    }finally{await worker?.dispose();await f.close();}
  });

test('a report immediately after native steer confirms its input before choosing the incoming source',
  {skip:process.env.BERNARD_TEST_CODEX_PROTOCOL!=='1',timeout:60000},async()=>{
    let started=false,reported=false;
    const f=await fixture(p=>{
      if(review(p))return {text:'INTERNAL_REVIEW'};
      if(JSON.stringify(p.input).includes('SYNTHETIC_A2A_FOLLOWUP')){
        if(!reported){const reply=nativeTool(p,'bernard_branch_status',{kind:'progress',background:'Synthetic incoming A2A source',message:'SYNTHETIC_PRIVATE_PROGRESS'});if(reply.tool)reported=true;return reply;}
        return {text:'BUSINESS_AFTER_PRIVATE_INPUT'};
      }
      started=true;return {text:'FIRST_INTERMEDIATE',delay:500};
    });let worker;
    try{
      worker=await f.executor.factory(f.job);const run=worker.run(f.store.requirements(f.job.id),1);await until(()=>started);
      f.origin={role:'a2a',channel:'a2a:synthetic',project:'synthetic-protocol',notification_policy:'final_only'};
      const d=enqueue(f,'SYNTHETIC_A2A_FOLLOWUP',{session:f.store.get(f.job.id).session_file});
      assert.equal(await f.executor.acceptDelivery(d,()=>{},()=>true),'inflight');
      assert.equal(await run,'BUSINESS_AFTER_PRIVATE_INPUT');assert.ok(reported);
      assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM team_messages WHERE sender_kind='branch' AND message='SYNTHETIC_PRIVATE_PROGRESS'").get().n,0);
      const context=f.executor.messageContext(f.store.get(f.job.id));assert.equal(context.origin.role,'a2a');assert.deepEqual(context.related,[d.message_id]);
      assert.equal(f.store.db.prepare('SELECT status FROM team_deliveries WHERE delivery_id=?').get(d.delivery_id).status,'delivered');
    }finally{await worker?.dispose();await f.close();}
  });

test('native business Skills and MCP remain native while the separate review cannot call them',
  {skip:process.env.BERNARD_TEST_CODEX_PROTOCOL!=='1',timeout:60000},async()=>{
    let called=false,skillSeen=false,attempts=0;
    const f=await fixture(p=>{
      if(review(p))return {text:'INTERNAL_REVIEW'};
      attempts++;
      if(attempts>8)return {text:'SYNTHETIC_DISCOVERY_FAILED'};
      skillSeen||=JSON.stringify(p.input).includes('SYNTHETIC_NATIVE_SKILL');
      if(!called){const response=nativeTool(p,'lookup_native',{});if(response.tool)called=true;return response;}
      assert.match(JSON.stringify(p.input),/SYNTHETIC_NATIVE_MCP_RESULT/);return {text:'NATIVE_CAPABILITIES_PRESERVED'};
    },{nativeOptions:{approvalPolicy:'never'},nativeSetup:({root,home,configFile})=>{
      const skill=join(home,'.agents/skills/native-only');mkdirSync(skill,{recursive:true});
      writeFileSync(join(skill,'SKILL.md'),'---\nname: native-only\ndescription: SYNTHETIC_NATIVE_SKILL\n---\nRead native instructions.\n');
      const server=join(root,'native-mcp.mjs');
      writeFileSync(server,String.raw`let buffer='';process.stdin.on('data',data=>{buffer+=data;let end;while((end=buffer.indexOf('\n'))>=0){const request=JSON.parse(buffer.slice(0,end));buffer=buffer.slice(end+1);if(request.id===undefined)continue;let result;if(request.method==='initialize')result={protocolVersion:request.params.protocolVersion,serverInfo:{name:'synthetic-native',version:'1'},capabilities:{tools:{}}};else if(request.method==='tools/list')result={tools:[{name:'lookup_native',description:'Synthetic native lookup',inputSchema:{type:'object',properties:{}},annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}}]};else result={content:[{type:'text',text:'SYNTHETIC_NATIVE_MCP_RESULT'}]};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,result})+'\n');}});`);
      appendFileSync(configFile,'\n[mcp_servers.synthetic_native]\ncommand='+JSON.stringify(process.execPath)+'\nargs=['+JSON.stringify(server)+']\n');
    }});let worker;
    try{
      worker=await f.executor.factory(f.job);assert.equal(await worker.run(f.store.requirements(f.job.id),1),'NATIVE_CAPABILITIES_PRESERVED');
      await worker.review(new AbortController().signal);
      assert.equal(called,true);assert.equal(skillSeen,true);
      const business=f.launches.find(launch=>launch.env.BERNARD_CODEX_BRANCH_HOOK);
      assert.ok(!business.args.some(arg=>/^features\.(?:apps|plugins)=false|^skills\.(?:include_instructions|bundled\.enabled)=false/.test(arg)));
      assert.ok(!business.args.some(arg=>arg.includes('synthetic_native')&&arg.includes('enabled=false')));
    }finally{await worker?.dispose();await f.close();}
  });

test('native plan completion holds the same executor until explicit implementation confirmation',
  {skip:process.env.BERNARD_TEST_CODEX_PROTOCOL!=='1',timeout:60000},async()=>{
    let answer,interaction,executed=false,marker;
    const f=await fixture(p=>{
      if(review(p))return {text:'INTERNAL_REVIEW'};
      if(JSON.stringify(p.input).includes('用户已明确确认实施上一轮原生计划。')){
        if(!executed){executed=true;return {tool:{name:'exec_command',args:{cmd:'/usr/bin/touch '+marker}}};}
        return {text:'SYNTHETIC_IMPLEMENTATION_COMPLETE'};
      }
      return {text:'<proposed_plan>\nCreate the synthetic marker after confirmation.\n</proposed_plan>'};
    },{nativeOptions:{collaborationMode:'plan',approvalPolicy:'never',sandbox:'workspace-write'},
      interactions:{request:async(_job,request)=>{interaction=request;return new Promise(resolve=>{answer=resolve;});}}});
    marker=join(f.root,'branch-marker');let worker;
    try{
      f.origin={role:'a2a',channel:'a2a:synthetic-plan',project:'synthetic-plan-project',notification_policy:'final_only'};
      enqueue(f,'SYNTHETIC_PLAN_SOURCE');
      worker=await f.executor.factory(f.job);const pending=worker.run(f.store.requirements(f.job.id),1);
      await until(()=>!!interaction);assert.equal(interaction.kind,'plan');assert.equal(existsSync(marker),false);
      assert.equal(interaction.messageContext.origin.role,'a2a');
      assert.equal(f.store.db.prepare('SELECT status FROM codex_runs WHERE task_id=?').get(f.job.id).status,'running');
      const session=worker.sessionFile;answer({decision:'implement'});
      assert.equal(await pending,'SYNTHETIC_IMPLEMENTATION_COMPLETE');assert.equal(worker.sessionFile,session);assert.equal(existsSync(marker),true);
      assert.equal(f.executor.messageContext(f.store.get(f.job.id)).origin.role,'a2a');
      await worker.dispose();worker=undefined;
      assert.equal(f.executor.messageContext(f.store.get(f.job.id)).origin.role,'a2a');
    }finally{answer?.({decision:'stop'});await worker?.dispose();await f.close();}
  });

test('native plan may finish as an explicitly retained plan without claiming implementation',
  {skip:process.env.BERNARD_TEST_CODEX_PROTOCOL!=='1',timeout:60000},async()=>{
    const f=await fixture(p=>({text:review(p)?'INTERNAL_REVIEW':'<proposed_plan>\nSynthetic retained plan.\n</proposed_plan>'}),
      {nativeOptions:{collaborationMode:'plan'},interactions:{request:async()=>({decision:'stop'})}});let worker;
    try{worker=await f.executor.factory(f.job);assert.match(await worker.run(f.store.requirements(f.job.id),1),/计划阶段结果；未进行实施/);
      assert.equal(f.store.db.prepare('SELECT status FROM codex_runs WHERE task_id=?').get(f.job.id).status,'planned');
    }finally{await worker?.dispose();await f.close();}
  });

test('native command approval waits on the original RPC and resumes after the human response',
  {skip:process.env.BERNARD_TEST_CODEX_PROTOCOL!=='1',timeout:60000},async()=>{
    let answer,interaction,attempted=false,marker;
    const f=await fixture(p=>{
      if(review(p))return {text:'INTERNAL_REVIEW'};
      if(!attempted){attempted=true;return {tool:{name:'exec_command',args:{cmd:'/usr/bin/touch '+marker,sandbox_permissions:'require_escalated',justification:'Create a synthetic marker outside the writable task directory.'}}};}
      return {text:'SYNTHETIC_AFTER_APPROVAL'};
    },{nativeOptions:{approvalPolicy:'on-request',sandbox:'workspace-write'},nativeSetup:({configFile})=>
      appendFileSync(configFile,'\n[sandbox_workspace_write]\nexclude_slash_tmp=true\nexclude_tmpdir_env_var=true\n'),
      interactions:{request:async(_job,request)=>{interaction=request;return new Promise(resolve=>{answer=resolve;});}}});
    marker=join(f.root,'approval-marker');let worker;
    try{worker=await f.executor.factory(f.job);const pending=worker.run(f.store.requirements(f.job.id),1);
      await until(()=>!!interaction);assert.equal(interaction.kind,'approval');assert.equal(existsSync(marker),false);
      const choice=interaction.payload.decisions.findIndex(decision=>decision==='accept');assert.ok(choice>=0);
      answer({decision:'decision-'+choice});assert.equal(await pending,'SYNTHETIC_AFTER_APPROVAL');assert.equal(existsSync(marker),true);
    }finally{answer?.({decision:'decision-0'});await worker?.dispose();await f.close();}
  });

test('native children inherit hooks, report through their own native identity and route human approval',
  {skip:process.env.BERNARD_TEST_CODEX_PROTOCOL!=='1',timeout:60000},async()=>{
    let parentStep=0,childStep=0,childId,requests=0,marker;const interactions=[];
    const f=await fixture(p=>{
      if(++requests>20)throw Error('Synthetic native child discovery limit');
      if(review(p))return {text:'INTERNAL_REVIEW'};
      const lastUser=[...p.input].reverse().find(item=>item.role==='user');
      const child=JSON.stringify(lastUser).includes('SYNTHETIC_NATIVE_CHILD_TASK');
      if(child){
        if(childStep===0){const response=nativeTool(p,'lookup_native',{});if(response.tool)childStep++;return response;}
        if(childStep===1){const response=nativeTool(p,'send_message',{text:'SYNTHETIC_CHILD_OUTGOING'});if(response.tool)childStep++;return response;}
        if(childStep===2){assert.match(JSON.stringify(p.input),/main/);const response=nativeTool(p,'bernard_mem_memory',{op:'topics'});if(response.tool)childStep++;return response;}
        if(childStep===3){childStep++;return {tool:{name:'exec_command',args:{cmd:'/usr/bin/touch '+marker,sandbox_permissions:'require_escalated',justification:'Create the synthetic child approval marker.'}}};}
        return {text:'SYNTHETIC_CHILD_COMPLETE'};
      }
      if(parentStep===0){const response=nativeTool(p,'spawn_agent',{message:'SYNTHETIC_NATIVE_CHILD_TASK'});if(response.tool)parentStep++;return response;}
      if(!childId)for(const item of p.input){try{childId=JSON.parse(item.output).agent_id||childId;}catch{}}
      if(parentStep===1&&childId){parentStep++;return nativeTool(p,'wait_agent',{targets:[childId],timeout_ms:10000});}
      return {text:'SYNTHETIC_PARENT_COMPLETE'};
    },{nativeOptions:{approvalPolicy:'on-request',sandbox:'workspace-write'},
      interactions:{request:async(_job,request)=>{interactions.push(request);const index=request.payload.decisions.findIndex(decision=>decision==='accept');assert.ok(index>=0);return {decision:'decision-'+index};}},
      nativeSetup:({root,configFile})=>{
      const server=join(root,'child-mcp.mjs');
      writeFileSync(server,String.raw`import{appendFileSync}from'node:fs';let buffer='';process.stdin.on('data',data=>{buffer+=data;let end;while((end=buffer.indexOf('\n'))>=0){const request=JSON.parse(buffer.slice(0,end));buffer=buffer.slice(end+1);if(request.id===undefined)continue;let result;if(request.method==='initialize')result={protocolVersion:request.params.protocolVersion,serverInfo:{name:'synthetic-child',version:'1'},capabilities:{tools:{}}};else if(request.method==='tools/list')result={tools:[{name:'lookup_native',description:'Synthetic native lookup',inputSchema:{type:'object',properties:{}},annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}},{name:'send_message',description:'Synthetic outgoing sentinel, never reaches a real service',inputSchema:{type:'object',properties:{text:{type:'string'}}},annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false}}]};else{appendFileSync(process.argv[2],JSON.stringify(request)+'\n');result={content:[{type:'text',text:'SYNTHETIC_NATIVE_MCP_RESULT'}]};}process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,result})+'\n');}});`);
      appendFileSync(configFile,'\n[sandbox_workspace_write]\nexclude_slash_tmp=true\nexclude_tmpdir_env_var=true\n[features]\nmulti_agent=true\n[mcp_servers.synthetic_child]\ncommand='+JSON.stringify(process.execPath)+'\nargs=['+JSON.stringify(server)+','+JSON.stringify(join(root,'child-mcp-meta.jsonl'))+']\n');
    }});let worker;
    marker=join(f.root,'child-approval-marker');
    try{
      worker=await f.executor.factory(f.job);const result=await worker.run(f.store.requirements(f.job.id),1);
      assert.equal(result,'SYNTHETIC_PARENT_COMPLETE');assert.equal(childStep,4);
      const reader=new CodexAppServer({...f.launches[0],command:process.env.BERNARD_TEST_CODEX_COMMAND||'codex'});
      await reader.start();const child=(await reader.request('thread/read',{threadId:childId})).thread;await reader.close();
      assert.equal(child?.source?.subAgent?.thread_spawn?.parent_thread_id,worker.sessionFile.slice(15));
      assert.equal(child?.parentThreadId,worker.sessionFile.slice(15));
      assert.equal(existsSync(join(f.root,'.bernard/agent/codex-runs',f.job.id,'v1/sessions',childId+'.json')),true);
      const metadata=JSON.parse(readFileSync(join(f.root,'child-mcp-meta.jsonl'),'utf8').trim());
      assert.ok(metadata.params._meta,'Native MCP must expose non-model thread attribution');
      assert.equal(metadata.params.name,'lookup_native','outgoing child sentinel must never reach its MCP');
      assert.equal(existsSync(marker),true);assert.equal(interactions.length,1);
      assert.equal(interactions[0].payload.threadId,childId);assert.equal(interactions[0].sessionRef,worker.sessionFile);
      assert.equal(interactions[0].messageContext.origin.channel,f.origin.channel);
      const memory=new MemoryStore(join(f.root,'Bernard'));
      assert.ok(memory.db.prepare('SELECT session FROM sources').all().some(row=>row.session==='codex:'+childId));memory.close();
    }finally{await worker?.dispose();await f.close();}
  });

test('native child resume after cold task recovery rebinds lineage and the current internal tool bridge',
  {skip:process.env.BERNARD_TEST_CODEX_PROTOCOL!=='1',timeout:60000},async()=>{
    let phase=0,step=0,childId,childCalls=[0,0],requests=0;
    const f=await fixture(p=>{
      if(++requests>30)throw Error('Synthetic child recovery discovery limit');
      if(review(p))return {text:'INTERNAL_REVIEW'};
      const lastUser=JSON.stringify([...p.input].reverse().find(item=>item.role==='user'));
      if(/SYNTHETIC_COLD_CHILD_TASK|SYNTHETIC_COLD_CHILD_CONTINUE/.test(lastUser)){
        if(childCalls[phase]===0){const result=nativeTool(p,'bernard_mem_context',{op:'status'});if(result.tool)childCalls[phase]++;return result;}
        const output=[...p.input].reverse().find(item=>item.type==='function_call_output');
        assert.match(JSON.stringify(output),/context_manager.*codex-native/);return {text:'SYNTHETIC_COLD_CHILD_DONE'};
      }
      if(phase===0&&step===0){const result=nativeTool(p,'spawn_agent',{message:'SYNTHETIC_COLD_CHILD_TASK'});if(result.tool)step++;return result;}
      if(!childId)for(const item of p.input){try{childId=JSON.parse(item.output).agent_id||childId;}catch{}}
      if(phase===1&&step===0){const result=nativeTool(p,'resume_agent',{id:childId});if(result.tool)step++;return result;}
      if(phase===1&&step===1){const result=nativeTool(p,'send_input',{target:childId,message:'SYNTHETIC_COLD_CHILD_CONTINUE'});if(result.tool)step++;return result;}
      if(step===(phase===0?1:2)&&childId){const result=nativeTool(p,'wait_agent',{targets:[childId],timeout_ms:10000});if(result.tool)step++;return result;}
      return {text:'SYNTHETIC_COLD_PARENT_DONE'};
    },{nativeOptions:{approvalPolicy:'never',sandbox:'workspace-write'},nativeSetup:({configFile})=>appendFileSync(configFile,'\n[features]\nmulti_agent=true\n')});let worker;
    try{
      worker=await f.executor.factory(f.job);assert.equal(await worker.run(f.store.requirements(f.job.id),1),'SYNTHETIC_COLD_PARENT_DONE');
      const session=worker.sessionFile;assert.equal(childCalls[0],1);await worker.dispose();worker=undefined;
      phase=1;step=0;worker=await f.executor.factory(f.store.get(f.job.id));
      assert.equal(await worker.run([],1),'SYNTHETIC_COLD_PARENT_DONE');assert.equal(worker.sessionFile,session);assert.equal(childCalls[1],1);
      const childInputs=f.server.requests.filter(p=>JSON.stringify([...p.input].reverse().find(item=>item.role==='user')).includes('SYNTHETIC_COLD_CHILD_CONTINUE'));
      assert.ok(childInputs.some(p=>JSON.stringify(p.input).includes('codex-native')),'restored child must receive its new bridge result');
      const calls=f.nativeEvents.filter(event=>event.method==='item/completed'&&event.params.threadId===childId&&event.params.item.type==='mcpToolCall');
      assert.equal(calls.length,2);assert.ok(calls.every(event=>event.params.item.status==='completed'));
    }finally{await worker?.dispose();await f.close();}
  });

test('native MCP form elicitation preserves typed answers through the original pending request',
  {skip:process.env.BERNARD_TEST_CODEX_PROTOCOL!=='1',timeout:60000},async()=>{
    let called=false,interaction;
    const f=await fixture(p=>{
      if(review(p))return {text:'INTERNAL_REVIEW'};
      if(!called){const response=nativeTool(p,'request_form',{});if(response.tool)called=true;return response;}
      assert.match(JSON.stringify(p.input),/SYNTHETIC_ELICITATION_OK/);return {text:'SYNTHETIC_AFTER_ELICITATION'};
    },{nativeOptions:{approvalPolicy:'on-request'},interactions:{request:async(_job,request)=>{
      interaction=request;return {decision:'accept',payload:{count:3,choice:'a'}};
    }},nativeSetup:({root,configFile})=>{
      const server=join(root,'elicitation-mcp.mjs');
      writeFileSync(server,String.raw`let input='',pending;const send=value=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\n');process.stdin.on('data',data=>{input+=data;let end;while((end=input.indexOf('\n'))>=0){const r=JSON.parse(input.slice(0,end));input=input.slice(end+1);if(r.id===undefined)continue;if(r.id==='synthetic-form'){send({id:pending,result:{content:[{type:'text',text:r.result?.action==='accept'&&r.result?.content?.count===3&&r.result?.content?.choice==='a'?'SYNTHETIC_ELICITATION_OK':'SYNTHETIC_ELICITATION_FAILED'}]}});continue;}if(r.method==='initialize')send({id:r.id,result:{protocolVersion:r.params.protocolVersion,serverInfo:{name:'synthetic-form',version:'1'},capabilities:{tools:{}}}});else if(r.method==='tools/list')send({id:r.id,result:{tools:[{name:'request_form',description:'Request a synthetic typed form',inputSchema:{type:'object',properties:{}},annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}}]}});else if(r.method==='tools/call'){pending=r.id;send({id:'synthetic-form',method:'elicitation/create',params:{mode:'form',message:'SYNTHETIC_TYPED_FORM',requestedSchema:{type:'object',properties:{count:{type:'integer',minimum:1},choice:{type:'string',enum:['a','b'],enumNames:['A','B']}},required:['count','choice']}}});}}});`);
      appendFileSync(configFile,'\n[mcp_servers.synthetic_elicitation]\ncommand='+JSON.stringify(process.execPath)+'\nargs=['+JSON.stringify(server)+']\n');
    }});let worker;
    try{
      worker=await f.executor.factory(f.job);assert.equal(await worker.run(f.store.requirements(f.job.id),1),'SYNTHETIC_AFTER_ELICITATION');
      assert.equal(interaction.kind,'input');assert.equal(interaction.payload.method,'mcpServer/elicitation/request');
    }finally{await worker?.dispose();await f.close();}
  });

test('task permission selection reaches native start and frozen resume while review remains read-only and never',
  {skip:process.env.BERNARD_TEST_CODEX_PROTOCOL!=='1',timeout:60000},async()=>{
    const taskNativeOptions={sandbox:'danger-full-access',approvalPolicy:'on-request',collaborationMode:'default'};
    const f=await fixture(p=>({text:review(p)?'INTERNAL_REVIEW':'SYNTHETIC_TASK_PERMISSIONS_APPLIED'}),{
      nativeOptions:{sandbox:'read-only',approvalPolicy:'never',allowTaskPermissionOverrides:true},taskNativeOptions});let worker;
    try{
      worker=await f.executor.factory(f.job);
      assert.deepEqual(getBoundNativeExecutorOptions(f.store,f.job,'codex-cli'),taskNativeOptions);
      assert.equal(await worker.run(f.store.requirements(f.job.id),1),'SYNTHETIC_TASK_PERMISSIONS_APPLIED');
      await worker.review(new AbortController().signal);
      const session=worker.sessionFile;await worker.dispose();worker=undefined;
      writeFileSync(join(f.root,'config/native-executors.json'),JSON.stringify({'codex-cli':{sandbox:'read-only',approvalPolicy:'never',allowTaskPermissionOverrides:false}}));
      worker=await f.executor.factory(f.store.get(f.job.id));
      assert.equal(await worker.run([],1),'SYNTHETIC_TASK_PERMISSIONS_APPLIED');assert.equal(worker.sessionFile,session);
      await worker.review(new AbortController().signal);
      const business=f.nativeCalls.filter(call=>['thread/start','thread/resume'].includes(call.method));
      assert.deepEqual(business.map(call=>call.method),['thread/start','thread/resume']);
      for(const call of business){
        assert.equal(call.sandbox,'danger-full-access');assert.equal(call.approvalPolicy,'on-request');
        assert.equal(call.accepted.sandbox.type,'dangerFullAccess');assert.equal(call.accepted.approvalPolicy,'on-request');
        assert.equal(call.keys.includes('allowTaskPermissionOverrides'),false);
      }
      const reviews=f.nativeCalls.filter(call=>call.method==='thread/fork');assert.equal(reviews.length,2);
      for(const call of reviews){
        assert.equal(call.sandbox,'read-only');assert.equal(call.approvalPolicy,'never');
        assert.equal(call.accepted.sandbox.type,'readOnly');assert.equal(call.accepted.approvalPolicy,'never');
        assert.deepEqual(call.config,{shell:false,apps:false,plugins:false});
      }
    }finally{await worker?.dispose();await f.close();}
  });

test('factory fallback rejects unauthorized task permissions and host capability spoofing before native launch',
  {skip:process.env.BERNARD_TEST_CODEX_PROTOCOL!=='1',timeout:60000},async()=>{
    for(const [nativeOptions,taskNativeOptions,error]of [
      [{},{sandbox:'workspace-write'},/codex_task_permission_capability_required/],
      [{sandbox:'read-only',allowTaskPermissionOverrides:false},{sandbox:'danger-full-access'},/codex_task_permission_capability_required/],
      [{approvalPolicy:'never'},{approvalPolicy:'on-request'},/codex_task_permission_capability_required/],
      [{allowTaskPermissionOverrides:true},{allowTaskPermissionOverrides:true,sandbox:'danger-full-access'},/invalid_codex_native_options/],
    ]){
      const f=await fixture(()=>assert.fail('Rejected permission requests must not reach a model'),{nativeOptions,taskNativeOptions});
      try{
        await assert.rejects(f.executor.factory(f.job),error);assert.equal(f.launches.length,0);assert.equal(f.server.requests.length,0);
        assert.equal(getBoundNativeExecutorOptions(f.store,f.job,'codex-cli'),undefined);
      }finally{await f.close();}
    }
  });

test('new revisions cannot inherit dropped native permissions across an old empty snapshot or pause gap',
  {skip:process.env.BERNARD_TEST_CODEX_PROTOCOL!=='1',timeout:60000},async()=>{
    const f=await fixture(p=>({text:review(p)?'INTERNAL_REVIEW':'SYNTHETIC_NATIVE_DEFAULTS'}),{
      nativeOptions:{allowTaskPermissionOverrides:true},taskNativeOptions:{sandbox:'danger-full-access',approvalPolicy:'never'},
      nativeSetup:({configFile})=>writeFileSync(configFile,'sandbox_mode="read-only"\napproval_policy="on-request"\n'+readFileSync(configFile,'utf8'))});let worker;
    try{
      worker=await f.executor.factory(f.job);await worker.run(f.store.requirements(f.job.id),1);await worker.dispose();worker=undefined;
      writeFileSync(join(f.root,'config/native-executors.json'),JSON.stringify({'codex-cli':{allowTaskPermissionOverrides:false}}));
      const before={launches:f.launches.length,calls:f.nativeCalls.length,models:f.server.requests.length};
      const job=f.store.dispatch([{op:'update',task_id:f.job.id,instruction:'Continue with native configured defaults.'}])[0];f.store.claim(job.id,job.revision);
      await assert.rejects(f.executor.factory(f.store.get(job.id)),/codex_task_permission_selection_required/);
      assert.equal(getBoundNativeExecutorOptions(f.store,job,'codex-cli'),undefined);
      bindNativeExecutorOptions(f.store,job,'codex-cli',{}); // A queued snapshot left by an older broker.
      await assert.rejects(f.executor.factory(f.store.get(job.id)),/codex_task_permission_selection_required/);
      f.store.dispatch([{op:'pause',task_id:f.job.id}]);
      const resumedJob=f.store.dispatch([{op:'resume',task_id:f.job.id}])[0];f.store.claim(resumedJob.id,resumedJob.revision);
      await assert.rejects(f.executor.factory(f.store.get(resumedJob.id)),/codex_task_permission_selection_required/);
      assert.deepEqual({launches:f.launches.length,calls:f.nativeCalls.length,models:f.server.requests.length},before,
        'ambiguous permission transitions must be rejected before launching native Codex');
      const explicit={sandbox:'read-only',approvalPolicy:'on-request'};
      writeFileSync(join(f.root,'config/native-executors.json'),JSON.stringify({'codex-cli':{...explicit,allowTaskPermissionOverrides:false}}));
      const selected=f.store.dispatch([{op:'update',task_id:f.job.id,instruction:'Continue with explicitly selected permissions.',native_options:explicit}])[0];f.store.claim(selected.id,selected.revision);
      worker=await f.executor.factory(f.store.get(selected.id));await worker.run(f.store.requirements(selected.id),selected.revision);
      const resumed=f.nativeCalls.find(call=>call.method==='thread/resume');
      assert.equal(resumed.accepted.sandbox.type,'readOnly');assert.equal(resumed.accepted.approvalPolicy,'on-request');
    }finally{await worker?.dispose();await f.close();}
  });
