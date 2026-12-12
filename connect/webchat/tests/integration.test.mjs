import {mockMainPublication} from '../../../core/agent/tests/mock-main-publication.ts';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:net';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {MainIngress} from '../../../core/agent/runtime/main-ingress.ts';
import {createBranchActivity} from '../../../core/agent/runtime/branch-activity.ts';
import {resolveRuntimeSnapshot} from '../../../core/agent/runtime/runtime-profiles.ts';
import {Controller} from '../../../core/agent/src/controller.ts';
import {TaskStore} from '../../../core/agent/src/store.ts';
import {createCatalog} from '../lib/catalog.mjs';
import {createBrokerClient} from '../lib/broker-client.mjs';
import {createWebchatServer} from '../lib/server.mjs';

const wait=async check=>{const end=Date.now()+5000;while(!await check()){if(Date.now()>end)throw Error('synthetic integration deadline');await new Promise(resolve=>setTimeout(resolve,10));}};
test('real ingress survives lost Webchat HTTP response, gateway restart and offline background result without rerunning input',async()=>{
  const root=mkdtempSync(join(tmpdir(),'bernard-webchat-e2e-'));mkdirSync(join(root,'.bernard/agent'),{recursive:true});
  const db=new DatabaseSync(join(root,'.bernard/agent/tasks.sqlite'));db.exec('PRAGMA journal_mode=WAL;');
  const token='synthetic-webchat-ingress-token-123456',path=join(root,'.bernard/agent/broker.sock');
  let calls=0,externalDeliveries=0,release;const gate=new Promise(resolve=>{release=resolve;});
  const subject='a'.repeat(64);let binding;
  const runner={async state(){return {};},async control(){return {data:{}};},async close(){},async run(command,event){
    calls++;event({type:'agent_start'});if(calls===1)await gate;
    const text=command.message.includes('[BERNARD_MAIN_EVENT]')?'合成后台结果':'合成回复：第一次输入';
    event({type:'agent_end',messages:[{role:'assistant',content:[{type:'text',text}],stopReason:'stop'}]});return mockMainPublication(ingress,binding,text);
  }};
  const ingress=new MainIngress({root,db,token,project:'bernard',routes:[{channel:'webchat:bernard',origin:'webchat:bernard',delivery:'catalog'}],webInput:{authority:()=>({subject})},runner,prepare(_r,_p,turn){binding=turn.execution;ingress.executionContexts.assembled(binding.id,'fixture-main',binding.id,true);},deliver:async()=>{externalDeliveries++;throw Error('pcon must not receive Webchat output');}});
  const native=createServer(socket=>{socket.on('error',()=>{});const first=createInterface({input:socket});first.once('line',line=>{first.close();ingress.attach(socket,JSON.parse(line));});});
  await new Promise(resolve=>native.listen(path,resolve));
  const loadConfig=()=>({project:'bernard',channel:'webchat:bernard',broker_socket:path,ingress_token:token});
  let app;
  async function start(){
    const sender=createBrokerClient({loadConfig,retryMs:10});
    app=createWebchatServer({catalog:createCatalog(root,{attachmentSubject:subject}),attachmentSubject:subject,sender,instanceId:'synthetic-e2e',token:'synthetic-browser-access-token-00000000'});
    await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
    const url='http://127.0.0.1:'+app.server.address().port;
    const response=await fetch(url+'/api/login',{method:'POST',headers:{origin:url,'content-type':'application/json'},body:JSON.stringify({token:app.token})});
    const cookie=response.headers.get('set-cookie').split(';')[0];
    const get=async suffix=>(await fetch(url+suffix,{headers:{cookie}})).json();
    const post=(id,text)=>fetch(url+'/api/messages',{method:'POST',headers:{origin:url,cookie,'content-type':'application/json'},body:JSON.stringify({id,text})});
    return {url,cookie,get,post};
  }
  try{
    let browser=await start();
    await wait(async()=>(await browser.get('/api/health')).connection.connected);
    const request=randomUUID(),receipt=await browser.post(request,'第一次输入');assert.equal(receipt.status,200);
    assert.equal((await receipt.json()).message.id,request);
    await wait(()=>calls===1);
    const firstPage=await browser.get('/api/messages');assert(firstPage.messages.some(m=>m.id===request));
    // A lost response retries the exact normalized input; UUID reuse cannot replace it.
    const changed=await browser.post(request,'后来的正文不替换原消息');
    assert.equal(changed.status,409);assert.equal((await changed.json()).code,'WEBCHAT_REQUEST_CONFLICT');
    const repeated=await (await browser.post(request,'第一次输入')).json();
    assert.equal(repeated.message.text,'第一次输入');assert.equal(calls,1);
    await app.close();release();
    await wait(()=>Number(db.prepare('SELECT approved FROM main_turns WHERE id=?').get(request)?.approved)>0);
    // No browser and no Webchat process are running when a background result is approved.
    const task=randomUUID();db.prepare('INSERT INTO execution_tasks(context_id,task_id,revision) VALUES(?,?,1)').run(request,task);
    ingress.enqueue({task_id:task,task_revision:1,notification_id:'synthetic-background',project:'bernard',session_key:'webchat:bernard',kind:'completed',message:'合成内部事实'});
    await wait(()=>calls===2&&db.prepare("SELECT 1 FROM main_turns WHERE kind='review' AND approved>0").get());
    browser=await start();
    const recovered=await browser.get('/api/messages');
    assert(recovered.messages.some(m=>m.role==='assistant'&&m.text==='合成回复：第一次输入'));
    assert(recovered.messages.some(m=>m.role==='assistant'&&m.text==='合成后台结果'));
    assert(!JSON.stringify(recovered).includes('合成内部事实'));
    const receiptAfterRestart=await (await browser.post(request,'第一次输入')).json();assert.equal(receiptAfterRestart.message.id,request);assert.equal(calls,2);
    // A second tab is only another HTTP reader, not another native main or bridge client.
    const [tabA,tabB]=await Promise.all([browser.get('/api/messages'),browser.get('/api/messages')]);
    assert.deepEqual(tabA.messages,tabB.messages);assert.equal(calls,2);
    const delta=await browser.get('/api/messages?after='+encodeURIComponent(recovered.cursor));assert.equal(delta.messages.length,0);
    assert.equal(externalDeliveries,0);
    assert.deepEqual(db.prepare('SELECT status,attempts FROM main_turns').all().map(row=>({...row})),[
      {status:'delivered',attempts:0},{status:'delivered',attempts:0},
    ]);
  }finally{release();await app?.close();await ingress.close();await new Promise(resolve=>native.close(resolve));db.close();}
});

