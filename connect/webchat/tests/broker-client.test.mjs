import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:net';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,mkdirSync,writeFileSync,chmodSync,rmSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createBrokerClient} from '../lib/broker-client.mjs';
import {createConfigLoader} from '../lib/config.mjs';

const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(check){const deadline=Date.now()+4000;while(!check()){if(Date.now()>deadline)throw Error('synthetic broker deadline');await delay(10);}}
async function fixture(t,{onSubmit,onCancel,onDocuments,onBranch,handshake,clientTimeout=1000,loadDelayCall=0}={}){
  const root=realpathSync(mkdtempSync('/private/tmp/webchat-broker-'));
  mkdirSync(join(root,'.bernard/agent'),{recursive:true});mkdirSync(join(root,'.bernard/config'));
  const database=new DatabaseSync(join(root,'.bernard/agent/tasks.sqlite'));
  database.exec('CREATE TABLE accepted(request_id TEXT PRIMARY KEY,text TEXT NOT NULL)');
  let token='synthetic-broker-ingress-token-000000',server,connections=0;
  const sockets=new Set(),frames=[];
  const config={version:1,root,project:'bernard',channel:'webchat:bernard',instance_name:'Hybrid Super Agent',broker_socket:join(root,'.bernard/agent/broker.sock')};
  const writeConfig=()=>{const file=join(root,'.bernard/config/webchat.json');writeFileSync(file,JSON.stringify({...config,ingress_token:token}));chmodSync(file,0o600);};
  writeConfig();const loader=createConfigLoader(root);
  const accepted=(socket,frame)=>{
    const existing=database.prepare('SELECT text FROM accepted WHERE request_id=?').get(frame.params.request_id);
    if(existing&&existing.text!==frame.params.text){socket.write(JSON.stringify({kind:'response',id:frame.id,ok:false,error:'main_request_payload_changed'})+'\n');return;}
    database.prepare('INSERT OR IGNORE INTO accepted VALUES(?,?)').run(frame.params.request_id,frame.params.text);
    socket.write(JSON.stringify({kind:'response',id:frame.id,ok:true,data:{request_id:frame.params.request_id}})+'\n');
  };
  const start=async()=>{
    server=createServer(socket=>{
      connections++;sockets.add(socket);socket.once('close',()=>sockets.delete(socket));socket.on('error',()=>{});
      const lines=createInterface({input:socket});let authenticated=false;
      lines.on('line',line=>{
        const frame=JSON.parse(line);frames.push(frame);
        if(!authenticated){
          if(frame.op!=='conversation'||frame.version!==1||frame.project!==config.project||frame.channel!==config.channel||frame.token!==token){socket.destroy();return;}
          authenticated=true;if(handshake)handshake(socket,frame);else socket.write('{"kind":"ready","version":1}\n');return;
        }
        if(frame.method==='submit'){if(onSubmit)onSubmit(socket,frame,{database,accepted});else accepted(socket,frame);}
        if(frame.method==='documents')onDocuments?.(socket,frame);
        if(frame.method==='cancel')onCancel?.(socket,frame);
        if(frame.method==='branch_activity')onBranch?.(socket,frame);
      });
    });
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(config.broker_socket,resolve);});
  };
  const stop=async()=>{if(!server?.listening)return;for(const socket of sockets)socket.destroy();await new Promise(resolve=>server.close(resolve));};
  await start();
  let loads=0;
  const loadConfig=()=>{if(++loads===loadDelayCall){const until=Date.now()+clientTimeout+20;while(Date.now()<until){}}return loader.load();};
  const client=createBrokerClient({loadConfig,timeout:clientTimeout,retryMs:15,maxRetryMs:50});
  t.after(async()=>{await client.close();await stop();database.close();rmSync(root,{recursive:true,force:true});});
  return {client,database,frames,sockets,loader,start,stop,get connections(){return connections;},rotate(next){token=next;writeConfig();},get listening(){return server?.listening;}};
}

