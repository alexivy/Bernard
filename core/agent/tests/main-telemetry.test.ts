import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,readFileSync,readdirSync,existsSync,writeFileSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MainTelemetry,createMainTelemetry} from '../runtime/main-telemetry.ts';
import {TelemetryStore} from '../runtime/main-telemetry-store.ts';
import {parseChildLine,CHILD_PREFIX,TURN_ID,hitRate,canonicalJson,shortHash,telemetryEnabled,TABLES,sanitizeRow,TURN_COLUMNS} from '../runtime/main-telemetry-schema.ts';
import {createMainTelemetryChild} from '../src/main-telemetry-child.ts';
import {MainPi} from '../runtime/main-pi.ts';

const dir=()=>mkdtempSync(join(tmpdir(),'main-telemetry-'));
const CANARY='CANARY-7f3a91-PRIVATE-TEXT',KEYLIKE='sk-live-ABCDEF0123456789abcdef0123456789',BEARER='Bearer eyJhbGciOiJIUzI1NiJ9.canary.sig';
const usage=(input:number,cacheRead:number,output=10)=>({input,output,cacheRead,cacheWrite:0,reasoning:0,totalTokens:input+cacheRead+output});
const assistant=(extra:Record<string,unknown>={})=>({role:'assistant',content:[{type:'text',text:CANARY}],api:'openai-responses',provider:'bernard',model:'m-1',stopReason:'stop',usage:usage(100,900),...extra});
const childLine=(turn_id:string,extra:Record<string,unknown>={})=>CHILD_PREFIX+JSON.stringify({v:1,turn_id,preamble_hash:'aaaaaaaaaaaa',tools_hash:'bbbbbbbbbbbb',sections:[['preamble','aaaaaaaaaaaa'],['bernard_main','cccccccccccc']],thinking_level:'high',first_after_restart:0,compaction_since_last_turn:0,checkpoint_after_prev:'prepared',est_context_tokens:1234,context_window:128000,composition:{system:10,summary:0,dialog:20,tool:5,other:0},top_tools:[{n:'read',t:5,c:1}],...extra});
function run(t:MainTelemetry,id:string,calls=2,{kind='user',steer=false,message=assistant}:{kind?:string;steer?:boolean;message?:()=>any}={}){
 t.begin(id,{kind,created:1000,scope:'webchat:bernard'});t.mark(id,'started');t.mark(id,'prepared');t.mark(id,'sent');
 for(let i=0;i<calls;i++){
  t.frame(id,{type:'turn_start'});
  t.frame(id,{type:'message_update',usage:usage(1,1),assistantMessageEvent:{type:i===0?'toolcall_start':'text_delta',delta:CANARY}});
  t.frame(id,{type:'message_end',message:message()});
  if(i<calls-1){t.frame(id,{type:'tool_execution_start',toolCallId:'c'+i,toolName:'read',args:{path:KEYLIKE}});t.frame(id,{type:'tool_execution_end',toolCallId:'c'+i,toolName:'read',result:{text:BEARER},isError:false,durationMs:7});}
 }
 t.frame(id,{type:'agent_end',messages:[]});t.frame(id,{type:'agent_settled'});t.mark(id,'approved');
 t.finish(id,'approved',{steerMerged:steer});t.flush();
}
const rows=(root:string,sql:string)=>{const db=new DatabaseSync(join(root,'main-telemetry.sqlite'),{readOnly:true});try{return db.prepare(sql).all() as any[];}finally{db.close();}};

test('turn_id regex accepts every real turn form and rejects hostile ones',()=>{
 const real=['6f1c2a52-0f5e-4a89-9b6e-2f0f6d1c2b3a','event:'+'a'.repeat(64),'team-delivery:123','up-'+'b'.repeat(32),'6f1c2a52-0f5e-4a89-9b6e-2f0f6d1c2b3a:failure','scheduled-job.1'];
 for(const id of real)assert.ok(TURN_ID.test(id),id);
 for(const id of ['','a b','x\n','x'.repeat(129),'a/b','中文',`a"b`])assert.ok(!TURN_ID.test(id),JSON.stringify(id));
});

