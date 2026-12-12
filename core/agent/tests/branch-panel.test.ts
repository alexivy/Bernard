import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createBranchActivity,displayState,RECENT_TERMINAL_LIMIT,RECENT_TERMINAL_MS,BRANCH_ROW_LIMIT} from '../runtime/branch-activity.ts';
import {recordBranchActivity,onBranchActivityInserted,listBranchActivity,BRANCH_EVENT_RETENTION} from '../runtime/display-events.ts';
import {reviewAudienceBatch,audienceKey} from '../runtime/review-audience.ts';
import {TaskStore} from '../src/store.ts';

const owner={role:'front',project:'bernard',channel:'webchat:bernard'};
const subject='a'.repeat(64);
const scope={project:owner.project,channel:owner.channel,session:'s',subject};
type Fixture={root:string;store:TaskStore;db:TaskStore['db'];now:{value:number};waiting:Set<string>;stopping:Set<string>;read:ReturnType<typeof createBranchActivity>;seq:{n:number}};
function fixture():Fixture{
 const root=mkdtempSync(join(tmpdir(),'bernard-branch-panel-')),store=new TaskStore(join(root,'tasks.sqlite'),root,root),{db}=store;
 db.exec(`CREATE TABLE IF NOT EXISTS main_turns(id TEXT PRIMARY KEY,route TEXT,kind TEXT,payload TEXT,status TEXT,created INTEGER,approved INTEGER DEFAULT 0);
  CREATE TABLE IF NOT EXISTS execution_contexts(id TEXT PRIMARY KEY,ended INTEGER,mode TEXT,run_status TEXT,origin TEXT);
  CREATE TABLE IF NOT EXISTS execution_tasks(context_id TEXT,task_id TEXT,revision INTEGER,PRIMARY KEY(context_id,task_id,revision));`);
 const now={value:Date.parse('2026-06-01T12:00:00Z')},waiting=new Set<string>(),stopping=new Set<string>();
 const read=createBranchActivity(db,(id,rev)=>waiting.has(`${id}:${rev}`),{now:()=>now.value,stopping:(id,rev)=>stopping.has(`${id}:${rev}`)});
 return {root,store,db,now,waiting,stopping,read,seq:{n:0}};
}
function done(f:Fixture){f.store.close();rmSync(f.root,{recursive:true,force:true});}
/** A task created through a real Web user turn: origin row, user context bound to the task, and a subject on the turn payload. */
function task(f:Fixture,title:string,opts:{subject?:string|null;executor?:string;link?:boolean;origin?:any;route?:string}={}){
 const [job]=f.store.dispatch([{op:'start',title,instruction:'PRIVATE instruction body',...(opts.executor?{executor:opts.executor}:{})}]);
 f.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job.id,JSON.stringify(opts.origin??owner));
 if(opts.executor)f.db.prepare('INSERT OR REPLACE INTO task_executors VALUES(?,?)').run(job.id,opts.executor);
 if(opts.link!==false){
  const ctx='ctx-'+(++f.seq.n);
  f.db.prepare("INSERT INTO execution_contexts(id,mode,origin) VALUES(?,'user',?)").run(ctx,JSON.stringify(owner));
  f.db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created) VALUES(?,?,'prompt',?,'delivered',1)").run(ctx,opts.route??owner.channel,JSON.stringify(opts.subject===null?{}:{webSubject:opts.subject??subject}));
  f.db.prepare('INSERT INTO execution_tasks VALUES(?,?,?)').run(ctx,job.id,job.revision);
 }
 return job;
}
const rows=(f:Fixture,s=scope)=>f.read(s,true,[]).rows as any[];
const byTitle=(list:any[],title:string)=>list.find(row=>row.title===title);
const set=(f:Fixture,id:string,status:string,reason:string|null=null,updated=f.now.value)=>f.db.prepare('UPDATE tasks SET status=?,pause_reason=?,updated=? WHERE id=?').run(status,reason,updated,id);

