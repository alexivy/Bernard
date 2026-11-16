import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TaskStore} from '../src/store.ts';
import {NativeInteractions,type NativeInteractionRequest} from '../runtime/native-interactions.ts';
import type {MainNotice} from '../runtime/main-ingress.ts';

const origin={role:'front',project:'synthetic',channel:'web:synthetic'};
function fixture(){
 const root=mkdtempSync(join(tmpdir(),'native-interaction-')),store=new TaskStore(join(root,'tasks.sqlite'),root,join(root,'branch'));
 const [job]=store.dispatch([{op:'start',title:'Synthetic',instruction:'Synthetic',executor:'native'}]);store.claim(job.id,job.revision);store.setSession(job.id,'native:session');
 store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job.id,JSON.stringify(origin));
 const service=new NativeInteractions(store,root),notices:MainNotice[]=[];
 service.setNotifier(n=>notices.push(n),o=>o.project===origin.project&&o.channel===origin.channel?o:undefined);
 const signal=new AbortController();
 const request:NativeInteractionRequest={executor:'native',sessionRef:'native:session',kind:'approval',summary:'Synthetic command; review exact parameters.',choices:[{id:'allow',label:'Allow once'},{id:'deny',label:'Deny'}],payload:{command:['synthetic']},signal:signal.signal};
 const command=(decision='allow')=>notices.at(-1)!.message.match(new RegExp('原生回复 [a-f0-9-]{36} [a-f0-9]{32} '+decision))![0];
 return {store,job,service,notices,signal,request,command,close(){service.close();store.db.close();}};
}
test('a native callback remains pending until one real origin-bound user reply and answers cannot replay',async()=>{
 const f=fixture();try{
  let resolved=false;const promise=f.service.request(f.job,f.request).then(value=>{resolved=true;return value;});
  assert.equal(f.store.get(f.job.id)!.status,'running');assert.equal(resolved,false);assert.equal(f.notices.length,1);
  const command=f.command();
  assert.equal(f.service.respondFromUser({...origin,channel:'web:other'},command).accepted,false);
  assert.equal(f.service.respondFromUser({...origin,role:'a2a'},command).accepted,false);
  assert.equal(f.service.respondFromUser(origin,command.replace(/ [a-f0-9]{32} /,' '+'0'.repeat(32)+' ')).accepted,false);
  assert.equal(resolved,false);
  assert.equal(f.service.respondFromUser(origin,command+' {"answers":{"synthetic":"yes"}}').accepted,true);
  assert.deepEqual(await promise,{decision:'allow',payload:{answers:{synthetic:'yes'}}});
  assert.equal(f.service.respondFromUser(origin,command).accepted,false);
  assert.equal(f.store.get(f.job.id)!.status,'running');
  const row=f.store.db.prepare('SELECT * FROM native_interactions').get()!;assert.equal(row.status,'responded');assert(!String(row.code_hash).includes(command.split(' ')[2]));
  assert.deepEqual(JSON.parse(readFileSync(String(row.details_path),'utf8')).payload,{command:['synthetic']});
 }finally{f.close();}
});
test('native cancellation, changed revision/session and restart invalidate callbacks without replay',async()=>{
 for(const scenario of ['abort','revision','session','restart']){
  const f=fixture();try{
   const promise=f.service.request(f.job,f.request),rejected=assert.rejects(promise,/native_interaction_/);const command=f.command();
   if(scenario==='abort')f.signal.abort();
   if(scenario==='revision'){f.store.dispatch([{op:'pause',task_id:f.job.id}]);f.service.sweep();}
   if(scenario==='session'){f.store.setSession(f.job.id,'native:different');f.service.sweep();}
   if(scenario==='restart'){f.service.close();const next=new NativeInteractions(f.store);assert.equal(next.respondFromUser(origin,command).accepted,false);next.close();}
   await rejected;assert.equal(f.service.respondFromUser(origin,command).accepted,false);
  }finally{f.close();}
 }
});
test('unknown current lineage never falls back to the original owner, and long requests retain complete details',async()=>{
 const f=fixture();try{
  f.service.setContextResolver(()=>({origin:{}}));await assert.rejects(()=>f.service.request(f.job,f.request),/front_route_required/);assert.equal(f.notices.length,0);
  f.service.setContextResolver(()=>undefined);
  const summary='p'.repeat(128000),promise=f.service.request(f.job,{...f.request,kind:'plan',summary});
  assert(f.notices[0].message.length<128000);assert.match(f.notices[0].message,/摘要已截断/);
  const row=f.store.db.prepare('SELECT details_path FROM native_interactions').get()!;assert.equal(JSON.parse(readFileSync(String(row.details_path),'utf8')).summary,summary);
  f.service.respondFromUser(origin,f.command('deny')+' later');assert.deepEqual(await promise,{decision:'deny',text:'later'});
 }finally{f.close();}
});
test('adapter-verified child lineage binds its original owner even after the parent receives a different source',async()=>{
 const f=fixture();try{
  const other={...origin,channel:'web:other'};
  f.service.setNotifier(n=>f.notices.push(n),o=>o.project===origin.project&&[origin.channel,other.channel].includes(o.channel)?o:undefined);
  f.service.setContextResolver(()=>({origin:other}));
  const promise=f.service.request(f.job,{...f.request,messageContext:{origin},payload:{origin:other}});
  assert.equal(f.notices[0].session_key,origin.channel);
  assert.equal(f.service.respondFromUser(other,f.command()).accepted,false);
  assert.equal(f.service.respondFromUser(origin,f.command()).accepted,true);assert.deepEqual(await promise,{decision:'allow'});
  await assert.rejects(()=>f.service.request(f.job,{...f.request,messageContext:{origin:{}}}),/front_route_required/);
 }finally{f.close();}
});
