import type {Controller} from '../src/controller.ts';
import type {Action,Job} from '../src/store.ts';
import {ToolFailure} from '../src/tool-errors.ts';
import type {Origin} from './broker-client.ts';
import {BranchController,admitActions} from './admission.ts';
import {validateAdmissionAction,rootStartCount} from './admission-store.ts';
import {parseWorkOrder,putWorkOrder,workAction,sameWorkOrigin,workFingerprint,type WorkOrder} from './work-orders.ts';
import {transaction} from './team-messages.ts';

export type DispatchRow={id:string;request:string;context:string;status:string;result:string|null;error:string|null;notified:number};
export type ResolvedWorkAction={action:Action;basedOn:Record<string,number>;existing?:Job};
export type ResolveWorkOptions={allowExisting?:boolean;allowSpecialists?:boolean;checkOrigin?:boolean;privateTask?:(id:string)=>boolean};

export function resolveWorkAction(controller:Controller,work:WorkOrder,origin?:Origin,options:ResolveWorkOptions={}):ResolvedWorkAction{
 const db=controller.store.db;
 const specialists=controller.specialists?.()??[];
 const isSpecialist=(exec?:string)=>!!exec&&specialists.some(spec=>spec.executor_id===exec);
 if(!work.task_id){
  if(work.operation&&work.operation!=='start')throw new ToolFailure('WORK_ORDER_REJECTED','work_order_existing_target_required',{effect:'none'});
  if(options.allowSpecialists===false&&isSpecialist(work.executor))throw new ToolFailure('WORK_ORDER_REJECTED','定时任务不能派发给领域 Bernard 实例。',{effect:'none'});
  return {action:workAction(work),basedOn:{}};
 }
 if(options.allowExisting===false)throw new ToolFailure('WORK_ORDER_REJECTED','定时任务不能续办已有事项；请新建独立事项。',{effect:'none'});
 if(work.operation==='start')throw new ToolFailure('WORK_ORDER_REJECTED','work_order_new_target_required',{effect:'none'});
 let taskId:string;
 try{taskId=controller.store.resolveId(work.task_id);}
 catch(error){throw new ToolFailure('WORK_ORDER_REJECTED',(error as Error).message,{effect:'none'});}
 const job=controller.store.get(taskId);
 if(!job)throw new ToolFailure('WORK_ORDER_REJECTED','任务ID不存在，请从任务列表选择。',{effect:'none'});
 if(options.privateTask?.(job.id))throw new ToolFailure('WORK_ORDER_REJECTED','任务不在通用交办可管理范围。',{effect:'none'});
 if(work.expected_revision!==undefined&&job.revision!==work.expected_revision)throw new ToolFailure('WORK_ORDER_REJECTED','事项版本已变化，请重新定位。',{effect:'none'});
 if(origin&&options.checkOrigin!==false){
  const row=db.prepare('SELECT origin FROM task_origins WHERE task_id=?').get(job.id);
  if(!row||!sameWorkOrigin(JSON.parse(String(row.origin)),origin))throw new ToolFailure('WORK_ORDER_REJECTED','任务不在当前来源可管理范围。',{effect:'none'});
 }
 if(job.status==='cancelled')throw new ToolFailure('WORK_ORDER_REJECTED','已取消事项不可恢复；需要新交办。',{effect:'none'});
 if(job.status==='paused'&&!['resume','pause','cancel'].includes(work.operation||''))throw new ToolFailure('WORK_ORDER_REJECTED','暂停事项不能被普通补充自动恢复；由上级明确指定 operation="resume" 恢复，或使用 bernard_answer_question 答复原问题。',{effect:'none'});
 const binding=db.prepare('SELECT executor FROM task_executors WHERE task_id=?').get(job.id);
 try{
  const action=workAction(work,{id:job.id,executor:binding?String(binding.executor):undefined,cwd:job.cwd});
  return {action,basedOn:{[job.id]:job.revision},existing:job};
 }catch(error){
  throw new ToolFailure('WORK_ORDER_REJECTED',(error as Error).message,{effect:'none'});
 }
}

export type SubmitWorkInput={
 id:string;
 work:WorkOrder;
 origin:Origin;
 attachments?:any[];
 rootContextIds?:string[];
 beforeCommit?:()=>void;
};

export type SubmitWorkResult={
 accepted:true;
 route_id:string;
 status:string;
 task_id?:string;
 revision?:number;
 tasks:{id:string;title:string;revision:number;status:string}[];
 pending_branches:number;
 failed_operations:number;
 admission_errors:{id:string;error:string}[];
 summary:string;
};

