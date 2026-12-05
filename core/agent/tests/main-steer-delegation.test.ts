import {mockMainPublication} from './mock-main-publication.ts';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,appendFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TaskStore} from '../src/store.ts';
import {MainIngress} from '../runtime/main-ingress.ts';
import {TeamRuntime} from '../runtime/team-runtime.ts';
import {BranchController} from '../runtime/admission.ts';
import {ExecutorRegistry} from '../runtime/executors.ts';
import {STEER_TYPE} from '../runtime/main-steer.ts';
import type {ExecutionBinding} from '../runtime/execution-context.ts';

const original='Develop the synthetic feature, then arrange independent review. No deployment.';
const correction='Use Claude Code for read-only review. Do not deploy or send notifications.';
const channel='webchat:synthetic';
const actions={team_messages:[{background:'Approved synthetic follow-up',message:'Arrange the independent read-only review.',work:{title:'Synthetic independent review',instruction:original,executor:'fake-cc'}}]};
const until=async(fn:()=>boolean)=>{for(let n=0;n<1000;n++){if(fn())return;await new Promise(r=>setTimeout(r,5));}throw Error('synthetic deadline');};

async function fixture({seal=true,refresh=true,rollback=false}={}){
 const root=mkdtempSync(join(tmpdir(),'steer-delegation-')),store=new TaskStore(join(root,'state.sqlite'),root,join(root,'branch'));
 const registry=new ExecutorRegistry(store,{default_executor:'fake-cc',allowed_branch_executors:['fake-cc']});
 registry.register('fake-cc',{async prepare(){},async factory(job){return {sessionFile:join(root,job.id+'.synthetic'),appliedRevision:0,async run(){return 'synthetic result';},async abort(){},dispose(){}};},async inspectDelivery(){},deliveryState(){return null;},async acceptDelivery(){return 'waiting_executor';}});
 const controller=new BranchController(store,registry.factory,3,{select:(a,r,p)=>registry.selectActions(a,r,p),validate:(a,r)=>registry.validateActions(a,r),prepare:(a,r)=>registry.prepareActions(a,r),policy:()=>registry.executionPolicy()});
 const file=join(root,'native.jsonl');let leaf:string|null=null,serial=0,binding:ExecutionBinding,expected:any;
 writeFileSync(file,JSON.stringify({type:'session',id:'synthetic-main',version:3})+'\n');
 const append=(type:string,fields:any)=>{const entry={id:'entry-'+(++serial),parentId:leaf,type,...fields};appendFileSync(file,JSON.stringify(entry)+'\n');leaf=entry.id;return entry;};
 const main:MainIngress=new MainIngress({db:store.db,root,steer:true,token:'synthetic-token-123456789012345',project:'synthetic',routes:[{channel,origin:channel,delivery:'catalog'}],
  prepare:(_r,_p,b)=>{binding=b.execution;},validatePrompt:()=>({ok:true,session_id:'synthetic-main',turn_id:'synthetic-turn'}),deliver:async()=>{throw Error('external send forbidden');},
  runner:{async state(){return {};},async control(){return {};},async close(){},async run(){
   append('message',{message:{role:'user',content:original}});
   store.db.prepare('INSERT INTO main_state(id,session_file,session_id) VALUES(1,?,?)').run(file,'synthetic-main');
   binding={...binding,...main.beginExecution(binding).steer};
   let context=main.steer.context(binding,leaf!,[]);binding={...binding,...context};
   main.stageActions(binding,actions);
   store.db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created) VALUES('amendment',?,'user',?,'pending',1001)").run(channel,JSON.stringify({type:'prompt',message:correction,reply_mode:'deferred'}));
   assert(main.steer.admit('amendment','root',channel,1001));
   assert.equal(main.steer.admit('amendment','root',channel,1002),undefined);
   assert.throws(()=>main.stageActions(binding,actions),/authority_stale/);
   assert.equal(JSON.parse(String(store.db.prepare("SELECT payload FROM main_turns WHERE id='root'").get()!.payload)).actions,undefined);
   const answer=(text:string)=>append('message',{message:{role:'assistant',content:[{type:'text',text}],stopReason:'stop'}});
   const batch=main.steer.checkpoint(binding,{answer:answer('superseded draft').id,outcome:'completed',context_version:1,context_id:context.context_id}).batch!;
   const native=append('custom_message',{customType:STEER_TYPE,content:batch.content,details:batch});
   context=main.steer.context(binding,leaf!,[{id:batch.batch_id,entry:native.id,digest:batch.digest}]);binding={...binding,...context};
   expected=main.steer.snapshot('root',2);
   if(refresh)main.stageActions(binding,{team_messages:actions.team_messages.map(message=>({...message,work:{...message.work,instruction:original+'\n'+correction}}))});
   main.steer.checkpoint(binding,{answer:answer('').id,outcome:'completed',context_version:2,context_id:context.context_id});
   const text=mockMainPublication(main,binding,'',leaf!);
   if(seal)main.steer.checkpoint(binding,{settle:true,context_version:2});
   return text;
  }}
 });
 const team=new TeamRuntime(store,controller,registry,main);
 if(rollback)store.db.exec("CREATE TRIGGER fail_authority BEFORE INSERT ON main_message_authority BEGIN SELECT RAISE(ABORT,'synthetic approval rollback'); END");
 store.db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created) VALUES('root',?,'user',?,'pending',1000)").run(channel,JSON.stringify({type:'prompt',message:original,reply_mode:'deferred'}));
 main.kick();await until(()=>['completed','suppressed','failed'].includes(String(store.db.prepare("SELECT status FROM main_turns WHERE id='root'").get()?.status)));
 const messages=()=>JSON.parse(String(store.db.prepare("SELECT payload FROM main_turns WHERE id='root'").get()!.payload)).message_ids||[];
 return {store,main,team,controller,expected,messages,async route(){await (team as any).routePending();await controller.idle();},async close(){await team.close();await main.close();await controller.close();}};
}

