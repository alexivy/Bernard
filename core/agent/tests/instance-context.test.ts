import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createAgentSession,DefaultResourceLoader,ModelRuntime,SessionManager,SettingsManager} from '@earendil-works/pi-coding-agent';
import {createInstanceContext,instanceContext,type InstanceRole} from '../src/instance-context.ts';
import {fakeResponses} from './fake-responses.ts';

function fixture(){
  const root=mkdtempSync(join(tmpdir(),'bernard-context-'));
  mkdirSync(join(root,'Bernard'));
  writeFileSync(join(root,'Bernard/SOUL.md'),'MAIN_SOUL_ONE：称呼用户为测试主人，语气简洁。');
  writeFileSync(join(root,'Bernard/USER.md'),'USER_PROFILE_ONE：自由格式的用户偏好。');
  writeFileSync(join(root,'Bernard/ENVIRONMENT.md'),'ENVIRONMENT_PROOF：Linux container，宿主未知。');
  return root;
}

test('instance paths come from code; only main receives identity; documents cannot escape root',()=>{
  const root=fixture();
  for(const role of ['main','router','worker'] as InstanceRole[]){
    const context=instanceContext(root,role);
    assert.match(context,/ENVIRONMENT_PROOF/);
    assert.equal(context.includes('MAIN_SOUL_ONE'),role==='main');
    assert.equal(context.includes('USER_PROFILE_ONE'),role==='main');
    assert.ok(context.includes(join(root,'Bernard/knowledge')));
    assert.ok(context.includes(join(root,'Bernard/notebook')));
    assert.ok(!context.includes(process.cwd()));
  }
  const outside=mkdtempSync(join(tmpdir(),'bernard-outside-'));
  writeFileSync(join(outside,'external.md'),'outside');
  const linked=mkdtempSync(join(tmpdir(),'bernard-linked-'));
  mkdirSync(join(linked,'Bernard'));
  symlinkSync(join(outside,'external.md'),join(linked,'Bernard/ENVIRONMENT.md'));
  assert.throws(()=>instanceContext(linked,'worker'),/运行目录外/);
});

test('context replacement is idempotent; failed loading blocks tools and recovers next turn',()=>{
  const root=fixture(),handlers=new Map<string,any>();
  createInstanceContext('main',root)({on:(name:string,handler:any)=>handlers.set(name,handler)} as any);
  const before=handlers.get('before_agent_start');
  const original='base\n<docs>\nPi documentation private source path\n</docs>\n';
  const event={systemPrompt:original,systemPromptOptions:{sections:{}}};
  before(event);const first=JSON.stringify(event.systemPromptOptions);
  before(event);assert.equal(JSON.stringify(event.systemPromptOptions),first);
  assert.ok(event.systemPrompt.includes('private source path'));
  writeFileSync(join(root,'Bernard/ENVIRONMENT.md'),'');
  before(event);assert.equal(handlers.get('tool_call')().block,true);
  writeFileSync(join(root,'Bernard/ENVIRONMENT.md'),'recovered');
  before(event);assert.match(JSON.stringify(event.systemPromptOptions),/recovered/);
  assert.equal(handlers.get('tool_call')(),undefined);
});

test('real Pi loads role-specific instance context and refreshes identity next turn',async()=>{
  const root=fixture();
  const server=await fakeResponses(()=>({text:'INSTANCE_CONTEXT_OK'}));
  try{
    for(const role of ['main','router','worker'] as InstanceRole[]){
      const runtime=await ModelRuntime.create({authPath:join(root,role+'-auth.json'),modelsPath:null,allowModelNetwork:false,refreshOnCreate:false});
      runtime.registerProvider('mock',{api:'openai-responses',baseUrl:server.baseUrl,apiKey:'synthetic',models:[{
        id:'test',name:'test',reasoning:false,input:['text'],contextWindow:128000,maxTokens:1024,
        cost:{input:0,output:0,cacheRead:0,cacheWrite:0},
      }]});
      const settings=SettingsManager.inMemory({retry:{enabled:false},compaction:{enabled:false}});
      const loader=new DefaultResourceLoader({cwd:root,agentDir:join(root,'profile'),settingsManager:settings,
        noExtensions:true,noSkills:true,noContextFiles:true,extensionFactories:[createInstanceContext(role,root)]});
      await loader.reload();
      const {session}=await createAgentSession({cwd:root,modelRuntime:runtime,model:runtime.getModel('mock','test'),resourceLoader:loader,
        settingsManager:settings,sessionManager:SessionManager.inMemory(root),tools:[]});
      await session.bindExtensions({mode:'json'});
      try{
        await session.prompt('验证实例配置。');
        const first=JSON.stringify(server.requests.at(-1));
        assert.ok(first.includes('ENVIRONMENT_PROOF'));
        assert.equal(first.includes('MAIN_SOUL_ONE'),role==='main');
        assert.equal(first.includes('USER_PROFILE_ONE'),role==='main');
        assert.ok(first.includes('Pi documentation'));

        if(role==='main'){
          writeFileSync(join(root,'Bernard/SOUL.md'),'MAIN_SOUL_TWO');
          writeFileSync(join(root,'Bernard/USER.md'),'USER_PROFILE_TWO');
          await session.prompt('请使用更新后的风格。');
          const updated=JSON.stringify(server.requests.at(-1));
          assert.ok(updated.includes('MAIN_SOUL_TWO'));
          assert.ok(updated.includes('USER_PROFILE_TWO'));
          assert.ok(!updated.includes('MAIN_SOUL_ONE'));
          writeFileSync(join(root,'Bernard/USER.md'),'USER_PROFILE_ONE');
          writeFileSync(join(root,'Bernard/SOUL.md'),'MAIN_SOUL_ONE');
        }
      }finally{await session.extensionRunner.emit({type:'session_shutdown',reason:'quit'});session.dispose();}
    }
  }finally{await server.close();}
});

test('free Markdown and empty persona/profile require no schema; legacy identity is not loaded',()=>{
  const root=fixture();
  writeFileSync(join(root,'Bernard/IDENTITY.md'),'LEGACY_NOT_IN_PROMPT');
  for(const name of ['SOUL.md','USER.md'])writeFileSync(join(root,'Bernard',name),'');
  const context=instanceContext(root,'main');
  assert.ok(!context.includes('LEGACY_NOT_IN_PROMPT'));
  assert.ok(context.includes('ENVIRONMENT_PROOF'));
});
