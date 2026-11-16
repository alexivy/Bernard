import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {TaskStore,type Job} from '../src/store.ts';
import {installOriginTables} from '../runtime/task-origins.ts';
import {SubagentExecutor} from '../runtime/subagent-worker.ts';
import {enqueueBranchNotice} from '../runtime/branch-notices.ts';
import {SessionManager} from '@earendil-works/pi-coding-agent';
import {TeamMessages} from '../runtime/team-messages.ts';
import {deliveryText} from '../runtime/team-receiver.ts';

const origin={channel:'feishu:synthetic',project:'synthetic',role:'front'};
function fixture(){
 const root=mkdtempSync(join(tmpdir(),'branch-notice-')),file=join(root,'state.sqlite');
 const store=new TaskStore(file,root,join(root,'branch'));installOriginTables(store);
 const executor=new SubagentExecutor(store,{stateRoot:root,cwd:root} as any,{} as any,{} as any);
 const job=store.dispatch([{op:'start',title:'synthetic task',instruction:'original authorization',cwd:root}])[0];
 store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job.id,JSON.stringify(origin));
 const report=(message:string)=>Number(store.db.prepare('INSERT INTO branch_reports VALUES(?,?,?,?,?,?)').run(job.id,job.revision,'question',message,'',Date.now()).lastInsertRowid);
 return {root,file,store,executor,job,report};
}
function event(job:Job,report_id:number){return {task_id:job.id,revision:job.revision,kind:'progress',report_id,origin:JSON.stringify(origin),text:'synthetic progress'};}

test('a second question in the same revision gets a new ID, even with the same text; polling and retries reuse it',()=>{
 const f=fixture();try{
  f.report('need another fact');
  const one=f.executor.notice(f.job,{kind:'question',message:'need another fact'});
  assert.equal(one,f.job.id.slice(-12)+'-000001');
  for(let i=0;i<5;i++)assert.equal(f.executor.notice(f.job,{kind:'question',message:'need another fact'}),one);
  f.report('need another fact'); // Same branch/session/revision after main answered the first question.
  const two=f.executor.notice(f.job,{kind:'question',message:'need another fact'});
  assert.equal(two,f.job.id.slice(-12)+'-000002');

  assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM team_messages').get()?.n,2);
 }finally{f.store.close();}
});

test('branch counters are independent and survive revision changes and database reopen',()=>{
 const f=fixture();
 assert.equal(enqueueBranchNotice(f.store.db,event(f.job,1)),f.job.id.slice(-12)+'-000001');
 const other=f.store.dispatch([{op:'start',title:'other',instruction:'separate'}])[0];
 assert.equal(enqueueBranchNotice(f.store.db,event(other,2)),other.id.slice(-12)+'-000001');
 f.store.dispatch([{op:'update',task_id:f.job.id,instruction:'continue'}]);f.store.close();
 const store=new TaskStore(f.file,f.root,join(f.root,'branch'));try{
  installOriginTables(store);
  assert.equal(enqueueBranchNotice(store.db,event(f.job,1)),f.job.id.slice(-12)+'-000001');
  assert.equal(enqueueBranchNotice(store.db,event(store.get(f.job.id)!,3)),f.job.id.slice(-12)+'-000002');
 }finally{store.close();}
});

test('same report scanned through different entrances retains its stable message',()=>{
 const f=fixture();try{
  const report=f.report('existing question');const id=f.executor.notice(f.job,{kind:'question',message:'existing question'});
  assert.equal(f.executor.notice(f.job,{kind:'question',message:'existing question'},report),id);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM team_messages').get()?.n,1);
 }finally{f.store.close();}
});

test('999999 is the final sequence; overflow does not wrap or prevent retrying an existing event',()=>{
 const f=fixture();try{
  f.store.db.prepare('INSERT INTO branch_message_counters(task_id,seq) VALUES(?,999998)').run(f.job.id);
  const last=enqueueBranchNotice(f.store.db,event(f.job,1));assert.equal(last,f.job.id.slice(-12)+'-999999');
  assert.throws(()=>enqueueBranchNotice(f.store.db,event(f.job,2)),/branch_message_sequence_exhausted/);
  assert.equal(enqueueBranchNotice(f.store.db,event(f.job,1)),last);
  assert.equal(f.store.db.prepare('SELECT seq FROM branch_message_counters WHERE task_id=?').get(f.job.id)?.seq,999999);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM team_messages').get()?.n,1);
 }finally{f.store.close();}
});

test('a failed notification insert rolls back its counter allocation',()=>{
 const f=fixture();try{
  f.store.db.exec("CREATE TRIGGER reject_notice BEFORE INSERT ON team_messages BEGIN SELECT RAISE(ABORT,'synthetic insert failure'); END");
  assert.throws(()=>enqueueBranchNotice(f.store.db,event(f.job,1)),/synthetic insert failure/);
  f.store.db.exec('DROP TRIGGER reject_notice');
  assert.equal(enqueueBranchNotice(f.store.db,event(f.job,1)),f.job.id.slice(-12)+'-000001');
 }finally{f.store.close();}
});

