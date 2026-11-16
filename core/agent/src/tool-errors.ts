import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';
import {MemoryError} from '@bernard/mem';

export type ErrorContext={tool?:string;op?:string;retryable?:boolean;effect?:'none'|'unknown'|'accepted';recovery?:string;read_task?:string;field?:string;expected?:unknown;actual?:unknown};
/** Metadata contains identifiers and limits, never submitted bodies or credentials. */
export class ToolFailure extends Error {
  readonly code:string;
  readonly context:ErrorContext;
  constructor(code:string,message:string,context:ErrorContext={}){super(message);this.code=code;this.context=context;}
}
export function safeErrorText(value:unknown){
  let text=value instanceof Error?value.message:String(value);
  for(const [key,secret] of Object.entries(process.env))if(/(?:KEY|TOKEN|SECRET|PASSWORD)$/i.test(key)&&secret&&secret.length>=8)text=text.split(secret).join('[redacted]');
  return text.replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g,'[redacted]')
    .replace(/\bBearer\s+[^\s,;"']+/gi,'Bearer [redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}/g,'[redacted]')
    .replace(/((?:api[_-]?key|token|password|secret|cookie)["']?\s*[:=]\s*["']?)[^\s,;&"']+/gi,'$1[redacted]')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi,'$1[redacted]@').slice(0,1800);
}
export function toolFailure(error:unknown,context:ErrorContext={}){
  const known=error instanceof ToolFailure||error instanceof MemoryError;
  const code=known?error.code:'TOOL_FAILED';
  const data={error:{code,message:safeErrorText(error),retryable:false,effect:'unknown',
    recovery:'根据错误核对工具参数或运行配置；不要盲目重复有副作用的操作。',...(known?error.context:{}),...context}};
  const details:Record<string,unknown>=data;
  return {isError:true,content:[{type:'text' as const,text:JSON.stringify(data)}],details};
}

const installed=new WeakSet<object>();
/** Normalize only known error envelopes of the pinned external plugins. Never classify arbitrary task output. */
export function installExternalToolErrors(pi:ExtensionAPI){
  if(installed.has(pi))return;installed.add(pi);
  pi.on('tool_result',event=>{
    if(event.isError)return;
    const text=event.content.filter(b=>b.type==='text').map(b=>b.text).join('\n');
    const a2aPatterns:Record<string,RegExp>={
      a2a_call:/^Error: (?:both 'agent' and 'message' are required\.|unknown agent '|\d+ discovered peers share the name '|peer '.+?' (?:rejected auth\.|rate limited us)|call to '.+?' failed —)/,
      a2a_status:/^Error: (?:both 'agent' and 'task_id' are required\.|unknown agent '|\d+ discovered peers share the name '|peer '.+?' (?:does not know task '|rejected auth\.)|status check for '.+?' task '.+?' failed —)/,
      a2a_discover:/^Error: (?:'url' is required|discovery failed — no Agent Card at |could not reach )/,
      a2a_history:/^Error: 'context_id' is required/,
      a2a_orchestrate:/^(?:All \d+ peer\(s\) failed for '|No peers advertise capability ')/,
    };
    const a2a=a2aPatterns[event.toolName]?.test(text);
    const steer=['Agent','steer_subagent','get_subagent_result'].includes(event.toolName)&&
      (/^Agent not found: ".+?"\. It may have been cleaned up\.$/.test(text)||
      event.toolName==='Agent'&&(/^Agent ".+?" has no active session to resume\.$/.test(text)||/^Failed to resume agent ".+?"\.$/.test(text)||
        /^Agent ".+?" cannot be resumed — (?:its conversation was not saved \(`rememberAgents` or `persist_session` was off\)|its session is gone|its worktree no longer exists|the .+? agent is no longer available)\.$/.test(text))||
      event.toolName==='steer_subagent'&&(/^Failed to steer agent: /.test(text)||/^Agent ".+?" is not running \(status: .+?\)\. Cannot steer a non-running agent\.$/.test(text)));
    if(!a2a&&!steer)return;
    return toolFailure(new ToolFailure(a2a?'A2A_REQUEST_FAILED':text.startsWith('Agent not found: ')?'SUBAGENT_NOT_FOUND':'SUBAGENT_REQUEST_FAILED',text),{
      tool:event.toolName,recovery:a2a?'核对对端、鉴权与实际任务状态；超时或断线不证明对端未执行，勿重复派发。':'先查询原分支状态，核对是否仍在运行；不要另建重复任务。'});
  });
}
