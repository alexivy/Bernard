import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SubagentExecutor} from '../runtime/subagent-worker.ts';
import {NOTICE_TEXT_LIMIT,snapshotAttachments} from '../runtime/notice-contract.ts';
import {TaskStore} from '../src/store.ts';
import {TeamMessages} from '../runtime/team-messages.ts';
import {TeamRuntime} from '../runtime/team-runtime.ts';
const origin={project:'synthetic',channel:'feishu:owner',role:'front'};
function fixture(){const root=mkdtempSync(join(tmpdir(),'team-retry-')),store=new TaskStore(join(root,'tasks.sqlite'),root,root),messages=new TeamMessages(store.db);return {root,store,messages};}
test('five temporary failures retain retry eligibility and one control fault; fault failures do not recurse',async()=>{
 const f=fixture();try{
  const id=f.messages.accept({producer_key:'source',sender_kind:'branch',source_task_id:'00000000-0000-4000-8000-123456789abc',source_revision:1,origin,kind:'progress',background:'existing work',message:'facts'});
  f.messages.acceptPlan(id,{deliveries:[{target_kind:'task',target_id:'target',background:'work',message:'facts'}],task_actions:[]},'router',{});
  const d=f.store.db.prepare('SELECT * FROM team_deliveries').get()!,runtime=new TeamRuntime(f.store,{} as any,{} as any,{} as any);
  for(let i=1;i<=7;i++){
   const before=Date.now();(runtime as any).failure(d,Error('temporary failure'));
   const row=f.store.db.prepare('SELECT * FROM team_deliveries').get()!;
   assert.equal(row.attempts,i);assert.equal(row.status,'pending');assert(Number(row.due)>=before+Math.min(60000,1000*2**(i-1)));
  }
  const fault=f.store.db.prepare("SELECT * FROM team_messages WHERE kind='control_fault'").all();assert.equal(fault.length,1);assert.equal(fault[0].dispatch_class,'internal_bound');
  assert(!String(fault[0].message).includes('facts'));
  assert.equal((runtime as any).fault(fault[0],'routing','another failure'),undefined);
 }finally{f.store.close();}
});
test('long final answer retains its full file and puts a bounded reference into the unified message',()=>{
 const f=fixture();try{
  const job=f.store.dispatch([{op:'start',title:'long result',instruction:'original authorization'}])[0],text='全文🙂'.repeat(50000);
  f.store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job.id,JSON.stringify(origin));
  const executor=new SubagentExecutor(f.store,{cwd:f.root,stateRoot:f.root} as any,{} as any,{} as any);
  executor.notice(job,{kind:'complete',message:text});
  const row=f.store.db.prepare('SELECT * FROM team_messages').get()!;assert(String(row.message).length<=NOTICE_TEXT_LIMIT);
  assert.equal(readFileSync(join(f.root,'results',job.id+'-v1.md'),'utf8'),text);assert.equal(row.route_status,'pending_route');
 }finally{f.store.close();}
});
test('registered material snapshots reject missing or invalid files and preserve accepted bytes',()=>{
 const f=fixture();try{
  const file=join(f.root,'material.txt');writeFileSync(file,'original');
  const [a]=snapshotAttachments([{kind:'file',path:file}],f.root,join(f.root,'snapshots'));writeFileSync(file,'changed');assert.equal(readFileSync(a.path,'utf8'),'original');assert(a.id);
  assert.throws(()=>snapshotAttachments([{kind:'file',path:join(f.root,'gone')}],f.root,join(f.root,'snapshots')));
  assert.throws(()=>snapshotAttachments([{kind:'image',path:file}],f.root,join(f.root,'snapshots')),/invalid_image/);
 }finally{f.store.close();}
});

test('final_only questions and blocking failures with attachments reach main while ordinary artifacts wait',async()=>{
 const f=fixture();try{
  f.store.db.exec('CREATE TABLE main_turns(id TEXT PRIMARY KEY,status TEXT)');
  const job=f.store.dispatch([{op:'start',title:'scheduled task',instruction:'finish or ask for the missing choice'}])[0];
  f.store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job.id,JSON.stringify({...origin,notification_policy:'final_only'}));
  const file=join(f.root,'choices.txt');writeFileSync(file,'synthetic choices A/B');
  const executor=new SubagentExecutor(f.store,{cwd:f.root,stateRoot:f.root} as any,{} as any,{} as any);
  const reports=executor.reportHost;
  const q=reports.notice(job,{kind:'question',background:'a choice is needed',message:'choose A or B',attachments:[{kind:'file',path:file}]});
  const artifact=reports.notice(job,{kind:'artifact',background:'interim artifact',message:'work in progress',attachments:[{kind:'file',path:file}]});
  const failure=reports.notice(job,{kind:'failed',background:'blocked work',message:'synthetic blocking failure',attachments:[{kind:'file',path:file}]});
  f.store.db.prepare("UPDATE tasks SET status='paused',pause_reason='waiting_reply',waiting_message_id=? WHERE id=?").run(q!,job.id);
  const received:string[]=[];
  const main={enqueueTeam(d:any,msg:any){received.push(String(msg.message_id));const event_id='main-'+d.delivery_id;f.store.db.prepare("INSERT OR IGNORE INTO main_turns VALUES(?,'pending')").run(event_id);return {event_id};},confirmTurn(){}};
  const router={snapshot:()=>[],targets:()=>[{id:'main',kind:'main'}],infer:async(_i:any,submit:any)=>submit({target_id:'main',reason:'Report to the authorized main.'})};
  const runtime=new TeamRuntime(f.store,router as any,{kick(){}} as any,executor,main as any);
  await (runtime as any).routePending();
  const delivery=(id:string)=>f.store.db.prepare('SELECT * FROM team_deliveries WHERE message_id=?').get(id)!;
  await (runtime as any).deliver(delivery(q!));await (runtime as any).deliver(delivery(failure!));
  assert.deepEqual(received.sort(),[q,failure].sort());assert.equal(f.store.get(job.id)!.status,'paused');
  for(let i=0;i<3;i++)await (runtime as any).deliver(delivery(artifact!));
  assert.equal(delivery(artifact!).blocked_reason,'waiting_final_result');assert.equal(received.includes(artifact!),false);
  assert.equal(delivery(q!).status,'inflight');assert.equal(delivery(failure!).status,'inflight');
  f.store.db.prepare("UPDATE tasks SET status='completed' WHERE id=?").run(job.id);await (runtime as any).deliver(delivery(artifact!));assert(received.includes(artifact!));
  await runtime.close();
 }finally{f.store.close();}
});
