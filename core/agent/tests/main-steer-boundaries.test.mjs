import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {createAgentSession,DefaultResourceLoader,ModelRuntime,SessionManager,SettingsManager,defineTool} from '@earendil-works/pi-coding-agent';
import {createAssistantMessageEventStream} from '@earendil-works/pi-ai';
import {Type} from 'typebox';
import {MainSteer} from '../runtime/main-steer.ts';
import {installMainSteer} from '../runtime/main-steer-extension.ts';

const defer=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
const until=async fn=>{const end=Date.now()+5000;while(!fn()){assert(Date.now()<end,'synthetic lifecycle deadline');await new Promise(r=>setTimeout(r,5));}};
async function fixture({respond,tool=async()=>{},executionMode='parallel',extra=()=>{},transport,autoCompact=false}={}){
 const root=mkdtempSync(join(tmpdir(),'boundaries-')),db=new DatabaseSync(join(root,'state.sqlite'));
 db.exec('CREATE TABLE main_turns(id TEXT PRIMARY KEY,route TEXT,kind TEXT,payload TEXT,status TEXT,created INTEGER,error TEXT,approved INTEGER DEFAULT 0)');
 const ledger=new MainSteer(db),requests=[],errors=[],snapshots=[],events=[];let before=0,settled=0,binding={id:'root',token:'synthetic'},bound=false;
 const input=(id,time=1001)=>{
  db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created) VALUES(?,'webchat:a','user',?,'pending',?)").run(id,JSON.stringify({type:'prompt',message:id}),time);
  return ledger.admit(id,'root','webchat:a',time);
 };
 db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created) VALUES('root','webchat:a','user',?,'running',1000)").run(JSON.stringify({type:'prompt',message:'ROOT'}));ledger.start('root','webchat:a',1000);
 const runtime=await ModelRuntime.create({authPath:join(root,'fake-auth.json'),modelsPath:null,allowModelNetwork:false,refreshOnCreate:false});
 runtime.registerProvider('synthetic',{api:'synthetic-in-process',apiKey:'fake-only',baseUrl:'http://unused.invalid',models:[{id:'test',name:'test',reasoning:false,input:['text'],contextWindow:128000,maxTokens:1024,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}],streamSimple(model,context,options){
  const stream=createAssistantMessageEventStream(),n=requests.push(structuredClone(context))-1;
  const message={role:'assistant',api:model.api,provider:model.provider,model:model.id,timestamp:Date.now(),content:[],stopReason:'pending',usage:{input:autoCompact?30000:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:autoCompact?30000:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}};
  void (async()=>{
   try{
    await options.onPayload?.(context,model);stream.push({type:'start',partial:message});
    const result=await Promise.race([respond?.(n,context)??{text:'done'},new Promise((_,reject)=>options.signal?.addEventListener('abort',()=>reject(Error('synthetic abort')),{once:true}))]);
    if(result.tools){
     message.content=result.tools.map((name,index)=>({type:'toolCall',id:'tool-'+n+'-'+index,name,arguments:{}}));message.stopReason='toolUse';
     for(const [contentIndex,toolCall] of message.content.entries()){stream.push({type:'toolcall_start',contentIndex,partial:message});stream.push({type:'toolcall_end',contentIndex,toolCall,partial:message});}
    }else {message.content=[{type:'text',text:result.text??'done'}];message.stopReason='stop';stream.push({type:'text_start',contentIndex:0,partial:message});stream.push({type:'text_delta',contentIndex:0,delta:message.content[0].text,partial:message});stream.push({type:'text_end',contentIndex:0,content:message.content[0].text,partial:message});}
    stream.push({type:'done',reason:message.stopReason,message});stream.end();
   }catch(error){message.stopReason=options.signal?.aborted?'aborted':'error';message.errorMessage=String(error);stream.push({type:'error',reason:message.stopReason,error:message});stream.end();}
  })();return stream;
 }});
 const settings=SettingsManager.inMemory({retry:{enabled:false},compaction:{enabled:autoCompact,keepRecentTokens:32,reserveTokens:autoCompact?127000:32}});
 const loader=new DefaultResourceLoader({cwd:root,agentDir:join(root,'profile'),settingsManager:settings,noExtensions:true,noSkills:true,noContextFiles:true,noPromptTemplates:true,extensionFactories:[pi=>{
  pi.on('before_agent_start',()=>before++);
  pi.on('context',(_event,ctx)=>{if(!bound){binding={...binding,...ledger.bind('root',ctx.sessionManager.getSessionFile(),ctx.sessionManager.getSessionId())};bound=true;}});
  installMainSteer(pi,{binding:()=>binding,refresh:snapshot=>{snapshots.push(snapshot);binding={...binding,...snapshot};},invalid:()=>errors.push('invalid'),request:async(data,control)=>{
   assert(Number.isFinite(control.deadlineAt)&&control.deadlineAt>Date.now()-1000&&control.deadlineAt<=Date.now()+10000);
   const call=()=>data.op==='main_steer_context'?ledger.context(data.execution,data.leaf,data.batches):ledger.checkpoint(data.execution,data);
   return transport?transport(data,call):call();
  }});
  pi.on('agent_settled',()=>settled++);
  for(const name of ['effect_a','effect_b'])pi.registerTool(defineTool({name,label:name,description:'Synthetic in-memory side effect',parameters:Type.Object({}),executionMode,execute:async()=>{await tool(name);return {content:[{type:'text',text:name+' done'}],details:{}};}}));
  extra(pi,{input,ledger,db});
 }]});
 await loader.reload();assert.equal(loader.getExtensions().errors.length,0);
 const {session}=await createAgentSession({cwd:root,agentDir:join(root,'profile'),modelRuntime:runtime,model:runtime.getModel('synthetic','test'),resourceLoader:loader,settingsManager:settings,sessionManager:SessionManager.create(root,join(root,'sessions')),tools:['effect_a','effect_b']});
 await session.bindExtensions({mode:'json'});
 session.subscribe(event=>events.push(event));
 return {session,ledger,db,input,requests,errors,snapshots,events,get before(){return before;},get settled(){return settled;},async close(){session.dispose();db.close();}};
}