test('one upstream serves concurrent submissions and correlates out-of-order responses without exposing the capability',async t=>{
  const f=await fixture(t,{onSubmit(socket,frame,{accepted}){setTimeout(()=>accepted(socket,frame),frame.params.text==='first'?30:5);}});
  const ids=[randomUUID(),randomUUID(),randomUUID()];
  const receipts=await Promise.all(ids.map((id,index)=>f.client.submit(id,index===0?'first':'other')));
  assert.deepEqual(receipts.map(receipt=>receipt.request_id),ids);assert.equal(f.connections,1);
  assert.equal(f.database.prepare('SELECT count(*) AS count FROM accepted').get().count,3);
  assert.equal(new Set(f.frames.filter(frame=>frame.method==='submit').map(frame=>frame.id)).size,3);
  assert.deepEqual(f.client.status(),{status:'connected',connected:true});
  assert(!JSON.stringify(f.client.status()).includes('synthetic-broker-ingress'));
});

test('document commands and exact reading selections cross the broker boundary unchanged',async t=>{
 const seen=[];const f=await fixture(t,{onSubmit(socket,frame,{accepted}){seen.push(frame);accepted(socket,frame);},onDocuments(socket,frame){seen.push(frame);socket.write(JSON.stringify({kind:'response',id:frame.id,ok:true,data:{documents:[],nextCursor:null}})+'\n');}});
 const selection={kind:'document',documentId:randomUUID(),revision:3,viewMode:'reading'};
 await f.client.submit(randomUUID(),'saved exact',undefined,undefined,undefined,{readingSelection:selection});
 assert.deepEqual(seen[0].params.readingSelection,selection);
 assert.deepEqual(await f.client.documents({op:'catalog',q:'alpha',limit:10,cursor:null}),{documents:[],nextCursor:null});
 assert.deepEqual(seen[1].params.input,{op:'catalog',q:'alpha',limit:10,cursor:null});
});

test('a lost receipt reconciles once and changed content for the same UUID conflicts like MainIngress',async t=>{
  let drop=true;
  const f=await fixture(t,{onSubmit(socket,frame,{database,accepted}){
    if(drop){drop=false;database.prepare('INSERT OR IGNORE INTO accepted VALUES(?,?)').run(frame.params.request_id,frame.params.text);socket.destroy();}
    else accepted(socket,frame);
  }});
  const id=randomUUID();await assert.rejects(f.client.submit(id,'original user text'),{code:'WEBCHAT_SUBMIT_UNCONFIRMED'});
  await until(()=>f.client.status().connected);
  await assert.rejects(f.client.submit(id,'changed duplicate text'),{code:'WEBCHAT_REQUEST_CONFLICT',status:409});
  assert.equal((await f.client.submit(id,'original user text')).request_id,id);
  assert.equal(f.database.prepare('SELECT count(*) AS count FROM accepted').get().count,1);
  assert.equal(f.database.prepare('SELECT text FROM accepted WHERE request_id=?').get(id).text,'original user text');
  assert.equal(f.frames.filter(frame=>frame.method==='submit').length,3);
});

test('ready wait and submit response share one absolute deadline',async t=>{
  const f=await fixture(t,{clientTimeout:120,handshake(socket){setTimeout(()=>socket.write('{"kind":"ready","version":1}\n'),75);},onSubmit(){}});
  const started=Date.now();await assert.rejects(f.client.submit(randomUUID(),'no response'),{code:'WEBCHAT_SUBMIT_UNCONFIRMED'});
  const elapsed=Date.now()-started;assert(elapsed>=95&&elapsed<175,`submit elapsed ${elapsed}ms`);
});

test('ready wait consumes cancel budget and unconfirmed cancel keeps the shared connection usable',async t=>{
  const f=await fixture(t,{clientTimeout:120,handshake(socket){setTimeout(()=>socket.write('{"kind":"ready","version":1}\n'),75);}});
  const started=Date.now();await assert.rejects(f.client.cancel(randomUUID()),{code:'WEBCHAT_CANCEL_UNCONFIRMED'});
  const elapsed=Date.now()-started;assert(elapsed>=95&&elapsed<175,`cancel elapsed ${elapsed}ms`);
  assert.equal(f.connections,1);assert.equal((await f.client.submit(randomUUID(),'after cancel')).request_id.length,36);assert.equal(f.connections,1);
});

