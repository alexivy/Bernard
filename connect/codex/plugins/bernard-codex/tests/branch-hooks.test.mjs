import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,mkdirSync,writeFileSync,symlinkSync,linkSync} from 'node:fs';
import {join} from 'node:path';
import {handleBranchHook,hookSessionState,branchHookArgs,ensureBranchHookTrust} from '../lib/branch-hooks.mjs';

const fixture=()=>({state:mkdtempSync('/private/tmp/bernard-hook-test-'),instructions:'SYNTHETIC_BRANCH_RULES',review:'SYNTHETIC_REVIEW_RULES'});
test('self-owned hook appends role context and keeps the review role through compaction',()=>{
  const config=fixture(),base={session_id:'synthetic-native-id',hook_event_name:'SessionStart'};
  assert.equal(handleBranchHook({...base,source:'startup'},config).hookSpecificOutput.additionalContext,config.instructions);
  const review={...base,session_id:'synthetic-review-id'};
  assert.equal(handleBranchHook({...review,source:'startup'},{...config,mode:'review'}).hookSpecificOutput.additionalContext,config.review);
  assert.equal(handleBranchHook({...review,source:'compact'},config).hookSpecificOutput.additionalContext,config.review);
  assert.equal(handleBranchHook({...base,source:'compact'},{...config,mode:'review'}).hookSpecificOutput.additionalContext,config.instructions);
  const args=branchHookArgs().join(' ');assert.ok(!args.includes('baseInstructions'));assert.ok(!args.includes('developerInstructions'));
});
test('review tool guard accepts only scoped internal tools and blocks native writes, reports and restores',()=>{
  const config={...fixture(),mode:'review'},event={session_id:'synthetic-review-id',hook_event_name:'PreToolUse',turn_id:'turn-one'};
  handleBranchHook({...event,hook_event_name:'SessionStart',source:'startup'},config);
  for(const tool_name of ['Bash','apply_patch','mcp__other__lookup','mcp__bernard_branch__bernard_branch_status','spawn_agent'])
    assert.equal(handleBranchHook({...event,tool_name,tool_input:{}},config).hookSpecificOutput.permissionDecision,'deny');
  assert.equal(handleBranchHook({...event,tool_name:'mcp__bernard_branch__bernard_mem_memory',tool_input:{op:'restore'}},config).hookSpecificOutput.permissionDecision,'deny');
  assert.equal(handleBranchHook({...event,tool_name:'mcp__bernard_branch__bernard_mem_memory',tool_input:{op:'remember',id:'synthetic'}},config).hookSpecificOutput,undefined);
  assert.equal(handleBranchHook({...event,tool_name:'tool_search',tool_input:{query:'memory'}},config).hookSpecificOutput,undefined);
});
test('native tool loop guard keeps only fingerprints and resets at a new native turn',()=>{
  const config=fixture(),event={session_id:'synthetic-business-id',hook_event_name:'PreToolUse',turn_id:'turn-one',tool_name:'Bash',tool_input:{command:'SYNTHETIC_PRIVATE_ARGUMENT'}};
  for(let i=1;i<=7;i++){
    const result=handleBranchHook(event,config);
    if(i>=5)assert.equal(result.hookSpecificOutput.permissionDecision,'deny');
  }
  const raw=readFileSync(hookSessionState(config.state,event.session_id),'utf8');
  assert.ok(!raw.includes('SYNTHETIC_PRIVATE_ARGUMENT'));assert.equal(JSON.parse(raw).aborted,true);
  assert.equal(handleBranchHook({...event,turn_id:'turn-two'},config).hookSpecificOutput,undefined);
});
test('native command identities reject direct delivery without disabling ordinary MCP or local work',()=>{
  const config=fixture(),base={session_id:'native-policy-thread',hook_event_name:'PreToolUse',turn_id:'native-policy-turn'};
  for(const [tool_name,tool_input]of [
    ['exec_command',{cmd:'curl https://api.telegram.org/botSYNTHETIC/sendMessage'}],
    ['functions.exec_command',{cmd:'curl --unix-socket /synthetic/socket http://local/send'}],
    ['shell_command',{command:'fetch("https://hooks.slack.com/services/SYNTHETIC")'}],
    ['write_stdin',{chars:'curl http://synthetic/send'}],
    ['mcp__slack__send_message',{text:'synthetic'}],
  ])assert.equal(handleBranchHook({...base,tool_name,tool_input},config).hookSpecificOutput.permissionDecision,'deny');
  for(const [tool_name,tool_input]of [['exec_command',{cmd:'mkdir synthetic-local'}],['mcp__native__lookup',{query:'synthetic'}],['update_plan',{plan:[]}]])
    assert.equal(handleBranchHook({...base,tool_name,tool_input},config).hookSpecificOutput,undefined);
  const native=handleBranchHook({...base,tool_name:'spawn_agent',tool_input:{}},config).hookSpecificOutput;
  const broker=handleBranchHook({...base,tool_name:'tada_tasks',tool_input:{}},config).hookSpecificOutput;
  assert.match(native.permissionDecisionReason,/原生子代理/);assert.match(broker.permissionDecisionReason,/Bernard任务/);
});
test('native child hooks isolate loop state by agent and limit control to the current native session tree',()=>{
  const config={...fixture(),nativeSubagents:true,nativeThreads:['native-child']},base={session_id:'native-parent',turn_id:'shared-turn',hook_event_name:'PreToolUse'};
  handleBranchHook({...base,hook_event_name:'SubagentStart',agent_id:'native-child'},config);
  for(let i=0;i<4;i++)handleBranchHook({...base,agent_id:'native-child',tool_name:'exec_command',tool_input:{cmd:'synthetic'}},config);
  assert.equal(handleBranchHook({...base,agent_id:'another-child',tool_name:'exec_command',tool_input:{cmd:'synthetic'}},config).hookSpecificOutput,undefined);
  assert.equal(handleBranchHook({...base,tool_name:'wait_agent',tool_input:{targets:['native-child']}},config).hookSpecificOutput,undefined);
  assert.equal(handleBranchHook({...base,tool_name:'send_input',tool_input:{target:'foreign-thread'}},config).hookSpecificOutput.permissionDecision,'deny');
  assert.equal(handleBranchHook({...base,agent_id:'native-child',tool_name:'exec_command',tool_input:{cmd:'another-command'}},{...config,businessActive:false}).hookSpecificOutput.permissionDecision,'deny');
});

