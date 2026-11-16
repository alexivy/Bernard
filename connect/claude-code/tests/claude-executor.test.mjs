import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {EventEmitter} from 'node:events';
import {PassThrough,Writable} from 'node:stream';
import {ClaudeClient} from '../lib/claude-client.mjs';
import {lookupReceipts,branchToolGuard,approvedBernardTool,queryOptions,claudeExecutable} from '../lib/sdk-host.mjs';
import {validateClaudeNativeOptions,validateClaudeTaskNativeOptions,resolveNativeOptions} from '../lib/native-options.mjs';
import {nativeInteraction} from '../lib/native-interaction.mjs';
import {createBranchTools} from '../../codex/plugins/bernard-codex/lib/branch-tools.mjs';
import {createClaudeCodeExecutor,parseClaudeSession,nativeResultError} from '../lib/claude-executor.mjs';
import {TaskStore} from '../../../core/agent/src/store.ts';
import {installOriginTables} from '../../../core/agent/runtime/task-origins.ts';
import {createAdmissionSchema} from '../../../core/agent/runtime/admission-store.ts';
import {BranchReportHost} from '../../../core/agent/runtime/branch-reports.ts';
import {TeamMessages} from '../../../core/agent/runtime/team-messages.ts';
import {recordTaskNativeExecutorOptions} from '../../../core/agent/runtime/native-execution-options.mjs';

