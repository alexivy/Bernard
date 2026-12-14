import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer,type Socket} from 'node:net';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {SessionManager,createAgentSession,DefaultResourceLoader,ModelRuntime,SettingsManager,defineTool} from '@earendil-works/pi-coding-agent';
import {Type} from 'typebox';
import {jsonRequest} from '../runtime/broker-client.ts';
import {ToolFailure,toolFailure,installExternalToolErrors} from '../src/tool-errors.ts';
import {Checkpoints} from '../src/main-context/checkpoint.ts';
import {mainContextBudget} from '../src/main-context/config.ts';
import {MemoryStore} from '@bernard/mem';
import {createBernardMem} from '../src/bernard-mem/index.ts';
import {submissionId,parseTaskInput,readRequest} from '../runtime/task-interface.ts';

test('task reads accept current receipts and reject retired task identifiers',()=>{
 for(const id of ['J1','c23'])assert.throws(()=>readRequest(parseTaskInput({op:'read',read_task:id})),/不支持旧代/);
 assert.deepEqual(readRequest(parseTaskInput({op:'read',read_task:'route:receipt'})),{op:'route',id:'receipt'});
 assert.deepEqual(readRequest(parseTaskInput({op:'read',read_task:'B:scheduled'})),{op:'route',id:'scheduled'});
});
import {loopGuardExtensionPath} from '../../dependencies/loop-guard.ts';
import {fakeResponses} from './fake-responses.ts';

async function withSocket(handler:(socket:Socket)=>void,run:(path:string)=>Promise<void>){
  const root=mkdtempSync(join(tmpdir(),'tool-error-'));const path=join(root,'api.sock');
  const clients=new Set<Socket>();
  const server=createServer(socket=>{clients.add(socket);socket.once('close',()=>clients.delete(socket));handler(socket);});
  try{await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(path,resolve);});await run(path);}
  finally{for(const socket of clients)socket.destroy();await new Promise<void>(resolve=>server.close(()=>resolve()));rmSync(root,{recursive:true,force:true});}
}

