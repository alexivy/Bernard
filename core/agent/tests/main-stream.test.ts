import {test} from 'node:test';
import assert from 'node:assert/strict';
import {MainStream} from '../runtime/main-stream.ts';
import {installMainReply} from '../runtime/main-reply-extension.ts';
import {conversationFrame} from '../runtime/conversation-protocol.ts';
import {randomUUID} from 'node:crypto';

const id=randomUUID();
function stream(preview=true){const s=new MainStream(preview),events:any[]=[];s.subscribe(e=>events.push(e));s.begin(id);return {s,events,p:(action:string,extra:any={})=>s.publish(id,{action,input_version:1,...extra})};}
test('strict mode exposes fixed activity only, never raw deltas/arguments/errors; settled is not approval',()=>{
 const {s,events}=stream(false);
 for(const type of ['thinking_delta','text_delta','toolcall_delta'])s.activity({type:'message_update',assistantMessageEvent:{type,delta:'PRIVATE'}});
 s.activity({type:'tool_execution_start',toolCallId:'a',args:{secret:'PRIVATE'}});
 s.activity({type:'tool_execution_start',toolCallId:'b',args:'PRIVATE'});
 s.activity({type:'tool_execution_end',toolCallId:'a',result:'PRIVATE'});assert.equal(s.snapshot().current.state,'tool');
 s.activity({type:'tool_execution_end',toolCallId:'b',result:'PRIVATE'});
 s.activity({type:'auto_retry_start',errorMessage:'PRIVATE'});s.activity({type:'agent_end',messages:[{text:'PRIVATE'}]});
 s.activity({type:'agent_settled'});assert.equal(s.snapshot().current.state,'settled');assert.equal(s.finalText(id,'approved'),'approved');
 assert(!JSON.stringify(events).includes('PRIVATE'));assert.throws(()=>s.publish(id,{action:'select',mode:'speak',input_version:1}));
 for(const type of ['thinking_delta','toolcall_delta'])assert.notEqual(conversationFrame({type:'message_update',assistantMessageEvent:{type,delta:'PRIVATE'}}).text,'PRIVATE');
});
test('explicit boundary streams before approval, corrects final content, withholds split NO_REPLY, seals once',()=>{
 const {s,events,p}=stream();assert.throws(()=>p('delta',{text:'PRIVATE'}));p('select',{mode:'speak'});p('open');p('start');
 for(const text of ['N','O_','REPLY',' '])p('delta',{text});assert(!JSON.stringify(events).includes('NO_REPLY'));
 p('replace',{text:'Hello'});assert.equal(s.snapshot().current.draft,'Hello');assert(!events.some(e=>e.event==='reply.commit'));
 p('delta',{text:' world'});assert.equal(events.at(-1).event,'reply.delta');p('end',{text:'Hello corrected'});assert.throws(()=>s.finalText(id,'Hello corrected'));p('seal',{text:'Hello corrected'});
 assert.throws(()=>s.finalText(id,'Hello world'));assert.equal(s.finalText(id,'Hello corrected'),'Hello corrected');
 s.complete(id,true);assert.equal(s.snapshot().current.draft,undefined);assert.throws(()=>p('delta',{text:'late'}));
 const silent=stream();silent.p('select',{mode:'silent'});assert.equal(silent.s.finalText(id,'private pre-tool explanation'),'NO_REPLY');
});
test('input changes, retries, failures, bounds and foreign execution cannot revive drafts',()=>{
 const {s,p}=stream();p('select',{mode:'speak'});p('open');p('start');p('delta',{text:'draft'});s.invalidateInput(id,2);
 assert.equal(s.snapshot().current.draft,undefined);assert.throws(()=>p('delta',{text:'late'}));assert.throws(()=>s.finalText(id,'draft'));
 const next=randomUUID();s.begin(next);s.complete(id,false);assert.equal(s.snapshot().current.execution_id,next);assert.equal(s.snapshot().current.state,'queued');
 assert.throws(()=>s.publish(id,{action:'open',input_version:1}));
 const huge=stream();huge.p('select',{mode:'speak'});huge.p('open');huge.p('start');assert.throws(()=>huge.p('delta',{text:'x'.repeat(128001)}));
});

test('only current verified input context can reopen a fresh body and silence cannot cross versions',()=>{
 const {s,p}=stream();p('select',{mode:'silent'});s.invalidateInput(id,2);
 assert.throws(()=>s.contextInput(id,1));assert.throws(()=>s.finalText(id,'unverified'));
 s.contextInput(id,2);
 const current=(action:string,extra:any={})=>s.publish(id,{action,input_version:2,...extra});
 assert.throws(()=>p('select',{mode:'speak'}));current('select',{mode:'speak'});current('open');current('start');current('delta',{text:'version two'});
 current('end',{text:'version two'});current('seal',{text:'version two'});assert.equal(s.finalText(id,'version two'),'version two');
 assert.equal(s.snapshot().current.input_version,2);
});