test('native receipt lookup pages complete envelopes and excludes nested user messages',async()=>{
  const sessionId=randomUUID(),uuid=randomUUID(),text='[envelope]\nFull expected body\n[/envelope]',calls=[];
  const records=Array.from({length:100},(_,i)=>({type:'assistant',session_id:sessionId,uuid:randomUUID(),message:{content:[]}}));
  records.push({type:'user',session_id:sessionId,uuid,parent_tool_use_id:null,message:{content:[{type:'text',text:'prefix\n'+text}]}});
  records.push({type:'user',session_id:sessionId,uuid:randomUUID(),parent_tool_use_id:'child',message:{content:text}});
  const result=await lookupReceipts({getSessionMessages:async(id,options)=>{assert.equal(id,sessionId);calls.push(options.offset);return records.slice(options.offset,options.offset+options.limit);}},{sessionId,cwd:'/synthetic',targets:[{id:1,uuid,text},{id:2,uuid:randomUUID(),text},{id:3,uuid,text:text+' mismatch'}]});
  assert.deepEqual(calls,[0,100]);assert.deepEqual(result.found,[{id:1,entry_id:uuid}]);assert.equal(result.latestUser,uuid);
});
test('receipt lookup reports only Bernard-sent inputs and skips CLI-written user entries',async()=>{
  const sessionId=randomUUID(),own=randomUUID(),records=[
    {type:'user',session_id:sessionId,uuid:own,parent_tool_use_id:null,message:{content:'Bernard input'}},
    {type:'user',session_id:sessionId,uuid:randomUUID(),parent_tool_use_id:null,is_meta:true,message:{content:'Base directory for this skill'}},
    {type:'user',session_id:sessionId,uuid:randomUUID(),parent_tool_use_id:null,isQueuedCommand:true,message:{content:'<task-notification>done</task-notification>'}},
    {type:'user',session_id:sessionId,uuid:randomUUID(),parent_tool_use_id:null,origin:{kind:'task-notification'},message:{content:'background done'}}];
  const result=await lookupReceipts({getSessionMessages:async(_id,options)=>records.slice(options.offset,options.offset+options.limit)},{sessionId,inputs:[own]});
  assert.equal(result.latestInput,own);assert.equal(result.latestUser,own);
  const foreign=randomUUID();records.push({type:'user',session_id:sessionId,uuid:foreign,parent_tool_use_id:null,message:{content:'typed natively'}});
  const after=await lookupReceipts({getSessionMessages:async(_id,options)=>records.slice(options.offset,options.offset+options.limit)},{sessionId,inputs:[own]});
  assert.equal(after.latestInput,own);assert.equal(after.latestUser,foreign);
});
test('CLI-written task notifications and Skill text keep the original source and the task completes',async()=>{
  const f=fixture();try{
    f.block();const worker=await f.executor.factory(f.job),running=worker.run(f.store.requirements(f.job.id),f.job.revision);
    await started(f);while(!f.sends.length)await new Promise(resolve=>setImmediate(resolve));
    const session=f.sends[0].sessionId;
    for(const injected of [{is_meta:true,message:{role:'user',content:'Base directory for this skill: synthetic'}},
      {isQueuedCommand:true,message:{role:'user',content:'<task-notification><status>completed</status></task-notification>'}}]){
      const record={type:'user',uuid:randomUUID(),session_id:session,parent_tool_use_id:null,...injected};
      f.sessions.get(session).push(record);f.emit({event:record});
    }
    const report=await f.report({kind:'progress',background:'Synthetic',message:'Still on the original request'});
    assert.equal(report.accepted,true);assert.deepEqual(JSON.parse(new TeamMessages(f.store.db).get(report.message_id).origin).channel,f.origin.channel);
    assert.deepEqual(f.executor.messageContext(f.store.get(f.job.id)),{origin:f.origin});
    f.release();assert.equal(await running,'BUSINESS_RESULT');
    assert.equal(f.store.db.prepare('SELECT status FROM claude_runs').get().status,'completed');await worker.dispose();
  }finally{await f.close();}
});
test('receipt lookup rejects a native session mismatch',async()=>{
  await assert.rejects(()=>lookupReceipts({getSessionMessages:async()=>[{type:'user',uuid:randomUUID(),session_id:randomUUID(),message:{content:'x'}}]},{sessionId:randomUUID(),targets:[]}),/evidence_invalid/);
});
test('native hooks keep Agent collaboration while blocking IM and Bernard recursive dispatch',async()=>{
  const guard=branchToolGuard('branch');
  for(const name of ['Agent','Task','TeamCreate','SendMessage','AskUserQuestion','EnterPlanMode','ExitPlanMode'])assert.deepEqual(await guard({tool_name:name,tool_input:{}}),{});
  assert.equal((await guard({tool_name:'mcp__bernard_branch__tada_tasks',tool_input:{}})).hookSpecificOutput.permissionDecision,'deny');
  assert.equal((await guard({tool_name:'SendUserMessage',tool_input:{}})).hookSpecificOutput.permissionDecision,'deny');
  assert.equal((await guard({tool_name:'mcp__feishu__send_message',tool_input:{}})).hookSpecificOutput.permissionDecision,'deny');
  assert.equal((await branchToolGuard('review')({tool_name:'Bash',tool_input:{command:'echo x'}})).hookSpecificOutput.permissionDecision,'deny');
  const repeat=branchToolGuard('branch');await repeat({tool_name:'Read',tool_input:{file_path:'x'}});await repeat({tool_name:'Read',tool_input:{file_path:'x'}});
  assert.match((await repeat({tool_name:'Read',tool_input:{file_path:'x'}})).hookSpecificOutput.additionalContext,/循环保护/);
  await repeat({tool_name:'Read',tool_input:{file_path:'x'}});
  assert.equal((await repeat({tool_name:'Read',tool_input:{file_path:'x'}})).hookSpecificOutput.permissionDecision,'deny');
  await repeat({tool_name:'Read',tool_input:{file_path:'x'}});
  assert.equal((await repeat({tool_name:'Read',tool_input:{file_path:'x'}})).continue,false);
  assert.deepEqual(await repeat({tool_name:'Read',agent_id:'native-child',tool_input:{file_path:'x'}}),{},'independent subagents retain their own repeat counters');
});
test('business query restores native discovery and appends Bernard while review remains restricted',()=>{
  const params={cwd:'/synthetic',sessionId:randomUUID(),mode:'branch',instructions:'BERNARD_APPEND',mcpServer:{command:'synthetic'},nativeOptions:{permissionMode:'plan'}};
  const business=queryOptions(params,{environment:{}});
  assert.equal(business.systemPrompt.append,'BERNARD_APPEND');assert.equal(business.tools,undefined);assert.equal(business.plugins,undefined);assert.equal(business.skills,undefined);assert.equal(business.strictMcpConfig,undefined);
  assert.equal(business.extraArgs['disable-slash-commands'],undefined);assert.deepEqual(business.settingSources,['user','project','local']);assert.equal(business.permissionMode,'plan');
  const review=queryOptions({...params,mode:'review'},{environment:{}});
  assert.deepEqual(review.tools,[]);assert.deepEqual(review.skills,[]);assert.deepEqual(review.settingSources,['user']);assert.equal(review.settings.disableAllHooks,true);assert.equal(review.strictMcpConfig,true);assert.equal(review.permissionMode,'default');assert.equal(review.allowDangerouslySkipPermissions,false);
  assert.throws(()=>claudeExecutable({BERNARD_CLAUDE_EXECUTABLE:'relative/claude'}),/absolute/);
  assert.throws(()=>claudeExecutable({BERNARD_CLAUDE_EXECUTABLE:'/synthetic/missing-cli'}),/unavailable/);
  assert.equal(queryOptions(params,{environment:{BERNARD_CLAUDE_EXECUTABLE:process.execPath}}).pathToClaudeCodeExecutable,process.execPath);
});
test('native mode options validate before opening a session',()=>{
  for(const permissionMode of ['default','acceptEdits','plan','dontAsk','auto'])assert.deepEqual(validateClaudeNativeOptions({permissionMode}),{permissionMode});
  assert.throws(()=>validateClaudeNativeOptions({permissionMode:'bypassPermissions'}),/capability_required/);
  assert.throws(()=>validateClaudeNativeOptions({permissionMode:'bypassPermissions',allowDangerouslySkipPermissions:false}),/capability_required/);
  assert.deepEqual(validateClaudeNativeOptions({permissionMode:'bypassPermissions',allowDangerouslySkipPermissions:true}),{permissionMode:'bypassPermissions',allowDangerouslySkipPermissions:true});
  assert.throws(()=>validateClaudeNativeOptions({sandbox:{enabled:false}}),/options_invalid/);
  assert.deepEqual(validateClaudeTaskNativeOptions({permissionMode:'plan'}),{permissionMode:'plan'});
  assert.deepEqual(validateClaudeTaskNativeOptions({permissionMode:'bypassPermissions'}),{permissionMode:'bypassPermissions'});
  for(const allowDangerouslySkipPermissions of [true,false])assert.throws(()=>validateClaudeTaskNativeOptions({permissionMode:'bypassPermissions',allowDangerouslySkipPermissions}),/only_plan_or_authorized_bypass/);
  for(const permissionMode of ['default','acceptEdits','dontAsk','auto','unknown'])assert.throws(()=>validateClaudeTaskNativeOptions({permissionMode}),/only_plan_or_authorized_bypass/);
});
test('a resumed session that chose permissionMode before must choose it again',()=>{
  assert.deepEqual(resolveNativeOptions({permissionMode:'default'},{permissionMode:'plan'},{}),{permissionMode:'plan'});
  assert.deepEqual(resolveNativeOptions({permissionMode:'default'},{},{hasSession:true,priorOptionKeys:[]}),{permissionMode:'default'});
  assert.throws(()=>resolveNativeOptions({},{},{hasSession:true,priorOptionKeys:['permissionMode']}),/permission_selection_required/);
  assert.deepEqual(resolveNativeOptions({},{permissionMode:'plan'},{hasSession:true,priorOptionKeys:['permissionMode']}),{permissionMode:'plan'});
  assert.throws(()=>resolveNativeOptions({},{permissionMode:'bypassPermissions'},{}),/capability_required/);
});
test('review tool handlers reject restore and branch reports independently of native hooks',async()=>{
  const memoryRoot=mkdtempSync('/private/tmp/claude-review-boundary-'),tools=createBranchTools({memoryRoot});
  try{
    for(const params of [{tool:'bernard_mem_memory',arguments:{op:'restore'}},{tool:'bernard_branch_status',arguments:{kind:'progress',background:'Synthetic',message:'Synthetic'}}]){
      const result=await tools.execute(params,{mode:'review',threadId:randomUUID(),callId:randomUUID()});
      assert.equal(result.success,false);assert.match(result.contentItems[0].text,/BRANCH_TOOL_FORBIDDEN/);
    }
  }finally{await tools.close();}
});
test('native question answers and plan decisions come only from the bound host interaction',async()=>{
  const calls=[],job={id:randomUUID(),revision:1},sessionRef='claude-native://'+randomUUID();
  const interactions={request:async(task,request)=>{assert.equal(task,job);assert.equal(request.sessionRef,sessionRef);calls.push(request);return request.kind==='input'?{decision:'o2'}:{decision:'implement'};}};
  const input={questions:[{question:'Synthetic choice?',options:[{label:'First'},{label:'Second'}]}]};
  const answer=await nativeInteraction({interactions,job,sessionRef,request:{requestId:'sdk-question',toolName:'AskUserQuestion',input}});
  assert.equal(answer.updatedInput.answers['Synthetic choice?'],'Second');assert.equal(calls[0].kind,'input');
  const plan=await nativeInteraction({interactions,job,sessionRef,request:{requestId:'sdk-plan',toolName:'ExitPlanMode',input:{plan:'Synthetic plan'}}});
  assert.equal(plan.behavior,'allow');assert.equal(calls[1].kind,'plan');assert.match(calls[1].summary,/Synthetic plan/);
  assert.deepEqual(calls[1].choices.map(choice=>choice.id),['implement','stop']);
  assert.deepEqual(plan.updatedPermissions,[{type:'setMode',mode:'default',destination:'session'}]);
  let stopped;
  const stop=await nativeInteraction({job,sessionRef,onPlanStop:text=>stopped=text,interactions:{request:async()=>({decision:'stop'})},
    request:{requestId:'sdk-plan-stop',toolName:'ExitPlanMode',input:{plan:'Synthetic plan only'}}});
  assert.equal(stop.behavior,'deny');assert.equal(stop.interrupt,true);assert.equal(stopped,'Synthetic plan only');
  assert.equal((await nativeInteraction({job,sessionRef,request:{toolName:'Bash'}})).behavior,'deny');
});
test('native questions preserve scalar user answers and ignore model-provided answers',async()=>{
  for(const [payload,expected] of [[30,'30'],[false,'false'],['quoted user answer','quoted user answer']]){
    let calls=0;
    const result=await nativeInteraction({job:{id:randomUUID(),revision:1},sessionRef:'claude-native://'+randomUUID(),
      interactions:{request:async()=>{calls++;return{decision:'answer',payload};}},
      request:{requestId:randomUUID(),toolName:'AskUserQuestion',input:{questions:[{question:'Synthetic?',options:[]}],answers:{'Synthetic?':'MODEL_SUPPLIED'}}}});
    assert.equal(calls,1);assert.equal(result.updatedInput.answers['Synthetic?'],expected);
  }
  // The plan body is not a typed SDK field; a missing body still asks for confirmation.
  let asked;
  const missingPlan=await nativeInteraction({job:{id:randomUUID(),revision:1},sessionRef:'claude-native://'+randomUUID(),
    interactions:{request:async(_job,request)=>{asked=request;return{decision:'implement'};}},request:{toolName:'ExitPlanMode',input:{}}});
  assert.equal(asked.kind,'plan');assert.match(asked.summary,/计划正文未随请求提供/);assert.equal(missingPlan.behavior,'allow');
});
test('native MCP elicitation validates recursive forms, declines unknown schemas and preserves explicit URL decisions',async()=>{
  const job={id:randomUUID(),revision:1},sessionRef='claude-native://'+randomUUID(),requests=[];
  const run=(input,response)=>nativeInteraction({job,sessionRef,request:{type:'elicitation',requestId:randomUUID(),input},
    interactions:{request:async(task,request)=>{requests.push(request);return response;}}});
  const requestedSchema={type:'object',properties:{profile:{type:'object',properties:{count:{type:'integer'}},required:['count'],additionalProperties:false},tags:{type:'array',items:{type:'string'}}},required:['profile']};
  const content={profile:{count:2},tags:['synthetic']};
  assert.deepEqual(await run({mode:'form',message:'Synthetic form',requestedSchema},{decision:'accept',payload:content}),{action:'accept',content});
  for(const payload of [{profile:2},{profile:{count:'wrong'}},{profile:{count:2},tags:[3]}])await assert.rejects(run({mode:'form',message:'Synthetic form',requestedSchema},{decision:'accept',payload}),/native_form_answer_invalid/);
  await assert.rejects(run({mode:'form',message:'Synthetic unknown schema',requestedSchema:{type:'object',properties:{x:{type:'unrecognized'}}}},{decision:'accept',payload:{x:1}}),/native_form_answer_invalid/);
  assert.deepEqual(await run({mode:'url',message:'Synthetic URL',url:'https://example.invalid/synthetic'},{decision:'accept'}),{action:'accept'});
  assert.deepEqual(await run({mode:'new-mode',message:'Synthetic unknown mode'},{decision:'cancel'}),{action:'cancel'});
  assert.equal(requests.at(-1).choices.some(choice=>choice.id==='accept'),false);
});
test('Claude session refs accept only native UUIDs',()=>{
  const session=randomUUID();assert.equal(parseClaudeSession('claude-native://'+session),session);
  assert.throws(()=>parseClaudeSession('codex-native://'+session));assert.throws(()=>parseClaudeSession('claude-native://../../global'));
});

