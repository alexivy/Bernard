import {withheldReply} from './public-reply-filter.mjs';
/** [CC] Query thread inside the isolated helper process; the only context that opens SQLite or compiles user regex. */
import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {parentPort} from 'node:worker_threads';
import {sourceIdentity,HISTORY_SQL} from './visible-history-source.mjs';
import {ProcessingTime} from './visible-history-budget.mjs';
import {DAY,ENGINE,LIMITS,bytes,boundedEnvelope,fail,publicHistoryChannel} from './visible-history-protocol.mjs';

let db,filename,root,identity,query,regex,current,upper=9223372036854775807n,done=false;
let totals={rows:0,raw_bytes:0,body_bytes:0,pages:0,processing_ms:0},gaps={};
const processing=new ProcessingTime();
const send=value=>parentPort.postMessage(value);
function safeNumber(value){return typeof value==='bigint'&&value>=0n&&value<=BigInt(Number.MAX_SAFE_INTEGER)?Number(value):null;}
function gap(reason){gaps[reason]=(gaps[reason]||0)+1;}
function compile(pattern,flags){
 if(pattern===undefined)return;
 // [CC] Conservative syntax boundary, NOT a linear-time guarantee. The supervisor terminates backtracking.
 let escaped=false,inClass=false,depth=0,groups=0,quantifiers=0;
 for(let i=0;i<pattern.length;i++){
  const c=pattern[i];
  if(escaped){if(!inClass&&(/[1-9]/.test(c)||c==='k'||c==='g'))fail('unsupported_pattern');escaped=false;continue;}
  if(c==='\\'){escaped=true;continue;}
  if(c==='['&&!inClass){inClass=true;continue;}if(c===']'&&inClass){inClass=false;continue;}if(inClass)continue;
  if(c==='('){if(pattern[i+1]==='?'&&pattern.slice(i+1,i+3)!=='?:')fail('unsupported_pattern');if(++depth>12||++groups>32)fail('pattern_complexity');}
  if(c===')')depth--;
  if('*+?{'.includes(c)&&++quantifiers>64)fail('pattern_complexity');
  if(c==='{'){
   const m=/^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(i));
   if(m&&(Number(m[1])>1000||m[2]&&Number(m[2])>1000))fail('pattern_complexity');
  }
 }
 try{regex=new RegExp(pattern,flags);}catch{fail('invalid_pattern');}
 if(regex.test('')&&query.until-query.from>=DAY)fail('pattern_matches_empty');
}
function clipped(text,index=0){
 // [CC] Match the complete permitted input first. This is only a display snippet.
 let start=Math.max(0,index-160);if(start&&/[\uDC00-\uDFFF]/.test(text[start]))start--;
 let value=text.slice(start,start+LIMITS.text);
 while(Buffer.byteLength(value)>LIMITS.text)value=value.slice(0,-1);
 if(/[\uD800-\uDBFF]$/.test(value))value=value.slice(0,-1);
 return {text:value,text_truncated:start>0||value.length<text.length,text_offset_utf16:start,body_bytes:Buffer.byteLength(text)};
}
function messages(row,payload){
 const values=[];
 if(payload&&typeof payload==='object'&&!Array.isArray(payload)){
  // [CC] Scheduled host work also uses type=prompt in newer main writers; it is not user speech.
  if(['prompt','attachment_prompt'].includes(payload.type)&&row.kind!=='scheduled'&&!Object.hasOwn(payload,'schedule')&&typeof payload.message==='string'&&payload.message.length)values.push({role:'user',source:'user_input',body:payload.message});
  const approved=safeNumber(row.approved);
  if(row.approved_type==='integer'&&approved>0&&payload.decision&&typeof payload.decision==='object'&&!Array.isArray(payload.decision)&&payload.decision.send===true&&typeof payload.decision.message==='string'&&payload.decision.message.length&&(payload.publicReplyVersion===1||payload.decision.message.trim()!=='NO_REPLY')&&!withheldReply(row.kind,payload.decision.message,payload.publicReplyVersion)){
   const source=typeof payload.system_fault_of==='string'?'system_notice':row.kind==='review'?'background_review':'main_reply';
   values.push({role:'main',source,body:payload.decision.message});
  }
 }
 return values.filter(x=>query.roles.includes(x.role)&&query.sources.includes(x.source));
}
function page(){
 const started=performance.now();processing.begin();let rows=0,raw=0,body=0,probes=0,reads=0,reason='page_limit';const items=[];
 const totalExceeded=()=>totals.rows>=LIMITS.totalRows||totals.raw_bytes>=LIMITS.totalRaw||totals.body_bytes>=LIMITS.totalBody||totals.pages>=LIMITS.pages||processing.elapsed()>=LIMITS.totalTime;
 const envelope=(hasMore,terminal=false)=>({engine:ENGINE,order:query.order,time_basis:'turn_created',range:{from:new Date(query.from).toISOString(),until:new Date(query.until).toISOString(),anchor:new Date(query.anchor).toISOString(),boundary:'[from,until)'},
  coverage:{channels:query.channels??[],channel_scope:query.channels?'filtered':'all_instance_sources',source:'main_turns',historical_completeness:'not_established',excluded:['unrecorded or pre-migration history','Pi session','attachments','internal/A2A/upstream routes'],unprocessed:{...gaps}},items,
  scan:{page_rows:rows,page_raw_bytes:raw,page_body_bytes:body,page_payload_probes:probes,page_payload_reads:reads,total:{...totals},exhausted:done},
  incomplete:Object.keys(gaps).length>0||!['page_limit','exhausted'].includes(reason),reason,has_more:hasMore,terminal});
 while(items.length<query.limit){
  if(totalExceeded()){reason='cumulative_budget';break;}
  if(rows>=LIMITS.pageRows||performance.now()-started>=LIMITS.pageTime){reason='scan_budget';break;}
  send({stage:'item'});
  if(!current){
   const statement=db.prepare(HISTORY_SQL.enumerate);
   statement.setReadBigInts(true);const row=statement.get(upper);
   if(!row){done=true;reason='exhausted';break;}
   rows++;totals.rows++;
   const rid=safeNumber(row.rid),created=safeNumber(row.created);
   if(rid===null||rid<1){gap('invalid_row');done=true;reason='invalid_row';break;}
   upper=row.rid-1n;
   if(!publicHistoryChannel(row.route)||query.channels&&!query.channels.includes(row.route))continue;
   if(created===null){gap('invalid_time');continue;}if(created<query.from||created>=query.until)continue;
   const header=db.prepare(HISTORY_SQL.header);header.setReadBigInts(true);Object.assign(row,header.get(row.rid));probes++;
   if(typeof row.id!=='string'||!row.id.length||Buffer.byteLength(row.id)>512){gap('invalid_id');continue;}
   const size=safeNumber(row.raw_bytes);
   if(size===null||size>LIMITS.payload){gap('payload_too_large');continue;}
   current={row,size,values:null,index:0};
  }
  if(!current.values){
   if(raw+current.size>LIMITS.pageRaw){reason='raw_byte_budget';break;}
   if(totals.raw_bytes+current.size>LIMITS.totalRaw){reason='cumulative_budget';break;}
   raw+=current.size;totals.raw_bytes+=current.size;
   const payload=db.prepare(HISTORY_SQL.payload).get(current.row.rid,LIMITS.payload)?.payload;reads++;
   let parsed;try{parsed=typeof payload==='string'?JSON.parse(payload):null;}catch{gap('invalid_payload');current=null;continue;}
   if(!parsed||typeof parsed!=='object'||Array.isArray(parsed)){gap('invalid_payload');current=null;continue;}
   current.values=messages(current.row,parsed);
  }
  if(current.index>=current.values.length){current=null;continue;}
  const value=current.values[current.index],size=Buffer.byteLength(value.body);
  if(size>LIMITS.body){gap('body_too_large');current.index++;continue;}
  if(body+size>LIMITS.pageBody){reason='body_byte_budget';break;}
  if(totals.body_bytes+size>LIMITS.totalBody){reason='cumulative_budget';break;}
  body+=size;totals.body_bytes+=size;
  const match=regex?regex.exec(value.body):{index:0};
  if(!match){current.index++;continue;}
  const row=current.row,item={id:value.role+':'+row.id,turn_id:row.id,author:value.role,channel:row.route,source:value.source,
   trigger:value.source==='background_review'?'background_review':value.source==='system_notice'?'broker_generated':row.kind==='scheduled'?'scheduled':'conversation',
   time:new Date(Number(row.created)).toISOString(),time_basis:'turn_created',approximate:value.role==='main',
   delivery_status:typeof row.status==='string'?row.status.slice(0,48):'unknown',...clipped(value.body,match.index)};
  // [CC] Include parent cursor/diagnostic headroom; final JSON byte check is repeated in every process.
  if(bytes({...envelope(true),items:[...items,item]})>LIMITS.response-2048){reason='response_budget';break;}
  items.push(item);current.index++;
 }
 totals.pages++;totals.processing_ms=processing.settle();
 const terminal=totalExceeded()||reason==='cumulative_budget'||reason==='invalid_row';
 if(terminal&&!done)reason='cumulative_budget';
 if(sourceIdentity(root)!==identity)fail('source_changed');
 return boundedEnvelope(envelope(!done&&!terminal,terminal));
}
parentPort.on('message',command=>{
 try{
  if(command.op==='init'){
   query=command.query;root=command.root;filename=join(root,'.bernard/agent/tasks.sqlite');identity=sourceIdentity(root);
   db=new DatabaseSync(filename,{readOnly:true});db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=100;');
   if(db.prepare('PRAGMA journal_mode').get().journal_mode!=='wal')fail('wal_required');
   db.exec('BEGIN');db.prepare('SELECT rowid FROM main_turns LIMIT 1').get();
   send({stage:'compile'});compile(query.pattern,query.flags);
   if(sourceIdentity(command.root)!==identity)fail('source_changed');
   send({ready:true,identity,snapshot_at:Date.now()});
  }else if(command.op==='verify'){
   if(sourceIdentity(command.root)!==identity)fail('source_changed');send({verified:true});
  }else if(command.op==='page')send({page:page()});
  else if(command.op==='close'){db?.close();process.exit(0);}
  else fail('invalid_protocol');
 }catch(error){send({error:typeof error.code==='string'&&/^[a-z_]+$/.test(error.code)?error.code:'query_failed'});db?.close();process.exitCode=1;parentPort.close();}
});
