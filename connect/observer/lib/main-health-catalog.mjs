import {DatabaseSync} from 'node:sqlite';
import {lstatSync,realpathSync} from 'node:fs';
import {resolve,join} from 'node:path';

/** Read-only projection of the broker's main-telemetry.sqlite. Nothing here writes; every failure degrades to "unavailable". */
export const SCHEMA_VERSION=1;
export const HEALTH_LIMITS=Object.freeze({page:100,defaultPage:50,minSamples:10,gapLongMs:30*60e3,missBelow:0.5,windows:{'24h':86400e3,'7d':604800e3,all:Infinity}});
const VERIFIED_APIS=['anthropic-messages','openai-responses'];
const KINDS=['user','scheduled','web_attachment','review'];
const SECTION_LABELS={preamble:'Main 前言',tools:'工具声明',rules:'规则',docs:'文档',cwd:'工作目录',bernard_memory:'记忆',bernard_main:'Main 规则',bernard_instance:'实例信息',bernard_runtime:'运行配置',bernard_notifications:'通知',bernard_public_reply:'公开回复'};
const fail=(code,message,status=503)=>Object.assign(new Error(message),{code,status});

// Whitelisted serialisation: only these columns ever leave the process.
const TURN_FIELDS=['turn_id','kind','steer_merged','outcome','created_ms','started_ms','prepared_ms','sent_ms','first_token_ms','first_text_ms','first_tool_call_ms','settled_ms','approved_ms',
 'queue_wait_ms','prepare_ms','first_ttft_ms','model_calls_total_ms','tool_exec_total_ms','settle_ms','total_ms','model_call_count','tool_count','tool_error_count','compaction_count','retry_count',
 'usage_sum_input','usage_sum_output','usage_sum_cache_read','usage_sum_cache_write','usage_first_input','usage_first_output','usage_first_cache_read','usage_first_cache_write',
 'hit_rate_first','hit_rate_sum','hit_rate_reason','api','provider','model_id','thinking_level','preamble_hash','tools_hash','sections','first_after_restart','compaction_since_last_turn','checkpoint_after_prev',
 'est_context_tokens','context_window','composition','top_tools','quality','gap_before'];
const CALL_FIELDS=['seq','input','output','cache_read','cache_write','reasoning','total_tokens','duration_ms','ttft_ms','stop_reason','api','provider','model_id'];
const json=(text,fallback=null)=>{if(text===null||text===undefined)return fallback;try{return JSON.parse(text);}catch{return fallback;}};
const pick=(row,fields)=>Object.fromEntries(fields.map(name=>[name,row[name]??null]));

const median=values=>{if(!values.length)return null;const s=[...values].sort((a,b)=>a-b),m=s.length>>1;return s.length%2?s[m]:(s[m-1]+s[m])/2;};
const p90=values=>{if(values.length<HEALTH_LIMITS.minSamples)return null;const s=[...values].sort((a,b)=>a-b);return s[Math.ceil(.9*s.length)-1];};
const mean=values=>values.length?values.reduce((a,b)=>a+b,0)/values.length:null;
const stat=(values,total)=>({n:values.length,total,few:values.length<HEALTH_LIMITS.minSamples,median:median(values),p90:p90(values)});
const num=v=>typeof v==='number'&&Number.isFinite(v);

