import {snapshotAttachments} from './notice-contract.ts';
import {HostActivity,activityWorker} from './host-activity.ts';
import { createServer } from 'node:net';
import { readFileSync,mkdirSync,existsSync,unlinkSync,chmodSync,realpathSync,statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join,relative,isAbsolute } from 'node:path';
import { createAgentSession,DefaultResourceLoader,ModelRuntime,SessionManager,SettingsManager,type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { readConfig } from '../src/config.ts';
import { Router } from '../src/router.ts';
import { TaskStore } from '../src/store.ts';
import { taskSnapshot, taskResultPage } from '../src/prompts.ts';
import { installOriginTables } from './task-origins.ts';
import { BranchController } from './admission.ts';
import { SubagentExecutor } from './subagent-worker.ts';
import { createHash } from 'node:crypto';
import type {Origin} from './broker-client.ts';
import { preparePlanAuthorization,verifiedIHubOrigin } from './authorization.ts';
import { toolkitWebSocketPath } from '../../dependencies/toolkit-package.ts';
import {roleModel} from './model-roles.ts';
import {createMainService} from './main-service.ts';
import {createBranchActivity} from './branch-activity.ts';
import {ExecutionContexts} from './execution-context.ts';
import {TeamRuntime} from './team-runtime.ts';
import {eventKey,transaction} from './team-messages.ts';
import {ExecutorRegistry,lazyExecutor} from './executors.ts';
import {BranchReportHost} from './branch-reports.ts';
import {routeFeedback} from './route-feedback.ts';
import {NativeInteractions} from './native-interactions.ts';
import {IHubTopology} from './ihub-topology.ts';
import {IHubRuntime} from './ihub-runtime.ts';
import {IHubStore} from './ihub-store.ts';
import {ResultHandoffs} from './result-handoff.ts';
import {parseWorkOrder} from './work-orders.ts';

process.umask(0o077);
const home=homedir();const cwd=process.env.BERNARD_WORKSPACE||process.env.BERNARD_RUN_ROOT||process.cwd();
const state=process.env.BERNARD_AGENT_STATE||join(home,'.local/share/bernard-agent');
const agentDir=process.env.PI_CODING_AGENT_DIR||join(home,'.pi/agent');
mkdirSync(state,{recursive:true,mode:0o700});
const activity=new HostActivity(cwd);
const releaseStartup=await activity.acquire('startup');
const settings=JSON.parse(readFileSync(join(agentDir,'settings.json'),'utf8'));
const runtime=await ModelRuntime.create({allowModelNetwork:false,refreshOnCreate:false,
 modelsPath:join(agentDir,'models.json'),authPath:join(agentDir,'auth.json')});
const model=roleModel(runtime,settings,'branch'),routingModel=roleModel(runtime,settings,'router');
const provider=model.provider,modelId=model.id;
let context:ExtensionContext|undefined;let extensionApi:any;
const loader=new DefaultResourceLoader({cwd,agentDir,noExtensions:true,additionalExtensionPaths:[process.env.BERNARD_GUARD_EXTENSION||join(agentDir,'extensions/pi-guard.ts'),toolkitWebSocketPath()],noPromptTemplates:true,noThemes:true,
 settingsManager:SettingsManager.inMemory({}),extensionFactories:[pi=>{extensionApi=pi;pi.on('session_start',(_e,ctx)=>{context=ctx;});}]});
await loader.reload();
const {session}=await createAgentSession({cwd,agentDir,modelRuntime:runtime,model,resourceLoader:loader,
 settingsManager:SettingsManager.inMemory({}),sessionManager:SessionManager.inMemory(cwd),tools:[]});
await session.bindExtensions({mode:'json'});
if(!context)throw new Error('Pi没有提供模型上下文');
const branchConfig=join(state,'branch-config.json');
const activeLimit=existsSync(branchConfig)?JSON.parse(readFileSync(branchConfig,'utf8')).max_active_branches:3;
if(!Number.isSafeInteger(activeLimit)||activeLimit<1)throw new Error('活跃branch上限必须是正整数');
const config={...readConfig(cwd),maxConcurrent:activeLimit,cwd,stateRoot:join(state,'pi'),workspaceRoot:join(cwd,'branch'),
 baseUrl:undefined,apiKey:undefined,mainModel:`${routingModel.provider}/${routingModel.id}`,workerModel:`${provider}/${modelId}`,
 mainThinking:settings.bernardModelThinking?.router||settings.defaultThinkingLevel||'low',
 workerThinking:settings.bernardModelThinking?.branch||settings.defaultThinkingLevel||'low',
 mainMaxTokens:routingModel.maxTokens,workerMaxTokens:model.maxTokens,contextWindow:model.contextWindow};
const store=new TaskStore(join(state,'tasks.sqlite'),cwd,config.workspaceRoot);installOriginTables(store);
const executionContexts=new ExecutionContexts(store.db);
const dynamicRouting=process.env.BERNARD_DYNAMIC_ROUTING==='1';
const managerEnabled=process.env.BERNARD_IHUB_ROOT_MANAGER==='1';
if(managerEnabled&&(!dynamicRouting||!process.env.BERNARD_MAIN_CONFIG))throw Error('ihub_manager_requires_dynamic_routing_and_main');
const topology=dynamicRouting?new IHubTopology(store.db):undefined;
if(topology&&topology.snapshot().revision===0){
 const filename=join(cwd,'config','ihub-roots.json');
 if(existsSync(filename)){
  const resolved=realpathSync(filename),rel=relative(realpathSync(cwd),resolved),info=statSync(resolved);
  if(rel==='..'||rel.startsWith('../')||isAbsolute(rel)||!info.isFile()||info.size>1_000_000)throw Error('invalid_ihub_bootstrap_file');
  topology.replace(0,JSON.parse(readFileSync(resolved,'utf8')));
 }
}
// Repair the narrow crash window between an atomic Bernard receipt and its
// transport mapping. Never infer a route from the first available chat.
for(const row of store.db.prepare("SELECT id,response FROM receipts WHERE id LIKE 'route:%'").all()){
 const source=store.db.prepare('SELECT origin FROM route_origins WHERE route_id=?').get(String(row.id).slice(6));
 if(source)for(const job of JSON.parse(String(row.response))){
  store.db.prepare('INSERT OR IGNORE INTO task_origins VALUES(?,?)').run(job.id,String(source.origin));
  store.db.prepare('INSERT OR IGNORE INTO task_sources VALUES(?,?,?)').run(job.id,String(row.id).slice(6),String(source.origin));
 }
}
let stopping=false;
const reportHost=new BranchReportHost(store,config);
const interactions=new NativeInteractions(store,state);
const piExecutor=new SubagentExecutor(store,config,context,extensionApi,reportHost);await piExecutor.initialize();
const policyFile=join(state,'execution-policy.json');
const executionPolicy=existsSync(policyFile)?JSON.parse(readFileSync(policyFile,'utf8')):{default_executor:'pi-subagents-sdk',allowed_branch_executors:['pi-subagents-sdk','codex-cli']};
const codexRoot=process.env.BERNARD_CODEX_ROOT||join(home,'connect/codex/plugins/bernard-codex');
const claudeRoot=join(process.env.BERNARD_SOURCE_ROOT||join(home,'Bernard'),'connect/claude-code');
async function nativeMetadata(root:string){
 try{const metadata=await import(join(root,'lib/native-options.mjs'));return {taskNativeOptionsDescription:metadata.taskNativeOptionsDescription,
  validateNativeOptions:metadata.validateNativeOptions,validateTaskNativeOptions:metadata.validateTaskNativeOptions,resolveNativeOptions:metadata.resolveNativeOptions};}
 catch{return {};}// Optional adapter metadata must not require its native runtime.
}
const executor=new ExecutorRegistry(store,executionPolicy)
 .register('pi-subagents-sdk',piExecutor)
 .register('codex-cli',lazyExecutor(async()=>{
  const adapter=await import(join(codexRoot,'lib/codex-executor.mjs'));
  return adapter.createCodexExecutor({store,config,state,reportHost,interactions});
 },await nativeMetadata(codexRoot)))
 .register('claude-code',lazyExecutor(async()=>{
  const adapter=await import(join(claudeRoot,'lib/claude-executor.mjs'));
  return adapter.createClaudeCodeExecutor({store,config,state,reportHost,interactions});
 },await nativeMetadata(claudeRoot)));
executor.validatePolicy();
reportHost.setContextResolver(job=>executor.messageContext(job));
interactions.setContextResolver(job=>executor.messageContext(job));
// Keep the existing audit data; executor/session bindings are never reset by a policy change.
store.db.exec('CREATE TABLE IF NOT EXISTS task_executor_transitions(task_id TEXT,from_executor TEXT,old_session_file TEXT,to_executor TEXT,created INTEGER)');
const controller=new BranchController(store,activityWorker(activity,'branch',executor.factory),config.maxConcurrent,{
 validate:(actions,receipt)=>executor.validateActions(actions,receipt),prepare:(actions,receipt)=>executor.prepareActions(actions,receipt),
 select:(actions,receipt,preferred)=>executor.selectActions(actions,receipt,preferred),policy:()=>executor.executionPolicy(),
 freeze:(actions,ids)=>executor.freezeActions(actions,ids),
 descriptions:()=>executor.nativeOptionDescriptions(),
});
const resultHandoffs=new ResultHandoffs(store,executionContexts);
controller.setResultHandoff((job,runId,signal)=>resultHandoffs.wait(job,runId,signal));
await executor.recover();
const router=await Router.create(controller,config,context,()=>{},{
 activity,
 beforeDispatch:async(row,actions)=>preparePlanAuthorization(store,row.id,actions),
 ihub:topology?{snapshot:()=>topology.snapshot(),managerEnabled,
  isTrustedRoute:id=>!!mainIngress&&!!verifiedIHubOrigin(store,id)}:undefined,
});
const socket=join(state,'broker.sock');if(existsSync(socket))unlinkSync(socket);
const mainIngress=createMainService(store.db,state,(notice,approved)=>{
 if(notice.ihub_route_id)return managerEnabled&&(approved===true||router.get(notice.ihub_route_id)?.status==='waiting_ihub_manager');
 if(notice.notification_id.startsWith('native-interaction:')&&!interactions.isPending(notice.notification_id.slice('native-interaction:'.length)))return false;
 if(!notice.task_id)return true;
 const job=store.get(notice.task_id);
 return !!job&&(notice.task_revision===undefined||job.revision===notice.task_revision)&&job.status!=='cancelled'&&
  (notice.kind!=='progress'||job.status==='running')&&(notice.kind!=='question'||job.status==='paused'||approved===true);
},managerEnabled&&topology?{topology,resolve:(id,decision)=>router.resolveIHubManager(id,decision)}:undefined,activity);
if(mainIngress){
 mainIngress.setBranchActivity(createBranchActivity(store.db,()=>controller.executingTasks(),(id,revision)=>interactions.isWaiting(id,revision)));
 interactions.setNotifier(notice=>mainIngress.enqueue(notice),origin=>{
  const route=mainIngress.route(origin.channel);
  return origin.role==='front'&&mainIngress.accepts(origin.project,origin.channel)&&route&&route.channel!=='internal:main'?{...origin,channel:route.origin}:undefined;
 });
 mainIngress.setUserInputHandler((origin,text)=>interactions.respondFromUser(origin,text));
}
const teamRuntime=new TeamRuntime(store,router,controller,executor,mainIngress,topology,activity);
router.setReplyDispatcher((envelope,target)=>teamRuntime.acceptWorkReply(envelope,target));
let ihub:IHubRuntime|undefined;
if(topology){
 const model=roleModel(runtime,settings,'ihub');
 const ihubConfig={...config,workerModel:`${model.provider}/${model.id}`,workerThinking:settings.bernardModelThinking?.ihub||settings.defaultThinkingLevel||'low',workerMaxTokens:model.maxTokens,contextWindow:model.contextWindow};
 ihub=await IHubRuntime.create(store,controller,ihubConfig,context,topology,router,()=>{router.refreshAdmissions();teamRuntime.kick();mainIngress?.kick();},activity);
 teamRuntime.setIHub(ihub);
}
const ihubLedger=ihub?.store||(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ihub_matters'").get()?new IHubStore(store):undefined);
if(!ihub&&ihubLedger)router.setIHub(()=>{throw Error('ihub_disabled');},id=>ihubLedger.rootState(id));
function routeState(id:string){
 router.refreshAdmissions();
 const row=router.get(id);if(!row)throw new Error('派单回执不存在');
 const pausedCoordination=row.status==='waiting_ihub'&&!ihub;
 const result=pausedCoordination&&ihubLedger?{...JSON.parse(row.result||'{}'),...ihubLedger.rootState(id)}:row.result?JSON.parse(row.result):{};
 const coordinationBlocked=pausedCoordination&&result.status==='waiting_ihub';
 const status=pausedCoordination&&['completed','failed'].includes(result.status)?result.status:row.status;
 const jobs=((result.tasks||[]) as {id:string}[]).map(task=>store.get(task.id)).filter(job=>job!==undefined);
 return {route_id:id,status,question:result.question,no_action:result.no_action,summary:result.summary,error:coordinationBlocked?'iHub协调当前关闭；已受理下游和回执保留，不自动重做。':row.error||result.error,
  ...(row.status==='waiting_ihub_manager'?{ihub_manager:result.ihub_manager}:{}),
  ...(result.targets?{targets:result.targets,pending_targets:result.pending_targets}:{}),
  pending_branches:result.pending_branches||0,failed_operations:result.failed_operations||0,admission_errors:result.admission_errors||[],tasks:jobs};
}
const scheduledPrefix='scheduled-main-';
function scheduleState(id:string){
 const turn=mainIngress?.scheduledTurn(id);
 if(!turn)throw Error('scheduled_request_not_found');
 if(!router.get(id)){
  const state=turn.status==='pending'?'queued':turn.status==='running'?'running':
   ['decided','sending','delivered'].includes(turn.status)?'waiting':'failed';
  return {id:'B:'+id,state,stage:'main'};
 }
 const route=routeState(id);
 const jobs=route.tasks;
 let state:string;
 if(jobs.some(job=>job.status==='running'))state='running';
 else if(route.status==='pending'||route.status==='waiting_capacity'||jobs.some(job=>job.status==='queued'))state='queued';
 else if(route.status==='running')state='running';
 else if(route.status==='failed'||jobs.some(job=>job.status==='failed'))state='failed';
 else if(route.status==='waiting_targets'||route.status==='waiting_ihub_manager'||route.question||jobs.some(job=>job.status==='paused'))state='waiting';
 else if(jobs.length)state=jobs.every(job=>job.status==='cancelled')?'cancelled':'completed';
 else state=route.no_action?.kind==='not_needed'?'completed':'failed';
 return {id:'B:'+id,state,stage:jobs.length?'branch':'router'};
}
async function api(data:any){
 if(data.execution){
  const bound=executionContexts.forRequest(data.execution);
  if(bound.origin.role==='front'&&!['execution_begin','main_steer_context','main_steer_checkpoint','main_stream'].includes(data.op))mainIngress?.validateToolExecution(data.execution);
  if(data.op==='submit'&&bound.mode==='review')throw Error('review_cannot_submit_tasks');
  if(data.origin&&(data.origin.channel!==bound.origin.channel||data.origin.project!==bound.origin.project||data.origin.role!==bound.origin.role))throw Error('execution_origin_mismatch');
 }
 if(data.op==='execution_begin'){
  if(!mainIngress)throw Error('main_execution_unavailable');
  return mainIngress.beginExecution(data.execution);
 }
 if(data.op==='main_stream'){
  if(!mainIngress||!data.execution)throw Error('main_execution_required');
  return mainIngress.publishPreview(data.execution,data);
 }
 if(['main_steer_context','main_steer_checkpoint'].includes(data.op)){
  if(!mainIngress||!data.execution)throw Error('main_execution_required');
  return mainIngress.steerRequest(data.execution,data.op,data);
 }
 if(data.op==='main_artifact'){
  if(!mainIngress||!data.execution)throw Error('main_execution_required');
  return mainIngress.artifactTool(data.execution,data.input,data.call_id);
 }
 if(data.op==='main_actions'){
  if(!mainIngress||!data.execution)throw Error('main_execution_required');
  return mainIngress.stageActions(data.execution,data.actions);
 }
 if(data.op==='main_ihub_topology'){
  if(!managerEnabled||!mainIngress||!data.execution)throw Error('ihub_manager_unavailable');
  return mainIngress.ihubTopology(data.execution,data.action);
 }
 if(data.op==='main_tool_check'){
  if(!mainIngress||!data.execution)throw Error('main_execution_required');
  mainIngress.validateToolExecution(data.execution);
  if(data.history!==undefined)mainIngress.validateHistoryExecution(data.execution,data.history);
  return {ready:true};
 }
 if(data.op==='execution_tool_finished'){executionContexts.toolFinished(data.execution,String(data.receipt));return {recorded:true};}
 if(data.op==='dispatch_policy')return {...controller.executionPolicy(),native_options:controller.nativeOptionDescriptions()};
 if(data.op==='health')return {ready:true,host_activity:activity.status(),pi:'1.5.2',model:`${provider}/${modelId}`,router_model:config.mainModel,tasks:store.count(),
  executor:executionPolicy.default_executor,optional_executors:executionPolicy.allowed_branch_executors.filter((x:string)=>x!==executionPolicy.default_executor),max_active_branches:config.maxConcurrent,occupied_slots:controller.occupiedSlots,
  waiting_new_branches:controller.waitingNewBranches,waiting_admission_operations:controller.pendingOperations,
  ...(dynamicRouting?{dynamic_routing:true,ihub_root_manager:managerEnabled}:{})};
 if(data.op==='main_event'&&mainIngress){
  if(!mainIngress.authorized(data.token))throw Error('main_capability_required');
  const n=data.event;if(!n||typeof n.notification_id!=='string'||!n.notification_id.trim()||!['progress','completed','question','failed','cancelled','interrupted','notice'].includes(n.kind)||n.task_revision!==undefined&&(!Number.isSafeInteger(n.task_revision)||n.task_revision<1)||!mainIngress.accepts(n.project,n.session_key))throw Error('invalid_main_event');
  const id=teamRuntime.messages.accept({producer_key:eventKey('main-event',n.project,n.session_key,n.notification_id),sender_kind:'broker',source_task_id:n.task_id,source_revision:n.task_revision,origin:{role:'front',project:n.project,channel:n.session_key},kind:n.kind,background:'受信入口绑定的内部事件',message:n.message,attachments:snapshotAttachments(n.attachments||[],cwd,join(state,'team-attachments')),dispatch_class:'internal_bound',trusted_target:{target_kind:'main',target_id:'main'}});
  teamRuntime.kick();return {status:'accepted',message_id:id};
 }
 if(['notice_status','notice_retry','team_status','team_retry','main_status','main_retry','main_reconcile'].includes(data.op)){
  if(!mainIngress?.authorized(data.token))throw Error('main_capability_required');
  if(['notice_status','team_status'].includes(data.op))return teamRuntime.messages.status(data.id);
  if(data.op==='main_status')return mainIngress.status(data.id);
  if(data.op==='main_reconcile')return mainIngress.reconcile();
  if(typeof data.id!=='string'||!data.id)throw Error('notification_id_required');
  if(['notice_retry','team_retry'].includes(data.op))return teamRuntime.retry(data.id);
  return mainIngress.retry(data.id);
 }
 if(data.op==='executor_submit'){
  if(data.executor!=='codex-cli'||!data.request_key||!data.task||!data.title)throw new Error('Explicit Codex task parameters required');
  if(!data.origin?.channel?.startsWith('feishu:')||!data.origin?.project||!data.confirmation?.trim())throw new Error('Missing explicit owner notification route');
  if(data.cwd!==undefined&&typeof data.cwd!=='string')throw new Error('Codex cwd must be a path string');
  const cwd=data.cwd||undefined; // TaskStore owns the same default/project cwd policy for every branch.
  const id='codex-trial-'+createHash('sha256').update(String(data.request_key)).digest('hex');
  const origin={channel:String(data.origin.channel),project:String(data.origin.project),role:'front',
   confirmation:String(data.confirmation).slice(0,80000),notification_policy:'final_only',executor:'codex-cli'};
  const prior=store.db.prepare('SELECT origin FROM route_origins WHERE route_id=?').get(id);
  if(prior&&String(prior.origin)!==JSON.stringify(origin))throw new Error('Trial receipt origin changed');
  store.db.prepare('INSERT OR IGNORE INTO route_origins VALUES(?,?)').run(id,JSON.stringify(origin));
  const actions=[{op:'start' as const,title:String(data.title),instruction:String(data.task),cwd}];
  if(!controller.hasAdmission(`route:${id}`))await controller.prepareActions(actions,`route:${id}`);
  const jobs=controller.dispatch(actions,`route:${id}`);
  const admission=controller.admissionStatus(`route:${id}`);
  store.db.prepare("INSERT OR IGNORE INTO routes(id,request,context,status,result) VALUES(?,?,'',?,?)")
   .run(id,String(data.task),admission.pending?'waiting_capacity':'completed',JSON.stringify({tasks:jobs.map(j=>({id:j.id})),pending_branches:admission.pending}));
  const binding=executionContexts.create('request:'+id,origin,'user');executionContexts.recordAccepted(binding.id,id);executionContexts.linkTasks(id,jobs);
  return {read_task:'route:'+id,executor:'codex-cli',pending:admission.pending,tasks:jobs.map(j=>({id:j.id,status:j.status}))};
 }

 if(data.op==='schedule_submit'){
  if(!mainIngress?.authorized(data.token))throw Error('main_capability_required');
  const {request_key,channel,project,task,title='定时事项'}=data;
  if([request_key,channel,project,task,title].some(value=>typeof value!=='string'||!value.trim())||
     request_key.length>1000||title.length>512||task.length>30000)throw Error('invalid_scheduled_request');
  const id=scheduledPrefix+createHash('sha256').update(request_key).digest('hex');
  mainIngress.enqueueScheduled(id,{channel,project,title,task});
  return {...scheduleState(id),notification_policy:'final_only'};
 }
 if(data.op==='schedule_status'){
  if(!mainIngress?.authorized(data.token))throw Error('main_capability_required');
  return {jobs:[scheduleState(String(data.id).replace(/^B:/,''))]};
 }
 if(data.op==='submit'){
  if(!data.id||!data.message||!data.origin?.channel||!data.work)throw new Error('缺少明确交办或来源');
  const work=parseWorkOrder(data.work);if(work.instruction!==data.message)throw Error('work_order_body_mismatch');
  const attachments=snapshotAttachments(data.attachments||[],cwd,join(state,'team-attachments'));
  if(data.execution&&mainIngress?.steer.get(data.execution.id)){
   const snapshot=mainIngress.steer.snapshot(data.execution.id,data.execution.authority_version);
   if(data.origin.confirmation!==snapshot.authorization)throw Error('main_steer_confirmation_mismatch');
  }
  const scheduled=data.execution&&mainIngress?.scheduledTurn(data.execution.id)?.request;
  const id=scheduled?data.execution.id:String(data.id);
  if(!scheduled&&id.startsWith(scheduledPrefix))throw Error('scheduled_request_id_reserved');
  const origin:Origin={channel:String(data.origin.channel),project:String(data.origin.project||''),
   role:String(data.origin.role||'a2a'),session_id:typeof data.origin.session_id==='string'?data.origin.session_id:undefined,turn_id:typeof data.origin.turn_id==='string'?data.origin.turn_id:undefined,
   confirmation:!scheduled&&data.origin.role==='front'?(data.execution&&mainIngress?.steer.get(data.execution.id)?String(data.origin.confirmation||''):String(data.origin.confirmation||'').slice(0,80000)):undefined,
   original_request:scheduled?scheduled.task:data.origin.role==='a2a'?String(data.origin.original_request||'').slice(0,80000):undefined,
   notification_policy:scheduled||data.origin.notification_policy==='final_only'?'final_only':'all',
   ...(scheduled?{scheduled:true as const}:{})};
  const result=transaction(store.db,()=>{
   const old=store.db.prepare('SELECT origin FROM route_origins WHERE route_id=?').get(id);
   if(old&&String(old.origin)!==JSON.stringify(origin))throw Error('回执来源发生变化');
   store.db.prepare('INSERT OR IGNORE INTO route_origins VALUES(?,?)').run(id,JSON.stringify(origin));
   const accepted=router.submit(id,work,'',false,attachments);
   const binding=data.execution||executionContexts.create('request:'+id,origin,origin.role==='a2a'?'a2a':'user');
   executionContexts.recordAccepted(binding.id,id);
   mainIngress?.steer.recordEffect(binding,id);
   return accepted;
  });
  router.kick();
  return result;
 }
 if(data.op==='result_handoff')return resultHandoffs.acknowledge(data.proofs,data.origin);
 if(data.op==='route'){
  const result={...routeState(String(data.id)),...(mainIngress&&data.execution&&executionContexts.forRequest(data.execution).origin.role==='front'?{notifications:mainIngress.notificationInfo('route:'+data.id,data.execution)}:{})},proofs=resultHandoffs.offer(result.tasks,data.origin);
  return proofs.length?{...result,_bernard_result_handoffs:proofs}:result;
 }
 if(data.op==='read'){
  const job=store.get(store.resolveId(String(data.id)))!;const start=Math.max(0,Number(data.offset)||0);
  const result={...job,...taskResultPage(job,start),...(mainIngress&&data.execution&&executionContexts.forRequest(data.execution).origin.role==='front'?{notifications:mainIngress.notificationInfo('task:'+job.id+'@'+job.revision,data.execution)}:{})},proofs=resultHandoffs.offer([job],data.origin);
  return proofs.length?{...result,_bernard_result_handoffs:proofs}:result;
 }
 if(data.op==='list')return taskSnapshot(store.list(),String(data.query||''),Number(data.offset)||0);
 throw new Error('未知 Bernard 操作');
}
const server=createServer(client=>{
 let buffer='';let handled=false;client.setEncoding('utf8');client.setTimeout(10000,()=>client.destroy());
 client.on('data',chunk=>{
  if(handled)return;
  buffer+=chunk;if(buffer.length>1500000){client.destroy();return;}
  if(handled||!buffer.includes('\n'))return;handled=true;
  try{const data=JSON.parse(buffer.slice(0,buffer.indexOf('\n')));
   if(data.op==='conversation'&&mainIngress){mainIngress.attach(client,data);return;}
   void api(data).then(value=>client.end(JSON.stringify({ok:true,data:value})+'\n')).catch(error=>client.end(JSON.stringify({ok:false,error:String(error.message).slice(0,300)})+'\n'));}
  catch(error){client.end(JSON.stringify({ok:false,error:(error as Error).message.slice(0,300)})+'\n');}
 });client.on('error',()=>{});
});
await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(socket,resolve);});chmodSync(socket,0o600);
let delivering=false;
async function deliverNotices(){
 if(delivering||stopping)return;delivering=true;
 try{
  if(managerEnabled&&mainIngress)for(const row of router.ihubManagerPending()){
   const origin=verifiedIHubOrigin(store,row.id);
   if(!origin||!mainIngress.accepts(origin.project,origin.channel)){
    router.resolveIHubManager(row.id,{kind:'blocked',reason:'缺少受信 main 接收路径'});
    continue;
   }
   const receipt=mainIngress.enqueue({notification_id:'ihub-manager:'+row.id,ihub_route_id:row.id,
    project:origin.project,session_key:origin.channel,kind:'ihub_manager',
    message:JSON.stringify({reason:row.reason,request:row.request.slice(0,30000),original_request:row.original_request?.slice(0,80000)}).slice(0,120000)});
   const status=mainIngress.status(receipt.event_id)?.status;
   if(['failed','interrupted','superseded'].includes(status))
    router.resolveIHubManager(row.id,{kind:'blocked',reason:'main 的组织裁决未能完成，请核对原派单回执后重新交办。'});
  }
  router.deliver(row=>{
   const source=store.db.prepare('SELECT origin FROM route_origins WHERE route_id=?').get(row.id);
   const feedback=routeFeedback(row,source?JSON.parse(String(source.origin)):undefined);
   if(feedback)teamRuntime.messages.accept(feedback);
  });
  const terminal=store.pending(),paused=store.db.prepare("SELECT t.* FROM tasks AS t WHERE t.status='paused' AND t.pause_reason IN ('waiting_reply','interrupted') AND t.error IS NOT NULL AND EXISTS(SELECT 1 FROM task_executors AS e WHERE e.task_id=t.id)").all() as unknown as import('../src/store.ts').Job[];
  // This imports only the adapters with pending notices, without invoking their
  // native prepare/client paths. Each optional adapter can fail independently.
  const ready=new Set(await executor.prepareMessageContexts([...terminal,...paused]));
  if(stopping)return;
  controller.deliver(job=>reportHost.notice(job,{kind:job.status==='failed'?'failed':'complete',message:job.result||job.error||'本轮没有结果'}),terminal.filter(job=>ready.has(job)));
  for(const candidate of paused){
   if(!ready.has(candidate))continue;
   const job=store.get(candidate.id);
   if(job?.status==='paused'&&job.revision===candidate.revision&&job.session_file===candidate.session_file&&['waiting_reply','interrupted'].includes(job.pause_reason||'')&&job.error!==null)
    reportHost.notice(job,{kind:job.pause_reason==='waiting_reply'?'question':'failed',message:job.error!});
  }
 }catch{ /* Producer failure retries next tick; individual notices persist their own failure. */ }
 finally{try{teamRuntime.kick();}finally{resultHandoffs.refresh();delivering=false;}}
}
controller.kick();router.kick();ihub?.kick();const timer=setInterval(()=>{interactions.sweep();controller.kick();if(managerEnabled)router.kick();router.refreshAdmissions();mainIngress?.kick();void deliverNotices();},500);
console.log(JSON.stringify({ready:true,socket}));
releaseStartup();
async function close(){
 if(stopping)return;stopping=true;clearInterval(timer);server.close();
 const release=await activity.acquire('shutdown').catch(()=>()=>{});
 try{interactions.close();await ihub?.close();await teamRuntime.close();await mainIngress?.close();await router.close();await controller.close();await executor.close();session.dispose();if(existsSync(socket))unlinkSync(socket);}
 finally{release();await activity.close();}
 process.exit(0);
}
process.on('SIGTERM',()=>void close());process.on('SIGINT',()=>void close());
