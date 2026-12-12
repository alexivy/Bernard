import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,readdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createObserverServer} from '../lib/server.mjs';
import {createDemoSources} from '../lib/demo.mjs';
import {createMainHealthCatalog,attribute} from '../lib/main-health-catalog.mjs';
import {writeFixture,instanceRoot} from './main-health-fixture.mjs';

const token='synthetic-main-health-token-0000000';
async function serve(root){
  const sources=createDemoSources(),observer=createObserverServer({token,root,demo:true,...sources,mainHealth:createMainHealthCatalog(root)});
  await new Promise((resolve,reject)=>{observer.server.once('error',reject);observer.server.listen(0,'127.0.0.1',resolve);});
  const base=`http://127.0.0.1:${observer.server.address().port}`;
  return {observer,base,get:(path,options={})=>fetch(base+path,{...options,headers:{authorization:'Bearer '+token,...options.headers}})};
}

test('degrades to "no data" when the database does not exist, is corrupt, or has an incompatible schema',async()=>{
  const root=instanceRoot(),f=await serve(root);
  try{
    for(const path of ['/api/main-health/summary','/api/main-health/turns','/api/main-health/turns/some-id']){
      const response=await f.get(path);assert.equal(response.status,503,path);assert.equal((await response.json()).error.code,'OBSERVER_MAIN_HEALTH_UNAVAILABLE');
    }
    writeFileSync(join(root,'.bernard/agent/main-telemetry.sqlite'),'not a sqlite file at all');
    assert.equal((await f.get('/api/main-health/summary')).status,503);
  }finally{await f.observer.close();}
  const root2=instanceRoot();const db=new DatabaseSync(join(root2,'.bernard/agent/main-telemetry.sqlite'));db.exec('CREATE TABLE schema_version(version INTEGER NOT NULL);INSERT INTO schema_version VALUES(99)');db.close();
  const g=await serve(root2);try{const r=await g.get('/api/main-health/summary');assert.equal(r.status,503);assert.equal((await r.json()).error.code,'OBSERVER_MAIN_HEALTH_SCHEMA_UNAVAILABLE');}finally{await g.observer.close();}
});

test('requires authorization, is GET-only, and rejects bad parameters',async()=>{
  const root=instanceRoot();await writeFixture(root,{count:20});const f=await serve(root);
  try{
    assert.equal((await fetch(f.base+'/api/main-health/summary')).status,401);
    for(const method of ['POST','PUT','DELETE','PATCH'])assert.equal((await f.get('/api/main-health/summary',{method,body:method==='DELETE'?undefined:'{}'})).status,405,method);
    assert.equal((await f.get('/api/main-health/summary?window=1y')).status,400);
    assert.equal((await f.get('/api/main-health/turns?limit=101')).status,400);
    assert.equal((await f.get('/api/main-health/turns?limit=0')).status,400);
    assert.equal((await f.get('/api/main-health/turns?cursor=garbage')).status,400);
    assert.equal((await f.get('/api/main-health/turns?kind=nope')).status,400);
    assert.equal((await f.get('/api/main-health/turns/does-not-exist')).status,404);
    assert.equal((await f.get('/api/main-health/turns/bad%20id')).status,400);
  }finally{await f.observer.close();}
});

