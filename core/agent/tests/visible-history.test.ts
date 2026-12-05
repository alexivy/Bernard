import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,mkdirSync,realpathSync,rmSync,renameSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {VisibleHistoryClient} from '../runtime/visible-history-client.mjs';
// [CC] Internal plain-JS protocol is also executed by standalone watchdogs without a TS loader.
// @ts-ignore
import {queryInput,DAY,LIMITS,checkedTime} from '../runtime/visible-history-protocol.mjs';

const web='webchat:bernard',feishu='feishu:synthetic-owner',bridge='bridge:web:synthetic';
const now=Date.now(),from=new Date(now-3600000).toISOString(),until=new Date(now-1000).toISOString();
const search={op:'search',from,until};
const delay=(ms:number)=>new Promise(r=>setTimeout(r,ms));
async function wait(fn:()=>boolean,ms=4000){const end=Date.now()+ms;while(!fn()){if(Date.now()>end)throw Error('synthetic deadline');await delay(10);}}
const alive=(pid:number)=>{try{process.kill(pid,0);return true;}catch{return false;}};
function fixture(){
 const root=realpathSync(mkdtempSync(join(tmpdir(),'visible-history-')));mkdirSync(join(root,'.bernard/agent'),{recursive:true});
 const filename=join(root,'.bernard/agent/tasks.sqlite'),db=new DatabaseSync(filename);
 db.exec('PRAGMA journal_mode=WAL;CREATE TABLE main_turns(id TEXT PRIMARY KEY,route TEXT,kind TEXT,payload TEXT,status TEXT,created INTEGER,approved INTEGER)');
 let serial=0,checks=0,scope:any={role:'front',project:'synthetic',execution:{id:'execution',token:'synthetic-only',runtime_epoch:'epoch',authority_version:1}};
 const client=new VisibleHistoryClient({root,capture:()=>scope,authorize:async fixed=>{checks++;assert.deepEqual(fixed,scope);}});
 const put=(payload:any,options:any={})=>{const id=options.id||'turn-'+(++serial);db.prepare('INSERT INTO main_turns VALUES(?,?,?,?,?,?,?)').run(id,options.route||web,options.kind||'reply',typeof payload==='string'?payload:JSON.stringify(payload),options.status||'delivered',options.created??now-10000,options.approved??1);return id;};
 const prompt=(message:string,options:any={})=>put({type:'prompt',message},options);
 return {root,filename,db,client,put,prompt,get checks(){return checks;},get scope(){return scope;},set scope(value:any){scope=value;},async close(){await client.close();db.close();rmSync(root,{recursive:true,force:true});}};
}

test('time defaults, explicit offsets, exact 24h, invalid/future ranges, flags and strict protocol',()=>{
 const anchor=Date.parse('2026-11-10T12:00:00Z');
 assert.throws(()=>queryInput({op:'search'},anchor),/pattern_required/);
 const q=queryInput({op:'search',pattern:'中文'},anchor);assert.equal(q.until,anchor);assert.equal(q.from,anchor-7*DAY);assert.equal(q.flags,'u');
 assert.equal(queryInput({op:'search',from:new Date(anchor-DAY+1).toISOString()},anchor).pattern,undefined);
 assert.throws(()=>queryInput({op:'search',from:new Date(anchor-DAY).toISOString()},anchor),/pattern_required/);
 assert.equal(queryInput({op:'search',until:'2026-11-09T12:00:00Z',pattern:'x'},anchor).from,anchor-8*DAY);
 // [CC] Offsets cross DST: actual duration, not calendar labels, decides exemption.
 assert.equal(queryInput({op:'search',from:'2026-03-08T00:00:00-05:00',until:'2026-03-09T00:00:00-04:00'},anchor).until-Date.parse('2026-03-08T00:00:00-05:00'),23*3600000);
 for(const value of ['2026-02-30T12:00:00Z','2026-11-10','2026-11-10T12:00:00','2026-11-10T24:00:00Z'])assert.throws(()=>checkedTime(value),/invalid_time/);
 for(const input of [{from:'2026-11-10T12:00:00Z'},{until:'2026-11-10T12:00:01Z'},{from:'2026-01-01T00:00:00Z'}])assert.throws(()=>queryInput({op:'search',pattern:'x',...input},anchor));
 for(const pattern of ['', '  ',null])assert.throws(()=>queryInput({op:'search',pattern},anchor),/invalid_pattern/);
 for(const flags of ['g','y','v','ii'])assert.throws(()=>queryInput({op:'search',pattern:'x',flags},anchor),/unsupported_flags/);
 assert.throws(()=>queryInput({op:'search',pattern:'x'.repeat(1025)},anchor),/invalid_pattern/);
 const request={op:'search',pattern:'x'};
 for(const input of [{limit:11},{path:'/synthetic'},{sql:'SELECT 1'},{roles:[]},{channels:['internal:main']},{channels:['feishu:\nother']}])assert.throws(()=>queryInput({...request,...input},anchor));
 assert.deepEqual(queryInput({...request,channels:['feishu:owner room','feishu:*']},anchor).channels,['feishu:*','feishu:owner room']);
 assert.equal(queryInput(request,anchor).channels,undefined);
 assert.throws(()=>queryInput({op:'next',cursor:'a'.repeat(48),pattern:'change'},anchor),/invalid_cursor/);
});

