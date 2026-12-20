import {reviewAudience} from './review-audience.ts';
import {attachAcpAgent,type AcpParentText} from './acp-agent.ts';
import {acpOutcome,acpParentText} from './acp-catalog.ts';
import {withheldReply} from './public-reply-filter.mjs';
import {MainActivity} from './main-activity.ts';
import {recordBranchActivity} from './display-events.ts';
import {MainPublication} from './main-publication.ts';
import type {createBranchActivity} from './branch-activity.ts';
import {Artifacts,resolveArtifactCandidateSources} from './artifacts.ts';
import {Documents,type DocumentAudience} from './documents.ts';
import {ReadingContextService} from './reading-context.ts';
import {visibleWebchatRange} from './webchat-message-range.mjs';
import {readingReference,readingContextNote} from './artifact-reader.mjs';
import type {HostActivity,ActivityRelease} from './host-activity.ts';
import {putWorkOrder} from './work-orders.ts';
import {TeamMessages,canonical,eventKey,transaction} from './team-messages.ts';
import {deliveryText,NativeReceiptBatch,nativeFileVersion} from './team-receiver.ts';
import type {DatabaseSync} from 'node:sqlite';
import type {Socket} from 'node:net';
import {createInterface} from 'node:readline';
import {createHash,randomUUID} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {join,basename} from 'node:path';
import {request} from 'node:http';
import type {Frame,MainRunner} from './main-pi.ts';
import {parseMainDecision,parseMainActions,type MainTeamMessage} from './main-decision.ts';
import {MainNotifications,type NotificationDelivery} from './main-notifications.ts';
import {safeErrorText} from '../src/tool-errors.ts';
import {ExecutionContexts,type ExecutionBinding} from './execution-context.ts';
import {DEFAULT_STEER_WINDOW_MS,MainSteer,type SteerWindowMs} from './main-steer.ts';
import {MainDelegations} from './main-delegation.ts';
import {conversationCommand,conversationFrame} from './conversation-protocol.ts';
import {createWebInputStore,projectWebInputForMain,WEB_INPUT_BATCH,WEB_INPUT_SHA} from './webchat-attachments.mjs';
import {inspectAttachments,validateNoticeText,NoticeError,permanentNoticeError,NOTICE_TEXT_LIMIT,RETRY_LIMIT,retryDelay} from './notice-contract.ts';
import {parseProfileCommand,type ProfileCommand,type ProfileCommandResult,type ProfileSwitchContext,type ProfileSwitchOutcomeNotice} from './profile-switch.ts';
import {parseGoogleLoginCommand,type GoogleLoginCommand,type GoogleLoginCommandResult,type GoogleLoginContext,type GoogleLoginOutcomeNotice} from './google-login.ts';

type Route={channel:string;origin:string;delivery?:'catalog'|'upstream'};
type Peer={id:string;socket:Socket;route:Route;deferred:boolean;send:(frame:Frame)=>void};
export type MainNotice={notification_id:string;project:string;session_key:string;message:string;kind:string;task_id?:string;task_revision?:number;notification_policy?:string;failure_of?:string;notice_failure_of?:string;attachments?:Frame[]};
type ScheduledRequest={project:string;channel:string;title:string;task:string};
type UpstreamBinding={work_id:string;parent_instance_id:string;parent_task_id:string;parent_revision:number;kind?:string;original_request?:string;origin_scope?:string;source_kind?:'upstream_bernard'|'a2a';peer_name?:string};
type Options={hostActivity?:HostActivity;activity?:boolean;db:DatabaseSync;root:string;attachmentRoot?:string;token:string;project:string;routes:Route[];runner:MainRunner;steer?:boolean;steerWindow?:SteerWindowMs;now?:()=>number;prepare:(route:Route,prompt:string,binding:{id:string;mode:'user'|'review';execution:ExecutionBinding;historyScope:string;parentBound:boolean;scheduled?:true;upstream?:UpstreamBinding;readingReference?:{artifactId:string;revision:number}})=>void;
 validatePrompt?:(id:string)=>{ok:boolean;session_id:string;turn_id:string};
 webInput?:{authority:()=>{subject:string}|undefined};
 onUpstreamApproved?:(turnId:string,routeChannel:string,finalText:string,isReview:boolean)=>void;
 onUpstreamReview?:(turnId:string,routeChannel:string,taskId?:string)=>{work_id:string}|undefined;
 onUpstreamFailed?:(turnId:string,routeChannel:string,error:string)=>void;
 deliver:(route:string,message:string,attachments:Frame[])=>Promise<void>;current?:(notice:MainNotice,approved?:boolean)=>boolean};
