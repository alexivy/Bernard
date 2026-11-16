import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {TaskStore,type Action,type Job} from '../src/store.ts';
import {ExecutorRegistry,type BranchExecutor,type ExecutionPolicy} from '../runtime/executors.ts';
import {BranchController} from '../runtime/admission.ts';
import {Controller} from '../src/controller.ts';
import {OriginController} from '../runtime/task-origins.ts';

const origin={role:'front',channel:'feishu:synthetic',project:'synthetic'};
const start=(title:string,executor?:string):Action=>({op:'start',title,instruction:'synthetic authorized work',...(executor===undefined?{}:{executor})});
function fixture({root=mkdtempSync(join(tmpdir(),'executor-admission-')),policy={default_executor:'alpha',allowed_branch_executors:['alpha','beta']},max=3,hold=false}:{root?:string;policy?:ExecutionPolicy;max?:number;hold?:boolean}={}){
 const store=new TaskStore(join(root,'tasks.sqlite'),root,join(root,'branch')),started:{id:string;executor:string}[]=[],prepared:string[]=[],pending=new Map<string,()=>void>();
 const registry=new ExecutorRegistry(store,policy);
 for(const executor of ['alpha','beta','disabled']){
  const adapter:BranchExecutor={
   async prepare(){prepared.push(executor);},
   async factory(job:Job){
    assert.equal(store.db.prepare('SELECT executor FROM task_executors WHERE task_id=?').get(job.id)?.executor,executor);
    started.push({id:job.id,executor});
    return {sessionFile:'opaque:'+executor+':'+job.id,appliedRevision:0,
     run:async()=>hold?await new Promise<string>(resolve=>pending.set(job.id,()=>resolve('synthetic result'))):'synthetic result',
     async abort(){pending.get(job.id)?.();},dispose(){pending.delete(job.id);}};
   },inspectDelivery:async()=>undefined,deliveryState:()=>null,acceptDelivery:async()=>'waiting_executor',
  };
  registry.register(executor,adapter);
 }
 const controller=new BranchController(store,registry.factory,max,{
  validate:(actions,receipt)=>registry.validateActions(actions,receipt),prepare:(actions,receipt)=>registry.prepareActions(actions,receipt),
  select:(actions,receipt,preferred)=>registry.selectActions(actions,receipt,preferred),policy:()=>registry.executionPolicy(),
 });
 const source=(key:string,executor?:string)=>{store.db.prepare('INSERT OR IGNORE INTO route_origins VALUES(?,?)').run(key,JSON.stringify({...origin,...(executor===undefined?{}:{executor})}));return 'route:'+key;};
 return {root,store,registry,controller,source,started,prepared,pending,policy};
}
const bindings=(store:TaskStore)=>store.db.prepare('SELECT t.title,e.executor FROM tasks t JOIN task_executors e ON e.task_id=t.id ORDER BY t.title').all().map(row=>({...row}));
const tick=()=>new Promise(resolve=>setTimeout(resolve,0));

test('one admitted batch can select different registered executors and binds before native startup',async()=>{
 const f=fixture();
 try{
  const receipt=f.source('mixed'),actions=[start('chosen-beta','beta'),start('chosen-alpha','alpha'),start('default-alpha')];
  await f.controller.prepareActions(actions,receipt);
  const jobs=f.controller.dispatch(actions,receipt);await f.controller.idle();
  assert.equal(jobs.length,3);assert.deepEqual(new Set(f.prepared),new Set(['alpha','beta']));
  assert.deepEqual(bindings(f.store),[{title:'chosen-alpha',executor:'alpha'},{title:'chosen-beta',executor:'beta'},{title:'default-alpha',executor:'alpha'}]);
  assert.equal(actions[2].executor,undefined);assert.equal(f.started.length,3);
  const catalog=f.controller.executionPolicy()!;catalog.allowed_branch_executors.push('mutated');assert(!f.policy.allowed_branch_executors.includes('mutated'));
  f.policy.default_executor='alpha';f.policy.allowed_branch_executors=['alpha'];
  assert.deepEqual(f.controller.dispatch([start('different replay','beta')],receipt).map(job=>job.id).sort(),jobs.map(job=>job.id).sort());
  assert.equal(f.store.count(),3);assert.equal(f.started.length,3);
 }finally{await f.controller.close();}
});

