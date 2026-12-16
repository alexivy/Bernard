import {mockMainPublication} from './mock-main-publication.ts';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,writeFileSync,readFileSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer,createConnection} from 'node:net';
import {createInterface} from 'node:readline';
import {spawn,type ChildProcess} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {MainIngress,type MainNotice} from '../runtime/main-ingress.ts';
import type {MainRunner,Frame} from '../runtime/main-pi.ts';
import {TaskStore} from '../src/store.ts';
import {NativeInteractions} from '../runtime/native-interactions.ts';
import {installTeamMessaging} from '../runtime/team-messages.ts';
import {foldSettledTurn} from '../src/main-context/fold.ts';

const token='synthetic-main-ingress-token-123456';
const wait=async(fn:()=>boolean)=>{const end=Date.now()+5000;while(!fn()){if(Date.now()>end)throw Error('test deadline');await new Promise(r=>setTimeout(r,10));}};
class Runner implements MainRunner {
 calls:Frame[]=[];commands:Frame[]=[];history:string[]=[];active=0;maximum=0;gate?:()=>Promise<void>;ui=false;userReply?:string|null;publish?:(text:string|null)=>void;
 reply:string|null='approved';actions:Frame={};stage?:(actions:Frame)=>void;
 async state(){return {sessionId:'synthetic-unique-main',sessionFile:'/synthetic/main.jsonl'};}
 async control(c:Frame){this.commands.push(c);return {data:{}};}
 async run(c:Frame,event:(e:Frame)=>void){
  this.calls.push(c);this.maximum=Math.max(this.maximum,++this.active);
  try{
   event({type:'agent_start'});
   event({type:'extension_ui_request',id:'internal-status',method:'notify',message:'private-tool-result'});
   if(this.ui)event({type:'extension_ui_request',id:'synthetic-confirm',method:'confirm',title:'synthetic permission'});
   if(this.gate)await this.gate();
   this.stage?.(this.actions);
   const text=c.message.includes('[BERNARD_MAIN_EVENT]')?this.reply:this.userReply!==undefined?this.userReply:this.history.concat(c.message).join('|');
   if(!c.message.includes('[BERNARD_MAIN_EVENT]'))this.history.push(c.message);
   event({type:'message_update',assistantMessageEvent:{type:'thinking_delta',delta:'private-thinking'}});
   event({type:'tool_execution_end',result:'private-tool-result'});
   event({type:'agent_end',messages:[{role:'toolResult',content:[{type:'text',text:'private-tool-result'}]},{role:'assistant',content:[{type:'thinking',thinking:'private-thinking'},{type:'text',text}],stopReason:'stop'}]});
   this.publish?.(text);event({type:'agent_settled'});return text??'';
  }finally{this.active--;}
 }
 async close(){}
}
async function fixture(aliases=false,extra:Partial<ConstructorParameters<typeof MainIngress>[0]>={}){
 const root=mkdtempSync(join(tmpdir(),'bernard-main-unit-')),db=new DatabaseSync(join(root,'test.sqlite')),runner=new Runner();
 const delivered:{route:string;message:string;attachments:Frame[]}[]=[],prepared:{origin:string;prompt:string}[]=[];
 installTeamMessaging(db);
 let failDelivery=false,deliveryGate:((route:string,message:string,attachments:Frame[])=>Promise<void>)|undefined,isCurrent=(_notice:MainNotice)=>true;
 const ingress=new MainIngress({db,root,token,project:'synthetic',routes:[{channel:'feishu:owner',origin:'feishu:owner'},{channel:'bridge:web-admin:synthetic',origin:'bridge:web:synthetic'},...(aliases?[{channel:'bridge:web:synthetic',origin:'bridge:web:synthetic'}]:[])],runner,
  current:n=>isCurrent(n),prepare:(route,prompt)=>prepared.push({origin:route.origin,prompt}),deliver:async(route,message,attachments)=>{if(failDelivery)throw Error('offline');await deliveryGate?.(route,message,attachments);delivered.push({route,message,attachments});},...extra});
 const bindMockPublisher=(target:MainIngress)=>{runner.publish=text=>{
  const row=db.prepare("SELECT c.id,c.token FROM execution_contexts c JOIN main_turns t ON t.id=c.id WHERE t.status='running'").get()!;
  const binding={id:String(row.id),token:String(row.token)};target.executionContexts.assembled(binding.id,'synthetic-unique-main','native-turn',true);
  mockMainPublication(target,binding,text);
 };};
 if(!extra.validatePrompt)bindMockPublisher(ingress);
 runner.stage=actions=>{
  if(!Object.keys(actions).length)return;
  const row=db.prepare("SELECT c.id,c.token FROM execution_contexts c JOIN main_turns t ON t.id=c.id WHERE t.status='running'").get()!;
  ingress.executionContexts.assembled(String(row.id),'synthetic-unique-main','native-turn',true);
  ingress.stageActions({id:String(row.id),token:String(row.token)},actions);
 };
 const socket=join(root,'broker.sock');
 const server=createServer(s=>{const first=createInterface({input:s});first.once('line',line=>{first.close();ingress.attach(s,JSON.parse(line));});});
 await new Promise<void>(r=>server.listen(socket,r));
 const clients:{destroy:()=>unknown}[]=[],processes:ChildProcess[]=[];
 async function peer(channel:string,cap=token,generic:boolean|'pcon'=false,stream=false,deferred=false){
  if(generic==='pcon'){
   const adapter=fileURLToPath(new URL('../bin/pi-connect-adapter.mjs',import.meta.url));
   const child=spawn(process.execPath,[adapter],{cwd:root,env:{...process.env,BERNARD_AGENT_STATE:root,CC_PROJECT:'synthetic',CC_SESSION_KEY:channel,BERNARD_MAIN_INGRESS_TOKEN:cap},stdio:['pipe','pipe','pipe']});
   processes.push(child);const handle={destroy:()=>child.kill('SIGTERM')};clients.push(handle);
   const frames:Frame[]=[];let errors='';child.stderr.on('data',b=>errors+=b);
   createInterface({input:child.stdout}).on('line',line=>frames.push(JSON.parse(line)));
   child.stdin.write(JSON.stringify({id:'fixture-ready',type:'get_state'})+'\n');
   await wait(()=>{if(child.exitCode!==null)throw Error(errors||'adapter exited');return frames.some(x=>x.id==='fixture-ready');});frames.length=0;
   return {frames,send:(c:Frame)=>child.stdin.write(JSON.stringify(c)+'\n'),socket:handle};
  }
  const methods:Record<string,string>={get_state:'state',prompt:'submit',abort:'cancel',extension_ui_response:'respond'};
  const commands=new Map();
  const s=createConnection(socket);clients.push(s);const frames:Frame[]=[];createInterface({input:s}).on('line',line=>{
   const f=JSON.parse(line);
   if(generic){frames.push(f);return;}
   if(f.kind==='response'){frames.push({type:'response',id:f.id,command:commands.get(f.id),success:f.ok,data:f.data,error:f.error});return;}
   const type=({'turn.started':'agent_start','turn.settled':'agent_settled','assistant.completed':'agent_end','interaction.requested':'extension_ui_request'} as Record<string,string>)[f.event];
   frames.push(type==='agent_end'?{type,messages:[{role:'assistant',content:[{type:'text',text:f.text}],errorMessage:f.error,stopReason:f.failed?'error':'stop'}]}:
    type==='extension_ui_request'?{type,id:f.interaction_id,method:f.interaction,...f.detail}:{...f,type});
  });
  await new Promise(r=>s.once('connect',r));s.write(JSON.stringify({op:'conversation',version:1,project:'synthetic',channel,token:cap,...(stream?{stream:'main.v1'}:{}),...(deferred?{delivery:'deferred'}:{})})+'\n');
  await wait(()=>frames.length>0);
  return {frames,send:(c:Frame)=>{commands.set(c.id,c.type);return s.write(JSON.stringify(generic?c:{id:c.id,method:methods[c.type],params:{text:c.message,interaction_id:c.id,value:c.value,cancelled:c.cancelled}})+'\n');},socket:s};
 }
 return {root,db,runner,ingress,bindMockPublisher,delivered,prepared,peer,gateDelivery:(gate:typeof deliveryGate)=>{deliveryGate=gate;},current:(check:typeof isCurrent)=>{isCurrent=check;},fail:(value:boolean)=>{failDelivery=value;},close:async()=>{await ingress.close();clients.forEach(s=>s.destroy());await new Promise<void>(r=>server.close(()=>r()));await Promise.all(processes.map(p=>p.exitCode!==null||p.signalCode!==null?undefined:new Promise(r=>p.once('exit',r))));db.close();}};
}
const notice=(extra:Partial<MainNotice>={}):MainNotice=>({project:'synthetic',session_key:'feishu:owner',notification_id:'n1',message:'internal-facts',kind:'completed',...extra});

