/** Actual broker/RPC/installed Pi and Bernard extensions, exclusively fake local HTTP. */
import {test} from 'node:test';
import {createAttachmentSubject,createConfigLoader} from '../../../connect/webchat/lib/config.mjs';
import {createCatalog} from '../../../connect/webchat/lib/catalog.mjs';
import {createBrokerClient} from '../../../connect/webchat/lib/broker-client.mjs';
import {createWebchatServer} from '../../../connect/webchat/lib/server.mjs';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createConnection} from 'node:net';
import {createInterface} from 'node:readline';
import {spawn,execFileSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';

const repo=fileURLToPath(new URL('../../../',import.meta.url)).replace(/\/$/,'');
const defer=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
const until=async(fn)=>{const end=Date.now()+20000;while(!await fn()){assert(Date.now()<end,'synthetic stream/steer deadline');await new Promise(r=>setTimeout(r,10));}};
const stop=async child=>{if(!child||child.exitCode!==null||child.signalCode!==null)return;child.kill('SIGTERM');await new Promise(resolve=>{const timer=setTimeout(()=>child.kill('SIGKILL'),3000);child.once('exit',()=>{clearTimeout(timer);resolve();});});};

async function checkDirectWebchat(root,token,id,requests,finish,db){
 const authority=createAttachmentSubject(root),subject=authority(),config=createConfigLoader(root);
 const sender=createBrokerClient({loadConfig:config.load,acpSubject:subject,validateAcpSubject(){assert.equal(authority(),subject);}});
 const app=createWebchatServer({catalog:createCatalog(root,{attachmentSubject:subject}),sender,token,attachmentSubject:subject,instanceId:config.instanceId});
 const abort=new AbortController();let stream='',read;
 try{
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));const origin='http://127.0.0.1:'+app.server.address().port;
  const post=(path,body,cookie='')=>fetch(origin+path,{method:'POST',headers:{origin,cookie,'content-type':'application/json'},body:JSON.stringify(body)});
  const login=await post('/api/login',{token});assert.equal(login.status,200);const cookie=login.headers.get('set-cookie').split(';')[0];
  const get=async path=>(await fetch(origin+path,{headers:{cookie}})).json();await until(()=>sender.status().connected);
  const events=await fetch(origin+'/api/events',{headers:{cookie},signal:abort.signal});assert.equal(events.status,200);
  read=(async()=>{try{for await(const chunk of events.body)stream+=Buffer.from(chunk).toString();}catch(error){if(!abort.signal.aborted)throw error;}})();
  await until(()=>stream.includes('stream.snapshot'));
  const receipt=await post('/api/messages',{id,text:'合成问候'},cookie);assert.equal(receipt.status,200);assert.equal((await receipt.json()).message.id,id);
  await until(()=>requests.length===1&&stream.includes('model_working'));
  assert(requests[0].tools?.length);assert(!requests[0].tools.some(t=>['bernard_main_reply_mode','bernard_notify_owner'].includes(t.function.name)));
  const before=await get('/api/messages');assert(!before.messages.some(m=>m.role==='assistant'));assert(!JSON.stringify(before).includes('合成公开答复'));
  finish.resolve();await until(()=>stream.includes('reply.commit'));
  const after=await get('/api/messages');assert.deepEqual(after.messages.filter(m=>m.role==='assistant').map(m=>m.text),['合成公开答复']);
  assert(!stream.includes('合成公开答复'));assert(!stream.includes('writing_reply'));
  assert.equal(db.prepare('SELECT status FROM main_turns WHERE id=?').get(id).status,'delivered');assert.equal(requests.length,1);
 }finally{abort.abort();await read;await app.close();}
}

