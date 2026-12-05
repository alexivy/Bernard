import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,mkdirSync,readFileSync,readdirSync,renameSync,symlinkSync,linkSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createCatalog,CATALOG_LIMITS} from '../lib/catalog.mjs';

function fixture(){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'bernard-webchat-catalog-'))),directory=join(root,'.bernard/agent');
  mkdirSync(directory,{recursive:true});
  const filename=join(directory,'tasks.sqlite'),db=new DatabaseSync(filename);
  db.exec(`PRAGMA journal_mode=WAL; CREATE TABLE main_turns(id TEXT PRIMARY KEY,route TEXT NOT NULL,kind TEXT NOT NULL,payload TEXT NOT NULL,status TEXT NOT NULL,result TEXT,error TEXT,due INTEGER DEFAULT 0,created INTEGER NOT NULL,attempts INTEGER DEFAULT 0,approved INTEGER DEFAULT 0);`);
  function add(id,{route='bridge:web:bernard',kind='user',payload={type:'prompt',message:'input '+id},status='pending',result='PRIVATE_RAW_RESULT',created=1000,approved=0}={}){
    db.prepare('INSERT INTO main_turns(id,route,kind,payload,status,result,created,approved) VALUES(?,?,?,?,?,?,?,?)')
      .run(id,route,kind,typeof payload==='string'?payload:JSON.stringify(payload),status,result,created,approved);
  }
  function approve(id,approved,text,status='delivered'){
    db.prepare("UPDATE main_turns SET approved=?,status=?,payload=json_set(payload,'$.decision',json(?)) WHERE id=?")
      .run(approved,status,JSON.stringify({send:true,message:text,attachment_ids:[]}),id);
  }
  return {root,directory,filename,db,add,approve};
}
function historical(catalog,limit=5){
  const first=catalog.listMessages({limit}),messages=[...first.messages];let before=first.before;
  while(before){const page=catalog.listMessages({before,limit});messages.unshift(...page.messages);before=page.before;}
  return {messages,after:first.after};
}
function updates(catalog,after,limit=5){
  const messages=[];let page;
  do{page=catalog.listMessages({after,limit});messages.push(...page.messages);after=page.after;}while(page.hasMore);
  return {messages,after};
}

test('independent Webchat output and existing Web history are readable without including IM or internal routes',()=>{
  const f=fixture();let catalog;
  try{
    f.add('webchat',{route:'webchat:bernard',payload:{type:'prompt',message:'new independent input'}});
    f.approve('webchat',1,'new independent output');
    f.add('previous-web',{payload:{type:'prompt',message:'existing Web history'}});
    f.add('im',{route:'feishu:owner'});f.add('internal',{route:'internal:main'});
    catalog=createCatalog(f.root);
    assert.deepEqual(catalog.listMessages().messages.map(message=>message.id),['webchat','assistant:webchat','previous-web']);
  }finally{catalog?.close();f.db.close();}
});

test('every subject-bound Webchat row is hidden after its attachment subject rotates',()=>{
 const f=fixture();let catalog;
 try{
  const current='a'.repeat(64),retired='b'.repeat(64);
  f.add('current',{route:'webchat:bernard',payload:{type:'prompt',message:'current text',webSubject:current}});
  f.add('retired-user',{route:'webchat:bernard',payload:{type:'prompt',message:'retired text',webSubject:retired}});f.approve('retired-user',1,'retired reply');
  f.add('retired-legacy',{route:'webchat:bernard',kind:'user',payload:{type:'prompt',message:'legacy protected text',webSubject:retired,webMainProtected:true}});
  f.add('unscoped',{route:'bridge:web:bernard',payload:{type:'prompt',message:'ordinary web history'}});
  catalog=createCatalog(f.root,{attachmentSubject:current});
  const serialized=JSON.stringify(catalog.listMessages().messages);
  assert.match(serialized,/current text|ordinary web history/);
  assert.doesNotMatch(serialized,/retired text|retired reply|legacy protected text/);
 }finally{catalog?.close();f.db.close();}
});

