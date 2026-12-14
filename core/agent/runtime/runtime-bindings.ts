import {existsSync,readFileSync,statSync} from 'node:fs';
import {join,resolve} from 'node:path';
import type {TaskStore,Job} from '../src/store.ts';
import {parseProjectedRuntimeCatalog,parseRuntimeSnapshot,resolveRemoteRuntimeSnapshot,resolveRuntimeSnapshot,validateRuntimeRequest,type RuntimeRequest,type RuntimeSnapshot} from './runtime-profiles.ts';

const installedDbs=new WeakSet();
function install(store:TaskStore){
 if(installedDbs.has(store.db))return;
 store.db.exec(`CREATE TABLE IF NOT EXISTS runtime_admission_snapshots(
  operation_id TEXT PRIMARY KEY,executor TEXT NOT NULL,snapshot TEXT NOT NULL,created INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS task_runtime_snapshots(
  task_id TEXT NOT NULL,revision INTEGER NOT NULL,executor TEXT NOT NULL,snapshot TEXT NOT NULL,created INTEGER NOT NULL,
  PRIMARY KEY(task_id,revision));`);
 installedDbs.add(store.db);
}
const catalogCache=new Map<string,{mtimeMs:number;size:number;catalog:ReturnType<typeof parseProjectedRuntimeCatalog>}>();
function projectedCatalog(root:string){
 const filename=join(resolve(root),'.bernard','agent','model-profiles.json');
 if(!existsSync(filename))throw Error('runtime_catalog_missing');
 const stat=statSync(filename);
 const cached=catalogCache.get(filename);
 if(cached&&cached.mtimeMs===stat.mtimeMs&&cached.size===stat.size)return cached.catalog;
 let value:unknown;try{value=JSON.parse(readFileSync(filename,'utf8'));}catch{throw Error('runtime_catalog_invalid');}
 const catalog=parseProjectedRuntimeCatalog(value);
 catalogCache.set(filename,{mtimeMs:stat.mtimeMs,size:stat.size,catalog});
 return catalog;
}
export function resolveRequestedRuntime(store:TaskStore,operationId:string,executor:string,request:RuntimeRequest|undefined,bindingRevision:number):RuntimeSnapshot|undefined{
 if(executor.startsWith('remote:')){
  if(request===undefined)return undefined;
  return resolveRemoteRuntimeSnapshot(request,executor,{binding_revision:bindingRevision,operation_revision:operationId});
 }
 let catalog;
 try{catalog=projectedCatalog(store.projectCwd);}
 catch(error){if(request===undefined&&(error as Error).message==='runtime_catalog_missing')return undefined;throw error;}
 const selected=request??(catalog.defaults[`branch:${executor}`]?{profile:catalog.defaults[`branch:${executor}`]}:undefined);
 return selected?resolveRuntimeSnapshot(catalog,validateRuntimeRequest(selected),executor,{binding_revision:bindingRevision,operation_revision:operationId}):undefined;
}
export function recordRuntimeAdmissionSnapshot(store:TaskStore,operationId:string,executor:string,snapshot:RuntimeSnapshot){
 install(store);const parsed=parseRuntimeSnapshot(snapshot),serialized=JSON.stringify(parsed);
 store.db.prepare('INSERT OR IGNORE INTO runtime_admission_snapshots VALUES(?,?,?,?)').run(operationId,executor,serialized,Date.now());
 const row=store.db.prepare('SELECT executor,snapshot FROM runtime_admission_snapshots WHERE operation_id=?').get(operationId);
 if(row?.executor!==executor||row.snapshot!==serialized)throw Error('runtime_admission_binding_changed');
 return parsed;
}
export function readRuntimeAdmissionSnapshot(store:TaskStore,operationId:string):RuntimeSnapshot|undefined{
 install(store);const row=store.db.prepare('SELECT snapshot FROM runtime_admission_snapshots WHERE operation_id=?').get(operationId);
 return row?parseRuntimeSnapshot(JSON.parse(String(row.snapshot))):undefined;
}
export function readTaskRuntimeSnapshot(store:TaskStore,job:Pick<Job,'id'|'revision'>):RuntimeSnapshot|undefined{
 install(store);const row=store.db.prepare('SELECT snapshot FROM task_runtime_snapshots WHERE task_id=? AND revision=?').get(job.id,job.revision);
 return row?parseRuntimeSnapshot(JSON.parse(String(row.snapshot))):undefined;
}
function persistTaskSnapshot(store:TaskStore,job:Pick<Job,'id'|'revision'>,executor:string,snapshot:RuntimeSnapshot){
 const parsed=parseRuntimeSnapshot(snapshot),serialized=JSON.stringify(parsed);install(store);
 store.db.prepare('INSERT OR IGNORE INTO task_runtime_snapshots VALUES(?,?,?,?,?)').run(job.id,job.revision,executor,serialized,Date.now());
 const row=store.db.prepare('SELECT executor,snapshot FROM task_runtime_snapshots WHERE task_id=? AND revision=?').get(job.id,job.revision);
 if(row?.executor!==executor||row.snapshot!==serialized)throw Error('runtime_task_binding_changed');
}
/** Called inside the task revision transaction before workers can claim it. */
export function bindAdmissionRuntimeSnapshot(store:TaskStore,operationId:string|undefined,job:Pick<Job,'id'|'revision'>,executor:string|undefined,runtime?:RuntimeRequest){
 install(store);
 const admitted=operationId?store.db.prepare('SELECT executor,snapshot FROM runtime_admission_snapshots WHERE operation_id=?').get(operationId):undefined;
 if(admitted){
  if(executor!==undefined&&admitted.executor!==executor)throw Error('runtime_executor_binding_changed');
  persistTaskSnapshot(store,job,String(admitted.executor),parseRuntimeSnapshot(JSON.parse(String(admitted.snapshot))));return;
 }
 if(runtime!==undefined)throw Error('runtime_admission_required');
 if(job.revision<=1)return;
 const prior=store.db.prepare('SELECT executor,snapshot FROM task_runtime_snapshots WHERE task_id=? AND revision<? ORDER BY revision DESC LIMIT 1').get(job.id,job.revision);
 if(prior){if(executor!==undefined&&prior.executor!==executor)throw Error('runtime_executor_binding_changed');persistTaskSnapshot(store,job,String(prior.executor),parseRuntimeSnapshot(JSON.parse(String(prior.snapshot))));}
}
