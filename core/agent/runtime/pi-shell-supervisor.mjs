// One lightweight shell owner per SDK session. Its private liveness pipe closes
// even on V8 fatal OOM; detached shells cannot outlive that pipe.
import {spawn} from 'node:child_process';
import {Socket} from 'node:net';
const control=new Socket({fd:3,readable:true,writable:true}),runs=new Map(),groups=new Set();
let chunks=[],bytes=0,stopping=false;
function kill(pid){try{if(process.platform!=='win32')process.kill(-pid,'SIGKILL');else process.kill(pid,'SIGKILL');}catch{}}
function stop(){if(stopping)return;stopping=true;for(const pid of groups)kill(pid);for(const r of runs.values())clearTimeout(r.timer);control.destroy();process.exit(0);}
function send(frame){if(stopping)return;const raw=JSON.stringify(frame)+'\n';if(Buffer.byteLength(raw)>256*1024||control.writableLength>1024*1024){stop();return false;}return control.write(raw);}
control.on('close',stop);control.on('error',stop);process.on('SIGTERM',stop);process.on('SIGINT',stop);
function sweepGroups(){for(const pid of groups){try{process.kill(process.platform==='win32'?pid:-pid,0);}catch{groups.delete(pid);}}}
const sweep=setInterval(sweepGroups,1000);sweep.unref();
function receive(data){
 if(data.op==='abort'){const r=runs.get(data.id);if(r){r.aborted=true;kill(r.child.pid);}return;}
 if(data.op!=='exec'||runs.has(data.id)||!Number.isSafeInteger(data.id)||typeof data.command!=='string'||typeof data.cwd!=='string'||!data.config||typeof data.config.shell!=='string'||!Array.isArray(data.config.args))throw Error();
 sweepGroups();if(groups.size>=16){send({id:data.id,type:'result',error:'pi_shell_process_budget'});return;}
 const {config,command}=data,child=spawn(config.shell,config.commandTransport==='stdin'?config.args:[...config.args,command],{
  cwd:data.cwd,env:data.env||process.env,detached:process.platform!=='win32',stdio:[config.commandTransport==='stdin'?'pipe':'ignore','pipe','pipe']});
 const run={child};runs.set(data.id,run);if(child.pid)groups.add(child.pid);
 child.stdin?.on('error',()=>{});if(config.commandTransport==='stdin')child.stdin.end(command);
 for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>{
  if(!send({id:data.id,type:'data',data:chunk.toString('base64')})){stream.pause();control.once('drain',()=>stream.resume());}
 });
 child.once('error',()=>{runs.delete(data.id);clearTimeout(run.timer);send({id:data.id,type:'result',error:'pi_shell_start_failed'});});
 child.once('exit',(code,signal)=>{
  let finished=false;const finish=()=>{if(finished)return;finished=true;
  runs.delete(data.id);clearTimeout(run.timer);child.stdout.destroy();child.stderr.destroy();
  send({id:data.id,type:'result',error:run.aborted?'aborted':run.timedOut?`timeout:${data.timeout}`:undefined,
   exitCode:code??(signal?128+({SIGKILL:9,SIGTERM:15,SIGINT:2}[signal]||1):1)});
  };if(child.stdout.readableEnded&&child.stderr.readableEnded)finish();else{const timer=setTimeout(finish,100);child.once('close',()=>{clearTimeout(timer);finish();});}
  // Background commands remain owned until session teardown; normal groups
  // disappear and are removed by the sweep, preserving normal shell semantics.
 });
 if(data.timeout!==undefined){if(!Number.isFinite(data.timeout)||data.timeout<=0)throw Error();run.timer=setTimeout(()=>{run.timedOut=true;kill(child.pid);},Math.min(data.timeout*1000,2147483647));}
}
control.on('data',chunk=>{try{
 let from=0,end;while(from<chunk.length){end=chunk.indexOf(10,from);const stop=end<0?chunk.length:end,part=chunk.subarray(from,stop);bytes+=part.length;if(bytes>256*1024)throw Error();chunks.push(part);if(end<0)break;
  const data=JSON.parse(Buffer.concat(chunks,bytes).toString());chunks=[];bytes=0;receive(data);from=end+1;
 }
}catch{stop();}});
