import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createBranchActivity} from '../runtime/branch-activity.ts';
import {latestBranchActivity,recordBranchActivity} from '../runtime/display-events.ts';
import {resolveRuntimeSnapshot} from '../runtime/runtime-profiles.ts';
import {Controller} from '../src/controller.ts';
import {TaskStore} from '../src/store.ts';

test('branch display ledger persists only explicit sanitized activity with stable monotonic identity',()=>{
 const db=new DatabaseSync(':memory:');
 try{
  const first=recordBranchActivity(db,{eventId:'branch:event:1',taskId:'00000000-0000-4000-8000-000000000001',revision:1,
   displayText:'  Branch\n正在‮执行  ',action:'running',createdAt:'2026-01-01T00:00:00.000Z'});
  assert.deepEqual(first,{category:'activity',visibility:'current_user',event_id:'branch:event:1',order:1,revision:1,
   branch_id:'00000000-0000-4000-8000-000000000001',display_text:'Branch 正在 执行',action:'running',created_at:'2026-01-01T00:00:00.000Z'});
  assert.deepEqual(recordBranchActivity(db,{eventId:'branch:event:1',taskId:first.branch_id,revision:1,
   displayText:'Branch 正在 执行',action:'running',createdAt:first.created_at}),first);
  const second=recordBranchActivity(db,{eventId:'branch:event:2',taskId:first.branch_id,revision:1,
   displayText:'Branch 提交了新的进展，等待 main 审阅',action:'progress',createdAt:'2026-01-01T00:00:01.000Z'});
  assert.equal(second.order,2);assert.deepEqual(latestBranchActivity(db,first.branch_id,1),second);
  recordBranchActivity(db,{eventId:'branch:event:3',taskId:first.branch_id,revision:2,
   displayText:'Branch 新版本正在执行',action:'running',createdAt:'2026-01-01T00:00:02.000Z'});
  assert.deepEqual(latestBranchActivity(db,first.branch_id,1),second);
  assert.equal(latestBranchActivity(db,first.branch_id,2)?.revision,2);
  const otherBranch='00000000-0000-4000-8000-000000000002';
  const concurrent=recordBranchActivity(db,{eventId:'branch:event:other',taskId:otherBranch,revision:1,displayText:'另一个 Branch 正在执行',action:'running',createdAt:'2026-01-01T00:00:03.000Z'});
  assert.equal(latestBranchActivity(db,otherBranch,1)?.event_id,concurrent.event_id);assert.equal(latestBranchActivity(db,first.branch_id,1)?.event_id,second.event_id);
  assert.throws(()=>recordBranchActivity(db,{eventId:'branch:event:1',taskId:first.branch_id,revision:1,
   displayText:'conflicting replay',action:'running',createdAt:first.created_at}),/branch_display_event_conflict/);
  const stored=db.prepare('SELECT * FROM branch_display_events ORDER BY order_id').all();
  assert.doesNotMatch(JSON.stringify(stored),/PRIVATE|result|report|thinking|tool_input/);
 }finally{db.close();}
});

test('controller resume after WAITING_FOR_USER appends a new running display event on the same revision',async()=>{
 const root=mkdtempSync(join(tmpdir(),'bernard-display-resume-'));
 const store=new TaskStore(join(root,'tasks.sqlite'),root,root);
 let attempt=0;
 const controller=new Controller(store,async()=>({
  sessionFile:'synthetic-session',appliedRevision:0,
  async run(){
   attempt++;
   if(attempt===1)throw Object.assign(new Error('waiting for synthetic input'),{code:'WAITING_FOR_USER'});
   return 'synthetic done';
  },
  async abort(){},dispose(){},
 }),1);
 try{
  const [task]=store.dispatch([{op:'start',title:'Resume test',instruction:'Synthetic instruction'}]);
  controller.kick();
  await controller.idle();
  assert.equal(store.get(task.id)?.status,'paused');
  const waiting=latestBranchActivity(store.db,task.id,task.revision);
  assert.equal(waiting?.action,'waiting_input');
  assert.equal(waiting?.display_text,'Branch 正在等待输入');

  store.db.prepare("UPDATE tasks SET status='queued',pause_reason=NULL,error=NULL WHERE id=? AND revision=?").run(task.id,task.revision);
  controller.kick();
  await controller.idle();
  assert.equal(store.get(task.id)?.status,'completed');
  const events=store.db.prepare('SELECT order_id,action,display_text FROM branch_display_events WHERE task_id=? AND revision=? ORDER BY order_id').all(task.id,task.revision) as Array<{order_id:number;action:string;display_text:string}>;
  assert.deepEqual(events.map(e=>e.action),['running','waiting_input','running','completed']);
  assert.equal(events[2].display_text,'Branch 正在执行任务');
  assert.ok(events[2].order_id>events[1].order_id&&events[3].order_id>events[2].order_id);
 }finally{await controller.close();rmSync(root,{recursive:true,force:true});}
});

