/** [CC] Independent-review counterexamples, with synthetic ledgers and real isolated execution. */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,mkdirSync,realpathSync,rmSync,renameSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:net';
import {performance} from 'node:perf_hooks';
import {jsonRequest} from '../runtime/broker-client.ts';
// [CC] Internal JavaScript modules also run without a TypeScript loader in the helper.
// @ts-ignore
import {HISTORY_SQL} from '../runtime/visible-history-source.mjs';
// @ts-ignore
import {ProcessingTime} from '../runtime/visible-history-budget.mjs';
// @ts-ignore
import {LIMITS} from '../runtime/visible-history-protocol.mjs';
import {VisibleHistoryClient} from '../runtime/visible-history-client.mjs';

const delay=(ms:number)=>new Promise(r=>setTimeout(r,ms));
const alive=(pid:number)=>{try{process.kill(pid,0);return true;}catch{return false;}};
async function wait(fn:()=>boolean,ms=4000){const end=Date.now()+ms;while(!fn()){if(Date.now()>end)throw Error('synthetic deadline');await delay(5);}}
function fixture(){
 const root=realpathSync(mkdtempSync(join(tmpdir(),'hr-')));mkdirSync(join(root,'.bernard/agent'),{recursive:true});
 const filename=join(root,'.bernard/agent/tasks.sqlite'),db=new DatabaseSync(filename);
 db.exec('PRAGMA journal_mode=WAL;CREATE TABLE main_turns(id TEXT PRIMARY KEY,route TEXT,kind TEXT,payload TEXT,status TEXT,created INTEGER,approved INTEGER)');
 const scope={role:'front',project:'synthetic',execution:{id:'test',token:'synthetic-only',runtime_epoch:'epoch',authority_version:1}};
 let authorize=async()=>{},serial=0;
 const client=new VisibleHistoryClient({root,capture:()=>scope,authorize:()=>authorize()});
 const search={op:'search',from:new Date(Date.now()-3600000).toISOString(),until:new Date(Date.now()-1000).toISOString(),limit:1};
 function put(message:string,route='webchat:bernard',created=Date.now()-10000){db.prepare('INSERT INTO main_turns VALUES(?,?,?,?,?,?,?)').run('t'+(++serial),route,'reply',JSON.stringify({type:'prompt',message}),'delivered',created,0);}
 function replace(){const other=new DatabaseSync(filename+'.new');other.exec('CREATE TABLE unrelated(id TEXT)');other.close();renameSync(filename,filename+'.old');renameSync(filename+'.new',filename);}
 return {root,filename,db,client,search,put,replace,setAuth(fn:()=>Promise<void>){authorize=fn;},async close(){await client.close();db.close();rmSync(root,{recursive:true,force:true});}};
}

test('P1 supervisor death during real backtracking leaves no orphan and repeated cleanup converges',async()=>{
 const f=fixture();let orphan=0;try{
  f.put('a'.repeat(40000)+'!');const pending=f.client.request({...f.search,pattern:'^(a+)+$'});
  await wait(()=>[...(f.client as any).searches].some((e:any)=>e.workerStage==='item'));
  const entry:any=[...(f.client as any).searches][0];assert(entry.workerThreadId>0);assert.equal(entry.workerPid,entry.child.pid);orphan=entry.workerPid;await delay(25);entry.child.kill('SIGKILL');
  const result=await pending;assert.equal(result.query_aborted,true);assert.equal(result.next_cursor,null);
  await delay(30);assert.equal(alive(orphan),false,'supervisor exit must prove actual query execution exited');
  await Promise.all([(f.client as any).shutdown(entry),(f.client as any).shutdown(entry),f.client.close()]);assert.equal((f.client as any).searches.size,0);
 }finally{
  // [CC] Repair the old failing implementation's synthetic orphan; never signal a production PID.
  if(orphan&&alive(orphan)){process.kill(orphan,'SIGKILL');await wait(()=>!alive(orphan));}
  await f.close();
 }
});

for(const cached of [false,true])test('P3 source replacement during final authorization rejects '+(cached?'cached replay':'fresh page'),async()=>{
 const f=fixture();try{
  for(let i=0;i<5;i++)f.put('SYNTHETIC_OLD_SOURCE_BODY');
  let command:any=f.search,cursor:string|undefined;
  if(cached){const first=await f.client.request(f.search);cursor=first.next_cursor;const second=await f.client.request({op:'next',cursor});assert(second.next_cursor);command={op:'next',cursor};}
  let checks=0;f.setAuth(async()=>{if(++checks===(cached?2:3))f.replace();});
  const result=await f.client.request(command);assert.equal(result.error,'source_changed');assert(!JSON.stringify(result).includes('SYNTHETIC_OLD_SOURCE_BODY'));assert.equal((f.client as any).searches.size,0);
  if(cursor)assert.equal((await f.client.request({op:'next',cursor})).error,'invalid_or_expired_cursor');
 }finally{await f.close();}
});

