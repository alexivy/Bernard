import {mockMainPublication} from './mock-main-publication.ts';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer,createConnection,type Socket} from 'node:net';
import {createInterface} from 'node:readline';
import {MainIngress} from '../runtime/main-ingress.ts';
import type {MainRunner,Frame} from '../runtime/main-pi.ts';
import {TaskStore} from '../src/store.ts';
import {NativeInteractions} from '../runtime/native-interactions.ts';

const token='synthetic-catalog-ingress-token-123456';
const catalog='webchat:bernard',subject='a'.repeat(64);
const routes=[{channel:catalog,origin:catalog,delivery:'catalog' as const},{channel:'feishu:owner',origin:'feishu:owner'},{channel:'bridge:web:synthetic',origin:'bridge:web:synthetic'}];
async function until(check:()=>boolean){
 const deadline=Date.now()+5000;
 while(!check()){if(Date.now()>deadline)throw Error('catalog delivery test deadline');await new Promise(resolve=>setTimeout(resolve,5));}
}
class Runner implements MainRunner{
 calls:Frame[]=[];
 gate?:Promise<void>;
 error?:Error;
 onRun?:()=>void;publish!:(text:string)=>string;
 async state(){return {sessionId:'synthetic-catalog-main'};}
 async control(){return {data:{}};}
 async run(command:Frame,event:(frame:Frame)=>void){
  this.calls.push(command);event({type:'agent_start'});
  await this.gate;
  if(this.error)throw this.error;
  this.onRun?.();
  const text='Synthetic approved text';
  event({type:'agent_end',messages:[{role:'assistant',content:[{type:'text',text}],stopReason:'stop'}]});
  return this.publish(text);
 }
 async close(){}
}
async function fixture(){
 const root=mkdtempSync(join(tmpdir(),'bernard-main-catalog-')),db=new DatabaseSync(join(root,'tasks.sqlite')),runner=new Runner();
 const clients:Socket[]=[],external:{route:string;message:string}[]=[];
 let ingress:MainIngress;
 let binding:{id:string;token:string};
 runner.publish=text=>mockMainPublication(ingress,binding,text);
 const options=()=>({db,root,token,project:'synthetic',routes,runner,webInput:{authority:()=>({subject})},
  prepare:(_route:unknown,_prompt:string,next:{id:string;execution:{id:string;token:string}})=>{binding=next.execution;ingress.executionContexts.assembled(next.id,'synthetic-catalog-main','native:'+next.id,true);},
  validatePrompt:(id:string)=>({ok:true,session_id:'synthetic-catalog-main',turn_id:'native:'+id}),
  deliver:async(route:string,message:string)=>{external.push({route,message});},
 });
 ingress=new MainIngress(options());
 const filename=join(root,'broker.sock'),server=createServer(socket=>{
  const lines=createInterface({input:socket});
  lines.once('line',line=>{lines.close();ingress.attach(socket,JSON.parse(line));});
 });
 await new Promise<void>(resolve=>server.listen(filename,resolve));
 async function peer(channel=catalog,hello:Frame={}){
  const socket=createConnection(filename),frames:Frame[]=[];clients.push(socket);
  createInterface({input:socket}).on('line',line=>frames.push(JSON.parse(line)));
  await new Promise<void>(resolve=>socket.once('connect',resolve));
  socket.write(JSON.stringify({op:'conversation',version:1,project:'synthetic',channel,token,...hello})+'\n');
  await until(()=>frames.length>0);
  async function submit(id=randomUUID(),text='Synthetic catalog input'){
   const command=randomUUID();socket.write(JSON.stringify({id:command,method:'submit',params:{request_id:id,text,...(channel===catalog?{subject}:{})}})+'\n');
   await until(()=>frames.some(frame=>frame.id===command));
   return frames.find(frame=>frame.id===command)!;
  }
  return {socket,frames,submit};
 }
 async function bindTask(task:string,revision=1){
  const owner=await peer(),parent=randomUUID();assert.equal((await owner.submit(parent)).ok,true);
  await until(()=>ingress.status(parent)?.status==='delivered');owner.socket.destroy();
  db.prepare('INSERT INTO execution_tasks(context_id,task_id,revision) VALUES(?,?,?)').run(parent,task,revision);
 }
 return {root,db,runner,external,peer,bindTask,get ingress(){return ingress;},get binding(){return binding;},
  async reopen(){await ingress.close();ingress=new MainIngress(options());ingress.kick();},
  async close(){await ingress.close();for(const socket of clients)socket.destroy();await new Promise<void>(resolve=>server.close(()=>resolve()));db.close();},
 };
}