// Bounded so a fixture failure fails the test instead of spinning forever.
async function started(f,timeout=5000){
  const deadline=Date.now()+timeout;
  while(!f.starts.length){if(Date.now()>deadline)throw Error('synthetic native start did not arrive');await new Promise(resolve=>setImmediate(resolve));}
}
function fixture(options={}){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'bernard-claude-executor-'))),state=join(root,'.bernard/agent'),home=join(root,'.bernard/home');
  mkdirSync(join(home,'.claude'),{recursive:true});mkdirSync(join(root,'config'));mkdirSync(join(root,'Bernard'));
  const store=new TaskStore(join(state,'tasks.sqlite'),root,join(root,'branch'));installOriginTables(store);createAdmissionSchema(store.db);
  const config={cwd:root,stateRoot:join(state,'pi')},reports=new BranchReportHost(store,config),sessions=new Map(),starts=[],sends=[],clients=[],operations=[],observations=[];
  const resources={toolsClosed:0,bridgeClosed:0};
  let blockResult=false,hold,branchEvent,branchSession,refused;const interactionResponses=[];
  const clientFactory=({onEvent=()=>{},onStderr=()=>{},environment})=>{
    options.clientHooks?.({onStderr});
    assert.equal(environment.CLAUDE_CONFIG_DIR,join(home,'.claude'));assert.equal(environment.ANTHROPIC_API_KEY,undefined);
    let params,closed=false;const resource={closed:false};clients.push(resource);
    return {async start(){await options.beforeStart?.();await options.onClientStart?.(onEvent);},async close(){closed=resource.closed=true;},async request(op,input={}){
      operations.push({op,...input});
      if(op==='check')return {ready:true};
      if(op==='start'){params=input;starts.push(input);if(input.mode==='branch'){branchEvent=onEvent;branchSession=input.sessionId||input.resume;if(options.interactOnStart)onEvent({interaction:{requestId:'native-startup',type:'elicitation',input:{mode:'url',message:'Synthetic startup sign-in',url:'https://example.invalid/synthetic'}}});}assert.equal(input.model,undefined);assert.equal(input.effort,undefined);if(input.resume){assert.ok(sessions.has(input.resume));}else sessions.set(input.sessionId,[]);await options.onStart?.(input,onEvent);return {started:true};}
      if(op==='lookup'){assert.equal(input.cwd,store.get(job.id).cwd);return lookupReceipts({getSessionMessages:async(id,options)=>(sessions.get(id)||[]).slice(options.offset,options.offset+options.limit)},input);}
      if(op==='fork'){await options.onFork?.();const sessionId=randomUUID();sessions.set(sessionId,[...sessions.get(input.sessionId)] .map(item=>({...item,session_id:sessionId})));return {sessionId};}
      if(op==='interrupt'){if(options.stallInterrupt)return new Promise(()=>{});onEvent({failure:'interrupted'});return {};}
      if(op==='interactionResponse'){if(options.failInteractionResponse)throw Error('Synthetic response channel failure');interactionResponses.push(input);return {answered:true};}
      if(op==='setPermissionMode')return {permissionMode:input.permissionMode};
      if(op==='send'){
        await options.onSend?.(input,params,onEvent);
        if(refused&&params.mode==='branch'){const reason=refused;refused=undefined;throw Error(reason);}
        sends.push({mode:params.mode,...input});
        if(options.failFollowupSend&&params.mode==='branch'&&sessions.get(input.sessionId).length)throw Error('Synthetic uncertain native send');
        const record={type:'user',uuid:input.uuid,session_id:input.sessionId,parent_tool_use_id:null,message:{role:'user',content:input.text}};sessions.get(input.sessionId).push(record);
        onEvent({event:record});const deliver=()=>{if(!closed)onEvent({event:{type:'result',subtype:'success',is_error:false,session_id:input.sessionId,user_message_uuids:sessions.get(input.sessionId).filter(item=>item.type==='user').map(item=>item.uuid),queued_turn_count:0,result:params.mode==='review'?'PRIVATE_REVIEW':'BUSINESS_RESULT',...(params.mode==='branch'?options.terminal||{}:options.reviewTerminal||{})}});};
        if(blockResult&&params.mode==='branch'||options.holdReview&&params.mode==='review')hold=deliver;else setImmediate(deliver);return {queued:true};
      }
    }};
  };
  const tools={instructions:'Synthetic Bernard tools',reviewPrompt:'Private review',definitions:()=>[],execute:async()=>({success:true,contentItems:[]}),recordPrompt:async value=>observations.push(value),recordSource:async()=>{},close:async()=>{resources.toolsClosed++;}};
  let toolOptions,bridgeOptions;
  const executor=createClaudeCodeExecutor({store,config,state,reportHost:reports,environment:{PATH:process.env.PATH,HOME:'/unrelated',ANTHROPIC_API_KEY:'outside-secret'},clientFactory:options.clientFactory||clientFactory,
    interactions:options.interactions,toolsFactory:value=>{toolOptions=value;return tools;},
    bridgeFactory:async value=>{bridgeOptions=value;return {config:{'mcp_servers.bernard_branch':{command:'node',args:[],env:{}}},close:async()=>{resources.bridgeClosed++;}};}});
  const job=store.dispatch([{op:'start',title:'Synthetic Claude branch',instruction:'Complete the synthetic task'}])[0],origin={role:'front',channel:'synthetic:owner',project:'synthetic'};
  store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job.id,JSON.stringify(origin));store.claim(job.id,job.revision);
  return {root,store,executor,job,starts,sends,sessions,origin,clients,operations,observations,resources,interactionResponses,execute:(params,signal)=>bridgeOptions.execute(params,signal),report:(report,callId=randomUUID())=>toolOptions.report(report,{callId}),refuseSend(reason){refused=reason;},emit(message){branchEvent(message);},interact(request){branchEvent({interaction:request});},fail(){branchEvent({failure:'Synthetic native failure'});},block(){blockResult=true;},release(){hold?.();},earlyResult(){branchEvent({event:{type:'result',subtype:'success',session_id:branchSession,is_error:false,user_message_uuids:[sessions.get(branchSession)[0].uuid],queued_turn_count:1,result:'EARLIER_RESULT'}});},close:async()=>{await executor.close();store.close();}};
}

test('native API errors prefer valid errors, then result, with explicit bounded safe diagnostics',()=>{
  const api={subtype:'success',is_error:true,api_error_status:502,result:'Synthetic API failure'};
  for(const errors of [undefined,[],['',null,{},3],{},'invalid']){
    const text=nativeResultError({...api,errors});assert.match(text,/Synthetic API failure/);assert.match(text,/HTTP 502/);assert.match(text,/is_error=true/);assert.notEqual(text,'success');
  }
  assert.match(nativeResultError({...api,errors:[' first ',null,'second']}),/first ; second/);
  assert.doesNotMatch(nativeResultError({...api,errors:['explicit error']}),/Synthetic API failure/);
  assert.match(nativeResultError({subtype:'success',is_error:true}),/未提供错误详情/);
  assert.doesNotMatch(nativeResultError({...api,api_error_status:null}),/HTTP 502/);
  const text=nativeResultError({...api,result:'api_key=synthetic-private-value https://user:synthetic-password@example.invalid/path?token=synthetic-query-value '+ 'x'.repeat(4000)});
  assert.doesNotMatch(text,/synthetic-private-value|synthetic-password|synthetic-query-value/);assert.ok(text.length<1900);
});

