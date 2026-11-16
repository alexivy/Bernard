import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,writeFileSync,appendFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MainSteer,withinSteerWindow,STEER_TYPE} from '../runtime/main-steer.ts';

function fixture(){
 const root=mkdtempSync(join(tmpdir(),'ledger-')),db=new DatabaseSync(join(root,'state.sqlite'));
 db.exec('CREATE TABLE main_turns(id TEXT PRIMARY KEY,route TEXT,kind TEXT,payload TEXT,status TEXT,created INTEGER,error TEXT,approved INTEGER DEFAULT 0)');
 const ledger=new MainSteer(db),file=join(root,'native.jsonl');let leaf:string|null=null,serial=0;
 writeFileSync(file,JSON.stringify({type:'session',id:'synthetic-session',version:3})+'\n');
 const append=(type:string,fields:Record<string,any>)=>{const entry={id:'entry-'+(++serial),parentId:leaf,type,...fields};appendFileSync(file,JSON.stringify(entry)+'\n');leaf=entry.id;return entry;};
 const input=(id:string,time:number,channel='webchat:a',message=id,status='pending')=>db.prepare('INSERT INTO main_turns(id,route,kind,payload,status,created) VALUES(?,?,\'user\',?,?,?)').run(id,channel,JSON.stringify({type:'prompt',message}),status,time);
 input('root',1000,'webchat:a','ROOT ORIGINAL','running');append('message',{message:{role:'user',content:'ROOT ORIGINAL'}});
 ledger.start('root','webchat:a',1000);
 const snapshot=ledger.bind('root',file,'synthetic-session');let binding={id:'root',token:'synthetic',...snapshot};
 let contextId=ledger.context(binding,leaf!,[]).context_id;
 const admit=(id:string,time=1001,channel='webchat:a')=>{input(id,time,channel);return ledger.admit(id,'root',channel,time);};
 const answer=(version=binding.authority_version)=>{const entry=append('message',{message:{role:'assistant',content:[{type:'text',text:'synthetic answer'}],stopReason:'stop'}});return ledger.checkpoint(binding,{outcome:'completed',answer:entry.id,context_version:version,context_id:contextId});};
 const persist=(batch:any)=>append('custom_message',{customType:STEER_TYPE,content:batch.content,display:false,details:batch});
 const consume=(batch:any)=>{const entry=persist(batch);const next=ledger.context(binding,leaf!,[{id:batch.batch_id,entry:entry.id,digest:batch.digest}]);contextId=next.context_id;binding={...binding,...next};return entry;};
 return {db,ledger,file,append,input,admit,answer,persist,consume,get binding(){return binding;},get leaf(){return leaf!;},close(){db.close();}};
}

