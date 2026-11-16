import {ExecutionContexts} from './execution-context.ts';
import type {Action,Job,TaskStore} from '../src/store.ts';
import type {WorkerFactory,Controller} from '../src/controller.ts';
import type {Origin} from './broker-client.ts';
import {OriginController} from './task-origins.ts';
import {installAdmissions,completeAdmission,validateAdmissionAction,AdmissionError,rootStartCount} from './admission-store.ts';
import {TeamMessages,eventKey,transaction} from './team-messages.ts';

type ExecutionAdmission={
 validate(actions:Action[],receipt?:string):void;
 prepare(actions:Action[],receipt?:string):Promise<void>;
 select?(actions:Action[],receipt?:string,preferred?:string):Action[];
 freeze?(actions:Action[],operationIds:string[]):void;
 policy?():{default_executor:string;allowed_branch_executors:string[]};
 descriptions?():Record<string,string>;
};
/** Durable operations await real capacity. A completed receipt is immutable. */
export class BranchController extends OriginController {
 private draining=false;
 private execution?:ExecutionAdmission;
 override serializeCwd=false;
 constructor(store:TaskStore,factory:WorkerFactory,max=3,execution?:ExecutionAdmission){super(store,factory,max);this.execution=execution;installAdmissions(store);}
 override executionPolicy(){return this.execution?.policy?.();}
 override nativeOptionDescriptions(){return this.execution?.descriptions?.()??{};}
 override selectActions(actions:Action[],receipt?:string,preferred?:string){return this.execution?.select?.(actions,receipt,preferred)||super.selectActions(actions,receipt,preferred);}
 override validateActions(actions:Action[],receipt?:string){if(this.execution)this.execution.validate(actions,receipt);else super.validateActions(actions,receipt);}
 override async prepareActions(actions:Action[],receipt?:string){await this.execution?.prepare(actions,receipt);this.validateActions(actions,receipt);}
 override freezeActions(actions:Action[],operationIds:string[]){this.execution?.freeze?.(actions,operationIds);}
 override dispatch(actions:Action[],receipt?:string):Job[]{
  this.enqueue(actions,receipt);
  this.kick();return this.admissionStatus(receipt!).tasks;
 }
 enqueue(actions:Action[],receipt?:string){
  if(this.stopping)throw Error('TADA正在关闭。');
  if(!receipt)throw Error('分支准入需要持久回执');
  if(!Array.isArray(actions)||actions.length>50)throw Error('每批最多50个操作');
  if(!this.hasAdmission(receipt)){
   const validated=actions.map(a=>{
    validateAdmissionAction(a);
    if(a.op==='start')return a;
    const task_id=this.store.resolveId(a.task_id||'');
    if(a.cwd)throw Error('已有事项目录固定');
    if(a.op==='update'&&!a.instruction?.trim())throw Error('修改要求不能为空');
    return {...a,task_id};
   });
   const selected=this.selectActions(validated,receipt);
   this.validateActions(selected,receipt);
   if(!this.store.db.prepare('SELECT 1 FROM route_origins WHERE route_id=?').get(receipt.replace(/^route:/,'')))throw Error('派单来源不存在');
   const ordered=[...selected.filter(a=>a.op!=='start'),...selected.filter(a=>a.op==='start')],now=Date.now(),db=this.store.db;
   transaction(db,()=>{
    db.prepare('INSERT INTO branch_admission_batches(receipt,created) VALUES(?,?)').run(receipt,now);
    for(const [seq,action] of ordered.entries())db.prepare('INSERT INTO branch_admission_ops(id,batch_receipt,seq,action,task_id,created) VALUES(?,?,?,?,?,?)')
     .run(`${receipt}:admit:${seq}`,receipt,seq,JSON.stringify(action),action.task_id||'',now);
    this.freezeActions(ordered,ordered.map((_,seq)=>`${receipt}:admit:${seq}`));
    if(!ordered.length)completeAdmission(this.store,receipt);
   });
  }
 }
 override admissionStatus(receipt:string){
  if(!this.hasAdmission(receipt))return super.admissionStatus(receipt);
  const rows=this.store.db.prepare('SELECT id,status,result,error FROM branch_admission_ops WHERE batch_receipt=? ORDER BY seq').all(receipt);
  return {pending:rows.filter(r=>r.status==='pending').length,failed:rows.filter(r=>r.status==='failed').length,
   errors:rows.filter(r=>r.error).map(r=>({id:String(r.id),error:String(r.error)})),tasks:rows.flatMap(r=>(JSON.parse(String(r.result)) as Job[]).map(j=>this.store.get(j.id)||j))};
 }
 override hasAdmission(receipt:string){return !!this.store.db.prepare('SELECT 1 FROM branch_admission_batches WHERE receipt=?').get(receipt);}
 get pendingOperations(){return Number(this.store.db.prepare("SELECT COUNT(*) n FROM branch_admission_ops WHERE status='pending'").get()!.n);}
 get waitingNewBranches(){return Number(this.store.db.prepare("SELECT COUNT(*) n FROM branch_admission_ops WHERE status='pending' AND json_extract(action,'$.op')='start'").get()!.n);}
 override kick(){
  if(this.stopping||this.draining)return;super.kick();
  this.draining=true;
  try{
   const blocked=new Set<string>();
   const rows=this.store.db.prepare("SELECT o.* FROM branch_admission_ops AS o JOIN branch_admission_batches AS b ON b.receipt=o.batch_receipt WHERE o.status='pending' ORDER BY b.created,b.rowid,o.seq").all();
   for(const row of rows){
    const key=String(row.id),target=String(row.task_id);
    if(target&&blocked.has(target))continue;
    try{
     const replay=this.store.db.prepare('SELECT response FROM receipts WHERE id=?').get(key);
     const action:Action=JSON.parse(String(row.action));
     if(!replay)validateAdmissionAction(action);
     let existing:Job|undefined;
     if(!replay&&action.op!=='start'){
      existing=this.store.get(action.task_id!);
      if(!existing)throw new AdmissionError('任务ID不存在，请从任务列表选择。');
     }
     if(!replay)this.validateActions([action],key);
     const needsSlot=action.op==='start'||(['update','resume'].includes(action.op)&&existing&&!['queued','running'].includes(existing.status)&&!this.active.has(existing.id));
     if(!replay&&needsSlot&&this.occupiedSlots>=this.maxConcurrent){if(target)blocked.add(target);continue;}
     const source=this.store.db.prepare('SELECT origin FROM route_origins WHERE route_id=?').get(String(row.batch_receipt).replace(/^route:/,''));
     if(!source)throw new AdmissionError('派单来源不存在');
     this.store.db.prepare('INSERT OR IGNORE INTO route_origins VALUES(?,?)').run(key.replace(/^route:/,''),source.origin);
     const changed=super.dispatch([action],key);
     this.store.db.exec('BEGIN IMMEDIATE');
     try{
      this.store.db.prepare("UPDATE branch_admission_ops SET status='admitted',task_id=?,result=?,error='' WHERE id=?").run(changed[0]?.id||target,JSON.stringify(changed),key);
      if(String(row.batch_receipt).startsWith('route:message:')&&changed[0])this.store.db.prepare("UPDATE team_deliveries SET target_id=?,target_revision=? WHERE depends_on_op=? AND target_session IS NULL AND status IN ('pending','blocked')").run(changed[0].id,changed[0].revision,key);
      completeAdmission(this.store,String(row.batch_receipt));
      if(String(row.batch_receipt).startsWith('route:message:'))new ExecutionContexts(this.store.db).linkMessageTasks(String(row.batch_receipt).slice(14),key);
      this.store.db.exec('COMMIT');
     }catch(error){this.store.db.exec('ROLLBACK');throw error;}
    }catch(error){
     const message=String((error as Error).message).slice(0,500);
     // A committed operation may only be recovered by its stable receipt.
     // Unknown/storage errors remain retryable; malformed operations terminate.
     const committed=this.store.db.prepare('SELECT 1 FROM receipts WHERE id=?').get(key);
     const failed=!committed&&(error instanceof AdmissionError||error instanceof SyntaxError);
     if(target)blocked.add(target);
     transaction(this.store.db,()=>{
      this.store.db.prepare('UPDATE branch_admission_ops SET status=?,error=? WHERE id=?').run(failed?'failed':'pending',message,key);
      if(failed&&target)this.store.db.prepare("UPDATE branch_admission_ops SET status='failed',error=? WHERE batch_receipt=? AND task_id=? AND seq>? AND status='pending'")
       .run('同目标前序操作失败：'+key,row.batch_receipt,target,row.seq);
      completeAdmission(this.store,String(row.batch_receipt));
      const source=this.store.db.prepare('SELECT origin FROM route_origins WHERE route_id=?').get(String(row.batch_receipt).replace(/^route:/,''));
      let origin;try{origin=source&&JSON.parse(String(source.origin));}catch{}
      if(origin?.role==='front'&&origin.project&&origin.channel){
       const messages=new TeamMessages(this.store.db),producer_key=eventKey('admission-fault',key);
       if(!this.store.db.prepare('SELECT 1 FROM team_messages WHERE producer_key=?').get(producer_key))messages.accept({producer_key,sender_kind:'broker',origin,kind:'control_fault',
        background:'任务准入故障；批次 '+row.batch_receipt,message:`操作 ${key} ${failed?'已失败':'等待恢复'}：${message}。其他独立操作可继续；请核对该操作，勿重发整个批次。`,dispatch_class:'internal_bound',trusted_target:{target_kind:'main',target_id:'main'}});
      }
     });
    }
   }
  }finally{this.draining=false;super.kick();}
 }
}

