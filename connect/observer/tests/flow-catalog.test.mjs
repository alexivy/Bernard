import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,readdirSync,renameSync,symlinkSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createFlowCatalog} from '../lib/flow-catalog.mjs';

// Synthetic broker facts only. No runtime constructors, instance state, or migrations.
function fixture(){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'observer-flow-'))),directory=join(root,'.bernard/agent');
  mkdirSync(directory,{recursive:true});const filename=join(directory,'tasks.sqlite'),db=new DatabaseSync(filename);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE routes(id TEXT PRIMARY KEY,request TEXT,context TEXT,status TEXT,result TEXT,error TEXT,notified INTEGER);
    CREATE TABLE route_origins(route_id TEXT PRIMARY KEY,origin TEXT);
    CREATE TABLE task_sources(task_id TEXT,route_id TEXT,origin TEXT);
    CREATE TABLE execution_receipts(context_id TEXT,receipt_id TEXT,tool_finished INTEGER);
    CREATE TABLE execution_tasks(context_id TEXT,task_id TEXT,revision INTEGER);
    CREATE TABLE execution_contexts(id TEXT PRIMARY KEY,token TEXT,origin TEXT,mode TEXT,session_id TEXT,turn_id TEXT,prompt_status TEXT,created INTEGER,session_file TEXT,parent_context_id TEXT,source_route_id TEXT,source_message_id TEXT,run_status TEXT,ended INTEGER,error TEXT);
    CREATE TABLE main_state(id INTEGER PRIMARY KEY,session_file TEXT,session_id TEXT);
    CREATE TABLE main_turns(id TEXT PRIMARY KEY,route TEXT,kind TEXT,payload TEXT,status TEXT,result TEXT,error TEXT,due INTEGER,created INTEGER,attempts INTEGER,approved INTEGER);
    CREATE TABLE team_messages(message_id TEXT PRIMARY KEY,producer_key TEXT,payload_digest TEXT,source_event_key TEXT,sender_kind TEXT,source_task_id TEXT,source_revision INTEGER,execution_context_id TEXT,origin TEXT,kind TEXT,background TEXT,message TEXT,attachments TEXT,related_message_ids TEXT,in_reply_to TEXT,dispatch_class TEXT,trusted_target TEXT,route_status TEXT,attempts INTEGER,due INTEGER,error TEXT,created INTEGER,updated INTEGER);
    CREATE TABLE team_route_plans(plan_id INTEGER PRIMARY KEY,message_id TEXT,attempt_no INTEGER,source TEXT,input_snapshot TEXT,decision TEXT,status TEXT,error TEXT,created INTEGER,operation_refs TEXT,external_ref TEXT);
    CREATE TABLE team_deliveries(delivery_id INTEGER PRIMARY KEY,message_id TEXT,plan_id INTEGER,target_kind TEXT,target_id TEXT,target_revision INTEGER,target_session TEXT,executor TEXT,reply_to_message_id TEXT,background TEXT,message TEXT,attachments TEXT,depends_on_op TEXT,status TEXT,blocked_reason TEXT,attempts INTEGER,due INTEGER,error TEXT,receiver_key TEXT,receipt TEXT,inflight_run_id TEXT,fault_message_id TEXT,created INTEGER,updated INTEGER);
    CREATE TABLE branch_admission_ops(id TEXT PRIMARY KEY,batch_receipt TEXT,seq INTEGER,action TEXT,task_id TEXT,status TEXT,result TEXT,error TEXT,created INTEGER);
    CREATE TABLE tasks(id TEXT PRIMARY KEY,title TEXT,cwd TEXT,status TEXT,revision INTEGER,session_file TEXT,created INTEGER,updated INTEGER);
  `);
  const put=(table,values)=>{const keys=Object.keys(values);db.prepare(`INSERT INTO ${table}(${keys.join(',')}) VALUES(${keys.map(()=>'?').join(',')})`).run(...Object.values(values));};
  const route=(id,extra={})=>put('routes',{id,request:'synthetic handoff '+id,context:'synthetic recent context',status:'completed',result:'{}',error:'',notified:0,...extra});
  const main=(id,extra={})=>put('main_turns',{id,route:'synthetic:route',kind:'user',payload:JSON.stringify({message:'synthetic input '+id}),status:'pending',result:null,error:null,due:0,created:100,attempts:0,approved:0,...extra});
  const message=(id,extra={})=>put('team_messages',{message_id:id,sender_kind:'branch',source_task_id:null,source_revision:1,execution_context_id:null,origin:JSON.stringify({role:'branch',project:'synthetic',channel:'synthetic:owner',token:'PRIVATE_ORIGIN_TOKEN'}),kind:'message',background:'synthetic background',message:'synthetic body '+id,attachments:'[]',related_message_ids:'[]',dispatch_class:'internal',trusted_target:'{}',route_status:'routed',attempts:0,due:0,created:100,updated:100,...extra});
  const task=(id,extra={})=>put('tasks',{id,title:'synthetic task '+id,cwd:root,status:'running',revision:1,session_file:null,created:100,updated:100,...extra});
  const operation=(id,extra={})=>put('branch_admission_ops',{id,batch_receipt:'route:one',seq:0,action:JSON.stringify({op:'start',title:'synthetic job',instruction:'synthetic instruction',executor:'pi-subagents-sdk'}),task_id:'',status:'admitted',result:'[]',error:'',created:100,...extra});
  const delivery=(id,messageId,extra={})=>put('team_deliveries',{delivery_id:id,message_id:messageId,plan_id:1,target_kind:'main',target_id:'main',target_revision:1,executor:'main',background:'synthetic delivery background',message:'synthetic delivery body',attachments:'[]',status:'delivered',blocked_reason:null,attempts:0,due:0,error:null,receiver_key:'team-delivery:'+id,receipt:'{}',created:100,updated:100,...extra});
  const plan=(id,messageId,extra={})=>put('team_route_plans',{plan_id:id,message_id:messageId,attempt_no:1,source:'router',input_snapshot:JSON.stringify({message:'synthetic plan input',background:'synthetic plan background'}),decision:JSON.stringify({task_actions:[],deliveries:[]}),status:'accepted',error:null,created:100,operation_refs:'[]',...extra});
  const native=(name='native.jsonl')=>{const filename=join(directory,name);writeFileSync(filename,JSON.stringify({type:'session',id:'synthetic-native-session'})+'\n');return filename;};
  return {root,directory,filename,db,put,route,main,message,task,operation,delivery,plan,native};
}
function text(catalog,kind,id,key){const item=catalog.readRecord(kind,id).items.find(item=>item.id==='field:'+key);assert(item);return catalog.readText(kind,id,item.ref);}
function allPages(catalog,kind,options={}){const output=[];let cursor=null;do{const page=catalog.listRecords({kind,...options,cursor});output.push(...page.records);cursor=page.next_cursor;}while(cursor);return output;}

test('flow projections stay bounded, follow live WAL, and never create timestamps for routes',()=>{
  const f=fixture();let c;
  try{
    for(let index=0;index<43;index++)f.route('route:'+index,{request:'x'.repeat(25000),status:index%2?'completed':'pending'});
    const schema=f.db.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all(),before=readFileSync(f.filename);c=createFlowCatalog(f.root);
    const first=c.listRecords({kind:'route'});assert.equal(first.records.length,20);assert(first.records.every(row=>row.preview.length===600&&!('created' in row)));assert(first.notice);
    const rows=allPages(c,'route');assert.equal(rows.length,43);assert.equal(new Set(rows.map(row=>row.id)).size,43);assert.deepEqual(rows.slice(0,3).map(row=>row.id),['route:42','route:41','route:40']);
    assert.equal(text(c,'route','route:0','handoff').text.length,16000);assert(text(c,'route','route:0','handoff').truncated);
    assert.throws(()=>c.listRecords({kind:'route',status:'pending',cursor:first.next_cursor}),{code:'OBSERVER_FLOW_CURSOR_INVALID'});
    assert.throws(()=>c.listRecords({kind:'message',cursor:first.next_cursor}),{code:'OBSERVER_FLOW_CURSOR_INVALID'});
    for(const input of [{limit:21},{limit:0},{query:'x'.repeat(121)},{status:'x'.repeat(81)},{kind:'unknown'}])assert.throws(()=>c.listRecords(input),{code:'OBSERVER_FLOW_ARGUMENT_INVALID'});
    f.route('route:live');assert.equal(c.listRecords({kind:'route'}).records[0].id,'route:live');
    assert.deepEqual(f.db.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all(),schema);assert.deepEqual(readFileSync(f.filename),before);
  }finally{c?.close();f.db.close();}
});

test('literal searches and IDs with punctuation remain identifiers, and text refs are parent-bound',()=>{
  const f=fixture();let c;
  try{
    const id='uuid:hash/path?query=1_100%';f.route(id,{request:'literal_100% body needle'});f.route('other',{request:'literalX100Y body needle'});c=createFlowCatalog(f.root);
    assert.deepEqual(c.listRecords({kind:'route',query:'_100%'}).records.map(row=>row.id),[id]);assert.equal(c.listRecords({kind:'route',query:"' OR 1=1 --"}).records.length,0);
    assert.equal(c.listRecords({kind:'route',query:'body needle'}).records.length,0);assert.equal(c.listRecords({kind:'route',query:'completed'}).records.length,2);
    const detail=c.readRecord('route',id);assert.equal(detail.record.id,id);const ref=detail.items[0].ref;
    assert.throws(()=>c.readText('route','other',ref),{code:'OBSERVER_FLOW_REFERENCE_INVALID'});
    const fake=Buffer.from(JSON.stringify({v:1,...JSON.parse(Buffer.from(ref,'base64url')),key:'token'})).toString('base64url');
    assert.throws(()=>c.readText('route',id,fake),{code:'OBSERVER_FLOW_REFERENCE_INVALID'});
    assert.throws(()=>c.readRecord('route','bad\nkey'),{code:'OBSERVER_FLOW_ARGUMENT_INVALID'});assert.throws(()=>c.readRecord('route','a'.repeat(513)),{code:'OBSERVER_FLOW_ARGUMENT_INVALID'});
    const page=c.readRecord('route',id,{limit:2});assert.equal(page.items.length,2);assert(page.next_cursor);
    assert.throws(()=>c.readRecord('route','other',{limit:2,cursor:page.next_cursor}),{code:'OBSERVER_FLOW_CURSOR_INVALID'});
  }finally{c?.close();f.db.close();}
});

test('Main source filtering preserves completed user turns and binds pagination to the source',()=>{
  const f=fixture();let c;
  try{
    for(let index=0;index<25;index++)f.main('user:'+index,{kind:index%2?'reply':'user',payload:JSON.stringify({type:'prompt',message:'synthetic input'}),status:index%2?'delivered':'pending'});
    f.main('context-user',{kind:'reply',payload:'{broken',status:'delivered'});
    f.put('execution_contexts',{id:'context-user',mode:'user',created:100});
    f.main('review',{kind:'review',payload:JSON.stringify({notice:{message:'synthetic background result'}})});
    f.main('failure-receipt',{kind:'reply',payload:JSON.stringify({system_fault_of:'user:0',decision:{send:true,message:'synthetic failure receipt'}})});
    f.main('unknown',{kind:'unsupported'});
    const schema=f.db.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all();c=createFlowCatalog(f.root);
    const first=c.listRecords({kind:'main',source:'user'});assert.equal(first.records.length,20);assert(first.next_cursor);
    const user=allPages(c,'main',{source:'user'});assert.equal(user.length,26);assert(user.every(row=>row.source==='user'));assert(user.some(row=>row.id==='user:1'&&row.status==='delivered'));
    assert.deepEqual(c.listRecords({kind:'main',source:'review'}).records.map(row=>row.id),['review']);
    assert.deepEqual(c.listRecords({kind:'main',source:'reply'}).records.map(row=>row.id),['failure-receipt']);
    assert.equal(allPages(c,'main').length,29);assert.equal(c.readRecord('main','unknown').record.source,'unknown');
    assert.deepEqual(c.listRecords({kind:'main',source:'user',query:'context-user',status:'delivered'}).records.map(row=>row.id),['context-user']);
    assert.throws(()=>c.listRecords({kind:'main',source:'review',cursor:first.next_cursor}),{code:'OBSERVER_FLOW_CURSOR_INVALID'});
    for(const input of [{kind:'main',source:'invalid'},{kind:'main',source:null},{kind:'route',source:'user'}])assert.throws(()=>c.listRecords(input),{code:'OBSERVER_FLOW_ARGUMENT_INVALID'});
    f.db.prepare("UPDATE main_turns SET kind='reply',status='delivered' WHERE id='user:0'").run();
    assert(c.listRecords({kind:'main',source:'user',query:'user:0'}).records.some(row=>row.id==='user:0'));
    assert.deepEqual(f.db.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all(),schema);
  }finally{c?.close();f.db.close();}
});

test('Main overview omits absent errors and preserves the saved error text',()=>{
  const f=fixture();let c;
  try{
    for(const [id,error]of [['null',null],['empty',''],['whitespace',' \n\t '],['failed','synthetic processing failure'],['literal','未记录']])f.main(id,{error});
    c=createFlowCatalog(f.root);
    for(const id of ['null','empty','whitespace'])assert(!c.readRecord('main',id).items.some(item=>item.id==='field:error'));
    assert.equal(text(c,'main','failed','error').text,'synthetic processing failure');
    assert.equal(text(c,'main','literal','error').text,'未记录');
    f.db.prepare('UPDATE main_turns SET error=? WHERE id=?').run('synthetic retry failure','null');assert.equal(text(c,'main','null','error').text,'synthetic retry failure');
    f.db.prepare('UPDATE main_turns SET error=NULL WHERE id=?').run('failed');assert(!c.readRecord('main','failed').items.some(item=>item.id==='field:error'));
  }finally{c?.close();f.db.close();}
});

test('missing or incompatible schemas and invalid JSON are explicit without initialization or migration',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'observer-flow-empty-'))),empty=createFlowCatalog(root);
  assert.equal(empty.listRecords({kind:'main'}).available,false);assert.deepEqual(readdirSync(root),[]);empty.close();
  const f=fixture();let c;
  try{
    f.route('old-route');f.main('bad-main',{payload:'{broken'});f.message('bad-message',{origin:'{broken'});f.db.exec('ALTER TABLE execution_contexts DROP COLUMN source_route_id; DROP TABLE branch_admission_ops;');
    const schema=f.db.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all();c=createFlowCatalog(f.root);
    assert.equal(c.listRecords({kind:'router'}).available,false);assert(c.readRecord('route','old-route').gaps.length);assert(c.readRecord('route','old-route',{section:'router'}).notice);
    assert.deepEqual(c.readRecord('route','old-route',{section:'links'}).items,[]);assert(c.readRecord('route','old-route',{section:'admission'}).notice);
    assert(c.readRecord('main','bad-main').gaps.some(value=>value.includes('结构化')));assert(c.readRecord('message','bad-message').gaps.some(value=>value.includes('结构化')));
    assert.deepEqual(f.db.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all(),schema);
    f.db.exec('ALTER TABLE routes RENAME COLUMN request TO incompatible_request');assert.throws(()=>c.listRecords({kind:'route'}),{code:'OBSERVER_FLOW_SCHEMA_UNAVAILABLE'});
  }finally{c?.close();f.db.close();}
});

test('main content projection separates input, processing, decision and delivery while excluding private payloads',()=>{
  const f=fixture();let c;
  try{
    const secret='SYNTHETIC_FORBIDDEN_SECRET',payload={message:'synthetic user input',images:[{data:secret.repeat(100000)}],headers:{authorization:secret},actions:{secret},background:'synthetic background',notice:{message:'synthetic notice',background:'synthetic notice background',attachments:[{path:secret,data:secret}]},decision:{send:true,message:'synthetic final',attachment_ids:['attachment-one'],images:[{data:secret}],team_messages:[{message:secret}]},delivered:['text']};
    f.main('send-pending',{payload:JSON.stringify(payload),status:'decided',attempts:2,due:999,approved:1});
    f.main('silent',{payload:JSON.stringify({message:'silent input',decision:{send:false,message:'',attachment_ids:[]},delivered:[]}),status:'suppressed'});
    f.main('sent',{payload:JSON.stringify({decision:{send:true,message:'already delivered',attachment_ids:[]},delivered:['text']}),kind:'reply',status:'delivered'});
    f.put('execution_contexts',{id:'send-pending',token:secret,origin:JSON.stringify({control_token:secret}),mode:'user',session_id:'sid',turn_id:'entry',created:100,run_status:'completed',ended:110});c=createFlowCatalog(f.root);
    const responses=[c.listRecords({kind:'main'}),c.readRecord('main','send-pending')];
    for(const item of responses[1].items)responses.push(c.readText('main','send-pending',item.ref));
    assert(!JSON.stringify(responses).includes(secret));assert(JSON.stringify(responses).length<16000);
    assert.equal(text(c,'main','send-pending','input').text,'synthetic user input');assert.equal(text(c,'main','send-pending','background').text,'synthetic notice background');assert.equal(text(c,'main','send-pending','result').text,'synthetic final');
    assert.equal(JSON.parse(text(c,'main','send-pending','processing').text).processing_status,'completed');
    const pending=JSON.parse(text(c,'main','send-pending','decision').text),silent=JSON.parse(text(c,'main','silent','decision').text),sent=JSON.parse(text(c,'main','sent','decision').text);
    assert.equal(pending.delivery_status,'decided');assert.equal(pending.send,true);assert.equal(pending.attempts,2);assert.deepEqual(pending.delivered_parts,['text']);
    assert.equal(silent.delivery_status,'suppressed');assert.equal(silent.send,false);assert.equal(sent.delivery_status,'delivered');
    assert.equal(JSON.parse(text(c,'main','send-pending','source').text).delivery_route,'synthetic:route');
    assert.deepEqual(c.listRecords({kind:'main',query:'reply'}).records.map(row=>row.id),['sent']);assert.equal(c.listRecords({kind:'main',query:'synthetic final'}).records.length,0);
  }finally{c?.close();f.db.close();}
});

test('message failures show the saved error and retry facts without disclosing trusted-target controls',()=>{
  const f=fixture();let c;
  try{
    f.message('failed-message',{route_status:'route_failed',attempts:3,due:4321,error:'synthetic route failure',trusted_target:JSON.stringify({target_kind:'main',control_token:'SYNTHETIC_PRIVATE_CONTROL'})});c=createFlowCatalog(f.root);
    const routing=JSON.parse(text(c,'message','failed-message','routing').text);assert.equal(routing.route_status,'route_failed');assert.equal(routing.attempts,3);assert.equal(routing.next_retry_due,4321);assert.equal(routing.error,'synthetic route failure');assert.equal(text(c,'message','failed-message','error').text,'synthetic route failure');
    assert(!JSON.stringify(c.readRecord('message','failed-message')).includes('SYNTHETIC_PRIVATE_CONTROL'));assert.deepEqual(c.listRecords({kind:'message',query:'branch'}).records.map(row=>row.id),['failed-message']);
  }finally{c?.close();f.db.close();}
});

test('broker relations use saved IDs and accepted operation refs rather than time or text matches',()=>{
  const f=fixture();let c;
  try{
    f.route('route-one');f.route('unrelated');f.main('main-one');f.main('unrelated-main');f.task('source-task');f.task('target-task');f.task('admitted-task');f.task('unrelated-task');
    f.put('execution_receipts',{context_id:'main-one',receipt_id:'route-one',tool_finished:1});f.put('execution_receipts',{context_id:'unrelated-main',receipt_id:'unrelated',tool_finished:1});f.put('execution_tasks',{context_id:'main-one',task_id:'target-task',revision:1});
    f.put('task_sources',{task_id:'source-task',route_id:'route-one',origin:'{}'});f.put('task_sources',{task_id:'unrelated-task',route_id:'unrelated',origin:'{}'});
    f.operation('operation:recorded',{batch_receipt:'route:route-one',result:JSON.stringify([{id:'admitted-task',revision:1}])});
    f.message('incoming',{source_task_id:'source-task'});f.message('outgoing',{execution_context_id:'main-one'});f.message('unrelated-message');
    f.plan(1,'incoming',{operation_refs:JSON.stringify(['operation:accepted'])});f.plan(2,'incoming',{attempt_no:2,status:'rejected',operation_refs:JSON.stringify(['operation:rejected'])});
    f.operation('operation:accepted',{batch_receipt:'synthetic-custom-receipt',task_id:'target-task'});f.operation('operation:rejected',{batch_receipt:'route:message:incoming'});
    f.delivery(1,'incoming',{receiver_key:'main-one'});f.delivery(2,'outgoing',{target_kind:'task',target_id:'target-task'});f.delivery(3,'unrelated-message');
    f.db.prepare('UPDATE main_turns SET payload=? WHERE id=?').run(JSON.stringify({delivery_ids:[1]}),'main-one');c=createFlowCatalog(f.root);
    const links=c.readRecord('route','route-one',{section:'links'}).items.map(item=>item.link);assert.deepEqual(new Set(links.map(item=>item.kind+':'+item.id)),new Set(['main:main-one','task:source-task','task:admitted-task']));
    assert.deepEqual(c.readRecord('main','main-one',{section:'routes'}).items.map(item=>item.link.id),['route-one']);assert.deepEqual(c.readRecord('main','main-one',{section:'tasks'}).items.map(item=>item.link.id),['target-task']);
    assert.deepEqual(new Set(c.readRecord('main','main-one',{section:'messages'}).items.map(item=>item.link.id)),new Set(['incoming','outgoing']));
    assert.deepEqual(c.readRecord('main','main-one',{section:'deliveries'}).items.map(item=>item.id),['2']);
    const ops=c.readRecord('message','incoming',{section:'admission'});assert.deepEqual(ops.items.map(item=>item.id),['operation:accepted']);assert.deepEqual(ops.items[0].link,{kind:'task',id:'target-task'});assert(c.readText('message','incoming',ops.items[0].ref).text.includes('operation:accepted'));
    assert.deepEqual(new Set(c.readRecord('message','incoming',{section:'links'}).items.map(item=>item.link.kind+':'+item.link.id)),new Set(['task:source-task','main:main-one']));
  }finally{c?.close();f.db.close();}
});

test('plan and ACK sections sanitize snapshots and paginate children independently',()=>{
  const f=fixture();let c;
  try{
    const secret='FORBIDDEN_PLAN_OR_ACK';f.message('message');
    for(let index=1;index<=23;index++){
      f.plan(index,'message',{attempt_no:index,status:index===23?'accepted':'rejected',input_snapshot:JSON.stringify({source:{sender_kind:'branch',origin:{role:'branch',project:'synthetic',token:secret}},message:'synthetic input',background:'synthetic background',catalog:{token:secret}}),decision:JSON.stringify({task_actions:[{op:'start',title:'job',instruction:'do job',executor:'pi-subagents-sdk',control_token:secret}],deliveries:[{target_kind:'main',target_id:'main',message:'synthetic next',background:'synthetic bg',attachments:[{data:secret}]}],private:secret})});
      f.delivery(index,'message',{receipt:JSON.stringify({executor:'main',session_id:'synthetic-sid',entry_id:'synthetic-entry',token:secret,payload:{data:secret}}),blocked_reason:index===23?'waiting for dependency':null,status:index===23?'blocked':'delivered'});
    }
    c=createFlowCatalog(f.root);const first=c.readRecord('message','message',{section:'plans'}),second=c.readRecord('message','message',{section:'plans',cursor:first.next_cursor});assert.equal(first.items.length,20);assert.equal(second.items.length,3);
    const planText=c.readText('message','message',first.items[0].ref);assert(!planText.text.includes(secret));assert(planText.text.includes('synthetic input'));
    const deliveries=c.readRecord('message','message',{section:'deliveries'});assert.equal(deliveries.items.length,20);assert.equal(deliveries.items[0].status,'blocked');const ack=c.readText('message','message',deliveries.items[0].ref);assert(!ack.text.includes(secret));assert(ack.text.includes('synthetic-entry'));
    assert.throws(()=>c.readRecord('message','message',{section:'deliveries',cursor:first.next_cursor}),{code:'OBSERVER_FLOW_CURSOR_INVALID'});
  }finally{c?.close();f.db.close();}
});

test('Router and main scopes use saved execution contexts and never infer from current main state',()=>{
  const f=fixture();let c;
  try{
    const file=f.native();f.route('historical');f.route('current');f.main('recorded-main');f.main('unbound-main');f.main('historical-main');
    f.put('execution_contexts',{id:'router-one',token:'PRIVATE_ROUTER_TOKEN',origin:'{}',mode:'router',source_route_id:'current',parent_context_id:'recorded-main',session_file:file,run_status:'completed',created:100,ended:110});
    f.put('execution_contexts',{id:'recorded-main',token:'PRIVATE_MAIN_TOKEN',origin:'{}',mode:'user',session_file:file,session_id:'recorded-sid',turn_id:'recorded-user-entry',run_status:'completed',created:100,ended:110});
    f.put('main_state',{id:1,session_file:file,session_id:'current-sid'});
    f.put('execution_contexts',{id:'unbound-main',token:'PRIVATE_CONTEXT_TOKEN',origin:'{}',mode:'user',session_id:'current-sid',turn_id:'native-entry:unbound',prompt_status:'ready',created:100});
    f.put('execution_contexts',{id:'historical-main',token:'PRIVATE_CONTEXT_TOKEN',origin:'{}',mode:'review',session_file:file,session_id:'old-sid',turn_id:'native-entry:historical',run_status:'failed',created:90,ended:95,error:'synthetic main processing failure'});
    c=createFlowCatalog(f.root);const router=c.nativeSession('router','router-one');assert.equal(router.session_file,file);assert.equal(router.revision,0);assert.equal(router.executor,'pi-subagents-sdk');
    assert.deepEqual(c.nativeSession('main','recorded-main').native_scope,{session_id:'recorded-sid',start_entry_id:'recorded-user-entry'});assert.deepEqual(c.nativeSession('main','historical-main').native_scope,{session_id:'old-sid',start_entry_id:'native-entry:historical'});assert.equal(c.nativeSession('main','unbound-main'),null);
    assert(c.readRecord('route','historical').gaps.length);assert(c.readRecord('main','unbound-main').gaps.length);assert.equal(c.readRecord('route','current',{section:'router'}).items[0].link.id,'router-one');
    const attempts=c.readRecord('router','router-one',{section:'attempts'});assert.deepEqual(attempts.items,[]);assert.equal(attempts.notice,'校验尝试从绑定原生会话按需读取');
    const execution=JSON.parse(text(c,'router','router-one','execution').text);assert.equal(execution.parent_context_id,'recorded-main');assert.equal(execution.processing_status,'completed');assert.equal(execution.started,100);assert(!JSON.stringify(execution).includes('PRIVATE_ROUTER_TOKEN'));
    assert(c.listRecords({kind:'router'}).records[0].has_session);assert.equal(c.listRecords({kind:'router'}).records[0].created,100);assert(!c.listRecords({kind:'main',query:'unbound-main'}).records[0].has_session);
    assert.equal(JSON.parse(text(c,'main','historical-main','processing').text).processing_status,'failed');
    const outside=realpathSync(mkdtempSync(join(tmpdir(),'observer-flow-outside-'))),outsideFile=join(outside,'session.jsonl');writeFileSync(outsideFile,'synthetic outside');f.db.prepare('UPDATE execution_contexts SET session_file=? WHERE id=?').run(outsideFile,'router-one');assert.equal(c.nativeSession('router','router-one'),null);
  }finally{c?.close();f.db.close();}
});

test('source replacements and symlinked DB paths fail explicitly without reconnecting',()=>{
  const f=fixture();let c;
  try{
    f.route('one');c=createFlowCatalog(f.root);c.listRecords({kind:'route'});f.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');renameSync(f.filename,f.filename+'.old');const replacement=new DatabaseSync(f.filename);replacement.close();assert.throws(()=>c.listRecords({kind:'route'}),{code:'OBSERVER_FLOW_SOURCE_CHANGED'});
    const target=realpathSync(mkdtempSync(join(tmpdir(),'observer-flow-link-')));symlinkSync(join(f.root,'.bernard'),join(target,'.bernard'));const linked=createFlowCatalog(target);assert.throws(()=>linked.listRecords({kind:'route'}),{code:'OBSERVER_FLOW_UNSAFE_SOURCE'});linked.close();
    c.close();c.close();assert.throws(()=>c.listRecords({kind:'route'}),{code:'OBSERVER_FLOW_CLOSED'});
  }finally{c?.close();f.db.close();}
});

test('retired observation tables are ignored even when their rows claim matching sources or sessions',()=>{
  const f=fixture();let c;
  try{
    const file=f.native(),secret='SYNTHETIC_RETIRED_PRIVATE_VALUE';f.route('route');f.message('message');f.main('main');
    f.put('execution_contexts',{id:'current-router',mode:'router',token:secret,origin:JSON.stringify({token:secret}),source_route_id:'route',session_file:file,run_status:'completed',created:100,ended:101});
    f.put('execution_contexts',{id:'unknown-router',mode:'router',token:secret,origin:'{}',run_status:'running',created:102});
    f.put('execution_contexts',{id:'message-router',mode:'router',token:secret,origin:'{}',source_message_id:'message',run_status:'failed',created:103,error:'synthetic EC failure'});
    f.db.exec(`CREATE TABLE router_observations(id TEXT PRIMARY KEY,kind TEXT,route_id TEXT,message_id TEXT,serial INTEGER,session_file TEXT,status TEXT,started INTEGER,ended INTEGER,error TEXT);
      CREATE TABLE router_observation_attempts(observation_id TEXT,attempt INTEGER,tool_call_id TEXT,status TEXT,effect TEXT,error TEXT,created INTEGER);
      CREATE TABLE main_observations(turn_id TEXT PRIMARY KEY,session_file TEXT,session_id TEXT,native_turn_id TEXT,started INTEGER,ended INTEGER,status TEXT,error TEXT);`);
    f.put('router_observations',{id:'retired-router',kind:'task_request',route_id:'route',session_file:file,status:'completed',started:100,error:secret});
    f.put('router_observation_attempts',{observation_id:'current-router',attempt:1,status:'accepted',effect:'accepted',error:secret,created:100});
    f.put('main_observations',{turn_id:'main',session_file:file,session_id:'retired-sid',native_turn_id:'retired-entry',status:'completed',started:100,error:secret});
    const schema=f.db.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all();c=createFlowCatalog(f.root);
    const routers=c.listRecords({kind:'router'});assert.deepEqual(routers.records.map(row=>row.id),['message-router','unknown-router','current-router']);assert(routers.records[1].title.includes('来源未记录'));assert(!JSON.stringify(routers).includes(secret));
    assert.deepEqual(c.readRecord('route','route',{section:'router'}).items.map(item=>item.link.id),['current-router']);assert.deepEqual(c.readRecord('message','message',{section:'router'}).items.map(item=>item.link.id),['message-router']);
    assert.throws(()=>c.readRecord('router','retired-router'),{code:'OBSERVER_FLOW_NOT_FOUND'});assert.equal(c.nativeSession('main','main'),null);assert(JSON.parse(text(c,'main','main','processing').text).notice);
    const attempts=c.readRecord('router','current-router',{section:'attempts'});assert.deepEqual(attempts.items,[]);assert.equal(attempts.notice,'校验尝试从绑定原生会话按需读取');
    const fieldRef=c.readRecord('router','current-router').items[0].ref,oldAttemptRef=Buffer.from(JSON.stringify({...JSON.parse(Buffer.from(fieldRef,'base64url')),type:'attempt',key:'1'})).toString('base64url');assert.throws(()=>c.readText('router','current-router',oldAttemptRef),{code:'OBSERVER_FLOW_REFERENCE_INVALID'});
    const publicValues=[c.readRecord('router','current-router'),text(c,'router','current-router','execution'),c.readRecord('main','main')];assert(!JSON.stringify(publicValues).includes(secret));
    assert.deepEqual(f.db.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all(),schema);
  }finally{c?.close();f.db.close();}
});

test('old execution-context schemas expose business facts but leave missing new associations as gaps',()=>{
  const f=fixture();let c;
  try{
    const file=f.native();f.route('route');f.main('main',{payload:JSON.stringify({message:'synthetic older input',decision:{send:false,message:'',attachment_ids:[]}}),status:'suppressed'});
    f.db.exec('DROP TABLE execution_contexts; CREATE TABLE execution_contexts(id TEXT PRIMARY KEY,token TEXT,origin TEXT,mode TEXT,session_id TEXT,turn_id TEXT,prompt_status TEXT,created INTEGER);');
    f.put('execution_contexts',{id:'main',token:'SYNTHETIC_LEGACY_TOKEN',origin:'{}',mode:'user',session_id:'same-current-sid',turn_id:'same-current-entry',prompt_status:'ready',created:100});f.put('main_state',{id:1,session_file:file,session_id:'same-current-sid'});f.put('execution_receipts',{context_id:'main',receipt_id:'route',tool_finished:1});
    const schema=f.db.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all();c=createFlowCatalog(f.root);
    const router=c.listRecords({kind:'router'});assert.equal(router.available,false);assert.deepEqual(router.records,[]);assert(router.gaps.length);assert(c.readRecord('route','route').gaps.length);assert.deepEqual(c.readRecord('route','route',{section:'router'}).items,[]);
    assert.equal(text(c,'main','main','input').text,'synthetic older input');assert.equal(JSON.parse(text(c,'main','main','decision').text).send,false);assert.equal(c.nativeSession('main','main'),null);assert(JSON.parse(text(c,'main','main','processing').text).notice);assert(c.readRecord('main','main').gaps.length);
    assert.deepEqual(c.readRecord('main','main',{section:'routes'}).items.map(item=>item.link.id),['route']);assert.deepEqual(c.readRecord('route','route',{section:'links'}).items.map(item=>item.link.id),['main']);assert.deepEqual(f.db.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all(),schema);
  }finally{c?.close();f.db.close();}
});
