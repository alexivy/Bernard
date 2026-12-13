import {snapshotAttachments} from './notice-contract.ts';
import {HostActivity,activityWorker} from './host-activity.ts';
import { createServer } from 'node:net';
import { readFileSync,mkdirSync,existsSync,unlinkSync,chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createAgentSession,DefaultResourceLoader,ModelRuntime,SessionManager,SettingsManager,type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { readConfig } from '../src/config.ts';
import { TaskStore } from '../src/store.ts';
import { taskSnapshot, taskResultPage } from '../src/prompts.ts';
import { ToolFailure } from '../src/tool-errors.ts';
import { installOriginTables } from './task-origins.ts';
import { BranchController } from './admission.ts';
import { SubagentExecutor } from './subagent-worker.ts';
import { createHash } from 'node:crypto';
import type {Origin} from './broker-client.ts';
import { preparePlanAuthorization } from './authorization.ts';
import { toolkitWebSocketPath } from '../../dependencies/toolkit-package.ts';
import {roleModel} from './model-roles.ts';
import {createMainService} from './main-service.ts';
import {createProfileController,PROFILE_SWITCH_EXIT_CODE} from './profile-switch.ts';
import {createGoogleLoginController} from './google-login.ts';
import {createBranchActivity} from './branch-activity.ts';
import {onBranchActivityInserted} from './display-events.ts';
import {ExecutionContexts} from './execution-context.ts';
import {TeamRuntime} from './team-runtime.ts';
import {eventKey,transaction} from './team-messages.ts';
import {ExecutorRegistry,lazyExecutor} from './executors.ts';
import {BranchReportHost} from './branch-reports.ts';
import {NativeInteractions} from './native-interactions.ts';
import {ResultHandoffs} from './result-handoff.ts';
import {parseWorkOrder} from './work-orders.ts';
import {WorkDispatcher} from './work-dispatch.ts';
import {BernardConfigReadOnly} from './bernard-config.ts';
import {instanceIdForRoot,loadBranchInstancesConfig,validatePathRefs} from './branch-instance-protocol.ts';
import {UpstreamIngress} from './upstream-ingress.ts';
import {createBernardBranchExecutor} from './bernard-branch-executor.ts';
import {PHASE1_SUPPORTED_EXECUTORS,formatRemoteExecutorId,loadRemoteRunnersConfig} from '../../../connect/remote-branch/lib/protocol.mjs';
import {createRemoteBranchExecutor} from '../../../connect/remote-branch/lib/remote-branch-executor.mjs';

process.umask(0o077);
const home=homedir();const cwd=process.env.BERNARD_WORKSPACE||process.env.BERNARD_RUN_ROOT||process.cwd();
const state=process.env.BERNARD_AGENT_STATE||join(home,'.local/share/bernard-agent');
const agentDir=process.env.PI_CODING_AGENT_DIR||join(home,'.pi/agent');
const memoryRoot=process.env.BERNARD_MEM_MEMORY_ROOT||join(cwd,'Bernard');
mkdirSync(state,{recursive:true,mode:0o700});
const activity=new HostActivity(cwd);
const releaseStartup=await activity.acquire('startup');
const settings=JSON.parse(readFileSync(join(agentDir,'settings.json'),'utf8'));
const modelProfile={allowModelNetwork:false,refreshOnCreate:false,modelsPath:join(agentDir,'models.json'),authPath:join(agentDir,'auth.json')};
const runtime=await ModelRuntime.create(modelProfile);
const model=roleModel(runtime,settings,'branch');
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
 baseUrl:undefined,apiKey:undefined,mainModel:`${provider}/${modelId}`,workerModel:`${provider}/${modelId}`,
 mainThinking:settings.bernardModelThinking?.main||settings.defaultThinkingLevel||'low',
 workerThinking:settings.bernardModelThinking?.branch||settings.defaultThinkingLevel||'low',
 mainMaxTokens:model.maxTokens,workerMaxTokens:model.maxTokens,contextWindow:model.contextWindow};
