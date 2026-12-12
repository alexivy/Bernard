import {spawn,type ChildProcessWithoutNullStreams} from 'node:child_process';
import {withHostActivity,type HostActivity} from './host-activity.ts';

export type Frame=Record<string,any>;
export type MainPiObservation={correlation_id:string;phase:string;state:string;elapsed_ms:number};
const observationPrefix='[BERNARD_OBSERVATION]';
const telemetryPrefix='[BERNARD_MAIN_TELEMETRY]';
function childObservation(value:unknown):MainPiObservation|undefined{
 if(!value||typeof value!=='object'||Array.isArray(value))return;
 const event=value as Record<string,unknown>;
 if(Object.keys(event).length!==4||typeof event.correlation_id!=='string'||!/^[A-Za-z0-9._:-]{1,128}$/.test(event.correlation_id)||
  !['tool_rpc_sent','tool_rpc_response','tool_rpc_deadline','tool_rpc_abort'].includes(String(event.phase))||
  !['sent','completed','deadline','aborted'].includes(String(event.state))||
  !Number.isSafeInteger(event.elapsed_ms)||Number(event.elapsed_ms)<0)return;
 return {correlation_id:event.correlation_id,phase:String(event.phase),state:String(event.state),elapsed_ms:Number(event.elapsed_ms)};
}
export interface MainRunner {
 state():Promise<Frame>;
 run(command:Frame,event:(frame:Frame)=>void):Promise<string>;
 control(command:Frame):Promise<Frame>;
 select?(scope:string):Promise<void>;
 close():Promise<void>;
}
type ActiveRun={child:ChildProcessWithoutNullStreams;event:(x:Frame)=>void;resolve:()=>void;reject:(e:Error)=>void;text:string;correlation:string;started:number;error?:string;settled?:boolean};
type PendingCommand={child:ChildProcessWithoutNullStreams;kind:string;timeout:number;resolve:(x:Frame)=>void;reject:(e:Error)=>void;timer?:ReturnType<typeof setTimeout>};

