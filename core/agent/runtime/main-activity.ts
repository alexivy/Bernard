import {randomUUID} from 'node:crypto';
import type {Frame} from './main-pi.ts';

type Phase='preparing'|'background_processing'|'model_wait'|'model_working'|'tool'|'retrying'|'compacting'|'writing_reply'|'settled'|'cancelling'|'cancelled'|'approved'|'suppressed'|'failed';
type SafeActivity={category:'activity';visibility:'current_user';event_id:string;order:number;revision:number;execution_id:string;display_text:string;action:'tool'|'retry'|'compaction'|'writing'|'terminal';tool?:{name:string;state:'running'|'succeeded'|'failed'};created_at:string};
type TraceStep={name:string;state:'running'|'succeeded'|'failed';started_at:string;ended_at?:string};
type Active={id:string;ref:string;subject:string|undefined;background:boolean;version:number;phase:Phase;since:string;tools:Map<string,string>;activityOrder:number;activity?:SafeActivity;trace:TraceStep[];traceIds:Map<string,TraceStep>};
/** Coarse per-run tool trace: at most this many steps, each only a sanitized tool name, a state and two timestamps. */
export const TRACE_LIMIT=12;
export const BRANCH_DEBOUNCE_MS=200;
const safeToolName=(value:unknown)=>typeof value==='string'?Array.from(value.replace(/[\p{Cc}\p{Bidi_Control}]/gu,' ').trim()).slice(0,64).join(''):'';