test('every kind of turn id is persisted, none silently dropped',()=>{
 const root=dir(),t=new MainTelemetry(new TelemetryStore(root),{flushMs:1});
 const ids:[string,string][]=[['6f1c2a52-0f5e-4a89-9b6e-2f0f6d1c2b3a','user'],['team-delivery:77','review'],['event:'+'c'.repeat(64),'review'],['up-'+'d'.repeat(32),'user'],['sched-1','scheduled'],['att-1','web_attachment']];
 for(const [id,kind] of ids)run(t,id,1,{kind});
 const saved=rows(root,'SELECT turn_id,kind FROM main_turn_metrics ORDER BY turn_id').map(row=>row.turn_id).sort();
 assert.deepEqual(saved,ids.map(([id])=>id).sort());
 t.close();
});

test('child telemetry line is strict: extra, missing, oversize, non-JSON and bad values all rejected',()=>{
 const id='team-delivery:5';
 assert.equal(parseChildLine(childLine(id))?.turn_id,id);
 assert.equal(parseChildLine(childLine(id,{extra_field:1})),undefined,'extra key');
 const missing=JSON.parse(childLine(id).slice(CHILD_PREFIX.length));delete missing.top_tools;
 assert.equal(parseChildLine(CHILD_PREFIX+JSON.stringify(missing)),undefined,'missing key');
 assert.equal(parseChildLine(childLine(id,{sections:Array.from({length:17},(_,i)=>['s'+i,'aaaaaaaaaaaa'])})),undefined,'too many sections');
 assert.equal(parseChildLine(childLine(id,{preamble_hash:'ZZZZZZZZZZZZ'})),undefined,'bad hash');
 assert.equal(parseChildLine(childLine(id,{preamble_hash:CANARY})),undefined,'free text as hash');
 assert.equal(parseChildLine(childLine(id,{top_tools:[{n:'bad name!',t:1,c:1}]})),undefined,'tool name whitelist');
 assert.equal(parseChildLine(childLine(id,{checkpoint_after_prev:'whatever'})),undefined,'enum');
 assert.equal(parseChildLine(childLine(id,{thinking_level:CANARY})),undefined,'level');
 assert.equal(parseChildLine(childLine(id,{v:2})),undefined,'version');
 assert.equal(parseChildLine(childLine('bad id with space')),undefined,'turn id');
 assert.equal(parseChildLine(CHILD_PREFIX+'{not json'),undefined,'not json');
 assert.equal(parseChildLine('[BERNARD_OBSERVATION]'+JSON.stringify({})),undefined,'wrong prefix');
 assert.equal(parseChildLine(childLine(id,{sections:[['x','a'.repeat(5000)]]})),undefined,'oversize');
 assert.equal(parseChildLine(childLine(id)+'\ninjected'),undefined,'newline injection');
});

test('child line for a different or unknown turn is dropped and counted',()=>{
 const root=dir(),t=new MainTelemetry(new TelemetryStore(root),{flushMs:1});
 t.begin('turn-a',{kind:'user',created:1,scope:'s'});
 t.childLine(childLine('turn-b'));
 t.childLine(childLine('turn-a',{bogus:1}));
 assert.equal(t.rejectedChildLines,2);
 t.childLine(childLine('turn-a'));
 assert.equal(t.rejectedChildLines,2);
 t.mark('turn-a','started');t.finish('turn-a','approved');t.flush();
 const [row]=rows(root,'SELECT quality,preamble_hash FROM main_turn_metrics');
 assert.equal(row.preamble_hash,'aaaaaaaaaaaa');assert.equal(row.quality&2,2);
 t.close();
});

