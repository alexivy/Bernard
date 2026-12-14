import {randomBytes} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {withheldReply} from './public-reply-filter.mjs';

export const ENGINE='direct-sqlite-u-v1';
export const DAY=86400000;
export const LIMITS=Object.freeze({
 page:10,text:2048,response:32768,request:8192,pattern:1024,
 payload:262144,body:262144,pageRows:1000,totalRows:10000,pages:32,
 lifetime:120000,maxCursors:32,
});
export const SOURCES=['user_input','main_reply','background_review','system_notice'] as const;

type ParsedSearch={
 op:'search';pattern?:string;flags:string;from:number;until:number;anchor:number;
 roles:string[];sources:string[];channels?:string[];limit:number;engine:string;order:string;
};
type ParsedInput=ParsedSearch|{op:'next';cursor:string}|{op:'close';cursor:string};
type CursorState={
 query:ParsedSearch;regex?:RegExp;upper:number;snapshotAt:number;deadline:number;
 pages:number;totalRows:number;
};

function fail(code:string):never{throw Object.assign(new Error(code),{code});}
function bytes(value:unknown){return Buffer.byteLength(JSON.stringify(value));}

export function checkedTime(value:unknown):number{
 if(typeof value!=='string'||value.length>40)fail('invalid_time');
 const m=/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.exec(value);
 if(!m)fail('invalid_time');
 const n=Date.parse(value),zone=m[8];
 const h=zone==='Z'?0:Number(zone.slice(1,3)),min=zone==='Z'?0:Number(zone.slice(4));
 if(h>23||min>59||Number(m[1])<1970||!Number.isSafeInteger(n))fail('invalid_time');
 const offset=zone==='Z'?0:(zone[0]==='-'?-1:1)*(h*60+min);
 const d=new Date(n+offset*60000);
 if([d.getUTCFullYear(),d.getUTCMonth()+1,d.getUTCDate(),d.getUTCHours(),d.getUTCMinutes(),d.getUTCSeconds()].some((x,i)=>x!==Number(m[i+1])))fail('invalid_time');
 return n;
}

export function publicHistoryChannel(value:unknown):value is string{
 return typeof value==='string'&&value.length>0&&!/[\x00\r\n]/.test(value)&&!/^(?:internal|a2a|upstream):/.test(value);
}

function selection(value:unknown,allowed:readonly string[]):string[]{
 if(value===undefined)return [...allowed];
 if(!Array.isArray(value)||!value.length||value.length>allowed.length||value.some(x=>!allowed.includes(String(x))))fail('invalid_filter');
 return [...new Set(value.map(String))].sort();
}

function channelSelection(value:unknown):string[]|undefined{
 if(value===undefined)return;
 if(!Array.isArray(value)||!value.length||value.length>16||value.some(x=>typeof x!=='string'||x.length>200||!publicHistoryChannel(x)))fail('invalid_filter');
 return [...new Set(value)].sort();
}

export function queryInput(input:any,now=Date.now()):ParsedInput{
 if(!input||typeof input!=='object'||Array.isArray(input)||bytes(input)>LIMITS.request)fail('invalid_query');
 if(Object.keys(input).some(k=>!['op','pattern','flags','from','until','roles','sources','channels','limit','cursor'].includes(k)))fail('invalid_query');
 if(input.op==='next'||input.op==='close'){
  if(Object.keys(input).some(k=>!['op','cursor'].includes(k))||typeof input.cursor!=='string'||!/^[a-f0-9]{48}$/.test(input.cursor))fail('invalid_cursor');
  return input.op==='next'?{op:'next',cursor:input.cursor}:{op:'close',cursor:input.cursor};
 }
 if(input.op!=='search'||input.cursor!==undefined)fail('invalid_query');
 const until=input.until===undefined?now:checkedTime(input.until);
 const from=input.from===undefined?until-7*DAY:checkedTime(input.from);
 if(until>now||from>=until||from<0)fail('invalid_time_range');
 if(until-from>31*DAY)fail('time_range_too_large');
 const {pattern}=input;
 if(pattern!==undefined&&(typeof pattern!=='string'||!pattern.trim()||Buffer.byteLength(pattern)>LIMITS.pattern))fail('invalid_pattern');
 if(pattern===undefined&&until-from>=DAY)fail('pattern_required');
 if(input.flags!==undefined&&(typeof input.flags!=='string'||input.flags.length>4||[...input.flags].some(x=>!'imsu'.includes(x))||new Set(input.flags).size!==input.flags.length))fail('unsupported_flags');
 if(pattern===undefined&&input.flags)fail('pattern_required');
 const flags=[...new Set((input.flags||'')+'u')].sort().join('');
 const limit=input.limit??10;
 if(!Number.isInteger(limit)||limit<1||limit>10)fail('invalid_page_size');
 return {op:'search',pattern,flags,from,until,anchor:now,roles:selection(input.roles,['user','main']),sources:selection(input.sources,SOURCES),
  channels:channelSelection(input.channels),limit,engine:ENGINE,order:'rowid_desc_user_then_main'};
}

