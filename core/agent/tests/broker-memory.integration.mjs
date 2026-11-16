// Synthetic 182 MiB history. Run explicitly; no account, credentials or real conversation.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,openSync,writeSync,closeSync,statSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {deliveryText} from '../runtime/team-receiver.ts';
const MiB=1024*1024;
test('182 MiB cold receipt batch stays bounded with 14 MiB records under a phone-sized heap limit',()=>{
 const root=mkdtempSync(join(tmpdir(),'broker-memory-')),file=join(root,'history.jsonl');
 const deliveries=[1,2].map(id=>({delivery_id:id,receiver_key:'team-delivery:'+id,background:'synthetic scope',message:'verified synthetic fact '+id,attachments:'[]',target_session:file}));
 const fd=openSync(file,'w');
 try{
  writeSync(fd,JSON.stringify({type:'session',version:3,id:'synthetic-memory-session',cwd:root})+'\n');
  const chunk=Buffer.alloc(64*1024,120);
  for(let i=1;i<=545;i++){
   const content=i===545?deliveryText(deliveries[0])+'\n'+deliveryText(deliveries[1]):i<=13?'__SYNTHETIC_PAYLOAD__':'small synthetic record';
   const record={type:'message',id:'entry-'+i,parentId:i===1?null:'entry-'+(i-1),message:{role:i===545?'user':'toolResult',toolCallId:'call-'+i,toolName:'synthetic',content:[{type:'text',text:content}],timestamp:1}};
   const line=JSON.stringify(record);
   if(i<=13){const [prefix,suffix]=line.split('__SYNTHETIC_PAYLOAD__');writeSync(fd,prefix);let remaining=14*MiB-Buffer.byteLength(prefix)-Buffer.byteLength(suffix);while(remaining){const size=Math.min(remaining,chunk.length);writeSync(fd,chunk,0,size);remaining-=size;}writeSync(fd,suffix+'\n');}
   else writeSync(fd,line+'\n');
  }
 }finally{closeSync(fd);}
 try{
  const receiver=new URL('../runtime/team-receiver.ts',import.meta.url).href,sdk=import.meta.resolve('@earendil-works/pi-coding-agent');
  const run=code=>{const p=spawnSync(process.execPath,['--max-old-space-size=896','--expose-gc','--experimental-strip-types','--input-type=module','-e',code],{encoding:'utf8',timeout:120000,maxBuffer:1024*1024});assert.equal(p.status,0,p.stderr);return JSON.parse(p.stdout);};
  const scanned=run(`import{NativeReceiptBatch}from${JSON.stringify(receiver)};import{getHeapStatistics}from'node:v8';const d=${JSON.stringify(deliveries)};const stats={scans:0,bytes:0,records:0,maxRecordBytes:0};const batch=new NativeReceiptBatch(d,stats);const a=batch.inspect(d[0]),b=batch.inspect(d[1]);if(a?.entry_id!=='entry-545'||b?.entry_id!=='entry-545')throw Error('receipt missing');console.log(JSON.stringify({...stats,heapLimit:getHeapStatistics().heap_size_limit,maxRSSKiB:process.resourceUsage().maxRSS,sessionId:a.session_id}));`);
  const sdkResident=run(`import{SessionManager}from${JSON.stringify(sdk)};const m=SessionManager.open(${JSON.stringify(file)});const branch=m.getBranch();global.gc();console.log(JSON.stringify({entries:branch.length,heapUsed:process.memoryUsage().heapUsed,maxRSSKiB:process.resourceUsage().maxRSS}));`);
  console.log(JSON.stringify({synthetic_history_bytes:statSync(file).size,streaming_receipt_batch:scanned,sdk_single_history_load:sdkResident}));
  assert.equal(scanned.scans,1);assert.equal(scanned.bytes,statSync(file).size);assert.equal(scanned.records,546);assert.equal(scanned.maxRecordBytes,14*MiB);assert(scanned.bytes>=182*MiB);
  assert(scanned.heapLimit<=1120*MiB);assert(scanned.peakObservedHeap<256*MiB);assert.equal(sdkResident.entries,545);assert(scanned.peakObservedHeap<sdkResident.heapUsed);
 }finally{rmSync(root,{recursive:true,force:true});}
});
