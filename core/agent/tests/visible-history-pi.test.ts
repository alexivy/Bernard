import {mockMainPublication} from './mock-main-publication.ts';
/** [CC] Actual installed public Pi SDK, synthetic provider, real broker authorization validator and SQLite helper. */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,mkdirSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer,createConnection} from 'node:net';
import {createInterface} from 'node:readline';
import {createAgentSession,DefaultResourceLoader,ModelRuntime,SessionManager,SettingsManager} from '@earendil-works/pi-coding-agent';
import {createAssistantMessageEventStream,getCurrentTools} from '@earendil-works/pi-ai';
import {installVisibleChatHistory,type HistoryScope} from '../runtime/visible-chat-history.ts';
import {MainIngress} from '../runtime/main-ingress.ts';
import {jsonRequest} from '../runtime/broker-client.ts';

test('broker main exposes no-config cross-channel history through the public Pi tool',{timeout:15000},async()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'history-pi-'))),state=join(root,'.bernard/agent');mkdirSync(state,{recursive:true});
 const db=new DatabaseSync(join(state,'tasks.sqlite'));db.exec('PRAGMA journal_mode=WAL');
 const web='webchat:bernard',im='feishu:synthetic-owner',bridge='bridge:web:synthetic',project='synthetic';
 const routes=[{channel:web,origin:web,delivery:'catalog' as const},{channel:im,origin:im},{channel:bridge,origin:bridge}];
 let binding:any,client:ReturnType<typeof installVisibleChatHistory>|undefined,session:any,finish!:(e?:unknown)=>void;
 const completed=new Promise<void>((resolve,reject)=>finish=e=>e?reject(e):resolve());
 let requests=0,checks=0;const tools:string[][]=[],results:any[]=[];
 const socketPath=join(root,'control.sock'),token='synthetic-ingress-token-no-real-secrets';
 const ingress=new MainIngress({root,db,token,project,routes,
  validatePrompt:()=>({ok:true,session_id:'synthetic-session',turn_id:'synthetic-turn'}),prepare:(_r,_p,b)=>binding=b.execution,
  runner:{async state(){return {sessionId:'synthetic-session'};},async control(){return {};},async close(){},async run(){
   try{
    ingress.beginExecution(binding);
    await session.prompt('synthetic history request');await session.prompt('continued synthetic session');
    ingress.validateToolExecution(binding);
    const text=mockMainPublication(ingress,binding,'synthetic final reply');finish();return text;
   }catch(e){finish(e);throw e;}
  }},deliver:async()=>{}});
 // [CC] Synthetic local broker control transport uses the production execution validator.
 // [CC] There is no content-query operation: text is read only by the actual child helper.
 const sockets=new Set<any>();
 const server=createServer(s=>{sockets.add(s);s.on('close',()=>sockets.delete(s));const lines=createInterface({input:s});
  lines.once('line',line=>{const c=JSON.parse(line);lines.close();
   if(c.op==='conversation'){ingress.attach(s,c);return;}
   try{assert.equal(c.op,'main_tool_check');ingress.validateToolExecution(c.execution);checks++;s.end(JSON.stringify({ok:true,data:{ready:true}})+'\n');}
   catch{s.end(JSON.stringify({ok:false,error:'main_execution_required'})+'\n');}
  });
 });
 await new Promise<void>(r=>server.listen(socketPath,r));
 const before={role:process.env.BERNARD_ROLE,host:process.env.BERNARD_MAIN_HOST};
 process.env.BERNARD_ROLE='front';process.env.BERNARD_MAIN_HOST='broker';
 try{
  for(const [index,channel] of [web,im,bridge].entries())db.prepare('INSERT INTO main_turns(id,route,kind,payload,status,created,approved) VALUES(?,?,?,?,?,?,?)').run('historical-'+index,channel,'reply',JSON.stringify({type:'prompt',message:'中文 input '+channel,decision:{send:true,message:'中文 main '+channel}}),'delivered',Date.now()-10000,index+1);
  const runtime=await ModelRuntime.create({authPath:join(root,'auth.json'),modelsPath:null,modelsStorePath:join(root,'models-store.json'),refreshOnCreate:false,allowModelNetwork:false});
  runtime.registerProvider('synthetic-history',{api:'synthetic-history' as any,baseUrl:'http://synthetic.invalid',apiKey:'synthetic-key',models:[{id:'fake',name:'fake',reasoning:false,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:100000,maxTokens:1000}],
   streamSimple:(model:any,context:any)=>{
    const n=++requests,s=createAssistantMessageEventStream();tools.push(getCurrentTools(context.messages).map(t=>t.name));
    queueMicrotask(()=>{const call=n%2===1;
     const content=call?[{type:'toolCall',id:'history-'+n,name:'bernard_chat_history',arguments:{op:'search',pattern:'中文',limit:10}}]:[{type:'text',text:'synthetic done'}];
     const message:any={role:'assistant',api:model.api,provider:model.provider,model:model.id,timestamp:Date.now(),content,stopReason:call?'toolUse':'stop',usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}};
     s.push({type:'start',partial:message});s.push({type:'done',reason:message.stopReason,message});s.end();
    });return s;
   }} as any);
  const settings=SettingsManager.inMemory({compaction:{enabled:false},retry:{enabled:false},cacheWarming:{enabled:false}} as any);
  const loader=new DefaultResourceLoader({cwd:root,agentDir:join(root,'agent'),settingsManager:settings,noExtensions:true,noSkills:true,noContextFiles:true,noThemes:true,noPromptTemplates:true,systemPrompt:'Synthetic only',extensionFactories:[pi=>{
   client=installVisibleChatHistory(pi,{root,capture:():HistoryScope=>binding?{role:'front',project,execution:{...binding}}:undefined,
    authorize:async (fixed,signal)=>{await jsonRequest(socketPath,{op:'main_tool_check',execution:fixed.execution},10000,2000000,signal);}});
   pi.on('before_agent_start',()=>pi.setActiveTools(['bernard_chat_history']));
  }]});
  await loader.reload();assert.deepEqual(loader.getExtensions().errors,[]);
  ({session}=await createAgentSession({cwd:root,agentDir:join(root,'agent'),modelRuntime:runtime,model:runtime.getModel('synthetic-history','fake')!,resourceLoader:loader,sessionManager:SessionManager.inMemory(root),settingsManager:settings,tools:['bernard_chat_history']}));
  await session.bindExtensions({});session.subscribe((event:any)=>{if(event.type==='tool_execution_end')results.push({...event.result,test_isError:event.isError});});
  const peer=createConnection(socketPath);sockets.add(peer);peer.on('close',()=>sockets.delete(peer));const lines=createInterface({input:peer});
  const ready=new Promise<void>(r=>lines.once('line',()=>r()));await new Promise<void>(r=>peer.once('connect',r));
  peer.write(JSON.stringify({op:'conversation',version:1,token,project,channel:web})+'\n');await ready;
  peer.write(JSON.stringify({id:'submit',method:'submit',params:{text:'synthetic main request'}})+'\n');await completed;
  assert.equal(requests,4);assert.equal(results.length,2);assert(checks>=6);assert(tools.every(names=>names.includes('bernard_chat_history')));
  for(const result of results){const data=JSON.parse(result.content[0].text);assert(!data.error,JSON.stringify(data));assert.equal(data.items.length,6);assert.deepEqual(new Set(data.items.map((x:any)=>x.channel)),new Set([web,im,bridge]));assert.deepEqual(data.coverage.channels,[]);assert.equal(data.coverage.channel_scope,'all_instance_sources');assert(Buffer.byteLength(result.content[0].text)<=32768);}
  assert.throws(()=>ingress.validateToolExecution({...binding,token:'forged'}));
 }finally{
  await client?.close();session?.dispose();await ingress.close();for(const s of sockets)s.destroy();await new Promise<void>(r=>server.close(()=>r()));db.close();rmSync(root,{recursive:true,force:true});
  if(before.role===undefined)delete process.env.BERNARD_ROLE;else process.env.BERNARD_ROLE=before.role;
  if(before.host===undefined)delete process.env.BERNARD_MAIN_HOST;else process.env.BERNARD_MAIN_HOST=before.host;
 }
});
