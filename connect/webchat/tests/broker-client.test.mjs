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
async function fixture(t,{onSubmit,handshake}={}){
  const root=realpathSync(mkdtempSync('/private/tmp/webchat-broker-'));
  mkdirSync(join(root,'.bernard/agent'),{recursive:true});mkdirSync(join(root,'.bernard/config'));
  const database=new DatabaseSync(join(root,'.bernard/agent/tasks.sqlite'));
  database.exec('CREATE TABLE accepted(request_id TEXT PRIMARY KEY,text TEXT NOT NULL)');
  let token='synthetic-broker-ingress-token-000000',server,connections=0;
  const sockets=new Set(),frames=[];
  const config={version:1,root,project:'bernard',channel:'webchat:bernard',broker_socket:join(root,'.bernard/agent/broker.sock')};
  const writeConfig=()=>{const file=join(root,'.bernard/config/webchat.json');writeFileSync(file,JSON.stringify({...config,ingress_token:token}));chmodSync(file,0o600);};
  writeConfig();const loader=createConfigLoader(root);
  const accepted=(socket,frame)=>{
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
      });
    });
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(config.broker_socket,resolve);});
  };
  const stop=async()=>{if(!server?.listening)return;for(const socket of sockets)socket.destroy();await new Promise(resolve=>server.close(resolve));};
  await start();
  const client=createBrokerClient({loadConfig:loader.load,timeout:1000,retryMs:15,maxRetryMs:50});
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

test('a lost receipt rejects as unconfirmed and retrying the same UUID after reconnect creates exactly one durable input',async t=>{
  let drop=true;
  const f=await fixture(t,{onSubmit(socket,frame,{database,accepted}){
    if(drop){drop=false;database.prepare('INSERT OR IGNORE INTO accepted VALUES(?,?)').run(frame.params.request_id,frame.params.text);socket.destroy();}
    else accepted(socket,frame);
  }});
  const id=randomUUID();await assert.rejects(f.client.submit(id,'original user text'),{code:'WEBCHAT_SUBMIT_UNCONFIRMED'});
  await until(()=>f.client.status().connected);
  assert.equal((await f.client.submit(id,'changed duplicate text')).request_id,id);
  assert.equal(f.database.prepare('SELECT count(*) AS count FROM accepted').get().count,1);
  assert.equal(f.database.prepare('SELECT text FROM accepted WHERE request_id=?').get(id).text,'original user text');
  assert.equal(f.frames.filter(frame=>frame.method==='submit').length,2);
});

test('broker restart reloads the rotated private token and preserves the existing request identity',async t=>{
  const f=await fixture(t),id=randomUUID();await f.client.submit(id,'before restart');
  const connections=f.connections;f.rotate('synthetic-live-rotated-ingress-token-000000');
  await f.client.submit(id,'duplicate during token rotation');assert(f.connections>connections);
  assert.equal(f.frames.filter(frame=>frame.op==='conversation').at(-1).token,'synthetic-live-rotated-ingress-token-000000');
  await f.stop();f.rotate('synthetic-restarted-broker-token-0000000');await f.start();
  await until(()=>f.client.status().connected&&f.frames.filter(frame=>frame.op==='conversation').length>=3);
  assert.equal((await f.client.submit(id,'duplicate after restart')).request_id,id);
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