test('catalog exposes saved exact document context but omits unsettled draft snapshots',()=>{
 const f=fixture();let catalog;
 try{
  const documentId='123e4567-e89b-42d3-a456-426614174000';
  f.add('saved',{route:'webchat:bernard',payload:{type:'prompt',message:'saved',readingContext:{kind:'document',documentId,revision:4,title:'Saved',viewMode:'reading'}}});
  f.add('draft',{route:'webchat:bernard',payload:{type:'prompt',message:'draft',readingContext:{kind:'documentDraftSnapshot',documentId,baseRevision:4,snapshotId:'223e4567-e89b-42d3-a456-426614174000',bodyDigest:'a'.repeat(64),title:'Draft',viewMode:'editing'}}});
  catalog=createCatalog(f.root);
  const messages=catalog.listMessages().messages;
  assert.deepEqual(messages.find(message=>message.id==='saved').readingContext,{kind:'document',documentId,revision:4,title:'Saved',viewMode:'reading'});
  assert.equal(messages.find(message=>message.id==='draft').readingContext,undefined);
 }finally{catalog?.close();f.db.close();}
});

test('steered input remains visible while pending and exposes completion or uncertainty without a second assistant',()=>{
 const f=fixture();let catalog;
 try{
  f.add('steering',{route:'webchat:bernard',status:'steering'});
  f.add('consumed',{route:'webchat:bernard',status:'completed'});
  f.add('uncertain',{route:'webchat:bernard',status:'steer_blocked'});
  catalog=createCatalog(f.root);
  assert.deepEqual(catalog.listMessages().messages.map(message=>[message.id,message.status]),[['steering','accepted'],['consumed','completed'],['uncertain','failed']]);
 }finally{catalog?.close();f.db.close();}
});

test('only bound user text and explicitly approved final text are exposed through a read-only WAL connection',()=>{
  const f=fixture();let catalog;
  try{
    const secret='SYNTHETIC_PRIVATE_INTERNAL_BODY';
    f.add('request',{payload:{type:'prompt',message:'visible user',images:[{data:secret}],notice:{message:secret},actions:{team_messages:[{message:secret}]}},status:'running'});
    f.add('approved-failed',{route:'bridge:web-admin:bernard',kind:'review',payload:{notice:{message:secret},decision:{send:true,message:'visible main',team_messages:[{message:secret}],attachment_ids:[secret]},delivered:[]},approved:1,status:'failed'});
    f.add('internal',{route:'internal:main',payload:{type:'prompt',message:secret,decision:{send:true,message:secret}},approved:10});
    f.add('im',{route:'feishu:owner',payload:{type:'prompt',message:secret,decision:{send:true,message:secret}},approved:11});
    f.add('unapproved',{payload:{notice:{message:secret},decision:{send:true,message:secret}},approved:0});
    f.add('silent',{payload:{decision:{send:false,message:secret}},approved:2});
    f.add('numeric-send',{payload:{decision:{send:1,message:secret}},approved:3});
    f.add('wrong-user-type',{payload:{type:'review',message:secret}});
    f.add('bad-json',{payload:'{bad-json'});
    const schema=f.db.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all(),before=readFileSync(f.filename);
    catalog=createCatalog(f.root);
    const page=catalog.listMessages();
    assert.deepEqual(page.messages.map(message=>[message.id,message.role,message.text,message.status]),[
      ['request','user','visible user','accepted'],['assistant:approved-failed','assistant','visible main','failed'],
    ]);
    assert.equal(page.messages[0].requestId,'request');assert.equal(page.messages[0].createdAt,'1970-01-01T00:00:01.000Z');
    assert.deepEqual(catalog.getUserMessage('request'),page.messages[0]);
    for(const id of ['im','internal','wrong-user-type','approved-failed','not-present'])assert.equal(catalog.getUserMessage(id),null);
    assert(!JSON.stringify(page).includes(secret));assert(!JSON.stringify(page).includes('PRIVATE_RAW_RESULT'));
    assert.deepEqual(f.db.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all(),schema);
    assert.deepEqual(readFileSync(f.filename),before);
    f.approve('request',12,'main from active WAL');
    assert.equal(catalog.listMessages({after:page.after}).messages[0].text,'main from active WAL');
  }finally{catalog?.close();f.db.close();}
});

