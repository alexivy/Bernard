import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,mkdirSync,readdirSync,readFileSync,symlinkSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createMemoryCatalog} from '../lib/memory-catalog.mjs';
import {parseTopicExpression,compileTopicExpression,matchesTopicExpression} from '@bernard/mem/query';

function fixture({withTopics=true,root=mkdtempSync(join(tmpdir(),'observer-memory-'))}={}) {
  const directory=join(root,'Bernard');mkdirSync(directory,{recursive:true});const filename=join(directory,'memory.sqlite');
  const db=new DatabaseSync(filename);db.exec('PRAGMA journal_mode=WAL; CREATE TABLE memories(id TEXT PRIMARY KEY,revision INTEGER,data TEXT NOT NULL); CREATE TABLE sources(id TEXT,text TEXT); CREATE TABLE revisions(id TEXT,revision INTEGER,data TEXT)');
  if(withTopics)db.exec('CREATE TABLE memory_topics(name TEXT PRIMARY KEY,introduction TEXT NOT NULL)');
  const add=(id,{kind='knowledge',topics=['system#synthetic'],body='Synthetic current body',updated=10,revision=1,title=id,introduction='Synthetic introduction',...rest}={})=>{
    const value={id,kind,topics,body,updated,revision,title,introduction,source_ids:['synthetic-source'],...rest};
    db.prepare('INSERT OR REPLACE INTO memories VALUES(?,?,?)').run(id,revision,JSON.stringify(value));return value;
  };
  return {root,directory,filename,db,add};
}

test('Topic grammar has explicit boolean precedence, grouping and only bound SQL values',()=>{
  assert(matchesTopicExpression('system#a | system#b & !system#c',['system#a','system#c']));
  assert(!matchesTopicExpression('(system#a | system#b) & !system#c',['system#a','system#c']));
  assert(matchesTopicExpression('system#a AND NOT (system#b OR system#c)',['system#a']));
  assert(matchesTopicExpression('',['system#a']));assert(!matchesTopicExpression('system#a',['system#aa']));
  const result=compileTopicExpression('system#a & !work#example');assert.equal(result.params.length,2);assert(!result.sql.includes('system#a'));
  assert.deepEqual(parseTopicExpression('system#a'),{op:'topic',name:'system#a'});
  for(const expression of ['system#a system#b','system#a & & system#b','system#a |','()','(system#a','system#a)',"system#a OR 1=1 --",'('.repeat(9)+'system#a'+')'.repeat(9),'!'.repeat(64)+'system#a','a'.repeat(1025)])
    assert.throws(()=>parseTopicExpression(expression),{code:'MEMORY_TOPICS_INVALID'});
});

test('missing memory stays absent and a later-created database becomes readable without migration',()=>{
  const root=mkdtempSync(join(tmpdir(),'observer-memory-missing-')),catalog=createMemoryCatalog(root);
  try{
    assert.equal(catalog.listDocuments().available,false);assert.equal(catalog.listTopics().available,false);assert.deepEqual(readdirSync(root),[]);
    const f=fixture({root,withTopics:false});try{f.add('late-document');assert.equal(catalog.listDocuments().documents[0].id,'late-document');assert.equal(catalog.listTopics().topics[0].introduction,null);
      assert(!f.db.prepare("SELECT 1 FROM sqlite_master WHERE name='memory_topics'").get());
    }finally{f.db.close();}
  }finally{catalog.close();}
});

test('current document metadata is bounded, WAL updates are visible and sources/history are not exposed',()=>{
  const f=fixture(),catalog=createMemoryCatalog(f.root);
  try{
    f.add('current',{body:'SYNTHETIC_LARGE_BODY'.repeat(20000)});
    f.db.prepare('INSERT INTO sources VALUES(?,?)').run('synthetic-source','SYNTHETIC_OLD_CHAT_TEXT');
    f.db.prepare('INSERT INTO revisions VALUES(?,?,?)').run('current',0,'SYNTHETIC_OLD_REVISION');
    const schema=f.db.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all(),bytes=readFileSync(f.filename);
    const page=catalog.listDocuments();assert.equal(page.documents.length,1);
    const serialized=JSON.stringify(page);assert(serialized.length<2000);assert(!serialized.includes('BODY'));assert(!serialized.includes('source_ids'));assert(!serialized.includes('OLD_CHAT'));
    assert.deepEqual(f.db.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all(),schema);assert.deepEqual(readFileSync(f.filename),bytes);
    f.add('current',{revision:2,title:'updated title',updated:30});assert.equal(catalog.listDocuments().documents[0].revision,2);assert.equal(catalog.readDocument('current').title,'updated title');
  }finally{catalog.close();f.db.close();}
});

