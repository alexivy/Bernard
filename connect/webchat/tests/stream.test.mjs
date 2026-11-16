import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer as socketServer,createConnection} from 'node:net';
import {createInterface} from 'node:readline';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createWebchatServer} from '../lib/server.mjs';
import {createBrokerClient} from '../lib/broker-client.mjs';
import {emptyStream,reduceStream,cleanStreamFrame} from '../frontend/stream.mjs';
import {createChatClient} from '../frontend/client.mjs';
const base={request_id:'synthetic-request',execution_id:'synthetic-request',input_version:1,body_version:1,message_id:'assistant:synthetic-request',state:'processing',created_at:'2026-01-01T00:00:00Z'};
const snapshot=(seq=0,current=base)=>({event:'stream.snapshot',runtime_epoch:'synthetic-epoch',seq,current});
const event=(seq,name,extra={})=>({...base,runtime_epoch:'synthetic-epoch',seq,event:name,...extra});
const wait=async check=>{for(let i=0;i<300;i++){if(check())return;await new Promise(r=>setTimeout(r,5));}throw Error('synthetic stream deadline');};

test('snapshot/delta reducer rejects duplicates, gaps, stale versions and resets after restart without replaying drafts',()=>{
 let s=reduceStream(emptyStream(),snapshot());s=reduceStream(s,event(1,'reply.start'));s=reduceStream(s,event(2,'reply.delta',{text:'One'}));assert.equal(s.current.draft,'One');
 assert.equal(reduceStream(s,event(2,'reply.delta',{text:'duplicate'})),s);
 s=reduceStream(s,event(3,'reply.replace',{text:'Two'}));assert.equal(s.current.draft,'Two');
 s=reduceStream(s,event(4,'reply.invalidate',{input_version:2}));assert.equal(s.current.draft,undefined);
 s=reduceStream(s,event(5,'reply.delta',{text:'late'}));assert.equal(s.current.draft,undefined);
 assert.equal(reduceStream(s,event(8,'reply.delta',{text:'gap'})).epoch,null);
 s=reduceStream(s,{...snapshot(0,null),runtime_epoch:'new'});assert.equal(s.current,null);assert.equal(reduceStream(s,event(6,'reply.delta',{text:'old'})),s);
});

test('browser client renders incoming fragments before any approved page, keeps them out of storage and reconciles commit',async()=>{
 let source,approved=false;const stored=[];
 const factory=()=>source={close(){this.closed=true;},addEventListener(name,fn){this[name]=fn;}};
 const client=createChatClient({eventSource:factory,storage:{getItem:()=>null,setItem:(_key,v)=>stored.push(v),removeItem(){}},pollMs:100000,
  fetch:async url=>({ok:true,json:async()=>url==='/api/session'?{authenticated:true,instanceId:'fake'}:{messages:approved?[{id:base.message_id,role:'assistant',text:'Hello final',createdAt:base.created_at}]:[],cursor:'c',hasMore:false}})});
 try{await client.start();source.main({data:JSON.stringify(snapshot())});source.main({data:JSON.stringify(event(1,'reply.start'))});source.main({data:JSON.stringify(event(2,'reply.delta',{text:'Hello'}))});
  assert.equal(client.getSnapshot().stream.current.draft,'Hello');assert.equal(client.getSnapshot().messages.length,0);
  source.main({data:JSON.stringify(event(3,'reply.delta',{text:' world'}))});assert.equal(client.getSnapshot().stream.current.draft,'Hello world');assert(!stored.join('').includes('Hello'));
  approved=true;source.main({data:JSON.stringify(event(4,'reply.commit',{state:'approved'}))});await wait(()=>client.getSnapshot().messages.length===1);
  assert.equal(client.getSnapshot().messages[0].text,'Hello final');assert.equal(client.getSnapshot().stream.current.draft,undefined);
  source.onerror();assert.equal(client.getSnapshot().stream.current,null);
 }finally{client.stop();}
});

test('failed catalog polling clears a still-open preview before recovery',async()=>{
 let source,unavailable=false;
 const client=createChatClient({eventSource:()=>source={close(){this.closed=true;},addEventListener(name,fn){this[name]=fn;}},pollMs:100000,
  fetch:async url=>{if(unavailable)throw new TypeError('synthetic source unavailable');return {ok:true,json:async()=>url==='/api/session'?{authenticated:true,instanceId:'fake'}:{messages:[],cursor:'c',hasMore:false}};}});
 try{await client.start();source.main({data:JSON.stringify(snapshot(1,{...base,draft:'visible draft'}))});assert.equal(client.getSnapshot().stream.current.draft,'visible draft');
  unavailable=true;await client.sync();assert(source.closed);assert.equal(client.getSnapshot().stream.current,null);
 }finally{client.stop();}
});