const hash=(s:string|Buffer)=>createHash('sha256').update(s).digest('hex');
const parse=(s:any)=>JSON.parse(String(s));
// Persist codes, never arbitrary provider/transaction exception text on failed execution.
const turnErrorCodes=new Set(['main_publication_invalid','main_publication_missing','main_publication_unsealed','main_publication_empty','main_publication_silent_delivery','main_publication_stale','main_external_route_unbound','main_catalog_attachments_unsupported','scheduled_main_handoff_required','scheduled_main_handoff_requires_silent','main_approval_conflict','main_event_became_obsolete','main_prompt_or_turn_failed','main_cancel_unconfirmed','main_turn_cancelled','web_input_changed','web_input_disabled','main_steer_approval_blocked','main_steer_actions_stale','main_steer_answer_mismatch']);
const turnErrorCode=(error:unknown)=>error instanceof Error&&turnErrorCodes.has(error.message)?error.message:'main_turn_failed';
const replyFailure=(error:unknown)=>{
 const message=error instanceof Error?error.message:String(error||'');
 if(message==='main_catalog_attachments_unsupported')return 'Webchat 当前仅支持文字，附件未发送。';
 if(message==='scheduled_main_handoff_required')return '定时工单未交办给 Broker。请检查本次工单的派单卡点。';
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
 inspectReceipt(d:any,batch=new NativeReceiptBatch([d])){
  const indexed=this.o.db.prepare('SELECT * FROM main_native_receipts WHERE delivery_id=?').get(d.delivery_id);
  if(indexed&&indexed.delivery_digest===hash(deliveryText(d))&&(!d.target_session||d.target_session===indexed.session_file))return {executor:'main',session_id:String(indexed.session_id),session_file:String(indexed.session_file),entry_id:String(indexed.entry_id)};
  return batch.inspect(d,'main');
 }
 sessionRef(){const state=this.o.db.prepare('SELECT session_file FROM main_state WHERE id=1').get();return state?.session_file?String(state.session_file):undefined;}
 receiptState(d:any){const ref=d.target_session||this.sessionRef();return ref?nativeFileVersion(ref):null;}
 private acceptedTurn(id:string){
  const row=this.o.db.prepare(`SELECT t.payload,COALESCE(c.session_file,CASE WHEN s.session_id=c.session_id THEN s.session_file END) AS session_file,c.session_id,c.turn_id,c.prompt_status
   FROM main_turns AS t JOIN execution_contexts AS c ON c.id=t.id LEFT JOIN main_state AS s ON s.id=1 WHERE t.id=? AND c.mode='review'`).get(id);
  if(row?.prompt_status!=='ready'||!row.session_file||!row.session_id||!row.turn_id)return;
  return {file:String(row.session_file),session:String(row.session_id),entry:String(row.turn_id),deliveries:new Set<number>(parse(row.payload).delivery_ids||[])};
 }
 private acceptedTurnForDelivery(d:any){
  const direct=this.acceptedTurn(String(d.receiver_key));if(direct?.deliveries.has(Number(d.delivery_id)))return {id:String(d.receiver_key),turn:direct};
  const row=this.o.db.prepare("SELECT t.id FROM main_turns AS t JOIN json_each(t.payload,'$.delivery_ids') AS j ON CAST(j.value AS INTEGER)=? WHERE t.kind='review' ORDER BY t.created DESC,t.rowid DESC LIMIT 1").get(d.delivery_id);
  if(!row)return;const turn=this.acceptedTurn(String(row.id));return turn?.deliveries.has(Number(d.delivery_id))?{id:String(row.id),turn}:undefined;
 }
 private acceptedReceipt(id:string,d:any,turn=this.acceptedTurn(id)){
  if(!turn||!turn.deliveries.has(Number(d.delivery_id)))return;
  return transaction(this.o.db,()=>{
   const digest=hash(deliveryText(d)),indexed=this.o.db.prepare('SELECT * FROM main_native_receipts WHERE delivery_id=?').get(d.delivery_id);
   if(indexed&&(indexed.delivery_digest!==digest||indexed.session_file!==turn.file||indexed.session_id!==turn.session||indexed.entry_id!==turn.entry))throw Error('main_native_receipt_changed');
   if(d.target_session&&String(d.target_session)!==turn.file){
    const prior=new NativeReceiptBatch([{...d,target_session:String(d.target_session)}]).inspect({...d,target_session:String(d.target_session)},'main');
    if(prior)throw Error('main_native_receipt_conflict');
    this.o.db.prepare('INSERT OR IGNORE INTO main_receipt_rebindings(delivery_id,from_session,to_session,context_id,created) VALUES(?,?,?,?,?)').run(d.delivery_id,String(d.target_session),turn.file,id,Date.now());
    this.o.db.prepare("UPDATE team_deliveries SET target_session=?,executor='main' WHERE delivery_id=? AND status!='delivered'").run(turn.file,d.delivery_id);
   }else this.o.db.prepare("UPDATE team_deliveries SET target_session=COALESCE(target_session,?),executor='main' WHERE delivery_id=? AND status!='delivered'").run(turn.file,d.delivery_id);
   this.o.db.prepare('INSERT OR IGNORE INTO main_native_receipts(delivery_id,delivery_digest,session_file,session_id,entry_id) VALUES(?,?,?,?,?)').run(d.delivery_id,digest,turn.file,turn.session,turn.entry);
   const receipt={executor:'main',session_id:turn.session,session_file:turn.file,entry_id:turn.entry};this.team.ack(Number(d.delivery_id),receipt);return receipt;
  });
 }
 reconcileTeamReceipts(limit=64){
  let repaired=0,conflicts=0;
  const rows=this.o.db.prepare(`SELECT * FROM team_deliveries WHERE target_kind='main' AND status IN ('pending','inflight','blocked')
   AND COALESCE(blocked_reason,'')!='main_receipt_conflict' ORDER BY delivery_id LIMIT ?`).all(limit);
  for(const d of rows){const accepted=this.acceptedTurnForDelivery(d);if(!accepted)continue;try{if(this.acceptedReceipt(accepted.id,d,accepted.turn))repaired++;}
   catch(error){conflicts++;this.o.db.prepare("UPDATE team_deliveries SET status='blocked',blocked_reason='main_receipt_conflict',error=?,due=0,updated=? WHERE delivery_id=? AND status!='delivered'").run(safeErrorText(error),Date.now(),d.delivery_id);}}
  return {repaired,conflicts,remaining:rows.length===limit};
 }
 private acpPeers=new Set<Socket>();
 private approvedListeners=new Set<(subject:string,text:string)=>void>();
 private parentTextListeners=new Set<(subject:string,id:string,review:boolean,item:AcpParentText)=>void>();
 private peers=new Map<string,Peer>();
 private owners=new Map<string,Peer>();
 private pumping=false;
 private scheduled=false;
 private userBurst=0;
 private sends=new Map<string,Promise<void>>();
 private wake?:ReturnType<typeof setTimeout>;
 private stopping=false;
 private active?:{id:string;publication?:MainPublication;parentTextClosed?:boolean;peer?:Peer;ui:Set<string>;errorReported?:boolean;cancelRequested?:boolean;started?:boolean;abortable?:boolean;settled?:boolean;cancelPromise?:Promise<Frame>};
 private webInputs:ReturnType<typeof createWebInputStore>;
 private o:Options;
 readonly activity:MainActivity;
 readonly executionContexts:ExecutionContexts;
 readonly team:TeamMessages;
 readonly steer:MainSteer;
 private readonly steerEnabled:boolean;
 private readonly steerRootLedger:boolean;
 readonly delegations:MainDelegations;
 readonly notifications:MainNotifications;
 readonly artifacts:Artifacts;
 readonly documents:Documents;readonly readingContexts:ReadingContextService;
 private dynamicRoutes=new Map<string,Route>();
 constructor(o:Options){
  if(o.routes.some(route=>route.delivery!==undefined&&route.delivery!=='catalog'&&route.delivery!=='upstream'))throw Error('invalid_main_route_delivery');
  this.o=o;this.webInputs=createWebInputStore(o.root);this.team=new TeamMessages(o.db);this.executionContexts=new ExecutionContexts(o.db);
  o.db.exec(`CREATE TABLE IF NOT EXISTS main_turns(id TEXT PRIMARY KEY,route TEXT NOT NULL,kind TEXT NOT NULL,payload TEXT NOT NULL,status TEXT NOT NULL,result TEXT,error TEXT,due INTEGER NOT NULL DEFAULT 0,created INTEGER NOT NULL);
   CREATE INDEX IF NOT EXISTS main_parent_text_request ON main_turns(json_extract(payload,'$.parentId')) WHERE kind='parent_text';
   CREATE TABLE IF NOT EXISTS main_state(id INTEGER PRIMARY KEY CHECK(id=1),session_file TEXT,session_id TEXT);
   CREATE TABLE IF NOT EXISTS main_routes(origin TEXT PRIMARY KEY,channel TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS main_native_receipts(delivery_id INTEGER PRIMARY KEY,delivery_digest TEXT NOT NULL,session_file TEXT NOT NULL,session_id TEXT NOT NULL,entry_id TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS main_receipt_rebindings(delivery_id INTEGER PRIMARY KEY,from_session TEXT NOT NULL,to_session TEXT NOT NULL,context_id TEXT NOT NULL,created INTEGER NOT NULL);
   CREATE INDEX IF NOT EXISTS team_delivery_main_recovery ON team_deliveries(target_kind,status,delivery_id);`);
  const steerWindow:SteerWindowMs=o.steerWindow!==undefined?o.steerWindow:o.steer?DEFAULT_STEER_WINDOW_MS:'off';
  this.steerEnabled=steerWindow!=='off';
  this.steerRootLedger=this.steerEnabled||((o.steerWindow==='off'||o.steer===false)&&!!o.validatePrompt);
  this.steer=new MainSteer(o.db,payload=>{
   if(payload.type==='attachment_prompt'){
    if(payload.webSubject!==this.webInputSubject())throw Error('web_input_disabled');
    try{return projectWebInputForMain(payload.message,this.webInputs.readBound(payload.webBatch,payload.webParts));}
    catch{throw Error('web_input_changed');}
   }
   return {message:String(payload.message||''),images:payload.images||[]};
  },undefined,steerWindow);this.steer.recover();
  this.activity=new MainActivity(this.steer.epoch,()=>this.webInputSubject(),o.activity!==false);
  this.executionContexts.recoverRuntime('main');
  this.delegations=new MainDelegations(o.db);
  for(const column of ['attempts','approved'])if(!o.db.prepare('PRAGMA table_info(main_turns)').all().some(c=>c.name===column))o.db.exec(`ALTER TABLE main_turns ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`);
  this.notifications=new MainNotifications(o.db,()=>this.o.routes);
  this.artifacts=new Artifacts(o.db);
  this.documents=new Documents(o.db,o.root,o.project,{visibleRange:input=>visibleWebchatRange(o.db,o.root,input)});this.readingContexts=new ReadingContextService({db:o.db,documents:this.documents,root:o.root,project:o.project,now:o.now});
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
 private teamMessageValidator?:(origin:any,messages:readonly MainTeamMessage[])=>void;
 private profileController?:{handleCommand:(cmd:ProfileCommand,ctx:ProfileSwitchContext)=>Promise<ProfileCommandResult>;triggerReload:()=>void};
 private profileInflight=new Set<string>();
 private googleLoginController?:{handleCommand:(cmd:GoogleLoginCommand,ctx:GoogleLoginContext)=>Promise<GoogleLoginCommandResult>};
 private googleLoginInflight=new Set<string>();
 setBranchActivity(read:NonNullable<MainIngress['branchActivity']>){this.branchActivity=read;}
 /** Display-only: ask the current Webchat audience to re-read the branch panel. Carries no task identity or text. */
 branchChanged(){try{const subject=this.webInputSubject();if(subject&&!this.stopping)this.activity.branchChanged(subject);}catch{/* display signal only */}}
 setTeamMessageValidator(validator:(origin:any,messages:readonly MainTeamMessage[])=>void){this.teamMessageValidator=validator;}
 setProfileController(controller:NonNullable<MainIngress['profileController']>){this.profileController=controller;}
 setGoogleLoginController(controller:NonNullable<MainIngress['googleLoginController']>){this.googleLoginController=controller;}
 isBusy():boolean{return !!this.active;}
 publishProfileOutcome(notice:ProfileSwitchOutcomeNotice){
  return this.publishControlOutcome('profile-outcome:','profile_notice',notice);
 }
 publishGoogleLoginOutcome(notice:GoogleLoginOutcomeNotice){
  return this.publishControlOutcome('google-login-outcome:','google_login_notice',notice);
 }
 private publishControlOutcome(prefix:string,kind:string,notice:{requestId:string;route:string;webSubject?:string;text:string}){
  const route=this.route(notice.route);
  if(!route||route.delivery==='upstream'||route.channel==='internal:main')return false;
  const id=prefix+notice.requestId;
  const catalog=route.delivery==='catalog';
  const payload:Frame={
   publicReplyVersion:1,
   decision:{send:true,message:notice.text,attachment_ids:[]},
   delivered:catalog?['text']:[],
   ...(catalog&&notice.webSubject?{webActivitySubject:notice.webSubject}:{}),
  };
  const now=(this.o.now||Date.now)();
  const inserted=this.o.db.prepare(
   'INSERT OR IGNORE INTO main_turns(id,route,kind,payload,status,result,created,approved) VALUES(?,?,?,?,?,?,?, (SELECT COALESCE(MAX(approved),0)+1 FROM main_turns))'
  ).run(id,route.channel,kind,JSON.stringify(payload),catalog?'delivered':'decided',notice.text,now);
  if(!inserted.changes)return false;
  if(catalog){
   const targetSubject=notice.webSubject||this.webInputSubject();
   if(targetSubject){
    this.activity.catalogChanged(targetSubject);
    for(const listener of this.approvedListeners)try{listener(targetSubject,notice.text);}catch{}
   }
  }else{
   this.deliverReady();
  }
  return true;
 }
 ensureDynamicRoute(route:Route){
  if(route.delivery!=='upstream'||!route.channel.startsWith('upstream:'))throw Error('invalid_dynamic_route');
  this.dynamicRoutes.set(route.channel,route);
 }
 allowedRouteOrigins():string[]{
  return [...new Set([...this.o.routes.map(r=>r.origin),...[...this.dynamicRoutes.values()].map(r=>r.origin)])];
 }
 enqueueUpstreamTurn(input:{id:string;route:string;message:string;images?:Frame[];upstream:UpstreamBinding}){
  const route=this.route(input.route);
  if(!route||route.delivery!=='upstream')throw Error('unbound_upstream_route');
  const existing=this.o.db.prepare('SELECT id FROM main_turns WHERE id=?').get(input.id);
  if(existing)return {id:input.id,duplicate:true};
  const now=(this.o.now||Date.now)();
  const payload:Frame={type:'prompt',message:input.message,images:Array.isArray(input.images)?input.images:[],reply_mode:'deferred',upstream:input.upstream,accepted_time_valid:true};
  this.o.db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created) VALUES(?,?,'user',?,'pending',?)")
   .run(input.id,route.channel,JSON.stringify(payload),now);
  this.kick();
  return {id:input.id,duplicate:false};
 }
 private current(notice:MainNotice,approved=false){
  if(notice.failure_of){
   const notification=notice.failure_of.startsWith('notification-');
   if(notification?!this.notifications.currentFault(notice.failure_of):this.o.db.prepare('SELECT status FROM main_turns WHERE id=?').get(notice.failure_of)?.status!=='failed')return false;
  }

  return !this.o.current||this.o.current(notice,approved);
 }
 route(channel:string){
  if(channel==='internal:main')return {channel,origin:channel};
  const found=this.o.routes.find(r=>r.channel===channel)||this.o.routes.find(r=>r.origin===channel)||this.dynamicRoutes.get(channel);
  if(found)return found;
  if(channel.startsWith('upstream:')){
   const r:Route={channel,origin:channel,delivery:'upstream'};
   this.dynamicRoutes.set(channel,r);
   return r;
  }
 }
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
   return result;
  }
  return this.steer.checkpoint(binding,data as any);
 }
 validateToolExecution(binding:ExecutionBinding){
  const ctx=this.executionContexts.forRequest(binding);
  if(this.active?.id!==binding.id||this.active.cancelRequested||ctx.prompt_status!=='ready')throw Error('execution_turn_not_ready');
  this.steer.validate(binding);
 }
 userToolSource(binding:ExecutionBinding){
  this.validateToolExecution(binding);
  const context=this.executionContexts.forRequest(binding),origin=context.origin;
  const row=this.o.db.prepare("SELECT kind,route,payload,created FROM main_turns WHERE id=? AND status='running'").get(binding.id);
  if(!row||context.mode!=='user'||origin.role!=='front'||row.route==='internal:main'||!this.accepts(origin.project,origin.channel))
   throw Error('main_user_turn_required');
  const payload=parse(row.payload),ordinaryAttachment=row.kind==='web_attachment'&&payload.type==='attachment_prompt'&&
   payload.webSubject===this.webInputSubject()&&this.streamRoute(this.route(String(row.route)));
  if(row.kind!=='user'&&!ordinaryAttachment||payload.schedule)
   throw Error('main_user_turn_required');
  const run=this.steer.get(binding.id);
  const original=run?this.steer.snapshot(binding.id,binding.authority_version!).inputs.at(-1)?.message:payload.message;
  return {origin,original};
 }
 branchControlOrigin(binding:ExecutionBinding,input:Frame){
  if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(key=>!['task_id','expected_revision','operation','status_only'].includes(key))||
     typeof input.task_id!=='string'||!Number.isSafeInteger(input.expected_revision)||input.expected_revision<1||
     input.operation!==undefined&&!['pause','cancel'].includes(input.operation)||input.status_only!==undefined&&typeof input.status_only!=='boolean')throw Error('branch_control_invalid_input');
  const {origin}=this.userToolSource(binding);
  return origin;
 }
 private attachmentPool(payload:Frame):(Frame&{id:string})[]{return [...new Map([...(payload.notice?.attachments||[]),...(payload.attachments||[])].map((a:Frame&{id:string})=>[a.id,a])).values()];}
 documentTool(binding:ExecutionBinding,input:Frame){
  this.validateToolExecution(binding);
  if(!input||typeof input!=='object'||Array.isArray(input)||input.op!=='read'||Object.keys(input).some(key=>!['op','asset_id'].includes(key))||input.asset_id!==undefined&&typeof input.asset_id!=='string')throw Error('document_invalid_tool_input');
  const context=this.executionContexts.read(binding.id),row=this.o.db.prepare('SELECT payload FROM main_turns WHERE id=?').get(binding.id),version=binding.authority_version??1;
  const reading=version>1?this.steer.snapshot(binding.id,version).inputs.at(-1)?.readingContext:row&&parse(row.payload).readingContext;
  if(!['document','documentDraftSnapshot'].includes(String(reading?.kind))||!['reading','editing'].includes(String(reading?.viewMode)))throw Error('document_reading_context_required');
  return this.readingContexts.read({ownerPrincipal:context.origin.channel,project:context.origin.project},reading,input.asset_id);
 }
 artifactTool(binding:ExecutionBinding,input:Frame,callId:string){
  this.validateToolExecution(binding);
  if(typeof callId!=='string'||!callId||callId.length>512||!input||typeof input!=='object'||Array.isArray(input))throw Error('artifact_invalid_tool_input');
  const context=this.executionContexts.read(binding.id);
  const fields:Record<string,string[]>={save:['artifact_id','expected_revision','work_ref','title','summary','content','source_path','format','entry','files'],read:['artifact_id','revision','path'],list:['work_ref','q','limit','cursor'],materialize:['artifact_id','revision']};
  if(typeof input.op!=='string'||!Object.hasOwn(fields,input.op))throw Error('artifact_invalid_tool_input: op 仅支持 save、read、list 或 materialize');
  const extra=Object.keys(input).filter(key=>key!=='op'&&!fields[input.op].includes(key));
  if(extra.length)throw Error(`artifact_invalid_tool_input: ${input.op} 不接受字段 ${extra.slice(0,8).map(key=>/^[a-z_]{1,40}$/.test(key)?key:'?').join(', ')}`);
  if(input.op==='save'){
   const {op,work_ref,...candidate}=input;
   const resolved=resolveArtifactCandidateSources(candidate,{instanceRoot:this.o.root,allowAttachments:true});
   return this.artifacts.saveMain(context,resolved as any,work_ref,callId);
  }
  if(input.op==='read'){
   const row=this.o.db.prepare('SELECT payload FROM main_turns WHERE id=?').get(binding.id);
   const version=binding.authority_version??1;
   const ref=version>1?this.steer.snapshot(binding.id,version).inputs.at(-1)?.readingContext:row&&parse(row.payload).readingContext;
   if(ref?.artifactId===input.artifact_id&&ref?.revision===input.revision)
    this.artifacts.freezeReading({artifactId:ref.artifactId,revision:ref.revision},this.o.project);
   return this.artifacts.readMain(context,input.artifact_id,input.revision,input.path);
  }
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
  const row=this.o.db.prepare("SELECT route,kind,payload FROM main_turns WHERE id=? AND status='running'").get(binding.id);
  if(!row)throw Error('execution_turn_not_active');
  const payload=parse(row.payload);
  const selected=parseMainActions(actions,this.attachmentPool(payload));
  if(selected.team_messages.some(m=>m.work?.operation==='pause'||m.work?.operation==='cancel'))throw Error('branch_control_requires_exact_target');
  const ctx=this.executionContexts.read(binding.id);
  this.notifications.validate(ctx,payload,selected);
  this.artifacts.validatePublications(ctx,selected.artifact_publications||[]);
  if(selected.team_messages.length)this.teamMessageValidator?.(ctx.origin,selected.team_messages);
  if(selected.artifact_withdrawal){
   const source=this.userToolSource(binding);
   this.artifacts.validateWithdrawal(this.executionContexts.read(binding.id),selected.artifact_withdrawal,
    row.route==='webchat:bernard'&&source.original===payload.message?source.original:undefined);
  }
  if(payload.schedule&&(selected.team_messages.length||selected.attachment_ids.length))throw Error('scheduled_main_requires_task_submission');
  if(selected.attachment_ids.length&&row.route==='internal:main')throw Error('main_external_route_unbound');
  if(selected.attachment_ids.length&&this.route(String(row.route))?.delivery==='catalog')throw new NoticeError('main_catalog_attachments_unsupported');
  payload.actions=selected;
  payload.actions_version=this.steer.get(binding.id)?.version;payload.actions_required=false;
  this.o.db.prepare('UPDATE main_turns SET payload=? WHERE id=?').run(JSON.stringify(payload),binding.id);
  return {staged:true,...selected};
 }
 private streamRoute(route:Route|undefined){return route?.channel==='webchat:bernard'&&route.origin==='webchat:bernard'&&route.delivery==='catalog';}
 private historyScope(route:Route,payload:Frame){
  if(this.streamRoute(route)){
   const current=this.webInputSubject(),bound=payload.webSubject??payload.webActivitySubject;
   if(bound&&bound!==current)throw Error('web_input_disabled');
  }
  return 'main';
 }
 private hasReplyParent(route:Route|undefined,kind:unknown,payload:Frame){
  if(!route||route.channel==='internal:main')return false;
  return kind!=='review'||!this.streamRoute(route)||this.boundWebReview(payload);
 }
 private boundWebReview(payload:Frame){
  const subject=payload.webActivitySubject;
  if(typeof subject!=='string'||!subject||subject!==this.webInputSubject())return false;
  return true;
 }
 private actionsDigest(payload:Frame){return hash(canonical({actions:payload.actions,version:payload.actions_version,required:payload.actions_required}));}
 private publishParentText(binding:ExecutionBinding,data:Frame,row:Frame,origin:{channel:string;project:string},review:boolean){
  if(this.stopping||this.active?.settled||this.active?.parentTextClosed||this.active?.publication?.version===data.input_version)throw Error('main_publication_stale');
  if(Object.keys(data).some(key=>!['op','execution','action','input_version','entry','text'].includes(key))||typeof data.entry!=='string'||!data.entry.trim()||data.entry.length>512||typeof data.text!=='string'||!data.text.trim()||data.text.length>NOTICE_TEXT_LIMIT)throw Error('main_publication_invalid');
  const route=this.route(String(row.route)),p=parse(row.payload);
  if(!route||row.route!==route.channel||route.origin!==origin.channel||origin.project!==this.o.project||!this.hasReplyParent(route,row.kind,p)||
     (review?row.kind!=='review'||p.notice?.project!==origin.project||p.notice.session_key!==route.channel||!this.current(p.notice):!['user','web_attachment'].includes(row.kind)))return {accepted:false};
  const web=this.streamRoute(route),subject=web?(review?p.webActivitySubject:p.webSubject):undefined;
  if(web&&(!subject||subject!==this.webInputSubject()))return {accepted:false};
  const owner=this.active?.peer;
  const direct=!web&&!review&&p.reply_mode!=='deferred'&&owner&&!owner.deferred&&!owner.socket.destroyed&&owner.route.channel===route.channel?owner:undefined;
  // 同步调用只答复原连接，断线不能变成向 IM 另发一次的授权。
  if(!web&&!direct&&(route.delivery||route.channel==='webchat:bernard'||route.origin!==route.channel||!review&&p.reply_mode!=='deferred'))return {accepted:false};
  const id='parent-text:'+hash(canonical([binding.id,data.entry]));
  const record={parentId:binding.id,entry:data.entry,inputVersion:data.input_version,text:data.text,...(web?{webSubject:subject}:{})};
  // Terminal display record, NOT a runnable turn, approval, receipt or delivery queue item.
  // (afterApproval,rowid) places this append between existing and future final decisions.
  const inserted=this.o.db.prepare(`INSERT INTO main_turns(id,route,kind,payload,status,created)
   VALUES(?,?,'parent_text',json_set(?,'$.afterApproval',(SELECT coalesce(max(approved),0) FROM main_turns)),'published',?) ON CONFLICT(id) DO NOTHING`)
   .run(id,route.channel,JSON.stringify(record),Date.now());
  if(!inserted.changes){
   const old=this.o.db.prepare("SELECT payload FROM main_turns WHERE id=? AND route=? AND kind='parent_text'").get(id,route.channel);
   const saved=old&&parse(old.payload);
   if(saved?.text!==record.text||saved.inputVersion!==record.inputVersion||saved.webSubject!==subject)throw Error('main_publication_conflict');
   return {accepted:true,duplicate:true};
  }
  if(web){
   this.activity.catalogChanged(subject);
   for(const receive of this.parentTextListeners)try{receive(subject,binding.id,review,{messageId:id,text:data.text});}catch{/* Durable row is authoritative. */}
  }else if(direct){
   direct.send({type:'parent_text',request_id:binding.id,message_id:id,text:data.text});
  }else{
   // One live attempt. An ambiguous network acknowledgement must not schedule a resend after restart.
   return this.o.deliver(route.channel,data.text,[]).then(()=>({accepted:true}),()=>{
    this.o.db.prepare("UPDATE main_turns SET error='parent_text_delivery_unconfirmed' WHERE id=?").run(id);
    return {accepted:true,delivery:'unconfirmed'};
   });
  }
  return {accepted:true};
 }
 publishPreview(binding:ExecutionBinding,data:Frame){
  const ctx=this.executionContexts.forRequest(binding),active=this.active;
  if(!active||active.id!==binding.id||active.cancelRequested||ctx.prompt_status!=='ready'||ctx.origin.role!=='front'||!['user','review'].includes(ctx.mode))throw Error('execution_turn_not_ready');
  const run=this.steer.get(binding.id),version=run?.version??1;
  if(data.input_version!==version||binding.authority_version!==run?.version||binding.runtime_epoch!==run?.runtime_epoch||run&&(run.runtime_epoch!==this.steer.epoch||run.contextual!==version||run.state!=='open'||run.sealed&&!['seal_final','invalidate'].includes(data.action)))throw Error('main_publication_stale');
  const row=this.o.db.prepare("SELECT kind,route,payload FROM main_turns WHERE id=? AND status='running' AND approved=0").get(binding.id);
  if(!row)throw Error('execution_turn_not_active');
  if(data.action==='parent_text')return this.publishParentText(binding,data,row,ctx.origin,ctx.mode==='review');
  if(!active.publication||active.publication.version!==version)active.publication=new MainPublication(binding.id,version);
  return active.publication.accept(data,this.actionsDigest(parse(row.payload)));
 }
 attach(socket:Socket,hello:Frame){
  const route=this.route(String(hello.channel));
  if(hello.op!=='conversation'||!this.authorized(hello.token)||hello.project!==this.o.project||!route||hello.version!==1){socket.end(JSON.stringify({kind:'rejected',error:'unbound_main_route'})+'\n');return;}
  if(hello.protocol!==undefined){
   const subject=this.webInputSubject();
   if(hello.protocol!=='acp.v1'||!subject||hello.subject!==subject||hello.stream!==undefined||!this.streamRoute(route)){socket.end(JSON.stringify({kind:'rejected',error:'unbound_acp_route'})+'\n');return;}
   const invoke=async(command:Frame)=>{
    if(this.stopping||socket.destroyed||this.webInputSubject()!==subject)throw Error('acp_source_changed');
    let receipt:Frame|undefined;
    const peer:Peer={id:randomUUID(),socket,route,deferred:true,send:frame=>{if(frame.type==='response')receipt=frame;}};
    await this.command(peer,{...command,id:peer.id,subject});
    if(!receipt?.success)throw Error(receipt?.error||'acp_unconfirmed');
    return receipt.data as Frame;
   };
   this.acpPeers.add(socket);socket.once('close',()=>this.acpPeers.delete(socket));
   attachAcpAgent(socket,{cwd:this.o.root,boundSubject:subject,subject:()=>this.webInputSubject(),
    submit:({requestId,text,readingContext})=>invoke({type:'prompt',request_id:requestId,message:text,readingContext}),
    cancel:requestId=>invoke({type:'abort',request_id:requestId}),
    outcome:requestId=>acpOutcome(this.o.db,route.channel,subject,requestId),subscribeActivity:listener=>this.activity.subscribe(listener),
    parentText:(id,after)=>acpParentText(this.o.db,route.channel,subject,id,after),
    subscribeParentText:listener=>{const receive=(owner:string,id:string,review:boolean,item:AcpParentText)=>{if(owner===subject&&subject===this.webInputSubject())listener(id,review,item);};this.parentTextListeners.add(receive);return ()=>{this.parentTextListeners.delete(receive);};},
    subscribeApproved:listener=>{const receive=(owner:string,text:string)=>{if(owner===subject&&subject===this.webInputSubject())listener({text});};this.approvedListeners.add(receive);return ()=>{this.approvedListeners.delete(receive);};}});
   return;
  }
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
  this.peers.set(peer.id,peer);socket.write(JSON.stringify({kind:'ready',version:1,...(this.streamRoute(route)&&this.webInputSubject()?{web_attachments:true}:{})})+'\n');
  const unsubscribe=hello.stream==='main.v1'?this.activity.subscribe(event=>{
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
 private documentAudience(peer:Peer):DocumentAudience{
  if(peer.route.delivery!=='catalog'||!this.streamRoute(peer.route))throw Error('document_route_denied');
  return {ownerPrincipal:peer.route.origin,project:this.o.project};
 }
 private documentCommand(peer:Peer,command:Frame){
  const audience=this.documentAudience(peer),input=command.input;
  if(!input||typeof input!=='object'||Array.isArray(input)||typeof input.op!=='string')throw Error('DOCUMENT_INVALID_QUERY');
  const bytes=(value:unknown)=>{if(typeof value!=='string'||value.length>48*1024*1024)throw Error('DOCUMENT_SIZE_LIMIT');try{return Buffer.from(value,'base64');}catch{throw Error('DOCUMENT_INVALID_QUERY');}},mutate=(operation:string,payload:unknown,perform:()=>unknown)=>this.documents.mutate(audience,input.requestId,operation,payload,perform);
  let data:any;
  switch(input.op){
   case 'catalog':data=this.documents.list(audience,{limit:input.limit,q:input.q,cursor:input.cursor});break;
   case 'get':data=this.documents.get(audience,input.documentId,input.revision);break;
   case 'asset-read':data=this.documents.createAssetTransfer(audience,input.documentId,input.revision,input.assetId);break;
   case 'request':data=this.documents.documentRequest(audience,input.requestId);break;
   case 'import':data=mutate('import',input,()=>this.documents.import(audience,{markdown:{name:input.markdown?.name,bytes:bytes(input.markdown?.base64)},images:Array.isArray(input.images)?input.images.map((image:Frame)=>({name:image.name,mime:image.mime,bytes:bytes(image.base64)})):[],pathMappings:input.pathMappings}));break;
   case 'asset-upload':data=mutate('asset-upload',input,()=>this.documents.stageAsset(audience,input.documentId,{expectedRevision:input.expectedRevision,editorSessionId:input.editorSessionId,image:{name:input.image?.name,mime:input.image?.mime,bytes:bytes(input.image?.base64)}}));break;
   case 'asset-delete':data=mutate('asset-delete',input,()=>this.documents.deleteAsset(audience,input.documentId,input.assetId,input.expectedRevision));break;
   case 'asset-rebind':data=mutate('asset-rebind',input,()=>this.documents.rebind(audience,input.documentId,input.assetId,input.expectedRevision,input.editorSessionId));break;
   case 'save':data=mutate('save',input,()=>this.documents.save(audience,input.documentId,{expectedRevision:input.expectedRevision,editorSessionId:input.editorSessionId,title:input.title,bodyMarkdown:input.bodyMarkdown,assetIds:input.assetIds}));break;
   case 'restore':data=mutate('restore',input,()=>this.documents.restore(audience,input.documentId,{sourceRevision:input.sourceRevision,expectedRevision:input.expectedRevision}));break;
   case 'artifact-copy':data=mutate('artifact-copy',input,()=>this.documents.saveArtifact(audience,input.artifactId,input.revision,input.title));break;
   case 'message-range':data=mutate('message-range',input,()=>this.documents.fromMessages(audience,{route:peer.route.channel,subject:this.webInputSubject(),title:input.title,startMessageId:input.startMessageId,endMessageId:input.endMessageId,messageIds:input.messageIds,copyImageAssetIds:input.copyImageAssetIds}));break;
   case 'editor-session-create':data=mutate('editor-session-create',input,()=>this.documents.createEditorSession(audience,input.documentId,input.selectionToken));break;
   case 'editor-session-delete':data=mutate('editor-session-delete',input,()=>this.documents.invalidateEditorSession(audience,input.documentId,input.editorSessionId,input.reason));break;
   case 'selection-renew':data=this.readingContexts.renewSelection(audience,input.selectionToken);break;
   case 'artifact-selection':data=this.readingContexts.issueArtifactSelection(audience,input.artifactId,input.revision);break;
   default:throw Error('DOCUMENT_INVALID_QUERY');
  }
  this.answer(peer,command,data);return;
 }
 private async cancelRequest(peer:Peer,command:Frame){
  if(!this.streamRoute(peer.route))throw Error('main_cancel_route_denied');
  const id=command.request_id;
  if(typeof id!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id))throw Error('main_cancel_target_required');
  if(command.runtime_epoch!==undefined&&command.runtime_epoch!==this.activity.epoch)throw Error('main_cancel_stale');
  const row=this.o.db.prepare('SELECT route,kind,status,approved,payload FROM main_turns WHERE id=?').get(id);
  if(row?.kind==='web_attachment'){
   const subject=this.webInputSubject();
   if(row.route!==peer.route.channel||!subject||command.subject!==subject||parse(row.payload).webSubject!==subject)throw Error('main_cancel_target_denied');
   if(command.execution_id!==undefined&&command.execution_id!==id)throw Error('main_cancel_stale');
   if(row.status==='pending')this.o.db.prepare("UPDATE main_turns SET status='cancelled',error='main_cancelled_before_start' WHERE id=? AND status='pending'").run(id);
   else if(row.status==='running'&&this.active?.id===id){
    this.active.cancelRequested=true;this.activity.cancelling(this.active.id);
    if(this.active.started||this.active.abortable)this.active.cancelPromise??=this.o.runner.control({type:'abort'});
    await this.active.cancelPromise;
   }
   else if(row.status!=='cancelled')throw Error('main_cancel_stale');
   return {request_id:id,execution_id:id,runtime_epoch:this.activity.epoch,status:row.status==='running'?'cancelling':'cancelled'};
  }
  if(!row||row.kind!=='user'||parse(row.payload).type!=='prompt'||!this.streamRoute(this.route(String(row.route)))||row.route!==peer.route.channel)throw Error('main_cancel_target_denied');
  const payload=parse(row.payload);
  if(payload.webSubject&&(payload.webSubject!==this.webInputSubject()||command.subject!==payload.webSubject))throw Error('main_cancel_target_denied');
  const input=this.o.db.prepare("SELECT execution_id,status FROM main_inputs WHERE input_id=? AND status!='fallback' ORDER BY seq DESC LIMIT 1").get(id);
  const executionId=String(input?.execution_id||id);
  if(command.execution_id!==undefined&&command.execution_id!==executionId)throw Error('main_cancel_stale');
  if(row.status==='cancelled')return {request_id:id,execution_id:executionId,runtime_epoch:this.activity.epoch,status:'cancelled'};
  if(row.status==='pending'&&!input){
   payload.execution={id,runtimeEpoch:this.activity.epoch,state:'cancelled',tools:[]};
   this.o.db.prepare("UPDATE main_turns SET status='cancelled',payload=?,error='main_cancelled_before_start' WHERE id=? AND status='pending'").run(JSON.stringify(payload),id);
   this.owners.delete(id);return {request_id:id,runtime_epoch:this.activity.epoch,status:'cancelled'};
  }
  const active=this.active;
  if(!active||active.id!==executionId||active.settled||Number(row.approved)>0||!['running','steering'].includes(String(row.status)))throw Error('main_cancel_stale');
  const root=this.o.db.prepare('SELECT route,status FROM main_turns WHERE id=?').get(executionId);
  if(root?.route!==peer.route.channel||root.status!=='running'||this.active?.id!==executionId)throw Error('main_cancel_stale');
  // A steered request is part of the active execution, not an independent queue
  // entry. Require that explicit execution target before stopping the whole run.
  if(id!==executionId&&command.execution_id!==executionId)throw Error('main_cancel_execution_required');
  if(!active.cancelRequested){
   active.cancelRequested=true;this.steer.requestCancel(executionId);this.activity.cancelling(executionId);
   if(active.started||active.abortable)active.cancelPromise=this.o.runner.control({type:'abort'});
  }
  await active.cancelPromise;
  const saved=this.o.db.prepare('SELECT status FROM main_turns WHERE id=?').get(executionId);
  return {request_id:id,execution_id:executionId,runtime_epoch:this.activity.epoch,status:saved?.status==='cancelled'?'cancelled':saved?.status==='failed'?'failed':'cancelling'};
 }
 private async command(peer:Peer,command:Frame){
  try{
   if(command.type==='attachment_prompt'){
    await this.admitWebInput(peer,command);return;
   }
   if(command.type==='documents'){this.documentCommand(peer,command);return;}
   if(command.type==='message_request'){
    const audience=this.documentAudience(peer);let data=command.action==='query'?this.readingContexts.query(audience,command.request_id):command.action==='retry'?this.readingContexts.retry(audience,command.request_id):undefined;if(!data)throw Error('DOCUMENT_INVALID_QUERY');
    if(command.action==='retry'&&data.dispatchPhase==='frozen'&&!this.o.db.prepare('SELECT 1 FROM main_turns WHERE id=?').get(command.request_id)){
     const frozen=this.readingContexts.frozenInput(audience,command.request_id);if(frozen){if(frozen.normalized.messageAttachments?.length)data=this.readingContexts.rejectFrozen(audience,command.request_id);else{const created=(this.o.now||Date.now)(),payload={type:'prompt',message:frozen.normalized.messageText,...(frozen.readingContext?{readingContext:frozen.readingContext}:{}),readingRequestId:command.request_id,accepted_time_valid:Number.isSafeInteger(created)&&created>=0};this.o.db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created) VALUES(?,?,'user',?,'pending',?)").run(command.request_id,peer.route.channel,JSON.stringify(payload),created);this.owners.set(command.request_id,peer);}}
    }
    this.answer(peer,command,data);this.kick();return;
   }
   if(command.type==='branch_activity'){
    const route=this.route(peer.route.channel);
    if(this.stopping||!this.streamRoute(route)||!this.branchActivity||typeof command.scope!=='string'||!/^[0-9a-f]{64}$/.test(command.scope))throw Error('branch_activity_unavailable');
    this.answer(peer,command,this.branchActivity({project:this.o.project,channel:route!.origin,session:command.scope,subject:this.webInputSubject()},command.open,command.watch,
     command.detail===undefined&&command.limit===undefined?undefined:{detail:command.detail,limit:command.limit}));return;
   }
   if(command.type==='get_state'){
    const state=await this.o.runner.state();
    this.answer(peer,command,{...state,isStreaming:!peer.deferred&&[...this.owners.values()].includes(peer)});return;
   }
   if(command.type==='prompt'){
    if(typeof command.message!=='string'||Buffer.byteLength(JSON.stringify(command))>48*1024*1024)throw Error('invalid_main_prompt');
    // A lost receipt retries the exact original text and reference, never a new
    // payload hidden behind the old UUID. Do not re-resolve a duplicate reference.
    if(this.streamRoute(peer.route)&&Array.isArray(command.images)&&command.images.length)throw Error('invalid_main_prompt');
    const requested=command.request_id;
    if(requested!==undefined&&(typeof requested!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(requested)))throw Error('invalid_main_request_id');
    const hasAttachments=(Array.isArray(command.images)&&command.images.length>0)||(Array.isArray(command.messageAttachments)&&command.messageAttachments.length>0);
    const googleLoginCmd=this.googleLoginController&&!hasAttachments&&peer.route.delivery!=='upstream'&&peer.route.channel!=='internal:main'?parseGoogleLoginCommand(command.message):undefined;
    const storedMessage=(googleLoginCmd&&'redactedMessage' in googleLoginCmd&&googleLoginCmd.redactedMessage)?googleLoginCmd.redactedMessage:command.message;
    const id=requested||randomUUID(),v10=command.messageAttachments!==undefined||command.readingSelection!==undefined||command.draftSnapshotCandidate!==undefined;let frozenRequest:any,readingContext:any;
    if(v10){if(!requested||peer.route.delivery!=='catalog'||command.readingContext!==undefined)throw Error('READING_CONTEXT_EXACT_REVISION_REQUIRED');frozenRequest=this.readingContexts.freezeInitial(this.documentAudience(peer),{requestId:id,text:storedMessage,messageAttachments:command.messageAttachments||[],readingSelection:command.readingSelection??null,draftSnapshotCandidate:command.draftSnapshotCandidate??null});readingContext=frozenRequest.readingContext;}
    else readingContext=this.artifacts.freezeReading(readingReference(command.readingContext),this.o.project);
    const subject=this.streamRoute(peer.route)&&command.subject!==undefined?this.webInputSubject():undefined;
    if(command.subject!==undefined&&(!subject||command.subject!==subject))throw Error('web_input_disabled');
    const existing=requested&&this.o.db.prepare('SELECT route,kind,payload,status FROM main_turns WHERE id=?').get(id);
    if(existing){
     if(existing.kind==='web_attachment'||this.route(String(existing.route))?.origin!==peer.route.origin||parse(existing.payload).type!=='prompt')throw Error('main_request_id_unavailable');
     const original=parse(existing.payload);
     if(original.webSubject!==subject)throw Error('main_request_id_unavailable');
     const sameMessage=typeof original.message_sha256==='string'?original.message_sha256===hash(command.message):original.message===command.message;
     if(!v10&&(!sameMessage||JSON.stringify(original.readingContext??null)!==JSON.stringify(readingContext??null)))throw Error('main_request_payload_changed');
     this.answer(peer,command,{request_id:id,delivery:peer.deferred?'deferred':'stream',duplicate:true,status:existing.status,...(frozenRequest||{})});return;
    }
    this.o.db.prepare('INSERT INTO main_routes(origin,channel) VALUES(?,?) ON CONFLICT(origin) DO UPDATE SET channel=excluded.channel').run(peer.route.origin,peer.route.channel);
    const profileCmd=this.profileController&&!hasAttachments&&peer.route.delivery!=='upstream'&&peer.route.channel!=='internal:main'?parseProfileCommand(command.message):undefined;
    if(googleLoginCmd){
     if(this.googleLoginInflight.has(id)){
      this.answer(peer,command,{request_id:id,delivery:peer.deferred?'deferred':'stream',duplicate:true,status:'running',...(frozenRequest||{})});return;
     }
     this.googleLoginInflight.add(id);
     let result:GoogleLoginCommandResult;
     const accepted=(this.o.now||Date.now)();
     try{
      result=await this.googleLoginController!.handleCommand(googleLoginCmd,{requestId:id,route:peer.route.channel,webSubject:subject});
     }finally{
      this.googleLoginInflight.delete(id);
     }
     const catalog=peer.route.delivery==='catalog';
     const directStream=!catalog&&!peer.deferred;
     const payload:Frame={
      type:'prompt',message:storedMessage,
      ...(storedMessage!==command.message?{message_sha256:hash(command.message)}:{}),
      ...(readingContext?{readingContext}:{}),
      ...(v10?{readingRequestId:id}:{}),
      images:[],
      ...(subject?{webSubject:subject}:{}),
      accepted_time_valid:Number.isSafeInteger(accepted)&&accepted>=0,
      ...(peer.deferred?{reply_mode:'deferred'}:{}),
      publicReplyVersion:1,
      decision:{send:true,message:result.reply,attachment_ids:[]},
      delivered:catalog||directStream?['text']:[],
     };
     this.o.db.prepare(
      "INSERT INTO main_turns(id,route,kind,payload,status,result,created,approved) VALUES(?,?,'reply',?,?,?,?, (SELECT COALESCE(MAX(approved),0)+1 FROM main_turns))"
     ).run(id,peer.route.channel,JSON.stringify(payload),catalog||directStream?'delivered':'decided',result.reply,Number.isSafeInteger(accepted)?accepted:0);
     this.answer(peer,command,{request_id:id,delivery:peer.deferred?'deferred':'stream',...(frozenRequest||{})});
     if(catalog){
      if(subject){
       this.activity.catalogChanged(subject);
       for(const listener of this.approvedListeners)try{listener(subject,result.reply);}catch{}
      }
     }else if(directStream){
      peer.send({type:'agent_start',request_id:id});
      peer.send({type:'agent_end',request_id:id,messages:[{role:'assistant',content:[{type:'text',text:result.reply}],stopReason:'stop'}]});
      peer.send({type:'agent_settled',request_id:id});
     }else{
      this.deliverReady();
     }
     return;
    }
    if(profileCmd){
     if(this.profileInflight.has(id)){
      this.answer(peer,command,{request_id:id,delivery:peer.deferred?'deferred':'stream',duplicate:true,status:'running',...(frozenRequest||{})});return;
     }
     this.profileInflight.add(id);
     let result:ProfileCommandResult;
     const accepted=(this.o.now||Date.now)();
     try{
      result=await this.profileController!.handleCommand(profileCmd,{requestId:id,route:peer.route.channel,webSubject:subject});
     }finally{
      this.profileInflight.delete(id);
     }
     const catalog=peer.route.delivery==='catalog';
     const directStream=!catalog&&!peer.deferred;
     const payload:Frame={
      type:'prompt',message:command.message,
      ...(readingContext?{readingContext}:{}),
      ...(v10?{readingRequestId:id}:{}),
      images:[],
      ...(subject?{webSubject:subject}:{}),
      accepted_time_valid:Number.isSafeInteger(accepted)&&accepted>=0,
      ...(peer.deferred?{reply_mode:'deferred'}:{}),
      publicReplyVersion:1,
      decision:{send:true,message:result.reply,attachment_ids:[]},
      delivered:catalog||directStream?['text']:[],
     };
     this.o.db.prepare(
      "INSERT INTO main_turns(id,route,kind,payload,status,result,created,approved) VALUES(?,?,'reply',?,?,?,?, (SELECT COALESCE(MAX(approved),0)+1 FROM main_turns))"
     ).run(id,peer.route.channel,JSON.stringify(payload),catalog||directStream?'delivered':'decided',result.reply,Number.isSafeInteger(accepted)?accepted:0);
     this.answer(peer,command,{request_id:id,delivery:peer.deferred?'deferred':'stream',...(frozenRequest||{})});
     if(catalog){
      if(subject){
       this.activity.catalogChanged(subject);
       for(const listener of this.approvedListeners)try{listener(subject,result.reply);}catch{}
      }
      if(result.triggerReload){
       const timer=setTimeout(()=>this.profileController!.triggerReload(),150);
       timer.unref?.();
      }
     }else if(directStream){
      peer.send({type:'agent_start',request_id:id});
      peer.send({type:'agent_end',request_id:id,messages:[{role:'assistant',content:[{type:'text',text:result.reply}],stopReason:'stop'}]});
      peer.send({type:'agent_settled',request_id:id});
      if(result.triggerReload){
       const timer=setTimeout(()=>this.profileController!.triggerReload(),150);
       timer.unref?.();
      }
     }else{
      this.deliverReady();
      if(result.triggerReload){
       const lane=this.route(peer.route.channel)?.origin||peer.route.channel;
       const pendingSend=this.sends.get(lane);
       void Promise.race([
        pendingSend||Promise.resolve(),
        new Promise<void>(resolve=>setTimeout(resolve,3000)),
       ]).finally(()=>this.profileController!.triggerReload());
      }
     }
     return;
    }
    const accepted=(this.o.now||Date.now)();
    const payload:Frame={type:'prompt',message:command.message,...(readingContext?{readingContext}:{}),...(v10?{readingRequestId:id}:{}),images:command.images||[],...(subject?{webSubject:subject}:{}),accepted_time_valid:Number.isSafeInteger(accepted)&&accepted>=0,...(peer.deferred?{reply_mode:'deferred'}:{})};
    this.o.db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created) VALUES(?,?,'user',?,'pending',?)")
     .run(id,peer.route.channel,JSON.stringify(payload),Number.isSafeInteger(accepted)?accepted:0);
    const steering=this.steerEnabled?this.steer.admit(id,this.active?.id,peer.route.channel,accepted,subject):undefined;
    if(steering&&this.streamRoute(peer.route))this.activity.input(String(steering.execution_id),steering.version);
    this.owners.set(id,peer);this.answer(peer,command,{request_id:id,delivery:peer.deferred?'deferred':'stream',...(frozenRequest||{}),...(steering?{steering}: {})});this.kick();return;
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
    if(this.active?.peer===peer){this.active.parentTextClosed=true;await this.o.runner.control({type:'abort'});}
    this.answer(peer,command);return;
   }
   if(['get_commands','get_available_models','get_session_stats'].includes(command.type)){
    const result=await this.o.runner.control(command);this.answer(peer,command,result.data);return;
   }
   // Channel-local reset/switch/model mutations must not alter everyone's main.
   throw Error('unique_main_command_not_supported');
  }catch(error){this.answer(peer,{...command,id:command._requestId??command.id},undefined,(error as Error).message);}
 }
 private webInputSubject(){
  const subject=this.o.webInput?.authority()?.subject;
  return subject&&WEB_INPUT_SHA.test(subject)?subject:undefined;
 }
 private async admitWebInput(peer:Peer,command:Frame){
  const policy=this.o.webInput;
  const authority=policy?.authority(),subject=authority?.subject;
  if(this.stopping||!this.streamRoute(peer.route)||!policy||!authority||!subject||!WEB_INPUT_SHA.test(subject)||command.subject!==subject)
   throw Error('web_input_disabled');
  const {request_id:id,text,batch}=command;
  if(typeof id!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)||
   typeof text!=='string'||text.trim()!==text||Buffer.byteLength(text)>8192||
   typeof batch!=='string'||!WEB_INPUT_BATCH.test(batch)||
   Object.keys(command).some(key=>!['id','type','_requestId','_method','request_id','text','batch','parts','subject','readingContext','readingSelection'].includes(key)))throw Error('web_input_invalid');
  if(command.readingContext!==undefined&&command.readingSelection!==undefined)throw Error('READING_CONTEXT_EXACT_REVISION_REQUIRED');
  let parts;try{parts=this.webInputs.inspect(batch,command.parts);}catch{throw Error('web_input_changed');}
  const reference=readingReference(command.readingContext);let readingContext:any,readingRequestId:string|undefined,readingReceipt:any;
  if(command.readingSelection!==undefined){
   const selection=command.readingSelection;
   if(!selection||typeof selection!=='object'||Array.isArray(selection)||typeof selection.selectionToken!=='string'||Object.keys(selection).some(key=>!['selectionToken','editorSessionId'].includes(key)))throw Error('READING_CONTEXT_EXACT_REVISION_REQUIRED');
   const frozen=this.readingContexts.freezeInitial(this.documentAudience(peer),{requestId:id,text,messageAttachments:parts.map((part:any,index:number)=>({attachmentId:`${id}:${index}`,digest:String(part.sha||'')})),readingSelection:selection,draftSnapshotCandidate:null});readingContext=frozen.readingContext;readingRequestId=id;readingReceipt=frozen;
  }else readingContext=this.artifacts.freezeReading(reference,this.o.project);
  const fingerprint=hash(JSON.stringify([text,readingContext??null,parts]));
  const db=this.o.db;
  const duplicate=()=>{
   const existing=db.prepare('SELECT route,kind,payload,status FROM main_turns WHERE id=?').get(id);
   if(!existing)return false;
   const original=parse(existing.payload);
   if(existing.route!==peer.route.channel||existing.kind!=='web_attachment'||original.webSubject!==subject||original.webFingerprint!==fingerprint)throw Error('main_request_payload_changed');
   this.answer(peer,command,{request_id:id,duplicate:true,status:existing.status});return true;
  };
  if(duplicate())return;
  const created=(this.o.now||Date.now)();
  const payload:Frame={type:'attachment_prompt',message:text,webSubject:subject,webFingerprint:fingerprint,webBatch:batch,webParts:parts,accepted_time_valid:Number.isSafeInteger(created)&&created>=0,...(peer.deferred?{reply_mode:'deferred'}:{}),...(readingContext?{readingContext}:{}),...(readingRequestId?{readingRequestId}:{})};
  const serialized=JSON.stringify(payload);
  let bound=false;
  try{
   transaction(db,()=>{
    try{this.webInputs.bind(batch);bound=true;}catch{throw Error('web_input_changed');}
    db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created) VALUES(?,?,'web_attachment',?,'pending',?)").run(id,peer.route.channel,serialized,created);
   });
  }catch(error){
   try{if(bound&&!db.prepare('SELECT 1 FROM main_turns WHERE id=?').get(id))this.webInputs.releaseUncommitted(batch);}catch{}
   if(error instanceof Error&&['web_input_retry_busy','web_input_changed'].includes(error.message))throw error;
   throw Error('web_input_receipt_unconfirmed');
  }
  const steering=this.steerEnabled?this.steer.admit(id,this.active?.id,peer.route.channel,created,subject):undefined;
  if(steering&&this.streamRoute(peer.route))this.activity.input(String(steering.execution_id),steering.version);
  this.answer(peer,command,{request_id:id,status:'pending',...(readingReceipt||{}),...(steering?{steering}:{})});
  this.kick();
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
  const message='[BERNARD_SCHEDULED]\n'+JSON.stringify({title,task})+'\n这是宿主定时工单（仅承载本次触发参数、规范入口与必要约束）。通过 tada_tasks.submit 新建分支，原样保留规范路径、动态参数、执行器与静默/审阅约束；不擅自改写业务细则。交办成功后由宿主静默结算；无法交办时用最终正文说明具体卡点。';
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
 private reviewScope(bound:boolean,evidence:Parameters<typeof reviewAudience>[3]):{webActivitySubject?:string|null}{
  if(!bound)return {};
  if(!this.o.webInput)return {webActivitySubject:null};
  const subject=reviewAudience(this.o.db,this.o.project,'webchat:bernard',evidence);
  return subject?{webActivitySubject:subject}:{};
 }
 enqueue(notice:MainNotice){
  if(!this.accepts(notice.project,notice.session_key)||typeof notice.notification_id!=='string'||!notice.notification_id.trim()||!['progress','completed','question','failed','cancelled','interrupted','notice'].includes(notice.kind)||notice.task_revision!==undefined&&(!Number.isSafeInteger(notice.task_revision)||notice.task_revision<1))throw new NoticeError('invalid_main_event');
  validateNoticeText(notice.message);
  const id='event:'+hash(notice.project+'\0'+notice.session_key+'\0'+notice.notification_id);
  const old=this.o.db.prepare('SELECT payload FROM main_turns WHERE id=?').get(id);
  const fingerprint=hash(JSON.stringify(notice));
  if(old){if(parse(old.payload).fingerprint!==fingerprint)throw new NoticeError('event_payload_changed');return {status:'accepted',queued_for_main:true,event_id:id};}
  const bound=notice.project===this.o.project&&notice.session_key==='webchat:bernard'&&this.streamRoute(this.route(notice.session_key));
  const payload={...this.reviewScope(bound,{task:notice.task_id,revision:notice.task_revision}),notice:{...notice,attachments:this.snapshot(notice.attachments||[])},fingerprint,delivered:[]};
  const status=notice.kind==='progress'&&notice.notification_policy==='final_only'?'suppressed':'pending';
  if(status==='pending'&&notice.task_id&&notice.task_revision&&payload.webActivitySubject===this.webInputSubject()){
   const display=notice.kind==='question'?{action:'waiting_input' as const,text:'Branch 正在等待输入'}:notice.kind==='completed'?{action:'completed' as const,text:'Branch 已完成执行，等待 main 审阅'}:
    ['failed','interrupted'].includes(notice.kind)?{action:'failed' as const,text:'Branch 执行未完成'}:notice.kind==='cancelled'?{action:'cancelled' as const,text:'Branch 已停止'}:
    notice.kind==='notice'?{action:'artifact' as const,text:'Branch 提交了候选产物，等待 main 审阅'}:{action:'progress' as const,text:'Branch 提交了新的进展，等待 main 审阅'};
   recordBranchActivity(this.o.db,{eventId:'branch:notice:'+id,taskId:notice.task_id,revision:notice.task_revision,displayText:display.text,action:display.action});
  }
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
  const returnedUnrouted=source.sender_kind==='main'&&d.target_kind==='main';
  const upstreamBound=this.route(route)?.delivery==='upstream'?this.o.onUpstreamReview?.(id,route,source.source_task_id?String(source.source_task_id):undefined):undefined;
  const notice={notification_id:source.message_id,project:this.o.project,session_key:route,kind:source.kind,task_id:source.source_task_id,task_revision:source.source_revision,
    message:d.message,background:d.background,attachments:this.snapshot(JSON.parse(d.attachments)),team:true,...(typeof reason==='string'?{routing_reason:reason}:{}),...(returnedUnrouted?{returned_unrouted:true}:{}),...(upstreamBound?{upstream_work_id:upstreamBound.work_id}:{})};
  const activityBound=origin.role==='front'&&origin.project===this.o.project&&origin.channel==='webchat:bernard'&&this.streamRoute(this.route(route));
  const scope=this.reviewScope(activityBound,{task:source.source_task_id,revision:source.source_revision,context:source.execution_context_id});
  const payload={notice,...scope,delivery_ids:[Number(d.delivery_id)],delivered:[],fingerprint:source.payload_digest};
  this.o.db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created) VALUES(?,?,'review',?,'pending',?)").run(id,route,JSON.stringify(payload),Date.now());
  this.kick();return {event_id:id};
 }
 confirmTurn(id:string,batch?:NativeReceiptBatch){
  const row=this.o.db.prepare('SELECT payload FROM main_turns WHERE id=?').get(id);if(!row)return;
  const context=this.o.db.prepare("SELECT session_file,session_id,turn_id,prompt_status FROM execution_contexts WHERE id=? AND mode='review'").get(id),accepted=this.acceptedTurn(id);
  const deliveries=(parse(row.payload).delivery_ids||[]).map((delivery:number)=>this.o.db.prepare('SELECT * FROM team_deliveries WHERE delivery_id=?').get(delivery)).filter((d:Frame)=>d&&d.status!=='delivered');
  const prepared=deliveries.map((d:Frame)=>({...d,target_session:d.target_session||accepted?.file||context?.session_file})).filter((d:Frame)=>d.target_session),reader=batch||new NativeReceiptBatch(prepared);
  for(const d of deliveries){
   if(this.acceptedReceipt(id,d,accepted))continue;
   const file=d.target_session?String(d.target_session):accepted?.file||(context?.prompt_status==='ready'&&context.session_file?String(context.session_file):undefined);
   if(!file)continue;
   let receipt=reader.inspect({...d,target_session:file},'main');
   if(!receipt&&String(d.receiver_key).startsWith('event:')&&this.o.db.prepare('SELECT source FROM team_route_plans WHERE plan_id=?').get(d.plan_id)?.source==='migration'){
    try{receipt=reader.legacy({file,ctx:this.executionContexts.read(id),notice:parse(row.payload).notice});}catch(error){if((error as Error).message!=='execution_context_missing')throw error;}
   }
   if(receipt){this.o.db.prepare("UPDATE team_deliveries SET target_session=COALESCE(target_session,?),executor='main' WHERE delivery_id=?").run(file,d.delivery_id);this.team.ack(Number(d.delivery_id),receipt);}
  }
 }
 private visible(peer:Peer|undefined,frame:Frame){
  if(!peer)return;
  if(frame.type==='extension_ui_request'){
   const {method,id,title}=frame;
   // Non-interactive Pi UI (notify, widget, status, etc.) is private, not a second text publisher.
   if(!['select','confirm','input','editor'].includes(method)||typeof id!=='string'||typeof title!=='string')return;
   if(peer.socket.destroyed){void this.o.runner.control({type:'extension_ui_response',id,cancelled:true}).catch(()=>{});return;}
   this.active?.ui.add(id);
   peer.send({type:frame.type,method,id,title,...(method==='select'?{options:frame.options}:method==='confirm'?{message:frame.message}:method==='input'?{placeholder:frame.placeholder}:{prefill:frame.prefill}),timeout:frame.timeout});return;
  }
  if(frame.type==='agent_start')peer.send(frame);
 }
 // Model turns and network sends are independent, within the same broker.
 kick(){
  if(this.stopping)return;
  this.deliverReady();
  if(!this.pumping&&!this.scheduled){this.scheduled=true;queueMicrotask(()=>{this.scheduled=false;if(!this.stopping)void this.pump();});}
 }
 private approve(id:string,payload:Frame,nativeText:string,connected:boolean){
  const db=this.o.db;let upstreamNotify:{route:string;text:string;isReview:boolean}|undefined;db.exec('BEGIN IMMEDIATE');
  try{
   if(this.active?.id!==id||this.active.cancelRequested)throw Error('execution_turn_not_active');
   this.steer.approve(id,nativeText);
   const run=this.steer.get(id),turn=db.prepare("SELECT route,kind,payload,created FROM main_turns WHERE id=? AND status='running' AND approved=0").get(id);
   if(!turn)throw Error('main_approval_conflict');
   const current=parse(turn.payload),boundary=this.active.publication;
   if(!boundary)throw Error('main_publication_missing');
   let publication=boundary.settle(id,run?.version??1,this.actionsDigest(current),nativeText,run?.answer_entry);
   const route=this.route(String(turn.route)),catalog=route?.delivery==='catalog',upstreamDelivery=route?.delivery==='upstream';
   if(catalog&&(current.webSubject||current.webActivitySubject)&&(current.webSubject??current.webActivitySubject)!==this.webInputSubject())throw new NoticeError('web_input_disabled');
   const actions=current.actions||{},parentBound=this.hasReplyParent(route,turn.kind,current);
   const scheduledHandoff=turn.kind==='scheduled'&&this.hasScheduledHandoff(id);
   if(!parentBound){
    if(actions.attachment_ids?.length||actions.artifact_publications?.length||actions.artifact_withdrawal||actions.result_for||current.webActivitySubject&&publication.mode==='speak')throw new NoticeError('main_external_route_unbound');
    publication={mode:'silent'};
   }else if(scheduledHandoff){
    publication={mode:'silent'};
   }else if(publication.mode==='silent'&&actions.attachment_ids?.length){
    publication={mode:'speak',text:''};
   }
   Object.assign(payload,current);
   payload.publicReplyVersion=1;
   payload.decision=parseMainDecision(publication,this.attachmentPool(current),actions);
   if(turn.kind==='scheduled'&&!scheduledHandoff&&!payload.decision.send)throw Error('scheduled_main_handoff_required');
   const kind=turn.kind==='user'&&payload.decision.send?'reply':undefined,result=payload.decision.message;
   payload.delivered=kind==='reply'&&connected?['text']:[];
   if(catalog&&payload.decision.attachment_ids.length)throw new NoticeError('main_catalog_attachments_unsupported');
   if((catalog||upstreamDelivery)&&payload.decision.send)payload.delivered=['text'];
   const ctx=this.executionContexts.read(id);
   this.notifications.commit(ctx,payload,payload.decision);
   this.artifacts.publish(ctx,payload.decision.artifact_publications||[]);
   if(payload.decision.artifact_withdrawal){
    const original=turn&&parse(turn.payload);
    this.artifacts.withdraw(ctx,payload.decision.artifact_withdrawal,
     turn?.route==='webchat:bernard'&&['user','web_attachment'].includes(String(turn.kind))?original.message:undefined);
   }
   const message_ids:string[]=[];
   for(const [index,m] of (payload.decision.team_messages||[]).entries()){
    const related=(payload.delivery_ids||[]).map((delivery:number)=>String(db.prepare('SELECT message_id FROM team_deliveries WHERE delivery_id=?').get(delivery)!.message_id));
    const attachments=(this.attachmentPool(payload)).filter((a:any)=>m.attachment_ids.includes(a.id));
    const trustedTarget=(m.target_task_id||m.reply_to_message_id)?{...(m.target_task_id?{target_task_id:m.target_task_id}:{}),...(m.reply_to_message_id?{reply_to_message_id:m.reply_to_message_id}:{})}:undefined;
    const message=this.team.accept({producer_key:eventKey('main-result',ctx.session_id||id,ctx.turn_id||id,index),sender_kind:'main',execution_context_id:id,origin:ctx.origin,kind:'message',background:m.background,message:m.message,attachments,
     related_message_ids:related,in_reply_to:m.reply_to_message_id||(related.length===1?related[0]:undefined),...(trustedTarget?{trusted_target:trustedTarget}:{})});
    if(m.work)putWorkOrder(db,'message:'+message,m.work,attachments);
    this.delegations.stage(message,id,payload);message_ids.push(message);
   }
   payload.message_ids=message_ids;
   const committed=db.prepare("UPDATE main_turns SET kind=COALESCE(?,kind),status=?,payload=?,result=?,attempts=0,due=0,error=NULL,approved=(SELECT COALESCE(MAX(approved),0)+1 FROM main_turns) WHERE id=? AND status='running'")
    .run(kind||null,payload.decision.send?(catalog||upstreamDelivery?'delivered':'decided'):message_ids.length?'completed':'suppressed',JSON.stringify(payload),result||null,id);
   if(Number(committed.changes)!==1)throw new NoticeError('main_approval_conflict');
   this.notifications.reconcile();
   this.steer.approved(id);
   if(upstreamDelivery)upstreamNotify={route:String(turn.route),text:result||'',isReview:turn.kind==='review'};
   db.exec('COMMIT');
  }catch(error){db.exec('ROLLBACK');throw error;}
  if(upstreamNotify)try{this.o.onUpstreamApproved?.(id,upstreamNotify.route,upstreamNotify.text,upstreamNotify.isReview);}catch{}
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
  const delivery=this.route(String(row.route))?.delivery;
  const localOnly=delivery==='catalog'||delivery==='upstream';
  const payload={system_fault_of:row.id,execution_status:'failed',decision:{send:true,message,attachment_ids:[]},delivered:localOnly?['text']:[]};
  this.o.db.prepare("INSERT OR IGNORE INTO main_turns(id,route,kind,payload,status,created,approved) VALUES(?,?,'reply',?,?,?,(SELECT COALESCE(MAX(approved),0)+1 FROM main_turns))").run(String(row.id)+':failure',row.route,JSON.stringify(payload),localOnly?'delivered':'decided',Date.now());
  if(delivery==='upstream')try{this.o.onUpstreamFailed?.(String(row.id),String(row.route),message);}catch{}
 }
 status(id:string):Frame|undefined;
 status():Frame[];
 status(id?:string):Frame|Frame[]|undefined{
  if(!id)return [...this.o.db.prepare("SELECT id,route,kind,status,error,attempts,due FROM main_turns WHERE status IN ('failed','interrupted') ORDER BY created LIMIT 50").all(),...this.o.db.prepare("SELECT 'notification:'||id AS id,route,'notification' AS kind,state AS status,error,attempts,due FROM main_notification_outbox WHERE state IN ('failed','uncertain') ORDER BY id LIMIT 50").all()];
  if(/^notification:\d+$/.test(id)){const row=this.notifications.status(Number(id.slice(13)));return row?{...row,id,status:row.state}:undefined;}
  const metadata=this.o.db.prepare('SELECT id,route,kind,status,error,attempts,due FROM main_turns WHERE id=?').get(id);
  if(!metadata)return metadata;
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
  if(!row.approved||!payload.decision)return {retried:false,error:'main_turn_not_replayable'};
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
   const valid=()=>!withheldReply(row.kind,payload.decision?.message,payload.publicReplyVersion)&&(!payload.notice||this.current(payload.notice,true));
   const obsolete=()=>{this.o.db.prepare("UPDATE main_turns SET status='superseded' WHERE id=?").run(id);};
   if(!valid()){obsolete();return;}
   // Recovery may find a previously approved catalog row in the delivery queue.
   // Persisted text is its receipt; it must never fall through to Connect.
   if(route.delivery==='catalog'||route.delivery==='upstream'){
    if(route.delivery==='catalog'&&payload.decision.attachment_ids.length)throw new NoticeError('main_catalog_attachments_unsupported');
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
   if(p.webActivitySubject!==payload.webActivitySubject||p.review_started||other.kind!=='progress'||other.attachments?.length||other.task_id!==n.task_id||other.task_revision!==n.task_revision||other.project!==n.project||other.session_key!==n.session_key||other.notification_policy!==n.notification_policy)continue;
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
    const user=this.o.db.prepare(`SELECT * FROM main_turns WHERE kind IN ('user','scheduled','web_attachment') AND status='pending' AND due<=?
     ORDER BY kind='scheduled',rowid LIMIT 1`).get(Date.now());
    const review=this.o.db.prepare("SELECT * FROM main_turns WHERE kind='review' AND status='pending' AND due<=? ORDER BY created,rowid LIMIT 1").get(Date.now());
    const row=review&&(!user||this.userBurst>=3||Date.now()-Number(review.created)>=30000)?review:user||review;
    if(!row)return;
    if(row.kind!=='review')this.userBurst++;else this.userBurst=0;
    const id=String(row.id),payload=this.aggregate(row),route=this.route(String(row.route))!;
    const attachment=row.kind==='web_attachment';
    const scheduled=row.kind==='scheduled',input=row.kind==='user'||scheduled||row.kind==='web_attachment';
    if(row.kind==='review'&&!payload.notice.team&&!this.current(payload.notice)){
     this.o.db.prepare("UPDATE main_turns SET status='superseded' WHERE id=?").run(id);continue;
    }
    const owner=this.owners.get(id),peer=owner?.deferred?undefined:owner;
    const deferred=payload.reply_mode==='deferred';
    let failure:string|undefined,historyScope='';
    let runStatus:'completed'|'failed'='failed',runError:unknown,cancelled=false;
    this.active={id,peer:owner,ui:new Set()};
    try{
     this.o.db.prepare("UPDATE main_turns SET status='running' WHERE id=?").run(id);
     historyScope=this.historyScope(route,payload);
     if(this.streamRoute(route)){
      const background=row.kind==='review'&&payload.notice?.project===this.o.project&&payload.notice?.session_key===route.channel&&Object.hasOwn(payload,'webActivitySubject');
      if(background)this.activity.begin(id,true,payload.webActivitySubject??undefined);
      else if(row.kind==='user'||row.kind==='web_attachment')this.activity.begin(id,false,payload.webSubject);
     }
     await this.o.runner.select?.(historyScope);
     const mode=input?'user':'review';
     const execution=this.executionContexts.create(id,{channel:route.origin,project:this.o.project,role:'front'},mode);
     this.executionContexts.startMain(id);
     if(this.steerRootLedger&&(row.kind==='user'||attachment))this.steer.start(id,route.channel,payload.accepted_time_valid===false?NaN:Number(row.created),payload.webSubject);
     const n=payload.notice;
     if(n?.task_id&&n.task_revision&&this.o.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tasks'").get()&&this.o.db.prepare('SELECT 1 FROM tasks WHERE id=? AND revision=?').get(n.task_id,n.task_revision))this.executionContexts.bindReviewTask(id,n.task_id,n.task_revision);
     const parentBound=this.hasReplyParent(route,row.kind,payload);
     const deliveries=(payload.delivery_ids||[]).map((delivery:number)=>this.o.db.prepare('SELECT * FROM team_deliveries WHERE delivery_id=?').get(delivery)).filter(Boolean);
     const envelopes=deliveries.map((d:Frame)=>deliveryText(d)).join('\n\n');
     const standardDeliveries=deliveries.length>0&&deliveries.every((d:Frame)=>!String(d.receiver_key).startsWith('legacy-reply:'));
     const messageInEnvelopes=!!n&&standardDeliveries&&deliveries.map((d:Frame)=>String(d.message??'')).join('\n\n')===String(n.message??'');
     const backgroundInEnvelopes=!!n&&standardDeliveries&&String(deliveries[0].background??'')===String(n.background??'');
     const facts=n&&{external_delivery_allowed:parentBound,kind:n.kind,...(!messageInEnvelopes?{message:n.message}:{}),...(n.team&&n.notification_id?{message_id:n.notification_id}:{}),...(n.task_id?{task_id:n.task_id}:{}),...(n.upstream_work_id?{upstream_work_id:n.upstream_work_id}:{}),...(n.event_ids?{event_ids:n.event_ids}:{}),...(n.routing_reason?{routing_reason:n.routing_reason}:{}),...(n.returned_unrouted?{returned_unrouted:true}:{}),attachments:n.attachments.map((a:Frame)=>({id:a.id,kind:a.kind,name:a.name,mime:a.mime})),...(!backgroundInEnvelopes&&n.background!==undefined?{background:n.background}:{})};
     const isA2aUpstream=route.delivery==='upstream'&&(payload.upstream?.source_kind==='a2a'||String(payload.upstream?.parent_instance_id||'').startsWith('a2a:')||route.channel.startsWith('upstream:a2a:'));
     const a2aPeerLabel=payload.upstream?.peer_name||payload.upstream?.parent_instance_id||'外部 A2A Agent';
     const deliveryNote=route.channel==='internal:main'?'\n[BERNARD_MAIN_DELIVERY]\n本轮没有绑定外部收件渠道，只能在原授权内进行内部协调；不选择外发附件，内部事件默认静默结算。不得猜测收件人或沿用其他轮次的渠道。':route.delivery==='catalog'?'\n[BERNARD_MAIN_DELIVERY]\n本轮回复由独立 Webchat 读取已批准正文，写入后即可交付，不经过 Connect 或 IM。本渠道不发送通用附件，不选择attachment_ids；正式产物通过bernard_artifacts保存并用main_actions.artifact_publications批准，正文可给出稳定href供阅读和下载。':isA2aUpstream?`\n[BERNARD_MAIN_DELIVERY]\n本轮来自外部 A2A Agent（${a2aPeerLabel}），不经过 IM 或 Webchat。若无需派发 branch，直接回复最终正文即可自动完成任务；若需派发 branch 异步执行、向调用方提问或提交正式产物，请使用 bernard_upstream_report 显式汇报。`:route.delivery==='upstream'?'\n[BERNARD_MAIN_DELIVERY]\n本轮由上级 Bernard 实例接入，不经过 IM 或 Webchat。请用 bernard_upstream_report 显式汇报进度、提问、产物、跨领域协作或完成状态。':'';
     let projected;
     if(attachment){
      if(payload.webSubject!==this.webInputSubject())throw Error('web_input_disabled');
      try{projected=projectWebInputForMain(payload.message,this.webInputs.readBound(payload.webBatch,payload.webParts));}
      catch{throw Error('web_input_changed');}
     }
     if(payload.readingRequestId){const dispatch=this.readingContexts.beforeDispatch({ownerPrincipal:route.origin,project:this.o.project},payload.readingRequestId,id);if(dispatch.receiptStatus==='rejected')throw Error(dispatch.error?.code||'MESSAGE_REQUEST_REJECTED');payload.readingContext=dispatch.readingContext;}
     const prompt=(envelopes?envelopes+'\n\n':'')+(input?((projected?.message??payload.message)||'')+readingContextNote(payload.readingContext)+deliveryNote:'[BERNARD_MAIN_EVENT]'+deliveryNote+'\n'+JSON.stringify(facts));
     this.o.prepare(route,prompt,{id,mode,execution,historyScope,parentBound,readingReference:payload.readingContext?.artifactId?{artifactId:payload.readingContext.artifactId,revision:payload.readingContext.revision}:undefined,...(scheduled?{scheduled:true as const}:{}),...(payload.upstream?{upstream:payload.upstream}:{})});
     let readingSettled=false;const run=this.o.runner.run({type:'prompt',message:prompt,images:projected?.images??payload.images??[]},frame=>{
      this.activity.observe(id,frame);
      if(frame.type==='compaction_start'&&this.active?.id===id){
       this.active.abortable=true;
       if(this.active.cancelRequested&&!this.active.cancelPromise){this.active.cancelPromise=this.o.runner.control({type:'abort'});void this.active.cancelPromise.catch(()=>{});}
      }
      if(frame.type==='agent_start'&&this.active?.id===id){
       this.active.started=true;this.active.abortable=true;
       if(payload.readingRequestId&&!readingSettled){this.readingContexts.settleCommitted({ownerPrincipal:route.origin,project:this.o.project},payload.readingRequestId,id);readingSettled=true;}
       // Cancellation can race initial Pi startup. Do not send abort before
       // prompt acceptance and then accidentally start an uncancelled prompt.
       if(this.active.cancelRequested&&!this.active.cancelPromise){this.active.cancelPromise=this.o.runner.control({type:'abort'});void this.active.cancelPromise.catch(()=>{});}
      }
      if(frame.type==='agent_settled'&&this.active?.id===id)this.active.settled=true;
      if(frame.type==='agent_end'){
       const last=(frame.messages||[]).filter((m:Frame)=>m.role==='assistant').at(-1);
       if(last?.errorMessage||['error','aborted'].includes(last?.stopReason))failure=replyFailure(last.errorMessage||last.stopReason);
       else if(last)failure=undefined;
      }
      if((row.kind==='user'||attachment)&&!deferred)this.visible(peer,frame);
      else if(frame.type==='extension_ui_request'&&['select','confirm','input','editor'].includes(frame.method))void this.o.runner.control({type:'extension_ui_response',id:frame.id,cancelled:true}).catch(()=>{});
     });
     const text=await run;
     if(this.active?.cancelRequested)throw Error(this.active.settled?'main_turn_cancelled':'main_cancel_unconfirmed');
     const assembled=this.o.validatePrompt?.(id)||{ok:true,session_id:'',turn_id:''};
     if(!this.o.validatePrompt||!assembled.ok)this.executionContexts.assembled(id,assembled.session_id,assembled.turn_id,assembled.ok);
     if(!assembled.ok||failure||this.executionContexts.read(id).prompt_status!=='ready')throw new NoticeError('main_prompt_or_turn_failed');
     this.confirmTurn(id);
     if(row.kind==='review'&&!payload.notice.team&&!this.current(payload.notice))throw new NoticeError('main_event_became_obsolete');
     const disconnected=deferred||!peer||peer.socket.destroyed;
     const proposal={...payload};
     this.approve(id,proposal,text,!disconnected);
     Object.assign(payload,proposal); // Never persist a rolled-back decision on the failure path.
     runStatus='completed';
     if(row.kind==='review'&&this.streamRoute(route)&&payload.publicReplyVersion===1&&payload.decision.send&&typeof payload.webActivitySubject==='string'){
      for(const listener of this.approvedListeners)try{listener(payload.webActivitySubject,payload.decision.message);}catch{/* 已提交的批准不受订阅连接影响。 */}
     }
     if(row.kind==='user'&&!disconnected){
      peer.send({type:'agent_end',messages:payload.decision.send?[{role:'assistant',content:[{type:'text',text:payload.decision.message}],stopReason:'stop'}]:[]});
      peer.send({type:'agent_settled'});
     }
     this.deliverReady();
    }catch(error){
     cancelled=!!this.active?.cancelRequested&&this.active.settled===true;
     runError=new Error(turnErrorCode(error));
     // A saved decision, including silence, is immutable even if event emission fails.
     const saved=this.o.db.prepare('SELECT approved FROM main_turns WHERE id=?').get(id);
     if(Number(saved?.approved)>0){runStatus='completed';runError=undefined;continue;}
     if(cancelled){
      this.o.db.prepare("UPDATE main_turns SET status='cancelled',error='main_turn_cancelled',due=0 WHERE id=? AND status='running'").run(id);
      continue;
     }
     this.o.db.prepare("UPDATE main_turns SET status='failed',error=?,attempts=attempts+1,due=0 WHERE id=? AND status='running'").run(String((runError as Error).message).slice(0,500),id);
     let notifiedUpstream=false;
     if(input&&deferred&&(!scheduled||!this.hasScheduledHandoff(id))){
      // Fault feedback is separate from a model decision, never a false silent success.
      payload.failure_message=failure||replyFailure(error);
      this.o.db.prepare('UPDATE main_turns SET payload=? WHERE id=?').run(JSON.stringify(payload),id);
      this.failureReply(row,payload.failure_message);this.deliverReady();
      notifiedUpstream=this.route(String(row.route))?.delivery==='upstream';
     }
     if(!notifiedUpstream&&this.route(String(row.route))?.delivery==='upstream'){
      try{this.o.onUpstreamFailed?.(String(row.id),String(row.route),failure||replyFailure(error));}catch{}
     }
     if(row.kind==='user'&&!deferred){
      peer?.send({type:'agent_end',messages:[{role:'assistant',content:[],stopReason:'error',errorMessage:failure||replyFailure(error)}]});
      peer?.send({type:'agent_settled'});
     } // A failed review remains observable without triggering a new review.

    }finally{
     this.steer.finish(id,runStatus==='completed',cancelled);
     this.activity.finish(id,runStatus==='completed'?(payload.decision?.send?'approved':'suppressed'):cancelled?'cancelled':'failed');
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
 notifyReloading(){
  for(const peer of this.peers.values()){
   if(!peer.deferred||peer.route.delivery==='catalog'||peer.socket.destroyed)continue;
   try{peer.socket.end(JSON.stringify({kind:'reloading'})+'\n');}catch{}
  }
 }
 async close(){this.stopping=true;this.activity.close();this.documents.close();for(const socket of this.acpPeers)socket.destroy();if(this.wake)clearTimeout(this.wake);for(const peer of this.peers.values())if(!peer.socket.writableEnded)peer.socket.destroy();await this.o.runner.close();await Promise.allSettled(this.sends.values());}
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
