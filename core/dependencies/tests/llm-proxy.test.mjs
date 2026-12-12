import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createServer as createSecureServer} from 'node:https';
import {connect} from 'node:net';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFile,execFileSync} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {WebSocketServer} from 'ws';
import {applyNodeLLMProxyEnv,validateLLMProxy} from '../model-proxy.mjs';

const execFileAsync=promisify(execFile);
const repoRoot=fileURLToPath(new URL('../../../',import.meta.url));
const toolkitTransportUrl=new URL('../../../node_modules/pi-openai-toolkit/src/responses-websocket/transport.ts',import.meta.url).href;

test('proxy config rejects unsupported protocols without echoing credentials',()=>{
 assert.equal(validateLLMProxy(''),'');
 assert.equal(validateLLMProxy('http://127.0.0.1:7897'),'http://127.0.0.1:7897/');
 for(const proxy of ['socks5://user:secret@localhost:7897','not a url','http://localhost/path']){
  assert.throws(()=>validateLLMProxy(proxy),/必须为空或有效/);
 }
});

test('applyNodeLLMProxyEnv maps BERNARD_LLM_PROXY, honors explicit host NODE_USE_ENV_PROXY=1, and isolates stray proxies',()=>{
 const explicit=applyNodeLLMProxyEnv({
  PATH:'/usr/bin',
  BERNARD_LLM_PROXY:'http://127.0.0.1:7897',
  ALL_PROXY:'socks5://stale.invalid:1080',
  NO_PROXY:'*',
 });
 assert.equal(explicit.NODE_USE_ENV_PROXY,'1');
 assert.equal(explicit.HTTP_PROXY,'http://127.0.0.1:7897/');
 assert.equal(explicit.HTTPS_PROXY,'http://127.0.0.1:7897/');
 assert.equal(explicit.http_proxy,'http://127.0.0.1:7897/');
 assert.equal(explicit.https_proxy,'http://127.0.0.1:7897/');
 assert.equal(explicit.NO_PROXY,'127.0.0.1,localhost,::1');
 assert.equal(explicit.no_proxy,'127.0.0.1,localhost,::1');
 assert.equal(explicit.ALL_PROXY,undefined);

 const inherited=applyNodeLLMProxyEnv({
  PATH:'/usr/bin',
  BERNARD_LLM_PROXY:'',
  NODE_USE_ENV_PROXY:'1',
  HTTP_PROXY:'http://127.0.0.1:7898',
  HTTPS_PROXY:'http://127.0.0.1:7898',
  NO_PROXY:'10.0.0.1,localhost',
 });
 assert.equal(inherited.NODE_USE_ENV_PROXY,'1');
 assert.equal(inherited.HTTP_PROXY,'http://127.0.0.1:7898');
 assert.equal(inherited.HTTPS_PROXY,'http://127.0.0.1:7898');
 assert.equal(inherited.NO_PROXY,'10.0.0.1,localhost,127.0.0.1,::1');
 assert.equal(inherited.no_proxy,'10.0.0.1,localhost,127.0.0.1,::1');

 const direct=applyNodeLLMProxyEnv({
  PATH:'/usr/bin',
  BERNARD_LLM_PROXY:'',
  HTTP_PROXY:'http://stray.invalid:1',
  HTTPS_PROXY:'http://stray.invalid:1',
  ALL_PROXY:'http://stray.invalid:1',
  NO_PROXY:'*',
 });
 assert.equal(direct.NODE_USE_ENV_PROXY,undefined);
 for(const key of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','http_proxy','https_proxy','all_proxy','no_proxy']){
  assert.equal(direct[key],undefined,key);
 }
});

async function runPiChild(scriptSource,payload,env){
 const {stdout}=await execFileAsync(process.execPath,['--experimental-strip-types','--input-type=module','-e',scriptSource],{
  cwd:repoRoot,
  env:{...env,BERNARD_TEST_PAYLOAD:JSON.stringify(payload)},
  timeout:30000,
  encoding:'utf8',
 });
 const lines=stdout.trim().split('\n').filter(Boolean);
 return JSON.parse(lines.at(-1)||'{}');
}

