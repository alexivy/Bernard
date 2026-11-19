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
  const runner={async state(){return {};},async control(){return {data:{}};},async close(){},async run(command,event){
    calls++;event({type:'agent_start'});if(calls===1)await gate;
    const text=command.message.includes('[BERNARD_MAIN_EVENT]')?'合成后台结果':'合成回复：第一次输入';
    event({type:'agent_end',messages:[{role:'assistant',content:[{type:'text',text}],stopReason:'stop'}]});return text;
  }};
  const ingress=new MainIngress({root,db,token,project:'bernard',routes:[{channel:'webchat:bernard',origin:'webchat:bernard',delivery:'catalog'}],runner,prepare(){},deliver:async()=>{externalDeliveries++;throw Error('pcon must not receive Webchat output');}});
  const native=createServer(socket=>{socket.on('error',()=>{});const first=createInterface({input:socket});first.once('line',line=>{first.close();ingress.attach(socket,JSON.parse(line));});});
  await new Promise(resolve=>native.listen(path,resolve));
  const loadConfig=()=>({project:'bernard',channel:'webchat:bernard',broker_socket:path,ingress_token:token});
  let app;
  async function start(){
    const sender=createBrokerClient({loadConfig,retryMs:10});
    app=createWebchatServer({catalog:createCatalog(root),sender,instanceId:'synthetic-e2e',token:'synthetic-browser-access-token-00000000'});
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
    ingress.enqueue({notification_id:'synthetic-background',project:'bernard',session_key:'webchat:bernard',kind:'completed',message:'合成内部事实'});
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

test('branch activity uses live work and separately approved same-source text, with session-bound terminal continuity',async()=>{
  const root=mkdtempSync(join(tmpdir(),'bernard-webchat-activity-'));
  const store=new TaskStore(join(root,'.bernard/agent/tasks.sqlite'),root,root),{db}=store;
  const path=join(root,'.bernard/agent/broker.sock'),token='synthetic-branch-activity-capability';
  const owner={role:'front',project:'bernard',channel:'webchat:bernard'};
  const review=Promise.withResolvers(),worker=Promise.withResolvers(),completed=Promise.withResolvers();
  let waiting=false,reviewStarted=false;
  const runner={async state(){return {};},async control(){return {};},async close(){},async run(){reviewStarted=true;await review.promise;return 'Approved task update';}};
  const ingress=new MainIngress({root,db,token,project:owner.project,routes:[{channel:owner.channel,origin:owner.channel,delivery:'catalog'}],runner,prepare(){},async deliver(){throw Error('not a catalog delivery');}});
  const controller=new Controller(store,()=>worker.promise,1);
  ingress.setBranchActivity(createBranchActivity(db,()=>controller.executingTasks(),()=>waiting));
  const native=createServer(socket=>{socket.on('error',()=>{});const first=createInterface({input:socket});first.once('line',line=>{first.close();ingress.attach(socket,JSON.parse(line));});});
  await new Promise(resolve=>native.listen(path,resolve));
  let config={project:owner.project,channel:owner.channel,broker_socket:path,ingress_token:token};
  const app=createWebchatServer({catalog:createCatalog(root),sender:createBrokerClient({loadConfig:()=>config,retryMs:10}),instanceId:'synthetic-activity',token:'synthetic-browser-access-token-00000000'});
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
    const bind=db.prepare('INSERT INTO task_origins VALUES(?,?)');
    bind.run(task.id,JSON.stringify(owner));bind.run(queued.id,JSON.stringify(owner));
    const claimed={id:task.id,revision:task.revision};
    // Mark the visible task as the oldest so it claims the only slot.
    db.prepare('UPDATE tasks SET created=0 WHERE id=?').run(task.id);
    controller.kick();
    assert.equal(store.get(task.id).status,'running');assert.equal((await get(cookie)).count,0);
    worker.resolve({sessionFile:'synthetic-session',appliedRevision:0,run:()=>completed.promise,async abort(){},dispose(){}});
    await wait(()=>[...controller.executingTasks()].some(row=>row.id===claimed.id));
    assert.deepEqual((await get(cookie)).rows,[]);assert.equal((await get(cookie)).count,1);
    const {rows:[row]}=await get(cookie,'?panel=open');
    assert.deepEqual(row,{key:row.key,title:'Visible title',status:'running',update:null});
    const watch='?panel=open&watch='+row.key;
    waiting=true;assert.equal((await get(cookie,watch)).count,0);assert.deepEqual((await get(cookie,watch)).rows,[]);waiting=false;
    ingress.enqueue({notification_id:'synthetic-task-update',project:owner.project,session_key:owner.channel,kind:'progress',task_id:task.id,task_revision:task.revision,message:'Raw branch report to exclude'});
    await wait(()=>reviewStarted);
    assert.equal((await get(cookie,watch)).rows[0].update,null);
    review.resolve();
    await wait(()=>db.prepare("SELECT 1 FROM execution_contexts WHERE mode='review' AND run_status='completed'").get());
    const approved=(await get(cookie,watch)).rows[0].update;
    assert.equal(approved.text,'Approved task update');assert.ok(Number.isFinite(Date.parse(approved.at)));
    assert.equal((await get(otherSession,watch)).rows[0].update,null);
    // Neither an unrelated authorized review nor approved text on another
    // source may be attached just because its task title is visible here.
    for(const [index,source] of [{task_revision:task.revision+1},{project:'other-project'},{session_key:'feishu:synthetic'}].entries()){
      const id='synthetic-unrelated-review-'+index;
      ingress.executionContexts.create(id,owner,'review');
      db.prepare("UPDATE execution_contexts SET run_status='completed',ended=? WHERE id=?").run(Date.now(),id);
      db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created,approved) VALUES(?,?,'review',?,'delivered',?,?)")
        .run(id,owner.channel,JSON.stringify({notice:{task_id:task.id,task_revision:task.revision,project:owner.project,session_key:owner.channel,kind:'progress',...source},decision:{send:true,message:'Unrelated approved update'}}),Date.now(),100+index);
    }
    assert.deepEqual((await get(cookie,watch)).rows[0].update,approved);
    const changeOwner=db.prepare('UPDATE task_origins SET origin=? WHERE task_id=?');
    changeOwner.run(JSON.stringify({...owner,project:'other-project'}),task.id);
    assert.equal((await get(cookie,watch)).count,0);assert.deepEqual((await get(cookie,watch)).rows,[]);
    changeOwner.run(JSON.stringify(owner),task.id);
    // Completion retains the expanded item only with the original observation.
    db.prepare('UPDATE tasks SET status=? WHERE id=?').run('paused',queued.id);
    completed.resolve('Private result file body');await controller.idle();
    assert.equal((await get(cookie,watch)).count,0);
    assert.deepEqual((await get(cookie,watch)).rows,[{...row,status:'completed',update:approved}]);
    assert.deepEqual((await get(cookie,'?panel=open')).rows,[]);
    assert.deepEqual((await get(otherSession,watch)).rows,[]);
    db.prepare('UPDATE task_origins SET origin=? WHERE task_id=?').run(JSON.stringify({...owner,channel:'feishu:synthetic'}),task.id);
    assert.deepEqual((await get(cookie,watch)).rows,[]);
    config={...config,ingress_token:'rotated-synthetic-capability'};
    assert.equal((await request(cookie,watch)).status,503);
  }finally{
    review.resolve();worker.resolve({sessionFile:'synthetic-session',appliedRevision:0,run:()=>completed.promise,async abort(){},dispose(){}});completed.resolve('Synthetic result');
    await app.close();await ingress.close();await new Promise(resolve=>native.close(resolve));await controller.close();
  }
});
