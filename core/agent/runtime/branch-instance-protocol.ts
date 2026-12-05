import {createHash,timingSafeEqual} from 'node:crypto';
import {existsSync,lstatSync,readFileSync,realpathSync,statSync} from 'node:fs';
import {dirname,isAbsolute,join,normalize,resolve,sep} from 'node:path';
import {jsonRequest} from './broker-client.ts';
import type {ArtifactCandidate} from './artifacts.ts';
import type {WorkOrder} from './work-orders.ts';

export const BRANCH_PROTOCOL_VERSION=1;
export const DEFAULT_MAX_DELEGATION_DEPTH=4;
export const DEFAULT_MAX_INFLIGHT=32;
export const MAX_BRANCH_RPC_BYTES=64*1024*1024;
export const INSTANCE_ID_RE=/^[a-z][a-z0-9_-]{0,63}$/;

export type BranchInstanceConfig={
 id:string;
 executor_id:string;
 enabled:boolean;
 autostart?:boolean;
 run_root?:string;
 responsibility:string;
 transport:{kind:'unix';socket:string};
 auth_token?:string;
 auth_token_env?:string;
 max_inflight:number;
};

export type DelegationHop={
 instance_id:string;
 task_id:string;
 revision:number;
 domain?:string;
};

export type BranchProvenance={
 instance_id:string;
 origin_scope:string;
 original_request:string;
 notification_policy:'all'|'final_only';
 delegation_chain:DelegationHop[];
 max_depth:number;
 requester?:{domain?:string;task_id:string;revision:number;message_id?:string};
 trace_id:string;
};

export type BranchMaterialRef={
 id:string;
 name:string;
 mime:string;
 size:number;
 sha256:string;
 expires_at?:number;
 main_read_hint?:{reader:string;question:string;coverage:unknown};
};

export type BranchContextRef={
 kind:'document'|'draft_snapshot'|'artifact';
 source_instance:string;
 id:string;
 revision:number;
 title:string;
 body_digest:string;
 snapshot_id?:string;
 assets?:{asset_id:string;name?:string;mime?:string;sha256:string;size?:number}[];
};

export type BranchPathRef={
 kind:'workspace_dir'|'doc_path'|'result_file';
 path:string;
 access:'workspace'|'read_only';
 sha256?:string;
 note?:string;
};

export type BranchMemoryRef={
 root_digest?:string;
 matter_ids?:string[];
 knowledge_ids?:string[];
};

export type ParentFetchHandle={
 socket:string;
 grant_id:string;
 grant_token:string;
};

export type BranchPeerDomain={
 id:string;
 responsibility:string;
};

export type BranchContextEnvelope={
 provenance:BranchProvenance;
 materials?:BranchMaterialRef[];
 context_refs?:BranchContextRef[];
 path_refs?:BranchPathRef[];
 memory?:BranchMemoryRef;
 parent_fetch?:ParentFetchHandle;
 peer_domains?:BranchPeerDomain[];
};

export type BranchUpstreamEventKind=
 |'progress'
 |'question'
 |'artifact'
 |'peer_request'
 |'completed'
 |'failed'
 |'cancelled'
 |'interrupted';

export type BranchUpstreamEvent={
 seq:number;
 event_id:string;
 work_id:string;
 parent_revision:number;
 kind:BranchUpstreamEventKind;
 payload:Record<string,unknown>;
 created:number;
};

export type UpstreamReceipt={
 executor:string;
 instance_id:string;
 work_id:string;
 delivery_id:string;
 main_turn_id:string;
 recorded_at:number;
};

export type UpstreamArtifactPayload={
 artifact_id?:string;
 revision?:number;
 title:string;
 summary:string;
 format?:'markdown'|'html';
 candidate?:ArtifactCandidate;
 sha256?:string;
};

const isObj=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);

