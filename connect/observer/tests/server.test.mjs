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
  const endpoint=observer.endpoint,listenUrl=`http://127.0.0.1:${observer.server.address().port}`,url=endpoint.advertisedOrigin;
  const get=(path,options={})=>fetch(listenUrl+path,{...options,headers:{authorization:'Bearer '+token,...options.headers}});
  return {observer,endpoint,listenUrl,url,get};
}
test('local APIs require a separate token, stay read-only, and never grant CORS access',async()=>{
  const f=await fixture();try{
    assert.equal((await fetch(f.url+'/api/tasks')).status,401);
    const foreignOrigin=await f.get('/api/status',{headers:{origin:'https://foreign.invalid'}});
    assert.equal(foreignOrigin.status,200);
    for(const name of ['access-control-allow-origin','access-control-allow-headers','access-control-allow-methods','access-control-allow-credentials'])assert.equal(foreignOrigin.headers.get(name),null);
    assert.equal((await f.get('/api/tasks',{method:'POST',body:'{}'})).status,405);
    const hostStatus=await new Promise((resolve,reject)=>{const req=request(f.url+'/api/status',{headers:{host:'foreign.invalid',authorization:'Bearer '+token}},res=>{res.resume();resolve(res.statusCode);});req.on('error',reject);req.end();});
    assert.equal(hostStatus,403);
    const response=await f.get('/api/status');assert.equal(response.status,200);
    const status=await response.json();assert.equal(status.mode,'read-only');assert.equal(status.demo,true);assert.equal(status.instanceName,'Hybrid Super Agent');assert(!JSON.stringify(status).includes(token));
  }finally{await f.observer.close();}
});

test('Observer bootstrap and status carry one safely escaped instance display name',async()=>{
  const instanceName='上海 </script> "quoted" 🚀',f=await fixture({instanceName});
  try{
    const bootstrap=await (await fetch(f.listenUrl+'/bootstrap.js')).text();
    assert(!bootstrap.includes('</script>'));assert(bootstrap.includes('\\u003c/script\\u003e'));
    const response=await f.get('/api/status');assert.equal(response.status,200);
    assert.equal((await response.json()).instanceName,instanceName);
  }finally{await f.observer.close();}
});

test('Observer HTTP projects a configured instance name without replacing its product name',async()=>{
  const f=await fixture({instanceName:'hermia'});
  try{
    assert.equal(f.observer.instanceName,'hermia');
    const status=await (await f.get('/api/status')).json();
    assert.equal(status.name,'Bernard Observer');assert.equal(status.instanceName,'hermia');
  }finally{await f.observer.close();}
});