test('Unix broker -> authenticated SSE streams incrementally to multiple tabs, snapshots reconnect, logout revokes',async t=>{
 const root=mkdtempSync(join(tmpdir(),'webchat-stream-')),socket=join(root,'broker.sock'),upstreams=new Set();let current=snapshot(),hello;
 const upstream=socketServer(s=>{upstreams.add(s);s.on('close',()=>upstreams.delete(s));createInterface({input:s}).once('line',line=>{hello=JSON.parse(line);s.write(JSON.stringify({kind:'ready',version:1})+'\n');s.write(JSON.stringify({kind:'main.stream',data:current})+'\n');});});
 await new Promise(r=>upstream.listen(socket,r));
 const config={project:'synthetic',channel:'webchat:bernard',broker_socket:socket,ingress_token:'synthetic-private-capability-only'};
 let sourceValid=true;
 const sender=createBrokerClient({loadConfig:()=>{if(!sourceValid)throw Error('synthetic source replaced');return config;}}),token='synthetic-browser-access-only-000000000';
 const app=createWebchatServer({sender,token,instanceId:'synthetic',catalog:{listMessages:()=>({messages:[],after:'c',hasMore:false})}});
 await new Promise(r=>app.server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+app.server.address().port;
 const controllers=[];t.after(async()=>{controllers.forEach(c=>c.abort());await app.close();for(const s of upstreams)s.destroy();await new Promise(r=>upstream.close(r));});
 await wait(()=>sender.status().connected);
 assert.equal(hello.stream,'main.v1');assert.equal((await fetch(origin+'/api/events')).status,401);
 const login=await fetch(origin+'/api/login',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({token})});const cookie=login.headers.get('set-cookie').split(';')[0];
 assert.equal((await fetch(origin+'/api/events',{headers:{cookie,origin:'http://foreign.invalid'}})).status,403);
 const open=async()=>{const c=new AbortController();controllers.push(c);const res=await fetch(origin+'/api/events',{headers:{cookie},signal:c.signal});assert.equal(res.status,200);assert.match(res.headers.get('content-type'),/text\/event-stream/);let text='';
  const done=(async()=>{try{for await(const bytes of res.body)text+=new TextDecoder().decode(bytes);}catch{}})();return {done,get text(){return text;}};};
 const a=await open(),b=await open();await wait(()=>a.text.includes('stream.snapshot')&&b.text.includes('stream.snapshot'));
 const push=frame=>{for(const s of upstreams)s.write(JSON.stringify({kind:'main.stream',data:frame})+'\n');};
 push(event(1,'reply.start'));push(event(2,'reply.delta',{text:'Hello',args:{secret:'PRIVATE-UPSTREAM-EXTRA'}}));await wait(()=>a.text.includes('Hello')&&b.text.includes('Hello'));
 assert(!a.text.includes('reply.commit'));assert(!a.text.includes('PRIVATE-UPSTREAM-EXTRA'));assert(!a.text.includes(config.ingress_token));assert(!a.text.includes(token));
 const reconnected=await open();await wait(()=>reconnected.text.includes('Hello'));assert(reconnected.text.includes('stream.snapshot'));
 push(event(3,'reply.invalidate'));await wait(()=>a.text.includes('reply.invalidate'));
 const after=await open();await wait(()=>after.text.includes('stream.snapshot'));assert(!after.text.includes('Hello'));
 sourceValid=false;push(event(4,'reply.delta',{text:'REPLACED-SOURCE-MUST-NOT-LEAK'}));
 await Promise.all([a.done,b.done,reconnected.done,after.done]);
 assert(!a.text.includes('REPLACED-SOURCE-MUST-NOT-LEAK'));
 assert.throws(()=>sender.subscribe(()=>assert.fail('must not serve cached snapshot')),{code:'WEBCHAT_CONFIG_UNAVAILABLE'});
 assert.equal((await fetch(origin+'/api/events',{headers:{cookie}})).status,503);
 const logout=await fetch(origin+'/api/logout',{method:'POST',headers:{cookie,origin}});assert.equal(logout.status,200);await Promise.all([a.done,b.done,reconnected.done,after.done]);
 assert.equal((await fetch(origin+'/api/events',{headers:{cookie}})).status,401);
});

