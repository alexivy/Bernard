import {registerPublicReplyFilter} from './public-reply-filter.mjs';
import {createHmac,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {hasBranchActivity,latestBranchActivity,latestRunningAt,listBranchActivity,sanitizeDisplayText,BRANCH_DETAIL_LIMIT,type BranchDisplayEvent} from './display-events.ts';
import {parseRuntimeSnapshot,type RuntimeSnapshot} from './runtime-profiles.ts';
import {reviewAudienceBatch,audienceKey} from './review-audience.ts';

/** Row ceiling, and the recent-terminal window agreed with product: 30 minutes and at most 10 rows. */
export const BRANCH_ROW_LIMIT=50;
export const RECENT_TERMINAL_LIMIT=10;
export const RECENT_TERMINAL_MS=30*60*1000;
const CANDIDATES=200,TERMINAL_CANDIDATES=100;
const TASK_ID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const KEY=/^([0-9a-f-]{36})\.([1-9][0-9]{0,15})\.([A-Za-z0-9_-]{22})$/;
const REVIEW="kind='review' AND status='delivered' AND approved>0 AND json_valid(payload)";
const TASK="json_extract(payload,'$.notice.task_id')", REVISION="json_extract(payload,'$.notice.task_revision')";
const safeTitle=(title:string)=>Array.from(title.replace(/[\p{Cc}\p{Bidi_Control}]/gu,' ').trim()).slice(0,120).join('')||'未命名任务';

export type DisplayState='queued'|'running'|'waiting_confirm'|'waiting_reply'|'paused_manual'|'paused_interrupted'|'completed'|'failed'|'cancelled';
export type DomainPhase='progress'|'ask'|'peer'|null;
type Scope={project:string;channel:string;session:string;subject?:string};
type Task={id:string;revision:number;title:string;status:string;pause_reason:string|null;updated:number};
type RuntimeProjection={executor:string;model:string;reasoning:string;reasoning_semantics:'frozen_configured'|'not_reported'};
type HumanTextEvent={category:'human_text';visibility:'current_user';event_id:string;order:number;revision:number;branch_id:string;display_text:string;created_at:string};
export type BranchActivityOptions={
 /** True while the controller is stopping this exact run; such a row is neither running nor terminal yet, so it is omitted. */
 stopping?:(id:string,revision:number)=>boolean;
 now?:()=>number;
};

const NON_TERMINAL=['queued','running','paused'];
const PRIORITY:Record<DisplayState,number>={waiting_confirm:0,waiting_reply:1,running:2,queued:3,paused_interrupted:4,paused_manual:5,completed:6,failed:6,cancelled:6};

function configuredReasoning(snapshot:RuntimeSnapshot):string|undefined{
 const value=snapshot.normalized_reasoning;
 if(!value||typeof value!=='object'||Array.isArray(value))return;
 const source=value as Record<string,unknown>;
 return typeof source.level==='string'?source.level:typeof source.effort==='string'?source.effort:typeof source.mode==='string'?source.mode:undefined;
}
/** `status` and `pause_reason` map to the public state. `running` + `waiting_reply` is the short window in which a
 * question report has written pause_reason before the executor pauses the task, so it already reads as waiting for the user. */
export function displayState(status:string,pauseReason:string|null|undefined,nativeWaiting:boolean):DisplayState|undefined{
 switch(status){
  case 'queued':return 'queued';
  case 'running':return pauseReason==='waiting_reply'?'waiting_reply':nativeWaiting?'waiting_confirm':'running';
  case 'paused':return pauseReason==='waiting_reply'?'waiting_reply':pauseReason==='manual'?'paused_manual':'paused_interrupted';
  case 'completed':case 'failed':case 'cancelled':return status;
 }
}

/** Server-side projection of the branch panel. `version` is a process-local counter that only orders responses
 * sharing one `epoch`; clients must never compare it across epochs. */
export function createBranchActivity(db:DatabaseSync,waiting:(id:string,revision:number)=>boolean,options:BranchActivityOptions={}){
 registerPublicReplyFilter(db);
 const secret=randomBytes(32),epoch=randomUUID(),now=options.now??Date.now;
 let version=0,lastFingerprint='';
 db.exec(`CREATE INDEX IF NOT EXISTS main_turns_branch_activity ON main_turns(route,${TASK},${REVISION},approved DESC) WHERE ${REVIEW}`);
 const table=(name:string)=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
 const collabs=()=>table('task_collaborations');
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
 let executorStmt:ReturnType<DatabaseSync['prepare']>|undefined,snapshotStmt:ReturnType<DatabaseSync['prepare']>|undefined,peerStmt:ReturnType<DatabaseSync['prepare']>|undefined;
 const sign=(id:string,rev:number,scope:Scope)=>createHmac('sha256',secret).update(JSON.stringify([scope.project,scope.channel,scope.session,id,rev])).digest().subarray(0,16).toString('base64url');
 const keyFor=(id:string,rev:number,scope:Scope)=>`${id}.${rev}.${sign(id,rev,scope)}`;
 function runtimeFor(id:string,revision:number):RuntimeProjection{
  if(!executorStmt&&table('task_executors'))executorStmt=db.prepare('SELECT executor FROM task_executors WHERE task_id=?');
  if(!snapshotStmt&&table('task_runtime_snapshots'))snapshotStmt=db.prepare('SELECT snapshot FROM task_runtime_snapshots WHERE task_id=? AND revision=?');
  const execRow=executorStmt?.get(id);
  const executor=typeof execRow?.executor==='string'&&execRow.executor?execRow.executor:'unknown';
  const snapRow=snapshotStmt?.get(id,revision);
  if(!snapRow?.snapshot)return {executor,model:'not reported',reasoning:'not reported',reasoning_semantics:'not_reported'};
  try{
   const snapshot=parseRuntimeSnapshot(JSON.parse(String(snapRow.snapshot))),reasoning=configuredReasoning(snapshot);
   return {executor,model:snapshot.resolved_model||'not reported',reasoning:reasoning||'not reported',reasoning_semantics:reasoning?'frozen_configured':'not_reported'};
  }catch{return {executor,model:'not reported',reasoning:'not reported',reasoning_semantics:'not_reported'};}
 }
 // A cancel is recorded against the revision it stopped, then the task moves to the next revision (which never runs),
 // so the stopped revision is the primary evidence and the cancelled revision itself only a fallback.
 const evidenceRevisions=(task:Task)=>task.status==='cancelled'&&task.revision>1?[task.revision-1,task.revision]:[task.revision];
 function latestHuman(id:string,revision:number,scope:Scope):HumanTextEvent|null{
  const result=human.get(scope.channel,id,revision,scope.project,scope.channel,scope.subject??null,scope.project,scope.channel) as any;
  if(!result)return null;
  let displayText:string;
  try{displayText=sanitizeDisplayText(String(result.text));}catch{return null;}
  return {category:'human_text',visibility:'current_user',event_id:'human:'+String(result.id),order:Number(result.ledger_order),revision:Number(result.revision),branch_id:id,
   display_text:displayText,created_at:new Date(Number(result.at)).toISOString()};
 }
 function latest(task:Task,scope:Scope){
  let activity:BranchDisplayEvent|null=null,text:HumanTextEvent|null=null;
  for(const revision of evidenceRevisions(task)){
   activity??=latestBranchActivity(db,task.id,revision)??null;
   text??=latestHuman(task.id,revision,scope);
  }
  return {activity,human_text:text};
 }
 function startedAt(task:Task,state:DisplayState):string|null{
  if(state==='queued')return null;
  const event=evidenceRevisions(task).map(revision=>latestRunningAt(db,task.id,revision)).find(Boolean);
  if(event)return event;
  // Only a non-terminal row may fall back to `updated`; `created` is never used because it predates queueing and resumes.
  return NON_TERMINAL.includes(task.status)&&Number.isFinite(task.updated)&&task.updated>0?new Date(task.updated).toISOString():null;
 }
 function domainPhase(task:Task,state:DisplayState,runtime:RuntimeProjection):DomainPhase{
  if(!runtime.executor.startsWith('bernard:')||['completed','failed','cancelled','queued','paused_manual','paused_interrupted'].includes(state))return null;
  if(state==='waiting_reply')return 'ask';
  if(collabs()){
   peerStmt??=db.prepare(`SELECT 1 FROM task_collaborations c JOIN tasks ch ON ch.id=c.task_id
    WHERE c.requester_task_id=? AND c.requester_revision=? AND ch.status IN ('queued','running','paused') LIMIT 1`);
   if(peerStmt.get(task.id,task.revision))return 'peer';
  }
  return latestBranchActivity(db,task.id,task.revision)?.action==='progress'?'progress':null;
 }
 /** Eligible, subject-verified tasks in display order, plus counts over the whole eligible non-terminal set. */
 function select(scope:Scope){
  const filter=`json_extract(o.origin,'$.role')='front' AND json_extract(o.origin,'$.project')=? AND json_extract(o.origin,'$.channel')=?`+(collabs()?' AND NOT EXISTS(SELECT 1 FROM task_collaborations x WHERE x.task_id=t.id)':'');
  const columns='t.id,t.revision,t.title,t.status,t.pause_reason,t.updated';
  const active=db.prepare(`SELECT ${columns} FROM tasks t JOIN task_origins o ON o.task_id=t.id WHERE t.status IN ('queued','running','paused') AND ${filter} ORDER BY t.updated DESC LIMIT ${CANDIDATES}`).all(scope.project,scope.channel) as unknown as Task[];
  const recent=db.prepare(`SELECT ${columns} FROM tasks t JOIN task_origins o ON o.task_id=t.id WHERE t.status IN ('completed','failed','cancelled') AND t.updated>=? AND ${filter} ORDER BY t.updated DESC LIMIT ${TERMINAL_CANDIDATES}`)
   .all(now()-RECENT_TERMINAL_MS,scope.project,scope.channel) as unknown as Task[];
  const audience=scope.subject?reviewAudienceBatch(db,scope.project,scope.channel,[...active,...recent]):new Map<string,string|undefined>();
  const owned=(task:Task)=>!!scope.subject&&audience.get(audienceKey(task.id,task.revision))===scope.subject;
  const entries:{task:Task;state:DisplayState}[]=[];
  for(const task of active){
   if(!owned(task)||options.stopping?.(task.id,task.revision))continue;
   const state=displayState(task.status,task.pause_reason,task.status==='running'&&task.pause_reason!=='waiting_reply'&&waiting(task.id,task.revision));
   if(state)entries.push({task,state});
  }
  const counts={running:0,attention:0,queued:0};
  for(const {state} of entries){
   if(state==='running')counts.running++;
   else if(state==='queued')counts.queued++;
   else if(state==='waiting_confirm'||state==='waiting_reply'||state==='paused_interrupted')counts.attention++;
  }
  entries.sort((a,b)=>PRIORITY[a.state]-PRIORITY[b.state]||b.task.updated-a.task.updated);
  let terminal=0;
  for(const task of recent){
   if(terminal>=RECENT_TERMINAL_LIMIT)break;
   if(!owned(task))continue;
   const state=displayState(task.status,task.pause_reason,false);
   if(state){entries.push({task,state});terminal++;}
  }
  return {entries,counts};
 }
 function row(task:Task,state:DisplayState,scope:Scope){
  const runtime=runtimeFor(task.id,task.revision),terminal=['completed','failed','cancelled'].includes(state);
  return {key:keyFor(task.id,task.revision,scope),title:safeTitle(task.title),display_state:state,
   // Retained for clients that predate display_state: the raw scheduler status.
   status:task.status,started_at:startedAt(task,state),ended_at:terminal&&Number.isFinite(task.updated)&&task.updated>0?new Date(task.updated).toISOString():null,
   runtime,latest:latest(task,scope),domain_phase:domainPhase(task,state,runtime)};
 }
 function detail(scope:Scope,key:unknown,limit:unknown){
  const fail=()=>Error('branch_activity_unavailable');
  const match=typeof key==='string'?KEY.exec(key):null;
  if(!match||!TASK_ID.test(match[1]))throw fail();
  const id=match[1],revision=Number(match[2]);
  if(!Number.isSafeInteger(revision)||!timingSafeEqual(Buffer.from(match[3]),Buffer.from(sign(id,revision,scope))))throw fail();
  const found=select(scope).entries.find(entry=>entry.task.id===id&&entry.task.revision===revision);
  if(!found)throw fail();
  const n=limit===undefined?BRANCH_DETAIL_LIMIT:Number(limit);
  if(!Number.isSafeInteger(n)||n<1)throw fail();
  const source=evidenceRevisions(found.task).find(rev=>hasBranchActivity(db,id,rev))??found.task.revision;
  return {epoch,key,events:listBranchActivity(db,id,source,n).map(event=>({event_id:event.event_id,order:event.order,display_text:event.display_text,created_at:event.created_at,action:event.action}))};
 }
 return (scope:Scope,open:unknown,watch:unknown,query?:{detail?:unknown;limit?:unknown}):any=>{
  // `watch` is accepted for one release of backward compatibility and ignored: terminal rows come from the server window.
  if(typeof open!=='boolean'||!Array.isArray(watch)||watch.length>24||!open&&watch.length||watch.some(item=>typeof item!=='string'||!KEY.test(item)))throw Error('branch_activity_invalid_query');
  if(query?.detail!==undefined){
   if(!open)throw Error('branch_activity_invalid_query');
   return detail(scope,query.detail,query.limit);
  }
  const {entries,counts}=select(scope);
  const rows=open?entries.slice(0,BRANCH_ROW_LIMIT).map(({task,state})=>row(task,state,scope)):[];
  const fingerprint=JSON.stringify([counts,rows]);
  if(fingerprint!==lastFingerprint){lastFingerprint=fingerprint;version++;}
  return {epoch,version,count:counts.running,counts,rows};
 };
}
