import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {createServer} from 'node:http';
import {createConnection} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {fakeResponses,mainReply} from './fake-responses.ts';

const repo=fileURLToPath(new URL('../../../',import.meta.url));
const channel='feishu:synthetic-chat';
const mainWork='SYNTHETIC_SCHEDULE_MAIN_WORK。请使用 Pi 执行这个合成任务。';
const branchWork='SYNTHETIC_SCHEDULE_ROUTED_WORK';
const branchResult='SYNTHETIC_SCHEDULE_BRANCH_RESULT';
const reviewed='SYNTHETIC_SCHEDULE_REVIEWED_RESULT';
const premature='SYNTHETIC_SCHEDULE_PREMATURE_ACK';
const silentWork='SYNTHETIC_SCHEDULE_SILENT_NO_HANDOFF';
const historyWork='SYNTHETIC_SCHEDULE_HISTORY_QUERY',historyReply='SYNTHETIC_BLOCKED: history checked; missing required input to hand off';

test('scheduled requests are authenticated, deduplicated and routed by main before any branch runs', {timeout:90000},async()=>{
 const root=mkdtempSync(join(process.platform==='darwin'?'/private/tmp':tmpdir(),'b-scheduled-')),delivered=[];
 let broker,db,log='',releaseMain,historyChecked=false;
 const mainGate=new Promise(resolve=>{releaseMain=resolve;});
 const model=await fakeResponses(async payload=>{
  const user=payload.input.findLast(item=>item.role==='user'),last=JSON.stringify(user||{});
  if(payload.model==='gpt-main'){
   if(last.includes(historyWork)){
    // [CC] Exercise merged launcher/service/extension/broker grants with the real public Pi tool.
    const call=payload.input.slice(payload.input.indexOf(user)+1).find(item=>item.type==='function_call'&&item.name==='bernard_chat_history');
    if(!call)return {tool:{name:'bernard_chat_history',args:{op:'search',pattern:'SYNTHETIC_SCHEDULE',limit:10}}};
    const output=payload.input.findLast(item=>item.type==='function_call_output'&&item.call_id===call.call_id);
    const raw=JSON.stringify(output?.output);assert(raw.includes(reviewed),raw);assert(raw.includes('turn_created'),raw);
    for(const hidden of [mainWork,branchWork,branchResult,premature,silentWork,historyWork])assert(!raw.includes(hidden),'internal schedule/team material must not be user speech: '+hidden);
    assert(raw.includes(channel),'default all-instance search returns the recorded external route');
    assert(raw.includes('all_instance_sources'),'coverage reports the unfiltered instance scope');
    historyChecked=true;return mainReply(payload,historyReply);
   }
   if(last.includes(branchResult))return mainReply(payload,reviewed);
   if(last.includes(silentWork))return mainReply(payload,null);
   assert(last.includes(mainWork),'main sees the authenticated scheduled prompt');
   assert(last.includes('[BERNARD_SCHEDULED]'));
   assert(last.includes('原样保留规范路径、动态参数、执行器与静默/审阅约束'));
   assert(!last.includes('交 Router'));
   const submitted=payload.input.slice(payload.input.indexOf(user)+1).some(item=>item.type==='function_call'&&item.name==='tada_tasks');
   if(submitted)return mainReply(payload,premature);
   await mainGate;
   return {tool:{name:'tada_tasks',args:{op:'submit',title:'Synthetic scheduled branch',message:branchWork,executor:'pi-subagents-sdk'}}};
  }
  assert.equal(payload.model,'gpt-branch');
  assert(JSON.stringify(payload.input).includes(branchWork));
  return {text:branchResult};
 });
 const connect=createServer(async(req,res)=>{
  let raw='';for await(const chunk of req)raw+=chunk;
  assert.equal(req.url,'/send');delivered.push(JSON.parse(raw));res.end('{"status":"ok"}');
 });
 const rpc=data=>new Promise((resolve,reject)=>{
  const socket=createConnection(join(root,'.bernard/agent/broker.sock'));let raw='';
  socket.setTimeout(5000,()=>socket.destroy(Error('synthetic RPC timeout: '+data.op)));
  socket.on('connect',()=>socket.write(JSON.stringify(data)+'\n'));
  socket.on('data',chunk=>{raw+=chunk;if(raw.includes('\n')){socket.end();resolve(JSON.parse(raw.split('\n')[0]));}});
  socket.on('error',reject);
 });
 const until=async(check,label)=>{
  const deadline=Date.now()+35000;
  for(;;){
   const value=await check();if(value)return value;
   if(broker?.exitCode!=null||Date.now()>deadline)throw Error(label+'\n'+log);
   await new Promise(resolve=>setTimeout(resolve,25));
  }
 };
 try{
  // [CC] Broker main history is active from the instance ledger without a separate configuration file.
  mkdirSync(join(root,'config'));
  writeFileSync(join(root,'config/pi-branch.json'),JSON.stringify({base_url:model.baseUrl,api_key:'synthetic-key',model:'gpt-branch',thinking:'off'}),{mode:0o600});
  const values={BERNARD_BASE_URL:model.baseUrl,BERNARD_MODEL:'gpt-main',
   BERNARD_API_KEY:'synthetic-key',BERNARD_THINKING:'off',BERNARD_WEB_TOKEN:'synthetic-web',BERNARD_LLM_PROXY:'',
   BERNARD_FEISHU_ENABLED:'true',BERNARD_FEISHU_APP_ID:'synthetic-app',BERNARD_FEISHU_APP_SECRET:'synthetic-secret',
   BERNARD_FEISHU_OWNER_OPEN_ID:'synthetic-owner',BERNARD_FEISHU_CHAT_ID:'synthetic-chat'};
  const python="import importlib.util,json,sys\nfrom pathlib import Path\ns=importlib.util.spec_from_file_location('launcher',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m)\ne,_=m.prepare(Path(sys.argv[2]).resolve(),json.loads(sys.argv[3]));print(json.dumps(e))";
  const env=JSON.parse(execFileSync('python3',['-B','-c',python,join(repo,'core/launcher/main.py'),root,JSON.stringify(values)],{encoding:'utf8'}));
  mkdirSync(join(root,'.bernard/connect/run'),{recursive:true});
  await new Promise(resolve=>connect.listen(join(root,'.bernard/connect/run/api.sock'),resolve));
  broker=spawn(process.execPath,['--experimental-strip-types',join(repo,'core/agent/runtime/broker.ts')],{
   cwd:root,env:{...env,BERNARD_ROLE:'worker',BERNARD_MAIN_HISTORY_TOKEN:'',HTTP_PROXY:'',HTTPS_PROXY:'',ALL_PROXY:'',NO_PROXY:'127.0.0.1,localhost'},stdio:['ignore','pipe','pipe'],
  });
  for(const stream of [broker.stdout,broker.stderr])stream.on('data',chunk=>{log=(log+chunk).slice(-10000);});
  await until(async()=>{try{return (await rpc({op:'health'})).ok;}catch{return false;}},'broker readiness');
  db=new DatabaseSync(join(root,'.bernard/agent/tasks.sqlite'),{readOnly:true});
  const request={op:'schedule_submit',request_key:'synthetic-scheduled-trigger',project:'bernard',channel,title:'Synthetic schedule',task:mainWork,
   token:env.BERNARD_MAIN_INGRESS_TOKEN};
  for(const invalid of [{token:'wrong'},{channel:'feishu:unbound'},{project:'unbound'}]){
   assert.equal((await rpc({...request,...invalid})).ok,false);
  }
  assert.equal(db.prepare('SELECT count(*) n FROM main_turns').get().n,0);
  const accepted=await rpc(request);
  assert.equal(accepted.ok,true,JSON.stringify(accepted));
  assert.match(accepted.data.id,/^B:scheduled-main-[a-f0-9]{64}$/);
  const id=accepted.data.id.slice(2),status=(token,scheduleId=accepted.data.id)=>rpc({op:'schedule_status',id:scheduleId,token});
  assert.equal((await status('wrong')).ok,false);
  assert.equal((await rpc(request)).data.id,accepted.data.id);
  assert.equal((await rpc({...request,task:'Synthetic changed request'})).ok,false);
  await until(()=>model.requests.length===1,'scheduled prompt reached main');
  assert.equal(model.requests[0].model,'gpt-main');
  assert.equal(db.prepare('SELECT count(*) n FROM tasks').get().n,0);
  assert.equal(db.prepare('SELECT kind FROM main_turns WHERE id=?').get(id).kind,'scheduled');
  assert.equal(db.prepare('SELECT execution_id FROM main_input_executions WHERE execution_id=?').get(id),undefined);
  releaseMain();
  await until(async()=>{const r=await status(request.token);assert.equal(r.ok,true,JSON.stringify(r));return r.data.jobs[0]?.state==='completed';},'scheduled branch completion');
  await until(()=>delivered.some(item=>item.message===reviewed),'main review reached the configured channel');
  const origin=JSON.parse(db.prepare('SELECT origin FROM route_origins WHERE route_id=?').get(id).origin);
  assert.equal(origin.channel,channel);
  assert.equal(origin.scheduled,true);
  assert.equal(origin.notification_policy,'final_only');
  assert.equal(origin.executor,undefined);
  assert.equal(origin.confirmation,undefined);assert.equal(origin.original_request,mainWork);
  assert.deepEqual(db.prepare('SELECT executor FROM task_executors').all().map(item=>item.executor),['pi-subagents-sdk']);
  assert.deepEqual(delivered.map(item=>[item.session_key,item.message]),[[channel,reviewed]]);
  const handoff=db.prepare('SELECT approved,payload,result FROM main_turns WHERE id=?').get(id);
  assert(handoff.approved>0);assert.equal(handoff.result,null);assert.equal(JSON.parse(handoff.payload).decision.send,false);
  assert.equal((await rpc(request)).data.id,accepted.data.id);
  const silent=await rpc({...request,request_key:'synthetic-scheduled-silent-trigger',task:silentWork});
  assert.equal(silent.ok,true,JSON.stringify(silent));
  const silentId=silent.data.id.slice(2);
  await until(async()=>{const r=await status(request.token,silent.data.id);return r.data?.jobs[0]?.state==='failed';},'silent main turn without a handoff fails');
  assert.equal(db.prepare('SELECT error FROM main_turns WHERE id=?').get(silentId).error,'scheduled_main_handoff_required');
  assert.equal(db.prepare('SELECT id FROM routes WHERE id=?').get(silentId),undefined);
  assert.equal(db.prepare('SELECT count(*) n FROM tasks').get().n,1);
  const history=await rpc({...request,request_key:'synthetic-scheduled-history-query',task:historyWork});assert.equal(history.ok,true,JSON.stringify(history));
  await until(()=>historyChecked&&delivered.some(item=>item.message===historyReply),'merged scheduled execution can query visible history');
  const historyTurn=db.prepare('SELECT kind,approved,payload FROM main_turns WHERE id=?').get(history.data.id.slice(2));
  assert.equal(historyTurn.kind,'scheduled');assert(historyTurn.approved>0);assert.equal(JSON.parse(historyTurn.payload).decision.message,historyReply);
  const blocked=await status(request.token,history.data.id);assert.equal(blocked.ok,true);
  assert.equal(blocked.data.jobs[0].state,'waiting');assert.equal(blocked.data.jobs[0].stage,'main');
  assert.equal(delivered.filter(item=>item.message===historyReply).length,1);
 }finally{
  releaseMain();db?.close();
  if(broker&&broker.exitCode===null&&broker.signalCode===null){
   broker.kill('SIGTERM');
   await new Promise(resolve=>{const timer=setTimeout(()=>broker.kill('SIGKILL'),3000);broker.once('exit',()=>{clearTimeout(timer);resolve();});});
  }
  connect.closeAllConnections();await new Promise(resolve=>connect.close(resolve));await model.close();
  rmSync(root,{recursive:true,force:true});
 }
});