test('catalog ingress fingerprints real POST before ledger reuse and dispatches exact opaque selection once',async()=>{
 const channel='webchat:bernard',f=await fixture(false,{routes:[{channel,origin:channel,delivery:'catalog'}]});
 try{
  const peer=await f.peer(channel,token,true);
  peer.frames.length=0;
  peer.send({id:'doc-import',method:'documents',params:{input:{op:'import',requestId:'323e4567-e89b-42d3-a456-426614174000',markdown:{name:'Stable.md',base64:Buffer.from('# Stable').toString('base64')},images:[],pathMappings:[]}}});
  await wait(()=>peer.frames.some(frame=>frame.kind==='response'&&frame.id==='doc-import'));
  const imported=peer.frames.find(frame=>frame.id==='doc-import')!;assert.equal(imported.ok,true,JSON.stringify(imported));assert.equal(imported.data.revision,1);
  const documentId=imported.data.documentId;peer.send({id:'doc-get',method:'documents',params:{input:{op:'get',documentId,revision:1}}});await wait(()=>peer.frames.some(frame=>frame.id==='doc-get'));const selectionToken=peer.frames.find(frame=>frame.id==='doc-get')!.data.selectionToken,requestId='123e4567-e89b-42d3-a456-426614174000',post={request_id:requestId,text:'review saved',messageAttachments:[],readingSelection:{selectionToken,editorSessionId:null},draftSnapshotCandidate:null};
  peer.send({id:'saved-selection',method:'submit',params:post});await wait(()=>peer.frames.some(frame=>frame.kind==='response'&&frame.id==='saved-selection'));assert.equal(peer.frames.find(frame=>frame.id==='saved-selection')!.ok,true);
  const payload=JSON.parse(String(f.db.prepare('SELECT payload FROM main_turns WHERE id=?').get(requestId)!.payload));assert.deepEqual(payload.readingContext,{kind:'document',documentId,revision:1,title:'Stable',viewMode:'reading'});await wait(()=>f.db.prepare('SELECT settlement_status FROM reading_context_calls WHERE request_id=?').get(requestId)?.settlement_status==='committed');const calls=f.runner.calls.length;
  peer.send({id:'changed-duplicate',method:'submit',params:{...post,text:'changed'}});await wait(()=>peer.frames.some(frame=>frame.id==='changed-duplicate'));assert.deepEqual(peer.frames.find(frame=>frame.id==='changed-duplicate'),{kind:'response',id:'changed-duplicate',ok:false,error:'MESSAGE_REQUEST_PAYLOAD_MISMATCH'});assert.equal(f.runner.calls.length,calls);
  peer.send({id:'message-query',method:'message_request',params:{action:'query',request_id:requestId}});await wait(()=>peer.frames.some(frame=>frame.id==='message-query'));assert.equal(peer.frames.find(frame=>frame.id==='message-query')!.data.receiptStatus,'committed');
  peer.send({id:'canonical-rejected',method:'submit',params:{request_id:'223e4567-e89b-42d3-a456-426614174000',text:'draft',messageAttachments:[],readingSelection:{selectionToken,kind:'document'},draftSnapshotCandidate:null}});await wait(()=>peer.frames.some(frame=>frame.id==='canonical-rejected'));assert.equal(peer.frames.find(frame=>frame.id==='canonical-rejected')!.error,'READING_CONTEXT_EXACT_REVISION_REQUIRED');
 }finally{await f.close();}
});

function activeBinding(f:Awaited<ReturnType<typeof fixture>>){
 const row=f.db.prepare("SELECT c.id,c.token FROM execution_contexts c JOIN main_turns t ON t.id=c.id WHERE t.status='running'").get()!;
 f.ingress.executionContexts.assembled(String(row.id),'synthetic-unique-main','native-turn',true);
 return {id:String(row.id),token:String(row.token)};
}
test('Branch control requires the live authenticated user turn and rejects review turns',async()=>{
 const f=await fixture();let checked=0;
 const task_id='01234567-89ab-cdef-0123-456789abcdef',expected_revision=7;
 const request={task_id,expected_revision};
 try{
  f.runner.reply=null;
  f.runner.stage=()=>{
   const binding=activeBinding(f),row=f.db.prepare('SELECT kind FROM main_turns WHERE id=?').get(binding.id)!;
   if(row.kind==='review'){
    assert.throws(()=>f.ingress.branchControlOrigin(binding,{...request,status_only:true}),/main_user_turn_required/);
    assert.throws(()=>f.ingress.branchControlOrigin(binding,request),/main_user_turn_required/);
   }else{
    assert.equal(f.ingress.branchControlOrigin(binding,request).channel,'feishu:owner');
    assert.equal(f.ingress.branchControlOrigin(binding,{...request,operation:'cancel'}).channel,'feishu:owner');
    assert.equal(f.ingress.branchControlOrigin(binding,{...request,status_only:true}).channel,'feishu:owner');
    assert.throws(()=>f.ingress.stageActions(binding,{team_messages:[{background:'Synthetic request',message:'Pause a branch',work:{operation:'pause',instruction:'Pause a branch'}}]}),/requires_exact_target/);
   }
   checked++;
  };
  const peer=await f.peer('feishu:owner');
  peer.send({id:'natural-pause',type:'prompt',message:'帮我暂停那个任务'});await wait(()=>checked===1);
  f.ingress.enqueue(notice());await wait(()=>checked===2);
 }finally{await f.close();}
});

function unboundReview(f:Awaited<ReturnType<typeof fixture>>,attachments:Frame[]=[]){
 const team=f.ingress.team;
 const id=team.accept({producer_key:'synthetic-unbound',sender_kind:'broker',origin:{role:'front',project:'',channel:''},kind:'notice',background:'Synthetic unknown source',message:'Synthetic facts',attachments});
 const plan=team.acceptPlan(id,{deliveries:[{target_kind:'main',target_id:'main',background:'Synthetic unknown source',message:'Synthetic facts',attachments}],task_actions:[]},'bound',{});
 const delivery=f.db.prepare('SELECT * FROM team_deliveries WHERE plan_id=?').get(plan)!;
 return f.ingress.enqueueTeam(delivery,team.get(id));
}

test('unbound review suppresses native text but rejects external attachments without creating another unbound fault',async()=>{
 for(const attachment of [false,true]){
  const f=await fixture();try{
   const file=join(f.root,'internal-only.txt');writeFileSync(file,'Synthetic internal attachment');
   const ack=unboundReview(f,attachment?[{id:'synthetic-file',kind:'file',path:file}]:[]);
   if(attachment){
    const payload=JSON.parse(String(f.ingress.status(ack.event_id)?.payload));
    f.runner.reply='';f.runner.actions={attachment_ids:[payload.notice.attachments[0].id]};
   }
   await wait(()=>f.ingress.status(ack.event_id)?.status===(attachment?'failed':'suppressed'));
   const row=f.ingress.status(ack.event_id)!;assert.equal(row.route,'internal:main');
   if(attachment)assert.equal(row.error,'main_external_route_unbound');
   else {assert(row.approved);assert.equal(row.result,null);assert.equal(JSON.parse(row.payload).decision.send,false);}
   assert.equal(f.delivered.length,0);assert.equal(f.runner.calls.length,1);
   assert.equal(f.db.prepare('SELECT count(*) n FROM main_turns').get()?.n,1);
   assert.equal(f.db.prepare("SELECT count(*) n FROM team_messages WHERE kind='control_fault'").get()?.n,0);
   assert.deepEqual(f.ingress.retry(ack.event_id),attachment?{retried:false,error:'main_turn_not_replayable'}:{retried:false});
   const prompt=f.runner.calls[0].message;
   assert.match(prompt,/本轮没有绑定外部收件渠道/);assert.match(prompt,/内部事件默认静默结算/);
   assert.equal(JSON.parse(prompt.split('\n').at(-1)).external_delivery_allowed,false);
  }finally{await f.close();}
 }
});

test('unbound review can remain silent and commit internal coordination without guessing a recipient',async()=>{
 const f=await fixture();try{
  f.runner.reply=null;f.runner.actions={team_messages:[{background:'Existing authorized work',message:'Synthetic internal coordination',target_task_id:'task-1'}]};
  const ack=unboundReview(f);await wait(()=>f.ingress.status(ack.event_id)?.status==='completed');
  assert.equal(f.delivered.length,0);assert.equal(f.runner.calls.length,1);
  const message=f.db.prepare("SELECT origin,message FROM team_messages WHERE sender_kind='main'").get()!;
  assert.equal(JSON.parse(String(message.origin)).channel,'internal:main');assert.equal(message.message,'Synthetic internal coordination');
  assert.equal(f.db.prepare("SELECT count(*) n FROM main_turns WHERE status='failed'").get()?.n,0);
 }finally{await f.close();}
});

