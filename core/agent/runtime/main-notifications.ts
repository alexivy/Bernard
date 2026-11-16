import type {DatabaseSync} from 'node:sqlite';
import type {Origin} from './broker-client.ts';
import type {ExecutionRecord} from './execution-context.ts';
import type {MainActions} from './main-decision.ts';
import {MainDelegations} from './main-delegation.ts';
import {digest} from './team-messages.ts';
import {NoticeError} from './notice-contract.ts';

type Route={channel:string;origin:string;delivery?:'catalog'};
export type NotificationUpdate={op:'add'|'remove';work_ref:string;target_ref:string};
type Work={ref:string;origin:Origin;result_ref?:string;pending?:boolean};
export type NotificationDelivery={id:number;work_ref:string;result_ref:string;target:string;route:string;origin:string;context_id:string;binding_context:string;message:string;state:string;attempts:number;due:number;created:number;error:string|null;reported:number};
const parse=(value:unknown)=>JSON.parse(String(value));
const identity=(origin:Origin):Origin=>({role:origin.role,project:origin.project,channel:origin.channel});
const sameOrigin=(a:Origin,b:Origin)=>a.role==='front'&&b.role==='front'&&a.project===b.project&&a.channel===b.channel;
const fail=(reason:string):never=>{throw new NoticeError(reason);};
export class MainNotifications{
 readonly db:DatabaseSync;
 private routes:()=>readonly Route[];
 constructor(db:DatabaseSync,routes:()=>readonly Route[]){
  this.db=db;this.routes=routes;
  db.exec(`CREATE TABLE IF NOT EXISTS main_notification_bindings(
   id INTEGER PRIMARY KEY AUTOINCREMENT,work_ref TEXT NOT NULL,target TEXT NOT NULL,resolved_ref TEXT,origin TEXT NOT NULL,context_id TEXT NOT NULL,
   active INTEGER NOT NULL DEFAULT 1,error TEXT,reported INTEGER NOT NULL DEFAULT 0,created INTEGER NOT NULL DEFAULT 0,updated INTEGER NOT NULL DEFAULT 0,UNIQUE(work_ref,target));
   CREATE TABLE IF NOT EXISTS main_notification_outbox(
   id INTEGER PRIMARY KEY AUTOINCREMENT,work_ref TEXT NOT NULL,result_ref TEXT NOT NULL,target TEXT NOT NULL,route TEXT NOT NULL,origin TEXT NOT NULL,context_id TEXT NOT NULL,binding_context TEXT NOT NULL,
   message TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'pending',attempts INTEGER NOT NULL DEFAULT 0,due INTEGER NOT NULL DEFAULT 0,error TEXT,
   reported INTEGER NOT NULL DEFAULT 0,created INTEGER NOT NULL DEFAULT 0,updated INTEGER NOT NULL DEFAULT 0,UNIQUE(result_ref,target));
   CREATE INDEX IF NOT EXISTS main_notification_pending ON main_notification_outbox(state,due,id);
   CREATE INDEX IF NOT EXISTS main_notification_result ON main_turns(json_extract(payload,'$.notification_result.work_ref'),approved DESC)
   WHERE approved>0 AND json_extract(payload,'$.notification_result.work_ref') IS NOT NULL;`);
  db.prepare("UPDATE main_notification_outbox SET state='uncertain',error='delivery_interrupted_unknown',reported=0,updated=? WHERE state='sending'").run(Date.now());
 }
 private has(table:string){return !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);}
 targets(){return [...new Map(this.routes().filter(route=>route.channel!=='internal:main'&&route.delivery!=='catalog'&&!route.origin.startsWith('bridge:')).map(route=>[route.origin,{target_ref:route.origin,channel:route.origin.split(':')[0]}])).values()];}
 private target(ref:string){const route=this.routes().find(route=>route.origin===ref&&route.channel!=='internal:main'&&route.delivery!=='catalog'&&!route.origin.startsWith('bridge:'));return route||fail('notification_target_unavailable');}
 resolve(ref:string):Work{
  const task=/^task:(.+)@(\d+)$/.exec(ref);
  if(task){
   if(!this.has('tasks')||!this.has('task_origins'))return fail('notification_work_missing');
   const row=this.db.prepare('SELECT t.id,t.revision,t.status,o.origin FROM tasks AS t JOIN task_origins AS o ON o.task_id=t.id WHERE t.id=?').get(task[1]);
   if(!row)return fail('notification_work_missing');
   if(row.revision!==Number(task[2]))return fail('notification_work_stale');
   if(row.status==='cancelled')return fail('notification_work_cancelled');
   const canonical='task:'+row.id+'@'+row.revision;
   return {ref:canonical,origin:identity(parse(row.origin)),...(['completed','failed'].includes(String(row.status))?{result_ref:canonical+':'+row.status}:{})};
  }
  if(ref.startsWith('ihub:')){
   const row=this.has('ihub_matters')&&this.db.prepare('SELECT envelope,status,summary,error FROM ihub_matters WHERE id=?').get(ref.slice(5));
   if(!row)return fail('notification_work_missing');
   if(['cancelled','cancelling'].includes(String(row.status)))return fail('notification_work_cancelled');
   return {ref,origin:identity(parse(row.envelope).origin),...(['completed','blocked','interrupted'].includes(String(row.status))?{result_ref:ref+':'+row.status+':'+digest([row.summary,row.error])}:{})};
  }
  if(ref.startsWith('route:')){
   const id=ref.slice(6),row=this.has('routes')&&this.db.prepare('SELECT * FROM routes WHERE id=?').get(id),source=this.db.prepare('SELECT origin FROM route_origins WHERE route_id=?').get(id);
   if(!row||!source)return fail('notification_work_missing');
   const columns=new Set(this.db.prepare('PRAGMA table_info(routes)').all().map(column=>column.name));
   if(columns.has('parent_route_id')&&Number(this.db.prepare('SELECT count(*) AS n FROM routes WHERE parent_route_id=?').get(id)!.n)>1)return fail('notification_work_ambiguous_choose_task_or_ihub');
   if(this.has('ihub_matters')&&this.db.prepare('SELECT 1 FROM ihub_matters WHERE id=?').get(ref))return this.resolve('ihub:'+ref);
   const operations=this.has('branch_admission_ops')?this.db.prepare('SELECT status,result FROM branch_admission_ops WHERE batch_receipt=? ORDER BY seq').all(ref):[];
   if(operations.length>1)return fail('notification_work_ambiguous_choose_task_or_ihub');
   if(operations.some(operation=>operation.status==='pending'))return {ref,origin:identity(parse(source.origin)),pending:true};
   const jobs=operations.filter(operation=>operation.status==='admitted').flatMap(operation=>parse(operation.result));
   const accepted=this.db.prepare('SELECT response FROM receipts WHERE id=?').get(ref);
   const tasks=jobs.length?jobs:accepted?parse(accepted.response):[];
   if(tasks.length>1)return fail('notification_work_ambiguous_choose_task_or_ihub');
   if(tasks.length===1)return this.resolve('task:'+tasks[0].id+'@'+tasks[0].revision);
   if(row.status==='failed')return fail('notification_work_not_admitted');
   return {ref,origin:identity(parse(source.origin)),pending:true};
  }
  return fail('notification_invalid_work_ref');
 }
 private owned(ref:string,origin:Origin){const work=this.resolve(ref);if(!sameOrigin(work.origin,origin))return fail('notification_work_origin_denied');return work;}
 private reviewRefs(context:ExecutionRecord,payload:any):Set<string>{
  const refs=new Set<string>(),notice=payload.notice;
  if(!notice||payload.system_fault_of||notice.failure_of||notice.notice_failure_of||!['complete','completed','failed'].includes(notice.kind))return refs;
  if(notice.task_id&&notice.task_revision&&this.db.prepare('SELECT 1 FROM execution_tasks WHERE context_id=? AND task_id=? AND revision=?').get(context.id,notice.task_id,notice.task_revision))refs.add('task:'+notice.task_id+'@'+notice.task_revision);
  for(const delivery of payload.delivery_ids||[]){
   const source=this.db.prepare(`SELECT m.* FROM team_deliveries AS d JOIN team_messages AS m ON m.message_id=d.message_id JOIN main_turns AS t ON t.id=d.receiver_key
    WHERE d.delivery_id=? AND d.target_kind='main' AND (t.id=? OR json_extract(t.payload,'$.batch_id')=?)`).get(delivery,context.id,context.id);
   if(!source||!sameOrigin(parse(source.origin),context.origin))continue;
   if(source.source_task_id&&source.source_revision){
    const task='task:'+source.source_task_id+'@'+source.source_revision;refs.add(task);
    if(this.has('branch_admission_ops'))for(const operation of this.db.prepare("SELECT batch_receipt FROM branch_admission_ops WHERE task_id=? AND status='admitted' AND json_extract(result,'$[0].revision')=?").all(source.source_task_id,source.source_revision)){
     const receipt=String(operation.batch_receipt);if(!receipt.startsWith('route:message:'))continue;
     try{for(const step of new MainDelegations(this.db).read(receipt.slice(14)).chain)if('task_id' in step)refs.add('task:'+step.task_id+'@'+step.revision);}catch{}
    }
   }
   if(this.has('ihub_reports'))for(const report of this.db.prepare("SELECT matter_id FROM ihub_reports WHERE json_extract(receipt,'$.message_id')=?").all(source.message_id))refs.add('ihub:'+report.matter_id);
  }
  return refs;
 }
 private unfinishedFollowup(ref:string){
  const task=/^task:(.+)@(\d+)$/.exec(ref);
  if(!task||!this.has('work_orders')||!this.has('main_message_authority'))return false;
  const messages=this.db.prepare(`SELECT m.message_id,m.route_status FROM main_message_authority AS a JOIN team_messages AS m ON m.message_id=a.message_id
   JOIN work_orders AS w ON w.id='message:'||m.message_id JOIN main_turns AS t ON t.id=a.context_id
   WHERE t.approved>0 AND EXISTS(SELECT 1 FROM json_each(a.snapshot,'$.chain') AS s WHERE json_extract(s.value,'$.task_id')=? AND json_extract(s.value,'$.revision')=?)`).all(task[1],Number(task[2]));
  for(const message of messages){
   if(!['routed','no_delivery'].includes(String(message.route_status)))return true;
   if(this.has('branch_admission_ops'))for(const op of this.db.prepare('SELECT status,result FROM branch_admission_ops WHERE batch_receipt=?').all('route:message:'+message.message_id)){
    if(op.status==='pending')return true;
    for(const assigned of parse(op.result)){const current=this.db.prepare('SELECT revision,status FROM tasks WHERE id=?').get(assigned.id);if(!current||current.revision!==assigned.revision||!['completed','failed','cancelled'].includes(String(current.status)))return true;}
   }
   if(this.has('ihub_mailbox')){
    const plan=this.db.prepare("SELECT decision FROM team_route_plans WHERE message_id=? AND status='accepted'").get(message.message_id),receipts=plan?parse(plan.decision).ihub_receipt:undefined;
    for(const id of typeof receipts==='string'?[receipts]:receipts||[]){const matter=this.db.prepare('SELECT t.status FROM ihub_mailbox AS m JOIN ihub_matters AS t ON t.id=m.matter_id WHERE m.id=?').get(id);if(!matter||!['completed','blocked','interrupted','cancelled'].includes(String(matter.status)))return true;}
   }
  }
  return false;
 }
 validate(context:ExecutionRecord,payload:any,actions:MainActions){
  if(actions.notification_updates?.length){
   if(context.mode!=='user'||payload.schedule||payload.native_interaction_result?.handled)return fail('notification_update_requires_user_turn');
   for(const update of actions.notification_updates){
    if(update.op==='remove'){
     const prior=this.db.prepare('SELECT origin FROM main_notification_bindings WHERE work_ref=? AND target=?').get(update.work_ref,update.target_ref);
     if(!prior||!sameOrigin(parse(prior.origin),context.origin))return fail('notification_binding_unavailable');
    }else{this.target(update.target_ref);this.owned(update.work_ref,context.origin);}
   }
  }
  if(actions.result_for){
   if(payload.schedule||payload.native_interaction_result?.handled||actions.team_messages.some(message=>message.work))return fail('notification_result_has_pending_work');
   const work=this.owned(actions.result_for,context.origin);
   if(!work.result_ref)return fail('notification_result_not_final');
   if(this.unfinishedFollowup(work.ref))return fail('notification_result_has_pending_work');
   if(context.mode!=='user'&&!this.reviewRefs(context,payload).has(work.ref))return fail('notification_result_not_bound_to_review');
  }
 }
 commit(context:ExecutionRecord,payload:any,actions:MainActions){
  this.validate(context,payload,actions);const now=Date.now();
  for(const update of actions.notification_updates||[]){
   if(update.op==='remove')this.db.prepare('UPDATE main_notification_bindings SET active=0,updated=? WHERE work_ref=? AND target=?').run(now,update.work_ref,update.target_ref);
   else{
    const work=this.owned(update.work_ref,context.origin);
    this.db.prepare(`INSERT INTO main_notification_bindings(work_ref,target,resolved_ref,origin,context_id,created,updated) VALUES(?,?,?,?,?,?,?)
     ON CONFLICT(work_ref,target) DO UPDATE SET active=1,resolved_ref=excluded.resolved_ref,origin=excluded.origin,context_id=excluded.context_id,error=NULL,reported=0,updated=excluded.updated`)
     .run(update.work_ref,update.target_ref,work.pending?null:work.ref,JSON.stringify(context.origin),context.id,now,now);
   }
  }
  if(actions.result_for){
   if(!payload.decision.message.trim())return fail('notification_result_requires_text');
   const work=this.owned(actions.result_for,context.origin);payload.notification_result={work_ref:work.ref,result_ref:work.result_ref};
  }
 }
 context(origin:Origin,payload:any,id:string){
  const bindings=this.db.prepare('SELECT work_ref,resolved_ref,target,active,error FROM main_notification_bindings WHERE active=1 AND json_extract(origin,\'$.project\')=? AND json_extract(origin,\'$.channel\')=? ORDER BY id DESC LIMIT 50').all(origin.project,origin.channel);
  const execution={id,origin,mode:payload.notice?'review':'user',prompt_status:'ready'} as ExecutionRecord;
  return {targets:this.targets(),bindings,result_candidates:[...this.reviewRefs(execution,payload)]};
 }
 info(ref:string,origin:Origin){
  const work=this.owned(ref,origin);
  return {work_ref:ref,resolved_ref:work.pending?null:work.ref,bindings:this.db.prepare('SELECT work_ref,target,active,error FROM main_notification_bindings WHERE (work_ref=? OR resolved_ref=?) AND json_extract(origin,\'$.project\')=? AND json_extract(origin,\'$.channel\')=?').all(ref,work.ref,origin.project,origin.channel),
   deliveries:work.pending?[]:this.db.prepare('SELECT id,target,state,attempts,error FROM main_notification_outbox WHERE work_ref=? ORDER BY id').all(work.ref)};
 }
 reconcile(){
  const now=Date.now();
  for(const binding of this.db.prepare('SELECT * FROM main_notification_bindings WHERE active=1').all()){
   try{
    const work=this.owned(String(binding.work_ref),parse(binding.origin)),target=this.target(String(binding.target));
    this.db.prepare('UPDATE main_notification_bindings SET resolved_ref=?,error=NULL WHERE id=? AND (resolved_ref IS NOT ? OR error IS NOT NULL)').run(work.pending?null:work.ref,binding.id,work.pending?null:work.ref);
    if(work.pending||!work.result_ref||this.unfinishedFollowup(work.ref)||target.origin===work.origin.channel)continue;
    const approved=this.db.prepare("SELECT id,payload FROM main_turns WHERE approved>0 AND json_extract(payload,'$.notification_result.work_ref')=? ORDER BY approved DESC LIMIT 1").get(work.ref);
    if(!approved)continue;const payload=parse(approved.payload);
    if(payload.notification_result.result_ref!==work.result_ref||!payload.decision?.message?.trim())continue;
    const grant=this.db.prepare(`SELECT c.origin,c.mode,t.approved FROM execution_contexts AS c JOIN main_turns AS t ON t.id=c.id WHERE c.id=?`).get(binding.context_id);
    if(!grant||grant.mode!=='user'||!Number(grant.approved)||!sameOrigin(parse(grant.origin),work.origin))return fail('notification_binding_not_approved');
    this.db.prepare(`INSERT OR IGNORE INTO main_notification_outbox(work_ref,result_ref,target,route,origin,context_id,binding_context,message,created,updated)
     SELECT ?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM main_notification_outbox WHERE result_ref=? AND target=?)`)
     .run(work.ref,work.result_ref,target.origin,target.channel,JSON.stringify(work.origin),approved.id,binding.context_id,payload.decision.message,now,now,work.result_ref,target.origin);
    this.db.prepare(`UPDATE main_notification_outbox SET state='pending',attempts=0,due=0,error=NULL,context_id=?,binding_context=?,message=?,updated=?
     WHERE result_ref=? AND target=? AND route=? AND state='obsolete' AND (context_id<>? OR binding_context<>?)`)
     .run(approved.id,binding.context_id,payload.decision.message,now,work.result_ref,target.origin,target.channel,approved.id,binding.context_id);
   }catch(error){if(!(error instanceof NoticeError))throw error;const text=error.message.slice(0,500);this.db.prepare('UPDATE main_notification_bindings SET error=?,reported=0 WHERE id=? AND error IS NOT ?').run(text,binding.id,text);}
  }
  for(const row of this.db.prepare("SELECT * FROM main_notification_outbox WHERE state='pending'").all())if(!this.valid(row as unknown as NotificationDelivery))this.db.prepare("UPDATE main_notification_outbox SET state='obsolete',updated=? WHERE id=?").run(now,row.id);
 }
 valid(row:NotificationDelivery){
  try{
   const work=this.owned(row.work_ref,parse(row.origin)),route=this.target(row.target);
   return work.result_ref===row.result_ref&&!this.unfinishedFollowup(work.ref)&&route.channel===row.route&&!!this.db.prepare("SELECT 1 FROM main_notification_bindings WHERE resolved_ref=? AND target=? AND active=1 AND error IS NULL").get(row.work_ref,row.target)&&
    !!this.db.prepare("SELECT 1 FROM main_turns WHERE id=? AND approved>0 AND json_extract(payload,'$.notification_result.result_ref')=?").get(row.context_id,row.result_ref);
  }catch(error){if(!(error instanceof NoticeError))throw error;return false;}
 }
 pending(){return this.db.prepare("SELECT * FROM main_notification_outbox WHERE state='pending' ORDER BY id").all() as unknown as NotificationDelivery[];}
 start(row:NotificationDelivery){if(!this.valid(row)){this.db.prepare("UPDATE main_notification_outbox SET state='obsolete' WHERE id=?").run(row.id);return false;}return !!this.db.prepare("UPDATE main_notification_outbox SET state='sending',updated=? WHERE id=? AND state='pending'").run(Date.now(),row.id).changes;}
 delivered(id:number){this.db.prepare("UPDATE main_notification_outbox SET state='delivered',error=NULL,updated=? WHERE id=? AND state='sending'").run(Date.now(),id);}
 failed(row:NotificationDelivery,error:unknown,terminal:boolean,due:number,uncertain:boolean){this.db.prepare('UPDATE main_notification_outbox SET state=?,attempts=attempts+1,error=?,due=?,updated=? WHERE id=? AND state=\'sending\'').run(uncertain?'uncertain':terminal?'failed':'pending',String((error as Error).message).slice(0,500),due,Date.now(),row.id);}
 nextDue(){return Number(this.db.prepare("SELECT MIN(due) AS due FROM main_notification_outbox WHERE state='pending' AND due>?").get(Date.now())?.due)||undefined;}
 status(id:number){return this.db.prepare('SELECT * FROM main_notification_outbox WHERE id=?').get(id);}
 retry(id:number){const row=this.status(id) as unknown as NotificationDelivery|undefined;if(!row||row.state!=='failed'||!this.valid(row))return {retried:false};this.db.prepare("UPDATE main_notification_outbox SET state='pending',attempts=0,due=0,error=NULL,reported=0 WHERE id=?").run(id);return {retried:true};}
 faultKey(kind:string,id:number,error:string){return 'notification-'+kind+':'+id+':'+digest(error);}
 currentFault(key:string){
  const match=/^notification-(binding|delivery):(\d+):([a-f0-9]{64})$/.exec(key);if(!match)return false;
  const table=match[1]==='binding'?'main_notification_bindings':'main_notification_outbox',row=this.db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(Number(match[2]));
  return !!row&&typeof row.error==='string'&&digest(row.error)===match[3]&&(match[1]==='binding'?row.active===1:['failed','uncertain'].includes(String(row.state)));
 }
 faults(){return[...this.db.prepare('SELECT id,origin,error FROM main_notification_bindings WHERE active=1 AND error IS NOT NULL AND reported=0').all().map(row=>({id:Number(row.id),origin:String(row.origin),error:String(row.error),kind:'binding' as const})),...this.db.prepare("SELECT id,origin,error FROM main_notification_outbox WHERE state IN ('failed','uncertain') AND reported=0").all().map(row=>({id:Number(row.id),origin:String(row.origin),error:String(row.error),kind:'delivery' as const}))];}
 reported(kind:string,id:number,value=true){this.db.prepare(`UPDATE ${kind==='binding'?'main_notification_bindings':'main_notification_outbox'} SET reported=? WHERE id=?`).run(value?1:0,id);}
}