export function instanceIdForRoot(root:string):string{
 const envId=process.env.BERNARD_INSTANCE_ID?.trim();
 if(envId&&INSTANCE_ID_RE.test(envId))return envId;
 const resolved=existsSync(root)?realpathSync(resolve(root)):resolve(root);
 return 'inst-'+createHash('sha256').update(resolved).digest('hex').slice(0,16);
}

export function memoryRootDigest(memoryRoot:string):string{
 const resolved=existsSync(memoryRoot)?realpathSync(resolve(memoryRoot)):resolve(memoryRoot);
 return createHash('sha256').update(resolved).digest('hex');
}

export function verifySecret(actual:unknown,expected:string):boolean{
 if(typeof actual!=='string'||!expected)return false;
 const a=Buffer.from(actual,'utf8'),b=Buffer.from(expected,'utf8');
 return a.length===b.length&&timingSafeEqual(a,b);
}

export function hasPrivateBernardSegment(targetPath:string):boolean{
 const parts=normalize(targetPath).split(sep).filter(Boolean);
 return parts.includes('.bernard');
}

/** Validate a local path reference: must be absolute, no NUL, and never inside any .bernard private state directory. */
export function validateSafeLocalPath(rawPath:unknown):string{
 if(typeof rawPath!=='string'||!rawPath.trim()||rawPath.includes('\0')||rawPath.length>4096)throw Error('branch_path_ref_invalid');
 const trimmed=rawPath.trim();
 if(!isAbsolute(trimmed))throw Error('branch_path_ref_must_be_absolute');
 let canonicalPath=normalize(trimmed);
 if(hasPrivateBernardSegment(canonicalPath))throw Error('branch_path_ref_private_state_denied');
 if(existsSync(canonicalPath)){
  canonicalPath=realpathSync(canonicalPath);
 }else{
  const parent=dirname(canonicalPath);
  if(existsSync(parent)){
   const realParent=realpathSync(parent);
   canonicalPath=join(realParent,canonicalPath.slice(parent.length).replace(/^\/+/,''));
  }
 }
 if(hasPrivateBernardSegment(canonicalPath))throw Error('branch_path_ref_private_state_denied');
 return canonicalPath;
}

export function validatePathRefs(raw:unknown):BranchPathRef[]{
 if(raw===undefined)return [];
 if(!Array.isArray(raw)||raw.length>32)throw Error('branch_path_refs_invalid');
 const kindMap:Record<string,BranchPathRef['kind']>={workspace_dir:'workspace_dir',dir:'workspace_dir',doc_path:'doc_path',doc:'doc_path',result_file:'result_file',file:'result_file'};
 return raw.map(item=>{
  if(!isObj(item))throw Error('branch_path_ref_invalid');
  const kind=kindMap[String(item.kind)];
  const access=item.access===undefined?'read_only':item.access;
  if(!kind)throw Error('branch_path_ref_invalid');
  if(!['workspace','read_only'].includes(String(access)))throw Error('branch_path_ref_invalid');
  const path=validateSafeLocalPath(item.path);
  const sha256=item.sha256===undefined?undefined:typeof item.sha256==='string'&&/^[a-f0-9]{64}$/i.test(item.sha256)?item.sha256.toLowerCase():(()=>{throw Error('branch_path_ref_sha_invalid');})();
  const note=item.note===undefined?undefined:typeof item.note==='string'&&item.note.length<=512&&!item.note.includes('\0')?item.note.trim():(()=>{throw Error('branch_path_ref_note_invalid');})();
  return {kind,path,access:access as BranchPathRef['access'],...(sha256?{sha256}:{}),...(note?{note}:{})};
 });
}

