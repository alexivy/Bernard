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

test('live phase reducer rejects duplicates, gaps and stale versions; null snapshots release executions',()=>{
 let s=reduceStream(emptyStream(),snapshot());s=reduceStream(s,event(1,'run.state',{state:'preparing'}));
 assert.equal(s.current.state,'preparing');assert.equal(reduceStream(s,event(1,'run.state')),s);
 s=reduceStream(s,event(2,'run.state',{input_version:2,state:'model_wait'}));
 s=reduceStream(s,event(3,'run.state',{state:'writing_reply'}));assert.equal(s.current.state,'model_wait');
 assert.equal(reduceStream(s,event(5,'run.state')).epoch,null);
 s=reduceStream(s,snapshot(4,null));assert.equal(s.current,null);assert.equal(s.epoch,'synthetic-epoch');
 s=reduceStream(s,{...snapshot(0,null),runtime_epoch:'new'});assert.equal(reduceStream(s,event(6,'run.state')),s);
});

test('only catalog commit adds a reply; a background reference cannot be stopped or retained',async()=>{
 let source,approved=false;const stored=[],cancels=[];
 const factory=()=>source={close(){this.closed=true;},addEventListener(name,fn){this[name]=fn;}};
 const client=createChatClient({eventSource:factory,storage:{getItem:()=>null,setItem:(_key,v)=>stored.push(v),removeItem(){}},pollMs:100000,
  fetch:async (url,init)=>{
   if(url.endsWith('/cancel')){cancels.push(JSON.parse(init.body));return Response.json({});}
   return Response.json(url==='/api/session'?{authenticated:true,instanceId:'fake'}:{messages:approved?[{id:base.message_id,role:'assistant',text:'Hello final',createdAt:base.created_at}]:[],cursor:'c',hasMore:false,connection:{connected:true}});
  }});
 const push=frame=>source.main({data:JSON.stringify(frame)});
 try{await client.start();client.setDraft('owner input');push(snapshot());push(event(1,'reply.delta',{text:'UNPUBLISHED'}));
  assert(!JSON.stringify(client.getSnapshot()).includes('UNPUBLISHED'));assert.equal(client.getSnapshot().messages.length,0);
  assert.equal(await client.cancelRun('unrelated'),false);assert.equal(await client.cancelRun(base.request_id),true);
  assert.deepEqual(cancels,[{executionId:base.execution_id,runtimeEpoch:'synthetic-epoch'}]);
  approved=true;push(event(2,'reply.commit',{state:'approved'}));await wait(()=>client.getSnapshot().messages.length===1);
  const history=client.getSnapshot().messages;
  const ref='f0deb100-b1fc-42e2-bcb6-25b560950cfa';
  push(event(3,'run.state',{request_id:ref,execution_id:ref,message_id:'assistant:'+ref,state:'background_processing',activity_visible:true}));
  assert.equal(client.getSnapshot().stream.current.state,'background_processing');assert.equal(await client.cancelRun(ref),false);
  push(snapshot(4,null));assert.equal(client.getSnapshot().stream.current,null);
  assert.equal(client.getSnapshot().messages,history);assert.equal(history[0].text,'Hello final');assert.equal(cancels.length,1);
  assert(!JSON.stringify(client.getSnapshot()).includes(ref));assert(!stored.join('').includes(ref));assert(!stored.join('').includes('UNPUBLISHED'));
  source.onerror();assert.equal(client.getSnapshot().stream.epoch,null);
 }finally{client.stop();}
});

test('catalog wake during an in-flight poll promptly reads the independent message without settling the run',async()=>{
 let source,reads=0;const stale=Promise.withResolvers(),mid={id:'parent-text:synthetic',role:'assistant',text:'ordinary intermediate',createdAt:base.created_at,intermediate:true};
 const client=createChatClient({eventSource:()=>source={close(){},addEventListener(name,fn){this[name]=fn;}},pollMs:60000,
  fetch:async url=>{if(url==='/api/session')return Response.json({authenticated:true,instanceId:'fake'});
   if(++reads===2)return stale.promise;return Response.json({messages:reads>2?[mid]:[],cursor:'c',hasMore:false});}});
 try{await client.start();source.main({data:JSON.stringify(snapshot())});const inFlight=client.sync();await wait(()=>reads===2);
  source.main({data:JSON.stringify({event:'catalog.changed',runtime_epoch:'synthetic-epoch',seq:1,text:'never use this frame body'})});
  stale.resolve(Response.json({messages:[],cursor:'c',hasMore:false}));await inFlight;await wait(()=>client.getSnapshot().messages.length===1);
  assert.deepEqual(client.getSnapshot().messages,[mid]);assert.equal(client.getSnapshot().stream.current.state,'processing');assert.equal(reads,3);
 }finally{client.stop();}
});

