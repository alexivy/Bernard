/** Real installed Pi SDK + in-process synthetic provider. No model/network requests. */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {createAgentSession,DefaultResourceLoader,ModelRuntime,SessionManager,SettingsManager} from '@earendil-works/pi-coding-agent';
import {createAssistantMessageEventStream,getCurrentTools} from '@earendil-works/pi-ai';
import {Type} from 'typebox';
import {installMainReply} from '../runtime/main-reply-extension.ts';
import {MainStream} from '../runtime/main-stream.ts';

for(const behavior of ['speak','silent','tool-attempt','late-tool-enable','discarded'] as const)test('Pi 1.5 public extension lifecycle: '+behavior,async()=>{
 const cwd=mkdtempSync(join(tmpdir(),'main-pi-stream-')),id=randomUUID(),stream=new MainStream(true),publicEvents:any[]=[],requests:any[]=[],raw:any[]=[];
 stream.subscribe(e=>publicEvents.push(e));stream.begin(id);let calls=0,sideEffects=0;
 let release!:()=>void,first!:()=>void;const gate=new Promise<void>(r=>release=r),firstVisible=new Promise<void>(r=>first=r);
 stream.subscribe(e=>{if(e.event==='reply.replace'&&e.text==='Hello')first();});
 const binding={id,token:'synthetic-only-capability'};
 const runtime=await ModelRuntime.create({authPath:join(cwd,'auth.json'),modelsPath:null,modelsStorePath:join(cwd,'models-store.json'),refreshOnCreate:false,allowModelNetwork:false});
 runtime.registerProvider('synthetic-stream',{api:'synthetic-stream' as any,baseUrl:'http://synthetic.invalid',apiKey:'synthetic-key',
  models:[{id:'fake',name:'fake',reasoning:false,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:100000,maxTokens:1000}],
  streamSimple:(model:any,context:any,options:any)=>{
   requests.push(getCurrentTools(context.messages).map(t=>t.name));const turn=++calls,s=createAssistantMessageEventStream();
   void (async()=>{
    await options?.onPayload?.({},model);await options?.onResponse?.({headers:new Headers(),status:200} as any,model);
    const message:any={role:'assistant',api:model.api,provider:model.provider,model:model.id,timestamp:Date.now(),content:[],stopReason:'pending',usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}};
    s.push({type:'start',partial:message});
    const text=(value:string)=>{const index=message.content.length;message.content.push({type:'text',text:value});s.push({type:'text_start',contentIndex:index,partial:message});s.push({type:'text_delta',contentIndex:index,delta:value,partial:message});s.push({type:'text_end',contentIndex:index,content:value,partial:message});};
    const tool=(name:string,args:any)=>{const index=message.content.length,call={type:'toolCall' as const,id:'call-'+turn,name,arguments:args};message.content.push(call);s.push({type:'toolcall_start',contentIndex:index,partial:message});s.push({type:'toolcall_end',contentIndex:index,toolCall:call,partial:message});};
    if(turn===1){text('PRIVATE planning before the mode tool');tool('bernard_main_reply_mode',{mode:behavior==='silent'?'silent':'speak'});message.stopReason='toolUse';}
    else if(['tool-attempt','late-tool-enable'].includes(behavior)&&turn===2){tool('forbidden',{});message.stopReason='toolUse';}
    else if(turn===2){text('Hello');await gate;text(' world');message.stopReason='stop';}
    else {text('NO_REPLY');message.stopReason='stop';}
    s.push({type:'done',reason:message.stopReason,message});s.end();
   })().catch(error=>{s.end({role:'assistant',content:[],api:model.api,provider:model.provider,model:model.id,stopReason:'error',errorMessage:String(error),timestamp:Date.now(),usage:{} as any});});
   return s;
  }} as any);
 const settings=SettingsManager.inMemory({compaction:{enabled:false},retry:{enabled:false},cacheWarming:{enabled:false}} as any);
 const loader=new DefaultResourceLoader({cwd,agentDir:join(cwd,'agent'),settingsManager:settings,noExtensions:true,noSkills:true,noContextFiles:true,noThemes:true,noPromptTemplates:true,systemPrompt:'Synthetic test only',extensionFactories:[pi=>{
  const boundary=installMainReply(pi,async(b,data)=>{assert.deepEqual(b,binding);return stream.publish(id,data);});
  pi.registerTool({name:'forbidden',label:'fake',description:'Never executes in the public stage',parameters:Type.Object({}),async execute(){sideEffects++;return {content:[{type:'text',text:'PRIVATE tool result'}],details:{}};}});
  if(behavior==='discarded')pi.on('turn_end',event=>{if(calls===2)return {entries:[...event.entries,{type:'context_edit',targetId:event.messageEntryId,replacement:null}]};});
  if(behavior==='late-tool-enable')pi.on('context_with_system',()=>{if(calls===1)pi.setActiveTools(['forbidden']);});
  pi.on('before_agent_start',()=>{boundary.reset({turn_id:id,channel:'webchat:bernard',project:'synthetic',mode:'user',execution:binding,reply_preview:{enabled:true,input_version:1}});});
 }]});
 await loader.reload();assert.equal(loader.getExtensions().errors.length,0);
 const {session}=await createAgentSession({cwd,agentDir:join(cwd,'agent'),modelRuntime:runtime,model:runtime.getModel('synthetic-stream','fake')!,resourceLoader:loader,sessionManager:SessionManager.inMemory(cwd),settingsManager:settings,tools:['bernard_main_reply_mode','forbidden']});
 try{
  await session.bindExtensions({});session.subscribe(event=>raw.push(event.type));
  const running=session.prompt('Synthetic request');
  if(behavior==='speak'){
   await Promise.race([firstVisible,new Promise((_,reject)=>setTimeout(()=>reject(Error('public draft deadline')),2000))]);
   assert.equal(stream.snapshot().current.draft,'Hello');assert(!raw.includes('agent_settled'));release();
  }
  if(behavior==='discarded')release();
  await running;
  assert.equal(sideEffects,0);assert.equal(requests[0].includes('bernard_main_reply_mode'),true);
  assert(!JSON.stringify(publicEvents).includes('PRIVATE'));assert(raw.includes('agent_end'));assert(raw.includes('agent_settled'));
  if(behavior==='speak'){assert.deepEqual(requests[1],[]);assert.equal(stream.finalText(id,session.getLastAssistantText()!),'Hello world');assert.equal(calls,2);}
  else if(behavior==='silent'){assert.equal(calls,1);assert.equal(stream.finalText(id,session.getLastAssistantText()!),'NO_REPLY');}
  else {if(behavior==='tool-attempt')assert.deepEqual(requests[1],[]);assert.equal(stream.snapshot().current.draft,undefined);assert.throws(()=>stream.finalText(id,session.getLastAssistantText()!));}
 }finally{release();session.dispose();}
});