test('summary: window statistics, sample thresholds, no zero for missing values, per-cause attribution',async()=>{
  const root=instanceRoot(),now=Date.now();await writeFixture(root,{count:60,now});const f=await serve(root);
  try{
    const summary=await (await f.get('/api/main-health/summary?window=all')).json();
    assert.equal(summary.total,60);assert.ok(summary.user>0&&summary.user<60,'non-user turns excluded from user stats');
    assert.equal(summary.hit.no_usage,1,'unreported turn counted, not as zero');assert.equal(summary.hit.unverified_api,1);
    assert.equal(summary.hit.n,summary.user-2,'only verified, reported turns enter the hit statistic');
    assert.ok(summary.hit.median>0.5&&summary.hit.median<1);assert.equal(summary.hit.few,false);assert.ok(summary.hit.p90!==null);
    assert.ok(summary.causes.miss>=5);assert.equal(Object.values(summary.causes.items).reduce((a,b)=>a+b,0),summary.causes.miss);
    assert.ok(summary.causes.items.compaction>=1);assert.ok(Object.keys(summary.causes.items).some(k=>k.startsWith('section:')));assert.ok(summary.holes>=2,'gap records surface as holes');
    assert.ok(summary.context.over80>=0);assert.ok(summary.phases.samples>0);assert.equal(summary.strip.length,Math.min(50,summary.user));
    const day=await (await f.get('/api/main-health/summary?window=24h')).json();assert.ok(day.total<=60&&day.total>0);
    const week=await (await f.get('/api/main-health/summary?window=7d')).json();assert.ok(week.total>=day.total);
    // sample insufficient: tiny data set must not publish a P90
    const tiny=instanceRoot();await writeFixture(tiny,{count:6,now});const g=await serve(tiny);
    try{const s=await (await g.get('/api/main-health/summary?window=all')).json();assert.equal(s.hit.few,true);assert.equal(s.hit.p90,null);assert.equal(s.wait.to_approval.p90,null);}finally{await g.observer.close();}
  }finally{await f.observer.close();}
});

test('turns: reverse cursor pagination without gaps or duplicates, filters, limit cap, detail with calls',async()=>{
  const root=instanceRoot();await writeFixture(root,{count:60});const f=await serve(root);
  try{
    const seen=[];let cursor=null,pages=0;
    do{const page=await (await f.get('/api/main-health/turns?limit=25'+(cursor?'&cursor='+encodeURIComponent(cursor):''))).json();
      assert.ok(page.turns.length<=25);for(const t of page.turns)seen.push(t.turn_id);cursor=page.next_cursor;pages++;assert.ok(pages<10);
    }while(cursor);
    assert.equal(seen.length,60);assert.equal(new Set(seen).size,60);
    const first=await (await f.get('/api/main-health/turns?limit=100')).json();
    const times=first.turns.map(t=>t.created_ms);assert.deepEqual(times,[...times].sort((a,b)=>b-a));assert.equal(first.turns.length,60);
    const miss=await (await f.get('/api/main-health/turns?miss=1')).json();assert.ok(miss.turns.length>=5&&miss.turns.every(t=>t.miss&&t.cause));
    const compacted=await (await f.get('/api/main-health/turns?compacted=1')).json();assert.ok(compacted.turns.length>=1&&compacted.turns.every(t=>t.compaction_since_last_turn===1));
    const reviews=await (await f.get('/api/main-health/turns?kind=review')).json();assert.ok(reviews.turns.length>0&&reviews.turns.every(t=>t.kind==='review'));
    const byCause=await (await f.get('/api/main-health/turns?cause=compaction')).json();assert.ok(byCause.turns.length>=1&&byCause.turns.every(t=>t.cause==='compaction'));
    // every real id form is addressable
    for(const id of ['team-delivery:5','event:'+'a'.repeat(64),'t-3']){const r=await f.get('/api/main-health/turns/'+encodeURIComponent(id));assert.equal(r.status,200,id);}
    const detail=await (await f.get('/api/main-health/turns/t-3')).json();assert.ok(detail.calls.length>=1);assert.equal(detail.turn.turn_id,'t-3');assert.ok(Array.isArray(detail.turn.sections));
    const noChild=await (await f.get('/api/main-health/turns/t-15')).json();assert.equal(noChild.turn.sections,null);assert.equal(noChild.turn.changed_sections,null,'unknown stays null, never an empty list');
    const unreported=await (await f.get('/api/main-health/turns/t-8')).json();assert.equal(unreported.turn.hit_rate_first,null);assert.equal(unreported.turn.hit_rate_reason,'no_usage');assert.equal(unreported.calls[0].input,null);assert.equal(unreported.calls[0].cache_read,null);
    const compat=await (await f.get('/api/main-health/turns/t-9')).json();assert.equal(compat.turn.hit_rate_first,null);assert.equal(compat.turn.hit_rate_reason,'unverified_api');assert.ok(compat.calls[0].cache_read>0,'raw numbers stay visible');
  }finally{await f.observer.close();}
});