test('failed catalog polling invalidates a live phase before recovery',async()=>{
 let source,unavailable=false;
 const client=createChatClient({eventSource:()=>source={close(){this.closed=true;},addEventListener(name,fn){this[name]=fn;}},pollMs:100000,
  fetch:async url=>{if(unavailable)throw new TypeError('synthetic source unavailable');return {ok:true,json:async()=>url==='/api/session'?{authenticated:true,instanceId:'fake'}:{messages:[],cursor:'c',hasMore:false}};}});
 try{await client.start();source.main({data:JSON.stringify(snapshot(1,{...base,state:'model_working'}))});assert.equal(client.getSnapshot().stream.current.state,'model_working');
  unavailable=true;await client.sync();assert(source.closed);assert.equal(client.getSnapshot().stream.current,null);
 }finally{client.stop();}
});

test('plan responses cannot replace a newer selection or repopulate a cleared session',async()=>{
 const older='00000000-0000-4000-8000-000000000001',newer='00000000-0000-4000-8000-000000000002';
 const response=(body,status=200)=>new Response(JSON.stringify(body),{status});
 const detail=(id,revision)=>response({artifact:{id,revision,selectionToken:'11111111-1111-4111-8111-111111111111',title:id,workId:'synthetic',content:`Body for v${revision}`}});
 let hold=Promise.withResolvers(),first=true,highest=1,revoked=false,sessionEnded=false;
 const requests=[];
 const client=createChatClient({pollMs:100000,artifactPollMs:15,fetch:async url=>{
  requests.push(url);
  if(url==='/api/session')return response({authenticated:true,instanceId:'test'});
  if(url.startsWith('/api/messages'))return response({messages:[],cursor:'c'});
  if(url.includes('/access'))return sessionEnded?response({},401):revoked&&url.includes(older)?response({},404):response({available:true});
  if(url.endsWith(newer))return hold.promise;
  if(url===`/api/artifacts/${older}`){const revision=highest;if(first){first=false;return detail(older,revision);}throw Error('unversioned plan resolved twice');}
  return revoked?response({},404):detail(older,1);
 }});
 try{
  await client.start();await client.openArtifact(older);
  assert.equal(client.getSnapshot().artifact.revision,1);
  highest=2;
  const late=client.openArtifact(newer);
  await client.openArtifact(older);
  hold.resolve(detail(newer,2));await late;
  assert.equal(client.getSnapshot().artifact.id,older);assert.equal(client.getSnapshot().artifact.revision,1);
  assert.equal(requests.filter(url=>url===`/api/artifacts/${older}`).length,1);
  revoked=true;await wait(()=>client.getSnapshot().artifact===null);
  assert.equal(client.readingSnapshot(),undefined);
  client.closeArtifact();
  assert.equal(client.showArtifacts(),true);
  await wait(()=>!client.getSnapshot().artifactLoading);
  assert.equal(requests.at(-1),`/api/artifacts/${older}?revision=1`);
  assert.equal(client.getSnapshot().artifact,null);
  revoked=false;await client.openArtifact(older,1);
  hold=Promise.withResolvers();const delayed=client.openArtifact(newer);
  client.hideArtifactData();hold.resolve(detail(newer,2));await delayed;
  assert.equal(client.getSnapshot().artifact,null);
  await client.openArtifact(older,1);sessionEnded=true;await wait(()=>client.getSnapshot().auth==='required');
  assert.equal(client.getSnapshot().instanceName,'');assert.equal(client.getSnapshot().artifact,null);
 }finally{client.stop();}
});

