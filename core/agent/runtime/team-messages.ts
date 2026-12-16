import type {DatabaseSync} from 'node:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {BRANCH_MESSAGE_PREFIX_RE} from '../src/short-id.ts';
import {validateNoticeText} from './notice-contract.ts';

export type TeamInput={producer_key:string;source_event_key?:string;sender_kind:'main'|'branch'|'broker';source_task_id?:string;source_revision?:number;execution_context_id?:string;origin:Record<string,unknown>;kind:string;background:string;message:string;attachments?:any[];in_reply_to?:string;related_message_ids?:string[];dispatch_class?:'internal_unrouted'|'internal_bound'|'external';trusted_target?:any};
export type TeamDelivery={target_kind:'main'|'task';target_id:string;target_revision?:number;target_session?:string;executor?:string;reply_to_message_id?:string;background:string;message:string;attachments?:any[];depends_on_op?:string};
export type TeamPlan={deliveries:TeamDelivery[];task_actions:any[];no_delivery_reason?:string;based_on?:Record<string,number>;routing_reason?:string};
const json=(v:any)=>JSON.stringify(v);
const parse=(v:any)=>JSON.parse(String(v));
// Stable structural encoding: object property order is not part of identity.
export function canonical(v:any):string{return Array.isArray(v)?'['+v.map(canonical).join(',')+']':v&&typeof v==='object'?'{'+Object.keys(v).filter(k=>v[k]!==undefined).sort().map(k=>json(k)+':'+canonical(v[k])).join(',')+'}':json(v);}
export const digest=(v:any)=>createHash('sha256').update(canonical(v)).digest('hex');
export const eventKey=(...parts:any[])=>canonical(parts);
export function transaction<T>(db:DatabaseSync,fn:()=>T):T{db.exec('SAVEPOINT team_write');try{const result=fn();db.exec('RELEASE team_write');return result;}catch(e){db.exec('ROLLBACK TO team_write; RELEASE team_write');throw e;}}

