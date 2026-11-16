import {validateNativeFormContent} from '../../../../native-form.mjs';

const commandApproval='item/commandExecution/requestApproval';
const fileApproval='item/fileChange/requestApproval';
const permissionApproval='item/permissions/requestApproval';
const userInput='item/tool/requestUserInput';
const elicitation='mcpServer/elicitation/request';
const labels={accept:'仅批准本次',acceptForSession:'批准本次及本会话匹配操作',decline:'拒绝本次',cancel:'拒绝并取消',
  acceptWithExecpolicyAmendment:'批准并保存命令规则',applyNetworkPolicyAmendment:'保存网络规则'};
const label=decision=>typeof decision==='string'?labels[decision]:labels[Object.keys(decision)[0]];
const bounded=value=>String(value||'').slice(0,16000);
function knownDecision(decision){
  if(typeof decision==='string')return ['accept','acceptForSession','decline','cancel'].includes(decision);
  if(!decision||typeof decision!=='object'||Array.isArray(decision)||Object.keys(decision).length!==1)return false;
  const exec=decision.acceptWithExecpolicyAmendment;
  if(exec)return Object.keys(exec).length===1&&Array.isArray(exec.execpolicy_amendment)&&exec.execpolicy_amendment.every(item=>typeof item==='string');
  const network=decision.applyNetworkPolicyAmendment?.network_policy_amendment;
  return !!network&&Object.keys(decision.applyNetworkPolicyAmendment).length===1&&
    Object.keys(network).length===2&&typeof network.host==='string'&&['allow','deny'].includes(network.action);
}
export function validateElicitationContent(content,schema){
  try{return validateNativeFormContent(content,schema);}catch{throw Error('native_elicitation_answer_invalid');}
}

/** Await the original native RPC. No task pause/dispose or command replay occurs here. */
export async function answerNativeRequest({method,params={},requestId,signal,interactions,job,sessionRef,threadId,active=true,item,messageContext}){
  if(![commandApproval,fileApproval,permissionApproval,userInput,elicitation].includes(method))throw Error('native_host_request_unsupported:'+method);
  if(!active||params.threadId!==threadId)throw Error('native_host_request_unbound');
  if(!interactions?.request)throw Error('native_host_interactions_unavailable');
  const ask=(kind,summary,choices,payload={},suffix='')=>interactions.request(job,{executor:'codex-cli',sessionRef,kind,
    nativeRequestId:String(requestId??params.approvalId??params.itemId??'')+suffix,summary:bounded(summary),choices,
    payload:{method,threadId:params.threadId,turnId:params.turnId,itemId:params.itemId,...payload},signal,
    ...(messageContext===undefined?{}:{messageContext})});
  if(method===commandApproval||method===fileApproval){
    const offered=method===commandApproval&&params.availableDecisions?.length?params.availableDecisions:
      method===fileApproval&&!item?.changes?.length?['decline','cancel']:['accept','decline','cancel'];
    // An unknown future decision is never interpreted as approval. Preserve
    // known choices and always retain a way to refuse the pending request.
    const decisions=offered.filter(knownDecision);
    if(!decisions.some(decision=>decision==='decline'||decision==='cancel'))decisions.push('cancel');
    const choices=decisions.map((decision,index)=>({id:'decision-'+index,label:label(decision)}));
    const summary=[params.reason,params.command,params.cwd,params.grantRoot,
      params.additionalPermissions&&JSON.stringify(params.additionalPermissions),
      params.proposedExecpolicyAmendment&&'拟保存规则：'+JSON.stringify(params.proposedExecpolicyAmendment),
      item?.changes&&JSON.stringify(item.changes),
      method===fileApproval&&!item?.changes?.length?'未取得原生文件变更详情，当前仅可拒绝或取消。':undefined].filter(Boolean).join('\n');
    const reply=await ask('approval',summary||'Codex请求批准文件变更。',choices,
      {decisions,additionalPermissions:params.additionalPermissions,command:params.command,cwd:params.cwd,item});
    const index=choices.findIndex(choice=>choice.id===reply.decision);if(index<0)throw Error('native_approval_answer_invalid');
    return {decision:decisions[index]};
  }
  if(method===permissionApproval){
    const reply=await ask('approval',(params.reason||'Codex请求额外文件或网络权限。')+'\n'+JSON.stringify(params.permissions),[
      {id:'grant-turn',label:'仅本轮授予所列权限'},{id:'grant-session',label:'本会话授予所列权限'},{id:'deny',label:'拒绝额外权限'}],{permissions:params.permissions});
    if(reply.decision==='deny')return {permissions:{},scope:'turn'};
    if(!['grant-turn','grant-session'].includes(reply.decision))throw Error('native_approval_answer_invalid');
    return {permissions:params.permissions,scope:reply.decision==='grant-session'?'session':'turn'};
  }
  if(method===userInput){
    const answers={};
    for(const question of params.questions||[]){
      const options=question.options||[],choices=options.map((option,index)=>({id:'option-'+index,label:option.label}));
      choices.push({id:'answer',label:'填写答复'},{id:'deny',label:'不回答此问题'});
      const reply=await ask('input',question.question||question.header||'Codex请求补充信息。',choices,{question},':'+question.id);
      const index=choices.findIndex(choice=>choice.id===reply.decision);
      if(index<0)throw Error('native_input_answer_invalid');
      const answer=reply.text??(reply.payload===undefined?'':typeof reply.payload==='string'?reply.payload:JSON.stringify(reply.payload));
      answers[question.id]={answers:reply.decision==='deny'?[]:reply.decision==='answer'?[String(answer)]:[options[index].label]};
    }
    return {answers};
  }
  const supported=['form','url'].includes(params.mode);
  const reply=await ask('input',supported?[params.message,params.url].filter(Boolean).join('\n'):'当前宿主未支持此MCP交互格式；可拒绝或取消。',
    [...supported?[{id:'accept',label:params.mode==='form'?'提交JSON表单':'已完成链接交互'}]:[],{id:'decline',label:'拒绝'},{id:'cancel',label:'取消'}],
    {serverName:params.serverName,mode:params.mode,requestedSchema:params.requestedSchema,url:params.url});
  if(['decline','cancel'].includes(reply.decision))return {action:reply.decision};
  if(reply.decision!=='accept'||!supported)throw Error('native_elicitation_answer_invalid');
  if(params.mode==='url')return {action:'accept'};
  let content=reply.payload;
  if(content===undefined)try{content=JSON.parse(reply.text||'');}catch{throw Error('native_elicitation_answer_invalid');}
  return {action:'accept',content:validateElicitationContent(content,params.requestedSchema)};
}
