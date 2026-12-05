import {spawn,type ChildProcessWithoutNullStreams} from 'node:child_process';
import {existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import type {Worker} from '../src/controller.ts';

type Policy={command:string[];idle_grace_ms:number;ready_timeout_ms:number};
const maxTimer=2_147_483_647;
type Provider={child:ChildProcessWithoutNullStreams;ready:Promise<void>;exited:Promise<void>;held:boolean;stopping:boolean};
export type ActivityRelease=()=>void;
export function hostActivityPolicy(root:string):Policy|undefined{
 const file=join(root,'config','host-activity.json');if(!existsSync(file))return;
 const p=JSON.parse(readFileSync(file,'utf8'));
 if(!p||typeof p!=='object'||Array.isArray(p)||Object.keys(p).some(k=>!['command','idle_grace_ms','ready_timeout_ms'].includes(k))||
  !Array.isArray(p.command)||!p.command.length||p.command.some((v:unknown)=>typeof v!=='string'||!v.trim()||v.includes('\0'))||
  p.idle_grace_ms!==undefined&&(!Number.isSafeInteger(p.idle_grace_ms)||p.idle_grace_ms<0||p.idle_grace_ms>maxTimer)||
  p.ready_timeout_ms!==undefined&&(!Number.isSafeInteger(p.ready_timeout_ms)||p.ready_timeout_ms<1||p.ready_timeout_ms>maxTimer))throw Error('host_activity_invalid_config');
 return {command:p.command,idle_grace_ms:p.idle_grace_ms??2000,ready_timeout_ms:p.ready_timeout_ms??10000};
}
export class HostActivity{
 private leases=new Map<symbol,string>();
 private provider?:Provider;
 private retiring?:Promise<void>;
 private idle?:ReturnType<typeof setTimeout>;
 private retry?:ReturnType<typeof setTimeout>;
 private retries=0;
 private cleanupPending=false;
 private closed=false;
 private closing?:Promise<void>;
 private error?:string;
 private readonly root:string;
 private readonly policy:Policy|undefined;
 constructor(root:string,policy=hostActivityPolicy(root)){this.root=root;this.policy=policy;}
 status(){return {enabled:!!this.policy,active:this.leases.size,held:!!this.provider?.held,cleanup_pending:this.cleanupPending,kinds:[...new Set(this.leases.values())],error:this.error||null};}
 async acquire(kind:string):Promise<ActivityRelease>{
  if(this.closed)throw Error('host_activity_closed');
  const key=Symbol();if(!this.leases.size)this.retries=0;
  this.leases.set(key,kind);clearTimeout(this.idle);clearTimeout(this.retry);
  const release=()=>{if(this.leases.delete(key)&&!this.leases.size)this.scheduleIdle();};
  try{if(this.policy)await this.ensure();if(this.closed)throw Error('host_activity_closed');return release;}
  catch(error){release();throw error;}
 }
 async run<T>(kind:string,operation:()=>Promise<T>):Promise<T>{
  const release=await this.acquire(kind);try{return await operation();}finally{release();}
 }
 private scheduleIdle(){
  clearTimeout(this.retry);clearTimeout(this.idle);
  if(this.closed)return;
  this.idle=setTimeout(()=>{if(!this.leases.size)void this.retire().then(()=>{if(this.cleanupPending)this.recover();});},this.policy?.idle_grace_ms??0);this.idle.unref();
 }
 private recover(){
  if(this.closed||!this.leases.size&&!this.cleanupPending||this.retries>=3)return;
  clearTimeout(this.retry);
  this.retry=setTimeout(()=>{
   if(!this.closed&&(this.leases.size||this.cleanupPending))void this.ensure().then(()=>{if(!this.leases.size)return this.retire();}).catch(()=>this.recover());
  },500*2**this.retries++);this.retry.unref();
 }
 private async ensure(allowClosed=false):Promise<void>{
  await this.retiring;
  if(this.closed&&!allowClosed)throw Error('host_activity_closed');
  if(this.provider)return this.provider.ready;
  const policy=this.policy!;
  let accept!:()=>void,reject!:(e:Error)=>void,exited!:()=>void;
  const ready=new Promise<void>((yes,no)=>{accept=yes;reject=no;});void ready.catch(()=>{});
  const exit=new Promise<void>(resolve=>{exited=resolve;});
  const child=spawn(policy.command[0],policy.command.slice(1),{cwd:this.root,stdio:['pipe','pipe','pipe']});
  const provider:Provider={child,ready,exited:exit,held:false,stopping:false};this.provider=provider;
  let settled=false,buffer='',bytes=0;
  const fail=(code:string)=>{this.error=code;if(!settled){settled=true;clearTimeout(timer);reject(Error(code));}if(this.provider===provider)void this.retire().then(()=>this.recover());};
  const timer=setTimeout(()=>fail('host_activity_ready_timeout'),policy.ready_timeout_ms);
  child.stderr.resume();child.stdin.on('error',()=>{});
  child.stdout.on('data',(chunk:Buffer)=>{
   bytes+=chunk.length;if(bytes>8192){fail('host_activity_protocol_error');return;}
   buffer+=chunk.toString('utf8');const end=buffer.indexOf('\n');if(end<0||settled)return;
   try{
    const message=JSON.parse(buffer.slice(0,end));if(message?.version!==1||message.ready!==true)throw Error();
    settled=true;clearTimeout(timer);provider.held=true;this.error=undefined;accept();
   }catch{fail('host_activity_protocol_error');}
  });
  const finish=(code:string)=>{
   clearTimeout(timer);exited();provider.held=false;
   if(!settled){settled=true;this.error=code;reject(Error(code));}
   if(this.provider===provider)this.provider=undefined;
   if(!provider.stopping&&!this.closed){this.error=code;this.cleanupPending=true;this.recover();}
  };
  child.once('error',()=>finish('host_activity_spawn_failed'));
  child.once('exit',code=>{
   if(provider.stopping){this.cleanupPending=code!==0;if(code!==0)this.error='host_activity_release_failed';}
   finish('host_activity_adapter_exited');
  });
  return ready;
 }
 private async waitExit(provider:Provider,ms:number){
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{return await Promise.race([provider.exited.then(()=>true),new Promise<false>(resolve=>{timer=setTimeout(()=>resolve(false),ms);})]);}
  finally{clearTimeout(timer);}
 }
 private retire():Promise<void>{
  if(this.retiring)return this.retiring;
  const provider=this.provider;if(!provider)return Promise.resolve();
  provider.stopping=true;provider.child.stdin.end();
  this.retiring=(async()=>{
   if(!await this.waitExit(provider,Math.min(maxTimer,2*this.policy!.ready_timeout_ms+1000))){provider.child.kill('SIGTERM');if(!await this.waitExit(provider,1000)){provider.child.kill('SIGKILL');await this.waitExit(provider,1000);}}
   provider.child.stdout.destroy();provider.child.stderr.destroy();
   if(this.provider===provider)this.provider=undefined;
  })().finally(()=>{this.retiring=undefined;if(this.cleanupPending)this.recover();});
  return this.retiring;
 }
 close():Promise<void>{
  if(this.closing)return this.closing;
  this.closed=true;clearTimeout(this.idle);clearTimeout(this.retry);
  return this.closing=(async()=>{
   await this.retire();
   if(this.cleanupPending){await this.ensure(true).catch(()=>{});await this.retire();}
  })();
 }
}
export function withHostActivity<T>(activity:HostActivity|undefined,kind:string,operation:()=>Promise<T>):Promise<T>{return activity?activity.run(kind,operation):operation();}
export function activityWorker<T>(activity:HostActivity|undefined,kind:string,factory:(job:T)=>Promise<Worker>):(job:T)=>Promise<Worker>{
 if(!activity)return factory;
 return async job=>{
  const release=await activity.acquire(kind);let worker:Worker;
  try{worker=await factory(job);}catch(error){release();throw error;}
  let disposal:Promise<void>|undefined;
  return {
   get sessionFile(){return worker.sessionFile;},get appliedRevision(){return worker.appliedRevision;},
   run:(events,revision)=>worker.run(events,revision),abort:()=>worker.abort(),
   get verifyStopped(){return worker.verifyStopped?()=>worker.verifyStopped!():undefined;},
   get review(){return worker.review?(signal:AbortSignal)=>worker.review!(signal):undefined;},
   dispose:()=>disposal??=(async()=>{try{await worker.dispose();}finally{release();}})(),
  };
 };
}
