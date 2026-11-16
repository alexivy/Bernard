import {directMessageDelivery} from '../../../../../core/agent/src/outbound-policy.ts';

const commands=new Set(['bash','shell','run_shell_command','powershell','exec_command','shell_command','write_stdin']);
const nativeAgents=new Set(['spawn_agent','send_input','resume_agent','close_agent','wait_agent','wait','agent']);

export function nativeToolName(name='') {
  return String(name).replace(/^(?:functions|multi_agent_v1)[.:]/,'').replace(/^mcp__bernard_branch(?:__|[.:])/,'');
}

/** Native tools stay available; known external delivery is rejected at invocation. */
export function nativeToolRestriction(name,input,{nativeSubagents=false}={}) {
  const tool=nativeToolName(name),lower=tool.toLowerCase();
  const delivery=directMessageDelivery(tool,input)||commands.has(lower)&&directMessageDelivery('shell',input);
  if(delivery)return 'Web/IM输出必须交唯一main审阅并由Connect投递；请提交Bernard内部结果。';
  if(/^(?:tada_tasks|executor_submit)$/i.test(tool))return 'Bernard分支不递归派发Bernard任务；请向唯一main提交内部结果。';
  if(nativeAgents.has(lower)&&!nativeSubagents)
    return '当前Bernard尚未完成原生子代理的Hook、来源和交互继承验收；此调用未执行。它与Bernard任务派单分别处理。';
  return undefined;
}
