import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,relative,sep} from 'node:path';
import {TaskStore} from '../src/store.ts';
import {installOriginTables} from '../runtime/task-origins.ts';
import {BranchController} from '../runtime/admission.ts';
const tick=()=>new Promise(r=>setTimeout(r,10));
async function until(p:()=>boolean){for(let i=0;i<500;i++){if(p())return;await tick();}throw new Error('timeout');}
function fixture(){
 const dir=mkdtempSync(join(tmpdir(),'branch-admit-')),store=new TaskStore(join(dir,'tasks.sqlite'),dir,dir);installOriginTables(store);
 const pending=new Map<string,(s:string)=>void>();let live=0,peak=0;
 const c=new BranchController(store,async job=>({sessionFile:join(dir,job.id+'.jsonl'),appliedRevision:0,
  async run(){live++;peak=Math.max(peak,live);return await new Promise<string>(resolve=>pending.set(job.id,resolve));},
  async abort(){pending.get(job.id)?.('aborted');},async dispose(){live--;pending.delete(job.id);}}),3);
 const submit=(key:string,n=1)=>{store.db.prepare('INSERT OR IGNORE INTO route_origins VALUES(?,?)').run(key,JSON.stringify({role:'a2a',channel:'a2a:phone',project:''}));return c.dispatch(Array.from({length:n},(_,i)=>({op:'start' as const,title:key+i,instruction:'execute',cwd:dir})),`route:${key}`);};
 return {store,c,pending,submit,peak:()=>peak,async close(){for(const r of pending.values())r('end');await c.close();}};
}
test('three same-directory branches run; fourth has no task or session until real disposal',async()=>{
 const f=fixture();try{
  f.submit('one');f.submit('two');f.submit('three');await until(()=>f.pending.size===3);
  assert.equal(f.submit('four').length,0);assert.equal(f.store.list().length,3);assert.equal(f.c.admissionStatus('route:four').pending,1);
  assert.equal(f.submit('four').length,0);assert.equal(f.store.list().length,3);
  f.pending.values().next().value!('finished');await until(()=>f.store.list().length===4);
  assert.equal(f.c.admissionStatus('route:four').pending,0);assert.equal(f.peak(),3);
 }finally{await f.close();}
});
test('seven-action request admits only available branches and eventually creates each once',async()=>{
 const f=fixture();try{
  assert.equal(f.submit('batch',7).length,3);await until(()=>f.pending.size===3);
  assert.equal(f.c.admissionStatus('route:batch').pending,4);
  while(f.c.admissionStatus('route:batch').pending){for(const r of [...f.pending.values()])r('done');await tick();}
  assert.equal(f.store.list().length,7);assert.equal(f.submit('batch',7).length,7);assert.equal(f.peak(),3);
 }finally{await f.close();}
});
test('full admission does not block pause/cancel, and pending requests survive restart',async()=>{
 const f=fixture();let filename='',cwd='';try{
  const [a]=f.submit('all',3);f.submit('later');await until(()=>f.pending.size===3);
  f.store.db.prepare('INSERT INTO route_origins VALUES(?,?)').run('stop',JSON.stringify({role:'a2a',channel:'a2a:phone',project:''}));
  f.c.dispatch([{op:'pause',task_id:a.id}],'route:stop');await until(()=>f.store.list().length===4);
  f.submit('after-restart');assert.equal(f.c.admissionStatus('route:after-restart').pending,1);
  filename=f.store.filename;cwd=f.store.projectCwd;
 }finally{await f.close();}
 const store=new TaskStore(filename,cwd,cwd);installOriginTables(store);let ran=0;
 const c=new BranchController(store,async j=>({sessionFile:join(cwd,j.id+'.jsonl'),appliedRevision:0,async run(){ran++;return 'restored';},async abort(){},dispose(){}}),3);
 try{c.kick();await c.idle();assert.equal(ran,1);assert.equal(c.admissionStatus('route:after-restart').pending,0);assert.equal(store.list().length,5);}finally{await c.close();}
});

test('ordinary new tasks use separate persisted directories while explicit shared projects still run concurrently',async()=>{
 const f=fixture();try{
  f.store.db.prepare('INSERT INTO route_origins VALUES(?,?)').run('isolated',JSON.stringify({role:'front',channel:'feishu:owner',project:'synthetic'}));
  const jobs=f.c.dispatch([{op:'start',title:'first',instruction:'execute'},{op:'start',title:'second',instruction:'execute'}],'route:isolated');
  await until(()=>f.pending.size===2);
  assert.notEqual(jobs[0].cwd,jobs[1].cwd);for(const job of jobs){const parts=relative(f.store.workspaceRoot,job.cwd).split(sep);assert.equal(parts.length,2);assert.match(parts[0],/^\d{8}$/);assert.equal(parts[1],job.id.slice(-12));}
  const [old]=jobs;f.pending.get(old.id)!('first result');await until(()=>f.store.get(old.id)?.status==='completed');
  const session=f.store.get(old.id)?.session_file;
  f.store.db.prepare('INSERT INTO route_origins VALUES(?,?)').run('resume-isolated',JSON.stringify({role:'front',channel:'feishu:owner',project:'synthetic'}));
  f.c.dispatch([{op:'resume',task_id:old.id,instruction:'continue'}],'route:resume-isolated');
  await until(()=>f.store.get(old.id)?.status==='running');assert.equal(f.store.get(old.id)?.cwd,old.cwd);assert.equal(f.store.get(old.id)?.session_file,session);
 }finally{await f.close();}
});

test('a capacity-blocked update cannot be overtaken on its task, while unrelated cancellation still proceeds',async()=>{
 const f=fixture();try{
  const live=f.submit('occupied',3);await until(()=>f.pending.size===3);
  const [paused]=f.store.dispatch([{op:'start',title:'paused target',instruction:'existing'}]);
  f.store.db.prepare("UPDATE tasks SET status='paused' WHERE id=?").run(paused.id);
  f.store.db.prepare('INSERT INTO route_origins VALUES(?,?)').run('ordered',JSON.stringify({role:'front',project:'synthetic',channel:'feishu:owner'}));
  f.c.dispatch([{op:'start',title:'new waiting',instruction:'new'},{op:'update',task_id:paused.id,instruction:'second revision'},{op:'pause',task_id:paused.id},{op:'cancel',task_id:live[0].id}],'route:ordered');
  assert.equal(f.store.get(live[0].id)?.status,'cancelled');assert.equal(f.store.get(paused.id)?.revision,1);
  await until(()=>f.c.admissionStatus('route:ordered').pending===0);
  assert.equal(f.store.get(paused.id)?.revision,3);assert.equal(f.store.get(paused.id)?.status,'paused');
  const ops=f.store.db.prepare("SELECT action,result FROM branch_admission_ops WHERE batch_receipt='route:ordered' ORDER BY seq").all();
  assert.deepEqual(ops.map(o=>JSON.parse(String(o.action)).op),['update','pause','cancel','start']);
  assert.equal(JSON.parse(String(ops[0].result))[0].revision,2);assert.equal(JSON.parse(String(ops[1].result))[0].revision,3);
 }finally{await f.close();}
});
