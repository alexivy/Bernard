import {createHash,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import type {TaskStore,Job} from '../src/store.ts';
import type {MainNotice} from './main-ingress.ts';
import type {MessageContext} from './branch-reports.ts';

export type NativeInteractionResponse={decision:string;text?:string;payload?:unknown};
export type NativeInteractionRequest={executor:string;sessionRef:string;kind:'approval'|'input'|'plan';nativeRequestId?:string;
 summary:string;choices:{id:string;label:string}[];payload?:unknown;signal:AbortSignal;
 /** Adapter-verified lineage snapshot; never copied from native request payload. */
 messageContext?:MessageContext};
type Origin={role:string;project:string;channel:string};
type Pending={taskId:string;revision:number;resolve:(response:NativeInteractionResponse)=>void;reject:(error:Error)=>void;cleanup:()=>void};
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const parse=(value:unknown)=>JSON.parse(String(value));
const error=(reason:string)=>Object.assign(Error('native_interaction_'+reason),{code:'NATIVE_INTERACTION_CANCELLED'});

/** Native callbacks stay alive. Only the authenticated front ingress supplies answers. */
export class NativeInteractions {
 private pending=new Map<string,Pending>();
 private resolver?:(job:Job)=>MessageContext|undefined;
 private notify?:(notice:MainNotice)=>unknown;
 private normalize?:(origin:Origin)=>Origin|undefined;
 private closed=false;
 readonly directory:string;
 readonly store:TaskStore;
 constructor(store:TaskStore,state=join(store.projectCwd,'.bernard','agent')){
  this.store=store;
  this.directory=join(state,'native-interactions');
  store.db.exec(`CREATE TABLE IF NOT EXISTS native_interactions(
   id TEXT PRIMARY KEY,task_id TEXT NOT NULL,revision INTEGER NOT NULL,executor TEXT NOT NULL,session_ref TEXT NOT NULL,
   native_request_id TEXT,kind TEXT NOT NULL,origin TEXT NOT NULL,choices TEXT NOT NULL,code_hash TEXT NOT NULL,
   details_path TEXT NOT NULL,status TEXT NOT NULL,created INTEGER NOT NULL,updated INTEGER NOT NULL,response TEXT,error TEXT);
   UPDATE native_interactions SET status='invalidated',error='broker_restarted',updated=${Date.now()} WHERE status='pending';`);
 }
 setContextResolver(resolve:(job:Job)=>MessageContext|undefined){this.resolver=resolve;}
 setNotifier(notify:(notice:MainNotice)=>unknown,normalize:(origin:Origin)=>Origin|undefined){this.notify=notify;this.normalize=normalize;}
 private current(row:any){
  const job=this.store.get(String(row.task_id));
  const bound=this.store.db.prepare('SELECT executor FROM task_executors WHERE task_id=?').get(row.task_id);
  return !!job&&job.status==='running'&&job.revision===row.revision&&job.session_file===row.session_ref&&bound?.executor===row.executor;
 }
 private invalidate(id:string,reason:string){
  this.store.db.prepare("UPDATE native_interactions SET status='invalidated',error=?,updated=? WHERE id=? AND status='pending'").run(reason,Date.now(),id);
  const pending=this.pending.get(id);if(!pending)return;
  this.pending.delete(id);pending.cleanup();pending.reject(error(reason));
 }
 isWaiting(taskId:string,revision:number){
  for(const [id,entry] of this.pending)if(entry.taskId===taskId&&entry.revision===revision&&this.isPending(id))return true;
  return false;
 }
 isPending(id:string){
  if(this.closed||!this.pending.has(id))return false;
  const row=this.store.db.prepare('SELECT * FROM native_interactions WHERE id=?').get(id);
  return row?.status==='pending'&&this.current(row);
 }
 sweep(){for(const id of this.pending.keys()){const row=this.store.db.prepare('SELECT * FROM native_interactions WHERE id=?').get(id);if(!row||!this.current(row))this.invalidate(id,'task_changed');}}
 async request(job:Job,request:NativeInteractionRequest):Promise<NativeInteractionResponse>{
  if(this.closed||!this.notify||!this.normalize)throw error('host_unavailable');
  if(!request||!['approval','input','plan'].includes(request.kind)||typeof request.executor!=='string'||!request.executor||
   typeof request.sessionRef!=='string'||!request.sessionRef||typeof request.summary!=='string'||!request.summary.trim()||request.summary.length>128000||
   !Array.isArray(request.choices)||!request.choices.length||request.choices.length>64||
   request.choices.some(choice=>!choice||!/^[a-zA-Z0-9_-]{1,64}$/.test(choice.id)||typeof choice.label!=='string'||!choice.label.trim()||choice.label.length>1000)||
   new Set(request.choices.map(choice=>choice.id)).size!==request.choices.length||!request.signal||typeof request.signal.addEventListener!=='function')throw error('invalid_request');
  request.signal.throwIfAborted();
  const row={task_id:job.id,revision:job.revision,executor:request.executor,session_ref:request.sessionRef};
  if(!this.current(row))throw error('task_changed');
  const context=request.messageContext!==undefined?request.messageContext:this.resolver?.(job);
  const source=context?.origin===undefined?this.store.db.prepare('SELECT origin FROM task_origins WHERE task_id=?').get(job.id):undefined;
  const raw=context?.origin??(source?parse(source.origin):undefined);
  const origin=raw&&this.normalize(raw);
  if(!origin||origin.role!=='front'||!origin.project||!origin.channel||origin.channel==='internal:main'||origin.channel.startsWith('a2a:'))throw error('front_route_required');
  const id=randomUUID(),code=randomBytes(16).toString('hex'),created=Date.now();
  const details=JSON.stringify({id,task_id:job.id,revision:job.revision,executor:request.executor,session_ref:request.sessionRef,
   native_request_id:request.nativeRequestId,kind:request.kind,summary:request.summary,choices:request.choices,payload:request.payload},null,2);
  if(details.length>1024*1024)throw error('details_too_large');
  mkdirSync(this.directory,{recursive:true,mode:0o700});
  const filename=join(this.directory,id+'.json');writeFileSync(filename,details,{mode:0o600,flag:'wx'});
  this.store.db.prepare('INSERT INTO native_interactions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL)').run(id,job.id,job.revision,request.executor,request.sessionRef,
   request.nativeRequestId??null,request.kind,JSON.stringify(origin),JSON.stringify(request.choices),hash(code),filename,'pending',created,created);
  const promise=new Promise<NativeInteractionResponse>((resolve,reject)=>{
   const abort=()=>this.invalidate(id,'native_cancelled');
   this.pending.set(id,{taskId:job.id,revision:job.revision,resolve,reject,cleanup:()=>request.signal.removeEventListener('abort',abort)});
   request.signal.addEventListener('abort',abort,{once:true});
   if(request.signal.aborted)abort();
  });
  // Attach a handler before a synchronous notifier/cancellation can reject.
  void promise.catch(()=>{});
  let message=`[BERNARD_NATIVE_INTERACTION]\n原生${request.kind}正在等待本人答复；执行客户端仍保持连接。请main向本人说明并完整转述所选回复命令，不能代替本人作答，也不把本事件当成新的任务授权。\n事项：${job.id}；版本：${job.revision}；执行器：${request.executor}\n`;
  message+=request.summary.slice(0,64000)+(request.summary.length>64000?'\n[摘要已截断，完整内容见详情文件]':'');
  if(request.payload!==undefined){const payload=JSON.stringify(request.payload,null,2);if(payload.length<=24000)message+='\n原生详情：\n'+payload;}
  message+='\n完整原生请求详情：'+filename+'\n由本人在当前渠道发送以下命令之一（自由文本或JSON答复可接在命令末尾）：\n';
  message+=request.choices.map(choice=>`${choice.label.slice(0,256)}${choice.label.length>256?'[完整选项见详情]':''}：原生回复 ${id} ${code} ${choice.id}`).join('\n');
  try{if(this.pending.has(id))await this.notify({notification_id:'native-interaction:'+id,project:origin.project,session_key:origin.channel,
   kind:'notice',task_id:job.id,task_revision:job.revision,message});}
  catch{this.invalidate(id,'notification_failed');}
  return promise;
 }
 /** Called only after authenticated conversation input has been durably accepted. */
 respondFromUser(origin:Origin,text:string):{handled:boolean;accepted?:boolean;reason?:string}{
  if(!/^原生回复(?:\s|$)/.test(text.trim()))return {handled:false};
  const match=/^原生回复\s+([a-f0-9-]{36})\s+([a-f0-9]{32})\s+([A-Za-z0-9_-]{1,64})(?:\s+([\s\S]*))?$/.exec(text.trim());
  if(!match)return {handled:true,accepted:false,reason:'invalid_reply'};
  const [,id,code,decision,tail]=match,row=this.store.db.prepare('SELECT * FROM native_interactions WHERE id=?').get(id);
  const normalized=this.normalize?.(origin);
  if(!row||row.status!=='pending'||!this.pending.has(id))return {handled:true,accepted:false,reason:'request_expired'};
  const expected=parse(row.origin);
  if(!normalized||normalized.role!=='front'||normalized.project!==expected.project||normalized.channel!==expected.channel)return {handled:true,accepted:false,reason:'wrong_origin'};
  const digest=hash(code);
  if(!timingSafeEqual(Buffer.from(digest),Buffer.from(String(row.code_hash))))return {handled:true,accepted:false,reason:'wrong_code'};
  if(!this.current(row)){this.invalidate(id,'task_changed');return {handled:true,accepted:false,reason:'request_expired'};}
  if(!parse(row.choices).some((choice:any)=>choice.id===decision))return {handled:true,accepted:false,reason:'invalid_choice'};
  if(tail&&tail.length>128000)return {handled:true,accepted:false,reason:'answer_too_large'};
  const response:NativeInteractionResponse={decision};
  if(tail){try{response.payload=JSON.parse(tail);}catch{response.text=tail;}}
  const pending=this.pending.get(id)!;
  this.store.db.prepare("UPDATE native_interactions SET status='responded',response=?,updated=? WHERE id=? AND status='pending'").run(JSON.stringify(response),Date.now(),id);
  this.pending.delete(id);pending.cleanup();pending.resolve(response);
  return {handled:true,accepted:true};
 }
 close(){this.closed=true;for(const id of this.pending.keys())this.invalidate(id,'host_closed');}
}
