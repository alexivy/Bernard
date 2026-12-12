import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TaskStore} from '../src/store.ts';
import {installOriginTables} from '../runtime/task-origins.ts';
import {BranchController} from '../runtime/admission.ts';
import {NativeInteractions,type NativeInteractionRequest} from '../runtime/native-interactions.ts';
import {MainActivity,TRACE_LIMIT,BRANCH_DEBOUNCE_MS} from '../runtime/main-activity.ts';
// The Webchat cleaner is plain JS shipped by another package; it is loaded dynamically and typed loosely on purpose.
const {cleanStreamFrame}:{cleanStreamFrame:(frame:unknown)=>any}=await import('../../../connect/webchat/frontend/stream.mjs' as string);
import {TeamRuntime} from '../runtime/team-runtime.ts';
import {TeamMessages} from '../runtime/team-messages.ts';

/** A manual scheduler: tests never sleep for the real debounce interval. */
function clock(){
 const jobs=new Map<number,{run:()=>void;ms:number}>();let next=1;
 return {schedule:(run:()=>void,ms:number)=>{const id=next++;jobs.set(id,{run,ms});return {cancel:()=>{jobs.delete(id);}};},
  fire(){const due=[...jobs.entries()];jobs.clear();for(const [,job] of due)job.run();},pending:()=>jobs.size,delay:()=>[...jobs.values()][0]?.ms};
}
const frames=(activity:MainActivity)=>{const out:any[]=[];activity.subscribe(frame=>out.push(frame));out.length=0;return out;};

test('branchChanged coalesces into one catalog.changed branch frame and allocates seq only when it fires',()=>{
 const c=clock(),subject='s'.repeat(64),a=new MainActivity('epoch',()=>subject,true,c.schedule),out=frames(a);
 for(let index=0;index<25;index++)a.branchChanged(subject);
 assert.equal(c.pending(),1);assert.equal(c.delay(),BRANCH_DEBOUNCE_MS);assert.equal(out.length,0);
 const before=a.snapshot().seq;
 c.fire();
 assert.deepEqual(out.map(f=>f.event),['catalog.changed']);assert.equal(out[0].branch,true);
 assert.equal(out[0].seq,before+1);
 assert.deepEqual(Object.keys(out[0]).sort(),['branch','event','runtime_epoch','seq']);
 // Two separate bursts give two contiguous sequence numbers.
 a.branchChanged(subject);c.fire();
 assert.deepEqual(out.map(f=>f.seq),[before+1,before+2]);
});

test('branchChanged is dropped when the subject is not the authority, when authority changes, and after close',()=>{
 const c=clock();let authority:string|undefined='a'.repeat(64);
 const a=new MainActivity('epoch',()=>authority,true,c.schedule),out=frames(a);
 a.branchChanged('b'.repeat(64));a.branchChanged('');assert.equal(c.pending(),0);
 a.branchChanged('a'.repeat(64));authority='b'.repeat(64);c.fire();
 assert.equal(out.filter(f=>f.event==='catalog.changed').length,0);
 authority='a'.repeat(64);a.branchChanged('a'.repeat(64));assert.equal(c.pending(),1);
 a.close();assert.equal(c.pending(),0);
 a.branchChanged('a'.repeat(64));assert.equal(c.pending(),0);
});

test('a branch frame carries no task identity, text or execution metadata',()=>{
 const c=clock(),subject='s'.repeat(64),a=new MainActivity('epoch',()=>subject,true,c.schedule),out=frames(a);
 a.begin('private-run',false,subject);out.length=0;
 a.branchChanged(subject);c.fire();
 assert.equal(JSON.stringify(out[0]).includes('private-run'),false);
 assert.deepEqual(out[0].current,undefined);
});

test('main trace keeps at most 12 coarse steps, sanitises names, closes unfinished steps and survives until the next run',()=>{
 const subject='s'.repeat(64),a=new MainActivity('epoch',()=>subject,true),out=frames(a);
 a.begin('run-1',false,subject);
 for(let index=0;index<20;index++){
  a.observe('run-1',{type:'tool_execution_start',toolCallId:'c'+index,toolName:'tool'+index,args:{secret:'SECRET-ARGS'}});
  a.observe('run-1',{type:'tool_execution_end',toolCallId:'c'+index,isError:index===3,result:'SECRET-RESULT'});
 }
 const last=out.at(-1);
 assert.equal(last.trace.length,TRACE_LIMIT);
 assert.equal(last.trace.at(-1).name,'tool19');assert.equal(last.trace.at(-1).state,'succeeded');
 assert.deepEqual(Object.keys(last.trace[0]).sort(),['ended_at','name','started_at','state']);
 assert.equal(JSON.stringify(out).includes('SECRET'),false);
 a.observe('run-1',{type:'tool_execution_start',toolCallId:'x',toolName:'bad‮\u0007name'+'z'.repeat(100),args:{}});
 const named=(a.snapshot().current as any).trace.at(-1);
 assert.equal(/[‮\u0007]/.test(named.name),false);assert.ok(named.name.length<=64);assert.equal(named.state,'running');
 a.finish('run-1','approved');
 const finished=out.at(-1);
 assert.equal(finished.event,'reply.commit');assert.equal(finished.trace.at(-1).state,'failed');assert.ok(finished.trace.at(-1).ended_at);
 // Terminal trace stays visible until a new run starts.
 assert.equal((a.snapshot().current as any).trace.length,TRACE_LIMIT);
 a.begin('run-2',false,subject);
 assert.equal((a.snapshot().current as any).trace,undefined);
});

