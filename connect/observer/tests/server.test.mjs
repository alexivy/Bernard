import test from 'node:test';
import assert from 'node:assert/strict';
import {request} from 'node:http';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {createObserverServer,LIMITS} from '../lib/server.mjs';
import {createDemoSources} from '../lib/demo.mjs';

const token='synthetic-observer-test-token-00000000';
async function fixture(overrides={}){
  const sources=createDemoSources(),observer=createObserverServer({token,demo:true,...sources,...overrides});
  await new Promise((resolve,reject)=>{observer.server.once('error',reject);observer.server.listen(0,'127.0.0.1',resolve);});
  const url=`http://127.0.0.1:${observer.server.address().port}`;
  const get=(path,options={})=>fetch(url+path,{...options,headers:{authorization:'Bearer '+token,...options.headers}});
  return {observer,url,get};
}
test('local APIs require a separate token; mutations and foreign origins are rejected',async()=>{
  const f=await fixture();try{
    assert.equal((await fetch(f.url+'/api/tasks')).status,401);
    assert.equal((await f.get('/api/status',{headers:{origin:'https://foreign.invalid'}})).status,403);
    assert.equal((await f.get('/api/tasks',{method:'POST',body:'{}'})).status,405);
    const hostStatus=await new Promise((resolve,reject)=>{const req=request(f.url+'/api/status',{headers:{host:'foreign.invalid',authorization:'Bearer '+token}},res=>{res.resume();resolve(res.statusCode);});req.on('error',reject);req.end();});
    assert.equal(hostStatus,403);
    const response=await f.get('/api/status');assert.equal(response.status,200);
    const status=await response.json();assert.equal(status.mode,'read-only');assert.equal(status.demo,true);assert(!JSON.stringify(status).includes(token));
  }finally{await f.observer.close();}
});
test('large synthetic histories stay bounded across list, page and lazy detail requests',async()=>{
  const f=await fixture();try{
    const first=await (await f.get('/api/tasks')).json();assert.equal(first.tasks.length,20);assert(first.next_cursor);
    const second=await (await f.get('/api/tasks?cursor='+first.next_cursor)).json();assert.equal(second.tasks.length,20);assert.notEqual(second.tasks[0].id,first.tasks[0].id);
    assert(!JSON.stringify(first).includes('session_file'));
    const page=await (await f.get('/api/tasks/demo-001/events')).json();assert.equal(page.items.length,30);assert(page.next_cursor);
    assert(page.items.every(item=>item.preview.length<=600&&!Object.hasOwn(item,'text')));
    const response=await f.get('/api/tasks/demo-001/detail?ref=2'),detail=await response.json();
    assert.equal(detail.text.length,16000);assert.equal(detail.truncated,true);
    assert.equal((await f.get('/api/tasks?limit=999')).status,400);
    assert.equal((await f.get('/api/tasks/demo-001/events?limit=31')).status,400);
    assert.equal((await f.get('/api/tasks/missing/events')).status,404);
  }finally{await f.observer.close();}
});
test('server projects event summaries and never emits hidden raw adapter fields',async()=>{
  const sources=createDemoSources();
  const readers={readPage:async()=>({items:[{id:'one',ref:'one',kind:'tool',title:'Read',preview:'x'.repeat(2000),rawSecret:'must-not-emit',text:'must-not-emit'}],next_cursor:null,source:'native-history',raw:'must-not-emit'}),
    readDetail:async()=>({id:'one',text:'y'.repeat(25000)}),close(){}};
  const f=await fixture({catalog:sources.catalog,readers});try{
    const page=await (await f.get('/api/tasks/demo-001/events')).json();assert.equal(page.items[0].preview.length,600);assert(!JSON.stringify(page).includes('must-not-emit'));
    const detail=await (await f.get('/api/tasks/demo-001/detail?ref=one')).json();assert.equal(detail.text.length,LIMITS.detailChars);assert.equal(detail.truncated,true);
  }finally{await f.observer.close();}
});
test('concurrent native requests do not create an unbounded work queue',async()=>{
  let release;const waiting=new Promise(resolve=>release=resolve);
  let began;const started=new Promise(resolve=>began=resolve);
  const f=await fixture({readers:{async readPage(){began();await waiting;return {items:[],next_cursor:null,source:'native-history'};},close(){}}});
  try{
    const first=f.get('/api/tasks/demo-001/events');
    await started;
    const other=await f.get('/api/tasks/demo-002/events');assert.equal(other.status,503);assert.equal((await other.json()).error.code,'OBSERVER_BUSY');
    release();assert.equal((await first).status,200);
  }finally{release();await f.observer.close();}
});
test('static UI is same-origin with a restrictive CSP and arbitrary files are unavailable',async()=>{
  const f=await fixture();try{
    const response=await fetch(f.url+'/');assert.equal(response.status,200);assert(response.headers.get('content-security-policy').includes("script-src 'self'"));
    assert.equal(response.headers.get('cache-control'),'no-store');
    for(const asset of ['/theme.js','/theme.css']){const theme=await fetch(f.url+asset);assert.equal(theme.status,200);assert.equal(theme.headers.get('cache-control'),'no-store');assert((await theme.text()).length>0);}
    assert.equal((await fetch(f.url+'/package.json')).status,404);
    assert.equal((await fetch(f.url+'/%2e%2e/package.json')).status,404);
  }finally{await f.observer.close();}
});