test('independent user and approval watermarks recover late approval on an old row without replaying new users',()=>{
  const f=fixture();let catalog;
  try{
    f.add('old',{created:1000});f.add('new',{created:2000});f.approve('new',1,'new approved first');
    catalog=createCatalog(f.root);
    const first=catalog.listMessages({limit:1});
    assert.deepEqual(first.messages.map(message=>message.id),['assistant:new']);assert(first.before);
    f.add('newest',{created:3000});f.approve('old',2,'old approved later');
    const live=updates(catalog,first.after,1);
    assert.deepEqual(live.messages.map(message=>message.id),['assistant:old','newest']);
    assert.equal(new Set(live.messages.map(message=>message.id)).size,2);
    assert.deepEqual(catalog.listMessages({after:live.after}).messages,[]);
    // History retains the original upper bounds and excludes both live additions.
    const prior=[];let before=first.before;
    while(before){const page=catalog.listMessages({before,limit:1});prior.unshift(...page.messages);before=page.before;}
    assert.deepEqual(prior.map(message=>message.id),['old','new']);
  }finally{catalog?.close();f.db.close();}
});

test('历史审阅的异常静默标记不会重放；合法 writer 可讨论它，且不会丢失后续分页',()=>{
 const f=fixture();let catalog;
 try{
  f.add('bad',{kind:'review',payload:{}});f.approve('bad',1,'  NO_REPLY\n\nPRIVATE_REVIEW');
  f.add('question',{payload:{type:'prompt',message:'NO_REPLY 是什么意思？'}});
  f.add('writer',{kind:'review',payload:{publicReplyVersion:1}});f.approve('writer',2,'NO_REPLY\n是旧文本标记的示例。');
  catalog=createCatalog(f.root);const page=historical(catalog,1);
  assert.deepEqual(page.messages.map(m=>m.id),['question','assistant:writer']);assert.doesNotMatch(JSON.stringify(page.messages),/PRIVATE_REVIEW/);
  f.add('bad-late',{kind:'scheduled',payload:{}});f.approve('bad-late',3,'NO_REPLY\nPRIVATE_LATE');
  f.add('normal',{kind:'review',payload:{}});f.approve('normal',4,'正常回复');
  assert.deepEqual(updates(catalog,page.after,1).messages.map(m=>m.id),['assistant:normal']);
 }finally{catalog?.close();f.db.close();}
});

test('recent status projection recovers a failed accepted input even when the text cursor has no new messages',()=>{
  const f=fixture();let catalog;
  try{
    f.add('accepted-web',{payload:{type:'prompt',message:'SYNTHETIC_PRIVATE_USER_TEXT'}});
    f.add('internal',{route:'internal:main'});f.add('im',{route:'feishu:owner'});
    f.add('notice',{kind:'review',payload:{notice:{message:'SYNTHETIC_PRIVATE_NOTICE'}}});
    catalog=createCatalog(f.root);const first=catalog.listMessages();
    assert.deepEqual(catalog.listRecentStatuses(),[{id:'accepted-web',status:'accepted'}]);
    f.db.prepare("UPDATE main_turns SET status='failed' WHERE id='accepted-web'").run();
    const after=catalog.listMessages({after:first.after});
    assert.deepEqual(after.messages,[]);
    assert.deepEqual(catalog.listRecentStatuses(),[{id:'accepted-web',status:'failed'}]);
    const response=JSON.stringify(catalog.listRecentStatuses());
    assert(!response.includes('PRIVATE'));assert(!response.includes('text'));assert(!response.includes('internal'));assert(!response.includes('im'));
    f.add('completed-admin',{route:'bridge:web-admin:bernard',status:'delivered'});
    assert.deepEqual(catalog.listRecentStatuses(),[{id:'completed-admin',status:'completed'},{id:'accepted-web',status:'failed'}]);
    assert.deepEqual(catalog.listRecentStatuses(1),[{id:'completed-admin',status:'completed'}]);
    // Reading status metadata neither mutates nor advances the live text cursor.
    const next=catalog.listMessages({after:first.after});assert.deepEqual(next.messages.map(message=>message.id),['completed-admin']);
    assert.equal(next.messages[0].status,'completed');
  }finally{catalog?.close();f.db.close();}
});

