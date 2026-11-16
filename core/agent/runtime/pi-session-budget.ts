import {openSync,readSync,closeSync,fstatSync,realpathSync,statSync} from 'node:fs';
import {resolve,sep} from 'node:path';
export const SESSION_BYTES=32*1024*1024,RECORD_BYTES=2*1024*1024,SESSION_RECORDS=100000;
export function sessionPath(file:string,root=process.env.BERNARD_RUN_ROOT||''){
 if(!root||file.length>4096||!resolve(file).startsWith(resolve(root)+sep)||!realpathSync(file).startsWith(realpathSync(root)+sep))throw Error('pi_session_outside_instance');
 if(!statSync(file).isFile())throw Error('pi_session_not_regular');return file;
}
/** Preflight without JSON.parse or joining records. Old files are never rewritten. */
export function preflightSession(file:string,visit?:(entry:any)=>void){
 const fd=openSync(file,'r');try{
  const before=fstatSync(fd);if(!before.isFile()||before.size>SESSION_BYTES)throw Error('pi_session_load_budget: 会话超过32MiB；保留原历史，请显式新建事项或经审阅离线处理。');
  const buffer=Buffer.allocUnsafe(64*1024);let bytes=0,line=0,records=0;let parts:Buffer[]=[];
  const record=()=>{if(visit&&parts.length){visit(JSON.parse(Buffer.concat(parts).toString('utf8')));parts=[];}};
  for(;;){const count=readSync(fd,buffer,0,buffer.length,null);if(!count)break;bytes+=count;if(bytes>SESSION_BYTES)throw Error('pi_session_load_budget');
   let start=0;for(let i=0;i<count;i++){if(buffer[i]===10){if(++records>SESSION_RECORDS)throw Error('pi_session_record_count_budget');if(visit)parts.push(Buffer.from(buffer.subarray(start,i)));record();start=i+1;line=0;}else if(++line>RECORD_BYTES)throw Error('pi_session_record_budget: 单条历史超过2MiB；原记录保留，请经审阅离线处理。');}if(visit&&start<count)parts.push(Buffer.from(buffer.subarray(start,count)));
  }
  if(line&&++records>SESSION_RECORDS)throw Error('pi_session_record_count_budget');record();
  const pathStat=statSync(file);if(pathStat.dev!==before.dev||pathStat.ino!==before.ino||pathStat.size!==before.size||pathStat.mtimeMs!==before.mtimeMs||pathStat.ctimeMs!==before.ctimeMs)throw Error('pi_session_changed_during_preflight');
  const after=fstatSync(fd);if(before.size!==after.size||before.mtimeMs!==after.mtimeMs||before.ctimeMs!==after.ctimeMs)throw Error('pi_session_changed_during_preflight');
  return {bytes,records};
 }finally{closeSync(fd);}
}

/** Fixed allocation from fd metadata; concurrent growth cannot enlarge a read. */
export function boundedRead(file:string,maxBytes:number,headerLimit?:(head:Buffer)=>number){
 const fd=openSync(file,'r');try{
  const before=fstatSync(fd);if(!before.isFile())throw Error('pi_file_read_budget');
  if(headerLimit){const head=Buffer.alloc(32);const count=readSync(fd,head,0,32,0);maxBytes=Math.min(maxBytes,headerLimit(head.subarray(0,count)));}
  if(before.size>maxBytes)throw Error('pi_file_read_budget');
  const buffer=Buffer.alloc(before.size);let offset=0;while(offset<buffer.length){const n=readSync(fd,buffer,offset,buffer.length-offset,offset);if(!n)break;offset+=n;}
  const after=fstatSync(fd);if(offset!==buffer.length||before.size!==after.size||before.mtimeMs!==after.mtimeMs||before.ctimeMs!==after.ctimeMs)throw Error('pi_file_changed_during_read');return buffer;
 }finally{closeSync(fd);}
}
