import type {TaskStore,Action} from '../src/store.ts';
import type {HostActivity} from './host-activity.ts';
import type {BranchController} from './admission.ts';
import {admitActions} from './admission.ts';
import {validateAdmissionAction} from './admission-store.ts';
import type {MainIngress} from './main-ingress.ts';
import type {MainTeamMessage} from './main-decision.ts';
import {TeamMessages,eventKey,transaction,type TeamDelivery} from './team-messages.ts';
import {ExecutionContexts} from './execution-context.ts';
import type {DeliveryEvidence} from './executors.ts';
import {safeErrorText} from '../src/tool-errors.ts';
import {MainDelegations,type MainDelegation} from './main-delegation.ts';
import {getWorkOrder,sameWorkOrigin,type WorkEnvelope} from './work-orders.ts';
import {resolveWorkAction} from './work-dispatch.ts';

type DeliveryBatch={branch?:any;main?:any};
export interface DeliveryReceiver{
 selectExecutor?(task:string):string;resolveExecutor?(task:string):string;beginBatch?(deliveries:readonly any[]):unknown;
 inspectDelivery?(delivery:any,batch?:any):unknown|Promise<unknown>;deliveryState?(delivery:any):unknown;sessionRef?(job:any):string|undefined;messageContext?(job:any):{origin?:any;related?:string[]}|undefined;
 acceptDelivery(delivery:any,kick:()=>void,canResume:()=>boolean,evidence?:DeliveryEvidence):Promise<string>;ackDelivery?(delivery:any,receipt:any):void;prepareMessageContexts?(jobs:readonly any[]):Promise<any[]>;
}
const parse=(value:any)=>JSON.parse(String(value));
const quietBlocks=new Set(['legacy_receipt_review_required','session_evidence_unavailable','main_receipt_conflict','main_execution_interrupted','interrupted','requires_task_action','manual_pause','waiting_reply_relation','admission_failed','main_unavailable','waiting_final_result','executor_disabled']);
const blockedFallbackMs=30000;
export class TeamRuntime{
 readonly messages:TeamMessages;
 readonly delegations:MainDelegations;
 private routing=false;
 private routeWork?:Promise<void>;
 private sends=new Map<string,Promise<void>>();
 private stopped=false;
 private blockedWatches=new Map<number,{state:string;checked:boolean}>();
 private recoveryCursor?:{created:number;message_id:string};
 private readonly activity?:HostActivity;
 readonly store:TaskStore;readonly controller:BranchController;readonly executor:DeliveryReceiver;readonly main?:MainIngress;
 constructor(store:TaskStore,controller:BranchController,executor:DeliveryReceiver,main?:MainIngress,activity?:HostActivity){
  this.activity=activity;
  this.store=store;this.controller=controller;this.executor=executor;this.main=main;
  this.messages=new TeamMessages(store.db);this.delegations=new MainDelegations(store.db);
  store.db.exec(`CREATE INDEX IF NOT EXISTS team_message_origin_recovery ON team_messages(route_status,error,sender_kind,kind,created,message_id);
   CREATE TABLE IF NOT EXISTS task_collaborations(
    task_id TEXT PRIMARY KEY,
    requester_task_id TEXT NOT NULL,
    requester_revision INTEGER NOT NULL,
    requester_message_id TEXT NOT NULL,
    requester_domain TEXT,
    path_refs TEXT NOT NULL DEFAULT '[]',
    delegation_chain TEXT NOT NULL DEFAULT '[]',
    created INTEGER NOT NULL
   );
   CREATE TABLE IF NOT EXISTS team_message_context(
    message_id TEXT PRIMARY KEY,
    path_refs TEXT NOT NULL DEFAULT '[]',
    delegation_chain TEXT NOT NULL DEFAULT '[]',
    created INTEGER NOT NULL
   );`);
  store.db.prepare("UPDATE team_messages SET route_status='pending_route' WHERE route_status='routing'").run();
 }
 kick(){if(this.stopped)return;if(!this.routing)this.routeWork=this.routePending().catch(()=>{});this.deliverPending();}
 private admittedOrigin(job:any){
  const rows=this.store.db.prepare("SELECT s.origin,r.response FROM task_sources AS s JOIN receipts AS r ON r.id='route:'||s.route_id WHERE s.task_id=?").all(job.id);
  const origins=rows.filter(row=>{try{return parse(row.response).some((item:any)=>item.id===job.id&&item.revision===job.revision);}catch{return false;}}).map(row=>parse(row.origin));
  if(origins.length&&origins.every(origin=>sameWorkOrigin(origin,origins[0])))return origins[0];
  if(job.revision===1){const source=this.store.db.prepare('SELECT origin FROM task_origins WHERE task_id=?').get(job.id);if(source)return parse(source.origin);}
 }
 private reportOrigin(job:any){const context=this.executor.messageContext?.(job);return context?.origin?.channel?context.origin:this.admittedOrigin(job);}
 private sourceTask(msg:any){
  if(msg.sender_kind==='branch'&&msg.source_task_id)return {id:String(msg.source_task_id),revision:Number(msg.source_revision)};
  if(msg.sender_kind!=='main')return;
  const refs=(parse(msg.related_message_ids) as string[]).map(id=>this.messages.get(id));
  if(!refs.length||refs.some(ref=>!ref?.source_task_id))return;
  const ids=new Set(refs.map(ref=>String(ref!.source_task_id)));if(ids.size!==1)return;
  const revisions=new Set(refs.map(ref=>Number(ref!.source_revision)));if(revisions.size!==1)return;
  return {id:[...ids][0],revision:[...revisions][0]};
 }
 private envelope(msg:any,delegation?:MainDelegation):WorkEnvelope{
  const work=getWorkOrder(this.store.db,'message:'+msg.message_id),source=this.sourceTask(msg),origin=parse(msg.origin);
  const kind=work?'work':msg.kind==='question'?'question':msg.kind==='peer_request'?'peer_request':'report';
  return {id:'message:'+msg.message_id,kind,work,origin,background:msg.background,message:msg.message,attachments:parse(msg.attachments),
   parent:msg.sender_kind==='branch'&&(msg.kind==='question'||msg.kind==='peer_request')&&source?{kind:'task',task_id:source.id,revision:source.revision,message_id:String(msg.message_id)}:{kind:'main'},
   authority:{message_id:delegation?String(msg.message_id):undefined,request:delegation?JSON.stringify(delegation.roots):'',allow_dispatch:!!work&&!!delegation,root_ids:delegation?.roots.map(root=>root.turn_id)},
   source_task_id:source?.id,source_revision:source?.revision,source_message_id:String(msg.message_id),related_message_ids:parse(msg.related_message_ids)};
 }
 private taskExecutor(taskId?:string):string|undefined{
  if(!taskId)return;
  const row=this.store.db.prepare('SELECT executor FROM task_executors WHERE task_id=?').get(taskId);
  return row?String(row.executor):undefined;
 }
 /** Synchronously validate main_actions.team_messages before staging them on the turn. */
 validateMainTeamMessages(origin:WorkEnvelope['origin'],messages:readonly MainTeamMessage[]){
  for(const item of messages){
   if(item.work){
    const {action}=resolveWorkAction(this.controller,item.work,origin,{
     allowExisting:true,
     allowSpecialists:true,
     checkOrigin:true,
    });
    validateAdmissionAction(action);
    const selected=this.controller.selectActions([action]);
    this.controller.validateActions(selected);
    continue;
   }
   if(item.reply_to_message_id){
    const question=this.messages.get(item.reply_to_message_id);
    if(!question||question.sender_kind!=='branch'||question.kind!=='question'||!question.source_task_id)throw Error('team_reply_not_current');
    const questionOrigin=parse(question.origin);
    if(!origin.project||!origin.channel||!sameWorkOrigin(questionOrigin,origin))throw Error('team_reply_origin_denied');
    const job=this.store.get(String(question.source_task_id));
    if(!job||job.revision!==Number(question.source_revision)||job.pause_reason!=='waiting_reply'||job.waiting_message_id!==question.message_id||!['running','paused'].includes(job.status))throw Error('team_reply_not_current');
    if(item.target_task_id&&this.store.resolveId(item.target_task_id)!==job.id)throw Error('team_reply_target_mismatch');
    continue;
   }
   if(item.target_task_id){
    const taskId=this.store.resolveId(item.target_task_id),job=this.store.get(taskId);
    if(!job)throw Error('任务ID不存在，请从任务列表选择。');
    const source=this.store.db.prepare('SELECT origin FROM task_origins WHERE task_id=?').get(job.id);
    if(!source||!sameWorkOrigin(parse(source.origin),origin))throw Error('team_delivery_origin_denied');
    if(job.status==='cancelled')throw Error('team_target_cancelled');
    if(['completed','failed'].includes(job.status))throw Error('team_target_requires_action');
    if(job.status==='paused')throw Error('暂停任务不能通过普通消息自动恢复；请使用 work(operation="resume") 或 reply_to_message_id。');
    continue;
   }
   throw Error('team_target_required');
  }
 }
 /** Deterministic branch routing: verify origin/revision, handle collaborations & peer_request, send ordinary reports straight to main. */
 private async routeBranch(msg:any){
  const envelope=this.envelope(msg),id=envelope.source_task_id,job=id&&this.store.get(id);
  if(!job||job.revision!==envelope.source_revision)throw Error('team_branch_stale_source');
  const source=job&&this.reportOrigin(job);
  if(!source||!sameWorkOrigin(source,envelope.origin))throw Error('team_branch_origin_denied');
  const hasCollab=!!this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_collaborations'").get();
  if(hasCollab&&msg.kind!=='peer_request'&&['completed','failed','question','progress','notice'].includes(String(msg.kind))){
   const collab=this.store.db.prepare('SELECT * FROM task_collaborations WHERE task_id=?').get(job.id);
   if(collab){
    if(msg.kind==='progress'){
     this.messages.acceptPlan(String(msg.message_id),{deliveries:[],task_actions:[],no_delivery_reason:'协助分支普通进展仅记录状态，不唤醒主推进者。'},'collaboration_suppressed',{requester_task_id:String(collab.requester_task_id)});
     return;
    }
    const requester=this.store.get(String(collab.requester_task_id));
    if(requester&&['queued','running','paused'].includes(requester.status)){
     if(msg.kind==='completed'&&this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='bernard_branch_runs'").get()){
      const runRow=this.store.db.prepare('SELECT completed_path_refs FROM bernard_branch_runs WHERE task_id=? AND revision=?').get(job.id,job.revision);
      if(runRow?.completed_path_refs&&this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='team_message_context'").get()){
       this.store.db.prepare('INSERT OR REPLACE INTO team_message_context(message_id,path_refs,delegation_chain,created) VALUES(?,?,?,?)')
        .run(String(msg.message_id),String(runRow.completed_path_refs),'[]',Date.now());
      }
     }
     this.acceptDelivery(msg,{target_kind:'task',target_id:requester.id,target_revision:requester.revision},'collaboration_return','协作任务结果回传发起方');
     return;
    }
    this.messages.acceptPlan(String(msg.message_id),{deliveries:[],task_actions:[],no_delivery_reason:'主推进者已结束，协助分支不独立对外交付。'},'collaboration_suppressed',{requester_task_id:String(collab.requester_task_id)});
    return;
   }
  }
  if(msg.kind==='peer_request'){
   if(hasCollab){
    const collab=this.store.db.prepare('SELECT requester_task_id FROM task_collaborations WHERE task_id=?').get(job.id);
    if(collab){
     this.messages.acceptPlan(String(msg.message_id),{deliveries:[],task_actions:[],no_delivery_reason:'协助分支不能再发起跨领域协作请求；请将建议交回主推进者统筹。'},'collaboration_suppressed',{requester_task_id:String(collab.requester_task_id)});
     return;
    }
   }
   const targetMeta=msg.trusted_target?parse(msg.trusted_target):undefined;
   const targetDomain=typeof targetMeta?.target_domain==='string'?targetMeta.target_domain.trim():'';
   const specialists=this.controller.specialists?.()??[];
   const spec=specialists.find(entry=>entry.id===targetDomain);
   if(!spec)throw Error('peer_request_target_domain_invalid');
   const requesterExec=this.taskExecutor(job.id);
   if(requesterExec&&spec.executor_id===requesterExec)throw Error('peer_request_self_domain_denied');
   const title=String(msg.background||msg.message).split('\n')[0].slice(0,120)||'跨领域协作';
   const action:Action={op:'start',title,instruction:String(msg.message),executor:spec.executor_id};
   const receipt='route:message:'+msg.message_id;
   const check=()=>{if(this.stopped)throw Error('team_stopping');};
   const accept=()=>{
    const refs=this.store.db.prepare('SELECT id FROM branch_admission_ops WHERE batch_receipt=? ORDER BY seq').all(receipt).map(row=>String(row.id));
    this.messages.acceptPlan(String(msg.message_id),{deliveries:[],task_actions:[action],routing_reason:'peer_request直派领域 '+spec.id},'peer_collaboration',{target_domain:spec.id,executor:spec.executor_id},refs);
   };
   await admitActions(this.controller,receipt,envelope.origin,[action],{},check,accept);
   const ctxRow=this.store.db.prepare('SELECT path_refs,delegation_chain FROM team_message_context WHERE message_id=?').get(msg.message_id);
   const pathRefs=ctxRow?String(ctxRow.path_refs):'[]';
   const chain=ctxRow?String(ctxRow.delegation_chain):'[]';
   const requesterDomain=requesterExec?.startsWith('bernard:')?requesterExec.slice(8):null;
   const admitted=this.controller.admissionStatus(receipt).tasks;
   for(const childJob of admitted){
    this.store.db.prepare(`INSERT OR IGNORE INTO task_collaborations(task_id,requester_task_id,requester_revision,requester_message_id,requester_domain,path_refs,delegation_chain,created)
     VALUES(?,?,?,?,?,?,?,?)`).run(childJob.id,job.id,job.revision,String(msg.message_id),requesterDomain,pathRefs,chain,Date.now());
   }
   this.main?.branchChanged();
   return;
  }
  const attachments=parse(msg.attachments||'[]');
  if(msg.kind==='progress'&&(!Array.isArray(attachments)||attachments.length===0)){
   this.messages.acceptPlan(String(msg.message_id),{deliveries:[],task_actions:[],no_delivery_reason:'普通进展仅记录状态，不唤醒 main 审阅。'},'progress_observed',{source_task_id:job.id,source_revision:job.revision});
   return;
  }
  this.acceptDelivery(msg,{target_kind:'main',target_id:'main'},'branch_report','分支汇报直达main');
 }
 /** Deterministic main team_messages routing: explicit work order or explicit task/reply target. */
 private async routeMain(msg:any){
  let delegation:MainDelegation|undefined;
  try{delegation=this.delegations.read(String(msg.message_id));}catch{}
  const envelope=this.envelope(msg,delegation);
  if(envelope.work){
   delegation=this.delegations.read(String(msg.message_id));
   const {action,basedOn}=resolveWorkAction(this.controller,envelope.work,envelope.origin,{
    allowExisting:true,
    allowSpecialists:true,
    checkOrigin:true,
   });
   const actions=[action],starts=action.op==='start'?1:0,receipt='route:message:'+msg.message_id;
   const check=()=>{
    if(this.stopped)throw Error('team_stopping');
    this.delegations.assertBudget(this.delegations.read(String(msg.message_id)),starts);
   };
   const accept=()=>{
    const refs=this.store.db.prepare('SELECT id FROM branch_admission_ops WHERE batch_receipt=? ORDER BY seq').all(receipt).map(row=>String(row.id));
    if(delegation)for(const root of delegation.roots)this.store.db.prepare('INSERT OR IGNORE INTO execution_receipts(context_id,receipt_id) VALUES(?,?)').run(root.turn_id,receipt.replace(/^route:/,''));
    this.messages.acceptPlan(String(msg.message_id),{deliveries:[],task_actions:actions,based_on:basedOn},'upstream',{target:action.op==='start'?(action.executor||'branch'):'task:'+action.task_id},refs);
   };
   await admitActions(this.controller,receipt,envelope.origin,actions,basedOn,check,accept);
   return;
  }
  const targetMeta=msg.trusted_target?parse(msg.trusted_target):undefined;
  if(!targetMeta)throw Error('team_target_required');
  let candidate:any;
  if(targetMeta.reply_to_message_id){
   const question=this.messages.get(String(targetMeta.reply_to_message_id));
   if(!question||question.sender_kind!=='branch'||question.kind!=='question'||!question.source_task_id)throw Error('team_reply_not_current');
   const job=this.store.get(String(question.source_task_id));
   if(!job||job.revision!==Number(question.source_revision))throw Error('team_reply_not_current');
   if(targetMeta.target_task_id&&this.store.resolveId(String(targetMeta.target_task_id))!==job.id)throw Error('team_reply_target_mismatch');
   candidate={target_kind:'task',target_id:job.id,target_revision:job.revision,reply_to_message_id:String(targetMeta.reply_to_message_id),background:msg.background,message:msg.message,attachment_ids:envelope.attachments.map(a=>a.id)};
  }else if(targetMeta.target_task_id){
   const taskId=this.store.resolveId(String(targetMeta.target_task_id)),job=this.store.get(taskId);
   if(!job)throw Error('team_stale_candidate');
   if(job.status==='paused')throw Error('暂停任务不能因普通补充自动恢复。');
   candidate={target_kind:'task',target_id:job.id,target_revision:job.revision,background:msg.background,message:msg.message,attachment_ids:envelope.attachments.map(a=>a.id)};
  }else{
   throw Error('team_target_required');
  }
  transaction(this.store.db,()=>{
   if(this.stopped)throw Error('team_stopping');
   const {deliveries}=this.validate(msg,{deliveries:[candidate],task_actions:[]});
   this.messages.acceptPlan(String(msg.message_id),{deliveries,task_actions:[]},'direct',{target_id:candidate.target_id,...(candidate.reply_to_message_id?{reply_to_message_id:candidate.reply_to_message_id}:{})});
  });
 }
 private async routePending(){
  this.routing=true;
  try{
   const rows=this.store.db.prepare("SELECT * FROM team_messages WHERE route_status='pending_route' AND due<=? ORDER BY created,message_id LIMIT 16").all(Date.now());
   for(const msg of rows){
    if(this.stopped)break;
    this.store.db.prepare("UPDATE team_messages SET route_status='routing' WHERE message_id=? AND route_status='pending_route'").run(msg.message_id);
    try{
     const accepted=this.store.db.prepare("SELECT decision,external_ref FROM team_route_plans WHERE message_id=? AND status='accepted'").get(msg.message_id);
     if(accepted){const plan=parse(accepted.decision);this.store.db.prepare('UPDATE team_messages SET route_status=?,error=NULL WHERE message_id=?').run(plan.deliveries.length||plan.task_actions.length||accepted.external_ref?'routed':'no_delivery',msg.message_id);this.controller.kick();continue;}
     if(msg.dispatch_class==='external'){
      const ref=parse(msg.trusted_target)?.outbox_id,turn=typeof ref==='string'?this.store.db.prepare('SELECT payload FROM main_turns WHERE id=?').get(ref):undefined,decision=turn&&parse(turn.payload).decision;
      if(!decision?.send||decision.message!==msg.message||JSON.stringify((decision.attachment_ids||[]).slice().sort())!==JSON.stringify(parse(msg.attachments).map((a:any)=>a.id).sort()))throw Error('team_external_requires_existing_outbox_reference');
      this.messages.acceptPlan(String(msg.message_id),{deliveries:[],task_actions:[]},'external',{outbox_id:ref},[],ref);continue;
     }
     if(msg.dispatch_class==='internal_bound'){
      this.acceptDelivery(msg,parse(msg.trusted_target),'bound');continue;
     }
     if(msg.sender_kind==='branch'){
      await this.routeBranch(msg);continue;
     }
     if(msg.sender_kind==='main'){
      await this.routeMain(msg);continue;
     }
     throw Error('team_unsupported_unrouted_sender');
    }catch(error){
     if(['routed','no_delivery'].includes(String(this.messages.get(String(msg.message_id))?.route_status)))continue;
     if(this.stopped){this.store.db.prepare("UPDATE team_messages SET route_status='pending_route' WHERE message_id=? AND route_status='routing'").run(msg.message_id);continue;}
     this.store.db.prepare("UPDATE team_messages SET route_status='route_failed',error=?,updated=? WHERE message_id=? AND route_status='routing'").run(safeErrorText(error),Date.now(),msg.message_id);
     this.fault(msg,'routing',safeErrorText(error));
    }
   }
  }finally{this.routing=false;}
 }
 private acceptDelivery(msg:any,target:any,source:string,reason=''){
  return transaction(this.store.db,()=>{
   const destination={...target};
   const candidate={...destination,background:msg.background,message:msg.message,attachment_ids:parse(msg.attachments).map((a:any)=>a.id)};
   for(const key of Object.keys(candidate))if(candidate[key]===undefined)delete candidate[key];
   const {deliveries}=this.validate(msg,{deliveries:[candidate],task_actions:[]});
   const plan_id=this.messages.acceptPlan(String(msg.message_id),{deliveries,task_actions:[],...(reason?{routing_reason:reason}:{})},source,{target_kind:target.target_kind,target_id:target.target_id});return {plan_id};
  });
 }
 mainAnswer(questionId:string,origin:WorkEnvelope['origin'],message:string,turnId:string){
  const question=this.messages.get(questionId);
  if(!question||question.kind!=='question'||!sameWorkOrigin(parse(question.origin),origin))throw Error('team_question_not_manageable');
  if(question.sender_kind!=='branch'||!question.source_task_id)throw Error('team_question_not_manageable');
  const task_id=String(question.source_task_id),revision=Number(question.source_revision);
  return this.acceptWorkReply({id:'direct-answer:'+questionId,kind:'answer',origin:{role:origin.role,project:origin.project,channel:origin.channel},background:'上级答复原问题',message,attachments:[],parent:{kind:'main'},
   authority:{request:'',allow_dispatch:false}}, {task_id,revision,reply_to_message_id:questionId},turnId);
 }
 async acceptWorkReply(envelope:WorkEnvelope,target:{task_id:string;revision:number;reply_to_message_id:string},turnId?:string){
  if(!target.task_id||!target.reply_to_message_id)throw Error('team_reply_target_required');
  const ctx=envelope.authority.route_id&&this.store.db.prepare('SELECT context_id FROM execution_receipts WHERE receipt_id=?').get(envelope.authority.route_id);
  const result=transaction(this.store.db,()=>{
   const key=eventKey('work-reply',envelope.id),previous=this.store.db.prepare('SELECT execution_context_id FROM team_messages WHERE producer_key=?').get(key);
   const id=this.messages.accept({producer_key:key,sender_kind:'main',execution_context_id:previous?.execution_context_id?String(previous.execution_context_id):turnId??(ctx?String(ctx.context_id):undefined),origin:envelope.origin,kind:'message',background:envelope.background,message:envelope.message,attachments:envelope.attachments,
    in_reply_to:target.reply_to_message_id,related_message_ids:[target.reply_to_message_id!],dispatch_class:'internal_bound',trusted_target:{target_kind:'task',target_id:target.task_id,target_revision:target.revision,reply_to_message_id:target.reply_to_message_id}});
   const plan=this.store.db.prepare("SELECT plan_id FROM team_route_plans WHERE message_id=? AND status='accepted'").get(id);
   if(plan)return {plan_id:Number(plan.plan_id),message_id:id,duplicate:true};
   return {...this.acceptDelivery(this.messages.get(id),{target_kind:'task',target_id:target.task_id,target_revision:target.revision,reply_to_message_id:target.reply_to_message_id},turnId?'bound':'direct'),message_id:id};
  });this.kick();return result;
 }
 private validate(msg:any,p:any):{actions:never[];deliveries:TeamDelivery[]}{
  if(!p||!Array.isArray(p.deliveries)||!Array.isArray(p.task_actions)||p.task_actions.length||p.deliveries.length>50||Object.keys(p).some(key=>!['deliveries','task_actions','no_delivery_reason'].includes(key)))throw Error('team_invalid_plan');
  if(!p.deliveries.length&&!(typeof p.no_delivery_reason==='string'&&p.no_delivery_reason.trim()))throw Error('team_no_delivery_reason_required');
  const attachments=parse(msg.attachments),origin=parse(msg.origin),targets=new Set<string>();
  const deliveries:TeamDelivery[]=p.deliveries.map((d:any)=>{
   if(!d||!['main','task'].includes(d.target_kind)||typeof d.target_id!=='string'||Object.keys(d).some(key=>!['target_kind','target_id','target_revision','reply_to_message_id','background','message','attachment_ids'].includes(key)))throw Error('team_invalid_delivery');
   const key=d.target_kind+':'+d.target_id;if(targets.has(key))throw Error('team_conflicting_target');targets.add(key);
   if(d.reply_to_message_id!==undefined&&(typeof d.reply_to_message_id!=='string'||!d.reply_to_message_id.trim()))throw Error('team_invalid_reply');
   if(d.background!==msg.background||d.message!==msg.message)throw Error('route_payload_must_be_unchanged');
   const ids=d.attachment_ids||[];if(!Array.isArray(ids)||new Set(ids).size!==ids.length||ids.some((id:any)=>!attachments.some((a:any)=>a.id===id)))throw Error('team_invalid_attachments');
   let executor:string|undefined;
   if(d.target_kind==='main'){if(d.target_id!=='main'||d.reply_to_message_id!==undefined)throw Error('team_invalid_main_target');}
   else{
    const job=this.store.get(d.target_id);if(!job||job.revision!==d.target_revision)throw Error('team_stale_candidate');
    const source=this.store.db.prepare('SELECT origin FROM task_origins WHERE task_id=?').get(job.id);
    if(!source||['role','project','channel'].some(key=>parse(source.origin)[key]!==origin[key]))throw Error('team_delivery_origin_denied');
    if(job.status==='cancelled')throw Error('team_target_cancelled');
    if(d.reply_to_message_id!==undefined){
     const question=this.messages.get(d.reply_to_message_id);
     if(!question||question.sender_kind!=='branch'||question.kind!=='question'||question.source_task_id!==job.id||question.source_revision!==job.revision||job.pause_reason!=='waiting_reply'||job.waiting_message_id!==question.message_id||!['running','paused'].includes(job.status))throw Error('team_reply_not_current');
     const questionOrigin=parse(question.origin);if(!origin.project||!origin.channel||['role','project','channel'].some(key=>questionOrigin[key]!==origin[key]))throw Error('team_reply_origin_denied');
    }else if(['completed','failed'].includes(job.status))throw Error('team_target_requires_action');
    executor=this.executor.selectExecutor?.(job.id)||this.executor.resolveExecutor?.(job.id)||this.store.db.prepare('SELECT executor FROM task_executors WHERE task_id=?').get(job.id)?.executor as string|undefined;
   }
   return {target_kind:d.target_kind,target_id:d.target_id,target_revision:d.target_revision,reply_to_message_id:d.reply_to_message_id,executor,background:msg.background,message:msg.message,attachments:attachments.filter((a:any)=>ids.includes(a.id))};
  });return {actions:[],deliveries};
 }
 private waitingState(d:any){
  const task=d.target_kind==='task'?d.target_id:'source_task_id' in d?d.source_task_id:this.store.db.prepare('SELECT source_task_id FROM team_messages WHERE message_id=?').get(d.message_id)?.source_task_id;
  const job=task?this.store.db.prepare('SELECT revision,status,pause_reason,waiting_message_id,session_file FROM tasks WHERE id=?').get(task):undefined;
  const operation=d.depends_on_op?this.store.db.prepare('SELECT status,error FROM branch_admission_ops WHERE id=?').get(d.depends_on_op):undefined;
  const main=this.main&&this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='main_state'").get()?this.store.db.prepare('SELECT session_file,session_id FROM main_state WHERE id=1').get():undefined;
  const mainTurn=d.target_kind==='main'&&this.main&&this.store.db.prepare('SELECT status FROM main_turns WHERE id=?').get(d.receiver_key);
  let native;try{native=d.target_kind==='main'?this.main?.receiptState?.(d):this.executor.deliveryState?.(d);}catch(error){native={error:String((error as Error).message||error)};}
  return JSON.stringify([d.blocked_reason,job,operation,main,mainTurn,!!this.main,this.controller.occupiedSlots,this.controller.maxConcurrent,native]);
 }
 private refreshBlocked(){
  const db=this.store.db,seen=new Set<number>(),now=Date.now();
  for(const row of db.prepare("SELECT d.delivery_id,d.message_id,d.target_kind,d.target_id,d.target_revision,d.target_session,d.executor,d.depends_on_op,d.blocked_reason,d.receiver_key,d.due,m.source_task_id FROM team_deliveries d JOIN team_messages m ON m.message_id=d.message_id WHERE d.status='blocked'").all()){
   const id=Number(row.delivery_id),state=this.waitingState(row),previous=this.blockedWatches.get(id);seen.add(id);
   if(!previous||previous.state!==state){this.blockedWatches.set(id,{state,checked:false});db.prepare('UPDATE team_deliveries SET due=0 WHERE delivery_id=?').run(id);}
   else if(previous.checked&&quietBlocks.has(String(row.blocked_reason))&&Number(row.due)<=now)db.prepare('UPDATE team_deliveries SET due=? WHERE delivery_id=?').run(now+blockedFallbackMs,id);
  }
  for(const id of this.blockedWatches.keys())if(!seen.has(id))this.blockedWatches.delete(id);
 }
 private deliverPending(){
  this.refreshBlocked();const pending=this.messages.pending(),groups=new Map<string,{delivery:any;prepared:any}[]>(),batches=new Map<number,DeliveryBatch>();
  for(const d of pending){try{const id=d.target_kind==='task'?(d.executor||this.executor.resolveExecutor?.(String(d.target_id))||'branch'):'main',key=d.target_kind+':'+id,list=groups.get(key)||[];list.push({delivery:d,prepared:d.target_session?d:{...d,target_session:this.sessionRef(d)}});groups.set(key,list);}catch(error){this.evidenceFailure(d,error);}}
  const lanes=new Map<string,any[]>();
  for(const items of groups.values()){
   try{const prepared=items.map(item=>item.prepared),batch:DeliveryBatch=prepared[0].target_kind==='task'?{branch:this.executor.beginBatch?.(prepared)}:{main:this.main?.beginReceiptBatch?.(prepared)};
    for(const {delivery:d}of items){batches.set(Number(d.delivery_id),batch);const lane=d.target_kind+':'+d.target_id,list=lanes.get(lane)||[];list.push(d);lanes.set(lane,list);}
   }catch(error){for(const {delivery:d}of items)this.evidenceFailure(d,error);}
  }
  for(const [lane,items]of lanes){if(this.sends.has(lane))continue;const work=(async()=>{for(const d of items){try{await this.deliver(d,batches.get(Number(d.delivery_id)));}catch(error){this.failure(d,error);}if(this.store.db.prepare('SELECT status FROM team_deliveries WHERE delivery_id=?').get(d.delivery_id)?.status==='inflight')break;}})().finally(()=>this.sends.delete(lane));this.sends.set(lane,work);}
 }
 private sessionRef(d:any){if(d.target_kind==='main')return this.main?.sessionRef?.();const job=this.store.get(d.target_id);return job?(this.executor.sessionRef?this.executor.sessionRef(job):job.session_file||undefined):undefined;}
 private async deliver(d:any,batch?:DeliveryBatch){
  const release=await this.activity?.acquire('team-delivery');
  try{
  const db=this.store.db,msg=this.messages.get(String(d.message_id))!;
  if(!batch){try{const prepared=d.target_session?d:{...d,target_session:this.sessionRef(d)};batch=d.target_kind==='task'?{branch:this.executor.beginBatch?.([prepared])}:{main:this.main?.beginReceiptBatch?.([prepared])};}catch(error){this.evidenceFailure(d,error);return;}}
  let evidence:DeliveryEvidence|undefined;
  const deliveryBatch=batch;
  const inspect=async()=>{const receipt=d.target_kind==='task'?await this.executor.inspectDelivery?.(d,deliveryBatch.branch):this.main?.inspectReceipt?.(d,deliveryBatch.main);evidence={file:d.target_session,receipt};return receipt;};
  if(d.target_session){let receipt;try{receipt=await inspect();}catch(error){this.evidenceFailure(d,error);return;}if(receipt){if(d.target_kind==='task'&&this.executor.ackDelivery)this.executor.ackDelivery(d,receipt);else this.messages.ack(Number(d.delivery_id),receipt);return;}}
  if(['legacy_receipt_review_required','session_evidence_unavailable','main_receipt_conflict'].includes(String(d.blocked_reason))){this.block(d,String(d.blocked_reason));return;}
  if(d.depends_on_op){
   const op=db.prepare('SELECT * FROM branch_admission_ops WHERE id=?').get(d.depends_on_op);if(op?.status==='failed'){this.block(d,'admission_failed',String(op.error));return;}if(!op||op.status!=='admitted'){this.block(d,'waiting_admission');return;}
   const result=parse(op.result)[0];if(!result)throw Error('team_operation_result_missing');d={...d,target_id:result.id,target_revision:result.revision};db.prepare('UPDATE team_deliveries SET target_id=?,target_revision=? WHERE delivery_id=? AND target_session IS NULL').run(result.id,result.revision,d.delivery_id);new ExecutionContexts(db).linkMessageTasks(String(d.message_id),String(op.id));
  }
  if(d.target_kind==='main'){
   if(!this.main){this.block(d,'main_unavailable');return;}
   const origin=parse(msg.origin),task=msg.source_task_id?this.store.get(String(msg.source_task_id)):undefined;
   if(origin.notification_policy==='final_only'&&['artifact','notice','progress'].includes(String(msg.kind))&&parse(d.attachments).length&&task&&['queued','running','paused'].includes(task.status)){this.block(d,'waiting_final_result');return;}
   const turn=this.main.enqueueTeam(d,msg);this.main.confirmTurn(turn.event_id,batch.main);const state=db.prepare('SELECT status FROM main_turns WHERE id=?').get(turn.event_id);
   if(['failed','interrupted'].includes(String(state?.status))){this.block(d,'main_execution_interrupted');return;}
   db.prepare("UPDATE team_deliveries SET status='inflight',blocked_reason=NULL,due=?,updated=? WHERE delivery_id=? AND status!='delivered'").run(Date.now()+500,Date.now(),d.delivery_id);return;
  }
  const job=this.store.get(d.target_id),ref=!d.target_session&&job?this.sessionRef(d):undefined;
  if(ref){d={...d,target_session:ref};db.prepare('UPDATE team_deliveries SET target_session=? WHERE delivery_id=? AND target_session IS NULL').run(ref,d.delivery_id);try{const receipt=await inspect();if(receipt){if(this.executor.ackDelivery)this.executor.ackDelivery(d,receipt);else this.messages.ack(Number(d.delivery_id),receipt);return;}}catch(error){this.evidenceFailure(d,error);return;}}
  const status=await this.executor.acceptDelivery(d,()=>this.controller.kick(),()=>this.controller.occupiedSlots<this.controller.maxConcurrent,evidence);
  // resumeWaitingReply re-queues a paused task before it calls kick and carries no signal of its own; this is its caller.
  if(d.target_kind==='task')this.main?.branchChanged();
  if(status==='delivered')return;
  if(status==='obsolete'||status==='unsupported'){db.prepare("UPDATE team_deliveries SET status=?,error=?,updated=? WHERE delivery_id=? AND status!='delivered'").run(status==='obsolete'?'obsolete':'failed',status,Date.now(),d.delivery_id);this.fault(msg,'delivery:'+d.delivery_id,status);return;}
  if(status==='inflight'){db.prepare("UPDATE team_deliveries SET status='inflight',blocked_reason=NULL,due=? WHERE delivery_id=? AND status!='delivered'").run(Date.now()+500,d.delivery_id);return;}
  this.block(d,status);
  }finally{release?.();}
 }
 private evidenceFailure(d:any,error:unknown){const message=String((error as Error).message);this.block(d,message==='team_session_changed_during_scan'?'waiting_session_evidence':'session_evidence_unavailable',message);}
 private block(d:any,reason:string,error?:string){
  this.store.db.prepare("UPDATE team_deliveries SET status='blocked',blocked_reason=?,error=?,due=?,updated=? WHERE delivery_id=? AND status!='delivered'").run(reason,error||null,Date.now()+blockedFallbackMs,Date.now(),d.delivery_id);
  this.blockedWatches.set(Number(d.delivery_id),{state:this.waitingState({...d,blocked_reason:reason}),checked:true});
  if(['session_evidence_unavailable','main_receipt_conflict','legacy_receipt_review_required','main_execution_interrupted','interrupted','requires_task_action','executor_disabled'].includes(reason)&&!d.fault_message_id){const fault=this.fault(this.messages.get(String(d.message_id))!,'delivery:'+d.delivery_id,reason);if(fault)this.store.db.prepare('UPDATE team_deliveries SET fault_message_id=? WHERE delivery_id=?').run(fault,d.delivery_id);}
 }
 private failure(d:any,error:unknown){
  const db=this.store.db,current=db.prepare('SELECT * FROM team_deliveries WHERE delivery_id=?').get(d.delivery_id);if(!current||current.status==='delivered')return;
  const attempts=Number(current.attempts)+1,message=safeErrorText(error).slice(0,500),delay=Math.min(60000,1000*2**Math.min(attempts-1,6))+Math.floor(Math.random()*200);
  db.prepare("UPDATE team_deliveries SET status='pending',attempts=?,error=?,due=?,updated=? WHERE delivery_id=? AND status!='delivered'").run(attempts,message,Date.now()+delay,Date.now(),d.delivery_id);
  if(attempts>=5&&!current.fault_message_id){const fault=this.fault(this.messages.get(String(d.message_id))!,'delivery:'+d.delivery_id,message);if(fault)db.prepare('UPDATE team_deliveries SET fault_message_id=? WHERE delivery_id=?').run(fault,d.delivery_id);}
 }
 private fault(msg:any,object:string,error:string){
  if(msg.sender_kind==='broker'&&msg.kind==='control_fault')return;
  const key=eventKey('team-fault',msg.message_id,object),prior=this.store.db.prepare('SELECT message_id FROM team_messages WHERE producer_key=?').get(key);if(prior)return String(prior.message_id);
  const recovery=error==='requires_task_action'?'；目标已结束本轮，需要上级明确交办续办，不能重投原消息。':'';
  const message=`消息 ${msg.message_id}；对象 ${object}；需要核对：${error.slice(0,300)}${recovery}`;
  return this.messages.accept({producer_key:key,sender_kind:'broker',origin:parse(msg.origin),kind:'control_fault',background:'broker确定性故障反馈',message,dispatch_class:'internal_bound',trusted_target:{target_kind:'main',target_id:'main'}});
 }
 async recoverDeniedTerminalReports(limit=64){
  let recovered=0;const cursor=this.recoveryCursor;
  const rows=this.store.db.prepare(`SELECT m.* FROM team_messages AS m JOIN tasks AS t ON t.id=m.source_task_id AND t.revision=m.source_revision
   WHERE m.sender_kind='branch' AND m.route_status='route_failed' AND m.error='team_branch_origin_denied'
   AND m.kind IN ('completed','failed','cancelled') AND t.status IN ('completed','failed','cancelled')
   AND (? IS NULL OR m.created<? OR (m.created=? AND m.message_id<?))
   AND NOT EXISTS(SELECT 1 FROM team_messages AS r WHERE r.source_event_key='branch-origin-recovery:'||m.message_id)
   ORDER BY m.created DESC,m.message_id DESC LIMIT ?`).all(cursor?cursor.created:null,cursor?.created||0,cursor?.created||0,cursor?.message_id||'',limit);
  const jobs=rows.map(row=>this.store.get(String(row.source_task_id))).filter((job):job is NonNullable<typeof job>=>!!job);
  const ready=new Set(this.executor.prepareMessageContexts?await this.executor.prepareMessageContexts(jobs):jobs);
  for(const row of rows){
   const job=this.store.get(String(row.source_task_id));
   if(!job||!ready.has(job)||job.revision!==Number(row.source_revision))continue;
   const source=this.reportOrigin(job);
   if(!source||!source.channel)continue;
   this.messages.accept({producer_key:eventKey('branch-origin-recovery',row.message_id),source_event_key:'branch-origin-recovery:'+row.message_id,sender_kind:'branch',source_task_id:job.id,source_revision:job.revision,execution_context_id:row.execution_context_id?String(row.execution_context_id):undefined,origin:source,kind:String(row.kind),background:String(row.background),message:String(row.message),attachments:parse(row.attachments),related_message_ids:parse(row.related_message_ids)});
   recovered++;
  }
  const last=rows.at(-1);
  this.recoveryCursor=rows.length===limit&&last?{created:Number(last.created),message_id:String(last.message_id)}:undefined;
  return {recovered,remaining:rows.length===limit};
 }
 retry(id:string){
  return transaction(this.store.db,()=>{
   const routes=this.store.db.prepare("UPDATE team_messages SET route_status='pending_route',error=NULL,due=0 WHERE message_id=? AND route_status='route_failed'").run(id).changes;
   const deliveryRows=this.store.db.prepare("SELECT delivery_id FROM team_deliveries WHERE (message_id=? OR delivery_id=?) AND status IN ('blocked','failed') AND blocked_reason NOT IN ('legacy_receipt_review_required','session_evidence_unavailable','main_receipt_conflict','main_execution_interrupted','interrupted','requires_task_action')").all(id,Number.isSafeInteger(Number(id))?Number(id):-1);
   for(const row of deliveryRows){
    this.store.db.prepare("UPDATE team_deliveries SET status='pending',blocked_reason=NULL,error=NULL,due=0 WHERE delivery_id=?").run(row.delivery_id);
    this.blockedWatches.delete(Number(row.delivery_id));
   }
   return {retried:!!(routes||deliveryRows.length)};
  });
 }
 async close(){this.stopped=true;await this.routeWork;await Promise.allSettled(this.sends.values());}
}