test('timing split separates first TTFT, model call total and tool time; usage sums and call rows',()=>{
 const root=dir();let clock=1000;
 const t=new MainTelemetry(new TelemetryStore(root),{now:()=>clock,flushMs:1});
 t.begin('turn-t',{kind:'user',created:1000,scope:'s'});clock=1100;t.mark('turn-t','started');clock=1150;t.mark('turn-t','prepared');
 clock=1200;t.frame('turn-t',{type:'turn_start'});clock=1500;t.frame('turn-t',{type:'message_update',assistantMessageEvent:{type:'toolcall_start'}});clock=1800;t.frame('turn-t',{type:'message_end',message:assistant()});
 clock=1810;t.frame('turn-t',{type:'tool_execution_start',toolCallId:'a',toolName:'read'});clock=4810;t.frame('turn-t',{type:'tool_execution_end',toolCallId:'a',isError:true,durationMs:3000});
 clock=4900;t.frame('turn-t',{type:'turn_start'});clock=5000;t.frame('turn-t',{type:'message_update',assistantMessageEvent:{type:'text_delta'}});clock=5200;t.frame('turn-t',{type:'message_end',message:assistant({usage:usage(50,950)})});
 clock=5300;t.frame('turn-t',{type:'agent_settled'});clock=5350;t.mark('turn-t','approved');
 t.finish('turn-t','approved');t.flush();
 const [row]=rows(root,'SELECT * FROM main_turn_metrics');
 assert.equal(row.queue_wait_ms,100);assert.equal(row.prepare_ms,50);assert.equal(row.first_ttft_ms,300);
 assert.equal(row.model_calls_total_ms,600+300,'1200→1800 plus 4900→5200; tool wait excluded');
 assert.equal(row.tool_exec_total_ms,3000);assert.equal(row.settle_ms,50);assert.equal(row.total_ms,4350);
 assert.equal(row.model_call_count,2);assert.equal(row.tool_count,1);assert.equal(row.tool_error_count,1);
 assert.equal(row.usage_sum_input,150);assert.equal(row.usage_sum_cache_read,1850);assert.equal(row.usage_first_cache_read,900);
 assert.equal(row.hit_rate_first,0.9);assert.equal(Number(row.hit_rate_sum.toFixed(4)),Number((1850/2000).toFixed(4)));
 assert.equal(rows(root,'SELECT * FROM main_call_metrics').length,2);
 t.close();
});

test('steer_merged flag is stored and merged input produces exactly one metrics row without double counting',()=>{
 const root=dir(),t=new MainTelemetry(new TelemetryStore(root),{flushMs:1});
 run(t,'main-exec',2,{steer:true});
 // The merged input never gets its own begin/finish: finishing an unknown id must not create a row.
 t.finish('merged-input-id','approved',{steerMerged:true});t.flush();
 const all=rows(root,'SELECT turn_id,steer_merged,usage_sum_input,model_call_count FROM main_turn_metrics');
 assert.equal(all.length,1);assert.equal(all[0].steer_merged,1);assert.equal(all[0].usage_sum_input,200);assert.equal(all[0].model_call_count,2);
 t.close();
});

test('hit rate: missing, unreported and unverified api show null, never zero',()=>{
 assert.equal(hitRate('anthropic-messages',undefined).reason,'no_usage');
 assert.equal(hitRate('openai-completions',{input:1,output:1,cacheRead:9,cacheWrite:0}).rate,null);
 assert.equal(hitRate('openai-completions',{input:1,output:1,cacheRead:9,cacheWrite:0}).reason,'unverified_api');
 assert.equal(hitRate('openai-responses',{input:0,output:0,cacheRead:0,cacheWrite:0}).rate,null);
 assert.equal(hitRate('anthropic-messages',{input:100,output:1,cacheRead:300,cacheWrite:100}).rate,0.6);
 const root=dir(),t=new MainTelemetry(new TelemetryStore(root),{flushMs:1});
 run(t,'t-unreported',1,{message:()=>assistant({usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0}})});
 run(t,'t-compat',1,{message:()=>assistant({api:'openai-completions'})});
 const byId=Object.fromEntries(rows(root,'SELECT * FROM main_turn_metrics').map(r=>[r.turn_id,r]));
 assert.equal(byId['t-unreported'].usage_sum_input,null);assert.equal(byId['t-unreported'].hit_rate_sum,null);assert.equal(byId['t-unreported'].hit_rate_reason,'no_usage');assert.equal(byId['t-unreported'].quality&1,0);
 assert.equal(byId['t-compat'].hit_rate_sum,null);assert.equal(byId['t-compat'].hit_rate_reason,'unverified_api');assert.equal(byId['t-compat'].usage_sum_cache_read,900,'raw numbers stay visible');
 t.close();
});