test('display_state maps every scheduler state, including the running + waiting_reply window and native waits',()=>{
 assert.equal(displayState('queued',null,false),'queued');
 assert.equal(displayState('running',null,false),'running');
 assert.equal(displayState('running',null,true),'waiting_confirm');
 assert.equal(displayState('running','waiting_reply',false),'waiting_reply');
 assert.equal(displayState('running','waiting_reply',true),'waiting_reply');
 assert.equal(displayState('paused','waiting_reply',false),'waiting_reply');
 assert.equal(displayState('paused','manual',false),'paused_manual');
 assert.equal(displayState('paused','interrupted',false),'paused_interrupted');
 assert.equal(displayState('paused',null,false),'paused_interrupted');
 for(const status of ['completed','failed','cancelled'])assert.equal(displayState(status,null,false),status);
 assert.equal(displayState('bogus',null,false),undefined);
});

test('rows carry the public state, separate counts, and queued rows never claim a run time',()=>{
 const f=fixture();
 try{
  const q=task(f,'Q'),r=task(f,'R'),c=task(f,'C'),w=task(f,'W'),m=task(f,'M'),i=task(f,'I'),n=task(f,'N');
  set(f,r.id,'running');set(f,c.id,'running');set(f,w.id,'paused','waiting_reply');set(f,m.id,'paused','manual');set(f,i.id,'paused','interrupted');set(f,n.id,'running','waiting_reply');
  f.waiting.add(`${c.id}:${c.revision}`);
  const out=f.read(scope,true,[]);
  const state=(title:string)=>byTitle(out.rows,title).display_state;
  assert.deepEqual(['Q','R','C','W','M','I','N'].map(state),['queued','running','waiting_confirm','waiting_reply','paused_manual','paused_interrupted','waiting_reply']);
  assert.deepEqual(out.counts,{running:1,attention:4,queued:1});
  assert.equal(byTitle(out.rows,'Q').started_at,null);
  assert.equal(out.count,1);
  // The closed panel returns counts only.
  const closed=f.read(scope,false,[]);assert.deepEqual(closed.rows,[]);assert.deepEqual(closed.counts,out.counts);
  assert.equal(typeof out.version,'number');assert.equal(typeof out.epoch,'string');
 }finally{done(f);}
});

test('an executing run that is being stopped is neither running nor finished',()=>{
 const f=fixture();
 try{
  const t=task(f,'Stopping');set(f,t.id,'running');
  assert.equal(rows(f).length,1);
  f.stopping.add(`${t.id}:${t.revision}`);
  assert.equal(rows(f).length,0);assert.equal(f.read(scope,true,[]).counts.running,0);
 }finally{done(f);}
});

test('started_at uses the newest running event, then updated, then null, and never created',()=>{
 const f=fixture();
 try{
  const a=task(f,'A'),b=task(f,'B'),c=task(f,'C'),d=task(f,'D');
  for(const t of [a,b,c,d])set(f,t.id,'running','',Date.parse('2026-06-01T11:00:00Z'));
  for(const t of [a,b,c,d])f.db.prepare("UPDATE tasks SET pause_reason=NULL,created=? WHERE id=?").run(Date.parse('2026-01-01T00:00:00Z'),t.id);
  recordBranchActivity(f.db,{eventId:'e1',taskId:a.id,revision:1,displayText:'Branch 正在执行任务',action:'running',createdAt:'2026-06-01T10:00:00.000Z'});
  recordBranchActivity(f.db,{eventId:'e2',taskId:a.id,revision:1,displayText:'Branch 正在执行任务',action:'running',createdAt:'2026-06-01T10:30:00.000Z'});
  recordBranchActivity(f.db,{eventId:'e3',taskId:a.id,revision:1,displayText:'Branch 提交了新的进展，等待 main 审阅',action:'progress',createdAt:'2026-06-01T10:45:00.000Z'});
  const out=rows(f);
  assert.equal(byTitle(out,'A').started_at,'2026-06-01T10:30:00.000Z');
  assert.equal(byTitle(out,'B').started_at,new Date('2026-06-01T11:00:00Z').toISOString());
  assert.notEqual(byTitle(out,'B').started_at,new Date('2026-01-01T00:00:00Z').toISOString());
  f.db.prepare('UPDATE tasks SET updated=0 WHERE id=?').run(c.id);
  assert.equal(byTitle(rows(f),'C').started_at,null);
 }finally{done(f);}
});

