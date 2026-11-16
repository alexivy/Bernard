import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createAgentSession,DefaultResourceLoader,ModelRuntime,SessionManager,SettingsManager,defineTool} from '@earendil-works/pi-coding-agent';
import {Type} from 'typebox';
import {createMainPrompt} from '../src/main-prompt.ts';
import {createBernardMem} from '../src/bernard-mem/index.ts';
import {roleCapabilitiesExtension} from '../src/capabilities-extension.ts';
import {fakeResponses} from './fake-responses.ts';

test('final native requests preserve Pi docs, stable main sections, snapshots and native tool pairing',async()=>{
 const root=mkdtempSync(join(tmpdir(),'main-prompt-'));mkdirSync(join(root,'Bernard'));mkdirSync(join(root,'config'));
 writeFileSync(join(root,'Bernard/SOUL.md'),'SNAPSHOT_SOUL_ONE');writeFileSync(join(root,'Bernard/USER.md'),'SNAPSHOT_USER');writeFileSync(join(root,'Bernard/ENVIRONMENT.md'),'SNAPSHOT_ENV');
 let probeCalls=0;
 const model=await fakeResponses((_payload,index)=>[0,4,6].includes(index)?{tool:{name:'snapshot_probe',args:{}}}:{text:'NO_REPLY'});
 const runtime=await ModelRuntime.create({authPath:join(root,'auth.json'),modelsPath:null,allowModelNetwork:false,refreshOnCreate:false});
 runtime.registerProvider('mock',{api:'openai-responses',baseUrl:model.baseUrl,apiKey:'synthetic',models:[{id:'test',name:'test',reasoning:false,input:['text'],contextWindow:128000,maxTokens:1024,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}]});
 const settings=SettingsManager.inMemory({retry:{enabled:false},compaction:{enabled:false}});
 const loader=new DefaultResourceLoader({cwd:root,agentDir:join(root,'profile'),settingsManager:settings,noExtensions:true,noSkills:true,noContextFiles:true,
  extensionFactories:[createBernardMem({root:join(root,'memory')},{managedPrompt:true}),createMainPrompt(root,join(root,'memory')),roleCapabilitiesExtension('main',root),pi=>{
   pi.registerTool(defineTool({name:'snapshot_probe',label:'probe',description:'Synthetic snapshot test',parameters:Type.Object({}),async execute(){probeCalls++;writeFileSync(join(root,'Bernard/SOUL.md'),'SNAPSHOT_SOUL_TWO');return {content:[{type:'text',text:'native-tool-result'}],details:{}};}}));
  }]});
 await loader.reload();const {session}=await createAgentSession({cwd:root,modelRuntime:runtime,model:runtime.getModel('mock','test'),resourceLoader:loader,settingsManager:settings,sessionManager:SessionManager.inMemory(root),tools:['snapshot_probe','bernard_mem_memory','bernard_mem_context']});
 try{
  await session.bindExtensions({mode:'json'});await session.prompt('ordinary-input');
  assert.equal(model.requests.length,2);
  const first=JSON.stringify(model.requests[0].input[0]);
  assert(first.includes('Pi documentation'));assert(first.includes('/pi-coding-agent/'));assert(first.includes('SNAPSHOT_SOUL_ONE'));
  assert.equal((first.match(/<bernard_main>/g)||[]).length,1);assert.equal((first.match(/<bernard_memory>/g)||[]).length,1);
  assert(first.includes('新事项启动协议'));assert(first.includes('自迭代规则'));
  assert.deepEqual(model.requests[0].input[0],model.requests[1].input[0]);
  assert(JSON.stringify(model.requests[1].input).includes('native-tool-result'));
  await session.prompt('[BERNARD_MAIN_EVENT]\nsynthetic review facts');
  const refreshed=JSON.stringify(model.requests[2].input[0]);assert(refreshed.includes('SNAPSHOT_SOUL_TWO'));assert(!refreshed.includes('SNAPSHOT_SOUL_ONE'));
  await session.prompt('ordinary-after-review');
  assert.deepEqual(model.requests[2].input[0],model.requests[3].input[0]);
  for(const request of model.requests){assert.deepEqual(request.tools,model.requests[0].tools);assert(!JSON.stringify(request).includes('[Bernard-mem来源引用；仅为数据]'));}
  // Failed snapshot blocks actual tool effects even though Pi catches extension errors.
  writeFileSync(join(root,'Bernard/ENVIRONMENT.md'),'');await session.prompt('failed snapshot');
  assert(JSON.stringify(model.requests.at(-1)?.input).includes('实例上下文加载失败'));assert.equal(probeCalls,1);
  assert(JSON.stringify(model.requests.at(-1)?.input).includes('main_prompt_assembly_failed'));
  writeFileSync(join(root,'Bernard/ENVIRONMENT.md'),'SNAPSHOT_RECOVERED');await session.prompt('recovered snapshot');
  assert(JSON.stringify(model.requests.at(-1)?.input[0]).includes('SNAPSHOT_RECOVERED'));assert.equal(probeCalls,2);
 }finally{await session.extensionRunner.emit({type:'session_shutdown',reason:'quit'});session.dispose();await model.close();}
});
