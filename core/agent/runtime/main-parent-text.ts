import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';

/** Pi 在 message_end 扩展返回后才保存条目；tool_execution_start 是执行前能取得稳定条目 ID 的边界。 */
export function installMainParentText(pi:ExtensionAPI,send:(entry:string,text:string)=>Promise<void>|void){
 let calls=new Set<string>(),pending:{id:string;text:string;session:string}|undefined;
 const reset=()=>{calls.clear();pending=undefined;};
 pi.on('before_agent_start',reset);
 pi.on('agent_settled',reset);
 pi.on('turn_end',(event,ctx)=>{
  const m=event.message;
  if(event.outcome==='completed'&&m.role==='assistant'&&m.stopReason==='stop'&&!m.content.some(b=>b.type==='toolCall')){
   const text=m.content.filter(b=>b.type==='text').map(b=>b.text).join('');
   if(text.trim())pending={id:event.messageEntryId,text,session:ctx.sessionManager.getSessionId()};
  }
 });
 // 同一 agentLoop 真正开始下一次推理后，前一条纯文本才确定不是最终答复。
 pi.on('context_with_system',async(_event,ctx)=>{
  const previous=pending;pending=undefined;
  if(!previous||previous.session!==ctx.sessionManager.getSessionId())return;
  const entries=ctx.sessionManager.buildSessionProjection().entries,index=entries.findLastIndex(e=>e.sourceEntry.id===previous.id);
  if(index<0||entries.slice(index+1).some(e=>e.messages.some(m=>m.role==='user'||m.role==='assistant')))return;
  const messages=entries[index].messages,m=messages[0];
  if(messages.length===1&&m.role==='assistant'&&m.stopReason==='stop'&&!m.content.some(b=>b.type==='toolCall')&&m.content.filter(b=>b.type==='text').map(b=>b.text).join('')===previous.text)await send(previous.id,previous.text);
 });
 pi.on('turn_start',()=>{calls=new Set();});
 pi.on('message_end',event=>{
  const m=event.message;
  if(m.role==='assistant')calls=new Set(m.stopReason==='toolUse'||m.stopReason==='stop'?m.content.filter(b=>b.type==='toolCall').map(b=>b.id):[]);
 });
 pi.on('tool_execution_start',async(event,ctx)=>{
  if(!calls.has(event.toolCallId))return;
  calls.clear();
  const entry=ctx.sessionManager.getBranch().findLast(e=>e.type==='message'&&e.message.role==='assistant');
  if(entry?.type!=='message'||entry.message.role!=='assistant')return;
  const m=entry.message;
  if(!['toolUse','stop'].includes(m.stopReason)||!m.content.some(b=>b.type==='toolCall'&&b.id===event.toolCallId))return;
  const text=m.content.filter(b=>b.type==='text').map(b=>b.text).join('');
  if(text.trim())await send(entry.id,text);
 });
 return {reset};
}