test('browser authentication uses a dedicated, revocable Observer cookie and leaves data read-only',async t=>{
  const {observer,endpoint,url}=await fixture();t.after(()=>observer.close());
  const prefix=endpoint.apiBase;
  const browser=(path,{method='GET',headers={},origin=url}={})=>fetch(url+prefix+path,{method,headers:{'x-bernard-observer':'1',origin,...headers}});
  const login=authorization=>browser('login',{method:'POST',headers:{authorization}});
  assert.equal((await browser('status')).status,401);
  const wrong=await login('Bearer synthetic-webchat-token-00000000');
  assert.equal(wrong.status,401);assert.equal(wrong.headers.get('set-cookie'),null);
  const response=await login('Bearer '+token);
  assert.equal(response.status,200);
  const setCookie=response.headers.get('set-cookie');
  assert(!setCookie.includes(token));assert(setCookie.includes(`HttpOnly; SameSite=Strict; Path=${prefix};`));
  const headers={cookie:setCookie.split(';')[0]};
  assert.equal((await browser('status',{headers})).status,200);
  assert.equal((await browser('tasks',{headers})).status,200);
  assert.equal((await browser('tasks',{method:'POST',headers})).status,405);
  assert.equal((await browser('status',{headers:{...headers,'sec-fetch-site':'same-site'}})).status,200);
  assert.equal((await browser('status',{headers,origin:`http://localhost:${new URL(url).port}`})).status,200);
  assert.equal((await fetch(url+prefix+'status',{headers})).status,403);
  assert.equal((await fetch(url+'/api/status',{headers})).status,401);
  assert.equal((await browser('logout',{method:'POST',headers:{...headers,'sec-fetch-site':'cross-site'},origin:'https://foreign.invalid'})).status,403);
  const logout=await browser('logout',{method:'POST',headers});
  assert.equal(logout.status,200);assert.match(logout.headers.get('set-cookie'),/Max-Age=0/);
  assert.equal((await browser('status',{headers})).status,401);
  assert.equal((await login('Bearer '+token)).status,200);
});
test('browser login treats exact, missing, null and differing Origin values as diagnostics',async t=>{
  const {observer,endpoint,url}=await fixture();t.after(()=>observer.close());
  const port=new URL(url).port,origins=[url,undefined,'null',`http://localhost:${port}`,'http://127.0.0.1:1',`https://127.0.0.1:${port}`,'https://foreign.invalid'];
  for(const origin of origins){
    const headers={'x-bernard-observer':'1',authorization:'Bearer '+token};if(origin!==undefined)headers.origin=origin;
    const response=await fetch(url+endpoint.apiBase+'login',{method:'POST',headers});
    assert.equal(response.status,200,`Origin ${String(origin)} should not gate local login`);
    assert(response.headers.get('set-cookie')?.includes('SameSite=Strict'));
    for(const name of ['access-control-allow-origin','access-control-allow-headers','access-control-allow-methods','access-control-allow-credentials'])assert.equal(response.headers.get(name),null);
  }
  const preflight=await fetch(url+endpoint.apiBase+'login',{method:'OPTIONS',headers:{origin:'https://foreign.invalid','access-control-request-method':'POST','access-control-request-headers':'authorization,x-bernard-observer'}});
  assert.equal(preflight.status,403);assert.equal((await preflight.json()).error.code,'OBSERVER_HEADER_DENIED');
  for(const name of ['access-control-allow-origin','access-control-allow-headers','access-control-allow-methods','access-control-allow-credentials'])assert.equal(preflight.headers.get(name),null);
});
test('browser source denials identify the failing check without logging request data',async t=>{
  const {observer,endpoint,url}=await fixture();t.after(()=>observer.close());
  const port=new URL(url).port,prefix=endpoint.apiBase;
  const log=t.mock.method(console,'warn',()=>{});
  const headers={'x-bernard-observer':'1',authorization:'Bearer '+token};
  for(const [path,method,extra,reason] of [
    ['login','POST',{'x-bernard-observer':'0'},'OBSERVER_HEADER_DENIED'],
    ['login','POST',{'x-bernard-observer':'0',origin:'null'},'OBSERVER_HEADER_DENIED'],
    ['status','GET',{origin:url,'sec-fetch-site':'cross-site'},'OBSERVER_FETCH_SITE_DENIED'],
    ['status','GET',{origin:'https://foreign.invalid','sec-fetch-site':'cross-site'},'OBSERVER_FETCH_SITE_DENIED'],
  ]){
    const response=await fetch(url+prefix+path+'?private=synthetic',{method,headers:{...headers,...extra}});
    assert.equal(response.status,403);assert.equal((await response.json()).error.code,reason);
    assert.equal(response.headers.get('set-cookie'),null);
    const record=log.mock.calls.at(-1).arguments[0];
    assert.equal(record.method,method);assert.equal(record.stage,path);assert.equal(record.reason,reason);
    assert.equal(record.endpointGeneration,endpoint.generation);assert.match(record.requestId,/^[a-f0-9]{16}$/);
    assert.deepEqual(Object.keys(record).sort(),['endpointGeneration','fetchSite','hostCategory','hostMismatch','method','originCategory','originMismatch','reason','requestId','stage'].sort());
    const serialized=JSON.stringify(record);assert(!serialized.includes('synthetic'));assert(!serialized.includes(token));assert(!serialized.includes(url));assert(!serialized.includes('localhost'));
  }
  const localhost=`http://localhost:${port}`;
  assert.equal((await fetch(localhost+prefix+'login',{method:'POST',headers:{...headers,origin:localhost}})).status,403);
});
test('an explicit advertised mapping keeps strict Host checks while Origin remains diagnostic',async t=>{
  const advertisedOrigin='http://localhost:19830';
  const {observer,endpoint,listenUrl}=await fixture({advertisedOrigin});t.after(()=>observer.close());
  const headers={'x-bernard-observer':'1',authorization:'Bearer '+token,origin:advertisedOrigin,'forwarded':'host=foreign.invalid','x-forwarded-host':'foreign.invalid'};
  const rewritten=await fetch(listenUrl+endpoint.apiBase+'login',{method:'POST',headers});
  assert.equal(rewritten.status,200);
  const preserved=await new Promise((resolve,reject)=>{const req=request(listenUrl+endpoint.apiBase+'login',{method:'POST',headers:{...headers,host:'localhost:19830'}},res=>{let body='';res.setEncoding('utf8');res.on('data',chunk=>body+=chunk);res.on('end',()=>resolve({status:res.statusCode,body}));});req.on('error',reject);req.end();});
  assert.equal(preserved.status,200);
  const wrong=await fetch(listenUrl+endpoint.apiBase+'login',{method:'POST',headers:{...headers,origin:'http://127.0.0.1:19830'}});
  assert.equal(wrong.status,200);
  const foreignHost=await new Promise((resolve,reject)=>{const req=request(listenUrl+endpoint.apiBase+'login',{method:'POST',headers:{...headers,host:'foreign.invalid'}},res=>{res.resume();resolve(res.statusCode);});req.on('error',reject);req.end();});
  assert.equal(foreignHost,403);
  const bootstrap=await (await fetch(listenUrl+'/bootstrap.js')).text();assert(bootstrap.includes(advertisedOrigin));assert(!bootstrap.includes(token));
});
test('generation paths isolate multiple instances and make old tabs fail closed after restart',async t=>{
  const first=await fixture(),second=await fixture();t.after(()=>Promise.all([first.observer.close(),second.observer.close()]));
  assert.notEqual(first.endpoint.generation,second.endpoint.generation);assert.notEqual(first.endpoint.cookiePath,second.endpoint.cookiePath);
  const browser=(f,path,options={})=>fetch(f.listenUrl+f.endpoint.apiBase+path,{...options,headers:{'x-bernard-observer':'1',origin:f.url,...options.headers}});
  const login=await browser(first,'login',{method:'POST',headers:{authorization:'Bearer '+token}}),cookie=login.headers.get('set-cookie');
  assert(cookie.includes(`Path=${first.endpoint.cookiePath};`));
  assert.equal((await browser(first,'status',{headers:{cookie:cookie.split(';')[0]}})).status,200);
  assert.equal((await browser(second,'status',{headers:{cookie:cookie.split(';')[0]}})).status,401);
  const stale=await fetch(second.listenUrl+first.endpoint.apiBase+'status',{headers:{'x-bernard-observer':'1',origin:second.url,cookie:cookie.split(';')[0]}});
  assert.equal(stale.status,409);assert.equal((await stale.json()).error.code,'OBSERVER_ENDPOINT_STALE');
});
test('IPv6 browser authority is available only for an actual IPv6 loopback listener',async t=>{
  const sources=createDemoSources(),observer=createObserverServer({token,demo:true,...sources});t.after(()=>observer.close());
  try{await new Promise((resolve,reject)=>{observer.server.once('error',reject);observer.server.listen(0,'::1',resolve);});}
  catch(error){if(['EADDRNOTAVAIL','EAFNOSUPPORT'].includes(error.code)){t.skip(`IPv6 loopback unavailable: ${error.code}`);return;}throw error;}
  const endpoint=observer.endpoint;assert.equal(endpoint.listen.host,'::1');assert.match(endpoint.advertisedOrigin,/^http:\/\/\[::1\]:\d+$/);
  const status=await new Promise((resolve,reject)=>{const req=request(endpoint.advertisedOrigin+'/api/status',{headers:{authorization:'Bearer '+token}},res=>{res.resume();resolve(res.statusCode);});req.on('error',reject);req.end();});
  assert.equal(status,200);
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
    const response=await fetch(f.url+'/?ignored=1');assert.equal(response.status,200);assert(response.headers.get('content-security-policy').includes("script-src 'self'"));
    assert.equal(response.headers.get('cache-control'),'no-store');
    for(const asset of ['/bootstrap.js','/theme.js','/theme.css']){const theme=await fetch(f.url+asset);assert.equal(theme.status,200);assert.equal(theme.headers.get('cache-control'),'no-store');assert((await theme.text()).length>0);}
    const foreignHost=await new Promise((resolve,reject)=>{const req=request(f.url+'/',{headers:{host:'rebind.invalid'}},res=>{res.resume();resolve(res.statusCode);});req.on('error',reject);req.end();});
    assert.equal(foreignHost,403);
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
