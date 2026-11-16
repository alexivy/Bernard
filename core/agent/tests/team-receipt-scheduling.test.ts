import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,appendFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {SessionManager} from '@earendil-works/pi-coding-agent';
import {TaskStore} from '../src/store.ts';
import {TeamMessages} from '../runtime/team-messages.ts';
import {TeamRuntime} from '../runtime/team-runtime.ts';
import {SubagentExecutor} from '../runtime/subagent-worker.ts';
import {NativeReceiptBatch,nativeFileVersion,deliveryText} from '../runtime/team-receiver.ts';
const origin={role:'front',project:'synthetic',channel:'feishu:synthetic'};
// The test receiver explicitly owns Pi evidence; TeamRuntime is format-neutral.
function receiver(executor:any){
 return {beginBatch:(ds:any[])=>new NativeReceiptBatch(ds),inspectDelivery:(d:any,b:NativeReceiptBatch)=>executor.inspectDelivery?executor.inspectDelivery(d,b):b.inspect(d),
  deliveryState:(d:any)=>[executor.deliveryState?.(d),d.target_session?nativeFileVersion(d.target_session):null],
  acceptDelivery:(...args:any[])=>executor.acceptDelivery(...args)};
}
const wait=async(fn:()=>boolean)=>{const end=Date.now()+2000;while(!fn()){if(Date.now()>end)throw Error('test deadline');await new Promise(r=>setTimeout(r,5));}};
function fixture(){
 const root=mkdtempSync(join(tmpdir(),'receipt-scheduling-')),store=new TaskStore(join(root,'state.sqlite'),root,join(root,'branch')),team=new TeamMessages(store.db);
 const job=store.dispatch([{op:'start',title:'synthetic',instruction:'original'}])[0],manager=SessionManager.create(root,root);
 manager.appendMessage({role:'user',content:'original',timestamp:1});const file=manager.getSessionFile()!;store.setSession(job.id,file);
 const add=(key:string)=>{const id=team.accept({producer_key:key,sender_kind:'main',origin,kind:'message',background:'original work',message:'verified fact '+key});team.acceptPlan(id,{deliveries:[{target_kind:'task',target_id:job.id,target_revision:1,target_session:file,background:'original work',message:'verified fact '+key}],task_actions:[]},'router',{});return store.db.prepare('SELECT * FROM team_deliveries WHERE message_id=?').get(id)!;};
 return {root,store,team,job,manager,file,add};
}
test('inflight and all other pending statuses obey due, including explicit changes to the due time',()=>{
 const f=fixture();try{const d=f.add('due');for(const status of ['pending','inflight','blocked']){
  f.store.db.prepare('UPDATE team_deliveries SET status=?,due=? WHERE delivery_id=?').run(status,Date.now()+60000,d.delivery_id);assert.equal(f.team.pending().length,0);
  f.store.db.prepare('UPDATE team_deliveries SET due=0 WHERE delivery_id=?').run(d.delivery_id);assert.equal(f.team.pending().length,1);
 }}finally{f.store.close();}
});
test('runtime passes its evidence check to the executor; steer acceptance is never ACK and lost ACK is recovered before cancellation',async()=>{
 const f=fixture(),executor=new SubagentExecutor(f.store,{cwd:f.root,stateRoot:f.root} as any,{} as any,{} as any);let checks=0,steers=0;
 const inspect=executor.inspectDelivery.bind(executor);executor.inspectDelivery=(d,batch)=>{checks++;return inspect(d,batch);};
 const runtime=new TeamRuntime(f.store,{} as any,{kick(){},occupiedSlots:0,maxConcurrent:3} as any,executor);
 try{
  f.store.claim(f.job.id,1);const d=f.add('single');
  (executor as any).live.set(f.job.id,{runId:'run',file:f.file,stopped:false,process:{request:async()=>{steers++;}}});
  await (runtime as any).deliver(d);assert.equal(checks,1);assert.equal(steers,1);assert.equal(f.store.db.prepare('SELECT status FROM team_deliveries').get()!.status,'inflight');
  const received=f.manager.appendMessage({role:'user',content:deliveryText(d),timestamp:2});
  f.store.dispatch([{op:'cancel',task_id:f.job.id}]);
  await (runtime as any).deliver(d);assert.equal(steers,1);assert.equal(f.store.db.prepare('SELECT status FROM team_deliveries').get()!.status,'delivered');assert.equal(JSON.parse(String(f.store.db.prepare('SELECT receipt FROM team_deliveries').get()!.receipt)).entry_id,received);
 }finally{await runtime.close();f.store.close();}
});
test('Pi receipts are independently verified outside the broker; changed ancestry invalidates evidence',async()=>{
 const f=fixture(),executor=new SubagentExecutor(f.store,{cwd:f.root,stateRoot:f.root} as any,{} as any,{} as any);
 try{
  const d=f.add('active'),root=f.manager.getLeafId()!;const received=f.manager.appendMessage({role:'user',content:deliveryText(d),timestamp:2});
  const batch=executor.beginBatch([d]);assert.equal((await executor.inspectDelivery(d,batch))?.entry_id,received);
  f.manager.branch(root);f.manager.appendMessage({role:'user',content:'different active branch',timestamp:3});assert.equal(await executor.inspectDelivery(d,batch),undefined);
 }finally{f.store.close();}
});
test('a cold pending batch groups multiple messages for the same session into one scan',async()=>{
 const f=fixture(),counts={scans:0,bytes:0,records:0,maxRecordBytes:0};let accepts=0;
 const executor={inspectDelivery:(d:any,batch:NativeReceiptBatch)=>{(batch as any).stats=counts;return batch.inspect(d);},acceptDelivery:async()=>{accepts++;return 'waiting_capacity';}};
 const runtime=new TeamRuntime(f.store,{} as any,{kick(){},occupiedSlots:3,maxConcurrent:3} as any,receiver(executor) as any);
 try{f.add('one');f.add('two');(runtime as any).deliverPending();await wait(()=>accepts===2);assert.equal(counts.scans,1);assert.equal(counts.records,2);}
 finally{await runtime.close();f.store.close();}
});
test('unchanged durable blocks stop scanning; file, task, executor and explicit retry wake them',async()=>{
 const f=fixture();let checks=0,accepts=0,generation=0;
 const executor={deliveryState:()=>generation,inspectDelivery:(d:any,batch:NativeReceiptBatch)=>{checks++;return batch.inspect(d);},acceptDelivery:async()=>{accepts++;return 'manual_pause';}};
 const runtime=new TeamRuntime(f.store,{} as any,{kick(){},occupiedSlots:0,maxConcurrent:3} as any,receiver(executor) as any);
 try{
  const d=f.add('blocked');f.store.db.prepare("UPDATE team_deliveries SET status='blocked',blocked_reason='manual_pause',due=?").run(Date.now()+60000);
  (runtime as any).deliverPending();await wait(()=>accepts===1);await new Promise(r=>setTimeout(r,5));
  for(let i=0;i<4;i++){f.store.db.prepare('UPDATE team_deliveries SET due=0').run();(runtime as any).deliverPending();await new Promise(r=>setTimeout(r,5));}assert.equal(checks,1);
  f.manager.appendMessage({role:'user',content:'new native evidence',timestamp:3});(runtime as any).deliverPending();await wait(()=>accepts===2);await new Promise(r=>setTimeout(r,5));
  f.store.db.prepare("UPDATE tasks SET status='paused',pause_reason='waiting_reply' WHERE id=?").run(f.job.id);(runtime as any).deliverPending();await wait(()=>accepts===3);await new Promise(r=>setTimeout(r,5));
  generation++;(runtime as any).deliverPending();await wait(()=>accepts===4);await new Promise(r=>setTimeout(r,5));
  assert(runtime.retry(String(d.message_id)).retried);(runtime as any).deliverPending();await wait(()=>accepts===5);assert.equal(checks,5);
 }finally{await runtime.close();f.store.close();}
});
test('unchanged corrupt evidence is not reread; repaired receipt can ACK without executing the task',async()=>{
 const f=fixture();let accepts=0,checks=0;
 const executor={inspectDelivery:(d:any,b:NativeReceiptBatch)=>{checks++;return b.inspect(d);},acceptDelivery:async()=>{accepts++;return 'waiting_executor';}};
 const runtime=new TeamRuntime(f.store,{} as any,{kick(){}} as any,receiver(executor) as any);
 try{
  const d=f.add('repair');appendFileSync(f.file,'{"broken"');(runtime as any).deliverPending();await wait(()=>f.store.db.prepare('SELECT blocked_reason FROM team_deliveries').get()?.blocked_reason==='session_evidence_unavailable');await new Promise(r=>setTimeout(r,5));
  (runtime as any).deliverPending();assert.equal(checks,1);assert.equal(accepts,0);
  // Restore the exact known fixture, then append a persisted user envelope.
  const fs=await import('node:fs');fs.writeFileSync(f.file,JSON.stringify({type:'session',version:3,id:f.manager.getSessionId()})+'\n'+JSON.stringify({type:'message',id:'restored-ack',parentId:null,message:{role:'user',content:deliveryText(d)}})+'\n');
  (runtime as any).deliverPending();await wait(()=>f.store.db.prepare('SELECT status FROM team_deliveries').get()?.status==='delivered');assert.equal(accepts,0);
 }finally{await runtime.close();f.store.close();}
});

