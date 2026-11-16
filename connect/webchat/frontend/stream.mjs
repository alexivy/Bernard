const STATES=new Set(['queued','processing','tool','retrying','compacting','settled','approved','suppressed','failed']);
export const emptyStream=()=>({epoch:null,seq:0,current:null});
function valid(value){return value&&typeof value.request_id==='string'&&value.execution_id===value.request_id
 &&Number.isSafeInteger(value.input_version)&&value.input_version>0&&Number.isSafeInteger(value.body_version)&&value.body_version>=0
 &&typeof value.created_at==='string'&&value.created_at.length<=40&&Number.isFinite(Date.parse(value.created_at))
 &&value.message_id==='assistant:'+value.request_id&&STATES.has(value.state);}
const EVENTS=new Set(['run.state','reply.start','reply.delta','reply.replace','reply.invalidate','reply.commit']);
const cleanCurrent=value=>({request_id:value.request_id,execution_id:value.execution_id,input_version:value.input_version,body_version:value.body_version,
 message_id:value.message_id,state:value.state,created_at:value.created_at,activity_visible:value.activity_visible!==false});
/** Reconstruct from a fixed field list at both bridges; never forward upstream extras. */
export function cleanStreamFrame(frame){
 if(frame?.event==='stream.unavailable')return {event:'stream.unavailable'};
 if(typeof frame?.runtime_epoch!=='string'||frame.runtime_epoch.length>64||!Number.isSafeInteger(frame.seq)||frame.seq<0)return null;
 const common={event:frame.event,runtime_epoch:frame.runtime_epoch,seq:frame.seq};
 if(frame.event==='stream.snapshot'){
  if(frame.current!==null&&!valid(frame.current))return null;
  const current=frame.current?cleanCurrent(frame.current):null;
  if(current&&frame.current.draft!==undefined){if(typeof frame.current.draft!=='string'||frame.current.draft.length>128000)return null;current.draft=frame.current.draft;}
  return {...common,current};
 }
 if(!EVENTS.has(frame.event)||!valid(frame))return null;
 const result={...cleanCurrent(frame),...common};
 if(['reply.delta','reply.replace'].includes(frame.event)){
  if(typeof frame.text!=='string'||frame.text.length>128000)return null;result.text=frame.text;
 }
 return result;
}
/** Snapshots replace all ephemeral state, so reconnect never replays an invalidated draft. */
export function reduceStream(state,frame){
 frame=cleanStreamFrame(frame);if(!frame)return emptyStream();
 if(frame?.event==='stream.unavailable')return emptyStream();
 if(typeof frame?.runtime_epoch!=='string'||!Number.isSafeInteger(frame.seq)||frame.seq<0)return state;
 if(frame.event==='stream.snapshot'){
  if(frame.runtime_epoch===state.epoch&&frame.seq<state.seq)return state;
  if(frame.current!==null&&!valid(frame.current))return emptyStream();
  const current=frame.current?{...frame.current}:null;
  if(current&&(typeof current.draft!=='string'||current.draft.length>128000))delete current.draft;
  return {epoch:frame.runtime_epoch,seq:frame.seq,current};
 }
 if(frame.runtime_epoch!==state.epoch||frame.seq<=state.seq)return state;
 if(frame.seq!==state.seq+1)return emptyStream();
 if(!valid(frame))return emptyStream();
 const previous=state.current;
 const same=previous?.execution_id===frame.execution_id;
 if(same&&(frame.input_version<previous.input_version||(frame.input_version===previous.input_version&&frame.body_version<previous.body_version)))return {...state,seq:frame.seq};
 let current={...frame};delete current.event;delete current.runtime_epoch;delete current.seq;delete current.text;
 const text=typeof frame.text==='string'?frame.text:'';
 if(same&&frame.input_version===previous.input_version&&frame.body_version===previous.body_version&&previous.draft!==undefined)current.draft=previous.draft;
 switch(frame.event){
  case 'reply.start':current.draft='';break;
  case 'reply.delta':if(!same||current.draft===undefined)return emptyStream();current.draft+=text;break;
  case 'reply.replace':current.draft=text;break;
  case 'reply.invalidate':case 'reply.commit':delete current.draft;break;
  case 'run.state':break;
  default:return emptyStream();
 }
 if(current.draft?.length>128000)return emptyStream();
 return {epoch:frame.runtime_epoch,seq:frame.seq,current};
}
