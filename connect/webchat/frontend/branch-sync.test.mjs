import test from 'node:test';
import assert from 'node:assert/strict';
import {createBranchSync,formatElapsed,BRANCH_POLL_OPEN_MS,BRANCH_POLL_CLOSED_MS} from './branch-sync.mjs';

/** Deterministic harness: a manual timer wheel and loads that resolve only when the test says so. */
function harness({visible=true,online=true}={}){
 const timers=new Map();let next=1;const state={visible,online};
 const loads=[],data=[],errors=[];
 const sync=createBranchSync({
  load:open=>new Promise((resolve,reject)=>loads.push({open,resolve,reject})),
  onData:value=>data.push(value),onError:error=>errors.push(error),
  isVisible:()=>state.visible,isOnline:()=>state.online,
  schedule:(run,ms)=>{const id=next++;timers.set(id,{run,ms});return id;},cancel:id=>timers.delete(id),
 });
 const tick=()=>new Promise(resolve=>setImmediate(resolve));
 return {sync,loads,data,errors,state,timers,tick,
  fire(){const [[id,timer]]=[...timers.entries()];timers.delete(id);timer.run();},
  delays:()=>[...timers.values()].map(timer=>timer.ms)};
}

test('only one request is in flight; signals arriving meanwhile collapse into exactly one follow-up',async()=>{
 const h=harness();
 void h.sync.signal();await h.tick();
 assert.equal(h.loads.length,1);
 for(let index=0;index<8;index++)void h.sync.signal();
 await h.tick();assert.equal(h.loads.length,1);assert.equal(h.sync.inflight,true);
 h.loads[0].resolve('first');await h.tick();
 assert.equal(h.loads.length,2);assert.deepEqual(h.data,['first']);
 h.loads[1].resolve('second');await h.tick();
 assert.equal(h.loads.length,2);assert.deepEqual(h.data,['first','second']);
});

test('while the stream is live no fallback timer exists; after it drops the poll runs at 10s open and 30s closed',async()=>{
 const h=harness();
 h.sync.setLive(true);await h.tick();h.loads.shift().resolve('a');await h.tick();
 assert.equal(h.timers.size,0);
 h.sync.setLive(false);assert.deepEqual(h.delays(),[BRANCH_POLL_CLOSED_MS]);
 h.sync.setOpen(true);await h.tick();h.loads.shift().resolve('b');await h.tick();
 assert.deepEqual(h.delays(),[BRANCH_POLL_OPEN_MS]);
 assert.equal(BRANCH_POLL_OPEN_MS,10000);assert.equal(BRANCH_POLL_CLOSED_MS,30000);
 h.fire();await h.tick();assert.equal(h.loads.length,1);assert.equal(h.loads[0].open,true);
 h.loads.shift().resolve('c');await h.tick();assert.deepEqual(h.data,['a','b','c']);
 // Reconnecting always forces one unconditional read and clears the timer again.
 h.sync.setLive(true);await h.tick();assert.equal(h.loads.length,1);assert.equal(h.timers.size,0);
 h.loads.shift().resolve('d');await h.tick();assert.equal(h.timers.size,0);
});

test('a hidden page neither polls nor loads, and becoming visible reads once',async()=>{
 const h=harness({visible:false});
 void h.sync.signal();h.sync.setLive(false);await h.tick();
 assert.equal(h.loads.length,0);assert.equal(h.timers.size,0);
 h.state.visible=true;h.sync.visibility();await h.tick();assert.equal(h.loads.length,1);
 h.loads.shift().resolve('x');await h.tick();assert.equal(h.timers.size,1);
 h.state.visible=false;h.sync.visibility();assert.equal(h.timers.size,0);
 h.state.visible=true;h.state.online=false;void h.sync.signal();await h.tick();assert.equal(h.loads.length,0);
});

test('errors are reported, the next poll still happens, and stop() silences everything',async()=>{
 const h=harness();
 void h.sync.signal();await h.tick();h.loads.shift().reject(Error('down'));await h.tick();
 assert.equal(h.errors.length,1);assert.equal(h.timers.size,1);
 h.fire();await h.tick();h.sync.stop();h.loads.shift().resolve('late');await h.tick();
 assert.deepEqual(h.data,[]);assert.equal(h.timers.size,0);
 void h.sync.signal();await h.tick();assert.equal(h.loads.length,0);
});

test('opening the panel triggers one read with the open flag',async()=>{
 const h=harness();
 h.sync.setOpen(true);await h.tick();assert.equal(h.loads.length,1);assert.equal(h.loads[0].open,true);
 h.sync.setOpen(true);await h.tick();assert.equal(h.loads.length,1);
});

test('formatElapsed is stable and refuses to invent a value',()=>{
 assert.equal(formatElapsed(0),'0秒');assert.equal(formatElapsed(65_000),'1分05秒');assert.equal(formatElapsed(3_900_000),'1时05分');
 for(const bad of [-1,NaN,Infinity])assert.equal(formatElapsed(bad),'—');
});
