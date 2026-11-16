import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createAgentSession,ModelRuntime,DefaultResourceLoader,SettingsManager,SessionManager,defineTool} from '@earendil-works/pi-coding-agent';
import {Type} from 'typebox';
import {loopGuardExtensionPath,LOOP_GUARD_ENV} from '../../dependencies/loop-guard.ts';
import {fakeResponses,type Reply} from './fake-responses.ts';
async function fixture(reply:(i:number)=>Reply,result:(n:number)=>string,fail=false){
 const root=mkdtempSync(join(tmpdir(),'loop-upstream-')),model=await fakeResponses((_p,i)=>reply(i));let effects=0;
 const runtime=await ModelRuntime.create({authPath:join(root,'auth.json'),modelsPath:null,allowModelNetwork:false,refreshOnCreate:false});
 runtime.registerProvider('mock',{api:'openai-responses',baseUrl:model.baseUrl,apiKey:'synthetic',models:[{id:'guard',name:'guard',reasoning:false,input:['text'],contextWindow:128000,maxTokens:1024,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}]});
 const settings=SettingsManager.inMemory({retry:{enabled:false},compaction:{enabled:false}});
 const loader=new DefaultResourceLoader({cwd:root,agentDir:join(root,'profile'),settingsManager:settings,noExtensions:true,noSkills:true,noContextFiles:true,
  additionalExtensionPaths:[loopGuardExtensionPath()],extensionFactories:[pi=>pi.registerTool(defineTool({name:'synthetic_probe',label:'probe',description:'No side effects',parameters:Type.Object({key:Type.String()}),async execute(){effects++;const value=result(effects);if(fail)throw Error(value);return {content:[{type:'text',text:value}],details:{}};}}))]});
 await loader.reload();if(loader.getExtensions().errors.length){await model.close();throw Error(JSON.stringify(loader.getExtensions().errors));}
 const {session}=await createAgentSession({cwd:root,resourceLoader:loader,modelRuntime:runtime,model:runtime.getModel('mock','guard'),settingsManager:settings,sessionManager:SessionManager.inMemory(root),tools:['synthetic_probe']});
 await session.bindExtensions({mode:'json'});const settled:boolean[]=[];session.subscribe(e=>{if(e.type==='agent_settled')settled.push(e.aborted);});
 return {session,model,settled,effects:()=>effects,async close(){await session.extensionRunner.emit({type:'session_shutdown',reason:'quit'});session.dispose();await model.close();rmSync(root,{recursive:true,force:true});}};
}
const call=(key='same'):Reply=>({tool:{name:'synthetic_probe',args:{key}}});
for(const fail of [false,true])test(`original 0.1.2 ${fail?'failure':'success'}: third warns, fifth blocks, third block aborts; next request resets`,async()=>{
 let repeat=true;const f=await fixture(i=>repeat?call():i<10?call():{text:'after reset'},()=> 'unchanged',fail);
 try{
  await f.session.prompt('synthetic repeated calls');assert.equal(f.effects(),4);assert.equal(f.model.requests.length,7);assert.deepEqual(f.settled,[true]);
  assert(!JSON.stringify(f.model.requests[2].input).includes('loop-guard: you have called'));
  assert.equal(JSON.stringify(f.model.requests[3].input).match(/loop-guard: you have called/g)?.length,1);
  assert(JSON.stringify(f.model.requests[5].input).includes('blocked'));
  repeat=false;await f.session.prompt('new synthetic request');assert.equal(f.effects(),7);assert.deepEqual(f.settled,[true,false]);
 }finally{await f.close();}
});
test('changed arguments or changed results break the repeated sequence and sessions do not share counters',async()=>{
 const a=await fixture(i=>i<6?call(String(Math.floor(i/2))):{text:'finished'},()=> 'same');
 const b=await fixture(i=>i<7?call():{text:'finished'},n=>'changed '+n);
 try{await Promise.all([a.session.prompt('arguments'),b.session.prompt('results')]);assert.equal(a.effects(),6);assert.equal(b.effects(),7);assert.deepEqual(a.settled,[false]);assert.deepEqual(b.settled,[false]);assert(!JSON.stringify([...a.model.requests,...b.model.requests]).includes('loop-guard: you have called'));}finally{await a.close();await b.close();}
});
test('locked upstream parallel event batches advance one streak; configuration overrides inherited host values',async()=>{
 const warnings:any[]=[];let aborted=0;
 process.env.LOOP_GUARD_ENABLED='false';process.env.LOOP_GUARD_IGNORE_TOOLS='synthetic_probe';
 const loader=new DefaultResourceLoader({cwd:process.cwd(),agentDir:join(tmpdir(),'synthetic-loop-profile'),noExtensions:true,noSkills:true,noContextFiles:true,additionalExtensionPaths:[loopGuardExtensionPath()]});
 await loader.reload();assert.equal(loader.getExtensions().errors.length,0);
 const extension=loader.getExtensions().extensions[0],handlers=new Map<string,any>([...extension.handlers].map(([name,list])=>[name,list[0]]));
 loader.getExtensions().runtime.sendMessage=(message:any)=>{warnings.push(message);};
 for(const [key,value] of Object.entries(LOOP_GUARD_ENV))assert.equal(process.env[key],value);
 const ctx={abort:()=>aborted++},event=(id:string)=>({toolCallId:id,toolName:'synthetic_probe',input:{nested:{z:1,a:2}}});
 handlers.get('before_agent_start')({},ctx);
 for(let batch=0;batch<4;batch++){
  for(let i=0;i<3;i++)assert.equal(handlers.get('tool_call')(event(batch+':'+i),ctx),undefined);
  for(let i=0;i<3;i++)handlers.get('tool_result')({...event(batch+':'+i),content:[{type:'text',text:'same'}],isError:false},ctx);
  assert.equal(warnings.length,batch>=2?1:0);
 }
 for(let i=0;i<3;i++)assert.equal(handlers.get('tool_call')(event('blocked:'+i),ctx).block,true);
 assert.equal(aborted,1);
});
