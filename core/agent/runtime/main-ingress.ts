import {MainStream} from './main-stream.ts';
import type {createBranchActivity} from './branch-activity.ts';
import {Artifacts} from './artifacts.ts';
import {readingReference,sameReadingReference,readingContextNote} from './artifact-reader.mjs';
import type {HostActivity,ActivityRelease} from './host-activity.ts';
import {putWorkOrder} from './work-orders.ts';
import {TeamMessages,eventKey,transaction} from './team-messages.ts';
import {deliveryText,NativeReceiptBatch,nativeFileVersion} from './team-receiver.ts';
import type {DatabaseSync} from 'node:sqlite';
import type {Socket} from 'node:net';
import {createInterface} from 'node:readline';
import {createHash,randomUUID} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {join,basename} from 'node:path';
import {request} from 'node:http';
import type {Frame,MainRunner} from './main-pi.ts';
import {parseMainDecision,parseMainActions} from './main-decision.ts';
import {MainNotifications,type NotificationDelivery} from './main-notifications.ts';
import {promptFile} from '../src/prompt-files.ts';
import {ExecutionContexts,type ExecutionBinding} from './execution-context.ts';
import {MainSteer} from './main-steer.ts';
import {MainDelegations} from './main-delegation.ts';
import {historyGrant,type HistoryPolicy} from './visible-history-scope.ts';
import {conversationCommand,conversationFrame} from './conversation-protocol.ts';
import type {IHubNode,IHubTopology} from './ihub-topology.ts';
import type {IHubManagerDecision} from '../src/ihub-router.ts';
import {inspectAttachments,validateNoticeText,NoticeError,permanentNoticeError,NOTICE_TEXT_LIMIT,RETRY_LIMIT,retryDelay} from './notice-contract.ts';

type Route={channel:string;origin:string;delivery?:'catalog'};
type Peer={id:string;socket:Socket;route:Route;deferred:boolean;send:(frame:Frame)=>void};
export type MainNotice={notification_id:string;project:string;session_key:string;message:string;kind:string;task_id?:string;task_revision?:number;notification_policy?:string;failure_of?:string;notice_failure_of?:string;attachments?:Frame[];ihub_route_id?:string};
export type MainIHubManager={topology:IHubTopology;resolve:(routeId:string,decision:IHubManagerDecision)=>void};
type IHubManagerDraft={authority_version?:number;replacement?:{revision:number;nodes:IHubNode[]};decision?:IHubManagerDecision};
type ScheduledRequest={project:string;channel:string;title:string;task:string};
type Options={hostActivity?:HostActivity;history?:HistoryPolicy;preview?:boolean;activity?:boolean;db:DatabaseSync;root:string;attachmentRoot?:string;token:string;project:string;routes:Route[];runner:MainRunner;steer?:boolean;ihubManager?:MainIHubManager;now?:()=>number;prepare:(route:Route,prompt:string,binding:{id:string;mode:'user'|'review';execution:ExecutionBinding;scheduled?:true;ihubManager?:true})=>void;
 validatePrompt?:(id:string)=>{ok:boolean;session_id:string;turn_id:string};
 deliver:(route:string,message:string,attachments:Frame[])=>Promise<void>;current?:(notice:MainNotice,approved?:boolean)=>boolean};
const hash=(s:string|Buffer)=>createHash('sha256').update(s).digest('hex');
const parse=(s:any)=>JSON.parse(String(s));
function iHubManagerRoute(notice:Frame|undefined):string|undefined{
 const route=notice?.ihub_route_id;
 if(notice?.kind==='ihub_manager'&&typeof route==='string'&&route&&notice.notification_id==='ihub-manager:'+route)return route;
}
const iHubManagerFields={list:[],clear:[],replace:['expected_revision','nodes'],advise:['target','root_id','reason']} as const;
const iHubManagerKeys=new Set(['op','expected_revision','nodes','target','root_id','reason']);
/** Tool callers fill every optional field with placeholders ("", 0, [], the
 * first enum value). Keep only the fields the selected op uses. A topology or
 * root choice outside its own op is rejected rather than silently dropped. */
function iHubManagerInput(action:unknown):Frame{
 if(!action||typeof action!=='object'||Array.isArray(action))throw Error('invalid_ihub_manager_action');
 const raw=action as Frame,op=raw.op as keyof typeof iHubManagerFields;
 if(!Object.hasOwn(iHubManagerFields,op)||Object.keys(raw).some(key=>!iHubManagerKeys.has(key)))throw Error('invalid_ihub_manager_action');
 const used=new Set<string>(iHubManagerFields[op]),input:Frame={op};
 const blank=(value:unknown)=>value===undefined||value===null||typeof value==='string'&&!value.trim();
 for(const key of used)if(!blank(raw[key]))input[key]=raw[key];
 if(!used.has('nodes')&&Array.isArray(raw.nodes)&&raw.nodes.length)
  throw Error('invalid_ihub_manager_action: nodes仅用于replace；请先读取当前目录再提交完整替换。');
 if(!used.has('root_id')&&!blank(raw.root_id))
  throw Error('invalid_ihub_manager_action: root_id仅用于bernard_ihub_route_advice；replace的节点ID填写在nodes[].id。');
 return input;
}
function iHubManagerAllowed(kind:unknown,payload:Frame){
 return (kind==='user'&&!payload.native_interaction_result?.handled)||(kind==='review'&&!!iHubManagerRoute(payload.notice));
}
const replyFailure=(error:unknown)=>{
 const message=error instanceof Error?error.message:String(error||'');
 if(message==='main_catalog_attachments_unsupported')return 'Webchat 当前仅支持文字，附件未发送。';
 if(message==='scheduled_main_handoff_required')return '定时工单未交给 Router。请检查本次工单的派单卡点。';
 if(/timed?\s*out|timeout/i.test(message))return '模型请求超时，未能完成回复，请稍后重试。';
 if(/main_process_unavailable/.test(message))return '回复服务暂时不可用，请稍后重试。';
 if(/aborted/.test(message))return '本次回复已取消。';
 return '回复中断，未能完成本次回复，请稍后重试。';
};

/** Frontend turns and reviewed delivery share the broker's durable database.
 * Task routing/admission and A2A never enter this queue. */
