import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TaskStore,type Job} from '../src/store.ts';
import {ExecutorRegistry,lazyExecutor,type BranchExecutor} from '../runtime/executors.ts';
import {BranchReportHost} from '../runtime/branch-reports.ts';
import {TeamMessages} from '../runtime/team-messages.ts';
import {TeamRuntime} from '../runtime/team-runtime.ts';
import {resumeWaitingReply,bindBranchDeliveries,pendingBranchDeliveries} from '../runtime/branch-delivery.ts';
import {createAdmissionSchema} from '../runtime/admission-store.ts';
import {SubagentExecutor} from '../runtime/subagent-worker.ts';
import {SessionManager} from '@earendil-works/pi-coding-agent';
import {deliveryText} from '../runtime/team-receiver.ts';
const origin={role:'front',channel:'feishu:synthetic',project:'synthetic'};
function fixture(executorId='synthetic'){
 const root=mkdtempSync(join(tmpdir(),'generic-executor-')),store=new TaskStore(join(root,'state.sqlite'),root,root),team=new TeamMessages(store.db);createAdmissionSchema(store.db);
 const job=store.dispatch([{op:'start',title:'synthetic work',instruction:'synthetic requirement'}])[0];
 store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job.id,JSON.stringify({...origin,executor:executorId}));
 const delivery=(key='synthetic-message',message='additional requirement')=>{const id=team.accept({producer_key:key,sender_kind:'main',origin,kind:'message',background:'authorized work',message});
  team.acceptPlan(id,{deliveries:[{target_kind:'task',target_id:job.id,target_revision:1,executor:executorId,background:'authorized work',message}],task_actions:[]},'router',{});
  return store.db.prepare('SELECT * FROM team_deliveries WHERE message_id=?').get(id)!;};
 return {root,store,team,job,delivery};
}
const worker=(ref:string)=>({sessionFile:ref,appliedRevision:0,run:async()=>'synthetic result',abort:async()=>{},dispose(){}});
function fakeAdapter(overrides:Partial<BranchExecutor>={}):BranchExecutor{return {factory:async()=>worker('native:opaque'),inspectDelivery:async()=>undefined,deliveryState:()=>null,acceptDelivery:async()=> 'waiting_executor',...overrides};}

test('planning and startup select one persisted executor and never reset its native ref',async()=>{
 const f=fixture(),policy={default_executor:'pi',allowed_branch_executors:['pi','synthetic']};let pi=0,other=0;
 const registry=new ExecutorRegistry(f.store,policy).register('pi',fakeAdapter({factory:async()=>{pi++;return worker('pi-ref');}})).register('synthetic',fakeAdapter({factory:async()=>{other++;return worker('native:opaque');}}));
 try{
  registry.validatePolicy();assert.equal(registry.resolveExecutor(f.job.id),'synthetic');
  f.store.setSession(f.job.id,'native:opaque');policy.default_executor='pi';
  await registry.factory(f.store.get(f.job.id)!);assert.equal(other,1);assert.equal(pi,0);assert.equal(f.store.get(f.job.id)!.session_file,'native:opaque');
  policy.allowed_branch_executors=['pi'];await assert.rejects(registry.factory(f.store.get(f.job.id)!),/executor_disabled/);
  assert.equal(registry.resolveExecutor(f.job.id),'synthetic');assert.equal(f.store.get(f.job.id)!.session_file,'native:opaque');
 }finally{f.store.close();}
});

