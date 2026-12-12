/** In-process hand-off from main-context to the telemetry child module. Read-only report of the last checkpoint decision. */
const KNOWN=new Set(['CHECKPOINT_BELOW_THRESHOLD','CHECKPOINT_FAILURE_COOLDOWN','CHECKPOINT_NOT_ENOUGH_HISTORY','CHECKPOINT_NO_MESSAGES','CHECKPOINT_SOURCE_CHANGED','CHECKPOINT_MODEL_UNAVAILABLE','CHECKPOINT_CLOSED']);
let decision='unknown';
export function reportCheckpoint(status:{state?:string;skip_reason?:string}|undefined){
 try{
  const reason=status?.skip_reason;
  decision=reason&&KNOWN.has(reason)?reason:status?.state==='preparing'||status?.state==='ready'||status?.state==='applying'?'prepared':'unknown';
 }catch{decision='unknown';}
}
export const checkpointDecision=()=>decision;
