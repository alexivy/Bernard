import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {TaskStore} from '../src/store.ts';
import {Router} from '../src/router.ts';
import {BranchController} from '../runtime/admission.ts';
import {TeamMessages} from '../runtime/team-messages.ts';
import {TeamRuntime} from '../runtime/team-runtime.ts';
import {ExecutionContexts} from '../runtime/execution-context.ts';
import {parseWorkOrder} from '../runtime/work-orders.ts';
const origin={role:'front',project:'synthetic',channel:'feishu:synthetic'};
const start={op:'start' as const,title:'synthetic task',instruction:'synthetic authorized work'};
function fixture(){
 const root=mkdtempSync(join(tmpdir(),'admission-failure-')),filename=join(root,'tasks.sqlite');
 const store=new TaskStore(filename,root,root),team=new TeamMessages(store.db);
 const factory=async(job:any)=>({sessionFile:join(root,job.id+'.jsonl'),appliedRevision:0,run:async()=> 'done',abort:async()=>{},dispose(){}});
 const controller=new BranchController(store,factory,3);
 const source=(key:string)=>store.db.prepare('INSERT OR IGNORE INTO route_origins VALUES(?,?)').run(key,JSON.stringify(origin));
 // Inject a fault at the durable-queue boundary, without any legacy data.
 const enqueue=(batch:string,actions:any[])=>{
  source(batch);store.db.prepare('INSERT INTO branch_admission_batches(receipt,created) VALUES(?,?)').run('route:'+batch,Date.now());
  actions.forEach((a,i)=>store.db.prepare('INSERT INTO branch_admission_ops(id,batch_receipt,seq,action,task_id,created) VALUES(?,?,?,?,?,?)').run(`route:${batch}:admit:${i}`,'route:'+batch,i,typeof a==='string'?a:JSON.stringify(a),a.task_id||'',Date.now()));
 };
 return {root,filename,store,team,controller,source,enqueue,factory};
}

test('both ingress paths reject start task_id before admitting any operation',async()=>{
 const f=fixture();try{
  f.source('bad');assert.throws(()=>f.controller.dispatch([{...start,task_id:'new'}],'route:bad'),/不能指定task_id/);
  assert.equal(f.controller.pendingOperations,0);
  const ctx=new ExecutionContexts(f.store.db).create('user',origin,'user');
  const id=f.team.accept({producer_key:'bad-team',sender_kind:'main',execution_context_id:ctx.id,origin,kind:'message',background:'new task',message:'synthetic request'});
  const runtime=new TeamRuntime(f.store,{} as any,f.controller,{} as any);
  assert.throws(()=>parseWorkOrder({title:start.title,instruction:start.instruction,operation:'start',task_id:'new'}),/work_order_invalid_fields/);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM team_route_plans').get()!.n,0);await runtime.close();
 }finally{await f.controller.close();}
});

test('a bad durable operation fails only its batch, independent work runs, and restart is safe',async()=>{
 const f=fixture();try{
  f.enqueue('mixed',[{...start,task_id:'new'},start]);
  f.enqueue('other',[start]);
  for(let i=0;i<3;i++)assert.doesNotThrow(()=>f.controller.kick());await f.controller.idle();
  const state=f.controller.admissionStatus('route:mixed');assert.equal(state.pending,0);assert.equal(state.failed,1);assert.equal(state.tasks.length,1);
  assert.equal(f.store.db.prepare("SELECT status FROM branch_admission_batches WHERE receipt='route:mixed'").get()!.status,'failed');
  assert.equal(f.store.db.prepare("SELECT 1 FROM receipts WHERE id='route:mixed'").get(),undefined);
  assert.equal(f.controller.admissionStatus('route:other').failed,0);assert.equal(f.store.list().length,2);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM team_messages WHERE kind='control_fault'").get()!.n,1);
  // Router completion and restart recovery must retain the failed batch outcome.
  f.store.db.exec('CREATE TABLE routes(id TEXT PRIMARY KEY,request TEXT,context TEXT,status TEXT,result TEXT,error TEXT,notified INTEGER DEFAULT 0)');
  f.store.db.prepare("INSERT INTO routes(id,status,result) VALUES('mixed','waiting_capacity','{}')").run();
  const router=Object.assign(Object.create(Router.prototype),{controller:f.controller,closed:false,changed(){},infer(){throw Error('must not reroute accepted batch');}});
  router.refreshAdmissions();assert.equal(router.get('mixed').status,'failed');assert.equal(JSON.parse(router.get('mixed').result).failed_operations,1);
  f.store.db.prepare("UPDATE routes SET status='pending' WHERE id='mixed'").run();await router.pump();assert.equal(router.get('mixed').status,'failed');
 }finally{await f.controller.close();}
 const store=new TaskStore(f.filename,f.root,f.root),controller=new BranchController(store,f.factory,3);
 try{assert.doesNotThrow(()=>controller.kick());assert.equal(controller.admissionStatus('route:mixed').failed,1);assert.equal(store.list().length,2);
  assert.equal(store.db.prepare("SELECT count(*) n FROM team_messages WHERE kind='control_fault'").get()!.n,1);
 }finally{await controller.close();}
});

