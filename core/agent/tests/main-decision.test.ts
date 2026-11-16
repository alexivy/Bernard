import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parseMainDecision,parseMainActions} from '../runtime/main-decision.ts';
import {NOTICE_TEXT_LIMIT} from '../runtime/notice-contract.ts';

test('final text and Markdown are preserved verbatim; only blank or whole NO_REPLY is silent',()=>{
 for(const text of ['已处理。','**结果**\n\n- 第一项','{"example":true}','{"send":false}','```json\n{"a":1}\n```','正文中包含 NO_REPLY']){
  assert.deepEqual(parseMainDecision(text),{send:true,message:text,attachment_ids:[],team_messages:[]});
 }
 for(const text of ['',' \n ','NO_REPLY',' NO_REPLY\n'])assert.deepEqual(parseMainDecision(text),{send:false,message:'',attachment_ids:[],team_messages:[]});
 assert.throws(()=>parseMainDecision('x'.repeat(NOTICE_TEXT_LIMIT+1)),/invalid_main_reply/);
});
test('tool actions separate user attachments and internal collaboration from final text',()=>{
 for(const send of [true,false])for(const team of [true,false]){
  const result=parseMainDecision(send?'user':'NO_REPLY',[],team?{team_messages:[{background:'existing work',message:'branch'}]}:{});
  assert.equal(result.send,send);assert.equal(result.team_messages[0]?.message,team?'branch':undefined);
 }
 const result=parseMainDecision('NO_REPLY',[{id:'snap'}],{attachment_ids:['snap']});
 assert.equal(result.send,true);assert.equal(result.message,'');assert.deepEqual(result.attachment_ids,['snap']);
});
test('action arguments reject targets, paths, foreign IDs, invalid types and excessive content',()=>{
 for(const actions of [null,[],{send:false},{reason:'hidden'},{attachment_ids:null},{attachment_ids:['foreign']},{attachment_ids:['snap','snap']},
  {team_messages:null},{team_messages:[{background:'work',message:'ok',task_id:'other'}]},
  {team_messages:[{background:' ',message:'ok'}]},{team_messages:[{background:'work',message:' '}]},
  {team_messages:[{background:'work',message:'x'.repeat(NOTICE_TEXT_LIMIT+1)}]}])assert.throws(()=>parseMainActions(actions,[{id:'snap'}]));
});