test('closing during a plan read invalidates that response and reopens the exact requested revision',async t=>{
 const id='00000000-0000-4000-8000-000000000001';
 const artifactUrl=`/api/artifacts/${id}?revision=1`;
 const requests=[];
 const client=createChatClient({pollMs:100000,fetch:async url=>{
  if(url==='/api/session')return Response.json({authenticated:true,instanceId:'test'});
  if(url.startsWith('/api/messages'))return Response.json({messages:[],cursor:'c'});
  assert.equal(url,artifactUrl);
  const request=Promise.withResolvers();
  requests.push(request);
  return request.promise;
 }});
 t.after(()=>client.stop());
 const detail=content=>Response.json({artifact:{id,revision:1,selectionToken:'11111111-1111-4111-8111-111111111111',title:'Synthetic plan',workId:'synthetic',content}});
 await client.start();
 const initial=client.openArtifact(id,1);
 client.closeArtifact();
 requests[0].resolve(detail('Closed response'));
 await initial;
 assert.equal(client.getSnapshot().readerOpen,false);
 assert.equal(client.getSnapshot().artifact,null);
 assert.equal(client.readingSnapshot(),undefined);

 const superseded=client.openArtifact(id,1);
 client.closeArtifact();
 assert.equal(client.showArtifacts(),true);
 assert.equal(client.getSnapshot().artifactLoading,true);
 assert.equal(client.readingSnapshot(),undefined);
 requests[2].resolve(detail('Latest response'));
 await wait(()=>client.getSnapshot().artifact?.content==='Latest response');
 requests[1].resolve(detail('Superseded response'));
 await superseded;
 assert.equal(client.getSnapshot().artifact.content,'Latest response');
 assert.equal(client.getSnapshot().activeSelection.exactRevision,1);

 client.closeArtifact();
 assert.equal(client.showArtifacts(),true);
 assert.equal(client.readingSnapshot(),undefined);
 requests[3].resolve(Response.json({}, {status:404}));
 await wait(()=>!client.getSnapshot().artifactLoading);
 assert.equal(client.getSnapshot().readerOpen,true);
 assert.equal(client.getSnapshot().artifact,null);
 assert.equal(client.readingSnapshot(),undefined);
});

test('a published v2 only becomes the reading reference after explicit refresh',async t=>{
 const id='00000000-0000-4000-8000-000000000011';
 let latest=1;
 const requests=[];
 const artifact=revision=>({id,revision,selectionToken:`11111111-1111-4111-8111-11111111111${revision}`,title:`Synthetic v${revision}`,summary:`Revision ${revision}`,workId:'synthetic-work',workTitle:'Synthetic work',content:`# Revision ${revision}\n`});
 const client=createChatClient({pollMs:100000,artifactPollMs:100000,fetch:async url=>{
  requests.push(url);
  if(url==='/api/session')return Response.json({authenticated:true,instanceId:'test'});
  if(url.startsWith('/api/messages'))return Response.json({messages:[],cursor:'c'});
  if(url.startsWith('/api/artifacts?'))return Response.json({artifacts:[artifact(latest)],nextCursor:null});
  const parsed=new URL(url,'http://fixture.invalid');
  const revision=Number(parsed.searchParams.get('revision')||latest);
  return Response.json({artifact:artifact(revision)});
 }});
 t.after(()=>client.stop());
 await client.start();
 await client.openArtifact(id);
 assert.equal(client.getSnapshot().artifact.revision,1);
 assert.equal(client.getSnapshot().activeSelection.exactRevision,1);
 latest=2;
 await client.loadArtifacts();
 assert.equal(client.getSnapshot().artifact.revision,1);
 assert.equal(client.getSnapshot().latestArtifact.revision,2);
 assert.equal(client.getSnapshot().activeSelection.exactRevision,1);
 await client.refreshArtifact();
 assert.equal(client.getSnapshot().artifact.revision,2);
 assert.equal(client.getSnapshot().activeSelection.exactRevision,2);
 client.toggleReadingReference();
 assert.equal(client.readingSnapshot(),undefined);
 client.toggleReadingReference();
 client.closeArtifact();
 assert.equal(client.readingSnapshot(),undefined);
 assert.equal(client.showArtifacts(),true);
 await wait(()=>!client.getSnapshot().artifactLoading);
 assert.equal(client.getSnapshot().artifact.revision,2);
 assert.equal(requests.at(-1),`/api/artifacts/${id}?revision=2`);
});