test('catalog background approval completes without a frontend or Connect while legacy routes still deliver',async()=>{
 const f=await fixture();try{
  const task=randomUUID();await f.bindTask(task);
  const ack=f.ingress.enqueue({task_id:task,task_revision:1,notification_id:'catalog-background',project:'synthetic',session_key:catalog,kind:'failed',message:'Synthetic branch failure'});
  await until(()=>f.ingress.status(ack.event_id)?.status==='delivered');
  const row=f.ingress.status(ack.event_id)!;
  assert(Number(row.approved)>0);assert.equal(row.attempts,0);
  assert.deepEqual(JSON.parse(row.payload).delivered,['text']);
  assert.match(f.runner.calls.at(-1)!.message,/独立 Webchat/);assert.match(f.runner.calls.at(-1)!.message,/不发送通用附件/);
  assert.equal(f.external.length,0);
  for(const channel of ['feishu:owner','bridge:web:synthetic']){
   const legacy=f.ingress.enqueue({notification_id:channel,project:'synthetic',session_key:channel,kind:'completed',message:'Synthetic legacy result'});
   await until(()=>f.ingress.status(legacy.event_id)?.status==='delivered');
  }
  assert.deepEqual(f.external.map(item=>item.route),['feishu:owner','bridge:web:synthetic']);
  assert.equal(f.db.prepare("SELECT count(*) n FROM team_messages WHERE kind='control_fault'").get()!.n,0);
 }finally{await f.close();}
});

test('catalog input survives a disconnected frontend and duplicate UUID without external delivery',async()=>{
 const f=await fixture();try{
  let release!:()=>void;f.runner.gate=new Promise<void>(resolve=>release=resolve);
  const peer=await f.peer(),id=randomUUID(),receipt=await peer.submit(id);
  assert.equal(receipt.ok,true);assert.equal(receipt.data.delivery,'deferred');
  await until(()=>f.runner.calls.length===1);peer.socket.destroy();release();
  await until(()=>f.ingress.status(id)?.status==='delivered');
  assert.equal(JSON.parse(f.ingress.status(id)!.payload).reply_mode,'deferred');
  const reconnect=await f.peer(),duplicate=await reconnect.submit(id);
  assert.equal(duplicate.data.duplicate,true);assert.equal(f.runner.calls.length,1);assert.equal(f.external.length,0);
  assert.equal(f.db.prepare("SELECT count(*) n FROM main_turns WHERE approved>0").get()!.n,1);
 }finally{await f.close();}
});

test('team background results retain the independent catalog origin after another frontend is used',async()=>{
 const f=await fixture();try{
  const peer=await f.peer('bridge:web:synthetic');await peer.submit();
  await until(()=>peer.frames.some(frame=>frame.event==='turn.settled'));
  const message=f.ingress.team.accept({producer_key:'synthetic-catalog-team',sender_kind:'broker',origin:{role:'front',project:'synthetic',channel:catalog},kind:'failed',background:'Synthetic task context',message:'Synthetic native task failure'});
  const plan=f.ingress.team.acceptPlan(message,{deliveries:[{target_kind:'main',target_id:'main',background:'Synthetic task context',message:'Synthetic native task failure'}],task_actions:[]},'bound',{});
  const delivery=f.db.prepare('SELECT * FROM team_deliveries WHERE plan_id=?').get(plan)!;
  const ack=f.ingress.enqueueTeam(delivery,f.ingress.team.get(message));
  await until(()=>f.ingress.status(ack.event_id)?.status==='suppressed');
  assert.equal(f.ingress.status(ack.event_id)?.route,catalog);
  assert.equal(f.external.length,0);
  assert.deepEqual(JSON.parse(f.ingress.status(ack.event_id)!.payload).delivery_ids,[delivery.delivery_id]);
 }finally{await f.close();}
});

