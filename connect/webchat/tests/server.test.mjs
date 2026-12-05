import test from 'node:test';
import assert from 'node:assert/strict';
import {request} from 'node:http';
import {createServer as createSocketServer} from 'node:net';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,symlinkSync,renameSync,rmSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createWebchatServer} from '../lib/server.mjs';
import {createBrokerClient} from '../lib/broker-client.mjs';
import {createCatalog} from '../lib/catalog.mjs';

const TOKEN='synthetic-webchat-access-token-000000000';
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(check){const deadline=Date.now()+4000;while(!check()){if(Date.now()>deadline)throw Error('synthetic HTTP deadline');await delay(10);}}
function http(base,path,{method='GET',headers={},value,raw,origin}={}){
  const address=new URL(base),payload=raw??(value===undefined?undefined:JSON.stringify(value));
  const requestHeaders={...(value===undefined?{}:{'content-type':'application/json'}),...headers};
  const selectedOrigin=origin===undefined?(method==='GET'?null:base):origin;
  if(selectedOrigin!==null)requestHeaders.origin=selectedOrigin;
  return new Promise((resolve,reject)=>{
    const req=request({hostname:'127.0.0.1',port:address.port,path,method,headers:requestHeaders},res=>{
      const chunks=[];res.on('data',chunk=>chunks.push(chunk));res.once('end',()=>resolve({status:res.statusCode,headers:res.headers,text:Buffer.concat(chunks).toString('utf8')}));
    });req.once('error',reject);req.end(payload);
  });
}
async function fixture(t,overrides={}){
  const directory=realpathSync(mkdtempSync('/private/tmp/webchat-http-')),assets=join(directory,'public');
  mkdirSync(join(assets,'assets'),{recursive:true});writeFileSync(join(assets,'index.html'),'<!doctype html><title>synthetic chat</title>');
  writeFileSync(join(assets,'assets/client.js'),'console.log("synthetic static asset")');
  const rows=new Map(),calls=[];let senderClosed=0,catalogClosed=0;
  const catalog={listMessages:()=>({messages:[...rows.values()],after:'synthetic-cursor',before:null,hasMore:false}),getUserMessage:id=>rows.get(id)||null,close(){catalogClosed++;}};
  const sender={status:()=>({status:'connected',connected:true}),async submit(id,text){calls.push({id,text});rows.set(id,{id,role:'user',text,requestId:id,status:'accepted',createdAt:'2026-01-01T00:00:00.000Z'});return {request_id:id};},async close(){senderClosed++;}};
  const app=createWebchatServer({catalog,sender,token:TOKEN,instanceId:'synthetic-instance-a',assets,...overrides});
  await new Promise((resolve,reject)=>{app.server.once('error',reject);app.server.listen(0,'127.0.0.1',resolve);});
  const base=`http://127.0.0.1:${app.server.address().port}`;
  t.after(async()=>{await app.close();rmSync(directory,{recursive:true,force:true});});
  const login=async(token=app.token)=>{
    const response=await http(base,'/api/login',{method:'POST',value:{token}});
    return {...response,cookie:response.headers['set-cookie']?.[0]?.split(';')[0]};
  };
  return {app,base,directory,assets,login,rows,calls,http:(path,options)=>http(base,path,options),get closed(){return {sender:senderClosed,catalog:catalogClosed};}};
}