test('error and empty result terminals reject without saving an output or starting memory review',async()=>{
  for(const terminal of [
    {is_error:true,subtype:'success',api_error_status:502,result:'Synthetic HTTP failure'},
    {is_error:true,subtype:'error_during_execution',errors:['Synthetic native error']},
    {is_error:true,subtype:'success',errors:[],result:'Synthetic fallback error'},
    {is_error:false,result:'  '}, {is_error:false,result:{text:'invalid result shape'}},
  ]){
    const f=fixture({terminal});let worker;
    try{
      worker=await f.executor.factory(f.job);
      await assert.rejects(worker.run(f.store.requirements(f.job.id),f.job.revision),/原生轮次失败|最终答复为空/);
      assert.equal(f.starts.length,1);assert.equal(existsSync(join(f.root,'.bernard/agent/claude-runs',f.job.id,'v1/final.txt')),false);
      const run=f.store.db.prepare('SELECT status,error FROM claude_runs WHERE task_id=?').get(f.job.id);
      assert.equal(run.status,'failed');assert.notEqual(run.error,'success');
    }finally{await worker?.dispose();await f.close();}
  }
});

test('tool events cannot settle the task, and native transport failures retain their stage',async()=>{
  for(const failure of ['claude_host_disconnected (code=7, signal=null)','claude_host_invalid_json','claude_host_request_uncertain']){
    const f=fixture();let worker;
    try{
      f.block();worker=await f.executor.factory(f.job);const running=worker.run(f.store.requirements(f.job.id),f.job.revision);
      const rejected=assert.rejects(running,error=>error.message===failure);
      while(![...f.sessions.values()].some(records=>records.length))await new Promise(resolve=>setImmediate(resolve));
      f.emit({event:{type:'assistant',session_id:parseClaudeSession(worker.sessionFile),message:{content:[{type:'tool_use',id:'synthetic-tool',name:'Read',input:{}}]}}});
      f.emit({event:{type:'user',session_id:parseClaudeSession(worker.sessionFile),message:{content:[{type:'tool_result',tool_use_id:'synthetic-tool',content:'not a final result'}]}}});
      assert.equal(f.store.db.prepare('SELECT status FROM claude_runs WHERE task_id=?').get(f.job.id).status,'running');
      f.emit({failure});await rejected;
    }finally{await worker?.dispose();await f.close();}
  }
});
test('business completion is durable before explicit isolated review and retains only frozen resources',async()=>{
  const f=fixture({terminal:{result:' BUSINESS_RESULT\n'}});try{
    await f.executor.prepare();const worker=await f.executor.factory(f.job);
    await assert.rejects(worker.review(new AbortController().signal),/requires_completed_business/);
    const text=await worker.run(f.store.requirements(f.job.id),f.job.revision);
    assert.equal(text,'BUSINESS_RESULT');assert.equal(f.starts.length,1);assert.equal(f.starts[0].mode,'branch');
    assert.equal(f.operations.some(item=>item.op==='fork'),false);assert.equal(f.clients.at(-1).closed,false);
    assert.deepEqual(f.resources,{toolsClosed:0,bridgeClosed:0});
    assert.ok(f.operations.some(item=>item.op==='setBusinessActive'&&item.active===false));
    const row=f.store.db.prepare('SELECT * FROM claude_runs').get(),final=join(row.output_dir,'final.txt');
    assert.equal(row.status,'completed');assert.equal(readFileSync(final,'utf8'),text);
    assert.equal(f.executor.nativeStatus(f.job).review,undefined);
    const businessResult=f.executor.nativeStatus(f.job).last_result;
    await assert.rejects(f.execute({tool:'bernard_mem_memory'},new AbortController().signal),/tool_phase_invalid/);
    await assert.rejects(f.executor.setPermissionMode(f.job,'plan'),/live_session_required/);
    assert.equal(await f.executor.acceptDelivery(followup(f,worker),()=>{},()=>true),'requires_task_action');
    const reviewed=worker.review(new AbortController().signal);assert.equal(worker.review(new AbortController().signal),reviewed);await reviewed;
    assert.equal(f.starts.length,2);assert.equal(f.starts[1].mode,'review');
    assert.notEqual(f.starts[0].sessionId,f.starts[1].resume);assert.equal(f.store.get(f.job.id).session_file,'claude-native://'+f.starts[0].sessionId);
    assert.equal(f.operations.filter(item=>item.op==='fork').length,1);assert.ok(f.clients.every(client=>client.closed));
    assert.deepEqual(f.resources,{toolsClosed:1,bridgeClosed:1});assert.equal(readFileSync(final,'utf8'),text);
    const saved=f.store.db.prepare('SELECT * FROM claude_runs').get();
    for(const key of ['status','ended','error','session_id','run_id'])assert.equal(saved[key],row[key]);
    const context=JSON.parse(saved.source_context);assert.equal(context.review.state,'completed');assert.equal(context.review.session_id,f.starts[1].resume);
    assert.doesNotMatch(saved.source_context,/PRIVATE_REVIEW|Private review| BUSINESS_RESULT/);
    assert.deepEqual(f.executor.nativeStatus(f.job).last_result,businessResult);
    assert.deepEqual(f.observations.map(value=>value.event),['native_start','native_review']);
    await worker.dispose();assert.deepEqual(f.resources,{toolsClosed:1,bridgeClosed:1});
  }finally{await f.close();}
});
test('a task bypass request requires the host capability and freezes it for live mode changes',async()=>{
  for(const capability of [undefined,false,true]){
    const f=fixture();let worker;
    try{
      const filename=join(f.root,'config/native-executors.json');
      writeFileSync(filename,JSON.stringify({'claude-code':{permissionMode:'default',...(capability===undefined?{}:{allowDangerouslySkipPermissions:capability})}}));
      recordTaskNativeExecutorOptions(f.store,f.job,{permissionMode:'bypassPermissions'});
      if(capability!==true){await assert.rejects(f.executor.factory(f.job),/capability_required/);assert.equal(f.starts.length,0);continue;}
      f.block();worker=await f.executor.factory(f.job);const running=worker.run(f.store.requirements(f.job.id),f.job.revision);
      await started(f);
      assert.deepEqual(f.starts[0].nativeOptions,{permissionMode:'bypassPermissions',allowDangerouslySkipPermissions:true});
      writeFileSync(filename,JSON.stringify({'claude-code':{permissionMode:'default',allowDangerouslySkipPermissions:false}}));
      await f.executor.setPermissionMode(f.job,'plan');
      assert.deepEqual(await f.executor.setPermissionMode(f.job,'bypassPermissions'),{permissionMode:'bypassPermissions'});
      f.release();assert.equal(await running,'BUSINESS_RESULT');await worker.review(new AbortController().signal);await worker.dispose();worker=undefined;
      assert.equal(f.starts[1].mode,'review');assert.equal(f.starts[1].nativeOptions,undefined,'business bypass capability is not sent to review');
    }finally{await worker?.dispose();await f.close();}
  }
});
test('editing host capability cannot expand an already running session',async()=>{
  const f=fixture();let worker;
  try{
    const filename=join(f.root,'config/native-executors.json');
    writeFileSync(filename,JSON.stringify({'claude-code':{permissionMode:'default',allowDangerouslySkipPermissions:false}}));
    f.block();worker=await f.executor.factory(f.job);const running=worker.run(f.store.requirements(f.job.id),f.job.revision);
    await started(f);
    writeFileSync(filename,JSON.stringify({'claude-code':{permissionMode:'default',allowDangerouslySkipPermissions:true}}));
    await assert.rejects(f.executor.setPermissionMode(f.job,'bypassPermissions'),/capability_required/);
    assert.equal(f.executor.nativeStatus(f.job).permissionMode,undefined);
    f.release();assert.equal(await running,'BUSINESS_RESULT');await worker.dispose();worker=undefined;
  }finally{await worker?.dispose();await f.close();}
});
test('queued native follow-up gets durable ACK from full native user message rather than write acknowledgment',async()=>{
  const f=fixture();try{
    f.block();const worker=await f.executor.factory(f.job),running=worker.run(f.store.requirements(f.job.id),f.job.revision);let settled=false;void running.then(()=>settled=true);
    while(f.starts.length<1)await new Promise(resolve=>setImmediate(resolve));
    const messages=new TeamMessages(f.store.db),message=messages.accept({producer_key:randomUUID(),sender_kind:'main',origin:f.origin,kind:'reply',background:'Synthetic background',message:'Native follow-up'});
    messages.acceptPlan(message,{deliveries:[{target_kind:'task',target_id:f.job.id,target_revision:f.job.revision,executor:'claude-code',target_session:worker.sessionFile,background:'Synthetic background',message:'Native follow-up'}],task_actions:[]},'synthetic',{});
    const delivery=f.store.db.prepare('SELECT * FROM team_deliveries WHERE message_id=?').get(message);
    assert.equal(await f.executor.acceptDelivery(delivery,()=>{},()=>true),'inflight');
    assert.equal(f.store.db.prepare('SELECT status FROM team_deliveries WHERE delivery_id=?').get(delivery.delivery_id).status,'inflight');
    const bound=f.store.db.prepare('SELECT * FROM team_deliveries WHERE delivery_id=?').get(delivery.delivery_id),receipt=await f.executor.inspectDelivery(bound);
    assert.ok(receipt.entry_id);assert.equal(receipt.executor,'claude-code');f.executor.ackDelivery(bound,receipt);
    assert.equal(f.store.db.prepare('SELECT status FROM team_deliveries WHERE delivery_id=?').get(delivery.delivery_id).status,'delivered');
    f.earlyResult();await new Promise(resolve=>setImmediate(resolve));assert.equal(settled,false,'the prior result cannot finish an acknowledged but unexecuted follow-up');
    f.release();assert.equal(await running,'BUSINESS_RESULT');await worker.dispose();
  }finally{await f.close();}
});
test('Bernard branch tools are approved natively while outbound and repeat rules still deny them',async()=>{
  const guard=branchToolGuard('branch',['bernard_mem_memory']),tool='mcp__bernard_branch__bernard_mem_memory';
  assert.equal((await guard({tool_name:tool,tool_input:{op:'topics'}})).hookSpecificOutput.permissionDecision,'allow');
  assert.deepEqual(await guard({tool_name:'mcp__bernard_branch__not_approved',tool_input:{}}),{});
  assert.equal((await guard({tool_name:'mcp__bernard_branch__tada_tasks',tool_input:{}})).hookSpecificOutput.permissionDecision,'deny');
  assert.deepEqual(await branchToolGuard('review',['bernard_mem_memory'])({tool_name:tool,tool_input:{op:'topics'}}),{});
  assert.equal(approvedBernardTool(tool,new Set(['bernard_mem_memory'])),true);
  assert.equal(approvedBernardTool('mcp__other__bernard_mem_memory',new Set(['bernard_mem_memory'])),false);
});
test('a branch question pauses through main and resumes the same native session with the reply',async()=>{
  const f=fixture();try{
    f.block();const worker=await f.executor.factory(f.job),running=worker.run(f.store.requirements(f.job.id),f.job.revision);void running.catch(()=>{});
    await started(f);
    const result=await f.report({kind:'question',background:'Synthetic need',message:'Which synthetic option?'});
    assert.equal(result.accepted,true);
    await assert.rejects(running,error=>error.code==='WAITING_FOR_USER');
    const current=f.store.get(f.job.id);
    assert.equal(current.pause_reason,'waiting_reply');assert.ok(current.waiting_message_id);
    const question=f.store.db.prepare('SELECT kind,sender_kind FROM team_messages WHERE message_id=?').get(current.waiting_message_id);
    assert.deepEqual({...question},{kind:'question',sender_kind:'branch'});
    assert.equal(f.store.db.prepare("SELECT status FROM claude_runs").get().status,'waiting_reply');
    await worker.dispose();
  }finally{await f.close();}
});
function followup(f,worker,text='Native follow-up'){
  const messages=new TeamMessages(f.store.db),message=messages.accept({producer_key:randomUUID(),sender_kind:'main',origin:f.origin,kind:'reply',background:'Synthetic background',message:text});
  messages.acceptPlan(message,{deliveries:[{target_kind:'task',target_id:f.job.id,target_revision:f.job.revision,executor:'claude-code',target_session:worker.sessionFile,background:'Synthetic background',message:text}],task_actions:[]},'synthetic',{});
  return f.store.db.prepare('SELECT * FROM team_deliveries WHERE message_id=?').get(message);
}
test('a merged native turn that reports only some input UUIDs still settles once all inputs are on disk',async()=>{
  const f=fixture();try{
    f.block();const worker=await f.executor.factory(f.job),running=worker.run(f.store.requirements(f.job.id),f.job.revision);
    await started(f);while(!f.sends.length)await new Promise(resolve=>setImmediate(resolve));
    assert.equal(await f.executor.acceptDelivery(followup(f,worker),()=>{},()=>true),'inflight');
    const session=f.sends[0].sessionId;
    // Native folded both inputs into one turn but listed only the first UUID.
    f.emit({event:{type:'result',subtype:'success',is_error:false,session_id:session,user_message_uuids:[f.sends[0].uuid],queued_turn_count:0,result:'MERGED_RESULT'}});
    assert.equal(await running,'MERGED_RESULT');await worker.dispose();
  }finally{await f.close();}
});
test('a follow-up the host refused before queueing is rolled back and keeps the original source',async()=>{
  const f=fixture({clientFactory:undefined});try{
    f.block();const worker=await f.executor.factory(f.job),running=worker.run(f.store.requirements(f.job.id),f.job.revision);void running.catch(()=>{});
    await started(f);while(!f.sends.length)await new Promise(resolve=>setImmediate(resolve));
    f.refuseSend('claude_input_closed');
    const delivery=followup(f,worker);
    assert.equal(await f.executor.acceptDelivery(delivery,()=>{},()=>true),'waiting_executor');
    assert.equal(f.store.db.prepare('SELECT inflight_run_id FROM team_deliveries WHERE delivery_id=?').get(delivery.delivery_id).inflight_run_id,null);
    assert.deepEqual(f.executor.messageContext(f.store.get(f.job.id)),{origin:f.origin});
    f.release();assert.equal(await running,'BUSINESS_RESULT');await worker.dispose();
  }finally{await f.close();}
});
test('native approval keeps the worker alive and uses the same native session after answering',async()=>{
  let resolveAnswer,requested;const waiting=new Promise(resolve=>requested=resolve);
  const f=fixture({interactions:{request:async()=>{requested();return new Promise(resolve=>resolveAnswer=resolve);}}});
  try{
    f.block();const worker=await f.executor.factory(f.job),running=worker.run(f.store.requirements(f.job.id),f.job.revision);
    await started(f);
    f.interact({requestId:'pending-native',toolName:'Bash',input:{command:'synthetic'},details:{}});await waiting;
    assert.equal(f.executor.nativeStatus(f.job).pending_interactions,1);assert.equal(f.starts.length,1);assert.equal(f.store.get(f.job.id).status,'running');
    resolveAnswer({decision:'allow'});while(!f.interactionResponses.length)await new Promise(resolve=>setImmediate(resolve));
    assert.equal(f.interactionResponses[0].result.behavior,'allow');
    assert.deepEqual(await f.executor.setPermissionMode(f.job,'plan'),{permissionMode:'plan'});
    f.release();assert.equal(await running,'BUSINESS_RESULT');await worker.dispose();
  }finally{await f.close();}
});
test('native startup elicitation retains the broker-authenticated original task origin',async()=>{
  let requested=false,f;
  f=fixture({interactOnStart:true,interactions:{request:async()=>{requested=true;assert.deepEqual(f.executor.messageContext(f.job),{origin:f.origin});return{decision:'accept'};}}});
  try{
    const worker=await f.executor.factory(f.job);assert.equal(await worker.run(f.store.requirements(f.job.id),f.job.revision),'BUSINESS_RESULT');
    assert.equal(requested,true);assert.equal(f.interactionResponses[0].result.action,'accept');await worker.dispose();
  }finally{await f.close();}
});
test('a lost native approval response fails explicitly instead of leaving the query hanging',async()=>{
  const f=fixture({failInteractionResponse:true,interactions:{request:async()=>({decision:'allow'})}});
  try{
    f.block();const worker=await f.executor.factory(f.job),running=worker.run(f.store.requirements(f.job.id),f.job.revision);void running.catch(()=>{});
    await started(f);
    f.interact({requestId:'lost-response',toolName:'Bash',input:{command:'synthetic'},details:{}});
    await assert.rejects(running,/claude_interaction_response_failed/);await worker.dispose();
  }finally{await f.close();}
});
test('a stopped run records the stop, not the host shutdown it triggers',async()=>{
  const f=fixture();try{
    f.block();const worker=await f.executor.factory(f.job),running=worker.run(f.store.requirements(f.job.id),f.job.revision);void running.catch(()=>{});
    await started(f);while(!f.sends.length)await new Promise(resolve=>setImmediate(resolve));
    await worker.abort();await assert.rejects(running,/已停止/);
    const run=f.store.db.prepare('SELECT status,error FROM claude_runs').get();
    assert.equal(run.status,'interrupted');assert.match(run.error,/被新版本取代或取消/);assert.doesNotMatch(run.error,/ended_without_result|interrupted$/);
    await worker.dispose();
  }finally{await f.close();}
});
test('a new task keeps a placeholder session until the CLI writes its first input, so a failed start is not resumed',async()=>{
  let fail=true;
  const f=fixture({onStart:async input=>{if(input.mode==='branch'&&fail){fail=false;throw Error('Synthetic native start failure');}}});
  try{
    const first=await f.executor.factory(f.job);
    assert.equal(first.sessionFile,'claude-native://pending/'+f.job.id);
    await assert.rejects(first.run(f.store.requirements(f.job.id),f.job.revision),/Synthetic native start failure/);await first.dispose();
    assert.equal(f.store.get(f.job.id).session_file,'claude-native://pending/'+f.job.id);
    assert.equal(f.executor.sessionRef(f.store.get(f.job.id)),undefined);
    const retry=await f.executor.factory(f.store.get(f.job.id));
    assert.equal(await retry.run(f.store.requirements(f.job.id),f.job.revision),'BUSINESS_RESULT');
    assert.equal(f.starts.filter(start=>start.mode==='branch').at(-1).resume,undefined,'the retry starts a fresh native session');
    assert.match(f.store.get(f.job.id).session_file,/^claude-native:\/\/[0-9a-f-]{36}$/);
    await retry.dispose();
  }finally{await f.close();}
});
test('keeping only the native plan completes the task as planned without implementing it',async()=>{
  const f=fixture({interactions:{request:async request=>({decision:'stop'})}});
  try{
    f.block();const worker=await f.executor.factory(f.job),running=worker.run(f.store.requirements(f.job.id),f.job.revision);
    await started(f);while(!f.sends.length)await new Promise(resolve=>setImmediate(resolve));
    f.interact({requestId:'plan-1',toolName:'ExitPlanMode',input:{plan:'Synthetic plan to keep'},details:{}});
    while(!f.interactionResponses.length)await new Promise(resolve=>setImmediate(resolve));
    assert.equal(f.interactionResponses[0].result.behavior,'deny');
    f.emit({ended:true});
    const text=await running;assert.match(text,/计划阶段结果；未进行实施/);assert.match(text,/Synthetic plan to keep/);
    assert.equal(f.store.db.prepare('SELECT status FROM claude_runs').get().status,'planned');await worker.dispose();
  }finally{await f.close();}
});
test('native subagents get branch rules and cannot act after the business turn ends',async()=>{
  const state={businessActive:true},guard=branchToolGuard('branch',['bernard_mem_memory'],state);
  assert.deepEqual(await guard({tool_name:'Read',agent_id:'child',tool_input:{file_path:'x'}}),{});
  state.businessActive=false;
  assert.equal((await guard({tool_name:'Read',agent_id:'child',tool_input:{file_path:'y'}})).hookSpecificOutput.permissionDecision,'deny');
  assert.equal((await guard({tool_name:'mcp__bernard_branch__bernard_mem_memory',tool_input:{op:'topics'}})).hookSpecificOutput.permissionDecision,'deny');
});
test('a failed run carries a redacted stderr tail from the native host',async()=>{
  let stderr;
  const f=fixture({clientHooks:hooks=>{stderr=hooks.onStderr;}});
  try{
    f.block();const worker=await f.executor.factory(f.job),running=worker.run(f.store.requirements(f.job.id),f.job.revision);void running.catch(()=>{});
    await started(f);
    stderr('Synthetic CLI warning\nANTHROPIC_API_KEY=outside-secret leaked\n');
    f.fail();
    await assert.rejects(running,error=>/Synthetic CLI warning/.test(error.message)&&!error.message.includes('outside-secret')&&error.message.includes('[已省略]'));
    await worker.dispose();
  }finally{await f.close();}
});
test('cancellation during native startup never sends a business prompt',async()=>{
  let release,entered;const started=new Promise(resolve=>entered=resolve),gate=new Promise(resolve=>release=resolve);
  const f=fixture({beforeStart:async()=>{entered();await gate;},stallInterrupt:true});
  try{
    const worker=await f.executor.factory(f.job),running=worker.run(f.store.requirements(f.job.id),f.job.revision);void running.catch(()=>{});
    await started;await worker.abort();await assert.rejects(running);release();
    assert.equal(f.starts.length,0);assert.ok(f.clients.every(client=>client.closed));await worker.dispose();
  }finally{await f.close();}
});

