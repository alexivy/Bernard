import {spawn} from 'node:child_process';
import {StringDecoder} from 'node:string_decoder';
import {nativeLaunch} from '../codex/plugins/bernard-codex/lib/native-launch.mjs';

export class NativeHostClient{
  constructor({hostScript,errorPrefix,readyError,cwd,environment,onEvent=()=>{},onStderr=()=>{},spawnProcess=spawn,timeoutMs=15000}={}){
    Object.assign(this,{hostScript,errorPrefix,readyError,cwd,environment,onEvent,onStderr,spawnProcess,timeoutMs});
    this.pending=new Map();
    this.serial=0;
  }
  async start(){
    const p=this.errorPrefix;
    const launch=nativeLaunch(process.execPath,['--experimental-strip-types',this.hostScript],this.environment);
    this.child=this.spawnProcess(launch.command,launch.args,{cwd:this.cwd,env:launch.env,stdio:['pipe','pipe','pipe'],detached:process.platform!=='win32'});
    if(process.platform!=='win32'&&Number.isInteger(this.child.pid)&&this.child.pid>1&&this.child.pid!==process.pid)this.group=this.child.pid;
    const decoder=new StringDecoder('utf8');let buffer='';
    const fail=(failure=`${p}_disconnected`,metadata={})=>{
      for(const value of this.pending.values()){clearTimeout(value.timer);value.reject(Error(failure));}
      this.pending.clear();
      if(this.failure)return;
      this.failure=failure;
      if(!this.closed)try{this.onEvent({failure,...metadata});}catch{}
      void this.close().catch(()=>{});
    };
    this.exited=new Promise(resolve=>this.child.once('exit',resolve));
    this.child.on('error',()=>fail(`${p}_process_error`));
    this.child.on('exit',(code,signal)=>{this.hostExited=true;fail(`${p}_disconnected (code=${code}, signal=${signal})`,{host_exit_code:code,host_exit_signal:signal});});
    this.child.stdin.on('error',()=>fail(`${p}_write_failed`));
    this.child.stderr.on('data',chunk=>{try{this.onStderr(String(chunk));}catch{}});
    this.child.stdout.on('data',chunk=>{
      if(this.failure)return;
      buffer+=decoder.write(chunk);
      if(Buffer.byteLength(buffer)>16*1024*1024){fail(`${p}_frame_limit`);return;}
      let end;
      while((end=buffer.indexOf('\n'))>=0){
        const line=buffer.slice(0,end);buffer=buffer.slice(end+1);
        if(!line)continue;
        let message;
        try{message=JSON.parse(line);if(!message||typeof message!=='object'||Array.isArray(message))throw Error();}
        catch{fail(`${p}_invalid_json`);return;}
        try{
          const pending=this.pending.get(message.id);
          if(pending){this.pending.delete(message.id);clearTimeout(pending.timer);message.error?pending.reject(Error(message.error)):pending.resolve(message.value);}
          else this.onEvent(message);
        }catch{fail(`${p}_event_handler_failed`);return;}
      }
    });
    const result=await this.request('check');
    if(!result?.ready)throw Error(this.readyError);
  }
  request(op,params={}){
    if(this.failure||this.closed&&op!=='close')return Promise.reject(Error(this.failure||`${this.errorPrefix}_closed`));
    return new Promise((resolve,reject)=>{
      const id=++this.serial,timer=setTimeout(()=>{this.pending.delete(id);reject(Error(`${this.errorPrefix}_request_uncertain`));},this.timeoutMs);
      this.pending.set(id,{resolve,reject,timer});
      try{this.child.stdin.write(JSON.stringify({id,op,params})+'\n');}
      catch(error){clearTimeout(timer);this.pending.delete(id);reject(error);}
    });
  }
  close(){
    if(this.closing)return this.closing;
    if(!this.child)return Promise.resolve();
    this.closed=true;
    this.closing=Promise.resolve().then(()=>this.shutdown());
    return this.closing;
  }
  async shutdown(){
    if(!this.failure&&!this.hostExited)try{await this.request('close');}catch{}
    try{this.child.stdin.end();}catch{}
    const signal=kind=>{
      try{
        if(this.group)process.kill(-this.group,kind);
        else if(!this.hostExited)process.platform==='win32'?this.child.kill():this.child.kill(kind);
      }catch(error){if(!['ESRCH','EPERM'].includes(error.code))throw error;}
    };
    const alive=()=>{
      if(!this.group)return !this.hostExited&&this.child.exitCode===null;
      try{process.kill(-this.group,0);return true;}
      catch(error){if(error.code==='ESRCH')return false;if(error.code==='EPERM')return true;throw error;}
    };
    signal('SIGTERM');const deadline=Date.now()+1500;
    while(alive()&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,20));
    if(alive())signal('SIGKILL');
    let timer;await Promise.race([this.exited,new Promise(resolve=>timer=setTimeout(resolve,1500))]);clearTimeout(timer);
    this.stopVerified=(process.platform==='win32'?this.hostExited===true:!!this.group&&this.hostExited===true)&&!alive();
    this.group=undefined;
  }
}
