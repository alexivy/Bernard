import {cleanStreamFrame} from '../frontend/stream.mjs';
import {createServer} from 'node:http';
import {createHash,randomBytes,timingSafeEqual} from 'node:crypto';
import {readFile,realpath,stat} from 'node:fs/promises';
import {resolve,sep,extname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {validInstanceToken} from '../../lib/instance-token.mjs';
import {ARTIFACT_ID,readingReference,sameReadingReference} from '../../../core/agent/runtime/artifact-reader.mjs';
import {artifactDownload,htmlBytes,htmlManifest} from '../../../core/agent/runtime/artifact-html.mjs';

const LOCAL_PREVIEW_PATH='/api/artifact-preview';
const LOCAL_PREVIEW_CSP="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts";
const localHtmlEntry=artifact=>artifact?.format==='html'&&artifact.package.files.length===1?artifact.package.files[0]:null;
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
export function createWebchatServer({catalog,sender,token,instanceId,assets=DEFAULT_ASSETS,demo=false,preview,localHtmlPreview=false}={}){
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
    return {name:`bernard_webchat_${port}`,origin:`http://${host}`};
  }
  const sessionActive=id=>(sessions.get(id)??0)>Date.now();
  function authenticated(req,name){
    const value=String(req.headers.cookie||'').split(';').map(part=>part.trim()).find(part=>part.startsWith(name+'='))?.slice(name.length+1);
    const expiry=value&&sessions.get(value);
    if(!expiry||expiry<Date.now()){if(value)sessions.delete(value);throw failure('WEBCHAT_UNAUTHORIZED','请使用此实例的 Webchat 访问码连接。',401);}
    return value;
  }
  const server=createServer(async(req,res)=>{
    res.setHeader('cache-control','no-store');res.setHeader('x-content-type-options','nosniff');
    res.setHeader('referrer-policy','no-referrer');res.setHeader('cross-origin-resource-policy','same-origin');
    const previewSource=preview?.source;
    const appPolicy="default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
    res.setHeader('content-security-policy',appPolicy);
    try{
      if(closing)throw failure('WEBCHAT_CLOSED','聊天服务正在停止。',503);
      const {name,origin}=local(req);
      const localPreviewEnabled=localHtmlPreview&&server.address()?.address==='127.0.0.1';
      const frameSources=[localPreviewEnabled&&origin+LOCAL_PREVIEW_PATH,previewSource].filter(Boolean).join(' ');
      if(frameSources)res.setHeader('content-security-policy',appPolicy+(previewSource?` ${previewSource}`:'')+`; frame-src ${frameSources}`);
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
          closeSession(session);sessions.delete(session);preview?.revoke(session);res.setHeader('set-cookie',`${name}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);json(res,200,{authenticated:false});return;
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
        if(url.pathname==='/api/branch-activity'&&req.method==='GET'){
          const panel=url.searchParams.getAll('panel'),open=panel[0]==='open',watch=url.searchParams.getAll('watch');
          if([...url.searchParams.keys()].some(key=>key!=='panel'&&key!=='watch')||panel.length>1||panel.length===1&&!open||!open&&watch.length||watch.length>24||
            watch.some(key=>!/^[0-9a-f-]{36}\.[1-9][0-9]{0,15}\.[A-Za-z0-9_-]{22}$/.test(key)))throw failure('WEBCHAT_INVALID_QUERY','活动查询参数无效。');
          const unavailable=()=>failure('WEBCHAT_BRANCH_ACTIVITY_UNAVAILABLE','暂时无法确认任务活动。',503);
          if(!sender.branchActivity)throw unavailable();
          let snapshot;
          try{
            catalog.assertSource?.();sender.validateSource?.();
            snapshot=await sender.branchActivity({scope:createHash('sha256').update(session).digest('hex'),open,watch});
            catalog.assertSource?.();sender.validateSource?.();
          }catch{throw unavailable();}
          authenticated(req,name);json(res,200,snapshot);return;
        }
        if(url.pathname==='/api/messages'&&req.method==='GET'){
          const known=new Set(['after','before','limit']);
          if([...url.searchParams.keys()].some(key=>!known.has(key))||[...known].some(key=>url.searchParams.getAll(key).length>1))throw failure('WEBCHAT_INVALID_QUERY','消息查询参数无效。');
          const raw=url.searchParams.get('limit');
          if(raw!==null&&!/^\d{1,2}$/.test(raw))throw failure('WEBCHAT_INVALID_QUERY','消息条数无效。');
          const page=catalog.listMessages({after:url.searchParams.get('after'),before:url.searchParams.get('before'),limit:raw===null?50:Number(raw)});
          json(res,200,{messages:page.messages,statuses:catalog.listRecentStatuses?.()||[],cursor:page.after,beforeCursor:page.before,hasMore:page.hasMore,connection:sender.status()});return;
        }
        if(url.pathname===LOCAL_PREVIEW_PATH){
          // This endpoint serves a document only to Webchat's explicit iframe navigation, not to a tab or fetch.
          if(!localPreviewEnabled||req.method!=='GET'||req.headers['sec-fetch-dest']!=='iframe'||
            req.headers['sec-fetch-mode']!=='navigate'||req.headers['sec-fetch-site']!=='same-origin')
            throw failure('WEBCHAT_PREVIEW_DISABLED','请在 Webchat 阅读区打开本机预览。',403);
          const id=url.searchParams.get('id'),raw=url.searchParams.get('revision'),revision=Number(raw);
          if(!ARTIFACT_ID.test(id||'')||!raw||!/^[1-9]\d{0,15}$/.test(raw)||!Number.isSafeInteger(revision)||
            url.searchParams.size!==2)throw failure('WEBCHAT_INVALID_QUERY','产物编号或版本无效。');
          const artifact=catalog.getArtifact?.(id,revision);
          if(artifact?.id!==id||artifact.revision!==revision)throw failure('WEBCHAT_ARTIFACT_NOT_FOUND','产物尚未公开或版本不存在。',404);
          const entry=localHtmlEntry(artifact);
          if(!entry)throw failure('WEBCHAT_PREVIEW_DISABLED','本机预览只支持自包含的单页 HTML。',403);
          const bytes=htmlBytes(entry);
          res.writeHead(200,{'content-type':'text/html; charset=utf-8','content-length':bytes.length,
            'content-security-policy':LOCAL_PREVIEW_CSP,'x-frame-options':'SAMEORIGIN'});
          res.end(bytes);return;
        }
        if(url.pathname==='/api/artifacts'&&req.method==='GET'){
          const known=new Set(['limit','q','cursor']);
          if([...url.searchParams.keys()].some(key=>!known.has(key))||[...known].some(key=>url.searchParams.getAll(key).length>1))throw failure('WEBCHAT_INVALID_QUERY','产物查询参数无效。');
          const raw=url.searchParams.get('limit'),q=url.searchParams.get('q')||'';
          if(raw!==null&&(!/^\d{1,2}$/.test(raw)||Number(raw)<1||Number(raw)>50)||q.length>200)throw failure('WEBCHAT_INVALID_QUERY','产物查询最多50条，检索词最多200字符。');
          if(!catalog.listArtifacts)throw failure('WEBCHAT_ARTIFACT_UNAVAILABLE','产物读取不可用。',503);
          json(res,200,catalog.listArtifacts({limit:raw===null?30:Number(raw),q,cursor:url.searchParams.get('cursor')}));return;
        }
        const artifactPath=/^\/api\/artifacts\/([^/]+)(?:\/(download|preview)(?:\/([0-9a-f]{40}))?)?$/.exec(url.pathname);
        if(artifactPath){
          const [,id,action,grant]=artifactPath,raw=url.searchParams.get('revision'),revision=raw===null?undefined:Number(raw);
          if(!ARTIFACT_ID.test(id)||[...url.searchParams.keys()].some(key=>key!=='revision')||url.searchParams.getAll('revision').length>1||
            raw!==null&&(!/^[1-9]\d{0,15}$/.test(raw)||!Number.isSafeInteger(revision))||action==='preview'&&revision===undefined)throw failure('WEBCHAT_INVALID_QUERY','产物编号或版本无效。');
          if(action==='preview'&&grant&&req.method==='GET'){
            catalog.assertSource?.();
            const status=preview?.status({session,id:grant,artifactId:id,revision});
            if(!status)throw failure('WEBCHAT_PREVIEW_EXPIRED','预览未授权或已过期。',404);
            json(res,200,status);return;
          }
          if(grant||req.method!==(action==='preview'?'POST':'GET'))throw failure('WEBCHAT_NOT_FOUND','接口不存在或不支持该操作。',404);
          if(!catalog.getArtifact)throw failure('WEBCHAT_ARTIFACT_UNAVAILABLE','产物读取不可用。',503);
          const artifact=catalog.getArtifact(id,revision);
          if(!artifact)throw failure('WEBCHAT_ARTIFACT_NOT_FOUND','产物尚未公开或版本不存在。',404);
          if(action==='preview'){
            if(artifact.format!=='html'||!previewSource)throw failure('WEBCHAT_PREVIEW_DISABLED','此产物未开放交互预览。',403);
            const value=await body(req);
            if(!value||Object.keys(value).sort().join(',')!=='acknowledgePublic,mode'||value.acknowledgePublic!==true||!['embed','page'].includes(value.mode))
              throw failure('WEBCHAT_PREVIEW_CONSENT_REQUIRED','必须确认此版本可联网运行且不含私有数据。',403);
            if(!sessionActive(session))throw failure('WEBCHAT_UNAUTHORIZED','请重新登录 Webchat。',401);
            const launch=preview.issue({artifactId:id,revision,webOrigin:origin,session,sessionActive:()=>sessionActive(session),mode:value.mode});
            if(!launch)throw failure('WEBCHAT_PREVIEW_UNAVAILABLE','预览暂时不可用，请稍后重试。',503);
            json(res,200,launch);return;
          }
          if(action==='download'){
            const {name,type,bytes}=artifactDownload(artifact);
            res.writeHead(200,{'content-type':type,'content-disposition':`attachment; filename="${name}"`});res.end(bytes);
          }else if(artifact.format==='html'){
            const {package:pkg,...metadata}=artifact;
            json(res,200,{artifact:{...metadata,...htmlManifest(pkg),preview:previewSource?'available':'disabled',
              localPreview:localPreviewEnabled&&!!localHtmlEntry(artifact)}});
          }else json(res,200,{artifact});
          return;
        }
        const cancelPath=/^\/api\/requests\/([^/]+)\/cancel$/.exec(url.pathname);
        if(cancelPath&&req.method==='POST'){
          const id=cancelPath[1],value=await body(req);
          if(url.search||!UUID.test(id)||!value||Array.isArray(value)||typeof value!=='object'||Object.keys(value).some(key=>!['executionId','runtimeEpoch'].includes(key))||value.executionId!==undefined&&(typeof value.executionId!=='string'||!UUID.test(value.executionId))||value.runtimeEpoch!==undefined&&(typeof value.runtimeEpoch!=='string'||!value.runtimeEpoch||value.runtimeEpoch.length>64))throw failure('WEBCHAT_INVALID_CANCEL','停止请求编号或执行版本无效。');
          catalog.assertSource?.();sender.validateSource?.();
          if(!sender.cancel)throw failure('WEBCHAT_CANCEL_UNAVAILABLE','当前服务不支持定向停止。',503);
          const receipt=await sender.cancel(id,value);
          if(receipt.request_id!==id||!['cancelled','cancelling','failed'].includes(receipt.status))throw failure('WEBCHAT_CANCEL_UNCONFIRMED','停止结果尚未确认，请等待实时状态。',503);
          json(res,receipt.status==='cancelling'?202:200,{requestId:id,status:receipt.status,...(receipt.execution_id?{executionId:receipt.execution_id}:{}),runtimeEpoch:receipt.runtime_epoch});return;
        }
        if(url.pathname==='/api/messages'&&req.method==='POST'){
          const value=await body(req);
          if(!value||Array.isArray(value)||Object.keys(value).some(key=>!['id','text','readingContext'].includes(key))||typeof value.id!=='string'||!UUID.test(value.id)||typeof value.text!=='string'||!value.text.trim()||value.text.length>MAX_TEXT)throw failure('WEBCHAT_INVALID_MESSAGE','消息须包含请求编号及 1 到 20000 字符正文。');
          let reference;
          try{reference=readingReference(value.readingContext);}catch{throw failure('WEBCHAT_INVALID_MESSAGE','阅读引用只接受有效的artifactId和revision。');}
          const text=value.text.trim();
          // Duplicates compare the normalized original payload before resolving live state.
          const existing=catalog.getUserMessage?.(value.id);
          if(existing){
            if(existing.text!==text||!sameReadingReference(existing.readingContext,reference))throw failure('WEBCHAT_REQUEST_CONFLICT','此请求编号已用于不同正文或阅读版本，请勿更改后重试。',409);
            json(res,200,{message:existing});return;
          }
          if(reference&&!catalog.resolveReadingContext)throw failure('WEBCHAT_ARTIFACT_UNAVAILABLE','阅读引用校验不可用。',503);
          const readingContext=reference?catalog.resolveReadingContext(reference):undefined;
          const ack=await sender.submit(value.id,text,reference);
          if(ack.request_id!==value.id)throw failure('WEBCHAT_RECEIPT_MISMATCH','消息受理结果尚未确认，将使用原编号恢复。',503);
          const message=catalog.getUserMessage?.(value.id)||{id:value.id,role:'user',text,createdAt:new Date().toISOString(),requestId:value.id,status:'accepted',...(readingContext?{readingContext}:{})};
          json(res,200,{message});return;
        }
        throw failure('WEBCHAT_NOT_FOUND','接口不存在或不支持该操作。',404);
      }
      if(req.method!=='GET')throw failure('WEBCHAT_METHOD_DENIED','不支持该操作。',405);
      const artifactPage=/^\/artifacts\/([^/]+)$/.exec(url.pathname);
      const pathname=url.pathname==='/'||artifactPage&&ARTIFACT_ID.test(artifactPage[1])?'index.html':url.pathname.slice(1);
      if(pathname!=='index.html'&&!/^assets\/[A-Za-z0-9_.-]+\.(?:js|css|woff2?)$/.test(pathname))throw failure('WEBCHAT_NOT_FOUND','页面不存在。',404);
      let filename;
      try{
        const root=await realpath(assets);filename=await realpath(resolve(root,pathname));
        if(!filename.startsWith(root+sep)||!(await stat(filename)).isFile())throw Error();
      }catch{throw failure('WEBCHAT_ASSETS_MISSING','Webchat 页面尚未构建，请执行源码根 install.sh。',503);}
      const types={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.woff':'font/woff','.woff2':'font/woff2'};
      // A cross-site form navigation must send the Webchat Origin. Never send its URL or query.
      if(pathname==='index.html'&&previewSource)res.setHeader('referrer-policy','origin');
      res.writeHead(200,{'content-type':types[extname(filename)]});res.end(await readFile(filename));
    }catch(error){
      const status=Number.isInteger(error.status)&&error.status>=400&&error.status<=599?error.status:500;
      const code=/^WEBCHAT_[A-Z_]+$/.test(error.code||'')?error.code:'WEBCHAT_UNAVAILABLE';
      const message=code==='WEBCHAT_UNAVAILABLE'?'暂时无法连接 Bernard，请稍后重试。':error.message;
      if(!res.headersSent)json(res,status,{error:message,code});else res.end();
    }
  });
  server.requestTimeout=15000;server.headersTimeout=10000;server.maxHeadersCount=32;
  return {server,token,async close(){if(closing)return;closing=true;for(const id of streams.keys())closeSession(id);await sender.close?.();server.closeAllConnections();await new Promise(resolve=>server.close(()=>resolve()));sessions.clear();await preview?.close();catalog.close?.();}};
}
