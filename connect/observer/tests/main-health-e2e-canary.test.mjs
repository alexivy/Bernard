import test from 'node:test';
import assert from 'node:assert/strict';
import {readdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createObserverServer} from '../lib/server.mjs';
import {createDemoSources} from '../lib/demo.mjs';
import {createMainHealthCatalog} from '../lib/main-health-catalog.mjs';
import {instanceRoot} from './main-health-fixture.mjs';
import {MainTelemetry} from '../../../core/agent/runtime/main-telemetry.ts';
import {TelemetryStore} from '../../../core/agent/runtime/main-telemetry-store.ts';
import {createMainTelemetryChild} from '../../../core/agent/src/main-telemetry-child.ts';

const CANARIES=['CANARY-e2e-5c1d-USER-TEXT','CANARY-e2e-8a02-TOOL-ARGS','CANARY-e2e-77ff-TOOL-RESULT','CANARY-e2e-0b9e-SYSTEM-SECTION','sk-live-ZZZZ9999yyyy8888xxxx7777wwww6666','Bearer eyJhbGciOiJIUzI1NiJ9.e2e.sig','CANARY-e2e-3d3d-SYSTEM-PREAMBLE'];
const token='synthetic-e2e-canary-token-000000';

test('end to end: child collector → stderr line → broker collection → sqlite → three Observer endpoints never carry any canary',async()=>{
  const root=instanceRoot(),dir=join(root,'.bernard/agent'),t=new MainTelemetry(new TelemetryStore(dir),{flushMs:1});
  // 1) child side, driven through the real extension with canaries in every content-bearing place
  const handlers=new Map(),lines=[];
  const pi={on:(n,f)=>handlers.set(n,f),getActiveTools:()=>['read'],getThinkingLevel:()=>'high',
    getAllTools:()=>[{name:'read',description:CANARIES[3],parameters:{type:'object',properties:{p:{type:'string',description:CANARIES[1]}}}}]};
  const control=join(root,'turn.json');await import('node:fs').then(fs=>fs.writeFileSync(control,JSON.stringify({turn_id:'e2e-turn',execution:{id:'e2e-turn'}}),{mode:0o600}));
  createMainTelemetryChild({BERNARD_MAIN_TELEMETRY:'1',BERNARD_CONNECT_TURN_CONTEXT:control},l=>lines.push(String(l)))(pi);
  const ctx={sessionManager:{getBranch:()=>[]},getContextUsage:()=>({tokens:900,contextWindow:8000}),model:{provider:'p',id:'m',contextWindow:8000}};
  handlers.get('before_agent_start')({},ctx);
  handlers.get('context_with_system')({messages:[{role:'system',content:CANARIES[6],sections:{preamble:CANARIES[6],bernard_memory:CANARIES[3]}},
    {role:'user',content:CANARIES[0]},{role:'toolResult',toolName:'read',content:[{type:'text',text:CANARIES[2]+CANARIES[4]}]}]},ctx);
  assert.equal(lines.length,1);
  // 2) broker side: frames that carry the canaries in every position a real Pi frame would
  t.begin('e2e-turn',{kind:'user',created:Date.now()-5000,scope:CANARIES[0]});t.mark('e2e-turn','started');t.mark('e2e-turn','prepared');
  t.childLine(lines[0].trimEnd());
  const assistant={role:'assistant',content:[{type:'text',text:CANARIES[0]},{type:'toolCall',name:'read',arguments:{path:CANARIES[1]}}],api:'anthropic-messages',provider:'p',model:'m',stopReason:'toolUse',
    usage:{input:100,output:20,cacheRead:900,cacheWrite:0,reasoning:0,totalTokens:1020},errorMessage:CANARIES[5]};
  for(const frame of [{type:'turn_start'},{type:'message_update',assistantMessageEvent:{type:'toolcall_start',toolName:'read',delta:CANARIES[1],partial:{content:CANARIES[0]}}},
    {type:'message_end',message:assistant},{type:'tool_execution_start',toolCallId:'c1',toolName:'read',args:{path:CANARIES[1],secret:CANARIES[4]}},
    {type:'tool_execution_end',toolCallId:'c1',toolName:'read',result:{content:[{type:'text',text:CANARIES[2]}]},isError:false,durationMs:12},
    {type:'turn_start'},{type:'message_end',message:{...assistant,stopReason:'stop'}},{type:'agent_end',messages:[assistant]},{type:'agent_settled'}])t.frame('e2e-turn',frame);
  t.mark('e2e-turn','approved');t.finish('e2e-turn','approved');t.flush();t.store.close();
  // 3) raw bytes of the main file, WAL and SHM
  const files=readdirSync(dir).filter(n=>n.startsWith('main-telemetry.sqlite'));assert.ok(files.includes('main-telemetry.sqlite'));
  for(const name of files){const bytes=readFileSync(join(dir,name)).toString('latin1');for(const secret of CANARIES)assert.ok(!bytes.includes(secret),`${name} leaked ${secret}`);}
  // 4) every row of every table
  const raw=new DatabaseSync(join(dir,'main-telemetry.sqlite'),{readOnly:true});
  for(const {name} of raw.prepare("SELECT name FROM sqlite_master WHERE type='table'").all())for(const row of raw.prepare(`SELECT * FROM ${name}`).all())for(const value of Object.values(row))for(const secret of CANARIES)assert.ok(!String(value).includes(secret),name);
  const saved=raw.prepare('SELECT quality,hit_rate_first,preamble_hash,tools_hash FROM main_turn_metrics').get();raw.close();
  assert.equal(saved.quality&2,2,'child line was matched by exact turn id');assert.equal(saved.hit_rate_first,0.9);assert.match(saved.preamble_hash,/^[0-9a-f]{12}$/);assert.match(saved.tools_hash,/^[0-9a-f]{12}$/);
  // 5) all three Observer endpoints
  const observer=createObserverServer({token,root,demo:true,...createDemoSources(),mainHealth:createMainHealthCatalog(root)});
  await new Promise(r=>observer.server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${observer.server.address().port}`;
  try{
    for(const path of ['/api/main-health/summary?window=all','/api/main-health/turns?limit=100','/api/main-health/turns/e2e-turn']){
      const response=await fetch(base+path,{headers:{authorization:'Bearer '+token}});assert.equal(response.status,200,path);const body=await response.text();
      for(const secret of CANARIES)assert.ok(!body.includes(secret),`${path} leaked ${secret}`);
    }
  }finally{await observer.close();}
});
