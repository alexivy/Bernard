import {cleanStreamFrame} from '../frontend/stream.mjs';
import {createServer} from 'node:http';
import {createHash,randomBytes,timingSafeEqual} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {readFile,realpath,stat,unlink} from 'node:fs/promises';
import {resolve,sep,extname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {validInstanceToken} from '../../lib/instance-token.mjs';
import {ARTIFACT_ID,readingReference,sameReadingReference} from '../../../core/agent/runtime/artifact-reader.mjs';
import {artifactDownload,htmlBytes,htmlManifest} from '../../../core/agent/runtime/artifact-html.mjs';
import {readWebInput,uploadDisabled,uploadStoreFailure,WEB_INPUT_CONTENT_TYPE} from './attachment-upload.mjs';
import {readDocumentAsset,readDocumentImport} from './document-upload.mjs';
import {staticHtml} from './static-artifact.mjs';
import {normalizeInstanceName} from '../../lib/instance-name.mjs';

const LOCAL_PREVIEW_PATH='/api/artifact-preview';
const LOCAL_PREVIEW_CSP="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts";
const localHtmlEntry=artifact=>artifact?.format==='html'&&artifact.package.files.length===1?artifact.package.files[0]:null;
const DEFAULT_ASSETS=fileURLToPath(new URL('../../../.build/webchat/',import.meta.url));
const MAX_RESPONSE=1280*1024,MAX_BODY=96*1024,MAX_TEXT=20000;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const failure=(code,message,status=400)=>Object.assign(new Error(message),{code,status});
const idempotencyKey=req=>{const value=req.headers['idempotency-key'];if(typeof value!=='string'||!UUID.test(value))throw failure('DOCUMENT_INVALID_QUERY','提交需要有效且一致的 Idempotency-Key。');return value;};
const encodeCursor=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
const decodeCursor=value=>{if(value===null)return {};try{if(value.length>2048||!/^[A-Za-z0-9_-]+$/.test(value))throw Error();const decoded=JSON.parse(Buffer.from(value,'base64url'));if(!decoded||Object.keys(decoded).some(key=>!['documents','artifacts'].includes(key)))throw Error();return decoded;}catch{throw failure('DOCUMENT_INVALID_QUERY','文档目录分页位置无效。');}};
const equal=(a,b)=>{const left=Buffer.from(a),right=Buffer.from(b);return left.length===right.length&&timingSafeEqual(left,right);};
function json(res,status,value){
  const body=JSON.stringify(value);
  if(Buffer.byteLength(body)>MAX_RESPONSE)throw failure('WEBCHAT_RESPONSE_LIMIT','消息页超过读取上限，请减少每页条数。',413);
  res.writeHead(status,{'content-type':'application/json; charset=utf-8'});res.end(body);
}
async function body(req,limit=MAX_BODY){
  if(!/^application\/json(?:\s*;|$)/i.test(String(req.headers['content-type']||'')))throw failure('WEBCHAT_CONTENT_TYPE','请使用 JSON 提交消息。',415);
  let bytes=0;const chunks=[];
  await new Promise((resolve,reject)=>{
    req.on('data',chunk=>{bytes+=chunk.length;if(bytes>limit){chunks.length=0;reject(failure('WEBCHAT_BODY_LIMIT','消息过长。',413));}else chunks.push(chunk);});
    req.once('end',resolve);req.once('error',reject);req.once('aborted',()=>reject(failure('WEBCHAT_REQUEST_ABORTED','提交连接已中断。',400)));
  });
  try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw failure('WEBCHAT_INVALID_JSON','消息格式无效。');}
}

