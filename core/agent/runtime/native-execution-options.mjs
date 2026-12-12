import {existsSync,lstatSync,readFileSync,realpathSync} from 'node:fs';
import {dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';

const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&[Object.prototype,null].includes(Object.getPrototypeOf(value));
const copy=value=>JSON.parse(JSON.stringify(value));
const fail=message=>{throw Error('native_executor_options_invalid: '+message);};
const validExecutor=value=>typeof value==='string'&&value.trim()===value&&value.length>0&&value.length<=128&&!/[\u0000-\u001f\u007f]/.test(value);
function json(value,depth=0){
 if(depth>32)fail('JSON nesting');
 if(value===null||typeof value==='string'||typeof value==='boolean'||typeof value==='number'&&Number.isFinite(value))return;
 if(Array.isArray(value)){for(const item of value)json(item,depth+1);return;}
 if(object(value)){for(const item of Object.values(value))json(item,depth+1);return;}
 fail('options must contain JSON values');
}
const stable=value=>Array.isArray(value)?value.map(stable):object(value)?Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])])):value;

/** Native field names and mode semantics belong to each adapter. */
export function validateNativeExecutorOptions(executor,value){
 if(!validExecutor(executor))fail('executor');
 if(!object(value))fail(executor+' must be an object');
 json(value);
 if(JSON.stringify(value).length>65536)fail('options too large');
 return copy(value);
}

export function validateNativeExecutorsConfig(value){
 if(!object(value))fail('configuration must be an object');
 return Object.fromEntries(Object.entries(value).map(([executor,options])=>[executor,validateNativeExecutorOptions(executor,options)]));
}

function withinPrivate(base,target){
 const rel=relative(base,target);
 return rel!==''&&rel!=='..'&&!rel.startsWith('..'+sep)&&!isAbsolute(rel);
}
function readNativeExecutorConfig(root,executor){
 if(!validExecutor(executor))fail('executor');
 const base=realpathSync(resolve(root));
 const override=process.env.BERNARD_NATIVE_EXECUTORS_FILE?.trim();
 let directory,filename;
 if(override){
  const resolved=resolve(override);
  if(!withinPrivate(base,resolved))fail('configuration must be a private regular file');
  directory=dirname(resolved);
  filename=resolved;
  try{
   const directoryInfo=lstatSync(directory);
   if(directoryInfo.isSymbolicLink()||!directoryInfo.isDirectory()||realpathSync(directory)!==directory)fail('configuration directory must be private');
  }catch{fail('configuration directory must be private');}
 }else{
  directory=join(base,'config');
  filename=join(directory,'native-executors.json');
  try{const directoryInfo=lstatSync(directory);if(directoryInfo.isSymbolicLink()||!directoryInfo.isDirectory()||realpathSync(directory)!==directory)fail('configuration directory must be private');}
  catch(error){if(error.code==='ENOENT')return {};throw error;}
 }
 if(!existsSync(filename)){
  // A dangling link is an invalid explicit configuration, not a missing default.
  try{lstatSync(filename);fail('configuration is not a regular file');}catch(error){if(error.code!=='ENOENT')throw error;}
  return {};
 }
 const info=lstatSync(filename);
 if(realpathSync(directory)!==directory||info.isSymbolicLink()||!info.isFile()||info.nlink!==1||info.size>65536)fail('configuration must be a private regular file');
 let value;try{value=JSON.parse(readFileSync(filename,'utf8'));}catch{fail('configuration is not valid JSON');}
 const sections=validateNativeExecutorsConfig(value);
 const selected=Object.hasOwn(sections,executor)?sections[executor]:{};
 if((executor==='codex-cli'||executor==='antigravity-cli')&&Object.hasOwn(selected,'proxy')&&(info.mode&0o077))fail('proxy configuration must be private');
 return selected;
}

function validateNativeProxy(value){
 const keys=new Set(['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','http_proxy','https_proxy','all_proxy','no_proxy']);
 if(!object(value)||Object.entries(value).some(([key,item])=>!keys.has(key)||typeof item!=='string'||/[\0\r\n]/.test(item)))fail('proxy must contain only standard proxy strings');
 return copy(value);
}

export function readNativeExecutorOptions(root,executor){
 const value=readNativeExecutorConfig(root,executor);
 if((executor==='codex-cli'||executor==='antigravity-cli')&&Object.hasOwn(value,'proxy')){
  validateNativeProxy(value.proxy);
  delete value.proxy;
 }
 return value;
}