test('explicit review cancellation closes every owned resource even with stalled startup or interrupt',{timeout:5000},async()=>{
  for(const stage of ['fork','check','start','send','result'])for(const action of ['signal','abort','dispose','close']){
    let entered,clients=0;const ready=new Promise(resolve=>entered=resolve),stall=()=>{entered();return new Promise(()=>{});};
    const f=fixture({stallInterrupt:true,holdReview:stage==='result',
      onFork:stage==='fork'?stall:undefined,
      onClientStart:()=>{if(++clients===2&&stage==='check')return stall();},
      onStart:input=>{if(input.mode==='review'&&stage==='start')return stall();},
      onSend:(_input,params)=>{if(params.mode!=='review')return;if(stage==='send')return stall();if(stage==='result')entered();},
    });let worker;
    try{
      worker=await f.executor.factory(f.job);assert.equal(await worker.run(f.store.requirements(f.job.id),f.job.revision),'BUSINESS_RESULT');
      const original=f.store.db.prepare('SELECT * FROM claude_runs').get(),final=join(original.output_dir,'final.txt'),signal=new AbortController();
      const reviewing=worker.review(signal.signal),rejected=assert.rejects(reviewing,/已停止|aborted/i);
      await ready;await new Promise(resolve=>setImmediate(resolve));
      if(action==='signal')signal.abort();else if(action==='abort')await worker.abort();else if(action==='dispose')await worker.dispose();else await f.executor.close();
      await rejected;
      const saved=f.store.db.prepare('SELECT * FROM claude_runs').get();
      for(const key of ['status','ended','error','session_id','run_id'])assert.equal(saved[key],original[key],stage+'/'+action+'/'+key);
      assert.equal(readFileSync(final,'utf8'),'BUSINESS_RESULT');assert.equal(JSON.parse(saved.source_context).review.state,'aborted');
      assert.ok(f.clients.every(client=>client.closed),stage+'/'+action);assert.deepEqual(f.resources,{toolsClosed:1,bridgeClosed:1});
      assert.equal(f.starts.filter(input=>input.mode==='review').length,stage==='fork'||stage==='check'?0:1);
    }finally{await worker?.dispose();await f.close();}
  }
});

