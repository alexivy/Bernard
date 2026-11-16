import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {createConnection} from 'node:net';
import {randomUUID} from 'node:crypto';
import {createInterface} from 'node:readline';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {fakeResponses,routeReply} from './fake-responses.ts';

const repo=fileURLToPath(new URL('../../../',import.meta.url));
const channel='feishu:synthetic-chat';
const initialRoot={id:'delivery',responsibility:'Own synthetic delivery.',prompt:'SYNTHETIC_IHUB_INITIAL_ROOT'};
const revisedRoot={...initialRoot,responsibility:'Own synthetic delivery and verification.',prompt:'SYNTHETIC_IHUB_REVISED_ROOT'};
const userRequest='SYNTHETIC_IHUB_USER_REQUEST。请使用 Pi 处理。';
const handoff='SYNTHETIC_IHUB_HANDOFF';
const branchWork='SYNTHETIC_IHUB_BRANCH_WORK';
const branchResult='SYNTHETIC_IHUB_BRANCH_RESULT';
const managerTool='bernard_ihub_root_manager',adviceTool='bernard_ihub_route_advice';
const uncertainty='Synthetic delivery ownership needs confirmation.';

test('broker waits for sealed main advice and routes using the approved root revision',{timeout:60000},async()=>{
 let broker,db,conversation,log='',adviceStaged=false,sealMain,modelFailure;
 const mainGate=new Promise(resolve=>{sealMain=resolve;});
 async function modelResponse(payload){
  const user=payload.input.findLast(item=>item.role==='user');
  const last=typeof user?.content==='string'?user.content:user?.content?.map(item=>item.text??'').join('\n')??'';
  if(payload.model==='gpt-main'){
   const calls=payload.input.slice(payload.input.indexOf(user)+1).filter(item=>item.type==='function_call');
   if(last.includes('[BERNARD_IHUB_MANAGER_REVIEW]')){
    assert(last.includes(userRequest));assert(last.includes(uncertainty));
    const managerCalls=calls.filter(call=>call.name===managerTool||call.name===adviceTool);
    if(managerCalls.length===0)return {tool:{name:managerTool,args:{op:'replace',expected_revision:1,nodes:[{...revisedRoot,parent_id:null}]}}};
    const result=payload.input.findLast(item=>item.type==='function_call_output'&&item.call_id===managerCalls.at(-1).call_id);
    assert.match(JSON.stringify(result?.output),/staged/);
    if(managerCalls.length===1)return {tool:{name:adviceTool,args:{target:'root',root_id:'delivery'}}};
    adviceStaged=true;
    await mainGate;
    return {text:'NO_REPLY'};
   }
   if(last.includes(branchResult))return {text:'NO_REPLY'};
   assert(last.includes(userRequest));
   if(calls.some(call=>call.name==='tada_tasks'))return {text:'NO_REPLY'};
   return {tool:{name:'tada_tasks',args:{op:'submit',title:'Synthetic coordinated matter',message:handoff,executor:'pi-subagents-sdk'}}};
  }
  if(payload.model==='gpt-router'){
   if(last.includes(branchResult))return routeReply(payload,{target_id:'ihub:delivery'});
   const input=JSON.parse(last);assert.equal(input.kind,'work');assert.equal(input.work.instruction,handoff);assert(last.includes(initialRoot.responsibility));
   return routeReply(payload,{target_id:'manager',reason:uncertainty});
  }
  if(payload.model==='gpt-ihub'){
   const input=JSON.parse(last);assert.equal(input.kind,'ihub_input');assert(last.includes(revisedRoot.prompt));
   const calls=payload.input.slice(payload.input.indexOf(user)+1).filter(item=>item.type==='function_call').map(item=>item.name);
   if(input.input.kind==='work'){
    if(!calls.includes('ihub_dispatch'))return {tool:{name:'ihub_dispatch',args:{branches:[{work:{title:'Synthetic iHub branch',instruction:branchWork,executor:'pi-subagents-sdk'}}]}}};
    return {tool:{name:'ihub_yield',args:{state:'waiting',summary:'Waiting for the synthetic branch.'}}};
   }
   if(!calls.includes('ihub_read'))return {tool:{name:'ihub_read',args:{op:'task',id:input.downstream.tasks[0].id}}};
   return {tool:{name:'ihub_yield',args:{state:'completed',summary:branchResult}}};
  }
  assert.equal(payload.model,'gpt-branch');assert(JSON.stringify(payload.input).includes(branchWork));
  return {text:branchResult};
 }
 const model=await fakeResponses(async payload=>{
  try{return await modelResponse(payload);}
  catch(error){modelFailure=error;return {text:'Synthetic fixture assertion failed.'};}
 });
 const root=mkdtempSync(join(process.platform==='darwin'?'/private/tmp':tmpdir(),'b-ihub-'));
 const rpc=data=>new Promise((resolve,reject)=>{
  const socket=createConnection(join(root,'.bernard/agent/broker.sock'));let raw='';
  socket.setTimeout(5000,()=>socket.destroy(Error('synthetic RPC timeout: '+data.op)));
  socket.on('connect',()=>socket.write(JSON.stringify(data)+'\n'));
  socket.on('data',chunk=>{raw+=chunk;if(raw.includes('\n')){socket.end();resolve(JSON.parse(raw.split('\n')[0]));}});
  socket.on('error',reject);
 });
 const until=async(check,label)=>{
  const deadline=Date.now()+25000;
  for(;;){
   if(modelFailure)throw modelFailure;
   const result=await check();if(result)return result;
   if(broker?.exitCode!=null||Date.now()>deadline)throw Error(label+'\n'+log);
   await new Promise(resolve=>setTimeout(resolve,25));
  }
 };
 try{
  mkdirSync(join(root,'config'));
  writeFileSync(join(root,'config/ihub-roots.json'),JSON.stringify([initialRoot]));
  writeFileSync(join(root,'config/pi-branch.json'),JSON.stringify({base_url:model.baseUrl,api_key:'synthetic-key',model:'gpt-branch',thinking:'off'}),{mode:0o600});
  const values={BERNARD_BASE_URL:model.baseUrl,BERNARD_MODEL:'gpt-main',BERNARD_ROUTER_MODEL:'gpt-router',BERNARD_IHUB_MODEL:'gpt-ihub',
   BERNARD_API_KEY:'synthetic-key',BERNARD_THINKING:'off',BERNARD_WEB_TOKEN:'synthetic-web',BERNARD_LLM_PROXY:'',
   BERNARD_FEISHU_ENABLED:'true',BERNARD_FEISHU_APP_ID:'synthetic-app',BERNARD_FEISHU_APP_SECRET:'synthetic-secret',
   BERNARD_FEISHU_OWNER_OPEN_ID:'synthetic-owner',BERNARD_FEISHU_CHAT_ID:'synthetic-chat',
   BERNARD_DYNAMIC_ROUTING:'1',BERNARD_IHUB_ROOT_MANAGER:'1'};
  const python="import importlib.util,json,sys\nfrom pathlib import Path\ns=importlib.util.spec_from_file_location('launcher',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m)\ne,_=m.prepare(Path(sys.argv[2]).resolve(),json.loads(sys.argv[3]));print(json.dumps(e))";
  const env=JSON.parse(execFileSync('python3',['-B','-c',python,join(repo,'core/launcher/main.py'),root,JSON.stringify(values)],{encoding:'utf8'}));
  broker=spawn(process.execPath,['--experimental-strip-types',join(repo,'core/agent/runtime/broker.ts')],{
   cwd:root,env:{...env,BERNARD_ROLE:'worker',BERNARD_MAIN_HISTORY_TOKEN:'',HTTP_PROXY:'',HTTPS_PROXY:'',ALL_PROXY:'',NO_PROXY:'127.0.0.1,localhost'},stdio:['ignore','pipe','pipe'],
  });
  for(const stream of [broker.stdout,broker.stderr])stream.on('data',chunk=>{log=(log+chunk).slice(-10000);});
  const health=await until(async()=>{try{return (await rpc({op:'health'})).data;}catch{return false;}},'broker readiness');
  assert.equal(health.dynamic_routing,true);assert.equal(health.ihub_root_manager,true);
  db=new DatabaseSync(join(root,'.bernard/agent/tasks.sqlite'),{readOnly:true});
  assert.equal(db.prepare('SELECT max(revision) revision FROM ihub_topology_versions').get().revision,1);
  const frames=[];
  conversation=createConnection(join(root,'.bernard/agent/broker.sock'));
  createInterface({input:conversation}).on('line',line=>frames.push(JSON.parse(line)));
  await new Promise((resolve,reject)=>{conversation.once('connect',resolve);conversation.once('error',reject);});
  conversation.write(JSON.stringify({op:'conversation',version:1,project:'bernard',channel,token:env.BERNARD_MAIN_INGRESS_TOKEN,delivery:'deferred'})+'\n');
  await until(()=>frames.some(frame=>frame.kind==='ready'),'authenticated conversation readiness');
  const requestId=randomUUID();
  conversation.write(JSON.stringify({id:'synthetic-ihub-submit',method:'submit',params:{request_id:requestId,text:userRequest}})+'\n');
  const accepted=await until(()=>frames.find(frame=>frame.id==='synthetic-ihub-submit'),'authenticated main submission');
  assert.equal(accepted.ok,true,JSON.stringify(accepted));
  assert.equal(accepted.data.request_id,requestId);
  const receipt=await until(()=>db.prepare('SELECT receipt_id FROM execution_receipts WHERE context_id=?').get(requestId),'main route receipt');
  const routeId=receipt.receipt_id;
  const route=()=>db.prepare('SELECT status,ihub_choice,error FROM routes WHERE id=?').get(routeId);
  const review=()=>db.prepare("SELECT status,approved,payload FROM main_turns WHERE json_extract(payload,'$.notice.ihub_route_id')=?").get(routeId);
  await until(()=>adviceStaged,'main manager did not stage advice');
  assert.equal(route().status,'waiting_ihub_manager');
  assert.equal(review().status,'running');assert.equal(review().approved,0);
  assert.equal(JSON.parse(review().payload).ihub_management.decision.root_id,'delivery');
  assert.equal(db.prepare('SELECT max(revision) revision FROM ihub_topology_versions').get().revision,1);
  assert.equal(db.prepare('SELECT count(*) n FROM branch_admission_ops').get().n,0);
  assert.equal(model.requests.some(request=>request.model==='gpt-branch'),false);

  sealMain();
  await until(()=>{
   assert.notEqual(route().status,'failed',JSON.stringify(route())+'\n'+log);
   const task=db.prepare('SELECT status,result,error FROM tasks').get();
   assert.notEqual(task?.status,'failed',JSON.stringify(task)+'\n'+log);
   return task?.status==='completed'&&task.result.includes(branchResult);
  },'branch completion after manager approval');
  assert(review().approved>0);
  assert.equal(db.prepare('SELECT max(revision) revision FROM ihub_topology_versions').get().revision,2);
  const choice=JSON.parse(route().ihub_choice);
  assert.equal(choice.scope.root.id,'delivery');assert.equal(choice.scope.revision,2);
  assert.equal(db.prepare('SELECT count(*) n FROM branch_admission_ops').get().n,1);
 }finally{
  sealMain();conversation?.destroy();db?.close();
  if(broker&&broker.exitCode===null&&broker.signalCode===null){
   broker.kill('SIGTERM');
   await new Promise(resolve=>{const timer=setTimeout(()=>broker.kill('SIGKILL'),3000);broker.once('exit',()=>{clearTimeout(timer);resolve();});});
  }
  await model.close();rmSync(root,{recursive:true,force:true});
 }
});
