import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createServer as createSecureServer} from 'node:https';
import {connect} from 'node:net';
import {mkdtempSync,writeFileSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {WebSocketServer} from 'ws';
import {createAgentSession,DefaultResourceLoader,ModelRuntime,SessionManager,SettingsManager} from '@earendil-works/pi-coding-agent';
import {getApiProvider,registerApiProvider} from '@earendil-works/pi-ai/compat';
import installLLMProxy,{validateLLMProxy} from '../llm-proxy.mjs';

test('proxy config rejects unsupported protocols without echoing credentials',()=>{
 assert.equal(validateLLMProxy(''), '');
 assert.equal(validateLLMProxy('http://127.0.0.1:7897'),'http://127.0.0.1:7897/');
 for(const proxy of ['socks5://user:secret@localhost:7897','not a url','http://localhost/path']){
  assert.throws(()=>validateLLMProxy(proxy),/必须为空或有效/);
 }
});

if(!process.env.BERNARD_TEST_TLS_CERT)test('HTTPS and WSS retain TLS verification through the model proxy',()=>{
 const root=mkdtempSync(join(tmpdir(),'bernard-proxy-tls-'));
 const config=join(root,'cert.cnf'),key=join(root,'key.pem'),cert=join(root,'cert.pem');
 writeFileSync(config,'[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=llm.invalid\n[ext]\nsubjectAltName=DNS:llm.invalid,IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\n');
 execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-config',config,'-keyout',key,'-out',cert],{stdio:'ignore'});
 const env={...process.env,NODE_EXTRA_CA_CERTS:cert,BERNARD_TEST_TLS_KEY:key,BERNARD_TEST_TLS_CERT:cert};
 delete env.NODE_TEST_CONTEXT;
 const output=execFileSync(process.execPath,['--experimental-strip-types','--test',fileURLToPath(import.meta.url)],{env,timeout:30000,encoding:'utf8'});
 assert.match(output,/pass 2/);
});

test('five public SDK providers proxy HTTP and toolkit WebSocket only; empty config is direct and failure never bypasses proxy',async()=>{
 const roles=['bernard','bernard-router','bernard-ihub','bernard-branch','bernard-a2a'];
 let tunneled=0,httpCalls=0,socketCalls=0;
 const connections=new Set();
 const scheme=process.env.BERNARD_TEST_TLS_CERT?'https:':'http:';
 const handleModel=async(req,res)=>{
  httpCalls++;for await(const _ of req){}
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  res.end('data: '+JSON.stringify({id:'synthetic',object:'chat.completion.chunk',choices:[{index:0,delta:{role:'assistant',content:'ok'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
 };
 const model=scheme==='https:'?createSecureServer({key:readFileSync(process.env.BERNARD_TEST_TLS_KEY),cert:readFileSync(process.env.BERNARD_TEST_TLS_CERT)},handleModel):createServer(handleModel);
 const wss=new WebSocketServer({server:model});
 wss.on('connection',ws=>{ws.on('message',()=>{
  socketCalls++;
  const response={id:'synthetic',object:'response',status:'completed',output:[],usage:{input_tokens:1,output_tokens:0,total_tokens:1}};
  ws.send(JSON.stringify({type:'response.created',response:{...response,status:'in_progress'}}));
  ws.send(JSON.stringify({type:'response.completed',response}));
 });});
 const proxy=createServer();
 proxy.on('connect',(_req,socket,head)=>{
  tunneled++;
  const remote=connect(model.address().port,'127.0.0.1',()=>{
   socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
   if(head.length)remote.write(head);socket.pipe(remote);remote.pipe(socket);
  });
  for(const s of [socket,remote]){connections.add(s);s.on('close',()=>connections.delete(s));s.on('error',()=>{socket.destroy();remote.destroy();});}
 });
 await new Promise(r=>model.listen(0,'127.0.0.1',r));
 await new Promise(r=>proxy.listen(0,'127.0.0.1',r));
 const root=mkdtempSync(join(tmpdir(),'bernard-proxy-'));
 const before=process.env.BERNARD_LLM_PROXY;
 const responseBase=getApiProvider('openai-responses');
 try{
  // Load unmodified Toolkit through Pi's supported extension loader, then use
  // its exported transport factory to exercise its optional WebSocket path.
  // The direct factory is loaded with the same TypeScript loader shipped by Pi.
  const {createJiti}=await import('jiti');
  const {createResponsesWebSocketProvider}=await createJiti(import.meta.url).import(new URL('../../../node_modules/pi-openai-toolkit/src/responses-websocket/transport.ts',import.meta.url).pathname);
  registerApiProvider(createResponsesWebSocketProvider(responseBase,true),'bernard-proxy-test');
  async function exercise(api,proxyUrl,baseUrl){
   process.env.BERNARD_LLM_PROXY=proxyUrl;
   const models=join(root,'models.json');
   writeFileSync(models,JSON.stringify({providers:Object.fromEntries(roles.map(role=>[role,{api,baseUrl,apiKey:'synthetic',models:[{id:'gpt-synthetic',reasoning:false,input:['text'],contextWindow:32000,maxTokens:128}]}]))}));
   const runtime=await ModelRuntime.create({modelsPath:models,authPath:join(root,'auth.json'),allowModelNetwork:false,refreshOnCreate:false});
   const resourceLoader=new DefaultResourceLoader({cwd:root,agentDir:root,noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,
    settingsManager:SettingsManager.inMemory({}),extensionFactories:[installLLMProxy]});
   await resourceLoader.reload();
   const {session}=await createAgentSession({cwd:root,agentDir:root,modelRuntime:runtime,model:runtime.getModel(roles[0],'gpt-synthetic'),
    resourceLoader,sessionManager:SessionManager.inMemory(root),settingsManager:SettingsManager.inMemory({}),tools:[]});
   try{
    await session.bindExtensions({mode:'json'});
    for(const role of roles){
     const result=await runtime.completeSimple(runtime.getModel(role,'gpt-synthetic'),{messages:[{role:'user',content:[{type:'text',text:'hello'}],timestamp:Date.now()}]},
      {transport:'websocket',maxTokens:32,signal:AbortSignal.timeout(5000)});
     assert.equal(result.stopReason,'stop',role+': '+result.errorMessage+JSON.stringify({api,tunneled,httpCalls,socketCalls}));
    }
   }finally{session.dispose();}
  }
  const proxyUrl='http://127.0.0.1:'+proxy.address().port;
  await exercise('openai-completions',proxyUrl,scheme+'//llm.invalid/v1');
  assert.equal(httpCalls,roles.length);assert(tunneled>=1);
  const start=tunneled;
  await exercise('openai-responses',proxyUrl,scheme+'//llm.invalid/v1');
  assert.equal(socketCalls,roles.length);assert(tunneled>=start+roles.length);
  const unrelatedStart=tunneled,originalFetch=globalThis.fetch;
  await globalThis.fetch(scheme+'//127.0.0.1:'+model.address().port+'/im');
  const socket=new globalThis.WebSocket((scheme==='https:'?'wss:':'ws:')+'//127.0.0.1:'+model.address().port+'/mcp');
  await new Promise((resolve,reject)=>{socket.once('open',resolve);socket.once('error',reject);});socket.terminate();
  assert.equal(globalThis.fetch,originalFetch);assert.equal(tunneled,unrelatedStart);
  const directStart=tunneled;
  await exercise('openai-completions','',scheme+'//127.0.0.1:'+model.address().port+'/v1');
  await exercise('openai-responses','',scheme+'//127.0.0.1:'+model.address().port+'/v1');
  assert.equal(tunneled,directStart);
  // Non-model traffic retains the process's original fetch, even during an
  // asynchronous model operation; no global network dispatcher is replaced.
  await globalThis.fetch(scheme+'//127.0.0.1:'+model.address().port+'/im');
  assert.equal(globalThis.fetch,originalFetch);assert.equal(tunneled,directStart);
  const httpBeforeFailure=httpCalls;
  await assert.rejects(exercise('openai-completions','http://127.0.0.1:1',scheme+'//127.0.0.1:'+model.address().port+'/v1'));
  assert.equal(httpCalls,httpBeforeFailure);
  const socketBeforeFailure=socketCalls;
  await assert.rejects(exercise('openai-responses','http://127.0.0.1:1',scheme+'//127.0.0.1:'+model.address().port+'/v1'));
  assert.equal(httpCalls,httpBeforeFailure);assert.equal(socketCalls,socketBeforeFailure);
 }finally{
  if(before===undefined)delete process.env.BERNARD_LLM_PROXY;else process.env.BERNARD_LLM_PROXY=before;
  registerApiProvider(responseBase);
  for(const socket of wss.clients)socket.terminate();for(const socket of connections)socket.destroy();
  model.closeAllConnections();proxy.closeAllConnections();
  await Promise.all([new Promise(r=>model.close(r)),new Promise(r=>proxy.close(r))]);
 }
});
