import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,existsSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TaskStore,type Action} from '../src/store.ts';
import {readNativeExecutorOptions,validateNativeExecutorsConfig,bindNativeExecutorOptions,getBoundNativeExecutorOptions,getPriorBoundNativeOptionKeys,readTaskNativeExecutorOptions} from '../runtime/native-execution-options.mjs';
import {ExecutorRegistry,lazyExecutor,type BranchExecutor,type NativeOptionResolutionContext} from '../runtime/executors.ts';
import {BranchController} from '../runtime/admission.ts';

const fixture=()=>{const root=mkdtempSync(join(tmpdir(),'native-options-'));return {root,store:new TaskStore(join(root,'tasks.sqlite'),root,join(root,'branch'))};};
test('native options are a generic JSON envelope and reading defaults never creates configuration',()=>{
 const {root,store}=fixture();try{
  assert.deepEqual(readNativeExecutorOptions(root,'future-native'),{});assert.equal(existsSync(join(root,'config')),false);
  assert.deepEqual(readNativeExecutorOptions(root,'toString'),{});
  const value={'future-native':{native_field:{nested:[true,null,3]}}};assert.deepEqual(validateNativeExecutorsConfig(value),value);
  for(const invalid of [null,[],{'':{}},{'native':null},{'native':[]},{'native':{bad:undefined}}])assert.throws(()=>validateNativeExecutorsConfig(invalid));
  mkdirSync(join(root,'config'));const file=join(root,'config/native-executors.json');writeFileSync(file,JSON.stringify(value));
  assert.deepEqual(readNativeExecutorOptions(root,'future-native'),value['future-native']);
  const other=join(root,'other.json');writeFileSync(other,'{}');symlinkSync(other,join(root,'config/link.json'));
  writeFileSync(file,'null');assert.throws(()=>readNativeExecutorOptions(root,'native'));
  const linked=mkdtempSync(join(tmpdir(),'native-options-link-'));mkdirSync(join(linked,'config'));symlinkSync(other,join(linked,'config/native-executors.json'));
  assert.throws(()=>readNativeExecutorOptions(linked,'native'),/private regular file/);
 }finally{store.db.close();}
});
test('each task revision freezes independent native defaults and requested workflow atomically',()=>{
 const {store}=fixture();try{
  const [job]=store.dispatch([{op:'start',title:'Synthetic',instruction:'Synthetic',executor:'native',native_options:{workflow:'plan'}}]);
  assert.deepEqual(readTaskNativeExecutorOptions(store,job),{workflow:'plan'});
  assert.deepEqual(bindNativeExecutorOptions(store,job,'native',{b:1,a:{x:true}}),{b:1,a:{x:true}});
  assert.deepEqual(bindNativeExecutorOptions(store,job,'native',{a:{x:true},b:1}),{a:{x:true},b:1});
  assert.throws(()=>bindNativeExecutorOptions(store,job,'native',{b:2}),/binding_changed/);
  const original=getBoundNativeExecutorOptions(store,job,'native')!;original.b=8;assert.equal(getBoundNativeExecutorOptions(store,job,'native')!.b,1);
  const [updated]=store.dispatch([{op:'update',task_id:job.id,instruction:'Continue'}]);
  assert.deepEqual(readTaskNativeExecutorOptions(store,updated),{});assert.equal(getBoundNativeExecutorOptions(store,updated,'native'),undefined);
  assert.deepEqual(bindNativeExecutorOptions(store,updated,'native',{b:2}),{b:2});
  assert.throws(()=>bindNativeExecutorOptions(store,job,'native',{b:1}),/task_changed/);
  assert.throws(()=>store.dispatch([{op:'update',task_id:job.id,instruction:'Rollback',native_options:{bad:undefined}}]));
  assert.equal(store.get(job.id)!.revision,2);
 }finally{store.db.close();}
});
test('adapter task validation rejects permission changes before admission and accepts only its declared workflow',async()=>{
 const {store}=fixture();try{
  const adapter:BranchExecutor={validateNativeOptions:o=>o,validateTaskNativeOptions:o=>{if(Object.keys(o as object).some(k=>k!=='workflow'))throw Error('task_permission_override');return o;},
   factory:async()=>{throw Error('unused');},inspectDelivery:()=>undefined,deliveryState:()=>null,acceptDelivery:async()=>'unused'};
  const registry=new ExecutorRegistry(store,{default_executor:'native',allowed_branch_executors:['native','pi']}).register('native',adapter).register('pi',{...adapter,validateNativeOptions:undefined,validateTaskNativeOptions:undefined});
  await registry.prepareActions([{op:'start',title:'Plan',instruction:'Plan',native_options:{workflow:'plan'}}]);
  await assert.rejects(()=>registry.prepareActions([{op:'start',title:'Bad',instruction:'Bad',native_options:{sandbox:'danger-full-access'}}]),/task_permission_override/);
  await assert.rejects(()=>registry.prepareActions([{op:'start',title:'Pi',instruction:'Pi',executor:'pi',native_options:{workflow:'plan'}}]),/unsupported/);
  assert.equal(store.count(),0);
 }finally{store.db.close();}
});
test('optional native workflow descriptions are available without initializing a native runtime',()=>{
 const {store}=fixture();try{
  let loaded=false;
  const lazy=lazyExecutor(async()=>{loaded=true;throw Error('runtime intentionally unavailable');},{taskNativeOptionsDescription:'Synthetic read-only workflow description.'});
  const registry=new ExecutorRegistry(store,{default_executor:'future',allowed_branch_executors:['future']}).register('future',lazy);
  assert.deepEqual(registry.nativeOptionDescriptions(),{future:'Synthetic read-only workflow description.'});assert.equal(loaded,false);
  assert.deepEqual(registry.executionPolicy(),{default_executor:'future',allowed_branch_executors:['future']});
 }finally{store.db.close();}
});
test('notification provenance loads only requested adapters and runs deferred recovery once without native startup',async()=>{
 const {store}=fixture();let loads=0,unusedLoads=0,recoveries=0,prepared=0,factories=0;
 const origin={role:'front',project:'synthetic',channel:'synthetic:owner'};
 const adapter:BranchExecutor={prepare:async()=>{prepared++;},factory:async()=>{factories++;throw Error('native factory must not run');},
  inspectDelivery:()=>undefined,deliveryState:()=>null,acceptDelivery:async()=>'unused',recover:async()=>{recoveries++;},messageContext:()=>({origin})};
 const lazy=lazyExecutor(async()=>{loads++;return adapter;});
 const registry=new ExecutorRegistry(store,{default_executor:'native',allowed_branch_executors:['native','unused']})
  .register('native',lazy).register('unused',lazyExecutor(async()=>{unusedLoads++;throw Error('unused native adapter');}));
 try{
  const jobs=store.dispatch([{op:'start',title:'One',instruction:'One',executor:'native'},{op:'start',title:'Two',instruction:'Two',executor:'native'}]);
  await registry.recover();assert.equal(loads,0);assert.equal(recoveries,0);
  assert.equal(registry.messageContext(jobs[0])?.origin?.channel,'');
  await registry.prepareMessageContexts(jobs);await registry.prepareMessageContexts(jobs);await registry.recover();
  assert.deepEqual(registry.messageContext(jobs[1]),{origin});
  assert.deepEqual({loads,unusedLoads,recoveries,prepared,factories},{loads:1,unusedLoads:0,recoveries:1,prepared:0,factories:0});
 }finally{store.db.close();}
});
test('a failed optional provenance import remains pending while healthy adapters proceed and recovers on retry',async()=>{
 const {store}=fixture();let healthyLoads=0,failedLoads=0,available=false;
 const healthy:BranchExecutor={factory:async()=>{throw Error('unused');},inspectDelivery:()=>undefined,deliveryState:()=>null,acceptDelivery:async()=>'unused',
  messageContext:()=>({origin:{role:'front',project:'synthetic',channel:'synthetic:healthy'}})};
 const registry=new ExecutorRegistry(store,{default_executor:'healthy',allowed_branch_executors:['healthy','missing']})
  .register('healthy',lazyExecutor(async()=>{healthyLoads++;return healthy;}))
  .register('missing',lazyExecutor(async()=>{failedLoads++;if(!available)throw Error('synthetic optional import unavailable');return healthy;}));
 try{
  const jobs=store.dispatch([{op:'start',title:'Healthy',instruction:'Healthy',executor:'healthy'},{op:'start',title:'Missing',instruction:'Missing',executor:'missing'}]);
  await registry.recover();const ready=await registry.prepareMessageContexts(jobs);assert.deepEqual(ready.map(job=>job.id),[jobs[0].id]);
  assert.equal(registry.messageContext(jobs[0])?.origin?.channel,'synthetic:healthy');
  assert.equal(registry.messageContext(jobs[1])?.origin?.channel,'');assert.equal(healthyLoads,1);assert.equal(failedLoads,1);
  available=true;const retried=await registry.prepareMessageContexts(jobs);assert.deepEqual(retried.map(job=>job.id),jobs.map(job=>job.id));
  assert.equal(registry.messageContext(jobs[1])?.origin?.channel,'synthetic:healthy');assert.equal(healthyLoads,1);assert.equal(failedLoads,2);
 }finally{store.db.close();}
});
test('failed deferred recovery isolates loaded provenance until recovery can complete',async()=>{
 const {store}=fixture();let loads=0,recoveries=0,available=false;
 const lazy=lazyExecutor(async()=>{loads++;return {factory:async()=>{throw Error('unused');},inspectDelivery:()=>undefined,deliveryState:()=>null,acceptDelivery:async()=>'unused',
  recover:async()=>{recoveries++;if(!available)throw Error('synthetic recovery failure');},messageContext:()=>({origin:{role:'front',project:'synthetic',channel:'synthetic:recovered'}})};});
 try{
  const job=store.dispatch([{op:'start',title:'Recovery',instruction:'Recovery'}])[0];
  await lazy.recover?.();await assert.rejects(lazy.prepareMessageContext!(job),/recovery failure/);
  assert.equal(lazy.messageContext?.(job)?.origin?.channel,'');available=true;await lazy.prepareMessageContext!(job);
  assert.equal(lazy.messageContext?.(job)?.origin?.channel,'synthetic:recovered');assert.equal(loads,1);assert.equal(recoveries,2);
 }finally{store.db.close();}
});
test('ordinary queued admissions freeze before a task exists and restore through an unloaded optional adapter',async()=>{
 const {root,store}=fixture();
 const adapter:BranchExecutor={validateNativeOptions:o=>o,validateTaskNativeOptions:o=>o,
  factory:async()=>({sessionFile:'synthetic:session',appliedRevision:0,run:async()=>'synthetic result',abort:async()=>{},dispose(){}}),inspectDelivery:()=>undefined,deliveryState:()=>null,acceptDelivery:async()=>'unused'};
 const registry=new ExecutorRegistry(store,{default_executor:'native',allowed_branch_executors:['native']}).register('native',adapter);
 const controller=new BranchController(store,registry.factory,1,{validate:(a,r)=>registry.validateActions(a,r),prepare:(a,r)=>registry.prepareActions(a,r),select:(a,r,p)=>registry.selectActions(a,r,p),freeze:(a,ids)=>registry.freezeActions(a,ids)});
 let closed=false;
 try{
  const [busy]=store.dispatch([{op:'start',title:'Occupied',instruction:'Occupied'}]);store.claim(busy.id,1);
  mkdirSync(join(root,'config'));writeFileSync(join(root,'config/native-executors.json'),'{"native":{"selection":"before"}}');
  store.db.prepare('INSERT INTO route_origins VALUES(?,?)').run('queued',JSON.stringify({role:'front',project:'synthetic',channel:'synthetic'}));
  const actions=[{op:'start' as const,title:'Queued',instruction:'Queued',native_options:{workflow:'plan'}}];
  await controller.prepareActions(actions,'route:queued');controller.dispatch(actions,'route:queued');assert.equal(store.count(),1);
  await controller.close();closed=true;
  writeFileSync(join(root,'config/native-executors.json'),'{"native":{"selection":"after"}}');
  const restored=new TaskStore(join(root,'tasks.sqlite'),root,join(root,'branch'));let loaded=false;
  const lazy=lazyExecutor(async()=>{loaded=true;return adapter;},{validateNativeOptions:adapter.validateNativeOptions,validateTaskNativeOptions:adapter.validateTaskNativeOptions});
  const restoredRegistry=new ExecutorRegistry(restored,{default_executor:'native',allowed_branch_executors:['native']}).register('native',lazy);
  const resumed=new BranchController(restored,restoredRegistry.factory,1,{validate:(a,r)=>restoredRegistry.validateActions(a,r),prepare:(a,r)=>restoredRegistry.prepareActions(a,r),select:(a,r,p)=>restoredRegistry.selectActions(a,r,p)});
  try{
   assert.equal(loaded,false);resumed.kick();await resumed.idle();
   const queued=restored.list().find(j=>j.title==='Queued')!;assert(queued);assert.equal(loaded,true);
   assert.deepEqual(getBoundNativeExecutorOptions(restored,queued,'native'),{selection:'before',workflow:'plan'});
  }finally{await resumed.close();}
 }finally{if(!closed)await controller.close();}
});
test('Claude task mode requests cannot confer bypass capability from any task source',async()=>{
 const {root,store}=fixture();
 const native=await import(new URL('../../../connect/claude-code/lib/native-options.mjs',import.meta.url).href);
 const adapter:BranchExecutor={validateNativeOptions:native.validateClaudeNativeOptions,validateTaskNativeOptions:native.validateClaudeTaskNativeOptions,
  factory:async()=>{throw Error('admission must not start a runtime');},inspectDelivery:()=>undefined,deliveryState:()=>null,acceptDelivery:async()=>'unused'};
 const registry=new ExecutorRegistry(store,{default_executor:'claude-code',allowed_branch_executors:['claude-code']}).register('claude-code',adapter);
 mkdirSync(join(root,'config'));const filename=join(root,'config/native-executors.json');
 const request={op:'start' as const,title:'Synthetic requested mode',instruction:'Synthetic',native_options:{permissionMode:'bypassPermissions'}};
 try{
  for(const host of [{},{allowDangerouslySkipPermissions:false}]){
   writeFileSync(filename,JSON.stringify({'claude-code':host}));
   for(const role of ['front','main','router','a2a','branch']){
    const route=role+'-'+Object.keys(host).length;
    store.db.prepare('INSERT INTO route_origins VALUES(?,?)').run(route,JSON.stringify({role,project:'synthetic',channel:'synthetic:'+role,executor:'claude-code'}));
    await assert.rejects(()=>registry.prepareActions([request],'route:'+route),/claude_bypass_capability_required/);
    await assert.rejects(()=>registry.prepareActions([{...request,native_options:{permissionMode:'bypassPermissions',allowDangerouslySkipPermissions:true}}],'route:'+route),/claude_task_native_options/);
   }
   await registry.prepareActions([{...request,native_options:{permissionMode:'plan'}}]);
  }
  writeFileSync(filename,JSON.stringify({'claude-code':{allowDangerouslySkipPermissions:true}}));
  await registry.prepareActions([request]);
  await assert.rejects(()=>registry.prepareActions([{...request,native_options:{permissionMode:'bypassPermissions',allowDangerouslySkipPermissions:true}}]),/claude_task_native_options/);
  assert.equal(store.count(),0);
 }finally{store.db.close();}
});
test('Claude host authorization is frozen before queued dispatch and cannot authorize a later revision',async()=>{
 const {root,store}=fixture();
 const native=await import(new URL('../../../connect/claude-code/lib/native-options.mjs',import.meta.url).href);
 const captured:unknown[]=[];
 const adapter:BranchExecutor={validateNativeOptions:native.validateClaudeNativeOptions,validateTaskNativeOptions:native.validateClaudeTaskNativeOptions,
  factory:async job=>{const options=getBoundNativeExecutorOptions(store,job,'claude-code');if(options){native.validateClaudeNativeOptions(options);captured.push(options);}
   return {sessionFile:'synthetic:authorized',appliedRevision:0,run:async()=>'synthetic result',abort:async()=>{},dispose(){}};},inspectDelivery:()=>undefined,deliveryState:()=>null,acceptDelivery:async()=>'unused'};
 const registry=new ExecutorRegistry(store,{default_executor:'claude-code',allowed_branch_executors:['claude-code']}).register('claude-code',adapter);
 const controller=new BranchController(store,registry.factory,1,{validate:(a,r)=>registry.validateActions(a,r),prepare:(a,r)=>registry.prepareActions(a,r),select:(a,r,p)=>registry.selectActions(a,r,p),freeze:(a,ids)=>registry.freezeActions(a,ids)});
 let closed=false;
 try{
  const [busy]=store.dispatch([{op:'start',title:'Occupied',instruction:'Occupied',executor:'claude-code'}]);store.claim(busy.id,1);
  mkdirSync(join(root,'config'));const filename=join(root,'config/native-executors.json');writeFileSync(filename,'{"claude-code":{"allowDangerouslySkipPermissions":true}}');
  store.db.prepare('INSERT INTO route_origins VALUES(?,?)').run('authorized',JSON.stringify({role:'front',project:'synthetic',channel:'synthetic:owner'}));
  const actions=[{op:'start' as const,title:'Authorized queued',instruction:'Synthetic',native_options:{permissionMode:'bypassPermissions'}}];
  await controller.prepareActions(actions,'route:authorized');controller.dispatch(actions,'route:authorized');
  assert.equal(store.count(),1);
  const frozen=store.db.prepare('SELECT options FROM native_admission_options WHERE operation_id=?').get('route:authorized:admit:0');
  assert.deepEqual(JSON.parse(String(frozen?.options)),{allowDangerouslySkipPermissions:true,permissionMode:'bypassPermissions'});
  await controller.close();closed=true;writeFileSync(filename,'{"claude-code":{"allowDangerouslySkipPermissions":false}}');
  const restored=new TaskStore(join(root,'tasks.sqlite'),root,join(root,'branch'));let loaded=false;
  const restoredAdapter:BranchExecutor={...adapter,factory:async job=>{const options=getBoundNativeExecutorOptions(restored,job,'claude-code');if(options){native.validateClaudeNativeOptions(options);captured.push(options);}
   return {sessionFile:'synthetic:authorized',appliedRevision:0,run:async()=>'synthetic result',abort:async()=>{},dispose(){}};}};
  const lazy=lazyExecutor(async()=>{loaded=true;return restoredAdapter;},{validateNativeOptions:adapter.validateNativeOptions,validateTaskNativeOptions:adapter.validateTaskNativeOptions});
  const restoredRegistry=new ExecutorRegistry(restored,{default_executor:'claude-code',allowed_branch_executors:['claude-code']}).register('claude-code',lazy);
  const resumed=new BranchController(restored,restoredRegistry.factory,1,{validate:(a,r)=>restoredRegistry.validateActions(a,r),prepare:(a,r)=>restoredRegistry.prepareActions(a,r),select:(a,r,p)=>restoredRegistry.selectActions(a,r,p)});
  try{
   assert.equal(loaded,false);resumed.kick();await resumed.idle();
   const job=restored.list().find(j=>j.title==='Authorized queued')!;assert(job);assert.equal(loaded,true);
   assert.deepEqual(readTaskNativeExecutorOptions(restored,job),{permissionMode:'bypassPermissions'});
   assert.deepEqual(getBoundNativeExecutorOptions(restored,job,'claude-code'),{allowDangerouslySkipPermissions:true,permissionMode:'bypassPermissions'});
   assert(captured.some(options=>(options as any).allowDangerouslySkipPermissions===true));
   for(const op of ['update','resume'] as const)await assert.rejects(()=>resumed.prepareActions([{op,task_id:job.id,instruction:'New authorization required',native_options:{permissionMode:'bypassPermissions'}}]),/claude_bypass_capability_required/);
   assert.equal(restored.get(job.id)!.revision,job.revision);
  }finally{await resumed.close();}
 }finally{if(!closed)await controller.close();}
});