export function validateDelegationChain(chain:unknown,selfInstanceId:string,maxDepth=DEFAULT_MAX_DELEGATION_DEPTH):DelegationHop[]{
 if(!Array.isArray(chain))throw Error('branch_delegation_chain_invalid');
 if(!Number.isSafeInteger(maxDepth)||maxDepth<1||maxDepth>16)throw Error('branch_max_depth_invalid');
 const hops:DelegationHop[]=chain.map(item=>{
  if(!isObj(item)||typeof item.instance_id!=='string'||!item.instance_id.trim()||typeof item.task_id!=='string'||!item.task_id.trim()||!Number.isSafeInteger(item.revision)||Number(item.revision)<1)
   throw Error('branch_delegation_hop_invalid');
  return {instance_id:item.instance_id.trim(),task_id:item.task_id.trim(),revision:Number(item.revision),...(typeof item.domain==='string'&&item.domain.trim()?{domain:item.domain.trim()}:{})};
 });
 if(hops.length>=maxDepth)throw Error('branch_delegation_depth_exceeded');
 if(hops.some(hop=>hop.instance_id===selfInstanceId))throw Error('branch_delegation_cycle_detected');
 return hops;
}

export function validateContextEnvelope(raw:unknown,selfInstanceId:string):BranchContextEnvelope{
 if(!isObj(raw)||!isObj(raw.provenance))throw Error('branch_context_envelope_invalid');
 const p=raw.provenance;
 if(typeof p.instance_id!=='string'||!p.instance_id.trim()||typeof p.origin_scope!=='string'||!p.origin_scope.trim()||p.origin_scope.length>256||
    typeof p.original_request!=='string'||p.original_request.length>128000||typeof p.trace_id!=='string'||!p.trace_id.trim())
  throw Error('branch_provenance_invalid');
 const policy=p.notification_policy==='final_only'?'final_only':'all';
 const maxDepth=p.max_depth===undefined?DEFAULT_MAX_DELEGATION_DEPTH:Number(p.max_depth);
 const chain=validateDelegationChain(p.delegation_chain??[],selfInstanceId,maxDepth);
 const requester=isObj(p.requester)&&typeof p.requester.task_id==='string'&&Number.isSafeInteger(p.requester.revision)
  ?{task_id:p.requester.task_id,revision:Number(p.requester.revision),...(typeof p.requester.domain==='string'?{domain:p.requester.domain}:{}),...(typeof p.requester.message_id==='string'?{message_id:p.requester.message_id}:{})}
  :undefined;
 const path_refs=validatePathRefs(raw.path_refs);
 const materials:BranchMaterialRef[]=[];
 if(raw.materials!==undefined){
  if(!Array.isArray(raw.materials)||raw.materials.length>32)throw Error('branch_materials_invalid');
  for(const m of raw.materials){
   if(!isObj(m)||typeof m.id!=='string'||typeof m.name!=='string'||typeof m.mime!=='string'||!Number.isSafeInteger(m.size)||Number(m.size)<0||typeof m.sha256!=='string'||!/^[a-f0-9]{64}$/i.test(m.sha256))
    throw Error('branch_material_invalid');
   materials.push({id:m.id,name:m.name,mime:m.mime,size:Number(m.size),sha256:m.sha256.toLowerCase(),...(Number.isSafeInteger(m.expires_at)?{expires_at:Number(m.expires_at)}:{}),...(isObj(m.main_read_hint)?{main_read_hint:m.main_read_hint as BranchMaterialRef['main_read_hint']}:{})});
  }
 }
 const context_refs:BranchContextRef[]=[];
 if(raw.context_refs!==undefined){
  if(!Array.isArray(raw.context_refs)||raw.context_refs.length>16)throw Error('branch_context_refs_invalid');
  for(const c of raw.context_refs){
   if(!isObj(c)||!['document','draft_snapshot','artifact'].includes(String(c.kind))||typeof c.source_instance!=='string'||typeof c.id!=='string'||!Number.isSafeInteger(c.revision)||typeof c.title!=='string'||typeof c.body_digest!=='string')
    throw Error('branch_context_ref_invalid');
   context_refs.push({kind:c.kind as BranchContextRef['kind'],source_instance:c.source_instance,id:c.id,revision:Number(c.revision),title:c.title,body_digest:c.body_digest,...(typeof c.snapshot_id==='string'?{snapshot_id:c.snapshot_id}:{}),...(Array.isArray(c.assets)?{assets:c.assets as BranchContextRef['assets']}:{})});
  }
 }
 const memory:BranchMemoryRef|undefined=isObj(raw.memory)?{
  ...(typeof raw.memory.root_digest==='string'?{root_digest:raw.memory.root_digest}:{}),
  ...(Array.isArray(raw.memory.matter_ids)?{matter_ids:raw.memory.matter_ids.filter((x):x is string=>typeof x==='string').slice(0,32)}:{}),
  ...(Array.isArray(raw.memory.knowledge_ids)?{knowledge_ids:raw.memory.knowledge_ids.filter((x):x is string=>typeof x==='string').slice(0,32)}:{}),
 }:undefined;
 const parent_fetch:ParentFetchHandle|undefined=isObj(raw.parent_fetch)&&typeof raw.parent_fetch.socket==='string'&&isAbsolute(raw.parent_fetch.socket)&&typeof raw.parent_fetch.grant_id==='string'&&typeof raw.parent_fetch.grant_token==='string'
  ?{socket:raw.parent_fetch.socket,grant_id:raw.parent_fetch.grant_id,grant_token:raw.parent_fetch.grant_token}:undefined;
 const peer_domains:BranchPeerDomain[]=[];
 if(raw.peer_domains!==undefined){
  if(!Array.isArray(raw.peer_domains)||raw.peer_domains.length>64)throw Error('branch_peer_domains_invalid');
  const seenPeers=new Set<string>();
  for(const item of raw.peer_domains){
   if(!isObj(item)||Object.keys(item).some(k=>k!=='id'&&k!=='responsibility')||typeof item.id!=='string'||!INSTANCE_ID_RE.test(item.id)||seenPeers.has(item.id)||
      typeof item.responsibility!=='string'||!item.responsibility.trim()||item.responsibility.length>1024||item.responsibility.includes('\0'))
    throw Error('branch_peer_domain_invalid');
   seenPeers.add(item.id);
   peer_domains.push({id:item.id,responsibility:item.responsibility.trim()});
  }
 }
 return {
  provenance:{instance_id:p.instance_id.trim(),origin_scope:p.origin_scope.trim(),original_request:p.original_request,notification_policy:policy,delegation_chain:chain,max_depth:maxDepth,...(requester?{requester}:{}),trace_id:p.trace_id.trim()},
  ...(materials.length?{materials}:{}),
  ...(context_refs.length?{context_refs}:{}),
  ...(path_refs.length?{path_refs}:{}),
  ...(memory?{memory}:{}),
  ...(parent_fetch?{parent_fetch}:{}),
  ...(peer_domains.length?{peer_domains}:{}),
 };
}