export class MainIngress {
 // Native main receipt details stay at its adapter boundary, outside routing.
 beginReceiptBatch(deliveries:readonly any[]){return new NativeReceiptBatch(deliveries);}
 inspectReceipt(d:any,batch=new NativeReceiptBatch([d])){return batch.inspect(d,'main');}
 sessionRef(){const state=this.o.db.prepare('SELECT session_file FROM main_state WHERE id=1').get();return state?.session_file?String(state.session_file):undefined;}
 receiptState(d:any){const ref=d.target_session||this.sessionRef();return ref?nativeFileVersion(ref):null;}
 private peers=new Map<string,Peer>();
 private owners=new Map<string,Peer>();
 private pumping=false;
 private scheduled=false;
 private userBurst=0;
 private sends=new Map<string,Promise<void>>();
 private wake?:ReturnType<typeof setTimeout>;
 private stopping=false;
 private active?:{id:string;peer?:Peer;ui:Set<string>;errorReported?:boolean;cancelRequested?:boolean;started?:boolean;settled?:boolean;cancelPromise?:Promise<Frame>};
 private o:Options;
 readonly stream:MainStream;
 readonly executionContexts:ExecutionContexts;
 readonly team:TeamMessages;
 readonly steer:MainSteer;
 readonly delegations:MainDelegations;
 readonly notifications:MainNotifications;
 readonly artifacts:Artifacts;
 private reviewRules:string;
 private userInputHandler?:(origin:{role:'front';project:string;channel:string},text:string)=>{handled:boolean;accepted?:boolean;reason?:string};
 constructor(o:Options){
  if(o.routes.some(route=>route.delivery!==undefined&&route.delivery!=='catalog'))throw Error('invalid_main_route_delivery');
  this.o=o;this.team=new TeamMessages(o.db);this.executionContexts=new ExecutionContexts(o.db);this.reviewRules=promptFile('main/review.md');
  o.db.exec(`CREATE TABLE IF NOT EXISTS main_turns(id TEXT PRIMARY KEY,route TEXT NOT NULL,kind TEXT NOT NULL,payload TEXT NOT NULL,status TEXT NOT NULL,result TEXT,error TEXT,due INTEGER NOT NULL DEFAULT 0,created INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS main_state(id INTEGER PRIMARY KEY CHECK(id=1),session_file TEXT,session_id TEXT);
   CREATE TABLE IF NOT EXISTS main_routes(origin TEXT PRIMARY KEY,channel TEXT NOT NULL);`);
  this.steer=new MainSteer(o.db);this.steer.recover();
  this.stream=new MainStream(o.preview,o.activity!==false,this.steer.epoch);
  this.executionContexts.recoverRuntime('main');
  this.delegations=new MainDelegations(o.db);
  for(const column of ['attempts','approved'])if(!o.db.prepare('PRAGMA table_info(main_turns)').all().some(c=>c.name===column))o.db.exec(`ALTER TABLE main_turns ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`);
  this.notifications=new MainNotifications(o.db,()=>this.o.routes);
  this.artifacts=new Artifacts(o.db);
  o.db.prepare("UPDATE main_turns SET status='decided' WHERE status='sending'").run();
  // A crash during a mutating prompt has unknown side effects. Never replay it.
  o.db.prepare("UPDATE main_turns SET status='interrupted',error='main_outcome_unknown' WHERE status='running' OR (kind='user' AND status='pending' AND COALESCE(json_extract(payload,'$.reply_mode'),'')!='deferred')").run();
  for(const row of o.db.prepare("SELECT * FROM main_turns WHERE kind IN ('user','scheduled') AND status='interrupted' AND json_extract(payload,'$.reply_mode')='deferred'").all()){
   o.db.prepare("UPDATE main_turns SET status='failed' WHERE id=?").run(row.id);
   if(row.kind!=='scheduled'||!this.hasScheduledHandoff(String(row.id)))this.failureReply(row,'回复因服务中断未能完成，请重新发起。');
  }
  // Reviews can now have tool effects too; never replay an uncertain turn.
  o.db.prepare("UPDATE main_turns SET status='failed' WHERE kind='review' AND status='interrupted'").run();

  o.db.prepare("UPDATE main_turns SET approved=rowid WHERE status='decided' AND approved=0").run();
  mkdirSync(o.attachmentRoot||join(o.root,'main-attachments'),{recursive:true,mode:0o700});
 }
 accepts(project:string,channel:string){return project===this.o.project&&!!this.route(channel);}
 notificationContext(id:string){
  const row=this.o.db.prepare('SELECT payload FROM main_turns WHERE id=?').get(id);if(!row)throw Error('main_turn_missing');
  return this.notifications.context(this.executionContexts.read(id).origin,parse(row.payload),id);
 }
 notificationInfo(ref:string,binding:ExecutionBinding){
  this.validateToolExecution(binding);
  try{return this.notifications.info(ref,this.executionContexts.read(binding.id).origin);}
  catch(error){if(!(error instanceof NoticeError))throw error;return {work_ref:ref,available:false,error:error.message};}
 }
 private branchActivity?:ReturnType<typeof createBranchActivity>;
 setBranchActivity(read:NonNullable<MainIngress['branchActivity']>){this.branchActivity=read;}
 setUserInputHandler(handler:NonNullable<MainIngress['userInputHandler']>){this.userInputHandler=handler;}
 private current(notice:MainNotice,approved=false){
  if(notice.failure_of){
   const notification=notice.failure_of.startsWith('notification-');
   if(notification?!this.notifications.currentFault(notice.failure_of):this.o.db.prepare('SELECT status FROM main_turns WHERE id=?').get(notice.failure_of)?.status!=='failed')return false;
  }

  return !this.o.current||this.o.current(notice,approved);
 }
 route(channel:string){if(channel==='internal:main')return {channel,origin:channel};return this.o.routes.find(r=>r.channel===channel)||this.o.routes.find(r=>r.origin===channel);}
 private deliveryRoute(channel:string){
  const origin=this.route(channel)?.origin;
  const saved=origin&&this.o.db.prepare('SELECT channel FROM main_routes WHERE origin=?').get(origin);
  return saved?this.route(String(saved.channel)):this.route(channel);
 }
 authorized(token:unknown){return typeof token==='string'&&token.length>=24&&hash(token)===hash(this.o.token);}
 beginExecution(binding:ExecutionBinding){
  this.executionContexts.forRequest(binding);
  if(this.active?.id!==binding.id)throw Error('execution_turn_not_active');
  const ack=this.o.validatePrompt?.(binding.id);
  if(!ack)throw Error('execution_assembly_ack_required');
  this.executionContexts.assembled(binding.id,ack.session_id,ack.turn_id,ack.ok);
  this.executionContexts.bindMainFile(binding.id);
  if(!ack.ok)throw Error('execution_assembly_failed');
  this.confirmTurn(binding.id);
  const run=this.steer.get(binding.id);
  const steer=run?this.steer.bind(binding.id,this.sessionRef()!,ack.session_id):undefined;
  return {ready:true,steer};
 }
 steerRequest(binding:ExecutionBinding,op:string,data:Frame){
  this.executionContexts.forRequest(binding);
  if(this.active?.id!==binding.id)throw Error('execution_turn_not_active');
  if(op==='main_steer_context'){
   const result=this.steer.context(binding,String(data.leaf),data.batches||[]);
   if(this.stream.matches(binding.id,result.authority_version))this.stream.contextInput(binding.id,result.authority_version);
   return result;
  }
  return this.steer.checkpoint(binding,data as any);
 }
 validateToolExecution(binding:ExecutionBinding){
  const ctx=this.executionContexts.forRequest(binding);
  if(this.active?.id!==binding.id||this.active.cancelRequested||ctx.prompt_status!=='ready')throw Error('execution_turn_not_ready');
  this.steer.validate(binding);
 }
 validateHistoryExecution(binding:ExecutionBinding,fixed:unknown){
  this.validateToolExecution(binding);
  const ctx=this.executionContexts.forRequest(binding);
  const grant=ctx.origin.role==='front'&&ctx.origin.project===this.o.project?historyGrant(this.o.history,ctx.origin.channel,this.o.project):undefined;
  if(!grant||JSON.stringify(grant)!==JSON.stringify(fixed))throw Error('history_scope_denied');
 }
 private attachmentPool(payload:Frame):(Frame&{id:string})[]{return [...new Map([...(payload.notice?.attachments||[]),...(payload.attachments||[])].map((a:Frame&{id:string})=>[a.id,a])).values()];}
 artifactTool(binding:ExecutionBinding,input:Frame,callId:string){
  this.validateToolExecution(binding);
  if(typeof callId!=='string'||!callId||callId.length>512||!input||typeof input!=='object'||Array.isArray(input))throw Error('artifact_invalid_tool_input');
  const context=this.executionContexts.read(binding.id);
  const fields:Record<string,string[]>={save:['artifact_id','expected_revision','work_ref','title','summary','content','format','entry','files'],read:['artifact_id','revision','path'],list:['work_ref','q','limit','cursor'],materialize:['artifact_id','revision']};
  if(!Object.hasOwn(fields,input.op)||Object.keys(input).some(key=>key!=='op'&&!fields[input.op].includes(key)))throw Error('artifact_invalid_tool_input');
  if(input.op==='save'){
   const {op,work_ref,...candidate}=input;
   return this.artifacts.saveMain(context,candidate as any,work_ref,callId);
  }
  if(input.op==='read')return this.artifacts.readMain(context,input.artifact_id,input.revision,input.path);
  if(input.op==='list')return this.artifacts.listMain(context,input);
  const row=this.o.db.prepare("SELECT payload FROM main_turns WHERE id=? AND status='running'").get(binding.id);
  if(!row)throw Error('execution_turn_not_active');
  const payload=parse(row.payload),exported=this.artifacts.materialize(context,input.artifact_id,input.revision,this.o.root);
  const [attachment]=this.snapshot([exported.attachment]);
  const pool=this.attachmentPool(payload);
  if(!pool.some(a=>a.id===attachment.id)&&pool.length>=8)throw Error('too_many_or_invalid_attachments');
  payload.attachments=[...new Map([...(payload.attachments||[]),attachment].map(a=>[a.id,a])).values()];
  this.o.db.prepare('UPDATE main_turns SET payload=? WHERE id=?').run(JSON.stringify(payload),binding.id);
  return {artifact_id:exported.artifact.id,revision:exported.artifact.revision,attachment_id:attachment.id,name:attachment.name};
 }
 stageActions(binding:ExecutionBinding,actions:unknown){
  this.validateToolExecution(binding);
  const row=this.o.db.prepare("SELECT route,payload FROM main_turns WHERE id=? AND status='running'").get(binding.id);
  if(!row)throw Error('execution_turn_not_active');
  const payload=parse(row.payload);
  const selected=parseMainActions(actions,this.attachmentPool(payload));
  this.notifications.validate(this.executionContexts.read(binding.id),payload,selected);
  this.artifacts.validatePublications(this.executionContexts.read(binding.id),selected.artifact_publications||[]);
  if(payload.schedule&&(selected.team_messages.length||selected.attachment_ids.length))throw Error('scheduled_main_requires_task_submission');
  if(selected.attachment_ids.length&&row.route==='internal:main')throw Error('main_external_route_unbound');
  if(selected.attachment_ids.length&&this.route(String(row.route))?.delivery==='catalog')throw new NoticeError('main_catalog_attachments_unsupported');
  payload.actions=selected;
  payload.actions_version=this.steer.get(binding.id)?.version;payload.actions_required=false;
  this.o.db.prepare('UPDATE main_turns SET payload=? WHERE id=?').run(JSON.stringify(payload),binding.id);
  return {staged:true,...selected};
 }
 ihubTopology(binding:ExecutionBinding,action:unknown){
  const manager=this.o.ihubManager;
  if(!manager)throw Error('ihub_manager_disabled');
  this.validateToolExecution(binding);
  const row=this.o.db.prepare("SELECT kind,payload FROM main_turns WHERE id=? AND status='running'").get(binding.id);
  if(!row)throw Error('execution_turn_not_active');
  const payload=parse(row.payload);
  if(!iHubManagerAllowed(row.kind,payload))throw Error('ihub_manager_turn_denied');
  const input=iHubManagerInput(action);
  if(input.op==='list')return manager.topology.snapshot();
  const authority_version=this.steer.get(binding.id)?.version as number|undefined;
  const prior=payload.ihub_management as IHubManagerDraft|undefined;
  const draft:IHubManagerDraft=prior&&prior.authority_version===authority_version?prior:{authority_version};
  if(input.op==='clear'){
   delete payload.ihub_management;
  }else if(input.op==='replace'){
   if(!Number.isSafeInteger(input.expected_revision)||input.expected_revision<0)
    throw Error('invalid_ihub_manager_action: replace需要非负整数expected_revision，请先调用list读取当前revision。');
   draft.replacement={revision:input.expected_revision,nodes:manager.topology.validateReplacement(input.expected_revision,input.nodes)};
   payload.ihub_management=draft;
  }else{
   if(!iHubManagerRoute(payload.notice))throw Error('ihub_manager_review_required');
   const reason=typeof input.reason==='string'&&input.reason.length<=1000?input.reason.trim():undefined;
   if(input.reason!==undefined&&!reason)throw Error('invalid_ihub_manager_advice');
   if(input.target==='root'&&typeof input.root_id==='string'){
    const nodes=draft.replacement?.nodes??manager.topology.snapshot().nodes;
    if(!nodes.some(node=>node.id===input.root_id&&node.parent_id===undefined))throw Error('ihub_manager_root_unavailable');
    draft.decision={kind:'root',root_id:input.root_id,...(reason?{reason}:{})};
   }else if(input.target==='branch'&&input.root_id===undefined){
    draft.decision={kind:'branch',...(reason?{reason}:{})};
   }else if(input.target==='blocked'&&input.root_id===undefined&&reason){
    draft.decision={kind:'blocked',reason};
   }else throw Error('invalid_ihub_manager_advice');
   payload.ihub_management=draft;
  }
  this.o.db.prepare('UPDATE main_turns SET payload=? WHERE id=?').run(JSON.stringify(payload),binding.id);
  return {staged:input.op!=='clear',topology_change:!!payload.ihub_management?.replacement,advice:payload.ihub_management?.decision};
 }
 private streamRoute(route:Route|undefined){return route?.channel==='webchat:bernard'&&route.origin==='webchat:bernard'&&route.delivery==='catalog';}
 publishPreview(binding:ExecutionBinding,data:Frame){
  const ctx=this.executionContexts.forRequest(binding);
  if(this.active?.id!==binding.id||this.active.cancelRequested||ctx.prompt_status!=='ready')throw Error('execution_turn_not_ready');
  if(ctx.mode!=='user'||!this.streamRoute(this.route(ctx.origin.channel)))throw Error('main_preview_route_denied');
  const run=this.steer.get(binding.id);
  if(run){
   if(run.runtime_epoch!==this.steer.epoch||binding.runtime_epoch!==run.runtime_epoch||binding.authority_version!==run.version||data.input_version!==run.version||run.contextual!==run.version||run.state!=='open')throw Error('main_preview_stale');
   if(run.sealed&&!['seal','invalidate'].includes(data.action))throw Error('main_preview_sealed');
  }
  return this.stream.publish(binding.id,data);
 }
 attach(socket:Socket,hello:Frame){
  const route=this.route(String(hello.channel));
  if(hello.op!=='conversation'||!this.authorized(hello.token)||hello.project!==this.o.project||!route||hello.version!==1){socket.end(JSON.stringify({kind:'rejected',error:'unbound_main_route'})+'\n');return;}
  if(hello.stream!==undefined&&(hello.stream!=='main.v1'||!this.streamRoute(route))){socket.end(JSON.stringify({kind:'rejected',error:'main_stream_route_denied'})+'\n');return;}
  socket.setTimeout(0);
  // Catalog delivery is a trusted host route, never a mode supplied by a peer.
  // Its durable receipt outlives this connection just like other deferred input.
  const deferred=route.delivery==='catalog'||hello.delivery==='deferred';
  const peer:Peer={id:randomUUID(),socket,route,deferred,send:frame=>{
   if(socket.destroyed)return;
   if(deferred&&frame.type!=='response')return;
   const output=conversationFrame(frame);
   if(output.kind==='event')output.request_id=frame.request_id||this.active?.id;
   socket.write(JSON.stringify(output)+'\n');
  }};
  this.peers.set(peer.id,peer);socket.write(JSON.stringify({kind:'ready',version:1})+'\n');
  const unsubscribe=hello.stream==='main.v1'?this.stream.subscribe(event=>{
   if(socket.destroyed)return;if(socket.writableLength>256*1024){socket.destroy();return;}
   socket.write(JSON.stringify({kind:'main.stream',data:event})+'\n');
  }):()=>{};
  const lines=createInterface({input:socket});
  lines.on('error',()=>socket.destroy());
  lines.on('line',line=>{if(Buffer.byteLength(line)>52*1024*1024){socket.destroy();return;}try{void this.command(peer,conversationCommand(parse(line))).catch(()=>{});}catch{socket.destroy();}});
  socket.on('close',()=>{
   unsubscribe();this.peers.delete(peer.id);
   if(this.active?.peer===peer){
    for(const id of this.active.ui)void this.o.runner.control({type:'extension_ui_response',id,cancelled:true}).catch(()=>{});
    this.active.ui.clear();
   }
  });
 }
 private answer(peer:Peer,command:Frame,data?:Frame,error?:string){peer.send({type:'response',id:command.id,command:command.type,success:!error,...(error?{error}:{data:data||{}})});}
 private async cancelRequest(peer:Peer,command:Frame){
  if(!this.streamRoute(peer.route))throw Error('main_cancel_route_denied');
  const id=command.request_id;
  if(typeof id!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id))throw Error('main_cancel_target_required');
  if(command.runtime_epoch!==undefined&&command.runtime_epoch!==this.stream.epoch)throw Error('main_cancel_stale');
  const row=this.o.db.prepare('SELECT route,kind,status,approved,payload FROM main_turns WHERE id=?').get(id);
  if(!row||row.kind!=='user'||parse(row.payload).type!=='prompt'||!this.streamRoute(this.route(String(row.route)))||row.route!==peer.route.channel)throw Error('main_cancel_target_denied');
  const input=this.o.db.prepare("SELECT execution_id,status FROM main_inputs WHERE input_id=? AND status!='fallback' ORDER BY seq DESC LIMIT 1").get(id);
  const executionId=String(input?.execution_id||id);
  if(command.execution_id!==undefined&&command.execution_id!==executionId)throw Error('main_cancel_stale');
  if(row.status==='cancelled')return {request_id:id,execution_id:executionId,runtime_epoch:this.stream.epoch,status:'cancelled'};
  if(row.status==='pending'&&!input){
   const payload=parse(row.payload);payload.execution={id,runtimeEpoch:this.stream.epoch,state:'cancelled',tools:[]};
   this.o.db.prepare("UPDATE main_turns SET status='cancelled',payload=?,error='main_cancelled_before_start' WHERE id=? AND status='pending'").run(JSON.stringify(payload),id);
   this.owners.delete(id);return {request_id:id,runtime_epoch:this.stream.epoch,status:'cancelled'};
  }
  const active=this.active;
  if(!active||active.id!==executionId||active.settled||Number(row.approved)>0||!['running','steering'].includes(String(row.status)))throw Error('main_cancel_stale');
  const root=this.o.db.prepare('SELECT route,status FROM main_turns WHERE id=?').get(executionId);
  if(root?.route!==peer.route.channel||root.status!=='running'||!this.stream.matches(executionId))throw Error('main_cancel_stale');
  // A steered request is part of the active execution, not an independent queue
  // entry. Require that explicit execution target before stopping the whole run.
  if(id!==executionId&&command.execution_id!==executionId)throw Error('main_cancel_execution_required');
  if(!active.cancelRequested){
   active.cancelRequested=true;this.steer.requestCancel(executionId);this.stream.requestCancel(executionId);
   if(active.started)active.cancelPromise=this.o.runner.control({type:'abort'});
  }
  await active.cancelPromise;
  const saved=this.o.db.prepare('SELECT status FROM main_turns WHERE id=?').get(executionId);
  return {request_id:id,execution_id:executionId,runtime_epoch:this.stream.epoch,status:saved?.status==='cancelled'?'cancelled':saved?.status==='failed'?'failed':'cancelling'};
 }
 private async command(peer:Peer,command:Frame){
  try{
   if(command.type==='branch_activity'){
    const route=this.route(peer.route.channel);
    if(this.stopping||!this.streamRoute(route)||!this.branchActivity||typeof command.scope!=='string'||!/^[0-9a-f]{64}$/.test(command.scope))throw Error('branch_activity_unavailable');
    this.answer(peer,command,this.branchActivity({project:this.o.project,channel:route!.origin,session:command.scope},command.open,command.watch));return;
   }
   if(command.type==='get_state'){
    const state=await this.o.runner.state();
    this.answer(peer,command,{...state,isStreaming:!peer.deferred&&[...this.owners.values()].includes(peer)});return;
   }
   if(command.type==='prompt'){
    if(typeof command.message!=='string'||Buffer.byteLength(JSON.stringify(command))>48*1024*1024)throw Error('invalid_main_prompt');
    // A lost receipt retries the exact original text and reference, never a new
    // payload hidden behind the old UUID. Do not re-resolve a duplicate reference.
    const reading=readingReference(command.readingContext);
    if(reading&&peer.route.delivery!=='catalog')throw Error('artifact_reading_route_denied');
    const requested=command.request_id;
    if(requested!==undefined&&(typeof requested!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(requested)))throw Error('invalid_main_request_id');
    const id=requested||randomUUID();
    const existing=requested&&this.o.db.prepare('SELECT route,payload,status FROM main_turns WHERE id=?').get(id);
    if(existing){
     if(this.route(String(existing.route))?.origin!==peer.route.origin||parse(existing.payload).type!=='prompt')throw Error('main_request_id_unavailable');
     const original=parse(existing.payload);
     if(original.message!==command.message||!sameReadingReference(original.readingContext,reading))throw Error('main_request_payload_changed');
     this.answer(peer,command,{request_id:id,delivery:peer.deferred?'deferred':'stream',duplicate:true,status:existing.status});return;
    }
    this.o.db.prepare('INSERT INTO main_routes(origin,channel) VALUES(?,?) ON CONFLICT(origin) DO UPDATE SET channel=excluded.channel').run(peer.route.origin,peer.route.channel);
    const accepted=(this.o.now||Date.now)();
    const readingContext=this.artifacts.freezeReading(reading,this.o.project);
    const payload:Frame={type:'prompt',message:command.message,...(readingContext?{readingContext}:{}),images:command.images||[],accepted_time_valid:Number.isSafeInteger(accepted)&&accepted>=0,...(peer.deferred?{reply_mode:'deferred'}:{})};
    this.o.db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created) VALUES(?,?,'user',?,'pending',?)")
     .run(id,peer.route.channel,JSON.stringify(payload),Number.isSafeInteger(accepted)?accepted:0);
    const native=this.userInputHandler?.({role:'front',project:this.o.project,channel:peer.route.origin},command.message);
    if(native?.handled){payload.native_interaction_result=native;this.o.db.prepare('UPDATE main_turns SET payload=? WHERE id=?').run(JSON.stringify(payload),id);}
    const steering=this.o.steer&&!native?.handled?this.steer.admit(id,this.active?.id,peer.route.channel,accepted):undefined;
    if(steering&&this.streamRoute(peer.route)&&this.stream.matches(String(steering.execution_id)))this.stream.invalidateInput(String(steering.execution_id),steering.version);
    this.owners.set(id,peer);this.answer(peer,command,{request_id:id,delivery:peer.deferred?'deferred':'stream',...(steering?{steering}: {})});this.kick();return;
   }
   if(command.type==='extension_ui_response'){
    if(this.active?.peer!==peer||!this.active.ui.has(String(command.id)))throw Error('permission_belongs_to_another_turn');
    this.active.ui.delete(String(command.id));await this.o.runner.control(command);
    if(command._requestId)this.answer(peer,{...command,id:command._requestId});return;
   }
   if(command.type==='abort'){
    if(command.request_id!==undefined||peer.route.delivery==='catalog'){
     this.answer(peer,command,await this.cancelRequest(peer,command));return;
    }
    for(const [id,owner] of this.owners){
     if(owner!==peer||id===this.active?.id)continue;
     // An input already attached to a run is not a cancellable queue item.
     // Keep its owner for the real run outcome; never acknowledge a withdrawal
     // that cannot remove its authorization or undo an appended native batch.
     const cancelled=this.o.db.prepare("UPDATE main_turns SET status='cancelled' WHERE id=? AND status='pending'").run(id);
     if(!cancelled.changes)continue;
     this.owners.delete(id);
     peer.send({type:'agent_start',request_id:id});peer.send({type:'agent_end',messages:[],request_id:id});peer.send({type:'agent_settled',request_id:id});
    }
    if(this.active?.peer===peer)await this.o.runner.control({type:'abort'});
    this.answer(peer,command);return;
   }
   if(['get_commands','get_available_models','get_session_stats'].includes(command.type)){
    const result=await this.o.runner.control(command);this.answer(peer,command,result.data);return;
   }
   // Channel-local reset/switch/model mutations must not alter everyone's main.
   throw Error('unique_main_command_not_supported');
  }catch(error){this.answer(peer,{...command,id:command._requestId??command.id},undefined,(error as Error).message);}
 }
 private snapshot(input:Frame[]){
  return inspectAttachments(input,this.o.root).map(({a,path,bytes,mime})=>{
   const sha256=hash(bytes),name=basename(a.name||path),id=hash(a.kind+'\0'+name+'\0'+sha256);
   const target=join(this.o.attachmentRoot||join(this.o.root,'main-attachments'),id),tmp=target+'.'+randomUUID();
   writeFileSync(tmp,bytes,{mode:0o600});renameSync(tmp,target);
   return {id,kind:a.kind,name,mime,path:target,sha256};
  });
 }
 enqueueScheduled(id:string,request:ScheduledRequest){
  const route=this.route(request.channel);
  if(request.project!==this.o.project||!route||route.channel==='internal:main')throw Error('unbound_schedule_route');
  const previous=this.scheduledTurn(id);
  if(previous){
   if(JSON.stringify(previous.request)!==JSON.stringify(request))throw Error('scheduled_request_changed');
   return;
  }
  const {title,task}=request;
  const message='[BERNARD_SCHEDULED]\n'+JSON.stringify({title,task})+'\n这是宿主定时工单。通过 tada_tasks.submit 交 Router 新建分支，保留工单约束和执行器要求。交办成功后用 NO_REPLY 静默结束；无法交办时说明具体卡点。';
  const payload={type:'prompt',message,reply_mode:'deferred',schedule:request};
  this.o.db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created) VALUES(?,?,'scheduled',?,'pending',?)")
   .run(id,route.channel,JSON.stringify(payload),Date.now());
  this.kick();
 }
 scheduledTurn(id:string){
  const row=this.o.db.prepare("SELECT payload,status FROM main_turns WHERE id=? AND kind='scheduled'").get(id);
  if(row)return {request:parse(row.payload).schedule as ScheduledRequest,status:String(row.status)};
 }
 private hasScheduledHandoff(id:string){
  // The route uses the same ID, including if the process exits before the tool receipt is linked.
  return !!this.o.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='routes'").get()&&
   !!this.o.db.prepare('SELECT 1 FROM routes WHERE id=?').get(id);
 }
 enqueue(notice:MainNotice){
  if(!this.accepts(notice.project,notice.session_key)||typeof notice.notification_id!=='string'||!notice.notification_id.trim()||!['progress','completed','question','failed','cancelled','interrupted','notice','ihub_manager'].includes(notice.kind)||notice.task_revision!==undefined&&(!Number.isSafeInteger(notice.task_revision)||notice.task_revision<1))throw new NoticeError('invalid_main_event');
  if(notice.kind==='ihub_manager'&&(!this.o.ihubManager||!iHubManagerRoute(notice)))throw new NoticeError('invalid_ihub_manager_notice');
  validateNoticeText(notice.message);
  const id='event:'+hash(notice.project+'\0'+notice.session_key+'\0'+notice.notification_id);
  const old=this.o.db.prepare('SELECT payload FROM main_turns WHERE id=?').get(id);
  const fingerprint=hash(JSON.stringify(notice));
  if(old){if(parse(old.payload).fingerprint!==fingerprint)throw new NoticeError('event_payload_changed');return {status:'accepted',queued_for_main:true,event_id:id};}
  const payload={notice:{...notice,attachments:this.snapshot(notice.attachments||[])},fingerprint,delivered:[]};
  const status=notice.kind==='progress'&&notice.notification_policy==='final_only'?'suppressed':'pending';
  if(notice.kind!=='progress'&&notice.task_id){
   for(const row of this.o.db.prepare("SELECT id,payload FROM main_turns WHERE kind='review' AND status='pending'").all()){
    const n=parse(row.payload).notice;if(n.task_id===notice.task_id&&n.task_revision===notice.task_revision&&n.project===notice.project&&n.session_key===notice.session_key&&n.kind==='progress')this.o.db.prepare("UPDATE main_turns SET status='superseded' WHERE id=?").run(String(row.id));
   }
  }
  this.o.db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created) VALUES(?,?,'review',?,?,?)")
   .run(id,this.deliveryRoute(notice.session_key)!.channel,JSON.stringify(payload),status,Date.now());
  this.kick();return {status:'accepted',queued_for_main:true,event_id:id};
 }
 enqueueTeam(d:any,source:any){
  const id=String(d.receiver_key),old=this.o.db.prepare('SELECT id FROM main_turns WHERE id=?').get(id);
  if(old)return {event_id:id};
  const origin=JSON.parse(source.origin),route=this.accepts(String(origin.project),String(origin.channel))?this.deliveryRoute(String(origin.channel))!.channel:'internal:main';
  const plan=d.plan_id&&this.o.db.prepare('SELECT decision FROM team_route_plans WHERE plan_id=?').get(d.plan_id);
  const reason=plan?parse(plan.decision).routing_reason:undefined;
  const notice={notification_id:source.message_id,project:this.o.project,session_key:route,kind:source.kind,task_id:source.source_task_id,task_revision:source.source_revision,
    message:d.message,background:d.background,attachments:this.snapshot(JSON.parse(d.attachments)),team:true,...(typeof reason==='string'?{routing_reason:reason}:{})};
  const payload={notice,delivery_ids:[Number(d.delivery_id)],delivered:[],fingerprint:source.payload_digest};
  this.o.db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created) VALUES(?,?,'review',?,'pending',?)").run(id,route,JSON.stringify(payload),Date.now());
  this.kick();return {event_id:id};
 }
 confirmTurn(id:string,batch?:NativeReceiptBatch){
  const row=this.o.db.prepare('SELECT payload FROM main_turns WHERE id=?').get(id);if(!row)return;
  const state=this.o.db.prepare('SELECT session_file,session_id FROM main_state WHERE id=1').get();if(!state?.session_file)return;
  const deliveries=(parse(row.payload).delivery_ids||[]).map((delivery:number)=>this.o.db.prepare('SELECT * FROM team_deliveries WHERE delivery_id=?').get(delivery)).filter((d:Frame)=>d&&d.status!=='delivered');
  const reader=batch||new NativeReceiptBatch(deliveries.map((d:Frame)=>({...d,target_session:d.target_session||state.session_file})));
  for(const d of deliveries){
   if(String(d.receiver_key).startsWith('event:')){
    try{const ctx=this.executionContexts.read(id);if(ctx.session_id&&ctx.session_id!==state.session_id)continue;}catch{if(this.o.db.prepare('SELECT status FROM main_turns WHERE id=?').get(id)?.status!=='pending')continue;}
   }
   // Bind once. Later session switches must never redirect receipt recovery.
   if(d.target_session&&d.target_session!==state.session_file)continue;
   this.o.db.prepare('UPDATE team_deliveries SET target_session=COALESCE(target_session,?),executor=? WHERE delivery_id=?').run(state.session_file,'main',d.delivery_id);
   let receipt=reader.inspect({...d,target_session:state.session_file},'main');
   if(!receipt&&String(d.receiver_key).startsWith('event:')&&this.o.db.prepare('SELECT source FROM team_route_plans WHERE plan_id=?').get(d.plan_id)?.source==='migration'){
    try{receipt=reader.legacy({file:String(state.session_file),ctx:this.executionContexts.read(id),notice:parse(row.payload).notice});}catch(error){if((error as Error).message!=='execution_context_missing')throw error;}
   }
   if(receipt)this.team.ack(Number(d.delivery_id),receipt);
  }
 }
 private visible(peer:Peer|undefined,frame:Frame){
  if(!peer)return;
  if(frame.type==='extension_ui_request'){
   if(peer.socket.destroyed){
    if(['select','confirm','input','editor'].includes(frame.method))void this.o.runner.control({type:'extension_ui_response',id:frame.id,cancelled:true}).catch(()=>{});
    return;
   }
   if(['select','confirm','input','editor'].includes(frame.method))this.active?.ui.add(String(frame.id));
   peer.send(frame);return;
  }
  if(frame.type==='agent_start')peer.send(frame);
 }
 // Model turns and network sends are independent, within the same broker.
 kick(){
  if(this.stopping)return;
  this.deliverReady();
  if(!this.pumping&&!this.scheduled){this.scheduled=true;queueMicrotask(()=>{this.scheduled=false;if(!this.stopping)void this.pump();});}
 }
 private approve(id:string,payload:Frame,result?:string,kind?:string,nativeResult=result){
  const db=this.o.db;db.exec('BEGIN IMMEDIATE');
  try{
   if(this.active?.id!==id)throw Error('execution_turn_not_active');
   this.steer.approve(id,nativeResult);
   const route=this.route(String(db.prepare('SELECT route FROM main_turns WHERE id=?').get(id)?.route));
   const catalog=route?.delivery==='catalog';
   if(catalog&&payload.decision.attachment_ids.length)throw new NoticeError('main_catalog_attachments_unsupported');
   if(catalog&&payload.decision.send)payload.delivered=['text'];
   const ctx=this.executionContexts.read(id);
   this.notifications.commit(ctx,payload,payload.decision);
   this.artifacts.publish(ctx,payload.decision.artifact_publications||[]);
   const message_ids:string[]=[];
   for(const [index,m] of (payload.decision.team_messages||[]).entries()){
    const related=(payload.delivery_ids||[]).map((delivery:number)=>String(db.prepare('SELECT message_id FROM team_deliveries WHERE delivery_id=?').get(delivery)!.message_id));
    const attachments=(this.attachmentPool(payload)).filter((a:any)=>m.attachment_ids.includes(a.id));
    const message=this.team.accept({producer_key:eventKey('main-result',ctx.session_id||id,ctx.turn_id||id,index),sender_kind:'main',execution_context_id:id,origin:ctx.origin,kind:'message',background:m.background,message:m.message,attachments,
     related_message_ids:related,in_reply_to:related.length===1?related[0]:undefined});
    if(m.work)putWorkOrder(db,'message:'+message,m.work,attachments);
    this.delegations.stage(message,id,payload);message_ids.push(message);
   }
   payload.message_ids=message_ids;
   const manager=this.o.ihubManager,routeId=iHubManagerRoute(payload.notice);
   const draft=payload.ihub_management as IHubManagerDraft|undefined;
   if(manager&&(draft||routeId)){
    if(draft&&draft.authority_version!==this.steer.get(id)?.version)throw Error('ihub_manager_authority_stale');
    const revision=draft?.replacement&&manager.topology.replace(draft.replacement.revision,draft.replacement.nodes).revision;
    const decision:IHubManagerDecision|undefined=routeId?(draft?.decision??{kind:'blocked',reason:'main 未给出可执行的 iHub 路由建议。'}):undefined;
    if(routeId&&decision)manager.resolve(routeId,decision);
    payload.ihub_manager_outcome={topology_revision:revision,route_id:routeId,decision};
    delete payload.ihub_management;
   }
   const committed=db.prepare("UPDATE main_turns SET kind=COALESCE(?,kind),status=?,payload=?,result=?,attempts=0,due=0,error=NULL,approved=(SELECT COALESCE(MAX(approved),0)+1 FROM main_turns) WHERE id=? AND status='running'")
    .run(kind||null,payload.decision.send?(catalog?'delivered':'decided'):message_ids.length||payload.ihub_manager_outcome?'completed':'suppressed',JSON.stringify(payload),result||null,id);
   if(Number(committed.changes)!==1)throw new NoticeError('main_approval_conflict');
   this.notifications.reconcile();
   this.steer.approved(id);
   db.exec('COMMIT');
  }catch(error){db.exec('ROLLBACK');throw error;}
 }
 private fault(row:Frame,payload:Frame){
  // An unbound review has no recipient for a failure summary either. Keep its
  // failed record for inspection instead of creating another unbound review.
  if(row.route==='internal:main'||payload.system_fault_of||payload.notice?.failure_of||payload.notice?.notice_failure_of||!this.route(String(row.route)))return;
  const source=payload.notice?.notification_id&&this.team.get(payload.notice.notification_id);
  if(source?.sender_kind==='broker'&&source.kind==='control_fault')return;
  const id=this.team.accept({producer_key:eventKey('main-fault',row.id),sender_kind:'broker',origin:{role:'front',project:this.o.project,channel:String(row.route)},kind:'control_fault',
   background:'main回合或外部投递故障；原记录 '+row.id,message:'有一条回复或任务通知未能完成，记录和已有成果已保留，需要检查后重试。',dispatch_class:'internal_bound',trusted_target:{target_kind:'main',target_id:'main'}});
  const plan=this.team.acceptPlan(id,{deliveries:[{target_kind:'main',target_id:'main',background:'故障记录 '+row.id,message:String(this.team.get(id)!.message)}],task_actions:[]},'bound',{failure_of:row.id});
  const d=this.o.db.prepare('SELECT * FROM team_deliveries WHERE plan_id=?').get(plan)!;
  const ack=this.enqueueTeam(d,this.team.get(id));
  const stored=this.o.db.prepare('SELECT payload FROM main_turns WHERE id=?').get(ack.event_id)!;
  const p=parse(stored.payload);p.notice.failure_of=row.id;this.o.db.prepare('UPDATE main_turns SET payload=? WHERE id=?').run(JSON.stringify(p),ack.event_id);
 }
 private failureReply(row:Frame,message:string){
  // Reuse the existing delivery queue, keeping the failed model turn separate.
  const catalog=this.route(String(row.route))?.delivery==='catalog';
  const payload={system_fault_of:row.id,execution_status:'failed',decision:{send:true,message,attachment_ids:[]},delivered:catalog?['text']:[]};
  this.o.db.prepare("INSERT OR IGNORE INTO main_turns(id,route,kind,payload,status,created,approved) VALUES(?,?,'reply',?,?,?,(SELECT COALESCE(MAX(approved),0)+1 FROM main_turns))").run(String(row.id)+':failure',row.route,JSON.stringify(payload),catalog?'delivered':'decided',Date.now());
 }
 status(id:string):Frame|undefined;
 status():Frame[];
 status(id?:string):Frame|Frame[]|undefined{
  if(!id)return [...this.o.db.prepare("SELECT id,route,kind,status,error,attempts,due FROM main_turns WHERE status IN ('failed','interrupted') ORDER BY created LIMIT 50").all(),...this.o.db.prepare("SELECT 'notification:'||id AS id,route,'notification' AS kind,state AS status,error,attempts,due FROM main_notification_outbox WHERE state IN ('failed','uncertain') ORDER BY id LIMIT 50").all()];
  if(/^notification:\d+$/.test(id)){const row=this.notifications.status(Number(id.slice(13)));return row?{...row,id,status:row.state}:undefined;}
  const row=this.o.db.prepare('SELECT * FROM main_turns WHERE id=?').get(id);if(!row)return;
  const input=this.o.db.prepare('SELECT execution_id,runtime_epoch,version,status,batch_id FROM main_inputs WHERE input_id=? ORDER BY seq DESC LIMIT 1').get(id);
  return {...row,team_messages:parse(row.payload).message_ids||[],delivery_ids:parse(row.payload).delivery_ids||[],...(input?{steer_input:input,steer_execution:this.steer.get(String(input.execution_id))}: {})};
 }
 reconcile(){if(this.active)throw Error('main_execution_still_active');this.steer.recover();this.kick();return {blocked:this.steer.blocked()};}
 retry(id:string){
  if(/^notification:\d+$/.test(id)){const result=this.notifications.retry(Number(id.slice(13)));this.kick();return result;}
  const row=this.o.db.prepare("SELECT * FROM main_turns WHERE id=? AND status='failed'").get(id);
  if(!row)return {retried:false};
  const payload=parse(row.payload);
  if(!payload.decision)return {retried:false,error:'main_turn_not_replayable'};
  this.o.db.prepare("UPDATE main_turns SET status='decided',attempts=0,due=0,error=NULL WHERE id=?").run(id);
  this.kick();return {retried:true};
 }
 private retryLater(){
  const main=Number(this.o.db.prepare("SELECT MIN(due) AS due FROM main_turns WHERE status IN ('pending','decided') AND due>?").get(Date.now())?.due);
  const due=Math.min(...[main,this.notifications.nextDue()].filter((value):value is number=>!!value));
  if(Number.isFinite(due)){
   if(this.wake)clearTimeout(this.wake);
   this.wake=setTimeout(()=>this.kick(),Math.max(1,due-Date.now()));this.wake.unref();
  }
 }
 private deliverReady(){
  if(this.stopping)return;
  this.notifications.reconcile();
  for(const fault of this.notifications.faults()){
   const id=Number(fault.id),source=parse(fault.origin),key=this.notifications.faultKey(fault.kind,id,fault.error);
   this.notifications.reported(fault.kind,id);
   try{this.fault({id:key,route:source.channel},{});}catch(error){this.notifications.reported(fault.kind,id,false);throw error;}
  }
  const primary=new Set<string>(),extra=new Set<string>(),blocked=new Set<string>();
  const ready:{lane:string;created:number;main?:Frame;notification?:NotificationDelivery}[]=[];
  for(const row of this.o.db.prepare("SELECT * FROM main_turns WHERE status IN ('decided','sending') ORDER BY approved,created,rowid").all()){
   const lane=this.route(String(row.route))?.origin||String(row.route);
   if(primary.has(lane))continue;primary.add(lane);
   if(row.status==='sending'){blocked.add(lane);continue;}
   if(Number(row.due)>Date.now()){this.retryLater();continue;}
   ready.push({lane,created:Number(row.created),main:row});
  }
  for(const row of this.notifications.pending()){
   if(row.due>Date.now()){this.retryLater();continue;}
   if(extra.has(row.target))continue;extra.add(row.target);
   ready.push({lane:row.target,created:row.created,notification:row});
  }
  ready.sort((a,b)=>a.created-b.created||Number(!!b.main)-Number(!!a.main));
  for(const candidate of ready){
   const {lane}=candidate;if(this.sends.has(lane)||blocked.has(lane))continue;
   if(this.sends.size>=3)break;
   let send:Promise<void>;
   if(candidate.main){
    const row=candidate.main;
    if(!this.o.db.prepare("UPDATE main_turns SET status='sending' WHERE id=? AND status='decided'").run(row.id).changes)continue;
    send=this.deliverOne(row);
   }else{
    if(!this.notifications.start(candidate.notification!))continue;
    send=this.deliverNotification(candidate.notification!);
   }
   const work=send.finally(()=>{this.sends.delete(lane);this.deliverReady();});this.sends.set(lane,work);
  }
 }
 private async deliverNotification(row:NotificationDelivery){
  let release:ActivityRelease|undefined,sent=false;
  try{
   release=await this.o.hostActivity?.acquire('delivery');
   if(!this.notifications.valid(row)){this.o.db.prepare("UPDATE main_notification_outbox SET state='obsolete',updated=? WHERE id=?").run(Date.now(),row.id);return;}
   await this.o.deliver(row.route,row.message,[]);sent=true;this.notifications.delivered(row.id);
  }catch(error){
   const cause=(error as {cause?:{code?:string}}).cause;
   const uncertain=sent||(error as Error).message==='channel_delivery_unconfirmed'||!!cause&&!['ENOENT','ECONNREFUSED','ENOTFOUND'].includes(cause.code||'');
   const terminal=uncertain||permanentNoticeError(error)||row.attempts+1>=RETRY_LIMIT;
   this.notifications.failed(row,error,terminal,terminal?0:Date.now()+retryDelay(row.attempts+1),uncertain);
   if(!terminal)this.retryLater();
  }finally{release?.();}
 }
 private async deliverOne(row:Frame){
  const id=String(row.id),payload=parse(row.payload);
  let release:ActivityRelease|undefined;
  try{
   release=await this.o.hostActivity?.acquire('delivery');
   const route=this.route(String(row.route));if(!route)throw new NoticeError('invalid_delivery_route');
   const valid=()=>!payload.notice||this.current(payload.notice,true);
   const obsolete=()=>{this.o.db.prepare("UPDATE main_turns SET status='superseded' WHERE id=?").run(id);};
   if(!valid()){obsolete();return;}
   // Recovery may find a previously approved catalog row in the delivery queue.
   // Persisted text is its receipt; it must never fall through to Connect.
   if(route.delivery==='catalog'){
    if(payload.decision.attachment_ids.length)throw new NoticeError('main_catalog_attachments_unsupported');
    payload.delivered=payload.decision.message?['text']:[];
    this.o.db.prepare("UPDATE main_turns SET status='delivered',payload=?,error=NULL WHERE id=?").run(JSON.stringify(payload),id);return;
   }
   const commit=(part:string)=>{payload.delivered.push(part);this.o.db.prepare('UPDATE main_turns SET payload=? WHERE id=?').run(JSON.stringify(payload),id);};
   const decision=payload.decision;
   if(decision.message&&!payload.delivered.includes('text')){await this.o.deliver(route.channel,decision.message,[]);commit('text');}
   for(const aid of decision.attachment_ids){
    if(payload.delivered.includes(aid))continue;
    if(!valid()){obsolete();return;}
    const attachment=(this.attachmentPool(payload)).find((a:Frame)=>a.id===aid);
    if(!attachment||hash(readFileSync(attachment.path))!==attachment.sha256)throw new NoticeError('attachment_snapshot_changed');
    await this.o.deliver(route.channel,'',[attachment]);commit(aid);
   }
   this.o.db.prepare("UPDATE main_turns SET status='delivered',error=NULL WHERE id=?").run(id);
  }catch(error){
   const attempts=Number(row.attempts)+1,terminal=permanentNoticeError(error)||attempts>=RETRY_LIMIT;
   this.o.db.prepare('UPDATE main_turns SET status=?,error=?,attempts=?,due=? WHERE id=?').run(terminal?'failed':'decided',String((error as Error).message).slice(0,500),attempts,terminal?0:Date.now()+retryDelay(attempts),id);
   if(terminal)this.fault(row,payload);else this.retryLater();
  }finally{release?.();}
 }
 private aggregate(row:Frame){
  const payload=parse(row.payload),n=payload.notice;
  if(row.kind!=='review'||n.kind!=='progress'||!n.task_id||!Number.isSafeInteger(n.task_revision)||n.attachments?.length||payload.review_started)return payload;
  const event_ids=[n.notification_id],members:Frame[]=[];
  let message=n.message;
  for(const candidate of this.o.db.prepare("SELECT id,payload FROM main_turns WHERE kind='review' AND status='pending' AND due<=? AND id!=? ORDER BY created,rowid").all(Date.now(),row.id)){
   const p=parse(candidate.payload),other=p.notice;
   if(p.review_started||other.kind!=='progress'||other.attachments?.length||other.task_id!==n.task_id||other.task_revision!==n.task_revision||other.project!==n.project||other.session_key!==n.session_key||other.notification_policy!==n.notification_policy)continue;
   const joined=message+'\n\n'+other.message;
   if(joined.length>NOTICE_TEXT_LIMIT)break;
   message=joined;event_ids.push(other.notification_id);members.push(candidate);payload.delivery_ids=[...(payload.delivery_ids||[]),...(p.delivery_ids||[])];
  }
  payload.notice={...n,message,event_ids};payload.review_started=true;
  this.o.db.exec('BEGIN IMMEDIATE');
  try{
   for(const member of members){const p=parse(member.payload);p.batch_id=row.id;this.o.db.prepare("UPDATE main_turns SET status='batched',payload=? WHERE id=?").run(JSON.stringify(p),member.id);}
   this.o.db.prepare('UPDATE main_turns SET payload=? WHERE id=?').run(JSON.stringify(payload),row.id);
   this.o.db.exec('COMMIT');
  }catch(error){this.o.db.exec('ROLLBACK');throw error;}
  return payload;
 }
 private async pump(){
  this.pumping=true;
  try{
   while(!this.stopping){
    // An unconsumed native append must not leak into a new run as if it were
    // ordinary history. Keep accepting inputs, but quarantine this main until
    // its ambiguous native batch has been reconciled.
    if(this.steer.blocked())return;
    const user=this.o.db.prepare("SELECT * FROM main_turns WHERE kind IN ('user','scheduled') AND status='pending' AND due<=? ORDER BY kind='scheduled',rowid LIMIT 1").get(Date.now());
    const review=this.o.db.prepare("SELECT * FROM main_turns WHERE kind='review' AND status='pending' AND due<=? ORDER BY created,rowid LIMIT 1").get(Date.now());
    const row=review&&(!user||this.userBurst>=3||Date.now()-Number(review.created)>=30000)?review:user||review;
    if(!row)return;
    if(row.kind!=='review')this.userBurst++;else this.userBurst=0;
    const id=String(row.id),payload=this.aggregate(row),route=this.route(String(row.route))!;
    const scheduled=row.kind==='scheduled',input=row.kind==='user'||scheduled;
    if(row.kind==='review'&&!payload.notice.team&&!this.current(payload.notice)){
     this.o.db.prepare("UPDATE main_turns SET status='superseded' WHERE id=?").run(id);continue;
    }
    const owner=this.owners.get(id),peer=owner?.deferred?undefined:owner;
    const deferred=payload.reply_mode==='deferred';
    let failure:string|undefined;
    let runStatus:'completed'|'failed'='failed',runError:unknown,cancelled=false;
    this.active={id,peer:owner,ui:new Set()};
    try{
     this.o.db.prepare("UPDATE main_turns SET status='running' WHERE id=?").run(id);
     const mode=input?'user':'review';
     const execution=this.executionContexts.create(id,{channel:route.origin,project:this.o.project,role:'front'},mode);
     this.executionContexts.startMain(id);
     if(this.o.steer&&row.kind==='user')this.steer.start(id,route.channel,payload.accepted_time_valid===false?NaN:Number(row.created));
     const n=payload.notice;
     if(n?.task_id&&n.task_revision&&this.o.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tasks'").get()&&this.o.db.prepare('SELECT 1 FROM tasks WHERE id=? AND revision=?').get(n.task_id,n.task_revision))this.executionContexts.bindReviewTask(id,n.task_id,n.task_revision);
     const facts=n&&{external_delivery_allowed:route.channel!=='internal:main',kind:n.kind,message:n.message,...(n.task_id?{task_id:n.task_id}:{}),...(n.event_ids?{event_ids:n.event_ids}:{}),attachments:n.attachments.map((a:Frame)=>({id:a.id,kind:a.kind,name:a.name,mime:a.mime}))};
     const envelopes=(payload.delivery_ids||[]).map((delivery:number)=>deliveryText(this.o.db.prepare('SELECT * FROM team_deliveries WHERE delivery_id=?').get(delivery))).join('\n\n');
     const nativeResult=payload.native_interaction_result;
     const nativeNote=nativeResult?.handled?'\n\n[BERNARD_NATIVE_REPLY_RESULT]\n'+JSON.stringify(nativeResult)+'\n此结果由已认证的真人输入入口产生。accepted=true仅表示已将该答复交还仍存活的原生回调，不表示操作已执行或任务完成；失败应说明该请求不可用。不要对此答复再次派单、恢复任务或自行批准其他请求。':'';
     const deliveryNote=route.channel==='internal:main'?'\n[BERNARD_MAIN_DELIVERY]\n本轮没有绑定外部收件渠道，只能在原授权内进行内部协调；不选择外发附件，最终只输出NO_REPLY。不得猜测收件人或沿用其他轮次的渠道。':route.delivery==='catalog'?'\n[BERNARD_MAIN_DELIVERY]\n本轮回复由独立 Webchat 读取已批准正文，写入后即可交付，不经过 Connect 或 IM。本渠道不发送通用附件，不选择attachment_ids；正式产物通过bernard_artifacts保存并用main_actions.artifact_publications批准，正文可给出稳定href供阅读和下载。':'';
     const ihubManager=!!this.o.ihubManager&&iHubManagerAllowed(row.kind,payload);
     const ihubRoute=iHubManagerRoute(n);
     const ihubNote=ihubManager&&ihubRoute?'\n[BERNARD_IHUB_MANAGER_REVIEW]\n这是 broker 绑定的路由待裁决回合。请为本事项给出建议，建议将由 sRouter 执行。':'';
     const prompt=(envelopes?envelopes+'\n\n':'')+(input?payload.message+readingContextNote(payload.readingContext)+nativeNote+deliveryNote:this.reviewRules+deliveryNote+ihubNote+'\n'+JSON.stringify({...facts,background:n.background}));
     const streaming=row.kind==='user'&&this.streamRoute(route);
     if(streaming)this.stream.begin(id);
     this.o.prepare(route,prompt,{id,mode,execution,...(scheduled?{scheduled:true as const}:{}),...(ihubManager?{ihubManager:true as const}:{})});
     const text=await this.o.runner.run({type:'prompt',message:prompt,images:payload.images||[]},frame=>{
      if(frame.type==='agent_start'&&this.active?.id===id){
       this.active.started=true;
       // Cancellation can race initial Pi startup. Do not send abort before
       // prompt acceptance and then accidentally start an uncancelled prompt.
       if(this.active.cancelRequested&&!this.active.cancelPromise){this.active.cancelPromise=this.o.runner.control({type:'abort'});void this.active.cancelPromise.catch(()=>{});}
      }
      if(frame.type==='agent_settled'&&this.active?.id===id)this.active.settled=true;
      if(streaming&&this.stream.matches(id))this.stream.activity(frame);
      if(frame.type==='agent_end'){
       const last=(frame.messages||[]).filter((m:Frame)=>m.role==='assistant').at(-1);
       if(last?.errorMessage||['error','aborted'].includes(last?.stopReason))failure=replyFailure(last.errorMessage||last.stopReason);
       else if(last)failure=undefined;
      }
      if(row.kind==='user'&&!deferred)this.visible(peer,frame);
      if((row.kind!=='user'||deferred)&&frame.type==='extension_ui_request'&&['select','confirm','input','editor'].includes(frame.method))void this.o.runner.control({type:'extension_ui_response',id:frame.id,cancelled:true}).catch(()=>{});
     });
     if(this.active?.cancelRequested)throw Error(this.active.settled?'main_turn_cancelled':'main_cancel_unconfirmed');
     const assembled=this.o.validatePrompt?.(id)||{ok:true,session_id:'',turn_id:''};
     if(!this.o.validatePrompt||!assembled.ok)this.executionContexts.assembled(id,assembled.session_id,assembled.turn_id,assembled.ok);
     if(!assembled.ok||failure||this.executionContexts.read(id).prompt_status!=='ready')throw new NoticeError('main_prompt_or_turn_failed');
     this.confirmTurn(id);
     // Actions may have been staged by native tool calls during this run.
     const latest=parse(this.o.db.prepare('SELECT payload FROM main_turns WHERE id=?').get(id)!.payload);
     payload.actions=latest.actions;payload.actions_version=latest.actions_version;payload.actions_required=latest.actions_required;
     payload.ihub_management=latest.ihub_management;
     payload.attachments=latest.attachments;
     const handedOff=scheduled&&this.hasScheduledHandoff(id);
     const finalText=handedOff?'NO_REPLY':streaming?this.stream.finalText(id,text):text;
     payload.decision=parseMainDecision(finalText,this.attachmentPool(payload),latest.actions||{});
     if(scheduled&&!handedOff&&!payload.decision.send)throw new NoticeError('scheduled_main_handoff_required');
     if(payload.decision.send&&route.channel==='internal:main')throw new NoticeError('main_external_route_unbound');
     payload.delivered=[];
     if(row.kind==='review'&&!payload.notice.team&&!this.current(payload.notice))throw new NoticeError('main_event_became_obsolete');
     const disconnected=deferred||!peer||peer.socket.destroyed;
     // Connected conversation clients receive only the validated complete body.
     // Mark its text in the same durable decision before emitting the event.
     if(row.kind==='user'&&!disconnected&&payload.decision.send)payload.delivered.push('text');
     this.approve(id,payload,finalText,row.kind==='user'&&payload.decision.send?'reply':undefined,text);
     if(streaming)this.stream.complete(id,true,payload.decision.send);
     runStatus='completed';
     if(row.kind==='user'&&!disconnected){
      peer.send({type:'agent_end',messages:payload.decision.send?[{role:'assistant',content:[{type:'text',text:payload.decision.message}],stopReason:'stop'}]:[]});
      peer.send({type:'agent_settled'});
     }
     this.deliverReady();
    }catch(error){
     cancelled=!!this.active?.cancelRequested&&this.active.settled===true;
     if(row.kind==='user'&&this.streamRoute(route))this.stream.complete(id,false,true,cancelled);
     runError=error;
     // A saved decision, including silence, is immutable even if event emission fails.
     const saved=this.o.db.prepare('SELECT approved FROM main_turns WHERE id=?').get(id);
     if(Number(saved?.approved)>0){runStatus='completed';runError=undefined;continue;}
     if(cancelled){
      this.o.db.prepare("UPDATE main_turns SET status='cancelled',error='main_turn_cancelled',due=0 WHERE id=? AND status='running'").run(id);
      continue;
     }
     this.o.db.prepare("UPDATE main_turns SET status='failed',error=?,attempts=attempts+1,due=0 WHERE id=? AND status='running'").run(String((error as Error).message).slice(0,500),id);
     if(input&&deferred&&(!scheduled||!this.hasScheduledHandoff(id))){
      // Fault feedback is separate from a model decision, never a false silent success.
      payload.failure_message=failure||replyFailure(error);
      this.o.db.prepare('UPDATE main_turns SET payload=? WHERE id=?').run(JSON.stringify(payload),id);
      this.failureReply(row,payload.failure_message);this.deliverReady();
     }
     if(row.kind==='user'&&!deferred){
      peer?.send({type:'agent_end',messages:[{role:'assistant',content:[],stopReason:'error',errorMessage:failure||replyFailure(error)}]});
      peer?.send({type:'agent_settled'});
     }else if(!deferred)this.fault(row,payload);

    }finally{
     this.steer.finish(id,runStatus==='completed',cancelled);
     const execution=this.stream.trace(id);
     if(execution){
      // Persist only the already constructed public whitelist, alongside the
      // existing turn. Never store native args/results as a browser trace.
      for(const target of [id,...this.o.db.prepare("SELECT input_id FROM main_inputs WHERE execution_id=? AND version>1 AND status!='fallback'").all(id).map(input=>String(input.input_id))]){
       const stored=this.o.db.prepare('SELECT payload FROM main_turns WHERE id=?').get(target);if(!stored)continue;
       this.o.db.prepare('UPDATE main_turns SET payload=? WHERE id=?').run(JSON.stringify({...parse(stored.payload),execution}),target);
      }
     }
     for(const input of this.o.db.prepare("SELECT input_id FROM main_inputs WHERE execution_id=? AND version>1 AND status!='fallback'").all(id)){
      const recipient=this.owners.get(String(input.input_id));
      if(recipient&&!recipient.deferred&&!recipient.socket.destroyed){
       recipient.send({type:'agent_end',request_id:input.input_id,messages:runStatus==='completed'&&payload.decision?.send?[{role:'assistant',content:[{type:'text',text:payload.decision.message}],stopReason:'stop'}]:runStatus==='completed'?[]:[{role:'assistant',content:[],stopReason:'error',errorMessage:replyFailure(runError)}]});
       recipient.send({type:'agent_settled',request_id:input.input_id});
      }
      this.owners.delete(String(input.input_id));
     }
     this.executionContexts.bindMainFile(id);this.executionContexts.finishRun(id,runStatus,runError);this.owners.delete(id);this.active=undefined;
    }
   }
  }finally{this.pumping=false;}
 }
 async close(){this.stopping=true;if(this.wake)clearTimeout(this.wake);for(const peer of this.peers.values())peer.socket.destroy();await this.o.runner.close();await Promise.allSettled(this.sends.values());}
}

export function connectDelivery(socketPath:string,project:string){
 return async(route:string,message:string,attachments:Frame[])=>{
  const images:Frame[]=[],files:Frame[]=[];
  for(const a of attachments)(a.kind==='image'?images:files).push({Data:readFileSync(a.path).toString('base64'),FileName:a.name,MimeType:a.mime});
  await new Promise<void>((resolve,reject)=>{
   const req=request({socketPath,path:'/send',method:'POST',timeout:10000,headers:{'Content-Type':'application/json'}},res=>{
    let data='';res.setEncoding('utf8');res.on('data',b=>{data+=b;if(data.length>65536)req.destroy();});
    res.on('end',()=>{try{if(res.statusCode!==200||parse(data).status!=='ok')throw Error();resolve();}catch{reject(Error('channel_delivery_unconfirmed'));}});
   });req.on('error',cause=>reject(new Error('channel_delivery_unavailable',{cause})));req.on('timeout',()=>req.destroy());
   req.end(JSON.stringify({project,session_key:route,message,images,files}));
  });
 };
}