/** Pure deterministic synchronous work dispatcher. No LLM router. */
export class WorkDispatcher {
 private closed=false;
 readonly controller:Controller;
 private readonly privateTask?:(id:string)=>boolean;
 private readonly beforeDispatch?:(id:string,actions:Action[],origin:Origin)=>Promise<void|(()=>void)>|void|(()=>void);
 constructor(controller:Controller,options:{privateTask?:(id:string)=>boolean;beforeDispatch?:(id:string,actions:Action[],origin:Origin)=>Promise<void|(()=>void)>|void|(()=>void)}={}){
  this.controller=controller;
  this.privateTask=options.privateTask;
  this.beforeDispatch=options.beforeDispatch;
  controller.store.db.exec(`CREATE TABLE IF NOT EXISTS routes(id TEXT PRIMARY KEY,request TEXT,context TEXT,status TEXT,result TEXT,error TEXT,notified INTEGER DEFAULT 0);`);
 }
 get(id:string){return this.controller.store.db.prepare('SELECT * FROM routes WHERE id=?').get(id) as unknown as DispatchRow|undefined;}
 private saveAdmission(id:string,extra:Record<string,unknown>={}){
  const admission=this.controller.admissionStatus('route:'+id);
  const tasks=admission.tasks.map(job=>({id:job.id,title:job.title,revision:job.revision,status:job.status}));
  const result={...extra,tasks,pending_branches:admission.pending,failed_operations:admission.failed||0,admission_errors:admission.errors||[]};
  const status=admission.pending?'waiting_capacity':admission.failed?'failed':'completed',serialized=JSON.stringify(result),error=admission.failed?(admission.errors||[]).map(e=>e.error).join('; ').slice(0,1000):null;
  const current=this.get(id);
  if(current&&(current.status!==status||current.result!==serialized||current.error!==error)){
   this.controller.store.db.prepare('UPDATE routes SET status=?,result=?,error=? WHERE id=?').run(status,serialized,error,id);
  }
  return {status,tasks,pending_branches:admission.pending,failed_operations:admission.failed||0,admission_errors:admission.errors||[]};
 }
 refreshAdmissions(){
  for(const value of this.controller.store.db.prepare("SELECT * FROM routes WHERE status='waiting_capacity'").all()){
   const row=value as unknown as DispatchRow;
   this.saveAdmission(row.id,JSON.parse(String(row.result||'{}')));
  }
 }
 async validate(work:WorkOrder,origin:Origin,options:ResolveWorkOptions={}){
  const parsed=parseWorkOrder(work);
  const {action,basedOn,existing}=resolveWorkAction(this.controller,parsed,origin,{
   allowExisting:options.allowExisting??!origin.scheduled,
   allowSpecialists:options.allowSpecialists??!origin.scheduled,
   checkOrigin:options.checkOrigin??true,
   privateTask:options.privateTask??this.privateTask,
  });
  try{
   validateAdmissionAction(action);
   const selected=this.controller.selectActions([action]);
   this.controller.validateActions(selected);
   return {work:parsed,action:selected[0],basedOn,existing};
  }catch(error){
   throw new ToolFailure('WORK_ORDER_REJECTED',(error as Error).message,{effect:'none'});
  }
 }
 async submit(input:SubmitWorkInput):Promise<SubmitWorkResult>{
  if(this.closed)throw new ToolFailure('DISPATCHER_CLOSED','派单器正在关闭',{effect:'none'});
  const db=this.controller.store.db,id=input.id,receipt='route:'+id;
  const work=parseWorkOrder(input.work),attachments=input.attachments||[];
  const captured=input.origin.role==='front'&&typeof input.origin.confirmation==='string';
  if(captured&&!input.origin.confirmation!.trim()&&!attachments.length){
   throw new ToolFailure('WORK_ORDER_REJECTED','缺少原始诉求或材料，不能把AI交办当作用户授权。',{effect:'none'});
  }
  // Idempotent replay check before any validation side effects.
  const oldOrigin=db.prepare('SELECT origin FROM route_origins WHERE route_id=?').get(id);
  if(oldOrigin&&String(oldOrigin.origin)!==JSON.stringify(input.origin)){
   throw new ToolFailure('WORK_ORDER_REJECTED','回执来源发生变化',{effect:'none'});
  }
  const existingWork=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_orders'").get()
   ?db.prepare('SELECT fingerprint FROM work_orders WHERE id=?').get(receipt):undefined;
  if(existingWork){
   const expected=workFingerprint(work);
   const currentBody=JSON.parse(String(db.prepare('SELECT body FROM work_orders WHERE id=?').get(receipt)!.body));
   if(workFingerprint(parseWorkOrder(currentBody.work))!==expected){
    throw new ToolFailure('WORK_ORDER_REJECTED','work_order_receipt_conflict',{effect:'none'});
   }
  }
  if(this.controller.hasAdmission(receipt)||db.prepare('SELECT 1 FROM receipts WHERE id=?').get(receipt)){
   const state=this.saveAdmission(id,{summary:'上级交办已直接受理。'});
   return {accepted:true,route_id:id,...state,task_id:state.tasks.length===1?state.tasks[0].id:undefined,revision:state.tasks.length===1?state.tasks[0].revision:undefined,summary:'上级交办已直接受理。'};
  }
  const {action,basedOn}=resolveWorkAction(this.controller,work,input.origin,{
   allowExisting:!input.origin.scheduled,
   allowSpecialists:!input.origin.scheduled,
   checkOrigin:true,
   privateTask:this.privateTask,
  });
  let selected:Action[];
  let authorize:void|(()=>void);
  try{
   validateAdmissionAction(action);
   selected=this.controller.selectActions([action],receipt);
   await this.controller.prepareActions(selected,receipt);
   this.controller.validateActions(selected,receipt);
   if(selected[0].op==='start'&&input.rootContextIds?.length){
    if(input.rootContextIds.some(ctxId=>rootStartCount(db,ctxId)+1>32))throw Error('team_delegation_start_limit');
   }
   authorize=await this.beforeDispatch?.(id,selected,input.origin);
  }catch(error){
   if(error instanceof ToolFailure)throw error;
   throw new ToolFailure('WORK_ORDER_REJECTED',(error as Error).message,{effect:'none'});
  }
  const check=()=>{
   if(this.closed)throw Error('dispatcher_closed');
   if(selected[0].op!=='start'){
    const job=this.controller.store.get(selected[0].task_id!);
    if(!job||basedOn[job.id]!==job.revision)throw Error('事项已变化，请读取当前版本。');
    const source=db.prepare('SELECT origin FROM task_origins WHERE task_id=?').get(job.id);
    if(source&&!sameWorkOrigin(JSON.parse(String(source.origin)),input.origin))throw Error('任务来源不在本次交办范围。');
   }
   this.controller.validateActions(selected,receipt);
  };
  try{
   if(this.controller instanceof BranchController){
    const branchController=this.controller;
    transaction(db,()=>{
     check();
     db.prepare('INSERT OR IGNORE INTO route_origins VALUES(?,?)').run(id,JSON.stringify(input.origin));
     putWorkOrder(db,receipt,work,attachments);
     db.prepare("INSERT OR IGNORE INTO routes(id,request,context,status,notified) VALUES(?,?,'','waiting_capacity',1)").run(id,work.instruction);
     input.beforeCommit?.();
     branchController.enqueue(selected,receipt,basedOn);
     authorize?.();
    });
    branchController.kick();
   }else{
    transaction(db,()=>{
     check();
     db.prepare('INSERT OR IGNORE INTO route_origins VALUES(?,?)').run(id,JSON.stringify(input.origin));
     putWorkOrder(db,receipt,work,attachments);
     db.prepare("INSERT OR IGNORE INTO routes(id,request,context,status,notified) VALUES(?,?,'','completed',1)").run(id,work.instruction);
     input.beforeCommit?.();
     authorize?.();
    });
    await admitActions(this.controller,receipt,input.origin,selected,basedOn,()=>{if(this.closed)throw Error('dispatcher_closed');});
   }
  }catch(error){
   if(error instanceof ToolFailure)throw error;
   throw new ToolFailure('WORK_ORDER_REJECTED',(error as Error).message,{effect:this.controller.hasAdmission(receipt)?'unknown':'none'});
  }
  const state=this.saveAdmission(id,{summary:'上级交办已直接受理。'});
  return {
   accepted:true,
   route_id:id,
   ...state,
   task_id:state.tasks.length===1?state.tasks[0].id:undefined,
   revision:state.tasks.length===1?state.tasks[0].revision:undefined,
   summary:'上级交办已直接受理。',
  };
 }
 async close(){this.closed=true;}
}
