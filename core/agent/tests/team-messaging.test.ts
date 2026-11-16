import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SessionManager} from '@earendil-works/pi-coding-agent';
import {TaskStore} from '../src/store.ts';
import {TeamMessages,eventKey} from '../runtime/team-messages.ts';
import {deliveryText,inspectDelivery,inspectLegacyMain} from '../runtime/team-receiver.ts';
import {SubagentExecutor} from '../runtime/subagent-worker.ts';
import {TeamRuntime} from '../runtime/team-runtime.ts';
import {BranchController,admitActions} from '../runtime/admission.ts';
import {ExecutionContexts} from '../runtime/execution-context.ts';
import {MainIngress} from '../runtime/main-ingress.ts';
import {ROUTER_TEAM_PROMPT} from '../src/router.ts';
import {createAdmissionSchema} from '../runtime/admission-store.ts';
const origin={role:'front',project:'synthetic',channel:'feishu:synthetic'};
function fixture(){const root=mkdtempSync(join(tmpdir(),'team-')),store=new TaskStore(join(root,'state.sqlite'),root,join(root,'branch'));const team=new TeamMessages(store.db);return {root,store,team};}
const input=(key='one')=>({producer_key:key,sender_kind:'main' as const,origin,kind:'message',background:'existing authorization',message:'verified fact'});
const target=(id='main')=>({target_kind:(id==='main'?'main':'task') as 'main'|'task',target_id:id,background:'existing authorization',message:'verified fact'});
const pause=(f:ReturnType<typeof fixture>,id:string,reason:string,waiting?:string)=>f.store.db.prepare("UPDATE tasks SET status='paused',pause_reason=?,waiting_message_id=? WHERE id=?").run(reason,waiting||null,id);
function delivery(f:ReturnType<typeof fixture>,task:string,related?:string){const id=f.team.accept({...input('message-'+Math.random()),in_reply_to:related}),plan=f.team.acceptPlan(id,{deliveries:[{...target(task),target_revision:1}],task_actions:[]},'router',{});return f.store.db.prepare('SELECT * FROM team_deliveries WHERE plan_id=?').get(plan)!;}
function waitingQuestion(f:ReturnType<typeof fixture>,task:string){
 const id=f.team.accept({...input('question-'+task),sender_kind:'branch',source_task_id:task,source_revision:1,kind:'question'});
 f.team.acceptPlan(id,{deliveries:[],task_actions:[],no_delivery_reason:'question already reviewed'},'router',{});return id;
}

test('destination-only routing preserves message data while program delivery validation checks real targets',async()=>{
 const f=fixture(),runtime=new TeamRuntime(f.store,{} as any,{} as any,{} as any);
 try{
  const job=f.store.dispatch([{op:'start',title:'synthetic example target',instruction:'original'}])[0];f.store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job.id,JSON.stringify(origin));
  const msg=f.team.get(f.team.accept(input('prompt-examples')))!;assert.match(ROUTER_TEAM_PROMPT,/target_id/);
  for(const d of [target(),{...target(job.id),target_revision:1}]){const validated=(runtime as any).validate(msg,{deliveries:[d],task_actions:[]});assert.equal(validated.deliveries.length,1);assert.equal(validated.deliveries[0].message,msg.message);assert.equal(validated.actions.length,0);}
  assert.throws(()=>(runtime as any).validate(msg,{deliveries:[{...target(),message:'rewritten'}],task_actions:[]}),/payload_must_be_unchanged/);
 }finally{await runtime.close();f.store.close();}
});

test('main deliveries reject dependency and reply fields even when matching task actions exist',async()=>{
 const f=fixture();const runtime=new TeamRuntime(f.store,{} as any,{} as any,{} as any);
 try{
  const job=f.store.dispatch([{op:'start',title:'existing',instruction:'original'}])[0];
  f.store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job.id,JSON.stringify(origin));
  const msg=f.team.get(f.team.accept(input('main-protocol')))!,plan={deliveries:[target()],task_actions:[]};
  assert.equal((runtime as any).validate(msg,plan).deliveries[0].target_kind,'main');
  const action={op:'update',task_id:job.id,instruction:'continue original work'},based_on={[job.id]:1};
  for(const task_actions of [[],[action]])for(const fields of [{depends_on_action:0},{depends_on_action:null},{reply_to_message_id:'question'}]){
   assert.throws(()=>(runtime as any).validate(msg,{...plan,task_actions,based_on,deliveries:[{...target(),...fields}]}),/team_invalid_plan|team_invalid_delivery|team_invalid_main_target/);
  }
  assert.throws(()=>(runtime as any).validate(msg,{...plan,deliveries:[{...target(),reply_to_message_id:null}]}),/team_invalid_reply/);
 }finally{await runtime.close();f.store.close();}
});