test('control() pause emits a change signal after commit, and a replay does not',()=>{
 const dir=mkdtempSync(join(tmpdir(),'signal-control-')),store=new TaskStore(join(dir,'tasks.sqlite'),dir,dir);installOriginTables(store);
 let signals=0;
 const c=new BranchController(store,async()=>{throw Error('unused');},2,undefined,()=>{signals++;});
 try{
  const origin={role:'front',project:'synthetic',channel:'feishu:owner'};
  store.db.prepare('INSERT INTO route_origins VALUES(?,?)').run('s',JSON.stringify(origin));
  const [job]=store.dispatch([{op:'start',title:'t',instruction:'i',cwd:dir}]);
  store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job.id,JSON.stringify(origin));
  const request={task_id:job.id,expected_revision:1,operation:'pause' as const};
  const first=c.control(request,origin,'turn');
  assert.equal(first.duplicate,false);assert.equal(signals,1);assert.equal(store.get(job.id)!.pause_reason,'manual');
  const again=c.control(request,origin,'turn');
  assert.equal(again.duplicate,true);assert.equal(signals,1);
 }finally{store.close();rmSync(dir,{recursive:true,force:true});}
});

test('a failing onChange never breaks BranchController.control or construction with four arguments',()=>{
 const dir=mkdtempSync(join(tmpdir(),'signal-throw-')),store=new TaskStore(join(dir,'tasks.sqlite'),dir,dir);installOriginTables(store);
 const origin={role:'front',project:'synthetic',channel:'feishu:owner'};
 try{
  const other=mkdtempSync(join(tmpdir(),'signal-legacy-')),legacyStore=new TaskStore(join(other,'tasks.sqlite'),other,other);installOriginTables(legacyStore);
  // The pre-existing four-argument construction keeps working and needs no signal.
  const legacy=new BranchController(legacyStore,async()=>{throw Error('unused');},2);
  assert.equal(legacy.isStopping('x',1),false);legacyStore.close();rmSync(other,{recursive:true,force:true});
  const c=new BranchController(store,async()=>{throw Error('unused');},2,undefined,()=>{throw Error('signal failure');});
  store.db.prepare('INSERT INTO route_origins VALUES(?,?)').run('s',JSON.stringify(origin));
  const [job]=store.dispatch([{op:'start',title:'t',instruction:'i',cwd:dir}]);
  store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job.id,JSON.stringify(origin));
  assert.doesNotThrow(()=>c.control({task_id:job.id,expected_revision:1,operation:'pause'},origin,'turn'));
 }finally{store.close();rmSync(dir,{recursive:true,force:true});}
});

test('NativeInteractions signals on request, resolve and invalidation, and a throwing signal is harmless',async()=>{
 const root=mkdtempSync(join(tmpdir(),'signal-native-')),store=new TaskStore(join(root,'tasks.sqlite'),root,join(root,'branch'));
 const origin={role:'front',project:'synthetic',channel:'web:synthetic'};
 const [job]=store.dispatch([{op:'start',title:'S',instruction:'S',executor:'native'}]);store.claim(job.id,job.revision);store.setSession(job.id,'native:session');
 store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job.id,JSON.stringify(origin));
 const service=new NativeInteractions(store,root);let signals=0,fail=false;
 service.setChangeSignal(()=>{signals++;if(fail)throw Error('boom');});
 service.setNotifier(()=>undefined,o=>o.project===origin.project&&o.channel===origin.channel?o:undefined);
 const make=():NativeInteractionRequest=>({executor:'native',sessionRef:'native:session',kind:'approval',summary:'s',choices:[{id:'allow',label:'Allow'}],signal:new AbortController().signal});
 try{
  const first=service.request(job,make());
  assert.equal(signals,1);assert.equal(service.isWaiting(job.id,job.revision),true);
  const id=service.listPending(origin)[0].interaction_id;
  assert.equal(service.resolveFromMain(origin,{interaction_id:id,decision:'allow'}).accepted,true);
  await first;assert.equal(signals,2);
  // A task change invalidates the next pending request through sweep.
  fail=true;
  const second=service.request(job,make());second.catch(()=>{});
  assert.equal(signals,3);
  store.db.prepare("UPDATE tasks SET status='paused' WHERE id=?").run(job.id);
  service.sweep();
  assert.equal(signals,4);
  await assert.rejects(second);
  assert.equal(service.isWaiting(job.id,job.revision),false);
 }finally{service.close();store.db.close();rmSync(root,{recursive:true,force:true});}
});