test('answered cancelled and restarted native requests invalidate queued or previously approved notices before delivery',async()=>{
 for(const scenario of ['answered','cancelled','restarted']){
  const f=await fixture(),store=new TaskStore(join(f.root,'native-tasks.sqlite'),f.root,join(f.root,'branch'));
  const service=new NativeInteractions(store,f.root);let active=service;
  const notices:MainNotice[]=[],signal=new AbortController();
  try{
   const origin={role:'front',project:'synthetic',channel:'feishu:owner'};
   const [job]=store.dispatch([{op:'start',title:'Synthetic native request',instruction:'Synthetic',executor:'native'}]);store.claim(job.id,1);store.setSession(job.id,'native:synthetic');
   store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job.id,JSON.stringify(origin));
   service.setNotifier(notice=>{notices.push(notice);return f.ingress.enqueue(notice);},o=>f.ingress.accepts(o.project,o.channel)?o:undefined);
   f.current(notice=>!notice.notification_id.startsWith('native-interaction:')||active.isPending(notice.notification_id.slice('native-interaction:'.length)));
   if(scenario==='answered')f.fail(true);
   const pending=service.request(job,{executor:'native',sessionRef:'native:synthetic',kind:'approval',summary:'Synthetic approval',choices:[{id:'allow',label:'Allow'}],signal:signal.signal});
   const notice=notices[0];const interactionId=notice.notification_id.slice('native-interaction:'.length);
   assert(service.isPending(interactionId));
   const row=()=>f.db.prepare("SELECT * FROM main_turns WHERE json_extract(payload,'$.notice.notification_id')=?").get(notice.notification_id)!;
   if(scenario==='answered'){
    await wait(()=>Number(row().attempts)===1);
    assert.equal(service.resolveFromMain(origin,{interaction_id:interactionId,decision:'allow'}).accepted,true);await pending;
    f.fail(false);f.db.prepare('UPDATE main_turns SET due=0 WHERE id=?').run(row().id);f.ingress.kick();
   }else{
    const rejected=assert.rejects(pending,/native_interaction_/);
    if(scenario==='restarted')active=new NativeInteractions(store,f.root);
    signal.abort();await rejected;
   }
   await wait(()=>row().status==='superseded');
   assert.equal(f.delivered.length,0);assert.equal(active.isPending(interactionId),false);
   assert.equal(f.runner.calls.length,scenario==='answered'?1:0);
  }finally{service.close();if(active!==service)active.close();await f.close();store.db.close();}
 }
});

test('pcon silently settles durable submissions while main remains busy, and replies reach each origin once',async()=>{
 const f=await fixture();try{
  let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});f.runner.gate=()=>gate;f.runner.ui=true;
  const im=await f.peer('feishu:owner',token,'pcon'),web=await f.peer('bridge:web-admin:synthetic',token,'pcon');
  im.send({id:'first',type:'prompt',message:'first-async'});
  await wait(()=>im.frames.some(x=>x.type==='agent_settled'));
  assert.equal(f.runner.active,1);assert.equal(f.delivered.length,0);
  assert.equal(im.frames.find(x=>x.type==='agent_end')?.messages[0].content[0].text,'NO_REPLY');
  assert(f.db.prepare("SELECT id FROM main_turns WHERE status='running'").get());
  web.send({id:'second',type:'prompt',message:'second-async'});
  await wait(()=>web.frames.some(x=>x.type==='agent_settled'));
  im.send({id:'state',type:'get_state'});await wait(()=>im.frames.some(x=>x.id==='state'));
  assert.equal(im.frames.find(x=>x.id==='state')?.data.isStreaming,false);
  assert.equal(f.runner.calls.length,1);assert(f.runner.commands.some(c=>c.type==='extension_ui_response'&&c.cancelled));
  im.socket.destroy();release();await wait(()=>f.delivered.length===2);
  assert.equal(f.delivered[0].route,'feishu:owner');assert.equal(f.delivered[0].message,'first-async');
  assert.equal(f.delivered[1].route,'bridge:web-admin:synthetic');assert.equal(f.delivered[1].message,'first-async|second-async');
  assert.equal(im.frames.filter(x=>x.type==='agent_end').length,1);
 }finally{await f.close();}
});

test('pcon model errors are durable asynchronous deliveries and retries never rerun the prompt',async()=>{
 const f=await fixture();try{
  f.fail(true);let calls=0;
  f.runner.run=async(_command,event)=>{calls++;event({type:'agent_end',messages:[{role:'assistant',stopReason:'error',errorMessage:'Request timed out.'}]});throw Error('main_turn_failed');};
  const p=await f.peer('feishu:owner',token,'pcon');p.send({id:1,type:'prompt',message:'hello'});
  await wait(()=>p.frames.some(x=>x.type==='agent_settled'));
  await wait(()=>!!f.db.prepare("SELECT error FROM main_turns WHERE kind='reply' AND status='decided'").get()?.error);
  f.fail(false);f.db.prepare('UPDATE main_turns SET due=0').run();f.ingress.kick();
  await wait(()=>f.delivered.length===1);
  assert.match(f.delivered[0].message,/模型请求超时/);assert.equal(calls,1);
 }finally{await f.close();}
});

test('pcon parent text is a single live attempt on its bound lane, separate from final approval and restart',async()=>{
 const f=await fixture();let release!:()=>void;const gate=new Promise<void>(r=>release=r);f.runner.gate=()=>gate;f.runner.userReply='final';
 try{
  const peer=await f.peer('feishu:owner',token,'pcon');peer.send({id:1,type:'prompt',message:'owner input'});await wait(()=>f.runner.active===1);
  const binding=activeBinding(f),data={action:'parent_text',entry:'synthetic-native-id',text:'working',input_version:1};
  assert.deepEqual(await f.ingress.publishPreview(binding,data),{accepted:true});assert.deepEqual(await f.ingress.publishPreview(binding,data),{accepted:true,duplicate:true});
  assert.deepEqual(f.delivered,[{route:'feishu:owner',message:'working',attachments:[]}]);assert.equal(f.ingress.status(binding.id)?.approved,0);
  f.fail(true);assert.deepEqual(await f.ingress.publishPreview(binding,{...data,entry:'uncertain'}),{accepted:true,delivery:'unconfirmed'});f.fail(false);
  release();await wait(()=>f.delivered.length===2);assert.equal(f.delivered[1].message,'final');
  assert.throws(()=>f.ingress.publishPreview(binding,data),/execution_turn_not_ready/);
  await f.ingress.close();const after=new MainIngress({db:f.db,root:f.root,token,project:'synthetic',routes:[{channel:'feishu:owner',origin:'feishu:owner'}],runner:f.runner,prepare:()=>{},deliver:async()=>assert.fail('must never replay parent text')});
  after.kick();await new Promise(r=>setImmediate(r));assert.equal(f.runner.calls.length,1);assert.equal(f.db.prepare("SELECT count(*) AS n FROM main_turns WHERE kind='parent_text' AND approved=0 AND status='published'").get()?.n,2);await after.close();
 }finally{release();await f.close();}
});

test('restart resumes unstarted pcon input but only notifies interruption for a previously running turn',async()=>{
 const f=await fixture();try{
  await f.ingress.close();
  const insert=f.db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created) VALUES(?,'feishu:owner','user',?,?,?)");
  insert.run('in-flight',JSON.stringify({reply_mode:'deferred',message:'never-replay'}),'running',1);
  insert.run('accepted',JSON.stringify({reply_mode:'deferred',message:'run-once'}),'pending',2);
  const after=new MainIngress({db:f.db,root:f.root,token,project:'synthetic',routes:[{channel:'feishu:owner',origin:'feishu:owner'}],runner:f.runner,prepare:()=>{},deliver:async(route,message)=>{f.delivered.push({route,message,attachments:[]});}});
  f.bindMockPublisher(after);after.kick();await wait(()=>f.delivered.length===2);
  assert.equal(f.runner.calls.length,1);assert.equal(f.runner.calls[0].message,'run-once');
  assert.match(f.delivered[0].message,/服务中断/);assert.equal(f.delivered[1].message,'run-once');
  await after.close();
 }finally{await f.close();}
});

test('model timeout is shown once as a reply failure without being replaced by task uncertainty',async()=>{
 const f=await fixture();try{
  f.runner.run=async(_command,event)=>{
   event({type:'agent_start'});
   event({type:'agent_end',messages:[{role:'assistant',content:[],stopReason:'error',errorMessage:'Request timed out.'}]});
   throw Error('main_turn_failed');
  };
  const peer=await f.peer('feishu:owner');peer.send({id:'hello',type:'prompt',message:'hello'});
  await wait(()=>peer.frames.some(x=>x.type==='agent_settled'));
  const ends=peer.frames.filter(x=>x.type==='agent_end');
  assert.equal(ends.length,1);
  assert.equal(ends[0].messages[0].errorMessage,'模型请求超时，未能完成回复，请稍后重试。');
  assert.equal(f.db.prepare("SELECT status FROM main_turns WHERE kind='user'").get()?.status,'failed');
 }finally{await f.close();}
});

test('failures before an assistant error use neutral text and do not expose internal error details',async()=>{
 for(const [error,expected] of [['main_process_unavailable','回复服务暂时不可用，请稍后重试。'],['internal synthetic credential','回复中断，未能完成本次回复，请稍后重试。']]){
  const f=await fixture();try{
   f.runner.run=async()=>{throw Error(error);};
   const peer=await f.peer('feishu:owner');peer.send({id:'hello',type:'prompt',message:'hello'});
   await wait(()=>peer.frames.some(x=>x.type==='agent_settled'));
   assert.equal(peer.frames.find(x=>x.type==='agent_end')?.messages[0].errorMessage,expected);
   assert(!JSON.stringify(peer.frames).includes(error));
  }finally{await f.close();}
 }
});

