import {isDeepStrictEqual} from 'node:util';

const nativeKeys=['collaborationMode','sandbox','approvalPolicy'];
const object=value=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype;
const invalid=()=>{throw Error('invalid_codex_native_options');};
export function validateCodexNativeOptions(value={}){
  if(!object(value)||Object.keys(value).some(key=>![...nativeKeys,'allowTaskPermissionOverrides'].includes(key)))invalid();
  if(Object.hasOwn(value,'allowTaskPermissionOverrides')&&typeof value.allowTaskPermissionOverrides!=='boolean')invalid();
  if(Object.hasOwn(value,'collaborationMode')&&!['plan','default'].includes(value.collaborationMode))invalid();
  if(Object.hasOwn(value,'sandbox')&&!['read-only','workspace-write','danger-full-access'].includes(value.sandbox))invalid();
  if(Object.hasOwn(value,'approvalPolicy')){
    const approval=value.approvalPolicy;
    if(typeof approval==='string'){if(!['untrusted','on-request','never'].includes(approval))invalid();}
    else{
      if(!object(approval)||Object.keys(approval).length!==1||!object(approval.granular))invalid();
      const granular=approval.granular,keys=['sandbox_approval','rules','mcp_elicitations','request_permissions','skill_approval'];
      if(['sandbox_approval','rules','mcp_elicitations'].some(key=>typeof granular[key]!=='boolean')||
        Object.entries(granular).some(([key,item])=>!keys.includes(key)||typeof item!=='boolean'))invalid();
    }
  }
  return structuredClone(value);
}
export function validateCodexTaskNativeOptions(value={}){
  if(!object(value)||Object.keys(value).some(key=>!nativeKeys.includes(key)))invalid();
  return validateCodexNativeOptions(value);
}
/** Only the instance owner can authorize task-level permission selection. */
export function validateNativeOptionTransition(nextOptions,context={}){
  const next=validateCodexNativeOptions(nextOptions);
  if(context.hasSession){
    if(['sandbox','approvalPolicy'].some(key=>context.priorOptionKeys?.includes(key)&&!Object.hasOwn(next,key)))
      throw Error('codex_task_permission_selection_required');
  }
  return next;
}
export function resolveNativeOptions(hostOptions={},taskOptions={},context={}){
  const host=validateCodexNativeOptions(hostOptions),task=validateCodexTaskNativeOptions(taskOptions);
  for(const key of ['sandbox','approvalPolicy'])if(Object.hasOwn(task,key)&&
    (!Object.hasOwn(host,key)||!isDeepStrictEqual(task[key],host[key]))&&host.allowTaskPermissionOverrides!==true)
      throw Error('codex_task_permission_capability_required');
  return validateNativeOptionTransition(Object.fromEntries(nativeKeys.filter(key=>Object.hasOwn(task,key)||Object.hasOwn(host,key))
    .map(key=>[key,Object.hasOwn(task,key)?task[key]:host[key]])),context);
}
export function codexThreadOptions(options){
  const value=validateCodexNativeOptions(options),result={};
  for(const key of ['sandbox','approvalPolicy'])if(Object.hasOwn(value,key))result[key]=value[key];
  return result;
}
export function codexTurnOptions(options,native){
  const value=validateCodexNativeOptions(options);if(!value.collaborationMode)return {};
  if(typeof native.model!=='string'||!native.model)throw Error('codex_collaboration_model_required');
  return {collaborationMode:{mode:value.collaborationMode,settings:{model:native.model,developer_instructions:null,
    ...(native.reasoningEffort!==undefined&&native.reasoningEffort!==null?{reasoning_effort:native.reasoningEffort}:{})}}};
}
export const taskNativeOptionsDescription='任务native_options支持collaborationMode:"plan"|"default"、sandbox:"read-only"|"workspace-write"|"danger-full-access"及原生approvalPolicy；sandbox/approvalPolicy改变实例显式默认或实例未显式选值时，需要实例allowTaskPermissionOverrides:true，任务不能设置该宿主开关。已有原生会话曾显式选过的权限维度，后续版本须继续显式选值，不能省略以继承旧权限。';
export {validateCodexNativeOptions as validateNativeOptions,validateCodexTaskNativeOptions as validateTaskNativeOptions};
