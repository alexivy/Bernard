import type {TaskStore,Job,Action} from '../src/store.ts';
import {AdmissionError,validateAdmissionAction} from './admission-store.ts';
import type {Worker} from '../src/controller.ts';
import {TeamMessages} from './team-messages.ts';
import type {MessageContext} from './branch-reports.ts';
import type {Origin} from './broker-client.ts';
import {readNativeExecutorOptions,recordNativeAdmissionOptions,readNativeAdmissionOptions,getPriorBoundNativeOptionKeys} from './native-execution-options.mjs';
import {readRuntimeAdmissionSnapshot,readTaskRuntimeSnapshot,recordRuntimeAdmissionSnapshot,resolveRequestedRuntime} from './runtime-bindings.ts';
import {canonicalJson} from './runtime-profiles.ts';

type Awaitable<T>=T|Promise<T>;
// `file` retains the existing persisted locator name; its value is opaque here.
export type DeliveryEvidence={file?:string;receipt?:unknown};
export type ReceiveStatus='delivered'|'inflight'|'obsolete'|'unsupported'|'waiting_executor'|'waiting_capacity'|'waiting_reply_relation'|'manual_pause'|'interrupted'|'requires_task_action'|'session_evidence_unavailable';
export type NativeOptionResolutionContext={priorOptionKeys?:string[];hasSession?:boolean};
export type SpecialistInfo={id:string;executor_id:string;responsibility:string};
/** A native receipt is adapter-verified data; the broker never parses its format. */
export interface BranchExecutor {
  /** Whether a running/queued task on this executor consumes a local max_active_branches slot. Defaults to true. */
  consumesLocalSlot?:boolean;
  /** Optional specialist domain descriptor for main/peer_request selection (e.g. Bernard-as-a-Branch). */
  specialist?:SpecialistInfo;
  prepare?():Promise<void>;
  validate?(job?:Job):void;
  validateNativeOptions?(options:unknown):unknown;
  validateTaskNativeOptions?(options:unknown):unknown;
  resolveNativeOptions?(hostOptions:unknown,taskOptions:unknown,context?:NativeOptionResolutionContext):unknown;
  taskNativeOptionsDescription?:string;
  factory(job:Job):Awaitable<Worker>;
  beginBatch?(deliveries:readonly any[]):unknown;
  inspectDelivery(d:any,batch?:any):Awaitable<any|undefined>;
  deliveryState(d:any):unknown;
  acceptDelivery(d:any,kick:()=>void,canResume:()=>boolean,evidence?:DeliveryEvidence):Promise<string>;
  ackDelivery?(d:any,receipt:any):void;
  sessionRef?(job:Job):string|undefined;
  /** Load local provenance readers only; never start a native client or task. */
  prepareMessageContext?(job:Job):Promise<void>;
  messageContext?(job:Job):MessageContext|undefined;
  recover?():Awaitable<void>;
  close?():Awaitable<void>;
}
export interface ExecutionPolicy {default_executor:string;allowed_branch_executors:string[];}
/** Optional executors load on first use; installing Pi does not require their runtime. */
export function lazyExecutor(load:()=>Promise<BranchExecutor>,metadata:Pick<BranchExecutor,'consumesLocalSlot'|'specialist'|'taskNativeOptionsDescription'|'validateNativeOptions'|'validateTaskNativeOptions'|'resolveNativeOptions'>={}):BranchExecutor{
 let adapter:BranchExecutor|undefined,loading:Promise<BranchExecutor>|undefined;
 let recoveryRequested=false,recovered=false,recovering:Promise<void>|undefined;
 const recoverLoaded=(target:BranchExecutor):Promise<void>=>{
  if(!recoveryRequested||recovered)return Promise.resolve();
  return recovering??=(Promise.resolve().then(()=>target.recover?.()).then(()=>{recovered=true;}).finally(()=>{recovering=undefined;}));
 };
 const get=async()=>{
  const value=await (loading??=(load().catch(error=>{loading=undefined;throw error;})));
  await recoverLoaded(value);adapter=value;return value;
 };
 return {
  get consumesLocalSlot(){return adapter?.consumesLocalSlot??metadata.consumesLocalSlot;},
  get specialist(){return adapter?.specialist??metadata.specialist;},
  prepare:async()=>{await (await get()).prepare?.();},
  validate:job=>adapter?.validate?.(job),
  get validateNativeOptions(){return adapter?.validateNativeOptions?.bind(adapter)??metadata.validateNativeOptions;},
  get validateTaskNativeOptions(){return adapter?.validateTaskNativeOptions?.bind(adapter)??metadata.validateTaskNativeOptions;},
  get resolveNativeOptions(){return adapter?.resolveNativeOptions?.bind(adapter)??metadata.resolveNativeOptions;},
  get taskNativeOptionsDescription(){return adapter?.taskNativeOptionsDescription??metadata.taskNativeOptionsDescription;},
  factory:async job=>(await get()).factory(job),
  beginBatch:deliveries=>({deliveries} as {deliveries:readonly any[];native?:unknown}),
  async inspectDelivery(d,batch){const target=await get();if(batch&&!('native' in batch))batch.native=target.beginBatch?.(batch.deliveries);return target.inspectDelivery(d,batch?.native);},
  deliveryState:d=>adapter?.deliveryState(d)??[!!loading],
  sessionRef:job=>adapter?.sessionRef?.(job),
  prepareMessageContext:async()=>{await get();},
  messageContext:job=>adapter&&(!recoveryRequested||recovered)?adapter.messageContext?.(job):{origin:{role:'front',channel:'',project:''}},
  acceptDelivery:async(...args)=>(await get()).acceptDelivery(...args),
  get ackDelivery(){return adapter?.ackDelivery?.bind(adapter);},
  recover:async()=>{recoveryRequested=true;if(adapter)await recoverLoaded(adapter);else if(loading)await recoverLoaded(await loading);},close:async()=>{await adapter?.close?.();},
 };
}
export class ExecutorRegistry {
  private adapters=new Map<string,BranchExecutor>();
  readonly store:TaskStore;
  readonly policy:ExecutionPolicy;
  constructor(store:TaskStore,policy:ExecutionPolicy){
    this.store=store;this.policy=policy;
    if(!policy||typeof policy.default_executor!=='string'||!Array.isArray(policy.allowed_branch_executors)||!policy.allowed_branch_executors.includes(policy.default_executor)||policy.allowed_branch_executors.some(id=>typeof id!=='string'||!id))throw Error('Invalid branch execution policy');
  }
  register(id:string,adapter:BranchExecutor){if(!id||this.adapters.has(id))throw Error('executor_duplicate_registration');this.adapters.set(id,adapter);return this;}
  registered(id:string){return this.adapters.has(id);}
  validatePolicy(){for(const id of this.policy.allowed_branch_executors)if(!this.adapters.has(id))throw Error('executor_not_registered:'+id);}
  executionPolicy():ExecutionPolicy{return {default_executor:this.policy.default_executor,allowed_branch_executors:[...this.policy.allowed_branch_executors]};}
  specialists():SpecialistInfo[]{
    return this.policy.allowed_branch_executors.flatMap(id=>{
      const spec=this.adapters.get(id)?.specialist;
      return spec?[spec]:[];
    });
  }
  consumesLocalSlot(executorId:string):boolean{
    return this.adapters.get(executorId)?.consumesLocalSlot!==false;
  }
  taskConsumesLocalSlot(taskId:string):boolean{
    const saved=this.store.db.prepare('SELECT executor FROM task_executors WHERE task_id=?').get(taskId);
    const id=saved?String(saved.executor):this.policy.default_executor;
    return this.consumesLocalSlot(id);
  }
  nativeOptionDescriptions(){
    return Object.fromEntries(this.policy.allowed_branch_executors.flatMap(id=>{
      const description=this.adapters.get(id)?.taskNativeOptionsDescription;
      return typeof description==='string'&&description.trim()&&description.length<=4000?[[id,description]]:[];
    }));
  }
  selectExecutor(task?:string,preferred?:string):string{
    const saved=task?this.store.db.prepare('SELECT executor FROM task_executors WHERE task_id=?').get(task):undefined;
    const source=task?this.store.db.prepare('SELECT origin FROM task_origins WHERE task_id=?').get(task):undefined;
    preferred=source?JSON.parse(String(source.origin)).executor:preferred;
    if(!saved&&!preferred&&task&&this.store.get(task)?.session_file)throw Error('executor_binding_required');
    const id=saved?String(saved.executor):preferred||this.policy.default_executor;
    if(!this.policy.allowed_branch_executors.includes(id)||!this.adapters.has(id))throw Error('executor_unavailable:'+id);
    return id;
  }
  resolveExecutor(task:string):string{
    // Existing bindings remain usable for receipt inspection after policy changes.
    const saved=this.store.db.prepare('SELECT executor FROM task_executors WHERE task_id=?').get(task);
    if(saved)return String(saved.executor);
    const id=this.selectExecutor(task);
    this.store.db.prepare('INSERT INTO task_executors VALUES(?,?)').run(task,id);return id;
  }
  private routeOrigin(receipt?:string):Origin|undefined{
    const source=receipt?this.store.db.prepare('SELECT origin FROM route_origins WHERE route_id=?').get(receipt.replace(/^route:/,'')):undefined;
    return source?JSON.parse(String(source.origin)):undefined;
  }
  private startExecutor(action:Action,preferred?:string){
    if(preferred!==undefined&&action.executor!==undefined&&preferred!==action.executor)throw Error('executor_origin_conflict');
    return this.selectExecutor(undefined,preferred??action.executor);
  }
  selectActions(actions:Action[],receipt?:string,preferred?:string):Action[]{
    try{
      const origin=this.routeOrigin(receipt);
      if(origin?.scheduled&&actions.some(action=>action.op!=='start'))throw Error('scheduled_request_requires_new_task');
      const source=origin?origin.executor:preferred;
      return actions.map(action=>{validateAdmissionAction(action);return action.op==='start'?{...action,executor:this.startExecutor(action,source)}:action;});
    }catch(error){throw new AdmissionError('task_not_executable: '+String((error as Error).message));}
  }
  private actionTargets(actions:Action[],receipt?:string){
    actions.forEach(validateAdmissionAction);
    const preferred=this.routeOrigin(receipt)?.executor;
    return actions.filter(a=>['start','update','resume'].includes(a.op)).map(action=>{
      const job=action.op==='start'?undefined:this.store.get(this.store.resolveId(action.task_id!));
      if(action.op!=='start'&&!job)throw Error('task_not_found');
      return {action,job,id:action.op==='start'?this.startExecutor(action,preferred):this.selectExecutor(job?.id,preferred)};
    });
  }
  private resolveNativeOptions(adapter:BranchExecutor,id:string,requested:Record<string,unknown>,job?:Job){
    const host=readNativeExecutorOptions(this.store.projectCwd,id);
    return adapter.resolveNativeOptions?adapter.resolveNativeOptions(host,requested,{
      hasSession:!!job?.session_file,
      priorOptionKeys:job?getPriorBoundNativeOptionKeys(this.store,{id:job.id,revision:job.revision+1},id):[],
    }):{...host,...requested};
  }
  private validateTaskNativeOptions(adapter:BranchExecutor,id:string,requested:Record<string,unknown>){
    if(Object.keys(requested).length&&!adapter.validateTaskNativeOptions)throw Error('executor_task_native_options_unsupported:'+id);
    adapter.validateTaskNativeOptions?.(requested);
  }
  validateActions(actions:Action[],receipt?:string){
    try{for(const {action,job,id} of this.actionTargets(actions,receipt)){
      const adapter=this.adapters.get(id)!;
      adapter.validate?.(job);
      if(action.runtime!==undefined||!job){
       const frozenRuntime=receipt&&actions.length===1?readRuntimeAdmissionSnapshot(this.store,receipt):undefined;
       if(frozenRuntime){
        if(frozenRuntime.executor!==id||action.runtime!==undefined&&canonicalJson(frozenRuntime.requested)!==canonicalJson(action.runtime))throw Error('runtime_executor_binding_changed');
       }else resolveRequestedRuntime(this.store,receipt||'validation',id,action.runtime,job?job.revision+1:1);
      }
      const requested=action.native_options??{};
      this.validateTaskNativeOptions(adapter,id,requested);
      const frozen=receipt&&actions.length===1?readNativeAdmissionOptions(this.store,receipt):undefined;
      if(frozen&&frozen.executor!==id)throw Error('native_executor_options_binding_changed');
      if(adapter.validateNativeOptions)adapter.validateNativeOptions(frozen?frozen.options:this.resolveNativeOptions(adapter,id,requested,job));
    }}
    catch(error){throw new AdmissionError('task_not_executable: '+String((error as Error).message));}
  }
  freezeActions(actions:Action[],operationIds:string[]){
    if(actions.length!==operationIds.length)throw Error('native_executor_options_operation_mismatch');
    for(const [index,action]of actions.entries()){
      if(!['start','update','resume'].includes(action.op))continue;
      const {id,job}=this.actionTargets([action])[0],adapter=this.adapters.get(id)!;
      if(action.runtime!==undefined||!job){
       const snapshot=resolveRequestedRuntime(this.store,operationIds[index],id,action.runtime,job?job.revision+1:1);
       if(snapshot)recordRuntimeAdmissionSnapshot(this.store,operationIds[index],id,snapshot);
      }
      if(!adapter.validateNativeOptions)continue;
      this.validateTaskNativeOptions(adapter,id,action.native_options??{});
      const options=this.resolveNativeOptions(adapter,id,action.native_options??{},job);
      adapter.validateNativeOptions(options);
      recordNativeAdmissionOptions(this.store,operationIds[index],id,options);
    }
  }
  async prepareActions(actions:Action[],receipt?:string){
    try{for(const id of new Set(this.actionTargets(actions,receipt).map(t=>t.id)))await this.adapters.get(id)!.prepare?.();}
    catch(error){throw new AdmissionError('task_not_executable: '+String((error as Error).message));}
    this.validateActions(actions,receipt);
  }
  private adapter(d:any,enforceBinding=false){
    const id=d.executor||this.resolveExecutor(String(d.target_id));
    const saved=this.store.db.prepare('SELECT executor FROM task_executors WHERE task_id=?').get(d.target_id);
    if(enforceBinding&&saved&&saved.executor!==id)throw Error('team_bound_executor_changed');
    const adapter=this.adapters.get(id);if(!adapter)throw Error('executor_unavailable:'+id);return adapter;
  }
  factory=async(job:Job)=>{
    const id=this.resolveExecutor(job.id);
    if(!this.policy.allowed_branch_executors.includes(id))throw Error('executor_disabled:'+id);
    const runtime_snapshot=readTaskRuntimeSnapshot(this.store,job);
    return this.adapters.get(id)!.factory(runtime_snapshot?{...job,runtime_snapshot}:job);
  };
  beginBatch(deliveries:readonly any[]){
    const groups=new Map<string,any[]>();
    for(const d of deliveries){if(d.target_kind==='main')continue;const id=d.executor||this.resolveExecutor(String(d.target_id));const list=groups.get(id)||[];list.push(d);groups.set(id,list);}
    return new Map([...groups].map(([id,items])=>[id,this.adapters.get(id)?.beginBatch?.(items)]));
  }
  inspectDelivery(d:any,batch?:Map<string,unknown>){return this.adapter(d).inspectDelivery(d,batch?.get(d.executor||this.resolveExecutor(String(d.target_id))));}
  deliveryState(d:any){try{return this.adapter(d).deliveryState(d);}catch(error){return String((error as Error).message);}}
  sessionRef(job:Job){const adapter=this.adapter({target_id:job.id});return adapter.sessionRef?adapter.sessionRef(job):job.session_file||undefined;}
  async prepareMessageContexts(jobs:readonly Job[]):Promise<Job[]>{
    const targets=new Map<BranchExecutor,Job[]>();
    for(const job of jobs){try{const target=this.adapter({target_id:job.id}),group=targets.get(target)||[];group.push(job);targets.set(target,group);}catch{ /* An unavailable executor stays pending. */ }}
    const groups=[...targets],prepared=await Promise.allSettled(groups.map(([adapter,jobs])=>Promise.resolve().then(async()=>{for(const job of jobs)await adapter.prepareMessageContext?.(job);})));
    const ready=new Set(groups.flatMap(([,jobs],index)=>prepared[index].status==='fulfilled'?jobs:[]));
    return jobs.filter(job=>ready.has(job));
  }
  messageContext(job:Job){try{return this.adapter({target_id:job.id}).messageContext?.(job);}catch{return {origin:{role:'front',channel:'',project:''}};}}
  async acceptDelivery(d:any,kick:()=>void,canResume:()=>boolean,evidence?:DeliveryEvidence){const id=d.executor||this.resolveExecutor(String(d.target_id));if(!this.policy.allowed_branch_executors.includes(id))return 'executor_disabled';return this.adapter(d,true).acceptDelivery(d,kick,canResume,evidence);}
  ackDelivery(d:any,receipt:any){if(receipt?.executor!==(d.executor||this.resolveExecutor(String(d.target_id))))throw Error('team_receipt_executor_mismatch');const adapter=this.adapter(d);if(adapter.ackDelivery)adapter.ackDelivery(d,receipt);else new TeamMessages(this.store.db).ack(Number(d.delivery_id),receipt);}
  async recover(){for(const adapter of this.adapters.values())await adapter.recover?.();}
  async close(){await Promise.allSettled([...this.adapters.values()].map(adapter=>adapter.close?.()));}
}