test('canary: no conversation text, tool args/results or key-like strings reach any sqlite file byte',()=>{
 const root=dir(),t=new MainTelemetry(new TelemetryStore(root),{flushMs:1});
 run(t,'canary-turn',3);
 t.childLine(childLine('canary-turn'));
 t.begin('canary-2',{kind:'user',created:5,scope:CANARY+KEYLIKE});
 t.frame('canary-2',{type:'message_update',assistantMessageEvent:{type:'text_delta',delta:CANARY}});
 t.frame('canary-2',{type:'message_end',message:assistant({content:[{type:'text',text:BEARER}],model:KEYLIKE+' bad id',provider:'bad provider '+CANARY})});
 t.finish('canary-2','approved');t.flush();t.store.close();
 const bytes=readdirSync(root).filter(name=>name.startsWith('main-telemetry.sqlite')).map(name=>readFileSync(join(root,name)).toString('latin1')).join('\n');
 for(const secret of [CANARY,KEYLIKE,BEARER,'eyJhbGci','sk-live'])assert.ok(!bytes.includes(secret),'leaked '+secret);
 const db=new DatabaseSync(join(root,'main-telemetry.sqlite'),{readOnly:true});
 for(const {name} of db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as any[])
  for(const row of db.prepare(`SELECT * FROM ${name}`).all())for(const value of Object.values(row as any))for(const secret of [CANARY,KEYLIKE,BEARER])assert.ok(!String(value).includes(secret),name);
 db.close();
});

test('column whitelist: only fixed names and numeric/short text types, no blob and no free-text column',()=>{
 const root=dir(),t=new MainTelemetry(new TelemetryStore(root),{flushMs:1});run(t,'schema-turn',1);
 const db=new DatabaseSync(join(root,'main-telemetry.sqlite'),{readOnly:true});
 const allowed=new Set(['INTEGER','REAL','TEXT']);
 for(const [table,columns] of Object.entries(TABLES)){
  const info=db.prepare(`PRAGMA table_info(${table})`).all() as any[];
  const expected=columns.map(c=>c.name).concat(table==='telemetry_gaps'?['id']:[]).sort();
  assert.deepEqual(info.map(c=>c.name).sort(),expected,table);
  for(const c of info)assert.ok(allowed.has(c.type),table+'.'+c.name+' '+c.type);
 }
 assert.deepEqual((db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as any[]).map(r=>r.name),['main_call_metrics','main_turn_metrics','schema_version','sqlite_sequence','telemetry_gaps']);
 const textColumns=TURN_COLUMNS.filter(c=>c.type==='TEXT').map(c=>c.name);
 assert.ok(textColumns.every(name=>!/^(message|text|content|body|prompt|args|result|error)/.test(name)));
 db.close();t.close();
 assert.equal((statSync(join(root,'main-telemetry.sqlite')).mode&0o777).toString(8),'600');assert.equal((statSync(root).mode&0o777).toString(8),'700');
});

test('invalid fields never become zero: out-of-range values are stored as NULL, invalid required fields reject the row',()=>{
 const row=Object.fromEntries(TURN_COLUMNS.map(c=>[c.name,null])) as any;
 Object.assign(row,{turn_id:'ok-1',kind:'user',steer_merged:0,hit_rate_reason:'no_usage',quality:0,gap_before:0,model_call_count:0,tool_count:0,tool_error_count:0,compaction_count:0,retry_count:0,hit_rate_sum:7,api:'bad api!',usage_sum_input:-5});
 const values=sanitizeRow(TURN_COLUMNS,row)!;const named=Object.fromEntries(TURN_COLUMNS.map((c,i)=>[c.name,values[i]]));
 assert.equal(named.hit_rate_sum,null);assert.equal(named.api,null);assert.equal(named.usage_sum_input,null);
 assert.equal(sanitizeRow(TURN_COLUMNS,{...row,turn_id:'bad id'}),undefined);assert.equal(sanitizeRow(TURN_COLUMNS,{...row,kind:'weird'}),undefined);
});

