import {cleanStreamFrame} from '../frontend/stream.mjs';
import {createServer} from 'node:http';
import {randomBytes,timingSafeEqual} from 'node:crypto';
import {readFile,realpath,stat} from 'node:fs/promises';
import {resolve,sep,extname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {validInstanceToken} from '../../lib/instance-token.mjs';

const DEFAULT_ASSETS=fileURLToPath(new URL('../../../.build/webchat/',import.meta.url));
const MAX_RESPONSE=1280*1024,MAX_BODY=96*1024,MAX_TEXT=20000;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const failure=(code,message,status=400)=>Object.assign(new Error(message),{code,status});
const equal=(a,b)=>{const left=Buffer.from(a),right=Buffer.from(b);return left.length===right.length&&timingSafeEqual(left,right);};
function json(res,status,value){
  const body=JSON.stringify(value);
  if(Buffer.byteLength(body)>MAX_RESPONSE)throw failure('WEBCHAT_RESPONSE_LIMIT','消息页超过读取上限，请减少每页条数。',413);
  res.writeHead(status,{'content-type':'application/json; charset=utf-8'});res.end(body);
}
async function body(req){
  if(!/^application\/json(?:\s*;|$)/i.test(String(req.headers['content-type']||'')))throw failure('WEBCHAT_CONTENT_TYPE','请使用 JSON 提交消息。',415);
  let bytes=0;const chunks=[];
  await new Promise((resolve,reject)=>{
    req.on('data',chunk=>{bytes+=chunk.length;if(bytes>MAX_BODY){chunks.length=0;reject(failure('WEBCHAT_BODY_LIMIT','消息过长。',413));}else chunks.push(chunk);});
    req.once('end',resolve);req.once('error',reject);req.once('aborted',()=>reject(failure('WEBCHAT_REQUEST_ABORTED','提交连接已中断。',400)));
  });
  try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw failure('WEBCHAT_INVALID_JSON','消息格式无效。');}
}

