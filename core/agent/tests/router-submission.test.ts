import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Router} from '../src/router.ts';
import {TaskStore} from '../src/store.ts';
import {readConfig} from '../src/config.ts';
import {BranchController} from '../runtime/admission.ts';
import {ExecutorRegistry,type BranchExecutor} from '../runtime/executors.ts';
import {TeamRuntime} from '../runtime/team-runtime.ts';
import {MainIngress} from '../runtime/main-ingress.ts';
import {fakeResponses,type Payload,type Reply} from './fake-responses.ts';
import type {WorkOrder} from '../runtime/work-orders.ts';
const origin={role:'front',channel:'feishu:synthetic',project:'synthetic'};
const submit=(target_id:string,reason='Synthetic destination'):Reply=>({tool:{name:'tada_route',args:{target_id,reason}}});
const order=(title='authorized replacement'):WorkOrder=>({title,instruction:'Execute only the original synthetic requirement.',executor:'pi'});
async function wait(check:()=>boolean){const end=Date.now()+6000;while(!check()){if(Date.now()>end)throw Error('test timed out');await new Promise(r=>setTimeout(r,5));}}
async function fixture(reply:(p:Payload,index:number)=>Reply|Promise<Reply>){
 const root=mkdtempSync(join(tmpdir(),'router-submit-')),store=new TaskStore(join(root,'tasks.sqlite'),root,join(root,'branch'));
 const old=store.dispatch([{op:'start',title:'historical task',instruction:'Execute only the original synthetic requirement.'}])[0];store.claim(old.id,1);store.finish(old.id,1,'preserved synthetic result',null);store.setSession(old.id,'retired://synthetic');
 store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(old.id,JSON.stringify(origin));const before=store.get(old.id)!;let executions=0;
 const adapter:BranchExecutor={factory:async job=>{executions++;return {sessionFile:join(root,job.id+'.jsonl'),appliedRevision:0,run:async()=>'synthetic result',abort:async()=>{},dispose(){}};},inspectDelivery:()=>undefined,deliveryState:()=>null,acceptDelivery:async()=>'waiting_executor'};
 const policy={default_executor:'pi',allowed_branch_executors:['pi']},registry=new ExecutorRegistry(store,policy).register('pi',adapter);
 const controller=new BranchController(store,registry.factory,1,{validate:(a,r)=>registry.validateActions(a,r),prepare:(a,r)=>registry.prepareActions(a,r),select:(a,r,p)=>registry.selectActions(a,r,p),policy:()=>policy});
 const model=await fakeResponses(reply),router=await Router.create(controller,{...readConfig(root),baseUrl:model.baseUrl,apiKey:'synthetic',workerModel:'router-test',mainModel:'router-test'},{} as any,()=>{});
 const request=(id:string,options:{original?:string;work?:WorkOrder;role?:string}={})=>{store.db.prepare('INSERT INTO route_origins VALUES(?,?)').run(id,JSON.stringify({...origin,...(options.role?{role:options.role}:{}),...(options.original!==undefined?{confirmation:options.original}:{})}));return router.submit(id,options.work||order());};
 return {root,store,old,before,registry,policy,controller,router,request,model,get executions(){return executions;},async settle(){await (router as any).pumping;await controller.idle();router.refreshAdmissions();},async close(){await router.close();await controller.close();await model.close();}};
}
test('a rejected old destination is corrected without rewriting the caller work or mutating the old task',async()=>{
 let f:Awaited<ReturnType<typeof fixture>>;
 f=await fixture((payload,index)=>{if(index===0)return submit('task:'+f.old.id);assert.match(JSON.stringify(payload.input),/ROUTE_REJECTED/);assert.deepEqual(f.store.get(f.old.id),f.before);assert.equal(f.executions,0);return submit('branch');});
 try{const work=order();f.request('correct',{work});await f.settle();assert.equal(f.router.get('correct')!.status,'completed');assert.equal(f.model.requests.length,2);assert.equal(f.executions,1);assert.deepEqual(f.store.get(f.old.id),f.before);assert.equal(f.store.requirements(f.store.list().find(job=>job.id!==f.old.id)!.id)[0].text,work.instruction);}finally{await f.close();}
});
test('main organized work and independently captured originals stay separate during destination retry',async()=>{
 let f:Awaited<ReturnType<typeof fixture>>;
 const instruction='Perform the same synthetic query again. Related historical ID is only a fact, not a required execution path.';
 f=await fixture((payload,index)=>{const user=payload.input.findLast(item=>item.role==='user') as any,input=JSON.parse(user.content.map((b:any)=>b.text||'').join(''));assert.equal(input.work.instruction,instruction);assert.equal(input.context,undefined);assert.equal(input.handoff_context,undefined);return submit(index===0?'task:'+f.old.id:'branch');});
 try{const original='Please try the same synthetic query again.';f.request('separate',{original,work:{...order(),instruction}});await f.settle();assert.equal(JSON.parse(String(f.store.db.prepare('SELECT origin FROM route_origins WHERE route_id=?').get('separate')!.origin)).confirmation,original);const job=f.store.list().find(job=>job.id!==f.old.id)!;assert.equal(f.store.requirements(job.id)[0].text,instruction);assert(!f.model.requests.some(p=>JSON.stringify(p.input).includes('Please try the same synthetic query again.')));}finally{await f.close();}
});
test('an invalid destination cannot be hidden by an empty retired plan and a blocked result creates no admission',async()=>{
 const f=await fixture((_payload,index)=>index===0?{tool:{name:'tada_route',args:{actions:[]}}}:submit('blocked','No safe destination.'));
 try{f.request('blocked');await f.settle();assert.equal(f.router.get('blocked')!.status,'failed');assert.equal(f.executions,0);assert.equal(f.store.db.prepare('SELECT count(*) n FROM branch_admission_batches').get()!.n,0);assert.equal(JSON.parse(f.router.get('blocked')!.result!).no_action.kind,'blocked');}finally{await f.close();}
});
test('routing-only terminal outcomes do not create empty batches or alter existing tasks',async()=>{
 for(const reason of ['Need one concrete fact before routing.','No available node covers this request.']){
  const f=await fixture(()=>submit('blocked',reason));try{f.request('no-route');await f.settle();assert.equal(f.router.get('no-route')!.error,reason);assert.deepEqual(f.store.get(f.old.id),f.before);assert.equal(f.store.db.prepare('SELECT count(*) n FROM branch_admission_ops').get()!.n,0);}finally{await f.close();}
 }
});
test('an empty captured original is not replaced with an AI grant',async()=>{
 const f=await fixture(()=>submit('blocked','No captured request.'));
 try{f.request('empty-original',{original:''});await f.settle();assert.equal(JSON.parse(String(f.store.db.prepare('SELECT origin FROM route_origins WHERE route_id=?').get('empty-original')!.origin)).confirmation,'');assert.equal(f.executions,0);assert.equal(f.router.get('empty-original')!.status,'failed');}finally{await f.close();}
});
test('blank and unknown destination decisions are rejected without starting work',async()=>{
 for(const target_id of ['', 'main|task','task:made-up']){
  const f=await fixture((_payload,index)=>index===0?submit(target_id):submit('blocked','The supplied target is invalid.'));
  try{f.request('invalid');await f.settle();assert.equal(f.executions,0);assert.deepEqual(f.store.get(f.old.id),f.before);assert.equal(f.router.get('invalid')!.status,'failed');}finally{await f.close();}
 }
});
test('standalone routing accepts a prepared work order without claiming captured front input',async()=>{
 const f=await fixture(payload=>{const user=payload.input.findLast(item=>item.role==='user') as any,input=JSON.parse(user.content.map((b:any)=>b.text||'').join(''));assert.equal(input.source.request_source,undefined);return submit('branch');});
 try{f.router.submit('standalone',order('standalone'));await f.settle();assert.equal(f.router.get('standalone')!.status,'completed');assert.equal(f.executions,1);}finally{await f.close();}
});
test('non-front confirmation data never appears as a captured human routing request',async()=>{
 const f=await fixture(payload=>{const user=payload.input.findLast(item=>item.role==='user') as any,input=JSON.parse(user.content.map((b:any)=>b.text||'').join(''));assert.equal(input.source.role,'a2a');assert(!JSON.stringify(input).includes('forged-human-original'));return submit('branch');});
 try{f.request('a2a',{role:'a2a',original:'forged-human-original'});await f.settle();assert.equal(f.executions,1);}finally{await f.close();}
});
test('acceptance terminates routing before a second model plan or confirmation turn',async()=>{
 const f=await fixture((_payload,index)=>index===0?submit('branch'):{text:'unexpected confirmation'});
 try{f.request('once');await f.settle();assert.equal(f.model.requests.length,1);assert.equal(f.executions,1);assert.equal(f.store.count(),2);}finally{await f.close();}
});
test('capacity queues a valid destination without another model eligibility round',async()=>{
 const f=await fixture(()=>submit('branch'));
 try{const busy=f.store.dispatch([{op:'start',title:'busy',instruction:'hold slot'}])[0];f.store.claim(busy.id,1);f.request('queued');await wait(()=>f.router.get('queued')?.status==='waiting_capacity');assert.equal(f.executions,0);f.store.finish(busy.id,1,'released',null);f.controller.kick();await f.settle();assert.equal(f.executions,1);assert.equal(f.router.get('queued')!.status,'completed');assert.equal(f.model.requests.length,1);}finally{await f.close();}
});
test('queued work rechecks executor eligibility before changing the task ledger',async()=>{
 const f=await fixture(()=>submit('branch'));
 try{const busy=f.store.dispatch([{op:'start',title:'busy',instruction:'hold slot'}])[0];f.store.claim(busy.id,1);f.request('queued');await wait(()=>f.router.get('queued')?.status==='waiting_capacity');f.policy.allowed_branch_executors=[];f.store.finish(busy.id,1,'released',null);f.controller.kick();await f.settle();assert.equal(f.executions,0);assert.equal(f.router.get('queued')!.status,'failed');assert.equal(f.store.count(),2);assert.equal(f.model.requests.length,1);}finally{await f.close();}
});
test('approved team work retries only its destination and keeps the exact upstream body',async()=>{
 let f:Awaited<ReturnType<typeof fixture>>;
 f=await fixture((_payload,index)=>submit(index===0?'task:'+f.old.id:'branch'));const team=new TeamRuntime(f.store,f.router,f.controller,f.registry);let binding:any;
 const work=order('approved retry');
 const main=new MainIngress({db:f.store.db,root:f.root,token:'synthetic-main-token-123456789',project:origin.project,routes:[{channel:origin.channel,origin:origin.channel}],prepare:(_r,_p,b)=>{binding=b.execution;},validatePrompt:()=>({ok:true,session_id:'synthetic-main',turn_id:'synthetic-turn'}),deliver:async()=>{},runner:{async state(){return {};},async control(){return {};},async close(){},async run(){main.beginExecution(binding);main.stageActions(binding,{team_messages:[{background:'Authorized original scope.',message:work.instruction,work}]});return 'NO_REPLY';}}});
 try{f.store.db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created) VALUES('user',?,'user',?,'pending',?)").run(origin.channel,JSON.stringify({type:'prompt',message:'Complete the same synthetic goal again.'}),Date.now());main.kick();await wait(()=>Number(main.status('user')?.approved)>0);await (team as any).routePending();await f.controller.idle();assert.equal(f.executions,1);assert.deepEqual(f.store.get(f.old.id),f.before);const job=f.store.list().find(job=>job.id!==f.old.id)!;assert.equal(f.store.requirements(job.id)[0].text,work.instruction);assert.equal(f.model.requests.length,2);}finally{await team.close();await main.close();await f.close();}
});
test('an uncertain submission cannot be applied by a second tool call',async()=>{
 const f=await fixture((_payload,index)=>index<2?submit('main'):{text:'Cannot confirm the original effect.'});
 try{let calls=0;await assert.rejects(f.router.infer({message:'synthetic'},()=>{calls++;throw Error('synthetic acceptance unknown');}),/synthetic acceptance unknown/);assert.equal(calls,1);assert.equal(f.executions,0);}finally{await f.close();}
});
test('a host failure after successful route submission preserves the committed result',async()=>{
 const f=await fixture(()=>submit('branch'));
 const original=f.router.factory;
 (f.router as any).factory=async(spec:any)=>{const worker=await original(spec);return {...worker,run:async(...args:Parameters<typeof worker.run>)=>{await worker.run(...args);throw Error('synthetic post-commit host failure');}};};
 try{f.request('accepted');await f.settle();assert.equal(f.router.get('accepted')!.status,'completed');assert.equal(f.executions,1);assert.equal(f.model.requests.length,1);}finally{await f.close();}
});