test('the longest tool name the server emits always passes the Webchat cleaner, trace and activity alike',()=>{
 const subject='s'.repeat(64),a=new MainActivity('epoch',()=>subject,true),out=frames(a);
 const names=['😀'.repeat(200),'a'.repeat(200),'中'.repeat(70),'a😀'.repeat(50),'x'.repeat(63)+'‮'+'y'.repeat(10),'  pad  '+'k'.repeat(80)];
 a.begin('run-1',false,subject);
 names.forEach((name,index)=>{
  a.observe('run-1',{type:'tool_execution_start',toolCallId:'c'+index,toolName:name});
  a.observe('run-1',{type:'tool_execution_end',toolCallId:'c'+index,isError:false});
 });
 const snapshot=a.snapshot() as any;
 assert.equal(snapshot.current.trace.length,names.length);
 for(const step of snapshot.current.trace){
  assert.ok(Array.from(step.name as string).length<=64);
  assert.equal(/[\p{Cc}\p{Bidi_Control}]/u.test(step.name),false);
 }
 // Every frame the server produced must survive the cleaner with its trace intact, never be dropped or lose the trace.
 for(const frame of [snapshot,...out]){
  const clean=cleanStreamFrame(frame) as any;
  assert.ok(clean,'server frame rejected by the Webchat cleaner: '+frame.event);
  const current=clean.current??clean;
  if(frame.trace||frame.current?.trace)assert.deepEqual(current.trace.map((step:any)=>step.name),(frame.current??frame).trace.map((step:any)=>step.name));
  if(current.activity?.tool)assert.ok(Array.from(current.activity.tool.name as string).length<=64);
 }
 // The longest legal name is exactly 64 code points and passes.
 const longest=(snapshot.current.trace as any[]).find(step=>Array.from(step.name as string).length===64);
 assert.ok(longest);
});

test('a delivery to a task triggers the branch signal after acceptDelivery returns, other targets do not',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'signal-delivery-')),store=new TaskStore(join(dir,'tasks.sqlite'),dir,dir);installOriginTables(store);
 const origin={role:'front',project:'synthetic',channel:'feishu:synthetic'};
 const [job]=store.dispatch([{op:'start',title:'waiting',instruction:'i',cwd:dir}]);
 store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job.id,JSON.stringify(origin));
 // deliver() reads main_turns for main-targeted deliveries; the minimal fixture needs the table the real ingress owns.
 store.db.exec('CREATE TABLE IF NOT EXISTS main_turns(id TEXT PRIMARY KEY,route TEXT,kind TEXT,payload TEXT,status TEXT,created INTEGER,approved INTEGER DEFAULT 0)');
 store.db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created) VALUES('turn-1','feishu:synthetic','team','{}','pending',1)").run();
 const order:string[]=[];let status='waiting_executor';
 const executor:any={beginBatch:()=>({}),inspectDelivery:()=>undefined,deliveryState:()=>1,
  acceptDelivery:async()=>{order.push('accept');return status;}};
 let signals=0;
 const main:any={branchChanged(){order.push('signal');signals++;},sessionRef:()=>undefined,beginReceiptBatch:()=>({}),inspectReceipt:()=>undefined,receiptState:()=>1,
  enqueueTeam:()=>({event_id:'turn-1'}),confirmTurn(){}};
 const runtime=new TeamRuntime(store,{kick(){},occupiedSlots:0,maxConcurrent:3} as any,executor,main);
 const team=new TeamMessages(store.db);
 const add=(key:string,target:any)=>{
  const id=team.accept({producer_key:key,sender_kind:'main',origin,kind:'message',background:'b',message:'m '+key});
  team.acceptPlan(id,{deliveries:[target],task_actions:[]},'router',{});
  return store.db.prepare('SELECT * FROM team_deliveries WHERE message_id=?').get(id) as any;
 };
 try{
  const toTask=add('task',{target_kind:'task',target_id:job.id,target_revision:1,background:'b',message:'m task'});
  await (runtime as any).deliver(toTask);
  assert.deepEqual(order,['accept','signal']);assert.equal(signals,1);
  // A blocked or obsolete outcome still passes through the same call site: the task may have been re-queued before it.
  status='obsolete';await (runtime as any).deliver(add('task2',{target_kind:'task',target_id:job.id,target_revision:1,background:'b',message:'m task2'}));
  assert.equal(signals,2);
  const toMain=add('main',{target_kind:'main',target_id:'main',background:'b',message:'m main'});
  await (runtime as any).deliver(toMain);
  assert.equal(signals,2);assert.deepEqual(order.filter(item=>item==='accept').length,2);
 }finally{await runtime.close();store.close();rmSync(dir,{recursive:true,force:true});}
});