const piProbeSource=`
import {restoreNodeEnvProxy} from './core/dependencies/model-proxy.mjs';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createAgentSession,DefaultResourceLoader,ModelRuntime,SessionManager,SettingsManager} from '@earendil-works/pi-coding-agent';
import {getApiProvider,registerApiProvider} from '@earendil-works/pi-ai/compat';
import {createJiti} from 'jiti';

restoreNodeEnvProxy();

const payload=JSON.parse(process.env.BERNARD_TEST_PAYLOAD||'{}');
const responseBase=getApiProvider('openai-responses');
const {createResponsesWebSocketProvider}=await createJiti(import.meta.url).import(payload.toolkitTransportUrl);
registerApiProvider(createResponsesWebSocketProvider(responseBase,true),'bernard-proxy-test');

const results=[];
for(const item of payload.cases){
 const modelsPath=join(payload.workDir,'models-'+item.tag+'.json');
 writeFileSync(modelsPath,JSON.stringify({providers:Object.fromEntries(payload.roles.map(role=>[role,{
  api:item.api,baseUrl:item.baseUrl,apiKey:'synthetic',
  ...(item.api==='google-interactions'?{authHeader:true}:{}),
  models:[{id:'gpt-synthetic',reasoning:false,input:['text'],contextWindow:32000,maxTokens:128}],
 }]))}));
 const runtime=await ModelRuntime.create({modelsPath,authPath:join(payload.workDir,'auth.json'),allowModelNetwork:false,refreshOnCreate:false});
 const resourceLoader=new DefaultResourceLoader({
  cwd:payload.workDir,agentDir:payload.workDir,noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,
  settingsManager:SettingsManager.inMemory({}),
 });
 await resourceLoader.reload();
 const {session}=await createAgentSession({
  cwd:payload.workDir,agentDir:payload.workDir,modelRuntime:runtime,model:runtime.getModel(payload.roles[0],'gpt-synthetic'),
  resourceLoader,sessionManager:SessionManager.inMemory(payload.workDir),settingsManager:SettingsManager.inMemory({}),tools:[],
 });
 try{
  await session.bindExtensions({mode:'json'});
  for(const role of payload.roles){
   const res=await runtime.completeSimple(
    runtime.getModel(role,'gpt-synthetic'),
    {messages:[{role:'user',content:[{type:'text',text:'hello'}],timestamp:Date.now()}]},
    {transport:'websocket',maxTokens:32,signal:AbortSignal.timeout(5000)},
   );
   results.push({tag:item.tag,api:item.api,role,stopReason:res.stopReason,errorMessage:res.errorMessage||''});
  }
 }finally{session.dispose();}
}
let loopbackStatus=0;
if(payload.loopbackUrl){
 const res=await fetch(payload.loopbackUrl);
 loopbackStatus=res.status;
}
console.log(JSON.stringify({results,loopbackStatus}));
`;

if(!process.env.BERNARD_TEST_TLS_CERT)test('HTTPS and WSS retain TLS verification through Node native env proxy',()=>{
 const root=mkdtempSync(join(tmpdir(),'bernard-proxy-tls-'));
 try{
  const config=join(root,'cert.cnf'),key=join(root,'key.pem'),cert=join(root,'cert.pem');
  writeFileSync(config,'[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=llm.invalid\n[ext]\nsubjectAltName=DNS:llm.invalid,DNS:generativelanguage.googleapis.com,DNS:oauth2.googleapis.com,IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\n');
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-config',config,'-keyout',key,'-out',cert],{stdio:'ignore'});
  const env={...process.env,NODE_EXTRA_CA_CERTS:cert,BERNARD_TEST_TLS_KEY:key,BERNARD_TEST_TLS_CERT:cert};
  delete env.NODE_TEST_CONTEXT;
  const output=execFileSync(process.execPath,['--experimental-strip-types','--test',fileURLToPath(import.meta.url)],{env,timeout:60000,encoding:'utf8'});
  assert.match(output,/pass 4/);
 }finally{
  rmSync(root,{recursive:true,force:true});
 }
});