test('recent terminal window: 30 minute boundary, at most 10 rows, and a 50 row ceiling overall',()=>{
 const f=fixture();
 try{
  const edge=task(f,'edge'),old=task(f,'old');
  set(f,edge.id,'completed',null,f.now.value-RECENT_TERMINAL_MS);
  set(f,old.id,'completed',null,f.now.value-RECENT_TERMINAL_MS-1);
  const first=rows(f).map(row=>row.title);
  assert.ok(first.includes('edge'));assert.ok(!first.includes('old'));
  for(let index=0;index<14;index++){const t=task(f,'t'+index);set(f,t.id,index%2?'failed':'completed',null,f.now.value-60_000-index);}
  const terminal=rows(f).filter(row=>['completed','failed','cancelled'].includes(row.display_state));
  assert.equal(terminal.length,RECENT_TERMINAL_LIMIT);
  // Newest first.
  assert.equal(terminal[0].title,'t0');
  for(const row of terminal)assert.ok(row.ended_at);
  for(let index=0;index<60;index++){const t=task(f,'live'+index);set(f,t.id,'queued',null,f.now.value-index);}
  const all=rows(f);
  assert.ok(all.length<=BRANCH_ROW_LIMIT);
  assert.equal(f.read(scope,true,[]).counts.queued,60);
 }finally{done(f);}
});

test('subject isolation fails closed: unique matches show, missing, foreign, conflicting and unlinked do not, terminal rows included',()=>{
 const f=fixture();
 try{
  const own=task(f,'own'),foreign=task(f,'foreign',{subject:'b'.repeat(64)}),nosubject=task(f,'nosubject',{subject:null}),unlinked=task(f,'unlinked',{link:false});
  const split=task(f,'split');
  f.db.prepare("INSERT INTO execution_contexts(id,mode,origin) VALUES('ctx-split2','user',?)").run(JSON.stringify(owner));
  f.db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created) VALUES('ctx-split2',?,'prompt',?,'delivered',1)").run(owner.channel,JSON.stringify({webSubject:'c'.repeat(64)}));
  f.db.prepare('INSERT INTO execution_tasks VALUES(?,?,?)').run('ctx-split2',split.id,split.revision);
  const wrongRoute=task(f,'wrong-route',{route:'feishu:other'});
  const terminalForeign=task(f,'terminal-foreign',{subject:'b'.repeat(64)}),terminalOwn=task(f,'terminal-own');
  set(f,terminalForeign.id,'completed');set(f,terminalOwn.id,'completed');
  const titles=rows(f).map(row=>row.title).sort();
  assert.deepEqual(titles,['own','terminal-own']);
  // No subject on the scope means nothing is shown.
  assert.deepEqual(f.read({...scope,subject:undefined},true,[]).rows,[]);
  assert.deepEqual(f.read({...scope,subject:'b'.repeat(64)},true,[]).rows.map((row:any)=>row.title).sort(),['foreign','terminal-foreign']);
  void own;void foreign;void nosubject;void unlinked;void wrongRoute;
 }finally{done(f);}
});

test('reviewAudienceBatch resolves a Web-turn task and fails closed on every other shape',()=>{
 const f=fixture();
 try{
  const good=task(f,'good'),other=task(f,'other',{subject:null});
  const result=reviewAudienceBatch(f.db,owner.project,owner.channel,[good,other,{id:'missing',revision:1}]);
  assert.equal(result.get(audienceKey(good.id,good.revision)),subject);
  assert.equal(result.get(audienceKey(other.id,other.revision)),undefined);
  assert.equal(result.get(audienceKey('missing',1)),undefined);
  // A revision bump (pause/cancel path) still resolves through the newest linked revision.
  f.store.dispatch([{op:'pause',task_id:good.id}]);
  const bumped=f.store.get(good.id)!;
  assert.equal(bumped.revision,2);
  assert.equal(reviewAudienceBatch(f.db,owner.project,owner.channel,[bumped]).get(audienceKey(good.id,2)),subject);
  // A different channel never matches the stored route.
  assert.equal(reviewAudienceBatch(f.db,owner.project,'feishu:x',[good]).get(audienceKey(good.id,good.revision)),undefined);
 }finally{done(f);}
});

