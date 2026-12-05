import {MAX_WEB_INPUT_HEADER,WEB_INPUT_CONTENT_TYPE} from '../frontend/attachment-wire.mjs';
import {WEB_INPUT_LIMITS} from '../../../core/agent/runtime/webchat-attachments.mjs';

export {WEB_INPUT_CONTENT_TYPE};
export const uploadFailure=(status,code,message)=>Object.assign(new Error(message),{status,code});
export const uploadDisabled=()=>uploadFailure(403,'WEBCHAT_ATTACHMENT_DISABLED','当前未连接到可受理附件的 Bernard 服务，未上传附件。');
const invalid=()=>uploadFailure(422,'WEBCHAT_ATTACHMENT_INVALID','附件格式或传输长度无效，整条消息未受理。');
const budget=()=>uploadFailure(413,'WEBCHAT_ATTACHMENT_LIMIT','每条最多 4 件、图片合计 4 MiB、单文档 4 MiB、整单 8 MiB，并限制图片像素和正文长度。');

export async function readWebInput(req){
  const length=Number(req.headers['content-length']);
  if(!Number.isSafeInteger(length)||length<=4||req.headers['content-encoding']!==undefined)throw invalid();
  if(length>WEB_INPUT_LIMITS.total+MAX_WEB_INPUT_HEADER+4)throw budget();
  const raw=Buffer.allocUnsafe(length);let received=0;
  const timer=setTimeout(()=>req.destroy(),15000);timer.unref();
  try{
    for await(const chunk of req){
      if(received+chunk.length>length)throw invalid();
      chunk.copy(raw,received);received+=chunk.length;
    }
  }finally{clearTimeout(timer);}
  if(received!==length)throw invalid();
  const headerLength=raw.readUInt32BE(0);
  if(headerLength<1||headerLength>MAX_WEB_INPUT_HEADER||headerLength+4>=length)throw invalid();
  let header;
  try{header=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw.subarray(4,4+headerLength)));}catch{throw invalid();}
  if(!header||typeof header!=='object'||Array.isArray(header)||Object.keys(header).some(key=>!['id','text','readingContext','readingSelection','files','webHandoff'].includes(key))||
    typeof header.text!=='string'||!Array.isArray(header.files)||header.files.length<1||header.files.length>WEB_INPUT_LIMITS.count)throw invalid();
  const text=header.text.trim();
  if(Buffer.byteLength(text)>8192||length-4-headerLength>WEB_INPUT_LIMITS.total)throw budget();
  let position=4+headerLength;
  const files=header.files.map(entry=>{
    if(!entry||typeof entry!=='object'||Object.keys(entry).sort().join(',')!=='name,size'||typeof entry.name!=='string'||
      !Number.isSafeInteger(entry.size)||entry.size<1||entry.size>length-position)throw invalid();
    if(entry.size>WEB_INPUT_LIMITS.document)throw budget();
    const bytes=raw.subarray(position,position+entry.size);position+=entry.size;
    return {name:entry.name,bytes};
  });
  if(position!==length)throw invalid();
  return {id:header.id,text,readingContext:header.readingContext,readingSelection:header.readingSelection,files,webHandoff:header.webHandoff};
}

export function uploadStoreFailure(error){
  if(error.message==='web_input_budget')return budget();
  if(error.message==='web_input_format'||error.message==='web_input_invalid')return uploadFailure(422,'WEBCHAT_ATTACHMENT_INVALID','只接受有效的静态 PNG/JPEG 和 UTF-8 TXT、Markdown 或 CSV；本条未受理。');
  if(error.message==='web_input_quota')return uploadFailure(429,'WEBCHAT_ATTACHMENT_QUOTA','附件存储达到上限。不会自动删除已受理附件，请检查本机存储。');
  return uploadFailure(422,'WEBCHAT_ATTACHMENT_STORE','本机附件暂存失败；整条消息未送交 Broker。');
}
