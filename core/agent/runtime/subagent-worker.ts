import {TeamMessages} from './team-messages.ts';
import {deliveryText,nativeFileVersion} from './team-receiver.ts';
import {existsSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import type {ExtensionAPI,ExtensionContext} from '@earendil-works/pi-coding-agent';
import type {TaskStore,Job,Requirement} from '../src/store.ts';
import type {WorkerFactory} from '../src/controller.ts';
import type {Config} from '../src/config.ts';
import {resolveSubagentsRoot} from './subagent-package.ts';
import {BranchReportHost,type BranchReport,type MessageContext} from './branch-reports.ts';
import {BranchProcess,RESULT_BYTES} from './branch-process.ts';
import {applyNodeLLMProxyEnv} from '../../dependencies/model-proxy.mjs';
import {sessionPath} from './pi-session-budget.ts';
import {resumeWaitingReply,pendingBranchDeliveries,bindBranchDeliveries,blockDeliveryEvidence} from './branch-delivery.ts';
import type {DeliveryEvidence} from './executors.ts';
export type {DeliveryEvidence} from './executors.ts';
type LiveBranch={revision:number;process:BranchProcess;file?:string;sessionId?:string;question?:string;stopped:boolean;runId:string};
type Batch={deliveries:readonly any[];scans:Map<string,Promise<any>>};
const workerPrompt=`你是Bernard的独立执行分支，处理当前事项并保持有效约束。
完成工作后直接用最终答复交付结果；必要时附已有成果文件的位置。不要回放执行记录、工具原始输出或图片Base64。
动手前先核对前提与现状：若发现关键前提冲突、高代价歧义或不可逆方案选择，不得静默脑补跑完实现，立即用bernard_branch_status(kind="question")说明已核实事实与选项并等待确认。
涉及代码改动、排查分析或方案研究时，最终答复简明写清：结论、实测覆盖与未覆盖缺口（不以“测试通过”代指全面验证）、自行补齐的假设或风险，以及可抽检的关键文件路径/commit/产物位置（简单查询保持直答）。
需要交付可持续阅读的正式产物时，用bernard_branch_status kind=artifact保存candidate，默认用{title,summary,content或source_path}提交Markdown，静态站点使用format=html与content/source_path或files（每项支持content、base64或source_path；较大文件优先用本地绝对路径source_path由宿主读入）。更新携带artifact_id与expected_revision；仅当前任务可写，由main审阅发布，不自行声称公开。图片或其他文件仍用attachments提供实例运行目录内绝对路径。
提交状态须提供本次业务背景background，由broker统一路由，不选择收件人。有值得告知的新进展时可用bernard_branch_status提交progress并继续工作；确实需要主人补充时提交question。普通任务无需提交额外报告工具。
所有IM和网页消息交给main决定是否发送及内容，A2A由原协议交回。不要递归派单或直接发送消息，不建立独立定时系统。
同一事项续办先核对已有成果，避免重复副作用和覆盖其它分支文件。原图交给视觉模型读取，原文保留作者及发布时间。批量处理大量文本或图文材料（如多篇帖子/文档、≥3张图片、高分大图或长截图）时，优先使用semantic_batch：若外部路径A已符合目录规范直接传path，否则用脚本将材料整理（拷贝/软链或生成batch.json）到工作路径B后只传{"path": B}，避免把大段原文和图片搬进主上下文；少量图文可直接内联传prompt与精炼短text。仅对个别需直看的图用read复核。定时final_only只交最终结果和具体卡点。
`;

/** Broker-side adapter: no SDK session, manager, tool output or image history. */
export class SubagentExecutor {
 private ready=false;private closing=false;private live=new Map<string,LiveBranch>();
 private inflight=new Map<number,string>();private sessionOwners=new Map<string,string>();
 private sourceContexts=new Map<string,{file:string;revision:number;version:string;user?:string;failed?:boolean}>();
 readonly store:TaskStore;readonly config:Config;readonly reportHost:BranchReportHost;readonly context:ExtensionContext;readonly pi:ExtensionAPI;
 constructor(store:TaskStore,config:Config,context:ExtensionContext,pi:ExtensionAPI,reportHost=new BranchReportHost(store,config)){
  this.store=store;this.config=config;this.reportHost=reportHost;this.context=context;this.pi=pi;
  store.db.exec(`CREATE TABLE IF NOT EXISTS subagent_runs(task_id TEXT,revision INTEGER,agent_id TEXT,session_file TEXT,status TEXT,started INTEGER,ended INTEGER,PRIMARY KEY(task_id,revision));`);
 }
 async initialize(){resolveSubagentsRoot();this.ready=true;}
 resolveExecutor(_task:string){return 'pi-subagents-sdk';}
 validate(job?:Job){
  if(!this.ready||this.closing)throw Error('pi_executor_unavailable');
  if(!job?.session_file)return;
  const file=job.session_file;
  if(file===join(this.config.stateRoot,'subagent-sessions',`pending-${job.id}.jsonl`)&&!existsSync(file))return;
  if(!existsSync(file))throw Error('pi_session_unavailable');sessionPath(file,this.config.cwd);
 }
 sessionRef(job:Job){return job.session_file&&existsSync(job.session_file)?job.session_file:undefined;}
 beginBatch(deliveries:readonly any[]):Batch{return {deliveries,scans:new Map()};}
 private async scan(file:string,deliveries:readonly any[]=[],expectedResult?:string){
  sessionPath(file,this.config.cwd);
  if(deliveries.length>128||deliveries.some(d=>d.target_session!==file))throw Error('pi_evidence_binding_invalid');
  // Only fields needed to match the original durable delivery envelope cross IPC.
  const selected=deliveries.map(d=>({delivery_id:d.delivery_id,receiver_key:d.receiver_key,background:d.background,message:d.message,attachments:d.attachments,target_session:file}));
  const child=new BranchProcess({cwd:this.config.cwd,heapMb:192,env:{...process.env,BERNARD_RUN_ROOT:this.config.cwd}});
  try{return await child.request('evidence',{file,deliveries:selected,expectedResult},30000);}finally{await child.stop();}
 }
 async inspectDelivery(d:any,batch=this.beginBatch([d])){
  if(!d.target_session)return;
  const row=this.store.db.prepare('SELECT target_id,target_revision,target_session FROM team_deliveries WHERE delivery_id=?').get(d.delivery_id);
  if(!row||row.target_id!==d.target_id||row.target_revision!==d.target_revision||row.target_session!==d.target_session)throw Error('team_bound_session_changed');
  const version=nativeFileVersion(d.target_session),key=d.target_session+'@'+version;
  let pending=batch.scans.get(key);
  const deliveries=batch.deliveries.filter((r:any)=>r.target_session===d.target_session);
  if(!deliveries.some((r:any)=>r.delivery_id===d.delivery_id))deliveries.push(d);
  if(!pending){pending=this.scan(d.target_session,deliveries);batch.scans.set(key,pending);}
  const evidence=await pending;if(evidence.latest.version!==nativeFileVersion(d.target_session))throw Error('team_session_changed_during_scan');
  return evidence.receipts[deliveries.findIndex((r:any)=>r.delivery_id===d.delivery_id)]??undefined;
 }
 deliveryState(d:any){const live=this.live.get(d.target_id);return [live?.runId,live?.sessionId,live?.stopped,!!live?.question,this.inflight.get(Number(d.delivery_id)),d.target_session?nativeFileVersion(d.target_session):null];}
 ackDelivery(d:any,receipt:any){
  if(!receipt?.session_id||receipt.session_file!==d.target_session||!receipt.entry_id||receipt.executor!=='pi-subagents-sdk')throw Error('team_receipt_invalid');
  new TeamMessages(this.store.db).ack(Number(d.delivery_id),receipt);this.inflight.delete(Number(d.delivery_id));
 }
 async acceptDelivery(d:any,kick:()=>void,canResume:()=>boolean,evidence?:DeliveryEvidence){
  const receipt=evidence&&evidence.file===d.target_session?evidence.receipt:await this.inspectDelivery(d);if(receipt){this.ackDelivery(d,receipt);return 'delivered';}
  const job=this.store.get(d.target_id);if(!job||job.status==='cancelled'||job.revision!==d.target_revision)return 'obsolete';
  if(d.executor&&d.executor!=='pi-subagents-sdk')return 'unsupported';
  if(d.target_session&&job.session_file!==d.target_session)throw Error('team_bound_session_changed');
  const live=this.live.get(job.id),id=Number(d.delivery_id);if(this.inflight.has(id))return 'inflight';
  if(job.status==='running'){
   if(!live?.file||live.stopped||live.question)return 'waiting_executor';
   this.inflight.set(id,live.runId);
   this.store.db.prepare("UPDATE team_deliveries SET status='inflight',inflight_run_id=? WHERE delivery_id=?").run(live.runId,id);
   await live.process.request('steer',{text:deliveryText(d)});return 'inflight';
  }
  return resumeWaitingReply(this.store,d,kick,canResume,!!live);
 }
 async recover(){
  const legacy=this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='branch_runs'").get()
   ?this.store.db.prepare("SELECT COUNT(*) n FROM branch_runs WHERE status='running'").get():undefined;
  if(Number(legacy?.n))throw Error('旧CLI分支尚未停止；先清理旧执行再启动子agent插件。');
  this.store.db.prepare("UPDATE subagent_runs SET status='interrupted',ended=? WHERE status='running'").run(Date.now());
 }
  private contextForUser(job:Job,file:string,user?:string):MessageContext|undefined{
    if(!user)return;
    const related=this.store.db.prepare("SELECT DISTINCT message_id FROM team_deliveries WHERE target_kind='task' AND target_id=? AND target_revision=? AND status='delivered' AND target_session=? AND json_extract(receipt,'$.entry_id')=?").all(job.id,job.revision,file,user).map(r=>String(r.message_id));
    if(!related.length)return;
    const origins=related.map(id=>JSON.parse(String(this.store.db.prepare('SELECT origin FROM team_messages WHERE message_id=?').get(id)!.origin))),routes=new Set(origins.map(o=>JSON.stringify([o.role,o.project,o.channel])));
    return {related,origin:routes.size===1?origins[0]:{role:'front',channel:'',project:''}};
  }

 messageContext(job:Job):MessageContext|undefined{
  const current=this.store.get(job.id),file=current?.session_file||job.session_file,cached=this.sourceContexts.get(job.id);
  if(current?.revision!==job.revision||!file||cached?.failed||cached?.file!==file||cached.revision!==job.revision||cached.version!==nativeFileVersion(file))return {origin:{role:'front',channel:'',project:''}};
  return this.contextForUser(job,file,cached.user);
 }
 async prepareMessageContext(job:Job){
  if(!job.session_file||!existsSync(job.session_file))return;
  const cached=this.sourceContexts.get(job.id);if(cached?.file===job.session_file&&cached.revision===job.revision&&cached.version===nativeFileVersion(job.session_file))return;
  try{const {latest}=await this.scan(job.session_file);this.sourceContexts.set(job.id,{file:job.session_file,revision:job.revision,version:latest.version,user:latest.entry_id});}
  catch{this.sourceContexts.set(job.id,{file:job.session_file,revision:job.revision,version:nativeFileVersion(job.session_file),failed:true});}
 }
 notice(job:Job,report:BranchReport,reportId=0,producerKey?:string){return this.reportHost.notice(job,report,reportId,producerKey,this.messageContext(job));}
 private async refresh(job:Job,entry:LiveBranch){
  if(!entry.file||entry.stopped||this.store.get(job.id)?.revision!==job.revision)throw Error('pi_branch_stale');
  const deliveries=this.store.db.prepare("SELECT * FROM team_deliveries WHERE target_id=? AND target_revision=? AND target_session=? AND status!='delivered'").all(job.id,job.revision,entry.file);
  const {latest,receipts}=await this.scan(entry.file,deliveries);
  if(entry.stopped||this.store.get(job.id)?.revision!==job.revision||latest.version!==nativeFileVersion(entry.file))throw Error('pi_branch_stale');
  for(let i=0;i<deliveries.length;i++)if(receipts[i])this.ackDelivery(deliveries[i],receipts[i]);
  this.sourceContexts.set(job.id,{file:entry.file,revision:job.revision,version:latest.version,user:latest.entry_id});
 }
 private async initialDeliveries(job:Job,file?:string){
  const pending=pendingBranchDeliveries(this.store,job,'pi-subagents-sdk',file),batch=this.beginBatch(pending),fresh=[];
  for(const d of pending){try{
   const receipt=d.target_session?await this.inspectDelivery(d,batch):undefined;
   if(receipt){this.ackDelivery(d,receipt);continue;}
   if(d.inflight_run_id){blockDeliveryEvidence(this.store,d);continue;}fresh.push(d);
  }catch(error){blockDeliveryEvidence(this.store,d,String((error as Error).message));}}
  return fresh;
 }
 factory:WorkerFactory=async(job)=>{
  this.validate(job);mkdirSync(job.cwd,{recursive:true,mode:0o700});
  const oldFile=this.sessionRef(job);if(oldFile){sessionPath(oldFile,this.config.cwd);const owner=this.sessionOwners.get(oldFile);if(owner&&owner!==job.id)throw Error('team_session_already_owned');this.sessionOwners.set(oldFile,job.id);}
  const continuingReply=oldFile&&this.store.db.prepare("SELECT 1 FROM team_deliveries WHERE target_kind='task' AND target_id=? AND target_revision=? AND status IN ('pending','inflight','blocked') LIMIT 1").get(job.id,job.revision);
  let currentFile=oldFile||join(this.config.stateRoot,'subagent-sessions',`pending-${job.id}.jsonl`),entry:LiveBranch|undefined,disposed=false,businessReady=false,reviewStarted=false;
  return {
   get sessionFile(){return currentFile;},appliedRevision:continuingReply?job.applied_revision:oldFile?Math.min(job.applied_revision,job.revision-1):0,
   run:async(events:Requirement[],revision:number)=>{
    if(disposed||entry)throw Error('pi_branch_already_started');
    const runId=randomUUID(),replies=await this.initialDeliveries({...job,revision},oldFile);
    if(disposed)throw Error('pi_branch_stopped');
    const child=new BranchProcess({cwd:this.config.cwd,env:applyNodeLLMProxyEnv(process.env),heapMb:Number(process.env.BERNARD_PI_BRANCH_HEAP_MB||192),onRequest:async(op,data)=>{
     if(!entry||entry.stopped||this.live.get(job.id)!==entry||this.store.get(job.id)?.revision!==revision||this.store.get(job.id)?.status!=='running')throw Error('pi_branch_stale');
     if(op==='created'){
      if(entry.file||typeof data.file!=='string'||typeof data.sessionId!=='string'||!/^[a-zA-Z0-9-]{1,128}$/.test(data.sessionId))throw Error('pi_branch_session_invalid');
      // A fresh SDK session may not be persisted yet. Its only allowed location
      // is the broker-provided directory and SDK filename; no arbitrary reads.
      const dir=join(this.config.stateRoot,'subagent-sessions');
      if(oldFile?data.file!==oldFile:!data.file.startsWith(dir+'/')||data.file.slice(dir.length+1).includes('/')||!data.file.endsWith('_'+data.sessionId+'.jsonl'))throw Error('pi_branch_session_binding_invalid');
      const owner=this.sessionOwners.get(data.file);if(owner&&owner!==job.id)throw Error('team_session_already_owned');
      this.sessionOwners.set(data.file,job.id);entry.file=data.file;entry.sessionId=data.sessionId;currentFile=data.file;
      this.store.setSession(job.id,currentFile);bindBranchDeliveries(this.store,replies,'pi-subagents-sdk',currentFile,runId);
      for(const d of replies)this.inflight.set(Number(d.delivery_id),runId);
      this.store.db.prepare('UPDATE subagent_runs SET session_file=? WHERE task_id=? AND revision=?').run(currentFile,job.id,revision);return {bound:true};
     }
     if(data.file!==entry.file||!entry.file)throw Error('pi_branch_session_binding_invalid');
     if(op==='context'){if(existsSync(entry.file))await this.refresh({...job,revision},entry);return {verified:existsSync(entry.file)};}
     if(op==='report'){
      if(data.sessionId!==entry.sessionId||typeof data.callId!=='string'||data.callId.length>512)throw Error('pi_branch_report_invalid');
      await this.refresh({...job,revision},entry);
      return this.reportHost.report(job,currentFile,data.callId,data.report,message=>{entry!.question=message;setTimeout(()=>void child.stop(),0);},this.messageContext(job),entry.sessionId);
     }
     throw Error('pi_branch_unknown_request');
    }});
    entry={process:child,revision,stopped:false,runId};this.live.set(job.id,entry);
    this.store.db.prepare('INSERT OR REPLACE INTO subagent_runs VALUES(?,?,?,?,?,?,NULL)').run(job.id,revision,runId,currentFile,'running',Date.now());
    try{
     const runtime=job.runtime_snapshot;
     await child.request('initialize',{oldFile,cwd:job.cwd,configCwd:this.config.cwd,title:job.title,model:runtime?.resolved_model,
      thinking:runtime?.resolved_native_reasoning&&typeof runtime.resolved_native_reasoning==='object'?(runtime.resolved_native_reasoning as {thinkingLevel?:string}).thinkingLevel:this.config.workerThinking,
      workerPrompt,sessionDir:join(this.config.stateRoot,'subagent-sessions')});
     const prompt=(replies.length&&!events.length?'[Bernard main 对来源事项的答复]\n':`[TADA requirements through v${revision}]\n`)+`事项：${job.title}\n工作目录：${job.cwd}\n`+
      events.map(e=>`要求v${e.revision}（${e.action}）：${e.text}`).join('\n\n')+'\n\n按仍有效的要求执行；正常最终答复即为本轮交付。'+replies.map(r=>'\n\n'+deliveryText(r)).join('');
     const result=await child.request('run',{prompt},0);
     if(entry.question)throw Object.assign(Error(entry.question),{code:'WAITING_FOR_USER'});
     if(entry.stopped||result.file!==currentFile||result.sessionId!==entry.sessionId||typeof result.text!=='string'||Buffer.byteLength(result.text)>RESULT_BYTES)throw Error('pi_branch_result_invalid');
     await this.refresh({...job,revision},entry);
     const verified=await this.scan(currentFile,[],result.text);
     if(!verified.resultVerified||verified.latest.version!==result.version||result.version!==nativeFileVersion(currentFile))throw Error('pi_branch_result_evidence_mismatch');
     businessReady=true;return result.text;
    }catch(error){if(entry.question)throw Object.assign(Error(entry.question),{code:'WAITING_FOR_USER'});throw error;}
    finally{this.store.db.prepare("UPDATE subagent_runs SET status='settled',session_file=?,ended=? WHERE task_id=? AND revision=?").run(currentFile,Date.now(),job.id,revision);}
   },
   review:async(signal:AbortSignal)=>{
    signal.throwIfAborted();
    if(disposed||!entry||entry.stopped||!businessReady||reviewStarted||this.store.get(job.id)?.revision!==entry.revision)throw Error('pi_memory_review_not_ready');
    reviewStarted=true;
    const branch=entry;let cancellation:Promise<void>|undefined;
    const cancel=()=>{branch.stopped=true;cancellation??=branch.process.stop();};
    signal.addEventListener('abort',cancel,{once:true});
    try{signal.throwIfAborted();await branch.process.request('review',{},0);signal.throwIfAborted();}
    finally{signal.removeEventListener('abort',cancel);await cancellation;}
   },
   abort:async()=>{disposed=true;if(entry){entry.stopped=true;await entry.process.stop();}},
   verifyStopped:async()=>disposed&&(entry?await entry.process.verifyStopped():true),
   dispose:async()=>{
    disposed=true;if(entry){entry.stopped=true;await entry.process.stop();}this.live.delete(job.id);
    for(const [id,run] of this.inflight)if(run===entry?.runId)this.inflight.delete(id);
    for(const [file,owner]of this.sessionOwners)if(owner===job.id)this.sessionOwners.delete(file);
   },
  };
 };
 async close(){this.closing=true;await Promise.allSettled([...this.live.values()].map(entry=>{entry.stopped=true;return entry.process.stop();}));}
}
