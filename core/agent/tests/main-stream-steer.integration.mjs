/** Actual broker/RPC/installed Pi and Bernard extensions, exclusively fake local HTTP. */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createConnection} from 'node:net';
import {createInterface} from 'node:readline';
import {spawn,execFileSync} from 'node:child_process';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';

const repo=fileURLToPath(new URL('../../../',import.meta.url)).replace(/\/$/,'');
const defer=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
const until=async(fn)=>{const end=Date.now()+20000;while(!await fn()){assert(Date.now()<end,'synthetic stream/steer deadline');await new Promise(r=>setTimeout(r,10));}};
const stop=async child=>{if(!child||child.exitCode!==null||child.signalCode!==null)return;child.kill('SIGTERM');await new Promise(resolve=>{const timer=setTimeout(()=>child.kill('SIGKILL'),3000);child.once('exit',()=>{clearTimeout(timer);resolve();});});};

for(const outcome of ['speak','silent','approve-failure','cancel'])test('actual RPC stream/steer version refresh and '+outcome,async()=>{
 const root=mkdtempSync(join(tmpdir(),'stream-steer-')),requests=[],first=defer(),second=defer(),clients=[];
 let child,db,log='';
 const model=createServer(async(req,res)=>{
  let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw),index=requests.push(body);
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  const chunk=(delta,finish_reason=null)=>{if(!res.destroyed)res.write('data: '+JSON.stringify({id:'fake-'+index,object:'chat.completion.chunk',created:1,model:'synthetic',choices:[{index:0,delta,finish_reason}]})+'\n\n');};
  if(index===1||index===3){
   chunk({role:'assistant',content:'PRIVATE internal pre-mode text'});
   chunk({tool_calls:[{index:0,id:'mode-'+index,type:'function',function:{name:'bernard_main_reply_mode',arguments:JSON.stringify({mode:index===3&&outcome==='silent'?'silent':'speak'})}}]});chunk({},'tool_calls');
  }else if(index===2){chunk({role:'assistant',content:'old public prefix'});await first.promise;chunk({content:' STALE LATE SUFFIX'});chunk({},'stop');}
  else {chunk({role:'assistant',content:'fresh public prefix'});await second.promise;chunk({content:' final'});chunk({},'stop');}
  res.end('data: [DONE]\n\n');
 });
 await new Promise(r=>model.listen(0,'127.0.0.1',r));
 try{
  const values={BERNARD_BASE_URL:'http://127.0.0.1:'+model.address().port+'/v1',BERNARD_MODEL:'synthetic',BERNARD_API:'openai-completions',BERNARD_API_KEY:'fake-only',BERNARD_THINKING:'off',BERNARD_WEB_TOKEN:'fake-only',BERNARD_WEBCHAT_REPLY_PREVIEW:'1',BERNARD_FEISHU_ENABLED:'true',BERNARD_FEISHU_APP_ID:'fake-app',BERNARD_FEISHU_APP_SECRET:'fake-only',BERNARD_FEISHU_OWNER_OPEN_ID:'fake-owner',BERNARD_FEISHU_CHAT_ID:'fake-chat'};
  const python="import importlib.util,json,sys\nfrom pathlib import Path\ns=importlib.util.spec_from_file_location('launch',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m)\ne,c=m.prepare(Path(sys.argv[2]).resolve(),json.loads(sys.argv[3]));print(json.dumps(e))";
  const prepareEnv={...process.env};delete prepareEnv.BERNARD_CODEX_CONFIG;
  const env=JSON.parse(execFileSync('python3',['-B','-c',python,repo+'/core/launcher/main.py',root,JSON.stringify(values)],{encoding:'utf8',env:prepareEnv}));
  for(const name of ['ENVIRONMENT.md','SOUL.md','USER.md'])writeFileSync(join(root,'Bernard',name),'Synthetic isolated stream steer identity.\n');
  for(const key of ['BERNARD_RUN_ROOT','BERNARD_AGENT_STATE','BERNARD_MEM_MEMORY_ROOT','HOME','PI_CODING_AGENT_DIR'])assert(env[key]?.startsWith(root+'/')||env[key]===root,key);
  assert(!env.BERNARD_CODEX_CONFIG||env.BERNARD_CODEX_CONFIG.startsWith(root+'/'));
  child=spawn(process.execPath,['--experimental-strip-types',repo+'/core/agent/runtime/broker.ts'],{cwd:root,env:{...env,BERNARD_ROLE:'worker',BERNARD_MAIN_HISTORY_TOKEN:''},stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',b=>log+=b);child.stderr.on('data',b=>log+=b);
  const socket=join(root,'.bernard/agent/broker.sock');
  const rpc=data=>new Promise((resolve,reject)=>{const s=createConnection(socket);let raw='';s.on('connect',()=>s.write(JSON.stringify(data)+'\n'));s.on('error',reject);s.on('data',b=>{raw+=b;if(raw.includes('\n')){s.end();resolve(JSON.parse(raw.split('\n')[0]));}});});
  await until(async()=>{if(child.exitCode!==null)throw Error('fake broker exited: '+log);try{return (await rpc({op:'health'})).ok;}catch{return false;}});
  db=new DatabaseSync(join(root,'.bernard/agent/tasks.sqlite'));
  const peer=async()=>{
   const s=createConnection(socket),frames=[];clients.push(s);createInterface({input:s}).on('line',line=>frames.push(JSON.parse(line)));
   await new Promise(r=>s.once('connect',r));s.write(JSON.stringify({op:'conversation',version:1,project:'bernard',channel:'webchat:bernard',token:env.BERNARD_MAIN_INGRESS_TOKEN,stream:'main.v1'})+'\n');await until(()=>frames.some(f=>f.kind==='ready'));
   const command=async(method,params={})=>{const id=randomUUID();s.write(JSON.stringify({id,method,params})+'\n');await until(()=>frames.some(f=>f.id===id));const reply=frames.find(f=>f.id===id);assert.equal(reply.ok,true,JSON.stringify(reply));return reply.data;};
   return {frames,command};
  };
  const a=await peer(),b=await peer(),id=randomUUID();
  const events=()=>a.frames.filter(f=>f.kind==='main.stream').map(f=>f.data);
  await a.command('submit',{request_id:id,text:'SYNTHETIC ROOT'});
  await until(()=>events().some(e=>e.text==='old public prefix'));
  assert.equal(Number(db.prepare('SELECT approved FROM main_turns WHERE id=?').get(id).approved),0);
  assert.equal(requests[1].tools?.length??0,0);
  const append=randomUUID(),receipt=await a.command('submit',{request_id:append,text:'SYNTHETIC APPEND'});
  assert.equal(receipt.steering.version,2);assert.equal(receipt.steering.execution_id,id);
  await until(()=>events().some(e=>e.event==='reply.invalidate'&&e.input_version===2));
  const c=await peer();const snapshot=c.frames.find(f=>f.data?.event==='stream.snapshot').data;
  assert.equal(snapshot.current.input_version,2);assert.equal(snapshot.current.draft,undefined);
  first.resolve();
  if(outcome!=='silent'){
   await until(()=>events().some(e=>e.input_version===2&&e.text==='fresh public prefix'));
   assert.equal(requests[3].tools?.length??0,0);
   if(outcome==='approve-failure')db.exec("CREATE TRIGGER synthetic_approval_failure BEFORE UPDATE OF approved ON main_turns WHEN NEW.approved>0 BEGIN SELECT RAISE(ABORT,'synthetic approval failed'); END");
   if(outcome==='cancel')await a.command('cancel',{request_id:id,execution_id:id,runtime_epoch:snapshot.runtime_epoch});
   second.resolve();
  }
  await until(()=>['delivered','suppressed','failed','cancelled'].includes(db.prepare('SELECT status FROM main_turns WHERE id=?').get(id).status));
  const row=db.prepare('SELECT * FROM main_turns WHERE id=?').get(id),run=db.prepare('SELECT * FROM main_input_executions WHERE execution_id=?').get(id);
  assert.equal(run.version,2);assert.equal(requests[2].tools.some(t=>t.function?.name==='bernard_main_reply_mode'),true);
  assert(JSON.stringify(requests[2].messages).includes('SYNTHETIC APPEND'));
  const published=JSON.stringify(events());assert(!published.includes('PRIVATE'));assert(!published.includes('STALE LATE SUFFIX'));
  const sequence=events().filter(e=>e.event!=='stream.snapshot').map(e=>e.seq);assert.deepEqual(sequence,[...sequence].sort((x,y)=>x-y));
  if(['speak','silent'].includes(outcome)){
   assert(Number(row.approved)>0);assert.equal(run.sealed,1);assert.equal(run.covered,2);assert.equal(run.consumed,2);
   const decision=JSON.parse(row.payload).decision;assert.equal(decision.send,outcome==='speak');assert.equal(row.result,outcome==='speak'?'fresh public prefix final':'NO_REPLY');
   await until(()=>b.frames.some(f=>f.data?.event==='reply.commit'&&f.data.input_version===2));
   if(outcome==='silent')assert.equal(requests.length,3);
  }else {assert.equal(row.approved,0);assert.equal(row.status,outcome==='cancel'?'cancelled':'failed');assert(!events().some(e=>e.event==='reply.commit'));await until(()=>events().some(e=>e.event==='reply.invalidate'&&e.state===(outcome==='cancel'?'cancelled':'failed')));}
 }catch(error){throw new Error('synthetic requests='+requests.length+'; states='+JSON.stringify(db?.prepare('SELECT status,error FROM main_turns').all())+'; local diagnostic='+log,{cause:error});}
 finally{first.resolve();second.resolve();clients.forEach(s=>s.destroy());await stop(child);db?.close();model.closeAllConnections();await new Promise(r=>model.close(r));}
});
