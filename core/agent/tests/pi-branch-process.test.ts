import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {BranchProcess,FRAME_BYTES} from '../runtime/branch-process.ts';
import {TaskStore} from '../src/store.ts';
import {Controller} from '../src/controller.ts';
import {ownedShell} from '../runtime/pi-owned-shell.ts';
import {getShellConfig} from '@earendil-works/pi-coding-agent';
const entry=fileURLToPath(new URL('./fixtures/control-child.mjs',import.meta.url));
const child=()=>new BranchProcess({entry,cwd:process.env.BERNARD_RUN_ROOT||process.cwd(),heapMb:32});
const wait=async(fn:()=>boolean)=>{const end=Date.now()+10000;while(!fn()){if(Date.now()>end)throw Error('deadline');await new Promise(r=>setTimeout(r,10));}};
for(const [op,pattern]of [['zero',/code=0/],['signal',/SIGTERM/],['bad-frame',/ipc/],['logs',/log_limit/]] as const)test('child '+op+' is a bounded failure, never completion',async()=>{
 const p=child();try{const error=await p.request(op,{},5000).then(()=>null,(e:Error)=>e);assert(error);assert.match(error.message,pattern);assert(!error.message.includes('synthetic-private'));}finally{await p.stop();}
});
test('handshake timeout, outgoing frame limits and duplicate/late replies do not restart work',async()=>{
 const p=child();try{assert.deepEqual(await p.request('duplicate'),{one:true});await assert.rejects(p.request('large',{text:'x'.repeat(FRAME_BYTES)}),/send_limit/);assert.deepEqual(await p.request('ready'),{ready:true});}finally{await p.stop();}
 const slow=child();try{await assert.rejects(slow.request('hang',{},50),/acceptance_unknown/);await slow.exited;}finally{await slow.stop();}
});
test('real Controller pause/cancel settles processes before slots are reused; a queued peer completes',async()=>{
 const root=mkdtempSync(join(process.env.TMPDIR!,'pi-controller-')),store=new TaskStore(join(root,'tasks.sqlite'),root,join(root,'branch')),running=new Map<string,BranchProcess>();
 const controller=new Controller(store,async job=>{const p=child();return {sessionFile:join(root,job.id+'.jsonl'),appliedRevision:0,run:async()=>{running.set(job.id,p);return p.request('hang',{},0);},abort:()=>p.stop(),dispose:()=>p.stop()};},2);
 try{
  const jobs=controller.dispatch(['one','two','three'].map(title=>({op:'start' as const,title,instruction:'synthetic controlled job'})));
  await wait(()=>running.size===2);assert.equal(controller.occupiedSlots,3); // Queued jobs also reserve admission slots.
  const [paused,cancelled]=[...running.keys()],queued=jobs.find(job=>!running.has(job.id))!.id;
  controller.dispatch([{op:'pause',task_id:paused},{op:'cancel',task_id:cancelled}]);
  await wait(()=>running.has(queued));
  const stopped=[paused,cancelled].map(id=>running.get(id)!.child);assert(stopped.some(p=>p.exitCode!==null||p.signalCode!==null));
  assert([...running.values()].filter(p=>p.child.exitCode===null&&p.child.signalCode===null).length<=2);
  await running.get(queued)!.request('finish');await controller.idle();
  for(const p of stopped)assert(p.exitCode!==null||p.signalCode!==null);
  assert.equal(store.get(paused)?.status,'paused');assert.equal(store.get(cancelled)?.status,'cancelled');assert.equal(store.get(queued)?.status,'completed');assert.equal(controller.occupiedSlots,0);
  for(const p of running.values())await p.exited;
 }finally{await controller.close();rmSync(root,{recursive:true,force:true});}
});
test('public shell operations preserve output/exit and own background groups until close; abort/timeout reap the shell',async()=>{
 const root=mkdtempSync(join(tmpdir(),'owned-shell-')),ops=ownedShell(getShellConfig());let output='';try{
  const result=await ops.exec("printf 'synthetic-shell-output'; exit 7",root,{onData:b=>output+=b});assert.equal(result.exitCode,7);assert.equal(output,'synthetic-shell-output');
  const abort=new AbortController(),run=ops.exec('sleep 90',root,{onData(){},signal:abort.signal});setTimeout(()=>abort.abort(),50);await assert.rejects(run,/aborted/);
  await assert.rejects(ops.exec('sleep 90',root,{onData(){},timeout:0.05}),/timeout/);
 }finally{await ops.close();rmSync(root,{recursive:true,force:true});}
});
