import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {ClaudeClient} from './claude-client.mjs';
import {nativeEnvironment} from '../../../core/agent/runtime/native-environment.mjs';
import {resolveBranchBridgeMcpServers,claudeNativeMcpNames} from '../../../core/agent/runtime/native-branch-mcp.mjs';
import {createBranchTools} from '../../codex/plugins/bernard-codex/lib/branch-tools.mjs';
import {createToolBridge} from '../../codex/plugins/bernard-codex/lib/tool-bridge.mjs';
import {sanitize} from '../../codex/plugins/bernard-codex/lib/context.mjs';
import {TeamMessages} from '../../../core/agent/runtime/team-messages.ts';
import {deliveryText} from '../../../core/agent/runtime/team-receiver.ts';
import {pendingBranchDeliveries,bindBranchDeliveries,resumeWaitingReply} from '../../../core/agent/runtime/branch-delivery.ts';
import {sameWorkOrigin} from '../../../core/agent/runtime/work-orders.ts';
import {instanceContext} from '../../../core/agent/src/instance-context.ts';
import {readNativeExecutorOptions,readTaskNativeExecutorOptions,bindNativeExecutorOptions,getBoundNativeExecutorOptions,getPriorBoundNativeOptionKeys} from '../../../core/agent/runtime/native-execution-options.mjs';
import {nativeInteraction} from './native-interaction.mjs';
import {injectedUserMessage} from './sdk-host.mjs';
import {permissionModes,validateClaudeNativeOptions,validateClaudeTaskNativeOptions,taskNativeOptionsDescription,resolveNativeOptions,validateNativeOptionTransition} from './native-options.mjs';

const id='claude-code',prefix='claude-native://';
// Like Codex, a new task has no resumable native session until the CLI has
// written its first input; until then the task only holds this placeholder.
const pendingRef=taskId=>prefix+'pending/'+taskId;
const isPending=(job,value=job?.session_file)=>!!job&&value===pendingRef(job.id);
export function parseClaudeSession(value){const token=String(value||'').slice(prefix.length);if(!String(value).startsWith(prefix)||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(token))throw Error('claude_session_ref_invalid');return token;}
const attempt=d=>{try{return JSON.parse(d.inflight_run_id)||{};}catch{return {};}};
const safeError=error=>sanitize(String(error?.message||error||'Claude Code执行失败'),1800).text;
// A success-subtype result can still carry an API failure in result, not errors.
export function nativeResultError(event,label='Claude Code原生轮次失败'){
  const errors=Array.isArray(event.errors)?event.errors.filter(value=>typeof value==='string'&&value.trim()).slice(0,6):[];
  const detail=errors.length?errors.join('; '):typeof event.result==='string'&&event.result.trim()?event.result:'原生结果未提供错误详情。';
  const status=Number.isInteger(event.api_error_status)&&event.api_error_status>=100&&event.api_error_status<=599?`, HTTP ${event.api_error_status}`:'';
  const category=typeof event.error==='string'&&event.error.trim()?`, error=${event.error.slice(0,80)}`:'';
  const message=`${label}（subtype=${String(event.subtype||'unknown').slice(0,80)}, is_error=${!!event.is_error}${status}${category}）：${detail}`;
  const redacted=message.replace(/https?:\/\/[^\s<>"']+/gi,value=>{
    try{const url=new URL(value);url.username='';url.password='';if(url.search)url.search='[redacted]';url.hash='';return url.href;}catch{return '[URL已省略]';}
  });
  return safeError(redacted);
}
const unknownOrigin={role:'front',channel:'',project:''};
const waiting=message=>Object.assign(Error(message),{code:'WAITING_FOR_USER'});
const stoppedError=()=>Error('Claude Code执行已停止（被新版本取代或取消）；原生会话及已有成果保留。');

/** Native Claude Code configuration belongs to its instance directory. The
 * broker owns lifecycle and routing; this adapter owns Claude's session format. */
