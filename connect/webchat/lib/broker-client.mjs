import {reduceStream,emptyStream,cleanStreamFrame} from '../frontend/stream.mjs';
import {createWebchatAcp} from './acp-client.mjs';
import {createConnection} from 'node:net';
import {createInterface} from 'node:readline';

const failure=code=>Object.assign(new Error('Bernard 暂时无法受理消息；将使用原请求编号恢复。'),{code,status:503});
const BRANCH_UNAVAILABLE='WEBCHAT_BRANCH_ACTIVITY_UNAVAILABLE';
const DISPLAY_STATES=new Set(['queued','running','waiting_confirm','waiting_reply','paused_manual','paused_interrupted','completed','failed','cancelled']);
const DOMAIN_PHASES=new Set(['progress','ask','peer']);
const BRANCH_ROWS=50;
const KEY=/^([0-9a-f-]{36})\.([1-9][0-9]{0,15})\.[A-Za-z0-9_-]{22}$/;
const isoOrNull=value=>value===null||typeof value==='string'&&value.length<=40&&Number.isFinite(Date.parse(value));
/** Re-validates and re-projects the broker reply field by field. Unknown fields (for example anything internal) are dropped. */
function branchSnapshot(data){
  if(typeof data?.epoch!=='string'||!/^[0-9a-f-]{36}$/.test(data.epoch)||!Number.isSafeInteger(data.count)||data.count<0||!Array.isArray(data.rows)||data.rows.length>BRANCH_ROWS)throw failure(BRANCH_UNAVAILABLE);
  const counts=data.counts;
  if(!Number.isSafeInteger(data.version)||data.version<0||!counts||!['running','attention','queued'].every(name=>Number.isSafeInteger(counts[name])&&counts[name]>=0))throw failure(BRANCH_UNAVAILABLE);
  const display=(value,category,branchId,revision)=>{
    if(value===null)return null;
    if(!value||value.category!==category||value.visibility!=='current_user'||typeof value.event_id!=='string'||!value.event_id||value.event_id.length>640||
      !Number.isSafeInteger(value.order)||value.order<1||!Number.isSafeInteger(value.revision)||value.revision<1||value.revision>revision||value.branch_id!==branchId||typeof value.display_text!=='string'||!value.display_text||value.display_text.length>1200||
      /[\p{Cc}\p{Bidi_Control}]/u.test(value.display_text)||typeof value.created_at!=='string'||!Number.isFinite(Date.parse(value.created_at)))throw failure(BRANCH_UNAVAILABLE);
    if(category==='activity'&&!['queued','running','progress','artifact','waiting_input','completed','failed','cancelled'].includes(value.action))throw failure(BRANCH_UNAVAILABLE);
    return {category,visibility:'current_user',event_id:value.event_id,order:value.order,revision:value.revision,branch_id:branchId,display_text:value.display_text,
      ...(category==='activity'?{action:value.action}:{}),created_at:value.created_at};
  };
  const rows=data.rows.map(({key,title,display_state,status,started_at,ended_at,runtime,latest,domain_phase})=>{
    const match=typeof key==='string'&&KEY.exec(key);
    if(!match||typeof title!=='string'||!title||title.length>240||!DISPLAY_STATES.has(display_state)||!isoOrNull(started_at??null)||!isoOrNull(ended_at??null)||!runtime||
      typeof runtime.executor!=='string'||!runtime.executor||typeof runtime.model!=='string'||!runtime.model||typeof runtime.reasoning!=='string'||!runtime.reasoning||
      !['frozen_configured','not_reported'].includes(runtime.reasoning_semantics)||!latest||domain_phase!==null&&domain_phase!==undefined&&!DOMAIN_PHASES.has(domain_phase))throw failure(BRANCH_UNAVAILABLE);
    const branchId=match[1],revision=Number(match[2]);
    return {key,title,display_state,...(typeof status==='string'?{status}:{}),started_at:started_at??null,ended_at:ended_at??null,
      runtime:{executor:runtime.executor,model:runtime.model,reasoning:runtime.reasoning,reasoning_semantics:runtime.reasoning_semantics},
      latest:{activity:display(latest.activity,'activity',branchId,revision),human_text:display(latest.human_text,'human_text',branchId,revision)},domain_phase:domain_phase??null};
  });
  return {epoch:data.epoch,version:data.version,count:data.count,counts:{running:counts.running,attention:counts.attention,queued:counts.queued},rows};
}
function branchDetail(data){
  if(typeof data?.epoch!=='string'||!/^[0-9a-f-]{36}$/.test(data.epoch)||typeof data.key!=='string'||!KEY.test(data.key)||!Array.isArray(data.events)||data.events.length>20)throw failure(BRANCH_UNAVAILABLE);
  return {epoch:data.epoch,key:data.key,events:data.events.map(event=>{
    if(!event||typeof event.event_id!=='string'||!event.event_id||event.event_id.length>640||!Number.isSafeInteger(event.order)||event.order<1||typeof event.display_text!=='string'||!event.display_text||
      event.display_text.length>1200||/[\p{Cc}\p{Bidi_Control}]/u.test(event.display_text)||typeof event.created_at!=='string'||!Number.isFinite(Date.parse(event.created_at))||typeof event.action!=='string'||event.action.length>32)throw failure(BRANCH_UNAVAILABLE);
    return {event_id:event.event_id,order:event.order,display_text:event.display_text,created_at:event.created_at,action:event.action};
  })};
}