/** Independent local UI. Only its injected sender can submit; the catalog is read-only. */
export function createWebchatServer({catalog,sender,token,instanceId,assets=DEFAULT_ASSETS,demo=false}={}){
  if(token===undefined&&demo)token=randomBytes(32).toString('hex');
  if(!catalog||!sender||typeof instanceId!=='string'||!instanceId||!validInstanceToken(token))throw Error('WEBCHAT_INVALID_OPTIONS');
  const sessions=new Map(),streams=new Map();let closing=false;
  const closeSession=id=>{for(const connection of streams.get(id)||[])connection.end();streams.delete(id);};
  function local(req){
    const port=server.address()?.port,host=String(req.headers.host||'').toLowerCase();
    if(![`127.0.0.1:${port}`,`localhost:${port}`,`[::1]:${port}`].includes(host))throw failure('WEBCHAT_HOST_DENIED','只接受本机 Webchat 地址。',403);
    const origin=req.headers.origin;
    if(origin&&origin!==`http://${host}`)throw failure('WEBCHAT_ORIGIN_DENIED','请求来源不匹配。',403);
    if(req.method!=='GET'&&(!origin||origin!==`http://${host}`))throw failure('WEBCHAT_ORIGIN_DENIED','提交消息须来自当前 Webchat 页面。',403);
    return `bernard_webchat_${port}`;
  }
  function authenticated(req,name){
    const value=String(req.headers.cookie||'').split(';').map(part=>part.trim()).find(part=>part.startsWith(name+'='))?.slice(name.length+1);
    const expiry=value&&sessions.get(value);
    if(!expiry||expiry<Date.now()){if(value)sessions.delete(value);throw failure('WEBCHAT_UNAUTHORIZED','请使用此实例的 Webchat 访问码连接。',401);}
    return value;
  }
  const server=createServer(async(req,res)=>{
    res.setHeader('cache-control','no-store');res.setHeader('x-content-type-options','nosniff');
    res.setHeader('referrer-policy','no-referrer');res.setHeader('cross-origin-resource-policy','same-origin');
    res.setHeader('content-security-policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    try{
      if(closing)throw failure('WEBCHAT_CLOSED','聊天服务正在停止。',503);
      const name=local(req);
      if((req.url||'').length>4096)throw failure('WEBCHAT_REQUEST_LIMIT','请求地址过长。',414);
      const url=new URL(req.url,'http://127.0.0.1');
      if(url.pathname==='/api/login'&&req.method==='POST'){
        const value=await body(req);
        if(typeof value?.token!=='string'||!equal(value.token,token))throw failure('WEBCHAT_UNAUTHORIZED','访问码不正确。',401);
        for(const [key,expiry] of sessions)if(expiry<Date.now())sessions.delete(key);
        if(sessions.size>=100)throw failure('WEBCHAT_SESSION_LIMIT','连接过多，请稍后重试。',429);
        const session=randomBytes(32).toString('hex');sessions.set(session,Date.now()+24*60*60*1000);
        res.setHeader('set-cookie',`${name}=${session}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400`);
        json(res,200,{authenticated:true,instanceId,demo});return;
      }
      if(url.pathname.startsWith('/api/')){
        const session=authenticated(req,name);
        if(url.pathname==='/api/logout'&&req.method==='POST'){
          closeSession(session);sessions.delete(session);res.setHeader('set-cookie',`${name}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);json(res,200,{authenticated:false});return;
        }
        if(url.pathname==='/api/events'&&req.method==='GET'){
          if(url.search||!sender.subscribe)throw failure('WEBCHAT_STREAM_UNAVAILABLE','实时状态不可用，继续读取正式消息。',503);
          const assertSource=()=>{catalog.assertSource?.();sender.validateSource?.();};
          assertSource();
          const connections=streams.get(session)||new Set();
          if(connections.size>=8)throw failure('WEBCHAT_SESSION_LIMIT','实时连接过多。',429);
          streams.set(session,connections);connections.add(res);
          res.writeHead(200,{'content-type':'text/event-stream; charset=utf-8','x-accel-buffering':'no'});
          let timer,unsubscribe=()=>{};
          res.once('close',()=>{clearInterval(timer);unsubscribe();connections.delete(res);if(!connections.size)streams.delete(session);});
          const send=raw=>{if(res.destroyed||res.writableEnded)return;try{assertSource();}catch{res.end();return;}
            const event=cleanStreamFrame(raw);if(!event||res.destroyed||res.writableEnded)return;if(res.writableLength>256*1024){res.destroy();return;}
            res.write('event: main\ndata: '+JSON.stringify(event)+'\n\n');};
          unsubscribe=sender.subscribe(send);
          timer=setInterval(()=>{if(!sessions.has(session)||sessions.get(session)<Date.now()){sessions.delete(session);closeSession(session);return;}
            try{assertSource();}catch{res.end();return;}
            if(res.writableLength>256*1024){res.destroy();return;}res.write(': heartbeat\n\n');},15000);timer.unref?.();
          return;
        }
        if(url.pathname==='/api/session'&&req.method==='GET'){json(res,200,{authenticated:true,instanceId,demo});return;}
        if(url.pathname==='/api/health'&&req.method==='GET'){json(res,200,{name:'Bernard Webchat',instanceId,demo,connection:sender.status()});return;}
        if(url.pathname==='/api/messages'&&req.method==='GET'){
          const known=new Set(['after','before','limit']);
          if([...url.searchParams.keys()].some(key=>!known.has(key))||[...known].some(key=>url.searchParams.getAll(key).length>1))throw failure('WEBCHAT_INVALID_QUERY','消息查询参数无效。');
          const raw=url.searchParams.get('limit');
          if(raw!==null&&!/^\d{1,2}$/.test(raw))throw failure('WEBCHAT_INVALID_QUERY','消息条数无效。');
          const page=catalog.listMessages({after:url.searchParams.get('after'),before:url.searchParams.get('before'),limit:raw===null?50:Number(raw)});
          json(res,200,{messages:page.messages,statuses:catalog.listRecentStatuses?.()||[],cursor:page.after,beforeCursor:page.before,hasMore:page.hasMore,connection:sender.status()});return;
        }
        if(url.pathname==='/api/messages'&&req.method==='POST'){
          const value=await body(req);
          if(!value||Object.keys(value).some(key=>!['id','text'].includes(key))||!UUID.test(value.id)||typeof value.text!=='string'||!value.text.trim()||value.text.length>MAX_TEXT)throw failure('WEBCHAT_INVALID_MESSAGE','消息须包含请求编号及 1 到 20000 字符正文。');
          // Also validates that the read-only source has not been replaced.
          const existing=catalog.getUserMessage?.(value.id);
          if(existing){json(res,200,{message:existing});return;}
          const text=value.text.trim(),ack=await sender.submit(value.id,text);
          if(ack.request_id!==value.id)throw failure('WEBCHAT_RECEIPT_MISMATCH','消息受理结果尚未确认，将使用原编号恢复。',503);
          const message=catalog.getUserMessage?.(value.id)||{id:value.id,role:'user',text,createdAt:new Date().toISOString(),requestId:value.id,status:'accepted'};
          json(res,200,{message});return;
        }
        throw failure('WEBCHAT_NOT_FOUND','接口不存在或不支持该操作。',404);
      }
      if(req.method!=='GET')throw failure('WEBCHAT_METHOD_DENIED','不支持该操作。',405);
      const pathname=url.pathname==='/'?'index.html':url.pathname.slice(1);
      if(pathname!=='index.html'&&!/^assets\/[A-Za-z0-9_.-]+\.(?:js|css|woff2?)$/.test(pathname))throw failure('WEBCHAT_NOT_FOUND','页面不存在。',404);
      let filename;
      try{
        const root=await realpath(assets);filename=await realpath(resolve(root,pathname));
        if(!filename.startsWith(root+sep)||!(await stat(filename)).isFile())throw Error();
      }catch{throw failure('WEBCHAT_ASSETS_MISSING','Webchat 页面尚未构建，请执行源码根 install.sh。',503);}
      const types={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.woff':'font/woff','.woff2':'font/woff2'};
      res.writeHead(200,{'content-type':types[extname(filename)]});res.end(await readFile(filename));
    }catch(error){
      const status=Number.isInteger(error.status)&&error.status>=400&&error.status<=599?error.status:500;
      const code=/^WEBCHAT_[A-Z_]+$/.test(error.code||'')?error.code:'WEBCHAT_UNAVAILABLE';
      const message=code==='WEBCHAT_UNAVAILABLE'?'暂时无法连接 Bernard，请稍后重试。':error.message;
      if(!res.headersSent)json(res,status,{error:message,code});else res.end();
    }
  });
  server.requestTimeout=15000;server.headersTimeout=10000;server.maxHeadersCount=32;
  return {server,token,async close(){if(closing)return;closing=true;for(const id of streams.keys())closeSession(id);await sender.close?.();server.closeAllConnections();await new Promise(resolve=>server.close(()=>resolve()));catalog.close?.();sessions.clear();}};
}
