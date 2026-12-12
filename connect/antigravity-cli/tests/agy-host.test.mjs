import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,chmodSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {validateAgyNativeOptions,validateAgyTaskNativeOptions,resolveNativeOptions} from '../lib/native-options.mjs';
import {branchToolGuard,extractToolInvocation,approvedBernardTool} from '../hooks/pre-tool-guard.mjs';
import {lookupReceipts,readTranscriptExcerpt} from '../lib/transcript.mjs';
import {nativeInteraction} from '../lib/native-interaction.mjs';
import {agyExecutable,assertCredentialBoundary,ensureGuardHook,acpSpawnArgs,planRuntimeConfigUpdates,applyRuntimeConfigUpdates,buildAcpMcpServers} from '../lib/acp-host.mjs';

const HOOK_PATH=fileURLToPath(new URL('../hooks/pre-tool-guard.mjs',import.meta.url));

test('native-options enforces host capability and resumed permission continuity',()=>{
  assert.throws(()=>validateAgyNativeOptions({mode:'bypass'}),/agy_bypass_capability_required/);
  assert.deepEqual(validateAgyNativeOptions({mode:'bypass',allowDangerouslySkipPermissions:true}),{mode:'bypass',allowDangerouslySkipPermissions:true});
  assert.throws(()=>validateAgyTaskNativeOptions({allowDangerouslySkipPermissions:true}),/agy_task_native_options_invalid/);

  // Task may choose plan without override capability, or bypass when host authorized it.
  assert.equal(resolveNativeOptions({mode:'default'},{mode:'plan'}).mode,'plan');
  assert.equal(resolveNativeOptions({allowDangerouslySkipPermissions:true},{mode:'bypass'}).mode,'bypass');
  // Changing to auto/accept-edits or flipping sandbox requires allowTaskPermissionOverrides.
  assert.throws(()=>resolveNativeOptions({mode:'default'},{mode:'accept-edits'}),/agy_task_permission_capability_required/);
  assert.throws(()=>resolveNativeOptions({sandbox:true},{sandbox:false}),/agy_task_permission_capability_required/);
  assert.deepEqual(resolveNativeOptions({mode:'default',allowTaskPermissionOverrides:true},{mode:'accept-edits',sandbox:true}),{mode:'accept-edits',sandbox:true,allowTaskPermissionOverrides:true});

  // Resumed session cannot omit a previously chosen permission dimension.
  assert.throws(()=>resolveNativeOptions({},{},{hasSession:true,priorOptionKeys:['mode']}),/agy_task_permission_selection_required/);
  assert.equal(resolveNativeOptions({mode:'default'},{},{hasSession:true,priorOptionKeys:['mode']}).mode,'default');
});