test('default cross-channel query holds one immutable snapshot across every public instance source',async()=>{
 const f=fixture();try{
  const old=f.put({type:'prompt',message:'old input',decision:{send:true,message:'late main'}},{route:feishu,approved:0});
  f.put({type:'prompt',message:'web input',decision:{send:true,message:'web main'}});
  f.put({type:'prompt',message:'bridge input',decision:{send:true,message:'bridge main'}},{route:bridge});
  f.prompt('OTHER USER',{route:'feishu:other-user'});f.prompt('GROUP',{route:'feishu:group'});
  let page=await f.client.request({...search,limit:1});assert(!page.error,JSON.stringify(page));
  assert.equal(page.items[0].text,'GROUP');const first=page;
  f.db.prepare('UPDATE main_turns SET approved=99 WHERE id=?').run(old);f.prompt('NEW AFTER SNAPSHOT');
  f.db.prepare("UPDATE main_turns SET payload=? WHERE id=?").run(JSON.stringify({type:'prompt',message:'CHANGED'}),old);
  const items=[...page.items];let replayChecked=false;
  while(page.next_cursor){const cursor=page.next_cursor;page=await f.client.request({op:'next',cursor});assert(!page.error,JSON.stringify(page));items.push(...page.items);
   if(page.next_cursor&&!replayChecked){assert.deepEqual(await f.client.request({op:'next',cursor}),page);replayChecked=true;}
  }
  assert.deepEqual(items.map(x=>x.text),['GROUP','OTHER USER','bridge input','bridge main','web input','web main','old input']);
  assert.equal(new Set(items.map(x=>x.id)).size,7);assert.deepEqual(first.coverage.channels,[]);assert.equal(first.coverage.channel_scope,'all_instance_sources');assert.equal(f.checks>10,true);
  assert.equal(f.db.prepare('SELECT count(*) n FROM main_turns').get()!.n,6);
 }finally{await f.close();}
});

test('channels is an optional ordinary result filter, not an authorization scope',async()=>{
 const f=fixture();try{
  f.prompt('web only',{route:web});f.prompt('feishu only',{route:feishu});f.prompt('bridge only',{route:bridge});
  const all=await f.client.request(search);assert.deepEqual(new Set(all.items.map((x:any)=>x.channel)),new Set([web,feishu,bridge]));
  f.scope={...f.scope,execution:{...f.scope.execution,id:'channel-filter'}};
  const filtered=await f.client.request({...search,channels:[feishu]});assert.deepEqual(filtered.items.map((x:any)=>x.text),['feishu only']);
  assert.deepEqual(filtered.coverage.channels,[feishu]);
 }finally{await f.close();}
});

