import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TaskStore,type Action} from '../src/store.ts';
import {installOriginTables} from '../runtime/task-origins.ts';
import {installAdmissions} from '../runtime/admission-store.ts';
import {BranchController} from '../runtime/admission.ts';
import {Router} from '../src/router.ts';
const origin=JSON.stringify({role:'front',project:'synthetic',channel:'feishu:owner'});
function store(){const root=mkdtempSync(join(tmpdir(),'admission-v1-'));const s=new TaskStore(join(root,'tasks.sqlite'),root,root);installOriginTables(s);return s;}
function source(s:TaskStore,key:string){s.db.prepare('INSERT OR IGNORE INTO route_origins VALUES(?,?)').run(key.replace(/^route:/,''),origin);}
const start=(title:string):Action=>({op:'start',title,instruction:'synthetic action'});
const factory=async(job:any)=>({sessionFile:join(job.cwd,'session.jsonl'),appliedRevision:0,async run(){return 'synthetic result';},async abort(){},dispose(){}});
test('restart after full plan persistence admits each operation once',async()=>{
 const s=store();installAdmissions(s);source(s,'route:saved');
 s.db.prepare('INSERT INTO branch_admission_batches(receipt,created) VALUES(?,?)').run('route:saved',1);
 for(let i=0;i<2;i++)s.db.prepare('INSERT INTO branch_admission_ops(id,batch_receipt,seq,action,created) VALUES(?,?,?,?,?)').run(`route:saved:admit:${i}`,'route:saved',i,JSON.stringify(start('saved-'+i)),1);
 const c=new BranchController(s,factory,3);try{c.kick();await c.idle();assert.equal(s.list().length,2);assert.equal(c.admissionStatus('route:saved').pending,0);c.kick();assert.equal(s.list().length,2);}finally{await c.close();}
});
test('effect committed before operation state or batch receipt survives restart without applying update twice',async()=>{
 for(const boundary of ['operation','batch']){
  const s=store(),[job]=s.dispatch([start('existing')]);s.db.prepare("UPDATE tasks SET status='paused' WHERE id=?").run(job.id);source(s,'route:crash');
  const c=new BranchController(s,factory,3);
  const sql=boundary==='operation'?"CREATE TRIGGER crash BEFORE UPDATE OF status ON branch_admission_ops WHEN NEW.status='admitted' BEGIN SELECT RAISE(ABORT,'synthetic crash');END":"CREATE TRIGGER crash BEFORE UPDATE OF status ON branch_admission_batches WHEN NEW.status='completed' BEGIN SELECT RAISE(ABORT,'synthetic crash');END";
  s.db.exec(sql);assert.doesNotThrow(()=>c.dispatch([{op:'update',task_id:job.id,instruction:'revision two'}],'route:crash'));
  assert.equal(c.admissionStatus('route:crash').pending,1);assert.equal(c.admissionStatus('route:crash').failed,0);assert.match(c.admissionStatus('route:crash').errors[0].error,/synthetic crash/);
  assert.equal(s.get(job.id)?.revision,2);assert(s.db.prepare("SELECT 1 FROM receipts WHERE id='route:crash:admit:0'").get());
  const filename=s.filename,root=s.projectCwd;s.db.exec('DROP TRIGGER crash');await c.close();
  const after=new TaskStore(filename,root,root);installOriginTables(after);const resumed=new BranchController(after,factory,3);
  try{
   resumed.kick();await resumed.idle();assert.equal(after.get(job.id)?.revision,2);assert.equal(resumed.admissionStatus('route:crash').pending,0);
   assert.equal(after.db.prepare("SELECT count(*) n FROM receipts WHERE id='route:crash'").get()!.n,1);
   assert.equal(after.db.prepare('SELECT count(*) n FROM requirements WHERE task_id=?').get(job.id)!.n,2);
  }finally{await resumed.close();}
 }
});
test('completed history is not loaded by idle scheduling and receipts/routes are not rewritten',async()=>{
 const s=store(),c=new BranchController(s,factory,3);try{
  s.db.exec('BEGIN');for(let i=0;i<2000;i++){
   s.db.prepare("INSERT INTO branch_admission_batches VALUES(?,'completed',?)").run('history-'+i,i);
   s.db.prepare("INSERT INTO branch_admission_ops(id,batch_receipt,seq,action,status,result,created) VALUES(?,?,0,?,'admitted',?,?)").run('history-op-'+i,'history-'+i,JSON.stringify(start('old')),JSON.stringify([{result:'historical body'.repeat(200)}]),i);
  }s.db.exec('COMMIT');
  const reads:{sql:string;rows:number}[]=[],writes:string[]=[],prepare=s.db.prepare.bind(s.db);
  s.db.prepare=((sql:string)=>{const stmt=prepare(sql),all=stmt.all.bind(stmt),run=stmt.run.bind(stmt);stmt.all=((...args:any[])=>{const rows=all(...args);reads.push({sql,rows:rows.length});return rows;}) as any;stmt.run=((...args:any[])=>{writes.push(sql);return run(...args);}) as any;return stmt;}) as any;
  s.list=()=>{throw Error('full task history must not load');};
  const before=prepare('SELECT total_changes() n').get()!.n;
  for(let i=0;i<50;i++){c.kick();assert.equal(c.occupiedSlots,0);}
  assert.equal(prepare('SELECT total_changes() n').get()!.n,before);assert(reads.every(r=>r.rows===0));assert(!writes.some(sql=>/receipts/.test(sql)));
  const plan=prepare("EXPLAIN QUERY PLAN SELECT o.* FROM branch_admission_ops AS o JOIN branch_admission_batches AS b ON b.receipt=o.batch_receipt WHERE o.status='pending' ORDER BY b.created,b.rowid,o.seq").all();
  assert(plan.some(r=>String(r.detail).includes('SEARCH o USING INDEX admission_ops_pending')));
  s.db.exec('CREATE TABLE routes(id TEXT PRIMARY KEY,status TEXT,result TEXT,error TEXT)');
  s.db.prepare('INSERT INTO routes(id,status,result) VALUES(?,?,?)').run('waiting','waiting_capacity',JSON.stringify({tasks:[],pending_branches:1,failed_operations:0,admission_errors:[]}));
  let pending=1;c.admissionStatus=()=>({pending,failed:0,errors:[],tasks:[]});writes.length=0;
  const router=Object.assign(Object.create(Router.prototype),{controller:c});
  for(let i=0;i<50;i++)router.refreshAdmissions();
  assert(!writes.some(sql=>/UPDATE routes/.test(sql)));pending=0;
  router.refreshAdmissions();router.refreshAdmissions();
  assert.equal(writes.filter(sql=>/UPDATE routes/.test(sql)).length,1);
 }finally{await c.close();}
});