test('attribution: first changed section in render order, compaction, restart and unknown are derived on the observer side',async()=>{
  const root=instanceRoot();await writeFixture(root,{count:60});const f=await serve(root);
  try{
    const list=(await (await f.get('/api/main-health/turns?limit=100')).json()).turns;const by=Object.fromEntries(list.map(t=>[t.turn_id,t]));
    assert.equal(by['t-12'].first_changed_section,'bernard_notifications');assert.equal(by['t-12'].cause,'section:bernard_notifications');
    assert.equal(by['t-25'].first_changed_section,'bernard_memory');assert.equal(by['t-30'].cause,'compaction');assert.equal(by['t-45'].cause,'restart');
    assert.equal(by['t-0'].comparable,false);assert.equal(by['t-0'].changed_sections,null,'no previous turn → not comparable');
    assert.equal(by['t-31'].comparable,false,'previous rows were dropped → not comparable');
    assert.equal(by['t-16'].comparable,false,'previous turn has no section data');
  }finally{await f.observer.close();}
  const row={hit_rate_first:0.1,_first:'tools',_toolsChanged:true,_modelChanged:true,compaction_since_last_turn:0,first_after_restart:0,_gap:99*60e3,_comparable:true};
  assert.deepEqual(attribute(row),{cause:'section:tools',confounders:['tools','model','gap']});
  assert.deepEqual(attribute({hit_rate_first:0.9,compaction_since_last_turn:1}),{cause:null,confounders:['compaction']});
  assert.equal(attribute({hit_rate_first:0.1,_comparable:true}).cause,'unknown');assert.equal(attribute({hit_rate_first:0.1,_comparable:false}).cause,'nodata');
});

test('responses are whitelist-serialised: unknown columns never leak, and no canary reaches any response',async()=>{
  const CANARY='CANARY-obs-93b2-PRIVATE',root=instanceRoot();await writeFixture(root,{count:30});
  // A hostile extra column and extra table must not show up: responses are built from fixed field lists.
  const raw=new DatabaseSync(join(root,'.bernard/agent/main-telemetry.sqlite'));raw.exec(`ALTER TABLE main_turn_metrics ADD COLUMN leaked TEXT;UPDATE main_turn_metrics SET leaked='${CANARY}';CREATE TABLE secrets(text TEXT);INSERT INTO secrets VALUES('${CANARY}')`);raw.close();
  const f=await serve(root);
  try{
    const bodies=[];
    for(const path of ['/api/main-health/summary?window=all','/api/main-health/turns?limit=100','/api/main-health/turns/t-3','/api/main-health/turns/t-15','/api/main-health/turns/team-delivery:5']){
      const r=await f.get(path);assert.equal(r.status,200,path);bodies.push(await r.text());
    }
    for(const body of bodies){assert.ok(!body.includes(CANARY));assert.ok(!/sk-[A-Za-z0-9]{10,}|Bearer /.test(body));assert.ok(!body.includes('"leaked"'));}
  }finally{await f.observer.close();}
});

test('opening is strictly read-only: the observer never creates, modifies or locks the telemetry database',async()=>{
  const root=instanceRoot();await writeFixture(root,{count:12});const file=join(root,'.bernard/agent/main-telemetry.sqlite');
  const before=readFileSync(file),f=await serve(root);
  try{
    await f.get('/api/main-health/summary');await f.get('/api/main-health/turns');
    assert.deepEqual(readFileSync(file),before,'main database file unchanged');
    const empty=instanceRoot(),g=await serve(empty);try{await g.get('/api/main-health/summary');assert.deepEqual(readdirSync(join(empty,'.bernard/agent')),[],'no file created when absent');}finally{await g.observer.close();}
    // a concurrent writer is not blocked by the observer
    const writer=new DatabaseSync(file);writer.exec('BEGIN IMMEDIATE');writer.exec('COMMIT');writer.close();
  }finally{await f.observer.close();}
});

test('static assets and status expose the new view without changing existing endpoints',async()=>{
  const root=instanceRoot(),f=await serve(root);
  try{
    for(const path of ['/main-health.js','/main-health.css'])assert.equal((await fetch(f.base+path)).status,200,path);
    const html=await (await fetch(f.base+'/')).text();assert.ok(html.includes('id="view-main-health"')&&html.includes('Main 体检'));assert.ok(html.includes('main-health-workspace'));
    const status=await (await f.get('/api/status')).json();assert.equal(status.features.mainHealth,true);assert.equal(status.features.main,true);
    assert.equal((await f.get('/api/tasks')).status,200);
  }finally{await f.observer.close();}
});