test('history client never reads another Bernard instance ledger',async()=>{
 const current=fixture(),other=fixture();try{
  current.prompt('CURRENT INSTANCE');other.prompt('OTHER INSTANCE SECRET');
  const page=await current.client.request({...search,pattern:'INSTANCE'});assert.deepEqual(page.items.map((x:any)=>x.text),['CURRENT INSTANCE']);
  assert(!JSON.stringify(page).includes('OTHER INSTANCE SECRET'));
 }finally{await current.close();await other.close();}
});

test('strict text predicates, approved background main replies, silence/protocol/internal exclusion',async()=>{
 const f=fixture();try{
  f.put({type:'prompt',message:'accepted user',decision:{send:true,message:'approved main'},result:'INTERNAL',team_messages:['INTERNAL']},{status:'failed',route:feishu});
  f.put({notice:{message:'BRANCH INTERNAL'},background:'INTERNAL',decision:{send:true,message:'reviewed visible'}},{kind:'review',route:feishu,status:'decided'});
  for(const send of [false,1,'true',null])f.put({decision:{send,message:'BAD'}});
  for(const approved of [0,-1,1.5,9007199254740992])f.put({decision:{send:true,message:'BAD'}},{approved});
  f.put({decision:{send:true,message:'NO_REPLY'}});f.put({type:'notice',message:'BAD'});f.put({type:'prompt',message:10});f.put('{broken');
  const p=await f.client.request(search);assert(!p.error,JSON.stringify(p));
  assert.deepEqual(p.items.map((x:any)=>x.text),['reviewed visible','accepted user','approved main']);
  assert.equal(p.items[0].author,'main');assert.equal(p.items[0].source,'background_review');assert.equal(p.items[0].delivery_status,'decided');
  assert.equal(p.items[2].delivery_status,'failed');assert.equal(p.items[2].approximate,true);assert.equal(p.time_basis,'turn_created');
  assert(!JSON.stringify(p).includes('INTERNAL'));assert.equal(p.incomplete,true);assert.equal(p.coverage.unprocessed.invalid_payload,1);
  // [CC] Compatibility with the concurrent scheduled-main writer: prompt is not sufficient alone.
  f.put({type:'prompt',message:'HOST INTERNAL SCHEDULE',schedule:{task:'INTERNAL'},decision:{send:true,message:'visible schedule failure'}},{kind:'scheduled',route:feishu});
  f.put({type:'prompt',message:'HOST INTERNAL SCHEDULE',schedule:null},{kind:'reply'});
  const scheduled=await f.client.request({...search,pattern:'SCHEDULE|visible schedule'});
  assert.deepEqual(scheduled.items.map((x:any)=>[x.author,x.text,x.trigger]),[['main','visible schedule failure','scheduled']]);
 }finally{await f.close();}
});

test('Unicode, escaped metacharacters, full-body tail and boundary matching precedes clipping',async()=>{
 const f=fixture();try{
  f.prompt('前'.repeat(20000)+'尾部中文 a.b 😀 跨边界');
  for(const pattern of ['尾部中文','a\\.b','😀','中文 a\\.b 😀','\\p{Script=Han}+']){
   f.scope={...f.scope,execution:{...f.scope.execution,id:'unicode-'+pattern}};
   const p=await f.client.request({...search,pattern});assert(!p.error,JSON.stringify(p));assert.equal(p.items.length,1);assert.equal(p.items[0].text_truncated,true);assert(Buffer.byteLength(p.items[0].text)<=2048);
  }
  for(const pattern of ['(?=x)','(?<=x)','(a)\\1','(?i:x)','[']){
   f.scope={...f.scope,execution:{...f.scope.execution,id:'invalid-'+pattern}};
   const p=await f.client.request({...search,pattern});assert.match(p.error,/unsupported_pattern|invalid_pattern/);assert.equal(p.query_aborted,true);
  }
 }finally{await f.close();}
});

