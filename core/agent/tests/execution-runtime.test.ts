import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Router} from '../src/router.ts';
import {TaskStore} from '../src/store.ts';
import {readConfig} from '../src/config.ts';
import {ToolFailure} from '../src/tool-errors.ts';
import {ExecutionContexts} from '../runtime/execution-context.ts';
import {MainIngress} from '../runtime/main-ingress.ts';
import {BranchController} from '../runtime/admission.ts';
import {TeamRuntime} from '../runtime/team-runtime.ts';
import type {MainRunner,Frame} from '../runtime/main-pi.ts';
import {fakeResponses,routeReply,type Payload,type Reply} from './fake-responses.ts';

const plan={target_id:'blocked',reason:'synthetic routing reason'};
const projection='id,mode,parent_context_id,source_route_id,source_message_id,session_file,session_id,turn_id,run_status,created,ended,error';
async function routerFixture(reply:(request:Payload,index:number)=>Reply,brokenMetadata=false){
 const root=mkdtempSync(join(tmpdir(),'execution-router-')),store=new TaskStore(join(root,'tasks.sqlite'),root,join(root,'branch'));
 if(brokenMetadata){
  new ExecutionContexts(store.db);
  store.db.exec("CREATE TRIGGER unavailable_router_metadata BEFORE INSERT ON execution_contexts WHEN NEW.mode='router' BEGIN SELECT RAISE(ABORT,'synthetic metadata unavailable'); END;");
 }
 const model=await fakeResponses(reply);
 const controller=new BranchController(store,async()=>{throw Error('synthetic test must not execute branches');});
 const router=await Router.create(controller,{...readConfig(root),baseUrl:model.baseUrl,apiKey:'synthetic',workerModel:'synthetic-router',mainModel:'synthetic-router'},{} as any,()=>{});
 return {store,model,router,controller,async close(){await router.close();await controller.close();await model.close();}};
}
const wait=async(check:()=>boolean)=>{const deadline=Date.now()+6000;while(!check()){if(Date.now()>deadline)throw Error('execution runtime test deadline');await new Promise(r=>setTimeout(r,5));}};
const noSideTables=(db:DatabaseSync)=>assert(!db.prepare("SELECT name FROM sqlite_master WHERE name IN ('router_observations','router_observation_attempts','main_observations')").get());

test('Router runs retain independent native sessions and control-only sources in execution contexts',async()=>{
 const f=await routerFixture(request=>routeReply(request,plan));
 try{
  const contexts=new ExecutionContexts(f.store.db),parent=contexts.create('parent',{role:'front',channel:'synthetic:owner',project:'fixture',session_id:'parent-native',turn_id:'parent-turn'},'user');
  f.store.db.prepare("INSERT INTO routes(id,request,context,status) VALUES('control-route-only','synthetic request','','completed')").run();contexts.recordAccepted(parent.id,'control-route-only');
  const values=await Promise.all([
   f.router.infer({kind:'task_request',request:'synthetic private request',catalog:[]},()=>1,{routeId:'control-route-only'}),
   f.router.infer({message:'synthetic private team message',catalog:[]},()=>2,{messageId:'control-message-only'}),
   f.router.infer({message:'synthetic third request',catalog:[]},()=>3,{messageId:'control-third-only'})
  ]);
  assert.deepEqual(values,[1,2,3]);
  const rows=f.store.db.prepare(`SELECT ${projection} FROM execution_contexts WHERE mode='router' ORDER BY rowid`).all();
  assert.equal(rows.length,3);assert.equal(new Set(rows.map(r=>r.id)).size,3);assert.equal(new Set(rows.map(r=>r.session_file)).size,3);
  assert.deepEqual(rows.map(r=>[r.source_route_id,r.source_message_id,r.run_status]),[
   ['control-route-only',null,'completed'],[null,'control-message-only','completed'],[null,'control-third-only','completed']
  ]);
  assert.equal(rows[0].parent_context_id,parent.id);assert(rows.every(r=>r.session_id===null&&r.turn_id===null));
  assert(rows.every(r=>r.session_file&&Number(r.ended)>=Number(r.created)&&r.error===null));
  assert(!JSON.stringify(f.model.requests).includes('control-route-only'));assert(!JSON.stringify(f.model.requests).includes('control-message-only'));
  for(const text of ['synthetic private request','synthetic private team message','synthetic plan body'])assert(!JSON.stringify(rows).includes(text));
  noSideTables(f.store.db);
 }finally{await f.close();}
});