test('download access preflight turns a 401 into explicit login state before native navigation',async t=>{
 const id='00000000-0000-4000-8000-000000000012';
 let authorized=true;
 const client=createChatClient({pollMs:100000,artifactPollMs:100000,fetch:async url=>{
  if(url==='/api/session')return Response.json({authenticated:true,instanceId:'test'});
  if(url.startsWith('/api/messages'))return Response.json({messages:[],cursor:'c'});
  if(url.includes('/access'))return authorized?Response.json({available:true}):Response.json({error:'expired'},{status:401});
  return Response.json({artifact:{id,revision:1,selectionToken:'11111111-1111-4111-8111-111111111111',title:'Synthetic download',workId:'synthetic-work',content:'# Download\n'}});
 }});
 t.after(()=>client.stop());
 await client.start();
 await client.openArtifact(id,1);
 authorized=false;
 assert.equal(typeof client.authorizeArtifactDownload,'function');
 assert.equal(await client.authorizeArtifactDownload(id,1),false);
 assert.equal(client.getSnapshot().auth,'required');
 assert.equal(client.getSnapshot().artifact,null);
 assert.equal(client.readingSnapshot(),undefined);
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
 assert(a.text.includes('"instance_id":"synthetic"'));assert(b.text.includes('"instance_id":"synthetic"'));
 const push=frame=>{for(const s of upstreams)s.write(JSON.stringify({kind:'main.stream',data:frame})+'\n');};
 push(event(1,'run.state',{state:'model_wait'}));push(event(2,'reply.delta',{state:'model_working',text:'UNPUBLISHED',args:{secret:'PRIVATE-UPSTREAM-EXTRA'}}));await wait(()=>a.text.includes('model_working')&&b.text.includes('model_working'));
 assert(!a.text.includes('UNPUBLISHED'));assert(!a.text.includes('PRIVATE-UPSTREAM-EXTRA'));assert(!a.text.includes(config.ingress_token));assert(!a.text.includes(token));
 const reconnected=await open();await wait(()=>reconnected.text.includes('model_working'));assert(reconnected.text.includes('stream.snapshot'));assert(!reconnected.text.includes('UNPUBLISHED'));
 push(snapshot(3,null));await wait(()=>a.text.includes('"current":null'));
 const after=await open();await wait(()=>after.text.includes('"current":null'));assert(!after.text.includes('model_working'));
 sourceValid=false;push(event(4,'run.state',{state:'background_processing',activity_visible:true}));
 await Promise.all([a.done,b.done,reconnected.done,after.done]);
 assert(!a.text.includes('background_processing'));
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
 const sender={status:()=>({connected:true}),subscribe(send){subscribed++;for(let seq=0;seq<2048;seq++)send(snapshot(seq));return ()=>unsubscribed++;},async close(){}};
 const app=createWebchatServer({sender,catalog:{},token:'synthetic-backpressure-access-00000000',instanceId:'fake'});
 await new Promise(r=>app.server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+app.server.address().port;
 try{
  const login=await fetch(origin+'/api/login',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({token:app.token})});const cookie=login.headers.get('set-cookie').split(';')[0];
  const response=await fetch(origin+'/api/events',{headers:{cookie}}).catch(()=>null);if(response)await response.text().catch(()=>{});
  await wait(()=>unsubscribed===1);assert.equal(subscribed,1);
 }finally{await app.close();}
});


test('stream bridge allows only phase metadata, including for legacy frames and background snapshots',()=>{
 const extras={text:'PRIVATE',draft:'PRIVATE',progress:{text:'PRIVATE'},tool:{name:'PRIVATE'},tools:[{name:'PRIVATE'}],prompt:'PRIVATE'};
 for(const type of ['reply.delta','tool.start','progress.update','run.state']){
  const safe=cleanStreamFrame(event(1,type,extras));assert.equal(safe.event,'run.state');assert(!JSON.stringify(safe).includes('PRIVATE'));
 }
 const bg={...base,state:'background_processing',activity_visible:true};
 assert.deepEqual(cleanStreamFrame(snapshot(1,{...bg,...extras})).current,bg);
 assert.equal(cleanStreamFrame(snapshot(1,{...bg,activity_visible:false})),null);
 assert.equal(cleanStreamFrame(event(1,'reply.delta',{...bg,...extras})),null);
 assert.equal(cleanStreamFrame({...event(1,'thinking.delta'),text:'PRIVATE'}),null);
 assert.equal(cleanStreamFrame({...snapshot(),current:{...base,created_at:'PRIVATE'}}),null);
});