test('an exhausted public deadline sends neither submit nor cancel bytes',async t=>{
  const submit=await fixture(t,{clientTimeout:30,loadDelayCall:2});await until(()=>submit.client.status().connected);
  await assert.rejects(submit.client.submit(randomUUID(),'expired'),{code:'WEBCHAT_SUBMIT_UNCONFIRMED'});
  assert.equal(submit.frames.filter(frame=>frame.method==='submit').length,0);
  const cancel=await fixture(t,{clientTimeout:30,loadDelayCall:2});await until(()=>cancel.client.status().connected);
  await assert.rejects(cancel.client.cancel(randomUUID()),{code:'WEBCHAT_CANCEL_UNCONFIRMED'});
  assert.equal(cancel.frames.filter(frame=>frame.method==='cancel').length,0);
});

test('broker restart reloads the rotated private token and preserves the existing request identity',async t=>{
  const f=await fixture(t),id=randomUUID(),text='same request across restart';await f.client.submit(id,text);
  const connections=f.connections;f.rotate('synthetic-live-rotated-ingress-token-000000');
  await f.client.submit(id,text);assert(f.connections>connections);
  assert.equal(f.frames.filter(frame=>frame.op==='conversation').at(-1).token,'synthetic-live-rotated-ingress-token-000000');
  await f.stop();f.rotate('synthetic-restarted-broker-token-0000000');await f.start();
  await until(()=>f.client.status().connected&&f.frames.filter(frame=>frame.op==='conversation').length>=3);
  assert.equal((await f.client.submit(id,text)).request_id,id);
  assert.equal(f.frames.filter(frame=>frame.op==='conversation').at(-1).token,'synthetic-restarted-broker-token-0000000');
  assert.equal(f.database.prepare('SELECT count(*) AS count FROM accepted').get().count,1);
});

test('a mismatched broker receipt is rejected and closing the client rejects pending work without stopping the broker',async t=>{
  let waiting=false;
  const f=await fixture(t,{onSubmit(socket,frame){
    if(frame.params.text==='pending'){waiting=true;return;}
    socket.write(JSON.stringify({kind:'response',id:frame.id,ok:true,data:{request_id:randomUUID()}})+'\n');
  }});
  await assert.rejects(f.client.submit(randomUUID(),'mismatch'),{code:'WEBCHAT_SUBMIT_REJECTED'});
  const pending=f.client.submit(randomUUID(),'pending');const rejected=assert.rejects(pending,{code:'WEBCHAT_CLOSED'});
  await until(()=>waiting);await f.client.close();await rejected;await until(()=>f.sockets.size===0);
  const connections=f.connections;await delay(80);assert.equal(f.connections,connections);assert.equal(f.listening,true);
  await assert.rejects(f.client.submit(randomUUID(),'after close'),{code:'WEBCHAT_CLOSED'});
});

test('malformed handshakes are never treated as ready and can recover on a clean connection',async t=>{
  const invalid=['{bad-json','null','{"kind":"response","version":1}'];
  const f=await fixture(t,{handshake(socket){socket.write((invalid.shift()??'{"kind":"ready","version":1}')+'\n');}});
  await until(()=>f.client.status().connected);assert(f.connections>=4);
  const before=f.connections;[...f.sockets][0].write('null\n');
  await until(()=>f.connections>before&&f.client.status().connected);
  assert.equal((await f.client.submit(randomUUID(),'valid retry')).request_id.length,36);
});

const TASK='00000000-0000-4000-8000-000000000001',KEY=TASK+'.1.AAAAAAAAAAAAAAAAAAAAAA',EPOCH='00000000-0000-4000-8000-0000000000ee';
const goodRow=(extra={})=>({key:KEY,title:'Visible',display_state:'running',status:'running',started_at:'2026-01-01T00:00:00.000Z',ended_at:null,
  runtime:{executor:'codex-cli',model:'m',reasoning:'high',reasoning_semantics:'frozen_configured'},latest:{activity:null,human_text:null},domain_phase:null,...extra});
const snapshotOf=(rows,extra={})=>({epoch:EPOCH,version:4,count:1,counts:{running:1,attention:0,queued:0},rows,...extra});
const ready=async f=>{await until(()=>f.client.status().connected);};
const reply=(socket,frame,data,ok=true)=>socket.write(JSON.stringify({kind:'response',id:frame.id,ok,data})+'\n');

