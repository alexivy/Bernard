import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {ExecutionContexts} from '../runtime/execution-context.ts';

test('execution context is isolated, persistent and updates only program-validated receipt fields',()=>{
 const file=join(mkdtempSync(join(tmpdir(),'execution-context-')),'state.sqlite');let db=new DatabaseSync(file),contexts=new ExecutionContexts(db);
 db.exec('CREATE TABLE routes(id TEXT PRIMARY KEY);INSERT INTO routes VALUES(\'receipt-one\'),(\'receipt-two\')');
 const first=contexts.create('first',{role:'front',channel:'im:first',project:'fixture'},'user');
 const second=contexts.create('second',{role:'a2a',channel:'a2a:second',project:'fixture'},'a2a');
 assert.throws(()=>contexts.forRequest({...first,token:second.token}),/invalid_execution_binding/);
 assert.throws(()=>contexts.recordAccepted(first.id,'invented'),/not_accepted/);
 contexts.recordAccepted(first.id,'receipt-one');contexts.recordAccepted(first.id,'receipt-two');
 contexts.toolFinished(first,'receipt-one');contexts.assembled(first.id,'native-session','native-turn',true);
 contexts.linkTasks('route:receipt-one:admit:0',[{id:'task',revision:1}]);
 assert.equal(contexts.forTask('task',1)[0].id,first.id);
 assert.equal(contexts.read(second.id).prompt_status,'not_applicable');
 assert.throws(()=>contexts.toolFinished(second,'receipt-one'),/not_bound/);
 db.close();db=new DatabaseSync(file);contexts=new ExecutionContexts(db);
 assert.equal(contexts.forRequest(first).session_id,'native-session');
 assert.deepEqual(db.prepare('SELECT receipt_id,tool_finished FROM execution_receipts ORDER BY receipt_id').all().map(r=>[r.receipt_id,r.tool_finished]),[['receipt-one',1],['receipt-two',0]]);
 db.close();
});

test('runtime schema only extends execution contexts and leaves previous side tables untouched',()=>{
 const db=new DatabaseSync(':memory:');
 try{
  db.exec(`CREATE TABLE execution_contexts(id TEXT PRIMARY KEY,token TEXT NOT NULL,origin TEXT NOT NULL,mode TEXT NOT NULL,session_id TEXT,turn_id TEXT,prompt_status TEXT NOT NULL DEFAULT 'pending',created INTEGER NOT NULL);
   INSERT INTO execution_contexts VALUES('legacy','synthetic-token','{"role":"front","channel":"synthetic","project":"fixture"}','user','legacy-session','legacy-turn','ready',7);`);
  const previous=['router_observations','router_observation_attempts','main_observations'];
  for(const name of previous)db.exec(`CREATE TABLE ${name}(previous TEXT);INSERT INTO ${name} VALUES('unchanged');`);
  const contexts=new ExecutionContexts(db),original=['id','token','origin','mode','session_id','turn_id','prompt_status','created'];
  assert.deepEqual(db.prepare('PRAGMA table_info(execution_contexts)').all().map(c=>c.name).filter(name=>!original.includes(String(name))),['session_file','parent_context_id','source_route_id','source_message_id','run_status','ended','error']);
  assert.equal(contexts.read('legacy').session_id,'legacy-session');assert.equal(contexts.read('legacy').turn_id,'legacy-turn');
  assert.equal(db.prepare("SELECT created,run_status FROM execution_contexts WHERE id='legacy'").get()!.created,7);
  for(const name of previous)assert.deepEqual(db.prepare(`SELECT previous FROM ${name}`).all().map(r=>r.previous),['unchanged']);
 }finally{db.close();}
 const fresh=new DatabaseSync(':memory:');
 try{new ExecutionContexts(fresh);assert(!fresh.prepare("SELECT name FROM sqlite_master WHERE name IN ('router_observations','router_observation_attempts','main_observations')").get());}
 finally{fresh.close();}
});