/** Browser connections never own a main turn. Legacy RPC remains available for attachments and targeted controls. */
export function createBrokerClient({loadConfig,connect=createConnection,timeout=10000,retryMs=250,maxRetryMs=5000,acpSubject,validateAcpSubject}={}){
  let socket,lines,retry,handshakeTimer,ready=false,stopped=false,attempt=0,sequence=0;
  let state='reconnecting',connectionIdentity,attachments=false;
  const identity=config=>JSON.stringify([config.broker_socket,config.project,config.channel,config.ingress_token]);
  const pending=new Map(),waiting=new Set(),listeners=new Set();
  let snapshot={event:'stream.unavailable'},projection=emptyStream();
  const emitStream=frame=>{for(const listener of listeners)try{listener(frame);}catch{}};
  function receiveActivity(frame){
    const safe=cleanStreamFrame(frame);if(!safe)throw failure('WEBCHAT_STREAM_UNAVAILABLE');
    projection=reduceStream(projection,safe);
    if(!projection.epoch&&safe.event!=='stream.unavailable')throw failure('WEBCHAT_STREAM_UNAVAILABLE');
    snapshot=projection.epoch?{event:'stream.snapshot',runtime_epoch:projection.epoch,seq:projection.seq,current:projection.current}:{event:'stream.unavailable'};
    emitStream(safe);
  }
  // Never interleave ACP and legacy cursors; an ACP failure is unavailable, not permission to downgrade.
  const acp=acpSubject===undefined?undefined:createWebchatAcp({loadConfig,subject:acpSubject,validateSubject:validateAcpSubject,connect,timeout,onActivity:receiveActivity});

  function rejectWaiting(){for(const waiter of waiting)waiter.reject(failure('WEBCHAT_BROKER_UNAVAILABLE'));waiting.clear();}
  function disconnected(current){
    if(socket!==current)return;
    ready=false;attachments=false;socket=undefined;lines?.close();lines=undefined;clearTimeout(handshakeTimer);
    if(!acp)receiveActivity({event:'stream.unavailable'});
    for(const item of pending.values()){clearTimeout(item.timer);item.reject(failure('WEBCHAT_SUBMIT_UNCONFIRMED'));}
    pending.clear();rejectWaiting();
    if(!stopped){state='reconnecting';retry=setTimeout(open,Math.min(maxRetryMs,retryMs*2**Math.min(attempt++,6)));retry.unref?.();}
  }
  function validateSource(){
    try{
      validateAcpSubject?.();
      const config=loadConfig();
      if(socket&&connectionIdentity!==identity(config))throw failure('WEBCHAT_SOURCE_CHANGED');
    }catch{
      const current=socket;
      if(current){current.destroy();disconnected(current);}
      throw failure('WEBCHAT_CONFIG_UNAVAILABLE');
    }
  }
  function open(){
    if(stopped||socket)return;
    clearTimeout(retry);
    let config;
    try{config=loadConfig();}catch{state='unavailable';retry=setTimeout(open,maxRetryMs);retry.unref?.();return;}
    connectionIdentity=identity(config);
    const current=connect(config.broker_socket);socket=current;ready=false;
    handshakeTimer=setTimeout(()=>current.destroy(),timeout);handshakeTimer.unref?.();
    current.on('error',()=>{});current.once('close',()=>disconnected(current));
    current.once('connect',()=>current.write(JSON.stringify({op:'conversation',version:1,project:config.project,
      channel:config.channel,token:config.ingress_token,...(acp?{}:{stream:'main.v1'})})+'\n'));
    lines=createInterface({input:current});
    lines.on('error',()=>current.destroy());
    lines.on('line',line=>{
      if(socket!==current)return;
      if(Buffer.byteLength(line)>1024*1024){current.destroy();return;}
      let frame;try{frame=JSON.parse(line);}catch{current.destroy();return;}
      if(!frame||typeof frame!=='object'||Array.isArray(frame)){current.destroy();return;}
      if(!ready){
        if(frame.kind!=='ready'||frame.version!==1){state='unavailable';current.destroy();return;}
        ready=true;attachments=frame.web_attachments===true;state='connected';attempt=0;clearTimeout(handshakeTimer);
        for(const waiter of waiting)waiter.resolve();waiting.clear();return;
      }
      if(frame.kind==='main.stream'){
        if(acp){current.destroy();return;}
        try{validateSource();receiveActivity(frame.data);}catch{current.destroy();}return;
      }
      if(frame.kind==='response'){
        const request=pending.get(frame.id);if(!request)return;
        pending.delete(frame.id);clearTimeout(request.timer);
        if(request.kind==='branch_activity'){
          try{if(!frame.ok)throw failure(BRANCH_UNAVAILABLE);validateSource();request.resolve(request.detail?branchDetail(frame.data):branchSnapshot(frame.data));}
          catch{request.reject(failure(BRANCH_UNAVAILABLE));}
        }else if(request.kind==='documents'||request.kind==='message_request'){
          if(frame.ok)request.resolve(frame.data);
          else {const code=typeof frame.error==='string'?frame.error:'DOCUMENT_UNAVAILABLE',status=code.includes('NOT_FOUND')?404:code.includes('ACCESS_DENIED')||code.includes('FORBIDDEN')?403:code.includes('CONFLICT')||code.includes('MISMATCH')||code.includes('CORRUPT')?409:code.includes('SIZE_LIMIT')||code.includes('CHARACTER_LIMIT')?413:code.includes('UNSUPPORTED')?415:code.includes('PUBLISH_PENDING')||code.includes('CLEANUP_PENDING')||code==='DOCUMENT_UNAVAILABLE'?503:422;request.reject(Object.assign(new Error(code),{code,status}));}
        }else if(frame.ok&&frame.data?.request_id===request.requestId)request.resolve(frame.data);
        else if(request.kind==='cancel')request.reject(Object.assign(new Error(frame.error==='main_cancel_route_denied'||frame.error==='main_cancel_target_denied'?'不能停止其他渠道或不存在的请求。':'执行状态已改变，未停止该请求；请刷新状态后重试。'),{code:'WEBCHAT_CANCEL_REJECTED',status:frame.error==='main_cancel_route_denied'||frame.error==='main_cancel_target_denied'?403:409}));
        else if(['main_request_payload_changed','main_request_id_unavailable'].includes(frame.error))request.reject(Object.assign(new Error('此请求编号已用于不同正文、阅读版本或附件。'),{code:'WEBCHAT_REQUEST_CONFLICT',status:409}));
        else if(frame.error==='web_input_model_vision')request.reject(Object.assign(new Error('当前 main 模型不支持图像，整条消息未受理。'),{code:'WEBCHAT_ATTACHMENT_VISION',status:422}));
        else if(frame.error==='web_input_model_destination')request.reject(Object.assign(new Error('无法核对当前模型目的地或授权范围，整条消息未受理。'),{code:'WEBCHAT_ATTACHMENT_DESTINATION',status:422}));
        else if(frame.error==='web_input_retry_busy')request.reject(Object.assign(new Error('带图问答队列已满，整条消息未受理。'),{code:'WEBCHAT_ATTACHMENT_BUSY',status:429}));
        else if(frame.error==='web_input_disabled')request.reject(Object.assign(new Error('Webchat 附件来源不可用，整条消息未受理。'),{code:'WEBCHAT_ATTACHMENT_DISABLED',status:403}));
        else if(['web_input_invalid','web_input_changed'].includes(frame.error))request.reject(Object.assign(new Error('附件暂存或内容校验失败，整条消息未受理。'),{code:'WEBCHAT_ATTACHMENT_INVALID',status:422}));
        else if(['artifact_invalid_reading_context','artifact_invalid_reference','artifact_not_found','artifact_reading_route_denied'].includes(frame.error))request.reject(Object.assign(new Error('阅读方案尚未公开或引用无效。'),{code:'WEBCHAT_INVALID_READING_CONTEXT',status:400}));
        else request.reject(Object.assign(failure('WEBCHAT_SUBMIT_REJECTED'),{status:frame.error==='invalid_main_request_id'?400:503}));
      }
      // This minimal client has no extension dialogs. Never approve them on a
      // user's behalf; native task questions still arrive as normal main text.
      if(frame.kind==='event'&&frame.event==='interaction.requested'&&['select','confirm','input','editor'].includes(frame.interaction)){
        current.write(JSON.stringify({id:'cancel-ui-'+(++sequence),method:'respond',params:{interaction_id:frame.interaction_id,cancelled:true}})+'\n');
      }
    });
  }
  const remaining=deadlineAt=>Math.max(0,deadlineAt-Date.now());
  function waitReady(deadlineAt){
    if(stopped)return Promise.reject(failure('WEBCHAT_CLOSED'));
    if(ready)return Promise.resolve();
    open();
    return new Promise((resolve,reject)=>{
      const waiter={resolve:()=>{clearTimeout(timer);resolve();},reject:error=>{clearTimeout(timer);reject(error);}};
      const timer=setTimeout(()=>{waiting.delete(waiter);reject(failure('WEBCHAT_BROKER_UNAVAILABLE'));},remaining(deadlineAt));
      waiting.add(waiter);
    });
  }
  open();
  return {
    validateSource,
    subscribe(listener){validateSource();listeners.add(listener);try{listener(snapshot);}catch(error){listeners.delete(listener);throw error;}return ()=>listeners.delete(listener);},
    status:()=>acp&&!projection.epoch?{status:'reconnecting',connected:false}:{status:state,connected:ready},
    supportsAttachments:()=>ready&&attachments,
    async submit(requestId,text,readingContext,input,subject,messageContext){
      if(acp&&!input&&!messageContext)return acp.submit(requestId,text,readingContext,subject);
      const deadlineAt=Date.now()+timeout;let config;
      try{config=loadConfig();}catch{throw failure('WEBCHAT_CONFIG_UNAVAILABLE');}
      if(socket&&connectionIdentity!==identity(config)){const current=socket;current.destroy();disconnected(current);}
      await waitReady(deadlineAt);validateSource();
      if(remaining(deadlineAt)<=0)throw failure('WEBCHAT_SUBMIT_UNCONFIRMED');
      return new Promise((resolve,reject)=>{
        const id='webchat-'+(++sequence),current=socket;
        const timer=setTimeout(()=>{pending.delete(id);reject(failure('WEBCHAT_SUBMIT_UNCONFIRMED'));current?.destroy();},remaining(deadlineAt));
        pending.set(id,{requestId,resolve,reject,timer});
        current.write(JSON.stringify({id,method:input?'submit_attachments':'submit',params:{request_id:requestId,text,...(readingContext?{readingContext}:{}),...input,...(subject?{subject}:{}),...messageContext}})+'\n',error=>{if(error)current.destroy();});
      });
    },
    async documents(input){
      const deadlineAt=Date.now()+Math.max(timeout,30000);let config;
      try{config=loadConfig();}catch{throw failure('WEBCHAT_CONFIG_UNAVAILABLE');}
      if(socket&&connectionIdentity!==identity(config)){const current=socket;current.destroy();disconnected(current);}
      await waitReady(deadlineAt);validateSource();
      return new Promise((resolve,reject)=>{
        const id='webchat-documents-'+(++sequence),current=socket;
        const timer=setTimeout(()=>{pending.delete(id);reject(failure('DOCUMENT_UNAVAILABLE'));current?.destroy();},remaining(deadlineAt));
        pending.set(id,{kind:'documents',resolve,reject,timer});
        current.write(JSON.stringify({id,method:'documents',params:{input}})+'\n',error=>{if(error)current.destroy();});
      });
    },
    async messageRequest(action,requestId){
      if(!['query','retry'].includes(action)||typeof requestId!=='string')throw failure('DOCUMENT_INVALID_QUERY');const deadlineAt=Date.now()+timeout;await waitReady(deadlineAt);validateSource();return new Promise((resolve,reject)=>{const id='webchat-message-request-'+(++sequence),current=socket,timer=setTimeout(()=>{pending.delete(id);reject(failure('WEBCHAT_SUBMIT_UNCONFIRMED'));current?.destroy();},remaining(deadlineAt));pending.set(id,{kind:'message_request',resolve,reject,timer});current.write(JSON.stringify({id,method:'message_request',params:{action,request_id:requestId}})+'\n',error=>{if(error)current.destroy();});});
    },
    async branchActivity({scope,open,watch,detail,limit}){
      validateSource();
      const current=socket;
      if(!ready||!current||pending.size>=64)throw failure(BRANCH_UNAVAILABLE);
      const data=await new Promise((resolve,reject)=>{
        const id='webchat-branch-'+(++sequence);
        const timer=setTimeout(()=>{pending.delete(id);reject(failure(BRANCH_UNAVAILABLE));},Math.min(timeout,2000));
        pending.set(id,{kind:'branch_activity',detail:detail!==undefined,resolve,reject,timer});
        current.write(JSON.stringify({id,method:'branch_activity',params:{scope,open,watch,...(detail!==undefined?{detail,limit}:{})}})+'\n',error=>{
          if(error){clearTimeout(timer);pending.delete(id);reject(failure(BRANCH_UNAVAILABLE));}
        });
      });
      validateSource();
      if(socket!==current||!ready)throw failure(BRANCH_UNAVAILABLE);
      return data;
    },
    async cancel(requestId,{executionId,runtimeEpoch,subject}={}){
      const deadlineAt=Date.now()+timeout;
      validateSource();await waitReady(deadlineAt);validateSource();
      if(remaining(deadlineAt)<=0)throw Object.assign(new Error('停止结果尚未确认，请等待实时状态。'),{code:'WEBCHAT_CANCEL_UNCONFIRMED',status:503});
      return new Promise((resolve,reject)=>{
        const id='webchat-cancel-'+(++sequence),current=socket;
        // An abort receipt timeout is unknown, not cancelled. Never tear down the
        // shared connection (or cancel other tabs) to implement a targeted stop.
        const timer=setTimeout(()=>{pending.delete(id);reject(Object.assign(new Error('停止结果尚未确认，请等待实时状态。'),{code:'WEBCHAT_CANCEL_UNCONFIRMED',status:503}));},remaining(deadlineAt));
        pending.set(id,{kind:'cancel',requestId,resolve,reject,timer});
        current.write(JSON.stringify({id,method:'cancel',params:{request_id:requestId,...(executionId?{execution_id:executionId}:{}),...(runtimeEpoch?{runtime_epoch:runtimeEpoch}:{}),...(subject?{subject}:{})}})+'\n',error=>{if(error){pending.delete(id);clearTimeout(timer);reject(failure('WEBCHAT_CANCEL_UNCONFIRMED'));}});
      });
    },
    async close(){
      acp?.close();listeners.clear();stopped=true;state='unavailable';clearTimeout(retry);clearTimeout(handshakeTimer);rejectWaiting();
      for(const item of pending.values()){clearTimeout(item.timer);item.reject(failure('WEBCHAT_CLOSED'));}pending.clear();
      const current=socket;socket=undefined;ready=false;lines?.close();current?.destroy();
    },
  };
}
