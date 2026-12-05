import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createObserverServer} from '../lib/server.mjs';

const token='synthetic-observer-topology-00000000';
const endpoint='/api/router-topology';
const headers={authorization:'Bearer '+token};

test('Router topology reflects live branch instances and falls back to projected branch-instances.json when broker is offline',async()=>{
  const root=mkdtempSync(join('/tmp','obs-topo-'));
  const state=join(root,'.bernard/agent');
  mkdirSync(state,{recursive:true});
  const writer=new DatabaseSync(join(state,'tasks.sqlite'));
  writer.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE tasks(id TEXT PRIMARY KEY,title TEXT,cwd TEXT,status TEXT,revision INTEGER,created INTEGER,updated INTEGER,session_file TEXT);
    CREATE TABLE task_executors(task_id TEXT,executor TEXT);`);
  let health={ready:true,branch_instances:[],upstream_enabled:false};
  const requests=[];
  const broker=createServer(client=>{
    client.setEncoding('utf8');
    let text='';
    client.on('data',chunk=>{
      text+=chunk;
      if(!text.includes('\n'))return;
      requests.push(JSON.parse(text));
      client.end(JSON.stringify({ok:true,data:health})+'\n');
    });
    client.on('error',()=>{});
  });
  let observer;
  try{
    await new Promise((resolve,reject)=>{broker.once('error',reject);broker.listen(join(state,'broker.sock'),resolve);});
    observer=createObserverServer({root,token});
    await new Promise((resolve,reject)=>{observer.server.once('error',reject);observer.server.listen(0,'127.0.0.1',resolve);});
    const url=`http://127.0.0.1:${observer.server.address().port}`+endpoint;
    const read=async()=>{
      const response=await fetch(url,{headers});
      assert.equal(response.status,200);
      return response.json();
    };
    assert.equal((await fetch(url)).status,401);
    assert.equal((await fetch(url,{headers,method:'POST'})).status,405);
    assert.deepEqual(requests,[]);

    assert.deepEqual(await read(),{revision:null,nodes:[],routing:'disabled',upstream_enabled:false});

    const delivery={id:'delivery',executor_id:'bernard:delivery',responsibility:'统筹交付与验收'};
    const research={id:'research',executor_id:'bernard:research',responsibility:'核对研究证据'};
    writeFileSync(join(state,'branch-instances.json'),JSON.stringify({
      instances:[
        {id:'delivery',responsibility:delivery.responsibility,enabled:true,transport:{type:'unix_socket',socket:'/tmp/d.sock'}},
        {id:'disabled_one',responsibility:'已停用',enabled:false,transport:{type:'unix_socket',socket:'/tmp/x.sock'}},
      ],
    }));
    health={ready:true,branch_instances:[delivery,research],upstream_enabled:true};
    assert.deepEqual(await read(),{revision:1,nodes:[delivery,research],routing:'enabled',upstream_enabled:true});

    await new Promise(resolve=>broker.close(resolve));
    assert.deepEqual(await read(),{revision:1,nodes:[delivery],routing:'unavailable',upstream_enabled:null});
    assert.deepEqual(requests,Array.from({length:2},()=>({op:'health'})));
  }finally{
    if(broker.listening)await new Promise(resolve=>broker.close(resolve));
    await observer?.close();
    writer.close();
    rmSync(root,{recursive:true,force:true});
  }
});
