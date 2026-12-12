import {createServer} from 'node:http';
import {randomBytes, timingSafeEqual} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createCatalog} from './catalog.mjs';
import {createNativeReaders} from './native-readers.mjs';
import {createMemoryCatalog} from './memory-catalog.mjs';
import {createFlowCatalog} from './flow-catalog.mjs';
import {createMainHealthCatalog} from './main-health-catalog.mjs';
import {classifyObserverSource,createObserverEndpoint,validateObserverAdvertisedOrigin} from './endpoint.mjs';
import {validInstanceToken} from '../../lib/instance-token.mjs';
import {javascriptLiteral,normalizeInstanceName} from '../../lib/instance-name.mjs';

export const LIMITS = Object.freeze({tasks:20, items:30, records:20, previewChars:600, detailChars:16000, memoryDocuments:20, topics:20, bodyChars:16000, responseBytes:512*1024});
const assets = new Map([['/', ['index.html','text/html; charset=utf-8']], ['/app.js',['app.js','text/javascript; charset=utf-8']], ['/memory.js',['memory.js','text/javascript; charset=utf-8']], ['/flows.js',['flows.js','text/javascript; charset=utf-8']], ['/main-health.js',['main-health.js','text/javascript; charset=utf-8']], ['/timeline.js',['timeline.js','text/javascript; charset=utf-8']], ['/style.css',['style.css','text/css; charset=utf-8']], ['/theme.css',['theme.css','text/css; charset=utf-8']], ['/main-health.css',['main-health.css','text/css; charset=utf-8']], ['/theme.js',['theme.js','text/javascript; charset=utf-8']]]);
const publicDirectory = new URL('../public/', import.meta.url);
const attemptRefPrefix='native-attempt:';
const failure = (code, message, status=400) => Object.assign(new Error(message), {code,status});
const messages = {
  OBSERVER_BUSY:'正在读取另一份会话，请稍后重试。',
  OBSERVER_UNAUTHORIZED:'请使用此实例的观察台访问码连接。',
  OBSERVER_NOT_FOUND:'没有找到这项记录。',
  OBSERVER_RESPONSE_LIMIT:'本页内容超过读取上限，请缩小每页条数。',
};
function json(res, status, value) {
  const body=JSON.stringify(value);
  if(Buffer.byteLength(body)>LIMITS.responseBytes)throw failure('OBSERVER_RESPONSE_LIMIT',messages.OBSERVER_RESPONSE_LIMIT,413);
  res.writeHead(status,{'content-type':'application/json; charset=utf-8'});res.end(body);
}
function integer(value, maximum) {
  if(value===null)return maximum;
  if(!/^\d{1,5}$/.test(value)||Number(value)<1||Number(value)>maximum)throw failure('OBSERVER_INVALID_LIMIT',`每页条数须在 1 到 ${maximum} 之间。`);
  return Number(value);
}
const sourceMessages={
  OBSERVER_HOST_DENIED:'不是本机观察台地址。请直接打开启动终端显示的地址，保留原端口。',
  OBSERVER_HEADER_DENIED:'请求缺少有效的观察台标记。请刷新本机观察台页面；若仍失败，请检查请求头是否被改写。',
  OBSERVER_FETCH_SITE_DENIED:'浏览器明确将请求标记为跨站。请在新标签页直接打开本机观察台，不要从其他站点或嵌入页访问。',
  OBSERVER_ENDPOINT_STALE:'观察台已重启或地址已变更。请关闭旧标签页并重新打开启动终端显示的地址。',
};
const safeMethod=method=>['GET','POST'].includes(method)?method:'OTHER';
const safeFetchSite=value=>value===undefined?'missing':['same-origin','same-site','cross-site','none'].includes(value)?value:'other';
function checkSource(req,endpoint,stage,{browser=false,diagnostic,requestId}={}){
  const source=classifyObserverSource(req.headers,endpoint);
  const deny=(reason,status=403)=>{
    diagnostic({requestId,endpointGeneration:endpoint.generation,method:safeMethod(req.method),stage,reason,
      hostCategory:source.host.category,originCategory:source.origin.category,hostMismatch:source.host.mismatch,originMismatch:source.origin.mismatch,
      fetchSite:safeFetchSite(req.headers['sec-fetch-site'])});
    throw failure(reason,sourceMessages[reason],status);
  };
  if(!source.host.allowed)deny('OBSERVER_HOST_DENIED');
  if(!browser)return {source,deny};
  if(req.headers['x-bernard-observer']!=='1')deny('OBSERVER_HEADER_DENIED');
  const site=req.headers['sec-fetch-site'];
  if(site==='cross-site')deny('OBSERVER_FETCH_SITE_DENIED');
  return {source,deny};
}
function authorize(req, token) {
  const supplied=Buffer.from(String(req.headers.authorization||'').replace(/^Bearer /,''));
  const expected=Buffer.from(token);
  if(supplied.length!==expected.length||!timingSafeEqual(supplied,expected))throw failure('OBSERVER_UNAUTHORIZED',messages.OBSERVER_UNAUTHORIZED,401);
}
const summary = task => ({id:task.id,title:String(task.title||'').slice(0,120),executor:task.executor,status:task.status,revision:task.revision,
  cwd:String(task.cwd||'').slice(0,4096),created:task.created,updated:task.updated,has_session:task.has_session??!!task.session_file});