test('ordinary attachment roots and steers delegate only authenticated user text',async()=>{
 const f=await fixture();try{
  const [message]=f.messages();
  for(const id of ['root','amendment']){
   const row=f.store.db.prepare('SELECT payload FROM main_turns WHERE id=?').get(id)!;
   const payload=JSON.parse(String(row.payload));
   payload.type='attachment_prompt';payload.webSubject='a'.repeat(64);payload.webParts=[{name:'PRIVATE_FILE_NAME',excerpt:'PRIVATE_DOCUMENT'}];
   f.store.db.prepare("UPDATE main_turns SET kind='web_attachment',payload=? WHERE id=?").run(JSON.stringify(payload),id);
  }
  f.store.db.prepare("UPDATE main_input_executions SET scope=? WHERE execution_id='root'").run('a'.repeat(64));
  f.store.db.prepare('DELETE FROM main_message_authority WHERE message_id=?').run(message);
  const rootPayload=JSON.parse(String(f.store.db.prepare("SELECT payload FROM main_turns WHERE id='root'").get()!.payload));
  f.store.db.prepare("UPDATE main_input_executions SET state='open' WHERE execution_id='root'").run();
  f.main.delegations.stage(message,'root',rootPayload);
  f.store.db.prepare("UPDATE main_input_executions SET state='completed' WHERE execution_id='root'").run();
  const authority=f.main.delegations.read(message),serialized=JSON.stringify(authority);
  assert.deepEqual(authority.roots[0].steer!.inputs.map(input=>input.message),[original,correction]);
  assert.doesNotMatch(serialized,/PRIVATE_FILE_NAME|PRIVATE_DOCUMENT|webParts/);
 }finally{await f.close();}
});

test('steer-approved delegation carries the exact consumed version, rejects old actions and admits once',async()=>{
 const f=await fixture();try{
  const [id]=f.messages(),authority=f.main.delegations.read(id),root=authority.roots[0];
  assert.equal(root.request,original);
  assert.deepEqual(root.steer,{runtime_epoch:f.expected.runtime_epoch,authority_version:2,inputs:f.expected.inputs});
  assert.deepEqual(root.steer!.inputs.map(i=>i.message),[original,correction]);
  assert.equal(f.store.db.prepare("SELECT approved FROM main_turns WHERE id='amendment'").get()!.approved,0);
  await f.route();await f.route();assert.equal(f.store.count(),1);
  const instruction=f.store.requirements(f.store.list()[0].id)[0].text;
  assert(instruction.includes(correction));assert(instruction.includes(original));
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM branch_admission_ops').get()!.n,1);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM team_route_plans WHERE status='accepted'").get()!.n,1);
 }finally{await f.close();}
});

for(const mutation of ['original','amendment','version','channel','uncertain'] as const)test('steer delegation fails closed without admission after '+mutation+' changes',async()=>{
 const f=await fixture();try{
  const [id]=f.messages();assert(f.main.delegations.read(id));
  if(mutation==='original'||mutation==='amendment'){
   const turn=mutation==='original'?'root':'amendment';
   const payload=JSON.parse(String(f.store.db.prepare('SELECT payload FROM main_turns WHERE id=?').get(turn)!.payload));payload.message+=' Changed after approval.';
   f.store.db.prepare('UPDATE main_turns SET payload=? WHERE id=?').run(JSON.stringify(payload),turn);
  }else if(mutation==='version')f.store.db.exec("UPDATE main_input_executions SET version=3 WHERE execution_id='root'");
  else if(mutation==='channel')f.store.db.exec("UPDATE main_inputs SET channel='webchat:other' WHERE input_id='amendment'");
  else f.store.db.exec("UPDATE main_steer_batches SET status='uncertain' WHERE execution_id='root'");
  assert.throws(()=>f.main.delegations.read(id),/root_changed|steer_unapproved/);
  await f.route();assert.equal(f.store.count(),0);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM branch_admission_ops').get()!.n,0);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM team_route_plans WHERE status='accepted'").get()!.n,0);
 }finally{await f.close();}
});

for(const options of [{seal:false},{refresh:false},{rollback:true}])test('no delegation side effects on '+JSON.stringify(options),async()=>{
 const f=await fixture(options);try{
  assert.equal(f.store.db.prepare("SELECT approved FROM main_turns WHERE id='root'").get()!.approved,0);
  assert.equal(f.store.db.prepare("SELECT status FROM main_turns WHERE id='root'").get()!.status,'failed');
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM team_messages WHERE sender_kind='main'").get()!.n,0);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM main_message_authority').get()!.n,0);
  await f.route();assert.equal(f.store.count(),0);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM branch_admission_ops').get()!.n,0);
 }finally{await f.close();}
});