test('generic conversation endpoint exposes durable receipt and neutral events without native Pi frames',async()=>{
 const f=await fixture();try{
  const peer=await f.peer('feishu:owner',token,true);
  assert.equal(peer.frames[0].kind,'ready');
  peer.send({id:'state',method:'state'});await wait(()=>peer.frames.some(x=>x.id==='state'));
  assert.equal(peer.frames.find(x=>x.id==='state')?.data.conversation_id,'synthetic-unique-main');
  const sibling=await f.peer('feishu:owner',token,true);let release!:()=>void;const gate=new Promise<void>(r=>release=r);f.runner.gate=()=>gate;
  peer.send({id:'input',method:'submit',params:{text:'generic-user-message'}});
  try{
   await wait(()=>f.runner.active===1);const binding=activeBinding(f);
   const data={action:'parent_text',entry:'first',text:'still working',input_version:1};
   await f.ingress.publishPreview(binding,data);await f.ingress.publishPreview(binding,data);
   await wait(()=>peer.frames.some(x=>x.event==='assistant.commentary'));
   assert.deepEqual(peer.frames.filter(x=>x.event==='assistant.commentary').map(x=>[x.request_id,x.text]),[[binding.id,'still working']]);
   assert(!sibling.frames.some(x=>x.event==='assistant.commentary'));assert.equal(f.delivered.length,0);
  }finally{release();}
  await wait(()=>peer.frames.some(x=>x.event==='turn.settled'));
  const receipt=peer.frames.find(x=>x.id==='input');
  assert.equal(receipt?.ok,true);assert(f.db.prepare('SELECT id FROM main_turns WHERE id=?').get(receipt?.data.request_id));
  assert.equal(peer.frames.find(x=>x.event==='assistant.completed')?.text,'generic-user-message');
  assert.equal(peer.frames.find(x=>x.event==='assistant.completed')?.request_id,receipt?.data.request_id);
  assert(!JSON.stringify(peer.frames).includes('agent_end'));assert(!JSON.stringify(peer.frames).includes('private-'));
  peer.send({id:'reset',method:'new_session'});await wait(()=>peer.frames.some(x=>x.id==='reset'));
  assert.equal(peer.frames.find(x=>x.id==='reset')?.ok,false);
 }finally{await f.close();}
});

test('Web and Feishu serialize one main and keep each turn source and reply separate',async()=>{
 const f=await fixture();try{
  let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});f.runner.gate=()=>gate;
  const im=await f.peer('feishu:owner'),web=await f.peer('bridge:web-admin:synthetic');
  im.send({id:'im',type:'prompt',message:'first-from-im'});
  await wait(()=>f.runner.calls.length===1);
  web.send({id:'web',type:'prompt',message:'then-from-web'});
  await wait(()=>web.frames.some(x=>x.type==='response'&&x.id==='web'));
  assert.equal(f.runner.calls.length,1);release();
  await wait(()=>web.frames.some(x=>x.type==='agent_settled'));
  assert.equal(f.runner.maximum,1);
  assert.deepEqual(f.prepared.map(x=>x.origin),['feishu:owner','bridge:web:synthetic']);
  const imResult=im.frames.find(x=>x.type==='agent_end'),webResult=web.frames.find(x=>x.type==='agent_end');
  assert.equal(imResult?.messages[0].content[0].text,'first-from-im');
  assert.equal(webResult?.messages[0].content[0].text,'first-from-im|then-from-web');
  assert(!JSON.stringify([...im.frames,...web.frames]).includes('private-'));
  assert.equal(f.db.prepare("SELECT count(*) n FROM main_turns WHERE status='delivered'").get()?.n,2);
 }finally{await f.close();}
});

test('main capability and explicit route are required; a queued channel cannot abort another turn',async()=>{
 const f=await fixture();try{
  assert.equal((await f.peer('feishu:owner','wrong',true)).frames[0].kind,'rejected');
  assert.equal((await f.peer('feishu:stranger',token,true)).frames[0].kind,'rejected');
  let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});f.runner.gate=()=>gate;
  const im=await f.peer('feishu:owner'),web=await f.peer('bridge:web-admin:synthetic');
  im.send({id:1,type:'prompt',message:'im-running'});await wait(()=>f.runner.active===1);
  web.send({id:2,type:'prompt',message:'web-queued'});await wait(()=>web.frames.some(x=>x.id===2));
  web.send({id:3,type:'abort'});await wait(()=>web.frames.some(x=>x.id===3));
  assert.equal(f.runner.commands.length,0);release();await wait(()=>f.runner.active===0);
  assert.equal(f.runner.calls.length,1);
 }finally{await f.close();}
});

test('cancel from a steer input owner cannot claim to withdraw an attached input or abort another owner',async()=>{
 const f=await fixture(false,{steer:true,now:()=>1000});
 let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});f.runner.gate=()=>gate;
 try{
  const root=await f.peer('feishu:owner'),append=await f.peer('feishu:owner');
  root.send({id:'root',type:'prompt',message:'synthetic root'});await wait(()=>f.runner.active===1);
  append.send({id:'append',type:'prompt',message:'synthetic appended input'});
  await wait(()=>append.frames.some(x=>x.id==='append'));
  const receipt=append.frames.find(x=>x.id==='append')!.data;
  assert(receipt.steering);
  append.send({id:'cancel',type:'abort'});await wait(()=>append.frames.some(x=>x.id==='cancel'));
  assert.equal(f.ingress.status(receipt.request_id)?.status,'steering');
  assert.equal(append.frames.some(x=>x.type==='agent_end'||x.type==='agent_settled'),false);
  assert.equal(f.runner.commands.length,0);
 }finally{release();await wait(()=>f.runner.active===0);await f.close();}
});

test('steerWindow off, always, and custom seconds govern follow-up admission while off preserves root ledger',async()=>{
 // off: rejects follow-up steering, keeps root execution ledger when validatePrompt is present
 let now=1000;
 const off=await fixture(false,{steerWindow:'off',now:()=>now,validatePrompt:()=>({ok:true,session_id:'s1',turn_id:'t1'})});
 let releaseOff!:()=>void;const gateOff=new Promise<void>(r=>{releaseOff=r;});off.runner.gate=()=>gateOff;
 try{
  const root=await off.peer('feishu:owner'),append=await off.peer('feishu:owner');
  root.send({id:'r1',type:'prompt',message:'root-off'});await wait(()=>off.runner.active===1);
  const rootId=root.frames.find(x=>x.id==='r1')!.data.request_id;
  assert(off.ingress.steer.get(rootId));
  now=1500;
  append.send({id:'a1',type:'prompt',message:'follow-up-off'});await wait(()=>append.frames.some(x=>x.id==='a1'));
  assert.equal(append.frames.find(x=>x.id==='a1')!.data.steering,undefined);
 }finally{releaseOff();await wait(()=>off.runner.active===0);await off.close();}

 // always: admits follow-up well beyond 20 seconds while run is open
 now=1000;
 const always=await fixture(false,{steerWindow:'always',now:()=>now});
 let releaseAlways!:()=>void;const gateAlways=new Promise<void>(r=>{releaseAlways=r;});always.runner.gate=()=>gateAlways;
 try{
  const root=await always.peer('feishu:owner'),append=await always.peer('feishu:owner');
  root.send({id:'r2',type:'prompt',message:'root-always'});await wait(()=>always.runner.active===1);
  now=1000+120_000;
  append.send({id:'a2',type:'prompt',message:'follow-up-always'});await wait(()=>append.frames.some(x=>x.id==='a2'));
  assert(append.frames.find(x=>x.id==='a2')!.data.steering);
 }finally{releaseAlways();await wait(()=>always.runner.active===0);await always.close();}

 // custom seconds (13s): admits at 13s, queues separately past 13s
 now=1000;
 const custom=await fixture(false,{steerWindow:13_000,now:()=>now});
 let releaseCustom!:()=>void;const gateCustom=new Promise<void>(r=>{releaseCustom=r;});custom.runner.gate=()=>gateCustom;
 try{
  const root=await custom.peer('feishu:owner'),append=await custom.peer('feishu:owner');
  root.send({id:'r3',type:'prompt',message:'root-custom'});await wait(()=>custom.runner.active===1);
  now=14_000;
  append.send({id:'a3',type:'prompt',message:'within-13s'});await wait(()=>append.frames.some(x=>x.id==='a3'));
  assert(append.frames.find(x=>x.id==='a3')!.data.steering);
  now=27_001;
  append.send({id:'a4',type:'prompt',message:'after-13s'});await wait(()=>append.frames.some(x=>x.id==='a4'));
  assert.equal(append.frames.find(x=>x.id==='a4')!.data.steering,undefined);
 }finally{releaseCustom();await wait(()=>custom.runner.active===0);await custom.close();}
});

test('review remains private; approved delivery retries without a second review or route drift',async()=>{
 const f=await fixture();try{
  f.fail(true);f.ingress.enqueue(notice());await wait(()=>!!f.db.prepare("SELECT error FROM main_turns WHERE kind='review'").get()?.error);
  const web=await f.peer('bridge:web-admin:synthetic');web.send({id:1,type:'get_state'});await wait(()=>web.frames.some(x=>x.id===1));
  f.fail(false);f.db.prepare('UPDATE main_turns SET due=0').run();f.ingress.kick();
  await wait(()=>f.delivered.length===1);
  assert.equal(f.runner.calls.length,1);assert.equal(f.delivered[0].route,'feishu:owner');assert.equal(f.delivered[0].message,'approved');
  assert(!JSON.stringify(web.frames).includes('internal-facts'));
  assert.throws(()=>f.ingress.enqueue(notice({message:'changed'})),/payload_changed/);
 }finally{await f.close();}
});