test('document filters use exact boolean Topic matching and literal metadata-only keyword searches',()=>{
  const f=fixture(),catalog=createMemoryCatalog(f.root);
  try{
    f.add('a',{topics:['system#a','work#shared'],title:'find_100% exact',body:'body-only-needle'});
    f.add('b',{kind:'notebook',topics:['system#b','work#shared'],title:'findX100Y exact'});
    f.add('c',{topics:['system#a','system#c']});f.add('aa',{topics:['system#aa']});
    const ids=options=>catalog.listDocuments(options).documents.map(row=>row.id);
    assert.deepEqual(ids({topics:'system#a | system#b & !system#c'}),['a','b','c']);
    assert.deepEqual(ids({topics:'(system#a | system#b) & !system#c'}),['a','b']);
    assert.deepEqual(ids({topics:'!system#a & work#shared',kind:'notebook'}),['b']);
    assert.deepEqual(ids({topics:'system#a & work#shared'}),['a']);
    assert.deepEqual(ids({query:'_100%'}),['a']);assert.deepEqual(ids({query:'body-only-needle'}),[]);assert.deepEqual(ids({query:"' OR 1=1 --"}),[]);
    assert.deepEqual(ids({query:'a exact'}),['a','b']);
    for(const input of [{query:'a'.repeat(121)},{kind:'other'},{limit:21},{limit:0},{topics:'system#a; DROP TABLE memories'}])assert.throws(()=>catalog.listDocuments(input));
  }finally{catalog.close();f.db.close();}
});

test('document and Topic keyset cursors advance, bind their filters and keep missing definitions',()=>{
  const f=fixture(),catalog=createMemoryCatalog(f.root);
  try{
    for(let i=0;i<43;i++)f.add('doc-'+String(i).padStart(2,'0'),{topics:['system#t'+String(i).padStart(2,'0')],updated:i<25?50:20});
    f.db.prepare('INSERT INTO memory_topics VALUES(?,?)').run('system#unused','Unused synthetic definition');
    f.db.prepare('INSERT INTO memory_topics VALUES(?,?)').run('system#t00','Used synthetic definition');
    const first=catalog.listDocuments(),second=catalog.listDocuments({cursor:first.next_cursor}),third=catalog.listDocuments({cursor:second.next_cursor});
    assert.equal(first.documents.length,20);assert.equal(second.documents.length,20);assert.equal(third.documents.length,3);assert.equal(new Set([...first.documents,...second.documents,...third.documents].map(row=>row.id)).size,43);
    assert.throws(()=>catalog.listDocuments({cursor:first.next_cursor,topics:'system#t00'}),{code:'OBSERVER_MEMORY_CURSOR_INVALID'});
    const a=catalog.listTopics(),b=catalog.listTopics({cursor:a.next_cursor}),c=catalog.listTopics({cursor:b.next_cursor});
    assert.equal(a.topics[0].introduction,'Used synthetic definition');assert.equal(a.topics[1].introduction,null);assert.equal(c.topics.at(-1).name,'system#unused');assert.equal(c.next_cursor,null);
    assert.equal(catalog.listTopics({query:'Unused'}).topics[0].name,'system#unused');
    assert.throws(()=>catalog.listTopics({cursor:a.next_cursor,query:'unused'}),{code:'OBSERVER_MEMORY_CURSOR_INVALID'});
  }finally{catalog.close();f.db.close();}
});

test('body pagination preserves Chinese and astral characters and rejects a changed current revision',()=>{
  const f=fixture(),catalog=createMemoryCatalog(f.root);
  try{
    const body='前文😀中间🧪后文'.repeat(5000);f.add('unicode',{body});let cursor=null,full='',pages=0,last;
    do{last=catalog.readDocument('unicode',{cursor,limit:15999});assert(last.body.length<=15999);assert(!/[\uD800-\uDBFF]$/.test(last.body));assert.equal(last.total_chars,Array.from(body).length);full+=last.body;cursor=last.next_cursor;pages++;}while(cursor);
    assert(pages>2);assert.equal(full,body);assert.equal(last.next_cursor,null);
    const first=catalog.readDocument('unicode',{limit:20});f.add('unicode',{body,revision:2});assert.throws(()=>catalog.readDocument('unicode',{cursor:first.next_cursor,limit:20}),{code:'OBSERVER_MEMORY_CHANGED'});
    f.add('other');assert.throws(()=>catalog.readDocument('other',{cursor:first.next_cursor}),{code:'OBSERVER_MEMORY_CURSOR_INVALID'});
    assert.throws(()=>catalog.readDocument('../memory.sqlite'),{code:'OBSERVER_MEMORY_ID_INVALID'});assert.throws(()=>catalog.readDocument('missing'),{code:'OBSERVER_MEMORY_NOT_FOUND'});
  }finally{catalog.close();f.db.close();}
});