test('Router execution IDs carry exact parents without becoming request capabilities or source authorities',()=>{
 const db=new DatabaseSync(':memory:'),contexts=new ExecutionContexts(db);
 try{
  db.exec("CREATE TABLE routes(id TEXT PRIMARY KEY);INSERT INTO routes VALUES('single'),('ambiguous');CREATE TABLE team_messages(message_id TEXT PRIMARY KEY,execution_context_id TEXT);");
  const origin={role:'front',channel:'synthetic:owner',project:'fixture',session_id:'parent-native-session',turn_id:'parent-native-turn'};
  const first=contexts.create('first',origin,'user'),second=contexts.create('second',origin,'user');
  contexts.recordAccepted(first.id,'single');contexts.recordAccepted(first.id,'ambiguous');contexts.recordAccepted(second.id,'ambiguous');
  db.prepare('INSERT INTO team_messages VALUES(?,?)').run('message',first.id);
  const one=contexts.startRouter({routeId:'single'})!,many=contexts.startRouter({routeId:'ambiguous'})!,message=contexts.startRouter({messageId:'message'})!;
  assert.notEqual(one,'single');assert.equal(typeof one,'string');
  const row=db.prepare('SELECT * FROM execution_contexts WHERE id=?').get(one)!;
  assert.equal(row.parent_context_id,first.id);assert.equal(row.source_route_id,'single');assert.equal(row.source_message_id,null);
  assert.equal(row.mode,'router');assert.equal(row.run_status,'running');assert.equal(row.prompt_status,'not_applicable');assert.equal(row.session_id,null);assert.equal(row.turn_id,null);
  assert.equal(JSON.parse(String(row.origin)).role,'router');assert.equal(JSON.parse(String(row.origin)).project,'fixture');
  assert.equal(db.prepare('SELECT parent_context_id FROM execution_contexts WHERE id=?').get(many)!.parent_context_id,null);
  const messageRow=db.prepare('SELECT parent_context_id,source_message_id FROM execution_contexts WHERE id=?').get(message)!;
  assert.equal(messageRow.parent_context_id,first.id);assert.equal(messageRow.source_message_id,'message');
  assert.equal(db.prepare("SELECT execution_context_id FROM team_messages WHERE message_id='message'").get()!.execution_context_id,first.id);
  assert.throws(()=>contexts.forRequest({id:one,token:String(row.token)}),/invalid_execution_binding/);
  assert.throws(()=>contexts.recordAccepted(one,'single'),/internal/);
  assert.throws(()=>contexts.create('forbidden',origin,'router' as any),/internal/);
  contexts.assembled(one,'invented-session','invented-turn',true);assert.equal(contexts.read(one).prompt_status,'not_applicable');
  // Even an accidental internal association cannot displace the original user source.
  db.prepare('INSERT INTO execution_receipts(context_id,receipt_id) VALUES(?,?)').run(one,'single');
  contexts.linkTasks('route:single:admit:0',[{id:'task',revision:1}]);
  assert(!db.prepare('SELECT 1 FROM execution_tasks WHERE context_id=?').get(one));
  db.prepare('INSERT INTO execution_tasks VALUES(?,?,?)').run(one,'task',1);
  assert.deepEqual(contexts.forTask('task',1).map(r=>r.id),[first.id]);
 }finally{db.close();}
});

test('constructing contexts never interrupts live runs and owner recovery changes only lifecycle metadata',()=>{
 const db=new DatabaseSync(':memory:'),contexts=new ExecutionContexts(db);
 try{
  db.exec("CREATE TABLE main_turns(id TEXT PRIMARY KEY,status TEXT);INSERT INTO main_turns VALUES('main','running');");
  const main=contexts.create('main',{role:'front',channel:'synthetic',project:'fixture'},'user');contexts.startMain(main.id);
  const router=contexts.startRouter()!;
  contexts.create('non-main-user',{role:'front',channel:'synthetic',project:'fixture'},'user');
  contexts.create('non-main-a2a',{role:'a2a',channel:'synthetic:a2a',project:'fixture'},'a2a');
  db.exec("UPDATE execution_contexts SET run_status='running' WHERE id IN ('non-main-user','non-main-a2a');");
  new ExecutionContexts(db);new ExecutionContexts(db);
  assert.deepEqual(db.prepare('SELECT run_status FROM execution_contexts ORDER BY rowid').all().map(r=>r.run_status),['running','running','running','running']);
  contexts.recoverRuntime('router');assert.equal(db.prepare('SELECT run_status FROM execution_contexts WHERE id=?').get(router)!.run_status,'interrupted');
  assert.equal(db.prepare('SELECT run_status FROM execution_contexts WHERE id=?').get(main.id)!.run_status,'running');
  contexts.recoverRuntime('main');assert.equal(db.prepare('SELECT run_status FROM execution_contexts WHERE id=?').get(main.id)!.run_status,'interrupted');
  assert.deepEqual(db.prepare("SELECT run_status FROM execution_contexts WHERE id IN ('non-main-user','non-main-a2a')").all().map(r=>r.run_status),['running','running']);
  assert.equal(db.prepare('SELECT status FROM main_turns').get()!.status,'running');assert.equal(contexts.read(main.id).prompt_status,'pending');
 }finally{db.close();}
});