test('an existing native session requires a persisted or explicit executor binding',async()=>{
 const f=fixture(),policy={default_executor:'codex',allowed_branch_executors:['pi','codex']};
 const registry=new ExecutorRegistry(f.store,policy).register('pi',fakeAdapter()).register('codex',fakeAdapter());
 try{
  f.store.db.prepare('UPDATE task_origins SET origin=? WHERE task_id=?').run(JSON.stringify(origin),f.job.id);
  f.store.setSession(f.job.id,'opaque session predating executor bindings');
  assert.throws(()=>registry.resolveExecutor(f.job.id),/executor_binding_required/);
  await assert.rejects(registry.factory(f.store.get(f.job.id)!),/executor_binding_required/);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM task_executors').get()!.n,0);
  assert.equal(f.store.get(f.job.id)!.session_file,'opaque session predating executor bindings');
  f.store.db.prepare('UPDATE task_origins SET origin=? WHERE task_id=?').run(JSON.stringify({...origin,executor:'pi'}),f.job.id);
  assert.equal(registry.resolveExecutor(f.job.id),'pi');
  const fresh=f.store.dispatch([{op:'start',title:'new unbound task',instruction:'synthetic requirement'}])[0];
  f.store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(fresh.id,JSON.stringify(origin));
  assert.equal(registry.resolveExecutor(fresh.id),'codex');
 }finally{f.store.close();}
});

test('execution preflight delegates opaque references without creating bindings or task revisions',async()=>{
 const f=fixture();f.store.setSession(f.job.id,'opaque:synthetic');const before=f.store.get(f.job.id);let starts=0,checks=0;
 const registry=new ExecutorRegistry(f.store,{default_executor:'synthetic',allowed_branch_executors:['synthetic']}).register('synthetic',fakeAdapter({
  validate:job=>{checks++;assert.equal(job?.session_file,'opaque:synthetic');throw Error('synthetic_native_session_unavailable');},factory:async()=>{starts++;return worker('unused');}}));
 try{
  await assert.rejects(registry.prepareActions([{op:'update',task_id:f.job.id,instruction:'authorized continuation'}]),/synthetic_native_session_unavailable/);
  assert.deepEqual(f.store.get(f.job.id),before);assert.equal(starts,0);assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM task_executors').get()!.n,0);
  registry.validateActions([{op:'pause',task_id:f.job.id},{op:'cancel',task_id:f.job.id}]);assert.equal(checks,1);
 }finally{f.store.close();}
});

test('Pi preflight rejects unusable native references while keeping an existing valid file',async()=>{
 const f=fixture(),executor=new SubagentExecutor(f.store,{cwd:f.root,stateRoot:f.root} as any,{} as any,{} as any),previous=process.env.BERNARD_RUN_ROOT;
 await executor.initialize();process.env.BERNARD_RUN_ROOT=f.root;
 try{
  assert.doesNotThrow(()=>executor.validate());
  assert.doesNotThrow(()=>executor.validate({...f.job,session_file:join(f.root,'subagent-sessions',`pending-${f.job.id}.jsonl`)}));
  assert.throws(()=>executor.validate({...f.job,session_file:'retired://synthetic'}),/pi_session_unavailable/);
  assert.throws(()=>executor.validate({...f.job,session_file:join(f.root,'missing.jsonl')}),/pi_session_unavailable/);
  const manager=SessionManager.create(f.root,f.root);manager.appendMessage({role:'user',content:'synthetic',timestamp:1});
  assert.doesNotThrow(()=>executor.validate({...f.job,session_file:manager.getSessionFile()!}));
 }finally{if(previous===undefined)delete process.env.BERNARD_RUN_ROOT;else process.env.BERNARD_RUN_ROOT=previous;f.store.close();}
});

test('async native evidence and non-file references recover ACK before task cancellation checks',async()=>{
 const f=fixture();let accepts=0,scans=0;
 const proof={executor:'synthetic',native:{conversation:'opaque',position:17}};
 const registry=new ExecutorRegistry(f.store,{default_executor:'synthetic',allowed_branch_executors:['synthetic']}).register('synthetic',fakeAdapter({
  beginBatch:ds=>({ids:ds.map(d=>d.delivery_id)}),inspectDelivery:async(d,batch)=>{scans++;assert(batch.ids.includes(d.delivery_id));return proof;},
  acceptDelivery:async()=>{accepts++;return 'inflight';},deliveryState:()=>1}));
 const runtime=new TeamRuntime(f.store,{} as any,{kick(){},occupiedSlots:0,maxConcurrent:3} as any,registry);
 try{
  registry.resolveExecutor(f.job.id);f.store.setSession(f.job.id,'native:opaque');const d=f.delivery();
  f.store.db.prepare('UPDATE team_deliveries SET target_session=? WHERE delivery_id=?').run('native:opaque',d.delivery_id);
  f.store.dispatch([{op:'cancel',task_id:f.job.id}]);
  await (runtime as any).deliver({...d,target_session:'native:opaque'});
  const row=f.store.db.prepare('SELECT status,receipt FROM team_deliveries').get()!;
  assert.equal(row.status,'delivered');assert.deepEqual(JSON.parse(String(row.receipt)),proof);assert.equal(scans,1);assert.equal(accepts,0);
 }finally{await runtime.close();f.store.close();}
});

