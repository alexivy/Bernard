import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';
import type {TrustedTurn} from './turn-context.ts';
import type {Frame} from './main-pi.ts';
import type {ExecutionBinding} from './execution-context.ts';
import {NOTICE_TEXT_LIMIT} from './notice-contract.ts';
import {installMainParentText} from './main-parent-text.ts';

/** 中间消息与最终交付独立；工具、思考、未结束的流片段都不是正文。 */
export function installMainReply(pi:ExtensionAPI,publish:(binding:ExecutionBinding,data:Frame,control:{deadlineAt:number})=>Promise<unknown>){
 let execution:ExecutionBinding|undefined,version=1,final:{entry:string;text:string}|undefined;
 const interim=installMainParentText(pi,async(entry,text)=>{
  if(execution)await publish(execution,{action:'parent_text',input_version:version,entry,text},{deadlineAt:Date.now()+10000});
 });
 pi.on('turn_start',()=>{final=undefined;});
 pi.on('turn_end',event=>{
  final=undefined;
  const m=event.message;
  if(!execution||event.outcome!=='completed'||event.continue||event.entries.length||event.context.pendingMessages.length||event.toolResults.length||m.role!=='assistant'||m.stopReason!=='stop'||m.content.some(b=>b.type==='toolCall'))return;
  const text=m.content.filter(b=>b.type==='text').map(b=>b.text).join('');
  if(text.length<=NOTICE_TEXT_LIMIT)final={entry:event.messageEntryId,text};
 });
 pi.on('agent_settled',async(event,ctx)=>{
  if(!execution)return;
  const candidate=final;final=undefined;
  const last=ctx.sessionManager.buildSessionProjection().entries.filter(e=>e.messages.some(m=>m.role==='assistant')).at(-1);
  const m=last?.sourceEntry.type==='message'?last.sourceEntry.message:undefined;
  const attested=!event.aborted&&candidate&&last?.sourceEntry.id===candidate.entry&&last.messages.length===1&&m?.role==='assistant'&&m.stopReason==='stop'&&!m.content.some(b=>b.type==='toolCall')&&m.content.filter(b=>b.type==='text').map(b=>b.text).join('')===candidate.text;
  await publish(execution,{input_version:version,...(attested?{action:'seal_final',...candidate}:{action:'invalidate'})},{deadlineAt:Date.now()+10000});
 });
 return {suspend(){final=undefined;interim.reset();},refresh(binding:ExecutionBinding){
  if(!execution||execution.id!==binding.id)return;
  const next=binding.authority_version??1;
  if(next!==version||execution.runtime_epoch!==binding.runtime_epoch){final=undefined;interim.reset();}
  execution={...binding};version=next;
 },reset(next:TrustedTurn|undefined){final=undefined;interim.reset();execution=next?.reply_control?.required?next.execution:undefined;version=next?.reply_control?.input_version??1;}};
}
