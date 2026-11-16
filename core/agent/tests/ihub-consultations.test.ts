import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {IHubConsultations} from '../runtime/ihub-consultations.ts';

const peer={id:'data',responsibility:'Own data delivery.',prompt:'Assess data questions.'};

test('peer and question are pinned before consultation and survive a reopened broker database',()=>{
 const dir=mkdtempSync(join(tmpdir(),'ihub-consultations-')),file=join(dir,'broker.sqlite');
 try{
  let db=new DatabaseSync(file);
  try{
   const consultations=new IHubConsultations(db);
   const question='Can the established schema represent this record?';
   assert.deepEqual(consultations.request('message',peer,question),{peer,question});
   assert.deepEqual(consultations.request('message',{...peer},question),{peer,question});
   assert.throws(()=>consultations.request('message',{...peer,prompt:'Revised.'},question),/request_conflict/);
   assert.throws(()=>consultations.request('message',peer,'Different question.'),/request_conflict/);
  }finally{db.close();}

  db=new DatabaseSync(file);
  try{
   const consultations=new IHubConsultations(db),request=consultations.get('message');
   assert.deepEqual(request,{peer,question:'Can the established schema represent this record?'});
   const assessment='The optional field can represent it.';
   assert.deepEqual(consultations.answer('message',assessment),{...request,assessment});
   assert.deepEqual(consultations.answer('message',assessment),{...request,assessment});
   assert.throws(()=>consultations.answer('message','Different assessment.'),/answer_conflict/);
   assert.deepEqual(consultations.get('message'),{...request,assessment});
  }finally{db.close();}
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test('consultation cannot target a child or store an empty question or assessment',()=>{
 const db=new DatabaseSync(':memory:');
 try{
  const consultations=new IHubConsultations(db);
  assert.throws(()=>consultations.request('message',{...peer,parent_id:'delivery'},'Question'),/invalid_request/);
  assert.throws(()=>consultations.request('message',peer,' '),/invalid_text/);
  assert.throws(()=>consultations.answer('message','Assessment'),/not_found/);
  consultations.request('message',peer,'Question');
  assert.throws(()=>consultations.answer('message',' '),/invalid_text/);
  assert.deepEqual(consultations.get('message'),{peer,question:'Question'});
 }finally{db.close();}
});