const store=new TaskStore(join(state,'tasks.sqlite'),cwd,config.workspaceRoot);installOriginTables(store);
const configControl=new BernardConfigReadOnly(store,cwd);
const executionContexts=new ExecutionContexts(store.db);
const instanceId=instanceIdForRoot(cwd);
const socket=join(state,'broker.sock');
const upstreamToken=process.env.BERNARD_UPSTREAM_TOKEN||'';
delete process.env.BERNARD_UPSTREAM_TOKEN;
const upstream=new UpstreamIngress({store,stateDir:state,memoryRoot,token:upstreamToken,instanceId});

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
// Late-bound: the controller and interactions are built before mainIngress exists, and recover()/kick() can fire first.
let branchSignal:()=>void=()=>{};
const interactions=new NativeInteractions(store,state);
interactions.setChangeSignal(()=>branchSignal());
onBranchActivityInserted(store.db,()=>branchSignal());
const piExecutor=new SubagentExecutor(store,config,context,extensionApi,reportHost);await piExecutor.initialize();
const policyFile=join(state,'execution-policy.json');
const executionPolicy=existsSync(policyFile)?JSON.parse(readFileSync(policyFile,'utf8')):{default_executor:'pi-subagents-sdk',allowed_branch_executors:['pi-subagents-sdk','codex-cli']};
const branchInstances=loadBranchInstancesConfig(cwd,state,socket).filter(entry=>entry.enabled);
const branchInstanceTokens:NodeJS.ProcessEnv={};
for(const entry of branchInstances){
 const key=entry.auth_token_env;
 if(key&&process.env[key]){
  branchInstanceTokens[key]=process.env[key];
  delete process.env[key];
 }
}
// Ensure enabled registered Bernard instances are included in allowed_branch_executors.
for(const entry of branchInstances){
 if(!executionPolicy.allowed_branch_executors.includes(entry.executor_id))executionPolicy.allowed_branch_executors.push(entry.executor_id);
}
const remoteRunners=loadRemoteRunnersConfig(cwd,state).filter(entry=>entry.enabled);
const remoteRunnerTokens:NodeJS.ProcessEnv={};
for(const entry of remoteRunners){
 const key=entry.auth_token_env;
 if(key&&process.env[key]){
  remoteRunnerTokens[key]=process.env[key];
  delete process.env[key];
 }
 for(const target of entry.executors){
  if(!PHASE1_SUPPORTED_EXECUTORS.includes(target))continue;
  const execId=formatRemoteExecutorId(entry.id,target);
  if(!executionPolicy.allowed_branch_executors.includes(execId))executionPolicy.allowed_branch_executors.push(execId);
 }
}
const codexRoot=process.env.BERNARD_CODEX_ROOT||join(home,'connect/codex/plugins/bernard-codex');
const claudeRoot=join(process.env.BERNARD_SOURCE_ROOT||join(home,'Bernard'),'connect/claude-code');
const agyRoot=process.env.BERNARD_AGY_ROOT||join(process.env.BERNARD_SOURCE_ROOT||join(home,'Bernard'),'connect/antigravity-cli');
async function nativeMetadata(root:string){
 try{const metadata=await import(join(root,'lib/native-options.mjs'));return {taskNativeOptionsDescription:metadata.taskNativeOptionsDescription,
  validateNativeOptions:metadata.validateNativeOptions,validateTaskNativeOptions:metadata.validateTaskNativeOptions,resolveNativeOptions:metadata.resolveNativeOptions};}
 catch{return {};}
}
let teamRuntime!:TeamRuntime;
const executor=new ExecutorRegistry(store,executionPolicy)
 .register('pi-subagents-sdk',piExecutor)
 .register('codex-cli',lazyExecutor(async()=>{
  const adapter=await import(join(codexRoot,'lib/codex-executor.mjs'));
  return adapter.createCodexExecutor({store,config,state,reportHost,interactions});
 },await nativeMetadata(codexRoot)))
 .register('claude-code',lazyExecutor(async()=>{
  const adapter=await import(join(claudeRoot,'lib/claude-executor.mjs'));
  return adapter.createClaudeCodeExecutor({store,config,state,reportHost,interactions});
 },await nativeMetadata(claudeRoot)))
 .register('antigravity-cli',lazyExecutor(async()=>{
  const adapter=await import(join(agyRoot,'lib/agy-executor.mjs'));
  return adapter.createAgyExecutor({store,config,state,reportHost,interactions});
 },await nativeMetadata(agyRoot)));