test('main activity projection is explicit, sanitized and cannot be replaced by stale order or revision',()=>{
 const activity={category:'activity',visibility:'current_user',event_id:'synthetic-request:2:4',order:4,revision:2,execution_id:'synthetic-request',display_text:'正在调用工具 Read',action:'tool',tool:{name:'Read',state:'running'},created_at:'2026-01-01T00:00:01Z'};
 const current={...base,input_version:2,state:'tool',activity};
 let state=reduceStream(emptyStream(),snapshot(8,current));
 assert.deepEqual(state.current.activity,activity);
 const duplicate=reduceStream(state,event(8,'run.state',{...current,activity:{...activity,display_text:'STALE_DUPLICATE'}}));
 assert.equal(duplicate,state);
 state=reduceStream(state,event(9,'run.state',{...current,input_version:1,activity:{...activity,revision:1,event_id:'old',order:99,display_text:'STALE_REVISION'}}));
 assert.equal(state.current.activity.display_text,'正在调用工具 Read');assert.equal(state.seq,9);
 assert.equal(cleanStreamFrame(snapshot(10,{...current,activity:{...activity,category:'human_text'}})),null);
 assert.equal(cleanStreamFrame(snapshot(10,{...current,activity:{...activity,visibility:'public'}})),null);
 assert.doesNotMatch(JSON.stringify(state),/STALE_/);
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

test('cleanStreamFrame keeps branch:true only on catalog.changed and strips unknown fields everywhere else',()=>{
 const common={runtime_epoch:'synthetic-epoch',seq:3};
 assert.deepEqual(cleanStreamFrame({...common,event:'catalog.changed',branch:true,text:'never',task_id:'x'}),{...common,event:'catalog.changed',branch:true});
 assert.deepEqual(cleanStreamFrame({...common,event:'catalog.changed'}),{...common,event:'catalog.changed'});
 for(const value of [false,'true',1,null,{}])assert.deepEqual(cleanStreamFrame({...common,event:'catalog.changed',branch:value}),{...common,event:'catalog.changed'});
 assert.equal('branch' in cleanStreamFrame({...snapshot(3),branch:true}),false);
 assert.equal('branch' in cleanStreamFrame(event(3,'run.state',{branch:true})),false);
 // The reducer treats it as a plain sequenced frame.
 let s=reduceStream(emptyStream(),snapshot());s=reduceStream(s,{...common,seq:1,event:'catalog.changed',branch:true});
 assert.equal(s.seq,1);assert.equal(s.current.state,'processing');
});

test('Main trace on current is allow-listed and bounded to 12 steps; a malformed trace is dropped without invalidating the frame',()=>{
 const step=(index,extra={})=>({name:'tool'+index,state:'succeeded',started_at:'2026-01-01T00:00:00Z',ended_at:'2026-01-01T00:00:01Z',...extra});
 const good=Array.from({length:12},(_,index)=>step(index));
 const clean=cleanStreamFrame(snapshot(1,{...base,trace:good,secret:'x'})).current;
 assert.equal(clean.trace.length,12);assert.equal('secret' in clean,false);
 assert.deepEqual(Object.keys(clean.trace[0]).sort(),['ended_at','name','started_at','state']);
 assert.equal(cleanStreamFrame(snapshot(1,{...base,trace:[...good,step(13)]})).current.state,base.state);
 assert.equal('trace' in cleanStreamFrame(snapshot(1,{...base,trace:[...good,step(13)]})).current,false);
 for(const bad of [step(1,{state:'cancelled'}),step(1,{name:''}),step(1,{name:'a‮b'}),step(1,{started_at:'nope'}),step(1,{name:'x'.repeat(65)}),null,'text'])
  {const frame=cleanStreamFrame(snapshot(1,{...base,trace:[bad]}));assert.ok(frame);assert.equal(frame.current.state,base.state);assert.equal('trace' in frame.current,false);}
 {const frame=cleanStreamFrame(snapshot(1,{...base,trace:'text'}));assert.ok(frame);assert.equal('trace' in frame.current,false);}
 const stripped=cleanStreamFrame(snapshot(1,{...base,trace:[{...step(1),args:{k:'SECRET'},text:'SECRET'}]})).current;
 assert.equal(JSON.stringify(stripped).includes('SECRET'),false);
 assert.equal('trace' in cleanStreamFrame(snapshot(1,{...base,trace:[]})).current,false);
});

test('a branch-only frame advances branchTick without reading the message catalog, while other frames behave as before',async()=>{
 let source,reads=0;
 const client=createChatClient({eventSource:()=>source={close(){},addEventListener(name,fn){this[name]=fn;}},pollMs:60000,
  fetch:async url=>{if(url==='/api/session')return Response.json({authenticated:true,instanceId:'fake'});reads++;return Response.json({messages:[],cursor:'c',hasMore:false});}});
 try{
  await client.start();source.main({data:JSON.stringify(snapshot())});
  await wait(()=>reads>=1);const baseline=reads,tick=client.getSnapshot().branchTick;
  source.main({data:JSON.stringify({event:'catalog.changed',runtime_epoch:'synthetic-epoch',seq:1,branch:true})});
  assert.equal(client.getSnapshot().branchTick,tick+1);assert.equal(client.getSnapshot().stream.seq,1);
  await new Promise(resolve=>setTimeout(resolve,40));assert.equal(reads,baseline);
  source.main({data:JSON.stringify({event:'catalog.changed',runtime_epoch:'synthetic-epoch',seq:2})});
  await wait(()=>reads>baseline);assert.equal(client.getSnapshot().branchTick,tick+1);
 }finally{client.stop();}
});

const emoji=count=>'😀'.repeat(count);
test('a trace with an over-long astral tool name only loses its trace: the frame, run state and activity survive',()=>{
 const step=name=>({name,state:'running',started_at:'2026-01-01T00:00:00Z'});
 // 40 emoji = 80 UTF-16 units but only 40 code points: legal for the server, so it must also pass here.
 const legal=cleanStreamFrame(snapshot(2,{...base,trace:[step(emoji(40))]}));
 assert.equal(legal.current.trace[0].name,emoji(40));
 // 65 code points exceeds the server limit: only the trace is dropped, never the frame.
 for(const frame of [snapshot(2,{...base,trace:[step(emoji(65))]}),event(2,'run.state',{trace:[step(emoji(65))]})]){
  const clean=cleanStreamFrame(frame);
  assert.ok(clean,'frame must stay valid');assert.equal('trace' in (clean.current??clean),false);
  assert.equal((clean.current??clean).state,'processing');assert.equal((clean.current??clean).request_id,'synthetic-request');
 }
 // The reducer keeps the stream alive instead of resetting it.
 let s=reduceStream(emptyStream(),snapshot());
 s=reduceStream(s,event(1,'run.state',{trace:[step(emoji(65))]}));
 assert.equal(s.epoch,'synthetic-epoch');assert.equal(s.seq,1);assert.equal('trace' in s.current,false);
 // One bad step drops the whole decorative trace, not the frame.
 const mixed=cleanStreamFrame(snapshot(2,{...base,trace:[step('ok'),step(emoji(65))]}));
 assert.ok(mixed);assert.equal('trace' in mixed.current,false);
});

test('tool name limits count code points like the server and still refuse control and Bidi characters everywhere',()=>{
 const activity=name=>({category:'activity',visibility:'current_user',event_id:'e1',order:1,revision:1,execution_id:'synthetic-request',display_text:'正在调用工具',action:'tool',created_at:'2026-01-01T00:00:00Z',tool:{name,state:'running'}});
 const withActivity=name=>cleanStreamFrame(snapshot(1,{...base,activity:activity(name)}));
 assert.ok(withActivity(emoji(64)));assert.equal(withActivity(emoji(64)).current.activity.tool.name,emoji(64));
 assert.equal(withActivity(emoji(65)),null);
 assert.ok(withActivity('a'.repeat(64)));assert.equal(withActivity('a'.repeat(65)),null);
 const bads=['a\u0007b','a\u202eb','a\u2066b','a\u061cb','a\nb',''];
 for(const bad of bads)assert.equal(withActivity(bad),null,JSON.stringify(bad));
 const traceOf=name=>cleanStreamFrame(snapshot(1,{...base,trace:[{name,state:'running',started_at:'2026-01-01T00:00:00Z'}]})).current;
 for(const bad of bads)assert.equal('trace' in traceOf(bad),false,JSON.stringify(bad));
 assert.equal(traceOf(emoji(64)).trace[0].name,emoji(64));assert.equal('trace' in traceOf(emoji(65)),false);
});
