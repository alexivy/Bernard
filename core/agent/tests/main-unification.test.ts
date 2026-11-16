import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {MemoryStore} from '@bernard/mem';

test('bernard-main is ordinary knowledge with no special validation or MAIN projection',()=>{
 const root=mkdtempSync(join(tmpdir(),'ordinary-memory-'));let m=new MemoryStore(root);
 try{
  const input={id:'bernard-main',kind:'knowledge' as const,title:'普通知识',topics:['system#phone-pi'],introduction:'按需读取',body:'a'.repeat(5001)+'\napi_key=synthetic-test-placeholder'};
  m.saveTopic('system#phone-pi','合成实例的 Pi 能力与配置。');
  m.remember(input,'one');assert.equal(existsSync(join(root,'MAIN.md')),false);
  writeFileSync(join(root,'MAIN.md'),'existing user file');
  m.remember({...input,body:'更新内容'},'two');assert.equal(m.read(input.id).revision,2);
  m.restore(input.id,1,'restore');assert.equal(m.read(input.id).revision,3);assert.equal(m.read(input.id).body,input.body);
  m.close();m=new MemoryStore(root);
  assert.equal(m.search('按需读取').total,1);assert.equal(m.read(input.id).body,input.body);
  assert.equal(readFileSync(join(root,'MAIN.md'),'utf8'),'existing user file');
  assert.equal('pinned' in m,false);
 }finally{m.close();}
});
test('old worklog bytes remain untouched and do not enter current knowledge or topics',()=>{
 const root=mkdtempSync(join(tmpdir(),'old-log-preserved-'));mkdirSync(join(root,'workshop'),{recursive:true});
 const csv=Buffer.from('\uFEFFuuid,time,status,topics,task\r\n11111111-1111-1111-1111-111111111111,20261019 120000,completed,system#phone-pi,"旧示例,包含\r\n""多行"""\r\n');
 const file=join(root,'workshop/worklog.csv');writeFileSync(file,csv);
 let m=new MemoryStore(root);try{
  assert.equal(m.search('旧示例').total,0);assert.deepEqual(m.topics(),[]);
  assert.throws(()=>m.read('reference:worklog/11111111-1111-1111-1111-111111111111'),{code:'MEMORY_ID_INVALID'});
  assert.equal(m.db.prepare('SELECT count(*) AS n FROM memories').get()!.n,0);
  m.saveTopic('system#phone-pi','实例当前登记的 Topic。');
  m.remember({id:'current-knowledge',kind:'knowledge',title:'当前资料',topics:['system#phone-pi'],introduction:'新知识',body:'只保存当前验证的知识。'});
  m.close();m=new MemoryStore(root);
  assert.equal(m.search('旧示例').total,0);assert.deepEqual(readFileSync(file),csv);
  assert.equal(m.read('current-knowledge').revision,1);
 }finally{m.close();}
});