test('branch activity reads task_executors before snapshots table exists and ignores unsanitizable approved text',()=>{
 const root=mkdtempSync(join(tmpdir(),'bernard-branch-activity-edge-'));
 const store=new TaskStore(join(root,'tasks.sqlite'),root,root),{db}=store;
 try{
  db.exec(`CREATE TABLE main_turns(id TEXT PRIMARY KEY,route TEXT,kind TEXT,payload TEXT,status TEXT,created INTEGER,approved INTEGER DEFAULT 0);
   CREATE TABLE execution_contexts(id TEXT PRIMARY KEY,ended INTEGER,mode TEXT,run_status TEXT,origin TEXT);
      CREATE TABLE IF NOT EXISTS execution_tasks(context_id TEXT,task_id TEXT,revision INTEGER,PRIMARY KEY(context_id,task_id,revision));`);
  const [task]=store.dispatch([{op:'start',title:'Executor only',instruction:'Synthetic'}]);
  db.exec('DROP TABLE IF EXISTS task_runtime_snapshots');
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_runtime_snapshots'").get(),undefined);
  const owner={role:'front',project:'bernard',channel:'webchat:bernard'};
  db.prepare('INSERT INTO task_origins VALUES(?,?)').run(task.id,JSON.stringify(owner));
  db.prepare('INSERT INTO task_executors VALUES(?,?)').run(task.id,'claude-code');
  assert(store.claim(task.id,task.revision));
  db.prepare("INSERT INTO execution_contexts(id,ended,mode,run_status,origin) VALUES('rev-bidi',?,'review','completed',?)").run(Date.now(),JSON.stringify(owner));
  db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created,approved) VALUES('rev-bidi',?,'review',?,'delivered',?,1)").run(
   owner.channel,JSON.stringify({notice:{task_id:task.id,task_revision:task.revision,project:owner.project,session_key:owner.channel,kind:'progress'},decision:{send:true,message:'\u202e\u0007\u3000'}}),Date.now());
  const subject='d'.repeat(64);
  db.prepare("INSERT INTO execution_contexts(id,mode,origin) VALUES('ctx-edge','user',?)").run(JSON.stringify(owner));
  db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created) VALUES('ctx-edge',?,'prompt',?,'delivered',1)").run(owner.channel,JSON.stringify({webSubject:subject}));
  db.prepare('INSERT INTO execution_tasks VALUES(?,?,?)').run('ctx-edge',task.id,task.revision);
  const read=createBranchActivity(db,()=>false);
  const first=read({project:owner.project,channel:owner.channel,session:'synthetic-session',subject},true,[]).rows[0];
  assert.deepEqual(first.runtime,{executor:'claude-code',model:'not reported',reasoning:'not reported',reasoning_semantics:'not_reported'});
  assert.equal(first.latest.human_text,null);

  db.exec('CREATE TABLE task_runtime_snapshots(task_id TEXT NOT NULL,revision INTEGER NOT NULL,executor TEXT NOT NULL,snapshot TEXT NOT NULL,created INTEGER NOT NULL,PRIMARY KEY(task_id,revision))');
  const snapshot=resolveRuntimeSnapshot({version:1,defaults:{},profiles:{},catalog_digest:'synthetic-digest'},
   {model:'synthetic-model',reasoning_level:'high'},'claude-code',{binding_revision:task.revision,operation_revision:'op-1'});
  db.prepare('INSERT INTO task_runtime_snapshots VALUES(?,?,?,?,?)').run(task.id,task.revision,'claude-code',JSON.stringify(snapshot),Date.now());
  const second=read({project:owner.project,channel:owner.channel,session:'synthetic-session',subject},true,[]).rows[0];
  assert.deepEqual(second.runtime,{executor:'claude-code',model:'synthetic-model',reasoning:'high',reasoning_semantics:'frozen_configured'});
 }finally{store.close();rmSync(root,{recursive:true,force:true});}
});
