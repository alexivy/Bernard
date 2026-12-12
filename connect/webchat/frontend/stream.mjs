const STATES=new Set(['queued','processing','preparing','model_wait','model_working','writing_reply','background_processing','tool','retrying','compacting','settled','approved','suppressed','failed','cancelling','cancelled']);
const TOOL_STATES=new Set(['running','succeeded','failed','cancelled']);
const EVENTS=new Set(['run.state','reply.start','reply.delta','reply.replace','reply.invalidate','reply.commit','tool.start','tool.end','progress.update']);
const TRACE_LIMIT=12;
const TRACE_STATES=new Set(['running','succeeded','failed']);
const ACTIVITY_ACTIONS=new Set(['tool','retry','compaction','writing','terminal']);
const bounded=(value,max)=>typeof value==='string'&&value.length>0&&value.length<=max;
// Tool names are truncated on the server by Unicode code point (`safeToolName`), so the same unit is used here:
// a UTF-16 length check would reject a legal 64 code point name made of astral characters.
const toolName=value=>typeof value==='string'&&value.length>0&&value.length<=128&&Array.from(value).length<=64&&!/[\p{Cc}\p{Bidi_Control}]/u.test(value);
const time=value=>bounded(value,40)&&Number.isFinite(Date.parse(value));
export const emptyStream=()=>({epoch:null,seq:0,current:null,instanceId:null});
function cleanTool(value){
 if(!value||!bounded(value.id,512)||!bounded(value.name,128)||!TOOL_STATES.has(value.state)||!time(value.started_at))return undefined;
 const tool={id:value.id,name:value.name,state:value.state,started_at:value.started_at};
 if(value.finished_at!==undefined){if(!time(value.finished_at))return undefined;tool.finished_at=value.finished_at;}
 if(value.duration_ms!==undefined){if(!Number.isFinite(value.duration_ms)||value.duration_ms<0||value.duration_ms>604800000)return undefined;tool.duration_ms=value.duration_ms;}
 if(value.summary!==undefined){if(!bounded(value.summary,240))return undefined;tool.summary=value.summary;}
 if(value.error_code!==undefined){if(!bounded(value.error_code,64)||!/^tool_(failed|cancelled|interrupted)$/.test(value.error_code))return undefined;tool.error_code=value.error_code;}
 return tool;
}
/** Only already-recorded user executions have a catalog trace. Live phases never create one. */
export function cleanExecution(value){
 if(!value||!bounded(value.id,512)||!bounded(value.runtimeEpoch,64)||!STATES.has(value.state)||value.state==='background_processing')return undefined;
 if(!Array.isArray(value.tools)||value.tools.length>64)return undefined;
 const tools=new Map();
 for(const item of value.tools){const tool=cleanTool(item);if(!tool)return undefined;const old=tools.get(tool.id);if(!old||old.state==='running')tools.set(tool.id,tool);}
 return {id:value.id,runtimeEpoch:value.runtimeEpoch,state:value.state,tools:[...tools.values()]};
}
function cleanActivity(value,current){
 if(!value||value.category!=='activity'||value.visibility!=='current_user'||!bounded(value.event_id,640)||!Number.isSafeInteger(value.order)||value.order<1
  ||value.revision!==current.input_version||value.execution_id!==current.execution_id||!bounded(value.display_text,1200)||/[\p{Cc}\p{Bidi_Control}]/u.test(value.display_text)
  ||!ACTIVITY_ACTIONS.has(value.action)||!time(value.created_at))return undefined;
 const activity={category:'activity',visibility:'current_user',event_id:value.event_id,order:value.order,revision:value.revision,execution_id:value.execution_id,
  display_text:value.display_text,action:value.action,created_at:value.created_at};
 if(value.tool!==undefined){
  if(value.action!=='tool'||!value.tool||!toolName(value.tool.name)||!['running','succeeded','failed'].includes(value.tool.state))return undefined;
  activity.tool={name:value.tool.name,state:value.tool.state};
 }
 return activity;
}
/** Allow-listed coarse Main trace: at most 12 steps of {name,state,started_at,ended_at?}. The trace is decorative, so a
 * malformed one yields `undefined` and the caller drops only the trace, never the surrounding frame. */