test('final_only suppression and attachment snapshots require explicit main approval',async()=>{
 const f=await fixture();try{
  f.ingress.enqueue(notice({notification_id:'quiet',kind:'progress',notification_policy:'final_only'}));assert.equal(f.runner.calls.length,0);
  const file=join(f.root,'result.txt');writeFileSync(file,'original-artifact');
  let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});f.runner.gate=()=>gate;
  const ack=f.ingress.enqueue(notice({notification_id:'file',attachments:[{kind:'file',path:file,name:'result.txt'}]}));
  const row=f.db.prepare('SELECT payload FROM main_turns WHERE id=?').get(ack.event_id)!;
  const attachment=JSON.parse(String(row.payload)).notice.attachments[0];
  f.runner.reply='';f.runner.actions={attachment_ids:[attachment.id]};writeFileSync(file,'changed-original');release();
  await wait(()=>f.delivered.length===1);
  assert.equal(readFileSync(f.delivered[0].attachments[0].path,'utf8'),'original-artifact');
  const outside=mkdtempSync(join(tmpdir(),'outside-main-'));writeFileSync(join(outside,'secret'),'synthetic');symlinkSync(join(outside,'secret'),join(f.root,'escape'));
  assert.throws(()=>f.ingress.enqueue(notice({notification_id:'escape',attachments:[{kind:'file',path:join(f.root,'escape')}]})),/outside/);
 }finally{await f.close();}
});

test('restart does not replay uncertain user execution and resumes persisted delivery decisions',async()=>{
 const f=await fixture();try{
  f.db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created) VALUES('uncertain','feishu:owner','user','{}','running',0)").run();
  f.fail(true);f.ingress.enqueue(notice());await wait(()=>!!f.db.prepare("SELECT error FROM main_turns WHERE kind='review'").get()?.error);
  await f.ingress.close();f.db.prepare('UPDATE main_turns SET due=0').run();
  const after=new MainIngress({db:f.db,root:f.root,token,project:'synthetic',routes:[{channel:'feishu:owner',origin:'feishu:owner'}],runner:f.runner,prepare:()=>{},deliver:async(route,message)=>{f.delivered.push({route,message,attachments:[]});}});
  f.bindMockPublisher(after);after.kick();await wait(()=>f.delivered.length===1);
  assert.equal(f.db.prepare("SELECT status FROM main_turns WHERE id='uncertain'").get()?.status,'interrupted');assert.equal(f.runner.calls.length,1);
  await after.close();
 }finally{await f.close();}
});

test('Web alias matching is exact and background delivery retains the bound Web frontend',async()=>{
 const f=await fixture(true);try{
  const web=await f.peer('bridge:web:synthetic');
  web.send({id:1,type:'prompt',message:'current-web'});await wait(()=>web.frames.some(x=>x.type==='agent_settled'));
  const im=await f.peer('feishu:owner');im.send({id:2,type:'prompt',message:'later-im'});await wait(()=>im.frames.some(x=>x.type==='agent_settled'));
  f.ingress.enqueue(notice({notification_id:'web-background',session_key:'bridge:web:synthetic'}));await wait(()=>f.delivered.length===1);
  assert.equal(f.delivered[0].route,'bridge:web:synthetic');
  const legacy=await f.peer('bridge:web-admin:synthetic');legacy.send({id:3,type:'prompt',message:'upstream-web'});await wait(()=>legacy.frames.some(x=>x.type==='agent_settled'));
  f.ingress.enqueue(notice({notification_id:'upstream-background',session_key:'bridge:web:synthetic'}));await wait(()=>f.delivered.length===2);
  assert.equal(f.delivered[1].route,'bridge:web-admin:synthetic');
 }finally{await f.close();}
});

test('a disconnected frontend cancels its pending permission and retains main reply for delivery',async()=>{
 const f=await fixture();try{
  let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});f.runner.gate=()=>gate;f.runner.ui=true;
  const im=await f.peer('feishu:owner');im.send({id:1,type:'prompt',message:'finish-after-disconnect'});
  await wait(()=>im.frames.some(x=>x.type==='extension_ui_request'));im.socket.destroy();
  await wait(()=>f.runner.commands.some(x=>x.type==='extension_ui_response'&&x.cancelled));release();
  await wait(()=>f.delivered.length===1);
  assert.equal(f.delivered[0].route,'feishu:owner');assert.equal(f.delivered[0].message,'finish-after-disconnect');
  assert.equal(f.db.prepare("SELECT status FROM main_turns WHERE kind='reply'").get()?.status,'delivered');
 }finally{await f.close();}
});

test('idle main prioritizes users and admits review after at most three user turns',async()=>{
 const f=await fixture();try{
  const review=f.ingress.enqueue(notice({notification_id:'fair-review'}));
  const insert=f.db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created) VALUES(?,'feishu:owner','user',?,'pending',?)");
  for(let i=0;i<6;i++)insert.run('fair-'+i,JSON.stringify({message:'user-'+i,reply_mode:'deferred'}),Date.now()+i);
  f.ingress.kick();await wait(()=>f.runner.calls.length===7);
  assert.deepEqual(f.runner.calls.slice(0,3).map(c=>c.message),['user-0','user-1','user-2']);
  assert.match(f.runner.calls[3].message,/BERNARD_MAIN_EVENT/);assert.equal(f.runner.maximum,1);
  await wait(()=>f.ingress.status(review.event_id)?.status==='delivered');
 }finally{await f.close();}
});

test('pending progress batches verbatim by task/version/source and never absorbs question or attachments',async()=>{
 const f=await fixture();try{
  const common={kind:'progress',task_id:'task-a',task_revision:1};
  for(const [i,message] of ['已读完资料','找到三个问题','已修复其中两个'].entries())f.ingress.enqueue(notice({...common,notification_id:'p'+i,message}));
  f.ingress.enqueue(notice({...common,notification_id:'other-version',task_revision:2,message:'version-two'}));
  f.ingress.enqueue(notice({...common,notification_id:'other-task',task_id:'task-b',message:'task-two'}));
  f.ingress.enqueue(notice({...common,notification_id:'other-channel',session_key:'bridge:web-admin:synthetic',message:'web-only'}));
  f.ingress.enqueue(notice({notification_id:'question',kind:'question',task_id:'task-c',message:'need-input'}));
  for(let i=0;i<2;i++)f.ingress.enqueue(notice({notification_id:'unknown-version-'+i,kind:'progress',task_id:'unknown-version',message:'independent-'+i}));
  await wait(()=>f.runner.calls.length===7);
  const facts=JSON.parse(f.runner.calls[0].message.split('\n').at(-1));
  assert.equal(facts.message,'已读完资料\n\n找到三个问题\n\n已修复其中两个');
  assert.deepEqual(facts.event_ids,['p0','p1','p2']);assert(!facts.message.includes('version-two'));
  assert.equal(f.db.prepare("SELECT count(*) n FROM main_turns WHERE status='batched'").get()?.n,2);
 }finally{await f.close();}
});

test('over-limit progress batches split without dropping original facts or identifiers',async()=>{
 const f=await fixture();try{
  for(let i=0;i<3;i++)f.ingress.enqueue(notice({kind:'progress',task_id:'split',task_revision:1,notification_id:'split-'+i,message:String(i).repeat(64000)}));
  await wait(()=>f.runner.calls.length===3);
  const facts=f.runner.calls.map(c=>JSON.parse(c.message.split('\n').at(-1)));
  assert(facts.every(n=>n.message.length<=128000));assert.deepEqual(facts.flatMap(n=>n.event_ids),['split-0','split-1','split-2']);
 }finally{await f.close();}
});

test('a slow channel blocks only its own approved text and attachment order, not main or another channel',async()=>{
 const f=await fixture();let release!:()=>void;const gate=new Promise<void>(r=>release=r);
 try{
  f.gateDelivery(async route=>{if(route==='feishu:owner')await gate;});
  const im=await f.peer('feishu:owner',token,'pcon'),web=await f.peer('bridge:web-admin:synthetic',token,'pcon');
  im.send({id:1,type:'prompt',message:'blocked-feishu'});
  await wait(()=>!!f.db.prepare("SELECT id FROM main_turns WHERE status='sending'").get());
  web.send({id:2,type:'prompt',message:'free-web'});
  f.ingress.enqueue(notice({notification_id:'behind-slow'}));
  await wait(()=>f.runner.calls.length===3&&f.delivered.some(d=>d.route==='bridge:web-admin:synthetic'));
  assert.equal(f.delivered.filter(d=>d.route==='feishu:owner').length,0);
  assert.equal(f.runner.maximum,1);release();await wait(()=>f.delivered.length===3);
  assert.deepEqual(f.delivered.filter(d=>d.route==='feishu:owner').map(d=>d.message),['blocked-feishu','approved']);
 }finally{release();await f.close();}
});