test('adapter resolution runs after strict task validation and its effective result is frozen',()=>{
 const {root,store}=fixture(),calls:string[]=[];
 const adapter:BranchExecutor={
  validateTaskNativeOptions:options=>{calls.push('task');if(Object.keys(options as object).some(key=>key!=='workflow'))throw Error('synthetic_task_invalid');},
  resolveNativeOptions:(host,task)=>{calls.push('resolve');return {selected:(task as any).workflow,authority:(host as any).authority};},
  validateNativeOptions:options=>{calls.push('effective');assert.deepEqual(options,{selected:'plan',authority:'host'});},
  factory:async()=>{throw Error('unused');},inspectDelivery:()=>undefined,deliveryState:()=>null,acceptDelivery:async()=>'unused',
 };
 const registry=new ExecutorRegistry(store,{default_executor:'synthetic',allowed_branch_executors:['synthetic']}).register('synthetic',adapter);
 try{
  mkdirSync(join(root,'config'));writeFileSync(join(root,'config/native-executors.json'),'{"synthetic":{"authority":"host"}}');
  const invalid:Action={op:'start',title:'Invalid',instruction:'Invalid',native_options:{authority:'task'}};
  assert.throws(()=>registry.validateActions([invalid]),/synthetic_task_invalid/);assert.deepEqual(calls.splice(0),['task']);
  assert.throws(()=>registry.freezeActions([invalid],['invalid']),/synthetic_task_invalid/);assert.deepEqual(calls.splice(0),['task']);
  const valid:Action={op:'start',title:'Plan',instruction:'Plan',native_options:{workflow:'plan'}};
  registry.validateActions([valid]);assert.deepEqual(calls.splice(0),['task','resolve','effective']);
  registry.freezeActions([valid],['frozen']);assert.deepEqual(calls.splice(0),['task','resolve','effective']);
  writeFileSync(join(root,'config/native-executors.json'),'invalid JSON after acceptance');
  registry.validateActions([valid],'frozen');assert.deepEqual(calls.splice(0),['task','effective']);
  assert.deepEqual(JSON.parse(String(store.db.prepare('SELECT options FROM native_admission_options WHERE operation_id=?').get('frozen')!.options)),{authority:'host',selected:'plan'});
 }finally{store.db.close();}
});