test('branch activity reports explicit unknown and not reported runtime fields when no immutable snapshot exists',()=>{
  const root=mkdtempSync(join(tmpdir(),'bernard-webchat-runtime-missing-')),store=new TaskStore(join(root,'tasks.sqlite'),root,root),{db}=store;
  try{
    db.exec(`CREATE TABLE main_turns(id TEXT PRIMARY KEY,route TEXT,kind TEXT,payload TEXT,status TEXT,created INTEGER,approved INTEGER DEFAULT 0);
      CREATE TABLE execution_contexts(id TEXT PRIMARY KEY,ended INTEGER,mode TEXT,run_status TEXT,origin TEXT);
      CREATE TABLE IF NOT EXISTS execution_tasks(context_id TEXT,task_id TEXT,revision INTEGER,PRIMARY KEY(context_id,task_id,revision));`);
    const [task]=store.dispatch([{op:'start',title:'Missing runtime',instruction:'Synthetic requirement'}]);
    const front={role:'front',project:'bernard',channel:'webchat:bernard'},subject='c'.repeat(64);
    db.prepare('INSERT INTO task_origins VALUES(?,?)').run(task.id,JSON.stringify(front));
    db.prepare("INSERT INTO execution_contexts(id,mode,origin) VALUES('ctx-missing','user',?)").run(JSON.stringify(front));
    db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created) VALUES('ctx-missing','webchat:bernard','prompt',?,'delivered',1)").run(JSON.stringify({webSubject:subject}));
    db.prepare('INSERT INTO execution_tasks VALUES(?,?,?)').run('ctx-missing',task.id,task.revision);
    assert(store.claim(task.id,task.revision));
    const read=createBranchActivity(db,()=>false);
    const row=read({project:'bernard',channel:'webchat:bernard',session:'synthetic-session',subject},true,[]).rows[0];
    assert.deepEqual(row.runtime,{executor:'unknown',model:'not reported',reasoning:'not reported',reasoning_semantics:'not_reported'});
  }finally{store.close();}
});