test('valid i/m/s/u flags and positive role/source filters preserve the documented taxonomy',async()=>{
 const f=fixture();try{
  f.put({type:'prompt',message:'HELLO user',decision:{send:true,message:'hello MAIN'}});
  f.put({notice:{message:'internal'},decision:{send:true,message:'line one\nLINE TWO'}},{kind:'review'});
  f.put({system_fault_of:'turn-x',decision:{send:true,message:'fault\nnotice'}},{kind:'reply'});
  const cases=[
   [{pattern:'hello',flags:'i',roles:['user'],sources:['user_input']},['HELLO user']],
   [{pattern:'^LINE TWO$',flags:'m',roles:['main'],sources:['background_review']},['line one\nLINE TWO']],
   [{pattern:'fault.notice',flags:'s',roles:['main'],sources:['system_notice']},['fault\nnotice']],
   [{pattern:'\\u{48}ELLO',flags:'u',roles:['user','main'],sources:['user_input','main_reply']},['HELLO user']],
  ] as const;
  for(const [filters,expected] of cases){f.scope={...f.scope,execution:{...f.scope.execution,id:'filter-'+filters.flags}};const page=await f.client.request({...search,...filters});assert.deepEqual(page.items.map((item:any)=>item.text),expected);}
 }finally{await f.close();}
});

test('request close and terminal pages invalidate every cursor in the snapshot',async()=>{
 const f=fixture();try{
  for(let i=0;i<3;i++)f.prompt('cursor '+i);
  const opened=await f.client.request({...search,limit:1});assert(opened.next_cursor);
  assert.deepEqual(await f.client.request({op:'close',cursor:opened.next_cursor}),{closed:true,read_only:true});
  assert.equal((await f.client.request({op:'next',cursor:opened.next_cursor})).error,'invalid_or_expired_cursor');
  f.scope={...f.scope,execution:{...f.scope.execution,id:'terminal-cursor'}};
  const first=await f.client.request({...search,limit:2});assert(first.next_cursor);
  const final=await f.client.request({op:'next',cursor:first.next_cursor});assert.equal(final.next_cursor,null);assert.equal(final.has_more,false);
  assert.equal((await f.client.request({op:'next',cursor:first.next_cursor})).error,'invalid_or_expired_cursor');
 }finally{await f.close();}
});

test('physical row scan cap, no-match partial coverage, oversized raw payload and final escaped JSON budget',async()=>{
 const f=fixture();try{
  f.prompt('MATCH OLD');f.db.exec('BEGIN');for(let i=0;i<1001;i++)f.prompt('unrelated',{route:'feishu:other-user'});f.db.exec('COMMIT');
  const p=await f.client.request({...search,pattern:'MATCH'});assert(!p.error,JSON.stringify(p));assert.equal(p.items.length,0);assert.equal(p.incomplete,true);assert.equal(p.scan.page_rows,1000);assert(p.next_cursor);
  const next=await f.client.request({op:'next',cursor:p.next_cursor});assert.equal(next.items[0].text,'MATCH OLD');
  await f.client.reset();f.prompt('x'.repeat(LIMITS.payload));
  for(let i=0;i<10;i++)f.prompt('\u0000'.repeat(2048));
  let page=await f.client.request({...search,pattern:'.*'});let n=0,oversized=false;while(true){assert(!page.error,JSON.stringify(page));assert(Buffer.byteLength(JSON.stringify(page))<=LIMITS.response);assert(page.items.length<=10);n+=page.items.length;oversized ||= !!page.coverage.unprocessed.payload_too_large;if(!page.next_cursor)break;page=await f.client.request({op:'next',cursor:page.next_cursor});}
  assert(n>=11);assert(oversized);
 }finally{await f.close();}
});

