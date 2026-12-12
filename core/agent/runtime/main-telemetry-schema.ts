import {createHash} from 'node:crypto';

/** Shared contract of the main health telemetry: column whitelist, value validators and the strict child line parser.
 * Nothing here accepts free text. Every stored value is a number, a short enum, a short hash or a whitelisted identifier. */
export const TELEMETRY_SCHEMA_VERSION=1;
export const CHILD_PREFIX='[BERNARD_MAIN_TELEMETRY]';
export const CHILD_LINE_MAX_BYTES=4096;
export const TELEMETRY_FILE='main-telemetry.sqlite';
export const LIMITS=Object.freeze({retentionDays:30,turns:5000,calls:20000,queue:256,pruneEvery:50});

const ENABLED=new Set(['1','true','on','yes']);
/** Default OFF: only an explicit opt-in value enables collection. */
export const telemetryEnabled=(env:NodeJS.ProcessEnv=process.env)=>ENABLED.has(String(env.BERNARD_MAIN_TELEMETRY??'').trim().toLowerCase());
export function retentionDays(env:NodeJS.ProcessEnv=process.env){
 const value=Number(env.BERNARD_MAIN_TELEMETRY_RETENTION_DAYS);
 return Number.isFinite(value)&&value>=1&&value<=3650?Math.floor(value):LIMITS.retentionDays;
}

export const TURN_ID=/^[A-Za-z0-9._:-]{1,128}$/;
export const TOOL_NAME=/^[A-Za-z0-9_.:-]{1,64}$/;
export const SECTION_NAME=/^[A-Za-z0-9_.:-]{1,48}$/;
export const HASH12=/^[0-9a-f]{12}$/;
const IDENT=/^[A-Za-z0-9_.:/@+-]{1,128}$/;
const API=/^[A-Za-z0-9_.:-]{1,64}$/;
const LEVEL=/^[a-z]{2,16}$/;

export const KINDS=['user','scheduled','web_attachment','review'] as const;
export const OUTCOMES=['approved','suppressed','failed','cancelled'] as const;
export const HIT_REASONS=['ok','unverified_api','no_usage'] as const;
export const STOP_REASONS=['stop','length','toolUse','error','aborted','other'] as const;
export const CHECKPOINTS=['prepared','CHECKPOINT_BELOW_THRESHOLD','CHECKPOINT_FAILURE_COOLDOWN','CHECKPOINT_NOT_ENOUGH_HISTORY','CHECKPOINT_NO_MESSAGES','CHECKPOINT_SOURCE_CHANGED','CHECKPOINT_MODEL_UNAVAILABLE','CHECKPOINT_CLOSED','unknown'] as const;
export const GAP_REASONS=['queue_overflow','write_failed','invalid_row','child_rejected'] as const;
/** Hit rate is only computed where the usage field semantics have been verified. */
export const HIT_RATE_APIS=Object.freeze(['anthropic-messages','openai-responses']);
export const QUALITY={usageReported:1,childLine:2,writeDegraded:4} as const;

export type Check=(value:unknown)=>boolean;
const isInt=(max:number,min=0):Check=>v=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=min&&v<=max;
const isReal:Check=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0&&v<=1;
const isEnum=(list:readonly string[]):Check=>v=>typeof v==='string'&&list.includes(v);
const isRe=(re:RegExp):Check=>v=>typeof v==='string'&&re.test(v);
export const BIG=1e12;

const intArray=(v:unknown,length:number)=>Array.isArray(v)&&v.length===length&&v.every(isInt(BIG));
export const validSections:Check=v=>{
 if(typeof v!=='string'||v.length>1024)return false;
 try{const parsed=JSON.parse(v);return Array.isArray(parsed)&&parsed.length<=16&&parsed.every(item=>Array.isArray(item)&&item.length===2&&isRe(SECTION_NAME)(item[0])&&isRe(HASH12)(item[1]));}catch{return false;}
};
export const validComposition:Check=v=>{
 if(typeof v!=='string'||v.length>200)return false;
 try{const parsed=JSON.parse(v);return !!parsed&&typeof parsed==='object'&&!Array.isArray(parsed)&&Object.keys(parsed).sort().join()==='dialog,other,summary,system,tool'&&Object.values(parsed).every(isInt(BIG));}catch{return false;}
};
export const validTopTools:Check=v=>{
 if(typeof v!=='string'||v.length>600)return false;
 try{const parsed=JSON.parse(v);return Array.isArray(parsed)&&parsed.length<=5&&parsed.every(item=>!!item&&typeof item==='object'&&Object.keys(item).sort().join()==='c,n,t'&&isRe(TOOL_NAME)(item.n)&&isInt(1e6)(item.c)&&isInt(BIG)(item.t));}catch{return false;}
};
void intArray;

