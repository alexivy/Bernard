import type {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {join,resolve} from 'node:path';
import {mkdirSync,lstatSync,realpathSync,readFileSync,writeFileSync,openSync,closeSync,constants} from 'node:fs';
import type {ExecutionRecord} from './execution-context.ts';
import type {Origin} from './broker-client.ts';
import type {Job} from '../src/store.ts';
import {transaction,digest} from './team-messages.ts';
import {ARTIFACT_LIMITS,artifactHasFormat,artifactMetadataColumns,artifactBody,artifactReference,artifactMetadata,artifactHref,readingReference,readPublishedArtifact,listPublishedArtifacts,type ReadingContext} from './artifact-reader.mjs';
import {artifactDownload,freezeHtml,reviewHtml,type HtmlInputFile} from './artifact-html.mjs';

export type ArtifactCandidate={artifact_id?:string;expected_revision?:number;title:string;summary:string;format?:'markdown'|'html';content?:string;entry?:string;files?:HtmlInputFile[]};
export type ArtifactPublication={artifact_id:string;revision:number};
type Work={id:string;title:string;origin:Origin;producerTaskId:string;taskRevision:number};
const parse=(value:unknown)=>JSON.parse(String(value));
const fail=(code:string):never=>{throw Error(code);};
const owner=(origin:Origin)=>({role:origin.role,project:origin.project,channel:origin.channel});
const sameProject=(a:Origin,b:Origin)=>a.role==='front'&&b.role==='front'&&a.project===b.project;
const sameOrigin=(a:Origin,b:Origin)=>sameProject(a,b)&&a.channel===b.channel;
const publishedProjection='EXISTS(SELECT 1 FROM artifact_publications AS p WHERE p.artifact_id=v.artifact_id AND p.revision=v.revision) AS published';
const receiptMetadata=(row:any)=>({...artifactMetadata(row),href:artifactHref(String(row.artifact_id),Number(row.revision)),published:!!row.published});

/** Immutable candidate revisions. Only MainIngress approval inserts publication records. */
export class Artifacts {
 readonly db:DatabaseSync;
 constructor(db:DatabaseSync){
  this.db=db;
  // SQLite equivalents of the repository's identity/timestamp conventions.
  db.exec(`CREATE TABLE IF NOT EXISTS artifacts(
   id INTEGER PRIMARY KEY AUTOINCREMENT,artifact_id TEXT NOT NULL UNIQUE,work_id TEXT NOT NULL,work_title TEXT NOT NULL,origin TEXT NOT NULL,producer_task_id TEXT NOT NULL DEFAULT '',
   create_time INTEGER NOT NULL DEFAULT 0,update_time INTEGER NOT NULL DEFAULT 0);
   CREATE INDEX IF NOT EXISTS artifacts_work ON artifacts(work_id,id);
   CREATE TABLE IF NOT EXISTS artifact_versions(
   id INTEGER PRIMARY KEY AUTOINCREMENT,artifact_id TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 1,title TEXT NOT NULL,summary TEXT NOT NULL,content TEXT NOT NULL,
   task_revision INTEGER NOT NULL DEFAULT 0,create_time INTEGER NOT NULL DEFAULT 0,update_time INTEGER NOT NULL DEFAULT 0,
   UNIQUE(artifact_id,revision));
   CREATE TABLE IF NOT EXISTS artifact_calls(
   id INTEGER PRIMARY KEY AUTOINCREMENT,producer_key TEXT NOT NULL UNIQUE,fingerprint TEXT NOT NULL,artifact_id TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 1,
   create_time INTEGER NOT NULL DEFAULT 0,update_time INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE IF NOT EXISTS artifact_publications(
   id INTEGER PRIMARY KEY AUTOINCREMENT,artifact_id TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 1,context_id TEXT NOT NULL,
   create_time INTEGER NOT NULL DEFAULT 0,update_time INTEGER NOT NULL DEFAULT 0,UNIQUE(artifact_id,revision));`);
  if(!artifactHasFormat(db))db.exec("ALTER TABLE artifact_versions ADD COLUMN format TEXT NOT NULL DEFAULT 'markdown'");
 }
 private has(table:string){return !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);}
 /** Follow actual parent mail receipts, not model-supplied work labels or a shared node ID. */
 private rootMatter(id:string,origin?:Origin):Work{
  const seen=new Set<string>();
  while(!seen.has(id)&&seen.size<64){
   seen.add(id);
   const row=this.has('ihub_matters')&&this.db.prepare('SELECT envelope,status FROM ihub_matters WHERE id=?').get(id);
   if(!row||['cancelled','cancelling'].includes(String(row.status)))return fail('artifact_work_missing_or_stale');
   const envelope=parse(row.envelope);
   if(origin&&!sameOrigin(origin,envelope.origin))return fail('artifact_work_denied');
   origin??=envelope.origin;
   if(envelope.parent?.kind!=='ihub')return {id:'ihub:'+id,title:String(envelope.work?.title||envelope.background||id).slice(0,ARTIFACT_LIMITS.title),origin:envelope.origin,producerTaskId:'',taskRevision:0};
   const parent=this.has('ihub_mailbox')&&this.db.prepare('SELECT matter_id FROM ihub_mailbox WHERE id=?').get(envelope.parent.mail_id);
   if(!parent)return fail('artifact_work_missing_or_stale');
   id=String(parent.matter_id);
  }
  return fail('artifact_work_invalid_parent_chain');
 }
 private work(ref:string):Work {
  if(typeof ref!=='string'||ref.length>1024)return fail('artifact_invalid_work');
  const task=/^task:(.+?)(?:@(\d+))?$/.exec(ref);
  if(task){
   const row=this.has('tasks')&&this.has('task_origins')&&this.db.prepare('SELECT t.id,t.title,t.revision,t.status,o.origin FROM tasks AS t JOIN task_origins AS o ON o.task_id=t.id WHERE t.id=?').get(task[1]);
   if(!row||row.status==='cancelled'||task[2]&&Number(task[2])!==row.revision)return fail('artifact_work_missing_or_stale');
   const origin=parse(row.origin);
   const parent=this.has('ihub_operations')&&this.has('branch_admission_ops')&&this.db.prepare(`SELECT h.matter_id FROM ihub_operations AS h JOIN branch_admission_ops AS o ON o.batch_receipt=h.receipt
    WHERE o.task_id=? AND o.status='admitted' AND json_extract(o.result,'$[0].revision')=? ORDER BY o.rowid DESC LIMIT 1`).get(row.id,row.revision);
   const work=parent?this.rootMatter(String(parent.matter_id),origin):{id:'task:'+row.id,title:String(row.title),origin};
   return {...work,producerTaskId:String(row.id),taskRevision:Number(row.revision)};
  }
  if(ref.startsWith('ihub:'))return this.rootMatter(ref.slice(5));
  if(ref.startsWith('turn:')){
   const row=this.has('execution_contexts')&&this.db.prepare("SELECT origin FROM execution_contexts WHERE id=? AND mode IN ('user','review')").get(ref.slice(5));
   if(row)return {id:ref,title:'主会话产物',origin:parse(row.origin),producerTaskId:'',taskRevision:0};
  }
  return fail('artifact_invalid_work');
 }
 private workForRow(row:any){
  const work=this.work(row.producer_task_id?'task:'+row.producer_task_id:String(row.work_id));
  if(work.id!==row.work_id)return fail('artifact_work_missing_or_stale');
  return work;
 }
 private allowed(context:ExecutionRecord,work:Work){
  if(!sameProject(context.origin,work.origin))return fail('artifact_work_denied');
  if(context.mode==='user'||work.id==='turn:'+context.id)return;
  if(context.mode!=='review')return fail('artifact_work_denied');
  if(work.producerTaskId&&this.db.prepare('SELECT 1 FROM execution_tasks WHERE context_id=? AND task_id=? AND revision=?').get(context.id,work.producerTaskId,work.taskRevision))return;
  // An iHub report arrives without a source_task_id. Its durable report/delivery
  // binds this review to that root matter and its proven descendants, not siblings
  // from another matter or a task merely sharing an iHub node/session.
  if(work.id.startsWith('ihub:')&&this.has('ihub_reports')&&this.db.prepare(`SELECT 1 FROM ihub_reports AS r JOIN team_deliveries AS d ON d.message_id=json_extract(r.receipt,'$.message_id')
   WHERE r.matter_id=? AND d.receiver_key=? AND d.target_kind='main'`).get(work.id.slice(5),context.id))return;
  return fail('artifact_work_not_bound_to_review');
 }
 private candidate(input:unknown):ArtifactCandidate{
  if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!['artifact_id','expected_revision','title','summary','content','format','entry','files'].includes(k)))return fail('artifact_invalid_candidate');
  const value=input as ArtifactCandidate;
  if(typeof value.title!=='string'||!value.title.trim()||value.title.length>ARTIFACT_LIMITS.title||/[\x00-\x1f\x7f]/.test(value.title)||typeof value.summary!=='string'||value.summary.length>ARTIFACT_LIMITS.summary||/[\x00-\x08\x0b-\x1f\x7f]/.test(value.summary))return fail('artifact_invalid_candidate');
  if(value.artifact_id!==undefined){artifactReference(value.artifact_id);if(!Number.isSafeInteger(value.expected_revision)||value.expected_revision!<1)return fail('artifact_expected_revision_required');}
  else if(value.expected_revision!==undefined&&value.expected_revision!==0)return fail('artifact_invalid_expected_revision');
  if(value.format==='html')return {artifact_id:value.artifact_id,expected_revision:value.expected_revision,title:value.title.trim(),summary:value.summary,format:'html',content:JSON.stringify(freezeHtml(value))};
  if(value.format!==undefined&&value.format!=='markdown'||value.entry!==undefined||value.files!==undefined||typeof value.content!=='string'||!value.content.trim()||value.content.length>ARTIFACT_LIMITS.content||Buffer.byteLength(value.content)>ARTIFACT_LIMITS.contentBytes||value.content.includes('\0'))return fail('artifact_invalid_candidate');
  const {format,...markdown}=value;
  return {...markdown,title:value.title.trim()};
 }
 private save(work:Work,input:unknown,key:string){
  const value=this.candidate(input),fingerprint=digest({work:work.id,producer:work.producerTaskId,taskRevision:work.taskRevision,value});
  return transaction(this.db,()=>{
   const previous=this.db.prepare('SELECT * FROM artifact_calls WHERE producer_key=?').get(key);
   if(previous){if(previous.fingerprint!==fingerprint)return fail('artifact_call_conflict');return this.receipt(String(previous.artifact_id),Number(previous.revision));}
   const id=value.artifact_id||randomUUID(),current=this.db.prepare('SELECT work_id,origin,producer_task_id FROM artifacts WHERE artifact_id=?').get(id);
   if(value.artifact_id&&(!current||current.work_id!==work.id||current.producer_task_id!==work.producerTaskId||!sameProject(parse(current.origin),work.origin)))return fail('artifact_work_denied');
   const latest=Number(this.db.prepare('SELECT COALESCE(MAX(revision),0) AS n FROM artifact_versions WHERE artifact_id=?').get(id)!.n);
   if(current&&latest!==value.expected_revision)return fail('artifact_revision_conflict');
   const revision=latest+1,now=Date.now();
   if(!current)this.db.prepare('INSERT INTO artifacts(artifact_id,work_id,work_title,origin,producer_task_id,create_time,update_time) VALUES(?,?,?,?,?,?,?)').run(id,work.id,work.title,JSON.stringify(owner(work.origin)),work.producerTaskId,now,now);
   this.db.prepare('INSERT INTO artifact_versions(artifact_id,revision,title,summary,content,format,task_revision,create_time,update_time) VALUES(?,?,?,?,?,?,?,?,?)').run(id,revision,value.title,value.summary,value.content!,value.format??'markdown',work.taskRevision,now,now);
   this.db.prepare('INSERT INTO artifact_calls(producer_key,fingerprint,artifact_id,revision,create_time,update_time) VALUES(?,?,?,?,?,?)').run(key,fingerprint,id,revision,now,now);
   return this.receipt(id,revision);
  });
 }
 private row(id:string,revision?:number,content=false){
  artifactReference(id,revision);
  return this.db.prepare(`SELECT ${artifactMetadataColumns(this.db)},a.origin,a.producer_task_id,v.task_revision,${publishedProjection}${content?',v.content':''}
   FROM artifact_versions AS v JOIN artifacts AS a ON a.artifact_id=v.artifact_id WHERE v.artifact_id=? ${revision===undefined?'':'AND v.revision=?'} ORDER BY v.revision DESC LIMIT 1`).get(id,...(revision===undefined?[]:[revision]))||fail('artifact_not_found');
 }
 receipt(id:string,revision:number){return receiptMetadata(this.row(id,revision));}
 saveMain(context:ExecutionRecord,input:ArtifactCandidate,workRef:string|undefined,key:string){
  const existing=input.artifact_id?this.row(input.artifact_id):undefined;
  const work=workRef?this.work(workRef):existing?this.workForRow(existing):this.work('turn:'+context.id);this.allowed(context,work);
  return this.save(work,input,'main:'+context.id+':'+key);
 }
 saveBranch(job:Job,input:ArtifactCandidate,key:string){
  const work=this.work('task:'+job.id+'@'+job.revision);
  if(work.origin.role!=='front')return fail('artifact_work_denied');
  return this.save(work,input,'branch:'+key);
 }
 readMain(context:ExecutionRecord,id:string,revision?:number,path?:string){
  const row=this.row(id,revision,true);
  if(!sameProject(context.origin,parse(row.origin)))return fail('artifact_work_denied');
  if(!row.published)this.allowed(context,this.workForRow(row));
  const body=artifactBody(row);
  if(body.format==='html')return {...receiptMetadata(row),...reviewHtml(body.package,path)};
  if(path!==undefined)return fail('artifact_invalid_reference');
  return {...receiptMetadata(row),content:body.content};
 }
 listMain(context:ExecutionRecord,input:{work_ref?:string;limit?:number;q?:string;cursor?:string|null}){
  if(context.origin.role!=='front')return fail('artifact_work_denied');
  if(!input.work_ref)return listPublishedArtifacts(this.db,input,'main',context.origin.project);
  const work=this.work(input.work_ref);this.allowed(context,work);
  const {limit=30,q='',cursor=null}=input;
  if(!Number.isSafeInteger(limit)||limit<1||limit>50||typeof q!=='string'||q.length>200)return fail('artifact_invalid_query');
  const scope=digest([context.origin.project,work.id,work.producerTaskId,q]);let last=Number.MAX_SAFE_INTEGER;
  if(cursor!==null){try{if(typeof cursor!=='string'||cursor.length>512)throw Error();const value=parse(Buffer.from(cursor,'base64url'));if(value.scope!==scope||!Number.isSafeInteger(value.last)||value.last<0)throw Error();last=value.last;}catch{return fail('artifact_invalid_cursor');}}
  const rows=this.db.prepare(`SELECT a.id AS seq,${artifactMetadataColumns(this.db)},${publishedProjection} FROM artifacts AS a JOIN artifact_versions AS v ON v.artifact_id=a.artifact_id
   WHERE a.work_id=? AND json_extract(a.origin,'$.role')='front' AND json_extract(a.origin,'$.project')=? AND (?='' OR a.producer_task_id=?) AND a.id<?
   AND v.revision=(SELECT MAX(v2.revision) FROM artifact_versions AS v2 WHERE v2.artifact_id=a.artifact_id)
   AND (?='' OR instr(lower(v.title),lower(?))>0 OR instr(lower(a.work_title),lower(?))>0) ORDER BY a.id DESC LIMIT ?`).all(work.id,context.origin.project,work.producerTaskId,work.producerTaskId,last,q,q,q,limit+1);
  return {artifacts:rows.slice(0,limit).map(receiptMetadata),nextCursor:rows.length>limit?Buffer.from(JSON.stringify({scope,last:Number(rows[limit-1].seq)})).toString('base64url'):null};
 }
 validatePublications(context:ExecutionRecord,items:readonly ArtifactPublication[]){
  for(const item of items){
   const row=this.row(item.artifact_id,item.revision),work=this.workForRow(row);this.allowed(context,work);
   if(work.taskRevision!==row.task_revision)return fail('artifact_work_missing_or_stale');
  }
 }
 publish(context:ExecutionRecord,items:readonly ArtifactPublication[]){
  this.validatePublications(context,items);
  for(const item of items){const now=Date.now();this.db.prepare('INSERT OR IGNORE INTO artifact_publications(artifact_id,revision,context_id,create_time,update_time) VALUES(?,?,?,?,?)').run(item.artifact_id,item.revision,context.id,now,now);}
 }
 freezeReading(value:unknown,project='bernard'):ReadingContext|undefined{
  const ref=readingReference(value);if(!ref)return;
  const artifact=readPublishedArtifact(this.db,ref.artifactId,ref.revision,project,{metadataOnly:true});if(!artifact)return fail('artifact_not_found');
  return {...ref,title:artifact.title,workId:artifact.workId};
 }
 materialize(context:ExecutionRecord,id:string,revision:number|undefined,root:string){
  if(context.origin.role!=='front')return fail('artifact_work_denied');
  const artifact=readPublishedArtifact(this.db,id,revision,context.origin.project);if(!artifact)return fail('artifact_not_found');
  const base=resolve(root);if(lstatSync(base).isSymbolicLink()||realpathSync(base)!==base)return fail('artifact_unsafe_directory');
  const directory=join(base,'main-artifacts');
  try{mkdirSync(directory,{mode:0o700});}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
  if(!lstatSync(directory).isDirectory()||lstatSync(directory).isSymbolicLink()||realpathSync(directory)!==directory)return fail('artifact_unsafe_directory');
  const {name,bytes}=artifactDownload(artifact),path=join(directory,name);
  try{
   const fd=openSync(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
   try{writeFileSync(fd,bytes);}finally{closeSync(fd);}
  }catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
  const info=lstatSync(path);
  if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1||info.size!==bytes.length||!readFileSync(path).equals(bytes))return fail('artifact_export_changed');
  return {artifact,attachment:{kind:'file',path,name}};
 }
}