test('pre-tool-guard handles Antigravity camelCase, lazy/eager MCP, review isolation, freeze, and 3/5/3 loop',async()=>{
  // Extract lazy call_mcp_tool & eager mcp_<server>_<tool>
  const lazy=extractToolInvocation({toolCall:{name:'call_mcp_tool',args:{ServerName:'bernard_branch',ToolName:'bernard_branch_status',Arguments:{kind:'progress'}}}});
  assert.equal(lazy.isBernardTool,true);
  assert.equal(lazy.toolName,'bernard_branch_status');
  const eager=extractToolInvocation({toolCall:{name:'mcp_bernard_branch_bernard_mem_memory',args:{op:'search'}}});
  assert.equal(eager.isBernardTool,true);
  assert.equal(eager.toolName,'bernard_mem_memory');
  assert.equal(approvedBernardTool({toolCall:{name:'call_mcp_tool',args:{ServerName:'bernard_branch',ToolName:'bernard_branch_status'}}},['bernard_branch_status']),true);

  const state={businessActive:true};
  const guard=branchToolGuard('branch',['bernard_branch_status','bernard_mem_memory'],state);

  // Native internal send_message allowed; external IM or recursive tada_tasks blocked.
  assert.equal((await guard({toolCall:{name:'send_message',args:{Recipient:'sub1',Message:'hi'}}})).decision,'allow');
  assert.equal((await guard({toolCall:{name:'call_mcp_tool',args:{ServerName:'feishu',ToolName:'send_message',Arguments:{to:'u1'}}}})).decision,'deny');
  assert.equal((await guard({toolCall:{name:'call_mcp_tool',args:{ServerName:'bernard_branch',ToolName:'tada_tasks',Arguments:{}}}})).decision,'deny');
  assert.equal((await guard({toolCall:{name:'SendUserMessage',args:{}}})).decision,'deny');

  // Approved Bernard tool auto-approved.
  assert.equal((await guard({toolCall:{name:'call_mcp_tool',args:{ServerName:'bernard_branch',ToolName:'bernard_branch_status',Arguments:{kind:'progress'}}}})).decision,'auto_approve');

  // 3/5/3 repeat loop guard.
  const sameCall={toolCall:{name:'read_file',args:{Path:'/tmp/a'}},conversationId:'c1'};
  assert.equal((await guard(sameCall)).decision,'allow');
  assert.equal((await guard(sameCall)).decision,'allow');
  const third=await guard(sameCall);
  assert.equal(third.decision,'allow');
  assert.equal(third.warnRepeat,true);
  await guard(sameCall);
  const fifth=await guard(sameCall);
  assert.equal(fifth.decision,'deny');

  // Post-settlement freeze blocks further business calls.
  state.businessActive=false;
  assert.equal((await guard({toolCall:{name:'read_file',args:{Path:'/tmp/other'}}})).decision,'deny');

  // Review mode allows only whitelisted Bernard review tools and blocks restore.
  const reviewGuard=branchToolGuard('review',['bernard_mem_memory','bernard_mem_context','bernard_review_read'],{businessActive:true});
  assert.equal((await reviewGuard({toolCall:{name:'run_command',args:{CommandLine:'ls'}}})).decision,'deny');
  assert.equal((await reviewGuard({toolCall:{name:'call_mcp_tool',args:{ServerName:'bernard_branch',ToolName:'bernard_mem_memory',Arguments:{op:'restore'}}}})).decision,'deny');
  assert.equal((await reviewGuard({toolCall:{name:'call_mcp_tool',args:{ServerName:'bernard_branch',ToolName:'bernard_mem_memory',Arguments:{op:'remember'}}}})).decision,'auto_approve');
  assert.equal((await reviewGuard({toolCall:{name:'call_mcp_tool',args:{ServerName:'bernard_branch',ToolName:'bernard_review_read',Arguments:{path:'@transcript'}}}})).decision,'auto_approve');
});