/** 每个实例只对受信任的 Webchat catalog 路由创建投影，身份换代不继承订阅。 */
export class MainActivity {
 readonly epoch:string;
 private seq=0;
 private audience?:string;
 private selectAudience(subject:string|undefined){if(subject!==this.audience){this.audience=subject;this.seq=0;}}
 private current?:Active;
 private readonly listeners=new Set<{subject:string|undefined;send:(event:Frame)=>void}>();
 private readonly authority:()=>string|undefined;
 private readonly enabled:boolean;
 private readonly schedule:(run:()=>void,ms:number)=>{cancel:()=>void};
 private readonly branchTimers=new Map<string,{cancel:()=>void}>();
 private closed=false;
 constructor(epoch:string,authority:()=>string|undefined,enabled=true,schedule?:(run:()=>void,ms:number)=>{cancel:()=>void}){
  this.enabled=enabled;this.epoch=epoch;this.authority=authority;
  this.schedule=schedule??((run,ms)=>{const timer=setTimeout(run,ms);timer.unref?.();return {cancel:()=>clearTimeout(timer)};});
 }
 private wire(run:Active){return {request_id:run.ref,execution_id:run.ref,message_id:'assistant:'+run.ref,runtime_epoch:this.epoch,input_version:run.version,body_version:0,created_at:run.since,activity_visible:true,state:run.phase,...(run.activity?{activity:run.activity}:{}),...(run.trace.length?{trace:run.trace.map(step=>({...step}))}:{})};}
 snapshot(){const run=this.current,subject=this.authority();this.selectAudience(subject);return {event:'stream.snapshot',runtime_epoch:this.epoch,seq:this.seq,current:run&&run.subject===subject?this.wire(run):null};}
 subscribe(send:(event:Frame)=>void){const listener={subject:this.authority(),send};this.listeners.add(listener);try{send(this.snapshot());}catch(error){this.listeners.delete(listener);throw error;}return ()=>{this.listeners.delete(listener);};}
 private emit(subject:string|undefined,event:Frame){
  this.selectAudience(subject);const frame={...event,runtime_epoch:this.epoch,seq:++this.seq};
  for(const listener of this.listeners){if(listener.subject!==subject)continue;try{listener.send(frame);}catch{/* 投影消费者不能打断调度。 */}}
 }
 // No text, task identity or execution metadata on the source-wide stream. Consumers re-read their authorized catalog.
 catalogChanged(subject:string){if(subject&&subject===this.authority())this.emit(subject,{event:'catalog.changed'});}
 /** Signal-only frame for the branch panel: no task id, no text. Coalesced per subject on a trailing timer, and the sequence
  * number is only allocated when the merged frame is emitted, so seq stays contiguous. */
 branchChanged(subject:string){
  if(this.closed||!subject||subject!==this.authority()||this.branchTimers.has(subject))return;
  this.branchTimers.set(subject,this.schedule(()=>{
   this.branchTimers.delete(subject);
   if(!this.closed&&subject===this.authority())this.emit(subject,{event:'catalog.changed',branch:true});
  },BRANCH_DEBOUNCE_MS));
 }
 close(){this.closed=true;for(const timer of this.branchTimers.values())timer.cancel();this.branchTimers.clear();}
 begin(id:string,background:boolean,subject:string|undefined){
  if(!this.enabled||subject!==this.authority())return;
  const run:Active={id,ref:background?randomUUID():id,subject,background,version:1,phase:background?'background_processing':'preparing',since:new Date().toISOString(),tools:new Map(),activityOrder:0,trace:[],traceIds:new Map()};
  this.current=run;this.emit(subject,{...this.wire(run),event:'run.state'});
 }
 private change(run:Active,phase:Phase){if(run.phase===phase||run.subject!==this.authority())return false;run.phase=phase;run.since=new Date().toISOString();this.emit(run.subject,{...this.wire(run),event:'run.state'});return true;}
 private setActivity(run:Active,activity:Omit<SafeActivity,'category'|'visibility'|'event_id'|'order'|'revision'|'execution_id'|'created_at'>,emit=true){
  const order=++run.activityOrder;run.activity={category:'activity',visibility:'current_user',event_id:`${run.ref}:${run.version}:${order}`,order,revision:run.version,execution_id:run.ref,...activity,created_at:new Date().toISOString()};
  if(emit&&run.subject===this.authority())this.emit(run.subject,{...this.wire(run),event:'run.state'});
 }
 private traceStart(run:Active,id:string,name:string){
  const step:TraceStep={name,state:'running',started_at:new Date().toISOString()};
  run.trace.push(step);if(id)run.traceIds.set(id,step);
  while(run.trace.length>TRACE_LIMIT){const dropped=run.trace.shift()!;for(const [key,value] of run.traceIds)if(value===dropped)run.traceIds.delete(key);}
 }
 private traceEnd(run:Active,id:string,name:string,failed:boolean){
  const step=(id&&run.traceIds.get(id))||undefined;
  if(!step)return;
  step.state=failed?'failed':'succeeded';step.ended_at=new Date().toISOString();run.traceIds.delete(id);
 }
 input(id:string,version:number){const run=this.current;if(!run||run.id!==id||run.background||run.subject!==this.authority()||version<=run.version)return;run.version=version;run.tools.clear();run.activity=undefined;run.phase='preparing';run.since=new Date().toISOString();this.emit(run.subject,{...this.wire(run),event:'run.state'});}
 writing(id:string,version:number){const run=this.current;if(run?.id===id&&!run.background&&run.version===version){this.setActivity(run,{display_text:'正在整理回复',action:'writing'},false);if(!this.change(run,'writing_reply'))this.emit(run.subject,{...this.wire(run),event:'run.state'});}}
 cancelling(id:string){const run=this.current;if(run?.id===id&&!run.background)this.change(run,'cancelling');}
 observe(id:string,frame:Frame){
  const run=this.current;if(!run||run.id!==id||run.background||run.phase==='cancelling')return;
  switch(frame.type){
   case 'turn_start':case 'agent_start':if(run.phase!=='writing_reply')this.change(run,'model_wait');break;
   case 'message_update':if(!run.tools.size&&['model_wait','preparing'].includes(run.phase)&&['text_start','text_delta','thinking_start','thinking_delta'].includes(frame.assistantMessageEvent?.type))this.change(run,'model_working');break;
   case 'tool_execution_start':{
    const id=typeof frame.toolCallId==='string'?frame.toolCallId:'',name=safeToolName(frame.toolName)||'未报告名称';if(id&&run.tools.size<256)run.tools.set(id,name);this.traceStart(run,id,name);
    this.setActivity(run,{display_text:`正在调用工具 ${name}`,action:'tool',tool:{name,state:'running'}},false);if(!this.change(run,'tool'))this.emit(run.subject,{...this.wire(run),event:'run.state'});break;
   }
   case 'tool_execution_end':{
    const name=run.tools.get(frame.toolCallId)||safeToolName(frame.toolName)||'未报告名称',failed=frame.isError===true;run.tools.delete(frame.toolCallId);this.traceEnd(run,typeof frame.toolCallId==='string'?frame.toolCallId:'',name,failed);
    this.setActivity(run,{display_text:`工具 ${name} ${failed?'未完成':'已完成'}`,action:'tool',tool:{name,state:failed?'failed':'succeeded'}},false);if(!run.tools.size){if(!this.change(run,'model_wait'))this.emit(run.subject,{...this.wire(run),event:'run.state'});}else this.emit(run.subject,{...this.wire(run),event:'run.state'});break;
   }
   case 'auto_retry_start':this.setActivity(run,{display_text:'正在重试模型请求',action:'retry'},false);if(!this.change(run,'retrying'))this.emit(run.subject,{...this.wire(run),event:'run.state'});break;
   case 'compaction_start':this.setActivity(run,{display_text:'正在整理上下文',action:'compaction'},false);if(!this.change(run,'compacting'))this.emit(run.subject,{...this.wire(run),event:'run.state'});break;
   case 'compaction_end':case 'auto_retry_end':this.change(run,'model_wait');break;
   case 'agent_settled':this.change(run,'settled');break;
  }
 }
 finish(id:string,outcome:'approved'|'suppressed'|'failed'|'cancelled'){
  const run=this.current;if(run?.id!==id)return;
  if(run.subject!==this.authority()){this.current=undefined;return;}
  if(run.background){this.current=undefined;this.emit(run.subject,{event:'stream.snapshot',current:null});return;}
  for(const step of run.trace)if(step.state==='running'){step.state='failed';step.ended_at=new Date().toISOString();}run.traceIds.clear();
  const text=outcome==='approved'?'本次回复已完成':outcome==='suppressed'?'本次处理已结束':outcome==='cancelled'?'本次处理已停止':'本次处理未完成';
  this.setActivity(run,{display_text:text,action:'terminal'},false);run.phase=outcome;run.since=new Date().toISOString();
  this.emit(run.subject,{...this.wire(run),event:outcome==='approved'||outcome==='suppressed'?'reply.commit':'reply.invalidate'});
 }
}