/** One original Pi RPC process at a time; trusted source scopes own separate native sessions. */
export class MainPi implements MainRunner {
 private child?:ChildProcessWithoutNullStreams;
 private starting?:Promise<void>;
 private retiring?:Promise<void>;
 private stateRequest?:Promise<Frame>;
 private maintenance?:Promise<void>;
 private serial=0;
 private pending=new Map<string,PendingCommand>();
 private active?:ActiveRun;
 private closing=false;
 private scope='default';
 private options:{command:string[];cwd:string;env:NodeJS.ProcessEnv;resume:(scope:string)=>string|undefined;save:(scope:string,state:Frame)=>void;select?:(scope:string)=>void;acceptTimeoutMs?:number;maintenanceTimeoutMs?:number;retireTimeoutMs?:number;observe?:(event:MainPiObservation)=>void;telemetryLine?:(line:string)=>void;activity?:HostActivity};
 constructor(options:MainPi['options']){this.options=options;}
 private emitObservation(event:MainPiObservation){try{this.options.observe?.(event);}catch{}}
 private observe(phase:string,state='ok',active=this.active){
  this.emitObservation({correlation_id:active?.correlation||'process',phase,state,elapsed_ms:active?Date.now()-active.started:0});
 }
 private async start(){
  await this.retiring;
  if(this.closing)throw Error('main_stopping');
  if(this.child)return;
  return withHostActivity(this.options.activity,'main-start',()=>this.startProcess());
 }
 private async startProcess(){
  await this.retiring;
  if(this.child)return;
  if(this.starting)return this.starting;
  this.starting=(async()=>{
   if(this.closing)throw Error('main_stopping');
   const [bin,...args]=this.options.command,scope=this.scope;
   const resume=this.options.resume(scope);
   const child=this.child=spawn(bin,[...args,...(resume?['--session',resume]:[])],{cwd:this.options.cwd,env:this.options.env,stdio:['pipe','pipe','pipe']});
   let stderr='';
   child.stderr.setEncoding('utf8');
   child.stderr.on('data',chunk=>{
    stderr+=chunk;if(stderr.length>64*1024)stderr=stderr.slice(-64*1024);
    for(let end;(end=stderr.indexOf('\n'))>=0;){const line=stderr.slice(0,end);stderr=stderr.slice(end+1);
     if(this.options.telemetryLine&&line.startsWith(telemetryPrefix)){try{this.options.telemetryLine(line);}catch{}continue;}
     if(!line.startsWith(observationPrefix))continue;
     try{const event=childObservation(JSON.parse(line.slice(observationPrefix.length)));if(event)this.emitObservation(event);}catch{}
    }
   });
   child.stdin.on('error',()=>{if(this.child===child){this.failChild(child,Error('main_write_failed'));void this.retire();}});
   child.once('error',()=>{if(this.child===child)this.failChild(child,Error('main_process_unavailable'));});
   child.once('exit',()=>{this.observe('child_exit','exited');this.failChild(child,Error('main_process_exited'),true);});
   let buffered=Buffer.alloc(0),invalid=false;
   const fail=()=>{if(invalid)return;invalid=true;if(this.child===child){this.failChild(child,Error('main_invalid_rpc'));void this.retire();}};
   child.stdout.on('data',chunk=>{
    if(invalid||this.child!==child)return;
    buffered=Buffer.concat([buffered,chunk]);
    if(buffered.length>128*1024*1024){fail();return;}
    for(let end;(end=buffered.indexOf(10))>=0;){
     let line=buffered.subarray(0,end);buffered=buffered.subarray(end+1);if(line.at(-1)===13)line=line.subarray(0,-1);if(!line.length)continue;
     try{this.receive(JSON.parse(line.toString('utf8')),child);}catch{fail();return;}
    }
   });
   child.stdout.on('end',()=>{if(buffered.length)fail();});
   try{const response=await this.raw({type:'get_state'});if(this.child===child&&this.scope===scope)this.options.save(scope,response.data||{});}
   catch(error){await this.retire();throw error;}
  })().finally(()=>{this.starting=undefined;});
  return this.starting;
 }
 private failChild(child:ChildProcessWithoutNullStreams,error:Error,exited=false){
  for(const [id,item] of this.pending)if(item.child===child){clearTimeout(item.timer);item.reject(error);this.pending.delete(id);}
  if(this.active?.child===child)this.active.reject(error);
  if(exited&&this.child===child)this.child=undefined;
 }
 private armPending(id:string,item:PendingCommand){
  clearTimeout(item.timer);
  item.timer=setTimeout(()=>{if(this.pending.get(id)!==item)return;this.pending.delete(id);item.reject(Error('main_acceptance_unknown'));},item.timeout);
 }
 private receive(frame:Frame,child:ChildProcessWithoutNullStreams){
  if(frame.type==='response'){
   const item=this.pending.get(String(frame.id));if(!item||item.child!==child)return;
   this.pending.delete(String(frame.id));clearTimeout(item.timer);
   if(frame.success===false)item.reject(Error('main_command_rejected'));else item.resolve(frame);
   return;
  }
  const active=this.active;if(!active||active.child!==child)return;
  if(frame.type==='compaction_start'){
   for(const item of this.pending.values())if(item.child===child&&item.kind==='prompt'){clearTimeout(item.timer);item.timer=undefined;}
   this.observe('compaction_start',String(frame.reason||'auto'),active);
  }
  if(frame.type==='compaction_end'){
   for(const [id,item] of this.pending)if(item.child===child&&item.kind==='prompt'&&!item.timer)this.armPending(id,item);
   this.observe('compaction_end',frame.aborted?'aborted':frame.errorMessage?'failed':'completed',active);
  }
  if(frame.type==='agent_start')this.observe('agent_start','running',active);
  if(frame.type==='agent_end'){
   const messages=(frame.messages||[]).filter((m:Frame)=>m.role==='assistant');
   const last=messages.at(-1);
   if(last?.errorMessage||['error','aborted'].includes(last?.stopReason))active.error='main_turn_failed';
   else if(last){active.text=(last.content||[]).filter((b:Frame)=>b.type==='text').map((b:Frame)=>b.text).join('');active.error=undefined;}
   this.observe('agent_end',active.error?'failed':'ended',active);
  }
  if(frame.type==='agent_settled'){
   active.settled=true;
   for(const [id,item] of this.pending)if(item.child===child&&item.kind==='prompt'){clearTimeout(item.timer);this.pending.delete(id);item.resolve({type:'response',id,success:true,settled:true});}
   if(frame.aborted)active.error='main_turn_aborted';
   this.observe('agent_settled',active.error?'failed':'settled',active);
   if(active.error)active.reject(Error(active.error));else active.resolve();
  }
  active.event(frame);
 }
 private raw(command:Frame,timeout=this.options.acceptTimeoutMs||30000):Promise<Frame>{
  const child=this.child;if(!child)return Promise.reject(Error('main_process_unavailable'));
  if(command.type==='extension_ui_response'){child.stdin.write(JSON.stringify(command)+'\n');return Promise.resolve({});}
  const id='main-'+(++this.serial);
  return new Promise((resolve,reject)=>{
   const item:PendingCommand={child,kind:String(command.type||''),timeout,resolve,reject};
   this.armPending(id,item);
   this.pending.set(id,item);
   child.stdin.write(JSON.stringify({...command,id})+'\n',error=>{if(error){this.pending.delete(id);clearTimeout(item.timer);reject(Error('main_write_failed'));}});
  });
 }
 private requestState(timeout?:number){
  if(this.stateRequest)return this.stateRequest;
  const scope=this.scope;
  const request=(async()=>{await this.start();const child=this.child;const response=await this.raw({type:'get_state'},timeout);if(this.child===child&&this.scope===scope)this.options.save(scope,response.data||{});return response.data||{};})();
  this.stateRequest=request;void request.finally(()=>{if(this.stateRequest===request)this.stateRequest=undefined;}).catch(()=>{});return request;
 }
 async state(){return this.requestState();}
 private maintainState(active:ActiveRun){
  if(this.maintenance)return;
  this.observe('post_settle_state_start','running',active);
  const timeout=this.options.maintenanceTimeoutMs??Math.min(1000,this.options.acceptTimeoutMs||30000);
  const maintenance=this.requestState(timeout).then(()=>this.observe('post_settle_state_end','completed',active),()=>this.observe('post_settle_state_end','failed',active));
  const tracked=maintenance.finally(()=>{if(this.maintenance===tracked)this.maintenance=undefined;});this.maintenance=tracked;
 }
 private async waitMaintenance(){
  const maintenance=this.maintenance;if(!maintenance)return;
  const timeout=Math.min(200,this.options.maintenanceTimeoutMs??1000);
  await Promise.race([maintenance,new Promise<void>(resolve=>{const timer=setTimeout(resolve,timeout);timer.unref?.();})]);
 }
 async select(scope:string){
  if(this.closing)throw Error('main_stopping');
  if(typeof scope!=='string'||!scope||Buffer.byteLength(scope)>512||/[\x00-\x1f\x7f]/.test(scope))throw Error('main_scope_invalid');
  if(this.active)throw Error('main_already_running');
  const state=this.stateRequest;if(state&&!this.maintenance)await state;
  const startup=this.starting;if(startup)await startup;
  await this.waitMaintenance();await this.retiring;
  if(this.active)throw Error('main_already_running');
  if(scope===this.scope)return;
  await this.retire();this.scope=scope;this.options.select?.(scope);
 }
 async control(command:Frame){return withHostActivity(this.options.activity,'main-control',async()=>{
  await this.retiring;await this.start();
  return this.raw(command);
 });}
 async run(command:Frame,event:(frame:Frame)=>void){return withHostActivity(this.options.activity,'main',()=>this.runPrompt(command,event));}
 private async runPrompt(command:Frame,event:(frame:Frame)=>void){
  await this.retiring;await this.start();if(this.active)throw Error('main_already_running');
  let resolve!:()=>void,reject!:(e:Error)=>void;
  const settled=new Promise<void>((yes,no)=>{resolve=yes;reject=no;});void settled.catch(()=>{});
  const child=this.child!,active:ActiveRun={child,event,resolve,reject,text:'',correlation:'run-'+(++this.serial),started:Date.now()};
  this.active=active;
  try{
   this.observe('prompt_sent','sent',active);
   const acceptance=await this.raw({...command,type:'prompt',streamingBehavior:undefined});this.observe('prompt_ack',acceptance.settled?'settled':'accepted',active);
   await settled;const text=active.text;this.maintainState(active);return text;
  }catch(error){
   if(!['main_turn_failed','main_turn_aborted'].includes((error as Error).message))await this.retire();
   throw error;
  }finally{if(this.active===active)this.active=undefined;}
 }
 private retire():Promise<void>{
  if(this.retiring)return this.retiring;
  const child=this.child;if(!child)return Promise.resolve();
  this.observe('retire_start','retiring');this.failChild(child,Error('main_process_exited'));
  const exited=child.exitCode!==null||child.signalCode!==null||child.pid===undefined?Promise.resolve():new Promise<void>(resolve=>child.once('exit',resolve));
  child.kill('SIGTERM');
  const retiring=(async()=>{
   let timer:ReturnType<typeof setTimeout>|undefined;
   const graceful=await Promise.race([exited.then(()=>true),new Promise<false>(resolve=>{timer=setTimeout(()=>resolve(false),this.options.retireTimeoutMs??3000);})]);clearTimeout(timer);
   if(!graceful){child.kill('SIGKILL');await exited;}
   if(this.child===child)this.child=undefined;
   child.stdin.destroy();child.stdout.destroy();child.stderr.destroy();
  })();
  const tracked=retiring.finally(()=>{if(this.retiring===tracked)this.retiring=undefined;});this.retiring=tracked;
  return tracked;
 }
 async close(){this.closing=true;await this.retiring;await this.retire();await this.starting?.catch(()=>{});}
}