test('unsafe patterns and empty-match admission; authentic pathological backtracking is killed and reaped',async()=>{
 for(const pattern of ['^(a+)+$','^(a|aa)+$']){
  const f=fixture();try{
   f.prompt('a'.repeat(40000)+'!');let ticks=0;const timer=setInterval(()=>ticks++,10);
   const pending=f.client.request({...search,pattern});await wait(()=>[...(f.client as any).searches].some((e:any)=>e.workerPid));
   const entry:any=[...(f.client as any).searches][0],pid=entry.workerPid;
   const result=await pending;clearInterval(timer);
   assert.match(result.error,/item_timeout|page_timeout/);assert.equal(result.query_aborted,true);assert.equal(result.next_cursor,null);assert(ticks>=3);assert.equal(alive(pid),false);
  }finally{await f.close();}
 }
 const f=fixture();try{const p=await f.client.request({op:'search',pattern:'.*'});assert.equal(p.error,'pattern_matches_empty');}finally{await f.close();}
});

test('authority changes, forged/cross-filter cursors and database replacement fail closed',async()=>{
 const f=fixture();try{
  for(let i=0;i<3;i++)f.prompt('synthetic visible');
  const filtered=await f.client.request({...search,channels:['feishu:other-user']});assert.equal(filtered.items.length,0);assert(!filtered.error);
  f.scope={...f.scope,execution:{...f.scope.execution,id:'cursor-scope'}};
  const p=await f.client.request({...search,limit:1});assert(p.next_cursor);
  assert.equal((await f.client.request({op:'next',cursor:p.next_cursor,channels:[web]})).error,'invalid_cursor');
  assert.equal((await f.client.request({op:'next',cursor:'0'.repeat(48)})).error,'invalid_or_expired_cursor');
  f.scope={...f.scope,project:'another-instance'};
  const denied=await f.client.request({op:'next',cursor:p.next_cursor});assert.equal(denied.error,'authorization_changed');assert(!denied.items);
  f.scope={...f.scope,project:'synthetic'};
  const p2=await f.client.request({...search,limit:1});f.scope={...f.scope,execution:{...f.scope.execution,authority_version:2}};
  assert.equal((await f.client.request({op:'next',cursor:p2.next_cursor})).error,'authorization_changed');
  const p3=await f.client.request({...search,limit:1});
  const replacement=new DatabaseSync(f.filename+'.new');replacement.exec('CREATE TABLE main_turns(id TEXT)');replacement.close();
  renameSync(f.filename,f.filename+'.old');renameSync(f.filename+'.new',f.filename);
  const replaced=await f.client.request({op:'next',cursor:p3.next_cursor});assert.equal(replaced.error,'source_changed');assert(!replaced.items);
 }finally{await f.close();}
});

test('post-await authorization is compared to frozen capability, cancellation and closed lifecycle reap workers',async()=>{
 const f=fixture();try{
  let scope=f.scope;
  const c=new VisibleHistoryClient({root:f.root,capture:()=>scope,authorize:async()=>{scope={...scope,execution:{...scope.execution,authority_version:2}};}});
  assert.equal((await c.request(search)).error,'authorization_changed');await c.close();
  f.prompt('a'.repeat(40000)+'!');const abort=new AbortController(),pending=f.client.request({...search,pattern:'^(a+)+$'},abort.signal);
  await wait(()=>[...(f.client as any).searches].some((e:any)=>e.workerStage==='item'));const entry:any=[...(f.client as any).searches][0];abort.abort();
  const result=await pending;assert.equal(result.error,'query_cancelled');assert.equal(alive(entry.workerPid),false);
  await f.client.close();assert.equal((await f.client.request(search)).error,'authorization_changed');
 }finally{await f.close();}
});

test('revocation after actual matching discards text; public routes work while internal routes stay excluded',async()=>{
 const f=fixture();try{
  f.prompt('sensitive synthetic result',{route:feishu});
  let scope=f.scope,calls=0;
  const c=new VisibleHistoryClient({root:f.root,capture:()=>scope,authorize:async()=>{if(++calls===3)scope={...scope,execution:{...scope.execution,authority_version:2}};}});
  const revoked=await c.request(search);assert.equal(revoked.error,'authorization_changed');assert(!JSON.stringify(revoked).includes('sensitive'));assert.equal((c as any).searches.size,0);await c.close();
  f.prompt('group visible',{route:'feishu:group'});f.prompt('custom visible',{route:'custom:owner'});f.prompt('spaced visible',{route:'feishu:owner room'});
  f.prompt('internal hidden',{route:'internal:main'});f.prompt('upstream hidden',{route:'upstream:parent'});
  f.scope={...f.scope,execution:{...f.scope.execution,id:'public-routes'}};
  const visible=await f.client.request({...search,pattern:'visible'});assert.deepEqual(new Set(visible.items.map((x:any)=>x.channel)),new Set(['feishu:group','custom:owner','feishu:owner room']));
  assert(!JSON.stringify(visible).includes('internal hidden'));assert(!JSON.stringify(visible).includes('upstream hidden'));
 }finally{await f.close();}
});

