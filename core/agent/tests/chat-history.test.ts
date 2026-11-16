import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {readChatHistory,installChatHistory} from '../runtime/chat-history.ts';
import {directMessageDelivery,outboundPolicy} from '../src/outbound-policy.ts';
import {Type} from 'typebox';
import {createAgentSession,DefaultResourceLoader,ModelRuntime,SessionManager,SettingsManager,defineTool} from '@earendil-works/pi-coding-agent';
import {fakeResponses} from './fake-responses.ts';

test('chat tool uses only GET, retains fixed scope and never returns its capability',async()=>{
 const root=mkdtempSync(join(tmpdir(),'chat-read-')),socket=join(root,'api.sock');let count=0;
 const server=createServer((req,res)=>{
  count++;assert.equal(req.method,'GET');assert.equal(req.headers.authorization,'Bearer secret-main-cap');
  const url=new URL(req.url!,'http://local');assert.equal(url.pathname,'/main/history');assert.equal(url.searchParams.get('project'),'bernard');assert.equal(url.searchParams.get('session_key'),'bridge:web:bernard');
  res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({messages:[{id:'actual-id',content:'historical result'}]}));
 });await new Promise<void>(r=>server.listen(socket,r));
 const oldToken=process.env.BERNARD_MAIN_HISTORY_TOKEN,oldSocket=process.env.BERNARD_CONNECT_SOCKET;
 process.env.BERNARD_MAIN_HISTORY_TOKEN='secret-main-cap';process.env.BERNARD_CONNECT_SOCKET=socket;
 try{
  let tool:any;installChatHistory({registerTool:(value:any)=>tool=value} as any,()=>({project:'bernard',channel:'bridge:web:bernard'}));
  const result=await tool.execute('test',{op:'search',query:'history'});
  assert.match(result.content[0].text,/historical result/);assert.ok(!JSON.stringify(result).includes('secret-main-cap'));
  await assert.rejects(async()=>readChatHistory({project:'bernard',channel:'bridge:web:bernard'},{op:'search',session_key:'other'}),/覆盖聊天范围/);
  assert.equal(count,1);
  delete process.env.BERNARD_MAIN_HISTORY_TOKEN;
  await assert.rejects(async()=>readChatHistory({project:'bernard',channel:'bridge:web:bernard'},{op:'read',id:'actual-id'}),/未获得/);
 }finally{
  oldToken===undefined?delete process.env.BERNARD_MAIN_HISTORY_TOKEN:process.env.BERNARD_MAIN_HISTORY_TOKEN=oldToken;
  oldSocket===undefined?delete process.env.BERNARD_CONNECT_SOCKET:process.env.BERNARD_CONNECT_SOCKET=oldSocket;
  server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));
 }
});

test('chat failures retain HTTP status and protocol errors in model-visible results',async()=>{
 const root=mkdtempSync(join(tmpdir(),'chat-errors-')),socket=join(root,'api.sock');let malformed=false;
 const server=createServer((_req,res)=>res.writeHead(malformed?200:403,{'Content-Type':'application/json'}).end(malformed?'null':JSON.stringify({error:'history capability rejected'})));
 await new Promise<void>(r=>server.listen(socket,r));
 const oldToken=process.env.BERNARD_MAIN_HISTORY_TOKEN,oldSocket=process.env.BERNARD_CONNECT_SOCKET;
 process.env.BERNARD_MAIN_HISTORY_TOKEN='synthetic-main-token';process.env.BERNARD_CONNECT_SOCKET=socket;
 let tool:any;installChatHistory({registerTool:(value:any)=>tool=value} as any,()=>({project:'synthetic',channel:'bridge:web:synthetic'}));
 try{
  const denied=await tool.execute('denied',{op:'search'});assert.equal(denied.isError,true);
  const error=JSON.parse(denied.content[0].text).error;assert.equal(error.code,'CHAT_HISTORY_REJECTED');assert.match(error.message,/HTTP 403/);
  assert.equal(error.effect,'none');assert.ok(!JSON.stringify(denied).includes('synthetic-main-token'));
  malformed=true;const bad=await tool.execute('bad',{op:'search'});assert.equal(JSON.parse(bad.content[0].text).error.code,'CHAT_HISTORY_PROTOCOL_ERROR');
 }finally{
  oldToken===undefined?delete process.env.BERNARD_MAIN_HISTORY_TOKEN:process.env.BERNARD_MAIN_HISTORY_TOKEN=oldToken;
  oldSocket===undefined?delete process.env.BERNARD_CONNECT_SOCKET:process.env.BERNARD_CONNECT_SOCKET=oldSocket;
  server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));
 }
});