export function validateBranchInstancesConfig(raw:unknown,selfSocket?:string):BranchInstanceConfig[]{
 if(!isObj(raw)||!Array.isArray(raw.instances)||Object.keys(raw).some(k=>k!=='instances'))throw Error('branch_instances_config_invalid');
 if(raw.instances.length>64)throw Error('branch_instances_too_many');
 const seenIds=new Set<string>(),seenExecutors=new Set<string>();
 const allowed=new Set(['id','executor_id','enabled','autostart','run_root','responsibility','transport','auth_token','auth_token_env','max_inflight','max_delegation_depth']);
 return raw.instances.map(item=>{
  if(!isObj(item)||Object.keys(item).some(k=>!allowed.has(k)))throw Error('branch_instance_entry_invalid');
  const id=item.id;
  if(typeof id!=='string'||!INSTANCE_ID_RE.test(id)||seenIds.has(id))throw Error('branch_instance_id_invalid');
  seenIds.add(id);
  const executor_id=item.executor_id===undefined?`bernard:${id}`:item.executor_id;
  if(typeof executor_id!=='string'||executor_id!==`bernard:${id}`||seenExecutors.has(executor_id))throw Error('branch_instance_executor_id_invalid');
  seenExecutors.add(executor_id);
  const enabled=item.enabled===undefined?true:Boolean(item.enabled);
  if(item.autostart!==undefined&&typeof item.autostart!=='boolean')throw Error('branch_instance_autostart_invalid');
  const autostart=item.autostart===true;
  if(item.run_root!==undefined&&(typeof item.run_root!=='string'||!isAbsolute(item.run_root)||item.run_root.includes('\0')))throw Error('branch_instance_run_root_invalid');
  const run_root=item.run_root!==undefined?normalize(item.run_root):undefined;
  const responsibility=item.responsibility;
  if(typeof responsibility!=='string'||!responsibility.trim()||responsibility.length>1024||responsibility.includes('\0'))throw Error('branch_instance_responsibility_invalid');
  const transportKind=isObj(item.transport)?(item.transport.kind??(item.transport.type==='unix_socket'?'unix':undefined)):undefined;
  if(!isObj(item.transport)||transportKind!=='unix'||typeof item.transport.socket!=='string'||!isAbsolute(item.transport.socket)||item.transport.socket.includes('\0'))
   throw Error('branch_instance_transport_invalid');
  const socket=normalize(item.transport.socket);
  if(selfSocket&&normalize(selfSocket)===socket)throw Error('branch_instance_self_socket_denied');
  if(item.auth_token!==undefined&&(typeof item.auth_token!=='string'||item.auth_token.length<16))throw Error('branch_instance_auth_token_invalid');
  if(item.auth_token_env!==undefined&&(typeof item.auth_token_env!=='string'||!/^[A-Z0-9_]{2,128}$/.test(item.auth_token_env)))throw Error('branch_instance_auth_token_env_invalid');
  if(item.auth_token===undefined&&item.auth_token_env===undefined)throw Error('branch_instance_auth_required');
  const max_inflight=item.max_inflight===undefined?DEFAULT_MAX_INFLIGHT:Number(item.max_inflight);
  if(!Number.isSafeInteger(max_inflight)||max_inflight<1||max_inflight>256)throw Error('branch_instance_max_inflight_invalid');
  return {id,executor_id,enabled,...(item.autostart!==undefined?{autostart}:{}),...(run_root!==undefined?{run_root}:{}),responsibility:responsibility.trim(),transport:{kind:'unix',socket},
   ...(item.auth_token!==undefined?{auth_token:item.auth_token}:{}),
   ...(item.auth_token_env!==undefined?{auth_token_env:item.auth_token_env}:{}),
   max_inflight};
 });
}