test('routing cannot submit task mutations or manufacture dependencies and completed nodes need explicit upper work',async()=>{
 const f=fixture();const runtime=new TeamRuntime(f.store,{} as any,{} as any,{} as any);
 try{
  const [job,other]=f.store.dispatch([{op:'start',title:'target',instruction:'original'},{op:'start',title:'other',instruction:'original'}]);
  for(const task of [job,other])f.store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(task.id,JSON.stringify(origin));
  f.store.claim(job.id,1);f.store.finish(job.id,1,'existing completed result',null);
  const msg=f.team.get(f.team.accept(input('task-protocol')))!,delivery={...target(job.id),target_revision:1};
  const action={op:'update',task_id:job.id,instruction:'continue original work'},based_on={[job.id]:1,[other.id]:1};
  const validate=(depends_on_action:any,task_actions:any[]=[action])=>(runtime as any).validate(msg,{deliveries:[{...delivery,depends_on_action}],task_actions,based_on});
  for(const op of ['resume','update','pause','cancel'])for(const index of [0,1,-1,0.5,'0',null])assert.throws(()=>validate(index,[{...action,op}]),/team_invalid_plan/);
  assert.throws(()=>validate(0,[]),/team_invalid_plan/);
  assert.throws(()=>validate(0,[{...action,task_id:other.id}]),/team_invalid_plan/);
  assert.throws(()=>(runtime as any).validate(msg,{deliveries:[delivery],task_actions:[]}),/team_target_requires_action/);
  assert.equal(f.store.get(job.id)!.status,'completed');assert.equal(f.store.get(job.id)!.revision,1);
 }finally{await runtime.close();f.store.close();}
});

test('stable identity rejects conflicting retries, branch counters allocate once and never wrap',()=>{
 const f=fixture();try{
  const job=f.store.dispatch([{op:'start',title:'synthetic',instruction:'original'}])[0];
  const item={...input(),sender_kind:'branch' as const,source_task_id:job.id,source_revision:1,source_event_key:eventKey('report',1)};
  const one=f.team.accept(item);for(let i=0;i<3;i++)assert.equal(f.team.accept(item),one);
  assert.equal(one,job.id.slice(-12)+'-000001');assert.throws(()=>f.team.accept({...item,message:'changed'}),/conflict/);
  assert.equal(f.store.db.prepare('SELECT seq FROM branch_message_counters').get()!.seq,1);
  const next=f.team.accept({...item,producer_key:'second',source_event_key:eventKey('report',2)});assert.notEqual(next,one);
  f.store.db.prepare('UPDATE branch_message_counters SET seq=999999').run();assert.throws(()=>f.team.accept({...item,producer_key:'third',source_event_key:'third'}),/exhausted/);
  assert.equal(f.team.accept(item),one);
 }finally{f.store.close();}
});

test('plans are immutable; two targets own independent delivery identities and ACKs',()=>{
 const f=fixture();try{
  const id=f.team.accept(input()),p=f.team.acceptPlan(id,{deliveries:[target('a'),target('b')],task_actions:[]},'router',{});
  assert.equal(f.team.acceptPlan(id,{deliveries:[],task_actions:[],no_delivery_reason:'changed'},'router',{}),p);
  const [a,b]=f.store.db.prepare('SELECT * FROM team_deliveries ORDER BY delivery_id').all();
  const receipt={executor:'pi-subagents-sdk',session_id:'native',session_file:'/synthetic/native.jsonl',entry_id:'entry'};
  f.team.ack(Number(a.delivery_id),receipt);f.team.ack(Number(a.delivery_id),receipt);
  assert.equal(f.store.db.prepare('SELECT status FROM team_deliveries WHERE delivery_id=?').get(b.delivery_id)!.status,'pending');
  assert.throws(()=>f.team.ack(Number(a.delivery_id),{...receipt,entry_id:'other'}),/conflict/);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM team_route_plans').get()!.n,1);
 }finally{f.store.close();}
});

