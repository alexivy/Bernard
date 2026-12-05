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
import installLLMProxy,{modelFetch,validateLLMProxy} from '../llm-proxy.mjs';

test('proxy config rejects unsupported protocols without echoing credentials',()=>{
 assert.equal(validateLLMProxy(''), '');
 assert.equal(validateLLMProxy('http://127.0.0.1:7897'),'http://127.0.0.1:7897/');
 for(const proxy of ['socks5://user:secret@localhost:7897','not a url','http://localhost/path']){
  assert.throws(()=>validateLLMProxy(proxy),/必须为空或有效/);
 }
});

test('model HTTP requests never replay POST bodies across redirects',async()=>{
 let targetCalls=0,targetBody='';
 const target=createServer(async(req,res)=>{targetCalls++;for await(const chunk of req)targetBody+=chunk;res.end('unexpected');});
 await new Promise(resolve=>target.listen(0,'127.0.0.1',resolve));
 const redirect=createServer(async(req,res)=>{for await(const _ of req){};res.writeHead(307,{location:`http://127.0.0.1:${target.address().port}/target`});res.end();});
 await new Promise(resolve=>redirect.listen(0,'127.0.0.1',resolve));
 try{
  await assert.rejects(modelFetch('')(`http://127.0.0.1:${redirect.address().port}/model`,{method:'POST',body:'SENSITIVE_MODEL_BODY'}));
  assert.equal(targetCalls,0);assert.equal(targetBody,'');
 }finally{
  redirect.closeAllConnections();target.closeAllConnections();
  await Promise.all([new Promise(resolve=>redirect.close(resolve)),new Promise(resolve=>target.close(resolve))]);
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
 assert.match(output,/pass 4/);
});

test('two public SDK providers proxy HTTP and toolkit WebSocket only; empty config is direct and failure never bypasses proxy',async()=>{
 const roles=['bernard','bernard-branch'];
 let tunneled=0,httpCalls=0,anthropicCalls=0,googleCalls=0,socketCalls=0;
 const connections=new Set();
 const scheme=process.env.BERNARD_TEST_TLS_CERT?'https:':'http:';
 const handleModel=async(req,res)=>{
  for await(const _ of req){}
  const url=req.url||'';
  if(url.includes('/v1/messages')){
   anthropicCalls++;
   res.writeHead(200,{'Content-Type':'text/event-stream'});
   res.end([
    'event: message_start\ndata: '+JSON.stringify({type:'message_start',message:{id:'msg_1',type:'message',role:'assistant',model:'claude-synthetic',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:1,output_tokens:0}}}),
    'event: content_block_start\ndata: '+JSON.stringify({type:'content_block_start',index:0,content_block:{type:'text',text:''}}),
    'event: content_block_delta\ndata: '+JSON.stringify({type:'content_block_delta',index:0,delta:{type:'text_delta',text:'ok'}}),
    'event: content_block_stop\ndata: '+JSON.stringify({type:'content_block_stop',index:0}),
    'event: message_delta\ndata: '+JSON.stringify({type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:1}}),
    'event: message_stop\ndata: '+JSON.stringify({type:'message_stop'}),
   ].join('\n\n')+'\n\n');
   return;
  }
  if(url.includes(':streamGenerateContent')){
   googleCalls++;
   res.writeHead(200,{'Content-Type':'text/event-stream'});
   res.end('data: '+JSON.stringify({candidates:[{content:{role:'model',parts:[{text:'ok'}]},finishReason:'STOP'}],usageMetadata:{promptTokenCount:1,candidatesTokenCount:1,totalTokenCount:2}})+'\n\n');
   return;
  }
  httpCalls++;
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
  await exercise('anthropic-messages',proxyUrl,scheme+'//llm.invalid');
  assert.equal(anthropicCalls,roles.length);
  await exercise('google-generative-ai',proxyUrl,scheme+'//llm.invalid/v1beta');
  assert.equal(googleCalls,roles.length);
  const unrelatedStart=tunneled,originalFetch=globalThis.fetch;
  await globalThis.fetch(scheme+'//127.0.0.1:'+model.address().port+'/im');
  const socket=new globalThis.WebSocket((scheme==='https:'?'wss:':'ws:')+'//127.0.0.1:'+model.address().port+'/mcp');
  await new Promise((resolve,reject)=>{socket.once('open',resolve);socket.once('error',reject);});socket.terminate();
  assert.equal(globalThis.fetch,originalFetch);assert.equal(tunneled,unrelatedStart);
  const directStart=tunneled;
  await exercise('openai-completions','',scheme+'//127.0.0.1:'+model.address().port+'/v1');
  await exercise('openai-responses','',scheme+'//127.0.0.1:'+model.address().port+'/v1');
  await exercise('anthropic-messages','',scheme+'//127.0.0.1:'+model.address().port);
  await exercise('google-generative-ai','',scheme+'//127.0.0.1:'+model.address().port+'/v1beta');
  assert.equal(tunneled,directStart);
  assert.equal(anthropicCalls,roles.length*2);
  assert.equal(googleCalls,roles.length*2);
  // Non-model traffic retains the process's original fetch behavior, even during
  // an asynchronous model operation; no global network dispatcher is replaced.
  await globalThis.fetch(scheme+'//127.0.0.1:'+model.address().port+'/im');
  assert.equal(globalThis.fetch,originalFetch);assert.equal(tunneled,directStart);
  const httpBeforeFailure=httpCalls,anthropicBeforeFailure=anthropicCalls,googleBeforeFailure=googleCalls;
  await assert.rejects(exercise('openai-completions','http://127.0.0.1:1',scheme+'//127.0.0.1:'+model.address().port+'/v1'));
  assert.equal(httpCalls,httpBeforeFailure);
  const socketBeforeFailure=socketCalls;
  await assert.rejects(exercise('openai-responses','http://127.0.0.1:1',scheme+'//127.0.0.1:'+model.address().port+'/v1'));
  assert.equal(httpCalls,httpBeforeFailure);assert.equal(socketCalls,socketBeforeFailure);
  await assert.rejects(exercise('anthropic-messages','http://127.0.0.1:1',scheme+'//127.0.0.1:'+model.address().port));
  assert.equal(anthropicCalls,anthropicBeforeFailure);
  await assert.rejects(exercise('google-generative-ai','http://127.0.0.1:1',scheme+'//127.0.0.1:'+model.address().port+'/v1beta'));
  assert.equal(googleCalls,googleBeforeFailure);
 }finally{
  if(before===undefined)delete process.env.BERNARD_LLM_PROXY;else process.env.BERNARD_LLM_PROXY=before;
  registerApiProvider(responseBase);
  for(const socket of wss.clients)socket.terminate();for(const socket of connections)socket.destroy();
  model.closeAllConnections();proxy.closeAllConnections();
  await Promise.all([new Promise(r=>model.close(r)),new Promise(r=>proxy.close(r))]);
 }
});