test('Node native env proxy routes all Pi providers (HTTP + toolkit WS), honors NO_PROXY loopback, direct mode, and fails closed',async()=>{
 const roles=['bernard','bernard-branch'];
 let tunneled=0,httpCalls=0,anthropicCalls=0,googleCalls=0,googleInteractionsCalls=0,socketCalls=0,loopbackCalls=0;
 const connections=new Set();
 const scheme=process.env.BERNARD_TEST_TLS_CERT?'https:':'http:';
 const handleModel=async(req,res)=>{
  for await(const _ of req){}
  const url=req.url||'';
  if(url==='/loopback-check'){
   loopbackCalls++;
   res.writeHead(200);
   res.end('ok');
   return;
  }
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
  if(url.includes('/interactions:createPerUserQuota')){
   assert.equal(req.headers.authorization,'Bearer synthetic');
   googleInteractionsCalls++;
   res.writeHead(200,{'Content-Type':'text/event-stream'});
   res.end([
    'data: '+JSON.stringify({event_type:'step.start',index:0,step:{type:'model_output'}}),
    'data: '+JSON.stringify({event_type:'step.delta',index:0,delta:{type:'text',text:'ok'}}),
    'data: '+JSON.stringify({event_type:'step.stop',index:0}),
    'data: '+JSON.stringify({event_type:'interaction.completed',interaction:{id:'int_1',status:'completed',usage:{total_input_tokens:1,total_output_tokens:1,total_tokens:2}}}),
    'data: [DONE]',
   ].join('\n\n')+'\n\n');
   return;
  }
  httpCalls++;
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  res.end('data: '+JSON.stringify({id:'synthetic',object:'chat.completion.chunk',choices:[{index:0,delta:{role:'assistant',content:'ok'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
 };
 const model=scheme==='https:'
  ?createSecureServer({key:readFileSync(process.env.BERNARD_TEST_TLS_KEY),cert:readFileSync(process.env.BERNARD_TEST_TLS_CERT)},handleModel)
  :createServer(handleModel);
 const wss=new WebSocketServer({server:model});
 wss.on('connection',ws=>{
  ws.on('message',()=>{
   socketCalls++;
   const response={id:'synthetic',object:'response',status:'completed',output:[],usage:{input_tokens:1,output_tokens:0,total_tokens:1}};
   ws.send(JSON.stringify({type:'response.created',response:{...response,status:'in_progress'}}));
   ws.send(JSON.stringify({type:'response.completed',response}));
  });
 });
 const proxy=createServer();
 proxy.on('connect',(_req,socket,head)=>{
  tunneled++;
  const remote=connect(model.address().port,'127.0.0.1',()=>{
   socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
   if(head.length)remote.write(head);
   socket.pipe(remote);remote.pipe(socket);
  });
  for(const s of [socket,remote]){connections.add(s);s.on('close',()=>connections.delete(s));s.on('error',()=>{socket.destroy();remote.destroy();});}
 });
 await new Promise(r=>model.listen(0,'127.0.0.1',r));
 await new Promise(r=>proxy.listen(0,'127.0.0.1',r));
 const root=mkdtempSync(join(tmpdir(),'bernard-node-env-proxy-'));
 const baseEnv={PATH:process.env.PATH,...(process.env.NODE_EXTRA_CA_CERTS?{NODE_EXTRA_CA_CERTS:process.env.NODE_EXTRA_CA_CERTS}:{})};
 const proxyUrl='http://127.0.0.1:'+proxy.address().port;
 const proxiedCases=[
  {tag:'completions',api:'openai-completions',baseUrl:scheme+'//llm.invalid/v1'},
  {tag:'responses',api:'openai-responses',baseUrl:scheme+'//llm.invalid/v1'},
  {tag:'anthropic',api:'anthropic-messages',baseUrl:scheme+'//llm.invalid'},
  {tag:'google',api:'google-generative-ai',baseUrl:scheme+'//llm.invalid/v1beta'},
  {tag:'interactions',api:'google-interactions',baseUrl:scheme+'//llm.invalid/v1beta'},
 ];
 try{
  // 1. Explicit BERNARD_LLM_PROXY via applyNodeLLMProxyEnv: all 5 APIs tunnel over proxy, loopback bypasses via NO_PROXY.
  const out1=await runPiChild(piProbeSource,{
   workDir:root,roles,toolkitTransportUrl,cases:proxiedCases,
   loopbackUrl:`${scheme}//127.0.0.1:${model.address().port}/loopback-check`,
  },applyNodeLLMProxyEnv({...baseEnv,BERNARD_LLM_PROXY:proxyUrl}));
  for(const r of out1.results)assert.equal(r.stopReason,'stop',JSON.stringify(r));
  assert.equal(out1.loopbackStatus,200);
  assert.equal(loopbackCalls,1);
  assert.equal(httpCalls,roles.length);
  assert.equal(socketCalls,roles.length);
  assert.equal(anthropicCalls,roles.length);
  assert.equal(googleCalls,roles.length);
  assert.equal(googleInteractionsCalls,roles.length);
  assert(tunneled>=1+roles.length,`expected pooled HTTP tunnel + ${roles.length} WS tunnels, got ${tunneled}`);

  // 2. Inherited host NODE_USE_ENV_PROXY=1 (with blank BERNARD_LLM_PROXY) also tunnels cleanly.
  const tunneledBeforeInherited=tunneled;
  const out2=await runPiChild(piProbeSource,{
   workDir:root,roles:['bernard'],toolkitTransportUrl,
   cases:[{tag:'inh',api:'openai-completions',baseUrl:scheme+'//llm.invalid/v1'}],
  },applyNodeLLMProxyEnv({...baseEnv,BERNARD_LLM_PROXY:'',NODE_USE_ENV_PROXY:'1',HTTP_PROXY:proxyUrl,HTTPS_PROXY:proxyUrl}));
  assert.equal(out2.results[0].stopReason,'stop',JSON.stringify(out2.results[0]));
  assert(tunneled>tunneledBeforeInherited);

  // 3. Direct mode (blank BERNARD_LLM_PROXY, no NODE_USE_ENV_PROXY=1): stray HTTPS_PROXY is stripped and direct connects succeed.
  const tunneledBeforeDirect=tunneled;
  const directCases=[
   {tag:'d-completions',api:'openai-completions',baseUrl:`${scheme}//127.0.0.1:${model.address().port}/v1`},
   {tag:'d-responses',api:'openai-responses',baseUrl:`${scheme}//127.0.0.1:${model.address().port}/v1`},
   {tag:'d-anthropic',api:'anthropic-messages',baseUrl:`${scheme}//127.0.0.1:${model.address().port}`},
   {tag:'d-google',api:'google-generative-ai',baseUrl:`${scheme}//127.0.0.1:${model.address().port}/v1beta`},
   {tag:'d-interactions',api:'google-interactions',baseUrl:`${scheme}//127.0.0.1:${model.address().port}/v1beta`},
  ];
  const out3=await runPiChild(piProbeSource,{
   workDir:root,roles,toolkitTransportUrl,cases:directCases,
  },applyNodeLLMProxyEnv({...baseEnv,BERNARD_LLM_PROXY:'',HTTPS_PROXY:'http://127.0.0.1:1',HTTP_PROXY:'http://127.0.0.1:1'}));
  for(const r of out3.results)assert.equal(r.stopReason,'stop',JSON.stringify(r));
  assert.equal(tunneled,tunneledBeforeDirect);

  // 4. Unreachable proxy fails closed for non-loopback targets (no silent direct bypass).
  const out4=await runPiChild(piProbeSource,{
   workDir:root,roles:['bernard'],toolkitTransportUrl,cases:proxiedCases,
  },applyNodeLLMProxyEnv({...baseEnv,BERNARD_LLM_PROXY:'http://127.0.0.1:1'}));
  for(const r of out4.results)assert.equal(r.stopReason,'error',JSON.stringify(r));
 }finally{
  rmSync(root,{recursive:true,force:true});
  for(const socket of wss.clients)socket.terminate();
  for(const socket of connections)socket.destroy();
  model.closeAllConnections();proxy.closeAllConnections();
  await Promise.all([new Promise(r=>model.close(r)),new Promise(r=>proxy.close(r))]);
 }
});

test('builtin google-ai-ultra OAuth refresh and interactions stream both route through Node native env proxy',{skip:!process.env.BERNARD_TEST_TLS_CERT},async()=>{
 let oauthRefreshCalls=0,interactionsCalls=0,tunneled=0;
 const connections=new Set();
 const server=createSecureServer({key:readFileSync(process.env.BERNARD_TEST_TLS_KEY),cert:readFileSync(process.env.BERNARD_TEST_TLS_CERT)},async(req,res)=>{
  let body='';for await(const chunk of req)body+=chunk;
  if(req.url==='/token'&&req.method==='POST'){
   assert(typeof req.headers.dpop==='string'&&req.headers.dpop.split('.').length===3,'expected ES256 DPoP proof');
   assert(body.includes('grant_type=refresh_token'));
   oauthRefreshCalls++;
   res.writeHead(200,{'Content-Type':'application/json','DPoP-Nonce':'synthetic-nonce'});
   res.end(JSON.stringify({access_token:'refreshed-ultra-token',expires_in:3600,token_type:'Bearer'}));
   return;
  }
  if(req.url==='/v1beta/interactions:createPerUserQuota'&&req.method==='POST'){
   assert.equal(req.headers.authorization,'Bearer refreshed-ultra-token');
   interactionsCalls++;
   res.writeHead(200,{'Content-Type':'text/event-stream'});
   res.end([
    'data: '+JSON.stringify({event_type:'step.start',index:0,step:{type:'model_output'}}),
    'data: '+JSON.stringify({event_type:'step.delta',index:0,delta:{type:'text',text:'ultra-ok'}}),
    'data: '+JSON.stringify({event_type:'step.stop',index:0}),
    'data: '+JSON.stringify({event_type:'interaction.completed',interaction:{id:'int_ultra',status:'completed',usage:{total_input_tokens:2,total_output_tokens:3,total_tokens:5}}}),
    'data: [DONE]',
   ].join('\n\n')+'\n\n');
   return;
  }
  res.writeHead(404);res.end();
 });
 const proxy=createServer();
 proxy.on('connect',(_req,socket,head)=>{
  tunneled++;
  const remote=connect(server.address().port,'127.0.0.1',()=>{
   socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
   if(head.length)remote.write(head);
   socket.pipe(remote);remote.pipe(socket);
  });
  for(const s of [socket,remote]){connections.add(s);s.on('close',()=>connections.delete(s));s.on('error',()=>{socket.destroy();remote.destroy();});}
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 await new Promise(r=>proxy.listen(0,'127.0.0.1',r));
 const root=mkdtempSync(join(tmpdir(),'bernard-ultra-env-proxy-'));
 try{
  const {privateKey}=await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign']);
  const dpopKey=await crypto.subtle.exportKey('jwk',privateKey);
  writeFileSync(join(root,'models.json'),JSON.stringify({providers:{}}));
  writeFileSync(join(root,'auth.json'),JSON.stringify({
   'google-ai-ultra':{type:'oauth',access:'expired-token',refresh:'synthetic-refresh',expires:Date.now()-60_000,dpopKey},
  }));
  const ultraProbeSource=`
import {restoreNodeEnvProxy} from './core/dependencies/model-proxy.mjs';
import {join} from 'node:path';
import {createAgentSession,DefaultResourceLoader,ModelRuntime,SessionManager,SettingsManager} from '@earendil-works/pi-coding-agent';
restoreNodeEnvProxy();
const root=process.env.BERNARD_TEST_ROOT;
const runtime=await ModelRuntime.create({modelsPath:join(root,'models.json'),authPath:join(root,'auth.json'),allowModelNetwork:false,refreshOnCreate:false});
const ultraModel=runtime.getModel('google-ai-ultra','gemini-4-neon');
if(!ultraModel)throw new Error('missing google-ai-ultra/gemini-4-neon');
const resourceLoader=new DefaultResourceLoader({cwd:root,agentDir:root,noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,settingsManager:SettingsManager.inMemory({})});
await resourceLoader.reload();
const {session}=await createAgentSession({cwd:root,agentDir:root,modelRuntime:runtime,model:ultraModel,resourceLoader,sessionManager:SessionManager.inMemory(root),settingsManager:SettingsManager.inMemory({}),tools:[]});
try{
 await session.bindExtensions({mode:'json'});
 const result=await runtime.completeSimple(ultraModel,{messages:[{role:'user',content:[{type:'text',text:'hello ultra'}],timestamp:Date.now()}]},{maxTokens:32,signal:AbortSignal.timeout(5000)});
 console.log(JSON.stringify({stopReason:result.stopReason,errorMessage:result.errorMessage||'',text:result.content.find(c=>c.type==='text')?.text||''}));
}finally{session.dispose();}
`;
  const env=applyNodeLLMProxyEnv({
   PATH:process.env.PATH,
   NODE_EXTRA_CA_CERTS:process.env.NODE_EXTRA_CA_CERTS,
   BERNARD_TEST_ROOT:root,
   BERNARD_LLM_PROXY:'http://127.0.0.1:'+proxy.address().port,
  });
  const {stdout}=await execFileAsync(process.execPath,['--experimental-strip-types','--input-type=module','-e',ultraProbeSource],{cwd:repoRoot,env,timeout:30000,encoding:'utf8'});
  const result=JSON.parse(stdout.trim().split('\n').filter(Boolean).at(-1)||'{}');
  assert.equal(result.stopReason,'stop',result.errorMessage);
  assert.equal(result.text,'ultra-ok');
  assert.equal(oauthRefreshCalls,1);
  assert.equal(interactionsCalls,1);
  assert(tunneled>=2,'expected proxy CONNECT tunnels for both oauth2.googleapis.com and generativelanguage.googleapis.com');
 }finally{
  rmSync(root,{recursive:true,force:true});
  for(const s of connections)s.destroy();
  server.closeAllConnections();proxy.closeAllConnections();
  await Promise.all([new Promise(r=>server.close(r)),new Promise(r=>proxy.close(r))]);
 }
});
