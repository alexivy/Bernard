import {join} from 'node:path';
import {TelemetryStore,type TurnBatch} from './main-telemetry-store.ts';
import {telemetryEnabled,retentionDays,parseChildLine,hitRate,shortHash,TURN_ID,TOOL_NAME,QUALITY,LIMITS,STOP_REASONS,KINDS,type ChildTelemetry,type Usage} from './main-telemetry-schema.ts';

type Frame=Record<string,any>;
type Call={seq:number;input:number|null;output:number|null;cache_read:number|null;cache_write:number|null;reasoning:number|null;total_tokens:number|null;duration_ms:number|null;ttft_ms:number|null;stop_reason:string|null;api:string|null;provider:string|null;model_id:string|null};
type Live={id:string;kind:string;scope:string|null;created:number|null;started?:number;prepared?:number;sent?:number;firstToken?:number;firstText?:number;firstToolCall?:number;settled?:number;approved?:number;
 callStart?:number;callFirst?:number;calls:Call[];tools:number;toolErrors:number;toolStart:Map<string,number>;toolMs:number;toolMsKnown:boolean;compactions:number;retries:number;fallback?:Frame[];child?:ChildTelemetry;usageSeen:boolean};

const finite=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)&&value>=0?Math.floor(value):null;
const nonneg=(a:number|undefined|null,b:number|undefined|null)=>a!=null&&b!=null&&b>=a?b-a:null;
const clean=(value:unknown,re:RegExp)=>typeof value==='string'&&re.test(value)?value:null;
const IDENT=/^[A-Za-z0-9_.:/@+-]{1,128}$/;

/** Read-only health telemetry for the single main. Only numbers, enums and short hashes ever leave a frame;
 * frames, messages, tool inputs and outputs are never retained. Every public method swallows its own failures. */