function compileRegex(pattern:string|undefined,flags:string,spanMs:number):RegExp|undefined{
 if(pattern===undefined)return;
 let escaped=false,inClass=false,depth=0,groups=0,quantifiers=0;
 for(let i=0;i<pattern.length;i++){
  const c=pattern[i];
  if(escaped){if(!inClass&&(/[1-9]/.test(c)||c==='k'||c==='g'))fail('unsupported_pattern');escaped=false;continue;}
  if(c==='\\'){escaped=true;continue;}
  if(c==='['&&!inClass){inClass=true;continue;}
  if(c===']'&&inClass){inClass=false;continue;}
  if(inClass)continue;
  if(c==='('){if(pattern[i+1]==='?'&&pattern.slice(i+1,i+3)!=='?:')fail('unsupported_pattern');if(++depth>12||++groups>32)fail('pattern_complexity');}
  if(c===')')depth--;
  if('*+?{'.includes(c)&&++quantifiers>64)fail('pattern_complexity');
  if(c==='{'){
   const m=/^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(i));
   if(m&&(Number(m[1])>1000||m[2]&&Number(m[2])>1000))fail('pattern_complexity');
  }
 }
 let regex:RegExp;
 try{regex=new RegExp(pattern,flags);}catch{fail('invalid_pattern');}
 if(regex.test('')&&spanMs>=DAY)fail('pattern_matches_empty');
 return regex;
}

function clipped(text:string,index=0){
 let start=Math.max(0,index-160);
 if(start&&/[\uDC00-\uDFFF]/.test(text[start]))start--;
 let value=text.slice(start,start+LIMITS.text);
 while(Buffer.byteLength(value)>LIMITS.text)value=value.slice(0,-1);
 if(/[\uD800-\uDBFF]$/.test(value))value=value.slice(0,-1);
 return {text:value,text_truncated:start>0||value.length<text.length,text_offset_utf16:start,body_bytes:Buffer.byteLength(text)};
}

function extractMessages(row:any,payload:any,query:ParsedSearch){
 const values:{role:string;source:string;body:string}[]=[];
 if(payload&&typeof payload==='object'&&!Array.isArray(payload)){
  if(['prompt','attachment_prompt'].includes(payload.type)&&row.kind!=='scheduled'&&!Object.hasOwn(payload,'schedule')&&typeof payload.message==='string'&&payload.message.length)
   values.push({role:'user',source:'user_input',body:payload.message});
  if(typeof row.approved==='number'&&row.approved>0&&payload.decision&&typeof payload.decision==='object'&&!Array.isArray(payload.decision)&&payload.decision.send===true&&typeof payload.decision.message==='string'&&payload.decision.message.length&&(payload.publicReplyVersion===1||payload.decision.message.trim()!=='NO_REPLY')&&!withheldReply(row.kind,payload.decision.message,payload.publicReplyVersion)){
   const source=typeof payload.system_fault_of==='string'?'system_notice':row.kind==='review'?'background_review':'main_reply';
   values.push({role:'main',source,body:payload.decision.message});
  }
 }
 return values.filter(x=>query.roles.includes(x.role)&&query.sources.includes(x.source));
}

export class VisibleHistoryService {
 private db:DatabaseSync;
 private cursors=new Map<string,CursorState>();
 constructor(db:DatabaseSync){this.db=db;}

 private prune(now:number){
  for(const [key,state]of this.cursors)if(state.deadline<=now)this.cursors.delete(key);
  while(this.cursors.size>LIMITS.maxCursors)this.cursors.delete(this.cursors.keys().next().value!);
 }