test('domain phase priority, requester revision scoping and collaboration child exclusion',()=>{
 const f=fixture();
 try{
  // Without the table (an instance that never ran TeamRuntime) the projection must still work.
  const early=task(f,'Early');set(f,early.id,'running');assert.equal(byTitle(rows(f),'Early').domain_phase,null);
  f.db.exec(`CREATE TABLE IF NOT EXISTS task_collaborations(task_id TEXT PRIMARY KEY,requester_task_id TEXT NOT NULL,requester_revision INTEGER NOT NULL,requester_message_id TEXT NOT NULL,requester_domain TEXT,path_refs TEXT NOT NULL DEFAULT '[]',delegation_chain TEXT NOT NULL DEFAULT '[]',created INTEGER NOT NULL)`);
  const parent=task(f,'Parent',{executor:'bernard:finance'}),plain=task(f,'Plain',{executor:'codex-cli'}),asker=task(f,'Asker',{executor:'bernard:legal'});
  for(const t of [parent,plain,asker])set(f,t.id,'running');
  assert.equal(byTitle(rows(f),'Parent').domain_phase,null);
  assert.equal(byTitle(rows(f),'Plain').domain_phase,null);
  recordBranchActivity(f.db,{eventId:'p1',taskId:parent.id,revision:1,displayText:'Branch 提交了新的进展，等待 main 审阅',action:'progress'});
  assert.equal(byTitle(rows(f),'Parent').domain_phase,'progress');
  // A peer collaboration child that is still alive outranks progress.
  const child=task(f,'SECRET CHILD TITLE',{executor:'bernard:hr'});
  f.db.prepare(`INSERT INTO task_collaborations(task_id,requester_task_id,requester_revision,requester_message_id,requester_domain,path_refs,delegation_chain,created) VALUES(?,?,?,?,?,?,?,?)`)
   .run(child.id,parent.id,parent.revision,'msg-SECRET','finance',JSON.stringify(['/secret/path']),JSON.stringify([{domain:'finance',work_id:'WORK-SECRET'}]),1);
  const out=rows(f);
  assert.equal(byTitle(out,'Parent').domain_phase,'peer');
  assert.equal(out.some(row=>row.title==='SECRET CHILD TITLE'),false);
  const text=JSON.stringify(f.read(scope,true,[]));
  for(const leaked of ['SECRET CHILD TITLE','msg-SECRET','/secret/path','WORK-SECRET','requester_domain','delegation_chain','path_refs','work_id','PRIVATE instruction body'])assert.equal(text.includes(leaked),false,leaked);
  // A child that is already finished no longer counts.
  set(f,child.id,'completed');
  assert.equal(byTitle(rows(f),'Parent').domain_phase,'progress');
  // A collaboration for another requester revision does not count.
  set(f,child.id,'running');
  f.db.prepare('UPDATE task_collaborations SET requester_revision=7 WHERE task_id=?').run(child.id);
  assert.equal(byTitle(rows(f),'Parent').domain_phase,'progress');
  // Waiting for the user outranks everything.
  set(f,parent.id,'paused','waiting_reply');
  assert.equal(byTitle(rows(f),'Parent').domain_phase,'ask');
  // Queued or finished domain rows expose no phase.
  set(f,asker.id,'queued');assert.equal(byTitle(rows(f),'Asker').domain_phase,null);
 }finally{done(f);}
});

