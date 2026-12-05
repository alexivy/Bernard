import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TaskStore,type Action} from '../src/store.ts';
import {ExecutorRegistry,type BranchExecutor} from '../runtime/executors.ts';
import {canonicalDigest,normalizeProfileCatalog,type RuntimeSnapshot} from '../runtime/runtime-profiles.ts';
import {readTaskRuntimeSnapshot,readRuntimeAdmissionSnapshot} from '../runtime/runtime-bindings.ts';
import {parseTaskInput} from '../runtime/task-interface.ts';
import {parseWorkOrder,workAction,workOrderSchema} from '../runtime/work-orders.ts';
import {Type} from 'typebox';

const adapter:BranchExecutor={factory:async()=>{throw Error('unused');},inspectDelivery:()=>undefined,deliveryState:()=>null,acceptDelivery:async()=>'unused'};
function fixture(){
 const root=mkdtempSync(join(tmpdir(),'runtime-binding-')),store=new TaskStore(join(root,'tasks.sqlite'),root,join(root,'branch'));
 const registry=new ExecutorRegistry(store,{default_executor:'pi-subagents-sdk',allowed_branch_executors:['pi-subagents-sdk','claude-code']})
  .register('pi-subagents-sdk',adapter).register('claude-code',adapter);
 return {root,store,registry};
}
function project(root:string,model='provider/model-one'){
 const normalized=normalizeProfileCatalog({version:1,defaults:{'branch:pi-subagents-sdk':'branch-default'},profiles:{
  'branch-default':{executor:'pi-subagents-sdk',connection_ref:'pi:branch',model,reasoning:{level:'high'}},
 }});
 const body={version:1,schema_version:1,defaults:normalized.defaults,profiles:normalized.profiles,shadow:{}};
 mkdirSync(join(root,'.bernard/agent'),{recursive:true});
 writeFileSync(join(root,'.bernard/agent/model-profiles.json'),JSON.stringify({...body,catalog_digest:canonicalDigest(body)}));
}

test('runtime stays separate from native permissions through task input and work actions',()=>{
 const input=parseTaskInput({op:'submit',message:'Perform synthetic work.',title:'Synthetic',executor:'pi-subagents-sdk',runtime:{profile:'branch-default'},native_options:{workflow:'plan'}});
 assert.deepEqual(input.work?.runtime,{profile:'branch-default'});
 assert.deepEqual(workAction(input.work!),{op:'start',title:'Synthetic',instruction:'Perform synthetic work.',executor:'pi-subagents-sdk',runtime:{profile:'branch-default'},native_options:{workflow:'plan'}});
 assert.throws(()=>parseTaskInput({op:'submit',message:'Bad',runtime:{profile:'x',model:'m'}}),/runtime_request_invalid/);
});

test('operation and task revisions keep frozen runtime snapshots after the catalog changes',()=>{
 const {root,store,registry}=fixture();
 try{
  project(root);
  const action:Action={op:'start',title:'Frozen runtime',instruction:'Synthetic',executor:'pi-subagents-sdk',runtime:{profile:'branch-default'}};
  registry.freezeActions([action],['operation-one']);
  const admitted=readRuntimeAdmissionSnapshot(store,'operation-one')!;
  assert.equal(admitted.resolved_model,'provider/model-one');
  project(root,'provider/model-two');
  const job=store.dispatch([action],'operation-one')[0];
  assert.equal(readTaskRuntimeSnapshot(store,job)?.resolved_model,'provider/model-one');
  const resumed=store.dispatch([{op:'resume',task_id:job.id,instruction:'Resume without adopting new configuration'}])[0];
  assert.equal(readTaskRuntimeSnapshot(store,resumed)?.snapshot_digest,admitted.snapshot_digest);
  const update:Action={op:'update',task_id:job.id,instruction:'Adopt new profile revision',runtime:{profile:'branch-default'}};
  registry.freezeActions([update],['operation-two']);
  const changed=store.dispatch([update],'operation-two')[0];
  assert.equal(readTaskRuntimeSnapshot(store,changed)?.resolved_model,'provider/model-two');
  assert.notEqual(readTaskRuntimeSnapshot(store,changed)?.snapshot_digest,admitted.snapshot_digest);
 }finally{store.close();}
});

test('executor factories receive only the task revision frozen runtime snapshot',async()=>{
 const root=mkdtempSync(join(tmpdir(),'runtime-factory-')),store=new TaskStore(join(root,'tasks.sqlite'),root,join(root,'branch'));let received:RuntimeSnapshot|undefined;
 const capturing:BranchExecutor={...adapter,factory:async job=>{received=job.runtime_snapshot;return {sessionFile:'synthetic',appliedRevision:0,run:async()=>'',abort:async()=>{},dispose(){}};}};
 const registry=new ExecutorRegistry(store,{default_executor:'pi-subagents-sdk',allowed_branch_executors:['pi-subagents-sdk']}).register('pi-subagents-sdk',capturing);
 try{
  project(root);const action:Action={op:'start',title:'Frozen',instruction:'Synthetic',executor:'pi-subagents-sdk',runtime:{profile:'branch-default'}};
  registry.freezeActions([action],['factory-operation']);const job=store.dispatch([action],'factory-operation')[0];await registry.factory(job);
  assert.equal(received?.snapshot_digest,readTaskRuntimeSnapshot(store,job)?.snapshot_digest);
  assert.equal(received?.resolved_model,'provider/model-one');
 }finally{store.close();}
});

