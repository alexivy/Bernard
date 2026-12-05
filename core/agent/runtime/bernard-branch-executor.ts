import {createHash,randomUUID} from 'node:crypto';
import {existsSync,readFileSync} from 'node:fs';
import type {TaskStore,Job,Requirement} from '../src/store.ts';
import type {Worker} from '../src/controller.ts';
import type {Config} from '../src/config.ts';
import type {BranchExecutor,DeliveryEvidence} from './executors.ts';
import type {BranchReportHost,MessageContext} from './branch-reports.ts';
import type {UpstreamIngress} from './upstream-ingress.ts';
import type {WebchatHandoffs} from './webchat-handoff.ts';
import {TeamMessages,eventKey} from './team-messages.ts';
import {pendingBranchDeliveries,resumeWaitingReply} from './branch-delivery.ts';
import {deliveryText} from './team-receiver.ts';
import {getWorkAttachments} from './work-orders.ts';
import {
 BRANCH_PROTOCOL_VERSION,
 DEFAULT_MAX_DELEGATION_DEPTH,
 branchRpc,
 memoryRootDigest,
 resolveInstanceAuthToken,
 validatePathRefs,
 validateSafeLocalPath,
 type BranchContextEnvelope,
 type BranchContextRef,
 type BranchInstanceConfig,
 type BranchMaterialRef,
 type BranchPathRef,
 type BranchPeerDomain,
 type BranchUpstreamEvent,
 type DelegationHop,
 type UpstreamReceipt,
} from './branch-instance-protocol.ts';

const prefix='bernard-instance://';
const parse=(v:unknown)=>JSON.parse(String(v));
const waiting=(message:string)=>Object.assign(Error(message),{code:'WAITING_FOR_USER'});

export function parseBernardInstanceSession(value:string):{instanceId:string;workId:string}{
 if(!value.startsWith(prefix))throw Error('bernard_instance_session_ref_invalid');
 const rest=value.slice(prefix.length),slash=rest.indexOf('/');
 if(slash<=0||slash===rest.length-1)throw Error('bernard_instance_session_ref_invalid');
 return {instanceId:rest.slice(0,slash),workId:rest.slice(slash+1)};
}

type LiveRun={
 job:Job;
 workId:string;
 sessionRef:string;
 abort:AbortController;
 stopped:boolean;
 lastSeq:number;
};

export type BernardBranchExecutorOptions={
 entry:BranchInstanceConfig;
 store:TaskStore;
 config:Config;
 reportHost:BranchReportHost;
 parentInstanceId:string;
 parentSocket:string;
 memoryRoot:string;
 upstream?:UpstreamIngress;
 webHandoffs?:WebchatHandoffs;
 env?:NodeJS.ProcessEnv;
 pollMs?:number;
 peerDomains?:readonly BranchPeerDomain[]|(()=>readonly BranchPeerDomain[]);
 onPeerRequest?:(job:Job,event:BranchUpstreamEvent)=>void;
};

