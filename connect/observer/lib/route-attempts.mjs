import {clipped,displayJSON,MAX_ITEMS} from './normalize.mjs';

const pick=(object,keys)=>Object.fromEntries(keys.filter(key=>typeof object?.[key]==='string'||typeof object?.[key]==='number').map(key=>[key,typeof object[key]==='string'?clipped(object[key]).text:object[key]]));
function planSummary(value){
  const result=pick(value,['question','summary','no_delivery_reason']);
  for(const key of ['actions','task_actions'])if(Array.isArray(value?.[key]))result[key]=value[key].slice(0,50).map(item=>pick(item,['op','task_id','title','instruction','cwd','executor']));
  if(Array.isArray(value?.deliveries))result.deliveries=value.deliveries.slice(0,50).map(item=>pick(item,['target_kind','target_id','target_revision','background','message','depends_on_action','reply_to_message_id']));
  if(value?.no_action&&typeof value.no_action==='object')result.no_action=pick(value.no_action,['kind','reason']);
  return result;
}
function outcome(message){
  let text='';
  const blocks=typeof message.content==='string'?[{type:'text',text:message.content}]:message.content;
  if(!Array.isArray(blocks)||blocks.length>128)return {status:'unknown',effect:'unknown',notice:'原生工具结果格式无法确认。'};
  for(const block of blocks){if(block?.type==='text'&&typeof block.text==='string')text+=(text?'\n':'')+block.text;if(text.length>262144)return {status:'unknown',effect:'unknown',notice:'原生工具结果超过解析预算。'};}
  let value;try{value=JSON.parse(text);}catch{return {status:'unknown',effect:'unknown',notice:'原生结果没有可确认的受理状态。'};}
  if(value?.accepted===true&&!message.isError)return {status:value.already_submitted===true?'already_accepted':'accepted',effect:'accepted'};
  if(value?.error&&typeof value.error==='object')return {status:value.error.effect==='none'?'rejected':'unknown',effect:value.error.effect==='none'?'none':'unknown',error:pick(value.error,['code','message'])};
  return {status:'unknown',effect:'unknown',notice:'未从原生结果确认执行效果；不推测为拒绝或受理。'};
}

/** Read-only projection of broker-owned tada_route results, paired by native call ID. */
export function normalizeRouteAttempts(entries){
  const attempts=[],calls=new Map();
  for(const entry of entries){
    if(entry.type!=='message')continue;
    const message=entry.message||{};
    if(message.role==='toolResult'){
      const call=calls.get(message.toolCallId);if(call&&!call.result){call.result=outcome(message);calls.delete(message.toolCallId);}continue;
    }
    if(message.role!=='assistant'||!Array.isArray(message.content))continue;
    if(message.content.length>128)throw Object.assign(Error('原生调用块超过读取上限。'),{code:'SESSION_ENTRY_LIMIT',status:422});
    for(const [index,block]of message.content.entries())if(block?.type==='toolCall'&&block.name==='tada_route'){
      if(attempts.length>=MAX_ITEMS)throw Object.assign(Error('原生校验尝试超过读取上限。'),{code:'SESSION_ENTRY_LIMIT',status:422});
      const attempt={id:`${entry.id}:${index}`,callId:typeof block.id==='string'?clipped(block.id,512).text:'',key:block.id,attempt:attempts.length+1,plan:planSummary(block.arguments),timestamp:entry.timestamp};
      attempts.push(attempt);if(typeof block.id==='string'&&block.id)calls.set(block.id,attempt);
    }
  }
  return attempts.map(item=>{
    const result=item.result||{status:'pending',effect:'unknown',notice:'原生调用尚未保存结果。'},text=displayJSON({attempt:item.attempt,tool_call_id:item.callId,...result,plan:item.plan});
    return {id:item.id,kind:'tool',title:`计划校验 · 第 ${item.attempt} 次`,toolName:'tada_route',status:result.status,timestamp:item.timestamp,text:text.text,truncated:text.truncated};
  });
}