for(const phase of ['initial','before_page','after_page','cached'] as const)for(const late of ['success','failure'] as const)test('P4 cancel authorization '+phase+' with late '+late,async()=>{
 const f=fixture();let release!:()=>void,pending:Promise<any>|undefined;try{
  for(let i=0;i<5;i++)f.put('synthetic authorized text');
  let command:any=f.search;
  if(phase!=='initial'){
   const first=await f.client.request(f.search);command={op:'next',cursor:first.next_cursor};
   if(phase==='cached'){await f.client.request(command);}
  }
  const blocked=new Promise<void>(r=>release=r);let checks=0,waiting=false;
  const target=phase==='after_page'?3:phase==='cached'?2:1;
  f.setAuth(async()=>{if(++checks===target){waiting=true;await blocked;if(late==='failure')throw Object.assign(Error('synthetic broker timeout'),{code:'authorization_timeout'});}});
  const abort=new AbortController();pending=f.client.request(command,abort.signal);await wait(()=>waiting);
  const entry:any=[...(f.client as any).searches][0],pid=entry?.workerPid;const began=Date.now();abort.abort();
  const result=await Promise.race([pending,delay(300).then(()=>undefined)]);
  assert(result,'cancellation must settle while authorization remains blocked');assert.equal(result.error,'query_cancelled');assert(Date.now()-began<300);
  assert.equal((f.client as any).searches.size,0);if(pid)assert.equal(alive(pid),false);
  release();await delay(20);assert.equal((f.client as any).searches.size,0);assert(!result.items);
 }finally{release?.();await pending;await f.close();}
});

test('P1 close during blocked matching and failed startup both reap actual execution',async()=>{
 const f=fixture();try{
  f.put('a'.repeat(40000)+'!');const pending=f.client.request({...f.search,pattern:'^(a|aa)+$'});
  await wait(()=>[...(f.client as any).searches].some((e:any)=>e.workerStage==='item'));
  const entry:any=[...(f.client as any).searches][0];await f.client.close();await pending;assert.equal(alive(entry.workerPid),false);
  const c=new VisibleHistoryClient({root:join(f.root,'missing'),capture:()=>({role:'front',project:'synthetic',execution:{id:'test',token:'synthetic'}}),authorize:async()=>{}});
  const failed=await c.request(f.search);assert(failed.error);assert.equal((c as any).searches.size,0);await c.close();
 }finally{await f.close();}
});


test('P2 SQLite plans gate payload materialization after metadata filtering and bounded octet length',()=>{
 const db=new DatabaseSync(':memory:');try{
  db.exec('CREATE TABLE main_turns(id TEXT PRIMARY KEY,route TEXT,kind TEXT,payload TEXT,status TEXT,created INTEGER,approved INTEGER)');
  const plan=(sql:string,args:any[])=>db.prepare('EXPLAIN '+sql).all(...args) as any[];
  const old=plan('SELECT length(CAST(payload AS BLOB)) FROM main_turns WHERE rowid=?',[1]);
  assert(old.some(x=>x.opcode==='Column'&&x.p2===3&&x.p5===0));assert(old.some(x=>x.opcode==='Cast'));
  const enumerate=plan(HISTORY_SQL.enumerate,[1]);assert(!enumerate.some(x=>x.opcode==='Column'&&x.p2===3));
  const header=plan(HISTORY_SQL.header,[1]);assert(!header.some(x=>x.opcode==='Cast'));
  const lengths=header.filter(x=>x.opcode==='Column'&&x.p2===3);assert.equal(lengths.length,1);assert.equal(lengths[0].p5,192);
  const payload=plan(HISTORY_SQL.payload,[1,LIMITS.payload]);
  const read=payload.find(x=>x.opcode==='Column'&&x.p2===3&&x.p5===0),gate=payload.find(x=>x.opcode==='Gt');
  assert(gate.addr<read.addr);assert(gate.p2>read.addr);assert(payload.some(x=>x.opcode==='Column'&&x.p2===3&&x.p5===192&&x.addr<gate.addr));
 }finally{db.close();}
});

test('P2 real helper enumerates large unauthorized/out-of-range rows without probing payload and bounds authorized reads',async()=>{
 const f=fixture();try{
  f.put('MATCH');const raw=Buffer.byteLength(JSON.stringify({type:'prompt',message:'MATCH'}));
  const large='x'.repeat(16*1024*1024);
  for(let i=0;i<4;i++)f.put(large,'internal:unbound-other');
  f.put(large,'webchat:bernard',Date.now()-2*86400000);f.put(large);
  const result=await f.client.request({...f.search,pattern:'MATCH',limit:10});assert(!result.error,JSON.stringify(result));
  assert.equal(result.items.length,1);assert.equal(result.scan.page_rows,7);assert.equal(result.scan.page_payload_probes,2);assert.equal(result.scan.page_payload_reads,1);
  assert.equal(result.scan.page_raw_bytes,raw);assert.equal(result.scan.total.raw_bytes,raw);assert.equal(result.coverage.unprocessed.payload_too_large,1);assert.equal(result.incomplete,true);
 }finally{await f.close();}
});

