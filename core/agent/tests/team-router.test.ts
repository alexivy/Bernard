import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Router} from '../src/router.ts';
import {readConfig} from '../src/config.ts';
import {TaskStore} from '../src/store.ts';
import {fakeResponses,routeReply} from './fake-responses.ts';

test('simple Router keeps one fixed contract, fresh history and only destination tools',async()=>{
 const root=mkdtempSync(join(tmpdir(),'team-router-'));
 const model=await fakeResponses((request,index)=>index===0?{tool:{name:'bernard_mem_memory',args:{op:'remember',id:'must-not-write',kind:'knowledge',title:'blocked write',introduction:'blocked',topics:['system#synthetic'],body:'must not persist'}}}:routeReply(request,{target_id:'main'}));
 const store=new TaskStore(join(root,'tasks.sqlite'),root,join(root,'branch'));
 const config={...readConfig(root),baseUrl:model.baseUrl,apiKey:'synthetic',workerModel:'router-test',mainModel:'router-test'};
 const router=await Router.create({store} as any,config,{} as any,()=>{});
 try{
  const choices:any[]=[],accept=(choice:any)=>{choices.push(choice);return {plan_id:choices.length};};
  await router.infer({source:{sender_kind:'main'},background:'authorized scope',message:'first-private-data'},accept);
  await router.infer({kind:'work',work:{title:'second',instruction:'second-new-data'},context:'must-not-forward-history'},accept);
  await router.infer({source:{sender_kind:'branch'},background:'same scope',message:'third-team-data'},accept);
  assert.equal(model.requests.length,4);assert.equal(choices.length,3);
  assert.deepEqual(choices.map(choice=>choice.target_id),['main','main','main']);
  const strings=model.requests.map(p=>JSON.stringify(p.input));assert.match(strings[1],/not found|Unknown tool|未找到|router_read_only/i);
  assert(!strings[2].includes('first-private-data'));assert(!strings[3].includes('second-new-data'));assert(!strings[2].includes('must-not-forward-history'));
  for(const payload of model.requests){
   assert.deepEqual(new Set(payload.tools?.map(tool=>tool.name)),new Set(['tada_route','tada_catalog']));
   const system=JSON.stringify(payload.input.filter((m:any)=>['system','developer'].includes(m.role)));
   assert.match(system,/simple router/);assert(!system.includes('本轮是普通任务请求'));
   const user=payload.input.findLast((m:any)=>m.role==='user') as any;
   const body=JSON.parse(user.content.map((block:any)=>block.text||'').join(''));
   assert(Array.isArray(body.targets));assert(!Object.hasOwn(body,'context'));assert(!Object.hasOwn(body,'branch_executors'));
  }
  assert(store.db.prepare('SELECT session_file FROM router_state WHERE id=1').get()!.session_file);
 }finally{await router.close();store.close();await model.close();}
});