test('durable native receipt survives ACK loss; quoted markers and assistant text do not prove receipt',()=>{
 const f=fixture();try{
  const id=f.team.accept(input()),p=f.team.acceptPlan(id,{deliveries:[target('task')],task_actions:[]},'router',{}),d=f.store.db.prepare('SELECT * FROM team_deliveries').get()!;
  const manager=SessionManager.create(f.root,f.root);manager.appendMessage({role:'user',content:'initial',timestamp:1});
  const file=manager.getSessionFile()!;
  // SessionManager buffers the first user until an assistant has been persisted.
  manager.appendMessage({role:'assistant',content:[{type:'text',text:deliveryText(d)}],api:'openai-completions',provider:'synthetic',model:'synthetic',usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:2});
  manager.appendMessage({role:'user',content:JSON.stringify({quoted:deliveryText(d)}),timestamp:3});
  const bound={...d,target_session:file};assert.equal(inspectDelivery(bound),undefined);
  manager.appendMessage({role:'user',content:deliveryText(d),timestamp:4});
  const receipt=inspectDelivery(bound)!;assert(receipt.entry_id);for(let i=0;i<3;i++)f.team.ack(Number(d.delivery_id),receipt);
  assert.equal(readFileSync(file,'utf8').split('\n').filter(l=>l&&JSON.parse(l).message?.role==='user'&&JSON.parse(l).message.content===deliveryText(d)).length,1);
  writeFileSync(file,readFileSync(file,'utf8')+'{"broken"');assert.throws(()=>inspectDelivery(bound));
 }finally{f.store.close();}
});

test('Pi in-flight guard covers the steer-await gap and retries only ACK after persistence',async()=>{
 const f=fixture();try{
  const job=f.store.dispatch([{op:'start',title:'live',instruction:'original'}])[0];f.store.claim(job.id,1);
  const manager=SessionManager.create(f.root,f.root);manager.appendMessage({role:'user',content:'initial',timestamp:1});
  manager.appendMessage({role:'assistant',content:[],api:'openai-completions',provider:'synthetic',model:'synthetic',usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:2});
  const d:any={...delivery(f,job.id),target_session:manager.getSessionFile()};f.store.setSession(job.id,d.target_session!);
  f.store.db.prepare('UPDATE team_deliveries SET target_session=? WHERE delivery_id=?').run(d.target_session,d.delivery_id);
  const executor=new SubagentExecutor(f.store,{cwd:f.root,stateRoot:f.root} as any,{} as any,{} as any);let calls=0,release!:()=>void;
  (executor as any).live.set(job.id,{runId:'run-1',file:d.target_session,stopped:false,process:{request:async()=>{calls++;await new Promise<void>(r=>release=r);}}});
  const first=executor.acceptDelivery(d,()=>{},()=>true);await wait(()=>calls===1);
  assert.equal(await executor.acceptDelivery(d,()=>{},()=>true),'inflight');assert.equal(calls,1);release();await first;
  manager.appendMessage({role:'user',content:deliveryText(d),timestamp:3});
  for(let i=0;i<3;i++)assert.equal(await executor.acceptDelivery(d,()=>{},()=>true),'delivered');assert.equal(calls,1);
 }finally{f.store.close();}
});

test('only a correlated reply can release waiting_reply; manual/interrupted pauses remain paused',async()=>{
 const f=fixture();try{
  const job=f.store.dispatch([{op:'start',title:'paused',instruction:'original'}])[0],question=waitingQuestion(f,job.id);pause(f,job.id,'waiting_reply',question);
  const executor=new SubagentExecutor(f.store,{cwd:f.root,stateRoot:f.root} as any,{} as any,{} as any),unrelated=delivery(f,job.id),reply=delivery(f,job.id,question);
  assert.equal(await executor.acceptDelivery(unrelated,()=>{},()=>true),'waiting_reply_relation');
  assert.equal(await executor.acceptDelivery(reply,()=>{},()=>false),'waiting_capacity');assert.equal(f.store.get(job.id)!.status,'paused');
  assert.equal(await executor.acceptDelivery(reply,()=>{},()=>true),'waiting_executor');assert.equal(f.store.get(job.id)!.revision,1);assert.equal(f.store.get(job.id)!.status,'queued');
  for(const reason of ['manual','interrupted','unknown']){pause(f,job.id,reason,question);await executor.acceptDelivery(reply,()=>{},()=>true);assert.equal(f.store.get(job.id)!.status,'paused');}
 }finally{f.store.close();}
});



const wait=async(fn:()=>boolean)=>{const end=Date.now()+3000;while(!fn()){if(Date.now()>end)throw Error('deadline');await new Promise(r=>setTimeout(r,5));}};