test('a queued executor disabled before admission fails without falling back or blocking other work',async()=>{
 const f=fixture({max:1,hold:true});
 try{
  const [occupied]=f.controller.dispatch([start('occupied','alpha')],f.source('occupied'));await tick();
  const receipt=f.source('waiting-disabled');f.controller.dispatch([start('disabled-choice','beta'),start('independent-alpha','alpha')],receipt);
  f.policy.allowed_branch_executors=['alpha'];f.pending.get(occupied.id)!();
  for(let i=0;i<100&&f.started.length<2;i++)await tick();
  assert.equal(f.started.length,2);const next=f.started[1];assert.equal(next.executor,'alpha');
  f.pending.get(next.id)!();await f.controller.idle();
  const status=f.controller.admissionStatus(receipt);
  assert.equal(status.pending,0);assert.equal(status.failed,1);assert.match(status.errors[0].error,/executor_unavailable:beta/);
  assert.equal(f.store.list().find(job=>job.title==='disabled-choice'),undefined);
  assert.equal(f.store.count(),2);assert.deepEqual(f.started.map(item=>item.executor),['alpha','alpha']);
 }finally{await f.controller.close();}
});

test('capacity queued choices including the selected default survive restart and later default changes',async()=>{
 const f=fixture({max:1,hold:true});
 try{
  f.controller.dispatch([start('occupied','alpha')],f.source('occupied'));await tick();
  const waiting=f.source('waiting');f.controller.dispatch([start('selected-beta','beta'),start('selected-default')],waiting);
  assert.equal(f.controller.admissionStatus(waiting).pending,2);assert.equal(f.store.count(),1);
  const queued=f.store.db.prepare('SELECT action FROM branch_admission_ops WHERE batch_receipt=? ORDER BY seq').all(waiting);
  assert.deepEqual(queued.map(row=>JSON.parse(String(row.action)).executor),['beta','alpha']);
 }finally{await f.controller.close();}
 const resumed=fixture({root:f.root,policy:{default_executor:'beta',allowed_branch_executors:['alpha','beta']},max:1});
 try{
  resumed.controller.kick();await resumed.controller.idle();
  assert.deepEqual(bindings(resumed.store),[{title:'occupied',executor:'alpha'},{title:'selected-beta',executor:'beta'},{title:'selected-default',executor:'alpha'}]);
  assert.equal(resumed.controller.admissionStatus('route:waiting').pending,0);assert.equal(resumed.started.length,2);
  assert.equal(resumed.store.list().find(job=>job.title==='occupied')?.pause_reason,'interrupted');
 }finally{await resumed.controller.close();}
});

test('unknown disabled or malformed selections reject the whole new batch without effects',async()=>{
 const f=fixture();
 try{
  f.policy.allowed_branch_executors.push('unregistered');
  const invalid=[start('unknown','unregistered'),start('disabled','disabled'),start('empty',''),{...start('wrong type'),executor:17} as any];
  for(const [i,action] of invalid.entries()){
   const receipt=f.source('invalid-'+i);
   assert.throws(()=>f.controller.dispatch([start('must remain uncreated','alpha'),action],receipt));
   await assert.rejects(f.controller.prepareActions([start('must remain unprepared','alpha'),action],receipt));
  }
  assert.equal(f.store.count(),0);assert.equal(f.controller.pendingOperations,0);assert.equal(f.prepared.length,0);
  for(const table of ['task_executors','requirements','receipts','branch_admission_batches'])assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM '+table).get()!.n,0);
 }finally{await f.controller.close();}
});

test('a trusted origin executor constrains both ordinary and team selections',async()=>{
 const f=fixture();
 try{
  const receipt=f.source('forced','beta');
  assert.throws(()=>f.controller.dispatch([start('conflicting','alpha')],receipt),/executor_origin_conflict/);
  assert.throws(()=>f.controller.selectActions([start('team-conflicting','alpha')],undefined,'beta'),/executor_origin_conflict/);
  assert.equal(f.controller.selectActions([start('team-default')],undefined,'beta')[0].executor,'beta');
  const [job]=f.controller.dispatch([start('origin-beta')],receipt);await f.controller.idle();
  assert.equal(f.registry.resolveExecutor(job.id),'beta');assert.equal(f.store.count(),1);
 }finally{await f.controller.close();}
});

