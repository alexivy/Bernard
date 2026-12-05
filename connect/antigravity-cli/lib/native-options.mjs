const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype;
export const agyModes=new Set(['default','auto','accept-edits','plan','bypass']);
const hostKeys=new Set(['mode','sandbox','allowDangerouslySkipPermissions','allowSharedOsKeyring','allowTaskPermissionOverrides']);
const taskKeys=new Set(['mode','sandbox']);
const permissionKeys=['mode','sandbox'];

export const taskNativeOptionsDescription='任务native_options支持mode:"plan"|"default"|"auto"|"accept-edits"|"bypass"及sandbox(boolean)；bypass须宿主预先授权allowDangerouslySkipPermissions:true，改变sandbox或非plan/bypass模式须宿主预先授权allowTaskPermissionOverrides:true，任务不能授予宿主能力开关；历史版本已显式选过的权限维度续办时不得省略。';

export function validateAgyNativeOptions(value={}){
  if(!object(value)||Object.keys(value).some(key=>!hostKeys.has(key)))throw Error('agy_native_options_invalid');
  if(value.mode!==undefined&&!agyModes.has(value.mode))throw Error('agy_mode_invalid');
  if(value.sandbox!==undefined&&typeof value.sandbox!=='boolean')throw Error('agy_sandbox_invalid');
  for(const flag of ['allowDangerouslySkipPermissions','allowSharedOsKeyring','allowTaskPermissionOverrides']){
    if(value[flag]!==undefined&&typeof value[flag]!=='boolean')throw Error('agy_capability_flag_invalid');
  }
  if(value.mode==='bypass'&&value.allowDangerouslySkipPermissions!==true)throw Error('agy_bypass_capability_required');
  return structuredClone(value);
}

export function validateAgyTaskNativeOptions(value={}){
  if(!object(value)||Object.keys(value).some(key=>!taskKeys.has(key)))throw Error('agy_task_native_options_invalid');
  if(value.mode!==undefined&&!agyModes.has(value.mode))throw Error('agy_mode_invalid');
  if(value.sandbox!==undefined&&typeof value.sandbox!=='boolean')throw Error('agy_sandbox_invalid');
  return structuredClone(value);
}

/** A resumed session whose earlier version explicitly chose mode or sandbox
 * must choose it again, so a resumed native session never silently inherits
 * an old permission dimension. */
export function validateNativeOptionTransition(nextOptions,context={}){
  const next=validateAgyNativeOptions(nextOptions);
  if(context.hasSession){
    for(const key of permissionKeys){
      if(context.priorOptionKeys?.includes(key)&&!Object.hasOwn(next,key)){
        throw Error('agy_task_permission_selection_required');
      }
    }
  }
  return next;
}

/** Host options carry capability flags; the task can pick plan or authorized
 * bypass, and may override sandbox or other modes only when host sets
 * allowTaskPermissionOverrides:true. */
export function resolveNativeOptions(hostOptions={},taskOptions={},context={}){
  const host=validateAgyNativeOptions(hostOptions),task=validateAgyTaskNativeOptions(taskOptions);
  if(task.mode==='bypass'&&host.allowDangerouslySkipPermissions!==true)throw Error('agy_bypass_capability_required');
  if(Object.hasOwn(task,'mode')&&task.mode!=='plan'&&task.mode!=='bypass'&&(!Object.hasOwn(host,'mode')||task.mode!==host.mode)&&host.allowTaskPermissionOverrides!==true){
    throw Error('agy_task_permission_capability_required');
  }
  if(Object.hasOwn(task,'sandbox')&&(!Object.hasOwn(host,'sandbox')||task.sandbox!==host.sandbox)&&host.allowTaskPermissionOverrides!==true){
    throw Error('agy_task_permission_capability_required');
  }
  return validateNativeOptionTransition({...host,...task},context);
}

export const validateNativeOptions=validateAgyNativeOptions;
export const validateTaskNativeOptions=validateAgyTaskNativeOptions;
