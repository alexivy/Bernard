import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,mkdirSync,realpathSync,writeFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createObserverServer} from '../lib/server.mjs';
import {createDemoSources} from '../lib/demo.mjs';

const token='synthetic-flow-http-token-00000000';
async function serve(options={}){
  const observer=createObserverServer({token,...options});
  await new Promise((resolve,reject)=>{observer.server.once('error',reject);observer.server.listen(0,'127.0.0.1',resolve);});
  const base=`http://127.0.0.1:${observer.server.address().port}`;
  return {...observer,base,get:(path,options={})=>fetch(base+path,{...options,headers:{authorization:'Bearer '+token,...options.headers}})};
}
test('flow APIs paginate each lane and section, with lazy bounded parent-bound text',async()=>{
  const f=await serve({demo:true,...createDemoSources()});
  try{
    for(const kind of ['route','message','router','main']){
      const page=await (await f.get('/api/flows?kind='+kind)).json();
      assert.equal(page.records.length,20);assert(page.next_cursor);assert(page.records.every(row=>row.kind===kind));
      const next=await (await f.get('/api/flows?'+new URLSearchParams({kind,cursor:page.next_cursor}))).json();
      assert.equal(next.records.length,20);assert.notEqual(next.records[0].id,page.records[0].id);
    }
    const path='/api/flows/route/demo-route-001';
    const section=await (await f.get(path+'?section=admission')).json();
    assert.equal(section.items.length,20);assert(section.next_cursor);assert(section.items.every(row=>row.preview.length<=600&&!('text'in row)));
    const detail=await (await f.get(path+'/text?'+new URLSearchParams({ref:section.items[0].ref}))).json();
    assert(detail.text.length>0&&detail.text.length<=16000);assert.equal(detail.limit,16000);
    assert.equal((await f.get('/api/flows/route/demo-route-002/text?'+new URLSearchParams({ref:section.items[0].ref}))).status,400);
    const events=await (await f.get('/api/flows/main/demo-main-001/events')).json();
    assert.equal(events.items.length,30);assert(events.next_cursor);
    const event=await (await f.get('/api/flows/main/demo-main-001/event-detail?ref=2')).json();
    assert.equal(event.text.length,16000);
    const missing=await (await f.get('/api/flows/main/demo-main-004/events')).json();
    assert.equal(missing.items.length,0);assert(missing.notice);
  }finally{await f.close();}
});
test('flow APIs share read-only auth, strict limits, same-origin assets and missing association errors',async()=>{
  const f=await serve({demo:true,...createDemoSources()});
  try{
    assert.equal((await fetch(f.base+'/api/flows')).status,401);
    assert.equal((await f.get('/api/flows/main/demo-main-001',{method:'POST',body:'{}'})).status,405);
    assert.equal((await f.get('/api/flows?limit=21')).status,400);
    assert.equal((await f.get('/api/flows/main/demo-main-001?limit=21')).status,400);
    assert.equal((await f.get('/api/flows/main/demo-main-001/events?limit=31')).status,400);
    assert.equal((await f.get('/api/flows?kind=invalid')).status,400);
    assert.equal((await f.get('/api/flows/main/demo-main-004/event-detail?ref=x')).status,404);
    assert.equal((await f.get('/api/flows/main/%E0%A4%A')).status,400);
    const asset=await fetch(f.base+'/flows.js');assert.equal(asset.status,200);assert(asset.headers.get('content-type').includes('javascript'));
    const diagnosticOrigin=await f.get('/api/flows',{headers:{origin:'https://foreign.invalid'}});assert.equal(diagnosticOrigin.status,200);
    assert.equal(diagnosticOrigin.headers.get('access-control-allow-origin'),null);
  }finally{await f.close();}
});
test('Main source filters apply before pagination and reject changed or invalid conditions over HTTP',async()=>{
  const f=await serve({demo:true,...createDemoSources()});
  try{
    const first=await (await f.get('/api/flows?kind=main&source=user')).json();assert.equal(first.records.length,20);assert(first.records.every(row=>row.source==='user'));assert(first.next_cursor);
    const next=await (await f.get('/api/flows?'+new URLSearchParams({kind:'main',source:'user',cursor:first.next_cursor}))).json();assert.equal(next.records.length,1);assert(next.records.every(row=>row.source==='user'));
    const review=await (await f.get('/api/flows?kind=main&source=review')).json();assert.equal(review.records.length,11);assert(review.records.every(row=>row.source==='review'));
    assert.equal((await f.get('/api/flows?'+new URLSearchParams({kind:'main',source:'review',cursor:first.next_cursor}))).status,400);
    assert.equal((await f.get('/api/flows?kind=main&source=invalid')).status,400);assert.equal((await f.get('/api/flows?kind=route&source=user')).status,400);
    const healthy=await (await f.get('/api/flows/main/demo-main-001')).json(),failed=await (await f.get('/api/flows/main/demo-main-004')).json();
    assert(!healthy.items.some(item=>item.title==='处理错误'));assert(failed.items.some(item=>item.title==='处理错误'));
  }finally{await f.close();}
});
test('real flow catalog and Pi reader keep main rounds and independent Router sessions exact over HTTP',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'observer-flow-http-'))),state=join(root,'.bernard/agent');mkdirSync(state,{recursive:true});
  const mainFile=join(state,'main.jsonl'),routerFile=join(state,'router.jsonl');
  function save(file,id,messages){let parent=null;const entries=[{type:'session',version:3,id}];for(const [key,role,text]of messages){entries.push({type:'message',id:key,parentId:parent,message:{role,content:role==='user'?text:[{type:'text',text}]}});parent=key;}writeFileSync(file,entries.map(value=>JSON.stringify(value)+'\n').join(''));}
  save(mainFile,'synthetic-main',[['u1','user','FIRST_INPUT'],['a1','assistant','FIRST_ANSWER'],['u2','user','SECOND_INPUT'],['a2','assistant','SECOND_ANSWER'],['u3','user','THIRD_INPUT'],['a3','assistant','THIRD_ANSWER']]);
  save(routerFile,'synthetic-router',[['ru','user','EXACT_ROUTER_INPUT'],['ra','assistant','EXACT_ROUTER_PLAN']]);
  let parent='ra';const nativeAttempts=[];
  for(let index=1;index<=25;index++){
    const callId='call-'+index,callEntry='rc'+index;
    nativeAttempts.push({type:'message',id:callEntry,parentId:parent,message:{role:'assistant',content:[{type:'toolCall',id:callId,name:'tada_route',arguments:{actions:[{op:'start',instruction:'synthetic instruction '.repeat(index===1?1200:1)}],token:'PRIVATE_NATIVE_PARAMETER'}}]}});parent=callEntry;
    if(index===25)continue;
    const outcome=index===1?{error:{code:'ROUTE_REJECTED',effect:'none',message:'synthetic rejection'}}:index===2?{error:{code:'TOOL_FAILED',effect:'unknown',message:'synthetic uncertain result'}}:{accepted:true,...(index>3?{already_submitted:true}:{}),result:{token:'PRIVATE_NATIVE_RESULT'}};
    const resultEntry='rr'+index;nativeAttempts.push({type:'message',id:resultEntry,parentId:parent,message:{role:'toolResult',toolCallId:callId,toolName:'tada_route',isError:index<3,content:[{type:'text',text:JSON.stringify(outcome)}]}});parent=resultEntry;
  }
  writeFileSync(routerFile,readFileSync(routerFile,'utf8')+nativeAttempts.map(value=>JSON.stringify(value)+'\n').join(''));
  const writer=new DatabaseSync(join(state,'tasks.sqlite'));
  writer.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE tasks(id TEXT PRIMARY KEY,title TEXT,cwd TEXT,status TEXT,revision INTEGER,created INTEGER,updated INTEGER,session_file TEXT);
    CREATE TABLE task_executors(task_id TEXT,executor TEXT);
    CREATE TABLE main_turns(id TEXT PRIMARY KEY,route TEXT,kind TEXT,payload TEXT,status TEXT,result TEXT,error TEXT,due INTEGER,created INTEGER,attempts INTEGER,approved INTEGER);
    CREATE TABLE execution_contexts(id TEXT PRIMARY KEY,token TEXT,origin TEXT,mode TEXT,session_id TEXT,turn_id TEXT,prompt_status TEXT,created INTEGER,session_file TEXT,parent_context_id TEXT,source_route_id TEXT,source_message_id TEXT,run_status TEXT,ended INTEGER,error TEXT);
    CREATE TABLE main_state(id INTEGER,session_file TEXT,session_id TEXT);
    CREATE TABLE router_state(id INTEGER,session_file TEXT,serial INTEGER);
    CREATE TABLE routes(id TEXT PRIMARY KEY,request TEXT,context TEXT,status TEXT,result TEXT,error TEXT,notified INTEGER);`);
  const mainId='turn/with:exact-id';
  writer.prepare('INSERT INTO main_turns VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(mainId,'{}','reply',JSON.stringify({message:'SECOND_INPUT',images:[{data:'SYNTHETIC_MEDIA_SECRET'}],token:'SYNTHETIC_PAYLOAD_TOKEN',decision:{send:true,message:'SECOND_ANSWER',attachment_ids:[]},delivered:[]}), 'decided','SECOND_ANSWER',null,0,2,0,1);
  writer.prepare('INSERT INTO execution_contexts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(mainId,'SYNTHETIC_CONTROL_TOKEN','{}','user','synthetic-main','u2','ready',2,mainFile,null,null,null,'completed',3,null);
  writer.prepare('INSERT INTO main_state VALUES(?,?,?)').run(1,'/nonexistent/newer-main.jsonl','different-new-session');
  for(const id of ['router-exact','router-other'])writer.prepare('INSERT INTO execution_contexts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,'SYNTHETIC_CONTROL_TOKEN','{}','router',null,null,'not_applicable',1,routerFile,mainId,'route-exact',null,'completed',2,null);
  writer.prepare('INSERT INTO router_state VALUES(?,?,?)').run(1,'/nonexistent/newer-router.jsonl',999);
  writer.prepare('INSERT INTO routes VALUES(?,?,?,?,?,?,?)').run('route-exact','EXACT_ROUTER_INPUT','','done','{}',null,1);
  const before=[readFileSync(mainFile),readFileSync(routerFile)],schema=writer.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all();
  const f=await serve({root});
  try{
    const base='/api/flows/main/'+encodeURIComponent(mainId);
    const main=await (await f.get(base)).json();assert.equal(main.record.has_session,true);assert.equal(main.record.status,'decided');
    const users=await (await f.get('/api/flows?kind=main&source=user')).json();assert.deepEqual(users.records.map(row=>row.id),[mainId]);assert.equal(users.records[0].source,'user');
    assert(!main.items.some(item=>item.id==='field:error'));
    const overview=JSON.stringify(main);assert(!overview.includes('SYNTHETIC_MEDIA_SECRET'));assert(!overview.includes('SYNTHETIC_PAYLOAD_TOKEN'));assert(!overview.includes('SYNTHETIC_CONTROL_TOKEN'));
    for(const item of main.items.filter(row=>row.ref)){
      const text=await (await f.get(base+'/text?'+new URLSearchParams({ref:item.ref}))).text();
      assert(!text.includes('SYNTHETIC_MEDIA_SECRET'));assert(!text.includes('SYNTHETIC_PAYLOAD_TOKEN'));assert(!text.includes('SYNTHETIC_CONTROL_TOKEN'));
    }
    const page=await (await f.get(base+'/events')).json(),text=JSON.stringify(page);
    assert(text.includes('SECOND_INPUT'));assert(text.includes('SECOND_ANSWER'));assert(!text.includes('FIRST_'));assert(!text.includes('THIRD_'));
    const answer=page.items.find(item=>item.kind==='assistant');
    const detail=await (await f.get(base+'/event-detail?'+new URLSearchParams({ref:answer.ref}))).json();assert(detail.text.includes('SECOND_ANSWER'));
    const routers=await (await f.get('/api/flows/route/route-exact?section=router')).json();assert(routers.items.some(row=>row.link?.id==='router-exact'));
    const router=await (await f.get('/api/flows/router/router-exact/events')).json();assert(JSON.stringify(router).includes('EXACT_ROUTER_PLAN'));
    const attempts=await (await f.get('/api/flows/router/router-exact?section=attempts')).json();assert.equal(attempts.items.length,20);assert(attempts.next_cursor);assert.equal(attempts.items[0].status,'pending');
    const older=await (await f.get('/api/flows/router/router-exact?'+new URLSearchParams({section:'attempts',cursor:attempts.next_cursor}))).json();assert.equal(older.items.length,5);
    assert.deepEqual(older.items.slice(-3).map(item=>item.status),['accepted','unknown','rejected']);
    const rejection=await (await f.get('/api/flows/router/router-exact/text?'+new URLSearchParams({ref:older.items.at(-1).ref}))).json();assert.equal(rejection.text.length,16000);assert(rejection.truncated);assert(!rejection.text.includes('PRIVATE_NATIVE_'));
    const accepted=await (await f.get('/api/flows/router/router-exact/text?'+new URLSearchParams({ref:older.items.at(-3).ref}))).json();assert(!accepted.text.includes('PRIVATE_NATIVE_RESULT'));
    assert.equal((await f.get('/api/flows/router/router-other/text?'+new URLSearchParams({ref:attempts.items[0].ref}))).status,409);
    assert.equal((await f.get('/api/flows/router/router-exact/event-detail?'+new URLSearchParams({ref:attempts.items[0].ref.slice('native-attempt:'.length)}))).status,409);
    assert.deepEqual([readFileSync(mainFile),readFileSync(routerFile)],before);assert.deepEqual(writer.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all(),schema);
  }finally{await f.close();writer.close();}
});
