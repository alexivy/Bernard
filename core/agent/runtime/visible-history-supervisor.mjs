/** [CC] Independent event loop in the killable helper process; never executes user regex or SQLite. */
import {Worker} from 'node:worker_threads';
import {execFile} from 'node:child_process';
import {LIMITS,bytes} from './visible-history-protocol.mjs';
let worker,stageTimer,pageTimer,lease,memoryTimer,memoryProbe,reported=false,stopping=false;
const send=x=>{if(process.connected)process.send(x,()=>{});};
async function stop(code){
 if(stopping)return;stopping=true;
 clearTimeout(stageTimer);clearTimeout(pageTimer);clearTimeout(lease);clearInterval(memoryTimer);memoryProbe?.kill('SIGKILL');
 // [CC] Native teardown might not yield to terminate(); kill this entire process as fallback.
 const hardStop=setTimeout(()=>process.kill(process.pid,'SIGKILL'),200);
 try{await worker?.terminate();}catch{}
 clearTimeout(hardStop);
 if(code)send({error:code,query_aborted:true,incomplete:true});
 if(process.connected)process.disconnect();
}
function deadline(ms,reason){clearTimeout(stageTimer);stageTimer=setTimeout(()=>void stop(reason),ms);}
process.on('disconnect',()=>void stop());
process.on('SIGTERM',()=>void stop());
process.on('SIGINT',()=>void stop());
process.on('message',command=>{
 if(stopping)return;
 if(!command||bytes(command)>LIMITS.request+4096){void stop('request_budget');return;}
 if(command.op==='init'&&!worker){
  // [CC] Threads share this OS lifetime: supervisor death cannot orphan a separate query PID.
  lease=setTimeout(()=>void stop('query_expired'),LIMITS.lifetime);
  worker=new Worker(new URL('./visible-history-worker.mjs',import.meta.url),{execArgv:[],resourceLimits:{maxOldGenerationSizeMb:64}});
  send({worker_pid:process.pid,worker_thread_id:worker.threadId});
  // [CC] Observe the whole helper RSS; this is a soft guard rather than an OS hard limit.
  memoryTimer=setInterval(()=>{
   if(stopping||memoryProbe)return;
   memoryProbe=execFile('/bin/ps',['-o','rss=','-p',String(process.pid)],{env:{LC_ALL:'C'},timeout:200,maxBuffer:1024},(error,stdout)=>{
    memoryProbe=undefined;if(stopping)return;
    const rss=Number(stdout.trim());
    if(error||!Number.isFinite(rss)||rss<=0)void stop('memory_monitor_failed');
    else if(rss>LIMITS.observedRssKiB)void stop('memory_budget');
   });
  },LIMITS.rssPoll);
  deadline(LIMITS.startup,'startup_timeout');
  worker.on('message',value=>{
   if(stopping)return;
   if(!value||bytes(value)>LIMITS.response){void stop('response_budget');return;}
   if(value.stage==='compile')deadline(LIMITS.compile,'compile_timeout');
   else if(value.stage==='item'){deadline(LIMITS.item,'item_timeout');if(!reported){reported=true;send({worker_processing:true});}}
   else if(value.ready||value.verified){clearTimeout(stageTimer);send(value);}
   else if(value.page){clearTimeout(stageTimer);clearTimeout(pageTimer);send(value);}
   else if(value.error)void stop(value.error);
  });
  worker.on('exit',()=>{if(!stopping)void stop('worker_exited');});
  worker.on('error',()=>void stop('worker_unavailable'));
  worker.postMessage(command);
 }else if(command.op==='verify'&&worker){deadline(LIMITS.item,'item_timeout');worker.postMessage(command);
 }else if(command.op==='page'&&worker){
  reported=false;pageTimer=setTimeout(()=>void stop('page_timeout'),LIMITS.pageTime+100);
  deadline(LIMITS.item,'item_timeout');worker.postMessage(command);
 }else if(command.op==='close')void stop();
 else void stop('invalid_protocol');
});
