import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createConnection} from 'node:net';
import {spawn,execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {png} from './fixtures/synthetic-png.ts';
import {BranchProcess} from '../runtime/branch-process.ts';
const repo=fileURLToPath(new URL('../../../',import.meta.url)).replace(/\/$/,'');
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,timeout=60000){const end=Date.now()+timeout;for(;;){const value=await fn();if(value)return value;if(Date.now()>end)throw Error('synthetic_deadline');await delay(30);}}

test('real broker + Pi SDK process OOM leaves main/pcon and another branch live; restart never replays interrupted work', {timeout:150000},async()=>{
 const root=mkdtempSync(join(process.env.TMPDIR,'pi-broker-')),children=[];let current,env;
 const calls={oom:0,healthy:0,interrupted:0,images:0,main:0};let releaseHealthy=false,oomClosed=false,interruptedClosed=false;const imagePayloadBytes=[];
 const model=createServer(async(req,res)=>{
  try{
   let raw='';for await(const b of req){raw+=b;if(raw.length>2*1024*1024)throw Error('request budget');}
   const body=JSON.parse(raw),users=(body.messages||[]).filter(m=>m.role==='user').map(m=>typeof m.content==='string'?m.content:JSON.stringify(m.content));
   const branch=users.findLast(m=>m.includes('[TADA requirements through'));
   const kind=branch?.includes('synthetic-oom')?'oom':branch?.includes('synthetic-healthy')?'healthy':branch?.includes('synthetic-interrupted')?'interrupted':branch?.includes('synthetic-images')?'images':'main';
   res.writeHead(200,{'Content-Type':'text/event-stream'});
   const delta=(value,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'synthetic',object:'chat.completion.chunk',created:1,model:'synthetic',choices:[{index:0,delta:value,finish_reason}]})+'\n\n');
   const chunk=(content,finish_reason=null)=>delta(content===null?{}:{role:'assistant',content},finish_reason);
   const tools=(calls)=>{delta({role:'assistant',tool_calls:calls.map((x,index)=>({index,id:x.id,type:'function',function:{name:x.name,arguments:JSON.stringify(x.args)}}))});delta({},'tool_calls');res.end('data: [DONE]\n\n');};
   if(body.model==='synthetic-router'){
    if(body.messages.some(m=>m.role==='tool')){chunk('synthetic route accepted');chunk(null,'stop');res.end('data: [DONE]\n\n');return;}
    const message=body.messages.findLast(m=>m.role==='user').content;
    const raw=typeof message==='string'?message:message.map(block=>block.text||'').join('');
    const incoming=JSON.parse(raw),args=incoming.source?.sender_kind?{target_id:'main'}:{target_id:'branch'};
    tools([{id:'synthetic-route',name:'tada_route',args}]);return;
   }
   calls[kind]++;
   if(kind==='images'){
    const text=JSON.stringify(body),hasRead=text.includes('[BERNARD_IMAGE sha256='),sha=/\[BERNARD_IMAGE sha256=([a-f0-9]{64})\]/.exec(text)?.[1];
    const encoded=[...text.matchAll(/data:image\/[^;]+;base64,([a-zA-Z0-9+/=]+)/g)].reduce((n,m)=>n+m[1].length,0);imagePayloadBytes.push(encoded);
    if(!hasRead){tools([{id:'read-one',name:'read',args:{path:join(root,'synthetic.png')}},{id:'read-two',name:'read',args:{path:join(root,'synthetic.png')}}]);}
    else if(branch.includes('[resume-preview]')&&!text.includes('resume-preview-call'))tools([{id:'resume-preview-call',name:'bernard_image_preview',args:{sha256:sha}}]);
    else if(!text.includes('preview-call'))tools([{id:'preview-call',name:'bernard_image_preview',args:{sha256:sha}}]);
    else{chunk('synthetic-images-verified');chunk(null,'stop');res.end('data: [DONE]\n\n');}
   }else if(kind==='oom'&&!JSON.stringify(body).includes('start-owned-background')){
    tools([{id:'start-owned-background',name:'bash',args:{command:"sleep 90 & echo $! > '"+join(root,'owned-shell.pid')+"'; printf background-started"}}]);
   }else if(kind==='oom'){
    res.on('close',()=>{oomClosed=true;});
    // Native Pi accumulates this provider response inside its own 128MiB heap.
    // It is a real V8 fatal OOM, not throw/exit, and emits no large IPC frames.
    for(let i=0;i<32768&&!res.destroyed;i++){
     if(!chunk('synthetic image load pressure '+('x'.repeat(8192))))await new Promise(r=>{const done=()=>{res.off('drain',done);res.off('close',done);r();};res.once('drain',done);res.once('close',done);});
     if(i%16===0)await delay(1);
    }
   }else if(kind==='interrupted'){
    res.on('close',()=>{interruptedClosed=true;});
    while(!res.destroyed)await delay(20);
   }else{
    if(kind==='healthy')while(!releaseHealthy&&!res.destroyed)await delay(20);
    if(!res.destroyed){chunk(kind==='healthy'?'synthetic-branch-survived':'synthetic-main-responsive');chunk(null,'stop');res.end('data: [DONE]\n\n');}
   }
  }catch{res.destroy();}
 });
 await new Promise(r=>model.listen(0,'127.0.0.1',r));
 const values={BERNARD_BASE_URL:'http://127.0.0.1:'+model.address().port+'/v1',BERNARD_MODEL:'synthetic',BERNARD_ROUTER_MODEL:'synthetic-router',BERNARD_API:'openai-completions',BERNARD_API_KEY:'synthetic-key',BERNARD_THINKING:'off',BERNARD_WEB_TOKEN:'synthetic-web',BERNARD_FEISHU_ENABLED:'true',BERNARD_FEISHU_APP_ID:'synthetic-app',BERNARD_FEISHU_APP_SECRET:'synthetic-secret',BERNARD_FEISHU_OWNER_OPEN_ID:'synthetic-owner',BERNARD_FEISHU_CHAT_ID:'synthetic-chat'};
 const python=`import importlib.util,json,sys\nfrom pathlib import Path\ns=importlib.util.spec_from_file_location('launch',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m)\ne,c=m.prepare(Path(sys.argv[2]).resolve(),json.loads(sys.argv[3]));print(json.dumps(e))`;
 const deliveries=[],channel=createServer(async(req,res)=>{let raw='';for await(const b of req)raw+=b;deliveries.push(JSON.parse(raw));res.end('{"status":"ok"}');});
 async function stop(p){if(!p||p.exitCode!==null||p.signalCode!==null)return;p.kill('SIGTERM');const timer=setTimeout(()=>p.kill('SIGKILL'),5000);await new Promise(r=>p.once('exit',r));clearTimeout(timer);}
 async function rpc(data){return new Promise((resolve,reject)=>{const s=createConnection(join(root,'.bernard/agent/broker.sock'));let raw='';s.setTimeout(5000,()=>s.destroy(Error('rpc_timeout')));s.on('connect',()=>s.write(JSON.stringify(data)+'\n'));s.on('data',b=>{raw+=b;if(raw.length>256*1024){s.destroy(Error('rpc_budget'));return;}if(raw.includes('\n')){s.end();resolve(JSON.parse(raw.split('\n')[0]));}});s.on('error',reject);});}
 function child(args,extra={}){const p=spawn(process.execPath,args,{cwd:root,env:{...env,...extra},stdio:['pipe','pipe','pipe']});children.push(p);let log='';for(const stream of [p.stdout,p.stderr])stream.on('data',b=>{log=(log+b.toString()).slice(-8192);});p.log=()=>log;return p;}
 async function broker(){current=child(['--experimental-strip-types',repo+'/core/agent/runtime/broker.ts'],{BERNARD_ROLE:'worker',BERNARD_MAIN_HISTORY_TOKEN:'',BERNARD_PI_BRANCH_HEAP_MB:'128'});await until(async()=>{if(current.exitCode!==null)throw Error('broker failed '+current.log());try{return (await rpc({op:'health'})).ok;}catch{return false;}});}
 async function task(kind){
  const r=await rpc({op:'submit',id:kind,message:kind,work:{title:kind,instruction:kind,executor:'pi-subagents-sdk'},origin:{channel:'feishu:synthetic-chat',project:'bernard',role:'front',confirmation:kind,notification_policy:'final_only'}});
  assert(r.ok,JSON.stringify(r));
  return until(async()=>{
   const route=await rpc({op:'route',id:r.data.route_id});assert(route.ok,JSON.stringify(route));
   if(route.data.status==='failed')throw Error(JSON.stringify(route));
   return route.data.tasks[0]?.id;
  });
 }
 async function state(id){return (await rpc({op:'read',id})).data;}
 try{
  env=JSON.parse(execFileSync('python3',['-B','-c',python,repo+'/core/launcher/main.py',root,JSON.stringify(values)],{encoding:'utf8'}));
  mkdirSync(join(root,'.bernard/connect/run'),{recursive:true});await new Promise(r=>channel.listen(join(root,'.bernard/connect/run/api.sock'),r));
  writeFileSync(join(root,'synthetic.png'),png(80,64));
  await broker();
  const images=await task('synthetic-images'),imageResult=await until(async()=>{const s=await state(images);if(s.status==='failed')throw Error(s.error);return s.status==='completed'&&s;});
  assert.equal(imageResult.result,'synthetic-images-verified');const native=readFileSync(imageResult.session_file,'utf8');
  assert(!native.includes(readFileSync(join(root,'synthetic.png')).toString('base64')));
  const toolEntries=native.split('\n').filter(Boolean).map(line=>JSON.parse(line)).filter(e=>e.message?.role==='toolResult');
  assert.equal(toolEntries.filter(e=>e.message.toolName==='read').length,2);assert(toolEntries.every(e=>e.message.content.every(b=>b.type!=='image')));
  assert(imagePayloadBytes.some(n=>n>0));assert(imagePayloadBytes.every(n=>n<=1024*1024));
  const resumed=new BranchProcess({cwd:root,env:{...env,BERNARD_ROLE:'worker'},onRequest:async()=>({bound:true,verified:true})});
  try{await resumed.request('initialize',{oldFile:imageResult.session_file,cwd:root,configCwd:root,title:'synthetic-images',thinking:'off',workerPrompt:'Synthetic resume test only.',sessionDir:join(root,'.bernard/agent/pi/subagent-sessions')});
   const r=await resumed.request('run',{prompt:'[TADA requirements through v2] synthetic-images [resume-preview]'},0);assert.equal(r.text,'synthetic-images-verified');
  }finally{await resumed.stop();}
  assert(!readFileSync(imageResult.session_file,'utf8').includes(readFileSync(join(root,'synthetic.png')).toString('base64')));
  const healthy=await task('synthetic-healthy');await until(()=>calls.healthy===1);
  const oom=await task('synthetic-oom');await until(()=>calls.oom>=1);
  // Real adapter command remains available while the SDK process is under load.
  const pcon=child([repo+'/core/agent/bin/pi-connect-adapter.mjs'],{CC_PROJECT:'bernard',CC_SESSION_KEY:'bridge:web-admin:bernard'}),frames=[];
  createInterface({input:pcon.stdout}).on('line',line=>frames.push(JSON.parse(line)));
  pcon.stdin.write(JSON.stringify({type:'get_state',id:'during-oom'})+'\n');await until(()=>frames.some(f=>f.id==='during-oom'));
  const failure=await until(async()=>{const s=await state(oom);return s.status==='failed'&&s;});
  assert.match(failure.error,/pi_branch_oom/);assert(oomClosed);
  const ownedPid=Number(readFileSync(join(root,'owned-shell.pid'),'utf8'));assert(Number.isSafeInteger(ownedPid)&&ownedPid>1);
  await until(()=>{try{return execFileSync('ps',['-p',String(ownedPid),'-o','stat='],{encoding:'utf8'}).trim().startsWith('Z');}catch{return true;}});assert.equal(current.exitCode,null);
  assert.equal((await state(healthy)).status,'running');
  pcon.stdin.write(JSON.stringify({type:'prompt',id:'after-oom',message:'synthetic-main-after-oom'})+'\n');await until(()=>frames.some(f=>f.type==='agent_settled'));
  await until(()=>calls.main>0);await until(()=>deliveries.some(d=>d.message==='synthetic-main-responsive'));
  releaseHealthy=true;const survived=await until(async()=>{const s=await state(healthy);if(s.status==='failed')throw Error(s.error);return s.status==='completed'&&s;});
  assert.equal(survived.result,'synthetic-branch-survived');
  await until(async()=>(await rpc({op:'health'})).data.occupied_slots===0);
  const interrupted=await task('synthetic-interrupted');await until(()=>calls.interrupted===1);
  await stop(pcon);current.kill('SIGKILL');await new Promise(r=>current.once('exit',r));await until(()=>interruptedClosed);await broker();
  const before={...calls};await delay(1000);
  assert.equal((await state(interrupted)).status,'paused');assert.equal((await state(interrupted)).pause_reason,'interrupted');
  assert.equal((await state(oom)).status,'failed');assert.equal(calls.oom,before.oom);assert.equal(calls.interrupted,before.interrupted);
  assert.equal((await rpc({op:'health'})).data.occupied_slots,0);
  console.log(JSON.stringify({realSDKReadPersistedWithoutBase64:true,previewRereadAndResume:true,ownedBackgroundReaped:true,brokerCrashRecovery:true,realV8OOM:true,branchHeapMiB:128,brokerSurvived:true,mainRPCAndPconResponsive:true,parallelBranchCompleted:true,slotsReleased:true,noAutomaticReplay:true,syntheticProviderOnly:true,phoneTested:false}));
 }finally{releaseHealthy=true;for(const p of children.reverse())await stop(p);model.closeAllConnections();await new Promise(r=>model.close(r));channel.closeAllConnections();await new Promise(r=>channel.close(r));rmSync(root,{recursive:true,force:true});}
});