export function createBernardBranchExecutor(options:BernardBranchExecutorOptions):BranchExecutor{
 const {entry,store,config,reportHost,parentInstanceId,parentSocket,memoryRoot,upstream,webHandoffs,env=process.env,pollMs=120,peerDomains,onPeerRequest}=options;
 const executorId=entry.executor_id;
 const live=new Map<string,LiveRun>();
 let closing=false;

 store.db.exec(`
  CREATE TABLE IF NOT EXISTS bernard_branch_runs(
   task_id TEXT NOT NULL,
   revision INTEGER NOT NULL,
   executor TEXT NOT NULL,
   instance_id TEXT NOT NULL,
   work_id TEXT NOT NULL,
   last_event_seq INTEGER NOT NULL DEFAULT 0,
   status TEXT NOT NULL DEFAULT 'running',
   origin TEXT NOT NULL,
   started INTEGER NOT NULL,
   ended INTEGER,
   error TEXT,
   completed_path_refs TEXT,
   PRIMARY KEY(task_id,revision)
  );
  CREATE TABLE IF NOT EXISTS task_collaborations(
   task_id TEXT PRIMARY KEY,
   requester_task_id TEXT NOT NULL,
   requester_revision INTEGER NOT NULL,
   requester_message_id TEXT NOT NULL,
   requester_domain TEXT,
   path_refs TEXT NOT NULL DEFAULT '[]',
   delegation_chain TEXT NOT NULL DEFAULT '[]',
   created INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS team_message_context(
   message_id TEXT PRIMARY KEY,
   path_refs TEXT NOT NULL DEFAULT '[]',
   delegation_chain TEXT NOT NULL DEFAULT '[]',
   created INTEGER NOT NULL
  );
 `);

 const token=()=>resolveInstanceAuthToken(entry,env);
 const workIdFor=(job:Pick<Job,'id'>)=>'upw-'+createHash('sha256').update(parentInstanceId+'\0'+job.id).digest('hex').slice(0,24);

 function taskOrigin(job:Pick<Job,'id'>){
  const row=store.db.prepare('SELECT origin FROM task_origins WHERE task_id=?').get(job.id);
  return row?parse(row.origin):{role:'front',project:config.cwd,channel:'standalone:'+config.cwd};
 }

 function buildEnvelope(job:Job,extraPathRefs:BranchPathRef[]=[]):BranchContextEnvelope{
  const origin=taskOrigin(job);
  const originScope=`${origin.role||'front'}:${origin.project||''}:${origin.channel||''}`;
  const collab=store.db.prepare('SELECT * FROM task_collaborations WHERE task_id=?').get(job.id);
  const parentWork=upstream?.workForSubtask(job.id,job.revision);
  const priorChain:DelegationHop[]=collab?parse(collab.delegation_chain):(parentWork?.context_envelope.provenance.delegation_chain||[]);
  const delegation_chain:DelegationHop[]=[...priorChain,{instance_id:parentInstanceId,task_id:job.id,revision:job.revision}];
  const maxDepth=parentWork?.context_envelope.provenance.max_depth??DEFAULT_MAX_DELEGATION_DEPTH;
  const originalRequest=String(origin.confirmation||origin.original_request||parentWork?.context_envelope.provenance.original_request||job.title);
  const traceId=parentWork?.context_envelope.provenance.trace_id||job.id;

  // Gather non-LLM path_refs (explicit project cwd + collaboration path_refs + extra).
  const pathRefs:BranchPathRef[]=[];
  const seenPaths=new Set<string>();
  const addPath=(ref:BranchPathRef)=>{
   try{
    const safe=validateSafeLocalPath(ref.path);
    const key=ref.kind+':'+safe;
    if(seenPaths.has(key))return;
    seenPaths.add(key);
    pathRefs.push({...ref,path:safe});
   }catch{/* Ignore paths inside private .bernard state */}
  };
  if(job.cwd&&!job.cwd.startsWith(config.workspaceRoot)){
   addPath({kind:'workspace_dir',path:job.cwd,access:'workspace',note:'上级显式指定项目目录'});
  }
  if(collab){
   for(const ref of validatePathRefs(parse(collab.path_refs)))addPath(ref);
  }
  for(const ref of extraPathRefs)addPath(ref);

  // Gather authorized attachments from route work_orders & issue scoped parent fetch grant.
  const materials:BranchMaterialRef[]=[];
  const grantMaterials:{id:string;name:string;mime:string;sha256:string;bytes:()=>Buffer}[]=[];
  const sourceRow=store.db.prepare('SELECT route_id FROM task_sources WHERE task_id=? ORDER BY rowid DESC LIMIT 1').get(job.id);
  if(sourceRow){
   const routeKey='route:'+String(sourceRow.route_id).replace(/:admit:\d+$/,'');
   for(const a of getWorkAttachments(store.db,routeKey)){
    if(a?.id&&a?.path&&existsSync(String(a.path))&&a?.sha256){
     const size=readFileSync(String(a.path)).length;
     materials.push({id:String(a.id),name:String(a.name||a.id),mime:String(a.mime||'application/octet-stream'),size,sha256:String(a.sha256)});
     grantMaterials.push({id:String(a.id),name:String(a.name||a.id),mime:String(a.mime||'application/octet-stream'),sha256:String(a.sha256),bytes:()=>readFileSync(String(a.path))});
    }
   }
  }
  if(webHandoffs){
   try{
    for(const item of webHandoffs.materialsForInstance(job)){
     materials.push({id:item.id,name:item.name,mime:item.mime,size:item.size,sha256:item.sha256,expires_at:item.expires_at,...(item.main_read_hint?{main_read_hint:item.main_read_hint}:{})});
     grantMaterials.push({id:item.id,name:item.name,mime:item.mime,sha256:item.sha256,bytes:item.bytes});
    }
   }catch{/* Webchat handoff unavailable or expired */}
  }

  // Gather frozen ReadingContext document/artifact if bound to originating main turn.
  const contextRefs:BranchContextRef[]=[];
  const grantResources:{key:string;kind:string;body_markdown:string;body_digest:string;assets:{asset_id:string;name?:string;mime?:string;sha256:string;base64:string}[]}[]=[];
  const hasExecTasks=!!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='execution_tasks'").get();
  const hasMainTurns=!!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='main_turns'").get();
  if(hasExecTasks&&hasMainTurns){
   const turnRow=store.db.prepare(`SELECT t.payload FROM execution_tasks e JOIN main_turns t ON t.id=e.context_id WHERE e.task_id=? AND e.revision=? ORDER BY e.rowid DESC LIMIT 1`).get(job.id,job.revision);
   const turnPayload=turnRow?parse(turnRow.payload):undefined;
   const rc=turnPayload?.readingContext;
   if(rc&&rc.kind==='artifact'&&rc.artifactId&&rc.revision&&store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='artifact_versions'").get()){
    const art=store.db.prepare('SELECT title,content FROM artifact_versions WHERE artifact_id=? AND revision=?').get(rc.artifactId,rc.revision);
    if(art){
     const body=String(art.content);
     const bodyDigest=createHash('sha256').update(body).digest('hex');
     const refKey=`artifact:${rc.artifactId}@${rc.revision}`;
     contextRefs.push({kind:'artifact',source_instance:parentInstanceId,id:String(rc.artifactId),revision:Number(rc.revision),title:String(art.title||rc.title||''),body_digest:bodyDigest});
     grantResources.push({key:refKey,kind:'artifact',body_markdown:body,body_digest:bodyDigest,assets:[]});
    }
   }else if(rc&&rc.kind==='document'&&rc.documentId&&rc.revision&&store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='document_revisions'").get()){
    const doc=store.db.prepare('SELECT title,body_markdown,body_digest FROM document_revisions WHERE document_id=? AND revision=?').get(rc.documentId,rc.revision);
    if(doc){
     const body=String(doc.body_markdown||'');
     const bodyDigest=String(doc.body_digest||createHash('sha256').update(body).digest('hex'));
     const refKey=`document:${rc.documentId}@${rc.revision}`;
     contextRefs.push({kind:'document',source_instance:parentInstanceId,id:String(rc.documentId),revision:Number(rc.revision),title:String(doc.title||rc.title||''),body_digest:bodyDigest});
     grantResources.push({key:refKey,kind:'document',body_markdown:body,body_digest:bodyDigest,assets:[]});
    }
   }
  }

  const parentFetch=(grantMaterials.length||grantResources.length)&&upstream&&parentSocket
   ?{socket:parentSocket,...upstream.issueParentGrant({materials:grantMaterials,resources:grantResources})}
   :undefined;
  const rawPeers=typeof peerDomains==='function'?peerDomains():(peerDomains||[]);
  const peers=rawPeers.filter(peer=>peer.id!==entry.id).map(peer=>({id:peer.id,responsibility:peer.responsibility}));

  return {
   provenance:{
    instance_id:parentInstanceId,
    origin_scope:originScope,
    original_request:originalRequest,
    notification_policy:origin.notification_policy==='final_only'?'final_only':'all',
    delegation_chain,
    max_depth:maxDepth,
    ...(collab?{requester:{domain:collab.requester_domain?String(collab.requester_domain):undefined,task_id:String(collab.requester_task_id),revision:Number(collab.requester_revision),message_id:String(collab.requester_message_id)}}:{}),
    trace_id:traceId,
   },
   ...(materials.length?{materials}:{}),
   ...(contextRefs.length?{context_refs:contextRefs}:{}),
   ...(pathRefs.length?{path_refs:pathRefs}:{}),
   memory:{root_digest:memoryRootDigest(memoryRoot)},
   ...(parentFetch?{parent_fetch:parentFetch}:{}),
   ...(peers.length?{peer_domains:peers}:{}),
  };
 }

 const ack=(d:any,receipt:UpstreamReceipt)=>{
  if(!receipt||receipt.executor!==executorId||!receipt.work_id||!receipt.delivery_id)throw Error('bernard_instance_receipt_invalid');
  new TeamMessages(store.db).ack(Number(d.delivery_id),receipt);
 };

 async function inspectDelivery(d:any):Promise<UpstreamReceipt|undefined>{
  if(!d.target_id||!d.target_revision)return;
  try{
   const res=await branchRpc<{receipts:Record<string,UpstreamReceipt>}>(entry.transport.socket,{
    op:'branch_inspect_receipts',
    version:BRANCH_PROTOCOL_VERSION,
    token:token(),
    parent_instance_id:parentInstanceId,
    parent_task_id:String(d.target_id),
    parent_revision:Number(d.target_revision),
    delivery_ids:[String(d.delivery_id)],
   },10000);
   const raw=res.receipts?.[String(d.delivery_id)];
   return raw?{...raw,executor:executorId}:undefined;
  }catch{return undefined;}
 }

 async function sendDeliveryToChild(job:Job,d:any,signal?:AbortSignal):Promise<UpstreamReceipt>{
  const ctxRow=store.db.prepare('SELECT path_refs FROM team_message_context WHERE message_id=?').get(d.message_id);
  const pathRefs=ctxRow?validatePathRefs(parse(ctxRow.path_refs)):[];
  const envelope=buildEnvelope(job,pathRefs);
  const isReply=!!d.reply_to_message_id;
  const payload=isReply?{
   op:'branch_reply_question',
   version:BRANCH_PROTOCOL_VERSION,
   token:token(),
   parent_instance_id:parentInstanceId,
   parent_task_id:job.id,
   parent_revision:job.revision,
   delivery_id:String(d.delivery_id),
   question_id:String(d.reply_to_message_id),
   message:d.message,
   context_envelope:envelope,
  }:{
   op:'branch_steer_work',
   version:BRANCH_PROTOCOL_VERSION,
   token:token(),
   parent_instance_id:parentInstanceId,
   parent_task_id:job.id,
   parent_revision:job.revision,
   delivery_id:String(d.delivery_id),
   message_id:String(d.message_id),
   background:d.background,
   message:d.message,
   context_envelope:envelope,
  };
  const res=await branchRpc<{accepted:boolean;receipt:UpstreamReceipt}>(entry.transport.socket,payload,15000,signal);
  return {...res.receipt,executor:executorId};
 }

 const adapter:BranchExecutor={
  consumesLocalSlot:false,
  specialist:{id:entry.id,executor_id:executorId,responsibility:entry.responsibility},
  async prepare(){
   if(closing)throw Error('bernard_instance_executor_closed');
   const res=await branchRpc<{version:number;instance_id:string}>(entry.transport.socket,{
    op:'branch_handshake',version:BRANCH_PROTOCOL_VERSION,token:token(),
   },10000);
   if(res.version!==BRANCH_PROTOCOL_VERSION)throw Error('bernard_instance_protocol_mismatch');
   if(res.instance_id===parentInstanceId)throw Error('bernard_instance_self_connection_denied');
  },
  validate(job?:Job){
   if(closing)throw Error('bernard_instance_executor_closed');
   token();
   if(job?.session_file)parseBernardInstanceSession(job.session_file);
  },
  sessionRef(job:Job){return job.session_file||undefined;},
  deliveryState(d:any){
   const run=live.get(String(d.target_id));
   return [run?.workId,run?.lastSeq,run?.stopped];
  },
  inspectDelivery,
  ackDelivery:ack,
  messageContext(job:Job):MessageContext|undefined{
   const current=store.get(job.id);
   if(!current||current.revision!==job.revision)return {origin:{role:'front',channel:'',project:''}};
   const row=store.db.prepare('SELECT origin FROM bernard_branch_runs WHERE task_id=? AND revision=?').get(job.id,job.revision);
   if(row)return {origin:parse(row.origin)};
   return {origin:taskOrigin(job)};
  },
  async acceptDelivery(d:any,kick:()=>void,canResume:()=>boolean,evidence?:DeliveryEvidence){
   const receipt=evidence?.receipt??await inspectDelivery(d);
   if(receipt){ack(d,receipt as UpstreamReceipt);return 'delivered';}
   const job=store.get(String(d.target_id));
   if(!job||job.status==='cancelled'||job.revision!==d.target_revision)return 'obsolete';
   if(d.executor&&d.executor!==executorId)return 'unsupported';
   const run=live.get(job.id);
   if(job.status==='running'){
    if(!run||run.stopped||run.abort.signal.aborted)return 'waiting_executor';
    try{
     const got=await sendDeliveryToChild(job,d,run.abort.signal);
     ack(d,got);
     return 'delivered';
    }catch{
     return 'waiting_executor';
    }
   }
   return resumeWaitingReply(store,d,kick,canResume,!!run);
  },
  async factory(job:Job):Promise<Worker>{
   if(closing)throw Error('bernard_instance_executor_closed');
   const inflightCount=live.size;
   if(inflightCount>=entry.max_inflight)throw Error('bernard_instance_max_inflight_exceeded:'+entry.id);
   const workId=job.session_file?parseBernardInstanceSession(job.session_file).workId:workIdFor(job);
   const sessionRef=`${prefix}${entry.id}/${workId}`;
   const priorRun=store.db.prepare('SELECT last_event_seq FROM bernard_branch_runs WHERE task_id=? ORDER BY revision DESC LIMIT 1').get(job.id);
   const run:LiveRun={job,workId,sessionRef,abort:new AbortController(),stopped:false,lastSeq:Number(priorRun?.last_event_seq||0)};
   live.set(job.id,run);
   const origin=taskOrigin(job);
   store.db.prepare(`INSERT OR REPLACE INTO bernard_branch_runs(task_id,revision,executor,instance_id,work_id,last_event_seq,status,origin,started)
    VALUES(?,?,?,?,?,?,?, ?,?)`).run(job.id,job.revision,executorId,entry.id,workId,run.lastSeq,'running',JSON.stringify(origin),Date.now());

   const worker:Worker={
    sessionFile:sessionRef,
    appliedRevision:job.applied_revision,
    async run(events:Requirement[],revision:number):Promise<string>{
     try{
      const envelope=buildEnvelope(job);
      const pendingReplies=pendingBranchDeliveries(store,job,executorId,sessionRef);
      if(events.length){
       const latest=events[events.length-1];
       if(revision===1&&latest.action==='start'){
        await branchRpc(entry.transport.socket,{
         op:'branch_submit_work',version:BRANCH_PROTOCOL_VERSION,token:token(),
         parent_instance_id:parentInstanceId,parent_task_id:job.id,parent_revision:revision,
         delivery_id:`rev:${revision}`,work:{title:job.title,instruction:latest.text},context_envelope:envelope,
        },15000,run.abort.signal);
       }else{
        const combined=events.map(e=>e.text).join('\n\n');
        await branchRpc(entry.transport.socket,{
         op:'branch_update_work',version:BRANCH_PROTOCOL_VERSION,token:token(),
         parent_instance_id:parentInstanceId,parent_task_id:job.id,parent_revision:revision,
         delivery_id:`rev:${revision}`,instruction:combined,context_envelope:envelope,
        },15000,run.abort.signal);
       }
      }
      for(const d of pendingReplies){
       const receipt=await sendDeliveryToChild(job,d,run.abort.signal);
       ack(d,receipt);
      }

      while(!run.abort.signal.aborted&&!closing){
       const polled=await branchRpc<{events:BranchUpstreamEvent[];latest_seq:number}>(entry.transport.socket,{
        op:'branch_poll_events',version:BRANCH_PROTOCOL_VERSION,token:token(),
        parent_instance_id:parentInstanceId,parent_task_id:job.id,parent_revision:revision,
        after_seq:run.lastSeq,limit:50,
       },15000,run.abort.signal);
       for(const event of polled.events||[]){
        run.lastSeq=Math.max(run.lastSeq,event.seq);
        store.db.prepare('UPDATE bernard_branch_runs SET last_event_seq=? WHERE task_id=? AND revision=?').run(run.lastSeq,job.id,revision);
        if(event.parent_revision<revision)continue;
        if(event.kind==='progress'){
         const msg=String(event.payload.message||'').trim();
         if(msg)reportHost.report(job,sessionRef,event.event_id,{kind:'progress',background:String(event.payload.background||'领域阶段进展'),message:msg},undefined,{origin});
        }else if(event.kind==='artifact'){
         const isAssistant=!!store.db.prepare('SELECT 1 FROM task_collaborations WHERE task_id=?').get(job.id);
         if(isAssistant){
          const note=String(event.payload.message||event.payload.title||'协助分支附件说明').trim();
          if(note)reportHost.report(job,sessionRef,event.event_id,{kind:'progress',background:'协助分支阶段说明（不独立发布对外产物）',message:note},undefined,{origin});
         }else{
          const fetched=await branchRpc<{candidate:any;sha256:string}>(entry.transport.socket,{
           op:'branch_fetch_artifact',version:BRANCH_PROTOCOL_VERSION,token:token(),
           parent_instance_id:parentInstanceId,parent_task_id:job.id,
           artifact_id:String(event.payload.artifact_id||''),revision:Number(event.payload.revision||1),
          },15000,run.abort.signal);
          reportHost.report(job,sessionRef,event.event_id,{kind:'artifact',background:String(event.payload.background||'领域正式产物'),message:String(event.payload.message||'提交正式产物。'),candidate:fetched.candidate},undefined,{origin});
         }
        }else if(event.kind==='question'){
         const msg=String(event.payload.message||'需要上级补充信息。');
         reportHost.report(job,sessionRef,event.event_id,{kind:'question',background:String(event.payload.background||'领域执行提问'),message:msg},undefined,{origin});
         store.db.prepare("UPDATE bernard_branch_runs SET status='paused',ended=? WHERE task_id=? AND revision=?").run(Date.now(),job.id,revision);
         throw waiting(msg);
        }else if(event.kind==='peer_request'){
         const isAssistant=!!store.db.prepare('SELECT 1 FROM task_collaborations WHERE task_id=?').get(job.id);
         if(!isAssistant)onPeerRequest?.(job,event);
        }else if(event.kind==='completed'){
         const text=String(event.payload.message||'');
         const pathRefs=Array.isArray(event.payload.path_refs)?event.payload.path_refs as BranchPathRef[]:[];
         const suffix=pathRefs.length?'\n\n关联文档/路径：\n'+pathRefs.map(r=>`- [${r.kind}] ${r.path}${r.note?'（'+r.note+'）':''}`).join('\n'):'';
         store.db.prepare("UPDATE bernard_branch_runs SET status='completed',completed_path_refs=?,ended=? WHERE task_id=? AND revision=?").run(JSON.stringify(pathRefs),Date.now(),job.id,revision);
         return text+suffix;
        }else if(event.kind==='failed'){
         const err=String(event.payload.error||'领域实例执行失败。');
         store.db.prepare("UPDATE bernard_branch_runs SET status='failed',error=?,ended=? WHERE task_id=? AND revision=?").run(err,Date.now(),job.id,revision);
         throw Error(err);
        }else if(event.kind==='cancelled'||event.kind==='interrupted'){
         const err=String(event.payload.message||event.payload.error||'领域实例执行已中断或取消。');
         store.db.prepare("UPDATE bernard_branch_runs SET status=?,error=?,ended=? WHERE task_id=? AND revision=?").run(event.kind,err,Date.now(),job.id,revision);
         throw Error(err);
        }
       }
       await new Promise<void>(resolve=>{
        const timer=setTimeout(resolve,pollMs);
        timer.unref();
        const onAbort=()=>{clearTimeout(timer);resolve();};
        run.abort.signal.addEventListener('abort',onAbort,{once:true});
       });
      }
      throw Error('bernard_instance_aborted');
     }finally{
      run.stopped=true;
     }
    },
    async abort(){
     run.abort.abort();
     const current=store.get(job.id);
     const op=current?.status==='paused'?'branch_pause_work':'branch_cancel_work';
     try{
      await branchRpc(entry.transport.socket,{
       op,version:BRANCH_PROTOCOL_VERSION,token:token(),
       parent_instance_id:parentInstanceId,parent_task_id:job.id,parent_revision:job.revision,
       reason:current?.status==='paused'?'上级暂停任务':'上级取消或改版任务',
      },10000);
     }catch{/* Child may already be offline */}
    },
    async verifyStopped(){
     try{
      const state=await branchRpc<{status:string;active_subtasks?:number}>(entry.transport.socket,{
       op:'branch_get_work_state',version:BRANCH_PROTOCOL_VERSION,token:token(),
       parent_instance_id:parentInstanceId,parent_task_id:job.id,parent_revision:job.revision,
      },5000);
      return ['paused','cancelled','completed','failed','missing'].includes(state.status)&&(state.active_subtasks||0)===0;
     }catch{return false;}
    },
    dispose(){
     run.abort.abort();
     run.stopped=true;
     if(live.get(job.id)===run)live.delete(job.id);
    },
   };
   return worker;
  },
  async close(){
   closing=true;
   for(const run of live.values())run.abort.abort();
   live.clear();
  },
 };

 return adapter;
}
