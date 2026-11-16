import test from 'node:test';
import assert from 'node:assert/strict';
import {validateCodexNativeOptions,validateCodexTaskNativeOptions,resolveNativeOptions,validateNativeOptionTransition,codexThreadOptions,codexTurnOptions} from '../lib/native-options.mjs';
import {nativeBranchCapabilities} from '../lib/native-capabilities.mjs';

test('native configuration is inherited until a caller explicitly selects independent settings',()=>{
  assert.deepEqual(codexThreadOptions({}),{});assert.deepEqual(codexTurnOptions({},{}),{});
  const value={collaborationMode:'plan',sandbox:'danger-full-access',approvalPolicy:'never'};
  assert.deepEqual(codexThreadOptions(value),{sandbox:'danger-full-access',approvalPolicy:'never'});
  assert.deepEqual(codexTurnOptions(value,{model:'native-model',reasoningEffort:'high'}),{
    collaborationMode:{mode:'plan',settings:{model:'native-model',reasoning_effort:'high',developer_instructions:null}}});
  const granular={approvalPolicy:{granular:{sandbox_approval:true,rules:true,mcp_elicitations:true,request_permissions:false}}};
  const cloned=validateCodexNativeOptions(granular);cloned.approvalPolicy.granular.rules=false;
  assert.equal(granular.approvalPolicy.granular.rules,true);
});
test('native options reject accidental combined modes, foreign executor settings and incomplete policies',()=>{
  for(const value of [null,[],{mode:'yolo'},{collaborationMode:'yolo'},{sandbox:'plan'},{sandbox:undefined},{approvalPolicy:undefined},{collaborationMode:undefined},
    {approvalPolicy:'always'},{approvalPolicy:{granular:{sandbox_approval:true}}},
    {approvalPolicy:{granular:{sandbox_approval:true,rules:true,mcp_elicitations:true,extra:true}}}])
    assert.throws(()=>validateCodexNativeOptions(value),/invalid_codex_native_options/);
  assert.throws(()=>codexTurnOptions({collaborationMode:'plan'},{}),/model_required/);
  assert.deepEqual(validateCodexTaskNativeOptions({collaborationMode:'plan'}),{collaborationMode:'plan'});
  assert.deepEqual(validateCodexTaskNativeOptions({sandbox:'danger-full-access',approvalPolicy:'never'}),{sandbox:'danger-full-access',approvalPolicy:'never'});
  for(const value of [{allowTaskPermissionOverrides:true},{allowTaskPermissionOverrides:false},{permissionMode:'plan'}])
    assert.throws(()=>validateCodexTaskNativeOptions(value),/invalid_codex_native_options/);
  for(const value of [null,'true',1])assert.throws(()=>validateCodexNativeOptions({allowTaskPermissionOverrides:value}),/invalid_codex_native_options/);
});
test('task permission changes require explicit host capability even when native defaults are inherited',()=>{
  for(const host of [{},{allowTaskPermissionOverrides:false},{sandbox:'workspace-write',approvalPolicy:'never'}])
    for(const task of [{sandbox:'danger-full-access'},{approvalPolicy:'on-request'}])
      assert.throws(()=>resolveNativeOptions(host,task),/codex_task_permission_capability_required/);
  assert.throws(()=>resolveNativeOptions({sandbox:'workspace-write'},{sandbox:'read-only'}),/capability_required/);
  assert.deepEqual(resolveNativeOptions({}, {collaborationMode:'plan'}),{collaborationMode:'plan'});
  assert.deepEqual(resolveNativeOptions({allowTaskPermissionOverrides:true},{sandbox:'danger-full-access',approvalPolicy:'never'}),
    {sandbox:'danger-full-access',approvalPolicy:'never'});
});
test('same permission restatements remain allowed and task requests cannot grant their own capability',()=>{
  const host={sandbox:'workspace-write',approvalPolicy:{granular:{sandbox_approval:true,rules:false,mcp_elicitations:true}}};
  const task={sandbox:'workspace-write',approvalPolicy:{granular:{mcp_elicitations:true,sandbox_approval:true,rules:false}}};
  const result=resolveNativeOptions(host,task);assert.deepEqual(result,task);
  task.approvalPolicy.granular.rules=true;assert.equal(result.approvalPolicy.granular.rules,false);
  assert.throws(()=>resolveNativeOptions({allowTaskPermissionOverrides:true},{allowTaskPermissionOverrides:true,sandbox:'danger-full-access'}),/invalid_codex_native_options/);
  assert.deepEqual(resolveNativeOptions({...host,allowTaskPermissionOverrides:true},{}),host);
  assert.deepEqual(codexThreadOptions({...host,allowTaskPermissionOverrides:true}),host);
  assert.deepEqual(codexTurnOptions({collaborationMode:'plan',allowTaskPermissionOverrides:true},{model:'native-model'}),
    {collaborationMode:{mode:'plan',settings:{model:'native-model',developer_instructions:null}}});
});
test('a resumed native session cannot silently inherit a dropped explicit permission dimension',()=>{
  const context={hasSession:true,priorOptionKeys:['sandbox','approvalPolicy']};
  for(const next of [{},{sandbox:'read-only'},{approvalPolicy:'on-request'}])
    assert.throws(()=>validateNativeOptionTransition(next,context),/codex_task_permission_selection_required/);
  assert.throws(()=>validateNativeOptionTransition({sandbox:undefined,approvalPolicy:'never'},context),/invalid_codex_native_options/);
  assert.throws(()=>resolveNativeOptions({}, {collaborationMode:'plan'},context),/selection_required/);
  assert.deepEqual(resolveNativeOptions({sandbox:'read-only',approvalPolicy:'on-request'},{},context),{sandbox:'read-only',approvalPolicy:'on-request'});
  assert.deepEqual(validateNativeOptionTransition({}, {...context,hasSession:false}),{});
  assert.deepEqual(validateNativeOptionTransition({}, {hasSession:true,priorOptionKeys:['collaborationMode']}),{});
});
test('business capabilities preserve the native catalog and only the review disables integrations',()=>{
  const cap=nativeBranchCapabilities({'mcp_servers."dot.server"':[],'plugins."plugin@owner"':null});
  assert.deepEqual(cap.config,{});assert.deepEqual(cap.definitions(),[]);assert.equal(cap.instructions,'');
  assert.equal(cap.reviewConfig.mcp_servers['dot.server'].enabled,false);
  assert.equal(cap.reviewConfig.plugins['plugin@owner'].enabled,false);
  assert.equal(cap.reviewConfig['features.shell_tool'],false);
  assert.equal(cap.reviewConfig['skills.include_instructions'],false);
});