test('Webchat attachment turns expose approved text but never attachment bytes to visible history',async()=>{
 const f=fixture();try{
  f.put('ordinary synthetic line');
  f.db.prepare('INSERT INTO main_turns VALUES(?,?,?,?,?,?,?)').run('attachment','webchat:bernard','web_attachment',
   JSON.stringify({type:'attachment_prompt',message:'attachment synthetic line',webBatch:'must-not-leak',webParts:[{name:'secret.png'}],decision:{send:true,message:'attachment synthetic reply'}}),
   'delivered',Date.now()-10000,2);
  const result=await f.client.request({...f.search,limit:10});
  assert(!result.error,JSON.stringify(result));assert.deepEqual(result.items.map((item:any)=>item.text),['attachment synthetic line','attachment synthetic reply','ordinary synthetic line']);
  assert.equal(result.scan.page_rows,2);assert.equal(result.scan.page_payload_reads,2);
  assert.doesNotMatch(JSON.stringify(result),/must-not-leak|secret\.png/);
 }finally{await f.close();}
});

test('P5 production processing clock settles once across pages below, at and above the unchanged total threshold',()=>{
 let now=0;const clock=new ProcessingTime(()=>now);clock.begin();now=8500;assert.equal(clock.settle(),8500);
 clock.begin();assert.throws(()=>clock.begin());now+=800;assert.equal(clock.elapsed(),9300);assert.equal(clock.settle(),9300);assert.equal(clock.elapsed(),9300);assert.equal(clock.settle(),9300);assert(clock.elapsed()<LIMITS.totalTime);
 clock.begin();now+=699;assert.equal(clock.elapsed(),9999);assert(clock.elapsed()<LIMITS.totalTime);assert.equal(clock.settle(),9999);
 clock.begin();now++;assert.equal(clock.elapsed(),LIMITS.totalTime);assert(clock.elapsed()>=LIMITS.totalTime);assert.equal(clock.settle(),10000);
 clock.begin();now++;assert.equal(clock.settle(),10001);assert(clock.elapsed()>LIMITS.totalTime);
});

test('P5 real monotonic time excludes idle gaps and is not doubled by settlement',async()=>{
 const clock=new ProcessingTime(),started=performance.now();clock.begin();await delay(25);const inFlight=clock.elapsed(),settled=clock.settle();
 assert(inFlight>=20);assert(settled>=inFlight);assert(settled-inFlight<10);await delay(25);assert.equal(clock.elapsed(),settled);
 clock.begin();await delay(25);const total=clock.settle();assert(total>=settled+20);assert(total<performance.now()-started-15);
});

for(const action of ['close','reset'] as const)test('P4 '+action+' invalidates blocked first authorization and consumes late success',async()=>{
 const f=fixture();let release!:()=>void;try{
  let waiting=false;const gate=new Promise<void>(r=>release=r);f.setAuth(async()=>{waiting=true;await gate;});
  const pending=f.client.request(f.search);await wait(()=>waiting);await f.client[action]();
  const result=await Promise.race([pending,delay(300).then(()=>undefined)]);assert.equal(result?.error,'authorization_changed');
  release();await delay(20);assert.equal((f.client as any).searches.size,0);assert.equal((f.client as any).pendingAuth.size,0);
 }finally{release?.();await f.close();}
});

test('P4 bounded authorization timeout does not revive a snapshot on late success',{timeout:13000},async()=>{
 const f=fixture();let release!:()=>void;try{
  const gate=new Promise<void>(r=>release=r);f.setAuth(()=>gate);const start=Date.now();const result=await f.client.request(f.search);
  assert.equal(result.error,'authorization_timeout');assert(Date.now()-start>=9900);assert.equal((f.client as any).pendingAuth.size,0);
  release();await delay(20);assert.equal((f.client as any).searches.size,0);
 }finally{release?.();await f.close();}
});

test('P4 abort closes an actual pending broker socket; pre-abort opens no connection',async()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'hc-'))),path=join(root,'b.sock');let connected=0,closed=0;const peers=new Set<any>();
 const server=createServer(s=>{connected++;peers.add(s);s.on('data',()=>{});s.on('close',()=>{closed++;peers.delete(s);});});
 await new Promise<void>(r=>server.listen(path,r));try{
  const controller=new AbortController();const pending=jsonRequest(path,{op:'main_tool_check'},10000,2000000,controller.signal);await wait(()=>connected===1);controller.abort();
  await assert.rejects(pending,(e:any)=>e.code==='TASK_REQUEST_ABORTED'&&e.context.effect==='unknown');await wait(()=>closed===1);
  await assert.rejects(jsonRequest(path,{},10000,2000000,controller.signal),(e:any)=>e.code==='TASK_REQUEST_ABORTED'&&e.context.effect==='none');await delay(20);assert.equal(connected,1);
 }finally{for(const s of peers)s.destroy();await new Promise<void>(r=>server.close(()=>r()));rmSync(root,{recursive:true,force:true});}
});