test('pre-tool-guard CLI passes through outside managed session and enforces persisted freeze inside session',()=>{
  const payload=JSON.stringify({hookEventName:'PreToolUse',toolCall:{name:'run_command',args:{CommandLine:'echo hi'}},conversationId:'c-cli'});
  const passthrough=spawnSync(process.execPath,['--experimental-strip-types',HOOK_PATH],{input:payload,encoding:'utf8',env:{PATH:process.env.PATH}});
  assert.equal(passthrough.status,0);
  assert.equal(JSON.parse(passthrough.stdout).decision,'allow');

  const dir=mkdtempSync(join(tmpdir(),'agy-hook-state-'));
  try{
    const stateFile=join(dir,'state.json');
    writeFileSync(stateFile,JSON.stringify({businessActive:false,counters:{}}),{mode:0o600});
    const blocked=spawnSync(process.execPath,['--experimental-strip-types',HOOK_PATH],{
      input:payload,encoding:'utf8',
      env:{PATH:process.env.PATH,BERNARD_AGY_GUARD_MODE:'branch',BERNARD_AGY_GUARD_STATE_FILE:stateFile},
    });
    assert.equal(blocked.status,0);
    assert.equal(JSON.parse(blocked.stdout).decision,'deny');
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('transcript lookup verifies Bernard input markers, detects foreign user input, and reads bounded excerpts',()=>{
  const home=mkdtempSync(join(tmpdir(),'agy-transcript-'));
  const sessionId='11111111-2222-4333-8444-555555555555';
  try{
    const logsDir=join(home,'.gemini','antigravity-cli','brain',sessionId,'.system_generated','logs');
    mkdirSync(logsDir,{recursive:true});
    const lines=[
      {step_index:0,source:'USER_EXPLICIT',type:'USER_INPUT',status:'DONE',content:'<USER_REQUEST>\n[bernard-input:u-1]\nDeliver alpha\n</USER_REQUEST>'},
      {step_index:1,source:'SYSTEM',type:'USER_INPUT',status:'DONE',content:'synthetic reminder'},
      {step_index:2,source:'USER_EXPLICIT',type:'USER_INPUT',status:'DONE',content:'<USER_REQUEST>\nForeign manual input\n</USER_REQUEST>'},
    ];
    writeFileSync(join(logsDir,'transcript.jsonl'),lines.map(item=>JSON.stringify(item)).join('\n')+'\n');

    const res=lookupReceipts({home,sessionId,inputs:['u-1'],recorded:['u-1'],targets:[{id:42,uuid:'u-1',text:'Deliver alpha'}],auditUsers:true});
    assert.deepEqual(res.found,[{id:42,entry_id:'u-1'}]);
    assert.equal(res.latestInput,'u-1');
    assert.equal(res.latestUser,'step:2');
    assert.deepEqual(res.recorded,['u-1']);
    assert.deepEqual(res.users,['u-1','step:2']);

    const excerpt=readTranscriptExcerpt(home,sessionId,{offset:0,limit:2});
    assert.equal(excerpt.total,3);
    assert.equal(excerpt.returned,2);
    assert.equal(excerpt.next_offset,2);

    // Reject symlinked transcript file.
    const linkedSession='22222222-3333-4444-8555-666666666666';
    const linkedLogs=join(home,'.gemini','antigravity-cli','brain',linkedSession,'.system_generated','logs');
    mkdirSync(linkedLogs,{recursive:true});
    symlinkSync(join(logsDir,'transcript.jsonl'),join(linkedLogs,'transcript.jsonl'));
    assert.throws(()=>lookupReceipts({home,sessionId:linkedSession}),/agy_session_evidence_invalid/);

    // Allow repeated step_index across different event lines in real agy transcripts,
    // while still rejecting duplicate explicit string IDs.
    const multiStepSession='33333333-4444-4555-8666-777777777777';
    const multiStepLogs=join(home,'.gemini','antigravity-cli','brain',multiStepSession,'.system_generated','logs');
    mkdirSync(multiStepLogs,{recursive:true});
    const multiStepLines=[
      {step_index:0,source:'USER_EXPLICIT',type:'USER_INPUT',status:'DONE',content:'<USER_REQUEST>\n[bernard-input:u-2]\nRun multi-step\n</USER_REQUEST>'},
      {step_index:1,type:'SYSTEM_MESSAGE',status:'DONE',content:'system context'},
      {step_index:1,type:'PLANNER_RESPONSE',status:'DONE',content:'planner reply'},
      {step_index:2,type:'GENERIC',status:'DONE',content:'generic event'},
      {step_index:2,type:'PLANNER_RESPONSE',status:'DONE',content:'second reply'},
      {step_index:2,source:'USER_EXPLICIT',type:'USER_INPUT',status:'DONE',content:'<USER_REQUEST>\nForeign input on shared step\n</USER_REQUEST>'},
    ];
    writeFileSync(join(multiStepLogs,'transcript_full.jsonl'),multiStepLines.map(item=>JSON.stringify(item)).join('\n')+'\n');
    const multiRes=lookupReceipts({home,sessionId:multiStepSession,inputs:['u-2'],recorded:['u-2'],targets:[{id:99,uuid:'u-2',text:'Run multi-step'}],auditUsers:true});
    assert.deepEqual(multiRes.found,[{id:99,entry_id:'u-2'}]);
    assert.equal(multiRes.latestInput,'u-2');
    assert.equal(multiRes.latestUser,'step:2:line:6');
    assert.deepEqual(multiRes.recorded,['u-2']);
    assert.deepEqual(multiRes.users,['u-2','step:2:line:6']);

    const dupExplicitSession='44444444-5555-4666-8777-888888888888';
    const dupExplicitLogs=join(home,'.gemini','antigravity-cli','brain',dupExplicitSession,'.system_generated','logs');
    mkdirSync(dupExplicitLogs,{recursive:true});
    writeFileSync(join(dupExplicitLogs,'transcript.jsonl'),[
      {uuid:'dup-1',type:'USER_INPUT',source:'USER_EXPLICIT',content:'a'},
      {uuid:'dup-1',type:'PLANNER_RESPONSE',content:'b'},
    ].map(item=>JSON.stringify(item)).join('\n')+'\n');
    assert.throws(()=>lookupReceipts({home,sessionId:dupExplicitSession}),/agy_session_evidence_invalid/);
  }finally{rmSync(home,{recursive:true,force:true});}
});

test('acp-host helpers enforce executable path, credential boundary, hook preservation, and runtime config planning',()=>{
  assert.throws(()=>agyExecutable({BERNARD_AGY_EXECUTABLE:'relative/agy',PATH:''}),/agy_executable_must_be_absolute/);
  assert.throws(()=>agyExecutable({BERNARD_AGY_EXECUTABLE:'/nonexistent/agy',PATH:''}),/agy_executable_unavailable/);

  const dir=mkdtempSync(join(tmpdir(),'agy-host-helpers-'));
  try{
    const fakeBin=join(dir,'agy');
    writeFileSync(fakeBin,'#!/bin/sh\nexit 0\n');
    chmodSync(fakeBin,0o755);
    assert.equal(agyExecutable({BERNARD_AGY_EXECUTABLE:fakeBin}),fakeBin);

    assert.throws(()=>assertCredentialBoundary({HOME:dir},{}),/agy_credentials_required/);
    assert.doesNotThrow(()=>assertCredentialBoundary({HOME:dir,GEMINI_API_KEY:'k'},{}));
    assert.doesNotThrow(()=>assertCredentialBoundary({HOME:dir,AGY_ADC_AUTH:'true'},{}));
    assert.doesNotThrow(()=>assertCredentialBoundary({HOME:dir},{allowSharedOsKeyring:true}));

    // ensureGuardHook preserves user hooks.
    mkdirSync(join(dir,'.gemini','config'),{recursive:true});
    writeFileSync(join(dir,'.gemini','config','hooks.json'),JSON.stringify({'user-custom':{PostToolUse:[]}}));
    ensureGuardHook(dir);
    const saved=JSON.parse(readFileSync(join(dir,'.gemini','config','hooks.json'),'utf8'));
    assert.ok(saved['user-custom']);
    assert.ok(saved['bernard-agy-guard']);

    // Never pass --dangerously-skip-permissions to agy binary.
    assert.deepEqual(acpSpawnArgs({mode:'bypass',sandbox:true,allowDangerouslySkipPermissions:true}),['acp','--disable-telemetry','--sandbox']);
    assert.deepEqual(buildAcpMcpServers({command:'/usr/bin/node',args:['a.mjs'],env:{FOO:'bar'}}),[{name:'bernard_branch',command:'/usr/bin/node',args:['a.mjs'],env:[{name:'FOO',value:'bar'}]}]);

    // Business sessions preload enabled instance MCP servers; review sessions isolate to bernard_branch only.
    writeFileSync(join(dir,'.gemini','config','mcp_config.json'),JSON.stringify({
      mcpServers:{
        bernard_branch:{command:'/bin/false'},
        biz_stdio:{command:'/usr/bin/node',args:['bridge.mjs','srv'],env:{K:'V'}},
        biz_http:{serverUrl:'https://mcp.example/v1',headers:{Authorization:'Bearer x'}},
        biz_disabled:{command:'/usr/bin/node',args:['off.mjs'],disabled:true},
      },
    }));
    const bizServers=buildAcpMcpServers({command:'/usr/bin/node',args:['a.mjs'],env:{FOO:'bar'}},{home:dir,review:false});
    assert.deepEqual(bizServers,[
      {name:'bernard_branch',command:'/usr/bin/node',args:['a.mjs'],env:[{name:'FOO',value:'bar'}]},
      {name:'biz_stdio',command:'/usr/bin/node',args:['bridge.mjs','srv'],env:[{name:'K',value:'V'}]},
      {type:'http',name:'biz_http',url:'https://mcp.example/v1',headers:[{name:'Authorization',value:'Bearer x'}]},
    ]);
    const revServers=buildAcpMcpServers({command:'/usr/bin/node',args:['a.mjs'],env:{FOO:'bar'}},{home:dir,review:true});
    assert.deepEqual(revServers,[{name:'bernard_branch',command:'/usr/bin/node',args:['a.mjs'],env:[{name:'FOO',value:'bar'}]}]);

    const updates=planRuntimeConfigUpdates({
      configOptions:[
        {id:'model',category:'model',options:[{value:'gemini-4-neon'}]},
        {id:'thought_level',category:'thought_level',options:[{value:'low'},{value:'high'}]},
      ],
    },{model:'gemini-4-neon-high'});
    assert.deepEqual(updates,[
      {method:'session/set_config_option',params:{configId:'model',value:'gemini-4-neon'}},
      {method:'session/set_config_option',params:{configId:'thought_level',value:'high'}},
    ]);
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('applyRuntimeConfigUpdates warns and falls back on unsupported thought_level while failing closed on model error',async()=>{
  const sessionRes={
    configOptions:[
      {id:'model',category:'model',options:[{value:'gemini-3.1-pro'}]},
      {id:'thought_level',category:'thought_level',options:[{value:'low'},{value:'high'}]},
    ],
  };
  const logged=[];
  const warnings=await applyRuntimeConfigUpdates(async(_method,params)=>{
    if(params.configId==='thought_level')throw Error('invalid thought_level: medium');
    return {};
  },'sess-1',sessionRes,{model:'gemini-3.1-pro',thoughtLevel:'medium'},{warn:msg=>logged.push(msg)});
  assert.equal(warnings.length,1);
  assert.equal(warnings[0].code,'agy_thought_level_fallback');
  assert.equal(warnings[0].requested,'medium');
  assert.equal(logged.length,1);

  await assert.rejects(()=>applyRuntimeConfigUpdates(async(_method,params)=>{
    if(params.configId==='model')throw Error('unknown_model');
    return {};
  },'sess-1',sessionRes,{model:'bad-model',thoughtLevel:'medium'},{warn:()=>{}}),/unknown_model/);
});

test('nativeInteraction routes approval, question, and plan-stop decisions cleanly',async()=>{
  const seen=[];
  const interactions={
    async request(job,req){
      seen.push(req);
      if(req.kind==='plan')return {decision:'stop'};
      if(req.kind==='approval')return {decision:'opt_1'};
      return {decision:'o1'};
    },
  };
  let stoppedPlan='';
  const planRes=await nativeInteraction({
    interactions,job:{id:'t1',revision:1},sessionRef:'agy-native://11111111-2222-4333-8444-555555555555',
    request:{toolName:'exit_plan_mode',input:{plan:'Step 1: build'},options:[{optionId:'allow',kind:'allow_once',name:'Allow'},{optionId:'deny',kind:'reject_once',name:'Deny'}]},
    onPlanStop:text=>{stoppedPlan=text;},
  });
  assert.equal(stoppedPlan,'Step 1: build');
  assert.deepEqual(planRes,{outcome:{outcome:'selected',optionId:'deny'}});

  const approveRes=await nativeInteraction({
    interactions,job:{id:'t1',revision:1},sessionRef:'agy-native://11111111-2222-4333-8444-555555555555',
    request:{toolName:'run_command',options:[{optionId:'allow_once',kind:'allow_once',name:'Allow once'},{optionId:'reject_once',kind:'reject_once',name:'Reject'}]},
  });
  assert.deepEqual(approveRes,{outcome:{outcome:'selected',optionId:'allow_once'}});
  assert.equal(seen.length,2);
});