test('detail is served only for a signed, visible row and returns oldest-first events capped at 20',()=>{
 const f=fixture();
 try{
  const t=task(f,'Detail');set(f,t.id,'running');
  for(let index=0;index<30;index++)recordBranchActivity(f.db,{eventId:'d'+index,taskId:t.id,revision:1,displayText:'step '+index,action:'progress',createdAt:new Date(Date.UTC(2026,5,1,11,0,index)).toISOString()});
  const key=byTitle(rows(f),'Detail').key;
  const detail=f.read(scope,true,[],{detail:key,limit:99}) as any;
  assert.equal(detail.key,key);assert.equal(detail.events.length,20);
  assert.deepEqual(detail.events.map((event:any)=>event.order),[...detail.events.map((event:any)=>event.order)].sort((a,b)=>a-b));
  assert.equal(detail.events.at(-1).display_text,'step 29');
  assert.deepEqual(Object.keys(detail.events[0]).sort(),['action','created_at','display_text','event_id','order']);
  assert.equal(f.read(scope,true,[],{detail:key,limit:3}).events.length,3);
  const failures=[
   ()=>f.read(scope,true,[],{detail:key.slice(0,-1)+(key.endsWith('A')?'B':'A')}),
   ()=>f.read({...scope,session:'other'},true,[],{detail:key}),
   ()=>f.read({...scope,subject:'b'.repeat(64)},true,[],{detail:key}),
   ()=>f.read(scope,true,[],{detail:'00000000-0000-4000-8000-000000000000.1.AAAAAAAAAAAAAAAAAAAAAA'}),
   ()=>f.read(scope,true,[],{detail:'not a key'}),
  ];
  const messages=new Set<string>();
  for(const attempt of failures){try{attempt();assert.fail('expected failure');}catch(error){messages.add((error as Error).message);}}
  assert.equal(messages.size,1);
 }finally{done(f);}
});

test('version is monotonic within an epoch and only advances when the projection changes',()=>{
 const f=fixture();
 try{
  const t=task(f,'V');set(f,t.id,'running');
  const first=f.read(scope,true,[]),second=f.read(scope,true,[]);
  assert.equal(second.epoch,first.epoch);assert.equal(second.version,first.version);
  set(f,t.id,'paused','manual');
  assert.ok(f.read(scope,true,[]).version>first.version);
 }finally{done(f);}
});

test('legacy watch parameters stay accepted for one release and invalid ones are still rejected',()=>{
 const f=fixture();
 try{
  const legacy='00000000-0000-4000-8000-000000000001.1.AAAAAAAAAAAAAAAAAAAAAA';
  assert.doesNotThrow(()=>f.read(scope,true,[legacy]));
  assert.throws(()=>f.read(scope,false,[legacy]),/invalid_query/);
  assert.throws(()=>f.read(scope,true,['nope']),/invalid_query/);
  assert.throws(()=>f.read(scope,'yes' as any,[]),/invalid_query/);
 }finally{done(f);}
});

test('branch_display_events keeps the newest 50 per revision, exempts only the newest running row, and never prunes on replay',()=>{
 const f=fixture();
 try{
  const id='11111111-1111-4111-8111-111111111111';
  const add=(key:string,action:any,text='x')=>recordBranchActivity(f.db,{eventId:key,taskId:id,revision:1,displayText:text,action,createdAt:'2026-06-01T10:00:00.000Z'});
  add('run-old','running');add('run-new','running');
  for(let index=0;index<80;index++)add('p'+index,'progress','p'+index);
  const kept=f.db.prepare('SELECT event_id,action FROM branch_display_events WHERE task_id=? AND revision=1 ORDER BY order_id').all(id) as any[];
  assert.equal(kept.filter(row=>row.action==='running').length,1);
  assert.equal(kept.find(row=>row.action==='running').event_id,'run-new');
  assert.ok(kept.length<=BRANCH_EVENT_RETENTION+1);
  assert.ok(kept.some(row=>row.event_id==='p79'));assert.ok(!kept.some(row=>row.event_id==='p0'));
  // Other revisions and tasks are untouched.
  recordBranchActivity(f.db,{eventId:'other-rev',taskId:id,revision:2,displayText:'r2',action:'running'});
  assert.equal((f.db.prepare('SELECT count(*) n FROM branch_display_events WHERE revision=2').get() as any).n,1);
  // Replay of a still-present event is an idempotent hit that neither inserts nor prunes.
  const before=(f.db.prepare('SELECT count(*) n FROM branch_display_events').get() as any).n;
  add('p79','progress','p79');
  assert.equal((f.db.prepare('SELECT count(*) n FROM branch_display_events').get() as any).n,before);
  assert.equal(listBranchActivity(f.db,id,1,500).length,20);
  // Order ids keep increasing across pruning.
  const last=add('after','progress','after');
  assert.ok(last.order>80);
 }finally{done(f);}
});

