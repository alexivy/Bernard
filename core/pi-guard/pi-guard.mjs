/** Model-bound projections only. Native Pi sessions and archived files remain intact. */
import { createHash } from 'node:crypto';
import { guardLog, checkRequest } from './transport-guard.mjs';
const hashes=new WeakMap();
const identity=b=>{let h=hashes.get(b);if(!h){h=createHash('sha256').update(b.mimeType||'').update('\0').update(b.data).digest('hex');hashes.set(b,h);}return h;};
const size=b=>Buffer.byteLength(b.data||'');
export function projectImages(messages,{imageBudget=24*1024*1024,retainBudget=16*1024*1024}={}){
 let lastAssistant=-1;messages.forEach((m,i)=>{if(m.role==='assistant'&&!['error','aborted'].includes(m.stopReason))lastAssistant=i;});
 let bytes=0,duplicates=0,evicted=0;const retained=new Map(),candidates=[];
 // Prefer the latest occurrence so an explicit reread remains visible, even
 // when an older copy has become eligible for removal from model context.
 messages.forEach((m,i)=>{if(m.role==='toolResult'&&Array.isArray(m.content))m.content.forEach((b,j)=>{if(b.type==='image'&&typeof b.data==='string')retained.set(identity(b),{i,j,call:m.toolCallId||'same image'});});});
 const projected=messages.map((m,i)=>{
  if(m.role!=='toolResult'||!Array.isArray(m.content))return m;
  const blocks=m.content.map((b,j)=>{
   if(b.type!=='image'||typeof b.data!=='string')return b;
   const sha=identity(b),winner=retained.get(sha);
   if(winner.i!==i||winner.j!==j){duplicates++;return {type:'text',text:`[图片编码SHA256 ${sha} 与本请求保留的工具结果 ${winner.call} 相同；共用该图片。当前帖子的作者、正文和引用关系仍须分别分析。]`};}
   bytes+=size(b);
   if(i<lastAssistant)candidates.push({i,b,sha});
   return b;
  });
  return {...m,content:blocks};
 });
 const before=bytes;
 if(bytes>imageBudget){
  for(const {i,b,sha} of candidates){
   if(bytes<=retainBudget)break;
   const index=projected[i].content.indexOf(b);if(index<0)continue;
   projected[i].content[index]={type:'text',text:`[先前已交给模型读取的图片编码SHA256 ${sha}；本轮不再次附带二进制。原始工具调用、文字分析和完整原生会话仍保留。需要核对视觉细节时，请按此前工具调用从原文件重新read，不猜测已移出图片的细节。]`};
   bytes-=size(b);evicted++;
  }
 }
 return {messages:projected,stats:{duplicates,evicted,image_bytes_before:before,image_bytes_after:bytes,pending_images_preserved:true}};
}
export default function installPiGuard(pi){
 pi.on('context',(event,ctx)=>{
  const p=projectImages(event.messages);
  if(p.stats.duplicates||p.stats.evicted)guardLog(ctx.sessionManager.getSessionId(),'context_projection',p.stats);
  return {messages:p.messages};
 });
 pi.on('before_provider_request',(event,ctx)=>{
  // The full cold-recovery payload is checked even when WS could send a delta.
  checkRequest(JSON.stringify(event.payload),ctx.sessionManager.getSessionId(),'planned_full');
 });
}
