import {createHash} from 'node:crypto';
import {existsSync,lstatSync,readFileSync,realpathSync,statSync} from 'node:fs';
import {join,resolve} from 'node:path';
import type {TaskStore} from '../src/store.ts';
import {canonicalDigest,normalizeProfileCatalog,parseProjectedRuntimeCatalog,resolveRuntimeSnapshot,validateRuntimeRequest,type RuntimeRequest,type RuntimeSnapshot} from './runtime-profiles.ts';
import {loadBranchInstancesConfig} from './branch-instance-protocol.ts';

const ACTIONS=['describe','get','list_profiles','explain','validate','plan'] as const;
type Action=typeof ACTIONS[number];
type Input={op:Action;target?:string;id?:string;executor?:string;runtime?:RuntimeRequest;catalog?:unknown};
const object=(value:unknown):value is Record<string,unknown>=>value!==null&&typeof value==='object'&&!Array.isArray(value);
function stableError(error:unknown){const code=String((error as Error)?.message||'bernard_config_invalid');return /^[a-z0-9_:-]{1,160}$/i.test(code)?code:'bernard_config_invalid';}
function safeJson(root:string,...parts:string[]){
 const base=realpathSync(resolve(root)),file=join(base,...parts),parent=resolve(file,'..');
 if(!existsSync(file)||lstatSync(file).isSymbolicLink()||!lstatSync(file).isFile()||lstatSync(file).nlink!==1||statSync(file).size>1024*1024||realpathSync(parent)!==parent)throw Error('bernard_config_projection_unsafe');
 try{return JSON.parse(readFileSync(file,'utf8'));}catch{throw Error('bernard_config_projection_invalid');}
}
export class BernardConfigReadOnly{
 readonly store:TaskStore;readonly root:string;
 constructor(store:TaskStore,root=store.projectCwd){this.store=store;this.root=realpathSync(resolve(root));}
 private projected(){const raw=safeJson(this.root,'.bernard','agent','model-profiles.json');return {raw,catalog:parseProjectedRuntimeCatalog(raw)};}
 private manifest(){
  const manifest=safeJson(this.root,'.bernard','docs','manifest.json'),handbook=join(this.root,'.bernard','docs','BERNARD.md');
  let compatibility_status='mismatch';
  try{if(!lstatSync(handbook).isSymbolicLink()&&lstatSync(handbook).isFile()&&createHash('sha256').update(readFileSync(handbook)).digest('hex')===manifest.handbook_digest&&manifest.handbook_version===1&&manifest.profile_schema_version===1&&manifest.control_plane_schema_version===1&&manifest.control_plane_available==='read-only')compatibility_status='compatible';}catch{}
  return {...manifest,compatibility_status,mutation_allowed:false};
 }
 private branchInstances(){
  return loadBranchInstancesConfig(this.root,join(this.root,'.bernard','agent')).map(({id,executor_id,enabled,responsibility,max_inflight,transport})=>({id,executor_id,enabled,responsibility,max_inflight,transport_kind:transport.kind}));
 }
 private snapshot(executor:string,runtime:RuntimeRequest,bindingRevision?:number,operationRevision?:string){return resolveRuntimeSnapshot(this.projected().catalog,validateRuntimeRequest(runtime),executor,{binding_revision:bindingRevision,operation_revision:operationRevision});}
 private validateInput(value:unknown):Input{
  if(!object(value)||typeof value.op!=='string')throw Error('bernard_config_invalid');
  if(!ACTIONS.includes(value.op as Action))throw Error('bernard_config_read_only');
  const allowed=new Set(['op','target','id','executor','runtime','catalog']);if(Object.keys(value).some(key=>!allowed.has(key)))throw Error('bernard_config_invalid');
  return value as Input;
 }
 execute(value:unknown):any{
  const input=this.validateInput(value);
  if(input.op==='describe')return {schema_version:1,actions:[...ACTIONS],mutation_available:false,managed_objects:['handbook_manifest','runtime_profiles','execution_policy','branch_instances','branch_runtime_snapshot'],manifest:this.manifest(),activation_boundaries:['new_task_revision','new_main_session_or_restart']};
  if(input.op==='get'){
   if(input.target==='manifest')return {target:'manifest',value:this.manifest(),source_chain:['generated:.bernard/docs/manifest.json']};
   if(input.target==='profile_catalog'){const {raw}=this.projected();return {target:'profile_catalog',value:raw,source_chain:['config:model-profiles.json','generated:.bernard/agent/model-profiles.json']};}
   if(input.target==='execution_policy')return {target:'execution_policy',value:safeJson(this.root,'.bernard','agent','execution-policy.json'),source_chain:['config:execution-policy.json','generated:.bernard/agent/execution-policy.json']};
   if(input.target==='branch_instances')return {target:'branch_instances',value:this.branchInstances(),source_chain:['config:branch-instances.json']};
   throw Error('bernard_config_get_target_invalid');
  }
  if(input.op==='list_profiles'){
   const {catalog}=this.projected();
   return {catalog_digest:catalog.catalog_digest,profiles:Object.entries(catalog.profiles).map(([id,profile])=>({id,...profile,default_for:Object.entries(catalog.defaults).filter(([,value])=>value===id).map(([scope])=>scope)}))};
  }
  if(input.op==='explain'){
   if(input.target==='branch'){
    const executor=input.executor||'pi-subagents-sdk',profile=input.runtime??(this.projected().catalog.defaults[`branch:${executor}`]?{profile:this.projected().catalog.defaults[`branch:${executor}`]}:undefined);
    if(!profile)return {target:'branch',executor,mode:'legacy',source_chain:['executor-native-default'],activation_boundary:'new_task_revision',permission_effect:'none'};
    return {target:'branch',executor,snapshot:this.snapshot(executor,profile),activation_boundary:'new_task_revision',permission_effect:'none'};
   }
   throw Error('bernard_config_explain_target_invalid');
  }
  if(input.op==='validate'){
   try{
    const catalog=input.catalog===undefined?this.projected().catalog:normalizeProfileCatalog(input.catalog);
    const snapshot=input.runtime?resolveRuntimeSnapshot(catalog,validateRuntimeRequest(input.runtime),input.executor||'pi-subagents-sdk'):undefined;
    return {valid:true,catalog_digest:catalog.catalog_digest,...(snapshot?{snapshot}:{}),diagnostics:[]};
   }catch(error){return {valid:false,diagnostics:[stableError(error)]};}
  }
  const target=input.target,diagnostics:string[]=[];let compatible=true,newSnapshot:RuntimeSnapshot|undefined,old:unknown,activation_boundary:string;
  if(target==='branch'){
   activation_boundary='new_task_revision';
   if(!input.runtime){compatible=false;diagnostics.push('runtime_request_required');}
   else try{newSnapshot=this.snapshot(input.executor||'pi-subagents-sdk',input.runtime);}catch(error){compatible=false;diagnostics.push(stableError(error));}
   old={executor:input.executor||'pi-subagents-sdk',default_profile:this.projected().catalog.defaults[`branch:${input.executor||'pi-subagents-sdk'}`]??null};
  }else throw Error('bernard_config_plan_target_invalid');
  const body={schema_version:1,target,old,new:newSnapshot??{requested:input.runtime??null},compatible,diagnostics,activation_boundary,effect:'none' as const,mutation_available:false,risks:compatible?['cost_or_quality_change','applies_only_at_activation_boundary']:['incompatible_candidate'],permission_effect:'none' as const};
  return {...body,plan_digest:canonicalDigest(body)};
 }
}