test('displayed Topic limits are marked without narrowing the full filtering semantics',()=>{
  const f=fixture(),catalog=createMemoryCatalog(f.root);
  try{
    const topics=Array.from({length:65},(_,i)=>'system#synthetic'+i);f.add('many-tags',{topics});
    const page=catalog.listDocuments({topics:'system#synthetic64'});assert.equal(page.documents.length,1);assert.equal(page.documents[0].topics.length,50);assert.equal(page.documents[0].topics_total,65);assert.equal(page.documents[0].topics_truncated,true);assert(page.notice);
  }finally{catalog.close();f.db.close();}
});

test('invalid schemas and JSON do not migrate; linked or replaced databases are rejected',()=>{
  const f=fixture(),catalog=createMemoryCatalog(f.root);try{
    f.add('valid');catalog.listDocuments();f.db.prepare('INSERT INTO memories VALUES(?,?,?)').run('broken',1,'not-json');assert.throws(()=>catalog.listDocuments(),{code:'OBSERVER_MEMORY_FORMAT_INVALID'});
    f.db.prepare('DELETE FROM memories WHERE id=?').run('broken');f.db.close();renameSync(f.filename,f.filename+'.original');const replacement=new DatabaseSync(f.filename);replacement.close();
    assert.throws(()=>catalog.listDocuments(),{code:'OBSERVER_MEMORY_SOURCE_CHANGED'});
  }finally{catalog.close();if(f.db.isOpen)f.db.close();}
  const target=fixture();target.db.close();
  const root=mkdtempSync(join(tmpdir(),'observer-memory-link-'));symlinkSync(target.directory,join(root,'Bernard'));const linked=createMemoryCatalog(root);try{assert.throws(()=>linked.listDocuments(),{code:'OBSERVER_MEMORY_UNSAFE_SOURCE'});}finally{linked.close();}
  const incompatible=fixture();incompatible.db.exec('DROP TABLE memories');const current=createMemoryCatalog(incompatible.root);try{
    const before=incompatible.db.prepare('SELECT name FROM sqlite_master ORDER BY name').all();assert.throws(()=>current.listDocuments(),{code:'OBSERVER_MEMORY_INCOMPATIBLE_SOURCE'});assert.deepEqual(incompatible.db.prepare('SELECT name FROM sqlite_master ORDER BY name').all(),before);
  }finally{current.close();incompatible.db.close();}
});

test('database and WAL links are refused, oversized rows fail explicitly, and close is final',()=>{
  const target=fixture();target.db.close();
  const root=mkdtempSync(join(tmpdir(),'observer-memory-db-link-'));mkdirSync(join(root,'Bernard'));
  symlinkSync(target.filename,join(root,'Bernard/memory.sqlite'));
  const linked=createMemoryCatalog(root);try{assert.throws(()=>linked.listDocuments(),{code:'OBSERVER_MEMORY_UNSAFE_SOURCE'});}finally{linked.close();}
  const wal=fixture();wal.db.close();symlinkSync(target.filename,wal.filename+'-wal');const guarded=createMemoryCatalog(wal.root);
  try{assert.throws(()=>guarded.listTopics(),{code:'OBSERVER_MEMORY_UNSAFE_SOURCE'});}finally{guarded.close();}
  const f=fixture(),catalog=createMemoryCatalog(f.root);try{
    f.add('oversized',{body:'x'.repeat(1024*1024)});assert.throws(()=>catalog.listDocuments(),{code:'OBSERVER_MEMORY_FORMAT_INVALID'});
    f.db.prepare('DELETE FROM memories').run();catalog.close();catalog.close();assert.throws(()=>catalog.listDocuments(),{code:'OBSERVER_MEMORY_CLOSED'});
  }finally{catalog.close();f.db.close();}
});