const installed=new WeakSet<DatabaseSync>();
export function verifyTeamSchema(db:DatabaseSync){
 const columns:Record<string,string[]>={route_origins:['route_id','origin'],task_origins:['task_id','origin'],task_sources:['task_id','route_id','origin'],branch_message_counters:['task_id','seq'],
  team_messages:['message_id','producer_key','payload_digest','source_event_key','sender_kind','source_task_id','source_revision','execution_context_id','origin','kind','background','message','attachments','in_reply_to','related_message_ids','dispatch_class','trusted_target','route_status','attempts','due','error','created','updated'],
  team_route_plans:['plan_id','message_id','attempt_no','source','input_snapshot','decision','status','error','created','operation_refs','external_ref'],
  team_deliveries:['delivery_id','message_id','plan_id','target_kind','target_id','target_revision','target_session','executor','reply_to_message_id','background','message','attachments','depends_on_op','status','blocked_reason','attempts','due','error','receiver_key','receipt','inflight_run_id','fault_message_id','created','updated']};
 for(const [name,expected] of Object.entries(columns)){
  const actual=new Set(db.prepare(`PRAGMA table_info(${name})`).all().map(r=>String(r.name)));
  if(expected.some(c=>!actual.has(c)))throw Error('team_schema_incomplete:'+name);
 }
 for(const [name,expected] of [['team_messages',['producer_key','source_event_key']],['team_deliveries',['receiver_key','plan_id,target_kind,target_id']],['team_route_plans',['message_id,attempt_no']]] as const){
  const signatures=db.prepare('SELECT name FROM pragma_index_list(?) WHERE "unique"=1').all(name).map(r=>db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno').all(String(r.name)).map(c=>c.name).join(','));
  if(expected.some(signature=>!signatures.includes(signature)))throw Error('team_schema_unique_constraint_missing:'+name);
 }
 const accepted=db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='team_plan_accepted'").get();
 if(!accepted||!String(accepted.sql).includes("WHERE status='accepted'"))throw Error('team_schema_accepted_plan_constraint_missing');
}
/** Current schema only. Historical conversions are offline local maintenance. */
export function createTeamMessagingSchema(db:DatabaseSync){
  db.exec(`CREATE TABLE IF NOT EXISTS route_origins(route_id TEXT PRIMARY KEY,origin TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS task_origins(task_id TEXT PRIMARY KEY,origin TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS task_sources(task_id TEXT,route_id TEXT,origin TEXT,PRIMARY KEY(task_id,route_id));
   CREATE TABLE IF NOT EXISTS branch_message_counters(task_id TEXT PRIMARY KEY,seq INTEGER NOT NULL DEFAULT 0 CHECK(seq BETWEEN 0 AND 999999));
   CREATE TABLE team_messages(message_id TEXT PRIMARY KEY,producer_key TEXT NOT NULL UNIQUE,payload_digest TEXT NOT NULL,source_event_key TEXT UNIQUE,sender_kind TEXT NOT NULL,source_task_id TEXT,source_revision INTEGER,execution_context_id TEXT,origin TEXT NOT NULL CHECK(json_valid(origin)),kind TEXT NOT NULL,background TEXT NOT NULL,message TEXT NOT NULL,attachments TEXT NOT NULL CHECK(json_valid(attachments) AND json_type(attachments)='array'),in_reply_to TEXT,related_message_ids TEXT NOT NULL CHECK(json_valid(related_message_ids) AND json_type(related_message_ids)='array'),dispatch_class TEXT NOT NULL CHECK(dispatch_class IN ('internal_unrouted','internal_bound','external')),trusted_target TEXT,route_status TEXT NOT NULL DEFAULT 'pending_route' CHECK(route_status IN ('pending_route','routing','routed','no_delivery','route_failed')),attempts INTEGER NOT NULL DEFAULT 0,due INTEGER NOT NULL DEFAULT 0,error TEXT,created INTEGER NOT NULL,updated INTEGER NOT NULL);
   CREATE INDEX team_messages_pending ON team_messages(route_status,due,created,message_id);
   CREATE INDEX team_messages_source ON team_messages(source_task_id,source_revision,created);
   CREATE TABLE team_route_plans(plan_id INTEGER PRIMARY KEY AUTOINCREMENT,message_id TEXT NOT NULL REFERENCES team_messages(message_id),attempt_no INTEGER NOT NULL,source TEXT NOT NULL,input_snapshot TEXT NOT NULL CHECK(json_valid(input_snapshot)),decision TEXT,status TEXT NOT NULL CHECK(status IN ('proposed','rejected','accepted')),error TEXT,created INTEGER NOT NULL,operation_refs TEXT NOT NULL CHECK(json_valid(operation_refs) AND json_type(operation_refs)='array'),external_ref TEXT,UNIQUE(message_id,attempt_no));
   CREATE UNIQUE INDEX team_plan_accepted ON team_route_plans(message_id) WHERE status='accepted';
   CREATE TABLE team_deliveries(delivery_id INTEGER PRIMARY KEY AUTOINCREMENT,message_id TEXT NOT NULL REFERENCES team_messages(message_id),plan_id INTEGER NOT NULL REFERENCES team_route_plans(plan_id),target_kind TEXT NOT NULL CHECK(target_kind IN ('main','task')),target_id TEXT NOT NULL,target_revision INTEGER,target_session TEXT,executor TEXT,reply_to_message_id TEXT,background TEXT NOT NULL,message TEXT NOT NULL,attachments TEXT NOT NULL CHECK(json_valid(attachments) AND json_type(attachments)='array'),depends_on_op TEXT,status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','inflight','delivered','blocked','failed','obsolete')),blocked_reason TEXT,attempts INTEGER NOT NULL DEFAULT 0,due INTEGER NOT NULL DEFAULT 0,error TEXT,receiver_key TEXT NOT NULL UNIQUE,receipt TEXT,inflight_run_id TEXT,fault_message_id TEXT,created INTEGER NOT NULL,updated INTEGER NOT NULL,UNIQUE(plan_id,target_kind,target_id));
   CREATE INDEX team_delivery_pending ON team_deliveries(status,due,delivery_id);
   CREATE INDEX team_delivery_target ON team_deliveries(target_kind,target_id,delivery_id);`);
}
export function installTeamMessaging(db:DatabaseSync){
 const tables=new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(r=>String(r.name)));
 if(tables.has('broker_schema_migrations')&&db.prepare("SELECT 1 FROM broker_schema_migrations WHERE name='team-messaging-v1'").get()){
  verifyTeamSchema(db);installed.add(db);return;
 }
 // Never treat an unconverted database as a new empty message queue.
 const base=new Set(['tasks','requirements','receipts','metrics','broker_schema_migrations']);
 if([...tables].some(name=>!base.has(name)))throw Error('team_schema_requires_offline_migration');
 if(tables.has('tasks')){
  const columns=new Set(db.prepare('PRAGMA table_info(tasks)').all().map(r=>String(r.name)));
  if(!columns.has('pause_reason')||!columns.has('waiting_message_id'))throw Error('team_schema_requires_offline_migration');
 }
 transaction(db,()=>{
  db.exec('CREATE TABLE IF NOT EXISTS broker_schema_migrations(name TEXT PRIMARY KEY)');
  createTeamMessagingSchema(db);
  verifyTeamSchema(db);
  db.prepare("INSERT INTO broker_schema_migrations VALUES('team-messaging-v1')").run();
 });
 installed.add(db);
}

