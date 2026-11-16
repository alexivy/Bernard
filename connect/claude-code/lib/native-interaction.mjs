/** Native UI requests remain bound to the running SDK call. Only the broker's
 * authenticated front response resolves them; model reports are not approvals. */
import {validateNativeFormContent} from '../../native-form.mjs';
const object=value=>value&&typeof value==='object'&&!Array.isArray(value);
const denied=message=>({behavior:'deny',message:message||'用户未批准此原生操作。'});
const scalar=value=>value===null?'null':typeof value==='string'?value:typeof value==='boolean'||typeof value==='number'&&Number.isFinite(value)?String(value):undefined;
const answerText=(reply,question)=>{
  if(object(reply.payload?.answers))return scalar(reply.payload.answers[question]);
  if(object(reply.payload)&&Object.hasOwn(reply.payload,'answer'))return scalar(reply.payload.answer);
  if(typeof reply.text==='string')return reply.text;
  return Object.hasOwn(reply,'payload')?scalar(reply.payload):undefined;
};
export async function nativeInteraction({interactions,job,sessionRef,request,signal,messageContext,onPlanStop}){
  if(!interactions?.request)return request?.type==='elicitation'?{action:'decline'}:denied('当前宿主未提供原生用户交互通道。');
  const {toolName,input={},details={},requestId}=request;
  const common={executor:'claude-code',sessionRef,nativeRequestId:details.requestId||requestId,signal,
    payload:{toolName,input,details},...(messageContext?{messageContext}:{})};
  if(request.type==='elicitation'){
    const mode=input.mode??'form',supported=mode==='form'||mode==='url';
    const reply=await interactions.request(job,{...common,kind:'input',
      summary:supported?[input.title,input.message,input.description,input.url].filter(Boolean).join('\n'):'当前宿主不支持此MCP交互格式；请选择拒绝或取消。',
      choices:[...(supported?[{id:'accept',label:mode==='form'?'提交JSON表单':'我已完成链接交互'}]:[]),{id:'decline',label:'拒绝'},{id:'cancel',label:'取消'}],
      payload:{type:'elicitation',input,details}});
    if(reply.decision==='decline'||reply.decision==='cancel')return{action:reply.decision};
    if(reply.decision!=='accept'||!supported)throw Error('claude_elicitation_answer_invalid');
    if(mode==='url')return{action:'accept'};
    let content=reply.payload;
    if(content===undefined)try{content=JSON.parse(reply.text||'');}catch{throw Error('claude_elicitation_answer_invalid');}
    return{action:'accept',content:validateNativeFormContent(content,input.requestedSchema)};
  }
  if(toolName==='AskUserQuestion'){
    if(!Array.isArray(input.questions)||!input.questions.length)return denied('原生问题格式无效。');
    // Tool arguments are model-controlled. Only broker-authenticated replies
    // may populate answers, including when a model supplied an answers field.
    const answers={};
    for(const [index,question] of input.questions.entries()){
      if(typeof question.question!=='string')return denied('原生问题格式无效。');
      if(typeof answers[question.question]==='string')continue;
      const options=Array.isArray(question.options)?question.options:[];
      const choices=options.map((option,index)=>({id:'o'+(index+1),label:String(option.label)}));
      const reply=await interactions.request(job,{...common,nativeRequestId:common.nativeRequestId+':q'+index,kind:'input',
        summary:question.question+(question.multiSelect?'\n可在回复正文填写多个选项。':''),
        choices:[...choices,{id:'answer',label:'填写其他答案'},{id:'deny',label:'暂不回答'}]});
      if(reply.decision==='deny')return denied(reply.text);
      if(object(reply.payload?.answers))for(const [key,value] of Object.entries(reply.payload.answers)){const text=scalar(value);if(text!==undefined)answers[key]=text;}
      const selected=choices.findIndex(choice=>choice.id===reply.decision);
      const answer=selected>=0?String(options[selected].label):answerText(reply,question.question);
      if(typeof answer!=='string'||!answer.trim())return denied('原生问题需要实际用户答案。');
      answers[question.question]=answer;
    }
    return {behavior:'allow',updatedInput:{...input,answers}};
  }
  const plan=toolName==='ExitPlanMode';
  // Like Codex: confirm implementing the plan, or keep only the plan.
  if(plan){
    const text=typeof input.plan==='string'&&input.plan.trim()?input.plan:'原生 Claude 已完成规划，计划正文未随请求提供，请在原生会话中查看。';
    const reply=await interactions.request(job,{...common,kind:'plan',summary:text,
      choices:[{id:'implement',label:'确认实施此计划'},{id:'stop',label:'仅保留计划，不实施'}]});
    if(reply.decision==='stop'){onPlanStop?.(text);return {behavior:'deny',message:'用户选择仅保留计划，不实施。',interrupt:true};}
    if(reply.decision!=='implement')return denied(reply.text);
    return {behavior:'allow',updatedInput:input,updatedPermissions:[{type:'setMode',mode:'default',destination:'session'}]};
  }
  const reply=await interactions.request(job,{...common,kind:'approval',
    summary:details.title||details.description||'原生 Claude 请求执行 '+toolName,
    choices:[{id:'allow',label:'批准本次操作'},{id:'deny',label:'拒绝本次操作'}]});
  if(reply.decision!=='allow')return denied(reply.text);
  const payload=object(reply.payload)?reply.payload:{};
  return {behavior:'allow',...(object(payload.updatedInput)?{updatedInput:payload.updatedInput}:{}),
    ...(Array.isArray(payload.updatedPermissions)?{updatedPermissions:payload.updatedPermissions}:{})};
}
