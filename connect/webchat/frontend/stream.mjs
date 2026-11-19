const STATES=new Set(['queued','processing','tool','retrying','compacting','settled','approved','suppressed','failed','cancelling','cancelled']);
const TOOL_STATES=new Set(['running','succeeded','failed','cancelled']);
const EVENTS=new Set(['run.state','reply.start','reply.delta','reply.replace','reply.invalidate','reply.commit','tool.start','tool.end','progress.update']);
const bounded=(value,max)=>typeof value==='string'&&value.length>0&&value.length<=max;
const time=value=>bounded(value,40)&&Number.isFinite(Date.parse(value));
export const emptyStream=()=>({epoch:null,seq:0,current:null});
function cleanTool(value){
 if(!value||!bounded(value.id,512)||!bounded(value.name,128)||!TOOL_STATES.has(value.state)||!time(value.started_at))return undefined;
 const tool={id:value.id,name:value.name,state:value.state,started_at:value.started_at};
 if(value.finished_at!==undefined){if(!time(value.finished_at))return undefined;tool.finished_at=value.finished_at;}
 if(value.duration_ms!==undefined){if(!Number.isFinite(value.duration_ms)||value.duration_ms<0||value.duration_ms>604800000)return undefined;tool.duration_ms=value.duration_ms;}
 if(value.summary!==undefined){if(!bounded(value.summary,240))return undefined;tool.summary=value.summary;}
 if(value.error_code!==undefined){if(!bounded(value.error_code,64)||!/^tool_(failed|cancelled|interrupted)$/.test(value.error_code))return undefined;tool.error_code=value.error_code;}
 return tool;
}
function cleanTools(values){
 if(!Array.isArray(values)||values.length>64)return undefined;
 const tools=new Map();
 for(const value of values){const tool=cleanTool(value);if(!tool)return undefined;const old=tools.get(tool.id);if(!old||old.state==='running')tools.set(tool.id,tool);}
 return [...tools.values()];
}
function cleanProgress(value){
 if(!value||!bounded(value.text,240)||!['runtime','public'].includes(value.source)||!time(value.updated_at))return undefined;
 return {text:value.text,source:value.source,updated_at:value.updated_at};
}
/** The history/catalog boundary shares the same public trace whitelist as SSE. */
export function cleanExecution(value){
 if(!value||!bounded(value.id,512)||!bounded(value.runtimeEpoch,64)||!STATES.has(value.state))return undefined;
 const tools=cleanTools(value.tools);if(!tools)return undefined;
 const progress=value.progress===undefined?undefined:cleanProgress(value.progress);if(value.progress!==undefined&&!progress)return undefined;
 return {id:value.id,runtimeEpoch:value.runtimeEpoch,state:value.state,tools,...(progress?{progress}:{})};
}
function valid(value){return value&&bounded(value.request_id,512)&&value.execution_id===value.request_id
 &&Number.isSafeInteger(value.input_version)&&value.input_version>0&&Number.isSafeInteger(value.body_version)&&value.body_version>=0
 &&time(value.created_at)&&value.message_id==='assistant:'+value.request_id&&STATES.has(value.state);}
function cleanCurrent(value){
 const current={request_id:value.request_id,execution_id:value.execution_id,input_version:value.input_version,body_version:value.body_version,
  message_id:value.message_id,state:value.state,created_at:value.created_at,activity_visible:value.activity_visible!==false};
 if(value.tools!==undefined){current.tools=cleanTools(value.tools);if(!current.tools)return null;}
 if(value.progress!==undefined){current.progress=cleanProgress(value.progress);if(!current.progress)return null;}
 return current;
}
/** Reconstruct from a fixed field list at both bridges; never forward upstream extras. */
export function cleanStreamFrame(frame){
 if(frame?.event==='stream.unavailable')return {event:'stream.unavailable'};
 if(!bounded(frame?.runtime_epoch,64)||!Number.isSafeInteger(frame.seq)||frame.seq<0)return null;
 const common={event:frame.event,runtime_epoch:frame.runtime_epoch,seq:frame.seq};
 if(frame.event==='stream.snapshot'){
  if(frame.current!==null&&!valid(frame.current))return null;
  const current=frame.current?cleanCurrent(frame.current):null;if(frame.current&&!current)return null;
  if(current){current.tools??=[];if(frame.current.draft!==undefined){if(typeof frame.current.draft!=='string'||frame.current.draft.length>128000)return null;current.draft=frame.current.draft;}}
  return {...common,current};
 }
 if(!EVENTS.has(frame.event)||!valid(frame))return null;
 const current=cleanCurrent(frame);if(!current)return null;
 const result={...current,...common};
 if(['reply.delta','reply.replace'].includes(frame.event)){
  if(typeof frame.text!=='string'||frame.text.length>128000)return null;result.text=frame.text;
 }
 if(frame.event==='tool.start'||frame.event==='tool.end'){
  const tool=cleanTool(frame.tool);if(!tool||(frame.event==='tool.start')!==(tool.state==='running'))return null;result.tool=tool;
 }
 if(frame.event==='progress.update'){const progress=cleanProgress(frame.progress);if(!progress)return null;result.progress=progress;}
 return result;
}
/** Snapshots replace all ephemeral state, so reconnect never replays an invalidated draft. */
export function reduceStream(state,frame){
 frame=cleanStreamFrame(frame);if(!frame||frame.event==='stream.unavailable')return emptyStream();
 if(frame.event==='stream.snapshot'){
  if(frame.runtime_epoch===state.epoch&&frame.seq<state.seq)return state;
  return {epoch:frame.runtime_epoch,seq:frame.seq,current:frame.current};
 }
 if(frame.runtime_epoch!==state.epoch||frame.seq<=state.seq)return state;
 if(frame.seq!==state.seq+1)return emptyStream();
 const previous=state.current,same=previous?.execution_id===frame.execution_id;
 if(same&&(frame.input_version<previous.input_version||(frame.input_version===previous.input_version&&frame.body_version<previous.body_version)))return {...state,seq:frame.seq};
 const current=cleanCurrent(frame);current.tools??=same?[...(previous.tools||[])]:[];
 if(same&&previous.progress&&!current.progress)current.progress=previous.progress;
 const text=typeof frame.text==='string'?frame.text:'';
 if(same&&frame.input_version===previous.input_version&&frame.body_version===previous.body_version&&previous.draft!==undefined)current.draft=previous.draft;
 switch(frame.event){
  case 'reply.start':current.draft='';break;
  case 'reply.delta':if(!same||current.draft===undefined)return emptyStream();current.draft+=text;break;
  case 'reply.replace':current.draft=text;break;
  case 'reply.invalidate':case 'reply.commit':delete current.draft;break;
  case 'tool.start':case 'tool.end':{
   const index=current.tools.findIndex(tool=>tool.id===frame.tool.id);
   if(index<0){if(current.tools.length>=64){const remove=current.tools.findIndex(tool=>tool.state!=='running');if(remove<0)break;current.tools.splice(remove,1);}current.tools.push(frame.tool);}
   else if(current.tools[index].state==='running')current.tools[index]=frame.tool;
   break;
  }
  case 'progress.update':current.progress=frame.progress;break;
  case 'run.state':break;
  default:return emptyStream();
 }
 if(current.draft?.length>128000)return emptyStream();
 return {epoch:frame.runtime_epoch,seq:frame.seq,current};
}