test('partial attachment delivery survives restart, preserves approved order and never reviews twice',async()=>{
 const f=await fixture();try{
  const first=join(f.root,'first.txt'),second=join(f.root,'second.txt');writeFileSync(first,'first');writeFileSync(second,'second');
  let release!:()=>void;const gate=new Promise<void>(r=>release=r);f.runner.gate=()=>gate;
  const ack=f.ingress.enqueue(notice({notification_id:'parts',attachments:[{kind:'file',path:first},{kind:'file',path:second}]}));
  const payload=JSON.parse(String(f.ingress.status(ack.event_id)?.payload));
  f.runner.reply='approved-text';f.runner.actions={attachment_ids:payload.notice.attachments.map((a:Frame)=>a.id)};
  f.gateDelivery(async(_r,_m,a)=>{if(a[0]?.name==='second.txt')throw Error('temporary-channel-failure');});release();
  await wait(()=>!!f.ingress.status(ack.event_id)?.error);
  assert.equal(f.delivered.length,2);assert.equal(JSON.parse(String(f.ingress.status(ack.event_id)?.payload)).delivered.length,2);
  f.runner.reply='later-approved';f.runner.actions={};
  const later=f.ingress.enqueue(notice({notification_id:'after-parts'}));
  await wait(()=>f.ingress.status(later.event_id)?.status==='decided');assert.equal(f.delivered.length,2);
  await f.ingress.close();f.db.prepare('UPDATE main_turns SET due=0').run();
  // Simulate a crash after claiming the unfinished part, before its ACK.
  f.db.prepare("UPDATE main_turns SET status='sending' WHERE id=?").run(ack.event_id);
  const after=new MainIngress({db:f.db,root:f.root,token,project:'synthetic',routes:[{channel:'feishu:owner',origin:'feishu:owner'}],runner:f.runner,prepare:()=>{},deliver:async(route,message,attachments)=>{f.delivered.push({route,message,attachments});}});
  f.bindMockPublisher(after);after.kick();await wait(()=>after.status(ack.event_id)?.status==='delivered');
  await wait(()=>after.status(later.event_id)?.status==='delivered');
  assert.equal(f.delivered.length,4);assert.equal(f.delivered[2].attachments[0].name,'second.txt');assert.equal(f.delivered[3].message,'later-approved');assert.equal(f.runner.calls.length,2);
  await after.close();
 }finally{await f.close();}
});

test('finite channel retries release the lane; explicit retry retains approval and cannot recursively report faults',async()=>{
 const f=await fixture();try{
  f.fail(true);const ack=f.ingress.enqueue(notice({notification_id:'retry-limit'}));
  for(let attempt=1;attempt<=5;attempt++){
   await wait(()=>Number(f.ingress.status(ack.event_id)?.attempts)>=attempt);
   if(attempt<5){f.db.prepare('UPDATE main_turns SET due=0 WHERE id=?').run(ack.event_id);f.ingress.kick();}
  }
  assert.equal(f.ingress.status(ack.event_id)?.status,'failed');
  const fault=f.db.prepare("SELECT id FROM main_turns WHERE json_extract(payload,'$.notice.failure_of')=?").get(ack.event_id)!;
  for(let attempt=1;attempt<=5;attempt++){
   await wait(()=>Number(f.ingress.status(String(fault.id))?.attempts)>=attempt);
   if(attempt<5){f.db.prepare('UPDATE main_turns SET due=0').run();f.ingress.kick();}
  }
  assert.equal(f.db.prepare('SELECT count(*) n FROM main_turns').get()?.n,2);
  f.fail(false);assert.equal(f.ingress.retry(ack.event_id).retried,true);await wait(()=>f.ingress.status(ack.event_id)?.status==='delivered');
  assert.equal(f.runner.calls.length,2);assert.equal(f.delivered.length,1);
 }finally{await f.close();}
});

test('approved stale results are invalidated after cancellation or revision change even between attachment sends',async()=>{
 const f=await fixture();let release!:()=>void;const gate=new Promise<void>(r=>release=r);let valid=true;
 try{
  f.current(()=>valid);f.gateDelivery(async()=>gate);
  const first=f.ingress.enqueue(notice({notification_id:'active-send'}));
  const stale=f.ingress.enqueue(notice({notification_id:'queued-stale',task_id:'cancel-or-revise',task_revision:1}));
  await wait(()=>f.ingress.status(first.event_id)?.status==='sending'&&f.ingress.status(stale.event_id)?.status==='decided');
  valid=false;release();await wait(()=>f.ingress.status(stale.event_id)?.status==='superseded');
  assert.equal(f.delivered.length,1);assert.equal(f.runner.calls.length,2);
 }finally{release();await f.close();}
});

test('channel delivery concurrency is bounded while all model turns can finish',async()=>{
 const root=mkdtempSync(join(tmpdir(),'main-send-lanes-')),db=new DatabaseSync(':memory:'),runner=new Runner();
 const gates=new Map<string,()=>void>();let live=0,maximum=0,done=0;
 const routes=Array.from({length:5},(_,i)=>({channel:'feishu:synthetic-'+i,origin:'feishu:synthetic-'+i}));
 const ingress=new MainIngress({db,root,token,project:'synthetic',routes,runner,prepare:()=>{},deliver:async route=>{
  live++;maximum=Math.max(maximum,live);await new Promise<void>(r=>gates.set(route,r));live--;done++;
 }});
 try{
  for(const [i,route] of routes.entries())db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created) VALUES(?,?,'user',?,'pending',?)").run('lane-'+i,route.channel,JSON.stringify({message:'user-'+i,reply_mode:'deferred'}),i);
  ingress.kick();await wait(()=>runner.calls.length===5&&gates.size===3);
  assert.equal(maximum,3);assert.equal(db.prepare("SELECT count(*) n FROM main_turns WHERE status='decided'").get()?.n,2);
  for(const release of [...gates.values()])release();await wait(()=>gates.size===5);
  for(const release of gates.values())release();await wait(()=>done===5);assert.equal(maximum,3);
 }finally{for(const release of gates.values())release();await ingress.close();db.close();}
});

test('cancellation between text and attachment sends preserves the sent part and invalidates the rest',async()=>{
 const f=await fixture();let valid=true;try{
  const file=join(f.root,'after-text.txt');writeFileSync(file,'never sent');
  f.current(()=>valid);f.gateDelivery(async(_r,message)=>{if(message)valid=false;});
  const ack=f.ingress.enqueue(notice({notification_id:'cancel-parts',task_id:'synthetic',task_revision:1,attachments:[{kind:'file',path:file}]}));
  const payload=JSON.parse(String(f.ingress.status(ack.event_id)?.payload));
  f.runner.reply='already sent';f.runner.actions={attachment_ids:[payload.notice.attachments[0].id]};
  await wait(()=>f.ingress.status(ack.event_id)?.status==='superseded');
  assert.equal(f.delivered.length,1);assert.equal(f.delivered[0].attachments.length,0);
  assert.deepEqual(JSON.parse(String(f.ingress.status(ack.event_id)?.payload)).delivered,['text']);
 }finally{await f.close();}
});

test('a failed notice summary cannot create another failure summary across the queue boundary',async()=>{
 const f=await fixture();try{
  f.db.exec("CREATE TABLE phone_notices(id TEXT PRIMARY KEY,sent INTEGER);INSERT INTO phone_notices VALUES('bad-original',3)");
  f.fail(true);const ack=f.ingress.enqueue(notice({notification_id:'safe-summary',kind:'failed',notice_failure_of:'bad-original'}));
  for(let attempt=1;attempt<=5;attempt++){
   await wait(()=>Number(f.ingress.status(ack.event_id)?.attempts)>=attempt);
   if(attempt<5){f.db.prepare('UPDATE main_turns SET due=0').run();f.ingress.kick();}
  }
  assert.equal(f.ingress.status(ack.event_id)?.status,'failed');assert.equal(f.db.prepare('SELECT count(*) n FROM main_turns').get()?.n,1);
  f.current(()=>false);f.fail(false);f.ingress.retry(ack.event_id);await wait(()=>f.ingress.status(ack.event_id)?.status==='superseded');assert.equal(f.delivered.length,0);
 }finally{await f.close();}
});

test('an empty ordinary final creates no delivery or Router work; plain text is delivered without JSON parsing',async()=>{
 const f=await fixture();try{
  f.runner.userReply=null;const peer=await f.peer('feishu:owner');peer.send({id:1,type:'prompt',message:'quiet'});
  await wait(()=>peer.frames.some(x=>x.type==='agent_settled'));
  assert.equal(f.delivered.length,0);assert.equal(f.db.prepare("SELECT status FROM main_turns WHERE kind='user'").get()?.status,'suppressed');
  assert.equal(f.runner.calls.length,1);assert.equal(f.runner.commands.length,0);
  f.runner.userReply='普通文本 **已完成**';peer.send({id:2,type:'prompt',message:'normal'});
  await wait(()=>peer.frames.filter(x=>x.type==='agent_settled').length===2);
  assert.equal(f.db.prepare("SELECT count(*) n FROM main_turns WHERE status='failed'").get()?.n,0);f.ingress.kick();
  assert.equal(f.runner.calls.length,2);assert(JSON.stringify(peer.frames).includes('普通文本 **已完成**'));
 }finally{await f.close();}
});

test('all user/team message combinations persist one decision and independent routing work',async()=>{
 for(const send of [true,false])for(const team of [true,false]){
  const f=await fixture();try{
   f.runner.reply=send?'user-body':null;f.runner.actions=team?{team_messages:[{background:'authorized work',message:'private-team-body',target_task_id:'task-1'}]}:{};
   const ack=f.ingress.enqueue(notice({kind:'question'}));await wait(()=>Number(f.ingress.status(ack.event_id)?.approved)>0);
   await wait(()=>f.delivered.length===(send?1:0));
   assert.equal(f.db.prepare('SELECT count(*) n FROM team_messages').get()?.n,team?1:0);
   if(team)assert.equal(f.db.prepare('SELECT route_status FROM team_messages').get()?.route_status,'pending_route');
   f.ingress.kick();await new Promise(r=>setTimeout(r,20));assert.equal(f.runner.calls.length,1);assert(!JSON.stringify(f.delivered).includes('private-team-body'));
  }finally{await f.close();}
 }
});

