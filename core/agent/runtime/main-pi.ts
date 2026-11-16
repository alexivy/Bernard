import {spawn,type ChildProcessWithoutNullStreams} from 'node:child_process';
import {createInterface} from 'node:readline';
import {withHostActivity,type HostActivity} from './host-activity.ts';

export type Frame=Record<string,any>;
export interface MainRunner {
 state():Promise<Frame>;
 run(command:Frame,event:(frame:Frame)=>void):Promise<string>;
 control(command:Frame):Promise<Frame>;
 close():Promise<void>;
}

/** One original Pi RPC process, shared by all frontend routes. No Pi internals. */
export class MainPi implements MainRunner {
 private child?:ChildProcessWithoutNullStreams;
 private starting?:Promise<void>;
 private serial=0;
 private pending=new Map<string,{resolve:(x:Frame)=>void;reject:(e:Error)=>void;timer:ReturnType<typeof setTimeout>}>();
 private active?:{event:(x:Frame)=>void;resolve:()=>void;reject:(e:Error)=>void;text:string;error?:string};
 private closing=false;
 private options:{command:string[];cwd:string;env:NodeJS.ProcessEnv;resume:()=>string|undefined;save:(state:Frame)=>void;acceptTimeoutMs?:number;activity?:HostActivity};
 constructor(options:MainPi['options']){this.options=options;}
 private async start(){if(this.child)return;return withHostActivity(this.options.activity,'main-start',()=>this.startProcess());}
 private async startProcess(){
  if(this.child)return;
  if(this.starting)return this.starting;
  this.starting=(async()=>{
   if(this.closing)throw Error('main_stopping');
   const [bin,...args]=this.options.command;
   const resume=this.options.resume();
   const child=this.child=spawn(bin,[...args,...(resume?['--session',resume]:[])],{cwd:this.options.cwd,env:this.options.env,stdio:['pipe','pipe','pipe']});
   // Stderr is intentionally not copied into RPC responses or user messages.
   child.stderr.resume();
   child.stdin.on('error',()=>{if(this.child===child){this.failed(Error('main_write_failed'));child.kill();}});
   child.once('error',()=>{if(this.child===child)this.failed(Error('main_process_unavailable'));});
   child.once('exit',()=>{if(this.child===child)this.failed(Error('main_process_exited'));});
   const lines=createInterface({input:child.stdout});
   lines.on('line',line=>{try{this.receive(JSON.parse(line));}catch{this.failed(Error('main_invalid_rpc'));child.kill();}});
   await this.raw({type:'get_state'}).then(x=>this.options.save(x.data||{}));
  })().finally(()=>{this.starting=undefined;});
  return this.starting;
 }
 private failed(error:Error){
  this.child=undefined;
  for(const item of this.pending.values()){clearTimeout(item.timer);item.reject(error);}this.pending.clear();
  this.active?.reject(error);
 }
 private receive(frame:Frame){
  if(frame.type==='response'){
   const item=this.pending.get(String(frame.id));if(!item)return;
   this.pending.delete(String(frame.id));clearTimeout(item.timer);
   if(frame.success===false)item.reject(Error('main_command_rejected'));else item.resolve(frame);
   return;
  }
  if(frame.type==='agent_end'){
   const messages=(frame.messages||[]).filter((m:Frame)=>m.role==='assistant');
   const last=messages.at(-1);
   if(last?.errorMessage||['error','aborted'].includes(last?.stopReason))this.active&&(this.active.error='main_turn_failed');
   else if(last){
    const text=(last.content||[]).filter((b:Frame)=>b.type==='text').map((b:Frame)=>b.text).join('');
    if(this.active){this.active.text=text;this.active.error=undefined;}
   }
  }
  this.active?.event(frame);
  if(frame.type==='agent_settled'){
   if(frame.aborted&&this.active)this.active.error='main_turn_aborted';
   if(this.active?.error)this.active.reject(Error(this.active.error));else this.active?.resolve();
  }
 }
 private raw(command:Frame):Promise<Frame>{
  const child=this.child;if(!child)return Promise.reject(Error('main_process_unavailable'));
  if(command.type==='extension_ui_response'){child.stdin.write(JSON.stringify(command)+'\n');return Promise.resolve({});}
  const id='main-'+(++this.serial);
  return new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>{this.pending.delete(id);reject(Error('main_acceptance_unknown'));},this.options.acceptTimeoutMs||30000);
   this.pending.set(id,{resolve,reject,timer});
   child.stdin.write(JSON.stringify({...command,id})+'\n',error=>{if(error){this.pending.delete(id);clearTimeout(timer);reject(Error('main_write_failed'));}});
  });
 }
 async state(){await this.start();const response=await this.raw({type:'get_state'});this.options.save(response.data||{});return response.data||{};}
 async control(command:Frame){return withHostActivity(this.options.activity,'main-control',async()=>{await this.start();return this.raw(command);});}
 async run(command:Frame,event:(frame:Frame)=>void){return withHostActivity(this.options.activity,'main',()=>this.runPrompt(command,event));}
 private async runPrompt(command:Frame,event:(frame:Frame)=>void){
  await this.start();if(this.active)throw Error('main_already_running');
  let text='';
  let resolve!:()=>void,reject!:(e:Error)=>void;
  const settled=new Promise<void>((yes,no)=>{resolve=yes;reject=no;});
  // Observe early settlement/rejection while waiting for command acceptance.
  void settled.catch(()=>{});
  this.active={event,resolve,reject,text:''};
  try{
   await this.raw({...command,type:'prompt',streamingBehavior:undefined});
   await settled;text=this.active.text;
   await this.state().catch(()=>{});return text;
  }catch(error){
   // A lost ACK cannot leave the old run executing while another channel is
   // admitted. Retire that process and resume its native session on next use.
   if((error as Error).message!=='main_turn_failed')await this.retire();
   throw error;
  }finally{this.active=undefined;}
 }
 private async retire(){
  const child=this.child;if(!child)return;
  child.kill('SIGTERM');
  await new Promise<void>(resolve=>{const timer=setTimeout(()=>{child.kill('SIGKILL');resolve();},3000);child.once('exit',()=>{clearTimeout(timer);resolve();});});
 }
 async close(){this.closing=true;await this.retire();}
}