test('authentication requires the exact local origin and exchanges access codes for HttpOnly cookies only',async t=>{
  const f=await fixture(t);
  assert.equal((await f.http('/api/session')).status,401);
  assert.equal((await f.http('/api/session',{headers:{authorization:'Bearer '+TOKEN}})).status,401);
  for(const origin of [null,'null',f.base.replace('http:','https:'),'http://foreign.invalid',f.base.replace('127.0.0.1','localhost')]){
    assert.equal((await f.http('/api/login',{method:'POST',origin,value:{token:TOKEN}})).status,403);
  }
  assert.equal((await f.http('/api/login',{method:'POST',headers:{host:'foreign.invalid'},value:{token:TOKEN}})).status,403);
  assert.equal((await f.login('synthetic-wrong-access-code-000000')).status,401);
  const login=await f.login();assert.equal(login.status,200);assert(login.cookie);assert(!login.text.includes(TOKEN));
  const setCookie=login.headers['set-cookie'][0];assert.match(setCookie,/; HttpOnly;/);assert.match(setCookie,/; SameSite=Strict;/);assert.match(setCookie,/; Path=\//);
  assert(!setCookie.includes(TOKEN));assert.equal(JSON.parse(login.text).instanceId,'synthetic-instance-a');
  const session=await f.http('/api/session',{headers:{cookie:login.cookie}});assert.equal(session.status,200);
  assert.equal(JSON.parse(session.text).instanceName,'Hybrid Super Agent');assert.equal(JSON.parse(login.text).instanceName,undefined);
  const health=await f.http('/api/health',{headers:{cookie:login.cookie}});assert.equal(health.status,200);assert(!health.text.includes(TOKEN));
  const logout=await f.http('/api/logout',{method:'POST',headers:{cookie:login.cookie}});assert.equal(logout.status,200);assert.match(logout.headers['set-cookie'][0],/Max-Age=0/);
  assert.equal((await f.http('/api/session',{headers:{cookie:login.cookie}})).status,401);
});

test('configured display names are JSON-escaped and projected only to the authenticated session response',async t=>{
  for(const instanceName of ['hermia','上海 </script> "quoted" 🚀']){
    const f=await fixture(t,{instanceName}),login=await f.login();
    assert.ok(!login.text.includes(instanceName));
    for(const [path,cookie] of [['/',login.cookie],['/api/health',login.cookie],['/api/messages',login.cookie],['/api/session','']])
      assert.ok(!(await f.http(path,{headers:{cookie}})).text.includes(instanceName));
    assert.equal(JSON.parse((await f.http('/api/session',{headers:{cookie:login.cookie}})).text).instanceName,instanceName);
  }
});

test('invalid instance display names fail before a Webchat listener is created',()=>{
  const catalog={},sender={};
  for(const instanceName of ['', 'x'.repeat(81), 'line\nfeed', '\nwrapped\n', '\twrapped\t', 'bidi\u202ename'])
    assert.throws(()=>createWebchatServer({catalog,sender,token:TOKEN,instanceId:'synthetic',instanceName}));
});

test('sessions cannot be copied between independent instances even when a cookie name is rewritten',async t=>{
  const first=await fixture(t),second=await fixture(t,{token:'synthetic-instance-b-access-token-000000',instanceId:'synthetic-instance-b'});
  const login=await first.login(),other=await second.login();assert.equal(other.status,200);
  assert.equal(JSON.parse(other.text).instanceId,'synthetic-instance-b');
  assert.equal((await second.http('/api/session',{headers:{cookie:login.cookie}})).status,401);
  const forged=other.cookie.split('=')[0]+'='+login.cookie.split('=')[1];
  assert.equal((await second.http('/api/session',{headers:{cookie:forged}})).status,401);
  assert.equal((await second.login(TOKEN)).status,401);
});

test('static paths stay inside the built assets and never reveal access codes or adjacent files',async t=>{
  const f=await fixture(t),secret='SYNTHETIC_ADJACENT_FILE_MUST_NOT_LEAK';
  const outside=join(f.directory,'private.txt');writeFileSync(outside,secret);symlinkSync(outside,join(f.assets,'assets/leak.js'));
  const index=await f.http('/');assert.equal(index.status,200);assert(!index.text.includes(TOKEN));
  assert.equal(index.headers['cache-control'],'no-store');assert.equal(index.headers['referrer-policy'],'no-referrer');
  assert.match(index.headers['content-security-policy'],/script-src 'self'/);assert.match(index.headers['content-security-policy'],/frame-ancestors 'none'/);
  assert.equal((await f.http('/assets/client.js')).status,200);
  const mark=readFileSync(new URL('../frontend/public/assets/bernard-mark.svg',import.meta.url),'utf8');
  writeFileSync(join(f.assets,'assets/bernard-mark.svg'),mark);
  writeFileSync(join(f.assets,'assets/other.svg'),mark);
  const icon=await f.http('/assets/bernard-mark.svg');
  assert.equal(icon.status,200);assert.equal(icon.headers['content-type'],'image/svg+xml');assert.equal(icon.text,mark);
  assert.equal((await f.http('/assets/other.svg')).status,404);
  for(const pathname of ['/../private.txt','/%2e%2e/private.txt','/assets/%2e%2e/%2e%2e/private.txt','/assets/..%2f..%2fprivate.txt','/package.json','/.bernard/config/webchat.json','/assets/leak.js']){
    const response=await f.http(pathname);assert(response.status>=400,pathname);assert(!response.text.includes(secret));assert(!response.text.includes(TOKEN));
  }
  assert.equal((await f.http('/',{headers:{host:'foreign.invalid'}})).status,403);
  assert.equal((await f.http('/',{headers:{origin:'https://foreign.invalid'}})).status,403);
});

test('invalid message bodies, query fields and unsupported control endpoints cannot reach the sender',async t=>{
  const f=await fixture(t),{cookie}=await f.login(),headers={cookie};
  for(const value of [{id:'not-a-uuid',text:'hello'},{id:randomUUID(),text:' '},{id:randomUUID(),text:'x'.repeat(20001)},
    {id:randomUUID(),text:'hello',route:'internal:main'},{id:randomUUID(),text:'hello',executor:'codex-cli'}]){
    assert.equal((await f.http('/api/messages',{method:'POST',headers,value})).status,400);
  }
  assert.equal((await f.http('/api/messages',{method:'POST',headers:{...headers,'content-type':'text/plain'},raw:'invalid'})).status,415);
  assert.equal((await f.http('/api/messages',{method:'POST',headers:{...headers,'content-type':'application/json'},raw:'{bad'})).status,400);
  assert.equal((await f.http('/api/messages',{method:'POST',headers:{...headers,'content-type':'application/json'},raw:'x'.repeat(100000)})).status,413);
  for(const query of ['?route=internal:main','?limit=20&limit=30','?limit=1e2'])assert.equal((await f.http('/api/messages'+query,{headers})).status,400);
  assert.equal((await f.http('/api/native/approve',{method:'POST',headers,value:{approved:true}})).status,404);
  assert.equal(f.calls.length,0);
  const id=randomUUID(),accepted=await f.http('/api/messages',{method:'POST',headers,value:{id,text:'  visible user text  '}});
  assert.equal(accepted.status,200);assert.equal(JSON.parse(accepted.text).message.text,'visible user text');
  const duplicate=await f.http('/api/messages',{method:'POST',headers,value:{id,text:'changed duplicate text'}});
  assert.equal(duplicate.status,409);assert.equal(JSON.parse(duplicate.text).code,'WEBCHAT_REQUEST_CONFLICT');assert.equal(f.calls.length,1);
});

test('document HTTP exposes only stable commands and fails closed on draft candidates',async t=>{
 const documentCalls=[],submissions=[],documents={documents:[{kind:'document',documentId:randomUUID(),revision:1,title:'Alpha',bodyFormat:'markdown',editable:true,origin:'upload'}],nextCursor:null};
 const messageRequests=[];const sender={status:()=>({status:'connected',connected:true}),validateSource(){},async messageRequest(action,requestId){messageRequests.push({action,requestId});return {requestId,dispatchPhase:action==='query'?'frozen':'in_flight',receiptStatus:'unknown'};},async documents(input){documentCalls.push(input);if(input.op==='catalog')return documents;if(input.op==='message-range')return {documentId:randomUUID(),revision:1,title:input.title};if(input.op==='asset-delete')return {documentId:input.documentId,assetId:input.assetId,deleted:true,cleanupStatus:'pending',cleanupError:'EACCES'};return {documentId:input.documentId,revision:2,title:'Saved'};},async submit(id,text,reference,input,subject,messageContext){submissions.push({id,text,reference,input,subject,messageContext});return {request_id:id};},async close(){}};
 const catalog={assertSource(){},listMessages:()=>({messages:[],after:'cursor',before:null,hasMore:false}),listRecentStatuses:()=>[],getUserMessage:id=>({id,role:'user',text:'saved',requestId:id,status:'accepted',createdAt:'2026-01-01T00:00:00.000Z'}),listArtifacts:()=>({artifacts:[],nextCursor:null}),close(){}};
 const f=await fixture(t,{sender,catalog}),{cookie}=await f.login(),headers={cookie};
 const listed=await f.http('/api/document-catalog?limit=10&q=alp',{headers});assert.equal(listed.status,200);assert.equal(documentCalls[0].op,'catalog');assert.equal(documentCalls[0].q,'alp');
 const rangeRequest=randomUUID(),range=await f.http('/api/documents/from-messages',{method:'POST',headers:{...headers,'idempotency-key':rangeRequest},value:{title:'Range',startMessageId:'m1',endMessageId:'m2',messageIds:['m1','m2'],copyImageAssetIds:[]}});assert.equal(range.status,201);assert.equal(documentCalls[1].op,'message-range');assert.equal(documentCalls[1].requestId,rangeRequest);
 const beforeOverride=documentCalls.length,override=await f.http('/api/documents/from-messages',{method:'POST',headers:{...headers,'idempotency-key':randomUUID()},value:{op:'asset-delete',requestId:randomUUID(),documentId:randomUUID(),title:'Range',startMessageId:'m1',endMessageId:'m2',messageIds:['m1','m2'],copyImageAssetIds:[]}});assert.equal(override.status,400);assert.equal(documentCalls.length,beforeOverride);
 const deleted=await f.http(`/api/documents/${documents.documents[0].documentId}/assets/${randomUUID()}`,{method:'DELETE',headers:{...headers,'if-match-document-revision':'1','idempotency-key':randomUUID()}});if(deleted.status!==200)throw Error(deleted.text);assert.deepEqual(JSON.parse(deleted.text).cleanupStatus,'pending');assert.equal(JSON.parse(deleted.text).cleanupError,'EACCES');
 const requestId=randomUUID(),readingSelection={selectionToken:randomUUID(),editorSessionId:null};
 const accepted=await f.http('/api/messages',{method:'POST',headers:{...headers,'idempotency-key':requestId},value:{requestId,text:'saved selection',messageAttachments:[],readingSelection,draftSnapshotCandidate:null}});assert.equal(accepted.status,200);assert.deepEqual(submissions[0].messageContext,{messageAttachments:[],readingSelection,draftSnapshotCandidate:null});
 const badId=randomUUID(),canonical=await f.http('/api/messages',{method:'POST',headers:{...headers,'idempotency-key':badId},value:{requestId:badId,text:'forged',messageAttachments:[],readingSelection:{...readingSelection,revision:1},draftSnapshotCandidate:null}});assert.equal(canonical.status,400);assert.equal(JSON.parse(canonical.text).code,'READING_CONTEXT_EXACT_REVISION_REQUIRED');
 const queried=await f.http('/api/message-requests/'+requestId,{headers});assert.equal(queried.status,200);assert.equal(JSON.parse(queried.text).dispatchPhase,'frozen');const retried=await f.http('/api/message-requests/'+requestId+'/retry',{method:'POST',headers:{...headers,'idempotency-key':requestId}});assert.equal(retried.status,200);assert.equal(JSON.parse(retried.text).dispatchPhase,'in_flight');assert.deepEqual(messageRequests,[{action:'query',requestId},{action:'retry',requestId}]);
 const retryPayload=await f.http('/api/message-requests/'+requestId+'/retry',{method:'POST',headers:{...headers,'idempotency-key':requestId},value:{text:'changed'}});assert.equal(retryPayload.status,400);assert.equal(messageRequests.length,2);
});

test('document asset endpoint streams broker-authorized large files and removes the transfer',async t=>{
 const documentId=randomUUID(),assetId=randomUUID(),transferKey=randomUUID(),bytes=Buffer.alloc(2*1024*1024,0x61);let transferPath;
 const sender={status:()=>({status:'connected',connected:true}),validateSource(){},async documents(input){assert.deepEqual(input,{op:'asset-read',assetId,documentId,revision:1});return{transferKey,transferPath,mimeType:'image/png',byteSize:bytes.length};},async close(){}};
 const catalog={assertSource(){},listMessages:()=>({messages:[],after:'cursor',before:null,hasMore:false}),listRecentStatuses:()=>[],close(){}};
 const f=await fixture(t,{sender,catalog});transferPath=join(f.directory,transferKey);writeFileSync(transferPath,bytes);const{cookie}=await f.login(),response=await f.http(`/api/document-assets/${assetId}?documentId=${documentId}&revision=1`,{headers:{cookie}});assert.equal(response.status,200);assert.equal(Number(response.headers['content-length']),bytes.length);assert.equal(response.text.length,bytes.length);assert.equal(response.headers['x-content-type-options'],'nosniff');const{existsSync}=await import('node:fs');await until(()=>!existsSync(transferPath));assert.equal(existsSync(transferPath),false);
});

test('receipt mismatch and internal failures remain retryable without exposing raw errors; close owns only injected resources',async t=>{
  const f=await fixture(t,{sender:{status:()=>({status:'reconnecting',connected:false}),async submit(){return {request_id:randomUUID()};},async close(){}}}),{cookie}=await f.login();
  const mismatch=await f.http('/api/messages',{method:'POST',headers:{cookie},value:{id:randomUUID(),text:'hello'}});
  assert.equal(mismatch.status,503);assert.equal(JSON.parse(mismatch.text).code,'WEBCHAT_RECEIPT_MISMATCH');
  const g=await fixture(t,{sender:{status:()=>({status:'unavailable',connected:false}),async submit(){throw Error('SYNTHETIC_PRIVATE_INTERNAL_ERROR');},async close(){}}});
  const login=await g.login(),failed=await g.http('/api/messages',{method:'POST',headers:{cookie:login.cookie},value:{id:randomUUID(),text:'hello'}});
  assert.equal(failed.status,500);assert(!failed.text.includes('SYNTHETIC_PRIVATE_INTERNAL_ERROR'));
  const owned=await fixture(t);await owned.app.close();await owned.app.close();assert.deepEqual(owned.closed,{sender:1,catalog:1});
  assert.equal(owned.app.server.listening,false);
});

test('multiple HTTP sessions share one broker connection and a lost HTTP receipt restores the same durable UUID',async t=>{
  const root=realpathSync(mkdtempSync('/private/tmp/webchat-http-broker-')),directory=join(root,'.bernard/agent');mkdirSync(directory,{recursive:true});
  const db=new DatabaseSync(join(directory,'tasks.sqlite'));
  db.exec('CREATE TABLE main_turns(id TEXT PRIMARY KEY,route TEXT,kind TEXT,payload TEXT,status TEXT,created INTEGER,approved INTEGER DEFAULT 0)');
  const socketPath=join(root,'broker.sock'),sockets=new Set();let connections=0,submissions=0;
  const broker=createSocketServer(socket=>{
    connections++;sockets.add(socket);socket.on('error',()=>{});socket.once('close',()=>sockets.delete(socket));
    const lines=createInterface({input:socket});let ready=false;
    lines.on('error',()=>socket.destroy());
    lines.on('line',line=>{
      const frame=JSON.parse(line);if(!ready){assert.equal(frame.op,'conversation');ready=true;socket.write('{"kind":"ready","version":1}\n');return;}
      if(frame.method!=='submit')return;submissions++;
      db.prepare('INSERT OR IGNORE INTO main_turns(id,route,kind,payload,status,created) VALUES(?,?,?,?,?,?)')
        .run(frame.params.request_id,'bridge:web:bernard','user',JSON.stringify({type:'prompt',message:frame.params.text}),'pending',Date.now());
      const timer=setTimeout(()=>{if(!socket.destroyed&&!socket.writableEnded)socket.write(JSON.stringify({kind:'response',id:frame.id,ok:true,data:{request_id:frame.params.request_id}})+'\n');},40);
      socket.once('close',()=>clearTimeout(timer));
    });
  });
  await new Promise((resolve,reject)=>{broker.once('error',reject);broker.listen(socketPath,resolve);});
  const sender=createBrokerClient({loadConfig:()=>({broker_socket:socketPath,project:'bernard',channel:'bridge:web:bernard',ingress_token:'synthetic-private-ingress-token-000000'}),timeout:1000,retryMs:20,maxRetryMs:50});
  const catalog=createCatalog(root),app=await fixture(t,{catalog,sender,instanceId:'synthetic-http-broker-instance'});
  t.after(async()=>{await app.app.close();for(const socket of sockets)socket.destroy();await new Promise(resolve=>broker.close(resolve));db.close();rmSync(root,{recursive:true,force:true});});
  const first=await app.login(),second=await app.login();
  const responses=await Promise.all([first.cookie,second.cookie,first.cookie,second.cookie].map((cookie,index)=>app.http('/api/messages',{method:'POST',headers:{cookie},value:{id:randomUUID(),text:'concurrent '+index}})));
  assert(responses.every(response=>response.status===200));assert.equal(connections,1);assert.equal(submissions,4);
  const id=randomUUID(),abort=new AbortController();
  const lost=fetch(app.base+'/api/messages',{method:'POST',signal:abort.signal,headers:{cookie:first.cookie,origin:app.base,'content-type':'application/json'},body:JSON.stringify({id,text:'original before lost HTTP receipt'})}).catch(error=>error);
  await until(()=>!!db.prepare('SELECT 1 FROM main_turns WHERE id=?').get(id));abort.abort();assert.equal((await lost).name,'AbortError');
  const restored=await app.http('/api/messages',{method:'POST',headers:{cookie:second.cookie},value:{id,text:'changed retry text'}});
  assert.equal(restored.status,409);assert.equal(JSON.parse(restored.text).code,'WEBCHAT_REQUEST_CONFLICT');
  const retried=await app.http('/api/messages',{method:'POST',headers:{cookie:second.cookie},value:{id,text:'original before lost HTTP receipt'}});
  assert.equal(retried.status,200);assert.equal(JSON.parse(retried.text).message.text,'original before lost HTTP receipt');
  assert.equal(db.prepare('SELECT count(*) AS count FROM main_turns WHERE id=?').get(id).count,1);assert.equal(submissions,5);
  const history=await app.http('/api/messages',{headers:{cookie:second.cookie}});assert.equal(JSON.parse(history.text).messages.length,5);
  assert(!history.text.includes('synthetic-private-ingress-token'));
  const filename=join(directory,'tasks.sqlite');renameSync(filename,filename+'.saved');
  const replacement=new DatabaseSync(filename);replacement.close();
  const denied=await app.http('/api/messages',{method:'POST',headers:{cookie:second.cookie},value:{id:randomUUID(),text:'must not enter a replaced instance'}});
  assert.equal(denied.status,409);assert.equal(JSON.parse(denied.text).code,'WEBCHAT_SOURCE_CHANGED');assert.equal(submissions,5);
  await app.app.close();await until(()=>sockets.size===0);assert.equal(broker.listening,true);
});
