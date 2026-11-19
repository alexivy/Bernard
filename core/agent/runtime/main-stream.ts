import {randomUUID} from 'node:crypto';
import {NOTICE_TEXT_LIMIT} from './notice-contract.ts';
import type {Frame} from './main-pi.ts';

const states=new Set(['queued','processing','tool','retrying','compacting','settled','approved','suppressed','failed','cancelling','cancelled']);
const runtimeProgress:Record<string,string>={processing:'正在处理请求',tool:'正在执行工具',retrying:'正在重试模型请求',compacting:'正在整理上下文',settled:'正在确认回复',cancelling:'正在停止，等待执行结束',cancelled:'本轮已停止；已执行的操作不会撤销',failed:'本轮未能完成'};
const silent=(text:string)=>!text.trim()||text.trim()==='NO_REPLY';
export const previewText=(text:string)=>silent(text)||'NO_REPLY'.startsWith(text.trim())?'':text;
/** Ephemeral, sanitized single-main projection. No raw event history or chat archive. */
export class MainStream {
 readonly epoch:string;private seq=0;private current?:Frame;private listeners=new Set<(event:Frame)=>void>();
 private tools=new Map<string,Frame>();private activeTools=new Set<string>();private phase='closed';private text='';private body=0;private sealed=false;private mode?:'speak'|'silent';
 private cancelling=false;
 readonly preview:boolean;readonly activityVisible:boolean;
 private inputChanged=false;
 constructor(preview=true,activityVisible=true,epoch=randomUUID()){this.preview=preview;this.activityVisible=activityVisible;this.epoch=epoch;}
 snapshot():Frame{return {event:'stream.snapshot',runtime_epoch:this.epoch,seq:this.seq,current:this.current?structuredClone(this.current):null};}
 trace(id:string):Frame|undefined{return this.current?.execution_id===id?{id,runtimeEpoch:this.epoch,state:this.current.state,tools:[...this.tools.values()].map(tool=>({...tool})),...(this.current.progress?{progress:{...this.current.progress}}:{})}:undefined;}
 subscribe(send:(e:Frame)=>void){this.listeners.add(send);send(this.snapshot());return ()=>this.listeners.delete(send);}
 private emit(event:string,extra:Frame={}){
  const frame:Frame={...this.current,...extra,event,runtime_epoch:this.epoch,seq:++this.seq};
  // Delta frames never carry the accumulated draft.
  if(event!=='stream.snapshot'){delete frame.draft;delete frame.tools;if(event!=='progress.update')delete frame.progress;}
  for(const send of this.listeners)try{send(frame);}catch{/* a subscriber cannot break main */}
 }
 begin(id:string){this.tools.clear();this.activeTools.clear();this.cancelling=false;this.phase='closed';this.text='';this.sealed=false;this.mode=undefined;this.body=0;this.inputChanged=false;
  this.current={tools:[],activity_visible:this.activityVisible,request_id:id,execution_id:id,input_version:1,body_version:0,message_id:'assistant:'+id,state:'queued',created_at:new Date().toISOString()};this.emit('run.state');}
 matches(id:string,version?:number){return this.current?.execution_id===id&&(version===undefined||this.current.input_version===version)&&!this.sealed;}
 state(value:string){if(!this.current||!states.has(value)||this.cancelling&&!['cancelling','cancelled','failed'].includes(value))return;this.current.state=value;this.emit('run.state');if(runtimeProgress[value]&&!(this.current.progress?.source==='public'&&['processing','tool'].includes(value)))this.progress(runtimeProgress[value],'runtime');}
 private progress(text:string,source:'runtime'|'public'){
  if(!this.current||!this.activityVisible)return;
  this.current.progress={text,source,updated_at:new Date().toISOString()};this.emit('progress.update',{progress:{...this.current.progress}});
 }
 requestCancel(id:string){if(!this.matches(id))return;this.cancelling=true;this.invalidate();this.state('cancelling');}
 private tool(frame:Frame,end=false){
  if(!this.activityVisible||typeof frame.toolCallId!=='string'||!frame.toolCallId||frame.toolCallId.length>512)return;
  const prior=this.tools.get(frame.toolCallId);if(prior&&prior.state!=='running')return;
  if(!prior){
   if(typeof frame.toolName!=='string'||!frame.toolName||frame.toolName.length>128)return;
   if(this.tools.size>=64){const done=[...this.tools].find(([,tool])=>tool.state!=='running');if(!done)return;this.tools.delete(done[0]);}
  }else if(!end)return;
  const now=new Date().toISOString();
  const tool:Frame=prior?{...prior}:{id:frame.toolCallId,name:frame.toolName,state:'running',started_at:now};
  if(end){tool.state=frame.isError===true?'failed':'succeeded';tool.finished_at=now;
   tool.duration_ms=Number.isFinite(frame.durationMs)&&frame.durationMs>=0?Math.min(frame.durationMs,604800000):Math.min(Math.max(0,Date.now()-Date.parse(tool.started_at)),604800000);
   tool.summary=tool.state==='failed'?'工具执行失败':'工具执行完成';if(tool.state==='failed')tool.error_code='tool_failed';
  }
  this.tools.set(tool.id,tool);this.current!.tools=[...this.tools.values()];this.emit(end?'tool.end':'tool.start',{tool:{...tool}});
 }
 activity(frame:Frame){if(!this.current||this.sealed)return;
  switch(frame.type){
   case 'agent_start':case 'turn_start':this.state('processing');break;
   case 'tool_execution_start':if(typeof frame.toolCallId==='string'&&frame.toolCallId.length<=512&&this.activeTools.size<256&&(!this.tools.has(frame.toolCallId)||this.tools.get(frame.toolCallId)!.state==='running'))this.activeTools.add(frame.toolCallId);this.tool(frame);this.state(this.activeTools.size?'tool':'processing');break;
   case 'tool_execution_end':this.activeTools.delete(frame.toolCallId);this.tool(frame,true);this.state(this.activeTools.size?'tool':'processing');break;
   case 'auto_retry_start':this.invalidate();this.state('retrying');break;
   case 'compaction_start':this.state('compacting');break;
   case 'compaction_end':case 'auto_retry_end':this.state('processing');break;
   case 'agent_settled':if(!this.cancelling)this.state(frame.aborted?'failed':'settled');break;
  }
 }
 publish(id:string,data:Frame){
  if(!Number.isSafeInteger(data.input_version)||data.input_version<1||!this.matches(id,data.input_version)||this.cancelling)throw Error('main_preview_stale');
  const action=data.action;
  if(action==='progress'){
   if(this.phase!=='closed'||this.inputChanged||typeof data.text!=='string'||!data.text.trim()||data.text.length>240)throw Error('main_progress_invalid');
   this.progress(data.text.trim(),'public');return {published:true};
  }
  if(!this.preview)throw Error('main_preview_unavailable');
  if(action==='select'){
   if(this.phase!=='closed'||!['speak','silent'].includes(data.mode))throw Error('main_preview_phase');
   this.mode=data.mode;this.phase=data.mode==='silent'?'silent':'selected';return {selected:true};
  }
  if(action==='invalidate'){this.invalidate();return {invalidated:true};}
  if(action==='open'){
   if(this.phase!=='selected')throw Error('main_preview_phase');this.phase='open';return {open:true};
  }
  if(action==='start'){
   if(this.phase!=='open')throw Error('main_preview_phase');this.phase='writing';this.body++;
   this.current!.body_version=this.body;this.current!.draft='';this.emit('reply.start');return {started:true};
  }
  if(action==='seal'){
   if(this.phase!=='finished'||typeof data.text!=='string'||data.text.length>NOTICE_TEXT_LIMIT)throw Error('main_preview_unsealed');
   if(data.text!==this.text){this.text=data.text;this.current!.draft=previewText(data.text);this.emit('reply.replace',{text:this.current!.draft});}
   this.phase='sealed';return {sealed:true};
  }
  if(action==='delta'||action==='replace'||action==='end'){
   if(this.phase!=='writing'||typeof data.text!=='string'||data.text.length>NOTICE_TEXT_LIMIT)throw Error('main_preview_phase');
   const next=action==='delta'?this.text+data.text:data.text;
   if(next.length>NOTICE_TEXT_LIMIT){this.invalidate();throw Error('main_preview_limit');}
   const prior=previewText(this.text);this.text=next;const visible=previewText(next);this.current!.draft=visible;
   if(action==='delta'&&visible.startsWith(prior)&&prior.length>0)this.emit('reply.delta',{text:visible.slice(prior.length)});
   else if(visible!==prior)this.emit('reply.replace',{text:visible});
   if(action==='end')this.phase='finished';return {accepted:true};
  }
  throw Error('main_preview_action');
 }
 invalidate(){if(!this.current)return;if(this.phase!=='closed')this.phase='invalid';this.text='';delete this.current.draft;this.emit('reply.invalidate');}
 /** Admission invalidates immediately; only a verified provider context may reopen the boundary. */
 invalidateInput(id:string,version:number){if(!this.matches(id)||!Number.isSafeInteger(version)||version<=this.current!.input_version)throw Error('main_preview_stale');this.current!.input_version=version;this.inputChanged=true;delete this.current!.progress;this.invalidate();this.state('processing');}
 contextInput(id:string,version:number){if(!this.matches(id,version))throw Error('main_preview_stale');if(this.inputChanged){this.phase='closed';this.mode=undefined;this.inputChanged=false;}}
 finalText(id:string,text:string){
  if(!this.matches(id))throw Error('main_preview_stale');
  if(this.inputChanged)throw Error('main_preview_context_stale');
  if(!this.preview)return text;
  if(this.mode==='silent')return 'NO_REPLY';
  if(['selected','open','writing','finished','invalid'].includes(this.phase))throw Error('main_preview_unsealed');
  if(this.phase==='sealed'&&text!==this.text)throw Error('main_preview_final_mismatch');
  return text;
 }
 complete(id:string,ok:boolean,send=true,cancelled=false){
  if(!this.current||this.current.execution_id!==id||this.sealed)return;
  delete this.current.draft;this.text='';
  for(const [key,prior] of this.tools)if(prior.state==='running'){
   const tool={...prior,state:cancelled?'cancelled':'failed',finished_at:new Date().toISOString(),duration_ms:Math.min(Math.max(0,Date.now()-Date.parse(prior.started_at)),604800000),summary:cancelled?'工具随本轮停止；已发生的操作不会撤销':'工具未返回完成回执',error_code:cancelled?'tool_cancelled':'tool_interrupted'};
   this.tools.set(key,tool);this.emit('tool.end',{tool});
  }
  this.current.tools=[...this.tools.values()];this.sealed=true;this.state(cancelled?'cancelled':ok?(send?'approved':'suppressed'):'failed');this.emit(ok?'reply.commit':'reply.invalidate');
 }
}