test('branch activity uses live work and separately approved same-source text, with session-bound terminal continuity',async()=>{
  const root=mkdtempSync('/tmp/bwa-');
  const store=new TaskStore(join(root,'.bernard/agent/tasks.sqlite'),root,root),{db}=store;
  const path=join(root,'.bernard/agent/broker.sock'),token='synthetic-branch-activity-capability';
  const owner={role:'front',project:'bernard',channel:'webchat:bernard'};
  const review=Promise.withResolvers(),worker=Promise.withResolvers(),completed=Promise.withResolvers();
  let waiting=false,reviewStarted=false;
  const subject='b'.repeat(64);let binding,turnInfo;
  const runner={async state(){return {};},async control(){return {};},async close(){},async run(){if(turnInfo.mode==='user')return mockMainPublication(ingress,binding,'Task accepted');reviewStarted=true;await review.promise;return mockMainPublication(ingress,binding,'Approved task update');}};
  const ingress=new MainIngress({root,db,token,project:owner.project,routes:[{channel:owner.channel,origin:owner.channel,delivery:'catalog'}],webInput:{authority:()=>({subject})},runner,prepare(_r,_p,turn){turnInfo=turn;binding=turn.execution;ingress.executionContexts.assembled(binding.id,'fixture-main',binding.id,true);},async deliver(){throw Error('not a catalog delivery');}});
  const controller=new Controller(store,()=>worker.promise,1);
  ingress.setBranchActivity(createBranchActivity(db,()=>waiting));
  const native=createServer(socket=>{socket.on('error',()=>{});const first=createInterface({input:socket});first.once('line',line=>{first.close();ingress.attach(socket,JSON.parse(line));});});
  await new Promise(resolve=>native.listen(path,resolve));
  let config={project:owner.project,channel:owner.channel,broker_socket:path,ingress_token:token};
  const sender=createBrokerClient({loadConfig:()=>config,retryMs:10});
  const app=createWebchatServer({catalog:createCatalog(root,{attachmentSubject:subject}),attachmentSubject:subject,sender,instanceId:'synthetic-activity',token:'synthetic-browser-access-token-00000000'});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const url='http://127.0.0.1:'+app.server.address().port;
  const request=async(cookie,query='')=>fetch(url+'/api/branch-activity'+query,{headers:cookie?{cookie}:{}});
  const get=async(cookie,query)=>{
    const response=await request(cookie,query);assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');return response.json();
  };
  const login=async()=>{
    const response=await fetch(url+'/api/login',{method:'POST',headers:{origin:url,'content-type':'application/json'},body:JSON.stringify({token:app.token})});
    assert.equal(response.status,200);return response.headers.get('set-cookie').split(';')[0];
  };
  try{
    assert.equal((await request()).status,401);
    const cookie=await login(),otherSession=await login();
    await wait(async()=>(await (await fetch(url+'/api/health',{headers:{cookie}})).json()).connection.connected);
    const [task,queued]=store.dispatch(['Visible title','Queued title'].map(title=>({op:'start',title,instruction:'Private instructions'})));
    const runtime=resolveRuntimeSnapshot({version:1,defaults:{},profiles:{},catalog_digest:'synthetic-runtime'},
      {model:'claude-opus-synthetic',reasoning_level:'high'},'claude-code',{binding_revision:task.revision,operation_revision:'synthetic-operation'});
    db.prepare('INSERT INTO task_executors VALUES(?,?)').run(task.id,'claude-code');
    db.prepare('INSERT INTO task_runtime_snapshots VALUES(?,?,?,?,?)').run(task.id,task.revision,'claude-code',JSON.stringify(runtime),Date.now());
    const bind=db.prepare('INSERT INTO task_origins VALUES(?,?)');
    bind.run(task.id,JSON.stringify(owner));bind.run(queued.id,JSON.stringify(owner));
    const parent=randomUUID(),submission=await fetch(url+'/api/messages',{method:'POST',headers:{origin:url,cookie,'content-type':'application/json'},body:JSON.stringify({id:parent,text:'Synthetic parent input'})});
    assert.equal(submission.status,200);await wait(()=>Number(ingress.status(parent)?.approved)>0);
    db.prepare('INSERT INTO execution_tasks(context_id,task_id,revision) VALUES(?,?,?)').run(parent,task.id,task.revision);
    const claimed={id:task.id,revision:task.revision};
    // Mark the visible task as the oldest so it claims the only slot.
    db.prepare('UPDATE tasks SET created=0 WHERE id=?').run(task.id);
    controller.kick();
    assert.equal(store.get(task.id).status,'running');assert.equal((await get(cookie)).count,1);assert.deepEqual((await get(cookie)).rows,[]);
    worker.resolve({sessionFile:'synthetic-session',appliedRevision:0,run:()=>completed.promise,async abort(){},dispose(){}});
    await wait(()=>[...controller.executingTasks()].some(row=>row.id===claimed.id));
    assert.deepEqual((await get(cookie)).rows,[]);assert.equal((await get(cookie)).count,1);
    const {rows:[row]}=await get(cookie,'?panel=open');assert.equal(row.display_state,'running');
    assert.equal(row.title,'Visible title');assert.equal(row.status,'running');
    assert.deepEqual(row.runtime,{executor:'claude-code',model:'claude-opus-synthetic',reasoning:'high',reasoning_semantics:'frozen_configured'});
    assert.equal(row.latest.activity.category,'activity');assert.equal(row.latest.activity.visibility,'current_user');assert.equal(row.latest.activity.revision,task.revision);
    assert.equal(row.latest.activity.branch_id,task.id);assert.equal(row.latest.activity.instance_id,'synthetic-activity');assert.equal(row.latest.activity.display_text,'Branch 正在执行任务');
    assert.equal(row.latest.human_text,null);
    const watch='?panel=open&watch='+row.key;
    waiting=true;{const w=await get(cookie,watch);assert.equal(w.count,0);assert.equal(w.counts.attention,1);assert.equal(w.rows[0].display_state,'waiting_confirm');}waiting=false;
    ingress.enqueue({notification_id:'synthetic-task-update',project:owner.project,session_key:owner.channel,kind:'progress',task_id:task.id,task_revision:task.revision,message:'Raw branch report to exclude'});
    await wait(()=>reviewStarted);
    const pendingReview=(await get(cookie,watch)).rows[0].latest;
    assert.equal(pendingReview.activity.display_text,'Branch 提交了新的进展，等待 main 审阅');assert.equal(pendingReview.human_text,null);
    assert.doesNotMatch(JSON.stringify(pendingReview),/Raw branch report to exclude|Private result file body/);
    review.resolve();
    await wait(()=>db.prepare("SELECT 1 FROM execution_contexts WHERE mode='review' AND run_status='completed'").get());
    const approved=(await get(cookie,watch)).rows[0].latest.human_text;
    assert.equal(approved.category,'human_text');assert.equal(approved.visibility,'current_user');assert.equal(approved.instance_id,'synthetic-activity');assert.equal(approved.display_text,'Approved task update');assert.equal(approved.revision,task.revision);assert.ok(Number.isFinite(Date.parse(approved.created_at)));
    assert.equal((await get(otherSession,watch)).rows[0].latest.human_text.display_text,'Approved task update');
    // Neither an unrelated authorized review nor approved text on another
    // source may be attached just because its task title is visible here.
    for(const [index,source] of [{task_revision:task.revision+1},{project:'other-project'},{session_key:'feishu:synthetic'}].entries()){
      const id='synthetic-unrelated-review-'+index;
      ingress.executionContexts.create(id,owner,'review');
      db.prepare("UPDATE execution_contexts SET run_status='completed',ended=? WHERE id=?").run(Date.now(),id);
      db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created,approved) VALUES(?,?,'review',?,'delivered',?,?)")
        .run(id,owner.channel,JSON.stringify({notice:{task_id:task.id,task_revision:task.revision,project:owner.project,session_key:owner.channel,kind:'progress',...source},decision:{send:true,message:'Unrelated approved update'}}),Date.now(),100+index);
    }
    assert.deepEqual((await get(cookie,watch)).rows[0].latest.human_text,approved);
    const changeOwner=db.prepare('UPDATE task_origins SET origin=? WHERE task_id=?');
    changeOwner.run(JSON.stringify({...owner,project:'other-project'}),task.id);
    assert.equal((await get(cookie,watch)).count,0);assert.deepEqual((await get(cookie,watch)).rows,[]);
    changeOwner.run(JSON.stringify(owner),task.id);
    // Completion retains the expanded item only with the original observation.
    db.prepare('UPDATE tasks SET status=? WHERE id=?').run('paused',queued.id);
    completed.resolve('Private result file body');await controller.idle();
    assert.equal((await get(cookie,watch)).count,0);
    const terminal=(await get(cookie,watch)).rows[0];assert.equal(terminal.status,'completed');
    assert.equal(terminal.latest.activity.display_text,'Branch 已完成执行，等待 main 审阅');assert.deepEqual(terminal.latest.human_text,approved);
    assert.doesNotMatch(JSON.stringify(terminal),/Private result file body|Raw branch report to exclude/);
    // Terminal rows now come from the server-side recent window, with no client watch key needed, and survive closing and reopening.
    assert.equal((await get(cookie,'?panel=open')).rows.find(item=>item.key===terminal.key).display_state,'completed');
    store.dispatch([{op:'cancel',task_id:task.id}]);
    const cancelled=(await get(cookie,watch)).rows[0];assert.equal(cancelled.status,'cancelled');assert.equal(cancelled.latest.activity.action,'cancelled');assert.equal(cancelled.latest.activity.display_text,'Branch 已停止');assert.deepEqual(cancelled.latest.human_text,approved);
    store.dispatch([{op:'update',task_id:task.id,instruction:'Synthetic next revision'}]);
    // The next revision is queued and carries no linked evidence of its own: the newest linked revision still proves the audience.
    assert.equal((await get(cookie,'?panel=open')).rows.filter(item=>item.key.startsWith(task.id)).map(item=>item.display_state).join(),'queued');
    db.prepare('UPDATE task_origins SET origin=? WHERE task_id=?').run(JSON.stringify({...owner,channel:'feishu:synthetic'}),task.id);
    assert.equal((await get(cookie,'?panel=open')).rows.filter(item=>item.key.startsWith(task.id)).length,0);
    // Query validation: legacy panel/watch stay valid, detail/limit need a well-formed key, nothing else is accepted.
    store.dispatch([{op:'update',task_id:task.id,instruction:'Synthetic detail revision'}]);
    db.prepare('UPDATE task_origins SET origin=? WHERE task_id=?').run(JSON.stringify(owner),task.id);
    const open=(await get(cookie,'?panel=open')),mine=open.rows.find(item=>item.key.startsWith(task.id));
    assert.ok(mine);assert.deepEqual(Object.keys(open).sort(),['count','counts','epoch','rows','version']);
    const detailUrl=(key,extra='')=>'?panel=open&detail='+encodeURIComponent(key)+extra;
    const detail=await get(cookie,detailUrl(mine.key,'&limit=20'));
    assert.equal(detail.key,mine.key);assert.ok(Array.isArray(detail.events));assert.ok(detail.events.length<=20);
    for(const event of detail.events)assert.deepEqual(Object.keys(event).sort(),['action','created_at','display_text','event_id','order']);
    assert.doesNotMatch(JSON.stringify(detail),/Private result file body|Raw branch report to exclude|Synthetic detail revision|task_id/);
    const forged=mine.key.slice(0,-1)+(mine.key.endsWith('A')?'B':'A'),unknown='00000000-0000-4000-8000-000000000000.1.AAAAAAAAAAAAAAAAAAAAAA';
    const bodies=new Set();
    for(const query of [detailUrl(forged),detailUrl(unknown)]){const response=await request(cookie,query);assert.equal(response.status,503);bodies.add(await response.text());}
    assert.equal(bodies.size,1);
    assert.equal((await request(otherSession,detailUrl(mine.key))).status,503);
    for(const query of ['?detail='+encodeURIComponent(mine.key),detailUrl('nope'),detailUrl(mine.key,'&limit=21'),detailUrl(mine.key,'&limit=0'),detailUrl(mine.key,'&limit=1&limit=2'),'?panel=open&limit=5','?panel=open&bogus=1',detailUrl(mine.key,'&watch='+mine.key)])
      assert.equal((await request(cookie,query)).status,400,query);
    config={...config,ingress_token:'rotated-synthetic-capability'};
    assert.equal((await request(cookie,watch)).status,503);
  }finally{
    review.resolve();worker.resolve({sessionFile:'synthetic-session',appliedRevision:0,run:()=>completed.promise,async abort(){},dispose(){}});completed.resolve('Synthetic result');
    await app.close();await ingress.close();await new Promise(resolve=>native.close(resolve));await controller.close();
  }
});