export class MainTelemetry{
 private live=new Map<string,Live>();
 private queue:TurnBatch[]=[];
 private timer?:ReturnType<typeof setTimeout>;
 rejectedChildLines=0;
 readonly store:TelemetryStore;
 private options:{now?:()=>number;flushMs?:number;queue?:number};
 constructor(store:TelemetryStore,options:{now?:()=>number;flushMs?:number;queue?:number}={}){this.store=store;this.options=options;}
 private now(){return (this.options.now||Date.now)();}
 begin(id:string,info:{kind:string;created:unknown;scope:string}){
  try{
   if(!TURN_ID.test(id))return;
   const kind=(KINDS as readonly string[]).includes(info.kind)?info.kind:'review';
   const created=finite(info.created);
   this.live.set(id,{id,kind,scope:info.scope?shortHash(info.scope):null,created:created&&created>0?created:null,calls:[],tools:0,toolErrors:0,toolStart:new Map(),toolMs:0,toolMsKnown:false,compactions:0,retries:0,usageSeen:false});
   if(this.live.size>16)this.live.delete(this.live.keys().next().value!);
  }catch{}
 }
 mark(id:string,point:'started'|'prepared'|'sent'|'approved'){try{const turn=this.live.get(id);if(turn)(turn as any)[point]=this.now();}catch{}}
 /** O(1) frame registration; reads only whitelisted scalar fields. */
 frame(id:string,frame:Frame){
  try{
   const turn=this.live.get(id);if(!turn||!frame)return;
   const t=this.now();
   switch(frame.type){
    case 'turn_start':turn.callStart=t;turn.callFirst=undefined;break;
    case 'message_update':{
     turn.callFirst??=t;turn.firstToken??=t;
     const kind=frame.assistantMessageEvent?.type;
     if(kind==='text_start'||kind==='text_delta')turn.firstText??=t;
     else if(kind==='toolcall_start')turn.firstToolCall??=t;
     break;
    }
    case 'message_end':{
     const message=frame.message;if(message?.role!=='assistant')break;
     turn.calls.push(this.call(turn,message,t));turn.callStart=undefined;break;
    }
    case 'tool_execution_start':turn.tools++;if(typeof frame.toolCallId==='string'&&turn.toolStart.size<256)turn.toolStart.set(frame.toolCallId.slice(0,128),t);break;
    case 'tool_execution_end':{
     if(frame.isError===true)turn.toolErrors++;
     const key=typeof frame.toolCallId==='string'?frame.toolCallId.slice(0,128):'',started=turn.toolStart.get(key);turn.toolStart.delete(key);
     const reported=finite(frame.durationMs);const ms=reported??(started!==undefined?t-started:null);
     if(ms!==null){turn.toolMs+=ms;turn.toolMsKnown=true;}
     break;
    }
    case 'compaction_start':turn.compactions++;break;
    case 'auto_retry_start':turn.retries++;break;
    case 'agent_end':if(!turn.calls.length&&Array.isArray(frame.messages))turn.fallback=frame.messages.filter((m:Frame)=>m?.role==='assistant').slice(0,200).map((m:Frame)=>({usage:m.usage,stopReason:m.stopReason,api:m.api,provider:m.provider,model:m.model}));break;
    case 'agent_settled':turn.settled??=t;break;
   }
  }catch{}
 }
 private call(turn:Live,message:Frame,t:number,seq=turn.calls.length+1):Call{
  const usage=message.usage&&typeof message.usage==='object'?message.usage:undefined;
  const input=finite(usage?.input),output=finite(usage?.output),cacheRead=finite(usage?.cacheRead),cacheWrite=finite(usage?.cacheWrite);
  // A provider that reports nothing is indistinguishable from an all-zero usage object: treat it as "not reported", never as zero.
  const reported=!!usage&&[input,output,cacheRead,cacheWrite].some(value=>value!==null&&value>0);
  if(reported)turn.usageSeen=true;
  const stop=String(message.stopReason??'');
  return {seq,input:reported?input:null,output:reported?output:null,cache_read:reported?cacheRead:null,cache_write:reported?cacheWrite:null,reasoning:reported?finite(usage?.reasoning):null,total_tokens:reported?finite(usage?.totalTokens):null,
   duration_ms:nonneg(turn.callStart,t),ttft_ms:nonneg(turn.callStart,turn.callFirst),stop_reason:(STOP_REASONS as readonly string[]).includes(stop)?stop:stop?'other':null,
   api:clean(message.api,/^[A-Za-z0-9_.:-]{1,64}$/),provider:clean(message.provider,IDENT),model_id:clean(message.model,IDENT)};
 }
 /** A line from the Pi child's stderr. Only lines that pass the strict validator AND match a tracked (live or queued-before-flush) turn are kept. */
 childLine(line:string){
  try{
   const parsed=parseChildLine(line);
   if(!parsed){this.rejectedChildLines++;return;}
   const turn=this.live.get(parsed.turn_id);
   if(turn){turn.child=parsed;return;}
   const pending=this.queue.find(entry=>entry.turn.turn_id===parsed.turn_id&&!(Number(entry.turn.quality)&QUALITY.childLine));
   if(!pending){this.rejectedChildLines++;return;}
   Object.assign(pending.turn,{thinking_level:parsed.thinking_level,preamble_hash:parsed.preamble_hash,tools_hash:parsed.tools_hash,sections:parsed.sections,
    first_after_restart:parsed.first_after_restart,compaction_since_last_turn:parsed.compaction_since_last_turn,checkpoint_after_prev:parsed.checkpoint_after_prev,
    est_context_tokens:parsed.est_context_tokens,context_window:parsed.context_window,composition:parsed.composition,top_tools:parsed.top_tools,
    quality:Number(pending.turn.quality)|QUALITY.childLine});
  }catch{this.rejectedChildLines++;}
 }
 /** Settle one turn: build the row from numbers only and hand it to the bounded queue. */
 finish(id:string,outcome:'approved'|'suppressed'|'failed'|'cancelled',options:{steerMerged?:boolean}={}){
  try{
   const turn=this.live.get(id);if(!turn)return;this.live.delete(id);
   if(!turn.calls.length&&turn.fallback)turn.fallback.forEach((message,index)=>turn.calls.push(this.call(turn,message,this.now(),index+1)));
   const calls=turn.calls,first=calls[0];
   const sum=(key:'input'|'output'|'cache_read'|'cache_write')=>calls.some(c=>c[key]!==null)?calls.reduce((total,c)=>total+(c[key]??0),0):null;
   const last=calls.at(-1),child=turn.child;
   const firstUsage:Usage|undefined=first&&first.input!==null?{input:first.input??0,output:first.output??0,cacheRead:first.cache_read??0,cacheWrite:first.cache_write??0}:undefined;
   const sumUsage:Usage|undefined=turn.usageSeen?{input:sum('input')??0,output:sum('output')??0,cacheRead:sum('cache_read')??0,cacheWrite:sum('cache_write')??0}:undefined;
   const api=first?.api??last?.api??undefined;
   const rateFirst=hitRate(api??undefined,firstUsage),rateSum=hitRate(api??undefined,sumUsage);
   const modelMs=calls.some(c=>c.duration_ms!==null)?calls.reduce((total,c)=>total+(c.duration_ms??0),0):null;
   const approved=turn.approved;
   const row:Record<string,unknown>={turn_id:id,kind:turn.kind,scope_key:turn.scope,steer_merged:options.steerMerged?1:0,outcome,
    created_ms:turn.created,started_ms:turn.started,prepared_ms:turn.prepared,sent_ms:turn.sent,first_token_ms:turn.firstToken,first_text_ms:turn.firstText,first_tool_call_ms:turn.firstToolCall,settled_ms:turn.settled,approved_ms:approved,
    queue_wait_ms:nonneg(turn.created,turn.started),prepare_ms:nonneg(turn.started,turn.prepared),first_ttft_ms:first?.ttft_ms??null,model_calls_total_ms:modelMs,tool_exec_total_ms:turn.toolMsKnown?turn.toolMs:null,settle_ms:nonneg(turn.settled,approved),total_ms:nonneg(turn.created,approved),
    model_call_count:calls.length,tool_count:turn.tools,tool_error_count:turn.toolErrors,compaction_count:turn.compactions,retry_count:turn.retries,
    usage_sum_input:sum('input'),usage_sum_output:sum('output'),usage_sum_cache_read:sum('cache_read'),usage_sum_cache_write:sum('cache_write'),
    usage_first_input:first?.input??null,usage_first_output:first?.output??null,usage_first_cache_read:first?.cache_read??null,usage_first_cache_write:first?.cache_write??null,
    hit_rate_first:rateFirst.rate,hit_rate_sum:rateSum.rate,hit_rate_reason:rateSum.reason==='ok'||rateFirst.reason==='ok'?'ok':rateSum.reason,
    api:api??null,provider:first?.provider??last?.provider??null,model_id:first?.model_id??last?.model_id??null,thinking_level:child?.thinking_level??null,
    preamble_hash:child?.preamble_hash??null,tools_hash:child?.tools_hash??null,sections:child?.sections??null,
    first_after_restart:child?.first_after_restart??null,compaction_since_last_turn:child?.compaction_since_last_turn??null,checkpoint_after_prev:child?.checkpoint_after_prev??null,
    est_context_tokens:child?.est_context_tokens??null,context_window:child?.context_window??null,composition:child?.composition??null,top_tools:child?.top_tools??null,
    quality:(turn.usageSeen?QUALITY.usageReported:0)|(child?QUALITY.childLine:0)|(this.store.degraded?QUALITY.writeDegraded:0)};
   const limit=this.options.queue??LIMITS.queue;
   if(this.queue.length>=limit){this.queue.shift();this.store.drop(1,'queue_overflow');}
   this.queue.push({turn:row,calls:calls.map(call=>({turn_id:id,...call}))});
   this.schedule();
  }catch{}
 }
 private schedule(){
  if(this.timer)return;
  // After settlement, off the frame path. The small delay lets a late child stderr line be matched first.
  this.timer=setTimeout(()=>{this.timer=undefined;setImmediate(()=>this.flush());},this.options.flushMs??250);this.timer.unref?.();
 }
 flush(){
  try{const batch=this.queue.splice(0);if(batch.length)this.store.write(batch);}catch{}
 }
 get queued(){return this.queue.length;}
 close(){try{if(this.timer)clearTimeout(this.timer);this.timer=undefined;this.flush();this.store.close();}catch{}}
}

/** Returns undefined unless explicitly enabled: with the switch off nothing is created, opened or hooked. */
export function createMainTelemetry(state:string,env:NodeJS.ProcessEnv=process.env):MainTelemetry|undefined{
 if(!telemetryEnabled(env))return;
 try{return new MainTelemetry(new TelemetryStore(state,{days:retentionDays(env)}));}catch{return;}
}
void join;void TOOL_NAME;