test('SSE validates catalog identity before cached snapshots and on idle heartbeats',async t=>{
 t.mock.timers.enable({apis:['setInterval']});
 let valid=true,cleaned=0;
 const catalog={assertSource(){if(!valid)throw Object.assign(Error('synthetic source replaced'),{code:'WEBCHAT_SOURCE_CHANGED',status:409});}};
 const sender={status:()=>({connected:true}),subscribe(send){send(snapshot());return ()=>cleaned++;},async close(){}};
 const app=createWebchatServer({sender,catalog,token:'synthetic-source-access-000000000000',instanceId:'fake'});
 await new Promise(r=>app.server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+app.server.address().port;
 try{
  const login=await fetch(origin+'/api/login',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({token:app.token})});const cookie=login.headers.get('set-cookie').split(';')[0];
  const res=await fetch(origin+'/api/events',{headers:{cookie}});let text='';
  const done=(async()=>{for await(const chunk of res.body)text+=new TextDecoder().decode(chunk);})();
  await wait(()=>text.includes('stream.snapshot'));valid=false;t.mock.timers.tick(15000);await done;await wait(()=>cleaned===1);
  assert.equal((await fetch(origin+'/api/events',{headers:{cookie}})).status,409);
 }finally{await app.close();t.mock.timers.reset();}
});

test('SSE backpressure disconnects slow consumers and removes their upstream subscriptions',async()=>{
 let subscribed=0,unsubscribed=0;
 const sender={status:()=>({connected:true}),subscribe(send){subscribed++;for(let seq=0;seq<100;seq++)send(snapshot(seq,{...base,draft:'x'.repeat(128000)}));return ()=>unsubscribed++;},async close(){}};
 const app=createWebchatServer({sender,catalog:{},token:'synthetic-backpressure-access-00000000',instanceId:'fake'});
 await new Promise(r=>app.server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+app.server.address().port;
 try{
  const login=await fetch(origin+'/api/login',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({token:app.token})});const cookie=login.headers.get('set-cookie').split(';')[0];
  const response=await fetch(origin+'/api/events',{headers:{cookie}}).catch(()=>null);if(response)await response.text().catch(()=>{});
  await wait(()=>unsubscribed===1);assert.equal(subscribed,1);
 }finally{await app.close();}
});


test('stream bridge strips all unlisted fields and rejects malformed content or unbounded snapshots',()=>{
 const clean=cleanStreamFrame({...event(1,'reply.delta',{text:'public'}),args:'PRIVATE',result:'PRIVATE',prompt:'PRIVATE'});
 assert(!JSON.stringify(clean).includes('PRIVATE'));
 assert.equal(cleanStreamFrame(snapshot(1,{...base,draft:'x'.repeat(128001)})),null);
 assert.equal(cleanStreamFrame({...event(1,'thinking.delta'),text:'PRIVATE'}),null);
 assert.equal(cleanStreamFrame({...snapshot(),current:{...base,created_at:'PRIVATE'}}),null);
});

test('SSE heartbeat expires authentication and per-session limits bound multi-tab subscriptions',async t=>{
 t.mock.timers.enable({apis:['Date','setInterval'],now:Date.now()});
 let count=0,cleaned=0;
 const sender={status:()=>({connected:true}),subscribe(send){count++;send(snapshot());return ()=>cleaned++;},async close(){}};
 const app=createWebchatServer({sender,catalog:{},token:'synthetic-heartbeat-access-000000000',instanceId:'fake'});
 await new Promise(r=>app.server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+app.server.address().port;
 const controllers=[];
 try{
  const login=await fetch(origin+'/api/login',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({token:app.token})});const cookie=login.headers.get('set-cookie').split(';')[0];
  let text='';const endings=[];
  for(let index=0;index<8;index++){
   const c=new AbortController();controllers.push(c);const res=await fetch(origin+'/api/events',{headers:{cookie},signal:c.signal});assert.equal(res.status,200);
   endings.push((async()=>{try{for await(const chunk of res.body)text+=new TextDecoder().decode(chunk);}catch{}})());
  }
  assert.equal((await fetch(origin+'/api/events',{headers:{cookie}})).status,429);assert.equal(count,8);
  t.mock.timers.tick(15000);await wait(()=>text.includes(': heartbeat'));
  t.mock.timers.setTime(Date.now()+24*60*60*1000+1);t.mock.timers.tick(15000);
  await Promise.all(endings);await wait(()=>cleaned===8);
  assert.equal((await fetch(origin+'/api/events',{headers:{cookie}})).status,401);
 }finally{controllers.forEach(c=>c.abort());await app.close();t.mock.timers.reset();}
});