export function readNativeExecutorProxy(root,executor='codex-cli'){
 const value=readNativeExecutorConfig(root,executor);
 return Object.hasOwn(value,'proxy')?validateNativeProxy(value.proxy):{};
}

function install(store){
 store.db.exec(`CREATE TABLE IF NOT EXISTS native_executor_options(
  task_id TEXT NOT NULL,revision INTEGER NOT NULL,executor TEXT NOT NULL,options TEXT NOT NULL,created INTEGER NOT NULL,
  PRIMARY KEY(task_id,revision));
  CREATE TABLE IF NOT EXISTS task_native_option_requests(
   task_id TEXT NOT NULL,revision INTEGER NOT NULL,options TEXT NOT NULL,PRIMARY KEY(task_id,revision));
  CREATE TABLE IF NOT EXISTS native_admission_options(operation_id TEXT PRIMARY KEY,executor TEXT NOT NULL,options TEXT NOT NULL);`);
}
export function recordNativeAdmissionOptions(store,operationId,executor,options){
 const value=validateNativeExecutorOptions(executor,options);install(store);
 store.db.prepare('INSERT INTO native_admission_options VALUES(?,?,?)').run(operationId,executor,JSON.stringify(stable(value)));
}
export function readNativeAdmissionOptions(store,operationId){
 install(store);const row=store.db.prepare('SELECT executor,options FROM native_admission_options WHERE operation_id=?').get(operationId);
 return row?{executor:String(row.executor),options:validateNativeExecutorOptions(String(row.executor),JSON.parse(row.options))}:undefined;
}
/** Called within the task creation/revision transaction, before any worker starts. */
export function bindAdmissionNativeExecutorOptions(store,operationId,job){
 if(!operationId)return;const selected=readNativeAdmissionOptions(store,operationId);if(!selected)return;
 const bound=store.db.prepare('SELECT executor FROM task_executors WHERE task_id=?').get(job.id);
 if(bound?.executor!==selected.executor)throw Error('native_executor_options_binding_changed');
 bindNativeExecutorOptions(store,job,selected.executor,selected.options);
}
export function recordTaskNativeExecutorOptions(store,job,options){
 const value=validateNativeExecutorOptions('task',options);install(store);
 store.db.prepare('INSERT INTO task_native_option_requests VALUES(?,?,?)').run(job.id,job.revision,JSON.stringify(stable(value)));
}
export function readTaskNativeExecutorOptions(store,job){
 install(store);
 const row=store.db.prepare('SELECT options FROM task_native_option_requests WHERE task_id=? AND revision=?').get(job.id,job.revision);
 return row?validateNativeExecutorOptions('task',JSON.parse(row.options)):{};
}
export function getBoundNativeExecutorOptions(store,job,executor){
 install(store);
 const row=store.db.prepare('SELECT executor,options FROM native_executor_options WHERE task_id=? AND revision=?').get(job.id,job.revision);
 if(!row)return undefined;
 if(row.executor!==executor)throw Error('native_executor_options_binding_changed');
 return validateNativeExecutorOptions(executor,JSON.parse(row.options));
}

/** Historical field presence only; never combine past option or authority values. */
export function getPriorBoundNativeOptionKeys(store,job,executor){
 if(!validExecutor(executor))fail('executor');install(store);
 const rows=store.db.prepare('SELECT executor,options FROM native_executor_options WHERE task_id=? AND revision<? ORDER BY revision').all(job.id,job.revision);
 const keys=new Set();
 for(const row of rows){
  if(row.executor!==executor)throw Error('native_executor_options_binding_changed');
  for(const key of Object.keys(validateNativeExecutorOptions(executor,JSON.parse(row.options))))keys.add(key);
 }
 return [...keys].sort();
}

/** A resumed revision keeps its original mode, including an explicit empty default. */
export function bindNativeExecutorOptions(store,job,executor,options){
 const selected=validateNativeExecutorOptions(executor,options);install(store);
 if(store.get){const current=store.get(job.id);if(!current||current.revision!==job.revision)throw Error('native_executor_options_task_changed');}
 const serialized=JSON.stringify(stable(selected));
 store.db.prepare('INSERT OR IGNORE INTO native_executor_options VALUES(?,?,?,?,?)').run(job.id,job.revision,executor,serialized,Date.now());
 const row=store.db.prepare('SELECT executor,options FROM native_executor_options WHERE task_id=? AND revision=?').get(job.id,job.revision);
 if(row.executor!==executor||row.options!==serialized)throw Error('native_executor_options_binding_changed');
 return copy(selected);
}