test('google-generative-ai scoped fetch isolates concurrent non-model fetch and blocks redirects',async()=>{
 let releaseGoogle,googleArrived;
 const arrived=new Promise(r=>{googleArrived=r;});
 const hold=new Promise(r=>{releaseGoogle=r;});
 let redirectedCalls=0;
 const server=createServer(async(req,res)=>{
  for await(const _ of req){}
  if((req.url||'').includes('/redirect/')){
   res.writeHead(307,{location:`http://127.0.0.1:${server.address().port}/target`});
   res.end();return;
  }
  if(req.url==='/target'){redirectedCalls++;res.end('unexpected');return;}
  if(req.url==='/im'){res.writeHead(200);res.end('im-ok');return;}
  if((req.url||'').includes(':streamGenerateContent')){
   googleArrived();await hold;
   res.writeHead(200,{'Content-Type':'text/event-stream'});
   res.end('data: '+JSON.stringify({candidates:[{content:{role:'model',parts:[{text:'google-ok'}]},finishReason:'STOP'}],usageMetadata:{promptTokenCount:1,candidatesTokenCount:1,totalTokenCount:2}})+'\n\n');
   return;
  }
  res.writeHead(404);res.end();
 });
 const proxy=createServer();
 let tunneled=0;
 proxy.on('connect',(_req,socket,head)=>{
  tunneled++;
  const remote=connect(server.address().port,'127.0.0.1',()=>{
   socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
   if(head.length)remote.write(head);socket.pipe(remote);remote.pipe(socket);
  });
  for(const s of [socket,remote])s.on('error',()=>{socket.destroy();remote.destroy();});
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 await new Promise(r=>proxy.listen(0,'127.0.0.1',r));
 const root=mkdtempSync(join(tmpdir(),'bernard-google-proxy-'));
 const before=process.env.BERNARD_LLM_PROXY;
 try{
  const proxyUrl='http://127.0.0.1:'+proxy.address().port;
  process.env.BERNARD_LLM_PROXY=proxyUrl;
  const models=join(root,'models.json');
  writeFileSync(models,JSON.stringify({providers:{bernard:{api:'google-generative-ai',baseUrl:'http://llm.invalid/v1beta',apiKey:'synthetic',models:[{id:'gemini-synthetic',reasoning:false,input:['text'],contextWindow:32000,maxTokens:128}]}}}));
  const runtime=await ModelRuntime.create({modelsPath:models,authPath:join(root,'auth.json'),allowModelNetwork:false,refreshOnCreate:false});
  const resourceLoader=new DefaultResourceLoader({cwd:root,agentDir:root,noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,
   settingsManager:SettingsManager.inMemory({}),extensionFactories:[installLLMProxy]});
  await resourceLoader.reload();
  const {session}=await createAgentSession({cwd:root,agentDir:root,modelRuntime:runtime,model:runtime.getModel('bernard','gemini-synthetic'),
   resourceLoader,sessionManager:SessionManager.inMemory(root),settingsManager:SettingsManager.inMemory({}),tools:[]});
  try{
   await session.bindExtensions({mode:'json'});
   const pending=runtime.completeSimple(runtime.getModel('bernard','gemini-synthetic'),{messages:[{role:'user',content:[{type:'text',text:'hello'}],timestamp:Date.now()}]},{maxTokens:32,signal:AbortSignal.timeout(5000)});
   await arrived;
   const tunnelsWhileRunning=tunneled;
   // Non-model fetch running concurrently must not enter the proxied LLM scope.
   const imRes=await globalThis.fetch(`http://127.0.0.1:${server.address().port}/im`);
   assert.equal(await imRes.text(),'im-ok');
   assert.equal(tunneled,tunnelsWhileRunning);
   releaseGoogle();
   const result=await pending;
   assert.equal(result.stopReason,'stop',result.errorMessage);
   assert.equal(result.content.find(c=>c.type==='text')?.text,'google-ok');
  }finally{session.dispose();}
  // Redirect protection also applies to google-generative-ai.
  process.env.BERNARD_LLM_PROXY='';
  writeFileSync(models,JSON.stringify({providers:{bernard:{api:'google-generative-ai',baseUrl:`http://127.0.0.1:${server.address().port}/redirect/v1beta`,apiKey:'synthetic',models:[{id:'gemini-synthetic',reasoning:false,input:['text'],contextWindow:32000,maxTokens:128}]}}}));
  const redirectRuntime=await ModelRuntime.create({modelsPath:models,authPath:join(root,'auth.json'),allowModelNetwork:false,refreshOnCreate:false});
  const redirectLoader=new DefaultResourceLoader({cwd:root,agentDir:root,noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,
   settingsManager:SettingsManager.inMemory({}),extensionFactories:[installLLMProxy]});
  await redirectLoader.reload();
  const {session:redirectSession}=await createAgentSession({cwd:root,agentDir:root,modelRuntime:redirectRuntime,model:redirectRuntime.getModel('bernard','gemini-synthetic'),
   resourceLoader:redirectLoader,sessionManager:SessionManager.inMemory(root),settingsManager:SettingsManager.inMemory({}),tools:[]});
  try{
   await redirectSession.bindExtensions({mode:'json'});
   const res=await redirectRuntime.completeSimple(redirectRuntime.getModel('bernard','gemini-synthetic'),{messages:[{role:'user',content:[{type:'text',text:'SENSITIVE'}],timestamp:Date.now()}]},{maxTokens:32,signal:AbortSignal.timeout(5000)});
   assert.equal(res.stopReason,'error');
   assert.equal(redirectedCalls,0);
  }finally{redirectSession.dispose();}
 }finally{
  if(before===undefined)delete process.env.BERNARD_LLM_PROXY;else process.env.BERNARD_LLM_PROXY=before;
  server.closeAllConnections();proxy.closeAllConnections();
  await Promise.all([new Promise(r=>server.close(r)),new Promise(r=>proxy.close(r))]);
 }
});