const isUserKind=kind=>kind==='user'||kind==='web_attachment';
/** Derive per-turn flags that need the previous turn in the same scope. Rows must be ordered oldest → newest. */
function derive(rows){
 const out=[];const prevByScope=new Map();
 for(const row of rows){
  const scope=row.scope_key??'';
  const prev=prevByScope.get(scope)||null;
  const sections=json(row.sections,null),prevSections=prev?json(prev.sections,null):null;
  const comparable=!!prev&&!!sections&&!!prevSections&&!row.first_after_restart&&!row.gap_before;
  let changed=null,first=null;
  if(comparable){
   const before=new Map(prevSections.map(([name,hash])=>[name,hash]));
   const after=new Map(sections.map(([name,hash])=>[name,hash]));
   const changedSet=new Set();
   for(const [name,hash] of sections)if(before.get(name)!==hash)changedSet.add(name);
   for(const [name] of prevSections)if(!after.has(name))changedSet.add(name);
   changed=[...changedSet];
   const max=Math.max(prevSections.length,sections.length);
   for(let i=0;i<max;i++){
    const p=prevSections[i],c=sections[i];
    if(!p||!c||p[0]!==c[0]||p[1]!==c[1]){first=p&&!after.has(p[0])?p[0]:c?.[0]??p?.[0]??null;break;}
   }
  }
  const sameKind=!!prev&&!row.gap_before&&!row.first_after_restart;
  const gap=prev&&num(row.created_ms)&&num(prev.approved_ms)?Math.max(0,row.created_ms-prev.approved_ms):null;
  out.push({...row,_changed:changed,_first:first,_comparable:comparable,
   _toolsChanged:sameKind&&prev.tools_hash&&row.tools_hash?prev.tools_hash!==row.tools_hash:null,
   _modelChanged:sameKind&&prev.model_id&&row.model_id?prev.model_id!==row.model_id:null,
   _thinkingChanged:sameKind&&prev.thinking_level&&row.thinking_level?prev.thinking_level!==row.thinking_level:null,
   _gap:gap});
  prevByScope.set(scope,row);
 }
 return out;
}
const isMiss=row=>num(row.hit_rate_first)&&row.hit_rate_first<HEALTH_LIMITS.missBelow;
/** Single primary cause, ordered. Other present factors are returned separately as confounders. */
export function attribute(row){
 const factors=[];
 if(row.compaction_since_last_turn===1)factors.push('compaction');
 if(row._first)factors.push('section:'+row._first);
 if(row._toolsChanged)factors.push('tools');
 if(row._modelChanged||row._thinkingChanged)factors.push('model');
 if(num(row._gap)&&row._gap>HEALTH_LIMITS.gapLongMs)factors.push('gap');
 if(row.first_after_restart===1)factors.push('restart');
 if(!isMiss(row))return {cause:null,confounders:factors};
 if(factors.length)return {cause:factors[0],confounders:factors.slice(1)};
 return {cause:row._comparable?'unknown':'nodata',confounders:[]};
}
const view=row=>{
 const {cause,confounders}=attribute(row);
 const base=pick(row,TURN_FIELDS);
 base.sections=json(row.sections,null);base.composition=json(row.composition,null);base.top_tools=json(row.top_tools,null);
 return {...base,changed_sections:row._changed,first_changed_section:row._first,comparable:row._comparable,tools_changed:row._toolsChanged,model_changed:row._modelChanged,thinking_changed:row._thinkingChanged,
  gap_since_prev_ms:row._gap,context_percent:num(row.est_context_tokens)&&num(row.context_window)&&row.context_window>0?row.est_context_tokens/row.context_window:null,miss:isMiss(row),cause,confounders};
};

