import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Router,withoutPlaceholders} from '../src/router.ts';
import {TaskStore} from '../src/store.ts';
import {readConfig} from '../src/config.ts';
import {BranchController} from '../runtime/admission.ts';
import {IHubTopology} from '../runtime/ihub-topology.ts';
import {IHubRuntime} from '../runtime/ihub-runtime.ts';
import {TeamRuntime} from '../runtime/team-runtime.ts';
import {ExecutionContexts} from '../runtime/execution-context.ts';
import {BranchReportHost} from '../runtime/branch-reports.ts';
import {fakeResponses,type Payload,type Reply} from './fake-responses.ts';
import type {WorkOrder} from '../runtime/work-orders.ts';
const rootNode={id:'delivery',responsibility:'Coordinate software delivery.',prompt:'Check overall deliverables.'};
const childNode={id:'interface',parent_id:'delivery',responsibility:'Coordinate the interface.',prompt:'Check interface results.'};
const otherRoot={id:'research',responsibility:'Coordinate research.',prompt:'Check citations.'};
const origin={role:'front',channel:'feishu:synthetic',project:'synthetic',confirmation:'Complete the explicitly delegated synthetic work.'};
const body=(payload:Payload)=>{
 for(const item of [...payload.input].reverse())if(item.role==='user'){try{const content=(item as any).content;const parsed=JSON.parse(typeof content==='string'?content:content.map((part:any)=>part.text||'').join(''));if(parsed.kind)return parsed;}catch{}}
 throw Error('Synthetic structured input missing.');
};
const tool=(name:string,args:Record<string,unknown>):Reply=>({tool:{name,args}});
async function fixture(respond:(input:any,payload:Payload)=>Reply,managerEnabled=true){
 const cwd=mkdtempSync(join(tmpdir(),'bernard-ihub-router-')),store=new TaskStore(join(cwd,'tasks.sqlite'),cwd,join(cwd,'branch'));
 const contexts=new ExecutionContexts(store.db);store.db.exec('CREATE TABLE main_turns(id TEXT PRIMARY KEY,kind TEXT,payload TEXT,approved INTEGER)');
 const controller=new BranchController(store,async job=>({sessionFile:join(cwd,job.id+'.jsonl'),appliedRevision:job.applied_revision,run:async()=>'synthetic result',abort:async()=>{},dispose(){}}),2);
 const topology=new IHubTopology(store.db);topology.replace(0,[rootNode,childNode,otherRoot]);
 let callbackError:unknown;
 const model=await fakeResponses(payload=>{try{return respond(body(payload),payload);}catch(error){callbackError=error;return {text:'Synthetic fixture callback failed.'};}});
 const config={...readConfig(cwd),baseUrl:model.baseUrl,apiKey:'synthetic',workerModel:'ihub-test',mainModel:'router-test'};
 const router=await Router.create(controller,config,{} as any,()=>{},{ihub:{managerEnabled,snapshot:()=>topology.snapshot(),isTrustedRoute:(id:string)=>!id.startsWith('untrusted')}});
 const team=new TeamRuntime(store,router,controller,{acceptDelivery:async()=>'waiting_executor'},undefined,topology);
 const runtime=await IHubRuntime.create(store,controller,config,{} as any,topology,router,()=>{router.refreshAdmissions();team.kick();});team.setIHub(runtime);
 const host=new BranchReportHost(store,config);
 function request(id:string,work:WorkOrder={title:id,instruction:'Complete the explicit synthetic work.'}){
  const binding=contexts.create('user:'+id,origin,'user');contexts.assembled(binding.id,'synthetic-user','turn:'+id,true);
  store.db.prepare('INSERT INTO main_turns VALUES(?,?,?,1)').run(binding.id,'user',JSON.stringify({type:'prompt',message:origin.confirmation}));
  store.db.prepare('INSERT INTO route_origins VALUES(?,?)').run(id,JSON.stringify(origin));router.submit(id,work,'',false);contexts.recordAccepted(binding.id,id);router.kick();
 }
 async function until(check:()=>boolean){const end=Date.now()+8000;while(!check()){if(callbackError)throw callbackError;router.refreshAdmissions();controller.deliver(job=>host.notice(job,{kind:job.status==='failed'?'failed':'complete',message:job.result||job.error||'synthetic'}));team.kick();if(Date.now()>end)throw Error('iHub fixture timed out: '+JSON.stringify(store.db.prepare('SELECT id,status,error FROM routes').all()));await new Promise(resolve=>setTimeout(resolve,5));}}
 return {router,controller,store,topology,model,runtime,request,until,async close(){await runtime.close();await team.close();await router.close();await controller.close();await model.close();}};
}