test('write failures degrade silently: unwritable path, throwing sink, queue overflow; dropped counted and gap recorded on recovery',()=>{
 const root=dir();writeFileSync(join(root,'blocker'),'x');
 const bad=new MainTelemetry(new TelemetryStore(join(root,'blocker','nested')),{flushMs:1});
 assert.doesNotThrow(()=>run(bad,'fail-1',1));assert.ok(bad.store.pendingDropped>=1);assert.ok(bad.store.degraded);
 // overflow
 const ok=dir();let clock=0;const store=new TelemetryStore(ok,{now:()=>clock});
 const t=new MainTelemetry(store,{queue:2,flushMs:100000,now:()=>clock});
 for(let i=0;i<5;i++){t.begin('q'+i,{kind:'user',created:i+1,scope:'s'});t.finish('q'+i,'approved');}
 assert.equal(t.queued,2);assert.equal(store.pendingDropped,3);
 t.flush();
 assert.equal(rows(ok,'SELECT * FROM main_turn_metrics').length,2);
 const gaps=rows(ok,'SELECT dropped_count,reason FROM telemetry_gaps');assert.deepEqual(gaps.map(g=>({...g})),[{dropped_count:3,reason:'queue_overflow'}]);
 // sink that throws
 const throwing=new TelemetryStore(dir(),{open:()=>{throw Error('disk full');}});const t2=new MainTelemetry(throwing,{flushMs:1});
 assert.doesNotThrow(()=>run(t2,'fail-2',2));assert.ok(throwing.pendingDropped>=1);
 // recovers after backoff
 let now=0;const flaky=new TelemetryStore(dir(),{now:()=>now,open:(file)=>{if(now<5000)throw Error('busy');return new DatabaseSync(file);}});
 const t3=new MainTelemetry(flaky,{flushMs:1,now:()=>now});run(t3,'r-1',1);now=100000;run(t3,'r-2',1);
 assert.deepEqual(rows(flaky.directory,'SELECT turn_id FROM main_turn_metrics').map(r=>r.turn_id),['r-2']);
 assert.equal(rows(flaky.directory,'SELECT reason FROM telemetry_gaps')[0].reason,'write_failed');
 assert.doesNotThrow(()=>{bad.frame('x',null as any);bad.finish('nope','approved');bad.childLine(undefined as any);});
 for(const x of [bad,t,t2,t3])x.close();
});

test('schema mismatch is treated as unavailable, not as a crash',()=>{
 const root=dir();const db=new DatabaseSync(join(root,'main-telemetry.sqlite'));db.exec('CREATE TABLE schema_version(version INTEGER NOT NULL);INSERT INTO schema_version VALUES(999)');db.close();
 const t=new MainTelemetry(new TelemetryStore(root),{flushMs:1});assert.doesNotThrow(()=>run(t,'v-1',1));assert.ok(t.store.degraded);t.close();
});

test('retention prunes by age and by row caps without breaking writes',()=>{
 const root=dir();let clock=40*86400000;
 const store=new TelemetryStore(root,{now:()=>clock,turns:3,calls:4,days:30,pruneEvery:1});
 const t=new MainTelemetry(store,{flushMs:1,now:()=>clock});
 t.begin('old',{kind:'user',created:1000,scope:'s'});t.finish('old','approved');t.flush();
 for(let i=0;i<6;i++){clock+=1000;t.begin('n'+i,{kind:'user',created:clock,scope:'s'});for(let k=0;k<2;k++){t.frame('n'+i,{type:'message_end',message:assistant()});}t.finish('n'+i,'approved');t.flush();}
 const turns=rows(root,'SELECT turn_id FROM main_turn_metrics ORDER BY created_ms').map(r=>r.turn_id);
 assert.deepEqual(turns,['n3','n4','n5']);assert.ok(!turns.includes('old'));
 assert.ok(rows(root,'SELECT * FROM main_call_metrics').length<=4);
 t.close();
});