test('pending internal routing does not block or resend the successful external message',async()=>{
 const f=await fixture();try{
  f.runner.reply='user-body';f.runner.actions={team_messages:[{background:'original work',message:'team-body',target_task_id:'task-1'}]};
  const ack=f.ingress.enqueue(notice({kind:'question'}));await wait(()=>f.delivered.length===1);
  const row=f.db.prepare('SELECT * FROM team_messages').get()!;f.db.prepare("UPDATE team_messages SET route_status='route_failed',error='temporary' WHERE message_id=?").run(row.message_id);
  for(let i=0;i<3;i++)f.ingress.kick();await new Promise(r=>setTimeout(r,20));
  assert.equal(f.delivered.length,1);assert.equal(f.runner.calls.length,1);assert(f.ingress.status(ack.event_id)?.approved);
 }finally{await f.close();}
});

test('broker rejects a successful-looking final decision when the program assembly acknowledgement failed',async()=>{
 const f=await fixture(false,{validatePrompt:()=>({ok:false,session_id:'native',turn_id:'native-turn'})});try{
  f.runner.userReply=null;const p=await f.peer('feishu:owner');p.send({id:1,type:'prompt',message:'missing instance'});
  await wait(()=>p.frames.some(x=>x.type==='agent_settled'));
  assert.equal(f.db.prepare("SELECT status FROM main_turns WHERE kind='user'").get()?.status,'failed');
  assert.equal(f.delivered.length,0);assert.equal(f.db.prepare('SELECT prompt_status FROM execution_contexts').get()?.prompt_status,'failed');
 }finally{await f.close();}
});

test('a review or direct reply without a final seal cannot approve a body or staged action',async()=>{
 for(const review of [true,false]){
  const f=await fixture();try{
   const raw='NO_REPLY\n\nPRIVATE_ONLY_TEST';f.runner.publish=undefined;f.runner.reply=raw;f.runner.userReply=raw;
   f.runner.actions={team_messages:[{background:'synthetic',message:'PRIVATE_STAGED',target_task_id:'task-1'}]};
   if(review)f.ingress.enqueue(notice());else {const peer=await f.peer('feishu:owner',token,true,false,true);peer.send({id:'submit',method:'submit',params:{text:'hello'}});}
   await wait(()=>!!f.db.prepare("SELECT 1 FROM main_turns WHERE status='failed'").get());
   const failed=f.db.prepare("SELECT * FROM main_turns WHERE status='failed'").get()!;
   assert.equal(failed.error,'main_publication_missing');assert.equal(failed.approved,0);assert.equal(failed.result,null);
   const saved=JSON.parse(String(failed.payload));assert.equal(saved.publicReplyVersion,undefined);assert.equal(saved.decision,undefined);
   assert.equal(f.db.prepare('SELECT COUNT(*) n FROM team_messages').get()!.n,0);
   assert.equal(f.db.prepare("SELECT COUNT(*) n FROM main_turns WHERE kind='review'").get()!.n,review?1:0);
   assert(!JSON.stringify(f.delivered).includes('PRIVATE'));assert.equal(f.runner.calls.length,1);
  }finally{await f.close();}
 }
});
test('same-version action replacement after sealing cannot enter the approval transaction',async()=>{
 const f=await fixture();try{
  f.runner.publish=()=>{const binding=activeBinding(f);mockMainPublication(f.ingress,binding,'approved');
   f.ingress.stageActions(binding,{team_messages:[{background:'changed after seal',message:'not approved',target_task_id:'task-1'}]});};
  const ack=f.ingress.enqueue(notice());await wait(()=>f.ingress.status(ack.event_id)?.status==='failed');
  assert.equal(f.ingress.status(ack.event_id)?.error,'main_publication_invalid');assert.equal(f.delivered.length,0);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM team_messages').get()!.n,0);
 }finally{await f.close();}
});
test('staged actions replace selections, require the active binding and never commit on a failed run',async()=>{
 const f=await fixture();let release!:()=>void;
 try{
  f.runner.gate=()=>new Promise<void>(r=>{release=r;});
  const p=await f.peer('feishu:owner');p.send({id:1,type:'prompt',message:'existing authorized work'});
  await wait(()=>f.runner.active===1);
  const row=f.db.prepare('SELECT id,token FROM execution_contexts').get()!;
  const binding={id:String(row.id),token:String(row.token)};
  assert.throws(()=>f.ingress.stageActions(binding,{}),/not_ready/);
  f.ingress.executionContexts.assembled(binding.id,'synthetic-unique-main','native-turn',true);
  assert.throws(()=>f.ingress.stageActions({...binding,token:'forged'},{}),/invalid_execution_binding/);
  assert.throws(()=>f.ingress.stageActions(binding,{attachment_ids:['foreign']}),/invalid_main_decision/);
  f.ingress.stageActions(binding,{team_messages:[{background:'work',message:'first',target_task_id:'task-1'}]});
  f.ingress.stageActions(binding,{team_messages:[{background:'work',message:'replacement',target_task_id:'task-1'}]});
  assert.equal(f.db.prepare("SELECT count(*) n FROM team_messages WHERE sender_kind='main'").get()?.n,0);
  f.runner.userReply='x'.repeat(128001);release();
  await wait(()=>p.frames.some(x=>x.type==='agent_settled'));
  assert.equal(f.db.prepare('SELECT status FROM main_turns WHERE id=?').get(binding.id)?.status,'failed');
  assert.equal(f.db.prepare("SELECT count(*) n FROM team_messages WHERE sender_kind='main'").get()?.n,0);
  assert.equal(f.delivered.length,0);
  assert.throws(()=>f.ingress.stageActions(binding,{}),/not_ready/);
 }finally{release?.();await f.close();}
});


const webRoutes=[{channel:'webchat:bernard',origin:'webchat:bernard',delivery:'catalog' as const},{channel:'feishu:owner',origin:'feishu:owner'}];
test('用户等待模型期间已有状态；已封口未批准的稿件不能从流或恢复快照读取',async()=>{
 const f=await fixture(false,{routes:webRoutes});let release!:()=>void;const gate=new Promise<void>(r=>release=r);
 try{
  const a=await f.peer('webchat:bernard',token,true,true),denied=await f.peer('feishu:owner',token,true,true);assert.equal(denied.frames[0].kind,'rejected');
  const id='10000000-0000-4000-8000-000000000001';f.runner.userReply='only-after-approval';
  f.runner.gate=()=>gate;a.send({id:'submit',method:'submit',params:{text:'synthetic',request_id:id}});
  await wait(()=>a.frames.some(e=>e.data?.state==='model_wait'));
  assert.equal(f.db.prepare('SELECT approved FROM main_turns WHERE id=?').get(id)?.approved,0);
  const reconnect=await f.peer('webchat:bernard',token,true,true);await wait(()=>reconnect.frames.some(e=>e.data?.current?.state==='model_wait'));
  release();await wait(()=>a.frames.some(e=>e.data?.event==='reply.commit'));
  assert.equal(JSON.parse(String(f.db.prepare('SELECT payload FROM main_turns WHERE id=?').get(id)?.payload)).decision.message,'only-after-approval');
  assert.doesNotMatch(JSON.stringify(a.frames.concat(reconnect.frames)),/only-after-approval|private-thinking|private-tool-result|reply\.delta/);
 }finally{release();await f.close();}
});

test('同来源后台只发布领取和释放；另一来源不占用当前工作栏，静默不写聊天',async()=>{
 const f=await fixture(false,{routes:webRoutes});let release!:()=>void;const gate=new Promise<void>(r=>release=r);
 try{
  const a=await f.peer('webchat:bernard',token,true,true);await wait(()=>a.frames.some(e=>e.data?.event==='stream.snapshot'));a.frames.length=0;
  f.runner.reply=null;const hidden=f.ingress.enqueue(notice());f.ingress.kick();await wait(()=>f.ingress.status(hidden.event_id)?.status==='suppressed');
  f.runner.gate=()=>gate;
  const own=f.ingress.enqueue(notice({session_key:'webchat:bernard',notification_id:'private-branch-id'}));f.ingress.kick();
  await wait(()=>a.frames.some(e=>e.data?.state==='background_processing'));
  const reconnect=await f.peer('webchat:bernard',token,true,true);await wait(()=>reconnect.frames.some(e=>e.data?.current?.state==='background_processing'));
  release();await wait(()=>a.frames.some(e=>e.data?.event==='stream.snapshot'&&e.data.current===null));
  assert.deepEqual(a.frames.map(e=>e.data?.event),['run.state','stream.snapshot']);assert.equal(f.ingress.status(own.event_id)?.status,'suppressed');
  assert.doesNotMatch(JSON.stringify(a.frames.concat(reconnect.frames)),/private-|internal-facts|tool\.start|tool\.end|progress\.update|reply\.delta/);
 }finally{release();await f.close();}
});