test('existing tasks retain their executor and reject every attempt to supply a replacement',async()=>{
 const f=fixture();
 try{
  const [job]=f.controller.dispatch([start('existing-beta','beta')],f.source('initial'));await f.controller.idle();
  const before=f.store.get(job.id)!;
  for(const [i,op] of ['update','resume','pause','cancel'].entries()){
   const action={op,task_id:job.id,instruction:'authorized continuation',executor:i%2?'alpha':'beta'} as Action;
   assert.throws(()=>f.controller.dispatch([action],f.source('replace-'+i)),/已有任务执行器固定/);
   assert.throws(()=>f.store.dispatch([action]),/仅新任务/);
  }
  assert.deepEqual(f.store.get(job.id),before);assert.equal(f.registry.resolveExecutor(job.id),'beta');
  f.controller.dispatch([{op:'update',task_id:job.id,instruction:'authorized continuation'}],f.source('continue'));
  await f.controller.idle();assert.equal(f.registry.resolveExecutor(job.id),'beta');
  assert.deepEqual(f.started.map(item=>item.executor),['beta','beta']);
 }finally{await f.controller.close();}
});

test('task creation and its executor binding commit or roll back together',()=>{
 const root=mkdtempSync(join(tmpdir(),'executor-atomic-')),store=new TaskStore(join(root,'tasks.sqlite'),root,root);
 try{
  store.db.exec("CREATE TRIGGER binding_unavailable BEFORE INSERT ON task_executors BEGIN SELECT RAISE(ABORT,'synthetic binding failure');END;");
  assert.throws(()=>store.dispatch([start('must roll back','beta')],'atomic'),/synthetic binding failure/);
  for(const table of ['tasks','task_executors','requirements','receipts'])assert.equal(store.db.prepare('SELECT COUNT(*) n FROM '+table).get()!.n,0);
 }finally{store.close();}
});

test('controllers without an executor registry reject explicit selection before storing any task',async()=>{
 for(const kind of ['standalone','origin','admission']){
  const root=mkdtempSync(join(tmpdir(),'executor-unsupported-')),store=new TaskStore(join(root,'tasks.sqlite'),root,root);
  const factory=async()=>{throw Error('must not create native worker');};
  const controller=kind==='standalone'?new Controller(store,factory):kind==='origin'?new OriginController(store,factory):new BranchController(store,factory);
  try{
   store.db.prepare('INSERT INTO route_origins VALUES(?,?)').run('unsupported',JSON.stringify(origin));
   assert.throws(()=>controller.dispatch([start('unsupported','beta')],'route:unsupported'),/不支持选择执行器/);
   await assert.rejects(controller.prepareActions([start('unsupported','beta')],'route:unsupported'),/不支持选择执行器/);
   for(const table of ['tasks','task_executors','requirements','receipts'])assert.equal(store.db.prepare('SELECT COUNT(*) n FROM '+table).get()!.n,0);
  }finally{await controller.close();}
 }
});

test('a committed operation recovers bookkeeping with the original binding after restart',async()=>{
 const f=fixture();let id='';
 try{
  f.store.db.exec("CREATE TRIGGER bookkeeping_unavailable BEFORE UPDATE OF status ON branch_admission_ops WHEN NEW.status='admitted' BEGIN SELECT RAISE(ABORT,'synthetic bookkeeping failure');END;");
  f.controller.dispatch([start('committed-beta','beta')],f.source('replay'));await f.controller.idle();
  id=f.store.list()[0].id;
  assert.equal(f.controller.admissionStatus('route:replay').pending,1);assert.equal(f.registry.resolveExecutor(id),'beta');
  assert(f.store.db.prepare("SELECT 1 FROM receipts WHERE id='route:replay:admit:0'").get());
  f.store.db.exec('DROP TRIGGER bookkeeping_unavailable');
 }finally{await f.controller.close();}
 const after=fixture({root:f.root,policy:{default_executor:'alpha',allowed_branch_executors:['alpha']}});
 try{
  after.controller.kick();await after.controller.idle();
  assert.equal(after.store.count(),1);assert.equal(after.registry.resolveExecutor(id),'beta');assert.equal(after.started.length,0);
  assert.equal(after.controller.admissionStatus('route:replay').pending,0);
 }finally{await after.controller.close();}
});