test('uncertain native evidence blocks instead of sending the message again',async()=>{
 const f=fixture();let accepts=0;
 const registry=new ExecutorRegistry(f.store,{default_executor:'synthetic',allowed_branch_executors:['synthetic']}).register('synthetic',fakeAdapter({
  inspectDelivery:async()=>{throw Error('native_receipt_uncertain');},acceptDelivery:async()=>{accepts++;return 'inflight';}}));
 const runtime=new TeamRuntime(f.store,{} as any,{kick(){}} as any,registry);
 try{registry.resolveExecutor(f.job.id);const d=f.delivery();await (runtime as any).deliver({...d,target_session:'native:opaque'});
  const row=f.store.db.prepare('SELECT status,blocked_reason FROM team_deliveries').get()!;assert.equal(row.status,'blocked');assert.equal(row.blocked_reason,'session_evidence_unavailable');assert.equal(accepts,0);
 }finally{await runtime.close();f.store.close();}
});

for(const stage of ['missing binding','unavailable selection','session hook','batch hook'])test(stage+' does not poison a healthy executor in the same queue batch',async()=>{
 const f=fixture('broken'),healthy=f.store.dispatch([{op:'start',title:'healthy queued work',instruction:'synthetic requirement'}])[0];
 f.store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(healthy.id,JSON.stringify({...origin,executor:'healthy'}));
 f.store.setSession(healthy.id,'opaque:healthy');f.store.setSession(f.job.id,'opaque:broken');
 const proof={executor:'healthy',native:{anchor:'already-received'}},batches:string[][]=[];let accepts=0;
 const registry=new ExecutorRegistry(f.store,{default_executor:'healthy',allowed_branch_executors:stage.endsWith('hook')?['healthy','broken']:['healthy']}).register('healthy',fakeAdapter({
  sessionRef:job=>job.session_file||undefined,beginBatch:ds=>{batches.push(ds.map(d=>d.target_id));return 'healthy-batch';},
  inspectDelivery:async(_d,batch)=>{assert.equal(batch,'healthy-batch');return proof;},acceptDelivery:async()=>{accepts++;return 'inflight';},
 }));
 if(stage==='missing binding')f.store.db.prepare('INSERT INTO task_executors VALUES(?,?)').run(f.job.id,'broken');
 if(stage==='session hook'||stage==='batch hook')registry.register('broken',fakeAdapter({
  sessionRef:job=>{if(stage==='session hook')throw Error('synthetic_session_hook_failed');return job.session_file||undefined;},
  beginBatch:()=>{throw Error('synthetic_batch_hook_failed');},deliveryState:()=>{throw Error('synthetic_state_hook_failed');},
  acceptDelivery:async()=>{throw Error('broken executor must never receive input');},
 }));
 const broken=f.delivery(),message=f.team.accept({producer_key:'healthy-message',sender_kind:'main',origin,kind:'message',background:'authorized work',message:'already received'});
 if(stage==='unavailable selection')f.store.db.prepare('UPDATE team_deliveries SET executor=NULL WHERE delivery_id=?').run(broken.delivery_id);
 f.team.acceptPlan(message,{deliveries:[{target_kind:'task',target_id:healthy.id,target_revision:1,executor:'healthy',target_session:'opaque:healthy',background:'authorized work',message:'already received'}],task_actions:[]},'router',{});
 f.store.dispatch([{op:'cancel',task_id:healthy.id}]);
 const runtime=new TeamRuntime(f.store,{snapshot:()=>[]} as any,{kick(){},occupiedSlots:0,maxConcurrent:3} as any,registry);
 try{
  assert.doesNotThrow(()=>runtime.kick());
  const deadline=Date.now()+1000;while(f.store.db.prepare('SELECT status FROM team_deliveries WHERE message_id=?').get(message)?.status!=='delivered'){
   if(Date.now()>deadline)throw Error('healthy executor delivery did not progress');await new Promise(resolve=>setTimeout(resolve,5));
  }
  const blocked=f.store.db.prepare('SELECT * FROM team_deliveries WHERE delivery_id=?').get(broken.delivery_id)!;
  assert.equal(blocked.status,'blocked');assert.equal(blocked.blocked_reason,'session_evidence_unavailable');assert.equal(blocked.attempts,0);assert.ok(blocked.fault_message_id);
  assert.equal(blocked.error,stage==='session hook'?'synthetic_session_hook_failed':stage==='batch hook'?'synthetic_batch_hook_failed':'executor_unavailable:broken');
  assert.deepEqual(JSON.parse(String(f.store.db.prepare('SELECT receipt FROM team_deliveries WHERE message_id=?').get(message)!.receipt)),proof);
  assert.deepEqual(batches,[[healthy.id]]);assert.equal(accepts,0);
  assert.doesNotThrow(()=>runtime.kick());
  assert.equal(f.store.db.prepare("SELECT COUNT(*) n FROM team_messages WHERE kind='control_fault'").get()!.n,1);
 }finally{await runtime.close();f.store.close();}
});

