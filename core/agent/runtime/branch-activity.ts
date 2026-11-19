import {createHmac,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';

const LIMIT=24;
const TASK_ID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const WATCH=/^([0-9a-f-]{36})\.([1-9][0-9]{0,15})\.([A-Za-z0-9_-]{22})$/;
const TERMINAL=['completed','failed','cancelled'];
const REVIEW="kind='review' AND status='delivered' AND approved>0 AND json_valid(payload)";
const TASK="json_extract(payload,'$.notice.task_id')", REVISION="json_extract(payload,'$.notice.task_revision')";
const safeTitle=(title:string)=>Array.from(title.replace(/[\p{Cc}\p{Bidi_Control}]/gu,' ').trim()).slice(0,120).join('')||'未命名任务';

type Revision={id:string;revision:number};
type Scope={project:string;channel:string;session:string};
type Task=Revision&{title:string;status:string;pause_reason:string|null};

/** A live, route-scoped projection, not a history lookup. Only a row observed
 * running on this runtime/session can subsequently be checked for completion. */
export function createBranchActivity(db:DatabaseSync,executing:()=>Iterable<Revision>,waiting:(id:string,revision:number)=>boolean){
 const secret=randomBytes(32),epoch=randomUUID();
 db.exec(`CREATE INDEX IF NOT EXISTS main_turns_branch_activity ON main_turns(route,${TASK},${REVISION},approved DESC) WHERE ${REVIEW}`);
 const visible=db.prepare(`SELECT t.id,t.revision,t.title,t.status,t.pause_reason FROM tasks AS t JOIN task_origins AS o ON o.task_id=t.id
  WHERE t.id=? AND json_extract(o.origin,'$.role')='front' AND json_extract(o.origin,'$.project')=? AND json_extract(o.origin,'$.channel')=?`);
 // Catalog delivery and the exact structured notice binding are independent of
 // task visibility. Select only approved outward text, never the notice body.
 const review=db.prepare(`SELECT substr(json_extract(m.payload,'$.decision.message'),1,1201) AS text,c.ended AS at
  FROM main_turns AS m JOIN execution_contexts AS c ON c.id=m.id
  WHERE ${REVIEW} AND m.route=? AND ${TASK}=? AND ${REVISION}=?
    AND json_extract(m.payload,'$.notice.project')=? AND json_extract(m.payload,'$.notice.session_key')=?
    AND json_extract(m.payload,'$.notice.kind') IN ('progress','completed','failed','cancelled','interrupted','question')
    AND json_type(m.payload,'$.decision.send')='true' AND json_type(m.payload,'$.decision.message')='text'
    AND length(trim(json_extract(m.payload,'$.decision.message')))>0
    AND c.mode='review' AND c.run_status='completed' AND typeof(c.ended)='integer' AND c.ended BETWEEN 1 AND 8640000000000000
    AND json_extract(c.origin,'$.role')='front' AND json_extract(c.origin,'$.project')=? AND json_extract(c.origin,'$.channel')=?
  ORDER BY m.approved DESC,m.rowid DESC LIMIT 1`);
 const get=(id:string,scope:Scope)=>visible.get(id,scope.project,scope.channel) as Task|undefined;
 const sign=(id:string,rev:number,scope:Scope)=>createHmac('sha256',secret).update(JSON.stringify([scope.project,scope.channel,scope.session,id,rev])).digest().subarray(0,16).toString('base64url');
 const keyFor=(id:string,rev:number,scope:Scope)=>`${id}.${rev}.${sign(id,rev,scope)}`;
 function update(task:Task,scope:Scope,priorRevision:number){
  const find=(rev:number)=>review.get(scope.channel,task.id,rev,scope.project,scope.channel,scope.project,scope.channel);
  const result=find(task.revision)??(task.revision!==priorRevision?find(priorRevision):undefined);
  if(!result)return null;
  const text=Array.from(String(result.text));
  return {text:text.length>1200?text.slice(0,1200).join('')+'…':text.join(''),at:new Date(Number(result.at)).toISOString()};
 }
 return (scope:Scope,open:unknown,watch:unknown)=>{
  if(typeof open!=='boolean'||!Array.isArray(watch)||watch.length>LIMIT||!open&&watch.length||
   watch.some(key=>typeof key!=='string'||!WATCH.test(key)))throw Error('branch_activity_invalid_query');
  const watched=new Set<string>(watch);
  const running=new Map<string,Task>();
  for(const {id,revision} of executing()){
   if(!TASK_ID.test(id))continue;
   const task=get(id,scope);
   if(task?.status==='running'&&task.revision===revision&&!task.pause_reason&&!waiting(id,revision))running.set(id,task);
  }
  const count=running.size;
  if(!open)return {epoch,count,rows:[]};
  const rows=[...running.values()].slice(0,LIMIT).map(task=>({
   key:keyFor(task.id,task.revision,scope),title:safeTitle(task.title),status:task.status,
   update:null as ReturnType<typeof update>,
  }));
  for(const key of watched){
   const [,id,rev,signature]=WATCH.exec(key)!;
   const revision=Number(rev);
   if(!TASK_ID.test(id)||!Number.isSafeInteger(revision)||!timingSafeEqual(Buffer.from(signature),Buffer.from(sign(id,revision,scope))))continue;
   const task=running.get(id)??get(id,scope);
   if(!task)continue;
   // Cancelling is a canonical task action and increments the revision once.
   if(task.revision!==revision&&!(task.status==='cancelled'&&task.revision===revision+1))continue;
   if(task.status==='running'? !running.has(id):!TERMINAL.includes(task.status))continue;
   const existing=rows.find(row=>row.key===key),latest=update(task,scope,revision);
   if(existing)existing.update=latest;
   else rows.push({key,title:safeTitle(task.title),status:task.status,update:latest});
  }
  return {epoch,count,rows};
 };
}
