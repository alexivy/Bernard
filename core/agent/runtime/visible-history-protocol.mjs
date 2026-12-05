/** Versioned, bounded user-visible history protocol. No user regex executes here. */
export const ENGINE='isolated-js-u-v1';
export const DAY=86400000;
export const LIMITS=Object.freeze({page:10,text:2048,response:32768,request:8192,pattern:1024,
 payload:262144,body:262144,pageRows:1000,pageRaw:4194304,pageBody:4194304,
 totalRows:10000,totalRaw:16777216,totalBody:16777216,pages:32,
 lifetime:120000,startup:2000,compile:150,item:200,pageTime:1500,totalTime:10000,concurrent:2,starts:8,
 observedRssKiB:262144,rssPoll:250});
export const SOURCES=['user_input','main_reply','background_review','system_notice'];
export function fail(code){throw Object.assign(new Error(code),{code});}
export function bytes(value){return Buffer.byteLength(JSON.stringify(value));}
export function checkedTime(value){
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
function selection(value,allowed){
 if(value===undefined)return [...allowed];
 if(!Array.isArray(value)||!value.length||value.length>allowed.length||value.some(x=>!allowed.includes(x)))fail('invalid_filter');
 return [...new Set(value)].sort();
}
export function publicHistoryChannel(value){
 return typeof value==='string'&&value.length>0&&!/[\x00\r\n]/.test(value)&&!/^(?:internal|a2a|upstream):/.test(value);
}
function channelSelection(value){
 if(value===undefined)return;
 if(!Array.isArray(value)||!value.length||value.length>16||value.some(x=>typeof x!=='string'||x.length>200||!publicHistoryChannel(x)))fail('invalid_filter');
 return [...new Set(value)].sort();
}
export function queryInput(input,now=Date.now()){
 if(!input||typeof input!=='object'||Array.isArray(input)||bytes(input)>LIMITS.request)fail('invalid_query');
 if(Object.keys(input).some(k=>!['op','pattern','flags','from','until','roles','sources','channels','limit','cursor'].includes(k)))fail('invalid_query');
 if(input.op==='next'||input.op==='close'){
  if(Object.keys(input).some(k=>!['op','cursor'].includes(k))||typeof input.cursor!=='string'||!/^[a-f0-9]{48}$/.test(input.cursor))fail('invalid_cursor');
  return {op:input.op,cursor:input.cursor};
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
 const limit=input.limit??10;if(!Number.isInteger(limit)||limit<1||limit>10)fail('invalid_page_size');
 return {op:'search',pattern,flags,from,until,anchor:now,roles:selection(input.roles,['user','main']),sources:selection(input.sources,SOURCES),
  channels:channelSelection(input.channels),limit,engine:ENGINE,order:'rowid_desc_user_then_main'};
}
export function boundedEnvelope(value){
 if(bytes(value)>LIMITS.response)fail('response_budget_exceeded');
 return value;
}
