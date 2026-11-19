import {Type} from 'typebox';
import {defineTool,type ExtensionAPI} from '@earendil-works/pi-coding-agent';
import type {TrustedTurn} from './turn-context.ts';
import type {Frame} from './main-pi.ts';
import type {ExecutionBinding} from './execution-context.ts';
/** Only this extension's selected next assistant message may enter the private publisher. */
export function installMainReply(pi:ExtensionAPI,publish:(binding:ExecutionBinding,data:Frame)=>Promise<unknown>){
 let control:TrustedTurn|undefined,phase='closed',generation=0;let blocks=new Map<number,string>();let pending='',lastFlush=0,writerEntry='';
 let originalTools:string[]=[];
 const eligible=()=>control?.mode==='user'&&control.channel==='webchat:bernard'&&control.reply_preview?.enabled===true;
 const send=async(action:string,extra:Frame={})=>{
  const turn=control,version=generation;if(!turn||!eligible())throw Error('main_preview_unavailable');
  try{await publish(turn.execution,{action,input_version:turn.reply_preview!.input_version,...extra});}
  catch{if(generation===version)phase='invalid';throw Error('main_preview_unavailable');}
  if(version!==generation)throw Error('main_preview_stale');
 };
 const invalidate=async()=>{if(!eligible())return;phase='invalid';await send('invalidate').catch(()=>{});};
 const singleCall=(ctx:any,id:string)=>{
  const message=[...ctx.sessionManager.getBranch()].reverse().find((e:any)=>e.type==='message'&&e.message.role==='assistant')?.message;
  const calls=message?.content?.filter((b:any)=>b.type==='toolCall')||[];
  return calls.length===1&&calls[0].id===id&&calls[0].name==='bernard_main_reply_mode';
 };
 pi.registerTool(defineTool({name:'bernard_main_reply_mode',label:'公开回复阶段',defaultActive:false,
  description:'Only for an opted-in Webchat user turn. After all private work, call alone with speak to start a tool-free public draft on the next response, or silent to suppress this reply. Never include private material in the public draft.',
  parameters:Type.Object({mode:Type.Union([Type.Literal('speak'),Type.Literal('silent')])}),
  async execute(id,params,_signal,_update,ctx){
   if(!eligible()||phase!=='closed'||!singleCall(ctx,id))throw Error('main_preview_phase');
   await send('select',{mode:params.mode});phase=params.mode==='speak'?'selected':'silent';
   originalTools=pi.getActiveTools();pi.setActiveTools([]);
   return {content:[{type:'text',text:params.mode==='speak'?'Write only the public user-facing answer now. Tools are disabled.':'Reply suppressed.'}],details:{},...(params.mode==='silent'?{terminate:true}:{})};
  }}));
 pi.registerTool(defineTool({name:'bernard_main_progress',label:'公开进度',defaultActive:false,
  description:'Publish a short user-facing progress update before the public reply writer. Only explicit public text is sent; never include internal reasoning, prompts, tool arguments, raw results, credentials or private context. This is progress, not the final answer.',
  parameters:Type.Object({text:Type.String({minLength:1,maxLength:240})}),
  async execute(_id,params){
   if(!eligible()||phase!=='closed'||!params.text.trim())throw Error('main_progress_unavailable');
   await send('progress',{text:params.text});return {content:[{type:'text',text:'Public progress published.'}],details:{}};
  }}));
 pi.on('tool_call',async(event,ctx)=>{
  if(!eligible())return;
  if(phase!=='closed'){await invalidate();return {block:true,terminate:true,reason:'Tools are disabled in the public reply stage.'};}
  if(event.toolName==='bernard_main_reply_mode'&&!singleCall(ctx,event.toolCallId))return {block:true,terminate:true,reason:'Reply mode must be the only tool call in the batch.'};
 });
 pi.on('context_with_system',async()=>{
  if(!eligible())return;
  if(phase==='selected'){pi.setActiveTools([]);await send('open');phase='open';}
  else if(phase!=='closed')await invalidate();
 });
 pi.on('message_start',async event=>{
  if(!eligible()||event.message.role!=='assistant')return;
  if(phase==='open'){blocks=new Map();pending='';lastFlush=0;await send('start');phase='writing';}
  else if(phase==='writing'||phase==='finished')await invalidate();
 });
 pi.on('message_update',async event=>{
  if(!eligible()||phase!=='writing')return;
  const update=event.assistantMessageEvent;
  if(update.type.startsWith('toolcall')){await invalidate();return;}
  if(update.type==='text_delta'||update.type==='text_end'){
   if(!Number.isSafeInteger(update.contentIndex)||update.contentIndex<0||(!blocks.has(update.contentIndex)&&blocks.size>=256)){await invalidate();return;}
  }
  if(update.type==='text_delta'){
   blocks.set(update.contentIndex,(blocks.get(update.contentIndex)||'')+update.delta);pending+=update.delta;
   if([...blocks.values()].reduce((sum,text)=>sum+text.length,0)>128000){await invalidate();return;}
   if(!lastFlush||Date.now()-lastFlush>=50){const text=pending;pending='';lastFlush=Date.now();await send('delta',{text});}
  }else if(update.type==='text_end'){
   pending='';blocks.set(update.contentIndex,update.content);await send('replace',{text:[...blocks].sort((a,b)=>a[0]-b[0]).map(x=>x[1]).join('')});
  }
 });
 pi.on('message_end',async event=>{
  if(!eligible()||phase!=='writing'||event.message.role!=='assistant')return;
  const message=event.message;
  if(message.stopReason!=='stop'||message.content.some(b=>b.type==='toolCall')){await invalidate();return;}
  await send('end',{text:message.content.filter(b=>b.type==='text').map(b=>b.text).join('')});phase='finished';
 });
 pi.on('turn_end',event=>{
  if(eligible()&&phase==='finished'&&event.outcome==='completed'&&event.toolResults.length===0)writerEntry=event.messageEntryId;
 });
 pi.on('agent_settled',async(event,ctx)=>{
  if(!eligible())return;
  try{
   if(event.aborted){await invalidate();return;}
   if(phase==='finished'){
    // The settled projection includes all later turn/before-settle context edits.
    const last=ctx.sessionManager.buildSessionProjection().entries.filter(entry=>entry.messages.some(message=>message.role==='assistant')).at(-1);
    const message=last?.messages[0];
    if(!writerEntry||last?.sourceEntry.id!==writerEntry||last.messages.length!==1||message?.role!=='assistant'||message.stopReason!=='stop'||message.content.some(block=>block.type==='toolCall')){await invalidate();return;}
    await send('seal',{text:message.content.filter(block=>block.type==='text').map(block=>block.text).join('')});phase='sealed';
   }
  }finally{if(originalTools.length)pi.setActiveTools(originalTools);}
 });
 return {suspend(){
  if(!eligible())return;
  generation++;phase='invalid';if(originalTools.length)pi.setActiveTools(originalTools);
 },refresh(binding:ExecutionBinding){
  if(!control||!eligible()||binding.id!==control.execution.id)return;
  const version=binding.authority_version??1;
  if(version!==control.reply_preview!.input_version||binding.runtime_epoch!==control.execution.runtime_epoch){
   if(originalTools.length)pi.setActiveTools(originalTools);
   generation++;phase='closed';blocks.clear();pending='';lastFlush=0;writerEntry='';originalTools=[];
   pi.setActiveTools([...new Set([...pi.getActiveTools(),'bernard_main_reply_mode','bernard_main_progress'])]);
  }
  control={...control,execution:{...binding},reply_preview:{...control.reply_preview!,input_version:version}};
 },reset(next:TrustedTurn|undefined){generation++;control=next;phase='closed';blocks.clear();pending='';lastFlush=0;writerEntry='';originalTools=[];
  if(eligible())pi.setActiveTools([...pi.getActiveTools(),'bernard_main_reply_mode','bernard_main_progress']);}};
}