test('the newest running row survives pruning even when it is older than the retention cutoff',()=>{
 const f=fixture();
 try{
  const id='22222222-2222-4222-8222-222222222222';
  const add=(key:string,action:any)=>recordBranchActivity(f.db,{eventId:key,taskId:id,revision:1,displayText:key,action,createdAt:'2026-06-01T10:00:00.000Z'});
  add('only-run','running');
  for(let index=0;index<70;index++)add('q'+index,'progress');
  const rowsLeft=f.db.prepare('SELECT event_id FROM branch_display_events WHERE task_id=? ORDER BY order_id').all(id).map((row:any)=>row.event_id);
  assert.equal(rowsLeft[0],'only-run');
  assert.ok(rowsLeft.length<=BRANCH_EVENT_RETENTION+1);
 }finally{done(f);}
});

test('replaying the same lifecycle, report, notice and cancel event ids never creates a new row or signal',()=>{
 const f=fixture();
 try{
  const id='33333333-3333-4333-8333-333333333333';let signals=0;
  onBranchActivityInserted(f.db,()=>{signals++;});
  const ids=[['branch:lifecycle:'+id+':1:run:running','running'],['branch:report:k1','progress'],['branch:notice:n1','completed'],['branch:lifecycle:'+id+':1:cancelled','cancelled']] as const;
  for(const [eventId,action] of ids)recordBranchActivity(f.db,{eventId,taskId:id,revision:1,displayText:'t '+action,action,createdAt:'2026-06-01T10:00:00.000Z'});
  assert.equal(signals,4);
  for(let round=0;round<3;round++)for(const [eventId,action] of ids)recordBranchActivity(f.db,{eventId,taskId:id,revision:1,displayText:'t '+action,action,createdAt:'2026-06-01T10:00:00.000Z'});
  assert.equal(signals,4);
  assert.equal((f.db.prepare('SELECT count(*) n FROM branch_display_events').get() as any).n,4);
  assert.throws(()=>recordBranchActivity(f.db,{eventId:ids[1][0],taskId:id,revision:1,displayText:'changed',action:'progress',createdAt:'2026-06-01T10:00:00.000Z'}),/conflict/);
  assert.equal(signals,4);
 }finally{done(f);}
});

test('the insert listener is per database, tolerates a throwing consumer, and can be removed',()=>{
 const a=fixture(),b=fixture();
 try{
  let seen=0;
  onBranchActivityInserted(a.db,()=>{seen++;throw Error('listener failure');});
  recordBranchActivity(a.db,{eventId:'x',taskId:'t1',revision:1,displayText:'x',action:'running'});
  recordBranchActivity(b.db,{eventId:'x',taskId:'t1',revision:1,displayText:'x',action:'running'});
  assert.equal(seen,1);
  onBranchActivityInserted(a.db,undefined);
  recordBranchActivity(a.db,{eventId:'y',taskId:'t1',revision:1,displayText:'y',action:'running'});
  assert.equal(seen,1);
 }finally{done(a);done(b);}
});