test('Pi iHub delegates to its child and a later new work order is not forced back to the former root',{timeout:20000},async()=>{
 let taskId='';
 const f=await fixture((input,payload)=>{
  if(input.kind!=='ihub_input')return tool('tada_route',{target_id:input.work?.title==='new supplement'?'ihub:research':input.source?.source_task_id?'ihub:interface':'ihub:delivery'});
  const user=payload.input.findLastIndex(item=>item.role==='user'),calls=payload.input.slice(user+1).filter(item=>item.type==='function_call').map(item=>item.name);
  if(input.node.id==='research'){
   if(!calls.includes('ihub_read'))return tool('ihub_read',{op:'task',id:taskId});
   return tool('ihub_yield',{state:'completed',summary:'Read the earlier work as data, without taking it over.'});
  }
  if(input.input.kind==='work'){
   if(!calls.includes('ihub_dispatch'))return input.node.id==='delivery'?tool('ihub_dispatch',{children:[{node_id:'interface',work:{title:'interface part',instruction:'Check the synthetic interface work.'}}]}):tool('ihub_dispatch',{branches:[{work:{title:'Synthetic branch',instruction:'Complete only the delegated interface work.'}}]});
   return tool('ihub_yield',{state:'waiting',summary:'Waiting for the delegated work.'});
  }
  return tool('ihub_yield',{state:'completed',summary:'Checked the delegated result.'});
 });
 try{
  f.request('initial');await f.until(()=>f.router.get('initial')?.status==='completed');
  taskId=f.store.list()[0].id;assert.equal(f.store.count(),1);
  assert.equal(f.runtime.store.parentForTask(taskId)?.scope.node?.id,'interface');
  const session=f.store.db.prepare("SELECT session_file,serial FROM ihub_sessions WHERE node_id='interface'").get()!;assert(session.session_file);assert(Number(session.serial)>=2);
  f.topology.replace(1,[otherRoot]);f.request('follow-up',{title:'new supplement',instruction:'Read the previous synthetic result and provide an opinion.'});await f.until(()=>f.router.get('follow-up')?.status==='completed');
  assert.equal(f.store.count(),1);assert.equal(f.store.get(taskId)!.revision,1);
  const selected=JSON.parse(f.router.get('follow-up')!.ihub_choice!);assert.equal(selected.scope.root.id,'research');
  const researcher=f.store.db.prepare("SELECT id FROM ihub_sessions WHERE node_id='research'").get()!;assert(!f.runtime.store.ownedTaskIds(String(researcher.id)).has(taskId));
 }finally{await f.close();}
});
test('untrusted work cannot select an iHub and disabled manager ambiguity remains a concrete block',async()=>{
 const f=await fixture(input=>{if(input.source?.role==='front'&&!input.targets.some((target:any)=>target.kind==='ihub'))return tool('tada_route',{target_id:'branch'});return tool('tada_route',{target_id:'blocked',reason:'No root covers this work.'});},false);
 try{f.request('untrusted-direct');await f.until(()=>f.router.get('untrusted-direct')?.status==='completed');f.request('trusted-ambiguous');await f.until(()=>f.router.get('trusted-ambiguous')?.status==='failed');assert.equal(f.router.get('trusted-ambiguous')!.error,'No root covers this work.');assert.deepEqual(f.router.ihubManagerPending(),[]);assert.equal(f.store.count(),1);}finally{await f.close();}
});
test('destination choices support direct continuation, manager review and explicit routing blockage',async()=>{
 let selected='branch',taskId='';
 const f=await fixture(input=>tool('tada_route',{target_id:input.kind==='work'?selected:'main',reason:'Needs a routing decision.'}));
 try{
  f.request('initial');await f.until(()=>f.router.get('initial')?.status==='completed');await f.controller.idle();taskId=f.store.list()[0].id;
  selected='task:'+taskId;f.request('follow-up');await f.until(()=>f.router.get('follow-up')?.status==='completed');await f.controller.idle();assert.equal(f.store.get(taskId)!.revision,2);
  selected='manager';f.request('needs-manager');await f.until(()=>f.router.get('needs-manager')?.status==='waiting_ihub_manager');assert.deepEqual(f.router.ihubManagerPending().map(({id,reason})=>({id,reason})),[{id:'needs-manager',reason:'Needs a routing decision.'}]);
  const choice=JSON.parse(f.router.get('needs-manager')!.ihub_choice!);assert.equal(choice.kind,'manager');assert.equal(choice.task_id,undefined);
  selected='blocked';f.request('blocked');await f.until(()=>f.router.get('blocked')?.status==='failed');assert.equal(f.store.count(),1);
 }finally{await f.close();}
});
test('an empty topology routes each upper-prepared independent matter once without a planning stage',async()=>{
 const f=await fixture(input=>tool('tada_route',{target_id:input.kind==='work'?'branch':'main'}));
 try{f.topology.replace(1,[]);f.request('first',{title:'First synthetic task',instruction:'First prepared work.'});f.request('second',{title:'Second synthetic task',instruction:'Second prepared work.'});await f.until(()=>f.store.count()===2);await f.controller.idle();await (f.router as any).pumping;assert.equal(f.model.requests.filter(payload=>body(payload).kind==='work').length,2);assert(!f.model.requests.some(payload=>body(payload).kind==='ihub_input'));assert.deepEqual(f.store.list().map(job=>job.title).sort(),['First synthetic task','Second synthetic task']);assert(f.store.list().every(job=>f.store.requirements(job.id)[0].text.includes('prepared work.')));}finally{await f.close();}
});
test('explicit handoff receipts preserve ownership until acceptance and consultations do not perform a handoff',async()=>{
 const f=await fixture(input=>tool('tada_route',{target_id:input.kind==='work'?'branch':'main'}));
 try{
  f.request('direct');await f.until(()=>f.router.get('direct')?.status==='completed');await f.controller.idle();
  const taskId=f.store.list()[0].id,branch=f.router.ihubHandoffOwner(taskId)!;assert.equal(branch.matter_route_id,'direct');assert.equal(branch.root,undefined);
  f.router.proposeIHubHandoff(branch,'refused','research','Synthetic initial handoff.');f.router.rejectIHubHandoff(branch,'refused','Outside scope.');assert.deepEqual(f.router.ihubHandoffOwner(taskId),branch);
  const proposed=f.router.proposeIHubHandoff(branch,'first','delivery','Coordination is required.');f.router.proposeIHubHandoff(branch,'competing','research','Another proposal.');assert.deepEqual(f.router.ihubHandoffOwner(taskId),branch);
  const accepted=f.router.acceptIHubHandoff(branch,'first');assert.deepEqual(accepted,proposed);assert.equal(accepted.ownership_version,1);assert.throws(()=>f.router.acceptIHubHandoff(branch,'competing'),/owner_changed/);assert.deepEqual(f.router.ihubMembers('direct'),[taskId]);
  f.router.proposeIHubHandoff(accepted,'second','research','Explicit subsequent handoff.');assert.equal(f.router.acceptIHubHandoff(accepted,'second').ownership_version,2);assert.equal(f.store.count(),1);assert.equal(f.store.get(taskId)!.revision,1);
 }finally{await f.close();}
});
test('tool placeholders remain data normalization and do not generate a routing plan',()=>{
 assert.deepEqual(withoutPlaceholders({kind:'manager',root_id:'',task_id:'  ',reason:'needs review'}),{kind:'manager',reason:'needs review'});
 assert.deepEqual(withoutPlaceholders({deliveries:[],task_actions:[],consult:{root_id:'',question:''},handoff_reason:'',no_delivery_reason:'nothing new'}),{deliveries:[],task_actions:[],no_delivery_reason:'nothing new'});
 assert.deepEqual(withoutPlaceholders({actions:[],question:'',no_action:{kind:'not_needed',reason:''},summary:''}),{actions:[]});
 const real={consult:{root_id:'peer',question:''},handoff_reason:'outside scope',no_action:{kind:'blocked',reason:'missing access'}};assert.deepEqual(withoutPlaceholders(real),real);
});
