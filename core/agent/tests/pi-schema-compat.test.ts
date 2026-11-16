import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TaskStore} from '../src/store.ts';
import {Router} from '../src/router.ts';
import {readConfig} from '../src/config.ts';
import {BranchController} from '../runtime/admission.ts';
import {ExecutorRegistry,type BranchExecutor} from '../runtime/executors.ts';
import {getBoundNativeExecutorOptions} from '../runtime/native-execution-options.mjs';
import {fakeResponses,type Payload,type Reply} from './fake-responses.ts';
import {parseTaskInput} from '../runtime/task-interface.ts';
import type {WorkOrder} from '../runtime/work-orders.ts';

const codex='codex-cli',claude='claude-code';
const origin={role:'front',channel:'web:synthetic',project:'synthetic',confirmation:'Perform the synthetic authorized work.'};
const submit=(args:Record<string,unknown>):Reply=>({tool:{name:'tada_route',args}});
const action=(executor:string,native_options:Record<string,unknown>):WorkOrder=>({title:'Synthetic schema compatibility',instruction:'Perform the synthetic authorized work.',executor,native_options});
const hostOptions={[codex]:{sandbox:'read-only',approvalPolicy:'never'},[claude]:{permissionMode:'default'}};

async function fixture(respond:(payload:Payload,index:number)=>Reply){
 const root=mkdtempSync(join(tmpdir(),'pi-schema-compat-')),store=new TaskStore(join(root,'tasks.sqlite'),root,join(root,'branch'));
 mkdirSync(join(root,'config'));writeFileSync(join(root,'config/native-executors.json'),JSON.stringify(hostOptions));
 const registry=new ExecutorRegistry(store,{default_executor:codex,allowed_branch_executors:[codex,claude]}),started:string[]=[];
 for(const [id,relative]of [[codex,'../../../connect/codex/plugins/bernard-codex/lib/native-options.mjs'],[claude,'../../../connect/claude-code/lib/native-options.mjs']]){
  const native=await import(new URL(relative,import.meta.url).href);
  const adapter:BranchExecutor={validateNativeOptions:native.validateNativeOptions,validateTaskNativeOptions:native.validateTaskNativeOptions,
   resolveNativeOptions:native.resolveNativeOptions,taskNativeOptionsDescription:native.taskNativeOptionsDescription,
   factory:async job=>{started.push(job.id);return {sessionFile:'synthetic://'+id+'/'+job.id,appliedRevision:0,run:async()=>'Synthetic completed result',abort:async()=>{},dispose(){}};},
   inspectDelivery:()=>undefined,deliveryState:()=>null,acceptDelivery:async()=>'waiting_executor'};
  registry.register(id,adapter);
 }
 const controller=new BranchController(store,registry.factory,1,{validate:(a,r)=>registry.validateActions(a,r),prepare:(a,r)=>registry.prepareActions(a,r),
  select:(a,r,p)=>registry.selectActions(a,r,p),freeze:(a,ids)=>registry.freezeActions(a,ids),descriptions:()=>registry.nativeOptionDescriptions(),policy:()=>registry.executionPolicy()});
 const model=await fakeResponses(respond);
 const router=await Router.create(controller,{...readConfig(root),baseUrl:model.baseUrl,apiKey:'synthetic',workerModel:'synthetic-router',mainModel:'synthetic-router'},{} as any,()=>{});
 return {store,controller,router,started,model,
  async run(work:WorkOrder,expected='completed'){
   store.db.prepare('INSERT INTO route_origins VALUES(?,?)').run('schema-compat',JSON.stringify(origin));
   router.submit('schema-compat',work);
   const deadline=Date.now()+10000;
   while(['pending','running'].includes(router.get('schema-compat')!.status)){
    if(Date.now()>deadline)throw Error('schema compatibility route timed out');
    await new Promise(resolve=>setTimeout(resolve,5));
   }
   await controller.idle();router.refreshAdmissions();
   assert.equal(router.get('schema-compat')!.status,expected,router.get('schema-compat')!.error||'');
  },
  async close(){await router.close();await controller.close();await model.close();rmSync(root,{recursive:true,force:true});}};
}

test('caller optional nulls are normalized before broker freezes the selected native permissions',async()=>{
 const options={sandbox:'read-only',approvalPolicy:'never'};
 const f=await fixture(()=>submit({target_id:'branch'}));
 try{
  const work=parseTaskInput({op:'submit',message:origin.confirmation,executor:codex,native_options:options,title:null,cwd:null}).work!;
  await f.run(work);assert.equal(f.started.length,1);assert.equal(f.store.count(),1);
  const job=f.store.get(f.started[0])!;
  assert.deepEqual(getBoundNativeExecutorOptions(f.store,job,codex),options);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM branch_admission_ops').get()!.n,1);
 }finally{await f.close();}
});

const rejected=[
 {name:'a task-supplied Codex host capability',executor:codex,options:{sandbox:'danger-full-access',allowTaskPermissionOverrides:true},error:/invalid_codex_native_options/},
 {name:'a task-supplied Claude host capability',executor:claude,options:{permissionMode:'bypassPermissions',allowDangerouslySkipPermissions:true},error:/claude_task_native_options/},
 {name:'an unknown native permission field',executor:codex,options:{sandbox:'read-only',unknownPermission:true},error:/invalid_codex_native_options/},
 {name:'string booleans inside a native granular policy',executor:codex,options:{approvalPolicy:{granular:{sandbox_approval:'false',rules:false,mcp_elicitations:false}}},error:/invalid_codex_native_options/},
 {name:'an array supplied for the native Claude mode',executor:claude,options:{permissionMode:['plan']},error:/claude_task_native_options/},
 {name:'a Codex permission change without the trusted host capability',executor:codex,options:{sandbox:'danger-full-access'},error:/codex_task_permission_capability_required/},
 {name:'Claude bypass without the trusted host capability',executor:claude,options:{permissionMode:'bypassPermissions'},error:/claude_bypass_capability_required/},
];
for(const candidate of rejected)test('Pi schema coercion still rejects '+candidate.name,async()=>{
 let rejection='';
 const f=await fixture((payload,index)=>{
  if(index===0)return submit({target_id:'branch'});
  rejection=JSON.stringify(payload.input);return submit({target_id:'blocked',reason:'The upper permission request was rejected.'});
 });
 try{
  await f.run(action(candidate.executor,candidate.options),'failed');assert.match(rejection,/ROUTE_REJECTED/);assert.match(rejection,candidate.error);
  assert.equal(f.started.length,0);assert.equal(f.store.count(),0);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM branch_admission_ops').get()!.n,0);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM task_executors').get()!.n,0);
 }finally{await f.close();}
});