test('rolling inclusive window rejects backwards, invalid and unsafe timestamps',()=>{
 for(const [anchor,now,expected] of [[1000,1000,true],[1000,21000,true],[1000,21001,false],[1000,999,false],[0,0,true],[-1,0,false],[NaN,0,false],[0,Infinity,false],[0,0.5,false],[Number.MAX_SAFE_INTEGER,Number.MAX_SAFE_INTEGER,true]] as const)assert.equal(withinSteerWindow(anchor,now),expected);
 assert.equal(withinSteerWindow(null as any,0),false);
});
test('exact channel, rolling anchor, queue/background/duplicate do not advance it',()=>{
 const f=fixture();try{
  assert(f.admit('a',21000));assert.equal(f.ledger.get('root')!.anchor,21000);
  assert.equal(f.admit('other',22000,'webchat:b'),undefined);
  assert.equal(f.admit('other-platform',22001,'feishu:a'),undefined);
  f.input('background',23000,'webchat:a','background','pending');
  assert.equal(f.ledger.admit('a','root','webchat:a',23000),undefined);
  assert.equal(f.admit('late',41001),undefined);assert.equal(f.ledger.get('root')!.anchor,21000);
  assert(f.admit('b',41000));assert(f.admit('c',61000));
  assert.equal(f.admit('backwards',60999),undefined);assert.equal(f.admit('no-channel',61001,''),undefined);
  assert.equal(f.ledger.get('root')!.anchor,61000);
  const batch=f.answer().batch!;assert.equal(batch.version,4);
  assert.deepEqual(JSON.parse(batch.content[0].text.split('\n').at(-1)).map((x:any)=>x.id),['a','b','c']);
 }finally{f.close();}
});
test('append, raw persistence, context inclusion and completed consumption are separate proofs',()=>{
 const f=fixture();try{
  f.admit('a');f.admit('b');const batch=f.answer().batch!;
  assert.equal(f.db.prepare('SELECT status FROM main_steer_batches').get()!.status,'attempted');
  assert.throws(()=>f.ledger.approve('root'),/approval_blocked/);
  assert.throws(()=>f.ledger.checkpoint(f.binding,{context_version:1}),/unresolved/);
  const entry=f.consume(batch);
  assert.equal(f.db.prepare('SELECT status FROM main_steer_batches').get()!.status,'context');assert.equal(f.ledger.get('root')!.consumed,1);
  const snapshot=f.ledger.context(f.binding,f.leaf,[{id:batch.batch_id,entry:entry.id,digest:batch.digest}]);assert.equal(snapshot.authority_version,3);
  assert.throws(()=>f.ledger.checkpoint(f.binding,{settle:true,context_version:3}),/unresolved/);
  f.answer();assert.equal(f.db.prepare('SELECT status FROM main_steer_batches').get()!.status,'consumed');
  assert(f.ledger.checkpoint(f.binding,{settle:true,context_version:3}).sealed);
  f.ledger.approve('root','synthetic answer');assert.throws(()=>f.ledger.approve('root','old answer'),/answer_mismatch/);
  assert.equal(f.admit('post-seal',1002),undefined);
 }finally{f.close();}
});
test('admission wins checkpoint race, seal wins later admission; approve independently fails closed',()=>{
 const f=fixture();try{
  f.answer();f.admit('race');
  assert.throws(()=>f.ledger.approve('root'),/approval_blocked/);
  const batch=f.ledger.checkpoint(f.binding,{settle:true,context_version:1}).batch!;
  assert(batch);assert.equal(f.ledger.get('root')!.sealed,0);
  f.consume(batch);f.answer();f.ledger.checkpoint(f.binding,{settle:true,context_version:2});
  assert.equal(f.admit('too-late',1002),undefined);
  f.ledger.approve('root');
 }finally{f.close();}
});
test('native identity/digest/active branch and epoch mismatch cannot acknowledge a batch',()=>{
 const f=fixture();try{
  f.admit('a');const batch=f.answer().batch!,entry=f.persist(batch);
  assert.throws(()=>f.ledger.context(f.binding,f.leaf,[{id:batch.batch_id,entry:entry.id,digest:'wrong'}]),/proof_invalid/);
  assert.throws(()=>f.ledger.context({...f.binding,runtime_epoch:'other'},f.leaf,[]),/execution_closed/);
  const alternate=f.append('custom_message',{customType:STEER_TYPE,content:batch.content,details:batch});
  assert.throws(()=>f.ledger.context(f.binding,f.leaf,[{id:batch.batch_id,entry:alternate.id,digest:batch.digest}]),/proof_invalid/);
  assert.equal(f.ledger.get('root')!.contextual,1);
 }finally{f.close();}
});
test('authorized source coverage refresh invalidates stale tools/actions; root stays immutable',()=>{
 const f=fixture();try{
  f.ledger.validate(f.binding);
  f.db.prepare("UPDATE main_turns SET payload=json_set(payload,'$.actions',json(?),'$.actions_version',1) WHERE id='root'").run(JSON.stringify({attachment_ids:[],team_messages:[{background:'old',message:'old'}]}));
  f.admit('correction');assert.throws(()=>f.ledger.validate(f.binding),/authority_stale/);
  const batch=f.answer().batch!;f.consume(batch);f.ledger.validate(f.binding);
  assert.equal(f.binding.authorization.includes('ROOT ORIGINAL'),true);assert.equal(f.binding.authorization.includes('correction'),true);
  assert.equal(JSON.parse(String(f.db.prepare("SELECT payload FROM main_turns WHERE id='root'").get()!.payload)).message,'ROOT ORIGINAL');
  f.answer();f.ledger.checkpoint(f.binding,{settle:true,context_version:2});assert.throws(()=>f.ledger.approve('root'),/actions_stale/);
 }finally{f.close();}
});
test('lost append ACK/restart: inspect bound JSONL, block uncertain, fallback only never attempted',()=>{
 const f=fixture();try{
  f.admit('attempted');const batch=f.answer().batch!;f.persist(batch);f.admit('unattempted',1002);
  const next=new MainSteer(f.db);assert.notEqual(next.epoch,f.ledger.epoch);next.recover();
  const row=f.db.prepare('SELECT * FROM main_steer_batches').get()!;
  assert.equal(row.status,'uncertain');assert.equal(row.error,'native_persisted_consumption_unknown');assert(row.native_entry);assert(next.blocked());
  assert.equal(f.db.prepare("SELECT status FROM main_turns WHERE id='attempted'").get()!.status,'steer_blocked');
  assert.equal(f.db.prepare("SELECT status FROM main_turns WHERE id='unattempted'").get()!.status,'pending');
  assert.equal(next.get('root')!.state,'blocked');assert.equal(next.admit('attempted','root','webchat:a',1003),undefined);
  next.start('unattempted','webchat:a',1002);assert.equal(next.get('unattempted')!.version,1);
  assert.throws(()=>next.context(f.binding,f.leaf,[]),/execution_closed/);
 }finally{f.close();}
});
test('unattempted failure fallback uses the same durable input once; completed approval survives restart',()=>{
 const f=fixture();try{
  f.admit('safe-fallback');f.ledger.finish('root',false);f.ledger.finish('root',false);
  assert.equal(f.db.prepare("SELECT count(*) n FROM main_turns WHERE id='safe-fallback'").get()!.n,1);
  assert.equal(f.db.prepare("SELECT status FROM main_turns WHERE id='safe-fallback'").get()!.status,'pending');
 }finally{f.close();}
 const g=fixture();try{
  g.admit('done');const batch=g.answer().batch!;g.consume(batch);g.answer();g.ledger.checkpoint(g.binding,{settle:true,context_version:2});
  g.ledger.atomic(()=>{g.ledger.approve('root');g.ledger.approved('root');});new MainSteer(g.db).recover();
  assert.equal(g.ledger.get('root')!.state,'completed');assert.equal(g.db.prepare("SELECT status FROM main_turns WHERE id='done'").get()!.status,'completed');
 }finally{g.close();}
});

