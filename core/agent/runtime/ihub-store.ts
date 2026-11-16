import {createHash,randomUUID} from 'node:crypto';
import type {TaskStore,Job} from '../src/store.ts';
import type {IHubCoordinator} from '../src/ihub-router.ts';
import type {IHubNode} from './ihub-topology.ts';
import {canonical,transaction} from './team-messages.ts';
import {sameWorkOrigin,type WorkEnvelope} from './work-orders.ts';
import {completeAdmission,rootStartCount} from './admission-store.ts';

export type IHubSession={id:string;node:IHubNode;revision:number;origin:WorkEnvelope['origin'];session_file:string|null;serial:number;generation:number};
export type IHubMatter={id:string;session_id:string;initial_mail_id:string;envelope:WorkEnvelope;scope:IHubCoordinator;status:string;summary:string|null;error:string|null};
export type IHubMail={id:string;session_id:string;matter_id:string;envelope:WorkEnvelope;scope:IHubCoordinator;status:string;generation:number;sequence:number};
const parse=(value:unknown)=>JSON.parse(String(value));
const fingerprint=(value:unknown)=>createHash('sha256').update(canonical(value)).digest('hex');
export class IHubStore{
 readonly tasks:TaskStore;
 constructor(tasks:TaskStore){
  this.tasks=tasks;
  tasks.db.exec(`CREATE TABLE IF NOT EXISTS ihub_sessions(id TEXT PRIMARY KEY,node_id TEXT NOT NULL,topology_revision INTEGER NOT NULL,node TEXT NOT NULL,origin TEXT NOT NULL,session_file TEXT,serial INTEGER NOT NULL DEFAULT 0,generation INTEGER NOT NULL DEFAULT 0,created INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS ihub_matters(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,initial_mail_id TEXT NOT NULL,envelope TEXT NOT NULL,scope TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',summary TEXT,error TEXT,updated INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS ihub_mailbox(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,matter_id TEXT NOT NULL,envelope TEXT NOT NULL,scope TEXT NOT NULL,fingerprint TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',generation INTEGER NOT NULL DEFAULT 0,sequence INTEGER NOT NULL DEFAULT 0,error TEXT,created INTEGER NOT NULL,updated INTEGER NOT NULL);
   CREATE INDEX IF NOT EXISTS ihub_mailbox_pending ON ihub_mailbox(status,created,id);
   CREATE TABLE IF NOT EXISTS ihub_operations(receipt TEXT PRIMARY KEY,matter_id TEXT NOT NULL,mail_id TEXT NOT NULL,created INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS ihub_effects(id TEXT PRIMARY KEY,mail_id TEXT NOT NULL,fingerprint TEXT NOT NULL,status TEXT NOT NULL,result TEXT,error TEXT,created INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS ihub_reports(id TEXT PRIMARY KEY,matter_id TEXT NOT NULL,mail_id TEXT NOT NULL,kind TEXT NOT NULL,receipt TEXT NOT NULL,created INTEGER NOT NULL);
  `);
 }
 recover(){
  const interrupted=this.tasks.db.prepare("SELECT id FROM ihub_mailbox WHERE status='running'").all().map(row=>this.mail(String(row.id))!);
  this.tasks.db.exec("UPDATE ihub_mailbox SET status='interrupted',error='broker_restarted' WHERE status='running';UPDATE ihub_matters SET status='interrupted',error='broker_restarted' WHERE status='running';UPDATE ihub_sessions SET generation=generation+1");
  return interrupted;
 }
 session(id:string):IHubSession|undefined{
  const row=this.tasks.db.prepare('SELECT * FROM ihub_sessions WHERE id=?').get(id);if(!row)return;
  return {id:String(row.id),node:parse(row.node),revision:Number(row.topology_revision),origin:parse(row.origin),session_file:row.session_file?String(row.session_file):null,serial:Number(row.serial),generation:Number(row.generation)};
 }
 matter(id:string):IHubMatter|undefined{
  const row=this.tasks.db.prepare('SELECT * FROM ihub_matters WHERE id=?').get(id);if(!row)return;
  return {id:String(row.id),session_id:String(row.session_id),initial_mail_id:String(row.initial_mail_id),envelope:parse(row.envelope),scope:parse(row.scope),status:String(row.status),summary:row.summary===null?null:String(row.summary),error:row.error===null?null:String(row.error)};
 }
 mail(id:string):IHubMail|undefined{
  const row=this.tasks.db.prepare('SELECT * FROM ihub_mailbox WHERE id=?').get(id);if(!row)return;
  return {id:String(row.id),session_id:String(row.session_id),matter_id:String(row.matter_id),envelope:parse(row.envelope),scope:parse(row.scope),status:String(row.status),generation:Number(row.generation),sequence:Number(row.sequence)};
 }
 enqueue(envelope:WorkEnvelope,scope:IHubCoordinator,options:{matter_id?:string;mail_id?:string}={}){
  const node=scope.node||scope.root,origin={role:envelope.origin.role,project:envelope.origin.project,channel:envelope.origin.channel};
  const sessionId=fingerprint([scope.revision,node.id,origin]),matterId=options.matter_id||envelope.id,id=options.mail_id||envelope.id;
  const hash=fingerprint({envelope,scope,matter_id:matterId});
  return transaction(this.tasks.db,()=>{
   const old=this.tasks.db.prepare('SELECT fingerprint FROM ihub_mailbox WHERE id=?').get(id);
   if(old){if(old.fingerprint!==hash)throw Error('ihub_mail_receipt_conflict');return {mail_id:id,matter_id:matterId,session_id:sessionId};}
   const now=Date.now(),db=this.tasks.db;
   db.prepare('INSERT OR IGNORE INTO ihub_sessions(id,node_id,topology_revision,node,origin,created) VALUES(?,?,?,?,?,?)').run(sessionId,node.id,scope.revision,JSON.stringify(node),JSON.stringify(origin),now);
   const session=this.session(sessionId)!;
   if(canonical(session.node)!==canonical(node)||!sameWorkOrigin(session.origin,origin))throw Error('ihub_session_binding_changed');
   let matter=this.matter(matterId);
   if(!matter){
    db.prepare('INSERT INTO ihub_matters(id,session_id,initial_mail_id,envelope,scope,updated) VALUES(?,?,?,?,?,?)').run(matterId,sessionId,id,JSON.stringify(envelope),JSON.stringify(scope),now);matter=this.matter(matterId)!;
   }
   if(matter.session_id!==sessionId)throw Error('ihub_matter_binding_changed');
   db.prepare('INSERT INTO ihub_mailbox(id,session_id,matter_id,envelope,scope,fingerprint,created,updated) VALUES(?,?,?,?,?,?,?,?)').run(id,sessionId,matterId,JSON.stringify(envelope),JSON.stringify(scope),hash,now,now);
   if(matter.status==='waiting')db.prepare("UPDATE ihub_matters SET status='pending',updated=? WHERE id=?").run(now,matterId);
   return {mail_id:id,matter_id:matterId,session_id:sessionId};
  });
 }
 pending(){return this.tasks.db.prepare("SELECT id,session_id FROM ihub_mailbox WHERE status='pending' ORDER BY created,rowid").all().map(row=>({id:String(row.id),session_id:String(row.session_id)}));}
 claim(id:string):IHubMail|undefined{
  return transaction(this.tasks.db,()=>{
   const mail=this.mail(id);if(!mail||mail.status!=='pending')return;
   if(this.matter(mail.matter_id)?.status==='interrupted'){
    this.tasks.db.prepare("UPDATE ihub_mailbox SET status='interrupted',error='ihub_matter_interrupted',updated=? WHERE id=?").run(Date.now(),id);return;
   }
   if(this.tasks.db.prepare("SELECT 1 FROM ihub_mailbox WHERE session_id=? AND status='running'").get(mail.session_id))return;
   const session=this.session(mail.session_id)!,generation=session.generation+1,sequence=session.serial+1;
   this.tasks.db.prepare('UPDATE ihub_sessions SET generation=?,serial=? WHERE id=?').run(generation,sequence,session.id);
   this.tasks.db.prepare("UPDATE ihub_mailbox SET status='running',generation=?,sequence=?,updated=? WHERE id=? AND status='pending'").run(generation,sequence,Date.now(),id);
   this.tasks.db.prepare("UPDATE ihub_matters SET status='running',error=NULL,updated=? WHERE id=? AND status NOT IN ('completed','cancelled','cancelling')").run(Date.now(),mail.matter_id);
   return this.mail(id);
  });
 }
 assertActive(mail:IHubMail,write=false){
  const current=this.mail(mail.id),session=this.session(mail.session_id),matter=this.matter(mail.matter_id);
  if(!current||current.status!=='running'||current.generation!==mail.generation||session?.generation!==mail.generation)throw Error('ihub_execution_stale');
  if(write&&(!mail.envelope.authority.allow_dispatch||!matter||['completed','cancelled','cancelling','interrupted'].includes(matter.status)))throw Error('ihub_dispatch_not_authorized');
  return matter!;
 }
 bindSession(mail:IHubMail,file:string){
  this.assertActive(mail);const session=this.session(mail.session_id)!;
  if(session.session_file&&session.session_file!==file)throw Error('ihub_native_session_changed');
  this.tasks.db.prepare('UPDATE ihub_sessions SET session_file=? WHERE id=?').run(file,session.id);
 }
 bindOperation(mail:IHubMail,receipt:string){
  this.assertActive(mail,true);
  this.tasks.db.prepare('INSERT OR IGNORE INTO ihub_operations VALUES(?,?,?,?)').run(receipt,mail.matter_id,mail.id,Date.now());
  if(this.tasks.db.prepare('SELECT mail_id FROM ihub_operations WHERE receipt=?').get(receipt)?.mail_id!==mail.id)throw Error('ihub_operation_binding_changed');
 }
 operations(matterId:string){return this.tasks.db.prepare('SELECT * FROM ihub_operations WHERE matter_id=? ORDER BY created,rowid').all(matterId);}
 tasksForMatter(matterId:string):Job[]{
  const result=new Map<string,Job>();
  const inherited=this.matter(matterId)?.envelope.authority;
  for(const id of inherited?.allow_dispatch?inherited.task_ids||[]:[]){const job=this.tasks.get(id);if(job)result.set(id,job);}
  for(const operation of this.operations(matterId))for(const row of this.tasks.db.prepare("SELECT task_id FROM branch_admission_ops WHERE batch_receipt=? AND status='admitted'").all(operation.receipt)){const job=this.tasks.get(String(row.task_id));if(job)result.set(job.id,job);}
  return [...result.values()];
 }
 children(matterId:string){
  const parent=this.matter(matterId);if(!parent)return [];
  return this.tasks.db.prepare("SELECT id FROM ihub_matters WHERE json_extract(envelope,'$.parent.kind')='ihub' AND json_extract(envelope,'$.parent.mail_id')=? ORDER BY updated,id").all(parent.initial_mail_id).map(row=>this.matter(String(row.id))!);
 }
 descendants(matterId:string):string[]{const result=[matterId];for(const child of this.children(matterId))result.push(child.id);return result;}
 ownedTaskIds(sessionId:string,currentOnly=true){
  const session=this.session(sessionId);if(!session)return new Set<string>();
  const matters=this.tasks.db.prepare('SELECT id,session_id FROM ihub_matters').all().filter(row=>{const other=this.session(String(row.session_id));return other?.node.id===session.node.id&&sameWorkOrigin(other.origin,session.origin);});
  const result=new Set<string>();
  for(const row of matters)for(const id of this.descendants(String(row.id))){
   const matter=this.matter(id)!;if(!matter.envelope.authority.allow_dispatch)continue;
   for(const taskId of matter.envelope.authority.task_ids||[]){const task=this.tasks.get(taskId);if(task&&(!currentOnly||matter.envelope.authority.task_revisions?.[taskId]===task.revision))result.add(taskId);}
   for(const operation of this.operations(id))for(const op of this.tasks.db.prepare("SELECT task_id,result FROM branch_admission_ops WHERE batch_receipt=? AND status='admitted'").all(operation.receipt)){
    const task=this.tasks.get(String(op.task_id)),assigned=parse(op.result)[0];
    if(task&&(!currentOnly||assigned?.revision===task.revision))result.add(task.id);
   }
  }
  return result;
 }
 parentForTask(taskId:string,revision?:number){
  const rows=this.tasks.db.prepare(`SELECT m.id FROM ihub_operations h JOIN ihub_matters m ON m.id=h.matter_id JOIN branch_admission_ops o ON o.batch_receipt=h.receipt
   WHERE o.task_id=? AND o.status='admitted' ORDER BY o.rowid DESC`).all(taskId);
  for(const row of rows){const matter=this.matter(String(row.id))!;if(revision!==undefined){const match=this.tasks.db.prepare("SELECT 1 FROM ihub_operations h JOIN branch_admission_ops o ON o.batch_receipt=h.receipt WHERE h.matter_id=? AND o.task_id=? AND json_extract(o.result,'$[0].revision')=?").get(matter.id,taskId,revision);if(!match)continue;}return matter;}
 }
 startsForRoot(root:string){return rootStartCount(this.tasks.db,root);}
 assertBudget(mail:IHubMail,starts:number){
  if(!starts)return;
  const roots=mail.envelope.authority.root_ids||[];
  if(roots.length){if(roots.some(root=>this.startsForRoot(root)+starts>32))throw Error('ihub_matter_branch_budget_exhausted');return;}
  const receipts=this.tasks.db.prepare('SELECT h.receipt,m.envelope FROM ihub_operations h JOIN ihub_matters m ON m.id=h.matter_id').all().filter(row=>{const authority=parse(row.envelope).authority;return authority.route_id===mail.envelope.authority.route_id&&authority.message_id===mail.envelope.authority.message_id;});
  const ids=new Set<string>();for(const receipt of receipts)for(const row of this.tasks.db.prepare("SELECT id FROM branch_admission_ops WHERE batch_receipt=? AND json_extract(action,'$.op')='start'").all(receipt.receipt))ids.add(String(row.id));
  if(ids.size+starts>32)throw Error('ihub_matter_branch_budget_exhausted');
 }
 ownsMatter(sessionId:string,matterId:string){
  const session=this.session(sessionId),matter=this.matter(matterId),target=matter&&this.session(matter.session_id);
  return !!session&&!!target&&session.node.id===target.node.id&&sameWorkOrigin(session.origin,target.origin);
 }
 canInspectMatter(sessionId:string,matterId:string){
  const session=this.session(sessionId),matter=this.matter(matterId),target=matter&&this.session(matter.session_id);
  return !!session&&!!target&&sameWorkOrigin(session.origin,target.origin);
 }
 searchTasks(sessionId:string,query='',offset=0){
  const session=this.session(sessionId);if(!session)throw Error('ihub_session_missing');
  return this.tasks.db.prepare(`SELECT t.id,t.title,t.status,t.revision,substr(COALESCE(t.error,t.result,''),1,200) summary
   FROM tasks t JOIN task_origins o ON o.task_id=t.id WHERE json_extract(o.origin,'$.role')=? AND json_extract(o.origin,'$.project')=? AND json_extract(o.origin,'$.channel')=?
   AND instr(lower(t.id||' '||t.title),lower(?))>0 ORDER BY t.updated DESC,t.id LIMIT 24 OFFSET ?`).all(session.origin.role,session.origin.project,session.origin.channel,query,offset);
 }
 summary(matterId:string){
  const matter=this.matter(matterId);if(!matter)return;
  const operations=this.operations(matterId).flatMap(row=>this.tasks.db.prepare('SELECT id,status,error,task_id FROM branch_admission_ops WHERE batch_receipt=? ORDER BY seq').all(row.receipt));
  return {id:matter.id,status:matter.status,summary:matter.summary,error:matter.error,operations,
   unfinished_effects:this.tasks.db.prepare("SELECT e.id,e.status,e.error FROM ihub_effects e JOIN ihub_mailbox m ON m.id=e.mail_id WHERE m.matter_id=? AND e.status!='accepted' ORDER BY e.created LIMIT 24").all(matterId),
   interrupted_inputs:this.tasks.db.prepare("SELECT id,error FROM ihub_mailbox WHERE matter_id=? AND status='interrupted' ORDER BY created LIMIT 24").all(matterId),
   tasks:this.tasksForMatter(matterId).map(job=>({id:job.id,title:job.title,status:job.status,revision:job.revision,pause_reason:job.pause_reason,waiting_message_id:job.waiting_message_id,summary:(job.error||job.result||'').slice(0,300)})),
   children:this.children(matterId).map(child=>({id:child.id,node_id:this.session(child.session_id)?.node.id,status:child.status,summary:child.summary,error:child.error}))};
 }
 list(sessionId:string,offset=0){return this.tasks.db.prepare('SELECT id FROM ihub_matters WHERE session_id=? ORDER BY updated DESC,id LIMIT 24 OFFSET ?').all(sessionId,offset).map(row=>this.summary(String(row.id)));}
 finish(mail:IHubMail,status:'waiting'|'completed'|'blocked',summary:string,matterId=mail.matter_id){
  this.assertActive(mail);const target=this.matter(matterId);if(!target)throw Error('ihub_matter_missing');
  const activeSession=this.session(mail.session_id)!,targetSession=this.session(target.session_id)!;
  if(activeSession.node.id!==targetSession.node.id||!sameWorkOrigin(activeSession.origin,targetSession.origin))throw Error('ihub_finish_outside_node');
  if(matterId!==mail.matter_id&&!mail.envelope.authority.allow_dispatch)throw Error('ihub_consultation_read_only');
  if(target.status==='cancelled')throw Error('ihub_matter_cancelled');
  if(target.status==='completed'&&status!=='completed')throw Error('ihub_completed_matter_cannot_reopen');
  if(status==='completed'){
   const pending=this.operations(matterId).some(row=>!!this.tasks.db.prepare("SELECT 1 FROM branch_admission_ops WHERE batch_receipt=? AND status='pending'").get(row.receipt));
   if(pending||this.tasksForMatter(matterId).some(job=>['queued','running','paused'].includes(job.status))||this.children(matterId).some(child=>!['completed','blocked','cancelled'].includes(child.status)))throw Error('ihub_downstream_not_settled');
  }
  this.tasks.db.prepare('UPDATE ihub_matters SET status=?,summary=?,error=NULL,updated=? WHERE id=?').run(status,summary,Date.now(),matterId);
  this.tasks.db.prepare("UPDATE ihub_mailbox SET status='handled',updated=? WHERE id=? AND status='running'").run(Date.now(),mail.id);
  return {mail_id:mail.id,matter_id:matterId,status,summary};
 }
 cancel(mail:IHubMail,matterId:string,summary:string,exceptReceipt:string){
  this.assertActive(mail,true);
  if(!this.ownsMatter(mail.session_id,matterId))throw Error('ihub_cancel_outside_node');
  const ids=this.descendants(matterId),db=this.tasks.db;
  for(const id of ids){
   for(const operation of this.operations(id))if(operation.receipt!==exceptReceipt){
    db.prepare("UPDATE branch_admission_ops SET status='failed',error='ihub_matter_cancelled' WHERE batch_receipt=? AND status='pending'").run(operation.receipt);
    completeAdmission(this.tasks,String(operation.receipt));
   }
   const running=db.prepare("SELECT session_id FROM ihub_mailbox WHERE matter_id=? AND status='running'").all(id);
   db.prepare("UPDATE ihub_matters SET status='cancelled',summary=?,error=NULL,updated=? WHERE id=?").run(summary,Date.now(),id);
   db.prepare("UPDATE ihub_mailbox SET status=CASE WHEN id=? THEN 'handled' ELSE 'interrupted' END,error='ihub_matter_cancelled',updated=? WHERE matter_id=? AND status IN ('pending','running')").run(mail.id,Date.now(),id);
   for(const row of running)db.prepare('UPDATE ihub_sessions SET generation=generation+1 WHERE id=?').run(row.session_id);
  }
  if(matterId!==mail.matter_id){
   db.prepare("UPDATE ihub_mailbox SET status='handled',updated=? WHERE id=? AND status='running'").run(Date.now(),mail.id);
   db.prepare("UPDATE ihub_matters SET status='cancelling',summary=?,error=NULL,updated=? WHERE id=?").run(summary,Date.now(),mail.matter_id);
  }
  return {mail_id:mail.id,matter_id:matterId,status:'cancelled',summary};
 }
 settleCancellations(accepted:(matter:IHubMatter,failed:boolean)=>void){
  for(const row of this.tasks.db.prepare("SELECT id FROM ihub_matters WHERE status='cancelling'").all()){
   const matter=this.matter(String(row.id))!,ops=this.operations(matter.id).flatMap(operation=>this.tasks.db.prepare('SELECT status,error FROM branch_admission_ops WHERE batch_receipt=?').all(operation.receipt));
   if(ops.some(op=>op.status==='pending'))continue;
   transaction(this.tasks.db,()=>{
    const failed=ops.some(op=>op.status==='failed');
    this.tasks.db.prepare('UPDATE ihub_matters SET status=?,error=?,updated=? WHERE id=?').run(failed?'blocked':'completed',failed?'取消操作未全部落实。':null,Date.now(),matter.id);
    accepted(this.matter(matter.id)!,failed);
   });
  }
 }
 fail(mail:IHubMail,error:string,interrupted=false){
  this.tasks.db.prepare("UPDATE ihub_mailbox SET status=?,error=?,updated=? WHERE id=? AND status='running'").run(interrupted?'interrupted':'failed',error,Date.now(),mail.id);
  this.tasks.db.prepare("UPDATE ihub_matters SET status=?,error=?,updated=? WHERE id=? AND status='running'").run(interrupted?'interrupted':'blocked',error,Date.now(),mail.matter_id);
 }
 effect(id:string){const row=this.tasks.db.prepare('SELECT * FROM ihub_effects WHERE id=?').get(id);return row?{status:String(row.status),fingerprint:String(row.fingerprint),result:row.result===null?undefined:parse(row.result),error:row.error===null?undefined:String(row.error)}:undefined;}
 startEffect(mail:IHubMail,id:string,input:unknown){
  this.assertActive(mail);const hash=fingerprint(input),old=this.effect(id);
  if(old){if(old.fingerprint!==hash)throw Error('ihub_tool_receipt_conflict');return old;}
  this.tasks.db.prepare("INSERT INTO ihub_effects VALUES(?,?,?,'pending',NULL,NULL,?)").run(id,mail.id,hash,Date.now());return undefined;
 }
 acceptEffect(id:string,result:unknown){this.tasks.db.prepare("UPDATE ihub_effects SET status='accepted',result=?,error=NULL WHERE id=? AND status='pending'").run(JSON.stringify(result),id);}
 rejectEffect(id:string,error:string){this.tasks.db.prepare("UPDATE ihub_effects SET status='rejected',error=? WHERE id=? AND status='pending'").run(error,id);}
 rootState(routeId:string){
  const root=this.matter('route:'+routeId);if(!root)return {status:'failed',tasks:[] as Job[],error:'iHub受理记录缺失。'};
  const jobs=new Map<string,Job>();for(const id of this.descendants(root.id))for(const job of this.tasksForMatter(id))jobs.set(job.id,job);
  return {status:['completed','cancelled'].includes(root.status)?'completed':['blocked','interrupted'].includes(root.status)?'failed':'waiting_ihub',matter_status:root.status,tasks:[...jobs.values()],summary:root.summary||undefined,error:root.error||undefined};
 }
 id(){return randomUUID();}
}