test('responses never expose raw task instructions, results or internal routing fields',()=>{
 const f=fixture();
 try{
  const t=task(f,'Safe');set(f,t.id,'completed');
  f.db.prepare('UPDATE tasks SET result=?,result_path=?,error=?,session_file=? WHERE id=?').run('RESULT-BODY','/private/result.md','ERR-TEXT','/private/session',t.id);
  const text=JSON.stringify(f.read(scope,true,[]));
  for(const leaked of ['PRIVATE instruction body','RESULT-BODY','/private/result.md','ERR-TEXT','/private/session','session_file','result_path','waiting_message_id','cwd'])assert.equal(text.includes(leaked),false,leaked);
 }finally{done(f);}
});

/** Link a further revision of an existing task to a fresh user context owned by `owner`, as a real follow-up turn does. */
function continueAs(f:Fixture,id:string,revision:number,owner_subject:string){
 const ctx='ctx-cont-'+(++f.seq.n);
 f.db.prepare("INSERT INTO execution_contexts(id,mode,origin) VALUES(?,'user',?)").run(ctx,JSON.stringify(owner));
 f.db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created) VALUES(?,?,'prompt',?,'delivered',2)").run(ctx,owner.channel,JSON.stringify({webSubject:owner_subject}));
 f.db.prepare('INSERT INTO execution_tasks VALUES(?,?,?)').run(ctx,id,revision);
}
const B='b'.repeat(64);

test('a follow-up by another subject moves the task to that subject: A no longer sees it, B does',()=>{
 const f=fixture();
 try{
  const created=task(f,'handed over');                      // rev1 linked to A (subject)
  assert.deepEqual(rows(f).map(row=>row.title),['handed over']);
  f.store.dispatch([{op:'update',task_id:created.id,instruction:'follow-up by B'}]);
  const bumped=f.store.get(created.id)!;assert.equal(bumped.revision,2);
  continueAs(f,created.id,2,B);                              // rev2 linked to B
  assert.deepEqual(rows(f).map(row=>row.title),[],'current subject A must not see a revision evidenced by B');
  assert.deepEqual(rows(f,{...scope,subject:B}).map(row=>row.title),['handed over']);
  // Terminal rows follow the same rule.
  set(f,created.id,'completed');
  assert.deepEqual(rows(f).map(row=>row.title),[]);
  assert.deepEqual(rows(f,{...scope,subject:B}).map(row=>row.title),['handed over']);
  // The audience helper agrees, for the exact revision it was asked about.
  assert.equal(reviewAudienceBatch(f.db,owner.project,owner.channel,[{id:created.id,revision:2}]).get(audienceKey(created.id,2)),B);
 }finally{done(f);}
});

test('a revision bump with no new linked context keeps the newest linked revision as evidence, and a foreign subject still sees nothing',()=>{
 const f=fixture();
 try{
  const created=task(f,'paused then cancelled');
  f.store.dispatch([{op:'pause',task_id:created.id}]);          // rev2 via the pause path: nothing is linked
  assert.equal(f.store.get(created.id)!.revision,2);
  assert.equal(f.db.prepare('SELECT count(*) n FROM execution_tasks WHERE task_id=? AND revision=2').get(created.id)!.n,0);
  const shown=rows(f).find(row=>row.title==='paused then cancelled');
  assert.ok(shown);assert.equal(shown.display_state,'paused_manual');
  assert.deepEqual(rows(f,{...scope,subject:B}).map(row=>row.title),[],'a different subject must not inherit the task');
  f.store.dispatch([{op:'cancel',task_id:created.id}]);          // rev3 via the cancel path: still nothing linked
  assert.equal(f.store.get(created.id)!.revision,3);
  const cancelled=rows(f).find(row=>row.title==='paused then cancelled');
  assert.ok(cancelled);assert.equal(cancelled.display_state,'cancelled');
  assert.deepEqual(rows(f,{...scope,subject:B}).map(row=>row.title),[]);
  // A later follow-up by B re-evidences the newest revision for B and takes it away from A.
  f.store.dispatch([{op:'resume',task_id:created.id,instruction:'B resumes'}]);
  continueAs(f,created.id,4,B);
  assert.deepEqual(rows(f).map(row=>row.title),[]);
  assert.deepEqual(rows(f,{...scope,subject:B}).map(row=>row.title),['paused then cancelled']);
 }finally{done(f);}
});