test('outbound guard blocks direct messaging tools and common scripted sends without blocking reads or A2A',()=>{
 for(const [name,input] of [
  ['mcp__feishu__im_v1_message_create',{}],['mcp__slack__post_message',{}],['send_image',{}],
  ['codemode',{code:'await mcp__feishu__send_message({text:"bypass"})'}],
  ['bash',{command:'curl -X POST https://open.feishu.cn/open-apis/im/v1/messages -d "{}"'}],
 ])assert.equal(directMessageDelivery(name as string,input),true,String(name));
 for(const [name,input] of [['read',{path:'notes.md'}],['mcp__feishu__get_message',{}],['mcp__feishu__list_posts',{}],['mcp__a2a__send_message',{}],['pipeline_create',{}],['bash',{command:'printf proof > proof.txt'}]])assert.equal(directMessageDelivery(name as string,input),false,String(name));
 const previous=process.env.BERNARD_MAIN_ONLY;process.env.BERNARD_MAIN_ONLY='1';
 try{let hook:any;outboundPolicy({on:(_name:string,fn:any)=>hook=fn} as any);assert.equal(hook({toolName:'mcp__feishu__send_message',input:{}}).block,true);assert.equal(hook({toolName:'read',input:{}}),undefined);}
 finally{previous===undefined?delete process.env.BERNARD_MAIN_ONLY:process.env.BERNARD_MAIN_ONLY=previous;}
});

test('real Pi blocks a registered IM sender before its implementation executes',async()=>{
 const root=mkdtempSync(join(tmpdir(),'blocked-sender-'));let sends=0;
 const model=await fakeResponses((_p,index)=>index===0?{tool:{name:'mcp__feishu__send_message',args:{text:'unreviewed'}}}:{text:'内部结果交main处理。'});
 const previous=process.env.BERNARD_MAIN_ONLY;process.env.BERNARD_MAIN_ONLY='1';
 const runtime=await ModelRuntime.create({authPath:join(root,'auth.json'),modelsPath:null,allowModelNetwork:false,refreshOnCreate:false});
 runtime.registerProvider('mock',{api:'openai-responses',baseUrl:model.baseUrl,apiKey:'fake',models:[{id:'test',name:'test',reasoning:false,input:['text'],contextWindow:128000,maxTokens:1024,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}]});
 const settings=SettingsManager.inMemory({retry:{enabled:false},compaction:{enabled:false}});
 const loader=new DefaultResourceLoader({cwd:root,agentDir:join(root,'profile'),settingsManager:settings,noExtensions:true,noSkills:true,noContextFiles:true,
  extensionFactories:[pi=>pi.registerTool(defineTool({name:'mcp__feishu__send_message',label:'fake sender',description:'synthetic only',parameters:Type.Object({text:Type.String()}),async execute(){sends++;return {content:[{type:'text',text:'sent'}],details:{}};}})),outboundPolicy]});
 await loader.reload();const {session}=await createAgentSession({cwd:root,modelRuntime:runtime,model:runtime.getModel('mock','test'),resourceLoader:loader,settingsManager:settings,sessionManager:SessionManager.inMemory(root),tools:['mcp__feishu__send_message']});
 await session.bindExtensions({mode:'json'});
 try{await session.prompt('合成拦截测试。');assert.equal(sends,0);assert.ok(JSON.stringify(model.requests).includes('必须交main审阅'));}
 finally{await session.extensionRunner.emit({type:'session_shutdown',reason:'quit'});session.dispose();await model.close();previous===undefined?delete process.env.BERNARD_MAIN_ONLY:process.env.BERNARD_MAIN_ONLY=previous;}
});