/** Independent local UI. Only its injected sender can submit; the catalog is read-only. */
export function createWebchatServer({catalog,sender,token,instanceId,instanceName,assets=DEFAULT_ASSETS,demo=false,preview,localHtmlPreview=false,attachmentStore,attachmentSubject,validateAttachmentSource}={}){
  if(token===undefined&&demo)token=randomBytes(32).toString('hex');
  if(!catalog||!sender||typeof instanceId!=='string'||!instanceId||!validInstanceToken(token))throw Error('WEBCHAT_INVALID_OPTIONS');
  instanceName=normalizeInstanceName(instanceName);
  const sessions=new Map(),streams=new Map();let closing=false,uploads=0;
  const enabled=()=>!!attachmentStore&&!!attachmentSubject&&sender.supportsAttachments?.()===true;
  const attachmentScope=attachmentSubject&&createHash('sha256').update('webchat-outbox\0'+attachmentSubject).digest('hex');
  const checkAttachmentScope=()=>{validateAttachmentSource?.();catalog.assertSource?.();sender.validateSource?.();};
  const documentCall=async input=>{if(!sender.documents)throw failure('DOCUMENT_UNAVAILABLE','文档服务暂时不可用。',503);catalog.assertSource?.();sender.validateSource?.();const value=await sender.documents(input);catalog.assertSource?.();sender.validateSource?.();return value;};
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
    const appPolicy="default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data: blob:; font-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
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
            res.write('event: main\ndata: '+JSON.stringify({...event,instance_id:instanceId})+'\n\n');};
          unsubscribe=sender.subscribe(send);
          timer=setInterval(()=>{if(!sessions.has(session)||sessions.get(session)<Date.now()){sessions.delete(session);closeSession(session);return;}
            try{assertSource();}catch{res.end();return;}
            if(res.writableLength>256*1024){res.destroy();return;}res.write(': heartbeat\n\n');},15000);timer.unref?.();
          return;
        }
        if(url.pathname==='/api/session'&&req.method==='GET'){validateAttachmentSource?.();catalog.assertSource?.();json(res,200,{authenticated:true,instanceId,instanceName,demo,...(attachmentStore?{attachmentsEnabled:enabled(),attachmentScope}: {})});return;}
        if(url.pathname==='/api/health'&&req.method==='GET'){json(res,200,{name:'Bernard Webchat',instanceId,demo,connection:sender.status(),...(attachmentStore?{attachmentsEnabled:enabled()}: {})});return;}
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
            snapshot={...snapshot,rows:snapshot.rows.map(row=>({...row,latest:{activity:row.latest.activity&&{...row.latest.activity,instance_id:instanceId},human_text:row.latest.human_text&&{...row.latest.human_text,instance_id:instanceId}}}))};
            catalog.assertSource?.();sender.validateSource?.();
          }catch{throw unavailable();}
          authenticated(req,name);json(res,200,snapshot);return;
        }
        if(url.pathname==='/api/messages'&&req.method==='GET'){
          if(validateAttachmentSource)validateAttachmentSource();else if(attachmentSubject)sender.validateSource?.();
          const known=new Set(['after','before','limit']);
          if([...url.searchParams.keys()].some(key=>!known.has(key))||[...known].some(key=>url.searchParams.getAll(key).length>1))throw failure('WEBCHAT_INVALID_QUERY','消息查询参数无效。');
          const raw=url.searchParams.get('limit');
          if(raw!==null&&!/^\d{1,2}$/.test(raw))throw failure('WEBCHAT_INVALID_QUERY','消息条数无效。');
          const page=catalog.listMessages({after:url.searchParams.get('after'),before:url.searchParams.get('before'),limit:raw===null?50:Number(raw)});
          json(res,200,{messages:page.messages,statuses:catalog.listRecentStatuses?.()||[],cursor:page.after,beforeCursor:page.before,hasMore:page.hasMore,connection:sender.status(),...(attachmentStore?{attachmentsEnabled:enabled()}: {})});return;
        }
        if(url.pathname==='/api/document-catalog'&&req.method==='GET'){
          const known=new Set(['limit','q','cursor']);if([...url.searchParams.keys()].some(key=>!known.has(key))||[...known].some(key=>url.searchParams.getAll(key).length>1))throw failure('DOCUMENT_INVALID_QUERY','文档目录查询参数无效。');
          const raw=url.searchParams.get('limit'),limit=raw===null?30:Number(raw),q=url.searchParams.get('q')||'',cursor=decodeCursor(url.searchParams.get('cursor'));
          if(!Number.isSafeInteger(limit)||limit<1||limit>50||q.length>200)throw failure('DOCUMENT_INVALID_QUERY','文档目录查询参数无效。');
          const [documents,artifacts]=await Promise.all([documentCall({op:'catalog',limit,q,cursor:cursor.documents??null}),Promise.resolve(catalog.listArtifacts?.({limit,q,cursor:cursor.artifacts??null})||{artifacts:[],nextCursor:null})]);
          const documentItems=(documents.documents||[]),artifactItems=await Promise.all((artifacts.artifacts||[]).filter(item=>item.format!=='unknown').map(async item=>({kind:'artifact',artifactId:item.id,revision:item.revision,title:item.title,bodyFormat:item.format==='html'?'html':'markdown',editable:false,readonlyReason:'published-artifact',origin:'artifact',summary:item.summary,workTitle:item.workTitle,...await documentCall({op:'artifact-selection',artifactId:item.id,revision:item.revision})})));
          const nextCursor=documents.nextCursor||artifacts.nextCursor?encodeCursor({documents:documents.nextCursor,artifacts:artifacts.nextCursor}):null;
          json(res,200,{items:[...documentItems,...artifactItems],nextCursor});return;
        }
        const documentRequest=/^\/api\/document-requests\/([^/]+)$/.exec(url.pathname);if(documentRequest&&req.method==='GET'){if(url.search||!UUID.test(documentRequest[1]))throw failure('DOCUMENT_INVALID_QUERY','document requestId 无效。');json(res,200,await documentCall({op:'request',requestId:documentRequest[1]}));return;}
        if(url.pathname==='/api/reading-selections/renew'&&req.method==='POST'){const input=await body(req);json(res,200,await documentCall({op:'selection-renew',selectionToken:input?.selectionToken}));return;}
        const messageRequest=/^\/api\/message-requests\/([^/]+)(?:\/(retry))?$/.exec(url.pathname);
        if(messageRequest){const [,requestId,retry]=messageRequest;if(!UUID.test(requestId)||url.search)throw failure('DOCUMENT_INVALID_QUERY','消息 requestId 无效。');if(!retry&&req.method==='GET'){if(!sender.messageRequest)throw failure('DOCUMENT_UNAVAILABLE','消息 receipt 不可用。',503);json(res,200,await sender.messageRequest('query',requestId));return;}if(retry&&req.method==='POST'){if(idempotencyKey(req)!==requestId)throw failure('DOCUMENT_INVALID_QUERY','retry 的 Idempotency-Key 必须与 path requestId 相同。');const length=Number(req.headers['content-length']||0);if(length>0)throw failure('DOCUMENT_INVALID_QUERY','retry 不接收 payload。');if(!sender.messageRequest)throw failure('DOCUMENT_UNAVAILABLE','消息 retry 不可用。',503);json(res,200,await sender.messageRequest('retry',requestId));return;}}
        const documentAsset=/^\/api\/document-assets\/([^/]+)$/.exec(url.pathname);
        if(documentAsset&&req.method==='GET'){
          const documentId=url.searchParams.get('documentId'),raw=url.searchParams.get('revision'),revision=Number(raw);
          if(!UUID.test(documentAsset[1])||!UUID.test(documentId||'')||!raw||!/^\d+$/.test(raw)||!Number.isSafeInteger(revision)||revision<1||url.searchParams.size!==2)throw failure('DOCUMENT_INVALID_QUERY','文档图片引用无效。');
          const asset=await documentCall({op:'asset-read',assetId:documentAsset[1],documentId,revision});
          if(!asset||!UUID.test(String(asset.transferKey||''))||typeof asset.transferPath!=='string'||typeof asset.mimeType!=='string'||!Number.isSafeInteger(asset.byteSize)||asset.byteSize<1)throw failure('DOCUMENT_UNAVAILABLE','文档图片传输不可用。',503);
          try{const info=await stat(asset.transferPath);if(!info.isFile()||info.size!==asset.byteSize)throw failure('DOCUMENT_UNAVAILABLE','文档图片传输不可用。',503);res.writeHead(200,{'content-type':asset.mimeType,'content-length':asset.byteSize,'cache-control':'private, no-store','x-content-type-options':'nosniff','content-security-policy':"default-src 'none'; sandbox"});await new Promise((resolveStream,rejectStream)=>{const stream=createReadStream(asset.transferPath);stream.once('error',rejectStream);res.once('error',rejectStream);res.once('finish',resolveStream);stream.pipe(res);});}finally{await unlink(asset.transferPath).catch(()=>{});}return;
        }
        if(url.pathname==='/api/documents/import'&&req.method==='POST'){
          const input=await readDocumentImport(req);json(res,201,await documentCall({op:'import',requestId:idempotencyKey(req),markdown:{name:input.markdown.name,base64:input.markdown.bytes.toString('base64')},images:input.images.map(image=>({name:image.name,mime:image.mime,base64:image.bytes.toString('base64')})),pathMappings:input.pathMappings}));return;
        }
        if(url.pathname==='/api/documents/from-messages'&&req.method==='POST'){
          const input=await body(req,128*1024);if(!input||Array.isArray(input)||Object.keys(input).some(key=>!['title','startMessageId','endMessageId','messageIds','copyImageAssetIds'].includes(key)))throw failure('DOCUMENT_INVALID_QUERY','消息区间字段无效。');json(res,201,await documentCall({op:'message-range',title:input.title,startMessageId:input.startMessageId,endMessageId:input.endMessageId,messageIds:input.messageIds,copyImageAssetIds:input.copyImageAssetIds,requestId:idempotencyKey(req)}));return;
        }
        const saveArtifact=/^\/api\/artifacts\/([^/]+)\/revisions\/([1-9]\d*)\/save-as-document$/.exec(url.pathname);
        if(saveArtifact&&req.method==='POST'){
          const input=await body(req);json(res,201,await documentCall({op:'artifact-copy',requestId:idempotencyKey(req),artifactId:saveArtifact[1],revision:Number(saveArtifact[2]),title:input?.title}));return;
        }
        const editorPath=/^\/api\/documents\/([^/]+)\/editor-sessions(?:\/([^/]+))?$/.exec(url.pathname);if(editorPath){const[,documentId,editorSessionId]=editorPath;if(!UUID.test(documentId))throw failure('DOCUMENT_INVALID_QUERY','文档编号无效。');if(!editorSessionId&&req.method==='POST'){const input=await body(req);json(res,201,await documentCall({op:'editor-session-create',requestId:idempotencyKey(req),documentId,selectionToken:input?.selectionToken}));return;}if(editorSessionId&&req.method==='DELETE'){if(!UUID.test(editorSessionId))throw failure('DOCUMENT_INVALID_QUERY','editor session 无效。');json(res,200,await documentCall({op:'editor-session-delete',requestId:idempotencyKey(req),documentId,editorSessionId,reason:'client-close'}));return;}}
        const documentPath=/^\/api\/documents\/([^/]+)(?:\/(assets)(?:\/([^/]+)(?:\/(rebind))?)?|\/(restore))?$/.exec(url.pathname);
        if(documentPath){
          const [,documentId,assetsAction,assetId,rebindAction,restoreAction]=documentPath;if(!UUID.test(documentId))throw failure('DOCUMENT_INVALID_QUERY','文档编号无效。');
          if(!assetsAction&&!restoreAction&&req.method==='GET'){
            const raw=url.searchParams.get('revision'),revision=Number(raw);if(!raw||!/^\d+$/.test(raw)||!Number.isSafeInteger(revision)||revision<1||url.searchParams.size!==1)throw failure('READING_CONTEXT_EXACT_REVISION_REQUIRED','必须指定 exact revision。');json(res,200,{document:await documentCall({op:'get',documentId,revision})});return;
          }
          if(!assetsAction&&!restoreAction&&req.method==='PUT'){
            const input=await body(req,640*1024);if(!input||Array.isArray(input)||Object.keys(input).some(key=>!['expectedRevision','editorSessionId','title','bodyMarkdown','assetIds'].includes(key)))throw failure('DOCUMENT_INVALID_QUERY','文档保存字段无效。');json(res,200,await documentCall({op:'save',expectedRevision:input.expectedRevision,editorSessionId:input.editorSessionId,title:input.title,bodyMarkdown:input.bodyMarkdown,assetIds:input.assetIds,requestId:idempotencyKey(req),documentId}));return;
          }
          if(restoreAction&&req.method==='POST'){
            const input=await body(req);if(!input||Array.isArray(input)||Object.keys(input).some(key=>!['sourceRevision','expectedRevision'].includes(key)))throw failure('DOCUMENT_INVALID_QUERY','文档恢复字段无效。');json(res,201,await documentCall({op:'restore',sourceRevision:input.sourceRevision,expectedRevision:input.expectedRevision,requestId:idempotencyKey(req),documentId}));return;
          }
          if(assetsAction&&assetId===undefined&&req.method==='POST'){
            const input=await readDocumentAsset(req);json(res,201,await documentCall({op:'asset-upload',requestId:idempotencyKey(req),documentId,expectedRevision:input.expectedRevision,editorSessionId:input.editorSessionId,image:{name:input.image.name,mime:input.image.mime,base64:input.image.bytes.toString('base64')}}));return;
          }
          if(assetsAction&&UUID.test(assetId||'')&&rebindAction&&req.method==='POST'){
            const input=await body(req);json(res,200,await documentCall({op:'asset-rebind',requestId:idempotencyKey(req),documentId,assetId,expectedRevision:input?.expectedRevision,editorSessionId:input?.editorSessionId}));return;
          }
          if(assetsAction&&UUID.test(assetId||'')&&!rebindAction&&req.method==='DELETE'){
            const raw=req.headers['if-match-document-revision'];if(typeof raw!=='string'||!/^\d+$/.test(raw))throw failure('DOCUMENT_INVALID_QUERY','删除图片需要 exact document revision。');json(res,200,await documentCall({op:'asset-delete',requestId:idempotencyKey(req),documentId,assetId,expectedRevision:Number(raw)}));return;
          }
        }
        if(url.pathname===LOCAL_PREVIEW_PATH){
          // This endpoint serves a document only to Webchat's explicit iframe navigation, not to a tab or fetch.
          if(!localPreviewEnabled||req.method!=='GET'||req.headers['sec-fetch-dest']!=='iframe'||
            req.headers['sec-fetch-mode']!=='navigate'||req.headers['sec-fetch-site']!=='same-origin')
            throw failure('WEBCHAT_PREVIEW_DISABLED','请在 Webchat 阅读区打开本机预览。',403);
          const id=url.searchParams.get('id'),raw=url.searchParams.get('revision'),revision=Number(raw);
          if(!ARTIFACT_ID.test(id||'')||!raw||!/^[1-9]\d{0,15}$/.test(raw)||!Number.isSafeInteger(revision)||
            url.searchParams.size!==2)throw failure('WEBCHAT_INVALID_QUERY','方案编号或版本无效。');
          const artifact=catalog.getArtifact?.(id,revision);
          if(artifact?.id!==id||artifact.revision!==revision)throw failure('WEBCHAT_ARTIFACT_NOT_FOUND','方案尚未公开或版本不存在。',404);
          const entry=localHtmlEntry(artifact);
          if(!entry)throw failure('WEBCHAT_PREVIEW_DISABLED','本机预览只支持自包含的单页 HTML。',403);
          const bytes=htmlBytes(entry);
          res.writeHead(200,{'content-type':'text/html; charset=utf-8','content-length':bytes.length,
            'content-security-policy':LOCAL_PREVIEW_CSP,'x-frame-options':'SAMEORIGIN'});
          res.end(bytes);return;
        }
        if(url.pathname==='/api/artifacts'&&req.method==='GET'){
          validateAttachmentSource?.();
          const known=new Set(['limit','q','cursor']);
          if([...url.searchParams.keys()].some(key=>!known.has(key))||[...known].some(key=>url.searchParams.getAll(key).length>1))throw failure('WEBCHAT_INVALID_QUERY','方案查询参数无效。');
          const raw=url.searchParams.get('limit'),q=url.searchParams.get('q')||'';
          if(raw!==null&&(!/^\d{1,2}$/.test(raw)||Number(raw)<1||Number(raw)>50)||q.length>200)throw failure('WEBCHAT_INVALID_QUERY','方案查询最多50条，检索词最多200字符。');
          if(!catalog.listArtifacts)throw failure('WEBCHAT_ARTIFACT_UNAVAILABLE','方案读取不可用。',503);
          json(res,200,catalog.listArtifacts({limit:raw===null?30:Number(raw),q,cursor:url.searchParams.get('cursor')}));return;
        }
        const artifactPath=/^\/api\/artifacts\/([^/]+)(?:\/(download|access|preview)(?:\/([0-9a-f]{40}))?)?$/.exec(url.pathname);
        if(artifactPath){
          validateAttachmentSource?.();
          const [,id,action,grant]=artifactPath,raw=url.searchParams.get('revision'),revision=raw===null?undefined:Number(raw);
          if(!ARTIFACT_ID.test(id)||[...url.searchParams.keys()].some(key=>key!=='revision')||url.searchParams.getAll('revision').length>1||
            raw!==null&&(!/^[1-9]\d{0,15}$/.test(raw)||!Number.isSafeInteger(revision))||(action==='access'||action==='preview')&&revision===undefined)throw failure('WEBCHAT_INVALID_QUERY','方案编号或版本无效。');
          if(action==='preview'&&grant&&req.method==='GET'){
            catalog.assertSource?.();
            const status=preview?.status({session,id:grant,artifactId:id,revision});
            if(!status)throw failure('WEBCHAT_PREVIEW_EXPIRED','预览未授权或已过期。',404);
            json(res,200,status);return;
          }
          if(grant||req.method!==(action==='preview'?'POST':'GET'))throw failure('WEBCHAT_NOT_FOUND','接口不存在或不支持该操作。',404);
          if(!catalog.getArtifact)throw failure('WEBCHAT_ARTIFACT_UNAVAILABLE','方案读取不可用。',503);
          const artifact=catalog.getArtifact(id,revision,action==='access'?{metadataOnly:true}:undefined);
          if(!artifact)throw failure('WEBCHAT_ARTIFACT_NOT_FOUND','方案尚未公开或版本不存在。',404);const artifactSelection=!action?await documentCall({op:'artifact-selection',artifactId:id,revision:artifact.revision}):null;
          if(action==='preview'){
            if(artifact.format!=='html'||!previewSource)throw failure('WEBCHAT_PREVIEW_DISABLED','此方案未开放交互预览。',403);
            const value=await body(req);
            if(!value||Object.keys(value).sort().join(',')!=='acknowledgePublic,mode'||value.acknowledgePublic!==true||!['embed','page'].includes(value.mode))
              throw failure('WEBCHAT_PREVIEW_CONSENT_REQUIRED','必须确认此版本可联网运行且不含私有数据。',403);
            if(!sessionActive(session))throw failure('WEBCHAT_UNAUTHORIZED','请重新登录 Webchat。',401);
            const launch=preview.issue({artifactId:id,revision,webOrigin:origin,session,sessionActive:()=>sessionActive(session),mode:value.mode});
            if(!launch)throw failure('WEBCHAT_PREVIEW_UNAVAILABLE','预览暂时不可用，请稍后重试。',503);
            json(res,200,launch);return;
          }
          if(action==='access'){
            json(res,200,{available:true});
          }else if(action==='download'){
            if(revision===undefined){res.writeHead(307,{location:`/api/artifacts/${id}/download?revision=${artifact.revision}`});res.end();return;}
            const {name,type,bytes}=artifactDownload(artifact);
            res.writeHead(200,{'content-type':type,'content-disposition':`attachment; filename="${name}"`});res.end(bytes);
          }else if(artifact.format==='html'){
            const {package:pkg,...metadata}=artifact;
            const staticBody=await staticHtml(pkg);
            authenticated(req,name);validateAttachmentSource?.();
            if(!catalog.getArtifact(id,artifact.revision,{metadataOnly:true}))throw failure('WEBCHAT_ARTIFACT_NOT_FOUND','方案尚未公开或版本不存在。',404);
            json(res,200,{artifact:{...metadata,...artifactSelection,...htmlManifest(pkg),staticBody,preview:previewSource?'available':'disabled',
              localPreview:localPreviewEnabled&&!!localHtmlEntry(artifact)}});
          }else if(artifact.format==='unknown'){
            const {content,...metadata}=artifact;
            json(res,200,{artifact:{...metadata,...artifactSelection}});
          }else json(res,200,{artifact:{...artifact,...artifactSelection}});
          return;
        }
        const inputPath=/^\/api\/requests\/([^/]+)(?:\/attachments\/([0-3]))?$/.exec(url.pathname);
        if(inputPath&&req.method==='GET'){
          const [,id,index]=inputPath;
          if(url.search||!UUID.test(id))throw failure('WEBCHAT_INVALID_QUERY','请求编号或附件序号无效。');
          checkAttachmentScope();
          if(index===undefined){
            const message=catalog.getUserMessage?.(id);
            if(!message)throw failure('WEBCHAT_REQUEST_NOT_FOUND','尚未查到此请求的受理记录。',404);
            json(res,200,{message});return;
          }
          const file=catalog.getInputAttachment?.(id,Number(index));
          if(!file)throw failure('WEBCHAT_ATTACHMENT_NOT_FOUND','附件不存在或当前登录无权访问。',404);
          authenticated(req,name);
          const {bytes,part}=file,image=['image/png','image/jpeg'].includes(part.mime);
          const filename=encodeURIComponent(part.name.toWellFormed()).replace(/['()*]/g,char=>'%'+char.charCodeAt(0).toString(16));
          res.writeHead(200,{'content-type':image?part.mime:'application/octet-stream','content-length':bytes.length,
            'content-disposition':`${image?'inline':'attachment'}; filename*=UTF-8''${filename}`,'content-security-policy':"default-src 'none'; sandbox"});
          res.end(bytes);return;
        }
        const cancelPath=/^\/api\/requests\/([^/]+)\/cancel$/.exec(url.pathname);
        if(cancelPath&&req.method==='POST'){
          const id=cancelPath[1],value=await body(req);
          if(url.search||!UUID.test(id)||!value||Array.isArray(value)||typeof value!=='object'||Object.keys(value).some(key=>!['executionId','runtimeEpoch'].includes(key))||value.executionId!==undefined&&(typeof value.executionId!=='string'||!UUID.test(value.executionId))||value.runtimeEpoch!==undefined&&(typeof value.runtimeEpoch!=='string'||!value.runtimeEpoch||value.runtimeEpoch.length>64))throw failure('WEBCHAT_INVALID_CANCEL','停止请求编号或执行版本无效。');
          catalog.assertSource?.();sender.validateSource?.();
          if(!sender.cancel)throw failure('WEBCHAT_CANCEL_UNAVAILABLE','当前服务不支持定向停止。',503);
          validateAttachmentSource?.();
          const receipt=await sender.cancel(id,{...value,...(attachmentSubject?{subject:attachmentSubject}:{})});
          if(receipt.request_id!==id||!['cancelled','cancelling','failed'].includes(receipt.status))throw failure('WEBCHAT_CANCEL_UNCONFIRMED','停止结果尚未确认，请等待实时状态。',503);
          json(res,receipt.status==='cancelling'?202:200,{requestId:id,status:receipt.status,...(receipt.execution_id?{executionId:receipt.execution_id}:{}),runtimeEpoch:receipt.runtime_epoch});return;
        }
        if(url.pathname==='/api/messages'&&req.method==='POST'){
          if(req.headers['content-type']===WEB_INPUT_CONTENT_TYPE){
            if(!enabled())throw uploadDisabled();
            if(uploads>=1)throw failure('WEBCHAT_ATTACHMENT_BUSY','正在接收另一条附件消息，请稍后重试。',429);
            checkAttachmentScope();uploads++;
            let staged,unknown=false;
            try{
              const input=await readWebInput(req);
              if(typeof input.id!=='string'||!UUID.test(input.id))throw failure('WEBCHAT_INVALID_MESSAGE','附件请求编号无效。');
              if(input.readingContext!==undefined&&input.readingSelection!==undefined)throw failure('READING_CONTEXT_EXACT_REVISION_REQUIRED','一次只能提供一个固定阅读版本。');
              let reference;
              try{reference=readingReference(input.readingContext);}catch{throw failure('WEBCHAT_INVALID_MESSAGE','阅读引用只接受有效的 artifactId 和 revision。');}
              try{staged=await attachmentStore.stage(input.files);}catch(error){throw uploadStoreFailure(error);}
              checkAttachmentScope();authenticated(req,name);
              if(res.destroyed)throw failure('WEBCHAT_REQUEST_ABORTED','提交连接已中断。');
              const metadata={...staged,subject:attachmentSubject,...(input.webHandoff!==undefined?{webHandoff:input.webHandoff}:{})};
              unknown=true;
              let receipt;
              try{receipt=await sender.submit(input.id,input.text,reference,metadata,undefined,input.readingSelection===undefined?undefined:{readingSelection:input.readingSelection});}
              catch(error){if(error.status>=400&&error.status<500)unknown=false;throw error;}
              if(receipt.request_id!==input.id)throw failure('WEBCHAT_RECEIPT_MISMATCH','结果尚未确认，请用原编号查询。',503);
              unknown=false;
              checkAttachmentScope();authenticated(req,name);
              const message=catalog.getUserMessage?.(input.id);
              if(!message?.privateInput||!message.attachments?.length)throw failure('WEBCHAT_RECEIPT_MISMATCH','结果尚未确认，请用原编号查询。',503);
              json(res,200,{message,...receipt});return;
            }finally{
              uploads--;
              if(staged&&!unknown)try{attachmentStore.release(staged.batch);}catch{}
            }
          }
          const value=await body(req);
          if(value&&typeof value==='object'&&!Array.isArray(value)&&value.requestId!==undefined){const requestId=String(value.requestId||''),key=idempotencyKey(req);if(key!==requestId||!UUID.test(requestId)||Object.keys(value).some(field=>!['requestId','text','messageAttachments','readingSelection','draftSnapshotCandidate'].includes(field))||typeof value.text!=='string'||!value.text.trim()||value.text.length>MAX_TEXT||!Array.isArray(value.messageAttachments||[]))throw failure('WEBCHAT_INVALID_MESSAGE','v10 消息须包含一致 requestId、正文、附件与 context candidate。');if(value.readingSelection!==null&&value.readingSelection!==undefined&&(!value.readingSelection||typeof value.readingSelection!=='object'||Array.isArray(value.readingSelection)||Object.keys(value.readingSelection).some(field=>!['selectionToken','editorSessionId'].includes(field))))throw failure('READING_CONTEXT_EXACT_REVISION_REQUIRED','readingSelection 只接受 opaque token/session。');if(value.draftSnapshotCandidate!==null&&value.draftSnapshotCandidate!==undefined&&(!value.draftSnapshotCandidate||typeof value.draftSnapshotCandidate!=='object'||Array.isArray(value.draftSnapshotCandidate)||Object.keys(value.draftSnapshotCandidate).some(field=>!['editorSessionId','draftTitleCandidate','bodyMarkdown','assetIds'].includes(field))))throw failure('DOCUMENT_DRAFT_SNAPSHOT_INVALID_STATE','draft candidate 字段无效。');if(value.readingSelection&&value.draftSnapshotCandidate)throw failure('DOCUMENT_INVALID_QUERY','saved 与 draft context 互斥。');authenticated(req,name);validateAttachmentSource?.();const messageContext={messageAttachments:value.messageAttachments||[],readingSelection:value.readingSelection??null,draftSnapshotCandidate:value.draftSnapshotCandidate??null},ack=await sender.submit(requestId,value.text.trim(),undefined,undefined,attachmentSubject,messageContext);if(ack.request_id!==requestId)throw failure('WEBCHAT_RECEIPT_MISMATCH','消息受理结果尚未确认，将使用原编号恢复。',503);const message=catalog.getUserMessage?.(requestId)||{id:requestId,role:'user',text:value.text.trim(),createdAt:new Date().toISOString(),requestId,status:'accepted',...(ack.readingContext?{readingContext:ack.readingContext}:{})};json(res,200,{message,...ack});return;}
          if(!value||Array.isArray(value)||Object.keys(value).some(key=>!['id','text','readingContext','readingSelection','webHandoff'].includes(key))||typeof value.id!=='string'||!UUID.test(value.id)||typeof value.text!=='string'||!value.text.trim()||value.text.length>MAX_TEXT)throw failure('WEBCHAT_INVALID_MESSAGE','消息须包含请求编号及 1 到 20000 字符正文。');
          let reference;
          try{reference=readingReference(value.readingContext);}catch{throw failure('WEBCHAT_INVALID_MESSAGE','阅读引用只接受有效的artifactId和revision。');}
          const messageContext=value.readingSelection!==undefined?{readingSelection:value.readingSelection}:undefined;
          const text=value.text.trim();
          if(value.webHandoff!==undefined){
            if(!enabled())throw uploadDisabled();
            checkAttachmentScope();authenticated(req,name);
            const receipt=await sender.submit(value.id,text,reference,{subject:attachmentSubject,webHandoff:value.webHandoff});
            checkAttachmentScope();authenticated(req,name);
            const message=catalog.getUserMessage?.(value.id);
            if(receipt.request_id!==value.id||!message?.handoffInput)throw failure('WEBCHAT_RECEIPT_MISMATCH','结果尚未确认，请用原编号查询。',503);
            json(res,200,{message});return;
          }
          // Duplicates compare the normalized original payload before resolving live state.
          const existing=catalog.getUserMessage?.(value.id);
          if(existing&&!messageContext){
            if(existing.privateInput||existing.text!==text||!sameReadingReference(existing.readingContext,reference))throw failure('WEBCHAT_REQUEST_CONFLICT','此请求编号已用于不同正文、阅读版本或附件，请勿更改后重试。',409);
            json(res,200,{message:existing});return;
          }
          if(reference&&!catalog.resolveReadingContext)throw failure('WEBCHAT_ARTIFACT_UNAVAILABLE','阅读引用校验不可用。',503);
          if(reference||messageContext){authenticated(req,name);validateAttachmentSource?.();}
          const readingContext=reference?catalog.resolveReadingContext(reference):undefined;
          const ack=await sender.submit(value.id,text,reference,undefined,attachmentSubject,messageContext);
          if(ack.request_id!==value.id)throw failure('WEBCHAT_RECEIPT_MISMATCH','消息受理结果尚未确认，将使用原编号恢复。',503);
          const message=catalog.getUserMessage?.(value.id)||{id:value.id,role:'user',text,createdAt:new Date().toISOString(),requestId:value.id,status:'accepted',...(readingContext?{readingContext}:{})};
          json(res,200,{message});return;
        }
        throw failure('WEBCHAT_NOT_FOUND','接口不存在或不支持该操作。',404);
      }
      if(req.method!=='GET')throw failure('WEBCHAT_METHOD_DENIED','不支持该操作。',405);
      const artifactPage=/^\/artifacts\/([^/]+)$/.exec(url.pathname);
      const pathname=url.pathname==='/'||artifactPage&&ARTIFACT_ID.test(artifactPage[1])?'index.html':url.pathname.slice(1);
      if(pathname!=='index.html'&&pathname!=='assets/bernard-mark.svg'&&!/^assets\/[A-Za-z0-9_.-]+\.(?:js|css|woff2?)$/.test(pathname))throw failure('WEBCHAT_NOT_FOUND','页面不存在。',404);
      let filename;
      try{
        const root=await realpath(assets);filename=await realpath(resolve(root,pathname));
        if(!filename.startsWith(root+sep)||!(await stat(filename)).isFile())throw Error();
      }catch{throw failure('WEBCHAT_ASSETS_MISSING','Webchat 页面尚未构建，请执行源码根 install.sh。',503);}
      const types={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.woff':'font/woff','.woff2':'font/woff2','.svg':'image/svg+xml'};
      // A cross-site form navigation must send the Webchat Origin. Never send its URL or query.
      if(pathname==='index.html'&&previewSource)res.setHeader('referrer-policy','origin');
      res.writeHead(200,{'content-type':types[extname(filename)]});res.end(await readFile(filename));
    }catch(error){
      const status=Number.isInteger(error.status)&&error.status>=400&&error.status<=599?error.status:500;
      const code=/^(?:WEBCHAT|DOCUMENT|READING_CONTEXT|MESSAGE_REQUEST)_[A-Z_]+$/.test(error.code||'')?error.code:'WEBCHAT_UNAVAILABLE';
      const message=code==='WEBCHAT_UNAVAILABLE'?'暂时无法连接 Bernard，请稍后重试。':error.message;
      if(!res.headersSent)json(res,status,{error:message,code});else res.end();
    }
  });
  server.requestTimeout=15000;server.headersTimeout=10000;server.maxHeadersCount=32;
  return {server,token,instanceName,async close(){if(closing)return;closing=true;for(const id of streams.keys())closeSession(id);await sender.close?.();server.closeAllConnections();await new Promise(resolve=>server.close(()=>resolve()));sessions.clear();await preview?.close();catalog.close?.();}};
}