export function createMainHealthCatalog(instanceRoot){
 let root=null;try{if(typeof instanceRoot==='string'&&instanceRoot)root=realpathSync(resolve(instanceRoot));}catch{root=null;}
 const filename=root?join(root,'.bernard/agent/main-telemetry.sqlite'):null;
 let db,initial,closed=false;
 const unavailable=()=>fail('OBSERVER_MAIN_HEALTH_UNAVAILABLE','暂无体检数据。');
 function guarded(){
  try{
   if(!root)throw 0;
   for(const part of ['.bernard','.bernard/agent']){const target=join(root,part),info=lstatSync(target);if(info.isSymbolicLink()||!info.isDirectory()||realpathSync(target)!==target)throw 0;}
   const info=lstatSync(filename);if(info.isSymbolicLink()||!info.isFile()||info.nlink!==1||realpathSync(filename)!==filename)throw 0;
   return info;
  }catch{return null;}
 }
 function read(operation){
  if(closed)throw fail('OBSERVER_MAIN_HEALTH_CLOSED','体检连接已关闭。');
  const current=guarded();if(!current){db?.close();db=undefined;throw unavailable();}
  if(initial&&(current.dev!==initial.dev||current.ino!==initial.ino)){db?.close();db=undefined;initial=undefined;}
  if(!db){
   try{
    db=new DatabaseSync(filename,{readOnly:true});db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=100;');
    const version=db.prepare('SELECT version FROM schema_version LIMIT 1').get();
    if(version?.version!==SCHEMA_VERSION)throw fail('OBSERVER_MAIN_HEALTH_SCHEMA_UNAVAILABLE','体检库版本不兼容。');
    initial=current;
   }catch(error){try{db?.close();}catch{}db=undefined;if(error.code?.startsWith('OBSERVER_'))throw error;throw unavailable();}
  }
  try{return operation(db);}
  catch(error){
   if(error.code?.startsWith('OBSERVER_'))throw error;
   if(/busy|locked/i.test(error.message||''))throw fail('OBSERVER_MAIN_HEALTH_BUSY','体检库暂时忙，请稍后刷新。');
   try{db.close();}catch{}db=undefined;throw fail('OBSERVER_MAIN_HEALTH_SCHEMA_UNAVAILABLE','体检库结构不可读取。');
  }
 }
 const windowRows=(database,window,now)=>{
  const span=HEALTH_LIMITS.windows[window];if(span===undefined)throw fail('OBSERVER_INVALID_WINDOW','时间窗只能是 24h、7d 或 all。',400);
  const since=span===Infinity?0:now-span;
  // Include the latest row just before the window per scope so the first in-window turn of each scope can still be compared.
  const rows=database.prepare('SELECT * FROM main_turn_metrics WHERE created_ms>=? ORDER BY created_ms,rowid').all(since);
  const before=span===Infinity?[]:database.prepare(`SELECT m.* FROM main_turn_metrics m WHERE m.rowid IN (
   SELECT rowid FROM (SELECT rowid, ROW_NUMBER() OVER (PARTITION BY COALESCE(scope_key,'') ORDER BY created_ms DESC, rowid DESC) AS rn FROM main_turn_metrics WHERE created_ms<?) WHERE rn=1
  ) ORDER BY m.created_ms,m.rowid`).all(since);
  const derived=derive([...before,...rows]);return derived.slice(before.length);
 };
 return {
  summary({window='24h',now=Date.now()}={}){return read(database=>{
   const all=windowRows(database,window,now),users=all.filter(row=>isUserKind(row.kind));
   const gapsRows=database.prepare('SELECT at_ms,dropped_count,reason FROM telemetry_gaps ORDER BY at_ms DESC LIMIT 50').all();
   const span=HEALTH_LIMITS.windows[window],since=span===Infinity?0:now-span;
   const holes=gapsRows.filter(g=>g.at_ms>=since).reduce((a,g)=>a+g.dropped_count,0);
   const hit=users.filter(row=>num(row.hit_rate_first));
   const weighted=(()=>{const rated=users.filter(row=>row.hit_rate_reason==='ok'&&num(row.usage_sum_cache_read));let a=0,b=0;for(const row of rated){a+=row.usage_sum_cache_read;b+=row.usage_sum_input+row.usage_sum_cache_read+row.usage_sum_cache_write;}return rated.length&&b>0?a/b:null;})();
   const pct=users.map(row=>view(row).context_percent).filter(num);
   const phases=['queue_wait_ms','prepare_ms','first_ttft_ms','model_calls_total_ms','tool_exec_total_ms','settle_ms'];
   const phaseMean=Object.fromEntries(phases.map(name=>[name,mean(users.map(row=>row[name]).filter(num))]));
   const totals=users.map(row=>row.total_ms).filter(num);
   const toFirst=users.map(row=>num(row.queue_wait_ms)&&num(row.prepare_ms)&&num(row.first_ttft_ms)?row.queue_wait_ms+row.prepare_ms+row.first_ttft_ms:null).filter(num);
   const causes={};let misses=0;
   for(const row of users){if(isMiss(row)){misses++;const key=attribute(row).cause;causes[key]=(causes[key]||0)+1;}}
   const composition={system:0,summary:0,dialog:0,tool:0,other:0};let compTotal=0;const tools=new Map();
   for(const row of users){const c=json(row.composition,null);if(c)for(const key of Object.keys(composition)){composition[key]+=c[key]||0;compTotal+=c[key]||0;}
    for(const t of json(row.top_tools,[])||[]){const item=tools.get(t.n)||{tokens:0,calls:0};item.tokens+=t.t;item.calls+=t.c;tools.set(t.n,item);}}
   const strip=users.slice(-50).map(row=>({id:row.turn_id,hit:num(row.hit_rate_first)?row.hit_rate_first:null,reason:row.hit_rate_reason,miss:isMiss(row)}));
   return {window,total:all.length,user:users.length,
    hit:{...stat(hit.map(row=>row.hit_rate_first),users.length),weighted,no_usage:users.filter(row=>row.hit_rate_reason==='no_usage').length,unverified_api:users.filter(row=>row.hit_rate_reason==='unverified_api').length},
    context:{...stat(pct,users.length),max:pct.length?Math.max(...pct):null,over80:pct.filter(v=>v>=0.8).length,compacted:users.filter(row=>row.compaction_since_last_turn===1).length,compaction_unknown:users.filter(row=>row.compaction_since_last_turn===2).length},
    wait:{to_first_token:stat(toFirst,users.length),to_approval:stat(totals,users.length),steer_merged:users.filter(row=>row.steer_merged===1).length},
    causes:{miss:misses,judged:hit.length,items:causes},phases:{mean:phaseMean,total_mean:mean(totals),samples:totals.length},
    composition:compTotal?Object.fromEntries(Object.entries(composition).map(([k,v])=>[k,v/compTotal])):null,
    top_tools:[...tools].sort((a,b)=>b[1].tokens-a[1].tokens).slice(0,5).map(([name,v])=>({name,...v})),strip,holes,
    verified_apis:VERIFIED_APIS,section_labels:SECTION_LABELS};
  });},
  turns({limit,cursor,kind,miss,compacted,cause,window='all',now=Date.now()}={}){return read(database=>{
   const size=Math.min(HEALTH_LIMITS.page,Math.max(1,Number.isSafeInteger(limit)?limit:HEALTH_LIMITS.defaultPage));
   if(kind&&!KINDS.includes(kind))throw fail('OBSERVER_INVALID_FILTER','类型筛选无效。',400);
   let after=null;
   if(cursor){const m=/^(\d{1,16}):(\d{1,12})$/.exec(String(cursor));if(!m)throw fail('OBSERVER_INVALID_CURSOR','翻页游标无效。',400);after={created:Number(m[1]),rowid:Number(m[2])};}
   const all=windowRows(database,window,now);
   // rowid lives on the raw row: re-read it for stable cursors.
   const ids=new Map(database.prepare('SELECT turn_id,rowid AS _rowid FROM main_turn_metrics').all().map(r=>[r.turn_id,r._rowid]));
   const wanted=all.filter(row=>(!kind||(kind==='user'?isUserKind(row.kind):row.kind===kind))&&(!miss||isMiss(row))&&(!compacted||row.compaction_since_last_turn===1)&&(!cause||attribute(row).cause===cause))
    .map(row=>({row,rowid:ids.get(row.turn_id)??0})).sort((a,b)=>b.row.created_ms-a.row.created_ms||b.rowid-a.rowid);
   const start=after?wanted.findIndex(item=>item.row.created_ms<after.created||item.row.created_ms===after.created&&item.rowid<after.rowid):0;
   const page=start<0?[]:wanted.slice(start,start+size);
   const last=page.at(-1);
   return {turns:page.map(({row})=>view(row)),total:wanted.length,next_cursor:last&&start+size<wanted.length?`${last.row.created_ms}:${last.rowid}`:null};
  });},
  turn(id){return read(database=>{
   if(!/^[A-Za-z0-9._:-]{1,128}$/.test(String(id)))throw fail('OBSERVER_INVALID_ID','轮次编号无效。',400);
   const target=database.prepare('SELECT * FROM main_turn_metrics WHERE turn_id=?').get(id);
   if(!target)throw fail('OBSERVER_NOT_FOUND','没有找到这轮体检记录。',404);
   const prev=database.prepare("SELECT * FROM main_turn_metrics WHERE COALESCE(scope_key,'')=COALESCE(?,'') AND (created_ms<? OR created_ms=? AND rowid<(SELECT rowid FROM main_turn_metrics WHERE turn_id=?)) ORDER BY created_ms DESC,rowid DESC LIMIT 1").get(target.scope_key??null,target.created_ms,target.created_ms,id);
   const derived=derive(prev?[prev,target]:[target]).at(-1);
   const calls=database.prepare('SELECT * FROM main_call_metrics WHERE turn_id=? ORDER BY seq LIMIT 200').all(id).map(row=>pick(row,CALL_FIELDS));
   return {turn:view(derived),calls,section_labels:SECTION_LABELS};
  });},
  close(){closed=true;try{db?.close();}catch{}db=undefined;},
 };
}