test('Router validation attempts remain native tool events without changing submission semantics',async()=>{
 const f=await routerFixture((_request,index)=>index<3?{tool:{name:'tada_route',args:plan}}:{text:'accepted'});
 try{
  let calls=0;
  const value=await f.router.infer({message:'synthetic private input',catalog:[]},()=>{
   if(++calls===1)throw new ToolFailure('ROUTE_REJECTED','synthetic validation token=synthetic-secret-credential',{effect:'none'});
   return 'original-receipt';
  },{messageId:'synthetic-message'});
  assert.equal(value,'original-receipt');assert.equal(calls,2);
  const context=f.store.db.prepare(`SELECT ${projection} FROM execution_contexts WHERE mode='router'`).get()!;
  assert.equal(context.run_status,'completed');assert.equal(context.error,null);
  const native=readFileSync(String(context.session_file),'utf8');assert(native.includes('ROUTE_REJECTED'));assert(!native.includes('already_submitted'));assert.equal(f.model.requests.length,2);assert(native.includes('original-receipt'));assert(!native.includes('synthetic-secret-credential'));
  noSideTables(f.store.db);
 }finally{await f.close();}
});

test('real Router pump sees the source context recorded synchronously after submit',async()=>{
 const f=await routerFixture(request=>routeReply(request,{target_id:'blocked',reason:'synthetic clarification'}));
 try{
  const contexts=new ExecutionContexts(f.store.db),parent=contexts.create('main-request',{role:'front',channel:'synthetic:owner',project:'fixture',session_id:'parent-session',turn_id:'parent-turn'},'user');
  // The broker uses this exact order: enqueue first, then bind its receipt.
  const receipt=f.router.submit('pump-source','synthetic original request','');
  contexts.recordAccepted(parent.id,receipt.route_id);
  await wait(()=>f.store.db.prepare("SELECT run_status FROM execution_contexts WHERE mode='router' AND source_route_id='pump-source'").get()?.run_status==='completed');
  assert.equal(f.router.get('pump-source')!.status,'failed');
  const row=f.store.db.prepare(`SELECT ${projection} FROM execution_contexts WHERE mode='router'`).get()!;
  assert.equal(row.parent_context_id,parent.id);assert.equal(row.source_route_id,'pump-source');assert.equal(row.source_message_id,null);
  assert.equal(row.session_id,null);assert.equal(row.turn_id,null);assert(row.session_file);
  assert.equal(f.store.db.prepare("SELECT context_id FROM execution_receipts WHERE receipt_id='pump-source'").get()!.context_id,parent.id);
 }finally{await f.close();}
});

test('real TeamRuntime routes with a child context while preserving the message authorization source',async()=>{
 const f=await routerFixture(request=>routeReply(request,plan));
 const team=new TeamRuntime(f.store,f.router,f.controller,{acceptDelivery:async()=>'waiting_executor'});
 try{
  const contexts=new ExecutionContexts(f.store.db),origin={role:'front',channel:'synthetic:owner',project:'fixture'},parent=contexts.create('main-message-source',origin,'user');
  const message=team.messages.accept({producer_key:'synthetic-runtime-parent',sender_kind:'main',execution_context_id:parent.id,origin,kind:'message',background:'synthetic authorized background',message:'synthetic coordination input'});
  await (team as any).routePending();
  assert.equal(team.messages.get(message)!.route_status,'no_delivery');
  const row=f.store.db.prepare(`SELECT ${projection} FROM execution_contexts WHERE mode='router'`).get()!;
  assert.equal(row.parent_context_id,parent.id);assert.equal(row.source_message_id,message);assert.equal(row.source_route_id,null);assert.equal(row.run_status,'completed');
  assert.equal(team.messages.get(message)!.execution_context_id,parent.id);
  assert.equal(contexts.forRequest(parent).mode,'user');
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM execution_tasks').get()!.n,0);
 }finally{await team.close();await f.close();}
});