function trustFixture(){
  const cwd=mkdtempSync('/private/tmp/bernard-hook-trust-'),home=join(cwd,'.bernard/home/.codex');mkdirSync(home,{recursive:true});
  const command=JSON.parse(branchHookArgs()[3].match(/command=(.*),timeout=10/)[1]);
  const hooks=Object.entries({preToolUse:'pre_tool_use',postToolUse:'post_tool_use',sessionStart:'session_start',subagentStart:'subagent_start',userPromptSubmit:'user_prompt_submit'}).map(([eventName,key],index)=>({
    key:`/<session-flags>/config.toml:${key}:0:0`,eventName,command,source:'sessionFlags',sourcePath:'/<session-flags>/config.toml',
    handlerType:'command',timeoutSec:10,enabled:true,isManaged:false,async:false,matcher:null,additionalContextLimit:null,
    currentHash:'sha256:'+String(index).repeat(64),trustStatus:'untrusted',
  }));
  const calls=[],extra={...hooks[0],key:'/synthetic/user/hooks.json:pre_tool_use:0:0',source:'user',sourcePath:'/synthetic/user/hooks.json'};
  const client={async request(method,params){calls.push({method,params});
    if(method==='hooks/list')return {data:[{cwd,errors:[],hooks:structuredClone([...hooks,extra])}]};
    if(method==='config/batchWrite'){for(const hook of hooks)hook.trustStatus='trusted';return {status:'ok',filePath:join(home,'config.toml'),version:'synthetic-version'};}
    throw Error('unexpected request '+method);
  }};
  return {cwd,home,hooks,extra,calls,client,options:{cwd,environment:{CODEX_HOME:home}}};
}
test('exact hash enrollment writes only our own definitions to instance state and is idempotent',async()=>{
  const f=trustFixture();assert.deepEqual(await ensureBranchHookTrust(f.client,f.options),{trusted:5,updated:true});
  const write=f.calls.find(call=>call.method==='config/batchWrite').params;
  assert.equal(write.filePath,join(f.home,'config.toml'));assert.equal(write.reloadUserConfig,true);assert.equal(write.edits.length,5);
  for(const edit of write.edits){assert.ok(edit.keyPath.startsWith('hooks.state."/<session-flags>/config.toml:'));assert.ok(edit.keyPath.endsWith('.trusted_hash'));assert.equal(edit.mergeStrategy,'replace');}
  assert.equal(f.extra.trustStatus,'untrusted');assert.ok(!JSON.stringify(write).includes('bypass'));
  assert.deepEqual(await ensureBranchHookTrust(f.client,f.options),{trusted:5,updated:false});
  assert.equal(f.calls.filter(call=>call.method==='config/batchWrite').length,1);
});
for(const [field,value] of Object.entries({command:'another-command',source:'user',key:'wrong-key',currentHash:'bad-hash',timeoutSec:99,enabled:false,async:true,matcher:'Bash'}))
test('hook enrollment refuses a changed '+field,async()=>{
  const f=trustFixture();f.hooks[0][field]=value;
  await assert.rejects(ensureBranchHookTrust(f.client,f.options),/missing_or_changed/);
  assert.ok(!f.calls.some(call=>call.method==='config/batchWrite'));
});
test('hook enrollment refuses global homes and linked instance/config paths before any RPC',async()=>{
  const f=trustFixture();
  await assert.rejects(ensureBranchHookTrust(f.client,{cwd:f.cwd,environment:{CODEX_HOME:join(f.cwd,'global-home/.codex')}}),/private_home/);
  const linkedRoot=mkdtempSync('/private/tmp/bernard-hook-linked-'),outside=mkdtempSync('/private/tmp/bernard-hook-outside-');
  mkdirSync(join(outside,'home/.codex'),{recursive:true});symlinkSync(outside,join(linkedRoot,'.bernard'));
  await assert.rejects(ensureBranchHookTrust(f.client,{cwd:linkedRoot,environment:{CODEX_HOME:join(linkedRoot,'.bernard/home/.codex')}}),/private_home/);
  const target=join(outside,'config.toml');writeFileSync(target,'# synthetic untouched\n');symlinkSync(target,join(f.home,'config.toml'));
  await assert.rejects(ensureBranchHookTrust(f.client,f.options),/private_config/);
  const hard=trustFixture();writeFileSync(join(hard.home,'config.toml'),'# synthetic hardlink\n');linkSync(join(hard.home,'config.toml'),join(outside,'hardlink.toml'));
  await assert.rejects(ensureBranchHookTrust(hard.client,hard.options),/private_config/);
  assert.equal(f.calls.length,0);assert.equal(hard.calls.length,0);assert.equal(readFileSync(target,'utf8'),'# synthetic untouched\n');
});
test('hook enrollment rechecks path safety after discovery and propagates cancellation',async()=>{
  const f=trustFixture(),original=f.client.request.bind(f.client),target=join(f.cwd,'outside.toml');writeFileSync(target,'# untouched\n');
  f.client.request=async(...args)=>{const result=await original(...args);if(args[0]==='hooks/list')symlinkSync(target,join(f.home,'config.toml'));return result;};
  await assert.rejects(ensureBranchHookTrust(f.client,f.options),/private_config/);assert.equal(f.calls.length,1);
  const stopped=trustFixture(),aborter=new AbortController();aborter.abort();
  await assert.rejects(ensureBranchHookTrust(stopped.client,{...stopped.options,signal:aborter.signal}),/aborted/i);assert.equal(stopped.calls.length,0);
});
test('hook enrollment fails closed when native reload does not apply exact trust',async()=>{
  const f=trustFixture(),original=f.client.request.bind(f.client);
  f.client.request=async(method,params)=>method==='config/batchWrite'?{status:'ok',filePath:params.filePath}:original(method,params);
  await assert.rejects(ensureBranchHookTrust(f.client,f.options),/trust_not_applied/);
});
