import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {WebchatHandoffs,webHandoffExcerpt} from '../runtime/webchat-handoff.ts';
import {createWebInputStore} from '../runtime/webchat-attachments.mjs';

const origin={role:'front',channel:'webchat:bernard',project:'synthetic'};
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4wZUHAALeAUE36RFTAAAAAElFTkSuQmCC','base64');
const document='SYNTHETIC_DOCUMENT_START\n'+'示例\n'.repeat(5000)+'SYNTHETIC_DOCUMENT_END';
const json=JSON.stringify;

async function fixture(context:TestContext){
 const cwd=realpathSync(mkdtempSync(join(tmpdir(),'web-handoff-'))),db=new DatabaseSync(':memory:');
 context.after(()=>{db.close();rmSync(cwd,{recursive:true,force:true});});
 mkdirSync(join(cwd,'.bernard','agent'),{mode:0o700,recursive:true});
 db.exec(`CREATE TABLE main_turns(id TEXT PRIMARY KEY,route TEXT,kind TEXT,status TEXT,payload TEXT,created INTEGER);
  CREATE TABLE execution_contexts(id TEXT PRIMARY KEY,origin TEXT,mode TEXT,prompt_status TEXT);
  CREATE TABLE branch_admission_ops(batch_receipt TEXT,seq INTEGER,action TEXT,status TEXT,task_id TEXT,result TEXT);
  CREATE TABLE tasks(id TEXT PRIMARY KEY,revision INTEGER,status TEXT);
  CREATE TABLE task_executors(task_id TEXT PRIMARY KEY,executor TEXT);
  CREATE TABLE task_origins(task_id TEXT PRIMARY KEY,origin TEXT);`);
 const inputs=createWebInputStore(cwd),receivedAt=10000;
 let subject='a'.repeat(64),now=receivedAt;
 const handoffs=new WebchatHandoffs(db,cwd,()=>subject,()=>now);
 const input=await inputs.stage([{name:'private.png',bytes:png},{name:'private.txt',bytes:Buffer.from(document)}]);
 inputs.bind(input.batch);
 const upload=randomUUID(),photo={request_id:upload,index:0},doc={request_id:upload,index:1},picks=[photo,doc];
 const payload={type:'attachment_prompt',webBatch:input.batch,webFingerprint:'f'.repeat(64),webParts:input.parts,webSubject:subject};
 db.prepare('INSERT INTO main_turns VALUES (?,?,?,?,?,?)').run(upload,origin.channel,'web_attachment','running',json({...payload,webHandoff:picks}),receivedAt);
 db.prepare("INSERT INTO execution_contexts VALUES (?,?,'user','ready')").run(upload,json(origin));
 const later=randomUUID();
 db.prepare('INSERT INTO main_turns VALUES (?,?,?,?,?,?)').run(later,origin.channel,'user','running',json({type:'prompt',webHandoff:[doc]}),receivedAt);
 db.prepare("INSERT INTO execution_contexts VALUES (?,?,'user','ready')").run(later,json(origin));
 db.exec(`INSERT INTO branch_admission_ops VALUES ('receipt',0,'{"op":"start","executor":"codex-cli"}','pending',NULL,NULL);
  INSERT INTO branch_admission_ops VALUES ('receipt',1,'{"op":"start","executor":"pi"}','pending',NULL,NULL);
  INSERT INTO branch_admission_ops VALUES ('receipt-bi',0,'{"op":"start","executor":"bernard:research"}','pending',NULL,NULL);`);
 const admit=(receipt='receipt',taskId='branch',executor='codex-cli')=>{
  db.prepare(`UPDATE branch_admission_ops SET task_id=?,result=?,status='admitted' WHERE batch_receipt=? AND seq=0`).run(taskId,json([{id:taskId,revision:1}]),receipt);
  db.prepare('INSERT INTO tasks VALUES (?,1,?)').run(taskId,'running');
  db.prepare('INSERT INTO task_executors VALUES (?,?)').run(taskId,executor);
  db.prepare('INSERT INTO task_origins VALUES (?,?)').run(taskId,json(origin));
 };
 return {db,handoffs,upload,later,doc,photo,picks,admit,expire:()=>{now+=24*60*60*1000;},rotate:()=>{subject='b'.repeat(64);}};
}