test('initial delivery binding preserves executor and native session ownership',()=>{
 const f=fixture();new ExecutorRegistry(f.store,{default_executor:'synthetic',allowed_branch_executors:['synthetic']});
 try{
  const d=f.delivery();assert.equal(pendingBranchDeliveries(f.store,f.job,'synthetic').length,1);f.store.claim(f.job.id,1);
  bindBranchDeliveries(f.store,[d],'synthetic','native:first','run-one');
  assert.throws(()=>bindBranchDeliveries(f.store,[d],'another','native:first','run-two'),/executor_changed/);
  assert.throws(()=>bindBranchDeliveries(f.store,[d],'synthetic','native:second','run-two'),/session_changed/);
  assert.throws(()=>bindBranchDeliveries(f.store,[d],'synthetic','native:first','run-two'),/attempt_uncertain/);
  assert.equal(pendingBranchDeliveries(f.store,f.job,'synthetic','native:first').length,1);assert.equal(pendingBranchDeliveries(f.store,f.job,'synthetic','native:second').length,0);
 }finally{f.store.close();}
});

for(const executorId of ['synthetic','claude-fixture'])test(executorId+' uses opaque sessions and evidence after the old session is cancelled',async()=>{
 const f=fixture(executorId),oldRef=executorId+' conversation ☃',nativeProof={executor:executorId,evidence:{position:17,anchor:'verified-envelope'}};
 let sent=0,checked='';
 const registry=new ExecutorRegistry(f.store,{default_executor:executorId,allowed_branch_executors:[executorId]}).register(executorId,fakeAdapter({
  sessionRef:job=>job.session_file||undefined,
  inspectDelivery:async d=>{checked=d.target_session;return nativeProof;},
  acceptDelivery:async()=>{sent++;return 'inflight';},
 }));
 const runtime=new TeamRuntime(f.store,{} as any,{kick(){},occupiedSlots:0,maxConcurrent:3} as any,registry);
 try{
  registry.resolveExecutor(f.job.id);f.store.setSession(f.job.id,oldRef);const d=f.delivery();
  f.store.db.prepare('UPDATE team_deliveries SET target_session=? WHERE delivery_id=?').run(oldRef,d.delivery_id);
  f.store.setSession(f.job.id,executorId+' newer session');f.store.dispatch([{op:'cancel',task_id:f.job.id}]);
  await (runtime as any).deliver({...d,target_session:oldRef});
  assert.equal(checked,oldRef);assert.equal(sent,0);
  const row=f.store.db.prepare('SELECT status,receipt FROM team_deliveries').get()!;
  assert.equal(row.status,'delivered');assert.deepEqual(JSON.parse(String(row.receipt)),nativeProof);
 }finally{await runtime.close();f.store.close();}
});

