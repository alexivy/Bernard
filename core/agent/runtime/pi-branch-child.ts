// No Pi import before choosing evidence-only mode. Large native history never
// enters the broker, even during cold receipt recovery.
import {captureNodeEnvProxy,restoreNodeEnvProxy} from '../../dependencies/model-proxy.mjs';
import {Socket} from 'node:net';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {ControlChannel,RESULT_BYTES} from './branch-process.ts';
import {sessionPath,preflightSession} from './pi-session-budget.ts';
import {NativeReceiptBatch,nativeFileVersion} from './team-receiver.ts';
import type {BernardMemReviewHandle,BernardMemPreparedReview} from '../src/bernard-mem/index.ts';

const socket=new Socket({fd:3,readable:true,writable:true});
let serial=0,stopping=false,initialized=false,session:any,host:any,manager:any,pluginId:string|undefined;
let init:any,pi:any,context:any,aborted=false,settled=false,businessReady=false,reviewStarted=false;
let preparedReview:BernardMemPreparedReview|undefined,reviewTask:Promise<void>|undefined;
const abort=new AbortController(),pending=new Map<number,{resolve:(x:any)=>void;reject:(e:Error)=>void}>();
const channel=new ControlChannel(socket,frame=>{
 if(frame.type==='stop'){void stop();return;}
 if(frame.type==='reply'){
  const p=pending.get(frame.id);if(!p)return;pending.delete(frame.id);frame.ok===true?p.resolve(frame.data):p.reject(Error('pi_host_rejected'));return;
 }
 if(frame.type!=='request'||!Number.isSafeInteger(frame.id)||typeof frame.op!=='string'){void stop();return;}
 void handle(frame.op,frame.data).then(data=>channel.send({type:'reply',id:frame.id,ok:true,data}),error=>{
  // Only stable diagnostic codes, never native errors with URLs/headers/tool data.
  const code=String(error?.message||'pi_child_failed');
  channel.send({type:'reply',id:frame.id,ok:false,error:/^(pi_|team_)[a-z_]+/.exec(code)?.[0]||'pi_child_failed'});
 }).catch(()=>void stop());
},()=>void stop());
socket.on('close',()=>void stop());
function request(op:string,data:any){
 if(stopping||pending.size>=64)return Promise.reject(Error('pi_host_unavailable'));
 const id=++serial;return new Promise<any>((resolve,reject)=>{pending.set(id,{resolve,reject});try{channel.send({type:'request',id,op,data});}catch(error){pending.delete(id);reject(error);}});
}
async function stop(){
 if(stopping)return;stopping=true;abort.abort();
 for(const p of pending.values())p.reject(Error('pi_child_stopping'));pending.clear();
 const timer=setTimeout(()=>process.exit(1),2000);
 try{if(pluginId)manager?.abort(pluginId);await preparedReview?.dispose();await reviewTask?.catch(()=>{});preparedReview=undefined;await manager?.dispose();session?.dispose();host?.dispose();}finally{clearTimeout(timer);socket.destroy();process.exit(0);}
}
process.on('SIGTERM',()=>void stop());process.on('SIGINT',()=>void stop());
async function handle(op:string,data:any):Promise<any>{
 if(op==='evidence'){
  if(initialized)throw Error('pi_child_already_initialized');initialized=true;
  const file=sessionPath(data.file);if(!Array.isArray(data.deliveries)||data.deliveries.length>128||data.deliveries.some((d:any)=>d.target_session!==file))throw Error('pi_evidence_binding_invalid');
  const batch=new NativeReceiptBatch(data.deliveries||[]);
  const latest=batch.latestUser(file),receipts=(data.deliveries||[]).map((d:any)=>batch.inspect(d));
  if(latest.version!==nativeFileVersion(file))throw Error('team_session_changed_during_scan');
  let resultVerified=false;
  if(typeof data.expectedResult==='string'){
   preflightSession(file);
   const {SessionManager}=await import('@earendil-works/pi-coding-agent');
   const sm=SessionManager.open(file),messages=sm.buildSessionProjection().messages;
   const last=messages.at(-1);
   resultVerified=last?.role==='assistant'&&!['error','aborted'].includes(last.stopReason)&&last.content.every((b:any)=>b.type==='text'||b.type==='thinking')&&
    last.content.filter((b:any)=>b.type==='text').map((b:any)=>b.text).join('').trim()===data.expectedResult;
   if(latest.version!==nativeFileVersion(file))throw Error('team_session_changed_during_scan');
  }
  return {latest,receipts,resultVerified};
 }
 if(op==='initialize'){
  if(initialized)throw Error('pi_child_already_initialized');initialized=true;init=data;
  if(data.oldFile){const {legacyImageInspector,ImageBudget,imageLimits}=await import('./pi-image-budget.ts');const images=legacyImageInspector();let sessionId='';preflightSession(sessionPath(data.oldFile),entry=>{if(entry.type==='session'){if(typeof entry.id!=='string'||!/^[a-zA-Z0-9-]{1,128}$/.test(entry.id))throw Error('pi_session_header_invalid');sessionId=entry.id;}images.visit(entry);});if(!sessionId)throw Error('pi_session_header_invalid');new ImageBudget(join(data.oldFile,'..','image-assets',sessionId),imageLimits(),images.bytes());(globalThis as any)[Symbol.for('bernard.pi.legacy.image.bytes')]=images.bytes();init.oldVersion=nativeFileVersion(data.oldFile);}
  captureNodeEnvProxy();
  const {createAgentSession,DefaultResourceLoader,ModelRuntime,SessionManager,SettingsManager}=await import('@earendil-works/pi-coding-agent');
  restoreNodeEnvProxy();
  const {roleModel}=await import('./model-roles.ts');
  const {resolveSubagentsRoot}=await import('./subagent-package.ts');
  const {toolkitWebSocketPath}=await import('../../dependencies/toolkit-package.ts');
  const agentDir=process.env.PI_CODING_AGENT_DIR!;
  const settings=JSON.parse(readFileSync(join(agentDir,'settings.json'),'utf8'));
  const runtime=await ModelRuntime.create({allowModelNetwork:false,refreshOnCreate:false,modelsPath:join(agentDir,'models.json'),authPath:join(agentDir,'auth.json')});
  const model=roleModel(runtime,settings,'branch',typeof data.model==='string'?data.model:undefined);
  const loader=new DefaultResourceLoader({cwd:data.configCwd,agentDir,noExtensions:true,
   additionalExtensionPaths:[process.env.BERNARD_GUARD_EXTENSION||join(agentDir,'extensions/pi-guard.ts'),toolkitWebSocketPath()],
   noPromptTemplates:true,noThemes:true,settingsManager:SettingsManager.inMemory({}),extensionFactories:[api=>{pi=api;api.on('session_start',(_e,ctx)=>{context=ctx;});}]});
  await loader.reload();({session:host}=await createAgentSession({cwd:data.configCwd,agentDir,modelRuntime:runtime,model,resourceLoader:loader,
   settingsManager:SettingsManager.inMemory({}),sessionManager:SessionManager.inMemory(data.configCwd),tools:[]}));
  await host.bindExtensions({mode:'json'});
  const root=resolveSubagentsRoot(),types=await import(join(root,'dist/agent-types.js'));
  const {AgentManager}=await import(join(root,'dist/agent-manager.js'));
  const paths=['./extension.ts','../../extensions/mcp-sdk-loader.ts','./subagent-status.ts','../../extensions/instance-context.ts',
   '../../extensions/outbound-policy.ts','./pi-owned-shell.ts','../../extensions/loop-guard.ts','../../extensions/pi-guard.ts','../../extensions/bernard-mem.ts'];
  types.registerAgents(new Map([['bernard-worker',{name:'bernard-worker',description:'Bernard持久执行分支',builtinToolNames:types.BUILTIN_TOOL_NAMES,
   extensions:[...paths.map(p=>fileURLToPath(new URL(p,import.meta.url))),toolkitWebSocketPath(),fileURLToPath(new URL('./pi-image-budget.ts',import.meta.url)),fileURLToPath(new URL('./pi-semantic-batch.ts',import.meta.url))],
   skills:false,disallowedTools:['tada_tasks','bernard_chat_history'],persistSession:true,outputTranscript:false,
   sessionDir:data.sessionDir,systemPrompt:data.workerPrompt,promptMode:'append',isolation:'off',allowedSubagents:undefined}]]));
  manager=new AgentManager(undefined,1);manager.setMaxConcurrentForeground(1);
  const bindings=(globalThis as any)[Symbol.for('bernard.subagents.bindings')]=new Map();
  // The callback itself is synchronous in Subagents; the extension awaits this
  // barrier before model context, and before any branch report can execute.
  (globalThis as any)[Symbol.for('bernard.subagents.ready')]=()=>bound;
  let bound:Promise<any>=Promise.resolve();
  init.bind=(child:any)=>{
   session=child;child.subscribe((event:any)=>{if(event.type==='agent_settled'){settled=true;if(event.aborted)aborted=true;}});
   bound=request('created',{file:child.sessionFile,sessionId:child.sessionId});
   bindings.set(child.sessionId,{received:async()=>{await bound;await request('context',{file:child.sessionFile});},
    report:async(report:any,callId:string)=>{await bound;return request('report',{report,callId,sessionId:child.sessionId,file:child.sessionFile});}});
  };
  return {ready:true,provider:model.provider,model:model.id};
 }
 if(!init||!manager)throw Error('pi_child_not_initialized');
 if(op==='steer'){if(!session||abort.signal.aborted||businessReady)throw Error('pi_child_not_running');await session.steer(data.text);return {queued:true};}
 if(op==='review'){
  if(!businessReady||reviewStarted||abort.signal.aborted)throw Error('pi_memory_review_not_ready');
  reviewStarted=true;
  if(!preparedReview)return {reviewed:false};
  try{reviewTask=preparedReview.run(abort.signal);await reviewTask;return {reviewed:true};}
  catch{throw Error(abort.signal.aborted?'pi_memory_review_aborted':'pi_memory_review_failed');}
 }
 if(op==='run'){
  if(init.ran)throw Error('pi_child_already_ran');init.ran=true;
  if(init.oldFile&&init.oldVersion!==nativeFileVersion(init.oldFile))throw Error('pi_session_changed_before_resume');
  const {record}=await manager.spawnAndWait(pi,context,'bernard-worker',data.prompt,{description:init.title,cwd:init.cwd,configCwd:init.configCwd,
   model:context.model,thinkingLevel:init.thinking,inheritContext:false,resumeSessionFile:init.oldFile,signal:abort.signal,onSessionCreated:init.bind},(id:string)=>{pluginId=id;});
  const failure=(globalThis as any)[Symbol.for('bernard.pi.image.failure')]||(globalThis as any)[Symbol.for('bernard.pi.control.failure')];
  if(failure)throw Error(failure);
  if(abort.signal.aborted||aborted||!settled||['error','aborted','stopped'].includes(record.status))throw Error('pi_branch_run_failed');
  const text=typeof record.result==='string'?record.result.trim():'';
  if(!text||Buffer.byteLength(text)>RESULT_BYTES)throw Error('pi_branch_result_budget_or_empty');
  // The real SDK has now settled all steers/context edits/compaction. Freeze
  // this final effective projection before the host independently cold-verifies
  // the business result. No model call starts until its later review command.
  const handle=((globalThis as any)[Symbol.for('bernard.mem.reviews')] as Map<string,BernardMemReviewHandle>|undefined)?.get(session.sessionId);
  preparedReview=handle?.prepare();
  businessReady=true;record.resultConsumed=true;return {text,file:session.sessionFile,sessionId:session.sessionId,version:nativeFileVersion(session.sessionFile)};
 }
 throw Error('pi_child_unknown_command');
}