test('dispose before upstream acceptance skips review and review failures never alter business completion',async()=>{
  for(const reviewTerminal of [undefined,{subtype:'error_during_execution',is_error:true,errors:['Synthetic review failure']},{subtype:'success',is_error:true,result:'Synthetic review API failure'}]){
    const f=fixture({reviewTerminal});let worker;
    try{
      worker=await f.executor.factory(f.job);const running=worker.run(f.store.requirements(f.job.id),f.job.revision);
      assert.equal(await running,'BUSINESS_RESULT');const original=f.store.db.prepare('SELECT * FROM claude_runs').get(),final=join(original.output_dir,'final.txt');
      if(reviewTerminal){
        await assert.rejects(worker.review(new AbortController().signal),/Synthetic review/);
        assert.equal(f.executor.nativeStatus(f.job).review.state,'failed');
      }else{
        await worker.dispose();await assert.rejects(worker.review(new AbortController().signal),/requires_completed_business/);
        assert.equal(f.starts.length,1);assert.equal(f.operations.some(item=>item.op==='fork'),false);
      }
      const saved=f.store.db.prepare('SELECT * FROM claude_runs').get();
      for(const key of ['status','ended','error','session_id','run_id'])assert.equal(saved[key],original[key]);
      assert.equal(await running,'BUSINESS_RESULT');assert.equal(readFileSync(final,'utf8'),'BUSINESS_RESULT');
      assert.ok(f.clients.every(client=>client.closed));assert.deepEqual(f.resources,{toolsClosed:1,bridgeClosed:1});
    }finally{await worker?.dispose();await f.close();}
  }
});