export class TeamMessages{
 readonly db:DatabaseSync;
 constructor(db:DatabaseSync,install=true){this.db=db;if(install&&!installed.has(db))installTeamMessaging(db);}
 get(id:string){return this.db.prepare('SELECT * FROM team_messages WHERE message_id=?').get(id);}
 accept(input:TeamInput,fixedId?:string){
  validateNoticeText(input.message);if(typeof input.background!=='string'||!input.background.trim())throw Error('team_background_required');
  if(!input.producer_key||!Array.isArray(input.attachments||[])||!Array.isArray(input.related_message_ids||[]))throw Error('team_invalid_input');
  const origin=Object.fromEntries(Object.entries(input.origin).filter(([key])=>['role','project','channel','notification_policy','session_id','turn_id'].includes(key)));
  const clean={...input,origin,attachments:input.attachments||[],related_message_ids:input.related_message_ids||[],dispatch_class:input.dispatch_class||'internal_unrouted'};
  if(clean.dispatch_class==='internal_bound'&&!clean.trusted_target)throw Error('team_trusted_binding_required');
  const {producer_key:_producer,...payload}=clean;const fingerprint=digest(payload);
  return transaction(this.db,()=>{
   // The no-op write acquires SQLite's writer lock before deduplication.
   this.db.prepare("UPDATE broker_schema_migrations SET name=name WHERE name='team-messaging-v1'").run();
   const prior=this.db.prepare('SELECT * FROM team_messages WHERE producer_key=? OR (? IS NOT NULL AND source_event_key=?)').get(input.producer_key,input.source_event_key||null,input.source_event_key||null);
   if(prior){if(prior.payload_digest!==fingerprint)throw Error('team_producer_payload_conflict');return String(prior.message_id);}
   let id=fixedId||randomUUID();
   if(!fixedId&&input.sender_kind==='branch'){
    const task=input.source_task_id||'',prefix=task.length<=16?task:task.slice(-12);
    if(!BRANCH_MESSAGE_PREFIX_RE.test(prefix))throw Error('team_invalid_branch_id');
    this.db.prepare('INSERT OR IGNORE INTO branch_message_counters(task_id) VALUES(?)').run(task);
    const r=this.db.prepare('UPDATE branch_message_counters SET seq=seq+1 WHERE task_id=? AND seq<999999 RETURNING seq').get(task);
    if(!r)throw Error('branch_message_sequence_exhausted');id=prefix+'-'+String(r.seq).padStart(6,'0');
   }
   const now=Date.now();
   this.db.prepare(`INSERT INTO team_messages(message_id,producer_key,payload_digest,source_event_key,sender_kind,source_task_id,source_revision,execution_context_id,origin,kind,background,message,attachments,in_reply_to,related_message_ids,dispatch_class,trusted_target,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id,input.producer_key,fingerprint,input.source_event_key||null,input.sender_kind,input.source_task_id||null,input.source_revision||null,input.execution_context_id||null,json(origin),input.kind,input.background,input.message,json(clean.attachments),input.in_reply_to||null,json(clean.related_message_ids),clean.dispatch_class,input.trusted_target?json(input.trusted_target):null,now,now);
   return id;
  });
 }
 acceptPlan(id:string,plan:TeamPlan,source:string,snapshot:any,operationRefs:string[]=[],externalRef?:string){
  return transaction(this.db,()=>{
   const previous=this.db.prepare("SELECT plan_id FROM team_route_plans WHERE message_id=? AND status='accepted'").get(id);if(previous)return Number(previous.plan_id);
   const msg=this.get(id);if(!msg)throw Error('team_message_missing');
   const attempt=Number(this.db.prepare('SELECT COALESCE(MAX(attempt_no),0)+1 n FROM team_route_plans WHERE message_id=?').get(id)!.n),now=Date.now();
   const saved=this.db.prepare("INSERT INTO team_route_plans(message_id,attempt_no,source,input_snapshot,decision,status,created,operation_refs,external_ref) VALUES(?,?,?,?,?,'accepted',?,?,?)").run(id,attempt,source,json(snapshot),json(plan),now,json(operationRefs),externalRef||null);
   const planId=Number(saved.lastInsertRowid);
   const targets=new Set<string>();
   for(const d of plan.deliveries){
    validateNoticeText(d.message);const key=d.target_kind+':'+d.target_id;
    if(targets.has(key))throw Error('team_duplicate_target');targets.add(key);
    const r=this.db.prepare('INSERT INTO team_deliveries(message_id,plan_id,target_kind,target_id,target_revision,target_session,executor,reply_to_message_id,background,message,attachments,depends_on_op,receiver_key,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,planId,d.target_kind,d.target_id,d.target_revision||null,d.target_session||null,d.executor||null,d.reply_to_message_id||null,d.background,d.message,json(d.attachments||[]),d.depends_on_op||null,randomUUID(),now,now);
    const delivery=Number(r.lastInsertRowid);this.db.prepare('UPDATE team_deliveries SET receiver_key=? WHERE delivery_id=?').run('team-delivery:'+delivery,delivery);
   }
   this.db.prepare('UPDATE team_messages SET route_status=?,error=NULL,updated=? WHERE message_id=?').run(plan.deliveries.length||plan.task_actions.length||externalRef?'routed':'no_delivery',now,id);
   return planId;
  });
 }
 ack(id:number,receipt:any){
  // The trusted executor adapter validates its native evidence. The common
  // ledger stores that evidence without imposing a particular session format.
  if(!receipt||typeof receipt!=='object'||Array.isArray(receipt)||typeof receipt.executor!=='string'||!receipt.executor)throw Error('team_receipt_invalid');
  const old=this.db.prepare('SELECT receipt,status FROM team_deliveries WHERE delivery_id=?').get(id);if(!old)throw Error('team_delivery_missing');
  if(old.status==='delivered'){if(old.receipt!==json(receipt))throw Error('team_receipt_conflict');return;}
  this.db.prepare("UPDATE team_deliveries SET status='delivered',receipt=?,blocked_reason=NULL,error=NULL,due=0,updated=? WHERE delivery_id=? AND status!='delivered'").run(json(receipt),Date.now(),id);
 }
 pending(){return this.db.prepare("SELECT * FROM team_deliveries WHERE status IN ('pending','inflight','blocked') AND due<=? ORDER BY CASE status WHEN 'inflight' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,delivery_id").all(Date.now());}
 status(id?:string){return id?{message:this.get(id),plans:this.db.prepare('SELECT * FROM team_route_plans WHERE message_id=?').all(id),deliveries:this.db.prepare('SELECT * FROM team_deliveries WHERE message_id=?').all(id)}:{messages:this.db.prepare("SELECT * FROM team_messages WHERE route_status='route_failed' ORDER BY created LIMIT 50").all(),deliveries:this.db.prepare("SELECT * FROM team_deliveries WHERE status IN ('blocked','failed') ORDER BY delivery_id LIMIT 50").all()};}
}