test('normal user approval can answer a waiting question through a persisted Router binding',async()=>{
 const f=fixture();let main:MainIngress|undefined;try{
  const job=f.store.dispatch([{op:'start',title:'choose mode',instruction:'choose A or B'}])[0];
  const manager=SessionManager.create(f.root,f.root);
  manager.appendMessage({role:'user',content:'original task',timestamp:1});
  manager.appendMessage({role:'assistant',content:[],api:'openai-completions',provider:'synthetic',model:'synthetic',usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:2});
  const session=manager.getSessionFile()!;f.store.setSession(job.id,session);
  f.store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job.id,JSON.stringify(origin));
  const q=f.team.accept({...input('question'),sender_kind:'branch',source_task_id:job.id,source_revision:1,kind:'question',message:'A or B?'});
  f.team.acceptPlan(q,{deliveries:[],task_actions:[],no_delivery_reason:'question already reviewed'},'router',{});pause(f,job.id,'waiting_reply',q);
  let binding:any;
  main=new MainIngress({db:f.store.db,root:f.root,token:'synthetic-token',project:origin.project,routes:[{channel:origin.channel,origin:origin.channel}],
   validatePrompt:()=>({ok:true,session_id:'main-session',turn_id:'answer-entry'}),prepare(_r,_p,b){binding=b.execution;},deliver:async()=>{},
   runner:{async state(){return {};},async control(){return {};},async close(){},async run(){
    main!.beginExecution(binding);
    main!.stageActions(binding,{team_messages:[{background:'answer the pending question',message:'Choose A and continue'}]});
    return 'NO_REPLY';
   }}
  });
  f.store.db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created) VALUES(?,?,'user',?,'pending',1)").run('answer-turn',origin.channel,JSON.stringify({type:'prompt',message:'Choose A',reply_mode:'deferred'}));
  main.kick();await wait(()=>Number(f.store.db.prepare("SELECT approved FROM main_turns WHERE id='answer-turn'").get()?.approved)>0);
  const payload=JSON.parse(String(f.store.db.prepare("SELECT payload FROM main_turns WHERE id='answer-turn'").get()!.payload));
  const answer=f.team.get(payload.message_ids[0])!;assert.equal(answer.in_reply_to,null);assert.deepEqual(JSON.parse(String(answer.related_message_ids)),[]);
  const executor=new SubagentExecutor(f.store,{cwd:f.root,stateRoot:f.root} as any,{} as any,{} as any);
  const supplement=delivery(f,job.id);assert.equal(await executor.acceptDelivery(supplement,()=>{},()=>true),'waiting_reply_relation');
  let calls=0,kicks=0;
  const router={snapshot:()=>[f.store.get(job.id)],targets:()=>[{id:'reply:'+q,kind:'task',task_id:job.id,revision:1,reply_to_message_id:q}],infer:async(incoming:any,submit:any)=>{calls++;assert.equal(incoming.source.sender_kind,'main');return submit({target_id:'reply:'+q});}};
  const runtime=new TeamRuntime(f.store,router as any,{kick:()=>{kicks++;},occupiedSlots:0,maxConcurrent:3} as any,executor);
  await (runtime as any).routePending();
  const d=f.store.db.prepare('SELECT * FROM team_deliveries WHERE message_id=?').get(answer.message_id)!;
  assert.equal(d.reply_to_message_id,q);assert.equal(JSON.parse(String(f.store.db.prepare('SELECT decision FROM team_route_plans WHERE plan_id=?').get(d.plan_id)!.decision)).deliveries[0].reply_to_message_id,q);
  assert.equal(await executor.acceptDelivery(d,()=>{kicks++;},()=>false),'waiting_capacity');assert.equal(f.store.get(job.id)!.status,'paused');
  await (runtime as any).deliver(d);assert(kicks>0);
  assert.equal(f.store.get(job.id)!.status,'queued');assert.equal(f.store.get(job.id)!.revision,1);assert.equal(f.store.get(job.id)!.session_file,session);
  assert.notEqual(f.store.db.prepare('SELECT status FROM team_deliveries WHERE delivery_id=?').get(d.delivery_id)!.status,'delivered');
  // Model/context assembly is simulated; the receipt reader uses the real Pi JSONL.
  manager.appendMessage({role:'user',content:deliveryText(d),timestamp:3});
  for(let i=0;i<3;i++)await (runtime as any).deliver(f.store.db.prepare('SELECT * FROM team_deliveries WHERE delivery_id=?').get(d.delivery_id));
  const received=f.store.db.prepare('SELECT * FROM team_deliveries WHERE delivery_id=?').get(d.delivery_id)!;
  assert.equal(received.status,'delivered');assert.equal(JSON.parse(String(received.receipt)).session_file,session);assert.equal(calls,1);
  assert.equal(readFileSync(session,'utf8').split('\n').filter(line=>line&&JSON.parse(line).message?.content===deliveryText(d)).length,1);
  await runtime.close();
 }finally{await main?.close();f.store.close();}
});