test('an adapter cannot ACK another executor binding',()=>{
 const f=fixture('claude-fixture');
 const registry=new ExecutorRegistry(f.store,{default_executor:'claude-fixture',allowed_branch_executors:['claude-fixture']}).register('claude-fixture',fakeAdapter());
 try{registry.resolveExecutor(f.job.id);const d=f.delivery();assert.throws(()=>registry.ackDelivery(d,{executor:'another',proof:'forged'}),/executor_mismatch/);assert.equal(f.store.db.prepare('SELECT status FROM team_deliveries').get()!.status,'pending');}
 finally{f.store.close();}
});

test('Pi startup recovers lost ACK and blocks an attempted message instead of injecting it again',async()=>{
 const f=fixture('pi-subagents-sdk'),executor=new SubagentExecutor(f.store,{cwd:f.root,stateRoot:f.root} as any,{} as any,{} as any);
 const manager=SessionManager.create(f.root,f.root);manager.appendMessage({role:'user',content:'original instruction',timestamp:1});
 const ref=manager.getSessionFile()!;f.store.setSession(f.job.id,ref);f.store.claim(f.job.id,1);
 try{
  const d=f.delivery(),known=f.delivery('known-received','native already received this');bindBranchDeliveries(f.store,[d,known],'pi-subagents-sdk',ref,'old-attempt');
  manager.appendMessage({role:'user',content:deliveryText(known),timestamp:2});
  assert.equal((await (executor as any).initialDeliveries(f.job,ref)).length,0);
  assert.equal(f.store.db.prepare('SELECT blocked_reason FROM team_deliveries WHERE delivery_id=?').get(d.delivery_id)!.blocked_reason,'session_evidence_unavailable');
  assert.equal(f.store.db.prepare('SELECT status FROM team_deliveries WHERE delivery_id=?').get(known.delivery_id)!.status,'delivered');
  const received=manager.appendMessage({role:'user',content:deliveryText(d),timestamp:3});
  // Evidence recovery uses the regular adapter inspector even after the record
  // has entered the no-replay block; it must not depend on task liveness.
  const row=f.store.db.prepare('SELECT * FROM team_deliveries WHERE delivery_id=?').get(d.delivery_id)!;
  const proof=await executor.inspectDelivery(row);assert.equal(proof.entry_id,received);executor.ackDelivery(row,proof);
  assert.equal(f.store.db.prepare('SELECT status FROM team_deliveries WHERE delivery_id=?').get(d.delivery_id)!.status,'delivered');
 }finally{f.store.close();}
});

test('lazy optional executor is initialized once and reuses one native batch',async()=>{
 const f=fixture();let loads=0,batches=0,reads=0;
 const lazy=lazyExecutor(async()=>{loads++;return fakeAdapter({beginBatch:ds=>{batches++;return ds.length;},inspectDelivery:async(_d,b)=>{assert.equal(b,2);reads++;}});});
 try{assert.equal(loads,0);const batch=lazy.beginBatch!([{},{}]);await Promise.all([lazy.inspectDelivery({},batch),lazy.inspectDelivery({},batch)]);assert.equal(loads,1);assert.equal(batches,1);assert.equal(reads,2);}
 finally{f.store.close();}
});

test('a lazy Claude fixture without a native ACK hook uses the generic receipt ledger',async()=>{
 const f=fixture('claude-fixture'),proof={executor:'claude-fixture',evidence:{anchor:'opaque-native-confirmation'}};let loads=0;
 const adapter=lazyExecutor(async()=>{loads++;return fakeAdapter({inspectDelivery:async()=>proof});});
 const registry=new ExecutorRegistry(f.store,{default_executor:'claude-fixture',allowed_branch_executors:['claude-fixture']}).register('claude-fixture',adapter);
 const runtime=new TeamRuntime(f.store,{} as any,{kick(){}} as any,registry);
 try{
  registry.resolveExecutor(f.job.id);const d=f.delivery();f.store.setSession(f.job.id,'opaque:claude-session');
  f.store.db.prepare('UPDATE team_deliveries SET target_session=? WHERE delivery_id=?').run('opaque:claude-session',d.delivery_id);
  f.store.dispatch([{op:'cancel',task_id:f.job.id}]);
  await (runtime as any).deliver({...d,target_session:'opaque:claude-session'});
  assert.equal(loads,1);assert.equal(adapter.ackDelivery,undefined);
  const received=f.store.db.prepare('SELECT status,receipt FROM team_deliveries').get()!;
  assert.equal(received.status,'delivered');assert.deepEqual(JSON.parse(String(received.receipt)),proof);
 }finally{await runtime.close();f.store.close();}
});

