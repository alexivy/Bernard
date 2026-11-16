import type {DatabaseSync} from 'node:sqlite';
import {randomUUID,timingSafeEqual} from 'node:crypto';
import type {Origin} from './broker-client.ts';
import {safeErrorText} from '../src/tool-errors.ts';

export type ExecutionBinding={id:string;token:string;runtime_epoch?:string;authority_version?:number};
export type RequestExecutionMode='user'|'review'|'a2a'|'scheduled';
export type ExecutionMode=RequestExecutionMode|'router';
export type RouterExecutionSource={routeId?:string;messageId?:string};
export type ExecutionRecord={id:string;origin:Origin;mode:ExecutionMode;session_id?:string;turn_id?:string;prompt_status:string};
const requestModes=new Set<string>(['user','review','a2a','scheduled']);
/** Control plane only. No generic patch, model tool, or whole-object merge API. */
export class ExecutionContexts {
 readonly db:DatabaseSync;
 constructor(db:DatabaseSync){this.db=db;db.exec(`
  CREATE TABLE IF NOT EXISTS execution_contexts(id TEXT PRIMARY KEY,token TEXT NOT NULL,origin TEXT NOT NULL,mode TEXT NOT NULL,session_id TEXT,turn_id TEXT,prompt_status TEXT NOT NULL DEFAULT 'pending',created INTEGER NOT NULL,session_file TEXT,parent_context_id TEXT,source_route_id TEXT,source_message_id TEXT,run_status TEXT,ended INTEGER,error TEXT);
  CREATE TABLE IF NOT EXISTS execution_receipts(context_id TEXT,receipt_id TEXT,tool_finished INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(context_id,receipt_id));
  CREATE TABLE IF NOT EXISTS execution_tasks(context_id TEXT,task_id TEXT,revision INTEGER,PRIMARY KEY(context_id,task_id,revision));
  CREATE TABLE IF NOT EXISTS execution_reports(context_id TEXT,report_id INTEGER,PRIMARY KEY(context_id,report_id));
 `);
  this.runtime(()=>{
   const columns=new Set(db.prepare('PRAGMA table_info(execution_contexts)').all().map(row=>row.name));
   for(const [name,type] of Object.entries({session_file:'TEXT',parent_context_id:'TEXT',source_route_id:'TEXT',source_message_id:'TEXT',run_status:'TEXT',ended:'INTEGER',error:'TEXT'}))
    if(!columns.has(name))db.exec(`ALTER TABLE execution_contexts ADD COLUMN ${name} ${type}`);
  });
 }
 /** Optional runtime fields never participate in authorization or change results. */
 private runtime<T>(write:()=>T):T|undefined{try{return write();}catch{return undefined;}}
 create(id:string,origin:Origin,mode:RequestExecutionMode):ExecutionBinding{
  if(!requestModes.has(mode))throw Error('execution_context_internal');
  const identity={channel:origin.channel,project:origin.project,role:origin.role};
  this.db.prepare('INSERT OR IGNORE INTO execution_contexts(id,token,origin,mode,session_id,turn_id,prompt_status,created) VALUES(?,?,?,?,?,?,?,?)').run(id,randomUUID(),JSON.stringify(identity),mode,origin.session_id||null,origin.turn_id||null,['a2a','scheduled'].includes(mode)?'not_applicable':'pending',Date.now());
  const row=this.db.prepare('SELECT * FROM execution_contexts WHERE id=?').get(id)!;
  if(row.origin!==JSON.stringify(identity)||row.mode!==mode)throw Error('execution_context_binding_changed');
  return {id,token:String(row.token)};
 }
 forRequest(binding:ExecutionBinding){
  const row=binding&&this.db.prepare('SELECT * FROM execution_contexts WHERE id=?').get(binding.id);
  if(!row||!requestModes.has(String(row.mode))||typeof binding.token!=='string'||Buffer.byteLength(binding.token)!==Buffer.byteLength(String(row.token))||!timingSafeEqual(Buffer.from(binding.token),Buffer.from(String(row.token))))throw Error('invalid_execution_binding');
  return this.read(binding.id);
 }
 read(id:string):ExecutionRecord{
  const row=this.db.prepare('SELECT id,origin,mode,session_id,turn_id,prompt_status FROM execution_contexts WHERE id=?').get(id);
  if(!row)throw Error('execution_context_missing');
  return {...row,origin:JSON.parse(String(row.origin))} as ExecutionRecord;
 }
 // Called only after broker validates the per-turn assembler acknowledgement.
 assembled(id:string,session:string,turn:string,ok:boolean){
  this.db.prepare("UPDATE execution_contexts SET session_id=?,turn_id=?,prompt_status=? WHERE id=? AND prompt_status='pending' AND mode!='router'").run(session,turn,ok?'ready':'failed',id);
 }
 /** Broker-only Router lifecycle; returns an ID without issuing a request capability. */
 startRouter(source:RouterExecutionSource={}):string|undefined{
  return this.runtime(()=>{
   let parent:{id:unknown;origin:unknown}|undefined;
   if(source.routeId){
    const parents=this.db.prepare("SELECT c.id,c.origin FROM execution_receipts r JOIN execution_contexts c ON c.id=r.context_id WHERE r.receipt_id=? AND c.mode!='router' LIMIT 2").all(source.routeId);
    if(parents.length===1)parent=parents[0] as typeof parent;
   }else if(source.messageId&&this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='team_messages'").get()){
    parent=this.db.prepare("SELECT c.id,c.origin FROM team_messages m JOIN execution_contexts c ON c.id=m.execution_context_id WHERE m.message_id=? AND c.mode!='router'").get(source.messageId) as typeof parent;
   }
   const id=randomUUID(),origin={channel:'internal:router',project:parent?String(JSON.parse(String(parent.origin)).project||''):'',role:'router'};
   this.db.prepare("INSERT INTO execution_contexts(id,token,origin,mode,prompt_status,created,parent_context_id,source_route_id,source_message_id,run_status) VALUES(?,?,?,'router','not_applicable',?,?,?,?,'running')")
    .run(id,randomUUID(),JSON.stringify(origin),Date.now(),parent?String(parent.id):null,source.routeId||null,source.messageId||null);
   return id;
  });
 }
 runtimeFile(id:string|undefined,file:string){
  if(id)this.runtime(()=>this.db.prepare("UPDATE execution_contexts SET session_file=COALESCE(session_file,?) WHERE id=? AND mode='router'").run(file,id));
 }
 startMain(id:string){
  this.runtime(()=>this.db.prepare("UPDATE execution_contexts SET run_status='running',ended=NULL,error=NULL WHERE id=? AND mode IN ('user','review') AND EXISTS(SELECT 1 FROM main_turns WHERE main_turns.id=execution_contexts.id)").run(id));
 }
 bindMainFile(id:string){
  this.runtime(()=>this.db.prepare(`UPDATE execution_contexts SET session_file=COALESCE(session_file,
   (SELECT session_file FROM main_state WHERE id=1 AND session_id=execution_contexts.session_id AND session_id!=''))
   WHERE id=? AND mode IN ('user','review') AND EXISTS(SELECT 1 FROM main_turns WHERE main_turns.id=execution_contexts.id)`).run(id));
 }
 finishRun(id:string|undefined,status:'completed'|'failed',error?:unknown){
  if(id)this.runtime(()=>this.db.prepare("UPDATE execution_contexts SET run_status=?,ended=?,error=? WHERE id=? AND run_status='running'").run(status,Date.now(),error===undefined?null:safeErrorText(error),id));
 }
 /** Only the unique runtime owner calls recovery at startup, never constructors. */
 recoverRuntime(owner:'main'|'router'){
  this.runtime(()=>{
   const scope=owner==='router'?"mode='router'":"mode IN ('user','review') AND EXISTS(SELECT 1 FROM main_turns WHERE main_turns.id=execution_contexts.id)";
   this.db.prepare(`UPDATE execution_contexts SET run_status='interrupted',ended=? WHERE ${scope} AND run_status='running'`).run(Date.now());
  });
 }
 recordAccepted(id:string,receipt:string){
  if(!requestModes.has(this.read(id).mode))throw Error('execution_context_internal');
  if(!this.db.prepare('SELECT 1 FROM routes WHERE id=?').get(receipt))throw Error('execution_receipt_not_accepted');
  this.db.prepare('INSERT OR IGNORE INTO execution_receipts(context_id,receipt_id) VALUES(?,?)').run(id,receipt);
 }
 toolFinished(binding:ExecutionBinding,receipt:string){
  this.forRequest(binding);
  const result=this.db.prepare('UPDATE execution_receipts SET tool_finished=1 WHERE context_id=? AND receipt_id=?').run(binding.id,receipt);
  if(!result.changes)throw Error('execution_receipt_not_bound');
 }
 linkTasks(receipt:string,jobs:readonly {id:string;revision:number}[]){
  // Admission child receipts inherit the persisted parent association.
  const parent=receipt.replace(/^route:/,'').replace(/:admit:\d+$/,'');
  const contexts=this.db.prepare("SELECT r.context_id FROM execution_receipts r JOIN execution_contexts c ON c.id=r.context_id WHERE r.receipt_id=? AND c.mode!='router'").all(parent);
  for(const ctx of contexts)for(const job of jobs)this.db.prepare('INSERT OR IGNORE INTO execution_tasks VALUES(?,?,?)').run(ctx.context_id,job.id,job.revision);
 }
 linkMessageTasks(messageId:string,operationReceipt:string){
  const message=this.db.prepare('SELECT execution_context_id FROM team_messages WHERE message_id=?').get(messageId);
  const plan=this.db.prepare("SELECT operation_refs FROM team_route_plans WHERE message_id=? AND status='accepted'").get(messageId);
  if(!message||!plan||!JSON.parse(String(plan.operation_refs)).includes(operationReceipt))throw Error('execution_message_operation_not_bound');
  const op=this.db.prepare("SELECT result FROM branch_admission_ops WHERE id=? AND status='admitted'").get(operationReceipt);
  const receipt=this.db.prepare('SELECT response FROM receipts WHERE id=?').get(operationReceipt);
  if(!op||!receipt||op.result!==receipt.response)throw Error('execution_message_admission_not_accepted');
  if(message.execution_context_id){if(!requestModes.has(this.read(String(message.execution_context_id)).mode))throw Error('execution_context_internal');for(const job of JSON.parse(String(op.result)))this.db.prepare('INSERT OR IGNORE INTO execution_tasks VALUES(?,?,?)').run(message.execution_context_id,job.id,job.revision);}
 }
 forTask(task:string,revision:number){return this.db.prepare("SELECT t.context_id FROM execution_tasks t JOIN execution_contexts c ON c.id=t.context_id WHERE t.task_id=? AND t.revision=? AND c.mode!='router' ORDER BY t.rowid").all(task,revision).map(r=>this.read(String(r.context_id)));}
 bindReviewTask(id:string,task:string,revision:number){
  if(this.read(id).mode!=='review'||!this.db.prepare('SELECT 1 FROM tasks WHERE id=? AND revision=?').get(task,revision))throw Error('execution_review_task_invalid');
  this.db.prepare('INSERT OR IGNORE INTO execution_tasks VALUES(?,?,?)').run(id,task,revision);
 }
 recordReport(task:string,revision:number,reportId:number){
  // A trusted tool calls this only after a real validated report was inserted.
  if(!this.db.prepare('SELECT 1 FROM branch_reports WHERE rowid=? AND task_id=? AND revision=?').get(reportId,task,revision))throw Error('execution_report_not_recorded');
  for(const ctx of this.forTask(task,revision))this.db.prepare('INSERT OR IGNORE INTO execution_reports VALUES(?,?)').run(ctx.id,reportId);
 }
}