export function loadBranchInstancesConfig(root:string,state?:string,selfSocket?:string):BranchInstanceConfig[]{
 const candidates=[...(state?[join(state,'branch-instances.json')]:[]),join(root,'config','branch-instances.json')];
 const filename=candidates.find(file=>existsSync(file));
 if(!filename)return [];
 const info=lstatSync(filename);
 if(info.isSymbolicLink()||!info.isFile()||statSync(filename).size>512*1024)throw Error('branch_instances_file_unsafe');
 return validateBranchInstancesConfig(JSON.parse(readFileSync(filename,'utf8')),selfSocket);
}

export function resolveInstanceAuthToken(entry:BranchInstanceConfig,env:NodeJS.ProcessEnv=process.env):string{
 const value=entry.auth_token??(entry.auth_token_env?env[entry.auth_token_env]:undefined);
 if(typeof value!=='string'||value.length<16)throw Error('branch_instance_auth_token_missing:'+entry.id);
 return value;
}

export async function branchRpc<T=any>(socketPath:string,payload:Record<string,unknown>,timeoutMs=15000,signal?:AbortSignal):Promise<T>{
 return await jsonRequest(socketPath,payload,timeoutMs,MAX_BRANCH_RPC_BYTES,signal) as T;
}

export type SubmitWorkPayload={
 op:'branch_submit_work';
 version:1;
 token:string;
 parent_instance_id:string;
 parent_task_id:string;
 parent_revision:number;
 delivery_id:string;
 work:WorkOrder;
 context_envelope:BranchContextEnvelope;
};