test('real catalog and Pi reader serve task-bound history over HTTP without changing the source',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'observer-http-'))),state=join(root,'.bernard/agent');mkdirSync(state,{recursive:true});
  const session=join(state,'synthetic.jsonl');
  const entries=[{type:'session',version:3,id:'synthetic-session'},
    {type:'message',id:'user-1',parentId:null,message:{role:'user',content:'synthetic original request'}},
    {type:'message',id:'assistant-1',parentId:'user-1',message:{role:'assistant',content:[{type:'toolCall',id:'call-1',name:'read',arguments:{path:'synthetic.txt'}}]}},
    {type:'message',id:'result-1',parentId:'assistant-1',message:{role:'toolResult',toolCallId:'call-1',toolName:'read',content:[{type:'text',text:'synthetic file result'}],isError:false}}];
  writeFileSync(session,entries.map(e=>JSON.stringify(e)+'\n').join(''));
  const writer=new DatabaseSync(join(state,'tasks.sqlite'));
  writer.exec('PRAGMA journal_mode=WAL; CREATE TABLE tasks(id TEXT PRIMARY KEY,title TEXT,cwd TEXT,status TEXT,revision INTEGER,created INTEGER,updated INTEGER,session_file TEXT); CREATE TABLE task_executors(task_id TEXT,executor TEXT)');
  writer.prepare('INSERT INTO tasks VALUES(?,?,?,?,?,?,?,?)').run('synthetic-task','synthetic task',root,'running',1,1,1,session);
  writer.prepare('INSERT INTO task_executors VALUES(?,?)').run('synthetic-task','pi-subagents-sdk');
  const before=readFileSync(session),schema=writer.prepare('SELECT name FROM sqlite_master ORDER BY name').all();
  const observer=createObserverServer({root,token});
  try{
    await new Promise(resolve=>observer.server.listen(0,'127.0.0.1',resolve));
    const base=`http://127.0.0.1:${observer.server.address().port}`,headers={authorization:'Bearer '+token};
    const tasks=await (await fetch(base+'/api/tasks',{headers})).json();assert.equal(tasks.tasks.length,1);
    const page=await (await fetch(base+'/api/tasks/synthetic-task/events?limit=1',{headers})).json();assert.equal(page.order,'asc');assert.equal(page.items[0].kind,'user');
    const next=await (await fetch(base+'/api/tasks/synthetic-task/events?limit=1&cursor='+encodeURIComponent(page.next_cursor),{headers})).json();assert.equal(next.items[0].kind,'tool');assert.equal(next.next_cursor,null);
    const detail=await (await fetch(base+'/api/tasks/synthetic-task/detail?ref='+encodeURIComponent(next.items[0].ref),{headers})).json();
    assert(detail.text.includes('synthetic file result'));assert(detail.text.includes('synthetic.txt'));
    writer.prepare('UPDATE tasks SET status=? WHERE id=?').run('completed','synthetic-task');
    const current=await (await fetch(base+'/api/tasks/synthetic-task',{headers})).json();assert.equal(current.status,'completed');
    assert.deepEqual(readFileSync(session),before);assert.deepEqual(writer.prepare('SELECT name FROM sqlite_master ORDER BY name').all(),schema);
  }finally{await observer.close();writer.close();}
});
