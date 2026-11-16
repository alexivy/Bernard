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
    // Losing the browser response is safe: the same sender UUID returns the first durable prompt.
    const repeated=await (await browser.post(request,'后来的正文不替换原消息')).json();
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