export type Column={name:string;type:'INTEGER'|'REAL'|'TEXT';nullable:boolean;check:Check;pk?:boolean};
const col=(name:string,type:Column['type'],check:Check,nullable=true,pk=false):Column=>({name,type,check,nullable,pk});
const ms=(name:string)=>col(name,'INTEGER',isInt(8.64e15));
const dur=(name:string)=>col(name,'INTEGER',isInt(8.64e15));
const count=(name:string,max=1e6)=>col(name,'INTEGER',isInt(max),false);
const tok=(name:string)=>col(name,'INTEGER',isInt(BIG));

export const TURN_COLUMNS:Column[]=[
 col('turn_id','TEXT',isRe(TURN_ID),false,true),col('kind','TEXT',isEnum(KINDS),false),col('scope_key','TEXT',isRe(HASH12)),
 col('steer_merged','INTEGER',isInt(1),false),col('outcome','TEXT',isEnum(OUTCOMES)),
 ms('created_ms'),ms('started_ms'),ms('prepared_ms'),ms('sent_ms'),ms('first_token_ms'),ms('first_text_ms'),ms('first_tool_call_ms'),ms('settled_ms'),ms('approved_ms'),
 dur('queue_wait_ms'),dur('prepare_ms'),dur('first_ttft_ms'),dur('model_calls_total_ms'),dur('tool_exec_total_ms'),dur('settle_ms'),dur('total_ms'),
 count('model_call_count'),count('tool_count'),count('tool_error_count'),count('compaction_count'),count('retry_count'),
 tok('usage_sum_input'),tok('usage_sum_output'),tok('usage_sum_cache_read'),tok('usage_sum_cache_write'),
 tok('usage_first_input'),tok('usage_first_output'),tok('usage_first_cache_read'),tok('usage_first_cache_write'),
 col('hit_rate_first','REAL',isReal),col('hit_rate_sum','REAL',isReal),col('hit_rate_reason','TEXT',isEnum(HIT_REASONS),false),
 col('api','TEXT',isRe(API)),col('provider','TEXT',isRe(IDENT)),col('model_id','TEXT',isRe(IDENT)),col('thinking_level','TEXT',isRe(LEVEL)),
 col('preamble_hash','TEXT',isRe(HASH12)),col('tools_hash','TEXT',isRe(HASH12)),col('sections','TEXT',validSections),
 col('first_after_restart','INTEGER',isInt(1)),col('compaction_since_last_turn','INTEGER',isInt(2)),col('checkpoint_after_prev','TEXT',isEnum(CHECKPOINTS)),
 tok('est_context_tokens'),tok('context_window'),col('composition','TEXT',validComposition),col('top_tools','TEXT',validTopTools),
 col('quality','INTEGER',isInt(7),false),count('gap_before',1e9),
];
export const CALL_COLUMNS:Column[]=[
 col('turn_id','TEXT',isRe(TURN_ID),false,true),col('seq','INTEGER',isInt(10000),false,true),
 tok('input'),tok('output'),tok('cache_read'),tok('cache_write'),tok('reasoning'),tok('total_tokens'),dur('duration_ms'),dur('ttft_ms'),
 col('stop_reason','TEXT',isEnum(STOP_REASONS)),col('api','TEXT',isRe(API)),col('provider','TEXT',isRe(IDENT)),col('model_id','TEXT',isRe(IDENT)),
];
export const GAP_COLUMNS:Column[]=[
 col('at_ms','INTEGER',isInt(8.64e15),false),col('dropped_count','INTEGER',isInt(1e9),false),col('reason','TEXT',isEnum(GAP_REASONS),false),
];
export const TABLES={main_turn_metrics:TURN_COLUMNS,main_call_metrics:CALL_COLUMNS,telemetry_gaps:GAP_COLUMNS} as const;

export const ddl=(name:keyof typeof TABLES)=>{
 const columns=TABLES[name],keys=columns.filter(c=>c.pk).map(c=>c.name);
 const body=columns.map(c=>`${c.name} ${c.type}${c.nullable?'':' NOT NULL'}${c.pk&&keys.length===1?' PRIMARY KEY':''}`);
 if(name==='telemetry_gaps')body.unshift('id INTEGER PRIMARY KEY AUTOINCREMENT');
 if(keys.length>1)body.push(`PRIMARY KEY(${keys.join(',')})`);
 return `CREATE TABLE IF NOT EXISTS ${name}(${body.join(',')})`;
};