test('switch: default off creates nothing; only explicit opt-in enables',()=>{
 for(const value of [undefined,'','0','false','off','no','maybe'])assert.equal(telemetryEnabled({BERNARD_MAIN_TELEMETRY:value} as any),false,String(value));
 for(const value of ['1','true','ON','Yes'])assert.equal(telemetryEnabled({BERNARD_MAIN_TELEMETRY:value} as any),true,value);
 const root=dir();assert.equal(createMainTelemetry(root,{}),undefined);assert.deepEqual(readdirSync(root),[],'no db file when disabled');
 const on=createMainTelemetry(root,{BERNARD_MAIN_TELEMETRY:'1'});assert.ok(on);assert.deepEqual(readdirSync(root),[],'file created lazily on first write');on!.close();
});

test('disabled: child extension registers no hook and prints nothing; enabled prints one strict line with the exact turn id',async()=>{
 const handlers=new Map<string,Function>();const pi:any={on:(name:string,fn:Function)=>handlers.set(name,fn),getActiveTools:()=>['read','b_tool'],
  getAllTools:()=>[{name:'read',description:'d',parameters:{type:'object',properties:{a:{type:'string'}}},extra:CANARY},{name:'b_tool',description:'x',parameters:{}},{name:'inactive',description:'z',parameters:{}}],getThinkingLevel:()=>'high'};
 const out:string[]=[];createMainTelemetryChild({} as any,l=>out.push(String(l)))(pi);assert.equal(handlers.size,0);assert.equal(out.length,0);
 const file=join(dir(),'turn.json');writeFileSync(file,JSON.stringify({turn_id:'team-delivery:9',execution:{id:'team-delivery:9'}}),{mode:0o600});
 const env={BERNARD_MAIN_TELEMETRY:'1',BERNARD_CONNECT_TURN_CONTEXT:file} as any;
 pi.on=(name:string,fn:Function)=>handlers.set(name,fn);createMainTelemetryChild(env,l=>out.push(String(l)))(pi);
 const ctx:any={sessionManager:{getBranch:()=>[{type:'compaction',id:'cmp-1'}]},getContextUsage:()=>({tokens:500,contextWindow:1000,percent:50}),model:{provider:'p',id:'m',contextWindow:1000}};
 handlers.get('before_agent_start')!({},ctx);
 const messages=[{role:'system',content:'',sections:{preamble:CANARY,bernard_main:'rules'},toolsAdded:[]},{role:'user',content:CANARY},{role:'toolResult',toolName:'read',content:[{type:'text',text:KEYLIKE}]},{role:'compactionSummary',summary:'s',tokensBefore:1}];
 const result=handlers.get('context_with_system')!({messages},ctx);assert.equal(result,undefined,'never alters the event result');
 handlers.get('context_with_system')!({messages},ctx);
 assert.equal(out.length,1,'one line per run');
 const line=out[0].trimEnd();const parsed=parseChildLine(line)!;assert.equal(parsed.turn_id,'team-delivery:9');
 assert.ok(!line.includes(CANARY)&&!line.includes(KEYLIKE));assert.equal(parsed.compaction_since_last_turn,2,'first run after restart is unknown');
 assert.equal(JSON.parse(line.slice(CHILD_PREFIX.length)).first_after_restart,1);
 // tools hash covers schema: changing parameters changes the hash, inactive tools do not matter
 const hashOf=(tools:any[])=>{const sink:string[]=[];const h=new Map<string,Function>();const q:any={...pi,on:(n:string,f:Function)=>h.set(n,f),getAllTools:()=>tools};createMainTelemetryChild(env,l=>sink.push(String(l)))(q);h.get('before_agent_start')!({},ctx);h.get('context_with_system')!({messages},ctx);return JSON.parse(sink[0].slice(CHILD_PREFIX.length)).tools_hash;};
 const base=pi.getAllTools();
 assert.equal(hashOf(base),hashOf([...base].reverse()),'order independent');
 assert.notEqual(hashOf(base),hashOf([{...base[0],parameters:{type:'object',properties:{a:{type:'number'}}}},base[1],base[2]]),'schema change detected');
 assert.notEqual(hashOf(base),hashOf([{...base[0],description:'changed'},base[1],base[2]]),'description change detected');
 assert.equal(hashOf(base),hashOf([base[0],base[1],{...base[2],description:'other'}]),'inactive tool ignored');
 // compaction transition
 ctx.sessionManager.getBranch=()=>[{type:'compaction',id:'cmp-2'}];out.length=0;
 handlers.get('before_agent_start')!({},ctx);handlers.get('context_with_system')!({messages},ctx);
 assert.equal(JSON.parse(out[0].slice(CHILD_PREFIX.length)).compaction_since_last_turn,1);
});