export function createClaudeCodeExecutor({store,config,state=join(config.stateRoot,'..'),reportHost,environment=process.env,
  clientFactory=options=>new ClaudeClient(options),toolsFactory=createBranchTools,interactions,
  bridgeFactory=createToolBridge,memoryRoot=environment.BERNARD_MEM_MEMORY_ROOT||join(config.cwd,'Bernard'),rulesRoot=environment.BERNARD_RULES_ROOT}={}){
  const live=new Map();let closing=false;
  const env=()=>nativeEnvironment(config.cwd,'claude',environment);
  store.db.exec(`CREATE TABLE IF NOT EXISTS claude_runs(task_id TEXT,revision INTEGER,session_id TEXT,output_dir TEXT,status TEXT,started INTEGER,ended INTEGER,error TEXT,PRIMARY KEY(task_id,revision));`);
  const columns=new Set(store.db.prepare('PRAGMA table_info(claude_runs)').all().map(row=>row.name));
  for(const name of ['run_id','source_context'])if(!columns.has(name))store.db.exec(`ALTER TABLE claude_runs ADD COLUMN ${name} TEXT`);
  const unknown=()=>({origin:{...unknownOrigin}});
  const sameOrigin=origins=>{
    if(!origins.length||origins.some(origin=>!origin||['role','channel','project'].some(key=>typeof origin[key]!=='string')||!origin.role||!origin.channel))return unknown();
    const origin=Object.fromEntries(Object.entries(origins[0]).filter(([key])=>['role','project','channel','notification_policy','session_id','turn_id'].includes(key)));
    return new Set(origins.map(origin=>JSON.stringify([origin.role,origin.project,origin.channel]))).size===1?{origin}:unknown();
  };
  function revisionContext(job){
    const sources=store.db.prepare('SELECT s.origin,r.response FROM task_sources s JOIN receipts r ON r.id=\'route:\'||s.route_id WHERE s.task_id=?').all(job.id);
    const origins=sources.filter(source=>JSON.parse(source.response).some(value=>value.id===job.id&&value.revision===job.revision)).map(source=>JSON.parse(source.origin));
    return origins.length?sameOrigin(origins):unknown();
  }
  function admittedContext(job,previous){
    // A same-version restart/answer is not another admission. Its earlier
    // receipt cannot clear uncertainty about native inputs from that run.
    if(previous)return unknown();
    // Read the immutable receipt for this version, never the task's oldest route.
    const version=revisionContext(job);if(version.origin.channel)return version;
    // A fresh standalone task has no earlier native input that could override it.
    if(!previous&&job.revision===1&&!job.session_file){
      const source=store.db.prepare('SELECT origin FROM task_origins WHERE task_id=?').get(job.id);
      if(source)return sameOrigin([JSON.parse(source.origin)]);
    }
    return unknown();
  }
  // A placeholder run has no native session yet; record none rather than an
  // id the CLI never wrote.
  const nativeSession=entry=>entry.recorded===false?null:entry.sessionId||null;
  function saveContext(entry){
    const value={version:2,task_id:entry.job.id,revision:entry.job.revision,run_id:entry.runId,
      session_ref:entry.sessionRef||entry.job.session_file||null,
      native_session:nativeSession(entry),input:entry.latestInput||null,user:entry.latestUser||null,
      context:entry.sourceUnknown?unknown():entry.sourceContext,proven_origin:entry.provenContext?.origin||null,phase:entry.phase,...(entry.review?{review:entry.review}:{})};
    store.db.prepare('UPDATE claude_runs SET session_id=?,source_context=? WHERE task_id=? AND revision=? AND run_id=?')
      .run(nativeSession(entry),JSON.stringify(value),entry.job.id,entry.job.revision,entry.runId);
  }
  /** Switch a new task from its placeholder to the real native session once
   * the CLI has written it, and move deliveries bound to the placeholder. */
  function adoptNativeSession(entry){
    if(entry.recorded||live.get(entry.job.id)!==entry)return;
    const placeholder=entry.sessionRef;entry.recorded=true;entry.sessionRef=entry.nativeRef;
    store.db.prepare("UPDATE team_deliveries SET target_session=? WHERE target_kind='task' AND target_id=? AND target_revision=? AND target_session=?")
      .run(entry.sessionRef,entry.job.id,entry.job.revision,placeholder);
    store.setSession(entry.job.id,entry.sessionRef);saveContext(entry);
  }
  function invalidateContext(entry){entry.sourceUnknown=true;entry.sourceContext=unknown();entry.provenContext=undefined;saveContext(entry);}
  const ack=(d,receipt)=>{
    if(receipt.executor!==id||receipt.session_file!==d.target_session||receipt.session_id!==parseClaudeSession(d.target_session)||!receipt.entry_id)throw Error('claude_receipt_binding_invalid');
    new TeamMessages(store.db).ack(Number(d.delivery_id),receipt);
  };
  /** SDK result.user_message_uuids confirms all Bernard-sent inputs consumed by
   * the turn, including queued mid-turn steers folded without a separate user entry. */
  function ackConsumedInputs(entry,uuids){
    const consumed=new Set(uuids.filter(uuid=>typeof uuid==='string'&&entry.sentInputs.has(uuid)));
    if(!consumed.size)return;
    for(const uuid of consumed)entry.consumedInputs.add(uuid);
    if(!entry.recorded)adoptNativeSession(entry);
    const pending=store.db.prepare("SELECT * FROM team_deliveries WHERE target_kind='task' AND target_id=? AND target_revision=? AND target_session=? AND status!='delivered'")
      .all(entry.job.id,entry.job.revision,entry.sessionRef);
    for(const delivery of pending){
      const inputUuid=attempt(delivery).input;
      if(!inputUuid||!consumed.has(inputUuid))continue;
      ack(delivery,{executor:id,session_id:entry.sessionId,session_file:entry.sessionRef,entry_id:inputUuid});
      entry.sending.delete(Number(delivery.delivery_id));
    }
  }
  async function inspect(sessionRef,deliveries,client,cwd,inputs=[]){
    const sessionId=parseClaudeSession(sessionRef),job=deliveries[0]&&store.get(deliveries[0].target_id);
    cwd||=job?.cwd||config.cwd;
    const owned=!client;
    client||=clientFactory({cwd,environment:env()});
    try{
      if(owned)await client.start();
      const result=await client.request('lookup',{sessionId,cwd,inputs,targets:deliveries.map(d=>({id:Number(d.delivery_id),uuid:attempt(d).input,text:deliveryText(d)}))});
      const receipts=new Map(result.found.map(receipt=>[receipt.id,{executor:id,session_id:sessionId,session_file:sessionRef,entry_id:receipt.entry_id}]));
      return {receipts,latestUser:result.latestUser,latestInput:result.latestInput};
    }finally{if(owned)await client.close();}
  }
  /** Like Codex, provenance follows the newest input Bernard sent in this run.
   * Entries the CLI writes itself (task notifications, queued commands, Skill
   * text) are not Bernard inputs and never change the source. */
  async function refresh(entry){
    const input=entry.latestInput;
    const deliveries=store.db.prepare("SELECT * FROM team_deliveries WHERE target_id=? AND target_revision=? AND target_session=? AND status!='delivered'").all(entry.job.id,entry.job.revision,entry.sessionRef);
    // Before the CLI writes the session there is no transcript to read.
    const result=entry.recorded?await inspect(entry.nativeRef,deliveries,entry.client,entry.job.cwd,[...entry.sentInputs]):{receipts:new Map()};
    if(input!==entry.latestInput)return;
    for(const delivery of deliveries){const receipt=result.receipts.get(Number(delivery.delivery_id));if(receipt)ack(delivery,receipt);}
    // Native transcript writes can lag during a tool call, and mid-turn folded
    // steers are confirmed via result.user_message_uuids rather than a user entry.
    const newest=entry.consumedInputs.has(input)?input:result.latestInput||(entry.originalSourceKnown&&input===entry.originalInput?input:undefined);
    entry.latestUser=result.latestUser||newest;
    // A genuine user entry that Bernard did not send (someone else typing into
    // the native session) still makes the source unknown.
    const foreign=result.latestUser&&!entry.sentInputs.has(result.latestUser);
    if(foreign){entry.sourceUnknown=true;entry.sourceContext=unknown();entry.provenContext=undefined;}
    else if(newest&&newest===entry.originalInput&&entry.originalSourceKnown){
      entry.sourceUnknown=false;entry.sourceContext=entry.originalSource;entry.provenContext=entry.originalSource;
    }else if(newest&&newest===input){
      const rows=store.db.prepare("SELECT DISTINCT m.message_id,m.origin FROM team_deliveries d JOIN team_messages m ON m.message_id=d.message_id WHERE d.target_kind='task' AND d.target_id=? AND d.target_revision=? AND d.target_session=? AND d.status='delivered' AND json_extract(d.receipt,'$.entry_id')=?")
        .all(entry.job.id,entry.job.revision,entry.sessionRef,newest);
      entry.sourceContext={...sameOrigin(rows.map(row=>JSON.parse(row.origin))),related:rows.map(row=>String(row.message_id))};
      entry.sourceUnknown=!entry.sourceContext.origin.channel;if(!entry.sourceUnknown)entry.provenContext=entry.sourceContext;
    }else if(entry.provenContext?.origin?.channel){entry.sourceUnknown=false;entry.sourceContext=entry.provenContext;}
    else{entry.sourceUnknown=true;entry.sourceContext=unknown();}
    saveContext(entry);
  }
  async function recoverLegacyContext(job){
    const run=store.db.prepare('SELECT * FROM claude_runs WHERE task_id=? AND revision=?').get(job.id,job.revision);if(!run||!['completed','planned','failed'].includes(run.status)||!run.session_id||!run.source_context)return;
    let saved;try{saved=JSON.parse(run.source_context);}catch{return;}if(saved.version!==1||saved.context?.origin?.channel)return;
    const admitted=revisionContext(job);if(!admitted.origin.channel)return;
    const deliveries=store.db.prepare("SELECT d.*,m.origin FROM team_deliveries d JOIN team_messages m ON m.message_id=d.message_id WHERE d.target_kind='task' AND d.target_id=? AND d.target_revision=? ORDER BY d.delivery_id").all(job.id,job.revision);
    if(deliveries.length>128||deliveries.some(d=>!sameWorkOrigin(admitted.origin,JSON.parse(d.origin))))return;
    const attempts=deliveries.map(d=>attempt(d).input).filter(Boolean),receiptIds=deliveries.map(d=>{try{return JSON.parse(d.receipt)?.entry_id;}catch{return undefined;}}).filter(Boolean),inputs=[...new Set([saved.input,...attempts,...receiptIds].filter(Boolean))];
    const targets=[{id:'initial',text:`[Bernard独立执行分支；任务 ${job.id}；版本 ${job.revision}]`},...deliveries.map(d=>({id:'delivery:'+d.delivery_id,uuid:attempt(d).input,text:deliveryText(d)}))];
    const client=clientFactory({cwd:job.cwd,environment:env()});try{await client.start();const result=await client.request('lookup',{sessionId:run.session_id,cwd:job.cwd,inputs,targets,auditUsers:true});
      const initial=result.found?.find(item=>item.id==='initial')?.entry_id,known=new Set([...inputs,initial,...(result.found||[]).map(item=>item.entry_id)].filter(Boolean));
      if(!initial||!(result.users||[]).every(uuid=>known.has(uuid)))return;
      const related=deliveries.filter(d=>result.found?.some(item=>item.id==='delivery:'+d.delivery_id)).map(d=>String(d.message_id));
      saved={...saved,version:2,context:{origin:admitted.origin,...(related.length?{related}: {})},proven_origin:admitted.origin};
      store.db.prepare('UPDATE claude_runs SET source_context=? WHERE task_id=? AND revision=? AND run_id=? AND source_context=?').run(JSON.stringify(saved),job.id,job.revision,run.run_id,run.source_context);
    }finally{await client.close().catch(()=>{});}
  }
  const adapter={
    prepareMessageContext:async job=>{try{await recoverLegacyContext(job);}catch{ /* Evidence stays unknown. */ }},
    validateNativeOptions:validateClaudeNativeOptions,
    validateTaskNativeOptions:validateClaudeTaskNativeOptions,
    resolveNativeOptions,
    taskNativeOptionsDescription,
    // The probe only proves the host can start; its best-effort cleanup must
    // not turn a successful check into an admission failure.
    async prepare(){if(closing)throw Error('claude_executor_unavailable');const client=clientFactory({cwd:config.cwd,environment:env()});try{await client.start();}finally{await client.close().catch(()=>{});}},
    validate(job){if(closing)throw Error('claude_executor_unavailable');env();if(job?.session_file&&!isPending(job))parseClaudeSession(job.session_file);},
    sessionRef:job=>isPending(job)?undefined:job.session_file||undefined,
    nativeStatus(job){const entry=live.get(job.id);return entry?{...entry.nativeStatus,pending_interactions:entry.interactionAborts.size,...(entry.review?{review:entry.review}:{})}:undefined;},
    async setPermissionMode(job,permissionMode){
      const entry=live.get(job.id);if(!entry||entry.job.revision!==job.revision||entry.phase!=='business')throw Error('claude_live_session_required');
      if(!permissionModes.has(permissionMode))throw Error('claude_permission_mode_invalid');
      if(permissionMode==='bypassPermissions'&&entry.nativeOptions.allowDangerouslySkipPermissions!==true)throw Error('claude_bypass_capability_required');
      const result=await entry.client.request('setPermissionMode',{permissionMode});entry.nativeStatus.permissionMode=permissionMode;return result;
    },
    beginBatch:deliveries=>({deliveries,groups:new Map()}),
    async inspectDelivery(d,batch){
      if(!d.target_session||d.target_session.startsWith(prefix+'pending/'))return;
      batch||=adapter.beginBatch([d]);
      if(!batch.groups.has(d.target_session))batch.groups.set(d.target_session,inspect(d.target_session,batch.deliveries.filter(item=>item.target_session===d.target_session),live.get(d.target_id)?.client));
      return (await batch.groups.get(d.target_session)).receipts.get(Number(d.delivery_id));
    },
    deliveryState(d){const entry=live.get(d.target_id);return [entry?.runId,entry?.phase,entry?.sessionRef,entry?.epoch,entry?.abort.signal.aborted];},
    ackDelivery:ack,
    messageContext(job){
      const current=store.get(job.id),entry=live.get(job.id);
      if(!current||current.revision!==job.revision)return unknown();
      if(entry){if(entry.job.revision!==job.revision||current.session_file!==entry.sessionRef||entry.sourceUnknown)return unknown();return entry.sourceContext;}
      // Terminal provenance describes this frozen outcome. Reading it neither
      // resumes a native client nor guesses a route from a later conversation.
      const run=store.db.prepare('SELECT * FROM claude_runs WHERE task_id=? AND revision=?').get(job.id,job.revision);
      if(!run||!['completed','planned','failed'].includes(run.status))return unknown();
      try{
        const saved=JSON.parse(run.source_context);
        if(![1,2].includes(saved.version)||saved.task_id!==job.id||saved.revision!==job.revision||!run.run_id||saved.run_id!==run.run_id||
          saved.session_ref!==(current.session_file||null)||saved.native_session!==(run.session_id||null)||
          saved.native_session&&saved.session_ref!==prefix+saved.native_session)return unknown();
        const context=saved.version===2&&saved.proven_origin?.channel?{origin:saved.proven_origin,...(Array.isArray(saved.context?.related)?{related:saved.context.related}:{})}:saved.context;
        return context?.origin?.channel?context:unknown();
      }catch{return unknown();}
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
        const input=randomUUID(),previous={input:entry.latestInput,user:entry.latestUser,unknown:entry.sourceUnknown,context:entry.sourceContext,proven:entry.provenContext,original:entry.originalSourceKnown};
        const message=store.db.prepare('SELECT origin FROM team_messages WHERE message_id=?').get(d.message_id),incoming=message?JSON.parse(message.origin):undefined;
        const proven=entry.provenContext?.origin?.channel?entry.provenContext:!entry.sourceUnknown&&entry.sourceContext?.origin?.channel?entry.sourceContext:undefined;
        entry.latestInput=input;entry.originalSourceKnown=false;
        if(proven&&sameWorkOrigin(proven.origin,incoming)){entry.provenContext=proven;entry.sourceContext=proven;entry.sourceUnknown=false;saveContext(entry);}
        else invalidateContext(entry);
        bindBranchDeliveries(store,[d],id,entry.sessionRef,JSON.stringify({run:entry.runId,input}));
        entry.sending.add(Number(d.delivery_id));entry.epoch++;entry.pendingInputs.add(input);entry.sentInputs.add(input);
        try{await entry.client.request('send',{uuid:input,sessionId:entry.sessionId,text:deliveryText(d)});}
        catch(error){
          // The host refused before queueing: nothing reached native Claude, so
          // undo the attempt like Codex does for an effect:'none' steer.
          if(/claude_query_not_started|claude_input_closed/.test(String(error?.message))){
            store.db.prepare('UPDATE team_deliveries SET inflight_run_id=NULL WHERE delivery_id=?').run(d.delivery_id);
            entry.sending.delete(Number(d.delivery_id));entry.pendingInputs.delete(input);entry.sentInputs.delete(input);
            Object.assign(entry,{latestInput:previous.input,latestUser:previous.user,sourceUnknown:previous.unknown,sourceContext:previous.context,provenContext:previous.proven,originalSourceKnown:previous.original});
            saveContext(entry);return 'waiting_executor';
          }
          return 'session_evidence_unavailable';
        }
        return 'inflight';
      }
      if(d.inflight_run_id)return 'session_evidence_unavailable';
      return resumeWaitingReply(store,d,kick,canResume,!!entry);
    },
    async factory(job){
      if(isPending(job))job={...job,session_file:null};
      const previous=store.db.prepare('SELECT 1 FROM claude_runs WHERE task_id=? AND revision=?').get(job.id,job.revision);
      const originalSource=admittedContext(job,previous),output=join(state,'claude-runs',job.id,'v'+job.revision);
      const entry={job,output,originalSource,sourceContext:originalSource,provenContext:originalSource.origin.channel?originalSource:undefined,nativeStatus:{},interactionAborts:new Map(),runId:randomUUID(),phase:'starting',epoch:0,abort:new AbortController(),pendingInputs:new Set(),sentInputs:new Set(),consumedInputs:new Set(),sending:new Set(),sourceUnknown:!originalSource.origin.channel};
      // An unresolved input changes route provenance only when its origin differs;
      // uncertainty about a same-origin effect still forbids replay but not return routing.
      const proven=entry.provenContext?.origin,mismatch=proven&&store.db.prepare(`SELECT 1 FROM team_deliveries d JOIN team_messages m ON m.message_id=d.message_id
       WHERE d.target_kind='task' AND d.target_id=? AND d.target_revision=? AND d.status IN ('pending','inflight','blocked')
       AND (COALESCE(json_extract(m.origin,'$.role'),'')!=? OR COALESCE(json_extract(m.origin,'$.project'),'')!=? OR COALESCE(json_extract(m.origin,'$.channel'),'')!=?) LIMIT 1`)
       .get(job.id,job.revision,proven.role,proven.project,proven.channel);
      if(mismatch){entry.sourceUnknown=true;entry.sourceContext=unknown();entry.provenContext=undefined;}
      store.db.prepare('INSERT OR REPLACE INTO claude_runs(task_id,revision,output_dir,status,started,run_id) VALUES(?,?,?,\'starting\',?,?)').run(job.id,job.revision,output,Date.now(),entry.runId);
      saveContext(entry);
      try{
        adapter.validate(job);mkdirSync(job.cwd,{recursive:true,mode:0o700});mkdirSync(output,{recursive:true,mode:0o700});
        const bound=getBoundNativeExecutorOptions(store,job,id),context={hasSession:!!job.session_file,priorOptionKeys:getPriorBoundNativeOptionKeys(store,job,id)};
        entry.nativeOptions=bound?validateNativeOptionTransition(bound,context):
          bindNativeExecutorOptions(store,job,id,resolveNativeOptions(readNativeExecutorOptions(config.cwd,id),readTaskNativeExecutorOptions(store,job),context));
        entry.sessionId=job.session_file?parseClaudeSession(job.session_file):randomUUID();
        entry.nativeRef=prefix+entry.sessionId;entry.recorded=!!job.session_file;
        entry.sessionRef=entry.recorded?entry.nativeRef:pendingRef(job.id);
      }catch(error){store.db.prepare("UPDATE claude_runs SET status='failed',ended=?,error=? WHERE task_id=? AND revision=? AND run_id=?").run(Date.now(),safeError(error),job.id,job.revision,entry.runId);throw error;}
      live.set(job.id,entry);saveContext(entry);
      let pending,reviewPending,cleanupPending,stopPending,disposePending,tools,bridge,mcpServer,approved,runEnvironment,disposed=false;
      const sourceWrites=new Set();
      const cancelInteractions=()=>{for(const controller of entry.interactionAborts.values())controller.abort();entry.interactionAborts.clear();};
      // Cancellation must release a stalled fork/start/send even if the native
      // host never acknowledges it. Closing the owned clients cleans its children.
      const untilStopped=(operation,signal=entry.abort.signal)=>{
        let cancel;
        const stopped=new Promise((_,reject)=>{cancel=()=>reject(stoppedError());if(signal.aborted)cancel();else signal.addEventListener('abort',cancel,{once:true});});
        return Promise.race([operation,stopped]).finally(()=>signal.removeEventListener('abort',cancel));
      };
      const cleanup=()=>cleanupPending??=Promise.resolve().then(async()=>{
        cancelInteractions();
        await Promise.allSettled([entry.reviewClient?.close(),entry.client?.close(),bridge?.close()]);
        await Promise.allSettled([...sourceWrites]);await Promise.allSettled([tools?.close?.()]);
      });
      const stop=()=>{
        if(stopPending)return stopPending;
        stopPending=Promise.resolve().then(async()=>{
          // Do not wait for interrupt's ACK before close: startup may be stalled.
          for(const client of [entry.reviewClient,entry.client])if(client)void client.request('interrupt').catch(()=>{});
          await cleanup();await Promise.allSettled([pending,reviewPending].filter(Boolean));
        });
        entry.abort.abort();entry.rejectResult?.(stoppedError());cancelInteractions();return stopPending;
      };
      entry.stop=stop;
      const worker={get sessionFile(){return entry.sessionRef;},appliedRevision:job.session_file?job.applied_revision:0,
        run(events,revision){if(revision!==job.revision)throw Error('claude_revision_mismatch');if(pending||disposed)throw Error('claude_run_already_started');pending=run(events);return pending;},
        review(signal){if(reviewPending)return reviewPending;if(!entry.businessCompleted||disposed)return Promise.reject(Error('claude_review_requires_completed_business'));reviewPending=review(signal);return reviewPending;},abort:stop,
        async verifyStopped(){if(!stopPending)return false;await stopPending;return [entry.client,entry.reviewClient].every(client=>!client||client.stopVerified===true);},
        dispose(){if(disposePending)return disposePending;disposed=true;return disposePending=Promise.resolve().then(async()=>{await stop();if(live.get(job.id)===entry)live.delete(job.id);});}};
      async function run(events){
        let businessError,diagnostic='';
        // Keep a bounded, credential-free stderr tail for failures, like Codex.
        const secrets=()=>[...Object.entries(environment||{}),...Object.entries(bridge?.config?.['mcp_servers.bernard_branch']?.env||{})]
          .filter(([key,value])=>/TOKEN|KEY|SECRET/.test(key)&&typeof value==='string'&&value.length>=8).map(([,value])=>value);
        const onStderr=chunk=>{for(const value of secrets())chunk=chunk.split(value).join('[已省略]');if(diagnostic.length<3000)diagnostic+=sanitize(chunk,3000-diagnostic.length).text;};
        const record=value=>{const write=Promise.resolve(tools?.recordSource?.(value)).catch(()=>{});sourceWrites.add(write);void write.finally(()=>sourceWrites.delete(write));};
        try{
          saveContext(entry);
          const environment=runEnvironment=env();
          entry.abort.signal.throwIfAborted();
          const onQuestion=message=>{entry.question=message;setTimeout(()=>void entry.client?.request('interrupt').catch(()=>{}),0);};
          tools=toolsFactory({bernardRoot:environment.BERNARD_SOURCE_ROOT?join(environment.BERNARD_SOURCE_ROOT,'core/agent'):undefined,
            memoryRoot,rulesRoot,toolsRoot:rulesRoot?join(memoryRoot,'tools'):undefined,cwd:job.cwd,executor:id,sessionPrefix:prefix,sourcePrefix:'claude:',
            // A branch question goes to main like any report. The broker pauses
            // the task for the reply; the native turn stops and later resumes.
            report:async(report,context)=>{await untilStopped(refresh(entry));
              if(entry.phase!=='business')throw Error('claude_tool_phase_invalid');
              return reportHost.report(job,entry.sessionRef,context.callId,report,onQuestion,adapter.messageContext(job));},
            status:()=>({role:'worker',executor:id,session_ref:entry.sessionRef,native:adapter.nativeStatus(job),review:entry.review||{state:'idle'}})});
          approved=tools.definitions('branch').map(tool=>tool.name);
          await untilStopped(Promise.resolve(bridgeFactory({cwd:job.cwd,environment,approvedTools:approved,
            definitions:()=>tools.definitions(entry.phase==='review'?'review':'branch'),
            execute:async(params,signal)=>{
              if(!['business','review'].includes(entry.phase))throw Error('claude_tool_phase_invalid');
              // Claude's bridge callId is connection-scoped (peer id + MCP id),
              // not a verified native tool_use_id. Explicit request_id is needed
              // to retry a memory write across a bridge reconnect.
              const context={callId:params.callId,threadId:entry.phase==='review'?entry.reviewSession:entry.sessionId,mode:entry.phase==='review'?'review':'branch',signal:AbortSignal.any([signal,entry.abort.signal,...(entry.reviewSignal?[entry.reviewSignal]:[])]),requestIdentityScope:'transport-connection'};
              return tools.execute(params,context);
            }})).then(value=>{
              bridge=value;
              // A bridge that finishes opening after cancellation still belongs
              // to this worker, even if normal cleanup already ran.
              if(entry.abort.signal.aborted)void value.close().catch(()=>{});
            }));
          entry.abort.signal.throwIfAborted();
          const server=bridge.config['mcp_servers.bernard_branch'];
          mcpServer={command:server.command,args:server.args,env:server.env};
          store.setSession(job.id,entry.sessionRef);
          store.db.prepare("UPDATE claude_runs SET status='running' WHERE task_id=? AND revision=? AND run_id=?").run(job.id,job.revision,entry.runId);saveContext(entry);
          let resolveResult,rejectPromise,resultSettled=false;
          const result=new Promise((resolve,reject)=>{resolveResult=resolve;rejectPromise=reject;});void result.catch(()=>{});
          const settleResult=(error,event)=>{
            if(resultSettled)return;resultSettled=true;entry.phase='settling';
            if(error){businessError=error;rejectPromise(error);}else resolveResult(event);
          };
          const rejectResult=error=>settleResult(error);
          const checkActive=()=>{if(businessError)throw businessError;entry.abort.signal.throwIfAborted();};
          entry.rejectResult=rejectResult;
          entry.client=clientFactory({cwd:job.cwd,environment,onStderr,onEvent:message=>{
            entry.epoch++;
            if(resultSettled||entry.abort.signal.aborted)return;
            if(message.interactionClosed){entry.interactionAborts.get(message.interactionClosed.requestId)?.abort();entry.interactionAborts.delete(message.interactionClosed.requestId);return;}
            if(message.interaction){
              const request=message.interaction,controller=new AbortController();entry.interactionAborts.set(request.requestId,controller);
              const signal=AbortSignal.any([entry.abort.signal,controller.signal]);
              void (async()=>{if(entry.phase==='business')await refresh(entry);return nativeInteraction({interactions,job,sessionRef:entry.sessionRef,request,signal,
                messageContext:adapter.messageContext(job),onPlanStop:text=>{entry.planOnly=text;}});})()
                .catch(error=>request.type==='elicitation'?{action:'cancel'}:{behavior:'deny',message:safeError(error)})
                .then(async result=>{if(!signal.aborted)await entry.client.request('interactionResponse',{requestId:request.requestId,result});})
                .catch(error=>{if(!signal.aborted){rejectResult(Error('claude_interaction_response_failed: '+safeError(error)));void entry.client.request('interrupt').catch(()=>{});}})
                .finally(()=>entry.interactionAborts.delete(request.requestId));return;
            }
            // A stop we requested also ends the host; that is not the run's cause.
            if(entry.planOnly&&(message.failure||message.ended)){settleResult(undefined,{type:'result',subtype:'success',is_error:false,result:entry.planOnly,planOnly:true});return;}
            if(message.failure||message.ended){rejectResult(entry.abort.signal.aborted&&!entry.question?stoppedError():Error(message.failure||'claude_query_ended_without_result'));return;}
            const event=message.event;if(!event)return;
            if(event.session_id&&event.session_id!==entry.sessionId){rejectResult(Error('claude_native_session_mismatch'));return;}
            if(event.type==='system'&&(event.subtype==='init'||event.subtype==='status')){
              for(const key of ['permissionMode','claude_code_version','tools','skills','plugins','mcp_servers'])if(event[key]!==undefined)entry.nativeStatus[key]=event[key];
            }
            // The first replayed input proves the CLI wrote this session to disk.
            if(event.type==='user'&&event.uuid&&!entry.recorded&&entry.sentInputs.has(event.uuid))adoptNativeSession(entry);
            if(event.type==='user'&&event.uuid){
              const content=event.message?.content;
              const textInput=typeof content==='string'||Array.isArray(content)&&content.some(block=>block.type==='text')&&!content.some(block=>block.type==='tool_result');
              // Only a genuine user entry that Bernard did not send can change the
              // source; CLI-written entries (notifications, Skill text) cannot.
              if(!event.parent_tool_use_id&&textInput&&!injectedUserMessage(event)&&!entry.sentInputs.has(event.uuid))invalidateContext(entry);
              if(typeof content==='string')record({sessionId:entry.sessionId,itemId:event.uuid,role:'context',text:content,valid:true});
              else for(const block of content||[])if(block.type==='tool_result')record({sessionId:entry.sessionId,itemId:event.uuid,role:'toolResult',text:JSON.stringify(block),valid:!block.is_error,toolCallId:block.tool_use_id});
              else if(block.type==='text')record({sessionId:entry.sessionId,itemId:event.uuid,role:'context',text:block.text,valid:true});
            }
            if(event.type==='result'&&entry.phase==='business'&&entry.planOnly){settleResult(undefined,{...event,subtype:'success',is_error:false,result:entry.planOnly,planOnly:true});return;}
            if(event.type==='result'&&entry.phase==='business'){
              entry.nativeStatus.last_result={subtype:event.subtype,is_error:!!event.is_error,terminal_reason:event.terminal_reason,
                permission_denials:(event.permission_denials||[]).map(item=>({tool_name:item.tool_name,tool_use_id:item.tool_use_id}))};
              // Only the final input's result settles a streaming task. Queued
              // follow-ups keep their original native UUID and must be consumed.
              if(event.is_error){rejectResult(Error(nativeResultError(event)));return;}
              if(event.deferred_tool_use||['tool_deferred','tool_deferred_unavailable'].includes(event.terminal_reason)){
                rejectResult(Error('claude_native_tool_deferred: 原生Hook延后了工具；这不是业务完成，需在原生会话中处理后续办。'));return;
              }
              const consumedUuids=(event.user_message_uuids||[event.user_message_uuid]).filter(Boolean);
              ackConsumedInputs(entry,consumedUuids);
              for(const uuid of consumedUuids)entry.pendingInputs.delete(uuid);
              if(!entry.pendingInputs.size&&!event.queued_turn_count){settleResult(undefined,event);return;}
              // The SDK can fold queued inputs into one turn and report only some
              // of their UUIDs. With nothing queued, inputs already written to the
              // transcript were consumed; anything still missing keeps us waiting.
              if(!event.queued_turn_count){
                const outstanding=[...entry.pendingInputs];
                void entry.client.request('lookup',{sessionId:entry.sessionId,cwd:job.cwd,recorded:outstanding,targets:[]}).then(found=>{
                  if(resultSettled)return;
                  for(const uuid of found.recorded||[])entry.pendingInputs.delete(uuid);
                  if(!entry.pendingInputs.size)settleResult(undefined,event);
                }).catch(()=>undefined);
              }
            }
          }});
          // A terminal event must also release startup if the ACK never comes.
          // Promise.race observes both rejections, including a later lost ACK.
          await untilStopped(Promise.race([entry.client.start(),result]));
          checkActive();
          const candidates=pendingBranchDeliveries(store,job,id,entry.sessionRef);
          for(const d of candidates.filter(d=>d.inflight_run_id)){
            const receipt=await untilStopped(adapter.inspectDelivery(d));if(receipt)ack(d,receipt);
            else store.db.prepare("UPDATE team_deliveries SET status='blocked',blocked_reason='session_evidence_unavailable',error='原生输入已经尝试，接收证据待核对。' WHERE delivery_id=?").run(d.delivery_id);
          }
          const deliveries=candidates.filter(d=>!d.inflight_run_id),input=randomUUID();
          entry.originalInput=input;entry.originalSourceKnown=candidates.length===0&&!entry.sourceUnknown;
          // Native MCP can elicit during initialization, before the first
          // streamed prompt. The admitted/same-origin route remains proven even
          // when queued input effects still need transcript evidence.
          entry.latestInput=input;entry.sourceUnknown=!entry.provenContext?.origin?.channel;entry.sourceContext=entry.sourceUnknown?unknown():entry.provenContext;saveContext(entry);
          bindBranchDeliveries(store,deliveries,id,entry.sessionRef,JSON.stringify({run:entry.runId,input}));
          const prompt=`[Bernard独立执行分支；任务 ${job.id}；版本 ${job.revision}]\n事项：${job.title}\n工作目录：${job.cwd}\n`+
            events.map(event=>`要求v${event.revision}（${event.action}）：${event.text}`).join('\n\n')+deliveries.map(d=>'\n\n'+deliveryText(d)).join('')+
            '\n正常最终答复交付业务结果。续办先核对已有成果，不重复已成功步骤。';
          const instructions=tools.instructions+'\n'+(environment.BERNARD_RUN_ROOT?instanceContext(config.cwd,'worker'):'')+
            '\n可按需使用原生能力；需要补充信息时用bernard_branch_status提问并等待。Web/IM外发交唯一main，不递归创建Bernard任务。原生权限和计划确认交宿主等待真实用户回复；不要自行批准或替用户作答。';
          checkActive();
          const frozen=job.runtime_snapshot,reasoning=frozen?.resolved_native_reasoning;
          const runtime=frozen?{model:frozen.resolved_model,...(reasoning&&typeof reasoning==='object'?reasoning:{})}:undefined;
          const bridgedServers=resolveBranchBridgeMcpServers(config.cwd,{environment,cwd:job.cwd,excludeNames:claudeNativeMcpNames(config.cwd,job.cwd)});
          const extraMcpServers=Object.fromEntries(bridgedServers.map(item=>[item.name,{command:item.command,args:item.args,env:item.env}]));
          await untilStopped(Promise.race([entry.client.request('start',{cwd:job.cwd,sessionId:entry.sessionId,...(job.session_file?{resume:entry.sessionId}:{}),mode:'branch',mcpServer,...(Object.keys(extraMcpServers).length?{extraMcpServers}:{}),approvedTools:approved,nativeOptions:entry.nativeOptions,instructions,...(runtime?{runtime}:{})}),result]));
          // ACK and a terminal event may be consumed in the same stdout chunk.
          // Never reopen a settled run or send input to an ended native query.
          checkActive();
          entry.phase='business';entry.latestInput=input;entry.pendingInputs.add(input);entry.sentInputs.add(input);
          await untilStopped(tools.recordPrompt?.({sessionId:entry.sessionId,event:job.session_file?'native_resume':'native_start'}));
          checkActive();
          await untilStopped(Promise.race([entry.client.request('send',{uuid:input,sessionId:entry.sessionId,text:prompt}),result]));
          const completed=await untilStopped(result);entry.phase='settling';
          // Stop native subagents from acting after the business turn. If the
          // freeze cannot be acknowledged, close that host rather than retain a
          // potentially active business session while upstream accepts its result.
          try{await untilStopped(entry.client.request('setBusinessActive',{active:false}));}
          catch(error){entry.abort.signal.throwIfAborted();entry.freezeError=safeError(error);await untilStopped(entry.client.close());}
          cancelInteractions();
          // A newer run for this task replaced this one; it must not settle it.
          if(live.get(job.id)!==entry)throw Error('claude_run_superseded: 本次执行已被同一事项的新执行取代，未写入结果。');
          if(entry.freezeError)invalidateContext(entry);else await untilStopped(refresh(entry));
          if(entry.question)throw waiting(entry.question);
          entry.abort.signal.throwIfAborted();
          // An unknown source degrades routing of the result; it is not a failure.
          if(completed.is_error||completed.subtype!=='success')throw Error(nativeResultError(completed));
          if(live.get(job.id)!==entry||store.get(job.id)?.revision!==job.revision)throw Error('claude_run_superseded: 本次执行已被同一事项的新执行取代，未写入结果。');
          const text=completed.planOnly?'计划阶段结果；未进行实施。\n\n'+completed.result:typeof completed.result==='string'?completed.result.trim():'';if(!text)throw Error('Claude Code最终答复为空。');
          writeFileSync(join(output,'final.txt'),text,{mode:0o600});
          store.db.prepare("UPDATE claude_runs SET status=?,ended=? WHERE task_id=? AND revision=? AND run_id=?").run(completed.planOnly?'planned':'completed',Date.now(),job.id,job.revision,entry.runId);
          entry.businessCompleted=true;entry.phase='completed';saveContext(entry);return text;
        }catch(error){entry.phase=entry.question?'waiting_reply':entry.abort.signal.aborted?'interrupted':'failed';
          error=entry.phase==='interrupted'?stoppedError():businessError||error;
          saveContext(entry);
          store.db.prepare('UPDATE claude_runs SET status=?,ended=?,error=? WHERE task_id=? AND revision=? AND run_id=?').run(entry.phase,Date.now(),safeError(error),job.id,job.revision,entry.runId);
          if(entry.question)throw waiting(entry.question);
          throw Error(safeError(error)+(entry.phase==='failed'&&diagnostic?'\n'+diagnostic.slice(-1600):''));
        }finally{
          cancelInteractions();
          // A completed business session is retained for the controller's
          // post-handoff stage. Failures still release their resources here.
          if(!entry.businessCompleted)await cleanup();
        }
      }
      async function review(signal){
        signal=entry.reviewSignal=AbortSignal.any([entry.abort.signal,signal]);
        const cancelled=()=>void stop().catch(()=>{});
        signal.addEventListener('abort',cancelled,{once:true});
        let reviewError;
        entry.review={state:'running',started:Date.now()};entry.phase='review_starting';
        try{
          saveContext(entry);signal.throwIfAborted();
          const current=store.get(job.id);
          if(live.get(job.id)!==entry||current?.revision!==job.revision||current.session_file!==entry.sessionRef)throw Error('claude_run_superseded: 本次复盘已被同一事项的新执行取代。');
          if(entry.freezeError)throw Error('claude_business_freeze_failed: '+entry.freezeError);
          const fork=await untilStopped(entry.client.request('fork',{sessionId:entry.sessionId,cwd:job.cwd}),signal);
          parseClaudeSession(prefix+fork.sessionId);entry.reviewSession=fork.sessionId;entry.review.session_id=fork.sessionId;saveContext(entry);
          signal.throwIfAborted();
          // Only enable the review catalog once the old business host and its
          // native children are closed; they must not borrow review authority.
          await untilStopped(entry.client.close(),signal);signal.throwIfAborted();entry.phase='review';saveContext(entry);
          let resolveReview,rejectReview,reviewSettled=false;
          const reviewed=new Promise((resolve,reject)=>{resolveReview=resolve;rejectReview=reject;});
          // Startup can reject both its request and the event promise, including
          // when an initialization ACK never arrives. Observe both immediately.
          void reviewed.catch(()=>{});
          const checkReview=()=>{if(reviewSettled)throw reviewError||Error('claude_review_result_before_input');signal.throwIfAborted();};
          const reviewClient=entry.reviewClient=clientFactory({cwd:job.cwd,environment:runEnvironment,onEvent:message=>{
            if(reviewSettled||signal.aborted)return;
            const event=message.event;
            if(message.failure||message.ended||event?.session_id&&event.session_id!==fork.sessionId){
              reviewSettled=true;reviewError=Error(message.failure||(message.ended?'claude_review_ended':'claude_review_session_mismatch'));rejectReview(reviewError);
            }else if(event?.type==='result'){reviewSettled=true;resolveReview(event);}
          }});
          await untilStopped(Promise.race([reviewClient.start(),reviewed]),signal);checkReview();
          const reviewApproved=tools.definitions('review').map(tool=>tool.name);
          await untilStopped(Promise.race([reviewClient.request('start',{cwd:job.cwd,resume:fork.sessionId,mode:'review',mcpServer,approvedTools:reviewApproved}),reviewed]),signal);checkReview();
          await untilStopped(tools.recordPrompt?.({sessionId:fork.sessionId,event:'native_review'}),signal);checkReview();
          await untilStopped(Promise.race([reviewClient.request('send',{sessionId:fork.sessionId,uuid:randomUUID(),text:tools.reviewPrompt}),reviewed]),signal);
          const completed=await untilStopped(reviewed,signal);signal.throwIfAborted();
          entry.review.last_result={subtype:completed.subtype,is_error:!!completed.is_error};
          if(completed.is_error||completed.subtype!=='success')throw Error(nativeResultError(completed,'Claude Code复盘未正常完成'));
          entry.review.state='completed';
        }catch(error){
          entry.review.state=signal.aborted?'aborted':'failed';entry.review.last_error=safeError(reviewError||error);
          // The controller handles this outside business finalization. Never
          // overwrite claude_runs.status/error, native last_result or final.txt.
          throw Error(entry.review.last_error);
        }finally{
          signal.removeEventListener('abort',cancelled);
          entry.review.ended=Date.now();entry.phase='completed';try{saveContext(entry);}finally{await cleanup();}
        }
      }
      return worker;
    },
    recover(){store.db.prepare("UPDATE claude_runs SET status='interrupted',ended=? WHERE status IN ('starting','running')").run(Date.now());},
    async close(){closing=true;await Promise.allSettled([...live.values()].map(entry=>entry.stop()));},
  };
  return adapter;
}
