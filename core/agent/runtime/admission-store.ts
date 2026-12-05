import type {DatabaseSync} from 'node:sqlite';
import type {TaskStore,Action,Job} from '../src/store.ts';
import {validateNativeExecutorOptions} from './native-execution-options.mjs';
import {validateRuntimeRequest} from './runtime-profiles.ts';

export function rootStartCount(db:DatabaseSync,root:string):number{
 const tables=new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row=>row.name));
 if(!tables.has('branch_admission_ops'))return 0;
 const sources:string[]=[],params:string[]=[];
 if(tables.has('execution_receipts')){sources.push(`EXISTS(SELECT 1 FROM execution_receipts AS r WHERE r.receipt_id=substr(o.batch_receipt,7) AND r.context_id=?)`);params.push(root);}
 if(tables.has('main_message_authority')){sources.push(`EXISTS(SELECT 1 FROM main_message_authority AS a,json_each(a.snapshot,'$.roots') AS r
  WHERE o.batch_receipt='route:message:'||a.message_id AND json_extract(r.value,'$.turn_id')=?)`);params.push(root);}
 if(!sources.length)return 0;
 return Number(db.prepare(`SELECT COUNT(*) AS n FROM branch_admission_ops AS o WHERE json_extract(o.action,'$.op')='start' AND (${sources.join(' OR ')})`).get(...params)!.n);
}

export class AdmissionError extends Error {}
export function validateAdmissionAction(a:Action){
 if(!a||typeof a!=='object'||Object.keys(a).some(k=>!['op','task_id','title','instruction','cwd','executor','runtime','native_options'].includes(k))||!['start','update','pause','resume','cancel'].includes(a.op)||
  ['title','instruction','cwd','executor'].some(k=>(a as any)[k]!==undefined&&typeof (a as any)[k]!=='string'))throw new AdmissionError('无效任务操作');
 if(a.executor!==undefined&&!a.executor.trim())throw new AdmissionError('执行器不能为空');
 if(a.runtime!==undefined){
  if(!['start','update','resume'].includes(a.op))throw new AdmissionError('此操作不能选择运行时');
  try{validateRuntimeRequest(a.runtime);}catch{throw new AdmissionError('无效运行时选择');}
 }
 if(a.native_options!==undefined){
  if(!['start','update','resume'].includes(a.op))throw new AdmissionError('此操作不能选择原生工作模式');
  try{validateNativeExecutorOptions('task',a.native_options);}catch{throw new AdmissionError('无效原生工作模式');}
 }
 if(a.op==='start'){
  if(a.task_id!==undefined)throw new AdmissionError('新建任务不能指定task_id');
  if(!a.title?.trim()||!a.instruction?.trim())throw new AdmissionError('新任务需要名称和要求');
 }else{
  if(a.executor!==undefined)throw new AdmissionError('已有任务执行器固定');
  if(typeof a.task_id!=='string'||!a.task_id.trim())throw new AdmissionError('修改操作需要任务ID');
  if(a.cwd)throw new AdmissionError('已有事项目录固定');
  if(a.op==='update'&&!a.instruction?.trim())throw new AdmissionError('修改要求不能为空');
 }
}

const routeId=(receipt:string)=>receipt.replace(/^route:/,'');
export function bindAdmissionOrigin(store:TaskStore,receipt:string,key:string,jobs:Job[]){
 const source=store.db.prepare('SELECT origin FROM route_origins WHERE route_id=?').get(routeId(receipt));
 if(!source)throw Error('派单来源不存在');
 store.db.prepare('INSERT OR IGNORE INTO route_origins VALUES(?,?)').run(routeId(key),source.origin);
 for(const job of jobs){
  store.db.prepare('INSERT OR IGNORE INTO task_origins VALUES(?,?)').run(job.id,source.origin);
  store.db.prepare('INSERT OR IGNORE INTO task_sources VALUES(?,?,?)').run(job.id,routeId(key),source.origin);
 }
}
export function completeAdmission(store:TaskStore,receipt:string){
 const failed=!!store.db.prepare("SELECT 1 FROM branch_admission_ops WHERE batch_receipt=? AND status='failed'").get(receipt);
 const changed=store.db.prepare("UPDATE branch_admission_batches SET status=? WHERE receipt=? AND status='pending' AND NOT EXISTS(SELECT 1 FROM branch_admission_ops WHERE batch_receipt=? AND status='pending')").run(failed?'failed':'completed',receipt,receipt).changes;
 // A partial batch must not acquire a successful parent receipt.
 if(failed)return;
 if(!changed)return;
 const result=store.db.prepare('SELECT result FROM branch_admission_ops WHERE batch_receipt=? ORDER BY seq').all(receipt).flatMap(r=>JSON.parse(String(r.result)));
 store.db.prepare('INSERT OR IGNORE INTO receipts(id,response) VALUES(?,?)').run(receipt,JSON.stringify(result));
}
/** Current tables only; historical records are converted offline. */
export function createAdmissionSchema(db:TaskStore['db']){
 db.exec(`CREATE TABLE IF NOT EXISTS broker_schema_migrations(name TEXT PRIMARY KEY);
 CREATE TABLE IF NOT EXISTS branch_admission_batches(receipt TEXT PRIMARY KEY,status TEXT NOT NULL DEFAULT 'pending',created INTEGER NOT NULL DEFAULT 0);
 CREATE TABLE IF NOT EXISTS branch_admission_ops(id TEXT PRIMARY KEY,batch_receipt TEXT NOT NULL,seq INTEGER NOT NULL DEFAULT 0,action TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',task_id TEXT NOT NULL DEFAULT '',result TEXT NOT NULL DEFAULT '[]',error TEXT NOT NULL DEFAULT '',created INTEGER NOT NULL DEFAULT 0,expected_revision INTEGER NOT NULL DEFAULT 0,UNIQUE(batch_receipt,seq));
 CREATE INDEX IF NOT EXISTS admission_ops_pending ON branch_admission_ops(status,created,batch_receipt,seq);`);
}
export function installAdmissions(store:TaskStore){
 const db=store.db;
 if(db.prepare("SELECT 1 FROM broker_schema_migrations WHERE name='admission-ops-v1'").get()){
  if(!db.prepare('PRAGMA table_info(branch_admission_ops)').all().some(column=>column.name==='expected_revision'))
   db.exec('ALTER TABLE branch_admission_ops ADD COLUMN expected_revision INTEGER NOT NULL DEFAULT 0');
  return;
 }
 if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='branch_admissions'").get())throw Error('admission_schema_requires_offline_migration');
 db.exec('BEGIN IMMEDIATE');
 try{
  createAdmissionSchema(db);
  db.prepare("INSERT INTO broker_schema_migrations VALUES('admission-ops-v1')").run();
  db.exec('COMMIT');
 }catch(error){db.exec('ROLLBACK');throw error;}
}
