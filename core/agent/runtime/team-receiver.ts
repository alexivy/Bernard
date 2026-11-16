import {openSync,readSync,closeSync,fstatSync,statSync,type Stats} from 'node:fs';
import {StringDecoder} from 'node:string_decoder';
import type {SessionEntry} from '@earendil-works/pi-coding-agent';
import {SESSION_BYTES,RECORD_BYTES,SESSION_RECORDS} from './pi-session-budget.ts';
import {canonical,digest} from './team-messages.ts';
export type NativeReceipt={executor:string;session_id:string;session_file:string;entry_id:string};
export function deliveryText(d:any){
 if(String(d.receiver_key).startsWith('legacy-reply:'))return `[BERNARD_BRANCH_REPLY ${String(d.receiver_key).slice(13)}]\n${d.message}`;
 return `[BERNARD_TEAM_DELIVERY ${d.delivery_id}]\n`+canonical({background:d.background,message:d.message,attachments:typeof d.attachments==='string'?JSON.parse(d.attachments):d.attachments||[]})+`\n[/BERNARD_TEAM_DELIVERY ${d.delivery_id}]`;
}
const text=(message:any)=>typeof message.content==='string'?message.content:(message.content||[]).filter((b:any)=>b.type==='text').map((b:any)=>b.text).join('\n');
const contains=(body:string,expected:string)=>{
 let from=0,position:number;
 while((position=body.indexOf(expected,from))>=0){
  if((position===0||body[position-1]==='\n')&&(position+expected.length===body.length||body[position+expected.length]==='\n'))return true;
  from=position+1;
 }
 return false;
};
export function receiptInEntries(entries:readonly SessionEntry[],d:any,session_id:string,session_file:string,executor:string):NativeReceipt|undefined{
 return receiptsInEntries(entries,[d],session_id,session_file,executor).get(d);
}
export function receiptsInEntries(entries:readonly SessionEntry[],deliveries:readonly any[],session_id:string,session_file:string,executor:string){
 const result=new Map<any,NativeReceipt>(),expected=deliveries.map(d=>({d,text:deliveryText(d)}));
 for(const e of entries){if(e.type!=='message'||e.message.role!=='user')continue;const body=text(e.message);
  for(const item of expected)if(!result.has(item.d)&&contains(body,item.text))result.set(item.d,{executor,session_id,session_file,entry_id:e.id});
 }
 return result;
}
const stamp=(s:Stats)=>[s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs].join(':');
/** Only metadata; replacements and same-size rewrites also invalidate a batch. */
export function nativeFileVersion(file:string){try{return stamp(statSync(file));}catch{return 'unavailable';}}
export type LegacyMainCheck={file:string;ctx:{session_id?:string;turn_id?:string;prompt_status:string};notice:any};
export type NativeScanStats={scans:number;bytes:number;records:number;maxRecordBytes:number;peakObservedHeap?:number;peakObservedRss?:number};
type Evidence={version:string;session_id:string;latest_user_id?:string;receipts:Map<string,string>;legacy:Map<string,string>};
function legacyFacts(notice:any){return {kind:notice.kind,message:notice.message,...(notice.task_id?{task_id:notice.task_id}:{}),...(notice.event_ids?{event_ids:notice.event_ids}:{}),attachments:(notice.attachments||[]).map((a:any)=>({id:a.id,kind:a.kind,name:a.name,mime:a.mime}))};}
/** One record at a time. Never retain parsed tool bodies or reopen through the SDK. */
function scanNative(file:string,deliveries:readonly any[],stats?:NativeScanStats):Evidence{
 const fd=openSync(file,'r');
 const version=stamp(fstatSync(fd));
 if(fstatSync(fd).size>SESSION_BYTES){closeSync(fd);throw Error('team_session_file_budget');}
 try{
  const decoder=new StringDecoder('utf8'),buffer=Buffer.allocUnsafe(64*1024);
  const parents=new Map<string,string|null>(),users=new Set<string>(),matches=new Map<string,string[]>(),legacyMatches=new Map<string,string>();
  const expected=[...new Set(deliveries.map(deliveryText))];let parts:string[]=[],recordBytes=0,totalBytes=0,recordCount=0,header:any,leaf:string|undefined;
  if(stats)stats.scans++;
  const record=(line:string)=>{
   if(!line)return;
   if(++recordCount>SESSION_RECORDS)throw Error('team_session_record_count_budget');
   if(stats){stats.records++;stats.maxRecordBytes=Math.max(stats.maxRecordBytes,Buffer.byteLength(line));}
   let entry:any;try{entry=JSON.parse(line);}catch{throw Error('team_session_record_invalid');}
   if(stats){const memory=process.memoryUsage();stats.peakObservedHeap=Math.max(stats.peakObservedHeap||0,memory.heapUsed);stats.peakObservedRss=Math.max(stats.peakObservedRss||0,memory.rss);}
   if(!header){if(entry?.type!=='session'||entry.version!==3||typeof entry.id!=='string')throw Error('team_session_header_invalid');header={id:entry.id};return;}
   if(!entry||entry.type==='session'||typeof entry.id!=='string'||entry.id.length>128||parents.has(entry.id)||entry.parentId!==null&&(typeof entry.parentId!=='string'||!parents.has(entry.parentId)))throw Error('team_session_graph_invalid');
   parents.set(entry.id,entry.parentId);leaf=entry.id;
   if(entry.type!=='message'||entry.message?.role!=='user')return;
   users.add(entry.id);const body=text(entry.message);
   for(const key of expected)if(contains(body,key)){const list=matches.get(key)||[];list.push(entry.id);matches.set(key,list);}
   if(body.startsWith('[BERNARD_MAIN_EVENT]')){const start=body.lastIndexOf('\n{');if(start>=0){try{legacyMatches.set(entry.id,digest(JSON.parse(body.slice(start+1))));}catch{ /* Not a legacy facts envelope. */ }}}
  };
  const append=(value:string)=>{recordBytes+=Buffer.byteLength(value);if(recordBytes>RECORD_BYTES)throw Error('team_session_record_budget');parts.push(value);};
  const chunk=(value:string)=>{let from=0,end:number;while((end=value.indexOf('\n',from))>=0){append(value.slice(from,end));record(parts.join(''));parts=[];recordBytes=0;from=end+1;}if(from<value.length)append(value.slice(from));};
  for(;;){const size=readSync(fd,buffer,0,buffer.length,null);if(!size)break;totalBytes+=size;if(totalBytes>SESSION_BYTES)throw Error('team_session_file_budget');if(stats)stats.bytes+=size;chunk(decoder.write(buffer.subarray(0,size)));}
  chunk(decoder.end());if(parts.length)record(parts.join(''));
  if(!header)throw Error('team_session_empty');
  if(version!==stamp(fstatSync(fd))||version!==nativeFileVersion(file))throw Error('team_session_changed_during_scan');
  const active=new Set<string>();let latest_user_id:string|undefined;
  for(let id=leaf;id;id=parents.get(id)||undefined){active.add(id);if(!latest_user_id&&users.has(id))latest_user_id=id;}
  const receipts=new Map<string,string>(),old=new Map<string,string>();
  for(const [key,ids] of matches){const id=ids.find(id=>active.has(id));if(id)receipts.set(key,id);}
  for(const [id,fingerprint] of legacyMatches)if(active.has(id))old.set(id,fingerprint);
  return {version,session_id:header.id,latest_user_id,receipts,legacy:old};
 }catch(error){
  // A concurrent native append is a transient snapshot race, not permanent
  // corruption. Do not park a now-complete receipt until another file change.
  if(version!==stamp(fstatSync(fd))||version!==nativeFileVersion(file))throw Error('team_session_changed_during_scan');
  throw error;
 }finally{closeSync(fd);}
}
/** Request-scoped only: one unchanged session is scanned once for this whole batch. */
export class NativeReceiptBatch{
 private deliveries=new Map<string,any[]>();private evidence=new Map<string,Evidence>();private failures=new Map<string,{version:string;error:unknown}>();
 private stats?:NativeScanStats;
 constructor(deliveries:readonly any[]=[],stats?:NativeScanStats){
  this.stats=stats;
  for(const d of deliveries)if(d.target_session){const list=this.deliveries.get(d.target_session)||[];list.push(d);this.deliveries.set(d.target_session,list);}
 }
 private scan(file:string){
  const version=nativeFileVersion(file),old=this.evidence.get(file);if(old?.version===version)return old;
  const failed=this.failures.get(file);if(failed?.version===version)throw failed.error;
  try{const result=scanNative(file,this.deliveries.get(file)||[],this.stats);this.evidence.set(file,result);this.failures.delete(file);return result;}
  catch(error){this.failures.set(file,{version,error});throw error;}
 }
 inspect(d:any,executor='pi-subagents-sdk'):NativeReceipt|undefined{
  if(!d.target_session)return;
  const list=this.deliveries.get(d.target_session)||[];
  if(!list.some(item=>item.delivery_id===d.delivery_id&&deliveryText(item)===deliveryText(d))){list.push(d);this.deliveries.set(d.target_session,list);this.evidence.delete(d.target_session);this.failures.delete(d.target_session);}
  const evidence=this.scan(d.target_session),entry_id=evidence.receipts.get(deliveryText(d));
  return entry_id?{executor,session_id:evidence.session_id,session_file:d.target_session,entry_id}:undefined;
 }
 legacy(check:LegacyMainCheck):NativeReceipt|undefined{
  if(check.ctx.prompt_status!=='ready'||!check.ctx.turn_id||!check.notice)return;
  const evidence=this.scan(check.file);
  return check.ctx.session_id===evidence.session_id&&evidence.legacy.get(check.ctx.turn_id)===digest(legacyFacts(check.notice))?{executor:'main',session_id:evidence.session_id,session_file:check.file,entry_id:check.ctx.turn_id}:undefined;
 }
 latestUser(file:string){const result=this.scan(file);return {session_id:result.session_id,entry_id:result.latest_user_id,version:result.version};}
}
export function inspectDelivery(d:any,executor='pi-subagents-sdk'){return new NativeReceiptBatch([d]).inspect(d,executor);}
export function inspectLegacyMain(file:string,ctx:LegacyMainCheck['ctx'],notice:any){return new NativeReceiptBatch().legacy({file,ctx,notice});}