test('task client rejects null, arrays, invalid JSON and missing envelope fields without hanging',{timeout:5000},async()=>{
  for(const line of ['null','[]','not-json','{}','{"ok":"yes"}','{"ok":true}']){
    await withSocket(socket=>socket.once('data',()=>socket.end(line+'\n')),async path=>{
      await assert.rejects(jsonRequest(path,{},100),{code:'TASK_PROTOCOL_ERROR'});
    });
  }
});
test('task client preserves successful data and distinguishes rejection, timeout and EOF',async()=>{
  await withSocket(socket=>socket.once('data',()=>socket.end('{"ok":true,"data":{"accepted":true}}\n')),async path=>{
    assert.deepEqual(await jsonRequest(path,{}),{accepted:true});
  });
  await withSocket(socket=>socket.once('data',()=>socket.end('{"ok":false,"error":"授权不符"}\n')),async path=>{
    await assert.rejects(jsonRequest(path,{}),{code:'TASK_REQUEST_REJECTED',message:'授权不符'});
  });
  await withSocket(socket=>socket.once('data',()=>{}),async path=>{
    await assert.rejects(jsonRequest(path,{},30),(error:ToolFailure)=>error.code==='TASK_SERVICE_TIMEOUT'&&error.context.effect==='unknown'&&error.context.retryable===false);
  });
  await withSocket(socket=>socket.once('data',()=>socket.end()),async path=>{
    await assert.rejects(jsonRequest(path,{}),{code:'TASK_SERVICE_CLOSED'});
  });
});
test('task client absolute deadline ends a drip-fed unterminated frame',async()=>{
  await withSocket(socket=>socket.once('data',()=>{const timer=setInterval(()=>socket.write(' '),10);socket.once('close',()=>clearInterval(timer));}),async path=>{
    const started=Date.now();
    await assert.rejects(jsonRequest(path,{},70),(error:ToolFailure)=>error.code==='TASK_SERVICE_TIMEOUT'&&error.context.effect==='unknown');
    assert(Date.now()-started<220,'absolute deadline was reset by incoming bytes');
  });
});
test('successive Broker RPCs can share one remaining absolute budget',async()=>{
  let calls=0;
  await withSocket(socket=>socket.once('data',()=>{if(calls++===0)setTimeout(()=>socket.end('{"ok":true,"data":{"first":true}}\n'),70);}),async path=>{
    const started=Date.now(),deadlineAt=started+130;
    assert.deepEqual(await jsonRequest(path,{step:1},1000,2000000,undefined,{deadlineAt}),{first:true});
    await assert.rejects(jsonRequest(path,{step:2},1000,2000000,undefined,{deadlineAt}),{code:'TASK_SERVICE_TIMEOUT'});
    const elapsed=Date.now()-started;assert(elapsed>=110&&elapsed<190,`shared deadline elapsed ${elapsed}ms`);
  });
});
test('task client pre-abort never connects and reports no effect',async()=>{
  const root=mkdtempSync(join(tmpdir(),'tool-pre-abort-')),path=join(root,'api.sock');let connections=0;
  const server=createServer(()=>connections++);await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(path,resolve);});
  const controller=new AbortController();controller.abort();
  try{
    await assert.rejects(jsonRequest(path,{op:'submit'},100,2000000,controller.signal),(error:ToolFailure)=>error.context.effect==='none'&&error.context.retryable===true);
    await new Promise(resolve=>setTimeout(resolve,30));assert.equal(connections,0);
  }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));rmSync(root,{recursive:true,force:true});}
});
test('task client abort after send closes transport and retains reconciliation identifiers',async()=>{
  const controller=new AbortController();let closed=false;
  await withSocket(socket=>{socket.once('close',()=>closed=true);socket.once('data',()=>controller.abort());},async path=>{
    await assert.rejects(jsonRequest(path,{op:'submit'},1000,2000000,controller.signal,{context:{request_key:'request-1',receipt:'route:request-1',reconcile_op:'route'}}),(error:ToolFailure)=>
      error.code==='TASK_REQUEST_ABORTED'&&error.context.effect==='unknown'&&error.context.receipt==='route:request-1'&&error.context.reconcile_op==='route');
    await new Promise(resolve=>setTimeout(resolve,30));assert.equal(closed,true);
  });
});
test('task client clears late deadline and abort handlers after success',async()=>{
  const controller=new AbortController();let closes=0;
  await withSocket(socket=>{socket.once('close',()=>closes++);socket.once('data',()=>socket.end('{"ok":true,"data":{"accepted":true}}\n'));},async path=>{
    assert.deepEqual(await jsonRequest(path,{},40,2000000,controller.signal),{accepted:true});
    controller.abort();await new Promise(resolve=>setTimeout(resolve,80));assert.equal(closes,1);
  });
});
test('Broker RPC phases emit only low-sensitivity observation fields',async()=>{
 const root=mkdtempSync(join(tmpdir(),'tool-observation-'));const oldState=process.env.BERNARD_AGENT_STATE,oldRole=process.env.BERNARD_ROLE,write=process.stderr.write.bind(process.stderr),chunks:string[]=[];
 process.env.BERNARD_AGENT_STATE=root;process.env.BERNARD_ROLE='front';process.stderr.write=((chunk:any)=>{chunks.push(String(chunk));return true;}) as any;
 const server=createServer(socket=>socket.once('data',()=>socket.end('{"ok":true,"data":{"policy":true}}\n')));
 try{
  await new Promise<void>(r=>server.listen(join(root,'broker.sock'),r));
  const {default:extension}=await import('../runtime/extension.ts?rpc-observe='+randomUUID());const tools=new Map<string,any>();
  extension({on(){},registerTool(t:any){tools.set(t.name,t);},registerCommand(){}} as any);await tools.get('tada_tasks').execute('call',{op:'policy'});
  const events=chunks.join('').split('\n').filter(line=>line.startsWith('[BERNARD_OBSERVATION]')).map(line=>JSON.parse(line.slice('[BERNARD_OBSERVATION]'.length)));
  assert.deepEqual(events.map(event=>event.phase),['tool_rpc_sent','tool_rpc_response']);
  for(const event of events)assert.deepEqual(Object.keys(event).sort(),['correlation_id','elapsed_ms','phase','state']);
 }finally{
  process.stderr.write=write as any;oldState===undefined?delete process.env.BERNARD_AGENT_STATE:process.env.BERNARD_AGENT_STATE=oldState;
  oldRole===undefined?delete process.env.BERNARD_ROLE:process.env.BERNARD_ROLE=oldRole;
  await new Promise<void>(r=>server.close(()=>r()));rmSync(root,{recursive:true,force:true});
 }
});