test('derive detects removed sections, isolates scopes, and includes web_attachment in user summary and filter',async()=>{
  const {TelemetryStore}=await import('../../../core/agent/runtime/main-telemetry-store.ts');
  const root=instanceRoot(),dir=join(root,'.bernard/agent');
  const store=new TelemetryStore(dir),now=Date.now();
  const baseTurn=(id,extra)=>({turn_id:id,kind:'user',scope_key:'aaaaaaaaaaaa',steer_merged:0,outcome:'approved',created_ms:now-10000,started_ms:now-9900,prepared_ms:now-9800,sent_ms:now-9790,
    first_token_ms:now-9000,first_text_ms:now-9000,first_tool_call_ms:null,settled_ms:now-8000,approved_ms:now-7900,queue_wait_ms:100,prepare_ms:100,first_ttft_ms:790,model_calls_total_ms:1000,tool_exec_total_ms:null,
    settle_ms:100,total_ms:2100,model_call_count:1,tool_count:0,tool_error_count:0,compaction_count:0,retry_count:0,usage_sum_input:100,usage_sum_output:50,usage_sum_cache_read:900,usage_sum_cache_write:0,
    usage_first_input:100,usage_first_output:50,usage_first_cache_read:900,usage_first_cache_write:0,hit_rate_first:0.9,hit_rate_sum:0.9,hit_rate_reason:'ok',api:'anthropic-messages',provider:'p',model_id:'m',
    thinking_level:'high',preamble_hash:'111111111111',tools_hash:'222222222222',sections:JSON.stringify([['preamble','111111111111'],['bernard_notifications','333333333333'],['bernard_public_reply','444444444444']]),
    first_after_restart:0,compaction_since_last_turn:0,checkpoint_after_prev:'CHECKPOINT_BELOW_THRESHOLD',est_context_tokens:1000,context_window:200000,
    composition:JSON.stringify({system:200,summary:0,dialog:800,tool:0,other:0}),top_tools:JSON.stringify([]),quality:3,gap_before:0,...extra});
  store.write([
    {turn:baseTurn('s1-a',{created_ms:now-5000,approved_ms:now-4000,first_after_restart:1}),calls:[]},
    // Different scope interleaved between s1-a and s1-b with completely different sections
    {turn:baseTurn('s2-a',{created_ms:now-3000,approved_ms:now-2500,scope_key:'bbbbbbbbbbbb',sections:JSON.stringify([['preamble','999999999999']])}),calls:[]},
    // Same scope as s1-a, with bernard_notifications removed -> must compare against s1-a (not s2-a) and attribute to removed section
    {turn:baseTurn('s1-b',{kind:'web_attachment',created_ms:now-2000,approved_ms:now-1000,hit_rate_first:0.1,usage_first_input:900,usage_first_cache_read:100,
      sections:JSON.stringify([['preamble','111111111111'],['bernard_public_reply','444444444444']])}),calls:[]},
  ]);
  store.close();
  const f=await serve(root);
  try{
    const summary=await (await f.get('/api/main-health/summary?window=all')).json();
    assert.equal(summary.user,3,'web_attachment counts as user-initiated in summary');
    const userList=await (await f.get('/api/main-health/turns?kind=user')).json();
    assert.equal(userList.turns.length,3,'kind=user filter includes web_attachment');
    const detail=await (await f.get('/api/main-health/turns/s1-b')).json();
    assert.equal(detail.turn.comparable,true);
    assert.deepEqual(detail.turn.changed_sections,['bernard_notifications']);
    assert.equal(detail.turn.first_changed_section,'bernard_notifications');
    assert.equal(detail.turn.cause,'section:bernard_notifications');
    const s2=await (await f.get('/api/main-health/turns/s2-a')).json();
    assert.equal(s2.turn.comparable,false,'first turn of scope s2 is not compared against scope s1');
  }finally{await f.observer.close();}
});