 request(input:unknown,now=Date.now()):Record<string,unknown>{
  try{
   this.prune(now);
   const command=queryInput(input,now);
   if(command.op==='close'){
    this.cursors.delete(command.cursor);
    return {closed:true,read_only:true};
   }
   let state:CursorState;
   if(command.op==='next'){
    const existing=this.cursors.get(command.cursor);
    if(!existing||existing.deadline<=now)fail('invalid_or_expired_cursor');
    this.cursors.delete(command.cursor);
    state=existing;
   }else{
    const regex=compileRegex(command.pattern,command.flags,command.until-command.from);
    const maxRow=this.db.prepare('SELECT max(rowid) AS rid FROM main_turns').get();
    state={query:command,regex,upper:Number(maxRow?.rid||0),snapshotAt:now,deadline:now+LIMITS.lifetime,pages:0,totalRows:0};
   }

   const {query,regex}=state;
   const items:Record<string,unknown>[]=[];
   const gaps:Record<string,number>={};
   const gap=(r:string)=>{gaps[r]=(gaps[r]||0)+1;};
   let scanned=0,done=false,reason='page_limit';

   const batchStmt=this.db.prepare(
    'SELECT rowid AS rid,id,route,kind,status,created,approved,payload FROM main_turns WHERE rowid<=? AND created>=? AND created<? ORDER BY rowid DESC LIMIT ?'
   );

   while(items.length<query.limit){
    if(state.totalRows>=LIMITS.totalRows||state.pages>=LIMITS.pages){reason='cumulative_budget';break;}
    if(scanned>=LIMITS.pageRows){reason='scan_budget';break;}
    if(state.upper<1){done=true;reason='exhausted';break;}
    const batchSize=Math.min(100,LIMITS.pageRows-scanned);
    const rows=batchStmt.all(state.upper,query.from,query.until,batchSize) as any[];
    if(!rows.length){done=true;reason='exhausted';break;}

    let stoppedMidBatch=false;
    for(const row of rows){
     scanned++;state.totalRows++;
     const rid=Number(row.rid);
     if(!publicHistoryChannel(row.route)||(query.channels&&!query.channels.includes(row.route))){state.upper=rid-1;continue;}
     if(typeof row.payload!=='string'||Buffer.byteLength(row.payload)>LIMITS.payload){gap('payload_too_large');state.upper=rid-1;continue;}
     let parsed:any;
     try{parsed=JSON.parse(row.payload);}catch{gap('invalid_payload');state.upper=rid-1;continue;}
     const msgs=extractMessages(row,parsed,query);
     let rowOverflow=false;
     for(const value of msgs){
      if(items.length>=query.limit){rowOverflow=true;break;}
      if(Buffer.byteLength(value.body)>LIMITS.body){gap('body_too_large');continue;}
      const match=regex?regex.exec(value.body):{index:0};
      if(!match)continue;
      const item={
       id:value.role+':'+row.id,turn_id:row.id,author:value.role,channel:row.route,source:value.source,
       trigger:value.source==='background_review'?'background_review':value.source==='system_notice'?'broker_generated':row.kind==='scheduled'?'scheduled':'conversation',
       time:new Date(Number(row.created)).toISOString(),time_basis:'turn_created',approximate:value.role==='main',
       delivery_status:typeof row.status==='string'?row.status.slice(0,48):'unknown',
       ...clipped(value.body,match.index),
      };
      if(bytes({items:[...items,item]})>LIMITS.response-4096){reason='response_budget';rowOverflow=true;break;}
      items.push(item);
     }
     state.upper=rid-1;
     if(rowOverflow||items.length>=query.limit){stoppedMidBatch=true;break;}
    }
    if(stoppedMidBatch)break;
    if(rows.length<batchSize){done=true;reason='exhausted';break;}
   }

   state.pages++;
   const terminal=state.totalRows>=LIMITS.totalRows||state.pages>=LIMITS.pages;
   if(terminal&&!done)reason='cumulative_budget';
   const hasMore=!done&&!terminal&&state.upper>=1;
   let nextCursor:string|null=null;
   if(hasMore){
    nextCursor=randomBytes(24).toString('hex');
    this.cursors.set(nextCursor,state);
   }
   return {
    engine:ENGINE,order:query.order,time_basis:'turn_created',read_only:true,
    snapshot_at:new Date(state.snapshotAt).toISOString(),
    range:{from:new Date(query.from).toISOString(),until:new Date(query.until).toISOString(),anchor:new Date(query.anchor).toISOString(),boundary:'[from,until)'},
    coverage:{channels:query.channels??[],channel_scope:query.channels?'filtered':'all_instance_sources',source:'main_turns',unprocessed:{...gaps}},
    items,
    scan:{page_rows:scanned,total:{rows:state.totalRows,pages:state.pages},exhausted:done},
    incomplete:Object.keys(gaps).length>0||!['page_limit','exhausted'].includes(reason),
    reason,has_more:hasMore,terminal,next_cursor:nextCursor,
   };
  }catch(error:any){
   const code=typeof error?.code==='string'&&/^[a-z_]+$/.test(error.code)?error.code:'history_failed';
   return {
    error:code,read_only:true,engine:ENGINE,incomplete:true,next_cursor:null,
    recovery:code==='invalid_or_expired_cursor'?'Start a new search; the old cursor cannot be resumed.':'Narrow the range or correct the request.',
   };
  }
 }
}
