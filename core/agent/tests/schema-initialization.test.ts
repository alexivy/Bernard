import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TaskStore} from '../src/store.ts';
import {TeamMessages,installTeamMessaging} from '../runtime/team-messages.ts';
import {installAdmissions} from '../runtime/admission-store.ts';

test('current schema initializes and reopens without rewriting saved messages or admissions',()=>{
 const root=mkdtempSync(join(tmpdir(),'schema-current-')),file=join(root,'tasks.sqlite');
 let store:TaskStore|undefined;
 try{
  store=new TaskStore(file,root,root);installAdmissions(store);
  const messages=new TeamMessages(store.db);
  const id=messages.accept({producer_key:'synthetic',sender_kind:'main',origin:{role:'front'},kind:'message',background:'synthetic',message:'preserved'});
  store.db.prepare("INSERT INTO branch_admission_batches(receipt) VALUES('synthetic-batch')").run();
  store.close();store=undefined;
  store=new TaskStore(file,root,root);installAdmissions(store);
  assert.equal(new TeamMessages(store.db).get(id)?.message,'preserved');
  assert.equal(store.db.prepare('SELECT count(*) n FROM branch_admission_batches').get()!.n,1);
  assert.equal(store.db.prepare("SELECT count(*) n FROM broker_schema_migrations WHERE name IN ('team-messaging-v1','admission-ops-v1')").get()!.n,2);
 }finally{store?.close();rmSync(root,{recursive:true,force:true});}
});

test('unrecognized unversioned message schema is rejected without converting or creating queues',()=>{
 const db=new DatabaseSync(':memory:');
 try{
  db.exec("CREATE TABLE historical_messages(body TEXT);INSERT INTO historical_messages VALUES('preserved')");
  assert.throws(()=>installTeamMessaging(db),/requires_offline_migration/);
  assert.equal(db.prepare('SELECT body FROM historical_messages').get()!.body,'preserved');
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r=>r.name),['historical_messages']);
 }finally{db.close();}
});

test('unconverted admissions are rejected while their original records remain intact',()=>{
 const root=mkdtempSync(join(tmpdir(),'schema-admissions-')),store=new TaskStore(join(root,'tasks.sqlite'),root,root);
 try{
  store.db.exec("CREATE TABLE branch_admissions(receipt TEXT);INSERT INTO branch_admissions VALUES('preserved')");
  assert.throws(()=>installAdmissions(store),/requires_offline_migration/);
  assert.equal(store.db.prepare('SELECT receipt FROM branch_admissions').get()!.receipt,'preserved');
  assert.equal(store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='branch_admission_ops'").get(),undefined);
  assert.equal(store.db.prepare("SELECT 1 FROM broker_schema_migrations WHERE name='admission-ops-v1'").get(),undefined);
 }finally{store.close();rmSync(root,{recursive:true,force:true});}
});