test('policy, query, and read propagate the Pi cancellation signal to Broker RPCs',async()=>{
  const root=mkdtempSync(join(tmpdir(),'read-cancel-'));const oldState=process.env.BERNARD_AGENT_STATE,oldRole=process.env.BERNARD_ROLE;
  process.env.BERNARD_AGENT_STATE=root;process.env.BERNARD_ROLE='front';let current:AbortController|undefined;const calls:string[]=[];
  const server=createServer(socket=>socket.once('data',raw=>{calls.push(JSON.parse(String(raw)).op);current?.abort();}));
  try{
    await new Promise<void>(r=>server.listen(join(root,'broker.sock'),r));
    const {default:extension}=await import('../runtime/extension.ts?read-cancel='+randomUUID());const tools=new Map<string,any>();
    extension({on(){},registerTool(t:any){tools.set(t.name,t);},registerCommand(){}} as any);const tool=tools.get('tada_tasks');
    for(const input of [{op:'policy'},{op:'query',query:null},{op:'read',read_task:'route:synthetic'}]){
      current=new AbortController();const started=Date.now(),result=await tool.execute('call',input,current.signal);assert(Date.now()-started<180);
      const error=JSON.parse(result.content[0].text).error;assert.equal(error.code,'TASK_REQUEST_ABORTED');assert.equal(error.effect,'none');
    }
    assert.deepEqual(calls,['dispatch_policy','list','route']);
  }finally{
    oldState===undefined?delete process.env.BERNARD_AGENT_STATE:process.env.BERNARD_AGENT_STATE=oldState;
    oldRole===undefined?delete process.env.BERNARD_ROLE:process.env.BERNARD_ROLE=oldRole;
    await new Promise<void>(r=>server.close(()=>r()));rmSync(root,{recursive:true,force:true});
  }
});

test('front tool authorization and execution share one absolute deadline',async()=>{
 const root=mkdtempSync(join(tmpdir(),'front-tool-deadline-'));const oldState=process.env.BERNARD_AGENT_STATE,oldRole=process.env.BERNARD_ROLE,realNow=Date.now;
 process.env.BERNARD_AGENT_STATE=root;process.env.BERNARD_ROLE='front';let now=1000;Date.now=()=>now;
 const server=createServer(socket=>socket.once('data',()=>setTimeout(()=>socket.end('{"ok":true,"data":{"policy":true}}\n'),20)));
 try{
  await new Promise<void>(r=>server.listen(join(root,'broker.sock'),r));
  const {default:extension}=await import('../runtime/extension.ts?front-deadline='+randomUUID());const tools=new Map<string,any>(),hooks=new Map<string,any[]>();
  extension({on(name:string,fn:any){hooks.set(name,[...(hooks.get(name)||[]),fn]);},registerTool(t:any){tools.set(t.name,t);},registerCommand(){}} as any);
  for(const hook of hooks.get('tool_call')||[])await hook({toolName:'tada_tasks',toolCallId:'call-deadline',input:{op:'policy'}},{});
  now=10999;const started=realNow();const result=await tools.get('tada_tasks').execute('call-deadline',{op:'policy'});
  assert(realNow()-started<100,'execution received a fresh deadline after its hook budget');assert.equal(result.isError,true);
  assert.equal(JSON.parse(result.content[0].text).error.code,'TASK_SERVICE_TIMEOUT');
 }finally{
  Date.now=realNow;oldState===undefined?delete process.env.BERNARD_AGENT_STATE:process.env.BERNARD_AGENT_STATE=oldState;
  oldRole===undefined?delete process.env.BERNARD_ROLE:process.env.BERNARD_ROLE=oldRole;
  await new Promise<void>(r=>server.close(()=>r()));rmSync(root,{recursive:true,force:true});
 }
});

