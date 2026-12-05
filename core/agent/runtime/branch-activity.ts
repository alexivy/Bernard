import {registerPublicReplyFilter} from './public-reply-filter.mjs';
import {createHmac,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {latestBranchActivity,sanitizeDisplayText,type BranchDisplayEvent} from './display-events.ts';
import {parseRuntimeSnapshot,type RuntimeSnapshot} from './runtime-profiles.ts';

const LIMIT=24;
const TASK_ID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const WATCH=/^([0-9a-f-]{36})\.([1-9][0-9]{0,15})\.([A-Za-z0-9_-]{22})$/;
const TERMINAL=['completed','failed','cancelled'];
const REVIEW="kind='review' AND status='delivered' AND approved>0 AND json_valid(payload)";
const TASK="json_extract(payload,'$.notice.task_id')", REVISION="json_extract(payload,'$.notice.task_revision')";
const safeTitle=(title:string)=>Array.from(title.replace(/[\p{Cc}\p{Bidi_Control}]/gu,' ').trim()).slice(0,120).join('')||'未命名任务';

type Revision={id:string;revision:number};
type Scope={project:string;channel:string;session:string;subject?:string};
type Task=Revision&{title:string;status:string;pause_reason:string|null};
type RuntimeProjection={executor:string;model:string;reasoning:string;reasoning_semantics:'frozen_configured'|'not_reported'};
type HumanTextEvent={category:'human_text';visibility:'current_user';event_id:string;order:number;revision:number;branch_id:string;display_text:string;created_at:string};

function configuredReasoning(snapshot:RuntimeSnapshot):string|undefined{
 const value=snapshot.normalized_reasoning;
 if(!value||typeof value!=='object'||Array.isArray(value))return;
 const source=value as Record<string,unknown>;
 return typeof source.level==='string'?source.level:typeof source.effort==='string'?source.effort:typeof source.mode==='string'?source.mode:undefined;
}

/** A live, route-scoped projection, not a history lookup. Only a row observed
 * running on this runtime/session can subsequently be checked for completion. */
export function createBranchActivity(db:DatabaseSync,executing:()=>Iterable<Revision>,waiting:(id:string,revision:number)=>boolean){
 registerPublicReplyFilter(db);
 const secret=randomBytes(32),epoch=randomUUID();
 db.exec(`CREATE INDEX IF NOT EXISTS main_turns_branch_activity ON main_turns(route,${TASK},${REVISION},approved DESC) WHERE ${REVIEW}`);
 const visible=db.prepare(`SELECT t.id,t.revision,t.title,t.status,t.pause_reason FROM tasks AS t JOIN task_origins AS o ON o.task_id=t.id
  WHERE t.id=? AND json_extract(o.origin,'$.role')='front' AND json_extract(o.origin,'$.project')=? AND json_extract(o.origin,'$.channel')=?`);
 const human=db.prepare(`SELECT m.id,m.rowid AS ledger_order,${REVISION} AS revision,substr(json_extract(m.payload,'$.decision.message'),1,1200) AS text,c.ended AS at
  FROM main_turns AS m JOIN execution_contexts AS c ON c.id=m.id
  WHERE ${REVIEW} AND m.route=? AND ${TASK}=? AND ${REVISION}=?
    AND json_extract(m.payload,'$.notice.project')=? AND json_extract(m.payload,'$.notice.session_key')=?
    AND json_extract(m.payload,'$.notice.kind') IN ('progress','completed','failed','cancelled','interrupted','question')
    AND json_type(m.payload,'$.decision.send')='true' AND json_type(m.payload,'$.decision.message')='text'
    AND length(trim(json_extract(m.payload,'$.decision.message')))>0
    AND (json_extract(m.payload,'$.webActivitySubject') IS NULL OR json_extract(m.payload,'$.webActivitySubject')=?)
    AND NOT bernard_withheld_reply(m.kind,json_extract(m.payload,'$.decision.message'),json_extract(m.payload,'$.publicReplyVersion'))
    AND c.mode='review' AND c.run_status='completed' AND typeof(c.ended)='integer' AND c.ended BETWEEN 1 AND 8640000000000000
    AND json_extract(c.origin,'$.role')='front' AND json_extract(c.origin,'$.project')=? AND json_extract(c.origin,'$.channel')=?
  ORDER BY m.approved DESC,m.rowid DESC LIMIT 1`);
 let executorStmt:ReturnType<DatabaseSync['prepare']>|undefined;
 let snapshotStmt:ReturnType<DatabaseSync['prepare']>|undefined;
 const get=(id:string,scope:Scope)=>visible.get(id,scope.project,scope.channel) as Task|undefined;
 const sign=(id:string,rev:number,scope:Scope)=>createHmac('sha256',secret).update(JSON.stringify([scope.project,scope.channel,scope.session,id,rev])).digest().subarray(0,16).toString('base64url');
 const keyFor=(id:string,rev:number,scope:Scope)=>`${id}.${rev}.${sign(id,rev,scope)}`;
 function runtimeFor(id:string,revision:number):RuntimeProjection{
  if(!executorStmt&&db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_executors'").get()){
   executorStmt=db.prepare('SELECT executor FROM task_executors WHERE task_id=?');
  }
  if(!snapshotStmt&&db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_runtime_snapshots'").get()){
   snapshotStmt=db.prepare('SELECT snapshot FROM task_runtime_snapshots WHERE task_id=? AND revision=?');
  }
  const execRow=executorStmt?.get(id);
  const executor=typeof execRow?.executor==='string'&&execRow.executor?execRow.executor:'unknown';
  const snapRow=snapshotStmt?.get(id,revision);
  if(!snapRow?.snapshot)return {executor,model:'not reported',reasoning:'not reported',reasoning_semantics:'not_reported'};
  try{
   const snapshot=parseRuntimeSnapshot(JSON.parse(String(snapRow.snapshot))),reasoning=configuredReasoning(snapshot);
   return {executor,model:snapshot.resolved_model||'not reported',reasoning:reasoning||'not reported',reasoning_semantics:reasoning?'frozen_configured':'not_reported'};
  }catch{return {executor,model:'not reported',reasoning:'not reported',reasoning_semantics:'not_reported'};}
 }
 function latestHuman(id:string,revision:number,scope:Scope):HumanTextEvent|null{
  const result=human.get(scope.channel,id,revision,scope.project,scope.channel,scope.subject??null,scope.project,scope.channel) as any;
  if(!result)return null;
  let displayText:string;
  try{displayText=sanitizeDisplayText(String(result.text));}catch{return null;}
  return {category:'human_text',visibility:'current_user',event_id:'human:'+String(result.id),order:Number(result.ledger_order),revision:Number(result.revision),branch_id:id,
   display_text:displayText,created_at:new Date(Number(result.at)).toISOString()};
 }
 function row(task:Task,scope:Scope,revision=task.revision){
  const activity:BranchDisplayEvent|null=latestBranchActivity(db,task.id,revision)??null;
  return {key:keyFor(task.id,revision,scope),title:safeTitle(task.title),status:task.status,runtime:runtimeFor(task.id,revision),latest:{activity,human_text:latestHuman(task.id,revision,scope)}};
 }
 return (scope:Scope,open:unknown,watch:unknown)=>{
  if(typeof open!=='boolean'||!Array.isArray(watch)||watch.length>LIMIT||!open&&watch.length||
   watch.some(key=>typeof key!=='string'||!WATCH.test(key)))throw Error('branch_activity_invalid_query');
  const running=new Map<string,Task>();
  for(const {id,revision} of executing()){
   if(!TASK_ID.test(id))continue;
   const task=get(id,scope);
   if(task?.status==='running'&&task.revision===revision&&!task.pause_reason&&!waiting(id,revision))running.set(id,task);
  }
  const count=running.size;
  if(!open)return {epoch,count,rows:[]};
  const rows=[...running.values()].slice(0,LIMIT).map(task=>row(task,scope));
  for(const key of new Set<string>(watch)){
   const [,id,rev,signature]=WATCH.exec(key)!;const revision=Number(rev);
   if(!TASK_ID.test(id)||!Number.isSafeInteger(revision)||!timingSafeEqual(Buffer.from(signature),Buffer.from(sign(id,revision,scope))))continue;
   const task=running.get(id)??get(id,scope);if(!task)continue;
   if(task.revision!==revision&&!(task.status==='cancelled'&&task.revision===revision+1))continue;
   if(task.status==='running'? !running.has(id):!TERMINAL.includes(task.status))continue;
   if(!rows.some(item=>item.key===key))rows.push(row(task,scope,revision));
  }
  return {epoch,count,rows};
 };
}