test('Router reply bindings reject wrong questions, origins, versions and conflicting task actions',async()=>{
 const f=fixture();try{
  const [job,other]=f.store.dispatch([{op:'start',title:'waiting',instruction:'original'},{op:'start',title:'other',instruction:'original'}]);
  f.store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job.id,JSON.stringify(origin));
  const question=(key:string,task=job.id,revision=1)=>f.team.accept({...input(key),sender_kind:'branch',source_task_id:task,source_revision:revision,kind:'question'});
  const q=question('current'),old=question('old'),foreign=question('other-question',other.id),wrongVersion=question('wrong-version',job.id,2);
  pause(f,job.id,'waiting_reply',q);
  const msg=f.team.get(f.team.accept(input('answer')))!,executor=new SubagentExecutor(f.store,{cwd:f.root,stateRoot:f.root} as any,{} as any,{} as any);
  const runtime=new TeamRuntime(f.store,{} as any,{} as any,executor);
  const plan:any={deliveries:[{...target(job.id),target_revision:1,reply_to_message_id:q}],task_actions:[]};
  assert.equal((runtime as any).validate(msg,plan).deliveries[0].reply_to_message_id,q);
  for(const id of ['missing',old,foreign,wrongVersion])assert.throws(()=>(runtime as any).validate(msg,{...plan,deliveries:[{...plan.deliveries[0],reply_to_message_id:id}]}),/team_reply_not_current/);
  for(const key of ['role','channel','project'])assert.throws(()=>(runtime as any).validate({...msg,origin:JSON.stringify({...origin,[key]:'other'})},plan),/team_delivery_origin_denied|team_reply_origin_denied/);
  assert.throws(()=>(runtime as any).validate(msg,{...plan,deliveries:[{...plan.deliveries[0],target_revision:2}]}),/team_stale_candidate/);
  assert.throws(()=>(runtime as any).validate(msg,{...plan,task_actions:[{op:'resume',task_id:job.id}],based_on:{[job.id]:1}}),/team_invalid_plan/);
  assert.throws(()=>(runtime as any).validate(msg,{...plan,deliveries:[{...target(),reply_to_message_id:q}]}),/team_invalid_plan|team_invalid_delivery|team_invalid_main_target/);
  assert.throws(()=>(runtime as any).validate(msg,{...plan,deliveries:[plan.deliveries[0],{...plan.deliveries[0],reply_to_message_id:old}]}),/team_conflicting_target/);
  const p=f.team.acceptPlan(String(msg.message_id),plan,'router',{}),d=f.store.db.prepare('SELECT * FROM team_deliveries WHERE plan_id=?').get(p)!;
  for(const reason of ['manual','interrupted']){pause(f,job.id,reason,q);await executor.acceptDelivery(d,()=>{},()=>true);assert.equal(f.store.get(job.id)!.status,'paused');}
  // The selected question can change after acceptance; a stale reply must not wake the new one.
  pause(f,job.id,'waiting_reply',old);assert.equal(await executor.acceptDelivery(d,()=>{},()=>true),'obsolete');assert.equal(f.store.get(job.id)!.status,'paused');
  await runtime.close();
 }finally{f.store.close();}
});

