import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createMainService,writeMainObservation} from '../runtime/main-service.ts';
import {DatabaseSync} from 'node:sqlite';

test('production main observations contain only correlation, phase, state, and elapsed duration',()=>{
 const lines:string[]=[];writeMainObservation({correlation_id:'run-1',phase:'agent_settled',state:'settled',elapsed_ms:12},line=>{lines.push(line);});
 assert.deepEqual(JSON.parse(lines[0]),{correlation_id:'run-1',phase:'agent_settled',state:'settled',elapsed_ms:12});
 assert.deepEqual(Object.keys(JSON.parse(lines[0])).sort(),['correlation_id','elapsed_ms','phase','state']);
 assert.doesNotThrow(()=>writeMainObservation({correlation_id:'run-2',phase:'child_exit',state:'exited',elapsed_ms:0},()=>{throw Error('sink unavailable');}));
});

test('main service needs no separate history capability or projected policy',async()=>{
 const root=mkdtempSync(join(tmpdir(),'main-capability-')),config=join(root,'main.json'),db=new DatabaseSync(':memory:');
 writeFileSync(config,JSON.stringify({cwd:root,project:'synthetic',routes:[{channel:'feishu:owner',origin:'feishu:owner'}],command:[process.execPath,'unused.mjs'],connect_socket:join(root,'unused.sock')}));
 const before={config:process.env.BERNARD_MAIN_CONFIG,token:process.env.BERNARD_MAIN_INGRESS_TOKEN};
 process.env.BERNARD_MAIN_CONFIG=config;process.env.BERNARD_MAIN_INGRESS_TOKEN='synthetic-capability-value-123456';
 try{
  const ingress=createMainService(db,root,()=>true)!;
  assert.equal(process.env.BERNARD_MAIN_INGRESS_TOKEN,undefined);
  const env=(ingress as any).o.runner.options.env;
  assert.equal(env.BERNARD_MAIN_VISIBLE_HISTORY,undefined);assert.equal(env.BERNARD_MAIN_HISTORY_SCOPE,undefined);
  await ingress.close();
 }finally{
  if(before.config===undefined)delete process.env.BERNARD_MAIN_CONFIG;else process.env.BERNARD_MAIN_CONFIG=before.config;
  if(before.token===undefined)delete process.env.BERNARD_MAIN_INGRESS_TOKEN;else process.env.BERNARD_MAIN_INGRESS_TOKEN=before.token;
  db.close();
 }
});
