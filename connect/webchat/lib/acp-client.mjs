import {createConnection} from 'node:net';
import {acpLine,readAcpLines,ACP_WIRE_LIMIT} from '../../../core/agent/runtime/acp-wire.mjs';

const unavailable=()=>Object.assign(new Error('ACP 接入不可用，请用原请求编号恢复。'),{code:'WEBCHAT_SUBMIT_UNCONFIRMED',status:503});
const identity=c=>JSON.stringify([c.root,c.broker_socket,c.project,c.channel,c.ingress_token]);

/** Authenticate the private Unix transport first. Only JSON-RPC is passed to clients. Never reconnect or resubmit on its behalf. */
export function openAcpTransport({loadConfig,subject,validateSubject,connect=createConnection,timeout=10000,onReady,onFrame,onClose}){
  const config=loadConfig(),bound=identity(config);
  if(typeof subject!=='string'||!/^[0-9a-f]{64}$/.test(subject)||typeof validateSubject!=='function')throw unavailable();
  validateSubject();
  const socket=connect(config.broker_socket);let ready=false,closed=false;
  const timer=setTimeout(()=>socket.destroy(),timeout);timer.unref?.();
  function check(){validateSubject();if(identity(loadConfig())!==bound)throw unavailable();}
  function send(frame,notAfter=Infinity){
    try{check();if(!ready||socket.destroyed||socket.writableLength>ACP_WIRE_LIMIT||Date.now()>=notAfter)throw unavailable();
      const line=acpLine(frame);if(Buffer.byteLength(line)>ACP_WIRE_LIMIT)throw unavailable();socket.write(line);
    }catch{socket.destroy();throw unavailable();}
  }
  socket.once('connect',()=>{try{check();socket.write(acpLine({op:'conversation',version:1,project:config.project,channel:config.channel,token:config.ingress_token,protocol:'acp.v1',subject}));}catch{socket.destroy();}});
  socket.on('error',()=>socket.destroy());
  const stop=readAcpLines(socket,line=>{
    try{
      check();const f=JSON.parse(line);
      if(!ready){if(f?.kind!=='ready'||f.version!==1||f.protocol!=='acp.v1')throw unavailable();ready=true;clearTimeout(timer);onReady(send,config.root);return;}
      if(f?.jsonrpc!=='2.0'||Array.isArray(f))throw unavailable();onFrame(f,send);
    }catch{socket.destroy();}
  },()=>socket.destroy());
  socket.once('close',()=>{stop();clearTimeout(timer);if(!closed){closed=true;onClose?.();}});
  return ()=>socket.destroy();
}

function publicActivity(p){
  const common={runtime_epoch:p.epoch,seq:p.seq,event:p.event};
  if(p.event==='catalog.changed')return common;
  if(p.event==='stream.snapshot'&&p.state==='idle')return {...common,current:null};
  if(!['stream.snapshot','run.state','reply.commit','reply.invalidate'].includes(p.event))throw unavailable();
  const value={request_id:p.ref,execution_id:p.ref,message_id:'assistant:'+p.ref,input_version:p.version,body_version:0,created_at:p.at,state:p.state,activity_visible:true};
  return p.event==='stream.snapshot'?{...common,current:value}:{...common,...value};
}

// ACP prompt is long-lived; only the negotiated admission notification resolves the existing HTTP receipt.
// Standard message chunks are not copied to a second chat history. Webchat renders committed catalog rows.
export function createWebchatAcp({loadConfig,subject,validateSubject,connect,timeout=10000,onActivity}){
  const common={loadConfig,subject,validateSubject,connect,timeout},connections=new Set();
  let stopped=false,retry,backoff=250;
  function session({request,onAdmitted,onError,onEnd}){
    const deadlineAt=Date.now()+timeout;
    let id,stage='initialize',admitted=false,deadline,close=()=>{};
    const end=()=>{clearTimeout(deadline);connections.delete(close);if(!admitted)onError?.(unavailable());onEnd?.();};
    try{
      close=openAcpTransport({...common,onClose:end,onReady(send,root){
        send({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:1,clientCapabilities:{_meta:{[request?'bernard/admitted':'bernard/activity']:true}}}});
      },onFrame(f,send){
        if(stage==='initialize'&&f.id===1){
          const cap=request?'bernard/admitted':'bernard/activity';
          if(f.result?.protocolVersion!==1||f.result.agentCapabilities?._meta?.[cap]!==true)throw unavailable();
          stage='new';send({jsonrpc:'2.0',id:2,method:'session/new',params:{cwd:loadConfig().root,mcpServers:[],...(!request?{_meta:{'bernard/background':true,'bernard/sourceActivity':true}}:{})}});return;
        }
        if(stage==='new'&&f.id===2){
          if(typeof f.result?.sessionId!=='string'||!f.result.sessionId||f.result.sessionId.length>256)throw unavailable();
          id=f.result.sessionId;stage='active';
          if(!request){clearTimeout(deadline);backoff=250;return;}
          const {requestId,text,readingContext}=request;
          send({jsonrpc:'2.0',id:3,method:'session/prompt',params:{sessionId:id,prompt:[{type:'text',text}],_meta:{'bernard/requestId':requestId,...(readingContext?{'bernard/readingContext':readingContext}:{})}}},deadlineAt);return;
        }
        if(stage!=='active')throw unavailable();
        if(f.id===3&&request){
          if(!admitted&&f.error?.code===-32009)onError?.(Object.assign(new Error('此请求编号已用于不同正文或阅读版本。'),{code:'WEBCHAT_REQUEST_CONFLICT',status:409}));
          if(!admitted&&f.error?.code===-32602)onError?.(Object.assign(new Error('消息或阅读引用无效。'),{code:'WEBCHAT_INVALID_READING_CONTEXT',status:400}));
          close();return;
        }
        if(f.params?.sessionId!==id)throw unavailable();
        if(f.method==='_bernard/admitted'&&request){
          if(admitted||f.params.requestId!==request.requestId)throw unavailable();
          clearTimeout(deadline);admitted=true;onAdmitted({request_id:request.requestId});return;
        }
        if(f.method==='_bernard/activity'&&!request){onActivity(publicActivity(f.params));return;}
        if(f.method==='session/update'&&f.params.update?.sessionUpdate==='agent_message_chunk'&&f.params.update.content?.type==='text')return;
        throw unavailable();
      }});
      connections.add(close);deadline=setTimeout(close,timeout);deadline.unref?.();
    }catch{end();}
  }
  function watch(){if(!stopped)session({onEnd(){if(stopped)return;onActivity({event:'stream.unavailable'});retry=setTimeout(watch,backoff);retry.unref?.();backoff=Math.min(backoff*2,5000);}});}
  watch();
  return {
    submit(requestId,text,readingContext,bound){
      if(stopped||bound!==subject||connections.size>=33)return Promise.reject(unavailable());
      return new Promise((resolve,reject)=>session({request:{requestId,text,readingContext},onAdmitted:resolve,onError:reject}));
    },
    close(){stopped=true;clearTimeout(retry);for(const close of connections)close();},
  };
}