test('Codex permission selection uses lightweight host authorization for every source without task-conferred capability',async()=>{
 const {root,store}=fixture();
 const native=await import(new URL('../../../connect/codex/plugins/bernard-codex/lib/native-options.mjs',import.meta.url).href);
 let loaded=false;
 const metadata={validateNativeOptions:native.validateNativeOptions,validateTaskNativeOptions:native.validateTaskNativeOptions,resolveNativeOptions:native.resolveNativeOptions};
 const lazy=lazyExecutor(async()=>{loaded=true;throw Error('no native runtime is required for admission validation');},metadata);
 const registry=new ExecutorRegistry(store,{default_executor:'codex-cli',allowed_branch_executors:['codex-cli']}).register('codex-cli',lazy);
 const base={sandbox:'workspace-write',approvalPolicy:'on-request'};
 const request=(options:Record<string,unknown>):Action=>({op:'start',title:'Synthetic native permissions',instruction:'Synthetic',native_options:options});
 const granular={granular:{sandbox_approval:false,rules:false,mcp_elicitations:true,request_permissions:true,skill_approval:false}};
 mkdirSync(join(root,'config'));const filename=join(root,'config/native-executors.json');
 try{
  for(const capability of [undefined,false]){
   writeFileSync(filename,JSON.stringify({'codex-cli':{...base,...(capability===undefined?{}:{allowTaskPermissionOverrides:capability})}}));
   for(const role of ['front','main','router','a2a','branch']){
    const route='codex-'+role+'-'+String(capability);
    store.db.prepare('INSERT INTO route_origins VALUES(?,?)').run(route,JSON.stringify({role,project:'synthetic',channel:'synthetic:'+role,executor:'codex-cli'}));
    for(const options of [{sandbox:'danger-full-access'},{sandbox:'read-only'},{approvalPolicy:'never'},{approvalPolicy:granular}]){
     assert.throws(()=>registry.validateActions([request(options)],'route:'+route),/codex_task_permission_capability_required/);
     assert.throws(()=>registry.freezeActions([request(options)],[route+'-rejected']),/codex_task_permission_capability_required/);
    }
    assert.throws(()=>registry.validateActions([request({sandbox:'danger-full-access',allowTaskPermissionOverrides:true})],'route:'+route),/invalid_codex_native_options/);
   }
   registry.validateActions([request({...base,collaborationMode:'plan'})]);
  }
  writeFileSync(filename,'{"codex-cli":{}}');
  assert.throws(()=>registry.validateActions([request({sandbox:'workspace-write'})]),/codex_task_permission_capability_required/);
  registry.validateActions([request({collaborationMode:'default'})]);
  writeFileSync(filename,JSON.stringify({'codex-cli':{approvalPolicy:granular,allowTaskPermissionOverrides:false}}));
  registry.validateActions([request({approvalPolicy:{granular:{skill_approval:false,request_permissions:true,mcp_elicitations:true,rules:false,sandbox_approval:false}}})]);
  writeFileSync(filename,JSON.stringify({'codex-cli':{...base,allowTaskPermissionOverrides:true}}));
  for(const [index,options] of [{sandbox:'danger-full-access',approvalPolicy:'never'},{sandbox:'read-only',approvalPolicy:granular},{approvalPolicy:'untrusted'}].entries()){
   const action=request(options);registry.validateActions([action]);registry.freezeActions([action],['authorized-'+index]);
   const effective=JSON.parse(String(store.db.prepare('SELECT options FROM native_admission_options WHERE operation_id=?').get('authorized-'+index)!.options));
   assert.deepEqual(effective,{...base,...options});assert.equal(Object.hasOwn(effective,'allowTaskPermissionOverrides'),false);
  }
  assert.throws(()=>registry.validateActions([request({allowTaskPermissionOverrides:true})]),/invalid_codex_native_options/);
  assert.equal(loaded,false);assert.equal(store.count(),0);
  assert.equal(store.db.prepare('SELECT count(*) n FROM native_admission_options').get()!.n,3);
 }finally{store.db.close();}
});

