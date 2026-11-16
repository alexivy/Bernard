export const permissionModes=new Set(['default','acceptEdits','bypassPermissions','plan','dontAsk','auto']);
export const taskNativeOptionsDescription='任务native_options仅支持permissionMode:"plan"或"bypassPermissions"；bypass须宿主预先授权allowDangerouslySkipPermissions:true，任务不能授予该能力；省略沿实例/原生默认。';
export function validateClaudeNativeOptions(value){
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(key=>!['permissionMode','allowDangerouslySkipPermissions'].includes(key)))throw Error('claude_native_options_invalid');
  if(value.permissionMode!==undefined&&!permissionModes.has(value.permissionMode))throw Error('claude_permission_mode_invalid');
  if(value.allowDangerouslySkipPermissions!==undefined&&typeof value.allowDangerouslySkipPermissions!=='boolean')throw Error('claude_bypass_capability_invalid');
  if(value.permissionMode==='bypassPermissions'&&value.allowDangerouslySkipPermissions!==true)throw Error('claude_bypass_capability_required');
  return structuredClone(value);
}
export function validateClaudeTaskNativeOptions(value){
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(key=>key!=='permissionMode')||value.permissionMode!==undefined&&!['plan','bypassPermissions'].includes(value.permissionMode))throw Error('claude_task_native_options_may_only_plan_or_authorized_bypass');
  return structuredClone(value);
}
/** Like Codex: a session whose earlier version explicitly chose
 * permissionMode must choose it again, so a resumed native session never
 * silently keeps an old permission mode. */
export function validateNativeOptionTransition(nextOptions,context={}){
  const next=validateClaudeNativeOptions(nextOptions);
  if(context.hasSession&&context.priorOptionKeys?.includes('permissionMode')&&!Object.hasOwn(next,'permissionMode'))
    throw Error('claude_task_permission_selection_required');
  return next;
}
/** Host options carry the capability; the task can only pick plan or an
 * authorized bypass (validateClaudeTaskNativeOptions). */
export function resolveNativeOptions(hostOptions={},taskOptions={},context={}){
  const host=validateClaudeNativeOptions(hostOptions),task=validateClaudeTaskNativeOptions(taskOptions);
  return validateNativeOptionTransition({...host,...task},context);
}
export const validateNativeOptions=validateClaudeNativeOptions;
export const validateTaskNativeOptions=validateClaudeTaskNativeOptions;