test('recent status queries are bounded to the latest 300 user rows and return no message bodies',()=>{
  const f=fixture();let catalog;
  try{
    for(let index=0;index<310;index++)f.add('status-'+index,{payload:{type:'prompt',message:'PRIVATE_STATUS_BODY_'+index}});
    catalog=createCatalog(f.root);const rows=catalog.listRecentStatuses();
    assert.equal(rows.length,300);assert.equal(rows[0].id,'status-309');assert.equal(rows.at(-1).id,'status-10');
    assert(rows.every(row=>Object.keys(row).sort().join(',')==='id,status'));
    assert(!JSON.stringify(rows).includes('PRIVATE_STATUS_BODY'));
    for(const limit of [0,301,1.5,'1',null])assert.throws(()=>catalog.listRecentStatuses(limit),{code:'WEBCHAT_INVALID_QUERY'});
  }finally{catalog?.close();f.db.close();}
});

test('live pages preserve both stream prefixes with timestamp disorder, approval ties and concurrent additions',()=>{
  const f=fixture();let catalog;
  try{
    catalog=createCatalog(f.root);let after=catalog.listMessages().after;
    f.add('u1',{created:8000});f.add('u2',{created:1000});f.add('u3',{created:5000});
    f.approve('u1',1,'a1');f.approve('u2',1,'a2');
    const page=catalog.listMessages({after,limit:1});assert(page.hasMore);after=page.after;
    f.add('u4',{created:2000});f.approve('u3',2,'a3');
    const rest=updates(catalog,after,1),all=[...page.messages,...rest.messages];
    assert.equal(all.length,7);assert.equal(new Set(all.map(message=>message.id)).size,7);
    assert.deepEqual(all.filter(message=>message.role==='user').map(message=>message.id),['u1','u2','u3','u4']);
    assert.deepEqual(all.filter(message=>message.role==='assistant').map(message=>message.id),['assistant:u1','assistant:u2','assistant:u3']);
  }finally{catalog?.close();f.db.close();}
});

test('history keysets remain stable across equal timestamps and initial pages start with the latest messages',()=>{
  const f=fixture();let catalog;
  try{
    for(let index=0;index<42;index++){f.add('request-'+index);f.approve('request-'+index,index+1,'reply '+index);}
    catalog=createCatalog(f.root);
    const latest=catalog.listMessages({limit:3});
    assert.deepEqual(latest.messages.map(message=>message.id),['assistant:request-40','request-41','assistant:request-41']);
    const all=historical(catalog,7).messages;
    assert.equal(all.length,84);assert.equal(new Set(all.map(message=>message.id)).size,84);
    assert.deepEqual(all.slice(0,4).map(message=>message.id),['request-0','assistant:request-0','request-1','assistant:request-1']);
  }finally{catalog?.close();f.db.close();}
});

