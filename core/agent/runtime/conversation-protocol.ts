/** Versioned frontend contract. Native executor frames stay behind this boundary. */
import type {Frame} from './main-pi.ts';

export function conversationCommand(frame:Frame):Frame{
 const p=frame.params||{};
 const types:Record<string,string>={state:'get_state',submit:'prompt',submit_attachments:'attachment_prompt',documents:'documents',message_request:'message_request',cancel:'abort',branch_activity:'branch_activity',respond:'extension_ui_response',commands:'get_commands',models:'get_available_models',stats:'get_session_stats'};
 const type=types[frame.method]||'unsupported';
 return {...p,id:frame.id,type,...(type==='prompt'?{message:p.text,images:p.images||[]}:{}),
  ...(type==='extension_ui_response'?{id:p.interaction_id}:{}),_requestId:frame.id,_method:frame.method};
}

export function conversationFrame(frame:Frame):Frame{
 if(frame.type==='response'){
  let data=frame.data||{};
  if(frame.command==='get_state')data={conversation_id:data.sessionId,busy:!!data.isStreaming,model:data.model,thinking_level:data.thinkingLevel};
  return {kind:'response',id:frame.id,ok:frame.success,...(frame.success?{data}:{error:frame.error})};
 }
 if(frame.type==='parent_text')return {kind:'event',event:'assistant.commentary',message_id:frame.message_id,text:frame.text};
 if(frame.type==='agent_start')return {kind:'event',event:'turn.started'};
 if(frame.type==='agent_settled')return {kind:'event',event:'turn.settled'};
 if(frame.type==='message_update'&&frame.assistantMessageEvent?.type==='text_delta')return {kind:'event',event:'assistant.delta',text:frame.assistantMessageEvent?.delta||''};
 if(frame.type==='extension_ui_request'){
  const {type,id,method,...detail}=frame;return {kind:'event',event:'interaction.requested',interaction_id:id,interaction:method,detail};
 }
 if(!['agent_end'].includes(String(frame.type)))return {kind:'event',event:'ignored'};
 const message=frame.messages?.filter((m:Frame)=>m.role==='assistant').at(-1);
 return {kind:'event',event:'assistant.completed',text:(message?.content||[]).filter((b:Frame)=>b.type==='text').map((b:Frame)=>b.text).join(''),
  failed:['error','aborted'].includes(message?.stopReason),error:message?.errorMessage,usage:message?.usage};
}