test('runtime conflicts fail before adapter invocation',()=>{
 const {root,store,registry}=fixture();
 try{
  project(root);
  assert.throws(()=>registry.freezeActions([{op:'start',title:'Conflict',instruction:'Synthetic',executor:'claude-code',runtime:{profile:'branch-default'}}],['conflict']),/runtime_executor_conflict/);
  assert.equal(readRuntimeAdmissionSnapshot(store,'conflict'),undefined);
 }finally{store.close();}
});

test('new tasks freeze the executor default profile when runtime is omitted',()=>{
 const {root,store,registry}=fixture();
 try{
  project(root);
  const action:Action={op:'start',title:'Default runtime',instruction:'Synthetic',executor:'pi-subagents-sdk'};
  registry.freezeActions([action],['default-operation']);
  const admitted=readRuntimeAdmissionSnapshot(store,'default-operation')!;
  assert.equal(admitted.profile_id,'branch-default');
  assert.equal(admitted.resolved_model,'provider/model-one');
  project(root,'provider/model-two');
  const job=store.dispatch([action],'default-operation')[0];
  assert.equal(readTaskRuntimeSnapshot(store,job)?.snapshot_digest,admitted.snapshot_digest);
  assert.equal(readTaskRuntimeSnapshot(store,job)?.resolved_model,'provider/model-one');
 }finally{store.close();}
});

test('new tasks without a projected executor default keep the instance runtime',()=>{
 const {store,registry}=fixture();
 try{
  const action:Action={op:'start',title:'Instance runtime',instruction:'Synthetic',executor:'pi-subagents-sdk'};
  registry.freezeActions([action],['instance-default']);
  assert.equal(readRuntimeAdmissionSnapshot(store,'instance-default'),undefined);
  const job=store.dispatch([action],'instance-default')[0];
  assert.equal(readTaskRuntimeSnapshot(store,job),undefined);
 }finally{store.close();}
});

test('historical tasks without runtime snapshots remain legacy when defaults exist',()=>{
 const {root,store,registry}=fixture();
 try{
  project(root);
  const legacy=store.dispatch([{op:'start',title:'Legacy',instruction:'Synthetic',executor:'pi-subagents-sdk'}])[0];
  assert.equal(readTaskRuntimeSnapshot(store,legacy),undefined);
  const resume:Action={op:'resume',task_id:legacy.id,instruction:'Resume legacy task'};
  registry.freezeActions([resume],['legacy-resume']);
  assert.equal(readRuntimeAdmissionSnapshot(store,'legacy-resume'),undefined);
  const resumed=store.dispatch([resume],'legacy-resume')[0];
  assert.equal(readTaskRuntimeSnapshot(store,resumed),undefined);
 }finally{store.close();}
});

test('workOrder rejects update/resume with cwd up front, supports explicit start/update/resume with task_id rules, and allows same-cwd update or new-cwd branch start',()=>{
 const schema=workOrderSchema(Type);
 const opLiterals=(schema.properties.operation as any).anyOf.map((item:any)=>item.const);
 assert.deepEqual(opLiterals,['start','update','resume','pause','cancel']);
 assert.throws(()=>parseWorkOrder({instruction:'Continue in worktree',task_id:'task-1',operation:'update',cwd:'/tmp/wt'}),/work_order_cwd_conflict/);
 assert.throws(()=>parseWorkOrder({instruction:'Resume in worktree',task_id:'task-1',operation:'resume',cwd:'/tmp/wt'}),/work_order_cwd_conflict/);
 const sameDir=parseWorkOrder({instruction:'Keep working in same dir',cwd:'/tmp/project'});
 assert.deepEqual(workAction(sameDir,{id:'task-1',executor:'claude-code',cwd:'/tmp/project'}),{op:'update',task_id:'task-1',instruction:'Keep working in same dir'});
 assert.throws(()=>workAction(sameDir,{id:'task-1',executor:'claude-code',cwd:'/tmp/other'}),/已有事项目录固定/);
 assert.deepEqual(workAction(sameDir),{op:'start',title:'Keep working in same dir',instruction:'Keep working in same dir',cwd:'/tmp/project'});
});

test('parseTaskInput accepts nullable one-off runtime fields and enforces explicit start/update target rules',()=>{
 const oneOff=parseTaskInput({op:'submit',message:'Run Claude task',executor:'claude-code',runtime:{profile:null,model:'provider/one-off-model',reasoning_level:'high'}});
 assert.deepEqual(oneOff.work?.runtime,{model:'provider/one-off-model',reasoning_level:'high'});
 const emptyRuntime=parseTaskInput({op:'submit',message:'Default runtime',executor:'claude-code',runtime:{profile:null,model:null,reasoning_level:null}});
 assert.equal(emptyRuntime.work?.runtime,undefined);
 assert.throws(()=>parseTaskInput({op:'submit',message:'Conflict',runtime:{profile:'default',model:'provider/one-off-model'}}),/runtime_request_invalid.*互斥/);
 assert.equal(parseTaskInput({op:'submit',message:'New work',operation:'start'}).work?.operation,'start');
 assert.equal(parseTaskInput({op:'submit',message:'Follow up',task_id:'task-1',operation:'update'}).work?.task_id,'task-1');
 assert.throws(()=>parseTaskInput({op:'submit',message:'New work with id',task_id:'task-1',operation:'start'}),/work_order_new_target_required/);
 assert.throws(()=>parseTaskInput({op:'submit',message:'Follow up without id',operation:'update'}),/work_order_existing_target_required/);
 assert.throws(()=>parseTaskInput({op:'submit',message:'Stop work',operation:'cancel'}),/branch_control_requires_exact_target/);
});
