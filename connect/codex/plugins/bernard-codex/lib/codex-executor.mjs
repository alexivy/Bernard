import {mkdirSync,readFileSync,writeFileSync,appendFileSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {CodexAppServer} from './app-server.mjs';
import {CodexSession,codexSessionRef,parseSessionRef} from './codex-session.mjs';
import {nativeModelSettings,nativeCodexConfigArgs} from './native-model.mjs';
import {nativeEnvironment,assertNativeProfile} from '../../../../../core/agent/runtime/native-environment.mjs';
import {resolveBranchBridgeMcpServers,codexNativeMcpNames,codexBridgeMcpConfig} from '../../../../../core/agent/runtime/native-branch-mcp.mjs';
import {createBranchTools} from './branch-tools.mjs';
import {nativeBranchCapabilities} from './native-capabilities.mjs';
import {validateCodexNativeOptions,validateCodexTaskNativeOptions,resolveNativeOptions,codexThreadOptions,codexTurnOptions,taskNativeOptionsDescription} from './native-options.mjs';
import {answerNativeRequest} from './native-interactions.mjs';
import {NativeThreadBindings,nativeMessageContext} from './native-thread-bindings.mjs';
import {branchHookArgs,hookSessionState,ensureBranchHookTrust} from './branch-hooks.mjs';
import {createToolBridge} from './tool-bridge.mjs';
import {sanitize} from './context.mjs';
import {instanceContext} from '../../../../../core/agent/src/instance-context.ts';
import {TeamMessages} from '../../../../../core/agent/runtime/team-messages.ts';
import {deliveryText} from '../../../../../core/agent/runtime/team-receiver.ts';
import {pendingBranchDeliveries,bindBranchDeliveries,resumeWaitingReply} from '../../../../../core/agent/runtime/branch-delivery.ts';
import {readNativeExecutorOptions,readTaskNativeExecutorOptions,bindNativeExecutorOptions,getBoundNativeExecutorOptions} from '../../../../../core/agent/runtime/native-execution-options.mjs';
import {buildLocalBranchContext} from '../../../../../core/agent/runtime/branch-runtime-context.mjs';

const id='codex-cli';
const textInput=text=>({type:'text',text});
const attempt=d=>{try{const value=JSON.parse(d.inflight_run_id);return typeof value?.input==='string'?value:undefined;}catch{return undefined;}};
const inputId=d=>attempt(d)?.input||'bernard-delivery:'+d.delivery_id;
const safeError=error=>sanitize(error?.message||'Codex执行失败',1800).text;
const waiting=message=>Object.assign(Error(message),{code:'WAITING_FOR_USER'});
// Native startup/fork can be pending before there is a turn to interrupt.
// Cancellation must release our lifecycle even if that operation never settles.
async function cancellable(operation,signal){
  signal.throwIfAborted();let cancel;
  try{
    const aborted=new Promise((_,reject)=>{cancel=()=>reject(signal.reason);signal.addEventListener('abort',cancel,{once:true});});
    return await Promise.race([aborted,Promise.resolve().then(()=>{signal.throwIfAborted();return operation();})]);
  }finally{signal.removeEventListener('abort',cancel);}
}
export function nativeConfigArgs(config){
  const toml=value=>value===null?'""':Array.isArray(value)?'['+value.map(toml).join(',')+']':typeof value==='object'?'{'+Object.entries(value).map(([key,item])=>JSON.stringify(key)+'='+toml(item)).join(',')+'}':JSON.stringify(value);
  return Object.entries(config).flatMap(([key,value])=>['-c',key.replace(/\.((?:"(?:[^"\\]|\\.)*"))(?=\.|$)/g,(_match,json)=>'.'+JSON.parse(json))+'='+toml(value)]);
}

/** Native Codex transport plugged into the broker's shared lifecycle and queue. */
export function createCodexExecutor({store,config,state=join(config.stateRoot,'..'),reportHost,
  command='codex',spawnProcess,capabilityLoader,interactions,
  toolsFactory=createBranchTools,appServerFactory=options=>new CodexAppServer(options),
  sessionFactory=client=>new CodexSession(client),memoryRoot=process.env.BERNARD_MEM_MEMORY_ROOT||join(config.cwd,'Bernard'),
  rulesRoot=process.env.BERNARD_RULES_ROOT,
  environment=process.env}={}){
  const live=new Map(),proofs=new Map(),contexts=new Map();let closing=false;
  const nativeSettings=async(cwd,signal)=>{
    if(!signal)return nativeModelSettings({root:config.cwd,cwd,environment,command,spawnProcess,appServerFactory});
    let client;const disconnect=()=>{void client?.close().catch(()=>{});};
    signal.addEventListener('abort',disconnect,{once:true});
    try{return await cancellable(()=>nativeModelSettings({root:config.cwd,cwd,environment,command,spawnProcess,
      appServerFactory:options=>client=appServerFactory(options),signal}),signal);}
    finally{signal.removeEventListener('abort',disconnect);if(signal.aborted)await client?.close();}
  };
  const stamp=file=>{try{const s=statSync(file);return [s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs].join(':');}catch{return 'unavailable';}};
  store.db.exec(`CREATE TABLE IF NOT EXISTS codex_runs(task_id TEXT,revision INTEGER,thread_id TEXT,output_dir TEXT,
    status TEXT,started INTEGER,ended INTEGER,error TEXT,PRIMARY KEY(task_id,revision));`);
  const ack=(d,receipt)=>{
    if(receipt.executor!==id||receipt.session_file!==d.target_session||receipt.session_id!==parseSessionRef(d.target_session)||!receipt.entry_id)
      throw Error('codex_receipt_binding_invalid');
    new TeamMessages(store.db).ack(Number(d.delivery_id),receipt);
  };
  async function refreshContext(entry){
    const input=entry.latestInput;if(!input)return;
    const deliveries=store.db.prepare("SELECT * FROM team_deliveries WHERE target_id=? AND target_revision=? AND target_session=? AND status!='delivered'").all(entry.job.id,entry.job.revision,entry.sessionRef).filter(d=>inputId(d)===input.id);
    const found=await entry.native.lookupReceipts({threadId:entry.threadId,sessionRef:entry.sessionRef,deliveries:[
      {id:'latest',clientId:input.id,text:input.text},...deliveries.map(d=>({id:Number(d.delivery_id),clientId:input.id,text:deliveryText(d)})),
    ],signal:entry.abort.signal});
    const receipt=found.get('latest');if(!receipt||entry.latestInput!==input)return;
    for(const delivery of deliveries){const accepted=found.get(Number(delivery.delivery_id));if(accepted)ack(delivery,accepted);}
    entry.latestUser=receipt.entry_id;entry.sourceUnknown=false;
    const metadata=await entry.client.request('thread/read',{threadId:entry.threadId});
    if(entry.latestInput!==input)return;
    if(metadata?.thread?.path)proofs.set(entry.sessionRef,metadata.thread.path);
    const path=proofs.get(entry.sessionRef),value={revision:entry.job.revision,sessionRef:entry.sessionRef,user:entry.latestUser,path,version:path?stamp(path):undefined,
      ...(input.context?{context:nativeMessageContext(input.context)}:{})};
    contexts.set(entry.job.id,value);writeFileSync(join(entry.output,'context.json'),JSON.stringify(value),{mode:0o600});
  }
  async function inspectGroup(sessionRef,deliveries){
    const threadId=parseSessionRef(sessionRef),entry=[...live.values()].find(value=>value.sessionRef===sessionRef);
    let client,session;
    try{
      if(entry?.client?.connected){client=entry.client;session=entry.native;}
      else{client=appServerFactory({command,args:nativeCodexConfigArgs(),cwd:config.cwd,env:nativeEnvironment(config.cwd,'codex',environment),spawnProcess});await client.start();session=sessionFactory(client);}
      const metadata=await client.request('thread/read',{threadId});
      if(metadata?.thread?.path)proofs.set(sessionRef,metadata.thread.path);
      return await session.lookupReceipts({threadId,sessionRef,deliveries:deliveries.map(d=>({id:Number(d.delivery_id),clientId:inputId(d),text:deliveryText(d)}))});
    }finally{if(client&&client!==entry?.client){session?.dispose();await client.close();}}
  }
  const adapter={
    validateNativeOptions:validateCodexNativeOptions,
    validateTaskNativeOptions:validateCodexTaskNativeOptions,
    resolveNativeOptions,
    taskNativeOptionsDescription,
    async prepare(){await nativeSettings(config.cwd);},
    validate(job){
      if(closing)throw Error('codex_executor_unavailable');
      assertNativeProfile(config.cwd,'codex');
      if(job?.session_file&&job.session_file!==`codex-native://pending/${job.id}`)parseSessionRef(job.session_file);
    },
    sessionRef:job=>job.session_file===`codex-native://pending/${job.id}`?undefined:job.session_file||undefined,
    beginBatch(deliveries){return {deliveries,groups:new Map()};},
    async inspectDelivery(d,batch){
      if(!d.target_session)return;
      parseSessionRef(d.target_session);
      batch||=adapter.beginBatch([d]);
      if(!batch.groups.has(d.target_session))batch.groups.set(d.target_session,inspectGroup(d.target_session,batch.deliveries.filter(item=>item.target_session===d.target_session)));
      return (await batch.groups.get(d.target_session)).get(Number(d.delivery_id));
    },
    deliveryState(d){const entry=live.get(d.target_id),path=proofs.get(d.target_session);return [entry?.runId,entry?.phase,entry?.sessionRef,entry?.epoch,entry?.abort.signal.aborted,path?stamp(path):null];},
    ackDelivery:ack,
    messageContext(job){
      const entry=live.get(job.id),current=store.get(job.id);
      if(current?.revision!==job.revision)return {origin:{role:'front',channel:'',project:''}};
      const sessionRef=entry?.sessionRef||job.session_file;
      let rows;
      if(entry?.sourceUnknown)return {origin:{role:'front',channel:'',project:''}};
      if(entry?.latestInput?.context)return nativeMessageContext(entry.latestInput.context);
      if(entry&&!entry.latestUser)return;
      if(entry?.latestUser)rows=store.db.prepare("SELECT DISTINCT message_id FROM team_deliveries WHERE target_id=? AND target_revision=? AND target_session=? AND status='delivered' AND json_extract(receipt,'$.entry_id')=?").all(job.id,job.revision,sessionRef,entry.latestUser);
      else{
        let saved=contexts.get(job.id);
        if(!saved){try{const run=store.db.prepare('SELECT output_dir FROM codex_runs WHERE task_id=? AND revision=?').get(job.id,job.revision);if(run)saved=JSON.parse(readFileSync(join(run.output_dir,'context.json'),'utf8'));}catch{}}
        if(!saved)return;
        if(saved.unknown||saved.revision!==job.revision||saved.sessionRef!==sessionRef||!saved.path||stamp(saved.path)!==saved.version)return {origin:{role:'front',channel:'',project:''}};
        if(saved.context)return nativeMessageContext(saved.context);
        rows=store.db.prepare("SELECT DISTINCT message_id FROM team_deliveries WHERE target_id=? AND target_revision=? AND target_session=? AND status='delivered' AND json_extract(receipt,'$.entry_id')=?").all(job.id,job.revision,sessionRef,saved.user);
      }
      if(!rows.length)return;
      const origins=rows.map(row=>JSON.parse(String(store.db.prepare('SELECT origin FROM team_messages WHERE message_id=?').get(row.message_id)?.origin||'{}')));
      const same=new Set(origins.map(origin=>JSON.stringify([origin.role,origin.project,origin.channel]))).size===1;
      return {related:rows.map(row=>String(row.message_id)),origin:same?origins[0]:{role:'front',channel:'',project:''}};
    },
    async acceptDelivery(d,kick,canResume,evidence){
      const receipt=evidence?.file===d.target_session?evidence.receipt:await adapter.inspectDelivery(d);
      if(receipt){ack(d,receipt);return 'delivered';}
      const job=store.get(d.target_id);if(!job||job.status==='cancelled'||job.revision!==d.target_revision)return 'obsolete';
      if(d.executor&&d.executor!==id)return 'unsupported';
      if(d.target_session&&job.session_file!==d.target_session)throw Error('team_bound_session_changed');
      const entry=live.get(job.id);
      if(job.status==='running'){
        if(!entry||entry.question||entry.abort.signal.aborted)return 'waiting_executor';
        if(entry.phase!=='business')return entry.phase==='starting'?'waiting_executor':'requires_task_action';
        if(d.inflight_run_id||entry.sending.has(Number(d.delivery_id)))return 'inflight';
        const expectedTurnId=entry.native.activeTurnId(entry.threadId);if(!expectedTurnId)return 'requires_task_action';
        const clientId='bernard-delivery:'+d.delivery_id;
        bindBranchDeliveries(store,[d],id,entry.sessionRef,JSON.stringify({run:entry.runId,input:clientId}));
        entry.sending.add(Number(d.delivery_id));entry.epoch++;
        const previousSource={input:entry.latestInput,user:entry.latestUser,unknown:entry.sourceUnknown};
        entry.latestInput={id:clientId,text:deliveryText(d)};entry.latestUser=undefined;entry.sourceUnknown=true;
        try{await entry.native.steer({threadId:entry.threadId,expectedTurnId,input:[textInput(deliveryText(d))],clientUserMessageId:clientId});}
        catch(error){
          if(error.effect==='none'){
            store.db.prepare('UPDATE team_deliveries SET inflight_run_id=NULL WHERE delivery_id=?').run(d.delivery_id);entry.sending.delete(Number(d.delivery_id));
            entry.latestInput=previousSource.input;entry.latestUser=previousSource.user;entry.sourceUnknown=previousSource.unknown;
            return /no active turn|expected active turn|NO_ACTIVE_TURN/.test(error.message+' '+error.code)?'requires_task_action':'waiting_executor';
          }
          // The call may have reached native Codex. Keep its durable attempt and
          // let receipt inspection settle the uncertainty instead of resending.
          const unknown={revision:job.revision,sessionRef:entry.sessionRef,unknown:true};contexts.set(job.id,unknown);
          writeFileSync(join(entry.output,'context.json'),JSON.stringify(unknown),{mode:0o600});
          return 'session_evidence_unavailable';
        }
        return 'inflight';
      }
      if(d.inflight_run_id)return 'session_evidence_unavailable';
      return resumeWaitingReply(store,d,kick,canResume,!!entry);
    },
    async factory(job){
      if(closing)throw Error('Codex执行器正在关闭。');
      assertNativeProfile(config.cwd,'codex');
      if(job.session_file===`codex-native://pending/${job.id}`)job={...job,session_file:null};
      if(job.session_file)parseSessionRef(job.session_file);
      const selected=getBoundNativeExecutorOptions(store,job,id);
      const nativeOptions=selected==null?resolveNativeOptions(readNativeExecutorOptions(config.cwd,id),readTaskNativeExecutorOptions(store,job)):validateCodexNativeOptions(selected);
      if(selected===undefined||selected===null)bindNativeExecutorOptions(store,job,id,nativeOptions);
      mkdirSync(job.cwd,{recursive:true,mode:0o700});
      const output=join(state,'codex-runs',job.id,'v'+job.revision);mkdirSync(output,{recursive:true,mode:0o700});
      const entry={job,output,runId:randomUUID(),phase:'starting',epoch:0,sending:new Set(),abort:new AbortController(),sessionRef:job.session_file||'codex-native://pending/'+job.id};
      live.set(job.id,entry);
      let pending,pendingReview,disposal,cleanupPromise,businessCompleted=false;
      let capabilities,tools,bridge,descriptor,hookDescriptor,turnNative,diagnostic='';
      const businessAbort=new AbortController();
      const modes=new Map(),pendingFileChanges=new Map(),sourceWrites=new Set(),metadata=value=>appendFileSync(join(output,'events.jsonl'),JSON.stringify({time:Date.now(),...value})+'\n',{mode:0o600});
      const stop=async()=>{entry.abort.abort();await Promise.allSettled([pending,pendingReview]);await cleanup();};
      const worker={get sessionFile(){return entry.sessionRef;},appliedRevision:job.session_file?job.applied_revision:0,
        async run(events,revision){
          if(revision!==job.revision)throw Error('codex_revision_mismatch');
          if(disposal||pending)throw Error('codex_run_already_started_or_disposed');
          pending=run(events);return pending;
        },
        async review(signal){
          if(pendingReview)return pendingReview;
          if(!businessCompleted)throw Error('codex_business_not_completed');
          pendingReview=review(signal);return pendingReview;
        },
        abort:stop,dispose(){return disposal??=stop().finally(()=>{if(live.get(job.id)===entry)live.delete(job.id);});},
      };
      entry.stop=stop;
      const childSource=async input=>{
        if(!input)return {origin:{}};
        if(input.context)return nativeMessageContext(input.context);
        const found=await entry.native.lookupReceipts({threadId:entry.threadId,sessionRef:entry.sessionRef,
          deliveries:[{id:'source',clientId:input.id,text:input.text}],signal:entry.abort.signal});
        if(!found.has('source'))return {origin:{}};
        const rows=store.db.prepare('SELECT * FROM team_deliveries WHERE target_id=? AND target_revision=? AND target_session=?').all(job.id,job.revision,entry.sessionRef).filter(delivery=>inputId(delivery)===input.id);
        for(const delivery of rows)if(delivery.status!=='delivered')ack(delivery,found.get('source'));
        const origins=rows.length?rows.map(row=>JSON.parse(String(store.db.prepare('SELECT origin FROM team_messages WHERE message_id=?').get(row.message_id)?.origin||'{}'))):
          [JSON.parse(String(store.db.prepare('SELECT origin FROM task_origins WHERE task_id=?').get(job.id)?.origin||'{}'))];
        const same=new Set(origins.map(origin=>JSON.stringify([origin.role,origin.project,origin.channel]))).size===1;
        return nativeMessageContext({related:rows.map(row=>String(row.message_id)),origin:same?origins[0]:{}});
      };
      const childrenFile=join(output,'native-children.json');
      let savedChildren;try{savedChildren=JSON.parse(readFileSync(childrenFile,'utf8'));}catch{}
      const bindings=new NativeThreadBindings({readThread:async threadId=>(await entry.client.request('thread/read',{threadId})).thread,
        onChild:parent=>parent===entry.threadId?childSource(entry.latestInput):bindings.resolve(parent).then(value=>value?.context??{origin:{}}),
        onChange:()=>{
          if(!descriptor||!hookDescriptor)return;
          hookDescriptor.nativeThreads=[...bindings.knownIds];writeFileSync(descriptor,JSON.stringify(hookDescriptor),{mode:0o600});
          if(entry.threadId)writeFileSync(childrenFile,JSON.stringify(bindings.snapshot(entry.threadId)),{mode:0o600});
        }});
      const recordSource=value=>{
        const pending=Promise.resolve().then(()=>tools.recordSource(value)).catch(()=>{try{metadata({type:'source_reference_failed'});}catch{}});
        sourceWrites.add(pending);void pending.finally(()=>sourceWrites.delete(pending)).catch(()=>{});
      };
      const disconnectOnAbort=()=>{businessAbort.abort();void entry.client?.close().catch(()=>{});};
      entry.abort.signal.addEventListener('abort',disconnectOnAbort,{once:true});
      function cleanup(){
        return cleanupPromise??=(async()=>{
          businessAbort.abort();
          if(hookDescriptor){hookDescriptor.businessActive=false;try{writeFileSync(descriptor,JSON.stringify(hookDescriptor),{mode:0o600});}catch{}}
          entry.abort.signal.removeEventListener('abort',disconnectOnAbort);
          for(const [resource,close] of [
            ['session',()=>entry.native?.dispose()],['app_server',()=>entry.client?.close()],
            ['tool_bridge',()=>bridge?.close()],
            ['sources',()=>Promise.allSettled([...sourceWrites])],
            ['capabilities',()=>capabilities?.close?.()],['memory_tools',()=>tools?.close()],
          ])try{await close();}catch{try{metadata({type:'cleanup_failed',resource});}catch{}}
        })();
      }
      async function run(events){
        try{
          entry.abort.signal.throwIfAborted();
          const native=await nativeSettings(job.cwd,entry.abort.signal);
          const childEnvironment=native.environment;
          const bridgedMcp=capabilityLoader?{config:{},scopes:{}}:codexBridgeMcpConfig(resolveBranchBridgeMcpServers(config.cwd,{
            environment:childEnvironment,cwd:job.cwd,excludeNames:codexNativeMcpNames(native.integrationScopes),
          }));
          capabilities=capabilityLoader?await capabilityLoader(config.cwd,job.cwd,{environment:childEnvironment,signal:entry.abort.signal,
            scopeLoader:async()=>native.integrationScopes}):nativeBranchCapabilities({...native.integrationScopes,...bridgedMcp.scopes});
          entry.abort.signal.throwIfAborted();
          const onQuestion=message=>{entry.question=message;setTimeout(()=>void entry.native?.interrupt({threadId:entry.threadId}).catch(()=>{}),0);};
          tools=toolsFactory({bernardRoot:environment.BERNARD_SOURCE_ROOT?join(environment.BERNARD_SOURCE_ROOT,'core/agent'):undefined,memoryRoot,rulesRoot,
            toolsRoot:rulesRoot?join(memoryRoot,'tools'):undefined,cwd:job.cwd,
            report:async(report,ctx)=>{await refreshContext(entry);const context=ctx.threadId===entry.threadId?adapter.messageContext(job):(await bindings.resolve(ctx.threadId))?.context??{origin:{}};
              ctx.signal?.throwIfAborted();
              return reportHost.report(job,entry.sessionRef,ctx.threadId+':'+ctx.turnId+':'+ctx.callId,report,onQuestion,context);},
            status:()=>({role:'worker',executor:id,session_ref:entry.sessionRef,review:entry.review||{state:'idle'}})});
          let instance='';if(environment.BERNARD_RUN_ROOT)instance=instanceContext(config.cwd,'worker');
          const branchRuntimeCtx=buildLocalBranchContext({
            root:config.cwd,executor:id,taskId:job.id,revision:job.revision,cwd:job.cwd,
            nativeOptions,runtimeSnapshot:job.runtime_snapshot,isolatedHome:childEnvironment.CODEX_HOME,env:childEnvironment,
          });
          descriptor=join(output,'hook.json');
          hookDescriptor={state:output,instructions:[tools.instructions,instance,branchRuntimeCtx].filter(Boolean).join('\n\n'),review:tools.reviewPrompt,mode:'branch',nativeSubagents:true,businessActive:true,nativeThreads:[]};
          writeFileSync(descriptor,JSON.stringify(hookDescriptor),{mode:0o600});
          const env={...childEnvironment,BERNARD_CODEX_ACCESS:'read-only',BERNARD_MAIN_HISTORY_TOKEN:'',BERNARD_MAIN_INGRESS_TOKEN:'',BERNARD_CODEX_BRANCH_HOOK:descriptor};
          const externalTools=typeof capabilities.definitions==='function'?capabilities.definitions('branch'):(capabilities.definitions||[]);
          const executeTool=async(params,signal=entry.abort.signal)=>{
              const mode=(await bindings.resolve(params.threadId))?.mode;if(!mode)return {success:false,contentItems:[{type:'inputText',text:'原生线程未绑定到本次Bernard执行。'}]};
              if(mode==='branch'&&entry.phase!=='business')return {success:false,contentItems:[{type:'inputText',text:'业务轮次已经结束或暂停。'}]};
              if(mode==='review'&&(entry.phase!=='review'||params.threadId!==entry.reviewThread))return {success:false,contentItems:[{type:'inputText',text:'内部复盘已经结束或停止。'}]};
              signal=AbortSignal.any([signal,entry.abort.signal,...(mode==='branch'?[businessAbort.signal]:[])]);
              signal.throwIfAborted();
              const ctx={mode,threadId:params.threadId,turnId:params.turnId,callId:params.callId,signal};
              if(externalTools.some(tool=>tool.name===params.tool)){
                if(mode==='review')return {success:false,contentItems:[{type:'inputText',text:'内部复盘不调用业务MCP。'}]};
                return capabilities.execute(params,ctx);
              }
              return tools.execute(params,ctx);
          };
          const internalNames=new Set([...tools.definitions('branch').map(tool=>tool.name),'bernard_skill_read','bernard_mcp_resources','bernard_mcp_resource_templates','bernard_mcp_read_resource']);
          bridge=await createToolBridge({cwd:job.cwd,environment:env,
            approvedTools:[...tools.definitions('branch'),...externalTools].filter(tool=>internalNames.has(tool.name)).map(tool=>tool.name),
            definitions:()=>[...tools.definitions(entry.phase==='review'?'review':'branch'),...(entry.phase==='review'?[]:externalTools)],
            execute:async(params,signal)=>{
              const context=await bindings.mcpContext(params);
              return executeTool({...params,threadId:context.threadId,turnId:context.turnId,callId:context.callId},AbortSignal.any([signal,entry.abort.signal]));
            }});
          const nativeConfig={...capabilities.config,...bridgedMcp.config,...bridge.config};
          const secretValues=Object.values(bridge.config).flatMap(server=>Object.entries(server.env||{}).filter(([key])=>/TOKEN|KEY|SECRET/.test(key)).map(([,value])=>value));
          entry.client=appServerFactory({command,args:[...nativeConfigArgs(nativeConfig),...branchHookArgs(),...nativeCodexConfigArgs()],cwd:job.cwd,env,spawnProcess,
            onStderr:chunk=>{for(const value of secretValues)chunk=chunk.replaceAll(value,'[已省略]');if(diagnostic.length<3000)diagnostic+=sanitize(chunk,3000-diagnostic.length).text;},
            onTool:(params,signal)=>executeTool(params,signal),
            onRequest:async(method,params,signal,request)=>{
              const binding=await bindings.resolve(params?.threadId);
              return answerNativeRequest({method,params,requestId:request?.id,
                signal:AbortSignal.any([signal,entry.abort.signal,businessAbort.signal]),interactions,job,sessionRef:entry.sessionRef,
                threadId:binding?.threadId,active:binding?.mode==='branch'&&entry.phase==='business'&&
                  (params?.turnId==null||bindings.turns.get(params.threadId)===params.turnId),
                item:pendingFileChanges.get(params?.threadId+':'+params?.itemId),messageContext:binding?.context});
            },
            onEvent:event=>{
              const p=event.params||{};
              bindings.observe(event);
              if(p.item?.type==='fileChange'){
                if(event.method==='item/completed')pendingFileChanges.delete(p.threadId+':'+p.item.id);
                else pendingFileChanges.set(p.threadId+':'+p.item.id,p.item);
              }
              if(p.threadId===entry.threadId)entry.epoch++;
              if(event.method==='item/completed'&&(modes.get(p.threadId)==='branch'||bindings.threads.get(p.threadId)?.mode==='branch')){
                const item=p.item||{};
                if(item.type==='userMessage')recordSource({threadId:p.threadId,turnId:p.turnId,itemId:item.id,role:'context',text:(item.content||[]).map(part=>part.text||'').join('\n'),valid:true});
                else if(['commandExecution','mcpToolCall','dynamicToolCall','fileChange'].includes(item.type))
                  recordSource({threadId:p.threadId,turnId:p.turnId,itemId:item.id,role:'toolResult',text:JSON.stringify(item),
                    valid:!['failed','declined'].includes(item.status)&&(item.exitCode===undefined||item.exitCode===0)&&!item.error&&!item.result?.isError,
                    toolName:item.tool||item.type,toolCallId:item.id});
              }
              if(event.method==='item/completed'&&(modes.has(p.threadId)||bindings.threads.has(p.threadId))){
                try{if(JSON.parse(readFileSync(hookSessionState(output,p.threadId),'utf8')).aborted){
                  if(modes.get(p.threadId)==='review'){entry.reviewGuardFailure='复盘重复工具调用触发循环保护。';void entry.native.interrupt({threadId:p.threadId}).catch(()=>{});}
                  else if(!businessCompleted){entry.guardFailure='重复工具调用触发循环保护。';entry.abort.abort();}
                }}catch{}
              }
              if(['turn/completed','thread/tokenUsage/updated','item/completed'].includes(event.method))metadata({type:event.method,item_type:p.item?.type,status:p.turn?.status,usage:p.tokenUsage});
            }});
          entry.native=sessionFactory(entry.client);await cancellable(()=>entry.client.start(),entry.abort.signal);
          await ensureBranchHookTrust(entry.client,{cwd:config.cwd,environment:env,signal:entry.abort.signal});
          entry.abort.signal.throwIfAborted();
          const frozen=job.runtime_snapshot,nativeReasoning=frozen?.resolved_native_reasoning;
          const reasoningEffort=nativeReasoning&&typeof nativeReasoning==='object'?nativeReasoning.reasoningEffort:undefined;
          const threadParams={cwd:job.cwd,...codexThreadOptions(nativeOptions),config:nativeConfig};
          const frozenConfig=reasoningEffort?{...nativeConfig,model_reasoning_effort:reasoningEffort}:nativeConfig;
          const frozenParams=frozen?{model:frozen.resolved_model,modelProvider:native.provider,config:frozenConfig}:{};
          let resumed=!!job.session_file,response;
          if(job.session_file){
            response=await entry.native.resumeThread({...threadParams,threadId:parseSessionRef(job.session_file)});
            if(frozen&&(response.model!==frozen.resolved_model||(reasoningEffort&&response.reasoningEffort&&response.reasoningEffort!==reasoningEffort))){
              resumed=false;response=await entry.native.startThread({...threadParams,...frozenParams});
            }
          }else response=await entry.native.startThread({...threadParams,...frozenParams});
          if(frozen&&response.model!==frozen.resolved_model)throw Error('codex_runtime_binding_mismatch');
          if(frozen&&reasoningEffort&&response.reasoningEffort!==reasoningEffort){
            const warning=`[bernard-codex] reasoning_effort_fallback: requested=${reasoningEffort} effective=${response.reasoningEffort??'default'} model=${response.model} task=${job.id}`;
            try{process.stderr.write(warning+'\n');}catch{}
            metadata({type:'runtime/warning',code:'codex_reasoning_effort_fallback',requested:reasoningEffort,effective:response.reasoningEffort??null,model:response.model});
          }
          entry.threadId=response.thread.id;entry.sessionRef=codexSessionRef(entry.threadId);modes.set(entry.threadId,'branch');store.setSession(job.id,entry.sessionRef);
          bindings.register(entry.threadId,'branch');
          await tools.recordPrompt?.({threadId:entry.threadId,event:resumed?'native_resume':'native_start'});
          if(resumed)await bindings.restore(entry.threadId,savedChildren);
          store.db.prepare('INSERT OR REPLACE INTO codex_runs VALUES(?,?,?,?,?,?,NULL,NULL)').run(job.id,job.revision,entry.threadId,output,'running',Date.now());
          const candidates=pendingBranchDeliveries(store,job,id,entry.sessionRef);
          const attempted=candidates.filter(delivery=>delivery.inflight_run_id);
          if(attempted.length){
            const received=await inspectGroup(entry.sessionRef,attempted);
            for(const delivery of attempted){if(received.has(Number(delivery.delivery_id)))ack(delivery,received.get(Number(delivery.delivery_id)));
              else store.db.prepare("UPDATE team_deliveries SET status='blocked',blocked_reason='session_evidence_unavailable',error='原生输入已尝试，接收状态待核对。' WHERE delivery_id=? AND status!='delivered'").run(delivery.delivery_id);}
          }
          const deliveries=candidates.filter(delivery=>!delivery.inflight_run_id);
          const firstId='bernard-run:'+entry.runId;
          bindBranchDeliveries(store,deliveries,id,entry.sessionRef,JSON.stringify({run:entry.runId,input:firstId}));
          const prompt=`[Bernard独立执行分支；任务 ${job.id}；版本 ${job.revision}]\n事项：${job.title}\n工作目录：${job.cwd}\n`+
            tools.instructions+'\n'+instance+'\n'+(capabilities.instructions||'')+'\n'+events.map(event=>`要求v${event.revision}（${event.action}）：${event.text}`).join('\n\n')+
            deliveries.map(delivery=>'\n\n'+deliveryText(delivery)).join('')+
            '\n正常最终答复交付业务结果。续办先核对已有成果，已成功的步骤不重复执行。需要补充时用bernard_branch_status提问并等待。所有外发由唯一main决定，不递归派单。';
          entry.phase='business';
          entry.latestInput={id:firstId,text:prompt};
          turnNative={model:frozen?.resolved_model||response.model||native.model,reasoningEffort:reasoningEffort??response.reasoningEffort??native.reasoningEffort};
          let result=await entry.native.runTurn({threadId:entry.threadId,input:[textInput(prompt),...(capabilities.skillInputs||[])],
            ...codexTurnOptions(nativeOptions,turnNative),clientUserMessageId:firstId,signal:entry.abort.signal});
          while(result.status==='completed'&&result.plan){
            if(!interactions?.request)throw Error('native_plan_confirmation_unavailable');
            entry.phase='awaiting_plan';
            hookDescriptor.businessActive=false;writeFileSync(descriptor,JSON.stringify(hookDescriptor),{mode:0o600});
            await Promise.allSettled(bindings.childTurns(entry.threadId).map(([threadId,turnId])=>entry.native.interrupt({threadId,turnId})));
            const planContext=await childSource(entry.latestInput);
            const answer=await interactions.request(job,{executor:id,sessionRef:entry.sessionRef,kind:'plan',
              nativeRequestId:result.turnId+':'+result.plan.itemId,summary:result.plan.text,
              choices:[{id:'implement',label:'确认实施此计划'},{id:'stop',label:'仅保留计划，不实施'}],
              payload:{threadId:entry.threadId,turnId:result.turnId,itemId:result.plan.itemId},signal:entry.abort.signal,messageContext:planContext});
            if(answer.decision==='stop'){result={...result,planOnly:true,text:'计划阶段结果；未进行实施。\n\n'+result.plan.text};break;}
            if(answer.decision!=='implement')throw Error('native_plan_answer_invalid');
            entry.phase='business';
            hookDescriptor.businessActive=true;writeFileSync(descriptor,JSON.stringify(hookDescriptor),{mode:0o600});
            const message='用户已明确确认实施上一轮原生计划。'+(answer.text?'\n用户补充：'+answer.text:'');
            const clientId='bernard-plan-confirm:'+randomUUID();entry.latestInput={id:clientId,text:message,context:planContext};
            result=await entry.native.runTurn({threadId:entry.threadId,input:[textInput(message)],clientUserMessageId:clientId,
              ...codexTurnOptions({collaborationMode:'default'},turnNative),signal:entry.abort.signal});
          }
          entry.phase='settling';businessAbort.abort();
          hookDescriptor.businessActive=false;writeFileSync(descriptor,JSON.stringify(hookDescriptor),{mode:0o600});
          await Promise.allSettled(bindings.childTurns(entry.threadId).map(([threadId,turnId])=>entry.native.interrupt({threadId,turnId})));
          await refreshContext(entry);
          const originalInput=await entry.native.lookupReceipts({threadId:entry.threadId,sessionRef:entry.sessionRef,deliveries:[{id:'original',clientId:firstId,text:prompt}]});
          const originalReceipt=originalInput.get('original');
          if(originalReceipt)recordSource({threadId:entry.threadId,turnId:originalReceipt.native_turn_id||result.turnId,itemId:originalReceipt.entry_id,role:'context',text:prompt,valid:true});
          const receipts=await inspectGroup(entry.sessionRef,store.db.prepare("SELECT * FROM team_deliveries WHERE target_id=? AND target_revision=? AND target_session=? AND status!='delivered'").all(job.id,job.revision,entry.sessionRef));
          for(const d of store.db.prepare("SELECT * FROM team_deliveries WHERE target_id=? AND target_revision=? AND target_session=? AND status!='delivered'").all(job.id,job.revision,entry.sessionRef))if(receipts.has(Number(d.delivery_id)))ack(d,receipts.get(Number(d.delivery_id)));
          if(entry.question)throw waiting(entry.question);
          if(entry.guardFailure)throw Error(entry.guardFailure);
          entry.abort.signal.throwIfAborted();
          if(result.status!=='completed')throw Error('Codex原生轮次未正常完成：'+sanitize(result.error?.message||result.status,1000).text);
          const text=result.text.trim();if(!text)throw Error('Codex最终答复为空。');
          // Persist only the native business answer. Review is a separate,
          // controller-authorized phase after durable superior acceptance.
          await Promise.allSettled([...sourceWrites]);
          entry.abort.signal.throwIfAborted();
          writeFileSync(join(output,'final.txt'),text,{mode:0o600});
          store.db.prepare("UPDATE codex_runs SET status=?,ended=? WHERE task_id=? AND revision=?").run(result.planOnly?'planned':'completed',Date.now(),job.id,job.revision);
          businessCompleted=true;entry.phase='completed';entry.review={state:'idle'};return text;
        }catch(error){
          entry.phase=entry.question?'waiting_reply':entry.abort.signal.aborted?'interrupted':'failed';
          store.db.prepare('UPDATE codex_runs SET status=?,ended=?,error=? WHERE task_id=? AND revision=?').run(entry.phase,Date.now(),safeError(error),job.id,job.revision);
          if(entry.question)throw waiting(entry.question);throw Error(safeError(error)+(diagnostic?'\n'+diagnostic.slice(-1600):''));
        }finally{if(!businessCompleted)await cleanup();}
      }
      async function review(signal){
        const cancel=()=>entry.abort.abort(signal.reason);
        signal.addEventListener('abort',cancel,{once:true});
        if(signal.aborted)cancel();
        let reviewThread;
        try{
          entry.abort.signal.throwIfAborted();
          if(live.get(job.id)!==entry||store.get(job.id)?.revision!==job.revision||store.get(job.id)?.session_file!==entry.sessionRef)throw Error('codex_review_superseded');
          entry.phase='review';entry.review={state:'running'};
          metadata({type:'memory_review',...entry.review});
          // Fork SessionStart uses native startup/resume semantics. Select its
          // role before the Hook runs; business and child tools stay frozen.
          hookDescriptor.mode='review';writeFileSync(descriptor,JSON.stringify(hookDescriptor),{mode:0o600});
          const fork=await cancellable(()=>entry.native.forkThread({threadId:entry.threadId,sandbox:'read-only',approvalPolicy:'never',
            config:{...(capabilities.reviewConfig||{...capabilities.config,'features.shell_tool':false,'web_search':'disabled'}),...bridge.config}}),entry.abort.signal);
          entry.abort.signal.throwIfAborted();
          if(live.get(job.id)!==entry||store.get(job.id)?.revision!==job.revision||store.get(job.id)?.session_file!==entry.sessionRef)throw Error('codex_review_superseded');
          reviewThread=fork.thread.id;entry.reviewThread=reviewThread;modes.set(reviewThread,'review');
          bindings.register(reviewThread,'review');
          const reviewed=await cancellable(()=>entry.native.runTurn({threadId:reviewThread,input:[textInput(tools.reviewPrompt)],
            ...codexTurnOptions({collaborationMode:'default'},turnNative),signal:entry.abort.signal}),entry.abort.signal);
          entry.abort.signal.throwIfAborted();
          if(reviewed.status!=='completed'||entry.reviewGuardFailure)throw Error(entry.reviewGuardFailure||'内部复盘未正常完成。');
          entry.review={state:'completed'};
          return typeof reviewed.text==='string'?reviewed.text.trim():undefined;
        }catch(error){
          entry.review={state:entry.abort.signal.aborted?'aborted':'failed',last_error:safeError(error)};
          throw Error(entry.review.last_error);
        }finally{
          entry.phase='completed';if(reviewThread)modes.delete(reviewThread);
          try{metadata({type:'memory_review',...entry.review});}catch{}
          try{await cancellable(()=>tools.metric?.({kind:'memory_review',session:entry.sessionRef,...entry.review}),entry.abort.signal);}catch{}
          signal.removeEventListener('abort',cancel);
          if(entry.abort.signal.aborted)await cleanup();
        }
      }
      return worker;
    },
    async recover(){store.db.prepare("UPDATE codex_runs SET status='interrupted',ended=? WHERE status='running'").run(Date.now());},
    async close(){closing=true;await Promise.allSettled([...live.values()].map(entry=>entry.stop()));},
  };
  return adapter;
}
