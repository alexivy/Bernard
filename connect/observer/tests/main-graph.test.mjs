import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,mkdirSync,realpathSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createFlowCatalog} from '../lib/flow-catalog.mjs';
import {createDemoFlows} from '../lib/demo-flows.mjs';
import {createObserverServer} from '../lib/server.mjs';

function fixture(){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'observer-main-graph-')));mkdirSync(join(root,'.bernard/agent'),{recursive:true});
  const filename=join(root,'.bernard/agent/tasks.sqlite'),db=new DatabaseSync(filename);
  db.exec(`
    CREATE TABLE main_turns(id TEXT PRIMARY KEY,kind TEXT,status TEXT,payload TEXT);
    CREATE TABLE execution_contexts(id TEXT PRIMARY KEY,mode TEXT,parent_context_id TEXT,source_route_id TEXT,source_message_id TEXT,run_status TEXT);
    CREATE TABLE execution_receipts(context_id TEXT,receipt_id TEXT);
    CREATE TABLE execution_tasks(context_id TEXT,task_id TEXT,revision INTEGER);
    CREATE TABLE routes(id TEXT PRIMARY KEY,result TEXT);
    CREATE TABLE tasks(id TEXT PRIMARY KEY,title TEXT,status TEXT,revision INTEGER);
    CREATE TABLE team_messages(message_id TEXT PRIMARY KEY,sender_kind TEXT,source_task_id TEXT,source_revision INTEGER,execution_context_id TEXT);
    CREATE TABLE team_deliveries(delivery_id INTEGER PRIMARY KEY,message_id TEXT,target_kind TEXT,target_id TEXT,target_revision INTEGER,receiver_key TEXT);
    CREATE TABLE team_route_plans(message_id TEXT,status TEXT,operation_refs TEXT);
    CREATE TABLE branch_admission_ops(id TEXT,batch_receipt TEXT,status TEXT,result TEXT);
  `);
  const put=(name,value)=>{const fields=Object.keys(value);db.prepare(`INSERT INTO ${name}(${fields.join(',')}) VALUES(${fields.map(()=>'?').join(',')})`).run(...Object.values(value));};
  const main=(id,payload={})=>put('main_turns',{id,kind:'user',status:'delivered',payload:JSON.stringify(payload)});
  const task=(id,revision=1)=>put('tasks',{id,title:'synthetic '+id,status:'completed',revision});
  const router=(id,route,message)=>put('execution_contexts',{id,mode:'router',parent_context_id:null,source_route_id:route||null,source_message_id:message||null,run_status:'completed'});
  function round(index,next=true){
    const id='main-'+index,route='route-'+index,branch='task-'+index,msg='msg-'+index;
    main(id);task(branch);router('router-out-'+index,route);router('router-back-'+index,null,msg);
    put('execution_receipts',{context_id:id,receipt_id:route});put('execution_tasks',{context_id:id,task_id:branch,revision:1});
    put('routes',{id:route,result:JSON.stringify({tasks:[{id:branch,revision:1}]})});
    put('team_messages',{message_id:msg,sender_kind:'branch',source_task_id:branch,source_revision:1,execution_context_id:null});
    if(next)put('team_deliveries',{delivery_id:index+1,message_id:msg,target_kind:'main',target_id:'main',target_revision:null,receiver_key:'main-'+(index+1)});
  }
  const catalog=createFlowCatalog(root);
  return {root,filename,db,put,main,task,router,round,catalog,close(){catalog.close();db.close();}};
}
function collect(catalog,id){const nodes=[],edges=[];let cursor=null,pages=0;do{const page=catalog.readGraph(id,{cursor});nodes.push(...page.nodes);edges.push(...page.edges);cursor=page.next_cursor;assert(++pages<30);}while(cursor);return {nodes,edges,pages};}

test('Main graph follows exact task revisions and saved return receipts without exposing private payloads',()=>{
  const f=fixture();try{
    f.round(0);f.round(1);f.round(2,false);f.main('unrelated',{message:'SYNTHETIC_PRIVATE_BODY'});f.task('unrelated-task');
    f.put('team_messages',{message_id:'wrong-revision',sender_kind:'branch',source_task_id:'task-0',source_revision:2,execution_context_id:null});f.router('unrelated-router',null,'wrong-revision');
    f.put('team_deliveries',{delivery_id:99,message_id:'wrong-revision',target_kind:'main',target_id:'main',target_revision:null,receiver_key:'unrelated'});
    const before=readFileSync(f.filename),schema=f.db.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all();
    const first=f.catalog.readGraph('main-0');assert.deepEqual(first.nodes.map(n=>n.kind),['main','router','task','router']);assert.equal(first.depth,3);assert(first.next_cursor);
    assert.deepEqual(first.nodes.map(n=>n.depth),[0,1,2,3]);
    const graph=collect(f.catalog,'main-0');assert.equal(graph.nodes.length,12);assert.equal(new Set(graph.nodes.map(n=>n.key)).size,12);assert(graph.pages>=3);
    assert(!JSON.stringify(graph).includes('unrelated'));assert(!JSON.stringify(graph).includes('SYNTHETIC_PRIVATE_BODY'));
    assert(graph.edges.some(e=>e.from==='router:router-back-0'&&e.to==='main:main-1'));
    assert.deepEqual(f.db.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all(),schema);assert.deepEqual(readFileSync(f.filename),before);
  }finally{f.close();}
});