for(const outcome of ['direct','speak','silent','approve-failure','cancel'])test('actual RPC stream/steer '+outcome,async()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'stream-steer-'))),requests=[],first=defer(),second=defer(),clients=[];
 let child,db,log='';
 const model=createServer(async(req,res)=>{
  let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw);
  const index=requests.push(body);
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  const chunk=(delta,finish_reason=null)=>{if(!res.destroyed)res.write('data: '+JSON.stringify({id:'fake-'+index,object:'chat.completion.chunk',created:1,model:'synthetic',choices:[{index:0,delta,finish_reason}]})+'\n\n');};
  if(outcome==='direct'){
   chunk({role:'assistant',content:'合成公开答复'});await first.promise;chunk({},'stop');
  }else if(index===1){chunk({role:'assistant',content:'old public prefix'});await first.promise;chunk({content:' STALE LATE SUFFIX'});chunk({},'stop');}
  else if(index===2){chunk({role:'assistant',content:'fresh public prefix'});await second.promise;chunk({content:' final'});chunk({},'stop');}
  else {chunk({role:'assistant',content:'PRIVATE unbound review'});chunk({},'stop');}
  res.end('data: [DONE]\n\n');
 });
 await new Promise(r=>model.listen(0,'127.0.0.1',r));
 try{
  const values={BERNARD_BASE_URL:'http://127.0.0.1:'+model.address().port+'/v1',BERNARD_MODEL:'synthetic-other-role',BERNARD_MAIN_MODEL:'synthetic',BERNARD_API:'openai-completions',BERNARD_API_KEY:'fake-only',BERNARD_THINKING:'off',BERNARD_WEB_TOKEN:'fake-only',BERNARD_WEBCHAT_REPLY_PREVIEW:'1',BERNARD_FEISHU_ENABLED:'true',BERNARD_FEISHU_APP_ID:'fake-app',BERNARD_FEISHU_APP_SECRET:'fake-only',BERNARD_FEISHU_OWNER_OPEN_ID:'fake-owner',BERNARD_FEISHU_CHAT_ID:'fake-chat'};
  const python="import importlib.util,json,sys\nfrom pathlib import Path\ns=importlib.util.spec_from_file_location('launch',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m)\ne,c=m.prepare(Path(sys.argv[2]).resolve(),json.loads(sys.argv[3]));print(json.dumps(e))";
  const prepareEnv={...process.env};delete prepareEnv.BERNARD_CODEX_CONFIG;delete prepareEnv.BERNARD_MEM_MEMORY_ROOT;
  const env=JSON.parse(execFileSync('python3',['-B','-c',python,repo+'/core/launcher/main.py',root,JSON.stringify(values)],{encoding:'utf8',env:prepareEnv}));
  const webToken='synthetic-webchat-attachment-access-token';
  writeFileSync(join(root,'config/.env'),`BERNARD_WEBCHAT_TOKEN=${webToken}\n`,{mode:0o600});
  for(const name of ['ENVIRONMENT.md','SOUL.md','USER.md'])writeFileSync(join(root,'Bernard',name),'Synthetic isolated stream steer identity.\n');
  for(const key of ['BERNARD_RUN_ROOT','BERNARD_AGENT_STATE','BERNARD_MEM_MEMORY_ROOT','HOME','PI_CODING_AGENT_DIR'])assert(env[key]?.startsWith(root+'/')||env[key]===root,key);
  assert(!env.BERNARD_CODEX_CONFIG||env.BERNARD_CODEX_CONFIG.startsWith(root+'/'));
  const startBroker=()=>{
   child=spawn(process.execPath,['--experimental-strip-types',repo+'/core/agent/runtime/broker.ts'],{cwd:root,env:{...env,BERNARD_ROLE:'worker',BERNARD_MAIN_HISTORY_TOKEN:''},stdio:['ignore','pipe','pipe']});
   child.stdout.on('data',b=>log+=b);child.stderr.on('data',b=>log+=b);
  };
  const socket=join(root,'.bernard/agent/broker.sock');
  const rpc=data=>new Promise((resolve,reject)=>{const s=createConnection(socket);let raw='';s.on('connect',()=>s.write(JSON.stringify(data)+'\n'));s.on('error',reject);s.on('data',b=>{raw+=b;if(raw.includes('\n')){s.end();resolve(JSON.parse(raw.split('\n')[0]));}});});
  const waitForBroker=()=>until(async()=>{if(child.exitCode!==null)throw Error('fake broker exited: '+log);try{return (await rpc({op:'health'})).ok;}catch{return false;}});
  startBroker();await waitForBroker();
  db=new DatabaseSync(join(root,'.bernard/agent/tasks.sqlite'));
  const peer=async()=>{
   const s=createConnection(socket),frames=[];clients.push(s);createInterface({input:s}).on('line',line=>frames.push(JSON.parse(line)));
   await new Promise(r=>s.once('connect',r));s.write(JSON.stringify({op:'conversation',version:1,project:'bernard',channel:'webchat:bernard',token:env.BERNARD_MAIN_INGRESS_TOKEN,stream:'main.v1'})+'\n');await until(()=>frames.some(f=>f.kind==='ready'));
   const command=async(method,params={})=>{const id=randomUUID();s.write(JSON.stringify({id,method,params})+'\n');await until(()=>frames.some(f=>f.id===id));const reply=frames.find(f=>f.id===id);assert.equal(reply.ok,true,JSON.stringify(reply));return reply.data;};
   return {frames,command};
  };
  if(outcome==='direct'){await checkDirectWebchat(root,webToken,randomUUID(),requests,first,db);return;}
  const a=await peer(),b=await peer(),id=randomUUID();
  assert.equal(a.frames.find(frame=>frame.kind==='ready')?.web_attachments,true);
  const subject=createAttachmentSubject(root)();assert(subject);
  const events=()=>a.frames.filter(f=>f.kind==='main.stream').map(f=>f.data);
  await a.command('submit',{request_id:id,subject,text:'SYNTHETIC ROOT'});
  await until(()=>requests.length===1&&events().some(e=>e.state==='model_working'));assert(!JSON.stringify(events()).includes('old public prefix'));
  assert.equal(Number(db.prepare('SELECT approved FROM main_turns WHERE id=?').get(id).approved),0);
  const append=randomUUID(),receipt=await a.command('submit',{request_id:append,subject,text:'SYNTHETIC APPEND'});
  assert.equal(receipt.steering.version,2);assert.equal(receipt.steering.execution_id,id);
  await until(()=>events().some(e=>e.event==='run.state'&&e.input_version===2));
  const c=await peer();const snapshot=c.frames.find(f=>f.data?.event==='stream.snapshot').data;
  assert.equal(snapshot.current.input_version,2);assert.equal(snapshot.current.draft,undefined);
  let review;
  if(outcome==='silent'){
   review=await rpc({op:'main_event',token:env.BERNARD_MAIN_INGRESS_TOKEN,event:{notification_id:randomUUID(),project:'bernard',session_key:'webchat:bernard',message:'PRIVATE queued review',kind:'completed'}});
   assert(review.ok);
  }
  first.resolve();
  await until(()=>requests.length===2&&events().some(e=>e.input_version===2&&e.state==='model_working'));
  if(outcome==='approve-failure')db.exec("CREATE TRIGGER synthetic_approval_failure BEFORE UPDATE OF approved ON main_turns WHEN NEW.approved>0 BEGIN SELECT RAISE(ABORT,'synthetic approval failed'); END");
  if(outcome==='cancel')await a.command('cancel',{request_id:id,subject,execution_id:id,runtime_epoch:snapshot.runtime_epoch});
  second.resolve();
  await until(()=>['delivered','suppressed','failed','cancelled'].includes(db.prepare('SELECT status FROM main_turns WHERE id=?').get(id).status));
  const row=db.prepare('SELECT * FROM main_turns WHERE id=?').get(id),run=db.prepare('SELECT * FROM main_input_executions WHERE execution_id=?').get(id);
  assert.equal(run.version,2);
  for(const request of [requests[0],requests[1]]){assert(request.tools?.length);assert(!request.tools.some(t=>['bernard_main_reply_mode','bernard_notify_owner'].includes(t.function.name)));}
  assert(JSON.stringify(requests[1].messages).includes('SYNTHETIC APPEND'));
  const published=JSON.stringify(events());assert(!published.includes('PRIVATE'));assert(!published.includes('STALE LATE SUFFIX'));assert(!published.includes('old public prefix'));assert(!published.includes('fresh public prefix'));
  const sequence=events().filter(e=>e.event!=='stream.snapshot').map(e=>e.seq);assert.deepEqual(sequence,[...sequence].sort((x,y)=>x-y));
  if(['speak','silent'].includes(outcome)){
   assert(Number(row.approved)>0);assert.equal(run.sealed,1);assert.equal(run.covered,2);assert.equal(run.consumed,2);
   const decision=JSON.parse(row.payload).decision;assert.equal(decision.send,true);assert.equal(row.result,'fresh public prefix final');
   await until(()=>b.frames.some(f=>f.data?.event==='reply.commit'&&f.data.input_version===2));
   if(review){
    await until(()=>db.prepare("SELECT 1 FROM main_turns WHERE kind='review' AND status='suppressed' AND approved>0").get());
    const event=db.prepare("SELECT payload,result FROM main_turns WHERE kind='review'").get();
    assert.equal(JSON.parse(event.payload).decision.send,false);assert.equal(event.result,null);
    assert.equal(requests.length,3);assert(!JSON.stringify(events()).includes('PRIVATE'));
   }
  }else {assert.equal(row.approved,0);assert.equal(row.status,outcome==='cancel'?'cancelled':'failed');assert(!events().some(e=>e.event==='reply.commit'));await until(()=>events().some(e=>e.event==='reply.invalidate'&&e.state===(outcome==='cancel'?'cancelled':'failed')));}
 }catch(error){throw new Error('synthetic requests='+requests.length+'; states='+JSON.stringify(db?.prepare('SELECT status,error FROM main_turns').all())+'; local diagnostic='+log,{cause:error});}
 finally{first.resolve();second.resolve();clients.forEach(s=>s.destroy());await stop(child);db?.close();model.closeAllConnections();await new Promise(r=>model.close(r));}
});