function fakeExtension(){
 const hooks=new Map<string,Function[]>(),registered:any[]=[];let tools=['read'],branch:any[]=[];
 const pi:any={on:(name:string,fn:Function)=>hooks.set(name,[...(hooks.get(name)||[]),fn]),registerTool:(t:any)=>registered.push(t),getActiveTools:()=>tools,setActiveTools:(names:string[])=>{tools=names;}};
 const {s,events,p}=stream();const binding={id,token:'synthetic-capability'};
 const reply=installMainReply(pi,async(b,data)=>{assert.deepEqual(b,binding);return p(data.action,data);});
 const ctx:any={sessionManager:{getBranch:()=>branch,buildSessionProjection:()=>({entries:[{sourceEntry:{id:'writer'},messages:[{role:'assistant',stopReason:'stop',content:[{type:'text',text:'Two final'}]}]}]})}};
 const emit=async(name:string,data:any={})=>{let result;for(const handler of hooks.get(name)||[])result=await handler(data,ctx);return result;};
 const tool=registered[0];const choose=async(mode='speak',extra=false)=>{
  branch=[{type:'message',message:{role:'assistant',content:[{type:'toolCall',id:'select',name:tool.name},...(extra?[{type:'toolCall',id:'other',name:'read'}]:[])]}}];
  return tool.execute('select',{mode},undefined,undefined,ctx);
 };
 reply.reset({turn_id:id,channel:'webchat:bernard',project:'synthetic',mode:'user',execution:binding,reply_preview:{enabled:true,input_version:1}});
 return {s,events,reply,choose,emit,get tools(){return tools;}};
}
test('public extension APIs: sole mode call, tool-free next request, only designated assistant text, final corrections',async()=>{
 const f=fakeExtension();await f.emit('message_update',{assistantMessageEvent:{type:'text_delta',delta:'PRIVATE'}});
 await assert.rejects(()=>f.choose('speak',true));await f.choose();assert.deepEqual(f.tools,[]);
 await f.emit('context_with_system');await f.emit('message_start',{message:{role:'assistant'}});
 await f.emit('message_update',{assistantMessageEvent:{type:'thinking_delta',delta:'PRIVATE'}});
 await f.emit('message_update',{assistantMessageEvent:{type:'text_delta',contentIndex:0,delta:'One'}});
 assert.equal(f.s.snapshot().current.draft,'One');assert(!f.events.some(e=>e.event==='reply.commit'));
 await f.emit('message_update',{assistantMessageEvent:{type:'text_end',contentIndex:0,content:'Two'}});
 await f.emit('message_end',{message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'Two final'}]}});
 await f.emit('turn_end',{outcome:'completed',toolResults:[],messageEntryId:'writer'});await f.emit('agent_settled',{});
 assert.equal(f.s.finalText(id,'Two final'),'Two final');assert(!JSON.stringify(f.events).includes('PRIVATE'));
});
test('public stage blocks tools at program boundary, rejects nested/mixed batches and stale callbacks',async()=>{
 const f=fakeExtension();await f.choose();await f.emit('context_with_system');await f.emit('message_start',{message:{role:'assistant'}});
 const result:any=await f.emit('tool_call',{toolName:'read',toolCallId:'nested',parentToolCallId:'parent'});assert.equal(result.block,true);
 assert.equal(f.s.snapshot().current.draft,undefined);await assert.rejects(()=>f.emit('message_update',{assistantMessageEvent:{type:'text_delta',contentIndex:0,delta:'PRIVATE'}}).then(()=>f.s.finalText(id,'bad')));
});


test('public writer rejects malformed indexes and bounds empty content blocks',async()=>{
 for(const overflow of [false,true]){
  const f=fakeExtension();await f.choose();await f.emit('context_with_system');await f.emit('message_start',{message:{role:'assistant'}});
  if(overflow){for(let index=0;index<257;index++)await f.emit('message_update',{assistantMessageEvent:{type:'text_end',contentIndex:index,content:''}});}
  else await f.emit('message_update',{assistantMessageEvent:{type:'text_delta',contentIndex:-1,delta:'PRIVATE'}});
  assert.equal(f.s.snapshot().current.draft,undefined);assert.throws(()=>f.s.finalText(id,'bad'));assert(!JSON.stringify(f.events).includes('PRIVATE'));
 }
});