for(const entry of branchInstances){
 const peerDomains=branchInstances.filter(peer=>peer.enabled&&peer.id!==entry.id).map(peer=>({id:peer.id,responsibility:peer.responsibility}));
 executor.register(entry.executor_id,createBernardBranchExecutor({
  entry,store,config,reportHost,parentInstanceId:instanceId,parentSocket:socket,memoryRoot,upstream,env:branchInstanceTokens,peerDomains,
  onPeerRequest:(job,event)=>{
   const source=store.db.prepare('SELECT origin FROM task_origins WHERE task_id=?').get(job.id);
   if(!source)return;
   const origin=JSON.parse(String(source.origin));
   const pathRefs=validatePathRefs(event.payload.path_refs);
   const targetDomain=typeof event.payload.target_domain==='string'?event.payload.target_domain.trim():'';
   const parentWork=upstream.workForSubtask(job.id,job.revision);
   const chain=[...(parentWork?.context_envelope.provenance.delegation_chain||[]),{instance_id:instanceId,task_id:job.id,revision:job.revision,domain:entry.id}];
   const msgId=teamRuntime.messages.accept({
    producer_key:eventKey('peer-request',job.id,job.revision,event.event_id),
    source_event_key:eventKey('peer-request',job.id,job.revision,event.event_id),
    sender_kind:'branch',source_task_id:job.id,source_revision:job.revision,origin,
    kind:'peer_request',background:String(event.payload.background||'跨领域协作请求'),message:String(event.payload.message||''),
    trusted_target:{target_kind:'specialist',target_domain:targetDomain},
   });
   store.db.prepare('INSERT OR REPLACE INTO team_message_context(message_id,path_refs,delegation_chain,created) VALUES(?,?,?,?)')
    .run(msgId,JSON.stringify(pathRefs),JSON.stringify(chain),Date.now());
   teamRuntime.kick();
  },
 }));
}
for(const entry of remoteRunners){
 for(const target of entry.executors){
  if(!PHASE1_SUPPORTED_EXECUTORS.includes(target))continue;
  const execId=formatRemoteExecutorId(entry.id,target);
  executor.register(execId,createRemoteBranchExecutor({
   entry,targetExecutor:target,store,config,reportHost,interactions,parentInstanceId:instanceId,env:remoteRunnerTokens,
  }));
 }
}
executor.validatePolicy();
reportHost.setContextResolver(job=>executor.messageContext(job));
interactions.setContextResolver(job=>executor.messageContext(job));
store.db.exec('CREATE TABLE IF NOT EXISTS task_executor_transitions(task_id TEXT,from_executor TEXT,old_session_file TEXT,to_executor TEXT,created INTEGER)');
const controller=new BranchController(store,activityWorker(activity,'branch',executor.factory),config.maxConcurrent,{
 validate:(actions,receipt)=>executor.validateActions(actions,receipt),prepare:(actions,receipt)=>executor.prepareActions(actions,receipt),
 select:(actions,receipt,preferred)=>executor.selectActions(actions,receipt,preferred),policy:()=>executor.executionPolicy(),
 freeze:(actions,ids)=>executor.freezeActions(actions,ids),
 descriptions:()=>executor.nativeOptionDescriptions(),
 specialists:()=>executor.specialists(),
 consumesLocalSlot:id=>executor.consumesLocalSlot(id),
 taskConsumesLocalSlot:taskId=>executor.taskConsumesLocalSlot(taskId),
},()=>branchSignal());
const resultHandoffs=new ResultHandoffs(store,executionContexts);
controller.setResultHandoff((job,runId,signal)=>resultHandoffs.wait(job,runId,signal));
await executor.recover();
const dispatcher=new WorkDispatcher(controller,{
 beforeDispatch:async(id,actions,origin)=>preparePlanAuthorization(store,id,actions,origin),
});
if(existsSync(socket))unlinkSync(socket);
const mainIngress=createMainService(store.db,state,(notice,approved)=>{
 if(notice.notification_id.startsWith('native-interaction:')&&!interactions.isPending(notice.notification_id.slice('native-interaction:'.length)))return false;
 if(!notice.task_id)return true;
 const job=store.get(notice.task_id);
 return !!job&&(notice.task_revision===undefined||job.revision===notice.task_revision)&&job.status!=='cancelled'&&
  (notice.kind!=='progress'||job.status==='running')&&(notice.kind!=='question'||job.status==='paused'||approved===true);
},activity,{
 onApproved:(turnId,routeChannel,finalText,isReview)=>upstream.onMainTurnApproved(turnId,routeChannel,finalText,isReview),
 onReview:(turnId,routeChannel,taskId)=>upstream.bindReviewTurn(turnId,routeChannel,taskId),
 onFailed:(turnId,routeChannel,error)=>upstream.onMainTurnFailed(turnId,routeChannel,error),
});
upstream.bind({controller,main:mainIngress,artifacts:mainIngress?.artifacts});
teamRuntime=new TeamRuntime(store,controller,executor,mainIngress,activity);
if(mainIngress){
 mainIngress.setBranchActivity(createBranchActivity(store.db,(id,revision)=>interactions.isWaiting(id,revision),{stopping:(id,revision)=>controller.isStopping(id,revision)}));
 branchSignal=()=>mainIngress.branchChanged();
 mainIngress.setTeamMessageValidator((origin,messages)=>teamRuntime.validateMainTeamMessages(origin,messages));
 interactions.setNotifier(notice=>mainIngress.enqueue(notice),origin=>{
  const route=mainIngress.route(origin.channel);
  return origin.role==='front'&&mainIngress.accepts(origin.project,origin.channel)&&route&&route.channel!=='internal:main'?{...origin,channel:route.origin}:undefined;
 });
}
const profileController=mainIngress?createProfileController({
 root:cwd,
 state,
 activeBranches:()=>[...controller.executingTasks()].map(task=>task.id),
 activeMainTurn:()=>mainIngress.isBusy(),
 onReload:()=>{void close(PROFILE_SWITCH_EXIT_CODE);},
}):undefined;
if(mainIngress&&profileController)mainIngress.setProfileController(profileController);
const googleLoginController=mainIngress?createGoogleLoginController({
 root:cwd,
 state,
 onAsyncOutcome:notice=>{if(!stopping)mainIngress.publishGoogleLoginOutcome(notice);},
}):undefined;
if(mainIngress&&googleLoginController)mainIngress.setGoogleLoginController(googleLoginController);
function deliverProfileOutcome(){
 if(stopping||!mainIngress||!profileController)return;
 const outcome=profileController.consumeSwitchResult();
 if(outcome)mainIngress.publishProfileOutcome(outcome);
}