test('native requests reach catalog and main resolves them via origin-bound resolveFromMain',async()=>{
 const f=await fixture(),store=new TaskStore(join(f.root,'tasks.sqlite'),f.root,join(f.root,'branch'));
 const interactions=new NativeInteractions(store,f.root),signal=new AbortController();
 try{
  const origin={role:'front',project:'synthetic',channel:catalog};
  const [job]=store.dispatch([{op:'start',title:'Synthetic native approval',instruction:'Synthetic',executor:'native'}]);
  store.claim(job.id,job.revision);store.setSession(job.id,'native:catalog-session');
  store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job.id,JSON.stringify(origin));
  await f.bindTask(job.id,job.revision);
  let notice:Frame|undefined,eventId='';
  interactions.setNotifier(value=>{notice=value;const ack=f.ingress.enqueue(value);eventId=ack.event_id;return ack;},candidate=>{
   const route=f.ingress.route(candidate.channel);
   return candidate.role==='front'&&f.ingress.accepts(candidate.project,candidate.channel)&&route&&route.channel!=='internal:main'?{...candidate,channel:route.origin}:undefined;
  });
  let resolved=false;
  const pending=interactions.request(job,{executor:'native',sessionRef:'native:catalog-session',kind:'input',summary:'Synthetic owner question',choices:[{id:'answer',label:'Answer'}],signal:signal.signal}).then(value=>{resolved=true;return value;});
  await until(()=>!!eventId&&f.ingress.status(eventId)?.status==='delivered');
  assert.equal(notice!.session_key,catalog);assert.equal(f.external.length,0);assert.equal(resolved,false);
  const [item]=interactions.listPending(origin);
  assert.ok(item);
  assert.deepEqual(interactions.resolveFromMain({...origin,channel:'bridge:web:synthetic'},{interaction_id:item.interaction_id,decision:'answer'}),{accepted:false,reason:'wrong_origin'});
  assert.equal(resolved,false);
  interactions.resolveFromMain(origin,{interaction_id:item.interaction_id,decision:'answer',payload:{answers:{synthetic:'yes'}}});
  assert.deepEqual(await pending,{decision:'answer',payload:{answers:{synthetic:'yes'}}});
  assert.equal(store.db.prepare('SELECT status FROM native_interactions').get()!.status,'responded');
  assert.equal(store.get(job.id)!.status,'running');assert.equal(f.external.length,0);
 }finally{interactions.close();await f.close();store.db.close();}
});

test('a peer cannot turn an existing Connect route into catalog delivery through its hello',async()=>{
 const f=await fixture();try{
  const peer=await f.peer('bridge:web:synthetic',{delivery:'catalog'}),receipt=await peer.submit();
  assert.equal(receipt.data.delivery,'stream');
  await until(()=>peer.frames.some(frame=>frame.event==='turn.settled'));
  const ack=f.ingress.enqueue({notification_id:'after-forged-hello',project:'synthetic',session_key:'bridge:web:synthetic',kind:'completed',message:'Synthetic background'});
  await until(()=>f.ingress.status(ack.event_id)?.status==='delivered');
  assert.deepEqual(f.external.map(item=>item.route),['bridge:web:synthetic']);
 }finally{await f.close();}
});