test('report idempotency scopes task, revision and native session and verifies its ledger binding',()=>{
 const f=fixture(),reports=new BranchReportHost(f.store,{cwd:f.root,stateRoot:f.root} as any);
 const report={kind:'progress' as const,background:'same authorized background',message:'same report body'},ref='opaque:shared';
 try{
  f.store.setSession(f.job.id,ref);f.store.claim(f.job.id,1);
  const first=reports.report(f.job,ref,'call-one',report,undefined,undefined,'shared-scope');
  const other=f.store.dispatch([{op:'start',title:'other task',instruction:'synthetic requirement'}])[0];
  f.store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(other.id,JSON.stringify(origin));f.store.setSession(other.id,ref);f.store.claim(other.id,1);
  const second=reports.report(other,ref,'call-one',report,undefined,undefined,'shared-scope');
  const changed=f.store.dispatch([{op:'update',task_id:f.job.id,instruction:'revised requirement'}])[0];f.store.claim(changed.id,changed.revision);
  const third=reports.report(changed,ref,'call-one',report,undefined,undefined,'shared-scope');
  f.store.setSession(changed.id,'opaque:other-session');
  const fourth=reports.report(changed,'opaque:other-session','call-one',report,undefined,undefined,'shared-scope');
  assert.equal(new Set([first.message_id,second.message_id,third.message_id,fourth.message_id]).size,4);
  assert.equal(reports.report(f.job,ref,'call-one',report,undefined,undefined,'shared-scope').message_id,first.message_id,'an old exact receipt is readable after revision/session changes');
  assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM branch_reports').get()!.n,4);
  assert.throws(()=>reports.report(changed,'opaque:other-session','call-one',{...report,message:'changed body'},undefined,undefined,'shared-scope'),/payload_conflict/);
  const oldRow=f.store.db.prepare('SELECT report_id FROM branch_report_calls WHERE message_id=?').get(String(first.message_id))!;
  f.store.db.prepare('UPDATE branch_report_calls SET report_id=? WHERE message_id=?').run(Number(oldRow.report_id),String(second.message_id));
  assert.throws(()=>reports.report(other,ref,'call-one',report,undefined,undefined,'shared-scope'),/binding_mismatch/);
 }finally{f.store.close();}
});

test('question interruption runs after commit and once, including callback failure and paused replays',()=>{
 const f=fixture(),reports=new BranchReportHost(f.store,{cwd:f.root,stateRoot:f.root} as any);let interrupts=0;
 const input={kind:'question' as const,background:'authorized original task',message:'synthetic question'};
 try{
  f.store.setSession(f.job.id,'opaque:question');f.store.claim(f.job.id,1);
  assert.throws(()=>reports.report(f.job,'opaque:question','question-call',input,()=>{
   interrupts++;assert.equal(f.store.db.isTransaction,false);
   const row=f.store.db.prepare('SELECT message_id FROM branch_report_calls').get()!;assert.ok(row.message_id);
   assert.equal(f.store.get(f.job.id)!.waiting_message_id,row.message_id);
   throw Error('synthetic interruption failure');
  }),/synthetic interruption failure/);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM branch_reports').get()!.n,1);
  f.store.db.prepare("UPDATE tasks SET status='paused' WHERE id=?").run(f.job.id);
  const replay=reports.report(f.job,'opaque:question','question-call',input,()=>{interrupts++;});
  assert.equal(replay.message_id,f.store.get(f.job.id)!.waiting_message_id);assert.equal(interrupts,1);
  assert.throws(()=>reports.report(f.job,'opaque:question','fresh-question',input),/分支要求已变化/);
 }finally{f.store.close();}
});