test('Codex accepted task permissions survive cold queued recovery while each new revision rechecks host authorization',async()=>{
 const {root,store}=fixture();
 const native=await import(new URL('../../../connect/codex/plugins/bernard-codex/lib/native-options.mjs',import.meta.url).href);
 const metadata={validateNativeOptions:native.validateNativeOptions,validateTaskNativeOptions:native.validateTaskNativeOptions,resolveNativeOptions:native.resolveNativeOptions};
 const effective={collaborationMode:'plan',sandbox:'danger-full-access',approvalPolicy:{granular:{sandbox_approval:false,rules:false,mcp_elicitations:true}}};
 const makeAdapter=(target:TaskStore):BranchExecutor=>({...metadata,factory:async job=>{
  native.validateNativeOptions(getBoundNativeExecutorOptions(target,job,'codex-cli'));
  return {sessionFile:'synthetic:codex-session',appliedRevision:0,run:async()=>'synthetic result',abort:async()=>{},dispose(){}};
 },inspectDelivery:()=>undefined,deliveryState:()=>null,acceptDelivery:async()=>'unused'});
 const registry=new ExecutorRegistry(store,{default_executor:'codex-cli',allowed_branch_executors:['codex-cli']}).register('codex-cli',makeAdapter(store));
 const controller=new BranchController(store,registry.factory,1,{validate:(a,r)=>registry.validateActions(a,r),prepare:(a,r)=>registry.prepareActions(a,r),select:(a,r,p)=>registry.selectActions(a,r,p),freeze:(a,ids)=>registry.freezeActions(a,ids)});
 let closed=false;
 try{
  const [busy]=store.dispatch([{op:'start',title:'Occupied',instruction:'Occupied',executor:'codex-cli'}]);store.claim(busy.id,1);
  mkdirSync(join(root,'config'));const filename=join(root,'config/native-executors.json');
  writeFileSync(filename,'{"codex-cli":{"sandbox":"read-only","approvalPolicy":"on-request","allowTaskPermissionOverrides":true}}');
  store.db.prepare('INSERT INTO route_origins VALUES(?,?)').run('codex-authorized',JSON.stringify({role:'front',project:'synthetic',channel:'synthetic:owner'}));
  const action:Action={op:'start',title:'Authorized Codex queued',instruction:'Synthetic',native_options:effective};
  await controller.prepareActions([action],'route:codex-authorized');controller.dispatch([action],'route:codex-authorized');
  assert.equal(store.count(),1);
  assert.deepEqual(JSON.parse(String(store.db.prepare('SELECT options FROM native_admission_options WHERE operation_id=?').get('route:codex-authorized:admit:0')!.options)),effective);
  await controller.close();closed=true;
  writeFileSync(filename,'{"codex-cli":{"sandbox":"read-only","approvalPolicy":"untrusted","allowTaskPermissionOverrides":false}}');
  const restored=new TaskStore(join(root,'tasks.sqlite'),root,join(root,'branch'));let loaded=false,resolutions=0;
  const resolve=(host:unknown,task:unknown,context?:NativeOptionResolutionContext)=>{resolutions++;return native.resolveNativeOptions(host,task,context);};
  const lazy=lazyExecutor(async()=>{loaded=true;return {...makeAdapter(restored),resolveNativeOptions:resolve};},{...metadata,resolveNativeOptions:resolve});
  const restoredRegistry=new ExecutorRegistry(restored,{default_executor:'codex-cli',allowed_branch_executors:['codex-cli']}).register('codex-cli',lazy);
  const resumed=new BranchController(restored,restoredRegistry.factory,1,{validate:(a,r)=>restoredRegistry.validateActions(a,r),prepare:(a,r)=>restoredRegistry.prepareActions(a,r),select:(a,r,p)=>restoredRegistry.selectActions(a,r,p),freeze:(a,ids)=>restoredRegistry.freezeActions(a,ids)});
  try{
   restoredRegistry.validateActions([action],'route:codex-authorized:admit:0');assert.equal(loaded,false);assert.equal(resolutions,0);
   resumed.kick();await resumed.idle();
   const job=restored.list().find(j=>j.title==='Authorized Codex queued')!;assert(job);assert.equal(loaded,true);assert.equal(resolutions,0);
   assert.deepEqual(readTaskNativeExecutorOptions(restored,job),effective);assert.deepEqual(getBoundNativeExecutorOptions(restored,job,'codex-cli'),effective);
   for(const op of ['update','resume'] as const){
    const update:Action={op,task_id:job.id,instruction:'Recheck current authority',native_options:effective};
    await assert.rejects(()=>resumed.prepareActions([update]),/codex_task_permission_capability_required/);
    assert.throws(()=>resumed.dispatch([update],'route:codex-rejected-'+op),/codex_task_permission_capability_required/);
   }
   assert.equal(restored.get(job.id)!.revision,job.revision);
   assert.equal(restored.db.prepare('SELECT count(*) n FROM native_executor_options WHERE task_id=?').get(job.id)!.n,1);
   const selected={sandbox:'read-only',approvalPolicy:'untrusted'};
   restored.db.prepare('INSERT INTO route_origins VALUES(?,?)').run('codex-same-value',JSON.stringify({role:'front',project:'synthetic',channel:'synthetic:owner'}));
   const update:Action={op:'update',task_id:job.id,instruction:'Use current permitted native options',native_options:selected};
   await resumed.prepareActions([update],'route:codex-same-value');resumed.dispatch([update],'route:codex-same-value');await resumed.idle();
   const changed=restored.get(job.id)!;assert.equal(changed.revision,job.revision+1);
   assert.deepEqual(getBoundNativeExecutorOptions(restored,changed,'codex-cli'),selected);
   assert.deepEqual(getBoundNativeExecutorOptions(restored,job,'codex-cli'),effective);
  }finally{await resumed.close();}
 }finally{if(!closed)await controller.close();}
});