test('Router uncertain effects never reapply and native or factory failure settles the same context',async()=>{
 const f=await routerFixture((_request,index)=>index<2?{tool:{name:'tada_route',args:plan}}:{text:'cannot submit'});
 try{
  let applied=0;
  await assert.rejects(f.router.infer({message:'synthetic input',catalog:[]},()=>{applied++;throw Error('password=synthetic-credential');}),/password=/);
  assert.equal(applied,1);
  const row=f.store.db.prepare(`SELECT ${projection} FROM execution_contexts WHERE mode='router'`).get()!;assert.equal(row.run_status,'failed');assert(row.session_file);assert(!String(row.error).includes('synthetic-credential'));
  (f.router as any).factory=async()=>{throw Error('synthetic factory failure');};
  await assert.rejects(f.router.infer({message:'never sent',catalog:[]},()=>true,{routeId:'factory-source'}),/factory failure/);
  const failed=f.store.db.prepare("SELECT run_status,session_file,ended FROM execution_contexts WHERE source_route_id='factory-source'").get()!;
  assert.equal(failed.run_status,'failed');assert.equal(failed.session_file,null);assert(failed.ended);noSideTables(f.store.db);
 }finally{await f.close();}
});

test('unavailable runtime metadata never changes a valid Router result',async()=>{
 const f=await routerFixture(request=>routeReply(request,plan),true);
 try{
  let applied=0;
  assert.equal(await f.router.infer({message:'synthetic input',catalog:[]},()=>++applied),1);assert.equal(applied,1);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM execution_contexts WHERE mode='router'").get()!.n,0);
  f.store.db.exec("DROP TRIGGER unavailable_router_metadata;CREATE TRIGGER unavailable_router_update BEFORE UPDATE OF session_file,run_status,ended,error ON execution_contexts WHEN OLD.mode='router' BEGIN SELECT RAISE(ABORT,'synthetic metadata unavailable'); END;");
  assert.equal(await f.router.infer({message:'synthetic input',catalog:[]},()=>++applied),2);assert.equal(applied,2);
  noSideTables(f.store.db);
 }finally{await f.close();}
});

function mainFixture(options:{fail?:boolean;mismatch?:boolean;brokenMetadata?:boolean;blockDelivery?:boolean}={}){
 const root=mkdtempSync(join(tmpdir(),'execution-main-')),db=new DatabaseSync(join(root,'state.sqlite'));
 let ingress:MainIngress,runCount=0,deliveries=0,unblock!:()=>void;
 const deliveryGate=new Promise<void>(resolve=>{unblock=resolve;});
 const runner:MainRunner={
  state:async()=>{throw Error('runtime metadata must not request extra state');},control:async()=>{throw Error('runtime metadata must not request control');},close:async()=>{},
  run:async(_input:Frame,event:(frame:Frame)=>void)=>{
   runCount++;
   const turn=db.prepare("SELECT id FROM main_turns WHERE status='running'").get()!;
   ingress.executionContexts.assembled(String(turn.id),'synthetic-main-session','synthetic-native-turn',true);
   db.prepare('INSERT OR REPLACE INTO main_state(id,session_id,session_file) VALUES(1,?,?)').run(options.mismatch?'another-session':'synthetic-main-session','/synthetic/main.jsonl');
   if(options.fail)throw Error('synthetic model failure token=synthetic-hidden-token');
   event({type:'agent_end',messages:[{role:'assistant',content:[{type:'text',text:'synthetic reply body'}],stopReason:'stop'}]});
   return 'synthetic reply body';
  }
 };
 ingress=new MainIngress({db,root,token:'synthetic-main-ingress-token-123456',project:'synthetic',routes:[{channel:'synthetic:owner',origin:'synthetic:owner'}],runner,prepare:()=>{},deliver:async()=>{if(options.blockDelivery)await deliveryGate;deliveries++;}});
 if(options.brokenMetadata)db.exec("CREATE TRIGGER unavailable_main_metadata BEFORE UPDATE OF run_status,session_file,ended,error ON execution_contexts BEGIN SELECT RAISE(ABORT,'synthetic metadata unavailable'); END;");
 const start=()=>{
  db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created) VALUES('synthetic-turn','synthetic:owner','user',?,'pending',?)").run(JSON.stringify({message:'synthetic private original',reply_mode:'deferred'}),Date.now());
  ingress.kick();
 };
 return {db,ingress,start,get runCount(){return runCount;},get deliveries(){return deliveries;},async close(){unblock();await ingress.close();db.close();}};
}