test('malformed JSON and later same-target actions terminate without running dependent work',async()=>{
 const f=fixture();try{
  f.enqueue('corrupt',['{broken']);
  f.enqueue('missing',[{op:'update',task_id:'missing',instruction:'new requirements'},{op:'resume',task_id:'missing'},start]);
  f.controller.kick();await f.controller.idle();
  assert.equal(f.controller.admissionStatus('route:corrupt').failed,1);
  assert.equal(f.controller.admissionStatus('route:missing').failed,2);assert.equal(f.controller.admissionStatus('route:missing').tasks.length,1);
  const id=f.team.accept({producer_key:'dependent',sender_kind:'main',origin,kind:'message',background:'existing work',message:'must not arrive'});
  const p=f.team.acceptPlan(id,{deliveries:[{target_kind:'task',target_id:'missing',target_revision:1,background:'work',message:'must not arrive',depends_on_op:'route:missing:admit:0'}],task_actions:[]},'router',{});
  let received=0;const runtime=new TeamRuntime(f.store,{} as any,f.controller,{acceptDelivery:async()=>{received++;}} as any);
  const d=()=>f.store.db.prepare('SELECT * FROM team_deliveries WHERE plan_id=?').get(p)!;
  for(let i=0;i<3;i++)await (runtime as any).deliver(d());runtime.retry(id);await (runtime as any).deliver(d());
  assert.equal(received,0);assert.equal(d().blocked_reason,'admission_failed');
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM team_messages WHERE kind='control_fault'").get()!.n,2);await runtime.close();
 }finally{await f.controller.close();}
});

test('failure after the task receipt commits retries bookkeeping without duplicating the task',async()=>{
 const f=fixture();try{
  f.enqueue('commit-gap',[start]);f.enqueue('independent',[start]);
  f.store.db.exec("CREATE TRIGGER fail_bookkeeping BEFORE UPDATE OF status ON branch_admission_ops WHEN NEW.id='route:commit-gap:admit:0' AND NEW.status='admitted' BEGIN SELECT RAISE(FAIL,'synthetic bookkeeping unavailable'); END;");
  f.controller.kick();await f.controller.idle();
  assert.equal(f.store.list().length,2);assert.equal(f.controller.admissionStatus('route:commit-gap').pending,1);assert.equal(f.controller.admissionStatus('route:commit-gap').failed,0);
  assert(f.store.db.prepare("SELECT 1 FROM receipts WHERE id='route:commit-gap:admit:0'").get());
  assert.equal(f.controller.admissionStatus('route:independent').pending,0);
  f.store.db.exec('DROP TRIGGER fail_bookkeeping');f.controller.kick();await f.controller.idle();
  assert.equal(f.controller.admissionStatus('route:commit-gap').pending,0);assert.equal(f.controller.admissionStatus('route:commit-gap').failed,0);assert.equal(f.store.list().length,2);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM team_messages WHERE kind='control_fault'").get()!.n,1);
 }finally{await f.controller.close();}
});

test('worker startup also excludes deliveries whose admission is pending or failed',async()=>{
 const f=fixture();try{
  const {SubagentExecutor}=await import('../runtime/subagent-worker.ts');
  const job=f.store.dispatch([start])[0];
  f.enqueue('startup',[start,start,start]);
  f.store.db.prepare("UPDATE branch_admission_ops SET status='failed' WHERE id='route:startup:admit:0'").run();
  f.store.db.prepare("UPDATE branch_admission_ops SET status='admitted' WHERE id='route:startup:admit:2'").run();
  for(const [i,body] of ['FAILED_DEPENDENCY','PENDING_DEPENDENCY','READY_DELIVERY'].entries()){
   const id=f.team.accept({producer_key:body,sender_kind:'main',origin,kind:'message',background:'existing work',message:body});
   f.team.acceptPlan(id,{deliveries:[{target_kind:'task',target_id:job.id,target_revision:1,background:'work',message:body,depends_on_op:`route:startup:admit:${i}`}],task_actions:[]},'router',{});
  }
  const executor=new SubagentExecutor(f.store,{cwd:f.root,stateRoot:f.root} as any,{cwd:f.root} as any,{} as any);
  // Startup now crosses a real process boundary. Verify its durable selection
  // directly rather than installing an obsolete in-broker SDK manager double.
  const selected=await (executor as any).initialDeliveries(job);
  assert.deepEqual(selected.map((d:any)=>d.message),['READY_DELIVERY']);
 }finally{await f.controller.close();}
});
