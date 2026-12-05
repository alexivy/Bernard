import {mockMainPublication} from './mock-main-publication.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {WorkDispatcher} from '../runtime/work-dispatch.ts';
import {TaskStore} from '../src/store.ts';
import {BranchController} from '../runtime/admission.ts';
import {ExecutorRegistry,type BranchExecutor} from '../runtime/executors.ts';
import {TeamRuntime} from '../runtime/team-runtime.ts';
import {MainIngress} from '../runtime/main-ingress.ts';
import type {WorkOrder} from '../runtime/work-orders.ts';
const origin={role:'front',channel:'feishu:synthetic',project:'synthetic',confirmation:'Execute only the original synthetic requirement.'};
const order=(title='authorized replacement'):WorkOrder=>({title,instruction:'Execute only the original synthetic requirement.',executor:'pi'});
async function wait(check:()=>boolean){const end=Date.now()+6000;while(!check()){if(Date.now()>end)throw Error('test timed out');await new Promise(r=>setTimeout(r,5));}}
async function fixture(){
 const root=mkdtempSync(join(tmpdir(),'dispatch-submit-')),store=new TaskStore(join(root,'tasks.sqlite'),root,join(root,'branch'));
 const old=store.dispatch([{op:'start',title:'historical task',instruction:'Execute only the original synthetic requirement.'}])[0];store.claim(old.id,1);store.finish(old.id,1,'preserved synthetic result',null);store.setSession(old.id,'retired://synthetic');
 store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(old.id,JSON.stringify(origin));const before=store.get(old.id)!;let executions=0;
 const adapter:BranchExecutor={factory:async job=>{executions++;return {sessionFile:join(root,job.id+'.jsonl'),appliedRevision:0,run:async()=>'synthetic result',abort:async()=>{},dispose(){}};},inspectDelivery:()=>undefined,deliveryState:()=>null,acceptDelivery:async()=>'waiting_executor'};
 const policy={default_executor:'pi',allowed_branch_executors:['pi']},registry=new ExecutorRegistry(store,policy).register('pi',adapter);
 const controller=new BranchController(store,registry.factory,1,{validate:(a,r)=>registry.validateActions(a,r),prepare:(a,r)=>registry.prepareActions(a,r),select:(a,r,p)=>registry.selectActions(a,r,p),policy:()=>policy});
 const dispatcher=new WorkDispatcher(controller);
 const request=(id:string,options:{original?:string;work?:WorkOrder;role?:string}={})=>{
  const o={...origin,...(options.role?{role:options.role}:{}),...(options.original!==undefined?{confirmation:options.original}:{})};
  return dispatcher.submit({id,work:options.work||order(),origin:o});
 };
 return {root,store,old,before,registry,policy,controller,dispatcher,request,get executions(){return executions;},async settle(){await controller.idle();dispatcher.refreshAdmissions();},async close(){await dispatcher.close();await controller.close();}};
}
test('a rejected target fails synchronously with no side effects and caller can submit a new task cleanly',async()=>{
 const f=await fixture();
 try{
  const work=order();
  await assert.rejects(()=>f.request('bad-target',{work:{...work,task_id:f.old.id,expected_revision:99}}),/事项版本已变化/);
  assert.deepEqual(f.store.get(f.old.id),f.before);assert.equal(f.executions,0);assert.equal(f.dispatcher.get('bad-target'),undefined);
  const res=await f.request('correct',{work});await f.settle();
  assert.equal(res.status,'completed');assert.ok(res.task_id);assert.equal(f.executions,1);assert.deepEqual(f.store.get(f.old.id),f.before);
  assert.equal(f.store.requirements(res.task_id!)[0].text,work.instruction);
 }finally{await f.close();}
});
test('an empty captured original is rejected synchronously without writing route rows',async()=>{
 const f=await fixture();
 try{
  await assert.rejects(()=>f.request('empty-original',{original:''}),/缺少原始诉求/);
  assert.equal(f.executions,0);assert.equal(f.dispatcher.get('empty-original'),undefined);
 }finally{await f.close();}
});
test('unknown task_id is rejected synchronously without starting work',async()=>{
 const f=await fixture();
 try{
  await assert.rejects(()=>f.request('invalid',{work:{...order(),task_id:'made-up'}}),/任务/);
  assert.equal(f.executions,0);assert.deepEqual(f.store.get(f.old.id),f.before);assert.equal(f.dispatcher.get('invalid'),undefined);
 }finally{await f.close();}
});
test('a dropped submit ACK reconciled by the original key creates one Route, admission, and task',async()=>{
 const f=await fixture();
 try{
  const work=order('lost ACK');
  const first=await f.request('lost-ack',{work});
  const second=await f.request('lost-ack',{work});
  await f.settle();
  assert.equal(first.task_id,second.task_id);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM routes WHERE id='lost-ack'").get()!.n,1);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM branch_admission_batches WHERE receipt='route:lost-ack'").get()!.n,1);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM branch_admission_ops WHERE batch_receipt='route:lost-ack'").get()!.n,1);
  assert.equal(f.store.list().filter(job=>job.id!==f.old.id).length,1);assert.equal(f.executions,1);
 }finally{await f.close();}
});
test('capacity queues a valid submission synchronously and runs once capacity frees',async()=>{
 const f=await fixture();
 try{
  const busy=f.store.dispatch([{op:'start',title:'busy',instruction:'hold slot'}])[0];f.store.claim(busy.id,1);
  const queued=await f.request('queued');
  assert.equal(queued.status,'waiting_capacity');assert.equal(f.executions,0);
  f.store.finish(busy.id,1,'released',null);f.controller.kick();await f.settle();
  assert.equal(f.executions,1);assert.equal(f.dispatcher.get('queued')!.status,'completed');
 }finally{await f.close();}
});
test('queued work rechecks executor eligibility before changing the task ledger',async()=>{
 const f=await fixture();
 try{
  const busy=f.store.dispatch([{op:'start',title:'busy',instruction:'hold slot'}])[0];f.store.claim(busy.id,1);
  const queued=await f.request('queued');assert.equal(queued.status,'waiting_capacity');
  f.policy.allowed_branch_executors=[];f.store.finish(busy.id,1,'released',null);f.controller.kick();await f.settle();
  assert.equal(f.executions,0);assert.equal(f.dispatcher.get('queued')!.status,'failed');assert.equal(f.store.count(),2);
 }finally{await f.close();}
});
test('approved team work dispatches directly and keeps the exact upstream body',async()=>{
 const f=await fixture();const team=new TeamRuntime(f.store,f.controller,f.registry);let binding:any;
 const work=order('approved direct');
 const main:MainIngress=new MainIngress({db:f.store.db,root:f.root,token:'synthetic-main-token-123456789',project:origin.project,routes:[{channel:origin.channel,origin:origin.channel}],prepare:(_r,_p,b)=>{binding=b.execution;},validatePrompt:()=>({ok:true,session_id:'synthetic-main',turn_id:'synthetic-turn'}),deliver:async()=>{},runner:{async state(){return {};},async control(){return {};},async close(){},async run(){main.beginExecution(binding);main.stageActions(binding,{team_messages:[{background:'Authorized original scope.',message:work.instruction,work}]});return mockMainPublication(main,binding,null);}}});
 try{f.store.db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created) VALUES('user',?,'user',?,'pending',?)").run(origin.channel,JSON.stringify({type:'prompt',message:'Complete the same synthetic goal again.'}),Date.now());main.kick();await wait(()=>Number(main.status('user')?.approved)>0);await (team as any).routePending();await f.controller.idle();assert.equal(f.executions,1);assert.deepEqual(f.store.get(f.old.id),f.before);const job=f.store.list().find(job=>job.id!==f.old.id)!;assert.equal(f.store.requirements(job.id)[0].text,work.instruction);}finally{await team.close();await main.close();await f.close();}
});
