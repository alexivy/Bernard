import type {DatabaseSync} from 'node:sqlite';
import type {Job} from '../src/store.ts';
import {canonical,transaction} from './team-messages.ts';
import {createWebInputStore,WEB_INPUT_BATCH,WEB_INPUT_LIMITS,WEB_INPUT_SHA,webInputText,type WebInputPart} from './webchat-attachments.mjs';

export type WebHandoffRef={request_id:string;index:number};
export type WebHandoffDestination={provider:string;model:string;baseUrl:string;localOnly:true;imageInput:boolean};
type DestinationRole='branch';
type Destinations=Partial<Record<DestinationRole,WebHandoffDestination>>;
type MainRead={reader:'main';question:string;coverage:'image'|{offset:0;max_bytes:number}};
type FrozenPart={ref:WebHandoffRef;part:WebInputPart;fingerprint:string;subject:string;expires:number;project:string;destinations?:Destinations;main_read?:MainRead};
export type WebHandoffMaterial={part:WebInputPart;bytes:Buffer}|{part:WebInputPart;excerpt:string;offset:number;next_offset:number|null};
const WEB_ROUTE='webchat:bernard';
const MAX_AGE=24*60*60*1000;
const REQUEST_ID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const decode=(value:unknown)=>JSON.parse(String(value));
const key=({request_id,index}:WebHandoffRef)=>`${request_id}:${index}`;
const deny=():never=>{throw Error('web_handoff_denied');};

export function webHandoffExcerpt(bytes:Buffer,offset=0,limit=WEB_INPUT_LIMITS.excerpt){
 if(!Number.isSafeInteger(offset)||offset<0||offset>=bytes.length||(bytes[offset]&0xc0)===0x80)return deny();
 if(!Number.isSafeInteger(limit)||limit<4||limit>WEB_INPUT_LIMITS.excerpt)return deny();
 let end=Math.min(offset+limit,bytes.length);
 while(end<bytes.length&&(bytes[end]&0xc0)===0x80)end--;
 return {excerpt:webInputText(bytes.subarray(offset,end)),offset,next_offset:end<bytes.length?end:null};
}

export function webHandoffRefs(input:unknown):WebHandoffRef[]{
 if(!Array.isArray(input)||!input.length||input.length>WEB_INPUT_LIMITS.count)return deny();
 const refs=input.map(value=>{
  if(!value||Array.isArray(value)||typeof value!=='object'||Object.keys(value).length!==2||
   typeof value.request_id!=='string'||!REQUEST_ID.test(value.request_id)||!Number.isInteger(value.index)||
   value.index<0||value.index>=WEB_INPUT_LIMITS.count)return deny();
  return {request_id:value.request_id,index:value.index};
 });
 if(new Set(refs.map(key)).size!==refs.length)return deny();
 return refs;
}