for(const mode of ['parallel','sequential'])test('reasoning and '+mode+' tool batch append only after selected tool effects finish',async()=>{
 const modelGate=defer(),toolGate=defer(),effects=[];
 const f=await fixture({executionMode:mode,respond:async n=>{if(n===0){await modelGate.promise;return {tools:['effect_a','effect_b']};}return {text:'revised'};},tool:async name=>{effects.push(name);await toolGate.promise;}});
 try{
  const run=f.session.prompt('ROOT');await until(()=>f.requests.length===1);assert(f.input('DURING_REASONING'));
  modelGate.resolve();await until(()=>effects.length>0);assert(f.input('DURING_TOOLS',1002));assert.equal(f.requests.length,1);
  assert.equal(f.db.prepare('SELECT count(*) n FROM main_steer_batches').get().n,0);
  toolGate.resolve();await run;
  assert.deepEqual(effects,['effect_a','effect_b']);assert.equal(f.requests.length,2);assert.equal(f.before,1);assert.equal(f.settled,1);assert.equal(f.errors.length,0);
  assert(JSON.stringify(f.requests[1]).includes('DURING_REASONING'));assert(JSON.stringify(f.requests[1]).includes('DURING_TOOLS'));
  assert.equal(f.ledger.get('root').consumed,3);assert.equal(f.ledger.get('root').sealed,1);f.ledger.approve('root','revised');
 }finally{modelGate.resolve();toolGate.resolve();await f.close();}
});

test('input after turn_end checkpoint is pulled at before_settle and starts no new user run',async()=>{
 let added=false;
 const f=await fixture({extra:(pi,{input})=>pi.on('turn_end',()=>{if(!added){added=true;assert(input('FINAL_WINDOW'));}})});
 try{await f.session.prompt('ROOT');assert.equal(f.requests.length,2);assert.equal(f.before,1);assert.equal(f.settled,1);assert.equal(f.errors.length,0);f.ledger.approve('root','done');}finally{await f.close();}
});

test('input during startup is preserved and continues the already-bound execution',async()=>{
 const f=await fixture({extra:(pi,{input})=>pi.on('before_agent_start',()=>{assert(input('STARTUP_INPUT'));})});
 try{await f.session.prompt('ROOT');assert.equal(f.requests.length,2);assert.equal(f.before,1);assert.equal(f.errors.length,0);assert(JSON.stringify(f.requests[1]).includes('STARTUP_INPUT'));f.ledger.approve('root','done');}finally{await f.close();}
});

