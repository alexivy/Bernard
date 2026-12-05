// Original Codex, synthetic local endpoints and credentials; no account or vendor calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import http from 'node:http';
import {connect} from 'node:net';
import {createRequire} from 'node:module';
import {CodexAppServer} from '../lib/app-server.mjs';
import {CodexSession} from '../lib/codex-session.mjs';
import {nativeModelSettings} from '../lib/native-model.mjs';

const WS=createRequire(import.meta.url)('ws'),command=process.env.BERNARD_TEST_CODEX_COMMAND||'codex';
const options={skip:process.env.BERNARD_TEST_CODEX_PROTOCOL!=='1',timeout:30000};
const fileAuthArgs=['-c','cli_auth_credentials_store="file"'];
const segment=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
const syntheticToken=()=>segment({alg:'RS256',typ:'JWT'})+'.'+segment({sub:'synthetic-user',exp:9999999999,
  email:'synthetic@example.invalid','https://api.openai.com/profile':{email:'synthetic@example.invalid'},
  'https://api.openai.com/auth':{chatgpt_account_id:'synthetic-account',chatgpt_plan_type:'plus',chatgpt_user_id:'synthetic-user',user_id:'synthetic-user'}})+'.'+segment('synthetic-signature');

async function modelServer(){
  const received=[],paths=[];
  const events=()=>{
    const item={type:'message',id:'msg_synthetic',role:'assistant',status:'completed',content:[{type:'output_text',text:'SYNTHETIC_NATIVE_RESULT',annotations:[]}]};
    return [
      {type:'response.created',response:{id:'resp_synthetic',status:'in_progress'}},
      {type:'response.output_item.added',output_index:0,item:{...item,content:[]}},
      {type:'response.output_item.done',output_index:0,item},
      {type:'response.completed',response:{id:'resp_synthetic',status:'completed',output:[item],usage:{input_tokens:10,output_tokens:5,total_tokens:15}}},
    ];
  };
  const server=http.createServer(async(req,res)=>{
    paths.push(req.url);
    if(req.url.endsWith('/responses')){
      const chunks=[];for await(const chunk of req)chunks.push(chunk);
      received.push({headers:req.headers,payload:JSON.parse(Buffer.concat(chunks).toString()),path:req.url});
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      for(const event of events())res.write('event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n');
      res.end();
    }else if(req.url.includes('/models'))res.writeHead(200,{'Content-Type':'application/json'}).end('{"models":[]}');
    else res.writeHead(404).end('{}');
  }),wss=new WS.Server({server});
  wss.on('connection',(socket,req)=>{
    paths.push(req.url);socket.on('error',()=>{});
    socket.on('message',data=>{
      received.push({headers:req.headers,payload:JSON.parse(data),path:req.url});
      for(const event of events())socket.send(JSON.stringify(event));
    });
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  return {received,paths,port:server.address().port,url:'http://127.0.0.1:'+server.address().port,
    async close(){for(const peer of wss.clients)peer.terminate();await new Promise(resolve=>wss.close(resolve));server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}};
}
async function modelProxy(target){
  const requests=[],peers=new Set(),server=http.createServer();
  server.on('connect',(request,socket,head)=>{
    requests.push(request.url);const outgoing=connect(target.port,'127.0.0.1');
    peers.add(socket);peers.add(outgoing);
    outgoing.on('connect',()=>{socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');if(head.length)outgoing.write(head);socket.pipe(outgoing).pipe(socket);});
    outgoing.on('error',()=>socket.destroy());socket.on('error',()=>outgoing.destroy());
    socket.on('close',()=>outgoing.destroy());outgoing.on('close',()=>socket.destroy());
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  return {requests,url:'http://127.0.0.1:'+server.address().port,
    async close(){for(const peer of peers)peer.destroy();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}};
}
function snapshot(folder){
  return Object.fromEntries(readdirSync(folder,{recursive:true,withFileTypes:true}).filter(entry=>entry.isFile()).map(entry=>{
    const filename=join(entry.parentPath,entry.name);return [filename,readFileSync(filename).toString('base64')];
  }));
}
test('native ephemeral input delivers an image and a document without a resumable history',options,async()=>{
  const server=await modelServer(),fixtureData=fixture(server,{mode:'custom'});
  const appServerFactory=settings=>new CodexAppServer({...settings,command});
  const image='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4wZUHAALeAUE36RFTAAAAAElFTkSuQmCC';
  const document='SYNTHETIC_SCOPED_DOCUMENT_EXCERPT';
  let client;
  try{
    const native=await nativeModelSettings({root:fixtureData.root,cwd:fixtureData.root,environment:fixtureData.environment,appServerFactory});
    const open=()=>appServerFactory({cwd:fixtureData.root,env:native.environment,args:[...fileAuthArgs,'-c','features.apps=false','-c','features.plugins=false']});
    client=open();await client.start();
    const session=new CodexSession(client);
    const {thread}=await session.startThread({cwd:fixtureData.root,ephemeral:true});
    assert.equal(thread.ephemeral,true);
    assert.equal(thread.path,null);
    const result=await session.runTurn({threadId:thread.id,input:[{type:'text',text:document,text_elements:[]},{type:'image',url:image}],signal:AbortSignal.timeout(15000)});
    assert.equal(result.status,'completed');
    const parts=server.received.flatMap(({payload})=>payload.input||[]).filter(item=>item.role==='user').flatMap(item=>item.content||[]);
    assert.ok(parts.some(part=>part.type==='input_image'&&part.image_url===image));
    assert.ok(parts.some(part=>part.type==='input_text'&&part.text===document));
    await assert.rejects(session.forkThread({threadId:thread.id}));
    await client.close();client=open();await client.start();
    await assert.rejects(new CodexSession(client).resumeThread({threadId:thread.id}));
    const stored=Object.values(snapshot(fixtureData.profile)).map(value=>Buffer.from(value,'base64').toString('utf8'));
    assert.ok(!stored.some(text=>text.includes(document)||text.includes(image)));
  }finally{await client?.close();await server.close();rmSync(fixtureData.root,{recursive:true,force:true});}
});
function fixture(server,{mode='apiKey',suffix='',authStore='file',endpoint=server.url,settings='',nativeKey,directToken=false}={}){
  const root=mkdtempSync('/private/tmp/bernard-native-direct-'),home=join(root,'.bernard/home'),profile=join(home,'.codex');
  mkdirSync(profile,{recursive:true});mkdirSync(join(root,'config'));
  const foreign=join(root,'foreign-home'),foreignProfile=join(foreign,'.codex');mkdirSync(foreignProfile,{recursive:true});
  writeFileSync(join(foreignProfile,'config.toml'),'model="FOREIGN_SENTINEL_MODEL"\nopenai_base_url='+JSON.stringify(server.url+'/foreign-sentinel/v1')+'\n');
  writeFileSync(join(foreignProfile,'auth.json'),'{"OPENAI_API_KEY":"foreign-sentinel-key"}');
  writeFileSync(join(foreign,'sentinel.txt'),'Foreign native client must remain unchanged.');
  const provider=mode==='custom'?'synthetic'+suffix:'openai',token=syntheticToken(),key=nativeKey??'synthetic-instance-key'+suffix;
  const modelConfig=`model="gpt-5.4"\nmodel_reasoning_effort="high"\ncli_auth_credentials_store=${JSON.stringify(authStore)}\nweb_search="disabled"\n`+
    (mode==='custom'?`model_provider=${JSON.stringify(provider)}\n[model_providers.${provider}]\nname="Synthetic custom provider"\nbase_url=${JSON.stringify(endpoint+'/custom'+suffix+'/v1')}\n${directToken?'experimental_bearer_token='+JSON.stringify(key):'env_key="NATIVE_CUSTOM_KEY"'}\nwire_api="responses"\nrequires_openai_auth=false\nsupports_websockets=false\n[model_providers.${provider}.env_http_headers]\nx-native-account="NATIVE_ACCOUNT"\n`:
      `openai_base_url=${JSON.stringify(endpoint+'/instance'+suffix+'/v1')}\nchatgpt_base_url=${JSON.stringify(endpoint+'/backend-api/')}\n`)+
    '\n[analytics]\nenabled=false\n';
  writeFileSync(join(profile,'config.toml'),modelConfig);
  writeFileSync(join(profile,'auth.json'),JSON.stringify(mode!=='chatgpt'?{OPENAI_API_KEY:key}:{auth_mode:'chatgpt',OPENAI_API_KEY:null,
    tokens:{id_token:token,access_token:token,refresh_token:'synthetic-refresh',account_id:'synthetic-account'},last_refresh:new Date().toISOString()}));
  writeFileSync(join(root,'config/.env'),settings);
  if(mode==='custom')writeFileSync(join(profile,'executor.env'),'NATIVE_CUSTOM_KEY='+JSON.stringify(key)+'\nNATIVE_ACCOUNT=instance-account'+suffix+'\n',{mode:0o600});
  const environment={PATH:process.env.PATH,HOME:foreign,CODEX_HOME:foreignProfile,OPENAI_API_KEY:'foreign-sentinel-key',NATIVE_CUSTOM_KEY:'foreign-custom-key',NATIVE_ACCOUNT:'foreign-account',
    HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1',ALL_PROXY:'http://127.0.0.1:1',NO_PROXY:'*',
    BERNARD_LLM_PROXY:'http://127.0.0.1:1',BERNARD_BRANCH_MODEL:'foreign-model',BERNARD_BRANCH_MODEL_API_KEY:'foreign-pi-key'};
  return {root,home,profile,foreign,foreignBefore:snapshot(foreign),environment,provider,key,token,modelConfig,mode,suffix};
}
async function runNative(f){
  const launches=[],appServerFactory=settings=>{launches.push(settings);return new CodexAppServer({...settings,command});};
  const resolved=await nativeModelSettings({root:f.root,cwd:f.root,environment:f.environment,appServerFactory});
  assert.deepEqual(Object.keys(resolved).sort(),['environment','integrationScopes','model','provider','reasoningEffort']);
  assert.equal(resolved.environment.CODEX_HOME,f.profile);assert.equal(resolved.environment.HOME,f.home);
  assert.equal(resolved.environment.OPENAI_API_KEY,undefined);assert.equal(resolved.environment.BERNARD_LLM_PROXY,undefined);
  assert.deepEqual(launches[0].args,fileAuthArgs);
  const client=appServerFactory({cwd:f.root,env:resolved.environment,args:[...fileAuthArgs,'-c','features.apps=false','-c','features.plugins=false']});
  const native=new CodexSession(client);
  try{
    await client.start();
    const config=(await client.request('config/read',{cwd:f.root,includeLayers:false})).config;
    assert.equal(config.cli_auth_credentials_store,'file');
    const response=await native.startThread({cwd:f.root});
    assert.equal(response.model,'gpt-5.4');assert.equal(response.modelProvider,f.provider);assert.equal(response.reasoningEffort,'high');
    const result=await native.runTurn({threadId:response.thread.id,input:[{type:'text',text:'Synthetic native configuration test.'}],signal:AbortSignal.timeout(15000)});
    assert.equal(result.status,'completed');assert.equal(result.text,'SYNTHETIC_NATIVE_RESULT');
    assert.equal(readFileSync(join(f.profile,'config.toml'),'utf8'),f.modelConfig);
    assert.deepEqual(snapshot(f.foreign),f.foreignBefore);
    return {resolved,config};
  }finally{native.dispose();await client.close();}
}
for(const [mode,authStore] of [['apiKey','auto'],['chatgpt','keyring'],['custom','file']])test('original native '+mode+' uses its instance model, credentials and endpoint without a relay',options,async()=>{
  const server=await modelServer(),f=fixture(server,{mode,authStore,directToken:mode==='custom'});
  try{
    const {resolved}=await runNative(f),request=server.received.at(-1);assert.ok(request);
    assert.equal(request.payload.model,'gpt-5.4');assert.equal(request.headers.authorization,'Bearer '+(mode==='chatgpt'?f.token:f.key));
    assert.equal(request.path,mode==='custom'?'/custom/v1/responses':'/instance/v1/responses');
    if(mode==='chatgpt')assert.equal(request.headers['chatgpt-account-id'],'synthetic-account');
    if(mode==='custom'){
      assert.equal(request.headers['x-native-account'],'instance-account');assert.equal(resolved.environment.NATIVE_CUSTOM_KEY,undefined);
    }
    assert.ok(server.paths.every(path=>!path.includes('foreign-sentinel')));
  }finally{await server.close();}
});
for(const mode of ['native-proxy','native-no-proxy'])test('original Codex owns '+mode+' behavior using only standard instance proxy variables',options,async()=>{
  const server=await modelServer(),proxy=await modelProxy(server);
  const endpoint=mode==='native-proxy'?'http://synthetic-native.invalid':server.url;
  const f=fixture(server,{endpoint,settings:'BERNARD_LLM_PROXY=http://127.0.0.1:1\n'});
  writeFileSync(join(f.root,'config/native-executors.json'),JSON.stringify({'codex-cli':{proxy:{HTTP_PROXY:proxy.url,...(mode==='native-no-proxy'?{NO_PROXY:'127.0.0.1'}:{})}}}),{mode:0o600});
  try{
    const {resolved}=await runNative(f);assert.ok(server.received.length);assert.equal(resolved.environment.HTTP_PROXY,proxy.url);
    if(mode==='native-proxy'){assert.ok(proxy.requests.length);assert.ok(proxy.requests.every(target=>target==='synthetic-native.invalid:80'));}
    else assert.equal(proxy.requests.length,0);
  }finally{await proxy.close();await server.close();}
});
test('two original native instances cannot share credentials, endpoint settings or host HOME state',options,async()=>{
  const server=await modelServer(),a=fixture(server,{mode:'custom',suffix:'a'}),b=fixture(server,{mode:'custom',suffix:'b'});
  try{
    const [left,right]=await Promise.all([runNative(a),runNative(b)]);
    assert.notEqual(left.resolved.environment.CODEX_HOME,right.resolved.environment.CODEX_HOME);
    for(const f of [a,b]){
      const requests=server.received.filter(request=>request.path==='/custom'+f.suffix+'/v1/responses');assert.ok(requests.length);
      assert.ok(requests.every(request=>request.headers.authorization==='Bearer '+f.key&&request.headers['x-native-account']==='instance-account'+f.suffix));
    }
    assert.ok(server.paths.every(path=>!path.includes('foreign-sentinel')));
  }finally{await server.close();}
});
for(const staged of [true,false])test('escaped custom credential reaches local service with '+(staged?'both staged sources':'private source only'),options,async()=>{
  const server=await modelServer(),key='synthetic\\path"# $literal',f=fixture(server,{mode:'custom',nativeKey:key,
    settings:staged?'NATIVE_CUSTOM_KEY='+JSON.stringify(key)+'\n':''});
  try{
    await runNative(f);
    assert.equal(server.received.at(-1).headers.authorization,'Bearer '+key);
  }finally{await server.close();}
});
test('selected native Codex rejects malformed TOML before any model call',options,async()=>{
  const server=await modelServer(),f=fixture(server,{mode:'custom'});let launches=0;
  writeFileSync(join(f.profile,'config.toml'),'[unfinished');
  try{
    await assert.rejects(nativeModelSettings({root:f.root,cwd:f.root,environment:f.environment,
      appServerFactory:settings=>{launches++;return new CodexAppServer({...settings,command});}}));
    assert.equal(launches,1);assert.equal(server.received.length,0);
  }finally{await server.close();}
});
