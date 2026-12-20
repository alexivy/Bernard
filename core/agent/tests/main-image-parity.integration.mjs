/** Actual Broker, original Pi RPC and local fake provider. No real model or instance. */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createConnection} from 'node:net';
import {createInterface} from 'node:readline';
import {spawn,execFileSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,realpathSync,lstatSync,readdirSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {PhotonImage} from '@silvia-odwyer/photon-node';
import {createAttachmentSubject} from '../../../connect/webchat/lib/config.mjs';
import {createWebInputStore} from '../runtime/webchat-attachments.mjs';
import {NativeReceiptBatch} from '../runtime/team-receiver.ts';

const repo=fileURLToPath(new URL('../../../',import.meta.url)).replace(/\/$/,'');
const until=async fn=>{const end=Date.now()+30000;while(!await fn()){assert(Date.now()<end,'native image parity timeout');await new Promise(r=>setTimeout(r,15));}};
const stop=async child=>{if(!child||child.exitCode!==null||child.signalCode!==null)return;child.kill('SIGTERM');await new Promise(resolve=>{const timer=setTimeout(()=>child.kill('SIGKILL'),3000);child.once('exit',()=>{clearTimeout(timer);resolve();});});};
const toolNames=body=>(body.tools||[]).map(item=>item.function?.name).filter(Boolean);
const called=(body,name)=>(body.messages||[]).some(message=>(message.tool_calls||[]).some(call=>call.function?.name===name));

function png(){
 const image=new PhotonImage(Uint8Array.from({length:16*12*4},(_,index)=>index%4===3?255:index%251),16,12);
 try{return Buffer.from(image.get_bytes());}finally{image.free();}
}
function nearBudgetPng(seed){
 const side=960,pixels=new Uint8Array(side*side*4);let state=seed>>>0;
 for(let index=0;index<pixels.length;index+=4){
  state^=state<<13;state^=state>>>17;state^=state<<5;state>>>=0;
  pixels[index]=state&255;pixels[index+1]=(state>>>8)&255;pixels[index+2]=(state>>>16)&255;pixels[index+3]=255;
 }
 const image=new PhotonImage(pixels,side,side);
 try{
  const bytes=Buffer.from(image.get_bytes());
  assert(bytes.length>3*1024*1024&&bytes.length<4*1024*1024,'resource PNG is not near the image-byte budget');
  return bytes;
 }finally{image.free();}
}

function streamTool(res,index,name,args){
 const chunk=(delta,finish_reason=null)=>'data: '+JSON.stringify({id:'native-image-'+index,object:'chat.completion.chunk',created:1,model:'synthetic',choices:[{index:0,delta,finish_reason}]})+'\n\n';
 res.writeHead(200,{'content-type':'text/event-stream'});
 res.end(chunk({role:'assistant',tool_calls:[{index:0,id:`call-${index}`,type:'function',function:{name,arguments:JSON.stringify(args)}}]})+chunk({},'tool_calls')+'data: [DONE]\n\n');
}
function streamText(res,index,text){
 const chunk=(delta,finish_reason=null)=>'data: '+JSON.stringify({id:'native-image-'+index,object:'chat.completion.chunk',created:1,model:'synthetic',choices:[{index:0,delta,finish_reason}]})+'\n\n';
 res.writeHead(200,{'content-type':'text/event-stream'});res.end(chunk({role:'assistant',content:text})+chunk({},'stop')+'data: [DONE]\n\n');
}

function appendSyntheticCompaction(file){
 const entries=readFileSync(file,'utf8').trim().split('\n').map(line=>JSON.parse(line)),parent=entries.at(-1),id=randomUUID().slice(0,8);
 assert(parent?.id,'native session has no active leaf');
 const entry={type:'compaction',id,parentId:parent.id,timestamp:new Date().toISOString(),summary:'The earlier image is no longer in effective context. Do not make a new visual judgment; ask the user to reattach it.',firstKeptEntryId:id,tokensBefore:4096,details:{synthetic_boundary:true},fromHook:true};
 writeFileSync(file,JSON.stringify(entry)+'\n',{flag:'a'});
 return entry;
}
function directoryBytes(path){
 const info=lstatSync(path);return info.isDirectory()?readdirSync(path).reduce((total,name)=>total+directoryBytes(join(path,name)),0):info.isFile()?info.size:0;
}
function rssBytes(pid){return Number(execFileSync('ps',['-o','rss=','-p',String(pid)],{encoding:'utf8'}).trim())*1024;}
function piProcess(brokerPid){
 const raw=execFileSync('pgrep',['-P',String(brokerPid)],{encoding:'utf8'}).trim(),pids=raw.split(/\s+/).filter(Boolean).map(Number);
 assert(pids.length,'native Pi child was not running');
 return pids.map(pid=>({pid,rss_bytes:rssBytes(pid)})).sort((left,right)=>right.rss_bytes-left.rss_bytes)[0];
}

test('Webchat images use the ordinary native main tool, retry, stream and history path',{timeout:180000},async()=>{
 const resourceMode=process.env.BERNARD_TEST_ATTACHMENT_RESOURCE==='1';
 const root=realpathSync(mkdtempSync(join(tmpdir(),'native-image-'))),requests=[],clients=[];let child,db,log='',failedOnce=false;
 const model=createServer(async(req,res)=>{
  let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw),index=requests.push(body);requests[index-1]={...body,raw,receivedAt:performance.now()};
  if(!failedOnce){failedOnce=true;res.writeHead(503,{'content-type':'application/json','retry-after':'0'}).end(JSON.stringify({error:{message:'synthetic retry'}}));return;}
  if(raw.includes('SYNTHETIC OTHER SOURCE')){streamText(res,index,'');return;}
  if(raw.includes('SYNTHETIC POST COMPACTION')){streamText(res,index,raw.includes('data:image/png;base64,')?'visual judgment incorrectly retained':'please reattach the image');return;}
  if(raw.includes('SYNTHETIC FOLLOWUP')){streamText(res,index,'history image retained');return;}
  const tools=toolNames(body);
  if(tools.includes('bernard_artifacts')&&!called(body,'bernard_artifacts')){streamTool(res,index,'bernard_artifacts',{request:{op:'list',limit:1}});return;}
  streamText(res,index,'native image answer');
 });
 await new Promise(resolve=>model.listen(0,'127.0.0.1',resolve));
 try{
  const values={BERNARD_BASE_URL:'http://127.0.0.1:'+model.address().port+'/v1',BERNARD_MODEL:'synthetic-other-role',BERNARD_MAIN_MODEL:'synthetic',BERNARD_API:'openai-completions',BERNARD_API_KEY:'fake-only',BERNARD_THINKING:'off',BERNARD_WEB_TOKEN:'fake-only',BERNARD_FEISHU_ENABLED:'true',BERNARD_FEISHU_APP_ID:'fake-app',BERNARD_FEISHU_APP_SECRET:'fake-only',BERNARD_FEISHU_OWNER_OPEN_ID:'fake-owner',BERNARD_FEISHU_CHAT_ID:'fake-chat'};
  const python="import importlib.util,json,sys\nfrom pathlib import Path\ns=importlib.util.spec_from_file_location('launch',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m)\ne,c=m.prepare(Path(sys.argv[2]).resolve(),json.loads(sys.argv[3]));print(json.dumps(e))";
  const prepareEnv={...process.env};delete prepareEnv.BERNARD_CODEX_CONFIG;delete prepareEnv.BERNARD_MEM_MEMORY_ROOT;
  const env=JSON.parse(execFileSync('python3',['-B','-c',python,repo+'/core/launcher/main.py',root,JSON.stringify(values)],{encoding:'utf8',env:prepareEnv}));
  // Insert the controlled native checkpoint below; do not let the length of the
  // synthetic tool traffic trigger main's independent automatic compactor first.
  env.BERNARD_MAIN_AUTO_COMPACT='false';
  const webToken='synthetic-native-image-webchat-token';writeFileSync(join(root,'config/.env'),`BERNARD_WEBCHAT_TOKEN=${webToken}\n`,{mode:0o600});
  for(const name of ['ENVIRONMENT.md','SOUL.md','USER.md'])writeFileSync(join(root,'Bernard',name),'Synthetic native image identity.\n');
  child=spawn(process.execPath,['--experimental-strip-types',repo+'/core/agent/runtime/broker.ts'],{cwd:root,env:{...env,BERNARD_ROLE:'worker',BERNARD_MAIN_HISTORY_TOKEN:''},stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',b=>log+=b);child.stderr.on('data',b=>log+=b);
  const socket=join(root,'.bernard/agent/broker.sock');
  const rpc=data=>new Promise((resolve,reject)=>{const s=createConnection(socket);let raw='';s.on('connect',()=>s.write(JSON.stringify(data)+'\n'));s.on('error',reject);s.on('data',b=>{raw+=b;if(raw.includes('\n')){s.end();resolve(JSON.parse(raw.split('\n')[0]));}});});
  await until(async()=>{if(child.exitCode!==null)throw Error(log);try{return (await rpc({op:'health'})).ok;}catch{return false;}});
  db=new DatabaseSync(join(root,'.bernard/agent/tasks.sqlite'));
  const socketClient=createConnection(socket),frames=[];clients.push(socketClient);createInterface({input:socketClient}).on('line',line=>frames.push(JSON.parse(line)));
  await new Promise(resolve=>socketClient.once('connect',resolve));socketClient.write(JSON.stringify({op:'conversation',version:1,project:'bernard',channel:'webchat:bernard',token:env.BERNARD_MAIN_INGRESS_TOKEN,stream:'main.v1'})+'\n');
  await until(()=>frames.some(frame=>frame.kind==='ready'));
  const command=async(method,params={})=>{const id=randomUUID();socketClient.write(JSON.stringify({id,method,params})+'\n');await until(()=>frames.some(frame=>frame.id===id));const reply=frames.find(frame=>frame.id===id);assert.equal(reply.ok,true,JSON.stringify(reply));return reply.data;};
  const store=createWebInputStore(root),imageBytes=png(),staged=await store.stage([{name:'screen.png',bytes:imageBytes}]),subject=createAttachmentSubject(root)();
  assert(subject);const imageId=randomUUID();
  await command('submit_attachments',{request_id:imageId,text:'SYNTHETIC IMAGE ROOT',batch:staged.batch,parts:staged.parts,subject});
  await until(()=>db.prepare('SELECT status FROM main_turns WHERE id=?').get(imageId)?.status==='delivered');
  const imageRequests=requests.slice();assert.equal(imageRequests.length,3);
  const firstSuccessful=imageRequests.find(request=>request.raw.includes('data:image/png;base64,'));assert(firstSuccessful);
  for(const name of ['bernard_artifacts','tada_tasks','bernard_mem_memory'])assert(toolNames(firstSuccessful).includes(name),name);
  const events=frames.filter(frame=>frame.kind==='main.stream').map(frame=>frame.data);
  assert(events.some(event=>event.event==='run.state'&&event.state==='tool'));assert(!JSON.stringify(events).includes('bernard_artifacts'));
  assert(events.some(event=>event.event==='run.state'&&event.state==='retrying'));
  const payload=JSON.parse(db.prepare('SELECT payload FROM main_turns WHERE id=?').get(imageId).payload);
  for(const key of ['webMainVision','webMainReceipt','webMainProtected','webModelScope','webNativeHistory'])assert.equal(Object.hasOwn(payload,key),false,key);
  let beforeCompactionRequest;
  for(let turn=0;turn<20;turn++){
   const followup=randomUUID(),beforeFollowup=requests.length;await command('submit',{request_id:followup,text:`SYNTHETIC FOLLOWUP ${turn+1}`});
   await until(()=>db.prepare('SELECT status FROM main_turns WHERE id=?').get(followup)?.status==='delivered');
   const turnRequests=requests.slice(beforeFollowup);assert(turnRequests.some(request=>request.raw.includes('data:image/png;base64,')),'matching native scope did not retain the image before compaction');
   assert.equal(db.prepare('SELECT result FROM main_turns WHERE id=?').get(followup).result,'history image retained');
   beforeCompactionRequest=turnRequests.at(-1);
  }
  const encoded=imageBytes.toString('base64'),sessions=db.prepare('SELECT scope,session_file FROM main_sessions').all();
  const imageSession=sessions.find(row=>readFileSync(row.session_file,'utf8').includes(encoded));assert(imageSession,'image-bearing native session not found');
  const boundRoot=join(root,'.bernard','agent','webchat-input'),resourceSamples=[],resourceStaged=[];
  if(resourceMode)for(let batch=0;batch<3;batch++){
   const bytes=nearBudgetPng(0x9e3779b9+batch),resource=await store.stage([{name:`near-budget-${batch+1}.png`,bytes}]),requestId=randomUUID(),beforeResource=requests.length;
   resourceStaged.push(resource);await command('submit_attachments',{request_id:requestId,text:`SYNTHETIC RESOURCE IMAGE ${batch+1}`,batch:resource.batch,parts:resource.parts,subject});
   await until(()=>db.prepare('SELECT status FROM main_turns WHERE id=?').get(requestId)?.status==='delivered');
   const turnRequests=requests.slice(beforeResource);assert(turnRequests.some(request=>request.raw.includes('data:image/png;base64,')),'near-budget image did not enter effective context');
   beforeCompactionRequest=turnRequests.at(-1);store.checkBound(resource.batch,resource.parts,0);
   const pi=piProcess(child.pid);resourceSamples.push({batch:batch+1,image_bytes:bytes.length,native_jsonl_bytes:statSync(imageSession.session_file).size,bound_attachment_bytes:directoryBytes(boundRoot),broker_rss_bytes:rssBytes(child.pid),pi_pid:pi.pid,pi_rss_bytes:pi.rss_bytes});
  }
  const jsonlBytesBefore=statSync(imageSession.session_file).size,boundBytesBefore=directoryBytes(boundRoot),brokerRssBefore=rssBytes(child.pid),piBefore=piProcess(child.pid);
  if(resourceMode)assert(boundBytesBefore>8*1024*1024,'resource mode did not accumulate representative near-budget image batches');
  const config=JSON.parse(readFileSync(env.BERNARD_MAIN_CONFIG,'utf8')),otherRoute=config.routes.find(route=>route.channel!=='webchat:bernard');assert(otherRoute);
  const otherSocket=createConnection(socket),otherFrames=[];clients.push(otherSocket);createInterface({input:otherSocket}).on('line',line=>otherFrames.push(JSON.parse(line)));
  await new Promise(resolve=>otherSocket.once('connect',resolve));otherSocket.write(JSON.stringify({op:'conversation',version:1,project:'bernard',channel:otherRoute.channel,token:env.BERNARD_MAIN_INGRESS_TOKEN})+'\n');
  await until(()=>otherFrames.some(frame=>frame.kind==='ready'));
  const otherId=randomUUID(),beforeOther=requests.length;otherSocket.write(JSON.stringify({id:randomUUID(),method:'submit',params:{request_id:otherId,text:'SYNTHETIC OTHER SOURCE'}})+'\n');
  await until(()=>db.prepare('SELECT status FROM main_turns WHERE id=?').get(otherId)?.status==='suppressed');
  assert.equal(requests.slice(beforeOther).some(request=>request.raw.includes('data:image/png;base64,')),true,'one-session main did not share context across sources');
  assert.equal(piProcess(child.pid).pid,piBefore.pid,'one-session main should not restart Pi across sources');
  store.checkBound(staged.batch,staged.parts,0);for(const resource of resourceStaged)store.checkBound(resource.batch,resource.parts,0);
  const compaction=appendSyntheticCompaction(imageSession.session_file),jsonlBytesAtCompaction=statSync(imageSession.session_file).size,boundBytesAtCompaction=directoryBytes(boundRoot);
  const postCompaction=randomUUID(),beforePostCompaction=requests.length,resumeStarted=performance.now();await command('submit',{request_id:postCompaction,text:'SYNTHETIC POST COMPACTION: make a new visual judgment'});
  await until(()=>requests.length>beforePostCompaction);
  const resumeToProviderMs=requests[beforePostCompaction].receivedAt-resumeStarted;
  await until(()=>db.prepare('SELECT status FROM main_turns WHERE id=?').get(postCompaction)?.status==='delivered');
  const postRequests=requests.slice(beforePostCompaction);
  assert.equal(postRequests.some(request=>request.raw.includes('data:image/png;base64,')),false,'compacted image remained in effective context');
  assert.equal(postRequests.some(request=>request.raw.includes('screen.png')||request.raw.includes('[BERNARD_WEBCHAT_ATTACHMENTS]')),false,'attachment backing data was implicitly reloaded');
  assert.equal(db.prepare('SELECT result FROM main_turns WHERE id=?').get(postCompaction).result,'please reattach the image');
  store.checkBound(staged.batch,staged.parts,0);for(const resource of resourceStaged)store.checkBound(resource.batch,resource.parts,0);
  const persisted=readFileSync(imageSession.session_file,'utf8');assert(persisted.includes(encoded),'historical image was physically removed');assert(persisted.includes(`\"id\":\"${compaction.id}\"`),'compaction checkpoint missing');
  const scanStats={scans:0,bytes:0,records:0,maxRecordBytes:0},scanStarted=performance.now(),latest=new NativeReceiptBatch([],scanStats).latestUser(imageSession.session_file),reconciliationMs=performance.now()-scanStarted;
  const jsonlBytesAfter=statSync(imageSession.session_file).size,boundBytesAfter=directoryBytes(boundRoot),brokerRssAfter=rssBytes(child.pid),piAfter=piProcess(child.pid);
  assert.equal(latest.session_id,db.prepare('SELECT session_id FROM main_sessions WHERE session_file=?').get(imageSession.session_file).session_id);
  assert(jsonlBytesAtCompaction>jsonlBytesBefore&&jsonlBytesAfter>jsonlBytesAtCompaction);assert.equal(boundBytesAtCompaction,boundBytesBefore);assert.equal(boundBytesAfter,boundBytesBefore);assert(resumeToProviderMs>=0&&reconciliationMs>=0);
  const measurement={mode:resourceMode?'representative_near_budget':'small_image_control',turns_before_compaction:21+resourceSamples.length,resource_image_batches:resourceSamples.length,resource_image_bytes_total:resourceSamples.reduce((total,sample)=>total+sample.image_bytes,0),resource_samples:resourceSamples,native_jsonl_bytes_before_compaction:jsonlBytesBefore,native_jsonl_bytes_at_compaction_checkpoint:jsonlBytesAtCompaction,native_jsonl_bytes_after_post_compaction_turn:jsonlBytesAfter,bound_attachment_bytes_before_compaction:boundBytesBefore,bound_attachment_bytes_at_compaction_checkpoint:boundBytesAtCompaction,bound_attachment_bytes_after_post_compaction_turn:boundBytesAfter,resume_submit_to_first_provider_ms:Number(resumeToProviderMs.toFixed(3)),reconciliation_scan_ms:Number(reconciliationMs.toFixed(3)),reconciliation_scan_bytes:scanStats.bytes,reconciliation_scan_records:scanStats.records,broker_rss_bytes_before_scope_retirement:brokerRssBefore,broker_rss_bytes_after_post_compaction_turn:brokerRssAfter,pi_pid_before_scope_retirement:piBefore.pid,pi_rss_bytes_before_scope_retirement:piBefore.rss_bytes,pi_pid_after_post_compaction_turn:piAfter.pid,pi_rss_bytes_after_post_compaction_turn:piAfter.rss_bytes,effective_image_before_compaction:beforeCompactionRequest.raw.includes('data:image/png;base64,'),effective_image_after_compaction:postRequests.some(request=>request.raw.includes('data:image/png;base64,')),disk_image_before_compaction:true,disk_image_after_compaction:persisted.includes(encoded)};
  assert.equal(measurement.effective_image_before_compaction,true);assert.equal(measurement.effective_image_after_compaction,false);assert.equal(measurement.disk_image_after_compaction,true);
  console.log((resourceMode?'ATTACHMENT_RESOURCE_MEASUREMENT ':'ATTACHMENT_COMPACTION_CONTROL ')+JSON.stringify(measurement));
  assert.equal(db.prepare('SELECT count(*) AS total FROM main_sessions').get().total,1);
 }catch(error){throw new Error('requests='+requests.length+'; states='+JSON.stringify(db?.prepare('SELECT id,status,error FROM main_turns').all())+'; broker='+log,{cause:error});}
 finally{clients.forEach(socket=>socket.destroy());await stop(child);db?.close();model.closeAllConnections();await new Promise(resolve=>model.close(resolve));}
});
