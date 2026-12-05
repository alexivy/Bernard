import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parseMainDecision,parseMainActions} from '../runtime/main-decision.ts';
import {NOTICE_TEXT_LIMIT} from '../runtime/notice-contract.ts';

test('final text and Markdown are preserved verbatim; only structured silent suppresses',()=>{
 for(const text of ['已处理。','**结果**\n\n- 第一项','{"example":true}','{"send":false}','```json\n{"a":1}\n```','正文中包含 NO_REPLY','NO_REPLY','NO_REPLY\n说明']){
  assert.deepEqual(parseMainDecision({mode:'speak',text}),{send:true,message:text,attachment_ids:[],team_messages:[]});
 }
 for(const text of ['',' \n '])assert.throws(()=>parseMainDecision({mode:'speak',text}),/main_publication_empty/);
 assert.throws(()=>parseMainDecision('NO_REPLY' as any),/main_publication_invalid/);
 assert.throws(()=>parseMainDecision({mode:'speak',text:'x'.repeat(NOTICE_TEXT_LIMIT+1)}),/main_publication_invalid/);

});
test('tool actions separate user attachments and internal collaboration from final text',()=>{
 for(const send of [true,false])for(const team of [true,false]){
  const result=parseMainDecision(send?{mode:'speak',text:'user'}:{mode:'silent'},[],team?{team_messages:[{background:'existing work',message:'branch',target_task_id:'task-1'}]}:{});
  assert.equal(result.send,send);assert.equal(result.team_messages[0]?.message,team?'branch':undefined);
 }
 assert.throws(()=>parseMainDecision({mode:'silent'},[{id:'snap'}],{attachment_ids:['snap']}),/silent_delivery/);
 const artifact={artifact_id:'12345678-abcd-4abc-8def-0123456789ab',revision:1};
 for(const actions of [{artifact_publications:[artifact]},{artifact_withdrawal:artifact},{result_for:'task:synthetic@1'}]){
  assert.throws(()=>parseMainDecision({mode:'silent'},[],actions),/silent_delivery/);
  assert.throws(()=>parseMainDecision({mode:'speak',text:''},[{id:'snap'}],{...actions,attachment_ids:['snap']}),/empty/);
 }
 const result=parseMainDecision({mode:'speak',text:''},[{id:'snap'}],{attachment_ids:['snap']});
 assert.equal(result.send,true);assert.equal(result.message,'');assert.deepEqual(result.attachment_ids,['snap']);
});
test('action arguments reject untargeted team messages, foreign IDs, invalid types and excessive content',()=>{
 for(const actions of [null,[],{send:false},{reason:'hidden'},{attachment_ids:null},{attachment_ids:['foreign']},{attachment_ids:['snap','snap']},
  {team_messages:null},{team_messages:[{background:'work',message:'ok'}]},{team_messages:[{background:'work',message:'ok',task_id:'other'}]},
  {team_messages:[{background:' ',message:'ok',target_task_id:'task-1'}]},{team_messages:[{background:'work',message:' ',target_task_id:'task-1'}]},
  {team_messages:[{background:'work',message:'x'.repeat(NOTICE_TEXT_LIMIT+1),target_task_id:'task-1'}]}])assert.throws(()=>parseMainActions(actions,[{id:'snap'}]));
});
test('main_actions work order strips nullable fields and validates explicit start/update targets',()=>{
 const cleaned=parseMainActions({team_messages:[{background:'bg',message:'msg',work:{instruction:'Do work',executor:'claude-code',runtime:{profile:null,model:'provider/one-off-model',reasoning_level:'high'},operation:null}}]});
 assert.deepEqual(cleaned.team_messages[0].work?.runtime,{model:'provider/one-off-model',reasoning_level:'high'});
 assert.equal(cleaned.team_messages[0].work?.operation,undefined);
 const explicitStart=parseMainActions({team_messages:[{background:'bg',message:'msg',work:{instruction:'Do work',executor:'claude-code',operation:'start'}}]});
 assert.equal(explicitStart.team_messages[0].work?.operation,'start');
 const explicitUpdate=parseMainActions({team_messages:[{background:'bg',message:'msg',work:{instruction:'Continue work',task_id:'task-1',operation:'update'}}]});
 assert.equal(explicitUpdate.team_messages[0].work?.task_id,'task-1');
 assert.throws(()=>parseMainActions({team_messages:[{background:'bg',message:'msg',work:{instruction:'Bad',operation:'start',task_id:'task-1'}}]}),/work_order_new_target_required/);
 assert.throws(()=>parseMainActions({team_messages:[{background:'bg',message:'msg',work:{instruction:'Bad',operation:'update'}}]}),/work_order_existing_target_required/);
 assert.throws(()=>parseMainActions({team_messages:[{background:'bg',message:'msg',work:{instruction:'Do work',executor:'claude-code',runtime:{profile:'default',model:'provider/one-off-model'}}}]}),/runtime_request_invalid.*互斥/);
});