test('main reuses its context and native turn while delivery remains independently pending',async()=>{
 const f=mainFixture({blockDelivery:true});
 try{
  f.start();await wait(()=>f.db.prepare("SELECT run_status FROM execution_contexts WHERE id='synthetic-turn'").get()?.run_status==='completed');
  const context=f.db.prepare(`SELECT ${projection} FROM execution_contexts WHERE id='synthetic-turn'`).get()!;
  assert.equal(context.mode,'user');assert.equal(context.session_id,'synthetic-main-session');assert.equal(context.turn_id,'synthetic-native-turn');assert.equal(context.session_file,'/synthetic/main.jsonl');
  assert.equal(f.db.prepare('SELECT count(*) n FROM execution_contexts').get()!.n,1);
  assert.equal(f.db.prepare("SELECT status FROM main_turns WHERE id='synthetic-turn'").get()!.status,'sending');assert.equal(f.deliveries,0);assert.equal(f.runCount,1);
  assert(!JSON.stringify(context).includes('synthetic private original'));assert(!JSON.stringify(context).includes('synthetic reply body'));noSideTables(f.db);
 }finally{await f.close();}
});

test('main records failed processing without guessing a file from a different session',async()=>{
 for(const mismatch of [false,true]){
  const f=mainFixture({fail:true,mismatch});
  try{
   f.start();await wait(()=>f.db.prepare("SELECT run_status FROM execution_contexts WHERE id='synthetic-turn'").get()?.run_status==='failed');
   const context=f.db.prepare(`SELECT ${projection} FROM execution_contexts WHERE id='synthetic-turn'`).get()!;
   assert.equal(context.session_id,'synthetic-main-session');assert.equal(context.turn_id,'synthetic-native-turn');assert.equal(context.session_file,mismatch?null:'/synthetic/main.jsonl');
   assert.equal(f.db.prepare("SELECT status FROM main_turns WHERE id='synthetic-turn'").get()!.status,'failed');assert.equal(f.runCount,1);assert(!String(context.error).includes('synthetic-hidden-token'));noSideTables(f.db);
  }finally{await f.close();}
 }
});

test('unavailable main runtime metadata never affects authorization, approval or delivery',async()=>{
 const f=mainFixture({brokenMetadata:true});
 try{
  f.start();await wait(()=>f.deliveries===1);assert.equal(f.runCount,1);assert.equal(f.db.prepare("SELECT status FROM main_turns WHERE id='synthetic-turn'").get()!.status,'delivered');
  assert.equal(f.ingress.executionContexts.read('synthetic-turn').prompt_status,'ready');assert.equal(f.db.prepare("SELECT run_status FROM execution_contexts WHERE id='synthetic-turn'").get()!.run_status,null);noSideTables(f.db);
 }finally{await f.close();}
});