test('concurrent producers allocate once per event and never reuse a branch sequence',async()=>{
 const f=fixture();
 const module=new URL('../runtime/branch-notices.ts',import.meta.url).href;
 const code=`import {DatabaseSync} from 'node:sqlite';import {enqueueBranchNotice} from ${JSON.stringify(module)};
 const db=new DatabaseSync(${JSON.stringify(f.file)});db.exec('PRAGMA busy_timeout=5000');
 for(let i=1;i<=20;i++)enqueueBranchNotice(db,{...${JSON.stringify(event(f.job,0))},report_id:i});db.close();`;
 try{
  await Promise.all([1,2].map(()=>promisify(execFile)(process.execPath,['--experimental-strip-types','--input-type=module','-e',code])));
  const ids=f.store.db.prepare('SELECT message_id FROM team_messages ORDER BY message_id').all().map(r=>r.message_id);
  assert.deepEqual(ids,Array.from({length:20},(_,i)=>f.job.id.slice(-12)+'-'+String(i+1).padStart(6,'0')));
  assert.equal(f.store.db.prepare('SELECT seq FROM branch_message_counters WHERE task_id=?').get(f.job.id)?.seq,20);
 }finally{f.store.close();}
});

test('live notification source follows the latest native user and final_only never uses stale channel policy',async()=>{
 const f=fixture();try{
  f.store.db.prepare('UPDATE task_origins SET origin=? WHERE task_id=?').run(JSON.stringify({...origin,notification_policy:'final_only'}),f.job.id);
  const team=new TeamMessages(f.store.db),manager=SessionManager.create(f.root,f.root),incomingOrigin={...origin,channel:'feishu:another-authorized-source',notification_policy:'all'};
  const id=team.accept({producer_key:'live-source',sender_kind:'main',origin:incomingOrigin,kind:'message',background:'same original work',message:'new fact'});
  team.acceptPlan(id,{deliveries:[{target_kind:'task',target_id:f.job.id,target_revision:1,background:'same original work',message:'new fact'}],task_actions:[]},'router',{});
  const d=f.store.db.prepare('SELECT * FROM team_deliveries WHERE message_id=?').get(id)!;
  const user=manager.appendMessage({role:'user',content:deliveryText(d),timestamp:1}),file=manager.getSessionFile()!;f.store.setSession(f.job.id,file);
  f.store.db.prepare('UPDATE team_deliveries SET target_session=? WHERE delivery_id=?').run(file,d.delivery_id);
  team.ack(Number(d.delivery_id),{executor:'pi-subagents-sdk',session_id:manager.getSessionId(),session_file:file,entry_id:user});
  manager.appendMessage({role:'assistant',content:[],api:'openai-completions',provider:'synthetic',model:'synthetic',usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:1});
  await f.executor.prepareMessageContext(f.store.get(f.job.id)!);
  const sent=f.executor.notice(f.job,{kind:'progress',message:'new progress'},1)!;
  assert.equal(JSON.parse(String(team.get(sent)!.origin)).channel,incomingOrigin.channel);assert.deepEqual(JSON.parse(String(team.get(sent)!.related_message_ids)),[id]);
  manager.appendMessage({role:'user',content:'original owner continued directly',timestamp:2});
  await f.executor.prepareMessageContext(f.store.get(f.job.id)!);
  assert.equal(f.executor.notice(f.job,{kind:'progress',message:'must be suppressed',attachments:[{kind:'file',path:'/nonexistent/must-not-read'}]},2),undefined);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM team_messages WHERE source_event_key IS NOT NULL').get()!.n,1);
 }finally{f.store.close();}
});

test('cold source cache holds only latest entry metadata and rechecks ACKs, file changes and task revisions',async()=>{
 const f=fixture();try{
  const team=new TeamMessages(f.store.db),manager=SessionManager.create(f.root,f.root),newOrigin={...origin,channel:'feishu:new-source'};
  const id=team.accept({producer_key:'cold-source',sender_kind:'main',origin:newOrigin,kind:'message',background:'original scope',message:'fact'});
  team.acceptPlan(id,{deliveries:[{target_kind:'task',target_id:f.job.id,target_revision:1,background:'original scope',message:'fact'}],task_actions:[]},'router',{});
  const d=f.store.db.prepare('SELECT * FROM team_deliveries WHERE message_id=?').get(id)!,user=manager.appendMessage({role:'user',content:deliveryText(d),timestamp:1}),file=manager.getSessionFile()!;f.store.setSession(f.job.id,file);
  f.store.db.prepare('UPDATE team_deliveries SET target_session=? WHERE delivery_id=?').run(file,d.delivery_id);
  manager.appendMessage({role:'assistant',content:[],api:'openai-completions',provider:'synthetic',model:'synthetic',usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:1});
  await f.executor.prepareMessageContext(f.store.get(f.job.id)!);
  assert.equal((f.executor as any).messageContext(f.job),undefined);
  const cache=(f.executor as any).sourceContexts.get(f.job.id);assert.equal(cache.user,user);assert(JSON.stringify(cache).length<1024);
  team.ack(Number(d.delivery_id),{executor:'pi-subagents-sdk',session_id:manager.getSessionId(),session_file:file,entry_id:user});
  assert.equal((f.executor as any).messageContext(f.job).origin.channel,newOrigin.channel);assert.equal((f.executor as any).sourceContexts.get(f.job.id),cache);
  manager.appendMessage({role:'user',content:'later unrelated user',timestamp:2});await f.executor.prepareMessageContext(f.store.get(f.job.id)!);assert.equal((f.executor as any).messageContext(f.job),undefined);assert.notEqual((f.executor as any).sourceContexts.get(f.job.id).user,user);
  f.store.dispatch([{op:'update',task_id:f.job.id,instruction:'authorized continuation'}]);assert.equal((f.executor as any).messageContext(f.job).origin.channel,'');
 }finally{f.store.close();}
});
