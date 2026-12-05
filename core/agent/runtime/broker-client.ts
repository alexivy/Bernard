import {createConnection,type Socket} from 'node:net';
import {ToolFailure,type ErrorContext} from '../src/tool-errors.ts';
export type Origin={channel:string;project:string;role:string;session_id?:string;turn_id?:string;confirmation?:string;original_request?:string;notification_policy?:string;scheduled?:true;executor?:string};
export type BrokerPhase='tool_rpc_sent'|'tool_rpc_response'|'tool_rpc_deadline'|'tool_rpc_abort';
export type JsonRequestOptions={deadlineAt?:number;idleTimeoutMs?:number;context?:Pick<ErrorContext,'request_key'|'receipt'|'reconcile_op'|'read_task'>;phase?:(phase:BrokerPhase,elapsedMs:number)=>void};
export function jsonRequest(path:string,data:unknown,timeout=10000,maxBytes=2000000,signal?:AbortSignal,options:JsonRequestOptions={}):Promise<any>{
  const started=Date.now(),deadlineAt=options.deadlineAt??started+timeout;
  return new Promise((resolve,reject)=>{
    let socket:Socket|undefined,buffer='',done=false,sent=false,deadlineTimer:ReturnType<typeof setTimeout>|undefined;
    const phase=(name:BrokerPhase)=>options.phase?.(name,Date.now()-started);
    const failure=(code:string,message:string,recovery:string)=>new ToolFailure(code,message,{...options.context,effect:sent?'unknown':'none',retryable:!sent,recovery});
    const cleanup=()=>{
      if(deadlineTimer)clearTimeout(deadlineTimer);
      signal?.removeEventListener('abort',abort);
      if(socket){socket.setTimeout(0);socket.removeAllListeners();socket.destroy();}
    };
    const finish=(error?:Error,value?:unknown)=>{if(done)return;done=true;cleanup();error?reject(error):resolve(value);};
    const abort=()=>{phase('tool_rpc_abort');finish(failure('TASK_REQUEST_ABORTED','本机任务请求等待已取消',sent?'请求可能已生效；使用原回执核对，不要重新派单。':'请求尚未发送，可以按原意重试。'));};
    if(signal?.aborted){abort();return;}
    const remaining=deadlineAt-Date.now();
    if(remaining<=0){phase('tool_rpc_deadline');finish(failure('TASK_SERVICE_TIMEOUT','本机任务服务响应超时','请求尚未发送，可以按原意重试。'));return;}
    signal?.addEventListener('abort',abort,{once:true});
    deadlineTimer=setTimeout(()=>{phase('tool_rpc_deadline');finish(failure('TASK_SERVICE_TIMEOUT','本机任务服务响应超时','请求可能已生效；提交操作先读取原回执，不要重新派单。'));},remaining);
    socket=createConnection(path);socket.setEncoding('utf8');
    socket.setTimeout(Math.max(1,Math.min(options.idleTimeoutMs??timeout,remaining)),()=>finish(failure('TASK_SERVICE_TIMEOUT','本机任务服务响应超时','请求可能已生效；提交操作先读取原回执，不要重新派单。')));
    socket.on('connect',()=>{
      if(done)return;
      sent=true;phase('tool_rpc_sent');
      socket!.write(JSON.stringify(data)+'\n',error=>{if(error)finish(failure('TASK_SERVICE_UNAVAILABLE','本机任务服务写入失败','请求可能已生效；先查询原回执。'));});
    });
    socket.on('data',chunk=>{
      if(done)return;
      buffer+=chunk;if(buffer.length>maxBytes){finish(failure('TASK_RESPONSE_TOO_LARGE','本机响应超过允许大小','缩小查询范围或分页读取；提交操作先查询原回执。'));return;}
      const end=buffer.indexOf('\n');if(end<0)return;
      try{
        const r=JSON.parse(buffer.slice(0,end));
        if(!r||Array.isArray(r)||typeof r!=='object'||typeof r.ok!=='boolean'||(r.ok&&!Object.hasOwn(r,'data')))throw new Error('invalid envelope');
        phase('tool_rpc_response');
        if(!r.ok){
          const rejected=new ToolFailure('TASK_REQUEST_REJECTED',typeof r.error==='string'?r.error:'本机任务请求失败',{...options.context,effect:r.effect==='none'?'none':sent?'unknown':'none',retryable:r.effect==='none'?true:!sent,recovery:r.effect==='none'?'服务已拒绝且未生效；按拒绝原因修正参数或目标后重试。':'按服务拒绝原因核对参数及授权；不要改用其它入口绕过。'});
          finish(rejected);return;
        }
        finish(undefined,r.data);
      }catch{finish(failure('TASK_PROTOCOL_ERROR','本机任务服务响应不是有效的ok/data或ok/error对象','检查任务服务版本及日志；提交可能已受理，先读取原回执。'));}
    });
    socket.on('error',(error:NodeJS.ErrnoException)=>finish(failure('TASK_SERVICE_UNAVAILABLE',`本机任务服务不可用（${error.code||'SOCKET_ERROR'}）`,'检查任务服务是否运行；若请求已发送，先查询原回执。')));
    socket.on('end',()=>finish(failure('TASK_SERVICE_CLOSED','本机任务服务提前断开','先核对服务状态；提交可能已受理，读取原回执后再决定。')));
  });
}
export function delay(ms:number,signal?:AbortSignal){
  return new Promise<void>((resolve,reject)=>{
    const failure=()=>new ToolFailure('TASK_REQUEST_ABORTED','本机任务请求等待已取消',{effect:'unknown',retryable:false,recovery:'原请求可能已受理；使用原回执核对，不要重新派单。'});
    if(signal?.aborted){reject(failure());return;}
    const timer=setTimeout(()=>{signal?.removeEventListener('abort',abort);resolve();},ms);
    const abort=()=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);reject(failure());};
    signal?.addEventListener('abort',abort,{once:true});
  });
}