test('broker stderr: telemetry prefix lines reach the telemetry sink; [BERNARD_OBSERVATION] still requires exactly four fields',async()=>{
 const root=dir(),script=join(root,'child.mjs');
 writeFileSync(script,`const emit=x=>process.stdout.write(JSON.stringify(x)+'\\n');process.stdin.setEncoding('utf8');let buf='';
 process.stdin.on('data',c=>{buf+=c;for(let i;(i=buf.indexOf('\\n'))>=0;){const m=JSON.parse(buf.slice(0,i));buf=buf.slice(i+1);
  if(m.type==='get_state')emit({type:'response',id:m.id,success:true,data:{sessionId:'s',sessionFile:'/f'}});
  if(m.type==='prompt'){emit({type:'response',id:m.id,success:true});
   const ok={correlation_id:'c1',phase:'tool_rpc_sent',state:'sent',elapsed_ms:1};
   for(const o of [ok,{...ok,extra:1},{correlation_id:'c2',phase:'tool_rpc_sent',state:'sent'},{...ok,elapsed_ms:-1}])process.stderr.write('[BERNARD_OBSERVATION]'+JSON.stringify(o)+'\\n');
   process.stderr.write(${JSON.stringify(childLine('line-1'))}+'\\n');
   setTimeout(()=>{emit({type:'agent_start'});emit({type:'agent_end',messages:[{role:'assistant',content:[{type:'text',text:'ok'}],stopReason:'stop'}]});emit({type:'agent_settled'});},50);}
 }});`);
 const observed:any[]=[],lines:string[]=[];
 const runner=new MainPi({command:[process.execPath,script],cwd:root,env:process.env,resume:()=>undefined,save:()=>{},observe:e=>observed.push(e),telemetryLine:l=>lines.push(l)});
 try{await runner.run({message:'x'},()=>{});await new Promise(r=>setTimeout(r,50));}finally{await runner.close();}
 assert.equal(observed.filter(e=>e.correlation_id==='c1').length,1,'only the valid 4-field line passes');
 assert.equal(observed.filter(e=>e.correlation_id==='c2').length,0,'3 fields rejected');
 assert.equal(observed.filter(e=>e.elapsed_ms===-1).length,0);
 assert.equal(lines.length,1);assert.ok(lines[0].startsWith(CHILD_PREFIX));
 // without a telemetry sink the line is ignored and nothing else changes
 const quiet=new MainPi({command:[process.execPath,script],cwd:root,env:process.env,resume:()=>undefined,save:()=>{},observe:()=>{}});
 try{assert.equal(await quiet.run({message:'x'},()=>{}),'ok');}finally{await quiet.close();}
});

