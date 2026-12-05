import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {TaskStore} from '../src/store.ts';
import {BernardConfigReadOnly} from '../runtime/bernard-config.ts';
import {canonicalDigest} from '../runtime/runtime-profiles.ts';

function fixture(){
 const root=mkdtempSync(join(tmpdir(),'bernard-config-'));mkdirSync(join(root,'.bernard/agent'),{recursive:true});mkdirSync(join(root,'.bernard/docs'),{recursive:true});
 const profileBody={executor:'pi-subagents-sdk',connection_ref:'pi:branch',model:'provider/branch-model',reasoning:{level:'high'}};
 const profiles={'branch-deep':{...profileBody,profile_digest:canonicalDigest(profileBody)}};
 const shadow={branch:{executor:'pi-subagents-sdk',connection_ref:'pi:branch',model:'provider/branch-model',requested_reasoning:{level:'high'},normalized_reasoning:{level:'high'},resolved_native_reasoning:{thinkingLevel:'high'},effective_reasoning:'unknown',source_chain:['legacy:config/pi-branch.json']}};
 const projectedBody={version:1,schema_version:1,defaults:{'branch:pi-subagents-sdk':'branch-deep'},profiles,shadow};
 writeFileSync(join(root,'.bernard/agent/model-profiles.json'),JSON.stringify({...projectedBody,catalog_digest:canonicalDigest(projectedBody)}));
 writeFileSync(join(root,'.bernard/agent/execution-policy.json'),JSON.stringify({default_executor:'pi-subagents-sdk',allowed_branch_executors:['pi-subagents-sdk','codex-cli']}));
 writeFileSync(join(root,'.bernard/agent/branch-instances.json'),JSON.stringify({instances:[{id:'research',responsibility:'深度研究',enabled:true,transport:{type:'unix_socket',socket:'/tmp/research.sock'},auth_token_env:'RESEARCH_TOKEN'}]}));
 const handbook='Synthetic handbook';writeFileSync(join(root,'.bernard/docs/BERNARD.md'),handbook);
 writeFileSync(join(root,'.bernard/docs/manifest.json'),JSON.stringify({bernard_version:'0.1.0',handbook_version:1,handbook_digest:createHash('sha256').update(handbook).digest('hex'),profile_schema_version:1,control_plane_schema_version:1,control_plane_available:'read-only',compatibility:{runtime_profile_catalog:1,bernard_config:1},generated_at:'2026-11-23T00:00:00Z'}));
 const store=new TaskStore(join(root,'.bernard/agent/tasks.sqlite'),root,join(root,'branch'));
 return {root,store,service:new BernardConfigReadOnly(store,root)};
}

test('read-only config control plane describes profiles and branch instances without exposing writes',()=>{
 const f=fixture();try{
  const described=f.service.execute({op:'describe'});
  assert.deepEqual(described.actions,['describe','get','list_profiles','explain','validate','plan']);
  assert.equal(described.mutation_available,false);assert.equal(described.manifest.control_plane_available,'read-only');
  const listed=f.service.execute({op:'list_profiles'});
  assert.equal(listed.profiles[0].id,'branch-deep');assert.deepEqual(listed.profiles[0].default_for,['branch:pi-subagents-sdk']);
  const branch=f.service.execute({op:'explain',target:'branch',executor:'pi-subagents-sdk',runtime:{profile:'branch-deep'}});
  assert.equal(branch.snapshot.resolved_model,'provider/branch-model');assert.equal(branch.snapshot.capability_summary.permission_effect,'none');
  assert.equal(branch.activation_boundary,'new_task_revision');
  const instances=f.service.execute({op:'get',target:'branch_instances'});
  assert.equal(instances.value[0].id,'research');
  assert.throws(()=>f.service.execute({op:'apply'} as any),/bernard_config_read_only/);
 }finally{f.store.close();rmSync(f.root,{recursive:true,force:true});}
});

test('validate and plan are deterministic, redacted and have no mutation effect',()=>{
 const f=fixture();try{
  const beforeFiles=readFileSync(join(f.root,'.bernard/agent/model-profiles.json'),'utf8');
  const invalid=f.service.execute({op:'validate',catalog:{version:1,defaults:{},profiles:{bad:{executor:'pi',connection_ref:'pi:branch',model:'provider/model',api_key:'sentinel-secret'}}}});
  assert.equal(invalid.valid,false);assert.ok(!JSON.stringify(invalid).includes('sentinel-secret'));
  const input={op:'plan' as const,target:'branch' as const,executor:'pi-subagents-sdk',runtime:{profile:'branch-deep'}};
  const first=f.service.execute(input),second=f.service.execute(input);
  assert.equal(first.plan_digest,second.plan_digest);assert.match(first.plan_digest,/^[a-f0-9]{64}$/);
  assert.equal(first.effect,'none');assert.equal(first.activation_boundary,'new_task_revision');
  assert.equal(first.compatible,true);
  assert.equal(readFileSync(join(f.root,'.bernard/agent/model-profiles.json'),'utf8'),beforeFiles);
 }finally{f.store.close();rmSync(f.root,{recursive:true,force:true});}
});
