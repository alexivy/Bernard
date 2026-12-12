// Adapter for unmodified pi-connect's configurable Pi command. No main ownership here.
import {createConnection} from 'node:net';
import {createInterface} from 'node:readline';
const args=process.argv.slice(2),mode=args.indexOf('--mode');
if(args.includes('-p')||args.includes('--print')||(mode>=0&&args[mode+1]!=='rpc')){
 process.stderr.write('pi-connect-adapter supports RPC sessions only\n');process.exit(1);
}
const socketPath=process.env.BERNARD_AGENT_STATE&&process.env.BERNARD_AGENT_STATE+'/broker.sock';
const project=process.env.CC_PROJECT,channel=process.env.CC_SESSION_KEY;
if(!socketPath||!project||!channel){process.stderr.write('pi-connect-adapter: missing broker route\n');process.exit(1);}
const socket=createConnection(socketPath),pending=new Map();let ready=false,reloading=false,serial=0,reloadHold;
const emit=frame=>{if(!process.stdout.write(JSON.stringify(frame)+'\n'))socket.pause();};
process.stdout.on('drain',()=>socket.resume());
const timer=setTimeout(()=>{process.stderr.write('pi-connect-adapter: broker handshake timed out\n');socket.destroy();process.exitCode=1;},10000);
const input=createInterface({input:process.stdin});input.pause();
socket.on('connect',()=>socket.write(JSON.stringify({op:'conversation',version:1,project,channel,delivery:'deferred',token:process.env.BERNARD_MAIN_INGRESS_TOKEN})+'\n'));
input.on('line',line=>{
 let c;try{if(Buffer.byteLength(line)>48*1024*1024)throw Error();c=JSON.parse(line);}catch{socket.destroy();process.exitCode=1;return;}
 const methods={get_state:'state',prompt:'submit',abort:'cancel',get_commands:'commands',get_available_models:'models',get_session_stats:'stats'};
 const method=methods[c.type];
 if(!method){emit({type:'response',id:c.id,command:c.type,success:false,error:'This command is unavailable for the unique main.'});return;}
 const id=String(++serial),params=method==='submit'?{text:c.message,images:c.images||[]}:{};
 pending.set(id,{id:c.id,command:c.type});
 socket.write(JSON.stringify({id,method,params})+'\n');
});
const lines=createInterface({input:socket});
lines.on('line',line=>{
 try{
  if(Buffer.byteLength(line)>52*1024*1024)throw Error();const frame=JSON.parse(line);
  if(!ready){if(frame.kind!=='ready')throw Error();ready=true;clearTimeout(timer);input.resume();return;}
  if(frame.kind==='reloading'){reloading=true;return;}
  if(frame.kind==='response'){
   const command=pending.get(String(frame.id));if(!command)return;pending.delete(String(frame.id));
   const data=command.command==='get_state'?{sessionId:frame.data?.conversation_id,isStreaming:frame.data?.busy,model:frame.data?.model,thinkingLevel:frame.data?.thinking_level}:frame.data;
   if(command.command==='prompt'&&frame.ok&&data?.delivery!=='deferred')throw Error('broker does not support deferred delivery');
   emit({type:'response',...command,success:frame.ok,data,error:frame.error});
   if(command.command==='prompt'&&frame.ok){
    emit({type:'agent_start'});
    emit({type:'agent_end',messages:[{role:'assistant',content:[{type:'text',text:'NO_REPLY'}],stopReason:'stop'}]});
    emit({type:'agent_settled'});
   }
   return;
  }
 }catch{socket.destroy();process.exitCode=1;}
});
socket.on('error',()=>{clearTimeout(timer);process.stderr.write('pi-connect-adapter: broker connection failed\n');process.exitCode=1;});
socket.on('close',()=>{
 clearTimeout(timer);
 if(reloading&&!pending.size){
  reloadHold=setTimeout(()=>{input.close();process.stdin.destroy();},15000);
  return;
 }
 input.close();process.stdin.destroy();if(pending.size)process.exitCode=1;
});
input.on('close',()=>{clearTimeout(reloadHold);socket.end();});
process.on('SIGTERM',()=>{clearTimeout(reloadHold);socket.destroy();input.close();process.stdin.destroy();});
process.on('SIGINT',()=>{clearTimeout(reloadHold);socket.destroy();input.close();process.stdin.destroy();});
