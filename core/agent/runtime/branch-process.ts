import {spawn,type ChildProcess} from 'node:child_process';
import {Socket} from 'node:net';
import {fileURLToPath} from 'node:url';

export const FRAME_BYTES=256*1024;
export const RESULT_BYTES=64*1024;
/** LF framing is bounded before decoding/JSON.parse, including unterminated frames. */
export class ControlChannel {
 private frameBuffer=Buffer.allocUnsafe(FRAME_BYTES);private bytes=0;private sent=0;private received=0;private readBytes=0;private writtenBytes=0;
 readonly socket:Socket;readonly receive:(frame:any)=>void;readonly fail:(error:Error)=>void;
 constructor(socket:Socket,receive:(frame:any)=>void,fail:(error:Error)=>void){
  this.socket=socket;this.receive=receive;this.fail=fail;
  socket.on('data',(chunk:Buffer)=>{
   try{this.readBytes+=chunk.length;if(this.readBytes>16*1024*1024)throw Error('pi_ipc_total_limit');let from=0,end:number;
    while(from<chunk.length){end=chunk.indexOf(10,from);const stop=end<0?chunk.length:end;
     const part=chunk.subarray(from,stop);this.bytes+=part.length;
     if(this.bytes>FRAME_BYTES)throw Error('pi_ipc_frame_limit');part.copy(this.frameBuffer,this.bytes-part.length);
     if(end<0)break;
     if(++this.received>32768)throw Error('pi_ipc_event_limit');
     const raw=this.frameBuffer.subarray(0,this.bytes);this.bytes=0;
     const frame=JSON.parse(raw.toString('utf8'));if(!frame||typeof frame!=='object'||Array.isArray(frame))throw Error('pi_ipc_invalid');
     this.receive(frame);from=end+1;
    }
   }catch{this.fail(Error('pi_ipc_invalid_or_over_budget'));}
  });socket.on('error',()=>this.fail(Error('pi_ipc_closed')));
 }
 send(frame:any){
  const raw=JSON.stringify(frame);
  this.writtenBytes+=Buffer.byteLength(raw);
  if(this.writtenBytes>16*1024*1024||Buffer.byteLength(raw)>FRAME_BYTES||++this.sent>32768||this.socket.writableLength>FRAME_BYTES*2)throw Error('pi_ipc_send_limit');
  this.socket.write(raw+'\n');
 }
}
function childDiagnostic(value:unknown){
 const code=typeof value==='string'&&/^(pi_|team_)[a-z_]+$/.test(value)?value.slice(0,100):'pi_child_rejected';
 if(/image_/.test(code))return code+'：图片预算或引用校验失败；原历史/附件保留，请生成受限静态预览，或显式新建事项。';
 if(/session_.*budget/.test(code))return code+'：会话文件/记录预算超限；原历史保留，请显式新建事项或经审阅离线处理，不会自动重跑。';
 return code;
}
export class BranchProcess {
 readonly child:ChildProcess;readonly channel:ControlChannel;readonly exited:Promise<void>;
 private pending=new Map<number,{resolve:(value:any)=>void;reject:(error:Error)=>void;timer?:ReturnType<typeof setTimeout>}>();
 private serial=0;private inbound=0;private dead?:Error;private stopping=false;
 private logBytes=0;private oom=false;private stderrTail='';
 constructor(options:{entry?:string;cwd:string;env?:NodeJS.ProcessEnv;heapMb?:number;onRequest?:(op:string,data:any)=>Promise<any>}){
  const heap=options.heapMb??192;if(!Number.isInteger(heap)||heap<32||heap>1024)throw Error('pi_branch_heap_invalid');
  const child=this.child=spawn(process.execPath,['--experimental-strip-types',`--max-old-space-size=${heap}`,
   options.entry||fileURLToPath(new URL('./pi-branch-child.ts',import.meta.url))],{
   cwd:options.cwd,env:options.env||process.env,detached:process.platform!=='win32',stdio:['ignore','pipe','pipe','pipe']});
  const kill=()=>{try{if(process.platform!=='win32'&&child.pid)process.kill(-child.pid,'SIGKILL');else child.kill('SIGKILL');}catch{}};
  this.channel=new ControlChannel(child.stdio[3] as Socket,frame=>{
   if(frame.type==='reply'&&Number.isSafeInteger(frame.id)){
    const p=this.pending.get(frame.id);if(!p)return;this.pending.delete(frame.id);clearTimeout(p.timer);
    frame.ok===true?p.resolve(frame.data):p.reject(Error(childDiagnostic(frame.error)));
   }else if(frame.type==='request'&&Number.isSafeInteger(frame.id)&&typeof frame.op==='string'){
    if(++this.inbound>16||!options.onRequest){this.fail(Error('pi_child_unexpected_request'));kill();return;}
    // Serialize state mutations; the child awaits every receipt/report response.
    this.requests=this.requests.then(async()=>{try{const data=await options.onRequest!(frame.op,frame.data);this.channel.send({type:'reply',id:frame.id,ok:true,data});}
     catch{try{this.channel.send({type:'reply',id:frame.id,ok:false,error:'pi_host_request_rejected'});}catch{kill();}}finally{this.inbound--;}});
   }else{this.fail(Error('pi_child_invalid_control'));kill();}
  },error=>{this.fail(error);kill();});
  const logs=(chunk:Buffer,stderr=false)=>{
   this.logBytes+=chunk.length;
   if(stderr){this.stderrTail=(this.stderrTail+chunk.toString('utf8')).slice(-1024);if(/heap out of memory|allocation failed|reached heap limit/i.test(this.stderrTail))this.oom=true;}
   // Drain small diagnostics; never forward raw stdout/stderr, credentials or native events.
   if(this.logBytes>1024*1024){this.fail(Error('pi_child_log_limit'));kill();}
  };
  child.stdout!.on('data',b=>logs(b));child.stderr!.on('data',b=>logs(b,true));
  child.once('error',()=>this.fail(Error('pi_child_start_failed')));
  this.exited=new Promise(resolve=>child.once('close',(code,signal)=>{
   kill();this.fail(Error(this.oom?'pi_branch_oom: 已保留会话；减少图片后显式续办，不会自动重跑。':`pi_branch_exited: code=${code}, signal=${signal||'none'}；检查分支预算后显式续办。`));resolve();
  }));
 }
 private requests:Promise<void>=Promise.resolve();
 private fail(error:Error){this.dead??=error;for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(this.dead);}this.pending.clear();}
 request(op:string,data:any={},timeoutMs=30000):Promise<any>{
  if(this.dead)return Promise.reject(this.dead);if(this.pending.size>=128)return Promise.reject(Error('pi_ipc_pending_limit'));
  const id=++this.serial;return new Promise((resolve,reject)=>{
   const timer=timeoutMs?setTimeout(()=>{this.pending.delete(id);reject(Error('pi_child_acceptance_unknown'));void this.stop();},timeoutMs):undefined;
   this.pending.set(id,{resolve,reject,timer});
   try{this.channel.send({type:'request',id,op,data});}catch(error){clearTimeout(timer);this.pending.delete(id);reject(error);}
  });
 }
 async stop(){
  if(this.stopping)return this.exited;this.stopping=true;
  try{this.channel.send({type:'stop'});}catch{}
  const timer=setTimeout(()=>{try{if(process.platform!=='win32'&&this.child.pid)process.kill(-this.child.pid,'SIGKILL');else this.child.kill('SIGKILL');}catch{}},3000);
  try{await this.exited;}finally{clearTimeout(timer);}
 }
 async verifyStopped(){
  await this.exited;
  const pid=this.child.pid;if(!pid)return true;
  if(process.platform==='win32')return false;
  try{process.kill(-pid,0);return false;}catch(error){return (error as NodeJS.ErrnoException).code==='ESRCH';}
 }
}
