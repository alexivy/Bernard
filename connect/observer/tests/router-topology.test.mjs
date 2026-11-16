import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createObserverServer} from '../lib/server.mjs';

const token='synthetic-observer-topology-00000000';
const endpoint='/api/router-topology';
const headers={authorization:'Bearer '+token};

test('Router topology reflects the latest saved hierarchy and only reads broker health',async()=>{
  const root=mkdtempSync(join(tmpdir(),'observer-topology-'));
  const state=join(root,'.bernard/agent');
  mkdirSync(state,{recursive:true});
  const writer=new DatabaseSync(join(state,'tasks.sqlite'));
  writer.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE tasks(id TEXT PRIMARY KEY,title TEXT,cwd TEXT,status TEXT,revision INTEGER,created INTEGER,updated INTEGER,session_file TEXT);
    CREATE TABLE task_executors(task_id TEXT,executor TEXT);`);
  let health={ready:true,dynamic_routing:true,ihub_root_manager:false};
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

    health={ready:true};
    assert.deepEqual(await read(),{revision:null,nodes:[],routing:'disabled',manager:null});
    assert.equal(writer.prepare("SELECT name FROM sqlite_master WHERE name='ihub_topology_versions'").get(),undefined);
    writer.exec('CREATE TABLE ihub_topology_versions(revision INTEGER PRIMARY KEY,nodes TEXT NOT NULL)');
    health={ready:true,dynamic_routing:true,ihub_root_manager:false};
    assert.deepEqual(await read(),{revision:0,nodes:[],routing:'enabled',manager:false});

    const responsibility='协调交付。\n'+ '核对接口与验收证据。'.repeat(85);
    const child={id:'interface',parent_id:'delivery',responsibility};
    const hub={id:'delivery',responsibility:'统筹交付与验收'};
    const insert=writer.prepare('INSERT INTO ihub_topology_versions VALUES (?,?)');
    insert.run(1,JSON.stringify([{id:'retired',responsibility:'旧职责',prompt:'SYNTHETIC_PRIVATE_PROMPT'}]));
    insert.run(2,JSON.stringify([{...hub,prompt:'SYNTHETIC_PRIVATE_PROMPT'},{...child,prompt:'SYNTHETIC_PRIVATE_PROMPT'}]));
    const stored=writer.prepare('SELECT * FROM ihub_topology_versions ORDER BY revision').all();
    health={ready:true,dynamic_routing:true,ihub_root_manager:true};
    assert.deepEqual(await read(),{revision:2,nodes:[hub,child],routing:'enabled',manager:true});
    health={ready:true};
    assert.deepEqual(await read(),{revision:2,nodes:[hub,child],routing:'disabled',manager:null});
    await new Promise(resolve=>broker.close(resolve));
    assert.deepEqual(await read(),{revision:2,nodes:[hub,child],routing:'unavailable',manager:null});
    assert.deepEqual(writer.prepare('SELECT * FROM ihub_topology_versions ORDER BY revision').all(),stored);
    assert.deepEqual(requests,Array.from({length:4},()=>({op:'health'})));
  }finally{
    if(broker.listening)await new Promise(resolve=>broker.close(resolve));
    await observer?.close();
    writer.close();
    rmSync(root,{recursive:true,force:true});
  }
});