test('completion before receipt emits one fault and explicit upper work supersedes the immutable old delivery',async()=>{
 const f=fixture();let controller:BranchController|undefined;
 try{
  const manager=SessionManager.create(f.root,f.root);manager.appendMessage({role:'user',content:'original',timestamp:1});manager.appendMessage({role:'assistant',content:[],api:'openai-completions',provider:'synthetic',model:'synthetic',usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:2});
  let nativeReceives=0;
  controller=new BranchController(f.store,async job=>({sessionFile:manager.getSessionFile()!,appliedRevision:1,run:async events=>{assert.equal(job.revision,2);assert.equal(events[0].revision,2);manager.appendMessage({role:'user',content:events[0].text,timestamp:3});nativeReceives++;return 'finished with the new fact';},abort:async()=>{},dispose(){}}),3);
  const job=f.store.dispatch([{op:'start',title:'finishing',instruction:'original'}])[0];f.store.setSession(job.id,manager.getSessionFile()!);f.store.claim(job.id,1);f.store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job.id,JSON.stringify(origin));
  let calls=0;const router={snapshot:()=>[],targets:()=>[{id:'task:'+job.id,kind:'task',task_id:job.id,revision:1}],infer:async(_input:any,submit:any)=>{calls++;return submit({target_id:'task:'+job.id});}};
  const executor=new SubagentExecutor(f.store,{cwd:f.root,stateRoot:f.root} as any,{} as any,{} as any),runtime=new TeamRuntime(f.store,router as any,{kick(){},occupiedSlots:0,maxConcurrent:3} as any,executor);
  const original=f.team.accept(input('late-fact'));await (runtime as any).routePending();const originalPlan=f.store.db.prepare('SELECT * FROM team_route_plans WHERE message_id=?').get(original)!;
  f.store.finish(job.id,1,'finished before the new fact',null);
  const old=()=>f.store.db.prepare('SELECT * FROM team_deliveries WHERE message_id=?').get(original)!;
  for(let i=0;i<6;i++)await (runtime as any).deliver(old());assert.equal(old().blocked_reason,'requires_task_action');assert.equal(old().attempts,0);
  const faults=()=>f.store.db.prepare("SELECT * FROM team_messages WHERE kind='control_fault'").all();assert.equal(faults().length,1);assert.equal(old().fault_message_id,faults()[0].message_id);assert.match(String(faults()[0].message),/明确交办/);
  runtime.retry(original);await (runtime as any).deliver(old());assert.equal(faults().length,1);await (runtime as any).routePending();assert.equal(calls,1);
  const contexts=new ExecutionContexts(f.store.db),ctx=contexts.create('main-fault-review',origin,'review'),followup=f.team.accept({...input('explicit-continuation'),execution_context_id:ctx.id,in_reply_to:String(faults()[0].message_id)});
  const action={op:'update' as const,task_id:job.id,instruction:'incorporate the newly verified fact in the original work'},receipt='route:message:'+followup;
  await admitActions(controller,receipt,origin,[action],{[job.id]:1},()=>{},()=>{const refs=f.store.db.prepare('SELECT id FROM branch_admission_ops WHERE batch_receipt=?').all(receipt).map(row=>String(row.id));f.team.acceptPlan(followup,{deliveries:[],task_actions:[action]},'upstream',{},refs);});
  await controller.idle();assert.equal(f.store.get(job.id)!.revision,2);assert.equal(f.store.get(job.id)!.status,'completed');assert.equal(nativeReceives,1);
  await (runtime as any).deliver(old());assert.equal(old().status,'obsolete');assert.equal(faults().length,1);assert.equal(calls,1);
  assert.equal(f.store.db.prepare('SELECT decision FROM team_route_plans WHERE plan_id=?').get(originalPlan.plan_id)!.decision,originalPlan.decision);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM team_deliveries WHERE message_id=?').get(followup)!.n,0);await runtime.close();
 }finally{if(controller)await controller.close();else f.store.close();}
});
test('unrouted messages use Router once, trusted control bypasses it and accepted retries preserve the decision',async()=>{
 const f=fixture();try{
  let routed=0;const router={snapshot:()=>[],targets:()=>[{id:'main',kind:'main'}],infer:async(i:any,submit:any)=>{routed++;assert(!('execution_context_id' in i.source));return submit({target_id:'main'});}};
  const main={enqueueTeam:()=>{throw Error('temporary unavailable');},confirmTurn:()=>{}};
  const runtime=new TeamRuntime(f.store,router as any,{kick:()=>{}} as any,{} as any,main as any);
  const id=f.team.accept(input());runtime.kick();await wait(()=>f.team.get(id)?.route_status==='routed');runtime.kick();await wait(()=>Number(f.store.db.prepare('SELECT attempts FROM team_deliveries WHERE message_id=?').get(id)?.attempts)>0);
  for(let i=0;i<3;i++){f.store.db.prepare('UPDATE team_deliveries SET due=0').run();runtime.kick();await new Promise(r=>setTimeout(r,10));}
  assert.equal(routed,1);assert.equal(f.store.db.prepare('SELECT count(*) n FROM team_route_plans').get()!.n,1);
  const fault=f.team.accept({...input('bound'),sender_kind:'broker',dispatch_class:'internal_bound',trusted_target:{target_kind:'main',target_id:'main'}});runtime.kick();await wait(()=>f.team.get(fault)?.route_status==='routed');assert.equal(routed,1);await runtime.close();
 }finally{f.store.close();}
});