test('submit error exposes the original receipt and can be recovered by read without resubmission',async()=>{
  const root=mkdtempSync(join(tmpdir(),'submit-error-'));const oldState=process.env.BERNARD_AGENT_STATE,oldRole=process.env.BERNARD_ROLE;
  process.env.BERNARD_AGENT_STATE=root;process.env.BERNARD_ROLE='front';
  const calls:any[]=[];const server=createServer(socket=>socket.once('data',raw=>{
    const data=JSON.parse(String(raw));calls.push(data);
    socket.end(data.op==='submit'?'null\n':JSON.stringify({ok:true,data:{route_id:data.id,status:'completed',tasks:[]}})+'\n');
  }));
  try{
    await new Promise<void>(r=>server.listen(join(root,'broker.sock'),r));
    const {default:extension}=await import('../runtime/extension.ts');
    const tools=new Map<string,any>();
    extension({on(){},registerTool(t:any){tools.set(t.name,t);},registerCommand(){}} as any);
    const tool=tools.get('tada_tasks');const result=await tool.execute('call',{op:'submit',message:'synthetic task'});
    assert.equal(result.isError,true);const error=JSON.parse(result.content[0].text).error;
    const receipt='route:'+submissionId('','',parseTaskInput({op:'submit',message:'synthetic task'}).work!);
    assert.equal(error.read_task,receipt);assert.equal(error.effect,'unknown');assert.match(error.recovery,/不要修改message/);
    const read=await tool.execute('read',{op:'read',read_task:receipt});assert.equal(JSON.parse(read.content[0].text).status,'completed');
    assert.deepEqual(calls.map(x=>x.op),['submit','route']);
  }finally{
    oldState===undefined?delete process.env.BERNARD_AGENT_STATE:process.env.BERNARD_AGENT_STATE=oldState;
    oldRole===undefined?delete process.env.BERNARD_ROLE:process.env.BERNARD_ROLE=oldRole;
    await new Promise<void>(r=>server.close(()=>r()));rmSync(root,{recursive:true,force:true});
  }
});
test('memory keeps field validation while allowing optional sources and updates from old snapshots',()=>{
  const root=mkdtempSync(join(tmpdir(),'memory-error-'));const store=new MemoryStore(root);
  try{
    const source=store.source('s','user','synthetic evidence',1);
    const doc={id:'doc',kind:'knowledge' as const,title:'title',introduction:'intro',body:'body',topics:['system#bernard'],source_ids:[source]};
    assert.throws(()=>store.remember({...doc,title:'x'.repeat(201)}),(e:ToolFailure)=>e.code==='MEMORY_FIELD_TOO_LONG'&&e.context.field==='title'&&e.context.actual===201&&e.context.expected===200);
    assert.throws(()=>store.remember({...doc,introduction:'two\nlines'}),{code:'MEMORY_METADATA_FORMAT'});
    store.saveTopic('system#bernard','Bernard 项目的能力、约定与实现。');
    store.remember(doc);
    const snapshot=store.read('doc');
    assert.ok('kind' in snapshot);
    assert.equal(store.remember({...doc,body:'newer'}).revision,2);
    assert.equal(store.remember({...snapshot,body:'updated from old snapshot',source_ids:Array.from({length:35},(_,i)=>'unregistered-'+i)}).revision,3);
    const saved=store.read('doc');assert.ok('source_ids' in saved);assert.equal(saved.source_ids.length,35);
    const {source_ids,...withoutSource}=doc;
    store.remember({...withoutSource,body:'keep previous optional references'});
    const retained=store.read('doc');assert.ok('source_ids' in retained);assert.equal(retained.source_ids.length,35);
    store.remember({...withoutSource,source_ids:[]});
    const cleared=store.read('doc');assert.ok('source_ids' in cleared);assert.deepEqual(cleared.source_ids,[]);
    store.remember({...withoutSource,source_ids:['optional\nreference|note']});
    assert.match(store.exportMarkdown('doc').content,/source_ids: \["optional\\nreference\|note"\]\n---/);
    assert.equal(store.remember({...withoutSource,id:'no-source'}).revision,1);
    const unsourced=store.read('no-source');assert.ok('source_ids' in unsourced);assert.deepEqual(unsourced.source_ids,[]);
  }finally{store.close();rmSync(root,{recursive:true,force:true});}
});
test('checkpoint status retains asynchronous failures',async()=>{
  const config={softRatio:.5,keepRatio:.0001,summaryRatio:.01,autoCompact:false};
  const manager=SessionManager.inMemory();manager.appendMessage({role:'user',content:'old '.repeat(300),timestamp:1});manager.appendMessage({role:'user',content:'recent',timestamp:2});
  const notices:string[]=[];const ctx:any={model:{contextWindow:10000,maxTokens:4096},sessionManager:manager,getSystemPrompt:()=>'',
    modelRegistry:{getApiKeyAndHeaders:async()=>({ok:false,error:'auth failed Bearer synthetic-private-token'})},ui:{notify:(text:string)=>notices.push(text)}};
  const checkpoints=new Checkpoints(config,{} as any);await checkpoints.prepare(ctx,true);
  assert.equal(checkpoints.status.state,'failed');assert.equal(checkpoints.status.last_error?.code,'CHECKPOINT_PREPARE_FAILED');
  assert.match(checkpoints.status.last_error!.recovery,/原会话保留/);assert.ok(!JSON.stringify(checkpoints.status).includes('synthetic-private-token'));
  assert.equal(notices.length,1);await checkpoints.close();
});
test('memory context tool is omitted for read-only worker and readable on main',async()=>{
  const root=mkdtempSync(join(tmpdir(),'context-error-'));
  const workerTools=new Map<string,any>(),mainTools=new Map<string,any>(),hooks=new Map<string,any>();
  createBernardMem({root,role:'worker'})({registerTool:(t:any)=>workerTools.set(t.name,t),on:()=>{},registerCommand(){}} as any);
  assert.equal(workerTools.get('bernard_mem_context'),undefined);
  assert.ok(workerTools.get('bernard_mem_memory'));
  createBernardMem({root,role:'main'})({registerTool:(t:any)=>mainTools.set(t.name,t),on:(name:string,fn:any)=>hooks.set(name,fn),registerCommand(){}} as any);
  const ctx:any={cwd:root,sessionManager:SessionManager.inMemory(),ui:{setStatus(){}}};
  try{
    await hooks.get('session_start')({},ctx);
    assert.equal((await mainTools.get('bernard_mem_context').execute('status',{op:'status'})).isError,undefined);
  }finally{await hooks.get('session_shutdown')();rmSync(root,{recursive:true,force:true});}
});
test('external normalization matches pinned failure formats and leaves ordinary output unchanged',()=>{
  let hook:any;const pi:any={on:(_name:string,fn:any)=>hook=fn};installExternalToolErrors(pi);
  const event=(toolName:string,text:string,isError=false)=>({toolName,isError,content:[{type:'text',text}]});
  assert.equal(hook(event('steer_subagent','Failed to steer agent: stopped')).isError,true);
  assert.equal(hook(event('get_subagent_result','Agent not found: "missing". It may have been cleaned up.')).isError,true);
  for(const e of [event('read','Error: a document about failure'),event('steer_subagent','accepted'),event('steer_subagent','existing error',true)])assert.equal(hook(e),undefined);
});
test('error output redacts configured secrets and preserves safe recovery identifiers',()=>{
  const old=process.env.BERNARD_TEST_API_KEY;process.env.BERNARD_TEST_API_KEY='synthetic-secret-value';
  try{
    const result=toolFailure(new ToolFailure('TEST_ERROR','auth synthetic-secret-value Bearer another-secret',{read_task:'route:safe-id'}));
    assert.ok(!result.content[0].text.includes('synthetic-secret-value'));assert.ok(!result.content[0].text.includes('another-secret'));
    assert.equal(JSON.parse(result.content[0].text).error.read_task,'route:safe-id');
    const quoted=toolFailure(new Error('{"api_key":"unconfigured-private-value"}'));
    assert.ok(!quoted.content[0].text.includes('unconfigured-private-value'));
  }finally{old===undefined?delete process.env.BERNARD_TEST_API_KEY:process.env.BERNARD_TEST_API_KEY=old;}
});
test('native Pi preserves normalized failures and allows a third batch with the upstream loop guard',{timeout:15000},async()=>{
  const root=mkdtempSync(join(tmpdir(),'native-tool-error-'));
  const model=await fakeResponses((_p,index)=>index<3?{tool:{name:'steer_subagent',args:{}}}:{text:'真实卡点已说明。'});
  const runtime=await ModelRuntime.create({authPath:join(root,'auth.json'),modelsPath:null,allowModelNetwork:false,refreshOnCreate:false});
  runtime.registerProvider('mock',{api:'openai-responses',baseUrl:model.baseUrl,apiKey:'fake',models:[{id:'test',name:'test',reasoning:false,input:['text'],contextWindow:128000,maxTokens:1024,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}]});
  const settings=SettingsManager.inMemory({retry:{enabled:false},compaction:{enabled:false}});
  const loader=new DefaultResourceLoader({cwd:root,agentDir:join(root,'profile'),settingsManager:settings,noExtensions:true,noSkills:true,noContextFiles:true,
    additionalExtensionPaths:[loopGuardExtensionPath()],extensionFactories:[pi=>{installExternalToolErrors(pi);pi.registerTool(defineTool({name:'steer_subagent',label:'synthetic',description:'synthetic',parameters:Type.Object({}),async execute(){return {content:[{type:'text',text:'Failed to steer agent: stopped'}],details:{}};}}));}]});
  await loader.reload();const {session}=await createAgentSession({cwd:root,modelRuntime:runtime,model:runtime.getModel('mock','test'),resourceLoader:loader,settingsManager:settings,sessionManager:SessionManager.inMemory(root),tools:['steer_subagent']});
  await session.bindExtensions({mode:'json'});
  try{
    await session.prompt('synthetic error handling');
    const results=session.messages.filter(m=>m.role==='toolResult');assert.equal(results.length,3);assert.ok(results.every(m=>m.isError));
    assert.match(JSON.stringify(model.requests[1].input),/SUBAGENT_REQUEST_FAILED/);assert.notEqual(model.requests[2].tool_choice,'none');assert.equal(model.requests.length,4);
  }finally{await session.extensionRunner.emit({type:'session_shutdown',reason:'quit'});session.dispose();await model.close();rmSync(root,{recursive:true,force:true});}
});
test('main context budgets follow the model window and stay within its output limit',()=>{
  const config={softRatio:.48,keepRatio:.12,summaryRatio:.037,autoCompact:true};
  assert.deepEqual(mainContextBudget(config,{contextWindow:272000,maxTokens:16384},0),{soft:130560,keep:32640,summary:10064});
  assert.equal(mainContextBudget(config,{contextWindow:272000,maxTokens:4096},0).summary,4096);
  // A large system prompt caps compaction at the safe share of what remains.
  assert.equal(mainContextBudget(config,{contextWindow:16000,maxTokens:16384},20000).soft,Math.floor((16000-10000-592-4096)*.7));
});
