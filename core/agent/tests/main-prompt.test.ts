import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createAgentSession,DefaultResourceLoader,ModelRuntime,SessionManager,SettingsManager,defineTool} from '@earendil-works/pi-coding-agent';
import {Type} from 'typebox';
import {createMainPrompt,mainFixedRules,MAIN_SYSTEM_PREAMBLE} from '../src/main-prompt.ts';
import {promptFile} from '../src/prompt-files.ts';
import {createBernardMem} from '../src/bernard-mem/index.ts';
import {roleCapabilitiesExtension} from '../src/capabilities-extension.ts';
import {fakeResponses} from './fake-responses.ts';

const HISTORY_ENABLED='bernard_chat_history默认检索当前实例main_turns账本';

test('broker main history prompt is enabled without config and disabled for branch-only instances',()=>{
 const before={host:process.env.BERNARD_MAIN_HOST,branchOnly:process.env.BERNARD_BRANCH_ONLY};
 try{
  process.env.BERNARD_MAIN_HOST='broker';delete process.env.BERNARD_BRANCH_ONLY;
  assert.match(mainFixedRules(),new RegExp(HISTORY_ENABLED));
  assert.match(mainFixedRules(),/省略channels时查询全部实例来源/);
  assert.doesNotMatch(mainFixedRules(),/未启用跨渠道原文检索|same_source|主体绑定/);
  process.env.BERNARD_BRANCH_ONLY='1';
  assert.match(mainFixedRules(),/branch-only Bernard实例，不提供bernard_chat_history/);
  assert.doesNotMatch(mainFixedRules(),new RegExp(HISTORY_ENABLED));
 }finally{
  if(before.host===undefined)delete process.env.BERNARD_MAIN_HOST;else process.env.BERNARD_MAIN_HOST=before.host;
  if(before.branchOnly===undefined)delete process.env.BERNARD_BRANCH_ONLY;else process.env.BERNARD_BRANCH_ONLY=before.branchOnly;
 }
});

test('final native requests replace unneeded Pi preamble/docs while preserving stable main sections, snapshots and native tool pairing',async()=>{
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
  assert(first.includes(MAIN_SYSTEM_PREAMBLE));
  assert(!first.includes('coding assistant running inside pi'));
  assert(!first.includes('Pi documentation'));
  assert(!first.includes('/pi-coding-agent/'));
  assert(!first.includes('Pi原生工具循环'));
  assert(!first.includes('实际Pi会话'));
  assert(!first.includes('Pi内部过程'));
  assert(first.includes('SNAPSHOT_SOUL_ONE'));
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

test('main dispatch and review prompts guard against scope creep and broken handoff context',()=>{
 const tasks=promptFile('main/tasks.md');
 const review=promptFile('main/review.md');
 assert(tasks.includes('最小排查或最小闭环'));
 assert(tasks.includes('顺手重构、附带加固、独立安全审查'));
 assert(tasks.includes('工单正文必须自包含'));
 assert(tasks.includes('不得凭印象假定“已有同一worktree”'));
 assert(tasks.includes('不得只留给下游无法直接读取的内部artifact ID'));
 assert(tasks.includes('显式指定目标并由broker同步校验准入'));
 assert(tasks.includes('暂存成功只表示已通过校验待结算，不等于下游已开始执行'));
 assert(tasks.includes('每项事项只指定一个主推进者'));
 assert(tasks.includes('通过 peer_request（显式指定target_domain）向对应领域征询信息、评审与建议'));
 assert(review.includes('后续work须自包含并核实前序事实'));
 assert(review.includes('不得只传内部artifact ID'));
 assert(review.includes('不得把顺带发现的非阻塞技术债自动打包成大改造单继续派发'));
 assert(review.includes('由用户决定先走最小路径还是顺手改造'));
 assert(review.includes('broker 确定性故障反馈'));
 assert(review.includes('禁止静默忽略'));
 assert(review.includes('禁止静默留空'));
 assert(review.includes('续办填work.task_id'));
 assert(review.includes('一次性runtime直接写model/reasoning_level并省略profile'));
 assert(tasks.includes('单一真源与整洁修订原则'));
 assert(tasks.includes('定时任务入口只保留触发时机'));
 assert(review.includes('核查是否保持单一真源与薄入口'));
});