test('branch snapshots are re-projected field by field: unknown and internal fields never reach the browser',async t=>{
  const f=await fixture(t,{onBranch(socket,frame){reply(socket,frame,snapshotOf([goodRow({path_refs:['/secret'],work_id:'W',requester_domain:'d',delegation_chain:[],cwd:'/private'})],{path_refs:['/secret'],internal:true}));}});
  await ready(f);
  const out=await f.client.branchActivity({scope:'a'.repeat(64),open:true,watch:[]});
  const text=JSON.stringify(out);
  for(const leaked of ['path_refs','work_id','requester_domain','delegation_chain','/private','internal'])assert.equal(text.includes(leaked),false,leaked);
  assert.deepEqual(Object.keys(out).sort(),['count','counts','epoch','rows','version']);
  assert.deepEqual(Object.keys(out.rows[0]).sort(),['display_state','domain_phase','ended_at','key','latest','runtime','started_at','status','title']);
  assert.equal(out.rows[0].domain_phase,null);
});

test('malformed branch snapshots are rejected as unavailable',async t=>{
  const cases=[snapshotOf([goodRow({display_state:'exploding'})]),snapshotOf([goodRow({domain_phase:'secret'})]),snapshotOf([goodRow({started_at:'nope'})]),
    snapshotOf([goodRow({key:'bad'})]),snapshotOf([goodRow()],{counts:{running:-1,attention:0,queued:0}}),snapshotOf([goodRow()],{version:'x'}),
    snapshotOf(Array.from({length:51},()=>goodRow())),{...snapshotOf([goodRow()]),epoch:'nope'}];
  let index=0;
  const f=await fixture(t,{onBranch(socket,frame){reply(socket,frame,cases[index++]);}});
  await ready(f);
  for(const bad of cases)await assert.rejects(f.client.branchActivity({scope:'a'.repeat(64),open:true,watch:[]}),{code:'WEBCHAT_BRANCH_ACTIVITY_UNAVAILABLE'});
});

test('a legacy-shaped snapshot without the new fields is refused, and detail requests carry detail and limit through',async t=>{
  const seen=[];
  const f=await fixture(t,{onBranch(socket,frame){seen.push(frame.params);
    if(frame.params.detail===undefined)reply(socket,frame,{epoch:EPOCH,count:0,rows:[]});
    else reply(socket,frame,{epoch:EPOCH,key:KEY,events:[{event_id:'e',order:1,display_text:'step',created_at:'2026-01-01T00:00:00.000Z',action:'running',task_id:'leak'}]});}});
  await ready(f);
  await assert.rejects(f.client.branchActivity({scope:'a'.repeat(64),open:true,watch:[]}),{code:'WEBCHAT_BRANCH_ACTIVITY_UNAVAILABLE'});
  const detail=await f.client.branchActivity({scope:'a'.repeat(64),open:true,watch:[],detail:KEY,limit:20});
  assert.deepEqual(seen.at(-1),{scope:'a'.repeat(64),open:true,watch:[],detail:KEY,limit:20});
  assert.deepEqual(detail.events,[{event_id:'e',order:1,display_text:'step',created_at:'2026-01-01T00:00:00.000Z',action:'running'}]);
  assert.equal(JSON.stringify(detail).includes('leak'),false);
});

test('catalog.changed with branch:true is forwarded by the bridge and a pre-branch cleaner still accepts the same frame',async t=>{
  const f=await fixture(t,{});
  const frames=[];const off=f.client.subscribe(frame=>frames.push(frame));
  void off;
  // The bridge-side cleaner is shared by the SSE server and the broker client.
  const {cleanStreamFrame,reduceStream,emptyStream}=await import('../frontend/stream.mjs');
  const common={runtime_epoch:'e',seq:1};
  assert.equal(cleanStreamFrame({...common,event:'catalog.changed',branch:true}).branch,true);
  // An older client only knows {event,runtime_epoch,seq}; it must treat the new frame as an ordinary sequenced frame.
  const legacyClean=frame=>({runtime_epoch:frame.runtime_epoch,seq:frame.seq,event:frame.event});
  let state=reduceStream(emptyStream(),{event:'stream.snapshot',runtime_epoch:'e',seq:0,current:null});
  state=reduceStream(state,legacyClean({...common,event:'catalog.changed',branch:true}));
  assert.equal(state.seq,1);assert.equal(state.epoch,'e');
});
