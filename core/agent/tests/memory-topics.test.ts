import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {MemoryStore} from '@bernard/mem';

const doc={id:'synthetic-topic-doc',kind:'knowledge' as const,title:'合成分页规则',introduction:'已验证的合成分页方法',
  topics:['work#pagination'],body:'按返回游标读取至末页，再核对总数。'};
const temporary=()=>mkdtempSync(join(tmpdir(),'bernard-topics-'));

test('new topics require descriptions before knowledge writes and remain discoverable across stores',()=>{
  const root=temporary(),store=new MemoryStore(root);
  try{
    for(const introduction of [undefined,'','   ','two\nlines','two\rlines','x'.repeat(601)])
      assert.throws(()=>store.saveTopic('work#pagination',introduction!),{code:'MEMORY_TOPIC_INTRODUCTION_REQUIRED'});
    assert.throws(()=>store.saveTopic('../bad','说明'),{code:'MEMORY_TOPIC_INVALID'});
    assert.deepEqual(store.topics(),[]);
    assert.throws(()=>store.remember(doc,'retry-after-registration'),{code:'MEMORY_TOPIC_INTRODUCTION_REQUIRED'});
    assert.equal(store.search().total,0);assert.equal(store.revisions(doc.id).length,0);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM receipts').get()!.n,0);
    const introduction='分页读取与导出；不包括界面分页样式。';
    store.saveTopic('work#pagination',introduction);
    assert.deepEqual(store.topics(),[{name:'work#pagination',introduction}]); // Visible even before first use.
    assert.equal(store.remember(doc,'retry-after-registration').saved,true);
    const peer=new MemoryStore(root);
    try{
      assert.deepEqual(peer.topics(),[{name:'work#pagination',introduction}]);
      assert.equal(peer.search('',[peer.topics()[0].name]).documents[0].id,doc.id);
      peer.saveTopic('work#pagination','按游标或页码读取与导出数据，不包括界面样式。');
      assert.equal(store.topics().length,1);assert.match(store.topics()[0].introduction!,/按游标/);
      assert.equal(store.read(doc.id).revision,1); // Editing a Topic does not rewrite knowledge.
    }finally{peer.close();}
  }finally{store.close();}
});

test('filesystem category metadata does not supply topics or bypass current database descriptions',()=>{
  const root=temporary(),folder=join(root,'workshop/topics');mkdirSync(folder,{recursive:true});
  const file=join(folder,'topic_category_work.md');
  const text='---\r\ncategory: work\r\ntopics:\r\n  - name: work#pagination\r\n    introduction: 参考中的分页读取范围。\r\n  - name: work#unused\r\n    introduction: 尚未使用但已登记的主题。\r\n---\r\n';
  writeFileSync(file,text);
  const store=new MemoryStore(root);
  try{
    assert.deepEqual(store.topics(),[]);
    assert.throws(()=>store.remember(doc),{code:'MEMORY_TOPIC_INTRODUCTION_REQUIRED'});
    store.saveTopic('work#pagination','实例明确维护的新范围。');
    assert.equal(store.remember(doc).saved,true);
    assert.deepEqual(store.topics(),[{name:'work#pagination',introduction:'实例明确维护的新范围。'}]);
    assert.equal(readFileSync(file,'utf8'),text);
  }finally{store.close();}
});

test('old databases list missing descriptions honestly and retain reads and revision restore',()=>{
  const root=temporary(),db=new DatabaseSync(join(root,'memory.sqlite'));
  const old={...doc,source_ids:[],revision:1,updated:1};
  db.exec('CREATE TABLE memories(id TEXT PRIMARY KEY,revision INTEGER NOT NULL,data TEXT NOT NULL); CREATE TABLE revisions(id TEXT,revision INTEGER,data TEXT NOT NULL,PRIMARY KEY(id,revision))');
  db.prepare('INSERT INTO memories VALUES(?,?,?)').run(doc.id,1,JSON.stringify(old));
  db.prepare('INSERT INTO revisions VALUES(?,?,?)').run(doc.id,1,JSON.stringify(old));db.close();
  const readOnly=MemoryStore.open(root,{mode:'read-only',create:false});
  try{
    assert.deepEqual(readOnly.topics(),[{name:'work#pagination',introduction:null}]);
    assert.equal(readOnly.db.prepare("SELECT 1 FROM sqlite_master WHERE name='memory_topics'").get(),undefined);
  }finally{readOnly.close();}
  const store=new MemoryStore(root);
  try{
    assert.equal(store.read(doc.id).body,doc.body);
    assert.throws(()=>store.remember({...doc,body:'新内容'}),{code:'MEMORY_TOPIC_INTRODUCTION_REQUIRED'});
    assert.equal(store.restore(doc.id,1,'legacy-restore').revision,2);
    store.saveTopic('work#pagination','经核对的分页读取与导出范围。');
    assert.equal(store.remember({...doc,body:'新内容'}).revision,3);
    assert.equal(store.revisions(doc.id)[0].body,doc.body);
  }finally{store.close();}
});