test('persisted context plus unambiguous next native result repairs a lost consumption ACK without replay',()=>{
 const f=fixture();try{
  f.admit('consume-ack-lost');const batch=f.answer().batch!;f.consume(batch);
  f.append('message',{message:{role:'assistant',content:[{type:'text',text:'native result before ACK loss'}],stopReason:'stop'}});
  f.ledger.finish('root',false);assert(f.ledger.blocked());
  const recovered=new MainSteer(f.db);recovered.recover();
  assert.equal(recovered.blocked(),false);assert.equal(f.db.prepare('SELECT status FROM main_steer_batches').get()!.status,'consumed');
  assert.equal(f.db.prepare("SELECT status FROM main_turns WHERE id='consume-ack-lost'").get()!.status,'failed');
  assert.equal(f.db.prepare("SELECT count(*) n FROM main_turns WHERE id='consume-ack-lost'").get()!.n,1);
  assert.throws(()=>recovered.approve('root'),/approval_blocked/);
 }finally{f.close();}
});

test('accepted branch/task receipt retains its original authority version across newer inputs',()=>{
 const f=fixture();try{
  f.ledger.recordEffect(f.binding,'accepted-task-receipt');f.admit('newer instruction');
  assert.throws(()=>f.ledger.recordEffect(f.binding,'new-receipt-from-stale-tools'),/authority_stale/);
  const batch=f.answer().batch!;f.consume(batch);f.ledger.recordEffect(f.binding,'new-accepted-task-receipt');
  assert.deepEqual(f.db.prepare('SELECT receipt_id,authority_version FROM main_steer_effects ORDER BY rowid').all().map(row=>({...row})),[
   {receipt_id:'accepted-task-receipt',authority_version:1},{receipt_id:'new-accepted-task-receipt',authority_version:2}]);
 }finally{f.close();}
});