test('implicit question links require the same durable source and current question ownership',()=>{
 const f=fixture(),reports=new BranchReportHost(f.store,{cwd:f.root,stateRoot:f.root} as any);let kicks=0;
 try{
  f.store.setSession(f.job.id,'opaque:question');f.store.claim(f.job.id,1);
  const question=reports.report(f.job,'opaque:question','question-call',{kind:'question',background:'authorized task',message:'synthetic question'});
  f.store.db.prepare("UPDATE tasks SET status='paused' WHERE id=?").run(f.job.id);
  const incoming=(key:string,source:any)=>{
   const id=f.team.accept({producer_key:key,sender_kind:'main',origin:source,kind:'message',background:'original task',message:'existing verified fact',related_message_ids:[String(question.message_id)]});
   return {target_id:f.job.id,target_revision:1,message_id:id};
  };
  for(const field of ['role','project','channel']){
   const d=incoming('wrong-'+field,{...origin,[field]:'other-source'});
   assert.throws(()=>resumeWaitingReply(f.store,d,()=>{kicks++;},()=>true),/team_reply_origin_denied/);
   assert.equal(f.store.get(f.job.id)!.status,'paused');
  }
  const valid=incoming('same-source',origin);
  f.store.db.prepare('UPDATE team_messages SET source_revision=2 WHERE message_id=?').run(String(question.message_id));
  assert.throws(()=>resumeWaitingReply(f.store,valid,()=>{kicks++;},()=>true),/team_reply_not_current/);
  f.store.db.prepare('UPDATE team_messages SET source_revision=1 WHERE message_id=?').run(String(question.message_id));
  assert.equal(resumeWaitingReply(f.store,valid,()=>{kicks++;},()=>true),'waiting_executor');assert.equal(kicks,1);
 }finally{f.store.close();}
});

test('common report handler binds native source and keeps question/reply policy across executors',()=>{
 const f=fixture(),reports=new BranchReportHost(f.store,{cwd:f.root,stateRoot:f.root} as any);
 try{
  f.store.setSession(f.job.id,'native:opaque');f.store.claim(f.job.id,1);let question='';
  const input={kind:'question' as const,background:'existing task requires clarification',message:'synthetic question'};
  const first=reports.report(f.job,'native:opaque','call-one',input,message=>{question=message;});
  assert.equal(question,input.message);assert.equal(reports.report(f.job,'native:opaque','call-one',input).message_id,first.message_id);
  assert.throws(()=>reports.report(f.job,'native:wrong','call-two',input),/session_mismatch/);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM branch_reports').get()!.n,1);
  assert.throws(()=>reports.report(f.job,'native:opaque','forged',{...input,task_id:'another'} as any),/invalid_fields/);
  assert.throws(()=>reports.report(f.job,'native:opaque','forged-source',{...input,origin:{channel:'wrong'}} as any),/invalid_fields/);
  const reported=JSON.parse(String(f.team.get(String(first.message_id))!.origin));
  assert.deepEqual([reported.role,reported.channel,reported.project],[origin.role,origin.channel,origin.project]);
  const d=f.delivery();f.store.db.prepare("UPDATE tasks SET status='paused',pause_reason='waiting_reply',waiting_message_id=? WHERE id=?").run(String(first.message_id),f.job.id);
  assert.equal(resumeWaitingReply(f.store,d,()=>{},()=>true),'waiting_reply_relation');
  let kicks=0;assert.equal(resumeWaitingReply(f.store,{...d,reply_to_message_id:first.message_id},()=>{kicks++;},()=>false),'waiting_capacity');
  assert.equal(resumeWaitingReply(f.store,{...d,reply_to_message_id:first.message_id},()=>{kicks++;},()=>true),'waiting_executor');
  assert.equal(kicks,1);assert.equal(f.store.get(f.job.id)!.revision,1);assert.equal(f.store.get(f.job.id)!.session_file,'native:opaque');
 }finally{f.store.close();}
});
