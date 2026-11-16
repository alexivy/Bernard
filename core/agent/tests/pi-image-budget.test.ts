import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,statSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {ImageBudget,IMAGE_LIMITS,imageLimits,imageDimensions,budgetedRead,legacyImageInspector,type Limits} from '../runtime/pi-image-budget.ts';
import {preflightSession,RECORD_BYTES,SESSION_BYTES} from '../runtime/pi-session-budget.ts';
import {BranchProcess} from '../runtime/branch-process.ts';
import {NativeReceiptBatch} from '../runtime/team-receiver.ts';
import {png} from './fixtures/synthetic-png.ts';
const image=(raw:Buffer)=>({type:'image',data:raw.toString('base64'),mimeType:'image/png'});
function fixture(limits:Limits={...IMAGE_LIMITS}){const dir=mkdtempSync(join(process.env.TMPDIR!,'image-budget-'));return {dir,budget:new ImageBudget(dir,limits),close:()=>rmSync(dir,{recursive:true,force:true})};}
test('real preview encoding, content dedup, session-scoped references and bounded reread survive reopen',async()=>{
 const f=fixture();try{
  const source=png(128,80),one=await f.budget.transform({role:'toolResult',content:[image(source),image(source)],details:{nested:image(source)}});
  assert.equal(f.budget.assets.size,1);assert(!JSON.stringify(one).includes(source.toString('base64')));
  assert.equal(one.content[0].text,one.content[1].text);assert.equal(one.details.nested.text,one.content[0].text);
  const sha=[...f.budget.assets.keys()][0],a=f.budget.assets.get(sha)!;assert(a.previewBytes<=IMAGE_LIMITS.preview);
  const rebuilt=new ImageBudget(f.dir);assert.equal(rebuilt.assets.size,1);
  const projected=rebuilt.project([one,{...one,content:[one.content[0]]}]);
  assert.equal(projected.flatMap(m=>m.content).filter(b=>b.type==='image').length,1);
  assert(Buffer.byteLength(projected.flatMap(m=>m.content).find(b=>b.type==='image')!.data)<=IMAGE_LIMITS.request);
  assert.throws(()=>rebuilt.preview('f'.repeat(64)),/unknown/);
  const file=join(f.dir,sha+'.preview'),saved=readFileSync(file);saved[0]^=1;writeFileSync(file,saved);assert.throws(()=>rebuilt.preview(sha),/changed/);
 }finally{f.close();}
});
test('single, batch, cumulative and dimensions reject before unbounded decode; limits can only tighten',async()=>{
 assert.throws(()=>imageLimits('{"source":999999999}'),/config/);assert.throws(()=>imageLimits('{"unknown":1}'),/config/);
 const raw=png(32,24),limits={...IMAGE_LIMITS,source:raw.length,batch:raw.length*2,session:raw.length*2,display:16};
 const f=fixture(limits);try{
  await f.budget.transform([image(raw),image(raw)]);assert.equal(f.budget.assets.size,1);
  await assert.rejects(f.budget.transform([image(raw),image(raw),image(raw)]),/batch/);
  await assert.rejects(f.budget.transform(image(Buffer.concat([raw,Buffer.from([0])]))),/single/);
  const second=png(32,24,13);await f.budget.transform(image(second));
  await assert.rejects(f.budget.transform(image(png(32,24,19))),/session/);
  const bad=Buffer.from(raw);bad.writeUInt32BE(999999,16);await assert.rejects(f.budget.transform(image(bad)),/dimensions/);
  assert.deepEqual(imageDimensions(raw,'image/png'),[32,24]);
 }finally{f.close();}
});
test('preview accumulation and model projection use separate budgets',async()=>{
 const source=png(128,128),f=fixture({...IMAGE_LIMITS,previews:1});try{await assert.rejects(f.budget.transform(image(source)),/preview_session/);assert.equal(f.budget.assets.size,0);}finally{f.close();}
 const g=fixture({...IMAGE_LIMITS,request:1});try{const stored=await g.budget.transform({content:[image(source)]});assert.equal(g.budget.project([stored])[0].content.filter((b:any)=>b.type==='image').length,0);}finally{g.close();}
});
test('old history and a giant single native record fail before parsing and remain byte-for-byte intact',()=>{
 const f=fixture();try{
  const file=join(f.dir,'native.jsonl'),header=JSON.stringify({type:'session',version:3,id:'synthetic'})+'\n';
  writeFileSync(file,header+'{"type":"message","image":"'+'x'.repeat(RECORD_BYTES+1)+'"}\n');
  const size=statSync(file).size;assert.throws(()=>preflightSession(file),/record_budget/);
  assert.throws(()=>new NativeReceiptBatch().latestUser(file),/record_budget/);assert.equal(statSync(file).size,size);
  // Sparse synthetic file exercises the metadata-first file rejection.
  const fs=requireFs();fs.truncateSync(file,SESSION_BYTES+1);assert.throws(()=>preflightSession(file),/load_budget/);assert.throws(()=>new NativeReceiptBatch().latestUser(file),/file_budget/);
 }finally{f.close();}
});
import * as fs from 'node:fs';function requireFs(){return fs;}