test('historical branches retain their own revision and review input is not dispatched again',()=>{
  const f=fixture();try{
    f.round(0);f.main('main-1',{notice:{task_id:'task-0',task_revision:1}});f.db.prepare("UPDATE main_turns SET kind='review' WHERE id='main-1'").run();
    f.put('execution_tasks',{context_id:'main-1',task_id:'task-0',revision:1});f.db.prepare("UPDATE tasks SET revision=2 WHERE id='task-0'").run();
    const graph=collect(f.catalog,'main-0'),task=graph.nodes.find(n=>n.kind==='task');assert.equal(task.revision,1);assert.equal(task.current_revision,2);assert.equal(task.historical,true);assert.equal(task.status,'historical');assert.match(task.notice,/历史修订/);
    assert(!graph.edges.some(e=>e.from==='main:main-1'&&e.to==='task:task-0@1'));
    assert(f.catalog.readGraph('main-0').gaps.some(g=>g.includes('历史 Branch')));
  }finally{f.close();}
});

test('large Main payloads project only relation IDs and still exclude the input branch from downstream',()=>{
  const f=fixture();try{
    f.main('review',{notice:{task_id:'input-task',task_revision:1,message:'x'.repeat(128000),background:'y'.repeat(128000)},decision:{message:'z'.repeat(10000)},batch_id:'aggregate'});
    f.db.prepare("UPDATE main_turns SET kind='review' WHERE id='review'").run();f.main('aggregate');f.task('input-task');f.put('execution_tasks',{context_id:'review',task_id:'input-task',revision:1});
    const page=f.catalog.readGraph('review');assert(!page.nodes.some(n=>n.id==='input-task'));assert(page.edges.some(e=>e.from==='main:review'&&e.to==='main:aggregate'));assert(JSON.stringify(page).length<4000);
  }finally{f.close();}
});

test('repeated Router executions are shown without assigning a shared result to one run',()=>{
  const f=fixture();try{
    f.round(0,false);f.router('router-retry','route-0');
    const graph=f.catalog.readGraph('main-0');assert(graph.nodes.some(n=>n.id==='router-retry'));assert(graph.nodes.some(n=>n.id==='task-0'));
    assert(graph.edges.some(e=>e.from==='main:main-0'&&e.to==='task:task-0@1'));
    assert(!graph.edges.some(e=>e.from.startsWith('router:')&&e.to==='task:task-0@1'));assert(graph.gaps.some(g=>g.includes('多次 Router')));
  }finally{f.close();}
});

test('ambiguous receipt parents are not assigned to either Main, and batched members link to their saved aggregate',()=>{
  const f=fixture();try{
    f.round(0,false);f.main('other-main');f.put('execution_receipts',{context_id:'other-main',receipt_id:'route-0'});
    const ambiguous=f.catalog.readGraph('main-0');assert(!ambiguous.nodes.some(n=>n.id==='router-out-0'));assert(ambiguous.gaps.some(g=>g.includes('多个执行上下文')));
    assert(!f.catalog.readGraph('other-main').nodes.some(n=>n.id==='router-out-0'));
    f.db.prepare("UPDATE execution_contexts SET parent_context_id='main-0' WHERE id='router-out-0'").run();
    assert(f.catalog.readGraph('main-0').nodes.some(n=>n.id==='router-out-0'));assert(!f.catalog.readGraph('other-main').nodes.some(n=>n.id==='router-out-0'));
    f.main('member',{batch_id:'aggregate'});f.main('aggregate');f.put('execution_receipts',{context_id:'aggregate',receipt_id:'aggregate-route'});f.router('aggregate-router','aggregate-route');
    const aggregate=f.catalog.readGraph('member');assert(aggregate.edges.some(e=>e.from==='main:member'&&e.to==='main:aggregate'&&e.label==='合并审阅'));assert(aggregate.nodes.some(n=>n.id==='aggregate-router'));
  }finally{f.close();}
});

