import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeRouteAttempts} from '../lib/route-attempts.mjs';

function entries(results){
  return results.flatMap((result,index)=>[
    {type:'message',id:'call-entry-'+index,message:{role:'assistant',content:[{type:'toolCall',id:'call-'+index,name:'tada_route',arguments:{actions:[{op:'start',instruction:'synthetic work',token:'PRIVATE_ACTION'}],private:'PRIVATE_PLAN'}}]}},
    ...(result===undefined?[]:[{type:'message',id:'result-entry-'+index,message:{role:'toolResult',toolCallId:'call-'+index,toolName:'tada_route',isError:result.isError,content:[{type:'text',text:result.raw??JSON.stringify(result.value)}]}}]),
  ]);
}
test('native route attempts distinguish explicit effects, accepted repeats, unknown results and pending calls',()=>{
  const items=normalizeRouteAttempts(entries([
    {value:{error:{code:'REJECTED',effect:'none',message:'synthetic rejection'}},isError:true},
    {value:{error:{code:'FAILED',effect:'unknown',message:'synthetic uncertainty'}},isError:true},
    {value:{accepted:true,result:{token:'PRIVATE_RESULT'}}},
    {value:{accepted:true,already_submitted:true}},
    {raw:'unstructured failure',isError:true},
    {value:{accepted:true},isError:true},
    {value:{error:{effect:'accepted'}}},
    undefined,
  ]));
  assert.deepEqual(items.map(item=>item.status),['rejected','unknown','accepted','already_accepted','unknown','unknown','unknown','pending']);
  assert.deepEqual(items.map(item=>JSON.parse(item.text).effect),['none','unknown','accepted','accepted','unknown','unknown','unknown','unknown']);
  assert(!JSON.stringify(items).includes('PRIVATE_'));assert(items[0].text.includes('synthetic rejection'));assert(items[0].text.includes('synthetic work'));
});
test('only matching native tada_route calls count as attempts and late duplicate results do not overwrite them',()=>{
  const source=entries([{value:{accepted:true}}]);
  source.unshift({type:'message',id:'unrelated',message:{role:'assistant',content:[{type:'toolCall',id:'read-call',name:'read',arguments:{path:'synthetic.txt'}}]}});
  source.push({type:'message',id:'orphan',message:{role:'toolResult',toolCallId:'unknown-call',content:[{type:'text',text:'unrelated result'}]}},
    {type:'message',id:'duplicate',message:{role:'toolResult',toolCallId:'call-0',content:[{type:'text',text:JSON.stringify({error:{effect:'none'}})}]}});
  const items=normalizeRouteAttempts(source);assert.equal(items.length,1);assert.equal(items[0].status,'accepted');assert.equal(JSON.parse(items[0].text).attempt,1);
});
test('oversized or non-text native result content stays unknown without copying media into the page',()=>{
  const source=entries([{raw:'x'.repeat(262145)}]);
  source[1].message.content.push({type:'image',data:'PRIVATE_MEDIA'});
  const items=normalizeRouteAttempts(source);assert.equal(items[0].status,'unknown');assert(!items[0].text.includes('PRIVATE_MEDIA'));assert(items[0].text.length<1000);
  source[0].message.content=Array.from({length:129},()=>({type:'text',text:'synthetic'}));
  assert.throws(()=>normalizeRouteAttempts(source),{code:'SESSION_ENTRY_LIMIT'});
});