function linkUpstreamSubtasks(){
 if(!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='execution_tasks'").get())return;
 const rows=store.db.prepare(`SELECT u.work_id,e.task_id,e.revision FROM upstream_turn_bindings u
  JOIN execution_tasks e ON e.context_id=u.turn_id
  WHERE NOT EXISTS(SELECT 1 FROM upstream_subtasks s WHERE s.work_id=u.work_id AND s.task_id=e.task_id AND s.revision=e.revision)`).all();
 for(const row of rows)upstream.linkSubtask(String(row.work_id),String(row.task_id),Number(row.revision));
}

function routeState(id:string){
 dispatcher.refreshAdmissions();
 linkUpstreamSubtasks();
 const row=dispatcher.get(id);if(!row)throw new Error('派单回执不存在');
 const result=row.result?JSON.parse(row.result):{};
 const jobs=((result.tasks||[]) as {id:string}[]).map(task=>store.get(task.id)).filter(job=>job!==undefined);
 return {route_id:id,status:row.status,question:result.question,no_action:result.no_action,summary:result.summary,error:row.error||result.error,
  ...(result.targets?{targets:result.targets,pending_targets:result.pending_targets}:{}),
  pending_branches:result.pending_branches||0,failed_operations:result.failed_operations||0,admission_errors:result.admission_errors||[],tasks:jobs};
}
const scheduledPrefix='scheduled-main-';
function scheduleState(id:string){
 const turn=mainIngress?.scheduledTurn(id);
 if(!turn)throw Error('scheduled_request_not_found');
 if(!dispatcher.get(id)){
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
 else if(route.status==='waiting_targets'||route.question||jobs.some(job=>job.status==='paused'))state='waiting';
 else if(jobs.length)state=jobs.every(job=>job.status==='cancelled')?'cancelled':'completed';
 else state=route.no_action?.kind==='not_needed'?'completed':'failed';
 return {id:'B:'+id,state,stage:jobs.length?'branch':'admission'};
}
async function api(data:any){
 if(typeof data.op==='string'&&data.op.startsWith('branch_')){
  return await upstream.handleRpc(data);
 }
 if(data.execution){
  const bound=executionContexts.forRequest(data.execution);
  if(bound.origin.role==='front'&&!['execution_begin','main_steer_context','main_steer_checkpoint','main_stream'].includes(data.op))mainIngress?.validateToolExecution(data.execution);
  if(data.op==='submit'&&bound.mode==='review'){
   // Allow child main on an upstream-bound review turn to submit follow-up subtasks? No, review turns use bernard_main_actions.team_messages as before.
   throw Error('review_cannot_submit_tasks');
  }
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
 if(data.op==='main_document'){
  if(!mainIngress||!data.execution)throw Error('main_execution_required');
  return mainIngress.documentTool(data.execution,data.input);
 }
 if(data.op==='main_native_interaction'){
  if(!mainIngress||!data.execution)throw Error('main_execution_required');
  mainIngress.validateToolExecution(data.execution);
  const ctx=executionContexts.forRequest(data.execution),input=data.input;
  if(!input||typeof input!=='object'||Array.isArray(input))throw Error('native_interaction_invalid_input');
  if(input.op==='list')return {pending:interactions.listPending(ctx.origin)};
  if(input.op==='respond')return interactions.resolveFromMain(ctx.origin,input);
  throw Error('native_interaction_invalid_op');
 }
 if(data.op==='main_upstream_report'){
  if(!mainIngress||!data.execution)throw Error('main_execution_required');
  mainIngress.validateToolExecution(data.execution);
  const ctx=executionContexts.forRequest(data.execution);
  return upstream.reportFromMain(ctx.id,ctx.origin.channel,String(data.call_id||''),data.input);
 }
 if(data.op==='main_answer_question'){
  if(!mainIngress||!data.execution)throw Error('main_execution_required');
  const {origin}=mainIngress.userToolSource(data.execution),input=data.input;
  if(!input||typeof input.question_id!=='string'||!input.question_id||input.question_id.length>512||typeof input.message!=='string'||!input.message.trim()||input.message.length>16000||
     Object.keys(input).some(key=>!['question_id','message'].includes(key)))throw Error('main_answer_invalid_input');
  return teamRuntime.mainAnswer(input.question_id,origin,input.message,data.execution.id);
 }
 if(data.op==='main_branch_control'){
  if(!mainIngress||!data.execution)throw Error('main_execution_required');
  const origin=mainIngress.branchControlOrigin(data.execution,data.input);
  const {task_id,expected_revision,operation='pause',status_only}=data.input;
  return controller.control({task_id,expected_revision,operation},origin,data.execution.id,status_only);
 }
 if(data.op==='main_actions'){
  if(!mainIngress||!data.execution)throw Error('main_execution_required');
  return mainIngress.stageActions(data.execution,data.actions);
 }
 if(data.op==='main_config'){
  if(!mainIngress||!data.execution)throw Error('main_execution_required');
  mainIngress.validateToolExecution(data.execution);
  return configControl.execute(data.input);
 }
 if(data.op==='main_tool_check'){
  if(!mainIngress||!data.execution)throw Error('main_execution_required');
  mainIngress.validateToolExecution(data.execution);
  return {ready:true};
 }
 if(data.op==='execution_tool_finished'){executionContexts.toolFinished(data.execution,String(data.receipt));return {recorded:true};}
 if(data.op==='dispatch_policy')return {...controller.executionPolicy(),specialists:controller.specialists(),native_options:controller.nativeOptionDescriptions()};
 if(data.op==='health')return {ready:true,instance_id:instanceId,upstream_enabled:upstream.enabled(),host_activity:activity.status(),pi:'1.10.0',model:`${provider}/${modelId}`,tasks:store.count(),
  executor:executionPolicy.default_executor,optional_executors:executionPolicy.allowed_branch_executors.filter((x:string)=>x!==executionPolicy.default_executor),
  branch_instances:executor.specialists(),max_active_branches:config.maxConcurrent,occupied_slots:controller.occupiedSlots,
  waiting_new_branches:controller.waitingNewBranches,waiting_admission_operations:controller.pendingOperations};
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
  const cwd=data.cwd||undefined;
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
  if(data.origin.role==='front'&&(work.operation==='pause'||work.operation==='cancel'))throw Error('branch_control_requires_exact_target');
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
  const binding=data.execution||executionContexts.create('request:'+id,origin,origin.role==='a2a'?'a2a':'user');
  const result=await dispatcher.submit({
   id,work,origin,attachments,rootContextIds:[binding.id],
   beforeCommit:()=>{
    executionContexts.recordAccepted(binding.id,id);
    mainIngress?.steer.recordEffect(binding,id);
   },
  });
  linkUpstreamSubtasks();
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
  buffer+=chunk;if(buffer.length>64*1024*1024){client.destroy();return;}
  if(handled||!buffer.includes('\n'))return;handled=true;
  try{const data=JSON.parse(buffer.slice(0,buffer.indexOf('\n')));
   if(data.op==='conversation'&&mainIngress){mainIngress.attach(client,data);return;}
   void api(data).then(value=>client.end(JSON.stringify({ok:true,data:value})+'\n')).catch(error=>client.end(JSON.stringify({ok:false,error:String(error.message).slice(0,300),...(error instanceof ToolFailure&&error.context.effect==='none'?{effect:'none'}:{})})+'\n'));}
  catch(error){client.end(JSON.stringify({ok:false,error:(error as Error).message.slice(0,300)})+'\n');}
 });client.on('error',()=>{});
});
await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(socket,resolve);});chmodSync(socket,0o600);
let recoveringReports=false;
async function recoverReports(){
 if(recoveringReports||stopping)return;recoveringReports=true;
 try{for(let page=0;page<8;page++){const result=await teamRuntime.recoverDeniedTerminalReports(64);teamRuntime.kick();if(!result.remaining||stopping)break;await new Promise<void>(resolve=>setImmediate(resolve));}}
 catch{}
 finally{recoveringReports=false;}
}
void recoverReports();
let reconcilingReceipts=false;
async function reconcileReceipts(){
 if(reconcilingReceipts||stopping||!mainIngress)return;reconcilingReceipts=true;
 try{for(let page=0;page<8;page++){const result=mainIngress.reconcileTeamReceipts(64);teamRuntime.kick();if(!result.remaining||stopping)break;await new Promise<void>(resolve=>setImmediate(resolve));}}
 finally{reconcilingReceipts=false;}
}
void reconcileReceipts();
let delivering=false;
async function deliverNotices(){
 if(delivering||stopping)return;delivering=true;
 try{
  linkUpstreamSubtasks();
  const terminal=store.pending(),paused=store.db.prepare("SELECT t.* FROM tasks AS t WHERE t.status='paused' AND t.pause_reason IN ('waiting_reply','interrupted') AND t.error IS NOT NULL AND EXISTS(SELECT 1 FROM task_executors AS e WHERE e.task_id=t.id)").all() as unknown as import('../src/store.ts').Job[];
  const ready=new Set(await executor.prepareMessageContexts([...terminal,...paused]));
  if(stopping)return;
  controller.deliver(job=>reportHost.notice(job,{kind:job.status==='failed'?'failed':'complete',message:job.result||job.error||'本轮没有结果'}),terminal.filter(job=>ready.has(job)));
  for(const candidate of paused){
   if(!ready.has(candidate))continue;
   const job=store.get(candidate.id);
   if(job?.status==='paused'&&job.revision===candidate.revision&&job.session_file===candidate.session_file&&['waiting_reply','interrupted'].includes(job.pause_reason||'')&&job.error!==null)
    reportHost.notice(job,{kind:job.pause_reason==='waiting_reply'?'question':'failed',message:job.error!});
  }
 }catch{}
 finally{try{teamRuntime.kick();}finally{resultHandoffs.refresh();delivering=false;}}
}
controller.kick();deliverProfileOutcome();const timer=setInterval(()=>{interactions.sweep();controller.kick();dispatcher.refreshAdmissions();mainIngress?.kick();deliverProfileOutcome();void deliverNotices();},500);
const recoveryTimer=setInterval(()=>void recoverReports(),30000),receiptTimer=setInterval(()=>void reconcileReceipts(),30000);recoveryTimer.unref();receiptTimer.unref();
console.log(JSON.stringify({ready:true,socket,instance_id:instanceId}));
releaseStartup();
async function close(exitCode=0){
 if(stopping)return;stopping=true;clearInterval(timer);clearInterval(recoveryTimer);clearInterval(receiptTimer);server.close();
 const release=await activity.acquire('shutdown').catch(()=>()=>{});
 try{
  if(exitCode===PROFILE_SWITCH_EXIT_CODE)mainIngress?.notifyReloading();
  await googleLoginController?.close();
  interactions.close();await teamRuntime.close();await mainIngress?.close();await dispatcher.close();await controller.close();await executor.close();session.dispose();if(existsSync(socket))unlinkSync(socket);
 }
 finally{release();await activity.close();}
 process.exit(exitCode);
}
process.on('SIGINT',()=>void close(0));process.on('SIGTERM',()=>void close(0));