test('prior native option keys retain historical field presence across empty snapshots and revision gaps without combining values',()=>{
 const {store}=fixture();try{
  const [first]=store.dispatch([{op:'start',title:'Synthetic history',instruction:'Synthetic',executor:'native'}]);
  bindNativeExecutorOptions(store,first,'native',{selection:'first',authority:true});
  const [second]=store.dispatch([{op:'update',task_id:first.id,instruction:'Historical empty selection'}]);bindNativeExecutorOptions(store,second,'native',{});
  const [third]=store.dispatch([{op:'pause',task_id:first.id}]);
  assert.deepEqual(getPriorBoundNativeOptionKeys(store,first,'native'),[]);
  assert.deepEqual(getPriorBoundNativeOptionKeys(store,second,'native'),['authority','selection']);
  assert.deepEqual(getPriorBoundNativeOptionKeys(store,third,'native'),['authority','selection']);
  assert.deepEqual(getBoundNativeExecutorOptions(store,second,'native'),{});
  const keys=getPriorBoundNativeOptionKeys(store,third,'native');keys.push('untrusted');assert.deepEqual(getPriorBoundNativeOptionKeys(store,third,'native'),['authority','selection']);
  assert.throws(()=>getPriorBoundNativeOptionKeys(store,third,'different-executor'),/binding_changed/);
 }finally{store.db.close();}
});

