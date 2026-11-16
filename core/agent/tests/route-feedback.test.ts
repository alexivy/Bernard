import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {routeFeedback,type RouteFeedbackRow} from '../runtime/route-feedback.ts';
import {TeamMessages} from '../runtime/team-messages.ts';
import {TaskStore} from '../src/store.ts';
import {Router} from '../src/router.ts';

const origin={role:'front',project:'synthetic',channel:'feishu:synthetic',notification_policy:'final_only'};
const row=(result:unknown,error:string|null=null):RouteFeedbackRow=>({id:'synthetic-route',result:JSON.stringify(result),error});

test('a blocked empty route reaches main with its explicit reason and original bound source',()=>{
 const feedback=routeFeedback(row({tasks:[],no_action:{kind:'blocked',reason:'Synthetic dependency unavailable.'},summary:'not the outcome'},'Synthetic dependency unavailable.'),origin)!;
 assert(feedback);assert.match(feedback.message,/未安排任何任务动作/);assert.match(feedback.message,/Synthetic dependency unavailable/);
 assert(!feedback.message.includes('not the outcome'));assert.equal(feedback.origin,origin);
 assert.equal(feedback.dispatch_class,'internal_bound');assert.deepEqual(feedback.trusted_target,{target_kind:'main',target_id:'main'});
 assert.equal(feedback.kind,'control_fault');
});

test('a deliberate no-action decision and a question are returned to main for communication',()=>{
 const noAction=routeFeedback(row({tasks:[],no_action:{kind:'not_needed',reason:'The requested change is already present.'}}),origin)!;
 assert.match(noAction.message,/无需安排任务动作/);assert.match(noAction.message,/already present/);
 const question=routeFeedback(row({tasks:[],question:'Which synthetic project do you mean?'}),origin)!;
 assert.match(question.message,/Which synthetic project/);assert.equal(question.origin.notification_policy,'final_only');
});

test('routine accepted work and arbitrary summary prose do not produce a route feedback message',()=>{
 assert.equal(routeFeedback(row({tasks:[{id:'synthetic-task'}],summary:'accepted'}),origin),undefined);
 assert.equal(routeFeedback(row({tasks:[],summary:'blocked executor_binding_required failure'}),origin),undefined);
});

test('per-operation admission faults keep their existing notification rather than adding another',()=>{
 assert.equal(routeFeedback(row({tasks:[],admission_errors:[{id:'synthetic-op',error:'synthetic failure'}]},'synthetic failure'),origin),undefined);
 const general=routeFeedback(row({tasks:[]},'router_submission_required'),origin)!;
 assert.match(general.message,/router_submission_required/);assert.match(general.message,/尚未确认执行/);
});

test('missing, non-front, unbound, and A2A origins cannot be redirected to main',()=>{
 const blocked=row({tasks:[],no_action:{kind:'blocked',reason:'synthetic block'}},'synthetic block');
 for(const source of [undefined,{...origin,role:'a2a'},{...origin,role:'worker'},{...origin,project:''},{...origin,channel:''},{...origin,channel:'a2a:synthetic'}])
  assert.equal(routeFeedback(blocked,source),undefined);
});

test('a general route error uses the standard credential redaction before entering the message ledger',()=>{
 const feedback=routeFeedback(row({},'synthetic provider rejected Bearer synthetic-credential-value'),origin)!;
 assert(!feedback.message.includes('synthetic-credential-value'));assert.match(feedback.message,/Bearer \[redacted\]/);
});

function fixture(){
 const root=mkdtempSync(join(tmpdir(),'route-feedback-')),store=new TaskStore(join(root,'tasks.sqlite'),root,root),messages=new TeamMessages(store.db);
 // No model is needed to exercise the durable route-to-message boundary.
 const router=new (Router as any)({store},()=>{},{} as any,()=>{}) as Router;
 store.db.prepare('INSERT INTO route_origins VALUES(?,?)').run('synthetic-route',JSON.stringify(origin));
 store.db.prepare("INSERT INTO routes(id,request,context,status,result,error) VALUES(?,'synthetic request','','failed',?,?)")
  .run('synthetic-route',JSON.stringify({tasks:[],no_action:{kind:'blocked',reason:'synthetic block'}}),'synthetic block');
 const pending=()=>Number(store.db.prepare('SELECT notified FROM routes WHERE id=?').get('synthetic-route')!.notified);
 const deliver=(accept:(message:ReturnType<typeof routeFeedback>)=>void)=>router.deliver(r=>{
  const source=store.db.prepare('SELECT origin FROM route_origins WHERE route_id=?').get(r.id)!;
  const feedback=routeFeedback(r,JSON.parse(String(source.origin)));if(feedback)accept(feedback);
 });
 return {store,messages,router,pending,deliver};
}

test('failure before durable notification acceptance retains the route for retry',()=>{
 const f=fixture();try{
  assert.throws(()=>f.deliver(()=>{throw Error('synthetic write failure');}),/synthetic write failure/);
  assert.equal(f.pending(),0);assert.equal(f.store.db.prepare('SELECT count(*) n FROM team_messages').get()!.n,0);
  f.deliver(message=>{f.messages.accept(message!);});assert.equal(f.pending(),1);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM team_messages').get()!.n,1);
 }finally{f.store.close();}
});

test('an uncertain notification acknowledgement reuses the same persisted message on retry',()=>{
 const f=fixture();try{
  assert.throws(()=>f.deliver(message=>{f.messages.accept(message!);throw Error('synthetic acknowledgement lost');}),/acknowledgement lost/);
  assert.equal(f.pending(),0);assert.equal(f.store.db.prepare('SELECT count(*) n FROM team_messages').get()!.n,1);
  f.deliver(message=>{f.messages.accept(message!);});assert.equal(f.pending(),1);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM team_messages').get()!.n,1);
  const saved=f.store.db.prepare('SELECT dispatch_class,trusted_target,origin FROM team_messages').get()!;
  assert.equal(saved.dispatch_class,'internal_bound');assert.deepEqual(JSON.parse(String(saved.trusted_target)),{target_kind:'main',target_id:'main'});
  assert.deepEqual(JSON.parse(String(saved.origin)),origin);
 }finally{f.store.close();}
});