export class WebchatHandoffs {
 private readonly db:DatabaseSync;
 private readonly subject:()=>string|undefined;
 private readonly now:()=>number;
 private readonly inputs:ReturnType<typeof createWebInputStore>;
 private readonly destinations?:()=>Destinations;
 constructor(db:DatabaseSync,root:string,subject:()=>string|undefined,now=Date.now,destinations?:()=>Destinations){
  this.db=db;this.subject=subject;this.now=now;this.inputs=createWebInputStore(root);this.destinations=destinations;
  db.exec(`CREATE TABLE IF NOT EXISTS web_handoff_messages(message_id TEXT PRIMARY KEY,parts TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS web_handoff_operations(receipt TEXT NOT NULL,seq INTEGER NOT NULL,mail_id TEXT NOT NULL,parts TEXT NOT NULL,PRIMARY KEY(receipt,seq));
   CREATE TABLE IF NOT EXISTS web_handoff_consumed(task_id TEXT NOT NULL,revision INTEGER NOT NULL,PRIMARY KEY(task_id,revision));`);
 }
 private currentSubject(){
  const subject=this.subject();return subject&&WEB_INPUT_SHA.test(subject)?subject:deny();
 }
 private source(ref:WebHandoffRef,subject:string){
  const row=this.db.prepare("SELECT id,route,status,payload,created FROM main_turns WHERE id=? AND kind='web_attachment'").get(ref.request_id);
  if(!row||row.route!==WEB_ROUTE||row.status==='cancelled'||
   !Number.isSafeInteger(row.created)||Number(row.created)>this.now()||Number(row.created)+MAX_AGE<=this.now())return deny();
  const payload=decode(row.payload),part=payload.webParts?.[ref.index];
  if(payload.type!=='attachment_prompt'||payload.webSubject!==subject||!WEB_INPUT_SHA.test(payload.webFingerprint)||!WEB_INPUT_BATCH.test(payload.webBatch)||
   !part||!WEB_INPUT_SHA.test(part.sha)||!Number.isSafeInteger(part.size)||part.size<1||part.size>WEB_INPUT_LIMITS.document)return deny();
  return {row,payload,part:part as WebInputPart};
 }
 private mainRead(source:ReturnType<WebchatHandoffs['source']>,request:unknown):MainRead|undefined{
  const {row,payload,part}=source,question=payload.message;
  if(row.status!=='delivered'||payload.webHandoff||payload.webParts.length!==1||payload.decision?.send!==true||
   typeof question!=='string'||!question.trim()||Buffer.byteLength(question)>512||typeof request!=='string'||!request.split('\n').some(line=>line.trim()===question))return;
  return {reader:'main',question,coverage:part.mime.startsWith('image/')?'image':{offset:0,max_bytes:Math.min(part.size,WEB_INPUT_LIMITS.excerpt)}};
 }
 candidates(currentTurn:string,requested:unknown,currentParts:WebInputPart[]=[],request?:string){
  const subject=this.currentSubject();
  return webHandoffRefs(requested).map(ref=>{
   const source=ref.request_id===currentTurn?undefined:this.source(ref,subject);
   const part=source?.part??currentParts[ref.index]??deny(),read=source&&this.mainRead(source,request);
   return {...ref,name:part.name,mime:part.mime,size:part.size,version:part.sha,...(read?{main_read:read}:{})};
  });
 }
 hasMessage(messageId:string){
  return !!this.db.prepare('SELECT 1 FROM web_handoff_messages WHERE message_id=?').get(messageId);
 }
 hasTask(taskId:string){
  return !!this.db.prepare('SELECT 1 FROM web_handoff_operations g JOIN branch_admission_ops o ON o.batch_receipt=g.receipt AND o.seq=g.seq WHERE o.task_id=?').get(taskId);
 }
 private freeze(currentTurn:string,requested:unknown):FrozenPart[]{
  const turn=this.db.prepare("SELECT t.id,t.route,t.status,t.payload,c.origin,c.mode,c.prompt_status FROM main_turns t JOIN execution_contexts c ON c.id=t.id WHERE t.id=?").get(currentTurn);
  if(!turn||turn.route!==WEB_ROUTE||turn.status!=='running'||turn.mode!=='user'||turn.prompt_status!=='ready')return deny();
  const origin=decode(turn.origin);
  if(origin.channel!==WEB_ROUTE||origin.role!=='front'||!origin.project)return deny();
  const request=decode(turn.payload),subject=this.currentSubject(),refs=webHandoffRefs(requested),selected=webHandoffRefs(request.webHandoff),allowed=new Set(selected.map(key));
  if(refs.some(ref=>!allowed.has(key(ref))))return deny();
  const destinations=this.destinations?.();
  if(this.destinations&&!destinations?.branch)throw Error('web_handoff_branch_destination_denied');
  const parts=refs.map(ref=>{
   const source=this.source(ref,subject),{row,payload,part}=source,read=this.mainRead(source,request.message);
   return {ref,part,fingerprint:payload.webFingerprint,subject,expires:Number(row.created)+MAX_AGE,project:origin.project,...(destinations?{destinations}:{}),...(read?{main_read:read}:{})};
  });
  if(parts.reduce((size,{part})=>size+part.size,0)>WEB_INPUT_LIMITS.total)return deny();
  return parts;
 }
 approve(messageId:string,turnId:string,requested:unknown){
  const parts=canonical(this.freeze(turnId,requested));
  const result=this.db.prepare('INSERT OR IGNORE INTO web_handoff_messages VALUES (?,?)').run(messageId,parts);
  if(!result.changes&&this.db.prepare('SELECT parts FROM web_handoff_messages WHERE message_id=?').get(messageId)?.parts!==parts)return deny();
 }
 bindMessageOperation(messageId:string,receipt:string,seq:number){
  const approved=this.db.prepare('SELECT parts FROM web_handoff_messages WHERE message_id=?').get(messageId);
  if(!approved)return;
  const op=this.db.prepare('SELECT action FROM branch_admission_ops WHERE batch_receipt=? AND seq=?').get(receipt,seq);
  const action=op&&decode(op.action);
  const exec=typeof action?.executor==='string'?action.executor:'';
  if(action?.op!=='start'||(exec!=='codex-cli'&&!exec.startsWith('bernard:')))return deny();
  const parts=String(approved.parts);
  const inserted=this.db.prepare('INSERT OR IGNORE INTO web_handoff_operations VALUES (?,?,?,?)').run(receipt,seq,messageId,parts);
  if(!inserted.changes&&this.db.prepare('SELECT parts FROM web_handoff_operations WHERE receipt=? AND seq=?').get(receipt,seq)?.parts!==parts)return deny();
 }
 private liveParts(parts:FrozenPart[]){
  const subject=this.currentSubject();
  return parts.map(frozen=>{
   const {payload,part}=this.source(frozen.ref,subject);
   if(frozen.subject!==subject||frozen.expires<=this.now()||frozen.fingerprint!==payload.webFingerprint||canonical(part)!==canonical(frozen.part))return deny();
   return {frozen,payload};
  });
 }
 private destination(parts:FrozenPart[],role:DestinationRole){
  if(!this.destinations)return;
  const approved=parts[0]?.destinations?.[role],current=this.destinations()[role];
  if(!approved||!current||canonical(approved)!==canonical(current)||parts.some(part=>canonical(part.destinations?.[role]??null)!==canonical(approved)))throw Error('web_handoff_'+role+'_destination_denied');
  if(!approved.imageInput&&parts.some(({part})=>part.mime.startsWith('image/')))throw Error('web_handoff_gateway_vision_unconfirmed');
  return approved;
 }
 private branchParts(job:Pick<Job,'id'|'revision'>,allowAnyExecutor=false){
  const row=this.db.prepare(`SELECT g.parts FROM web_handoff_operations g
   JOIN branch_admission_ops o ON o.batch_receipt=g.receipt AND o.seq=g.seq AND o.status='admitted'
   WHERE o.task_id=? AND json_extract(o.result,'$[0].revision')=?`).get(job.id,job.revision);
  if(!row)return;
  const task=this.db.prepare('SELECT revision,status FROM tasks WHERE id=?').get(job.id);
  const executor=this.db.prepare('SELECT executor FROM task_executors WHERE task_id=?').get(job.id);
  const taskOrigin=this.db.prepare('SELECT origin FROM task_origins WHERE task_id=?').get(job.id);
  const origin=taskOrigin&&decode(taskOrigin.origin),parts=decode(row.parts) as FrozenPart[];
  const execId=String(executor?.executor||'');
  if(task?.revision!==job.revision||task?.status!=='running'||(!allowAnyExecutor&&execId!=='codex-cli')||
   origin?.role!=='front'||origin?.channel!==WEB_ROUTE||parts.some(part=>part.project!==origin.project))return deny();
  this.liveParts(parts);
  return parts;
 }
 branchPermit(job:Pick<Job,'id'|'revision'>){
  const parts=this.branchParts(job);
  if(!parts){if(this.hasTask(job.id))throw Error('web_handoff_new_authorization_required');return;}
  return {destination:this.destination(parts,'branch'),image:parts.some(({part})=>part.mime.startsWith('image/')),
   authorize:()=>{const current=this.branchParts(job)??deny();this.destination(current,'branch');}};
 }
 takeBranch(job:Pick<Job,'id'|'revision'>):WebHandoffMaterial[]|undefined{
  return transaction(this.db,()=>{
   const parts=this.branchParts(job);
   if(!parts)return;
   this.destination(parts,'branch');
   const inserted=this.db.prepare('INSERT OR IGNORE INTO web_handoff_consumed VALUES (?,?)').run(job.id,job.revision);
   if(!inserted.changes)return deny();
   return this.liveParts(parts).map(({frozen,payload})=>{
    const {bytes,part}=this.inputs.read(payload.webBatch,payload.webParts,frozen.ref.index);
    return part.mime.startsWith('image/')?{part,bytes}:{part,...webHandoffExcerpt(bytes,0,Math.floor(WEB_INPUT_LIMITS.excerpt/parts.length))};
   });
  });
 }
 materialsForInstance(job:Pick<Job,'id'|'revision'>):{id:string;name:string;mime:string;size:number;sha256:string;expires_at:number;main_read_hint?:MainRead;bytes:()=>Buffer}[]{
  const parts=this.branchParts(job,true);
  if(!parts)return [];
  return this.liveParts(parts).map(({frozen,payload})=>({
   id:`wh:${frozen.ref.request_id}:${frozen.ref.index}`,
   name:frozen.part.name,
   mime:frozen.part.mime,
   size:frozen.part.size,
   sha256:frozen.part.sha,
   expires_at:frozen.expires,
   ...(frozen.main_read?{main_read_hint:frozen.main_read}:{}),
   bytes:()=>this.inputs.read(payload.webBatch,payload.webParts,frozen.ref.index).bytes,
  }));
 }
}