test('a branch change signal reaches Webchat subscribers as one coalesced catalog.changed frame with branch:true and no identity',async()=>{
  const root=mkdtempSync('/tmp/bwb-');
  mkdirSync(join(root,'.bernard/agent'),{recursive:true});
  const store=new TaskStore(join(root,'.bernard/agent/tasks.sqlite'),root,root),{db:handle}=store;
  const path=join(root,'.bernard/agent/broker.sock'),token='synthetic-branch-signal-capability',owner={role:'front',project:'bernard',channel:'webchat:bernard'};
  const subject='e'.repeat(64);
  const runner={async state(){return {};},async control(){return {};},async close(){},async run(){return {};}};
  const ingress=new MainIngress({root,db:handle,token,project:owner.project,routes:[{channel:owner.channel,origin:owner.channel,delivery:'catalog'}],webInput:{authority:()=>({subject})},runner,prepare(){},async deliver(){return {}}});
  const native=createServer(socket=>{socket.on('error',()=>{});const first=createInterface({input:socket});first.once('line',line=>{first.close();ingress.attach(socket,JSON.parse(line));});});
  await new Promise(resolve=>native.listen(path,resolve));
  const sender=createBrokerClient({loadConfig:()=>({project:owner.project,channel:owner.channel,broker_socket:path,ingress_token:token}),retryMs:10});
  const frames=[];
  try{
    await wait(()=>sender.status().connected);
    const off=sender.subscribe(frame=>frames.push(frame));
    const baseline=frames.at(-1).seq;
    for(let index=0;index<20;index++)ingress.branchChanged();
    await wait(()=>frames.some(frame=>frame.event==='catalog.changed'));
    await new Promise(resolve=>setTimeout(resolve,350));
    const changed=frames.filter(frame=>frame.event==='catalog.changed');
    assert.equal(changed.length,1);assert.equal(changed[0].branch,true);assert.equal(changed[0].seq,baseline+1);
    assert.deepEqual(Object.keys(changed[0]).sort(),['branch','event','runtime_epoch','seq']);
    off();
  }finally{await sender.close();await ingress.close();await new Promise(resolve=>native.close(resolve));store.close();}
});
