import {withheldReply} from './public-reply-filter.mjs';
import {createWebInputStore} from './webchat-attachments.mjs';

const safe=value=>{try{return JSON.parse(String(value));}catch{return {};}};
const compare=(left,right)=>left.created-right.created||left.rowid-right.rowid||left.order-right.order;

/** Rebuild a contiguous range from the broker ledger. Browser text and attachment claims are never trusted. */
export function visibleWebchatRange(db,root,{route,subject,startMessageId,endMessageId,messageIds}){
 if(typeof route!=='string'||!route||!Array.isArray(messageIds)||!messageIds.length||messageIds.length>300)return null;
 const rows=db.prepare('SELECT rowid,* FROM main_turns WHERE route=? ORDER BY rowid DESC LIMIT 5000').all(route),items=[];
 const inputStore=createWebInputStore(root);
 for(const row of rows){
  const payload=safe(row.payload),created=Number(row.created);
  if(!Number.isSafeInteger(created)||created<0)continue;
  const subjectBound=payload.webSubject!==undefined;
  if(subjectBound&&payload.webSubject!==subject)continue;
  if(row.kind==='user'&&payload.type==='prompt'&&typeof payload.message==='string'&&payload.message){items.push({id:String(row.id),role:'user',text:payload.message,created,createdAt:new Date(created).toISOString(),rowid:Number(row.rowid),order:0});}
  else if(row.kind==='web_attachment'&&payload.type==='attachment_prompt'&&typeof payload.message==='string'){
   const images=[];
   if(payload.webSubject===subject&&typeof payload.webBatch==='string'&&Array.isArray(payload.webParts))for(let index=0;index<payload.webParts.length;index++){
    const part=payload.webParts[index];if(!['image/png','image/jpeg'].includes(part?.mime))continue;
    try{const file=inputStore.read(payload.webBatch,payload.webParts,index);images.push({id:`${row.id}:${index}`,name:file.part.name,mime:file.part.mime,bytes:file.bytes});}catch{}
   }
   items.push({id:String(row.id),role:'user',text:payload.message,created,createdAt:new Date(created).toISOString(),rowid:Number(row.rowid),order:0,...(images.length?{images}:{})});
  }
  if(Number.isSafeInteger(Number(row.approved))&&Number(row.approved)>0&&payload.decision?.send===true&&typeof payload.decision.message==='string'&&payload.decision.message&&
    (!['review','scheduled'].includes(String(row.kind))||!withheldReply(String(row.kind),payload.decision.message,payload.publicReplyVersion))){
   items.push({id:`assistant:${row.id}`,role:'assistant',text:payload.decision.message,created,createdAt:new Date(created).toISOString(),rowid:Number(row.rowid),order:1});
  }
  if(row.kind==='parent_text'&&row.status==='published'&&payload.webSubject===subject&&typeof payload.text==='string'&&payload.text)
   items.push({id:String(row.id),role:'assistant',text:payload.text,created,createdAt:new Date(created).toISOString(),rowid:Number(row.rowid),order:1});
 }
 items.sort(compare);
 const start=items.findIndex(item=>item.id===startMessageId),end=items.findIndex(item=>item.id===endMessageId);
 if(start<0||end<start)return null;
 const selected=items.slice(start,end+1);
 if(selected.length!==messageIds.length||selected.some((item,index)=>item.id!==messageIds[index]))return null;
 return {messages:selected.map(({rowid,order,created,...item})=>item)};
}
