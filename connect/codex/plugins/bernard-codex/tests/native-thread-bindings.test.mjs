import test from 'node:test';
import assert from 'node:assert/strict';
import {NativeThreadBindings} from '../lib/native-thread-bindings.mjs';
const child=(id,parent)=>({id,parentThreadId:parent,source:{subAgent:{thread_spawn:{parent_thread_id:parent,depth:1}}}});
const spawn=(parent,id)=>({method:'item/completed',params:{threadId:parent,item:{type:'collabAgentToolCall',tool:'spawnAgent',status:'completed',senderThreadId:parent,receiverThreadIds:[id]}}});
const call=(threadId='child',args={value:'synthetic'})=>({method:'item/started',params:{threadId,turnId:'turn',item:{type:'mcpToolCall',id:'call',server:'bernard_branch',tool:'probe',arguments:args}}});
const request={tool:'probe',arguments:{value:'synthetic'},nativeMeta:{threadId:'child',callId:'call','x-codex-turn-metadata':{thread_id:'child',turn_id:'turn'}}};

test('native lineage binds only trusted spawned descendants and captures a minimal source snapshot',async()=>{
  let origin={role:'front',channel:'source-A',confirmation:'PRIVATE_CONFIRMATION'};
  const registry=new NativeThreadBindings({readThread:async id=>child(id,'root'),onChild:()=>({origin,related:['message-A'],body:'PRIVATE_BODY'})});
  registry.register('root','branch');registry.observe(spawn('unbound','foreign'));registry.observe(spawn('root','child'));
  origin={role:'a2a',channel:'source-B'};
  assert.equal(await registry.resolve('foreign'),undefined);
  assert.deepEqual((await registry.resolve('child')).context,{origin:{role:'front',channel:'source-A'},related:['message-A']});
  assert.ok(!JSON.stringify(registry.snapshot('root')).includes('PRIVATE'));
  const wrong=new NativeThreadBindings({readThread:async id=>child(id,'another')});wrong.register('root','branch');wrong.observe(spawn('root','child'));
  await assert.rejects(wrong.resolve('child'),/binding_invalid/);
});
test('MCP native identity must match trusted call, turn, server, tool and argument fingerprint',async()=>{
  const registry=new NativeThreadBindings({readThread:async id=>child(id,'root')});registry.register('root','branch');registry.observe(spawn('root','child'));registry.observe(call());
  assert.equal((await registry.mcpContext(request)).threadId,'child');
  for(const forged of [{...request,tool:'different'},{...request,arguments:{value:'forged'}},
    {...request,nativeMeta:{...request.nativeMeta,threadId:'foreign'}},
    {...request,nativeMeta:{...request.nativeMeta,'x-codex-turn-metadata':{thread_id:'child',turn_id:'different'}}}])
    await assert.rejects(registry.mcpContext(forged),/binding_invalid/);
  registry.observe({...call(),method:'item/completed'});await assert.rejects(registry.mcpContext(request),/binding_invalid/);
});
test('same-session child restoration revalidates lineage and keeps source references without transcripts',async()=>{
  const registry=new NativeThreadBindings({readThread:async id=>child(id,'root')});registry.register('root','branch');
  await registry.restore('root',{root:'root',children:[{threadId:'child',parentId:'root',context:{origin:{role:'front',channel:'A'},related:['message-A']}}]});
  assert.equal((await registry.resolve('child')).context.origin.channel,'A');
  const foreign=new NativeThreadBindings({readThread:()=>assert.fail('must not inspect unrelated session')});foreign.register('other','branch');
  await foreign.restore('other',registry.snapshot('root'));assert.equal(await foreign.resolve('child'),undefined);
});
