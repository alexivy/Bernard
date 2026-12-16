import {shortId} from '../src/short-id.ts';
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
const parse=(value:unknown)=>JSON.parse(String(value));
const error=(reason:string)=>Object.assign(Error('native_interaction_'+reason),{code:'NATIVE_INTERACTION_CANCELLED'});

/** Native callbacks stay alive. The instance's own main evaluates and resolves
 * them directly, or escalates to its upstream (human or parent Bernard) in
 * natural language when main cannot decide on its own. */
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
 private changed?:()=>void;
 /** Optional display signal for pending-set changes. Injected after construction because the ingress does not exist yet. */
 setChangeSignal(signal:(()=>void)|undefined){this.changed=signal;}
 private signal(){try{this.changed?.();}catch{/* display signal only */}}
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
  this.pending.delete(id);pending.cleanup();pending.reject(error(reason));this.signal();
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
 listPending(origin:Origin){
  this.sweep();
  const normalized=this.normalize?.(origin);
  if(!normalized||normalized.role!=='front'||!normalized.project||!normalized.channel)return [];
  const rows=this.store.db.prepare("SELECT * FROM native_interactions WHERE status='pending' ORDER BY created ASC").all();
  return rows.filter(row=>{
   if(!this.pending.has(String(row.id))||!this.current(row))return false;
   const expected=parse(row.origin);
   return expected.role===normalized.role&&expected.project===normalized.project&&expected.channel===normalized.channel;
  }).map(row=>({
   interaction_id:String(row.id),
   task_id:String(row.task_id),
   revision:Number(row.revision),
   executor:String(row.executor),
   kind:String(row.kind),
   choices:parse(row.choices),
   details_path:String(row.details_path),
   created:Number(row.created),
  }));
 }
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
  let id=shortId('i');
  while(this.store.db.prepare('SELECT 1 FROM native_interactions WHERE id=?').get(id))id=shortId('i');
  const created=Date.now();
  const details=JSON.stringify({id,task_id:job.id,revision:job.revision,executor:request.executor,session_ref:request.sessionRef,
   native_request_id:request.nativeRequestId,kind:request.kind,summary:request.summary,choices:request.choices,payload:request.payload},null,2);
  if(details.length>1024*1024)throw error('details_too_large');
  mkdirSync(this.directory,{recursive:true,mode:0o700});
  const filename=join(this.directory,id+'.json');writeFileSync(filename,details,{mode:0o600,flag:'wx'});
  this.store.db.prepare('INSERT INTO native_interactions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL)').run(id,job.id,job.revision,request.executor,request.sessionRef,
   request.nativeRequestId??null,request.kind,JSON.stringify(origin),JSON.stringify(request.choices),'main-resolved',filename,'pending',created,created);
  const promise=new Promise<NativeInteractionResponse>((resolve,reject)=>{
   const abort=()=>this.invalidate(id,'native_cancelled');
   this.pending.set(id,{taskId:job.id,revision:job.revision,resolve,reject,cleanup:()=>request.signal.removeEventListener('abort',abort)});
   request.signal.addEventListener('abort',abort,{once:true});
   if(request.signal.aborted)abort();
   else this.signal();
  });
  void promise.catch(()=>{});
  let message=`[BERNARD_NATIVE_INTERACTION]\n内部执行分支发起了原生 ${request.kind} 请求（interaction_id=${id}），原执行回调正在等待。\n`+
   `请先核对请求实质内容是否符合当前任务目标与约束，按后果与可逆性分级处理：\n`+
   `- 仅当严格在既有授权内、可逆且无显著外部副作用时，直接调用 bernard_native_interaction(op="respond", interaction_id="${id}", decision="<choice_id>") 完成处理。\n`+
   `- 若涉及不可逆变更、删除、线上/外部写操作、权限扩大、需求歧义或高影响架构/方案取舍（含需拍板的实施计划），不得代批；请用自然语言向上游（本人或上级 Bernard）清晰说明待决事项、关键风险与备选路径，待回复后再调用 bernard_native_interaction 落实。\n`+
   `事项：${job.id}；版本：${job.revision}；执行器：${request.executor}\n`;
  message+=request.summary.slice(0,64000)+(request.summary.length>64000?'\n[摘要已截断，完整内容见详情文件]':'');
  if(request.payload!==undefined){const payload=JSON.stringify(request.payload,null,2);if(payload.length<=24000)message+='\n原生详情：\n'+payload;}
  message+='\n完整原生请求详情：'+filename+'\n可选 decision：\n';
  message+=request.choices.map(choice=>`- ${choice.id}：${choice.label.slice(0,256)}${choice.label.length>256?'[完整选项见详情]':''}`).join('\n');
  try{if(this.pending.has(id))await this.notify({notification_id:'native-interaction:'+id,project:origin.project,session_key:origin.channel,
   kind:'notice',task_id:job.id,task_revision:job.revision,message});}
  catch{this.invalidate(id,'notification_failed');}
  return promise;
 }
 /** Called by main via bernard_native_interaction tool. */
 resolveFromMain(origin:Origin,input:{interaction_id:string;decision:string;text?:string;payload?:unknown}):{accepted:boolean;interaction_id?:string;decision?:string;reason?:string}{
  const id=typeof input?.interaction_id==='string'?input.interaction_id.trim():'';
  const decision=typeof input?.decision==='string'?input.decision.trim():'';
  if(!id||!decision)return {accepted:false,reason:'invalid_reply'};
  const row=this.store.db.prepare('SELECT * FROM native_interactions WHERE id=?').get(id);
  const normalized=this.normalize?.(origin);
  if(!row||row.status!=='pending'||!this.pending.has(id))return {accepted:false,reason:'request_expired'};
  const expected=parse(row.origin);
  if(!normalized||normalized.role!=='front'||normalized.project!==expected.project||normalized.channel!==expected.channel)return {accepted:false,reason:'wrong_origin'};
  if(!this.current(row)){this.invalidate(id,'task_changed');return {accepted:false,reason:'request_expired'};}
  if(!parse(row.choices).some((choice:any)=>choice.id===decision))return {accepted:false,reason:'invalid_choice'};
  const response:NativeInteractionResponse={decision};
  if(input.text!==undefined){
   if(typeof input.text!=='string'||input.text.length>128000)return {accepted:false,reason:'answer_too_large'};
   response.text=input.text;
  }
  if(input.payload!==undefined){
   if(JSON.stringify(input.payload).length>128000)return {accepted:false,reason:'answer_too_large'};
   response.payload=input.payload;
  }
  const pending=this.pending.get(id)!;
  this.store.db.prepare("UPDATE native_interactions SET status='responded',response=?,updated=? WHERE id=? AND status='pending'").run(JSON.stringify(response),Date.now(),id);
  this.pending.delete(id);pending.cleanup();pending.resolve(response);this.signal();
  return {accepted:true,interaction_id:id,decision};
 }
 close(){this.closed=true;for(const id of this.pending.keys())this.invalidate(id,'host_closed');}
}
