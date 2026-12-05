import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {StringDecoder} from 'node:string_decoder';
import {nativeLaunch} from '../../codex/plugins/bernard-codex/lib/native-launch.mjs';

export class ClaudeClient{
  constructor({cwd,environment,onEvent=()=>{},onStderr=()=>{},spawnProcess=spawn,timeoutMs=15000}={}){Object.assign(this,{cwd,environment,onEvent,onStderr,spawnProcess,timeoutMs});this.pending=new Map();this.serial=0;}
  async start(){
    const launch=nativeLaunch(process.execPath,['--experimental-strip-types',fileURLToPath(new URL('./sdk-host.mjs',import.meta.url))],this.environment);
    this.child=this.spawnProcess(launch.command,launch.args,{cwd:this.cwd,env:launch.env,stdio:['pipe','pipe','pipe'],detached:process.platform!=='win32'});
    // detached spawn creates a private POSIX process group led by this host.
    // Capture only the PID returned by our spawn; never accept a group from an
    // event or a request. Test transports without a PID use child.kill only.
    if(process.platform!=='win32'&&Number.isInteger(this.child.pid)&&this.child.pid>1&&this.child.pid!==process.pid)this.group=this.child.pid;
    const decoder=new StringDecoder('utf8');let buffer='';
    const fail=(failure='claude_host_disconnected',metadata={})=>{
      for(const value of this.pending.values()){clearTimeout(value.timer);value.reject(Error(failure));}this.pending.clear();
      if(this.failure)return;this.failure=failure;
      if(!this.closed)try{this.onEvent({failure,...metadata});}catch{}
      // The same bounded tree cleanup handles fatal protocol errors and a host
      // that exited before its descendants. It is safe to race normal close.
      // Keep the rejection available to close's callers without creating an
      // unhandled rejection in this synchronous event callback.
      void this.close().catch(()=>{});
    };
    this.exited=new Promise(resolve=>this.child.once('exit',resolve));
    this.child.on('error',()=>fail('claude_host_process_error'));
    this.child.on('exit',(code,signal)=>{this.hostExited=true;fail(`claude_host_disconnected (code=${code}, signal=${signal})`,{host_exit_code:code,host_exit_signal:signal});});
    this.child.stdin.on('error',()=>fail('claude_host_write_failed'));
    this.child.stderr.on('data',chunk=>{try{this.onStderr(String(chunk));}catch{}});
    this.child.stdout.on('data',chunk=>{
      if(this.failure)return;
      buffer+=decoder.write(chunk);
      if(Buffer.byteLength(buffer)>16*1024*1024){fail('claude_host_frame_limit');return;}
      let end;
      while((end=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,end);buffer=buffer.slice(end+1);if(!line)continue;
        let message;
        try{message=JSON.parse(line);if(!message||typeof message!=='object'||Array.isArray(message))throw Error();}
        catch{fail('claude_host_invalid_json');return;}
        try{
          const pending=this.pending.get(message.id);
          if(pending){this.pending.delete(message.id);clearTimeout(pending.timer);message.error?pending.reject(Error(message.error)):pending.resolve(message.value);}
          else this.onEvent(message);
        }catch{fail('claude_host_event_handler_failed');return;}
      }
    });
    const result=await this.request('check');if(!result.ready)throw Error('claude_sdk_public_api_missing');
  }
  request(op,params={}){if(this.failure||this.closed&&op!=='close')return Promise.reject(Error(this.failure||'claude_host_closed'));return new Promise((resolve,reject)=>{
    const id=++this.serial,timer=setTimeout(()=>{this.pending.delete(id);reject(Error('claude_host_request_uncertain'));},this.timeoutMs);
    this.pending.set(id,{resolve,reject,timer});
    try{this.child.stdin.write(JSON.stringify({id,op,params})+'\n');}catch(error){clearTimeout(timer);this.pending.delete(id);reject(error);}
  });}
  close(){
    if(this.closing)return this.closing;
    if(!this.child)return Promise.resolve();this.closed=true;
    this.closing=Promise.resolve().then(()=>this.shutdown());return this.closing;
  }
  async shutdown(){
    // Ask the public SDK to stop its CLI and tools before shutting down the
    // helper. A bounded group fallback also covers an unresponsive grandchild.
    if(!this.failure&&!this.hostExited)try{await this.request('close');}catch{}
    this.child.stdin.end();
    // macOS reports EPERM for a group whose last members are exiting. The
    // group still exists, so keep waiting within the bounded deadline below.
    const signal=kind=>{
      try{if(this.group)process.kill(-this.group,kind);else if(!this.hostExited)this.child.kill(kind);}
      catch(error){if(!['ESRCH','EPERM'].includes(error.code))throw error;}
    };
    const alive=()=>{
      if(!this.group)return !this.hostExited&&this.child.exitCode===null;
      try{process.kill(-this.group,0);return true;}catch(error){if(error.code==='ESRCH')return false;if(error.code==='EPERM')return true;throw error;}
    };
    signal('SIGTERM');const deadline=Date.now()+1500;
    // Waiting for the host alone misses TERM-resistant tools left in its group.
    while(alive()&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,20));
    if(alive())signal('SIGKILL');
    let timer;await Promise.race([this.exited,new Promise(resolve=>timer=setTimeout(resolve,1500))]);clearTimeout(timer);
    // A close request or a KILL signal is not an exit observation. Only the
    // bound POSIX group and a confirmed host exit can supply positive evidence.
    this.stopVerified=!!this.group&&this.hostExited===true&&!alive();
    // Repeated close must not signal a PID/group that could later be reused.
    this.group=undefined;
  }
}