test('后台分支回报入队不抢占当前用户；领取后粗粒度展示，私有动作不写聊天',async()=>{
 const subject='a'.repeat(64),channel='webchat:bernard',parent='11000000-0000-4000-8000-000000000001';
 const f=await fixture(false,{routes:webRoutes,webInput:{authority:()=>({subject})}});let freeUser!:()=>void,freeReview!:()=>void;
 const userGate=new Promise<void>(r=>freeUser=r),reviewGate=new Promise<void>(r=>freeReview=r);
 try{
  const web=await f.peer(channel,token,true,true);f.runner.userReply='user result';f.runner.reply=null;let first=true;
  f.runner.gate=()=>{if(first){first=false;return userGate;}return reviewGate;};
  web.send({id:'parent',method:'submit',params:{text:'synthetic',request_id:parent,subject}});
  await wait(()=>web.frames.some(e=>e.data?.state==='model_wait'));
  const body='PRIVATE_BRANCH_REPORT',message=f.ingress.team.accept({producer_key:'synthetic-review',sender_kind:'broker',execution_context_id:parent,origin:{role:'front',project:'synthetic',channel},kind:'completed',background:body,message:body,dispatch_class:'internal_bound',trusted_target:{target_kind:'main',target_id:'main'}});
  const plan=f.ingress.team.acceptPlan(message,{deliveries:[{target_kind:'main',target_id:'main',message:body,background:body}],task_actions:[]},'bound',{});
  const review=f.ingress.enqueueTeam(f.db.prepare('SELECT * FROM team_deliveries WHERE plan_id=?').get(plan),f.ingress.team.get(message));
  assert.equal(f.ingress.activity.snapshot().current?.request_id,parent);freeUser();await wait(()=>web.frames.some(e=>e.data?.state==='background_processing'));
  assert.notEqual(f.ingress.activity.snapshot().current?.request_id,review.event_id);freeReview();await wait(()=>f.ingress.status(review.event_id)?.status==='suppressed');
  await wait(()=>web.frames.at(-1)?.data?.current===null);const phase=web.frames.findIndex(e=>e.data?.state==='background_processing');
  assert.deepEqual(web.frames.slice(phase).map(e=>e.data.event),['run.state','stream.snapshot']);assert.doesNotMatch(JSON.stringify(web.frames),/PRIVATE_BRANCH_REPORT|private-tool-result|private-thinking/);
 }finally{freeUser();freeReview();await f.close();}
});

test('审批事务回滚时只发布失败状态，不发布正文或 commit',async()=>{
 const f=await fixture(false,{routes:webRoutes});try{
  const a=await f.peer('webchat:bernard',token,true,true);f.runner.userReply='never publish this';
  f.db.exec("CREATE TRIGGER fail_public_approval BEFORE UPDATE OF approved ON main_turns WHEN NEW.approved>0 BEGIN SELECT RAISE(ABORT,'synthetic approval fault'); END");
  a.send({id:'submit',method:'submit',params:{text:'synthetic'}});await wait(()=>a.frames.some(e=>e.data?.event==='reply.invalidate'));
  assert.doesNotMatch(JSON.stringify(a.frames),/never publish this|reply\.commit/);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM main_turns WHERE approved>0 AND json_extract(payload,'$.decision.message')='never publish this'").get()?.n,0);
 }finally{await f.close();}
});

test('Router 退回 main 自身发出的消息时，facts 必须透传 returned_unrouted 与 routing_reason',async()=>{
 const f=await fixture(false,{routes:webRoutes});
 try{
  const channel='webchat:bernard',reason='原任务目录固定冲突，需要前台改用新分支或调整参数。';
  const message=f.ingress.team.accept({producer_key:'bounced-main-work',sender_kind:'main',origin:{role:'front',project:'synthetic',channel},kind:'message',background:'主线续办背景',message:'请继续修改',dispatch_class:'internal_unrouted'});
  const plan=f.ingress.team.acceptPlan(message,{deliveries:[{target_kind:'main',target_id:'main',message:'请继续修改',background:'主线续办背景'}],task_actions:[],routing_reason:reason},'router',{target_id:'main'});
  f.runner.reply=null;
  const review=f.ingress.enqueueTeam(f.db.prepare('SELECT * FROM team_deliveries WHERE plan_id=?').get(plan),f.ingress.team.get(message));
  await wait(()=>f.ingress.status(review.event_id)?.status==='suppressed');
  const seen=f.runner.calls.at(-1)?.message||'';
  assert(seen.includes('"returned_unrouted":true'));
  assert(seen.includes(reason));
 }finally{await f.close();}
});

test('入口压缩期间发起取消会立即下发 abort 并以 cancelled 干净收尾',async()=>{
 const subject='b'.repeat(64),channel='webchat:bernard',requestId='11000000-0000-4000-8000-000000000002';
 let aborted!:()=>void;const waitAbort=new Promise<void>(r=>aborted=r);
 const commands:Frame[]=[];
 const runner:MainRunner={
  async state(){return {sessionId:'synthetic-unique-main',sessionFile:'/synthetic/main.jsonl'};},
  async control(command:Frame){commands.push(command);if(command.type==='abort')aborted();return {data:{}};},
  async run(_command:Frame,event:(frame:Frame)=>void){
   event({type:'compaction_start',reason:'threshold'});
   await waitAbort;
   event({type:'compaction_end',reason:'threshold',aborted:true,willRetry:false});
   event({type:'agent_settled',aborted:true});
   throw Error('main_turn_aborted');
  },
  async close(){},
 };
 const f=await fixture(false,{routes:webRoutes,runner,webInput:{authority:()=>({subject})}});
 try{
  const web=await f.peer(channel,token,true,true);
  web.send({id:'submit',method:'submit',params:{text:'synthetic',request_id:requestId,subject}});
  await wait(()=>web.frames.some(e=>e.data?.state==='compacting'));
  web.send({id:'cancel',method:'cancel',params:{request_id:requestId,subject}});
  await wait(()=>web.frames.some(e=>e.kind==='response'&&e.id==='cancel'));
  const cancelReply=web.frames.find(e=>e.kind==='response'&&e.id==='cancel')!;
  assert.equal(cancelReply.ok,true,JSON.stringify(cancelReply));
  assert(commands.some(c=>c.type==='abort'),'abort should be dispatched during pre-prompt compaction');
  await wait(()=>f.ingress.status(requestId)?.status==='cancelled');
 }finally{aborted();await f.close();}
});

test('团队审阅入参不重复拼接 message/background，且当轮折叠仍能保留摘要预览',async()=>{
 const f=await fixture();
 try{
  const file=join(f.root,'report.txt');writeFileSync(file,'synthetic-report');
  const uniqueBody='UNIQUE_BRANCH_BODY_'+'内容'.repeat(600);
  const uniqueBg='UNIQUE_BRANCH_BACKGROUND_INFO';
  const message=f.ingress.team.accept({
   producer_key:'dedup-review-body',sender_kind:'branch',source_task_id:'11000000-0000-4000-8000-000000000010',source_revision:2,
   origin:{role:'front',project:'synthetic',channel:'feishu:owner'},kind:'completed',
   background:uniqueBg,message:uniqueBody,attachments:[{kind:'file',path:file}],dispatch_class:'internal_unrouted',
  });
  const plan=f.ingress.team.acceptPlan(message,{deliveries:[{target_kind:'main',target_id:'main',message:uniqueBody,background:uniqueBg,attachments:[{kind:'file',path:file}]}],task_actions:[]},'deterministic',{target_id:'main'});
  f.runner.reply='已审阅';
  const review=f.ingress.enqueueTeam(f.db.prepare('SELECT * FROM team_deliveries WHERE plan_id=?').get(plan),f.ingress.team.get(message));
  await wait(()=>f.ingress.status(review.event_id)?.status==='delivered');
  const seen=String(f.runner.calls.at(-1)?.message||'');
  assert.equal(seen.split(uniqueBody).length-1,1,'message must appear only once in [BERNARD_TEAM_DELIVERY]');
  assert.equal(seen.split(uniqueBg).length-1,1,'background must appear only once in [BERNARD_TEAM_DELIVERY]');
  const facts=JSON.parse(seen.slice(seen.lastIndexOf('\n{')+1));
  assert.equal(facts.message,undefined);
  assert.equal(facts.background,undefined);
  assert.equal(facts.task_id,'11000000-0000-4000-8000-000000000010');
  assert.equal(facts.message_id,message);
  assert.equal(facts.attachments.length,1);
  assert.ok(typeof facts.attachments[0].id==='string'&&facts.attachments[0].id.length>0);

  // Verify foldSettledTurn still extracts message/background previews from [BERNARD_TEAM_DELIVERY].
  const fakeCtx=(assistantContent:unknown[])=>({
   sessionManager:{getBranch:()=>[
    {type:'message',id:'u1',parentId:null,timestamp:1,message:{role:'user',content:seen,timestamp:1}},
    {type:'message',id:'a1',parentId:'u1',timestamp:2,message:{role:'assistant',content:assistantContent,stopReason:'stop',timestamp:2}},
   ]},
  }) as any;
  const silentEdits=foldSettledTurn({outcome:'completed'} as any,fakeCtx([]));
  assert.equal(silentEdits.length,2);
  assert.match(String((silentEdits[0].replacement as any).content),/摘要=UNIQUE_BRANCH_BODY_/);
  const activeEdits=foldSettledTurn({outcome:'completed'} as any,fakeCtx([{type:'text',text:'已回复用户'}]));
  assert.equal(activeEdits.length,1);
  const compactText=String((activeEdits[0].replacement as any).content);
  const compactFacts=JSON.parse(compactText.slice(compactText.lastIndexOf('\n{')+1));
  assert.match(String(compactFacts.message),/^UNIQUE_BRANCH_BODY_/);
  assert.equal(compactFacts.background,uniqueBg);
 }finally{await f.close();}
});
