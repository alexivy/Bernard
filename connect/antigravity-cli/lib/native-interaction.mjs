/** Native ACP permission requests remain bound to the running ACP host call.
 * Only the broker's authenticated front response resolves them; model text
 * never acts as an approval. */
const object=value=>value&&typeof value==='object'&&!Array.isArray(value);
const cancelled=()=>({outcome:{outcome:'cancelled'}});
const scalar=value=>value===null?'null':typeof value==='string'?value:typeof value==='boolean'||typeof value==='number'&&Number.isFinite(value)?String(value):undefined;

function findOption(options,kinds){
  for(const kind of kinds){
    const hit=options.find(item=>item.kind===kind);
    if(hit)return hit.optionId;
  }
  return undefined;
}

function normalizeOptions(options){
  if(!Array.isArray(options))return [];
  return options.filter(item=>object(item)&&typeof item.optionId==='string'&&item.optionId.trim())
    .map(item=>({optionId:item.optionId.trim(),name:typeof item.name==='string'&&item.name.trim()?item.name.trim():item.optionId.trim(),kind:typeof item.kind==='string'?item.kind:''}));
}

export function isPlanRequest(request){
  const toolCall=object(request?.toolCall)?request.toolCall:{};
  const toolName=String(request?.toolName||toolCall.title||toolCall.toolName||toolCall.name||'');
  return /^(?:ExitPlanMode|exit_plan_mode|plan_confirmation)$/i.test(toolName)||toolCall.kind==='plan';
}

export function isQuestionRequest(request){
  const toolCall=object(request?.toolCall)?request.toolCall:{};
  const toolName=String(request?.toolName||toolCall.title||toolCall.toolName||toolCall.name||'');
  return /^(?:AskUserQuestion|ask_question|ask_user)$/i.test(toolName)||toolCall.kind==='question';
}

export async function nativeInteraction({interactions,job,sessionRef,request,signal,messageContext,onPlanStop}){
  const options=normalizeOptions(request?.options);
  const rejectId=findOption(options,['reject_once','reject_always']);
  const allowId=findOption(options,['allow_once','allow_always']);
  const denyOutcome=()=>rejectId?{outcome:{outcome:'selected',optionId:rejectId}}:cancelled();
  if(!interactions?.request)return denyOutcome();
  const toolCall=object(request?.toolCall)?request.toolCall:{};
  const toolName=String(request?.toolName||toolCall.title||toolCall.toolName||toolCall.name||'native_tool');
  const input=object(request?.input)?request.input:object(toolCall.rawInput)?toolCall.rawInput:{};
  const common={executor:'antigravity-cli',sessionRef,nativeRequestId:String(request?.requestId||toolCall.toolCallId||'acp-permission'),signal,
    payload:{toolName,input,toolCall,options},...(messageContext?{messageContext}:{})};

  if(isPlanRequest(request)){
    const text=typeof input.plan==='string'&&input.plan.trim()?input.plan:
      typeof toolCall.description==='string'&&toolCall.description.trim()?toolCall.description:
      '原生 Antigravity 已完成规划，计划正文未随请求提供，请在原生会话中查看。';
    const reply=await interactions.request(job,{...common,kind:'plan',summary:text,
      choices:[{id:'implement',label:'确认实施此计划'},{id:'stop',label:'仅保留计划，不实施'}]});
    if(reply.decision==='stop'){onPlanStop?.(text);return denyOutcome();}
    if(reply.decision!=='implement')return denyOutcome();
    return allowId?{outcome:{outcome:'selected',optionId:allowId}}:cancelled();
  }

  if(isQuestionRequest(request)){
    const rawOptions=Array.isArray(input.options)?input.options:options.map(item=>({label:item.name,optionId:item.optionId}));
    const choices=rawOptions.slice(0,32).map((item,index)=>({id:`o${index+1}`,label:String(item.label||item.name||item)}));
    const question=typeof input.question==='string'&&input.question.trim()?input.question:
      typeof toolCall.title==='string'&&toolCall.title.trim()?toolCall.title:'原生 Antigravity 请求用户输入';
    const reply=await interactions.request(job,{...common,kind:'input',summary:question,
      choices:[...choices,{id:'answer',label:'填写其他答案'},{id:'deny',label:'暂不回答'}]});
    if(reply.decision==='deny')return denyOutcome();
    const selectedIndex=choices.findIndex(choice=>choice.id===reply.decision);
    if(selectedIndex>=0&&rawOptions[selectedIndex]?.optionId){
      return {outcome:{outcome:'selected',optionId:rawOptions[selectedIndex].optionId}};
    }
    const text=typeof reply.text==='string'?reply.text:scalar(reply.payload);
    if(!allowId||(!text&&selectedIndex<0))return denyOutcome();
    return {outcome:{outcome:'selected',optionId:allowId},...(text?{text}:{})};
  }

  const choiceList=options.length
    ?options.slice(0,16).map((item,index)=>({id:`opt_${index+1}`,optionId:item.optionId,label:item.name}))
    :[{id:'allow',optionId:allowId||'allow_once',label:'批准本次操作'},{id:'deny',optionId:rejectId||'reject_once',label:'拒绝本次操作'}];
  const summary=typeof request?.summary==='string'&&request.summary.trim()?request.summary:
    typeof toolCall.title==='string'&&toolCall.title.trim()?`原生 Antigravity 请求执行：${toolCall.title}`:
    `原生 Antigravity 请求执行 ${toolName}`;
  const reply=await interactions.request(job,{...common,kind:'approval',summary,
    choices:choiceList.map(({id,label})=>({id,label}))});
  const picked=choiceList.find(item=>item.id===reply.decision);
  if(!picked||picked.id==='deny')return denyOutcome();
  return {outcome:{outcome:'selected',optionId:picked.optionId}};
}