test('Codex resumed revisions must select every historically explicit permission dimension even across an empty snapshot and pause',async()=>{
 const {root,store}=fixture();
 const native=await import(new URL('../../../connect/codex/plugins/bernard-codex/lib/native-options.mjs',import.meta.url).href);
 const metadata={validateNativeOptions:native.validateNativeOptions,validateTaskNativeOptions:native.validateTaskNativeOptions,resolveNativeOptions:native.resolveNativeOptions};
 const [first]=store.dispatch([{op:'start',title:'Synthetic resumed history',instruction:'Synthetic',executor:'codex-cli'}]);
 bindNativeExecutorOptions(store,first,'codex-cli',{sandbox:'danger-full-access',approvalPolicy:'never'});store.setSession(first.id,'synthetic:sticky-native-session');
 // Simulate a pre-guard accepted empty snapshot. It must not erase older native selections.
 const [empty]=store.dispatch([{op:'update',task_id:first.id,instruction:'Historical empty selection'}]);bindNativeExecutorOptions(store,empty,'codex-cli',{});
 const [paused]=store.dispatch([{op:'pause',task_id:first.id}]);
 const adapter:BranchExecutor={...metadata,factory:async()=>({sessionFile:'synthetic:sticky-native-session',appliedRevision:0,run:async()=>'synthetic result',abort:async()=>{},dispose(){}}),
  inspectDelivery:()=>undefined,deliveryState:()=>null,acceptDelivery:async()=>'unused'};
 const registry=new ExecutorRegistry(store,{default_executor:'codex-cli',allowed_branch_executors:['codex-cli']}).register('codex-cli',adapter);
 const controller=new BranchController(store,registry.factory,1,{validate:(a,r)=>registry.validateActions(a,r),prepare:(a,r)=>registry.prepareActions(a,r),select:(a,r,p)=>registry.selectActions(a,r,p),freeze:(a,ids)=>registry.freezeActions(a,ids)});
 try{
  mkdirSync(join(root,'config'));const filename=join(root,'config/native-executors.json');writeFileSync(filename,'{"codex-cli":{"allowTaskPermissionOverrides":true}}');
  const origin=JSON.stringify({role:'front',project:'synthetic',channel:'synthetic:owner'});
  store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(first.id,origin);
  store.db.prepare('INSERT INTO route_origins VALUES(?,?)').run('codex-sticky-omitted',origin);
  for(const op of ['update','resume'] as const)for(const native_options of [{},{sandbox:'read-only'},{approvalPolicy:'on-request'}]){
   const action:Action={op,task_id:first.id,instruction:'Select current permissions',native_options};
   await assert.rejects(()=>controller.prepareActions([action],'route:codex-sticky-omitted'),/codex_task_permission_selection_required/);
   assert.throws(()=>controller.dispatch([action],'route:codex-sticky-omitted'),/codex_task_permission_selection_required/);
   assert.throws(()=>registry.freezeActions([action],['codex-sticky-not-accepted']),/codex_task_permission_selection_required/);
  }
  assert.equal(store.get(first.id)!.revision,paused.revision);assert.equal(controller.pendingOperations,0);
  assert.equal(store.db.prepare('SELECT count(*) n FROM branch_admission_batches').get()!.n,0);
  assert.equal(store.db.prepare('SELECT count(*) n FROM native_admission_options').get()!.n,0);
  const selected={sandbox:'read-only',approvalPolicy:'on-request'};
  writeFileSync(filename,JSON.stringify({'codex-cli':{...selected,allowTaskPermissionOverrides:false}}));
  store.db.prepare('INSERT INTO route_origins VALUES(?,?)').run('codex-sticky-selected',origin);
  const update:Action={op:'resume',task_id:first.id,instruction:'Explicitly lower current permissions',native_options:selected};
  await controller.prepareActions([update],'route:codex-sticky-selected');controller.dispatch([update],'route:codex-sticky-selected');await controller.idle();
  const changed=store.get(first.id)!;assert.equal(changed.revision,paused.revision+1);
  assert.deepEqual(getBoundNativeExecutorOptions(store,changed,'codex-cli'),selected);
  assert.deepEqual(getBoundNativeExecutorOptions(store,first,'codex-cli'),{sandbox:'danger-full-access',approvalPolicy:'never'});
 }finally{await controller.close();}
});
