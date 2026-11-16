import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,appendFileSync,renameSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {NativeReceiptBatch,deliveryText,inspectDelivery,inspectLegacyMain} from '../runtime/team-receiver.ts';
const header={type:'session',version:3,id:'synthetic-session',cwd:'/synthetic'};
const entry=(id:string,parentId:string|null,role:string,content:any)=>({type:'message',id,parentId,message:{role,content},timestamp:'2026-10-31T00:00:00Z'});
function fixture(){const root=mkdtempSync(join(tmpdir(),'team-evidence-')),file=join(root,'session.jsonl');const d=(id:number)=>({delivery_id:id,receiver_key:'team-delivery:'+id,background:'synthetic scope',message:'verified fact '+id,attachments:'[]',target_session:file});return {file,d,write:(records:any[])=>writeFileSync(file,records.map(r=>JSON.stringify(r)).join('\n')+'\n')};}
const stats=()=>({scans:0,bytes:0,records:0,maxRecordBytes:0});
test('one cold batch validates a session once for multiple receipts, latest user and legacy facts',()=>{
 const f=fixture(),one=f.d(1),two=f.d(2),facts={kind:'question',message:'legacy fact',attachments:[]};
 f.write([header,entry('first',null,'user',deliveryText(one)+'\n'+deliveryText(two)),entry('legacy','first','user','[BERNARD_MAIN_EVENT]\nold rules\n'+JSON.stringify(facts))]);
 const counts=stats(),batch=new NativeReceiptBatch([one,two],counts);
 assert.equal(batch.inspect(one)?.entry_id,'first');assert.equal(batch.inspect(two)?.entry_id,'first');assert.equal(batch.latestUser(f.file).entry_id,'legacy');
 assert.equal(batch.legacy({file:f.file,ctx:{session_id:header.id,turn_id:'legacy',prompt_status:'ready'},notice:facts})?.entry_id,'legacy');
 assert.equal(counts.scans,1);assert.equal(counts.records,3);assert.equal(counts.bytes,statSync(f.file).size);
});
test('exact user envelope and final active ancestry are required; quotes, fragments and other roles cannot ACK',()=>{
 const f=fixture(),d=f.d(1);
 f.write([header,entry('root',null,'user','initial'),entry('side','root','user',deliveryText(d)),entry('active','root','assistant',deliveryText(d)),entry('quote','active','user',JSON.stringify({quote:deliveryText(d)})),entry('partial','quote','user',deliveryText(d).slice(0,-5))]);
 assert.equal(inspectDelivery(d),undefined);
 appendFileSync(f.file,JSON.stringify(entry('exact','partial','user','prefix\n'+deliveryText(d)+'\nsuffix'))+'\n');assert.equal(inspectDelivery(d)?.entry_id,'exact');
});
test('replacement, append, same-size rewrite, truncation and branch switch invalidate a batch',()=>{
 const f=fixture(),d=f.d(1),counts=stats();f.write([header,entry('root',null,'user','initial'),entry('ack','root','user',deliveryText(d))]);
 const batch=new NativeReceiptBatch([d],counts);assert.equal(batch.inspect(d)?.entry_id,'ack');
 appendFileSync(f.file,JSON.stringify(entry('fork','root','user','other active branch'))+'\n');assert.equal(batch.inspect(d),undefined);
 const replacement=f.file+'.new';writeFileSync(replacement,JSON.stringify(header)+'\n'+JSON.stringify(entry('replacement',null,'user','other session data'))+'\n');renameSync(replacement,f.file);assert.equal(batch.inspect(d),undefined);
 f.write([header,entry('root',null,'user',deliveryText(d))]);assert.equal(batch.inspect(d)?.entry_id,'root');
 // Equal byte count, different content and mtime/ctime: never reuse the old ACK.
 f.write([header,entry('root',null,'user',deliveryText(d).replace('verified','modified'))]);assert.equal(batch.inspect(d),undefined);
 writeFileSync(f.file,'{"type":"session"');assert.throws(()=>batch.inspect(d),/team_session_record_invalid/);
 assert(counts.scans>=6);
});
test('malformed records, invalid headers, duplicate IDs and invalid parent graphs are rejected',()=>{
 const f=fixture(),d=f.d(1);
 for(const records of [[{...header,version:2}], [header,entry('dup',null,'user',deliveryText(d)),entry('dup',null,'assistant','duplicate')],
  [header,entry('orphan','missing','user',deliveryText(d))],[header,entry('self','self','user',deliveryText(d))],
  [header,entry('first',null,'user','ok'),{...header,id:'second-header',parentId:'first'}]]){
  f.write(records);assert.throws(()=>inspectDelivery(d));
 }
 f.write([header,entry('ack',null,'user',deliveryText(d))]);appendFileSync(f.file,'{"truncated":');assert.throws(()=>inspectDelivery(d));
 writeFileSync(f.file,'');assert.throws(()=>inspectDelivery(d),/empty/);
});
test('a failed cold scan is shared within the batch and repaired evidence is rechecked',()=>{
 const f=fixture(),one=f.d(1),two=f.d(2),counts=stats();writeFileSync(f.file,'{"broken"');const batch=new NativeReceiptBatch([one,two],counts);
 assert.throws(()=>batch.inspect(one));assert.throws(()=>batch.inspect(two));assert.equal(counts.scans,1);
 f.write([header,entry('ack',null,'user',deliveryText(one)+'\n'+deliveryText(two))]);assert(batch.inspect(one));assert(batch.inspect(two));assert.equal(counts.scans,2);
});
test('legacy facts still require ready native turn, matching identity and exact facts on the current branch',()=>{
 const f=fixture(),facts={kind:'question',task_id:'synthetic-task',message:'fact',attachments:[]};f.write([header,entry('legacy',null,'user','[BERNARD_MAIN_EVENT]\nrules\n'+JSON.stringify(facts))]);
 const ctx={session_id:header.id,turn_id:'legacy',prompt_status:'ready'};assert(inspectLegacyMain(f.file,ctx,facts));
 assert.equal(inspectLegacyMain(f.file,{...ctx,session_id:'other'},facts),undefined);assert.equal(inspectLegacyMain(f.file,{...ctx,prompt_status:'pending'},facts),undefined);
 assert.equal(inspectLegacyMain(f.file,ctx,{...facts,message:'other'}),undefined);
});

test('a native append during scanning is transient and the next stable snapshot can recover the receipt',()=>{
 const f=fixture(),d=f.d(1);f.write([header,entry('ack',null,'user',deliveryText(d))]);
 let records=0,appended=false;
 const counts={scans:0,bytes:0,maxRecordBytes:0,get records(){return records;},set records(value:number){records=value;if(value===2&&!appended){appended=true;appendFileSync(f.file,JSON.stringify(entry('native-append','ack','assistant','completed'))+'\n');}}};
 const batch=new NativeReceiptBatch([d],counts);assert.throws(()=>batch.inspect(d),/team_session_changed_during_scan/);
 assert.equal(batch.inspect(d)?.entry_id,'ack');assert.equal(counts.scans,2);
});
