import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer as httpServer} from 'node:http';
import {createConnection} from 'node:net';
import {createInterface} from 'node:readline';
import {spawn,execFileSync} from 'node:child_process';
import {realpathSync,mkdtempSync,mkdirSync,writeFileSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';

const repo=fileURLToPath(new URL('../../../',import.meta.url)).replace(/\/$/,'');
const defer=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
const until=async(fn)=>{const end=Date.now()+30000;while(!await fn()){assert(Date.now()<end,'synthetic test deadline');await new Promise(r=>setTimeout(r,10));}};
const stop=async child=>{if(!child||child.exitCode!==null||child.signalCode!==null)return;child.kill('SIGTERM');await new Promise(resolve=>{const timer=setTimeout(()=>child.kill('SIGKILL'),3000);child.once('exit',()=>{clearTimeout(timer);resolve();});});};

test('actual broker → RPC Pi 1.5 → own extension steers the same run, refreshes actions and preserves other channels/review',async()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'rpc-steer-'))),requests=[],gate=defer(),clients=[];let child,db,log='',deliveries=0;
 const model=httpServer(async(req,res)=>{
  let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw),index=requests.push(body);
  if(index===2)await gate.promise;
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  const chunk=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'synthetic-'+index,object:'chat.completion.chunk',created:1,model:'synthetic',choices:[{index:0,delta,finish_reason}]})+'\n\n');
  if(index===1||index===3){
   const actions=index===1?{team_messages:[{background:'synthetic old staged action',message:'synthetic old staged action'}]}:{};
   chunk({role:'assistant',tool_calls:[{index:0,id:'synthetic-action-'+index,type:'function',function:{name:'bernard_main_actions',arguments:JSON.stringify(actions)}}]});chunk({},'tool_calls');
  }else {chunk({role:'assistant',content:index===2?'synthetic outdated draft':index===4?'synthetic revised answer':'synthetic queued answer '+index});chunk({},'stop');}
  res.end('data: [DONE]\n\n');
 });
 const channel=httpServer(async(req,res)=>{for await(const _ of req){}deliveries++;res.end('{"status":"ok"}');});
 await new Promise(r=>model.listen(0,'127.0.0.1',r));
 try{
  const values={BERNARD_BASE_URL:'http://127.0.0.1:'+model.address().port+'/v1',BERNARD_MODEL:'synthetic',BERNARD_API:'openai-completions',BERNARD_API_KEY:'fake-only',BERNARD_THINKING:'off',BERNARD_WEB_TOKEN:'synthetic-web',BERNARD_FEISHU_ENABLED:'true',BERNARD_FEISHU_APP_ID:'synthetic-app',BERNARD_FEISHU_APP_SECRET:'fake-only',BERNARD_FEISHU_OWNER_OPEN_ID:'synthetic-owner',BERNARD_FEISHU_CHAT_ID:'synthetic-chat'};
  const python="import importlib.util,json,sys\nfrom pathlib import Path\ns=importlib.util.spec_from_file_location('launch',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m)\ne,c=m.prepare(Path(sys.argv[2]).resolve(),json.loads(sys.argv[3]));print(json.dumps(e))";
  const env=JSON.parse(execFileSync('python3',['-B','-c',python,repo+'/core/launcher/main.py',root,JSON.stringify(values)],{encoding:'utf8',env:{PATH:process.env.PATH,HOME:process.env.HOME,TMPDIR:process.env.TMPDIR}}));
  for(const name of ['ENVIRONMENT.md','SOUL.md','USER.md'])writeFileSync(join(root,'Bernard',name),'Synthetic RPC steer test identity.\n');
  // Add a second explicit trusted Web identity only to this synthetic instance.
  const config=JSON.parse(readFileSync(env.BERNARD_MAIN_CONFIG,'utf8'));
  config.routes.push({channel:'webchat:other',origin:'webchat:other',delivery:'catalog'});
  writeFileSync(env.BERNARD_MAIN_CONFIG,JSON.stringify(config));
  for(const key of ['BERNARD_RUN_ROOT','BERNARD_AGENT_STATE','BERNARD_MEM_MEMORY_ROOT','HOME','PI_CODING_AGENT_DIR'])assert(env[key]?.startsWith(root+'/')||env[key]===root,key);
  assert(!env.BERNARD_CODEX_CONFIG||env.BERNARD_CODEX_CONFIG.startsWith(root+'/'));
  mkdirSync(join(root,'.bernard/connect/run'),{recursive:true});await new Promise((resolve,reject)=>{channel.once('error',reject);channel.listen(join(root,'.bernard/connect/run/api.sock'),resolve);});
  child=spawn(process.execPath,['--experimental-strip-types',repo+'/core/agent/runtime/broker.ts'],{cwd:root,env:{...env,BERNARD_ROLE:'worker',BERNARD_MAIN_HISTORY_TOKEN:''},stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',b=>log+=b);child.stderr.on('data',b=>log+=b);
  const socket=join(root,'.bernard/agent/broker.sock');
  const rpc=data=>new Promise((resolve,reject)=>{const s=createConnection(socket);let raw='';s.on('connect',()=>s.write(JSON.stringify(data)+'\n'));s.on('error',reject);s.on('data',b=>{raw+=b;if(raw.includes('\n')){s.end();resolve(JSON.parse(raw.split('\n')[0]));}});});
  await until(async()=>{if(child.exitCode!==null)throw Error('synthetic broker failed: '+log);try{return (await rpc({op:'health'})).ok;}catch{return false;}});
  db=new DatabaseSync(join(root,'.bernard/agent/tasks.sqlite'),{readOnly:true});db.exec('PRAGMA query_only=ON');
  const peer=async channel=>{
   const s=createConnection(socket),frames=[];clients.push(s);createInterface({input:s}).on('line',line=>frames.push(JSON.parse(line)));
   await new Promise(r=>s.once('connect',r));s.write(JSON.stringify({op:'conversation',version:1,project:'bernard',channel,token:env.BERNARD_MAIN_INGRESS_TOKEN})+'\n');await until(()=>frames.some(f=>f.kind==='ready'));
   return {frames,submit:async(id,text)=>{const command=randomUUID();s.write(JSON.stringify({id:command,method:'submit',params:{request_id:id,text}})+'\n');await until(()=>frames.some(f=>f.id===command));const receipt=frames.find(f=>f.id===command);assert.equal(receipt.ok,true,JSON.stringify(receipt));return receipt.data;}};
  };
  const web=await peer('webchat:bernard'),other=await peer('webchat:other');
  const rootId=randomUUID();await web.submit(rootId,'SYNTHETIC ROOT INPUT');await until(()=>requests.length===2);
  assert.equal(JSON.parse(db.prepare('SELECT payload FROM main_turns WHERE id=?').get(rootId).payload).actions.team_messages.length,1);
  const queuedId=randomUUID(),queued=await other.submit(queuedId,'SYNTHETIC OTHER WEB IDENTITY');assert.equal(queued.steering,undefined);
  const inputId=randomUUID(),receipt=await web.submit(inputId,'SYNTHETIC CORRECTION WITHOUT KEYWORD REQUIREMENT');assert.equal(receipt.steering.execution_id,rootId);
  const anchor=db.prepare('SELECT anchor FROM main_input_executions WHERE execution_id=?').get(rootId).anchor;
  await assert.rejects(web.submit(inputId,'duplicate body cannot redefine original'),/main_request_payload_changed/);
  const duplicate=await web.submit(inputId,'SYNTHETIC CORRECTION WITHOUT KEYWORD REQUIREMENT');assert.equal(duplicate.duplicate,true);
  assert.equal(db.prepare('SELECT anchor FROM main_input_executions WHERE execution_id=?').get(rootId).anchor,anchor);
  const secondId=randomUUID();await web.submit(secondId,'SYNTHETIC SECOND APPEND');
  const background=await rpc({op:'main_event',token:env.BERNARD_MAIN_INGRESS_TOKEN,event:{notification_id:'synthetic-interleaved',project:'bernard',session_key:'webchat:bernard',message:'SYNTHETIC BACKGROUND REVIEW FACT',kind:'completed'}});assert(background.ok);
  gate.resolve();
  await until(()=>Number(db.prepare('SELECT approved FROM main_turns WHERE id=?').get(rootId)?.approved)>0);
  await until(()=>Number(db.prepare('SELECT approved FROM main_turns WHERE id=?').get(queuedId)?.approved)>0);
  await until(()=>db.prepare("SELECT 1 FROM main_turns WHERE kind='review' AND approved>0").get());
  const run=db.prepare('SELECT * FROM main_input_executions WHERE execution_id=?').get(rootId);
  assert.equal(run.version,3);assert.equal(run.contextual,3);assert.equal(run.consumed,3);assert.equal(run.covered,3);assert.equal(run.sealed,1);assert.equal(run.state,'completed');
  const inputs=db.prepare('SELECT input_id,status FROM main_inputs WHERE execution_id=? ORDER BY seq').all(rootId);
  assert.deepEqual(inputs.map(i=>i.input_id),[rootId,inputId,secondId]);assert.deepEqual(inputs.map(i=>i.status),['root','consumed','consumed']);
  const batch=db.prepare('SELECT * FROM main_steer_batches WHERE execution_id=?').get(rootId);assert.equal(batch.status,'consumed');assert(batch.native_entry&&batch.context_leaf&&batch.result_entry);
  const native=readFileSync(run.session_file,'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(native.filter(e=>e.type==='custom_message'&&e.details?.batch_id===batch.batch_id).length,1);
  const users=native.filter(e=>e.type==='message'&&e.message.role==='user');assert.equal(users.filter(e=>JSON.stringify(e).includes('SYNTHETIC ROOT INPUT')).length,1);
  const nextRequest=JSON.stringify(requests[2].messages);assert(nextRequest.includes('SYNTHETIC SECOND APPEND'));assert(!nextRequest.includes('SYNTHETIC OTHER WEB IDENTITY'));assert(!nextRequest.includes('SYNTHETIC BACKGROUND REVIEW FACT'));
  assert.equal(JSON.parse(db.prepare('SELECT payload FROM main_turns WHERE id=?').get(rootId).payload).decision.team_messages.length,0);
  assert.equal(db.prepare("SELECT count(*) n FROM team_messages WHERE sender_kind='main'").get().n,0,'old staged action never reached Router');
  for(const id of [inputId,secondId])assert.equal(db.prepare('SELECT status FROM main_turns WHERE id=?').get(id).status,'completed');
  assert.equal(db.prepare('SELECT result FROM main_turns WHERE id=?').get(rootId).result,'synthetic revised answer');
  assert.equal(deliveries,0,'catalog and review never sent real/IM business output');
  assert(!log.includes('main_steer_'),'own extension has no hidden boundary errors');
 }finally{gate.resolve();clients.forEach(s=>s.destroy());await stop(child);db?.close();channel.closeAllConnections();model.closeAllConnections();await new Promise(r=>channel.close(r));await new Promise(r=>model.close(r));}
});
