import {test} from 'node:test';
import assert from 'node:assert/strict';
import {MainActivity} from '../runtime/main-activity.ts';
import {MainPublication} from '../runtime/main-publication.ts';
import {randomUUID} from 'node:crypto';
const id=randomUUID();
test('受众一致的审阅只发一次粗粒度状态，原生事件、旧回调和私有标识不进入快照',()=>{
 const s=new MainActivity('epoch',()=>undefined),frames:any[]=[];s.subscribe(e=>frames.push(e));s.begin('private-review-id',true,undefined);
 for(const frame of [{type:'tool_execution_start',toolName:'secret-name',toolCallId:'secret-id'},{type:'message_update',assistantMessageEvent:{type:'thinking_delta',delta:'secret-body'}},{type:'agent_settled'}])s.observe('private-review-id',frame);
 s.finish('stale','failed');assert.equal(s.snapshot().current?.state,'background_processing');assert.equal(frames.length,2);
 s.finish('private-review-id','approved');assert.equal(frames.length,3);assert.equal(frames[2].current,null);assert.doesNotMatch(JSON.stringify(frames),/private-review-id|secret-|tool_execution/);
});

test('current-user main activity exposes only allowlisted tool metadata and survives terminal settlement',()=>{
 const s=new MainActivity('epoch',()=> 'synthetic-subject'),frames:any[]=[];s.subscribe(e=>frames.push(e));s.begin('synthetic-request',false,'synthetic-subject');
 s.observe('synthetic-request',{type:'message_update',assistantMessageEvent:{type:'thinking_delta',delta:'PRIVATE_CHAIN_OF_THOUGHT'}});
 assert.equal(s.snapshot().current?.activity,undefined);
 s.observe('synthetic-request',{type:'tool_execution_start',toolName:'Read',toolCallId:'private-call',args:{token:'PRIVATE_TOKEN'}});
 const running=s.snapshot().current!;assert.ok(running.activity);
 const createdAt=running.activity.created_at;
 assert.deepEqual(running.activity,{category:'activity',visibility:'current_user',event_id:'synthetic-request:1:1',order:1,revision:1,execution_id:'synthetic-request',display_text:'正在调用工具 Read',action:'tool',tool:{name:'Read',state:'running'},created_at:createdAt});
 assert.ok(Number.isFinite(Date.parse(createdAt)));
 assert.doesNotMatch(JSON.stringify(frames),/PRIVATE_CHAIN_OF_THOUGHT|PRIVATE_TOKEN|private-call/);
 s.observe('synthetic-request',{type:'tool_execution_end',toolCallId:'private-call'});
 assert.equal(s.snapshot().current?.activity?.display_text,'工具 Read 已完成');
 s.finish('synthetic-request','failed');
 assert.equal(s.snapshot().current?.state,'failed');
 assert.equal(s.snapshot().current?.activity?.display_text,'本次处理未完成');
 assert.equal(frames.at(-1).event,'reply.invalidate');
 assert.doesNotMatch(JSON.stringify(frames),/PRIVATE_/);
});

test('tool failures produce a safe failed action without result details',()=>{
 const s=new MainActivity('epoch',()=> 'synthetic-subject'),frames:any[]=[];s.subscribe(frame=>frames.push(frame));s.begin('synthetic-request',false,'synthetic-subject');
 s.observe('synthetic-request',{type:'tool_execution_start',toolName:'Build',toolCallId:'call-1'});
 s.observe('synthetic-request',{type:'tool_execution_end',toolCallId:'call-1',isError:true,result:'PRIVATE_TOOL_RESULT'});
 assert.equal(s.snapshot().current?.activity?.display_text,'工具 Build 未完成');assert.equal(s.snapshot().current?.activity?.tool?.state,'failed');
 assert.doesNotMatch(JSON.stringify(frames),/PRIVATE_TOOL_RESULT/);
 s.observe('synthetic-request',{type:'tool_execution_end',toolCallId:'untracked-call',toolName:'Lint\u202eCheck'});
 assert.equal(s.snapshot().current?.activity?.display_text,'工具 Lint Check 已完成');assert.equal(s.snapshot().current?.activity?.tool?.name,'Lint Check');
});

test('a new input revision clears old activity and produces revision-bound identities',()=>{
 const s=new MainActivity('epoch',()=> 'synthetic-subject');s.begin('synthetic-request',false,'synthetic-subject');
 s.observe('synthetic-request',{type:'tool_execution_start',toolName:'Search',toolCallId:'call-1'});
 assert.equal(s.snapshot().current?.activity?.revision,1);
 s.input('synthetic-request',2);
 assert.equal(s.snapshot().current?.input_version,2);assert.equal(s.snapshot().current?.activity,undefined);
 s.observe('synthetic-request',{type:'auto_retry_start'});
 assert.deepEqual(s.snapshot().current?.activity,{category:'activity',visibility:'current_user',event_id:'synthetic-request:2:2',order:2,revision:2,execution_id:'synthetic-request',display_text:'正在重试模型请求',action:'retry',created_at:s.snapshot().current?.activity?.created_at});
});

test('one final seal binds the run, input version, native entry, text and action snapshot',()=>{
 for(const mismatch of ['none','id','version','entry','text','actions']){
  const p=new MainPublication(id,1);assert.throws(()=>p.settle(id,1,'actions','NO_REPLY'),/missing/);
  p.accept({action:'seal_final',text:'NO_REPLY',entry:'final-entry'},'actions');
  const settle=()=>p.settle(mismatch==='id'?'other':id,mismatch==='version'?2:1,mismatch==='actions'?'changed':'actions',mismatch==='text'?'other':'NO_REPLY',mismatch==='entry'?'other':'final-entry');
  if(mismatch==='none')assert.deepEqual(settle(),{mode:'speak',text:'NO_REPLY'});else assert.throws(settle,/invalid/);
 }
});
test('invalidations, retired protocol frames, incomplete and duplicate seals fail closed',()=>{
 for(const frame of [
  ...['progress','delta','replace','select','open','start','end','seal','notify_owner','seal_event','invalidate'].map(action=>({action,text:'private',entry:'entry'})),
  {action:'seal_final',text:'private'}, {action:'seal_final',entry:'entry'}, {action:'seal_final',entry:'entry',text:'x'.repeat(128001)}
 ]){
  const p=new MainPublication(id,1);assert.throws(()=>p.accept(frame,'actions'),/invalid/);assert.throws(()=>p.settle(id,1,'actions','private'),/invalid/);
 }
 const p=new MainPublication(id,1),frame={action:'seal_final',entry:'final-entry',text:'body'};p.accept(frame,'actions');
 assert.throws(()=>p.accept(frame,'actions'),/invalid/);assert.throws(()=>p.settle(id,1,'actions','body'),/invalid/);
});
test('empty final text settles silently but cannot attest a different native message',()=>{
 for(const text of ['','  ']){
  const p=new MainPublication(id,1);p.accept({action:'seal_final',entry:'final-entry',text},'actions');
  assert.deepEqual(p.settle(id,1,'actions',text,'final-entry'),{mode:'silent'});
  assert.throws(()=>p.settle(id,1,'actions','PRIVATE','final-entry'),/invalid/);
 }
});