test('cumulative page budget ends honestly, unsupported complexity fails before matching',async()=>{
 const f=fixture();try{
  for(let i=0;i<40;i++)f.prompt('page budget');
  let page=await f.client.request({...search,limit:1}),count=page.items.length;
  while(page.next_cursor){page=await f.client.request({op:'next',cursor:page.next_cursor});assert(!page.error,JSON.stringify(page));count+=page.items.length;}
  assert.equal(count,32);assert.equal(page.incomplete,true);assert.equal(page.reason,'cumulative_budget');assert.equal(page.scan.total.pages,32);
  for(const pattern of ['a{1001}','('.repeat(13)+'a'+')'.repeat(13)])assert.equal((await f.client.request({...search,pattern})).error,'pattern_complexity');
 }finally{await f.close();}
});

test('concurrency, turn start attempts, symlink and absent source are bounded/closed',async()=>{
 const f=fixture();try{
  f.prompt('one');f.prompt('two');
  const a=await f.client.request({...search,limit:1}),b=await f.client.request({...search,limit:1});assert(a.next_cursor&&b.next_cursor);
  assert.equal((await f.client.request(search)).error,'history_busy');await f.client.reset();
  for(let i=0;i<6;i++)await f.client.request({...search,pattern:'['});
  assert.equal((await f.client.request(search)).error,'query_start_budget');
  f.scope={...f.scope,execution:{...f.scope.execution,id:'fresh'}};renameSync(f.filename,f.filename+'.safe');symlinkSync(f.filename+'.safe',f.filename);
  assert.equal((await f.client.request(search)).error,'unsafe_source');rmSync(f.filename);
  assert.equal((await f.client.request(search)).error,'query_failed');
 }finally{await f.close();}
});

test('parent death disconnects independent watchdog and reaps a blocked regex worker',async()=>{
 const f=fixture();let child:any;try{
  f.prompt('a'.repeat(40000)+'!');
  child=fork(new URL('./fixtures/visible-history-parent.mjs',import.meta.url),[f.root],{execPath:process.execPath,execArgv:[],env:{TZ:'UTC',NODE_NO_WARNINGS:'1'},stdio:['ignore','ignore','ignore','ipc']});
  const [pids]:any=await once(child,'message');assert(pids.worker&&pids.watchdog&&pids.thread>0);
  const exited=once(child,'exit');child.kill('SIGKILL');await exited;
  await wait(()=>!alive(pids.worker)&&!alive(pids.watchdog),5000);
 }finally{if(child?.exitCode===null&&child?.signalCode===null)child.kill('SIGKILL');await f.close();}
});

test('absolute 120s lease is not renewed by paging, expires snapshot and reaps worker',{timeout:130000},async()=>{
 const f=fixture();try{
  for(let i=0;i<3;i++)f.prompt('lease');
  const page=await f.client.request({...search,limit:1});assert(page.next_cursor);
  const entry:any=[...(f.client as any).searches][0],pid=entry.workerPid,start=Date.now();
  await delay(300);const next=await f.client.request({op:'next',cursor:page.next_cursor});assert(next.next_cursor);
  await once(entry.child,'exit');assert(Date.now()-start<121000);assert.equal(alive(pid),false);
  const expired=await f.client.request({op:'next',cursor:next.next_cursor});assert(expired.error);assert(!expired.items);
 }finally{await f.close();}
});
