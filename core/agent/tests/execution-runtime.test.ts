import {mockMainPublication} from './mock-main-publication.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ExecutionContexts} from '../runtime/execution-context.ts';
import {MainIngress} from '../runtime/main-ingress.ts';
import type {MainRunner,Frame} from '../runtime/main-pi.ts';

const projection='id,mode,parent_context_id,source_route_id,source_message_id,session_file,session_id,turn_id,run_status,created,ended,error';
const wait=async(check:()=>boolean)=>{const deadline=Date.now()+6000;while(!check()){if(Date.now()>deadline)throw Error('execution runtime test deadline');await new Promise(r=>setTimeout(r,5));}};
const noSideTables=(db:DatabaseSync)=>assert(!db.prepare("SELECT name FROM sqlite_master WHERE name IN ('router_observations','router_observation_attempts','main_observations')").get());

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
   const {token}=db.prepare('SELECT token FROM execution_contexts WHERE id=?').get(turn.id)!;return mockMainPublication(ingress,{id:String(turn.id),token:String(token)},'synthetic reply body');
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