/** Returns a value only if it passes the column check, otherwise null. Non-nullable invalid values reject the row. */
export function sanitizeRow(columns:Column[],row:Record<string,unknown>):unknown[]|undefined{
 const out:unknown[]=[];
 for(const column of columns){
  const value=row[column.name];
  if(value===undefined||value===null){if(!column.nullable)return;out.push(null);continue;}
  if(!column.check(value)){if(!column.nullable)return;out.push(null);continue;}
  out.push(value);
 }
 return out;
}

// ---- stable hashing ----
export function canonicalJson(value:unknown):string{
 if(value===null||typeof value!=='object')return JSON.stringify(value)??'null';
 if(Array.isArray(value))return '['+value.map(item=>canonicalJson(item===undefined?null:item)).join(',')+']';
 const record=value as Record<string,unknown>;
 return '{'+Object.keys(record).filter(key=>record[key]!==undefined&&typeof record[key]!=='function').sort().map(key=>JSON.stringify(key)+':'+canonicalJson(record[key])).join(',')+'}';
}
export const shortHash=(text:string)=>createHash('sha256').update(text).digest('hex').slice(0,12);

// ---- derived metrics ----
export type Usage={input:number;output:number;cacheRead:number;cacheWrite:number};
export function hitRate(api:string|undefined,usage:Usage|undefined):{rate:number|null;reason:typeof HIT_REASONS[number]}{
 if(!usage)return {rate:null,reason:'no_usage'};
 if(!api||!HIT_RATE_APIS.includes(api))return {rate:null,reason:'unverified_api'};
 const total=usage.input+usage.cacheRead+usage.cacheWrite;
 if(!(total>0))return {rate:null,reason:'no_usage'};
 return {rate:usage.cacheRead/total,reason:'ok'};
}

// ---- strict child line ----
export type ChildTelemetry={turn_id:string;preamble_hash:string|null;tools_hash:string|null;sections:string|null;thinking_level:string|null;first_after_restart:number;compaction_since_last_turn:number;checkpoint_after_prev:string;est_context_tokens:number|null;context_window:number|null;composition:string|null;top_tools:string|null};
const CHILD_KEYS=['v','turn_id','preamble_hash','tools_hash','sections','thinking_level','first_after_restart','compaction_since_last_turn','checkpoint_after_prev','est_context_tokens','context_window','composition','top_tools'] as const;
const nullable=(check:Check)=>(v:unknown)=>v===null||check(v);

/** Parse and strictly validate one `[BERNARD_MAIN_TELEMETRY]` stderr line. Any deviation (extra/missing key, wrong type, oversize) rejects the whole line. */
export function parseChildLine(line:string):ChildTelemetry|undefined{
 if(typeof line!=='string'||!line.startsWith(CHILD_PREFIX))return;
 const text=line.slice(CHILD_PREFIX.length);
 if(Buffer.byteLength(line)>CHILD_LINE_MAX_BYTES||/[\r\n]/.test(text))return;
 let value:any;try{value=JSON.parse(text);}catch{return;}
 if(!value||typeof value!=='object'||Array.isArray(value))return;
 const keys=Object.keys(value);
 if(keys.length!==CHILD_KEYS.length||!CHILD_KEYS.every(key=>Object.hasOwn(value,key)))return;
 if(value.v!==1||!isRe(TURN_ID)(value.turn_id))return;
 const checks:Record<string,(v:unknown)=>boolean>={
  preamble_hash:nullable(isRe(HASH12)),tools_hash:nullable(isRe(HASH12)),thinking_level:nullable(isRe(LEVEL)),
  first_after_restart:isInt(1),compaction_since_last_turn:isInt(2),checkpoint_after_prev:isEnum(CHECKPOINTS),
  est_context_tokens:nullable(isInt(BIG)),context_window:nullable(isInt(BIG)),
 };
 for(const [key,check] of Object.entries(checks))if(!check(value[key]))return;
 // Structured columns travel as arrays/objects on the wire and are stored as short JSON text.
 const structured=(raw:unknown,check:Check)=>{if(raw===null)return null;const text=JSON.stringify(raw);return check(text)?text:undefined;};
 const sections=structured(value.sections,validSections),composition=structured(value.composition,validComposition),top=structured(value.top_tools,validTopTools);
 if(sections===undefined||composition===undefined||top===undefined)return;
 return {turn_id:value.turn_id,preamble_hash:value.preamble_hash,tools_hash:value.tools_hash,sections,thinking_level:value.thinking_level,first_after_restart:value.first_after_restart,
  compaction_since_last_turn:value.compaction_since_last_turn,checkpoint_after_prev:value.checkpoint_after_prev,est_context_tokens:value.est_context_tokens,context_window:value.context_window,composition,top_tools:top};
}
