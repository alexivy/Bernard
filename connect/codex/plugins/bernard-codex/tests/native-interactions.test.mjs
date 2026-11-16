import test from 'node:test';
import assert from 'node:assert/strict';
import {answerNativeRequest,validateElicitationContent} from '../lib/native-interactions.mjs';
const base={job:{id:'synthetic-task',revision:1},threadId:'thread-one',sessionRef:'codex-native://thread-one',requestId:123};
function fixture(decisions){const requests=[];return {requests,interactions:{request:async(job,payload)=>{requests.push({job,...payload});return decisions.shift();}}};}

test('native command approvals keep native decisions and distinguish persistent choices',async()=>{
  const f=fixture([{decision:'decision-1'}]),decision={acceptWithExecpolicyAmendment:{execpolicy_amendment:['synthetic']}};
  const result=await answerNativeRequest({...base,...f,method:'item/commandExecution/requestApproval',params:{threadId:'thread-one',turnId:'turn-one',itemId:'item-one',
    command:'synthetic command',availableDecisions:['decline',decision]}});
  assert.deepEqual(result,{decision});assert.match(f.requests[0].choices[1].label,/保存命令规则/);
  assert.equal(f.requests[0].nativeRequestId,'123');assert.equal(f.requests[0].kind,'approval');
  await assert.rejects(answerNativeRequest({...base,...f,method:'item/commandExecution/requestApproval',params:{threadId:'another'}}),/unbound/);
});
test('file approvals require native change details and cannot silently grant an unseen patch',async()=>{
  const f=fixture([{decision:'decision-0'}]);
  assert.deepEqual(await answerNativeRequest({...base,...f,method:'item/fileChange/requestApproval',params:{threadId:'thread-one'}}),{decision:'decline'});
  assert.deepEqual(f.requests[0].choices.map(c=>c.id),['decision-0','decision-1']);
  const detailed=fixture([{decision:'decision-0'}]);
  assert.deepEqual(await answerNativeRequest({...base,...detailed,method:'item/fileChange/requestApproval',params:{threadId:'thread-one'},item:{changes:[{path:'synthetic.txt',diff:'+ synthetic'}]}}),{decision:'accept'});
  assert.match(detailed.requests[0].summary,/synthetic.txt/);
});
test('unknown native approval decisions cannot be presented as permission grants',async()=>{
  const f=fixture([{decision:'decision-0'}]);
  assert.deepEqual(await answerNativeRequest({...base,...f,method:'item/commandExecution/requestApproval',params:{threadId:'thread-one',
    availableDecisions:[{futureApprovalKind:{unspecified:'data'}},'decline']}}),{decision:'decline'});
  assert.deepEqual(f.requests[0].choices,[{id:'decision-0',label:'拒绝本次'}]);
});
test('permission grants only echo the requested scope after an explicit human choice',async()=>{
  const permissions={fileSystem:{write:['/synthetic/approved']}};
  for(const [decision,result]of [['grant-turn',{permissions,scope:'turn'}],['grant-session',{permissions,scope:'session'}],['deny',{permissions:{},scope:'turn'}]]){
    const f=fixture([{decision}]);
    assert.deepEqual(await answerNativeRequest({...base,...f,method:'item/permissions/requestApproval',params:{threadId:'thread-one',permissions}}),result);
    assert.match(f.requests[0].summary,/\/synthetic\/approved/);
  }
});
test('native user-input questions retain selected labels and separate free text and refusal',async()=>{
  const f=fixture([{decision:'option-0'},{decision:'answer',text:'synthetic answer'},{decision:'deny'}]);
  const result=await answerNativeRequest({...base,...f,method:'item/tool/requestUserInput',params:{threadId:'thread-one',questions:[
    {id:'first',question:'Choose',options:[{label:'A'}]},{id:'second',question:'Explain'},{id:'third',question:'Optional'}]}});
  assert.deepEqual(result,{answers:{first:{answers:['A']},second:{answers:['synthetic answer']},third:{answers:[]}}});
  assert.notEqual(f.requests[0].nativeRequestId,f.requests[1].nativeRequestId);
});
test('native MCP forms validate supplied content and do not fabricate URL verification proofs',async()=>{
  const schema={type:'object',properties:{name:{type:'string',minLength:1},count:{type:'integer',minimum:1}},required:['name']};
  const f=fixture([{decision:'accept',payload:{name:'Synthetic',count:2}}]);
  assert.deepEqual(await answerNativeRequest({...base,...f,method:'mcpServer/elicitation/request',params:{threadId:'thread-one',serverName:'synthetic',mode:'form',requestedSchema:schema}}),{action:'accept',content:{name:'Synthetic',count:2}});
  for(const invalid of [{},{name:''},{name:'Synthetic',count:0},{name:'Synthetic',foreign:true}])assert.throws(()=>validateElicitationContent(invalid,schema),/invalid/);
  const unsupported=fixture([{decision:'cancel'}]);
  assert.deepEqual(await answerNativeRequest({...base,...unsupported,method:'mcpServer/elicitation/request',params:{threadId:'thread-one',mode:'openai/userVerification'}}),{action:'cancel'});
  assert.equal(unsupported.requests[0].choices.some(choice=>choice.id==='accept'),false);
});
test('user input preserves JSON scalar answers parsed by the front interaction broker',async()=>{
  const f=fixture([{decision:'answer',payload:30},{decision:'answer',payload:false},{decision:'answer',payload:null}]);
  const result=await answerNativeRequest({...base,...f,method:'item/tool/requestUserInput',params:{threadId:'thread-one',
    questions:[{id:'number'},{id:'boolean'},{id:'null'}]}});
  assert.deepEqual(result,{answers:{number:{answers:['30']},boolean:{answers:['false']},null:{answers:['null']}}});
});
test('MCP forms validate nested object and array schemas and refuse unsupported keywords',()=>{
  const schema={type:'object',properties:{nested:{type:'object',properties:{label:{type:'string'}},required:['label']},items:{type:'array',items:{type:'integer'}}},required:['nested']};
  for(const value of [{nested:42},{nested:{label:1}},{nested:{label:'ok'},items:['bad']}])
    assert.throws(()=>validateElicitationContent(value,schema),/invalid/);
  assert.deepEqual(validateElicitationContent({nested:{label:'ok'},items:[1,2]},schema),{nested:{label:'ok'},items:[1,2]});
  assert.throws(()=>validateElicitationContent({name:'ok'},{type:'object',properties:{name:{type:'string',futureValidation:true}}}),/invalid/);
  assert.throws(()=>validateElicitationContent({name:42},{$async:true,type:'object',properties:{name:{type:'string'}}}),/invalid/);
  assert.throws(()=>validateElicitationContent({name:'ok'},{type:'object',properties:{name:{$ref:'https://synthetic.invalid/schema'}}}),/invalid/);
  assert.deepEqual(validateElicitationContent({name:'a'},{type:'object',properties:{name:{type:'string',enum:['a','b'],enumNames:['A','B']}}}),{name:'a'});
});
test('an aborted pending approval remains on the original request and never invokes task replay',async()=>{
  const controller=new AbortController();let requested=0;
  const interactions={request:async(_job,{signal})=>{requested++;return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));}};
  const pending=answerNativeRequest({...base,interactions,signal:controller.signal,method:'item/permissions/requestApproval',params:{threadId:'thread-one',permissions:{}}});
  controller.abort();await assert.rejects(pending,/abort/i);assert.equal(requested,1);
});