test('abort at the actionable boundary may persist the draft but never pretends it was consumed',async()=>{
 let added=false,aborted=false;
 const f=await fixture({extra:(pi,{input})=>{
  pi.on('context',()=>{if(!added){added=true;input('ABORT_AT_APPEND');}});
  pi.on('turn_end',(event,ctx)=>{if(!aborted&&event.entries.some(e=>e.type==='custom_message')){aborted=true;ctx.abort();}});
 }});
 try{
  await f.session.prompt('ROOT');assert(aborted);assert.equal(f.requests.length,1);assert.throws(()=>f.ledger.approve('root'),/approval_blocked/);
  f.ledger.finish('root',false);f.ledger.recover();assert(f.ledger.blocked());
  assert.equal(f.db.prepare('SELECT count(*) n FROM main_steer_batches').get().n,1);
  assert.equal(f.db.prepare("SELECT status FROM main_turns WHERE id='ABORT_AT_APPEND'").get().status,'steer_blocked');
 }finally{await f.close();}
});

test('lost append response blocks approval and does not duplicate or fallback an attempted batch',async()=>{
 let f,added=false,lost=false;
 f=await fixture({extra:(pi,{input})=>pi.on('context',()=>{if(!added){added=true;input('LOST_APPEND_ACK');}}),transport:async(data,call)=>{
  const result=call();if(data.op==='main_steer_checkpoint'&&result.batch&&!lost){lost=true;throw Error('synthetic lost ACK');}return result;
 }});
 try{
  await f.session.prompt('ROOT');assert(lost);assert.throws(()=>f.ledger.approve('root'),/approval_blocked/);
  assert.equal(f.requests.length,1);assert.equal(f.db.prepare('SELECT count(*) n FROM main_steer_batches').get().n,1);
  f.ledger.finish('root',false);assert(f.ledger.blocked());assert.equal(f.db.prepare("SELECT status FROM main_turns WHERE id='LOST_APPEND_ACK'").get().status,'steer_blocked');
 }finally{await f.close();}
});

test('abort during reasoning leaves never-attempted inputs eligible for one queue fallback',async()=>{
 const gate=defer(),f=await fixture({respond:async()=>{await gate.promise;return {text:'unused'};}});
 try{
  const run=f.session.prompt('ROOT');await until(()=>f.requests.length===1);f.input('ABORT_BEFORE_APPEND');await f.session.abort();await run;
  f.ledger.finish('root',false);assert.equal(f.db.prepare('SELECT count(*) n FROM main_steer_batches').get().n,0);
  assert.equal(f.db.prepare("SELECT status FROM main_turns WHERE id='ABORT_BEFORE_APPEND'").get().status,'pending');assert.equal(f.ledger.blocked(),false);assert.throws(()=>f.ledger.approve('root'),/approval_blocked/);
 }finally{gate.resolve();await f.close();}
});

test('compaction cannot hide an unresolved appended batch; consumed authority survives later compaction',async()=>{
 let added=false,compactionGate;
 const f=await fixture({autoCompact:true,respond:async n=>({text:n===0?'synthetic long draft '.repeat(1000):'synthetic compacted result'}),extra:(pi,{input})=>{
  pi.on('context',()=>{if(!added){added=true;input('COMPACT_INPUT');}});
  pi.on('turn_end',(event,ctx)=>{if(event.entries.some(e=>e.type==='custom_message'))compactionGate=ctx;});
 }});
 try{
  await f.session.prompt('ROOT');assert(compactionGate);assert.equal(f.ledger.get('root').consumed,2);assert.equal(f.errors.length,0);
  assert(f.events.some(e=>e.type==='compaction_end'&&e.reason==='threshold'&&e.aborted));
  assert(f.events.some(e=>e.type==='compaction_end'&&e.reason==='threshold'&&e.result&&!e.aborted));
  assert(f.session.sessionManager.getBranch().some(e=>e.type==='compaction'));
  assert.equal(f.ledger.snapshot('root',2).inputs.length,2);
  f.ledger.approve('root','synthetic compacted result');
 }finally{await f.close();}
});