test('nonempty live pages provide the preceding stream prefixes without using creation-time edges',()=>{
  const f=fixture();let catalog;
  try{
    f.add('history-old',{created:1000});f.approve('history-old',1,'old final');
    f.add('waiting-old',{created:2000});
    catalog=createCatalog(f.root);const initial=catalog.listMessages({limit:1});
    f.add('new-live',{created:5000});f.approve('new-live',2,'new final');
    // Approval stream order differs from creation order; the last item is older.
    f.approve('waiting-old',3,'late old final');
    const live=catalog.listMessages({after:initial.after});
    assert.deepEqual(live.messages.map(message=>message.id),['new-live','assistant:new-live','assistant:waiting-old']);
    assert(live.before);
    const encoded=JSON.parse(Buffer.from(live.before,'base64url').toString('utf8'));
    assert.equal(encoded.u,2);assert.deepEqual(encoded.a,[1,1]);assert.equal('edge' in encoded,false);
    // A historical page may overlap an earlier initial page, so IDs are stable for deduplication.
    const recovered=[];let before=live.before;
    while(before){const page=catalog.listMessages({before,limit:1});recovered.unshift(...page.messages);before=page.before;}
    assert.deepEqual(recovered.map(message=>message.id),['history-old','assistant:history-old','waiting-old']);
    assert.equal(recovered.at(-1).id,initial.messages[0].id);
    assert.equal(new Set([...recovered,...live.messages].map(message=>message.id)).size,6);
    const empty=catalog.listMessages({after:live.after});assert.deepEqual(empty.messages,[]);assert.equal(empty.before,null);
  }finally{catalog?.close();f.db.close();}
});

test('after evicting newer users, a late old assistant page can reload every intervening historical message',()=>{
  const f=fixture();let catalog;
  try{
    f.add('old-pending',{created:1000});
    catalog=createCatalog(f.root);const initial=catalog.listMessages();
    let approval=0;
    for(let index=1;index<=360;index++){
      f.add('middle-'+index,{created:1000+index});
      if(index%5===0)f.approve('middle-'+index,++approval,'middle final '+index);
    }
    const middle=updates(catalog,initial.after,50);
    assert.equal(middle.messages.length,432);
    f.approve('old-pending',++approval,'old request approved after all newer users');
    const late=catalog.listMessages({after:middle.after});
    assert.deepEqual(late.messages.map(message=>message.id),['assistant:old-pending']);
    assert.equal(late.messages[0].createdAt,'1970-01-01T00:00:01.000Z');assert(late.before);
    // Simulate retaining only the latest live page after dropping the earlier 300+ items.
    const restored=[];let before=late.before;
    while(before){const page=catalog.listMessages({before,limit:50});restored.unshift(...page.messages);before=page.before;}
    const expected=new Set([...initial.messages,...middle.messages].map(message=>message.id));
    assert.equal(restored.length,433);assert.deepEqual(new Set(restored.map(message=>message.id)),expected);
    assert(restored.some(message=>message.id==='middle-180'));
    assert(restored.some(message=>message.id==='assistant:middle-180'));
    assert(!restored.some(message=>message.id==='assistant:old-pending'));
  }finally{catalog?.close();f.db.close();}
});

test('reverse history consumes both stream prefixes across disordered timestamps and approval ties',()=>{
  const f=fixture();let catalog;
  try{
    f.add('u1',{created:8000});f.add('u2',{created:1000});f.add('u3',{created:5000});
    f.approve('u1',1,'a1');f.approve('u2',1,'a2');f.approve('u3',2,'a3');
    catalog=createCatalog(f.root);
    const all=historical(catalog,1).messages;
    assert.equal(all.length,6);assert.equal(new Set(all.map(message=>message.id)).size,6);
    assert.deepEqual(all.filter(message=>message.role==='user').map(message=>message.id),['u1','u2','u3']);
    assert.deepEqual(all.filter(message=>message.role==='assistant').map(message=>message.id),['assistant:u1','assistant:u2','assistant:u3']);
  }finally{catalog?.close();f.db.close();}
});

