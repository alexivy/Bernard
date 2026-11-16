import {createHash,randomUUID} from 'node:crypto';
import {join,basename} from 'node:path';
import {readFileSync,realpathSync,statSync,mkdirSync,writeFileSync,renameSync} from 'node:fs';
import {isAbsolute,relative} from 'node:path';

// Text limits count JavaScript UTF-16 code units; files count bytes.
export const NOTICE_TEXT_LIMIT=128000;
export const RETRY_LIMIT=5;
export const retryDelay=(attempt:number)=>Math.min(30000,1000*2**(attempt-1));
export class NoticeError extends Error {}
export function validateNoticeText(message:unknown):asserts message is string{
 if(typeof message!=='string'||!message.trim()||message.length>NOTICE_TEXT_LIMIT)throw new NoticeError(`notice_text_requires_1_to_${NOTICE_TEXT_LIMIT}_UTF16_units`);
}
export function inspectAttachments(input:any,root:string){
 if(!Array.isArray(input)||input.length>8)throw new NoticeError('too_many_or_invalid_attachments');
 let total=0;
 return input.map((a:any)=>{
  if(!a||!['image','file'].includes(a.kind)||typeof a.path!=='string'||!isAbsolute(a.path)||a.name!==undefined&&(typeof a.name!=='string'||a.name.length>255))throw new NoticeError('invalid_attachment');
  const path=realpathSync(a.path),rel=relative(realpathSync(root),path),info=statSync(path);
  if(rel==='..'||rel.startsWith('../')||isAbsolute(rel)||!info.isFile()||info.size>32*1024*1024)throw new NoticeError('attachment_outside_root_or_too_large');
  const bytes=readFileSync(path);total+=bytes.length;if(bytes.length>32*1024*1024||total>64*1024*1024)throw new NoticeError('attachments_too_large');
  const mime=bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))?'image/png':bytes[0]===255&&bytes[1]===216?'image/jpeg':bytes.subarray(0,3).toString()==='GIF'?'image/gif':bytes.subarray(0,4).toString()==='RIFF'&&bytes.subarray(8,12).toString()==='WEBP'?'image/webp':'application/octet-stream';
  if(a.kind==='image'&&!mime.startsWith('image/'))throw new NoticeError('invalid_image_content');
  return {a,path,bytes,mime};
 });
}
export function permanentNoticeError(error:unknown){
 return error instanceof NoticeError||error instanceof SyntaxError||['ENOENT','ENOTDIR','EACCES','EPERM','ELOOP','ENAMETOOLONG'].includes(String((error as any)?.code));
}

/** Immutable, registered material references; model output may select IDs only. */
export function snapshotAttachments(input:any[],root:string,directory:string){
 return inspectAttachments(input,root).map(({a,path,bytes,mime})=>{
  mkdirSync(directory,{recursive:true,mode:0o700});
  const hash=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
  const sha256=hash(bytes),name=basename(a.name||path),id=hash(a.kind+'\0'+name+'\0'+sha256),target=join(directory,id),temp=target+'.'+randomUUID();
  writeFileSync(temp,bytes,{mode:0o600});renameSync(temp,target);return {id,kind:a.kind,name,mime,path:target,sha256};
 });
}