test('temporary waits wake on capacity changes and retain a timed fallback for unobserved readiness',async()=>{
 const f=fixture();let accepts=0;const controller={kick(){},occupiedSlots:3,maxConcurrent:3};
 const executor={acceptDelivery:async()=>{accepts++;return 'waiting_capacity';}};
 const runtime=new TeamRuntime(f.store,{} as any,controller as any,receiver(executor) as any);
 try{
  f.add('temporary');(runtime as any).deliverPending();await wait(()=>accepts===1);await new Promise(r=>setTimeout(r,5));
  (runtime as any).deliverPending();assert.equal(accepts,1);
  // A timed fallback still checks readiness even when control metadata is identical.
  f.store.db.prepare('UPDATE team_deliveries SET due=0').run();(runtime as any).deliverPending();await wait(()=>accepts===2);await new Promise(r=>setTimeout(r,5));
  controller.occupiedSlots=0;(runtime as any).deliverPending();await wait(()=>accepts===3);
 }finally{await runtime.close();f.store.close();}
});

test('a changed-during-read snapshot is retried even after native writing has stopped',async()=>{
 const f=fixture();let checks=0,accepts=0;const d=f.add('snapshot-race');f.manager.appendMessage({role:'user',content:deliveryText(d),timestamp:2});
 const executor={inspectDelivery:(row:any,b:NativeReceiptBatch)=>{if(++checks===1)throw Error('team_session_changed_during_scan');return b.inspect(row);},acceptDelivery:async()=>{accepts++;return 'waiting_executor';}};
 const runtime=new TeamRuntime(f.store,{} as any,{kick(){}} as any,receiver(executor) as any);
 try{
  (runtime as any).deliverPending();await wait(()=>f.store.db.prepare('SELECT blocked_reason FROM team_deliveries').get()?.blocked_reason==='waiting_session_evidence');await new Promise(r=>setTimeout(r,5));
  f.store.db.prepare('UPDATE team_deliveries SET due=0').run();(runtime as any).deliverPending();await wait(()=>f.store.db.prepare('SELECT status FROM team_deliveries').get()?.status==='delivered');assert.equal(accepts,0);assert.equal(checks,2);
 }finally{await runtime.close();f.store.close();}
});
