import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {IHubTopology} from '../runtime/ihub-topology.ts';
import {IHubRuntime} from '../runtime/ihub-runtime.ts';
import {TeamRuntime} from '../runtime/team-runtime.ts';
import {BranchController} from '../runtime/admission.ts';
import {BranchReportHost} from '../runtime/branch-reports.ts';
import {ExecutionContexts} from '../runtime/execution-context.ts';
import {resumeWaitingReply} from '../runtime/branch-delivery.ts';
import {Router} from '../src/router.ts';
import {TaskStore} from '../src/store.ts';
import {readConfig} from '../src/config.ts';
import {fakeResponses,type Reply,type Payload} from './fake-responses.ts';
const origin={role:'front',project:'synthetic',channel:'feishu:synthetic',confirmation:'Assess the explicitly assigned synthetic delivery options.'};
const delivery={id:'delivery',responsibility:'Own delivery.',prompt:'Inspect results and arbitrate disagreements.'};
const data={id:'data',responsibility:'Advise on data.',prompt:'Consultation does not transfer ownership.'};
const tool=(name:string,args:Record<string,unknown>):Reply=>({tool:{name,args}});
function frame(payload:Payload){for(let index=payload.input.length-1;index>=0;index--){const item=payload.input[index] as any;if(item.role!=='user')continue;try{const value=JSON.parse(typeof item.content==='string'?item.content:item.content.map((b:any)=>b.text||'').join(''));if(value.kind)return {value,index,calls:payload.input.slice(index+1).filter(item=>item.type==='function_call').map(item=>item.name)};}catch{}}throw Error('synthetic structured input missing');}
async function fixture(respond:(input:any,calls:unknown[],payload:Payload)=>Reply){
 const root=mkdtempSync(join(tmpdir(),'ihub-team-')),store=new TaskStore(join(root,'broker.sqlite'),root,join(root,'branch'));
 const contexts=new ExecutionContexts(store.db);store.db.exec('CREATE TABLE main_turns(id TEXT PRIMARY KEY,kind TEXT,payload TEXT,approved INTEGER)');
 let host:BranchReportHost;const received:any[]=[];
 const controller=new BranchController(store,async job=>{const file=join(root,job.id+'.synthetic');return {sessionFile:file,appliedRevision:job.applied_revision,run:async events=>{if(job.title==='Direct branch'&&events.length){host.report(job,file,'question',{kind:'question',background:'Original direct branch context.',message:'Please ask an iHub for the missing data constraint.'});throw Object.assign(Error('Missing data constraint.'),{code:'WAITING_FOR_USER'});}return 'Synthetic business result';},abort:async()=>{},dispose(){}};},3);
 let callbackError:unknown;
 const model=await fakeResponses(payload=>{try{const {value,calls}=frame(payload);return respond(value,calls,payload);}catch(error){callbackError=error;return {text:'Synthetic assertion failed.'};}});
 const config={...readConfig(root),baseUrl:model.baseUrl,apiKey:'synthetic',mainModel:'router-test',workerModel:'ihub-test'},topology=new IHubTopology(store.db);topology.replace(0,[delivery,data]);
 const router=await Router.create(controller,config,{} as any,()=>{},{ihub:{managerEnabled:false,snapshot:()=>topology.snapshot(),isTrustedRoute:()=>true}});
 const team=new TeamRuntime(store,router,controller,{async acceptDelivery(d,kick,can){received.push(d);const status=resumeWaitingReply(store,d,kick,can);if(status==='waiting_executor'){team.messages.ack(Number(d.delivery_id),{executor:'synthetic',session_id:'synthetic',session_file:d.target_session,entry_id:'answer-'+d.delivery_id});return 'delivered';}return status;}});
 const runtime=await IHubRuntime.create(store,controller,config,{} as any,topology,router,()=>{router.refreshAdmissions();team.kick();});team.setIHub(runtime);host=new BranchReportHost(store,config);
 function request(id:string,title:string){const binding=contexts.create('user:'+id,origin,'user');contexts.assembled(binding.id,'synthetic-user','turn:'+id,true);store.db.prepare('INSERT INTO main_turns VALUES(?,?,?,1)').run(binding.id,'user',JSON.stringify({type:'prompt',message:origin.confirmation}));store.db.prepare('INSERT INTO route_origins VALUES(?,?)').run(id,JSON.stringify(origin));router.submit(id,{title,instruction:'Handle only this explicitly assigned synthetic work.'},'',false);contexts.recordAccepted(binding.id,id);router.kick();}
 async function until(check:()=>boolean){const end=Date.now()+8000;while(!check()){if(callbackError)throw callbackError;router.refreshAdmissions();controller.deliver(job=>host.notice(job,{kind:job.status==='failed'?'failed':'complete',message:job.result||job.error||'synthetic'}));team.kick();if(Date.now()>end)throw Error('synthetic iHub timeout: '+JSON.stringify(store.db.prepare('SELECT id,status,error FROM ihub_matters').all()));await new Promise(resolve=>setTimeout(resolve,5));}}
 return {root,store,router,controller,team,runtime,model,received,request,until,async close(){await runtime.close();await team.close();await router.close();await controller.close();await model.close();rmSync(root,{recursive:true,force:true});}};
}
test('persistent iHub obtains peer advice, cannot control unrelated work and escalates unresolved disagreement',async()=>{
 let unrelated='';const question='Can delivery use the existing schema?',assessment='Data recommends keeping both schema versions.',disagreement='Delivery recommends one schema, data recommends two; the owner must decide.';
 const f=await fixture((input,calls,payload)=>{
  if(input.kind!=='ihub_input')return tool('tada_route',{target_id:input.kind==='consultation'?'ihub:data':'ihub:delivery'});
  if(input.node.id==='data'){assert.equal(input.source.allow_dispatch,false);if(!calls.includes('ihub_dispatch'))return tool('ihub_dispatch',{branches:[{task_id:unrelated,revision:1,work:{title:'forbidden',instruction:'Change another task.',operation:'update'}}]});assert.match(JSON.stringify(payload.input),/ihub_task_outside_scope|ihub_dispatch_not_authorized/);return tool('ihub_yield',{state:'completed',summary:assessment});}
  if(input.input.kind==='work'){
   if(!calls.includes('ihub_dispatch'))return tool('ihub_dispatch',{branches:[{work:{title:'Synthetic member',instruction:'Assess only the original delivery options.'}}]});
   if(!calls.includes('ihub_consult'))return tool('ihub_consult',{question});
   return tool('ihub_yield',{state:'waiting',summary:'Waiting for the independent data view.'});
  }
  if(input.downstream.children.some((child:any)=>child.status!=='completed'))return tool('ihub_yield',{state:'waiting',summary:'Waiting for peer advice.'});
  if(!calls.includes('ihub_report'))return tool('ihub_report',{kind:'question',background:'The two independent views disagree.',message:disagreement});
  return tool('ihub_yield',{state:'blocked',summary:disagreement});
 });
 try{
  const [job]=f.store.dispatch([{op:'start',title:'Unrelated work',instruction:'Must not be changed.'}]);unrelated=job.id;f.store.claim(job.id,1);f.store.finish(job.id,1,'Unrelated preserved result',null);f.store.notified(job.id,1);f.store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job.id,JSON.stringify(origin));
  f.request('matter','Coordinated delivery');await f.until(()=>f.runtime.store.matter('route:matter')?.status==='blocked');
  assert.equal(f.store.get(unrelated)!.revision,1);assert.equal(f.store.get(unrelated)!.result,'Unrelated preserved result');assert.equal(f.store.count(),2);
  const member=f.store.list().find(task=>task.title==='Synthetic member')!;assert.equal(f.runtime.store.parentForTask(member.id)?.scope.root.id,'delivery');
  const reports=f.store.db.prepare("SELECT * FROM team_messages WHERE kind='question' AND message=?").all(disagreement);assert.equal(reports.length,1);assert.equal(parseTarget(reports[0].trusted_target).target_id,'main');
  const advisor=f.store.db.prepare("SELECT id FROM ihub_sessions WHERE node_id='data'").get()!;assert.equal(f.runtime.store.ownedTaskIds(String(advisor.id)).size,0);assert.equal(f.store.db.prepare('SELECT count(*) n FROM ihub_handoffs').get()!.n,0);
 }finally{await f.close();}
});
test('an ownerless direct branch question is routed to an advisory iHub without implicit handoff or revision change',async()=>{
 const answer='Use the already authorized synthetic data value.';let questionRoutes=0;
 const f=await fixture((input,calls)=>{
  if(input.kind!=='ihub_input'){if(input.kind==='work')return tool('tada_route',{target_id:'branch'});questionRoutes++;return tool('tada_route',{target_id:'ihub:data'});}
  assert.equal(input.source.allow_dispatch,false);
  if(!calls.includes('ihub_read'))return tool('ihub_read',{op:'task',id:input.source.parent.task_id});
  return tool('ihub_yield',{state:'completed',summary:answer});
 });
 try{
  f.request('direct','Direct branch');await f.until(()=>f.received.some(d=>d.reply_to_message_id));await f.until(()=>f.store.list()[0]?.status==='completed');
  const job=f.store.list()[0];assert.equal(job.revision,1);assert.equal(f.store.count(),1);assert(questionRoutes>=1);
  assert(f.received.some(d=>d.message===answer&&d.reply_to_message_id));assert.equal(f.router.ihubForTask(job.id),undefined);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM ihub_handoffs').get()!.n,0);assert.equal(f.store.db.prepare('SELECT count(*) n FROM ihub_operations').get()!.n,0);
 }finally{await f.close();}
});
function parseTarget(value:unknown){return JSON.parse(String(value));}
