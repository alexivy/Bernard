import {mockMainPublication} from './mock-main-publication.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TaskStore,type Action} from '../src/store.ts';
import {WorkDispatcher} from '../runtime/work-dispatch.ts';
import {BranchController} from '../runtime/admission.ts';
import {ExecutorRegistry,type BranchExecutor} from '../runtime/executors.ts';
import {MainIngress} from '../runtime/main-ingress.ts';
import {TeamRuntime} from '../runtime/team-runtime.ts';
import {validateNativeExecutorOptions,getBoundNativeExecutorOptions,readNativeAdmissionOptions} from '../runtime/native-execution-options.mjs';
import type {WorkOrder} from '../runtime/work-orders.ts';
import type {Origin} from '../runtime/broker-client.ts';
const ids=['pi-subagents-sdk','codex-cli','claude-code'];
const origin:Origin={role:'front',channel:'web:synthetic',project:'synthetic',confirmation:'Perform the synthetic authorized work.'};
const work=(title:string,executor=ids[0]):WorkOrder=>({title,instruction:'Perform the synthetic authorized work.',executor});
const start=(title:string,executor=ids[0]):Action=>({op:'start',...work(title,executor)});
async function wait(check:()=>boolean){const end=Date.now()+8000;while(!check()){if(Date.now()>end)throw Error('dispatcher executor test timed out');await new Promise(r=>setTimeout(r,5));}}
function execution(store:TaskStore,policy:{default_executor:string;allowed_branch_executors:string[]},started:{id:string;executor:string}[],descriptions:Record<string,string>={},metadata:Record<string,Partial<BranchExecutor>>={}){
 const registry=new ExecutorRegistry(store,policy);
 for(const executor of ids)registry.register(executor,{taskNativeOptionsDescription:descriptions[executor],...(executor===ids[0]?{}:{validateNativeOptions:(o:unknown)=>validateNativeExecutorOptions(executor,o),validateTaskNativeOptions:(o:unknown)=>{const options=validateNativeExecutorOptions(executor,o);if(Object.keys(options).some(k=>k!=='workflow'))throw Error('synthetic_task_permission_override');return options;}}),
  factory:async job=>{started.push({id:job.id,executor});return {sessionFile:'synthetic://'+executor+'/'+job.id,appliedRevision:0,run:async()=>executor+' result',abort:async()=>{},dispose(){}};},inspectDelivery:()=>undefined,deliveryState:()=>null,acceptDelivery:async()=>'waiting_executor',...metadata[executor]});
 const controller=new BranchController(store,registry.factory,1,{validate:(a,r)=>registry.validateActions(a,r),prepare:(a,r)=>registry.prepareActions(a,r),select:(a,r,p)=>registry.selectActions(a,r,p),freeze:(a,r)=>registry.freezeActions(a,r),descriptions:()=>registry.nativeOptionDescriptions(),policy:()=>registry.executionPolicy()});
 return {registry,controller};
}
async function fixture(descriptions:Record<string,string>={},metadata:Record<string,Partial<BranchExecutor>>={}){
 const root=mkdtempSync(join(tmpdir(),'dispatch-executors-')),filename=join(root,'tasks.sqlite'),store=new TaskStore(filename,root,join(root,'branch'));
 const started:{id:string;executor:string}[]=[],policy={default_executor:ids[0],allowed_branch_executors:[...ids]};
 const {registry,controller}=execution(store,policy,started,descriptions,metadata);
 const dispatcher=new WorkDispatcher(controller);
 const request=(id:string,order:WorkOrder=work(id),customOrigin=origin)=>dispatcher.submit({id,work:order,origin:customOrigin});
 return {root,filename,store,started,policy,registry,controller,dispatcher,request,async close(){await dispatcher.close();await controller.close();}};
}
test('the upper caller selects mixed Pi/Codex/Claude work and broker admits directly without an LLM router',async()=>{
 const f=await fixture();
 try{
  for(const [index,id]of ids.entries())await f.request('worker-'+index,work('worker '+index,id));
  await wait(()=>f.started.length===3);await f.controller.idle();f.dispatcher.refreshAdmissions();
  assert.deepEqual(f.started.map(s=>s.executor),ids);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM task_executors').get()!.n,3);
 }finally{await f.close();}
});
test('a scheduled upper caller selects Codex and cannot update an earlier task',async()=>{
 const f=await fixture();
 try{
  const previous=f.store.dispatch([start('earlier')])[0];f.store.claim(previous.id,1);f.store.finish(previous.id,1,'preserved',null);
  f.store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(previous.id,JSON.stringify(origin));
  const scheduledOrigin={role:'front',channel:origin.channel,project:origin.project,scheduled:true as const,notification_policy:'final_only'};
  await assert.rejects(()=>f.request('schedule-bad',{...work('bad',ids[0]),task_id:previous.id},scheduledOrigin),/定时任务不能续办已有事项/);
  await f.request('schedule',work('Scheduled Codex worker',ids[1]),scheduledOrigin);
  await wait(()=>f.started.length===1);await f.controller.idle();
  assert.equal(f.store.get(previous.id)!.revision,1);assert.equal(f.store.get(previous.id)!.result,'preserved');assert.equal(f.started[0].executor,ids[1]);
 }finally{await f.close();}
});
test('upper native workflow choices persist and freeze synchronously',async()=>{
 const descriptions={[ids[1]]:'Synthetic native_options supports workflow: plan only.'};
 const f=await fixture(descriptions);
 try{
  await f.request('native-plan',{...work('Synthetic native plan',ids[1]),native_options:{workflow:'plan'}});await wait(()=>f.started.length===1);await f.controller.idle();
  assert.deepEqual(getBoundNativeExecutorOptions(f.store,f.store.get(f.started[0].id)!,ids[1]),{workflow:'plan'});
 }finally{await f.close();}
});
test('the upper caller selects distinct Codex permissions and broker freezes each choice',async()=>{
 const native=await import(new URL('../../../connect/codex/plugins/bernard-codex/lib/native-options.mjs',import.meta.url).href);
 const selections=[{sandbox:'read-only',approvalPolicy:'on-request'},{sandbox:'danger-full-access',approvalPolicy:'never'}];
 const f=await fixture({[ids[1]]:native.taskNativeOptionsDescription},{[ids[1]]:{validateNativeOptions:native.validateNativeOptions,validateTaskNativeOptions:native.validateTaskNativeOptions,resolveNativeOptions:native.resolveNativeOptions}});
 try{
  mkdirSync(join(f.root,'config'));writeFileSync(join(f.root,'config/native-executors.json'),JSON.stringify({[ids[1]]:{sandbox:'workspace-write',approvalPolicy:'on-request',allowTaskPermissionOverrides:true}}));
  for(const [index,native_options]of selections.entries())await f.request('permission-'+index,{...work('Selected permission '+index,ids[1]),native_options});
  await wait(()=>f.started.length===2);await f.controller.idle();f.dispatcher.refreshAdmissions();
  for(const [index,started]of f.started.entries()){
   assert.deepEqual(getBoundNativeExecutorOptions(f.store,f.store.get(started.id)!,ids[1]),selections[index]);
   assert.deepEqual(readNativeAdmissionOptions(f.store,'route:permission-'+index+':admit:0')?.options,selections[index]);
  }
 }finally{await f.close();}
});
test('broker synchronously rejects invalid upper executor choices and replacing an existing binding',async()=>{
 for(const invalid of ['unregistered','disabled','existing']){
  let task='';
  const f=await fixture();
  try{
   if(invalid==='disabled')f.policy.allowed_branch_executors=[ids[0],ids[1]];
   if(invalid==='existing'){const job=f.store.dispatch([start('existing')])[0];task=job.id;f.store.claim(task,1);f.store.finish(task,1,'preserved',null);f.store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(task,JSON.stringify(origin));f.store.db.prepare('INSERT OR IGNORE INTO task_executors VALUES(?,?)').run(task,ids[0]);}
   await assert.rejects(()=>f.request('invalid',{...work('invalid',invalid==='existing'?ids[1]:invalid==='disabled'?ids[2]:'unknown-worker'),...(task?{task_id:task}:{})}));
   assert.equal(f.started.length,0);assert.equal(f.dispatcher.get('invalid'),undefined);
   await f.request('corrected',{...work('corrected',invalid==='existing'?ids[0]:ids[1]),...(task?{task_id:task}:{})});
   await wait(()=>f.started.length===1);await f.controller.idle();
   assert.equal(f.store.count(),1);assert.equal(f.started[0].executor,invalid==='existing'?ids[0]:ids[1]);
   assert.equal(f.store.db.prepare('SELECT count(*) n FROM task_executors').get()!.n,1);
  }finally{await f.close();}
 }
});
test('approved main work freezes queued execution choices before restart and a changed default',async()=>{
 const f=await fixture(),team=new TeamRuntime(f.store,f.controller,f.registry);let closed=false,binding:any;
 const orders=[work('frozen Pi'),{...work('frozen Codex',ids[1]),native_options:{workflow:'plan'}}];
 const main:MainIngress=new MainIngress({db:f.store.db,root:f.root,token:'synthetic-main-token-123456789',project:origin.project,routes:[{channel:origin.channel,origin:origin.channel}],prepare:(_r,_p,b)=>{binding=b.execution;},validatePrompt:()=>({ok:true,session_id:'synthetic-main',turn_id:'synthetic-turn'}),deliver:async()=>{throw Error('no external delivery');},
  runner:{async state(){return {};},async control(){return {};},async close(){},async run(){main.beginExecution(binding);main.stageActions(binding,{team_messages:orders.map(order=>({background:'Current synthetic user authorization.',message:order.instruction,work:order}))});return mockMainPublication(main,binding,null);}}});
 try{
  mkdirSync(join(f.root,'config'));writeFileSync(join(f.root,'config/native-executors.json'),JSON.stringify({[ids[1]]:{native_parameter:'before'}}));
  const busy=f.store.dispatch([start('occupied capacity')])[0];f.store.claim(busy.id,1);
  f.store.db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created) VALUES('synthetic-user',?,'user',?,'pending',?)").run(origin.channel,JSON.stringify({type:'prompt',message:'Perform two independent synthetic goals.'}),Date.now());
  main.kick();await wait(()=>Number(main.status('synthetic-user')?.approved)>0);await (team as any).routePending();
  assert.equal(f.started.length,0);
  const operations=f.store.db.prepare('SELECT id,action FROM branch_admission_ops ORDER BY created,rowid').all();
  assert.deepEqual(new Set(operations.map(row=>JSON.parse(String(row.action)).executor)),new Set([ids[0],ids[1]]));
  const codex=operations.find(row=>JSON.parse(String(row.action)).executor===ids[1])!;
  assert.deepEqual(readNativeAdmissionOptions(f.store,String(codex.id))!.options,{native_parameter:'before',workflow:'plan'});
  await team.close();await main.close();await f.close();closed=true;
  writeFileSync(join(f.root,'config/native-executors.json'),JSON.stringify({[ids[1]]:{native_parameter:'after'}}));
  const restored=new TaskStore(f.filename,f.root,join(f.root,'branch')),started:{id:string;executor:string}[]=[],{controller}=execution(restored,{default_executor:ids[2],allowed_branch_executors:[...ids]},started);
  try{controller.kick();await controller.idle();assert.deepEqual(new Set(started.map(s=>s.executor)),new Set([ids[0],ids[1]]));const job=restored.get(started.find(s=>s.executor===ids[1])!.id)!;assert.deepEqual(getBoundNativeExecutorOptions(restored,job,ids[1]),{native_parameter:'before',workflow:'plan'});}finally{await controller.close();}
 }finally{if(!closed){await team.close();await main.close();await f.close();}}
});