test('blocked unrelated supplement releases its lane so a later correlated reply can be received',async()=>{
 const f=fixture();try{
  const job=f.store.dispatch([{op:'start',title:'waiting',instruction:'original'}])[0],question=waitingQuestion(f,job.id);pause(f,job.id,'waiting_reply',question);
  const unrelated=delivery(f,job.id),reply=delivery(f,job.id,question);
  // Reproduce a previously examined, earlier blocked delivery at the head.
  f.store.db.prepare("UPDATE team_deliveries SET status='blocked',blocked_reason='waiting_reply_relation' WHERE delivery_id=?").run(unrelated.delivery_id);
  let received=0;const real=new SubagentExecutor(f.store,{cwd:f.root,stateRoot:f.root} as any,{} as any,{} as any);
  const executor={acceptDelivery:async(d:any)=>{const r=await real.acceptDelivery(d,()=>{},()=>true);if(d.delivery_id===reply.delivery_id){received++;f.team.ack(Number(d.delivery_id),{executor:'synthetic',session_id:'s',session_file:'/synthetic/session',entry_id:'e'});}return r;}};
  const runtime=new TeamRuntime(f.store,{snapshot:()=>[]} as any,{kick:()=>{},occupiedSlots:0,maxConcurrent:3} as any,executor as any);
  runtime.kick();await wait(()=>received===1);assert.equal(f.store.get(job.id)!.status,'queued');assert.equal(f.store.get(job.id)!.revision,1);await runtime.close();
 }finally{f.store.close();}
});

test('explicit upstream work binds its admitted revision and source without a second Router request',async()=>{
 const f=fixture();let controller:BranchController|undefined;
 try{
  const job=f.store.dispatch([{op:'start',title:'existing',instruction:'original'}])[0];pause(f,job.id,'manual');f.store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job.id,JSON.stringify(origin));
  const contexts=new ExecutionContexts(f.store.db),ctx=contexts.create('user-turn',origin,'user'),id=f.team.accept({...input(),execution_context_id:ctx.id});
  let calls=0,version=0;
  controller=new BranchController(f.store,async current=>({sessionFile:'synthetic',appliedRevision:1,run:async events=>{version=current.revision;assert.equal(events[0].revision,2);assert.equal(events[0].text,'continue original work');return 'done';},abort:async()=>{},dispose(){}}),3);
  const runtime=new TeamRuntime(f.store,{snapshot:()=>[],targets:()=>[],infer:async()=>{calls++;throw Error('upstream already chose its downstream');}} as any,controller,{acceptDelivery:async()=>'waiting_executor'});
  const action={op:'resume' as const,task_id:job.id,instruction:'continue original work'},receipt='route:message:'+id;
  await admitActions(controller,receipt,origin,[action],{[job.id]:1},()=>{},()=>{const refs=f.store.db.prepare('SELECT id FROM branch_admission_ops WHERE batch_receipt=?').all(receipt).map(row=>String(row.id));f.team.acceptPlan(id,{deliveries:[],task_actions:[action]},'upstream',{},refs);});
  await controller.idle();runtime.kick();await wait(()=>version===2);
  assert.equal(calls,0);assert(contexts.forTask(job.id,2).some(context=>context.id===ctx.id));assert.equal(f.store.get(job.id)!.revision,2);assert.equal(f.store.db.prepare('SELECT count(*) n FROM team_deliveries WHERE message_id=?').get(id)!.n,0);await runtime.close();
 }finally{if(controller)await controller.close();else f.store.close();}
});



test('rejected tool submissions leave no deliveries and absent submissions cannot become no_delivery',async()=>{
 const f=fixture();try{
  const job=f.store.dispatch([{op:'start',title:'target',instruction:'original'}])[0];pause(f,job.id,'manual');
  let calls=0;const router={snapshot:()=>[],targets:()=>[{id:'task:'+job.id,kind:'task',task_id:job.id,revision:99}],infer:async(_input:any,submit:any)=>{calls++;return submit({target_id:'task:'+job.id});}};
  const runtime=new TeamRuntime(f.store,router as any,{kick:()=>{}} as any,{} as any);
  const id=f.team.accept(input());runtime.kick();await wait(()=>f.team.get(id)?.route_status==='route_failed');assert.equal(calls,1);assert.equal(f.store.db.prepare('SELECT count(*) n FROM team_deliveries WHERE message_id=?').get(id)!.n,0);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM team_route_plans WHERE message_id=? AND status='rejected'").get(id)!.n,1);
  router.infer=async()=>{calls++;throw Error('router_submission_required');};const bad=f.team.accept(input('missing-tool'));runtime.kick();await wait(()=>f.team.get(bad)?.route_status==='route_failed');assert.notEqual(f.team.get(bad)?.route_status,'no_delivery');await runtime.close();
 }finally{f.store.close();}
});