test('restart recovers catalog text and unstarted input but never replays uncertain execution',async()=>{
 const f=await fixture();try{
  await f.ingress.close();
  const insert=f.db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created,approved) VALUES(?,?,'user',?,?,?,?)");
  insert.run('uncertain',catalog,JSON.stringify({type:'prompt',message:'never replay',reply_mode:'deferred'}),'running',1,0);
  insert.run('unstarted',catalog,JSON.stringify({type:'prompt',message:'run once',reply_mode:'deferred'}),'pending',2,0);
  for(const [index,status] of ['decided','sending'].entries())insert.run('approved-'+status,catalog,JSON.stringify({decision:{send:true,message:'Synthetic saved approval',attachment_ids:[]},delivered:[]} ),status,3+index,1+index);
  await f.reopen();
  await until(()=>f.ingress.status('unstarted')?.status==='delivered'&&f.ingress.status('approved-sending')?.status==='delivered');
  assert.equal(f.ingress.status('uncertain')?.status,'failed');
  assert.equal(f.ingress.status('uncertain:failure')?.status,'delivered');
  assert.match(JSON.parse(f.ingress.status('uncertain:failure')!.payload).decision.message,/服务中断/);
  assert.equal(f.ingress.status('approved-decided')?.status,'delivered');
  assert.equal(f.runner.calls.length,1);assert.equal(f.runner.calls[0].message.includes('run once'),true);assert.equal(f.external.length,0);
  await f.reopen();
  assert.equal(f.db.prepare("SELECT count(*) n FROM main_turns WHERE id='uncertain:failure'").get()!.n,1);assert.equal(f.runner.calls.length,1);
 }finally{await f.close();}
});

test('catalog inference failures persist one neutral reply without Connect retries or extra review',async()=>{
 const f=await fixture();try{
  f.runner.error=Error('Request timed out.');
  const peer=await f.peer(),id=randomUUID();await peer.submit(id);
  await until(()=>f.ingress.status(id+':failure')?.status==='delivered');
  assert.equal(f.ingress.status(id)?.status,'failed');
  const failed=f.ingress.status(id+':failure')!;
  assert.match(JSON.parse(failed.payload).decision.message,/模型请求超时/);assert.deepEqual(JSON.parse(failed.payload).delivered,['text']);
  assert.equal(failed.attempts,0);assert.equal(f.external.length,0);assert.equal(f.runner.calls.length,1);
  assert.equal(f.db.prepare("SELECT count(*) n FROM team_messages WHERE kind='control_fault'").get()!.n,0);
 }finally{await f.close();}
});

test('catalog rejects output attachments rather than dropping them or forwarding them to Connect',async()=>{
 const f=await fixture();try{
  const filename=join(f.root,'synthetic.txt');writeFileSync(filename,'Synthetic attachment');
  const task=randomUUID();await f.bindTask(task);
  const ack=f.ingress.enqueue({task_id:task,task_revision:1,notification_id:'catalog-attachment',project:'synthetic',session_key:catalog,kind:'completed',message:'Synthetic result',attachments:[{kind:'file',path:filename}]});
  const attachment=JSON.parse(f.ingress.status(ack.event_id)!.payload).notice.attachments[0];
  let rejected=false;
  f.runner.onRun=()=>{assert.throws(()=>f.ingress.stageActions(f.binding,{attachment_ids:[attachment.id]}),/main_catalog_attachments_unsupported/);rejected=true;};
  await until(()=>f.ingress.status(ack.event_id)?.status==='delivered');
  assert.equal(rejected,true);assert.deepEqual(JSON.parse(f.ingress.status(ack.event_id)!.payload).decision.attachment_ids,[]);assert.equal(f.external.length,0);
  await f.ingress.close();
  f.db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created,approved) VALUES('old-attachment',?,'review',?,'decided',1,99)").run(catalog,JSON.stringify({decision:{send:true,message:'Synthetic saved attachment',attachment_ids:[attachment.id]},delivered:[]}));
  f.runner.onRun=undefined;await f.reopen();
  await until(()=>f.ingress.status('old-attachment')?.status==='failed');
  assert.equal(f.ingress.status('old-attachment')?.error,'main_catalog_attachments_unsupported');assert.equal(f.external.length,0);
 }finally{await f.close();}
});
