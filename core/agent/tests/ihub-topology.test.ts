import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {IHubTopology,type IHubNode} from '../runtime/ihub-topology.ts';

const delivery:IHubNode={id:'delivery',responsibility:'Own software delivery.',prompt:'Arrange work and verify delivery.'};
const interfaces:IHubNode={id:'interfaces',parent_id:'delivery',responsibility:'Coordinate interface work.',prompt:'Resolve interface contracts.'};
const data:IHubNode={id:'data',responsibility:'Own data delivery.',prompt:'Arrange work and verify data.'};

test('topology keeps the root and child definitions readable after reconfiguration',()=>{
 const db=new DatabaseSync(':memory:');
 try{
  const topology=new IHubTopology(db);
  assert.deepEqual(topology.snapshot(),{revision:0,nodes:[]});
  assert.deepEqual(topology.replace(0,[delivery,interfaces,data]),{revision:1,nodes:[delivery,interfaces,data]});
  topology.replace(1,[{...delivery,responsibility:'Own integrated delivery.'}]);
  assert.deepEqual(topology.snapshot(1),{revision:1,nodes:[delivery,interfaces,data]});
  assert.throws(()=>topology.snapshot(3),/unknown_revision/);
 }finally{db.close();}
});

test('invalid replacement cannot register a deeper tree, ambiguous identity, or authority fields',()=>{
 const db=new DatabaseSync(':memory:');
 try{
  const topology=new IHubTopology(db);
  assert.throws(()=>topology.replace(0,[delivery,interfaces,{...data,parent_id:'interfaces'}]),/parent_must_be_root/);
  assert.throws(()=>topology.replace(0,[{...delivery,parent_id:'delivery'}]),/parent_must_be_root/);
  assert.throws(()=>topology.replace(0,[interfaces]),/parent_must_be_root/);
  assert.throws(()=>topology.replace(0,[delivery,delivery]),/invalid_id/);
  assert.throws(()=>topology.replace(0,[{...delivery,native_options:{sandbox:'read-only'}}]),/invalid_node/);
  assert.deepEqual(topology.snapshot(),{revision:0,nodes:[]});
 }finally{db.close();}
});

test('a stale draft from another connection cannot overwrite a newer topology',()=>{
 const dir=mkdtempSync(join(tmpdir(),'ihub-topology-')),file=join(dir,'broker.sqlite');
 const firstDb=new DatabaseSync(file),secondDb=new DatabaseSync(file);
 try{
  const first=new IHubTopology(firstDb),second=new IHubTopology(secondDb);
  const draft=first.validateReplacement(0,[delivery]);
  second.replace(0,[data]);
  assert.throws(()=>first.replace(0,draft),/stale_revision/);
  assert.deepEqual(first.snapshot(),{revision:1,nodes:[data]});
 }finally{firstDb.close();secondDb.close();rmSync(dir,{recursive:true,force:true});}
});

test('topology updates roll back with the broker transaction that approves them',()=>{
 const db=new DatabaseSync(':memory:');
 try{
  const topology=new IHubTopology(db);
  db.exec('BEGIN IMMEDIATE');
  topology.replace(0,[delivery]);
  assert.equal(topology.snapshot().revision,1);
  db.exec('ROLLBACK');
  assert.deepEqual(topology.snapshot(),{revision:0,nodes:[]});
 }finally{db.close();}
});