test('external message facts only reference the existing outbox and never invoke Router or another sender',async()=>{
 const f=fixture();try{
  f.store.db.exec('CREATE TABLE main_turns(id TEXT PRIMARY KEY,payload TEXT)');f.store.db.prepare('INSERT INTO main_turns VALUES(?,?)').run('existing-outbox',JSON.stringify({decision:{send:true,message:'verified fact'}}));
  let calls=0;const runtime=new TeamRuntime(f.store,{infer:async()=>{calls++;throw Error('must not route');}} as any,{} as any,{} as any);
  const id=f.team.accept({...input(),dispatch_class:'external',trusted_target:{outbox_id:'existing-outbox'}});runtime.kick();await wait(()=>f.team.get(id)?.route_status==='routed');
  assert.equal(calls,0);assert.equal(f.store.db.prepare('SELECT external_ref FROM team_route_plans WHERE message_id=?').get(id)!.external_ref,'existing-outbox');assert.equal(f.store.db.prepare('SELECT count(*) n FROM main_turns').get()!.n,1);assert.equal(f.store.db.prepare('SELECT count(*) n FROM team_deliveries').get()!.n,0);await runtime.close();
 }finally{f.store.close();}
});

test('legacy main native turn and exact frozen facts can recover receipt without a new delivery envelope',()=>{
 const f=fixture();try{
  const manager=SessionManager.create(f.root,f.root);manager.appendMessage({role:'user',content:'initial',timestamp:1});
  manager.appendMessage({role:'assistant',content:[],api:'openai-completions',provider:'synthetic',model:'synthetic',usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:2});
  const facts={kind:'question',message:'original fact',task_id:'task',attachments:[]};manager.appendMessage({role:'user',content:'[BERNARD_MAIN_EVENT]\nlegacy rules\n'+JSON.stringify(facts),timestamp:3});
  const entry=manager.getBranch().at(-1)!,ctx={session_id:manager.getSessionId(),turn_id:entry.id,prompt_status:'ready'},file=manager.getSessionFile()!;
  assert.equal(inspectLegacyMain(file,ctx,facts)?.entry_id,entry.id);assert.equal(inspectLegacyMain(file,{...ctx,turn_id:'missing'},facts),undefined);assert.equal(inspectLegacyMain(file,ctx,{...facts,message:'other fact'}),undefined);
 }finally{f.store.close();}
});

test('retrying a rejected main route replans only that message and does not rerun completed branches',async()=>{
 const f=fixture();let calls=0,staleTarget='';
 createAdmissionSchema(f.store.db);
 const router={snapshot:()=>[],targets:()=>[{id:'task:'+staleTarget,kind:'task',task_id:staleTarget,revision:99},{id:'main',kind:'main'}],infer:async(_input:any,submit:any)=>{calls++;return submit({target_id:calls===1?'task:'+staleTarget:'main'});}};
 const runtime=new TeamRuntime(f.store,router as any,{kick(){}} as any,{} as any);
 try{
  const jobs=f.store.dispatch([{op:'start',title:'first',instruction:'original'},{op:'start',title:'second',instruction:'original'}]);
  for(const job of jobs){f.store.claim(job.id,1);f.store.finish(job.id,1,'preserved result '+job.id,null);}
  const before=jobs.map(j=>f.store.get(j.id));staleTarget=jobs[0].id;
  const id=f.team.accept(input('retry-main-only'));
  await (runtime as any).routePending();
  assert.equal(f.team.get(id)?.route_status,'route_failed');assert.equal(f.team.get(id)?.error,'team_stale_candidate');
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM team_deliveries WHERE message_id=?').get(id)!.n,0);
  assert.deepEqual(runtime.retry(id),{retried:true});
  await (runtime as any).routePending();
  assert.equal(f.team.get(id)?.route_status,'routed');assert.equal(calls,2);
  const plans=f.store.db.prepare('SELECT status,error FROM team_route_plans WHERE message_id=? ORDER BY attempt_no').all(id);
  assert.deepEqual(plans.map(p=>p.status),['rejected','accepted']);assert.equal(plans[0].error,'team_stale_candidate');
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM branch_admission_ops').get()!.n,0);
  assert.deepEqual(jobs.map(j=>f.store.get(j.id)),before);
  assert.deepEqual(runtime.retry(id),{retried:false});await (runtime as any).routePending();assert.equal(calls,2);
 }finally{await runtime.close();f.store.close();}
});