test('native read operations reject unsupported/animated/oversized input before decode',()=>{
 const f=fixture();try{
  const file=join(f.dir,'input'),raw=png(32,24);writeFileSync(file,raw);
  assert.deepEqual(budgetedRead(file).raw,raw);
  assert.throws(()=>budgetedRead(file,{...IMAGE_LIMITS,source:raw.length-1}),/read_budget/);
  const huge=Buffer.from(raw);huge.writeUInt32BE(4097,16);writeFileSync(file,huge);assert.throws(()=>budgetedRead(file),/dimensions/);
  for(const prefix of ['GIF89a','BM']){writeFileSync(file,prefix+'x'.repeat(64));assert.throws(()=>budgetedRead(file),/format_unsupported/);}
  const animated=Buffer.concat([raw.subarray(0,33),Buffer.from([0,0,0,8]),Buffer.from('acTL'),Buffer.alloc(12),raw.subarray(33)]);
  writeFileSync(file,animated);assert.throws(()=>budgetedRead(file),/animation_unsupported/);
 }finally{f.close();}
});
test('legacy inline occurrences plus unique saved assets share the cumulative session budget',async()=>{
 const raw=png(32,24),limits={...IMAGE_LIMITS,session:raw.length*2},inspector=legacyImageInspector(limits);
 inspector.visit({content:[image(raw),image(raw)]});assert.equal(inspector.bytes(),raw.length*2);
 assert.throws(()=>inspector.visit(image(raw)),/session_budget/);
 const f=fixture(limits);try{await f.budget.transform(image(raw));assert.throws(()=>new ImageBudget(f.dir,limits,raw.length*2),/session_budget/);}finally{f.close();}
});
test('actual evidence child bounds large history and giant records; SDK resume preflight rejects before opening',async()=>{
 const instance=mkdtempSync(join(tmpdir(),'evidence-instance-')),root=mkdtempSync(join(instance,'evidence-'));
 const invoke=async(op:string,data:any)=>{const p=new BranchProcess({cwd:instance,env:{...process.env,BERNARD_RUN_ROOT:instance}});try{return await p.request(op,data);}finally{await p.stop();}};
 try{
  const file=join(root,'large.jsonl'),header=JSON.stringify({type:'session',version:3,id:'synthetic'})+'\n';
  const records=[header];for(let i=0;i<48;i++)records.push(JSON.stringify({type:'message',id:'e'+i,parentId:i?'e'+(i-1):null,message:{role:i===47?'user':'toolResult',content:[{type:'text',text:'x'.repeat(256*1024)}]}})+'\n');
  writeFileSync(file,records.join(''));
  const evidence=await invoke('evidence',{file,deliveries:[]});assert.equal(evidence.latest.entry_id,'e47');assert(Buffer.byteLength(JSON.stringify(evidence))<1024);
  writeFileSync(file,header+'x'.repeat(RECORD_BYTES+1));
  await assert.rejects(invoke('evidence',{file,deliveries:[]}),/team_session_record_budget/);
  await assert.rejects(invoke('initialize',{oldFile:file}),/pi_session_record_budget/);
  fs.truncateSync(file,SESSION_BYTES+1);
  await assert.rejects(invoke('evidence',{file,deliveries:[]}),/team_session_file_budget/);
  await assert.rejects(invoke('initialize',{oldFile:file}),/pi_session_load_budget/);
  await assert.rejects(invoke('evidence',{file:join(tmpdir(),'outside.jsonl'),deliveries:[]}),/pi_session_outside_instance/);
 }finally{rmSync(instance,{recursive:true,force:true});}
});

test('asset directories and manifest links cannot redirect image references outside the session',()=>{
 const f=fixture();try{
  const other=join(f.dir,'other');fs.mkdirSync(other);writeFileSync(join(other,'manifest.json'),'[]');
  const linked=join(f.dir,'linked');fs.symlinkSync(other,linked);assert.throws(()=>new ImageBudget(linked),/assets_symlink/);
  fs.symlinkSync(join(other,'manifest.json'),join(f.dir,'manifest.json'));assert.throws(()=>new ImageBudget(f.dir),/manifest_symlink/);
 }finally{f.close();}
});