test('hot path: registering 20k message_update frames stays cheap and never retains frame content',()=>{
 const root=dir(),t=new MainTelemetry(new TelemetryStore(root),{flushMs:1});
 t.begin('hot',{kind:'user',created:1,scope:'s'});const frame={type:'message_update',usage:usage(1,1),assistantMessageEvent:{type:'text_delta',delta:'x'.repeat(2000)}};
 const start=process.hrtime.bigint();for(let i=0;i<20000;i++)t.frame('hot',frame);
 const perFrameUs=Number(process.hrtime.bigint()-start)/1000/20000;
 assert.ok(perFrameUs<20,`per frame ${perFrameUs.toFixed(2)}us`);
 assert.ok(canonicalJson({b:1,a:[2,{d:1,c:undefined}]})==='{"a":[2,{"d":1}],"b":1}');assert.equal(shortHash('a').length,12);
 t.close();
});

test('no telemetry file or hook output exists unless enabled: a fresh state dir stays empty after a full run when disabled',()=>{
 const root=dir();const t=createMainTelemetry(root,{});assert.equal(t,undefined);
 assert.equal(existsSync(join(root,'main-telemetry.sqlite')),false);
});

test('child extension replays mid-conversation system section patches (update, add, delete) in transcript order',()=>{
 const handlers=new Map<string,Function>();
 const pi:any={on:(name:string,fn:Function)=>handlers.set(name,fn),getActiveTools:()=>['read'],getAllTools:()=>[{name:'read',description:'d',parameters:{}}],getThinkingLevel:()=>'high'};
 const file=join(dir(),'turn.json');writeFileSync(file,JSON.stringify({turn_id:'patch-turn-1',execution:{id:'patch-turn-1'}}),{mode:0o600});
 const out:string[]=[];
 createMainTelemetryChild({BERNARD_MAIN_TELEMETRY:'1',BERNARD_CONNECT_TURN_CONTEXT:file} as any,l=>out.push(String(l)))(pi);
 const ctx:any={sessionManager:{getBranch:()=>[]},getContextUsage:()=>({tokens:400,contextWindow:1000,percent:40}),model:{provider:'p',id:'m',contextWindow:1000}};
 handlers.get('before_agent_start')!({},ctx);
 // Pi 1.8.0 keeps messages[0] untouched and appends mid-conversation role=system patch messages.
 const messages=[
  {role:'system',content:'',sections:{preamble:'p1',bernard_memory:'mem-v1',bernard_notifications:'notif-1',bernard_public_reply:'pub-1'}},
  {role:'user',content:'turn 1'},
  {role:'assistant',content:[{type:'text',text:'ok'}]},
  {role:'system',content:'',sections:{bernard_memory:'mem-v2',bernard_notifications:null,bernard_runtime:'rt-2'}},
  {role:'user',content:'turn 2'},
 ];
 handlers.get('context_with_system')!({messages},ctx);
 assert.equal(out.length,1);
 const parsed=parseChildLine(out[0].trimEnd())!;
 const sections=JSON.parse(parsed.sections!);
 assert.deepEqual(sections,[
  ['preamble',shortHash('p1')],
  ['bernard_memory',shortHash('mem-v2')],
  ['bernard_public_reply',shortHash('pub-1')],
  ['bernard_runtime',shortHash('rt-2')],
 ]);
 assert.equal(parsed.preamble_hash,shortHash('p1'));
});

test('late child stderr line arriving after finish() but before flush() still attaches to the queued turn',()=>{
 const root=dir(),t=new MainTelemetry(new TelemetryStore(root),{flushMs:10000});
 t.begin('late-turn',{kind:'user',created:100,scope:'s'});
 t.mark('late-turn','started');
 t.finish('late-turn','approved');
 // Child stderr arrives after finish() while the batch is still buffered before flush.
 t.childLine(childLine('late-turn',{preamble_hash:'deadbeefcafe'}));
 assert.equal(t.rejectedChildLines,0);
 t.close(); // close() flushes buffered turns cleanly
 const [row]=rows(root,'SELECT preamble_hash,quality FROM main_turn_metrics WHERE turn_id=\'late-turn\'');
 assert.equal(row.preamble_hash,'deadbeefcafe');
 assert.equal(row.quality&2,2);
});