test('superseded completed worker cannot fork a review or overwrite the replacement snapshot',async()=>{
  const f=fixture();let worker,next;
  try{
    worker=await f.executor.factory(f.job);await worker.run(f.store.requirements(f.job.id),f.job.revision);
    const original=f.store.db.prepare('SELECT output_dir FROM claude_runs').get();
    next=await f.executor.factory(f.store.get(f.job.id));const replacement=f.store.db.prepare('SELECT * FROM claude_runs').get();
    await assert.rejects(worker.review(new AbortController().signal),/claude_run_superseded/);
    assert.equal(f.operations.some(item=>item.op==='fork'),false);assert.deepEqual(f.store.db.prepare('SELECT * FROM claude_runs').get(),replacement);
    assert.equal(readFileSync(join(original.output_dir,'final.txt'),'utf8'),'BUSINESS_RESULT');
  }finally{await worker?.dispose();await next?.dispose();await f.close();}
});

function coldExecutor(f){
  return createClaudeCodeExecutor({store:f.store,config:{cwd:f.root,stateRoot:join(f.root,'.bernard/agent/pi')},state:join(f.root,'.bernard/agent'),
    clientFactory:()=>{throw Error('terminal notification must not create a native client');}});
}
test('terminal provenance excludes source text and rejects changed session, revision and run bindings',async()=>{
  const f=fixture();try{
    f.store.db.prepare('UPDATE task_origins SET origin=? WHERE task_id=?').run(JSON.stringify({...f.origin,confirmation:'SYNTHETIC_PRIVATE_SOURCE_TEXT',executor:'claude-code'}),f.job.id);
    const worker=await f.executor.factory(f.job);await worker.run(f.store.requirements(f.job.id),f.job.revision);await worker.dispose();
    const cold=coldExecutor(f),run=f.store.db.prepare('SELECT * FROM claude_runs').get();
    assert.deepEqual(cold.messageContext(f.store.get(f.job.id)),{origin:f.origin});
    assert.equal(run.source_context.includes('SYNTHETIC_PRIVATE_SOURCE_TEXT'),false);assert.equal(run.source_context.includes('executor'),false);
    f.store.setSession(f.job.id,'claude-native://'+randomUUID());assert.equal(cold.messageContext(f.store.get(f.job.id)).origin.channel,'');
    f.store.setSession(f.job.id,worker.sessionFile);f.store.db.prepare('UPDATE claude_runs SET run_id=?').run(randomUUID());
    assert.equal(cold.messageContext(f.store.get(f.job.id)).origin.channel,'');
    f.store.db.prepare('UPDATE claude_runs SET run_id=?').run(run.run_id);
    f.store.dispatch([{op:'update',task_id:f.job.id,instruction:'Synthetic new requirement'}]);
    assert.equal(cold.messageContext(f.job).origin.channel,'');assert.equal(cold.messageContext(f.store.get(f.job.id)).origin.channel,'');
  }finally{await f.close();}
});
test('factory validation failure preserves the fresh admitted source before native startup',async()=>{
  const f=fixture();try{
    await f.executor.close();await assert.rejects(f.executor.factory(f.job),/claude_executor_unavailable/);
    assert.deepEqual(coldExecutor(f).messageContext(f.store.get(f.job.id)),{origin:f.origin});
  }finally{await f.close();}
});
test('recovery interrupts unstarted and running source snapshots without granting a cold route',async()=>{
  for(const status of ['starting','running']){
    const f=fixture();try{
      const worker=await f.executor.factory(f.job);f.store.setSession(f.job.id,worker.sessionFile);
      f.store.db.prepare('UPDATE claude_runs SET status=?').run(status);await worker.dispose();
      const cold=coldExecutor(f);assert.equal(cold.messageContext(f.store.get(f.job.id)).origin.channel,'');cold.recover();
      assert.equal(f.store.db.prepare('SELECT status FROM claude_runs').get().status,'interrupted');
      assert.equal(cold.messageContext(f.store.get(f.job.id)).origin.channel,'');
    }finally{await f.close();}
  }
});
test('same-version native restart cannot reuse an old admission to clear unknown provenance',async()=>{
  const f=fixture();try{
    const worker=await f.executor.factory(f.job);await worker.run(f.store.requirements(f.job.id),f.job.revision);await worker.dispose();
    const current=f.store.get(f.job.id),origin={...f.origin,channel:'synthetic:new-admission'};
    f.store.db.prepare('INSERT INTO receipts VALUES(?,?)').run('route:old-admission',JSON.stringify([current]));
    f.store.db.prepare('INSERT INTO task_sources VALUES(?,?,?)').run(current.id,'old-admission',JSON.stringify(origin));
    const next=await f.executor.factory(current);
    assert.equal(f.executor.messageContext(current).origin.channel,'');await next.dispose();
    assert.equal(coldExecutor(f).messageContext(current).origin.channel,'');
  }finally{await f.close();}
});
test('a new revision uses its matching admission receipt and isolates conflicting admitted origins',async()=>{
  for(const conflicting of [false,true]){
    const f=fixture();try{
      const worker=await f.executor.factory(f.job);await worker.run(f.store.requirements(f.job.id),f.job.revision);await worker.dispose();
      const current=f.store.dispatch([{op:'update',task_id:f.job.id,instruction:'Synthetic new authorized requirement'}])[0],origin={...f.origin,channel:'synthetic:new-version'};
      f.store.db.prepare('INSERT INTO receipts VALUES(?,?)').run('route:new-version',JSON.stringify([current]));
      f.store.db.prepare('INSERT INTO task_sources VALUES(?,?,?)').run(current.id,'new-version',JSON.stringify(origin));
      if(conflicting){
        f.store.db.prepare('INSERT INTO receipts VALUES(?,?)').run('route:conflicting-version',JSON.stringify([current]));
        f.store.db.prepare('INSERT INTO task_sources VALUES(?,?,?)').run(current.id,'conflicting-version',JSON.stringify(f.origin));
      }
      const next=await f.executor.factory(current);
      assert.equal(f.executor.messageContext(current).origin.channel,conflicting?'':origin.channel);await next.dispose();
    }finally{await f.close();}
  }
});
test('an uncertain internal send persists unknown before the native attempt and never falls back after cleanup',async()=>{
  const f=fixture({failFollowupSend:true});try{
    f.block();const worker=await f.executor.factory(f.job),running=worker.run(f.store.requirements(f.job.id),f.job.revision);void running.catch(()=>{});
    await started(f);
    const messages=new TeamMessages(f.store.db),message=messages.accept({producer_key:randomUUID(),sender_kind:'main',origin:{...f.origin,channel:'synthetic:newer'},kind:'message',background:'Synthetic authorized scope',message:'Synthetic input'});
    messages.acceptPlan(message,{deliveries:[{target_kind:'task',target_id:f.job.id,target_revision:f.job.revision,executor:'claude-code',target_session:worker.sessionFile,background:'Synthetic scope',message:'Synthetic input'}],task_actions:[]},'synthetic',{});
    const delivery=f.store.db.prepare('SELECT * FROM team_deliveries WHERE message_id=?').get(message);
    assert.equal(await f.executor.acceptDelivery(delivery,()=>{},()=>true),'session_evidence_unavailable');
    assert.equal(f.executor.messageContext(f.store.get(f.job.id)).origin.channel,'');
    assert.equal(JSON.parse(f.store.db.prepare('SELECT source_context FROM claude_runs').get().source_context).context.origin.channel,'');
    f.fail();await assert.rejects(running,/Synthetic native failure/);await worker.dispose();
    assert.equal(coldExecutor(f).messageContext(f.store.get(f.job.id)).origin.channel,'');
  }finally{await f.close();}
});
test('a live session change cannot rebind an old run snapshot or let that run settle a replacement',async()=>{
  const f=fixture();try{
    f.block();const worker=await f.executor.factory(f.job),running=worker.run(f.store.requirements(f.job.id),f.job.revision);
    await started(f);
    const original=f.store.get(f.job.id),replacementRef='claude-native://'+randomUUID();f.store.setSession(f.job.id,replacementRef);
    assert.equal(f.executor.messageContext(f.store.get(f.job.id)).origin.channel,'');
    f.release();await running;await worker.dispose();assert.equal(coldExecutor(f).messageContext(f.store.get(f.job.id)).origin.channel,'');
    f.store.setSession(f.job.id,original.session_file);
    f.block();const old=await f.executor.factory(f.store.get(f.job.id)),oldRun=old.run(f.store.requirements(f.job.id),f.job.revision);void oldRun.catch(()=>{});
    while(f.starts.length<2)await new Promise(resolve=>setImmediate(resolve));
    const next=await f.executor.factory(f.store.get(f.job.id)),runId=f.store.db.prepare('SELECT run_id FROM claude_runs').get().run_id;
    f.release();await assert.rejects(oldRun,/claude_run_superseded/);await old.dispose();
    const saved=f.store.db.prepare('SELECT run_id,status FROM claude_runs').get();assert.equal(saved.run_id,runId);assert.equal(saved.status,'starting');
    assert.equal(f.executor.messageContext(f.store.get(f.job.id)).origin.channel,'');await next.dispose();
  }finally{await f.close();}
});