/** Only the fixed broker health query is available through this read-only server. */
export function createObserverServer({root,memoryRoot,token,catalog,readers,memory,flows,mainHealth,instanceName,demo=false,advertisedOrigin,endpointGeneration,diagnostic}={}) {
  if(token===undefined&&demo)token=randomBytes(32).toString('hex');
  if(!validInstanceToken(token))throw failure('OBSERVER_TOKEN_INVALID','观察台访问码须为 24 到 256 个非空白 ASCII 字符。');
  instanceName=normalizeInstanceName(instanceName);
  if(advertisedOrigin!==undefined)advertisedOrigin=validateObserverAdvertisedOrigin(advertisedOrigin);
  catalog ||= createCatalog(root);
  readers ||= createNativeReaders({root:catalog.root||root});
  memory ||= createMemoryCatalog(catalog.root||root,{memoryRoot:memoryRoot||process.env.BERNARD_MEM_MEMORY_ROOT});
  flows ||= createFlowCatalog(catalog.root||root);
  mainHealth ||= createMainHealthCatalog(catalog.root||root);
  const browserSessions=new Map(),sessionAge=86400;
  let nativeBusy=false,closing=false,endpoint;
  diagnostic=typeof diagnostic==='function'?diagnostic:value=>console.warn(value);
  const nativeRead=async operation=>{
    if(nativeBusy||closing)throw failure('OBSERVER_BUSY',messages.OBSERVER_BUSY,503);
    nativeBusy=true;try{return await operation();}finally{nativeBusy=false;}
  };
  const nativePage=async(task,params)=>{
    const limit=integer(params.get('limit'),LIMITS.items);
    if(!task||task.has_session===false)return {items:[],next_cursor:null,source:'native-history',order:'desc',notice:'没有可靠的本轮原生会话关联；请查看已保存的处理记录。'};
    const page=await nativeRead(()=>readers.readPage(task,{cursor:params.get('cursor'),limit,order:params.get('order')||'desc'}));
    const items=page.items.slice(0,LIMITS.items).map(item=>({id:String(item.id).slice(0,2048),ref:String(item.ref).slice(0,2048),
      kind:item.kind,title:String(item.title||'').slice(0,160),preview:String(item.preview||'').slice(0,LIMITS.previewChars),
      status:item.status,toolName:typeof item.toolName==='string'?item.toolName.slice(0,120):undefined,timestamp:item.timestamp,truncated:!!item.truncated}));
    return {items,next_cursor:page.next_cursor??null,notice:page.notice,source:page.source,order:page.order};
  };
  const nativeDetail=async(task,params)=>{
    const ref=params.get('ref');
    if(!ref||ref.length>2048)throw failure('OBSERVER_INVALID_REF','过程记录引用无效。');
    if(!task)throw failure('OBSERVER_NOT_FOUND','没有可靠的本轮原生会话关联。',404);
    const detail=await nativeRead(()=>readers.readDetail(task,ref));
    const text=String(detail.text||'');return {id:detail.id,text:text.slice(0,LIMITS.detailChars),truncated:!!detail.truncated||text.length>LIMITS.detailChars,limit:LIMITS.detailChars};
  };
  const server=createServer(async(req,res)=>{
    res.setHeader('cache-control','no-store');
    res.setHeader('x-content-type-options','nosniff');
    res.setHeader('referrer-policy','no-referrer');
    res.setHeader('cross-origin-resource-policy','same-origin');
    res.setHeader('content-security-policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    const requestId=randomBytes(8).toString('hex');
    res.setHeader('x-bernard-observer-request-id',requestId);
    try{
      if((req.url||'').length>4096)throw failure('OBSERVER_REQUEST_LIMIT','请求过长。',414);
      const url=new URL(req.url,'http://127.0.0.1');
      endpoint??=createObserverEndpoint({address:server.address(),advertisedOrigin,generation:endpointGeneration});
      res.setHeader('x-bernard-observer-generation',endpoint.generation);
      const browserPath=endpoint.apiBase;
      const browserRequest=url.pathname.startsWith(browserPath);
      const staleBrowserRequest=!browserRequest&&url.pathname.startsWith('/api/observer/');
      const browserRoute=browserRequest?url.pathname.slice(browserPath.length):'';
      const stage=browserRequest?(['login','logout','status'].includes(browserRoute)?browserRoute:'browser-api'):
        staleBrowserRequest?'endpoint':url.pathname.startsWith('/api/')?'bearer':'static';
      const source=checkSource(req,endpoint,stage,{browser:browserRequest,diagnostic,requestId});
      if(staleBrowserRequest){source.deny('OBSERVER_ENDPOINT_STALE',409);}
      if(browserRequest){
        url.pathname='/api/'+browserRoute;
        const session=String(req.headers.cookie||'').match(/(?:^|;\s*)bernard_observer=([0-9a-f]{64})(?:;|$)/)?.[1];
        const setSession=(value,age)=>res.setHeader('set-cookie',`bernard_observer=${value}; HttpOnly; SameSite=Strict; Path=${browserPath}; Max-Age=${age}`);
        if(url.pathname==='/api/login'&&req.method==='POST'){
          authorize(req,token);
          const now=Date.now();
          for(const [id,expires] of browserSessions)if(expires<=now)browserSessions.delete(id);
          browserSessions.delete(session);
          if(browserSessions.size>=100)throw failure('OBSERVER_SESSION_LIMIT','连接过多，请稍后重试。',429);
          const id=randomBytes(32).toString('hex');
          browserSessions.set(id,now+sessionAge*1000);
          setSession(id,sessionAge);json(res,200,{authenticated:true});return;
        }
        if(url.pathname==='/api/logout'&&req.method==='POST'){
          browserSessions.delete(session);
          setSession('',0);json(res,200,{authenticated:false});return;
        }
        if(req.method==='GET'&&!(browserSessions.get(session)>Date.now())){
          browserSessions.delete(session);
          throw failure('OBSERVER_UNAUTHORIZED',messages.OBSERVER_UNAUTHORIZED,401);
        }
      }
      if(req.method!=='GET')throw failure('OBSERVER_READ_ONLY','观察台只接受读取请求。',405);
      if(url.pathname==='/bootstrap.js'){
        const body=`globalThis.__BERNARD_OBSERVER_ENDPOINT__=Object.freeze(${javascriptLiteral({...endpoint.bootstrap,instanceName})});\n`;
        res.writeHead(200,{'content-type':'text/javascript; charset=utf-8'});res.end(body);return;
      }
      if(assets.has(url.pathname)){
        const [name,type]=assets.get(url.pathname);
        const body=await readFile(new URL(name,publicDirectory));res.writeHead(200,{'content-type':type});res.end(body);return;
      }
      if(!url.pathname.startsWith('/api/'))throw failure('OBSERVER_NOT_FOUND',messages.OBSERVER_NOT_FOUND,404);
      if(!browserRequest)authorize(req,token);
      if(url.pathname==='/api/status'){
        json(res,200,{name:'Bernard Observer',instanceName,version:'0.1.0',mode:'read-only',connected:true,demo,limits:LIMITS,features:{memory:true,flows:true,router:true,main:true,mainHealth:true},
          notice:demo?'合成预览数据；未连接运行实例。':'历史过程按页读取；页面刷新不会启动、恢复或重跑任务。'});return;
      }
      if(url.pathname==='/api/tasks'){
        const page=await catalog.listTasks({query:url.searchParams.get('query')||'',executor:url.searchParams.get('executor')||'',status:url.searchParams.get('status')||'',
          cursor:url.searchParams.get('cursor'),limit:integer(url.searchParams.get('limit'),LIMITS.tasks)});
        json(res,200,{...page,tasks:page.tasks.slice(0,LIMITS.tasks).map(summary)});return;
      }
      if(url.pathname==='/api/main-health/summary'){
        json(res,200,mainHealth.summary({window:url.searchParams.get('window')||'24h'}));return;
      }
      if(url.pathname==='/api/main-health/turns'){
        const flag=name=>url.searchParams.get(name)==='1';
        json(res,200,mainHealth.turns({limit:url.searchParams.has('limit')?integer(url.searchParams.get('limit'),100):undefined,cursor:url.searchParams.get('cursor')||undefined,
          kind:url.searchParams.get('kind')||undefined,miss:flag('miss'),compacted:flag('compacted'),cause:url.searchParams.get('cause')||undefined,window:url.searchParams.get('window')||'all'}));return;
      }
      const healthMatch=url.pathname.match(/^\/api\/main-health\/turns\/([^/]+)$/);
      if(healthMatch){
        let id;try{id=decodeURIComponent(healthMatch[1]);}catch{throw failure('OBSERVER_INVALID_ID','轮次编号无效。');}
        json(res,200,mainHealth.turn(id));return;
      }
      if(url.pathname==='/api/router-topology'){
        json(res,200,await catalog.getRouterTopology());return;
      }
      if(url.pathname==='/api/flows'){
        json(res,200,await flows.listRecords({kind:url.searchParams.get('kind')||'route',query:url.searchParams.get('query')||'',status:url.searchParams.get('status')||'',source:url.searchParams.get('source')||'',
          cursor:url.searchParams.get('cursor'),limit:integer(url.searchParams.get('limit'),LIMITS.records)}));return;
      }
      const flowMatch=url.pathname.match(/^\/api\/flows\/(route|message|router|main)\/([^/]+)(?:\/(text|events|event-detail|graph))?$/);
      if(flowMatch){
        let id;try{id=decodeURIComponent(flowMatch[2]);}catch{throw failure('OBSERVER_INVALID_ID','处理记录编号无效。');}
        const kind=flowMatch[1],operation=flowMatch[3];
        if(operation==='graph'){
          if(kind!=='main')throw failure('OBSERVER_INVALID_ID','只有 Main 轮次提供下游关联图。');
          json(res,200,await flows.readGraph(id,{cursor:url.searchParams.get('cursor')}));return;
        }
        if(operation==='text'){
          const ref=url.searchParams.get('ref');if(!ref||ref.length>2048)throw failure('OBSERVER_INVALID_REF','处理记录引用无效。');
          if(kind==='router'&&ref.startsWith(attemptRefPrefix)){
            const native=await flows.nativeSession(kind,id),task=native?{...native,native_projection:'route-attempts'}:null;
            json(res,200,await nativeDetail(task,new URLSearchParams({ref:ref.slice(attemptRefPrefix.length)})));return;
          }
          const detail=await flows.readText(kind,id,ref),text=String(detail.text||'');
          json(res,200,{id:detail.id,text:text.slice(0,LIMITS.detailChars),truncated:!!detail.truncated||text.length>LIMITS.detailChars,limit:LIMITS.detailChars});return;
        }
        if(operation==='events'||operation==='event-detail'){
          const task=await flows.nativeSession(kind,id);
          json(res,200,operation==='events'?await nativePage(task,url.searchParams):await nativeDetail(task,url.searchParams));return;
        }
        const section=url.searchParams.get('section')||'overview',limit=integer(url.searchParams.get('limit'),LIMITS.records);
        const record=await flows.readRecord(kind,id,{section,cursor:kind==='router'&&section==='attempts'?null:url.searchParams.get('cursor'),limit});
        if(kind==='router'&&section==='attempts'){
          const native=await flows.nativeSession(kind,id),task=native?{...native,native_projection:'route-attempts'}:null;
          const params=new URLSearchParams(url.searchParams);params.set('limit',String(limit));
          const page=await nativePage(task,params);
          json(res,200,{...record,items:page.items.map(item=>({...item,ref:attemptRefPrefix+item.ref})),next_cursor:page.next_cursor,
            notice:page.notice||'校验尝试来自已保存的原生 tada_route 调用与结果；尚未落盘的结果可能暂不可见。'});return;
        }
        json(res,200,record);return;
      }
      if(url.pathname==='/api/memory'){
        const page=await memory.listDocuments({query:url.searchParams.get('query')||'',kind:url.searchParams.get('kind')||'',topics:url.searchParams.get('topics')||'',
          cursor:url.searchParams.get('cursor'),limit:integer(url.searchParams.get('limit'),LIMITS.memoryDocuments)});
        json(res,200,page);return;
      }
      if(url.pathname==='/api/memory/topics'){
        const page=await memory.listTopics({query:url.searchParams.get('query')||'',cursor:url.searchParams.get('cursor'),limit:integer(url.searchParams.get('limit'),LIMITS.topics)});
        json(res,200,page);return;
      }
      const memoryMatch=url.pathname.match(/^\/api\/memory\/documents\/([^/]+)$/);
      if(memoryMatch){
        let id;try{id=decodeURIComponent(memoryMatch[1]);}catch{throw failure('OBSERVER_INVALID_ID','记忆编号无效。');}
        const document=await memory.readDocument(id,{cursor:url.searchParams.get('cursor'),limit:integer(url.searchParams.get('limit'),LIMITS.bodyChars)});
        if(typeof document.body!=='string'||document.body.length>LIMITS.bodyChars)throw failure('OBSERVER_RESPONSE_LIMIT',messages.OBSERVER_RESPONSE_LIMIT,413);
        json(res,200,document);return;
      }
      const match=url.pathname.match(/^\/api\/tasks\/([^/]+)(?:\/(events|detail))?$/);
      if(!match)throw failure('OBSERVER_NOT_FOUND',messages.OBSERVER_NOT_FOUND,404);
      let id;try{id=decodeURIComponent(match[1]);}catch{throw failure('OBSERVER_INVALID_ID','任务编号无效。');}
      const task=await catalog.getTask(id);
      if(!task)throw failure('OBSERVER_NOT_FOUND',messages.OBSERVER_NOT_FOUND,404);
      if(!match[2]){json(res,200,summary(task));return;}
      if(match[2]==='events'){
        if(task.has_session===false){json(res,200,{items:[],next_cursor:null,source:'native-history',order:'desc',notice:'任务尚未生成原生会话。'});return;}
        const params=new URLSearchParams(url.searchParams);if(!params.has('order'))params.set('order','asc');
        json(res,200,await nativePage(task,params));return;
      }
      json(res,200,await nativeDetail(task,url.searchParams));
    }catch(error){
      const code=/^[A-Z][A-Z0-9_]{1,90}$/.test(error.code||'')?error.code:'OBSERVER_READ_FAILED';
      const status=Number.isInteger(error.status)&&error.status>=400&&error.status<=599?error.status:500;
      const message=messages[code]||(status<500&&error.code?error.message:'暂时无法读取记录，请确认实例账本与原生会话可用。');
      if(!res.headersSent)json(res,status,{error:{code,message}});else res.end();
    }
  });
  server.requestTimeout=15000;server.headersTimeout=10000;server.maxHeadersCount=32;
  const observer={server,token,instanceName,get endpoint(){endpoint??=createObserverEndpoint({address:server.address(),advertisedOrigin,generation:endpointGeneration});return endpoint;},
    async close(){closing=true;browserSessions.clear();server.closeAllConnections();if(server.listening)await new Promise(resolve=>server.close(()=>resolve()));await readers.close?.();await flows.close?.();await mainHealth.close?.();await memory.close?.();await catalog.close?.();}};
  return observer;
}
