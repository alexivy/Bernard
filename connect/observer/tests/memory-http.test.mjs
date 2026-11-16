import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,mkdirSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createObserverServer} from '../lib/server.mjs';

const token='synthetic-memory-http-token-0000000';
function setup(root){
  mkdirSync(join(root,'Bernard'),{recursive:true});
  const writer=new DatabaseSync(join(root,'Bernard/memory.sqlite'));
  writer.exec('PRAGMA journal_mode=WAL; CREATE TABLE memories(id TEXT PRIMARY KEY,revision INTEGER,data TEXT); CREATE TABLE memory_topics(name TEXT PRIMARY KEY,introduction TEXT)');
  const put=(id,topics,body='synthetic body',kind='knowledge',revision=1)=>writer.prepare('INSERT OR REPLACE INTO memories VALUES(?,?,?)').run(id,revision,JSON.stringify({id,topics,kind,revision,body,title:'Synthetic '+id,introduction:'Synthetic introduction',updated:100,source_ids:['synthetic-private-source']}));
  put('a',['system#bernard','work#implementation']);put('b',['system#bernard','work#design-review'],'synthetic notebook','notebook');
  put('c',['system#other','work#design-review']);put('topics',['system#other']);
  const long='😀合成正文\n'.repeat(4500);put('long',['work#testing'],long);
  writer.prepare('INSERT INTO memory_topics VALUES(?,?)').run('system#bernard','Synthetic topic definition');
  return {writer,put,long};
}
async function fixture(root){
  const app=createObserverServer({root,token,catalog:{root,listTasks(){return {tasks:[],next_cursor:null};},close(){}},readers:{close(){}}});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const base=`http://127.0.0.1:${app.server.address().port}`;
  return {...app,get:(path,options={})=>fetch(base+path,{...options,headers:{authorization:'Bearer '+token,...options.headers}}),base};
}
test('memory HTTP supports exact Boolean recall, topic metadata, current documents and read-only auth',async()=>{
  const root=mkdtempSync(join(tmpdir(),'observer-memory-http-')),source=setup(root),f=await fixture(root);
  try{
    assert.equal((await fetch(f.base+'/api/memory')).status,401);
    assert.equal((await f.get('/api/memory/documents/a',{method:'POST',body:'{}'})).status,405);
    const expression='system#bernard & (work#implementation | work#design-review) & !work#testing';
    const page=await (await f.get('/api/memory?'+new URLSearchParams({topics:expression,limit:'20'}))).json();
    assert.deepEqual(page.documents.map(doc=>doc.id).sort(),['a','b']);assert(page.documents.every(doc=>!('body' in doc)&&!('source_ids' in doc)));
    const filtered=await (await f.get('/api/memory?kind=notebook&topics=system%23bernard')).json();assert.deepEqual(filtered.documents.map(doc=>doc.id),['b']);
    const topics=await (await f.get('/api/memory/topics?limit=20')).json();assert(topics.topics.some(t=>t.name==='system#bernard'&&t.introduction==='Synthetic topic definition'));
    assert(topics.topics.some(t=>t.name==='work#implementation'&&t.introduction===null));
    // A legitimate memory ID named topics must not collide with the topic-list endpoint.
    const named=await (await f.get('/api/memory/documents/topics?limit=16000')).json();assert.equal(named.id,'topics');
    const bad=await f.get('/api/memory?'+new URLSearchParams({topics:'system#bernard & ('}));assert.equal(bad.status,400);
    assert.equal((await f.get('/api/memory?limit=21')).status,400);
  }finally{await f.close();source.writer.close();}
});
test('memory body HTTP paginates all Unicode content without accumulation and notices revision changes',async()=>{
  const root=mkdtempSync(join(tmpdir(),'observer-memory-body-')),source=setup(root),f=await fixture(root);
  try{
    let cursor=null,parts=[],first;
    do{
      const query=new URLSearchParams({limit:'16000'});if(cursor)query.set('cursor',cursor);
      const response=await f.get('/api/memory/documents/long?'+query);assert.equal(response.status,200);
      const page=await response.json();assert(page.body.length<=16000);assert(!/^[\uDC00-\uDFFF]/.test(page.body));assert(!/[\uD800-\uDBFF]$/.test(page.body));
      first ||= page;parts.push(page.body);cursor=page.next_cursor;
    }while(cursor);
    assert(parts.length>1);assert.equal(parts.join(''),source.long);
    source.put('long',['work#testing'],'changed current body','knowledge',2);
    const response=await f.get('/api/memory/documents/long?'+new URLSearchParams({cursor:first.next_cursor,limit:'16000'}));assert.equal(response.status,409);
    assert.equal((await f.get('/api/memory/documents/long?limit=16001')).status,400);
  }finally{await f.close();source.writer.close();}
});
test('missing memory does not create files or break branch APIs and can appear later',async()=>{
  const root=mkdtempSync(join(tmpdir(),'observer-memory-missing-')),f=await fixture(root);let source;
  try{
    const memory=await (await f.get('/api/memory')).json();assert.equal(memory.available,false);assert.deepEqual(memory.documents,[]);assert(!existsSync(join(root,'Bernard')));
    assert.equal((await f.get('/api/tasks')).status,200);
    source=setup(root);
    const current=await (await f.get('/api/memory')).json();assert.equal(current.available,true);assert.equal(current.documents.length,5);
    assert.deepEqual(source.writer.prepare('SELECT name FROM sqlite_master WHERE type=\'table\' ORDER BY name').all().map(row=>row.name),['memories','memory_topics']);
  }finally{await f.close();source?.writer.close();}
});