test('startup terminal frames before and after ACK in one chunk settle without sending input',async()=>{
  for(const terminal of [{failure:'Synthetic startup failure'},{ended:true}]){
    for(const order of ['before-ack','after-ack','check','ack-rejection','no-ack','check-no-ack']){
      const sends=[];
      const f=fixture({clientFactory:options=>{
        const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.exitCode=null;
        child.kill=()=>{if(child.exitCode===null){child.exitCode=0;child.emit('exit',0,null);}};
        child.stdin=new Writable({write(chunk,_encoding,done){
          const {id,op}=JSON.parse(chunk.toString());
          const ack=order==='ack-rejection'&&op==='start'?{id,error:'Synthetic ACK rejection'}:{id,value:op==='check'?{ready:true}:{started:true}};
          const terminalOp=order.startsWith('check')?'check':'start';
          if(op==='send')sends.push(op);
          const frames=op===terminalOp?(order.endsWith('no-ack')?[terminal,{ended:true}]:order==='before-ack'?[terminal,ack,{ended:true}]:[ack,terminal,{failure:'LATE_DUPLICATE'}]):[ack];
          queueMicrotask(()=>child.stdout.write(frames.map(frame=>JSON.stringify(frame)).join('\n')+'\n'));done();
        }});
        return new ClaudeClient({...options,spawnProcess:()=>child,timeoutMs:5000});
      }});let worker,timer;
      try{
        worker=await f.executor.factory(f.job);
        const running=worker.run(f.store.requirements(f.job.id),f.job.revision);
        await assert.rejects(Promise.race([running,new Promise((_,reject)=>timer=setTimeout(()=>reject(Error('TEST_STARTUP_HUNG')),500))]),
          terminal.failure?/Synthetic startup failure/:/claude_query_ended_without_result/);
        assert.equal(sends.length,0,order);
        const row=f.store.db.prepare('SELECT status,error FROM claude_runs WHERE task_id=?').get(f.job.id);
        assert.equal(row.status,'failed');assert.doesNotMatch(row.error,/LATE_DUPLICATE/);
      }finally{clearTimeout(timer);await worker?.dispose();await f.close();}
    }
  }
});

test('terminal result wins over late duplicate failure and ended events',async()=>{
  const f=fixture();let worker;
  try{
    f.block();worker=await f.executor.factory(f.job);const running=worker.run(f.store.requirements(f.job.id),f.job.revision);
    while(!f.sends.length)await new Promise(resolve=>setImmediate(resolve));
    f.release();f.emit({failure:'LATE_FAILURE'});f.emit({ended:true});
    assert.equal(await running,'BUSINESS_RESULT');
    assert.equal(f.store.db.prepare('SELECT status FROM claude_runs WHERE task_id=?').get(f.job.id).status,'completed');
  }finally{await worker?.dispose();await f.close();}
});

test('synthetic review dual failure child', {skip:process.env.BERNARD_SYNTHETIC_REVIEW_CHILD!=='1'},async()=>{
  for(const scenario of ['request-dual','check-dual','failure-only','ended','request-no-ack','check-no-ack']){
    let clients=0;
    const f=fixture({
      onClientStart(emit){if(++clients===2&&scenario.startsWith('check-')){emit({failure:'Synthetic review check failure'});if(scenario==='check-no-ack')return new Promise(()=>{});throw Error('Synthetic review check rejection');}},
      onStart(input,emit){if(input.mode!=='review'||scenario.startsWith('check-'))return;
        emit(scenario==='ended'?{ended:true}:{failure:'Synthetic review startup failure'});
        emit({failure:'LATE_REVIEW_DUPLICATE'});
        if(scenario==='request-dual')throw Error('Synthetic review ACK rejection');
        if(scenario==='request-no-ack')return new Promise(()=>{});
      },
    });let worker;
    try{
      worker=await f.executor.factory(f.job);
      assert.equal(await worker.run(f.store.requirements(f.job.id),f.job.revision),'BUSINESS_RESULT');
      assert.equal(f.starts.length,1);
      await assert.rejects(worker.review(new AbortController().signal),scenario==='ended'?/claude_review_ended/:/Synthetic review (startup|check) failure/);
      const review=f.executor.nativeStatus(f.job).review;
      assert.equal(review.state,'failed');assert.match(review.last_error,scenario==='ended'?/claude_review_ended/:/Synthetic review (startup|check) failure/);
      assert.equal(f.sends.filter(input=>input.mode==='review').length,0);
      assert.equal(f.store.db.prepare('SELECT status FROM claude_runs WHERE task_id=?').get(f.job.id).status,'completed');
    }finally{await worker?.dispose();await f.close();}
  }
  console.log('BUSINESS_RESULT_PRESERVED');
});

test('review startup dual failure preserves business result and exits without unhandled rejection',()=>{
  const {NODE_TEST_CONTEXT,...environment}=process.env;
  const child=spawnSync(process.execPath,['--unhandled-rejections=strict','--experimental-strip-types','--test','--test-name-pattern=^synthetic review dual failure child$',fileURLToPath(import.meta.url)],
    {env:{...environment,BERNARD_SYNTHETIC_REVIEW_CHILD:'1'},encoding:'utf8',timeout:5000});
  assert.ifError(child.error);assert.match(child.stdout,/BUSINESS_RESULT_PRESERVED/,child.stderr+'\n'+child.stdout);
  assert.equal(child.status,0,child.stderr+'\n'+child.stdout);assert.equal(child.signal,null);
});
