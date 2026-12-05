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
import {MainPublication} from '../runtime/main-publication.ts';

for(const behavior of ['direct','review','scheduled','empty','mixed-then-final','pure-continue','tool-terminate','discarded','length','aborted'] as const)test('Pi final-entry publication: '+behavior,async()=>{
 const cwd=mkdtempSync(join(tmpdir(),'main-pi-stream-')),id=randomUUID(),publication=new MainPublication(id,1),actions:any[]=[],requests:string[][]=[],raw:string[]=[],deadlineControls:any[]=[];
 const mixed=behavior==='mixed-then-final'||behavior==='tool-terminate';let sideEffects=0;
 let release!:()=>void,first!:()=>void;const gate=new Promise<void>(r=>release=r),firstChunk=new Promise<void>(r=>first=r);
 const binding={id,token:'synthetic-only-capability'};
 const runtime=await ModelRuntime.create({authPath:join(cwd,'auth.json'),modelsPath:null,modelsStorePath:join(cwd,'models-store.json'),refreshOnCreate:false,allowModelNetwork:false});
 runtime.registerProvider('synthetic-stream',{api:'synthetic-stream' as any,baseUrl:'http://synthetic.invalid',apiKey:'synthetic-key',
  models:[{id:'fake',name:'fake',reasoning:false,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:100000,maxTokens:1000}],
  streamSimple:(model:any,context:any,options:any)=>{
   const turn=requests.push(getCurrentTools(context.messages).map(t=>t.name)),s=createAssistantMessageEventStream();
   void (async()=>{
    await options?.onPayload?.({},model);await options?.onResponse?.({headers:new Headers(),status:200} as any,model);
    const message:any={role:'assistant',api:model.api,provider:model.provider,model:model.id,timestamp:Date.now(),content:[],stopReason:'pending',usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}};
    s.push({type:'start',partial:message});
    const text=(value:string)=>{const index=message.content.length;message.content.push({type:'text',text:value});s.push({type:'text_start',contentIndex:index,partial:message});s.push({type:'text_delta',contentIndex:index,delta:value,partial:message});s.push({type:'text_end',contentIndex:index,content:value,partial:message});};
    if(turn===1&&behavior==='pure-continue'){text('Checking before continuing');message.stopReason='stop';}else if(turn===1&&mixed){
     text('Checking before the tool');const call={type:'toolCall' as const,id:'call-1',name:'synthetic_read',arguments:{}};
     message.content.push(call);s.push({type:'toolcall_start',contentIndex:1,partial:message});s.push({type:'toolcall_end',contentIndex:1,toolCall:call,partial:message});message.stopReason='toolUse';
    }else{
     if(behavior!=='empty'){text('Hello');first();await gate;text(' world');}
     message.stopReason=behavior==='length'?'length':behavior==='aborted'?'aborted':'stop';
    }
    if(message.stopReason==='aborted')s.push({type:'error',reason:'aborted',error:message});else s.push({type:'done',reason:message.stopReason,message});s.end();
   })().catch(error=>s.end({role:'assistant',content:[],api:model.api,provider:model.provider,model:model.id,stopReason:'error',errorMessage:String(error),timestamp:Date.now(),usage:{} as any}));return s;
  }} as any);
 const settings=SettingsManager.inMemory({compaction:{enabled:false},retry:{enabled:false},cacheWarming:{enabled:false}} as any);
 const loader=new DefaultResourceLoader({cwd,agentDir:join(cwd,'agent'),settingsManager:settings,noExtensions:true,noSkills:true,noContextFiles:true,noThemes:true,noPromptTemplates:true,systemPrompt:'Synthetic test only',extensionFactories:[pi=>{
  const boundary=installMainReply(pi,async(b,data,control)=>{assert.deepEqual(b,binding);deadlineControls.push(control);actions.push(data);return data.action==='parent_text'?{accepted:true}:publication.accept(data,'actions');});
  pi.registerTool({name:'synthetic_read',label:'read',description:'Synthetic read',parameters:Type.Object({}),async execute(){assert.deepEqual(actions.filter(a=>a.action==='parent_text').map(a=>a.text),['Checking before the tool']);sideEffects++;return {content:[{type:'text',text:'PRIVATE tool result'}],details:{},terminate:behavior==='tool-terminate'};}});
  if(behavior==='pure-continue')pi.on('turn_end',event=>requests.length===1?{entries:[...event.entries,{type:'custom_message',customType:'continue_fixture',content:'Continue with the same input',display:false}],continue:true}:undefined);
  if(behavior==='discarded')pi.on('turn_end',event=>({entries:[...event.entries,{type:'context_edit',targetId:event.messageEntryId,replacement:null}]}));
  pi.on('before_agent_start',()=>{boundary.reset({turn_id:id,channel:'feishu:synthetic',project:'synthetic',mode:behavior==='review'?'review':'user',...(behavior==='scheduled'?{scheduled:true as const}:{}),execution:binding,reply_control:{required:true,input_version:1,parentBound:true}});});
 }]});
 await loader.reload();assert.equal(loader.getExtensions().errors.length,0);
 const {session}=await createAgentSession({cwd,agentDir:join(cwd,'agent'),modelRuntime:runtime,model:runtime.getModel('synthetic-stream','fake')!,resourceLoader:loader,sessionManager:SessionManager.inMemory(cwd),settingsManager:settings,tools:['synthetic_read']});
 try{
  await session.bindExtensions({});session.subscribe(event=>raw.push(event.type));
  const running=session.prompt('Synthetic request');
  if(!['empty','tool-terminate'].includes(behavior)){
   await Promise.race([firstChunk,new Promise((_,reject)=>setTimeout(()=>reject(Error('native stream deadline')),3000))]);
   assert.equal(actions.filter(a=>a.action!=='parent_text').length,0);assert.throws(()=>publication.settle(id,1,'actions','Hello'));assert(!raw.includes('agent_settled'));
  }
  release();await running;
  assert.equal(sideEffects,mixed?1:0);assert.equal(requests.length,behavior==='mixed-then-final'||behavior==='pure-continue'?2:1,'no extra writing turn');
  for(const tools of requests){assert(tools.includes('synthetic_read'));assert(!tools.some(t=>['bernard_main_reply_mode','bernard_notify_owner','bernard_main_progress'].includes(t)));}
  assert(!JSON.stringify(actions).includes('PRIVATE'));assert(raw.includes('agent_end'));assert(raw.includes('agent_settled'));
  const seals=actions.filter(a=>a.action==='seal_final');
  const settle=()=>publication.settle(id,1,'actions',session.getLastAssistantText()??'');
  if(['discarded','length','aborted','tool-terminate'].includes(behavior)){assert.equal(seals.length,0);assert.throws(settle);}
  else{
   const text=behavior==='empty'?'':'Hello world';assert.equal(actions.length,mixed||behavior==='pure-continue'?2:1);if(behavior==='pure-continue')assert.equal(actions[0].text,'Checking before continuing');assert.deepEqual(seals[0],{action:'seal_final',entry:session.sessionManager.getBranch().at(-1)!.id,text,input_version:1});
   assert.deepEqual(settle(),text?{mode:'speak',text}:{mode:'silent'});
   assert(deadlineControls.every(control=>Number.isFinite(control.deadlineAt)&&control.deadlineAt>Date.now()-1000&&control.deadlineAt<=Date.now()+10000));
  }
 }finally{release();session.dispose();}
});
