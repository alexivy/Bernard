import {fork} from 'node:child_process';
import {sourceIdentity} from './visible-history-source.mjs';
import {randomBytes} from 'node:crypto';
import {LIMITS,ENGINE,queryInput,bytes,boundedEnvelope,fail} from './visible-history-protocol.mjs';

/** [CC] One instance for main; host identity is frozen before any asynchronous boundary. */
export class VisibleHistoryClient {
 constructor({root,capture,authorize}){this.root=root;this.capture=capture;this.authorize=authorize;this.searches=new Set();this.cursors=new Map();this.starts=new Map();this.pendingAuth=new Set();this.generation=0;this.closed=false;}
 validate(fixed,signal,generation){
  if(signal?.aborted)fail('query_cancelled');
  if(this.closed||generation!==this.generation||JSON.stringify(this.capture())!==JSON.stringify(fixed))fail('authorization_changed');
 }
 async check(fixed,signal,generation){
  this.validate(fixed,signal,generation);
  const controller=new AbortController();
  await new Promise((resolve,reject)=>{
   let settled=false,timer;
   const finish=(error)=>{if(settled)return;settled=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);this.pendingAuth.delete(cancel);error?reject(error):resolve();};
   const cancel=code=>{finish(Object.assign(Error(code),{code}));controller.abort();};
   const abort=()=>cancel('query_cancelled');
   this.pendingAuth.add(cancel);signal?.addEventListener('abort',abort,{once:true});
   timer=setTimeout(()=>cancel('authorization_timeout'),10000);
   // [CC] Late broker completion is consumed but cannot revive a cancelled request or snapshot.
   Promise.resolve().then(()=>{if(settled)return;return this.authorize(fixed,controller.signal);}).then(()=>finish(),error=>finish(error));
  });
  this.validate(fixed,signal,generation);
 }
 verifySource(entry){
  try{if(sourceIdentity(this.root)===entry.identity)return;}catch{}
  fail('source_changed');
 }
 live(entry){if(entry.closing||Date.now()>=entry.deadline||entry.child.exitCode!==null||entry.child.signalCode!==null)fail('query_aborted');}
 async shutdown(entry){
  if(entry.closing)return entry.closing;
  // [CC] The query thread shares the direct child's OS lifetime. Never signal a remembered PID.
  entry.closing=Promise.resolve().then(async()=>{
   clearTimeout(entry.expiry);
   for(const [key,value] of this.cursors)if(value.entry===entry)this.cursors.delete(key);
   if(entry.child.connected)try{entry.child.send({op:'close'},()=>{});}catch{}
   const timer=setTimeout(()=>entry.child.kill('SIGKILL'),200);
   try{await entry.exited;}finally{clearTimeout(timer);this.searches.delete(entry);}
  });return entry.closing;
 }
 ask(entry,command,signal){
  if(signal?.aborted)return Promise.reject(Object.assign(Error('query_cancelled'),{code:'query_cancelled'}));
  return new Promise((resolve,reject)=>{
   let settled=false;
   const finish=(error,value)=>{if(settled)return;settled=true;clearTimeout(timer);entry.child.off('message',message);entry.child.off('exit',exit);entry.child.off('error',crash);signal?.removeEventListener('abort',abort);error?reject(error):resolve(value);};
   const bad=code=>Object.assign(Error(code),{code});
   const message=value=>{
    if(value.worker_pid){entry.workerPid=value.worker_pid;entry.workerThreadId=value.worker_thread_id;return;}
    if(bytes(value)>LIMITS.response)return finish(bad('response_budget'));
    if(value.error)return finish(bad(value.error));
    if(value.ready||value.page||value.verified)finish(null,value);
   };
   const exit=()=>finish(bad('query_aborted')),crash=()=>finish(bad('helper_unavailable'));
   const abort=()=>finish(bad('query_cancelled'));
   const timer=setTimeout(()=>finish(bad('query_timeout')),LIMITS.startup+1000);
   entry.child.on('message',message);entry.child.once('exit',exit);entry.child.once('error',crash);signal?.addEventListener('abort',abort,{once:true});
   entry.child.send(command,error=>{if(error)finish(bad('helper_unavailable'));});
  });
 }
 async request(input,signal){
  let entry,fixed;const generation=this.generation;
  try{
   fixed=structuredClone(this.capture());
   const command=queryInput(input,Date.now(),fixed?.grant?.channels||[]);
   if(command.op==='search'){
    // [CC] Freeze the complete host capability before the first asynchronous boundary.
    if(!fixed||fixed.role!=='front'||!fixed.project||!fixed.execution?.id||!fixed.execution?.token||!fixed.grant?.subject||fixed.grant.project!==fixed.project||!fixed.grant.version||!Array.isArray(fixed.grant.channels)||!fixed.grant.channels.length||fixed.grant.channels.length>16)fail('history_scope_denied');
    await this.check(fixed,signal,generation);
    if(this.searches.size>=LIMITS.concurrent)fail('history_busy');
    const key=fixed.execution.id,count=this.starts.get(key)||0;
    if(count>=LIMITS.starts)fail('query_start_budget');
    this.starts.set(key,count+1);
    // [CC] The unique main has bounded per-turn attempt state, not an unbounded history of identities.
    if(this.starts.size>8)this.starts.delete(this.starts.keys().next().value);
    const child=fork(new URL('./visible-history-supervisor.mjs',import.meta.url),[],{execPath:process.execPath,execArgv:['--max-old-space-size=64'],env:{TZ:'UTC',NODE_NO_WARNINGS:'1'},stdio:['ignore','ignore','ignore','ipc']});
    entry={child,fixed,query:command,busy:true,deadline:Date.now()+LIMITS.lifetime};this.searches.add(entry);
    entry.exited=new Promise(resolve=>{child.once('exit',resolve);child.once('error',()=>{if(!child.pid)resolve();});});
    child.on('message',v=>{if(v.worker_pid){entry.workerPid=v.worker_pid;entry.workerThreadId=v.worker_thread_id;}if(v.worker_processing)entry.workerStage='item';});
    child.once('exit',()=>void this.shutdown(entry));
    const ready=await this.ask(entry,{op:'init',root:this.root,query:command},signal);
    entry.identity=ready.identity;entry.snapshotAt=ready.snapshot_at;
    entry.expiry=setTimeout(()=>void this.shutdown(entry),Math.max(0,entry.deadline-Date.now()));
   }else{
    const receipt=this.cursors.get(command.cursor);if(!receipt)fail('invalid_or_expired_cursor');
    entry=receipt.entry;fixed=entry.fixed;
    await this.check(fixed,signal,generation);
    if(command.op==='close'){await this.shutdown(entry);return {closed:true,read_only:true};}
    if(entry.busy)fail('query_busy');
    if(receipt.result){await this.ask(entry,{op:'verify',root:this.root},signal);await this.check(fixed,signal,generation);this.live(entry);this.verifySource(entry);return structuredClone(receipt.result);}
    entry.busy=true;
   }
   await this.check(fixed,signal,generation);
   this.live(entry);
   const value=await this.ask(entry,{op:'page'},signal);
   // [CC] Recheck the same frozen capability, never a refreshed one, before releasing text.
   await this.check(fixed,signal,generation);
   this.live(entry);
   if(signal?.aborted)fail('query_cancelled');
   const page=value.page;
   const cursor=page.has_more?randomBytes(24).toString('hex'):null;
   const result=boundedEnvelope({...page,read_only:true,snapshot_at:new Date(entry.snapshotAt).toISOString(),next_cursor:cursor});
   if(cursor)this.cursors.set(cursor,{entry});
   if(command.op==='next')this.cursors.get(command.cursor).result=structuredClone(result);
   entry.busy=false;
   if(!page.has_more)await this.shutdown(entry);
   // [CC] No await may follow the final scope/source checks before releasing body or cached text.
   this.validate(fixed,signal,generation);this.verifySource(entry);
   return result;
  }catch(error){
   if(entry)await this.shutdown(entry);
   const code=typeof error.code==='string'&&/^[a-z_]+$/.test(error.code)?error.code:'history_failed';
   return boundedEnvelope({error:code,read_only:true,engine:ENGINE,incomplete:true,query_aborted:!!entry,next_cursor:null,
    recovery:['invalid_or_expired_cursor','source_changed'].includes(code)?'Start a new search; the old snapshot cannot be resumed.':'Narrow the range or correct the request; no complete absence of matches is established.'});
  }
 }
 async close(){this.closed=true;await this.reset();}
 async reset(){this.generation++;for(const cancel of [...this.pendingAuth])cancel('authorization_changed');await Promise.all([...this.searches].map(x=>this.shutdown(x)));}
}