test('a live page historical snapshot remains stable when a still older turn is approved later',()=>{
  const f=fixture();let catalog;
  try{
    f.add('oldest-pending',{created:500});f.add('old-visible',{created:1000});f.approve('old-visible',1,'visible before live');
    catalog=createCatalog(f.root);const initial=catalog.listMessages();
    f.add('live',{created:2000});f.approve('live',2,'live final');
    const live=catalog.listMessages({after:initial.after,limit:1});assert(live.before);assert(live.hasMore);
    f.approve('oldest-pending',3,'approved after snapshot');
    const historical=[];let before=live.before;
    while(before){const page=catalog.listMessages({before,limit:1});historical.unshift(...page.messages);before=page.before;}
    assert.deepEqual(historical.map(message=>message.id),['oldest-pending','old-visible','assistant:old-visible']);
    const later=updates(catalog,live.after,1);
    assert.deepEqual(later.messages.map(message=>message.id),['assistant:live','assistant:oldest-pending']);
  }finally{catalog?.close();f.db.close();}
});

test('page byte budgets and individual text truncation remain bounded without losing pagination progress',()=>{
  const f=fixture();let catalog;
  try{
    const huge='界😀'.repeat(180000);
    for(let index=0;index<5;index++)f.add('large-'+index,{payload:{type:'prompt',message:huge}});
    catalog=createCatalog(f.root);
    const first=catalog.listMessages({limit:50});
    assert(Buffer.byteLength(JSON.stringify(first))<=CATALOG_LIMITS.pageBytes);
    assert(first.messages.length>0&&first.messages.length<5);assert(first.messages.every(message=>message.truncated));
    let before=first.before;const ids=first.messages.map(message=>message.id);
    while(before){const page=catalog.listMessages({before,limit:50});assert(Buffer.byteLength(JSON.stringify(page))<=CATALOG_LIMITS.pageBytes);ids.push(...page.messages.map(message=>message.id));before=page.before;}
    assert.equal(ids.length,5);assert.equal(new Set(ids).size,5);
    for(let index=5;index<8;index++)f.add('large-'+index,{payload:{type:'prompt',message:huge}});
    const live=updates(catalog,first.after,50);assert.deepEqual(live.messages.map(message=>message.id),['large-5','large-6','large-7']);
  }finally{catalog?.close();f.db.close();}
});

test('text clipping preserves complete emoji when an odd UTF-16 prefix splits a surrogate pair',()=>{
  const f=fixture();let catalog;
  try{
    const original='a'+'😀'.repeat(CATALOG_LIMITS.textChars/2+10);
    f.add('odd-prefix',{payload:{type:'prompt',message:original}});
    catalog=createCatalog(f.root);const message=catalog.listMessages().messages[0];
    assert.equal(message.truncated,true);assert.equal(message.text.length,CATALOG_LIMITS.textChars-1);
    assert.equal(message.text,original.slice(0,CATALOG_LIMITS.textChars-1));
    assert(message.text.startsWith('a'));assert(message.text.endsWith('😀'));
    assert.equal(Buffer.from(message.text,'utf8').toString('utf8'),message.text);
    assert([...message.text].every(character=>character==='a'||character==='😀'));
    assert.deepEqual(catalog.getUserMessage('odd-prefix'),message);
  }finally{catalog?.close();f.db.close();}
});

test('invalid queries and cursors fail closed and cursors bind their source and explicit routes',()=>{
  const f=fixture(),other=fixture();let catalog,second,filtered;
  try{
    f.add('one');f.add('two');catalog=createCatalog(f.root);second=createCatalog(other.root);
    filtered=createCatalog(f.root,{allowedRoutes:['webchat:owner']});
    const first=catalog.listMessages({limit:1});
    for(const input of [{limit:0},{limit:51},{limit:1.5},{after:first.after,before:first.before},{unexpected:true},null,[]])assert.throws(()=>catalog.listMessages(input),{code:'WEBCHAT_INVALID_QUERY'});
    for(const id of ['',null,42,'x'.repeat(513),'bad\nidentifier'])assert.throws(()=>catalog.getUserMessage(id),{code:'WEBCHAT_INVALID_REQUEST'});
    for(const after of ['',123,'not-json',first.before])assert.throws(()=>catalog.listMessages({after}),{code:'WEBCHAT_INVALID_CURSOR'});
    assert.throws(()=>catalog.listMessages({before:first.after}),{code:'WEBCHAT_INVALID_CURSOR'});
    assert.throws(()=>second.listMessages({after:first.after}),{code:'WEBCHAT_INVALID_CURSOR'});
    assert.throws(()=>filtered.listMessages({after:first.after}),{code:'WEBCHAT_INVALID_CURSOR'});
    assert.throws(()=>createCatalog(f.root,{allowedRoutes:['internal:main']}),{code:'WEBCHAT_INVALID_ROUTES'});
    assert.throws(()=>createCatalog(f.root,{allowedRoutes:[]}),{code:'WEBCHAT_INVALID_ROUTES'});
    f.add('custom',{route:'webchat:owner',payload:{type:'prompt',message:'explicit custom Web route'}});
    assert.deepEqual(filtered.listMessages().messages.map(message=>message.id),['custom']);
  }finally{catalog?.close();second?.close();filtered?.close();f.db.close();other.db.close();}
});

