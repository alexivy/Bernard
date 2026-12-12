import {readFileSync,writeFileSync,mkdirSync,renameSync,lstatSync,realpathSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {nativeToolName,nativeToolRestriction} from './native-tool-policy.mjs';

const quote=value=>"'"+String(value).replaceAll("'","'\\''")+"'";
const branchHookCommand=()=>quote(process.execPath)+' '+quote(fileURLToPath(import.meta.url));
const hookEvents={sessionStart:'session_start',subagentStart:'subagent_start',userPromptSubmit:'user_prompt_submit',preToolUse:'pre_tool_use',postToolUse:'post_tool_use'};
export function branchHookArgs(){
  const command=JSON.stringify(branchHookCommand());
  return ['-c','features.hooks=true',...['SessionStart','SubagentStart','UserPromptSubmit','PreToolUse','PostToolUse'].flatMap(event=>[
    '-c',`hooks.${event}=[{hooks=[{type="command",command=${command},timeout=10}]}]`,
  ])];
}
function privateHookConfig(cwd,environment){
  if(typeof cwd!=='string'||typeof environment.CODEX_HOME!=='string'||!environment.CODEX_HOME)throw Error('branch_hook_private_home_required');
  const root=resolve(cwd),home=join(root,'.bernard/home/.codex');
  if(resolve(environment.CODEX_HOME)!==home)throw Error('branch_hook_private_home_required');
  // Never follow an instance-state link into an unrelated or global Codex home.
  for(const part of ['.bernard','.bernard/home','.bernard/home/.codex']){
    const stat=lstatSync(join(root,part));if(stat.isSymbolicLink()||!stat.isDirectory())throw Error('branch_hook_private_home_required');
  }
  if(realpathSync(home)!==join(realpathSync(root),'.bernard/home/.codex'))throw Error('branch_hook_private_home_required');
  const file=join(home,'config.toml');
  try{const stat=lstatSync(file);if(stat.isSymbolicLink()||!stat.isFile()||stat.nlink!==1)throw Error('branch_hook_private_config_required');}
  catch(error){if(error.code!=='ENOENT')throw error;}
  return file;
}
function ownHooks(catalog){
  if(!Array.isArray(catalog?.data)||catalog.data.length!==1||!Array.isArray(catalog.data[0]?.hooks)||catalog.data[0].errors?.length)throw Error('branch_hook_catalog_invalid');
  const hooks=catalog.data[0].hooks.filter(hook=>hook.source==='sessionFlags'&&hook.command===branchHookCommand()&&Object.hasOwn(hookEvents,hook.eventName)&&
    hook.key===`/<session-flags>/config.toml:${hookEvents[hook.eventName]}:0:0`&&hook.sourcePath==='/<session-flags>/config.toml'&&
    hook.handlerType==='command'&&hook.timeoutSec===10&&hook.enabled===true&&hook.isManaged===false&&hook.async===false&&hook.matcher===null&&
    hook.additionalContextLimit===null&&/^sha256:[a-f0-9]{64}$/.test(hook.currentHash));
  if(hooks.length!==Object.keys(hookEvents).length||new Set(hooks.map(hook=>hook.eventName)).size!==Object.keys(hookEvents).length)throw Error('branch_hooks_missing_or_changed');
  return hooks;
}
/** Enroll only our exact public Hook definitions in the instance-owned home.
 * Native hook trust is user-layer state; -c and thread overrides cannot set it. */
export async function ensureBranchHookTrust(client,{cwd,environment=process.env,signal}={}){
  signal?.throwIfAborted();const filePath=privateHookConfig(cwd,environment);
  const list=()=>client.request('hooks/list',{cwds:[cwd]},{signal});
  const hooks=ownHooks(await list());signal?.throwIfAborted();
  const changes=hooks.filter(hook=>hook.trustStatus!=='trusted');
  if(!changes.length)return {trusted:hooks.length,updated:false};
  privateHookConfig(cwd,environment);
  const result=await client.request('config/batchWrite',{filePath,reloadUserConfig:true,edits:changes.map(hook=>({
    keyPath:'hooks.state.'+JSON.stringify(hook.key)+'.trusted_hash',mergeStrategy:'replace',value:hook.currentHash,
  }))},{signal});
  signal?.throwIfAborted();privateHookConfig(cwd,environment);
  if(result.status!=='ok'||resolve(result.filePath)!==resolve(filePath))throw Error('branch_hook_trust_write_failed');
  const loaded=ownHooks(await list());signal?.throwIfAborted();
  if(loaded.some(hook=>hook.trustStatus!=='trusted'||hook.currentHash!==hooks.find(original=>original.key===hook.key)?.currentHash))throw Error('branch_hook_trust_not_applied');
  return {trusted:hooks.length,updated:true};
}
const read=file=>{try{return JSON.parse(readFileSync(file,'utf8'));}catch{return {};}};
function save(file,value){const tmp=file+'.'+randomUUID();writeFileSync(tmp,JSON.stringify(value),{mode:0o600});renameSync(tmp,file);}
const stable=value=>Array.isArray(value)?value.map(stable):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])])):value;
export function hookSessionState(directory,id){
  if(typeof id!=='string'||!id||id.length>200||!/^[\w.-]+$/.test(id))throw Error('invalid_native_session');
  return join(directory,'sessions',id+'.json');
}
/** A self-owned public Hook. Native prompts and native code remain untouched. */
export function handleBranchHook(event,descriptor){
  const file=hookSessionState(descriptor.state,event.agent_id||event.session_id),kind=event.hook_event_name;
  mkdirSync(join(descriptor.state,'sessions'),{recursive:true,mode:0o700});
  const state=read(file);
  state.mode||=descriptor.mode==='review'?'review':'branch';
  if(event.turn_id&&state.turn!==event.turn_id){state.turn=event.turn_id;state.signature='';state.count=0;state.blocks=0;state.aborted=false;}
  const result=text=>({hookSpecificOutput:{hookEventName:kind,additionalContext:text}});
  if(['SessionStart','SubagentStart','UserPromptSubmit'].includes(kind)){
    save(file,state);
    return result(state.mode==='review'?descriptor.review:descriptor.instructions);
  }
  if(kind==='PreToolUse'){
    const name=nativeToolName(event.tool_name),args=event.tool_input||{};
    let reason=nativeToolRestriction(name,args,{nativeSubagents:descriptor.nativeSubagents===true});
    if(['send_input','resume_agent','close_agent','wait_agent','wait'].includes(name)){
      const targets=Array.isArray(args.targets)?args.targets:Array.isArray(args.agent_ids)?args.agent_ids:Array.isArray(args.ids)?args.ids:[args.target??args.agent_id??args.id];
      if(targets.some(target=>typeof target!=='string'||!descriptor.nativeThreads?.includes(target)))
        reason='只能操作当前Bernard任务原生会话树中已核验的子代理。';
    }
    if(state.mode==='branch'&&descriptor.businessActive===false)reason='Bernard业务轮次已经结束或暂停；此工具调用未执行。';
    if(state.mode==='review'&&!/^(?:tool_search|bernard_mem_memory|bernard_mem_context|bernard_review_read|bernard_verified_tool)$/.test(name))
      reason='独立复盘只允许Bernard知识检索、保存和已验证工具保存。';
    if(state.mode==='review'&&name==='bernard_mem_memory'&&['restore','delete','delete_topic','replace_topic'].includes(args.op))reason='独立复盘不执行历史恢复、删除或 Topic 替换维护操作。';
    const signature=createHash('sha256').update(JSON.stringify([name,stable(args)])).digest('hex');
    state.count=state.signature===signature?(state.count||0)+1:1;state.signature=signature;
    if(state.count>=5){reason='重复调用已阻止；核对已有结果后调整方法。';state.blocks=(state.blocks||0)+1;if(state.blocks>=3)state.aborted=true;}
    save(file,state);
    if(reason)return {hookSpecificOutput:{hookEventName:kind,permissionDecision:'deny',permissionDecisionReason:reason}};
    if(state.count>=3)return result('内部循环保护：相同工具参数已连续重复，请核对已有结果并调整方法。');
    return {};
  }
  if(kind==='PostToolUse'&&state.aborted)return {continue:false,stopReason:'重复工具调用触发循环保护。'};
  return {};
}
if(import.meta.url===pathToFileURL(process.argv[1]||'').href){
  try{
    const input=readFileSync(0);if(input.length>2*1024*1024)throw Error('hook_input_limit');
    const descriptor=JSON.parse(readFileSync(process.env.BERNARD_CODEX_BRANCH_HOOK,'utf8'));
    console.log(JSON.stringify(handleBranchHook(JSON.parse(input.toString('utf8')),descriptor)));
  }catch{
    console.log(JSON.stringify({continue:false,stopReason:'Bernard分支Hook不可用，本轮接入停止。'}));process.exitCode=2;
  }
}
