import {createHash} from 'node:crypto';

export type RuntimeRequest={profile?:string;model?:string;reasoning_level?:string};
export type RuntimeProfile={executor:string;connection_ref:string;model:string;reasoning:Record<string,unknown>;profile_digest:string};
export type RuntimeProfileCatalog={version:1;defaults:Record<string,string>;profiles:Record<string,RuntimeProfile>;catalog_digest:string};
export type RuntimeSnapshot={
 executor:string;connection_ref:string;requested:RuntimeRequest;requested_model:string|null;requested_reasoning:unknown;
 normalized_reasoning:unknown;resolved_model:string;resolved_native_reasoning:unknown;effective_reasoning:'unknown';effective_unknown:true;
 profile_id:string|null;profile_digest:string|null;binding_revision:number|null;operation_revision:string|null;
 adapter:{id:string;version:string};capability_summary:{model_override:boolean;reasoning_override:boolean;permission_effect:'none'};
 source_chain:string[];snapshot_digest:string
};
const profileId=/^[a-z][a-z0-9_-]{0,63}$/;
const remoteExecutorRe=/^remote:[a-z][a-z0-9_-]{0,63}:(codex-cli|claude-code|antigravity-cli|pi-subagents-sdk)$/;
const object=(value:unknown):value is Record<string,unknown>=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype;
const invalid=(code='runtime_profile_invalid'):never=>{throw Error(code);};
export function canonicalJson(value:unknown):string{
 if(Array.isArray(value))return '['+value.map(canonicalJson).join(',')+']';
 if(object(value))return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonicalJson(value[key])).join(',')+'}';
 return JSON.stringify(value);
}
export const canonicalDigest=(value:unknown)=>createHash('sha256').update(canonicalJson(value)).digest('hex');
const deepFreeze=<T>(value:T):T=>{if(value&&typeof value==='object'){Object.freeze(value);for(const item of Object.values(value as Record<string,unknown>))if(item&&typeof item==='object'&&!Object.isFrozen(item))deepFreeze(item);}return value;};
const secretKey=(key:string)=>/(?:api[_-]?key|token|secret|password|cookie|private[_-]?key|credential)/i.test(key);
function rejectSecrets(value:unknown){
 if(Array.isArray(value)){for(const item of value)rejectSecrets(item);return;}
 if(!object(value))return;
 for(const [key,item] of Object.entries(value)){if(secretKey(key))throw Error('runtime_profile_secret');rejectSecrets(item);}
}
export function validateRuntimeRequest(value:unknown):RuntimeRequest{
 if(!object(value)||Object.keys(value).some(key=>!['profile','model','reasoning_level'].includes(key)))invalid('runtime_request_invalid: 仅支持 profile，或一次性 model/reasoning_level。');
 const request=structuredClone(value) as RuntimeRequest;
 for(const key of ['profile','model','reasoning_level'] as const){const item=request[key];if(item!==undefined&&(typeof item!=='string'||!item.trim()||item.length>512))invalid(`runtime_request_invalid: ${key} 必须为非空字符串。`);}
 if(request.profile!==undefined&&(request.model!==undefined||request.reasoning_level!==undefined))invalid('runtime_request_invalid: profile 与 model/reasoning_level 互斥；一次性指定模型或推理等级时请省略 profile（或传 null）。');
 if(request.profile!==undefined&&!profileId.test(request.profile))invalid('runtime_request_invalid: profile 格式不合法。');
 return deepFreeze(request);
}
const executorAlias=(value:string)=>value==='pi'?'pi-subagents-sdk':value==='claude'?'claude-code':value==='codex'?'codex-cli':value==='agy'?'antigravity-cli':value;
function connectionAllowed(executor:string,connection:string){
 return executor==='pi-subagents-sdk'?/^pi:(?:main|branch)$/.test(connection):
  executor==='claude-code'?connection==='native:claude-code':
  executor==='codex-cli'?connection==='native:codex-cli':
  executor==='antigravity-cli'?connection==='native:antigravity-cli':false;
}
function normalizedReasoning(executor:string,reasoning:unknown):Record<string,unknown>{
 const value:Record<string,unknown>=reasoning===undefined?{}:object(reasoning)?reasoning:invalid('runtime_reasoning_unsupported');
 if(executor==='pi-subagents-sdk'||executor==='codex-cli'||executor==='antigravity-cli'){
  if(Object.keys(value).some(key=>key!=='level'))invalid('runtime_reasoning_unsupported');
  const level=value.level??'medium';
  const levels=executor==='pi-subagents-sdk'?['off','minimal','low','medium','high','xhigh']:
   executor==='codex-cli'?['minimal','low','medium','high','xhigh']:
   ['low','medium','high','xhigh','max'];
  if(typeof level!=='string'||!levels.includes(level))invalid('runtime_reasoning_unsupported');
  return {level};
 }
 if(executor==='claude-code'){
  if(Object.keys(value).some(key=>!['mode','effort','budget_tokens'].includes(key)))invalid('runtime_reasoning_unsupported');
  const mode=value.mode??'adaptive',effort=value.effort??'medium';
  if(!['adaptive','enabled','disabled'].includes(String(mode))||!['low','medium','high','xhigh','max'].includes(String(effort)))invalid('runtime_reasoning_unsupported');
  if(mode==='enabled'&&(!Number.isInteger(value.budget_tokens)||Number(value.budget_tokens)<=0))invalid('runtime_reasoning_unsupported');
  if(mode!=='enabled'&&value.budget_tokens!==undefined)invalid('runtime_reasoning_unsupported');
  return {mode,effort,...(mode==='enabled'?{budget_tokens:Number(value.budget_tokens)}:{})};
 }
 return invalid('runtime_executor_unsupported');
}
function nativeReasoning(executor:string,reasoning:Record<string,unknown>){
 if(executor==='pi-subagents-sdk')return {thinkingLevel:reasoning.level};
 if(executor==='codex-cli')return {reasoningEffort:reasoning.level};
 if(executor==='antigravity-cli')return {thoughtLevel:reasoning.level};
 if(executor==='claude-code')return {thinking:reasoning.mode==='enabled'?{type:'enabled',budgetTokens:reasoning.budget_tokens}:{type:reasoning.mode},effort:reasoning.effort};
 return invalid('runtime_executor_unsupported');
}
export function normalizeProfileCatalog(input:unknown):RuntimeProfileCatalog{
 rejectSecrets(input);
 const source=object(input)?input:invalid();
 if(source.version!==1||!object(source.defaults)||!object(source.profiles)||Object.keys(source).some(key=>!['version','defaults','profiles'].includes(key)))invalid();
 const rawDefaults=source.defaults as Record<string,unknown>,rawProfiles=source.profiles as Record<string,unknown>,profiles:Record<string,RuntimeProfile>={};
 for(const [id,rawValue] of Object.entries(rawProfiles)){
  if(!profileId.test(id))invalid();
  const raw=object(rawValue)?rawValue:invalid();
  if(Object.keys(raw).some(key=>!['executor','connection_ref','model','reasoning'].includes(key)))invalid();
  const executor=executorAlias(String(raw.executor||'')),connection_ref=String(raw.connection_ref||''),model=String(raw.model||'');
  if(!connectionAllowed(executor,connection_ref)||!model.trim()||model.length>512)invalid();
  const reasoning=normalizedReasoning(executor,raw.reasoning),body={executor,connection_ref,model,reasoning};
  profiles[id]=deepFreeze({...body,profile_digest:canonicalDigest(body)});
 }
 const defaults:Record<string,string>={};
 for(const [scope,idValue] of Object.entries(rawDefaults)){
  if(typeof idValue!=='string'||!profiles[idValue]||!/^branch:(?:pi-subagents-sdk|codex-cli|claude-code|antigravity-cli)$/.test(scope))invalid();
  defaults[scope]=String(idValue);
 }
 const body={version:1 as const,defaults,profiles};return deepFreeze({...body,catalog_digest:canonicalDigest(body)});
}
function defaultConnection(executor:string){return executor==='pi-subagents-sdk'?'pi:branch':executor==='claude-code'?'native:claude-code':executor==='codex-cli'?'native:codex-cli':executor==='antigravity-cli'?'native:antigravity-cli':invalid('runtime_executor_unsupported');}
function oneOffReasoning(executor:string,level:string|undefined){
 if(executor==='claude-code'){
  if(level===undefined)return {mode:'adaptive',effort:'medium'};
  if(!['low','medium','high','xhigh','max'].includes(level))invalid('runtime_reasoning_unsupported');
  return {mode:'adaptive',effort:level};
 }
 return normalizedReasoning(executor,{level:level??'medium'});
}
export function parseProjectedRuntimeCatalog(input:unknown):RuntimeProfileCatalog{
 rejectSecrets(input);
 const source=object(input)?input:invalid('runtime_projection_invalid');
 if(source.version!==1||source.schema_version!==1||!object(source.defaults)||!object(source.profiles)||!object(source.shadow)||typeof source.catalog_digest!=='string'||Object.keys(source).some(key=>!['version','schema_version','defaults','profiles','shadow','catalog_digest'].includes(key)))invalid('runtime_projection_invalid');
 const rawDefaults=source.defaults as Record<string,unknown>,rawProfiles=source.profiles as Record<string,unknown>;
 const body={version:source.version,schema_version:source.schema_version,defaults:rawDefaults,profiles:rawProfiles,shadow:source.shadow};
 if(canonicalDigest(body)!==source.catalog_digest)invalid('runtime_projection_digest_mismatch');
 const sourceProfiles:Record<string,unknown>={};
 for(const [id,rawValue] of Object.entries(rawProfiles)){
  const raw=object(rawValue)?rawValue:invalid('runtime_projection_invalid');
  if(typeof raw.profile_digest!=='string')invalid('runtime_projection_invalid');
  const {profile_digest:_,...profileSource}=raw;sourceProfiles[id]=profileSource;
 }
 const normalized=normalizeProfileCatalog({version:1,defaults:rawDefaults,profiles:sourceProfiles});
 for(const [id,profile] of Object.entries(normalized.profiles)){
  const raw=rawProfiles[id];if(!object(raw)||profile.profile_digest!==raw.profile_digest)invalid('runtime_projection_digest_mismatch');
 }
 return deepFreeze({...normalized,catalog_digest:source.catalog_digest as string});
}
export function parseRuntimeSnapshot(value:unknown):RuntimeSnapshot{
 const source=object(value)?value:invalid('runtime_snapshot_invalid');
 if(typeof source.snapshot_digest!=='string')invalid('runtime_snapshot_invalid');
 const {snapshot_digest,...body}=source;
 if(canonicalDigest(body)!==snapshot_digest)invalid('runtime_snapshot_digest_mismatch');
 return deepFreeze(structuredClone(source) as RuntimeSnapshot);
}
export function resolveRemoteRuntimeSnapshot(request:RuntimeRequest,executorId:string,context:{binding_revision?:number;operation_revision?:string;adapter_version?:string}={}):RuntimeSnapshot{
 const match=remoteExecutorRe.exec(executorId);
 if(!match)throw Error('runtime_executor_unsupported');
 const inner=match[1],raw=validateRuntimeRequest(request);
 const selectedProfileId=raw.profile??null;
 const model=raw.model||'';
 if(!selectedProfileId&&!model&&raw.reasoning_level===undefined)invalid('runtime_model_required');
 const reasoning=selectedProfileId||raw.reasoning_level===undefined?{}:oneOffReasoning(inner,raw.reasoning_level);
 const native=selectedProfileId||raw.reasoning_level===undefined?{}:nativeReasoning(inner,reasoning);
 const source=selectedProfileId?['remote-profile:'+selectedProfileId]:['remote-one-off'];
 const body={
  executor:executorId,connection_ref:'remote:'+inner,requested:raw,
  requested_model:raw.model??null,requested_reasoning:raw.reasoning_level??null,
  normalized_reasoning:reasoning,resolved_model:model||selectedProfileId||'',
  resolved_native_reasoning:native,effective_reasoning:'unknown' as const,effective_unknown:true as const,
  profile_id:selectedProfileId,profile_digest:null,
  binding_revision:context.binding_revision??null,operation_revision:context.operation_revision??null,
  adapter:{id:executorId,version:context.adapter_version??'v1'},
  capability_summary:{model_override:Boolean(model||selectedProfileId),reasoning_override:raw.reasoning_level!==undefined,permission_effect:'none' as const},
  source_chain:source,
 };
 return deepFreeze({...body,snapshot_digest:canonicalDigest(body)});
}
export function resolveRuntimeSnapshot(catalog:RuntimeProfileCatalog,request:RuntimeRequest|undefined,executorValue:string,context:{binding_revision?:number;operation_revision?:string;adapter_version?:string}={}):RuntimeSnapshot{
 const executor=executorAlias(executorValue),raw=request?validateRuntimeRequest(request):{};
 let profile:RuntimeProfile|undefined,selectedProfileId:string|null=null,reasoning:Record<string,unknown>,model:string,connection:string,source:string[];
 if(raw.profile!==undefined){
  profile=catalog.profiles[raw.profile];if(!profile)invalid('runtime_profile_unknown');
  selectedProfileId=raw.profile;if(profile.executor!==executor)invalid('runtime_executor_conflict');
  model=profile.model;connection=profile.connection_ref;reasoning=profile.reasoning;source=['catalog:'+catalog.catalog_digest,'profile:'+selectedProfileId+'@'+profile.profile_digest];
 }else{
  model=raw.model||'';if(!model)invalid('runtime_model_required');
  connection=defaultConnection(executor);reasoning=oneOffReasoning(executor,raw.reasoning_level);source=['one-off'];
 }
 const native=nativeReasoning(executor,reasoning),body={executor,connection_ref:connection,requested:raw,requested_model:raw.model??null,requested_reasoning:raw.reasoning_level??(profile?.reasoning??null),normalized_reasoning:reasoning,resolved_model:model,resolved_native_reasoning:native,effective_reasoning:'unknown' as const,effective_unknown:true as const,profile_id:selectedProfileId,profile_digest:profile?.profile_digest??null,binding_revision:context.binding_revision??null,operation_revision:context.operation_revision??null,adapter:{id:executor,version:context.adapter_version??'v1'},capability_summary:{model_override:true,reasoning_override:true,permission_effect:'none' as const},source_chain:source};
 return deepFreeze({...body,snapshot_digest:canonicalDigest(body)});
}