test('main freezes explicit same-subject choices and binds directly to admitted Codex or Bernard instance tasks',async context=>{
 const {db,handoffs,upload,later,doc,photo,picks,admit}=await fixture(context);
 assert.throws(()=>handoffs.approve('later',later,picks),/web_handoff_denied/);
 handoffs.approve('later',later,[doc]);
 handoffs.approve('message',upload,picks);
 handoffs.approve('message',upload,picks);
 assert.throws(()=>handoffs.approve('message',upload,[doc]),/web_handoff_denied/);
 assert.throws(()=>handoffs.bindMessageOperation('message','receipt',1),/web_handoff_denied/);
 handoffs.bindMessageOperation('message','receipt',0);
 handoffs.bindMessageOperation('message','receipt',0);
 assert.equal(handoffs.takeBranch({id:'branch',revision:1}),undefined);
 admit('receipt','branch','codex-cli');
 assert.equal(handoffs.takeBranch({id:'unselected',revision:1}),undefined);
 const material=handoffs.takeBranch({id:'branch',revision:1})!;
 assert.deepEqual(material.map(item=>item.part.name),['private.png','private.txt']);
 assert.ok('bytes' in material[0]&&material[0].bytes.equals(png));
 assert.ok('excerpt' in material[1]&&material[1].excerpt.startsWith('SYNTHETIC_DOCUMENT_START')&&material[1].next_offset!==null);
 assert.throws(()=>handoffs.takeBranch({id:'branch',revision:1}),/web_handoff_denied/);
 db.exec("UPDATE tasks SET revision=2 WHERE id='branch';DELETE FROM web_handoff_consumed");
 assert.equal(handoffs.takeBranch({id:'branch',revision:2}),undefined);
 assert.throws(()=>handoffs.branchPermit({id:'branch',revision:2}),/web_handoff_new_authorization_required/);
 assert.throws(()=>handoffs.takeBranch({id:'branch',revision:1}),/web_handoff_denied/);

 // Bernard domain instance task can pull raw materials with sha256 digests.
 handoffs.approve('msg-bi',upload,[photo]);
 handoffs.bindMessageOperation('msg-bi','receipt-bi',0);
 admit('receipt-bi','bi-task','bernard:research');
 const items=handoffs.materialsForInstance({id:'bi-task',revision:1});
 assert.equal(items.length,1);
 assert.equal(items[0].name,'private.png');
 assert.ok(items[0].bytes().equals(png));
});

test('rotated source, expiry, and withdrawal invalidate permits before transport',async context=>{
 const {db,handoffs,upload,later,doc,photo,admit,rotate,expire}=await fixture(context);
 handoffs.approve('message',upload,[doc]);
 handoffs.bindMessageOperation('message','receipt',0);
 admit();
 const branch={id:'branch',revision:1},permit=handoffs.branchPermit(branch)!;
 assert.doesNotThrow(permit.authorize);
 db.prepare("UPDATE main_turns SET status='cancelled' WHERE id=?").run(upload);
 assert.throws(permit.authorize,/web_handoff_denied/);
 assert.throws(()=>handoffs.takeBranch(branch),/web_handoff_denied/);
 db.prepare("UPDATE main_turns SET status='delivered' WHERE id=?").run(upload);
 expire();
 assert.throws(permit.authorize,/web_handoff_denied/);
 rotate();
 assert.throws(()=>handoffs.approve('rotated',later,[photo]),/web_handoff_denied/);
 assert.equal(db.prepare('SELECT count(*) AS n FROM web_handoff_consumed').get()?.n,0);
});

test('document excerpts use UTF-8 byte boundaries',()=>{
 assert.deepEqual(webHandoffExcerpt(Buffer.from('abc世界'),0,4),{excerpt:'abc',offset:0,next_offset:3});
 assert.throws(()=>webHandoffExcerpt(Buffer.from('abc世界'),4,4),/web_handoff_denied/);
});
