import {reduceStream,emptyStream,cleanStreamFrame} from '../frontend/stream.mjs';
import {createConnection} from 'node:net';
import {createInterface} from 'node:readline';

const failure=code=>Object.assign(new Error('Bernard 暂时无法受理消息；将使用原请求编号恢复。'),{code,status:503});

/** One local connection per service. Browser connections never own a main turn. */
export function createBrokerClient({loadConfig,connect=createConnection,timeout=10000,retryMs=250,maxRetryMs=5000}={}){
  let socket,lines,retry,handshakeTimer,ready=false,stopped=false,attempt=0,sequence=0;
  let state='reconnecting',connectionIdentity;
  const identity=config=>JSON.stringify([config.broker_socket,config.project,config.channel,config.ingress_token]);
  const pending=new Map(),waiting=new Set(),listeners=new Set();
  let snapshot={event:'stream.unavailable'},projection=emptyStream();
  const emitStream=frame=>{for(const listener of listeners)try{listener(frame);}catch{}};
  // The reducer retains only the current public projection, never raw Pi events.

  function rejectWaiting(){for(const waiter of waiting)waiter.reject(failure('WEBCHAT_BROKER_UNAVAILABLE'));waiting.clear();}
  function disconnected(current){
    if(socket!==current)return;
    ready=false;socket=undefined;lines?.close();lines=undefined;clearTimeout(handshakeTimer);
    snapshot={event:'stream.unavailable'};projection=emptyStream();emitStream(snapshot);
    for(const item of pending.values()){clearTimeout(item.timer);item.reject(failure('WEBCHAT_SUBMIT_UNCONFIRMED'));}
    pending.clear();rejectWaiting();
    if(!stopped){state='reconnecting';retry=setTimeout(open,Math.min(maxRetryMs,retryMs*2**Math.min(attempt++,6)));retry.unref?.();}
  }
  function validateSource(){
    try{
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
      channel:config.channel,token:config.ingress_token,stream:'main.v1'})+'\n'));
    lines=createInterface({input:current});
    lines.on('error',()=>current.destroy());
    lines.on('line',line=>{
      if(socket!==current)return;
      if(Buffer.byteLength(line)>1024*1024){current.destroy();return;}
      let frame;try{frame=JSON.parse(line);}catch{current.destroy();return;}
      if(!frame||typeof frame!=='object'||Array.isArray(frame)){current.destroy();return;}
      if(!ready){
        if(frame.kind!=='ready'||frame.version!==1){state='unavailable';current.destroy();return;}
        ready=true;state='connected';attempt=0;clearTimeout(handshakeTimer);
        for(const waiter of waiting)waiter.resolve();waiting.clear();return;
      }
      if(frame.kind==='main.stream'){
        try{validateSource();}catch{return;}
        const safe=cleanStreamFrame(frame.data);if(!safe){current.destroy();return;}
        projection=reduceStream(projection,safe);
        if(!projection.epoch){current.destroy();return;}
        snapshot={event:'stream.snapshot',runtime_epoch:projection.epoch,seq:projection.seq,current:projection.current};emitStream(safe);return;
      }
      if(frame.kind==='response'){
        const request=pending.get(frame.id);if(!request)return;
        pending.delete(frame.id);clearTimeout(request.timer);
        if(frame.ok&&frame.data?.request_id===request.requestId)request.resolve(frame.data);
        else request.reject(Object.assign(failure('WEBCHAT_SUBMIT_REJECTED'),{status:frame.error==='invalid_main_request_id'?400:503}));
      }
      // This minimal client has no extension dialogs. Never approve them on a
      // user's behalf; native task questions still arrive as normal main text.
      if(frame.kind==='event'&&frame.event==='interaction.requested'&&['select','confirm','input','editor'].includes(frame.interaction)){
        current.write(JSON.stringify({id:'cancel-ui-'+(++sequence),method:'respond',params:{interaction_id:frame.interaction_id,cancelled:true}})+'\n');
      }
    });
  }
  function waitReady(){
    if(stopped)return Promise.reject(failure('WEBCHAT_CLOSED'));
    if(ready)return Promise.resolve();
    open();
    return new Promise((resolve,reject)=>{
      const waiter={resolve:()=>{clearTimeout(timer);resolve();},reject:error=>{clearTimeout(timer);reject(error);}};
      const timer=setTimeout(()=>{waiting.delete(waiter);reject(failure('WEBCHAT_BROKER_UNAVAILABLE'));},timeout);
      waiting.add(waiter);
    });
  }
  open();
  return {
    validateSource,
    subscribe(listener){validateSource();listeners.add(listener);try{listener(snapshot);}catch(error){listeners.delete(listener);throw error;}return ()=>listeners.delete(listener);},
    status:()=>({status:state,connected:ready}),
    async submit(requestId,text){
      let config;
      try{config=loadConfig();}catch{throw failure('WEBCHAT_CONFIG_UNAVAILABLE');}
      if(socket&&connectionIdentity!==identity(config)){const current=socket;current.destroy();disconnected(current);}
      await waitReady();
      return new Promise((resolve,reject)=>{
        const id='webchat-'+(++sequence),current=socket;
        const timer=setTimeout(()=>{pending.delete(id);reject(failure('WEBCHAT_SUBMIT_UNCONFIRMED'));current?.destroy();},timeout);
        pending.set(id,{requestId,resolve,reject,timer});
        current.write(JSON.stringify({id,method:'submit',params:{request_id:requestId,text}})+'\n',error=>{if(error)current.destroy();});
      });
    },
    async close(){
      listeners.clear();stopped=true;state='unavailable';clearTimeout(retry);clearTimeout(handshakeTimer);rejectWaiting();
      for(const item of pending.values()){clearTimeout(item.timer);item.reject(failure('WEBCHAT_CLOSED'));}pending.clear();
      const current=socket;socket=undefined;ready=false;lines?.close();current?.destroy();
    },
  };
}