export async function admitActions(controller:Controller,receipt:string,origin:Origin,actions:Action[],basedOn:Record<string,number>={},guard:()=>void=()=>{},queued?:()=>void){
 const db=controller.store.db,route=receipt.replace(/^route:/,'');
 const saved=db.prepare('SELECT origin FROM route_origins WHERE route_id=?').get(route);
 if(saved){const old=JSON.parse(String(saved.origin));if(old.role!==origin.role||old.project!==origin.project||old.channel!==origin.channel||old.confirmation!==origin.confirmation||old.original_request!==origin.original_request)throw new AdmissionError('派单回执来源已变化。');}
 else db.prepare('INSERT INTO route_origins VALUES(?,?)').run(route,JSON.stringify(origin));
 if(controller.hasAdmission(receipt)||db.prepare('SELECT 1 FROM receipts WHERE id=?').get(receipt))return controller.admissionStatus(receipt);
 for(const action of actions)validateAdmissionAction(action);
 const selected=controller.selectActions(actions,receipt);
 await controller.prepareActions(selected,receipt);
 const check=()=>{
  guard();
  const starts=selected.filter(action=>action.op==='start').length;
  if(starts&&db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='execution_receipts'").get()){
   const roots=db.prepare('SELECT context_id FROM execution_receipts WHERE receipt_id=?').all(route);
   if(roots.some(root=>rootStartCount(db,String(root.context_id))+starts>32))throw new AdmissionError('team_delegation_start_limit');
  }
  for(const action of selected)if(action.op!=='start'){
   const job=controller.store.get(action.task_id!);
   if(!job||basedOn[job.id]!==job.revision)throw new AdmissionError('事项已变化，请读取当前版本。');
   const source=db.prepare('SELECT origin FROM task_origins WHERE task_id=?').get(job.id);
   if(source){const old=JSON.parse(String(source.origin));if(old.project!==origin.project||old.channel!==origin.channel)throw new AdmissionError('任务来源不在本次交办范围。');}
  }
  controller.validateActions(selected,receipt);
 };
 check();
 if(controller instanceof BranchController){transaction(db,()=>{check();controller.enqueue(selected,receipt);queued?.();});controller.kick();}
 else{controller.dispatch(selected,receipt);queued?.();}
 return controller.admissionStatus(receipt);
}
