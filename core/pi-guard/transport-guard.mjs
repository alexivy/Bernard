import { appendFileSync, mkdirSync, statSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
export const REQUEST_CAP=48*1024*1024;
const fields=new Set(['transport','bytes','full_bytes','inline_images','previous','reason','close_code','duplicates','evicted','image_bytes_before','image_bytes_after','pending_images_preserved','cap','cached','age_ms']);
export function guardLog(session,kind,details={}){
 // A logging failure must never make a healthy request fail. Contents, URLs,
 // response IDs, headers, auth, and raw session IDs are not accepted fields.
 try{
  const dir=process.env.BERNARD_PI_GUARD_LOG_DIR||join(homedir(),'.local/state/bernard-pi-guard');
  mkdirSync(dir,{recursive:true,mode:0o700});const file=join(dir,'transport.jsonl');
  try{if(statSync(file).size>2*1024*1024)renameSync(file,file+'.1');}catch{}
  const safe=Object.fromEntries(Object.entries(details).filter(([k,v])=>fields.has(k)&&['string','number','boolean'].includes(typeof v)));
  appendFileSync(file,JSON.stringify({time:Date.now(),session:createHash('sha256').update(String(session||'unknown')).digest('hex').slice(0,16),kind,...safe})+'\n',{mode:0o600});
 }catch{}
}
export function checkRequest(text,session,transport,cap=REQUEST_CAP){
 const bytes=Buffer.byteLength(text),inline_images=(text.match(/"type"\s*:\s*"input_image"/g)||[]).length;
 guardLog(session,'request_budget',{transport,bytes,inline_images,cap});
 if(bytes>cap){
  const e=new Error(`BERNARD_REQUEST_BYTE_BUDGET: ${bytes} B exceeds ${cap} B before forwarding. Preserve files and results; read smaller image batches or reopen from saved text summaries.`);
  e.code='BERNARD_REQUEST_BYTE_BUDGET';throw e;
 }
 return bytes;
}
