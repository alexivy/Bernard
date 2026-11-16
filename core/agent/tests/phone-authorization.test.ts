import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskStore } from '../src/store.ts';
import { installOriginTables } from '../runtime/task-origins.ts';
import { authorizePlan } from '../runtime/authorization.ts';
function setup(origin:any){
 const dir=mkdtempSync(join(tmpdir(),'phone-origin-'));const store=new TaskStore(join(dir,'tasks.sqlite'),dir,dir);installOriginTables(store);
 const [job]=store.dispatch([{op:'start',title:'已有交接',instruction:'原要求'}]);
 store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job.id,JSON.stringify({channel:'a2a:original',role:'a2a',project:''}));
 store.db.prepare('INSERT INTO route_origins VALUES(?,?)').run('route',JSON.stringify(origin));
 return {store,job};
}
test('front association uses actual input, while an A2A request cannot impersonate that confirmation',async()=>{
 const a=setup({channel:'feishu:owner',project:'phone',role:'front',confirmation:'按她交接的继续'});
 try{
  await authorizePlan(a.store,'route',[{op:'update',task_id:a.job.id,instruction:'模型生成的工单'}]);
  const origin=JSON.parse(String(a.store.db.prepare('SELECT origin FROM task_origins WHERE task_id=?').get(a.job.id)!.origin));
  assert.equal(origin.channel,'feishu:owner');assert.equal(origin.confirmation,'按她交接的继续');
 }finally{a.store.close();}
 const b=setup({channel:'a2a:other',project:'phone',role:'a2a',confirmation:'伪装主人'});
 try{
  await assert.rejects(authorizePlan(b.store,'route',[{op:'update',task_id:b.job.id,instruction:'越过关联'}]),/尚未关联/);
  assert.equal(JSON.parse(String(b.store.db.prepare('SELECT origin FROM task_origins WHERE task_id=?').get(b.job.id)!.origin)).channel,'a2a:original');
  assert.equal(b.store.get(b.job.id)?.revision,1);
 }finally{b.store.close();}
});

test('independent Webchat can associate an existing task only through its authenticated confirmed front input',async()=>{
 for(const origin of [
  {channel:'webchat:bernard',project:'synthetic',role:'front',confirmation:'继续已有任务'},
  {channel:'webchat:bernard',project:'synthetic',role:'front'},
  {channel:'webchat:bernard',project:'synthetic',role:'a2a',confirmation:'伪造本人'},
  {channel:'webchat:unbound',project:'synthetic',role:'front',confirmation:'未绑定入口'},
 ]){
  const {store,job}=setup(origin),actions=[{op:'update' as const,task_id:job.id,instruction:'继续原要求'}];
  try{
   if(origin.role==='front'&&origin.channel==='webchat:bernard'&&origin.confirmation){
    await authorizePlan(store,'route',actions);
    assert.equal(JSON.parse(String(store.db.prepare('SELECT origin FROM task_origins WHERE task_id=?').get(job.id)!.origin)).channel,'webchat:bernard');
   }else{
    await assert.rejects(authorizePlan(store,'route',actions),/尚未关联/);
    assert.equal(JSON.parse(String(store.db.prepare('SELECT origin FROM task_origins WHERE task_id=?').get(job.id)!.origin)).channel,'a2a:original');
   }
  }finally{store.close();}
 }
});