test('accepted message plans use operation result versions and exact delivery targets',()=>{
  const f=fixture();try{
    f.main('root');f.main('review');f.task('admitted',3);f.task('delivered',2);f.task('rejected');
    f.put('team_messages',{message_id:'from-main',sender_kind:'main',source_task_id:null,source_revision:null,execution_context_id:'root'});f.router('router',null,'from-main');
    f.put('team_route_plans',{message_id:'from-main',status:'accepted',operation_refs:'["accepted-op"]'});f.put('team_route_plans',{message_id:'from-main',status:'rejected',operation_refs:'["rejected-op"]'});
    f.put('team_route_plans',{message_id:'from-main',status:'accepted',operation_refs:'{"corrupt":"rejected-op"}'});
    f.put('branch_admission_ops',{id:'accepted-op',batch_receipt:'synthetic',status:'admitted',result:'[{"id":"admitted","revision":3}]'});f.put('branch_admission_ops',{id:'rejected-op',batch_receipt:'synthetic',status:'admitted',result:'[{"id":"rejected","revision":1}]'});
    f.put('team_deliveries',{delivery_id:1,message_id:'from-main',target_kind:'task',target_id:'delivered',target_revision:2,receiver_key:'unused'});
    f.put('team_deliveries',{delivery_id:2,message_id:'from-main',target_kind:'main',target_id:'main',target_revision:null,receiver_key:'review'});
    const graph=f.catalog.readGraph('root');assert(graph.nodes.some(n=>n.key==='task:admitted@3'));assert(graph.nodes.some(n=>n.key==='task:delivered@2'));assert(graph.nodes.some(n=>n.key==='main:review'));assert(!graph.nodes.some(n=>n.id==='rejected'));
  }finally{f.close();}
});

test('wide graphs paginate nodes and edges separately, with topology-bound continuation',()=>{
  const f=fixture();try{
    f.main('root');const jobs=[];for(let i=0;i<115;i++){f.task('task-'+i);jobs.push({id:'task-'+i,revision:1});}
    f.put('routes',{id:'route',result:JSON.stringify({tasks:jobs})});f.put('execution_receipts',{context_id:'root',receipt_id:'route'});f.router('router','route');
    const first=f.catalog.readGraph('root');assert.equal(first.nodes.length,80);assert(first.edges.length<=160);assert(first.next_cursor);
    const graph=collect(f.catalog,'root');assert.equal(graph.nodes.length,117);assert.equal(graph.edges.length,116);assert.equal(new Set(graph.edges.map(e=>e.from+'>'+e.to)).size,116);
    f.db.prepare("UPDATE tasks SET status='running' WHERE id='task-0'").run();assert.doesNotThrow(()=>f.catalog.readGraph('root',{cursor:first.next_cursor}));
    f.router('new-router','route');assert.throws(()=>f.catalog.readGraph('root',{cursor:first.next_cursor}),{code:'OBSERVER_FLOW_GRAPH_CHANGED',status:409});
    assert.throws(()=>f.catalog.readGraph('other',{cursor:first.next_cursor}),{code:'OBSERVER_FLOW_NOT_FOUND'});assert.throws(()=>f.catalog.readGraph('root',{cursor:'broken'}),{code:'OBSERVER_FLOW_CURSOR_INVALID'});
  }finally{f.close();}
});

test('older schemas leave explicit graph gaps and do not create missing tables',()=>{
  const f=fixture();try{
    f.main('root');f.db.exec('DROP TABLE execution_contexts; DROP TABLE team_messages;');const before=f.db.prepare('SELECT name FROM sqlite_master ORDER BY name').all();
    const page=f.catalog.readGraph('root');assert.equal(page.nodes.length,1);assert.equal(page.next_cursor,null);assert(page.gaps.length>=2);assert.deepEqual(f.db.prepare('SELECT name FROM sqlite_master ORDER BY name').all(),before);
  }finally{f.close();}
});

test('graph HTTP endpoint remains authenticated, Main-only and synthetic preview expands by three layers',async()=>{
  const flows=createDemoFlows(),token='synthetic-graph-token-1234567890';
  const service=createObserverServer({root:'/synthetic',token,flows,catalog:{root:'/synthetic',close(){}},readers:{close(){}},memory:{close(){}}});
  await new Promise(resolve=>service.server.listen(0,'127.0.0.1',resolve));
  try{
    const base='http://127.0.0.1:'+service.server.address().port,path='/api/flows/main/demo-main-001/graph';
    assert.equal((await fetch(base+path)).status,401);
    const response=await fetch(base+path,{headers:{authorization:'Bearer '+token}});assert.equal(response.status,200);const first=await response.json();assert.equal(first.depth,3);assert(first.next_cursor);assert(first.nodes.some(n=>n.kind==='task'));
    const next=await (await fetch(base+path+'?cursor='+first.next_cursor,{headers:{authorization:'Bearer '+token}})).json();assert.equal(next.depth,6);assert(next.nodes.every(n=>n.depth>3&&n.depth<=6));
    assert.equal((await fetch(base+'/api/flows/router/demo-router-001/graph',{headers:{authorization:'Bearer '+token}})).status,400);
  }finally{await service.close();}
});
