import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {previousMainSession,createMainService} from '../runtime/main-service.ts';
import {DatabaseSync} from 'node:sqlite';

test('adoption uses the persisted owner main rather than the newest native session',()=>{
 const root=mkdtempSync(join(tmpdir(),'main-adoption-')),id='00000000-0000-4000-8000-000000000001';
 mkdirSync(join(root,'.bernard/connect/sessions'),{recursive:true});mkdirSync(join(root,'.bernard/pi/sessions'),{recursive:true});
 const name='bernard_'+createHash('sha256').update(root).digest('hex').slice(0,8)+'.json';
 writeFileSync(join(root,'.bernard/connect/sessions',name),JSON.stringify({active_session:{'feishu:owner':'s1'},sessions:{s1:{agent_session_id:id}}}));
 const native=join(root,'.bernard/pi/sessions','old_'+id+'.jsonl');
 writeFileSync(native,JSON.stringify({type:'session',id})+'\n');
 writeFileSync(join(root,'.bernard/pi/sessions','new_00000000-0000-4000-8000-000000000002.jsonl'),JSON.stringify({type:'session',id:'00000000-0000-4000-8000-000000000002'})+'\n');
 assert.equal(previousMainSession(root,'feishu:owner'),native);
 assert.equal(previousMainSession(root,'other-owner'),undefined);
 writeFileSync(native,JSON.stringify({type:'session',id:'different'})+'\n');assert.throws(()=>previousMainSession(root,'feishu:owner'),/mismatch/);
});

test('frontend capability is consumed before main and branch child environments are assembled',async()=>{
 const root=mkdtempSync(join(tmpdir(),'main-capability-')),config=join(root,'main.json'),db=new DatabaseSync(':memory:');
 writeFileSync(config,JSON.stringify({cwd:root,project:'synthetic',routes:[{channel:'feishu:owner',origin:'feishu:owner'}],command:[process.execPath,'unused.mjs'],connect_socket:join(root,'unused.sock')}));
 const before={config:process.env.BERNARD_MAIN_CONFIG,token:process.env.BERNARD_MAIN_INGRESS_TOKEN};
 process.env.BERNARD_MAIN_CONFIG=config;process.env.BERNARD_MAIN_INGRESS_TOKEN='synthetic-capability-value-123456';
 try{
  const ingress=createMainService(db,root,()=>true)!;
  assert.equal(process.env.BERNARD_MAIN_INGRESS_TOKEN,undefined);
  await ingress.close();
 }finally{
  if(before.config===undefined)delete process.env.BERNARD_MAIN_CONFIG;else process.env.BERNARD_MAIN_CONFIG=before.config;
  if(before.token===undefined)delete process.env.BERNARD_MAIN_INGRESS_TOKEN;else process.env.BERNARD_MAIN_INGRESS_TOKEN=before.token;
  db.close();
 }
});
