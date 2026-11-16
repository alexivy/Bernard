import { createConnection } from 'node:net';
import {ToolFailure} from '../src/tool-errors.ts';
export type Origin={channel:string;project:string;role:string;session_id?:string;turn_id?:string;confirmation?:string;original_request?:string;notification_policy?:string;scheduled?:true;executor?:string};
export function jsonRequest(path:string,data:unknown,timeout=10000,maxBytes=2000000,signal?:AbortSignal):Promise<any>{
  return new Promise((resolve,reject)=>{
    if(signal?.aborted){reject(Object.assign(Error('query_cancelled'),{code:'query_cancelled'}));return;}
    const socket=createConnection(path);let buffer='';let done=false;let sent=false;
    // [CC] Cancelling an authorization wait must also close the actual broker transport.
    const cleanup=()=>signal?.removeEventListener('abort',abort);
    const abort=()=>fail(Object.assign(Error('query_cancelled'),{code:'query_cancelled'}));
    const failure=(code:string,message:string,recovery:string)=>new ToolFailure(code,message,{effect:sent?'unknown':'none',retryable:!sent,recovery});
    const fail=(error:Error)=>{if(!done){done=true;cleanup();reject(error);}socket.destroy();};
    signal?.addEventListener('abort',abort,{once:true});
    socket.setEncoding('utf8');socket.setTimeout(timeout,()=>fail(failure('TASK_SERVICE_TIMEOUT','本机任务服务响应超时','请求可能已生效；提交操作先读取原回执，不要重新派单。')));
    socket.on('connect',()=>{sent=true;socket.write(JSON.stringify(data)+'\n');});
    socket.on('data',chunk=>{
      if(done)return;
      buffer+=chunk;if(buffer.length>maxBytes)return fail(failure('TASK_RESPONSE_TOO_LARGE','本机响应超过允许大小','缩小查询范围或分页读取；提交操作先查询原回执。'));
      if(!buffer.includes('\n'))return;
      try{
        const r=JSON.parse(buffer.slice(0,buffer.indexOf('\n')));
        if(!r||Array.isArray(r)||typeof r!=='object'||typeof r.ok!=='boolean'||(r.ok&&!Object.hasOwn(r,'data')))throw new Error('invalid envelope');
        if(!r.ok)return fail(failure('TASK_REQUEST_REJECTED',typeof r.error==='string'?r.error:'本机任务请求失败','按服务拒绝原因核对参数及授权；不要改用其它入口绕过。'));
        done=true;cleanup();socket.end();resolve(r.data);
      }catch{fail(failure('TASK_PROTOCOL_ERROR','本机任务服务响应不是有效的ok/data或ok/error对象','检查任务服务版本及日志；提交可能已受理，先读取原回执。'));}
    });
    socket.on('error',(error:NodeJS.ErrnoException)=>fail(failure('TASK_SERVICE_UNAVAILABLE',`本机任务服务不可用（${error.code||'SOCKET_ERROR'}）`,'检查任务服务是否运行；若请求已发送，先查询原回执。')));
    socket.on('end',()=>{if(!done)fail(failure('TASK_SERVICE_CLOSED','本机任务服务提前断开','先核对服务状态；提交可能已受理，读取原回执后再决定。'));});
  });
}
export const delay=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