function cleanTrace(value){
 if(!Array.isArray(value)||value.length>TRACE_LIMIT)return undefined;
 const steps=[];
 for(const step of value){
  if(!step||!toolName(step.name)||!TRACE_STATES.has(step.state)||!time(step.started_at))return undefined;
  const clean={name:step.name,state:step.state,started_at:step.started_at};
  if(step.ended_at!==undefined){if(!time(step.ended_at))return undefined;clean.ended_at=step.ended_at;}
  steps.push(clean);
 }
 return steps;
}
function cleanCurrent(value){
 if(!value||!bounded(value.request_id,512)||value.execution_id!==value.request_id||value.message_id!=='assistant:'+value.request_id
  ||!Number.isSafeInteger(value.input_version)||value.input_version<1||!Number.isSafeInteger(value.body_version)||value.body_version<0
  ||!time(value.created_at)||!STATES.has(value.state)||(value.state==='background_processing'&&value.activity_visible!==true))return null;
 const current={request_id:value.request_id,execution_id:value.execution_id,message_id:value.message_id,input_version:value.input_version,
  body_version:value.body_version,state:value.state,created_at:value.created_at,activity_visible:value.activity_visible!==false};
 if(value.activity!==undefined){const activity=cleanActivity(value.activity,current);if(!activity)return null;current.activity=activity;}
 if(value.trace!==undefined){const trace=cleanTrace(value.trace);if(trace?.length)current.trace=trace;}
 return current;
}
/** Used by both bridges. Even legacy main.v1 frames carry only phase metadata to the browser. */
export function cleanStreamFrame(frame){
 if(frame?.event==='stream.unavailable')return {event:'stream.unavailable'};
 if(!bounded(frame?.runtime_epoch,64)||!Number.isSafeInteger(frame.seq)||frame.seq<0||frame.instance_id!==undefined&&!bounded(frame.instance_id,240))return null;
 const common={runtime_epoch:frame.runtime_epoch,seq:frame.seq,...(frame.instance_id!==undefined?{instance_id:frame.instance_id}:{})};
 // `branch:true` marks a change that only concerns the Branch panel. Older bridges strip it and treat the frame as a catalog change.
 if(frame.event==='catalog.changed')return {...common,event:frame.event,...(frame.branch===true?{branch:true}:{})};
 if(frame.event==='stream.snapshot'){
  const current=cleanCurrent(frame.current);if(!current&&frame.current!==null)return null;
  return {...common,event:frame.event,current};
 }
 if(!EVENTS.has(frame.event))return null;
 const current=cleanCurrent(frame);if(!current||current.state==='background_processing'&&frame.event!=='run.state')return null;
 const event=frame.event==='reply.commit'||frame.event==='reply.invalidate'?frame.event:'run.state';
 return {...common,...current,event};
}
export function reduceStream(state,raw){
 const frame=cleanStreamFrame(raw);
 if(!frame||frame.event==='stream.unavailable')return emptyStream();
 if(frame.event==='stream.snapshot'){
  if(frame.runtime_epoch===state.epoch&&frame.seq<state.seq)return state;
  return {epoch:frame.runtime_epoch,seq:frame.seq,current:frame.current,instanceId:frame.instance_id??null};
 }
 if(frame.runtime_epoch!==state.epoch||frame.seq<=state.seq||state.instanceId&&frame.instance_id&&state.instanceId!==frame.instance_id)return state;
 if(frame.seq!==state.seq+1)return emptyStream();
 if(frame.event==='catalog.changed')return {...state,seq:frame.seq};
 const previous=state.current;
 if(previous?.execution_id===frame.execution_id&&(frame.input_version<previous.input_version||
  frame.input_version===previous.input_version&&frame.body_version<previous.body_version))return {...state,seq:frame.seq};
 return {epoch:frame.runtime_epoch,seq:frame.seq,current:cleanCurrent(frame),instanceId:frame.instance_id??state.instanceId??null};
}