test('missing and incompatible databases are not initialized or migrated',()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'webchat-empty-')));
  assert.throws(()=>createCatalog(),{code:'WEBCHAT_NOT_CONNECTED'});
  assert.throws(()=>createCatalog(root),{code:'WEBCHAT_NOT_CONNECTED'});assert.deepEqual(readdirSync(root),[]);
  const f=fixture();
  try{
    f.db.exec('DROP TABLE main_turns');const schema=f.db.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all();
    assert.throws(()=>createCatalog(f.root),{code:'WEBCHAT_INCOMPATIBLE_SOURCE'});
    assert.deepEqual(f.db.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all(),schema);
  }finally{f.db.close();}
});

test('replacement, symlinked state and auxiliary files, hardlinks and closed readers fail explicitly',()=>{
  const f=fixture();let catalog;
  try{
    f.add('one');catalog=createCatalog(f.root);catalog.listMessages();f.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    renameSync(f.filename,f.filename+'.old');const replacement=new DatabaseSync(f.filename);replacement.close();
    assert.throws(()=>catalog.listMessages(),{code:'WEBCHAT_SOURCE_CHANGED'});
    assert.throws(()=>catalog.assertSource(),{code:'WEBCHAT_SOURCE_CHANGED'});
    renameSync(f.filename,f.filename+'.replacement');renameSync(f.filename+'.old',f.filename);
    assert.throws(()=>catalog.listMessages(),{code:'WEBCHAT_SOURCE_CHANGED'});
    const linked=realpathSync(mkdtempSync(join(tmpdir(),'webchat-link-')));symlinkSync(join(f.root,'.bernard'),join(linked,'.bernard'));
    assert.throws(()=>createCatalog(linked),{code:'WEBCHAT_UNSAFE_SOURCE'});
    const dbLinked=realpathSync(mkdtempSync(join(tmpdir(),'webchat-db-link-')));mkdirSync(join(dbLinked,'.bernard/agent'),{recursive:true});
    symlinkSync(f.filename,join(dbLinked,'.bernard/agent/tasks.sqlite'));assert.throws(()=>createCatalog(dbLinked),{code:'WEBCHAT_UNSAFE_SOURCE'});
    const hard=realpathSync(mkdtempSync(join(tmpdir(),'webchat-hard-link-')));mkdirSync(join(hard,'.bernard/agent'),{recursive:true});
    linkSync(f.filename,join(hard,'.bernard/agent/tasks.sqlite'));assert.throws(()=>createCatalog(hard),{code:'WEBCHAT_UNSAFE_SOURCE'});
    const side=fixture();side.db.close();symlinkSync(f.filename,side.filename+'-wal');assert.throws(()=>createCatalog(side.root),{code:'WEBCHAT_UNSAFE_SOURCE'});
    catalog.close();catalog.close();assert.throws(()=>catalog.listMessages(),{code:'WEBCHAT_CLOSED'});
  }finally{catalog?.close();f.db.close();}
});
