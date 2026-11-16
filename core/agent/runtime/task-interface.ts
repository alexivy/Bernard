import {createHash} from 'node:crypto';
import {ToolFailure,toolFailure} from '../src/tool-errors.ts';
import {parseWorkOrder,workFingerprint,type WorkOrder} from './work-orders.ts';
export type TaskInput={op:'query'|'read'|'submit'|'policy';query?:string;read_task?:string;message?:string;work?:WorkOrder;offset:number};
export class TaskInputError extends ToolFailure {
 constructor(message:string){super('INVALID_TASK_ARGUMENTS',message,{effect:'none',recovery:'按对应示例修正一次；再次失败就说明卡点，不重试其它操作。'});}
}
const examples={query:{op:'query',query:'事项关键词'},read:{op:'read',read_task:'工具实际返回的编号'},policy:{op:'policy'},submit:{op:'submit',title:'明确事项标题',message:'完整目标、必要背景、约束与交付要求',executor:'策略返回的允许执行器'}};
export const TASK_TOOL_DESCRIPTION='事项入口，明确op：policy只读执行策略及选项说明；query搜索；read按实际编号读取；submit提交你已组织好的明确事项。main负责完整正文，sRouter只原样选路，不补工单、不选执行器或权限。可能直接交branch时由你按policy填写executor和native_options；cwd仅在用户明确指定项目时提供，缺省由broker生成。用户后来补充仍提交新事项，可在正文说明关联，不强制选择旧branch。多件独立事项分别submit。程序另存原始授权，不因整理正文扩大目标或权限。示例：'+JSON.stringify(examples);
export function parseTaskInput(raw:unknown):TaskInput{
 if(!raw||typeof raw!=='object'||Array.isArray(raw))throw new TaskInputError('参数必须是对象。');
 const p=raw as Record<string,unknown>,allowed=['op','query','read_task','message','offset','title','executor','native_options','cwd','operation'];
 if(Object.keys(p).some(k=>!allowed.includes(k)))throw new TaskInputError('包含无效字段；使用query、read、policy或明确事项submit。');
 if(!['query','read','submit','policy'].includes(String(p.op)))throw new TaskInputError('必须指定op=query、read、policy或submit。');
 const text=(key:string)=>{const v=p[key];if(v===undefined||v===null)return undefined;if(typeof v!=='string')throw new TaskInputError(key+'必须为文字或null。');return v.trim()?v:undefined;};
 const query=text('query'),read_task=text('read_task'),message=text('message'),offset=p.offset??0;
 if(typeof offset!=='number'||!Number.isSafeInteger(offset)||offset<0)throw new TaskInputError('offset必须为非负整数或null。');
 const workKeys=['title','executor','native_options','cwd','operation'];
 const workFields=Object.fromEntries(workKeys.filter(key=>p[key]!==undefined&&p[key]!==null).map(key=>[key,p[key]]));
 if(p.op==='policy'&&(query||read_task||message||offset!==0||Object.keys(workFields).length))throw new TaskInputError('policy不接受其它查询或交办字段。');
 if(p.op==='query'&&(read_task||message||Object.keys(workFields).length))throw new TaskInputError('query只接受query和offset，不同时读取或提交。');
 if(p.op==='read'&&(!read_task||query||message||Object.keys(workFields).length))throw new TaskInputError('read需要read_task编号，不同时搜索或提交。');
 if(p.op==='submit'&&(!message||query||read_task||offset!==0))throw new TaskInputError('submit需要明确事项message，不同时搜索或读取。');
 let work:WorkOrder|undefined;
 if(p.op==='submit'){try{work=parseWorkOrder({...workFields,instruction:message});}catch(error){throw new TaskInputError((error as Error).message);}}
 return {op:p.op as TaskInput['op'],query,read_task,message,offset,...(work?{work}:{})};
}
export function inputFailure(error:TaskInputError){
 const result=toolFailure(error,{tool:'tada_tasks'});
 return {...result,content:[{type:'text' as const,text:JSON.stringify({...result.details,examples,advice:error.context.recovery})}],details:{...result.details,code:error.code}};
}
export function submissionId(sessionId:string,turnId:string,work:string|WorkOrder){return createHash('sha256').update(sessionId+'\0'+turnId+'\0'+(typeof work==='string'?work.trim():workFingerprint(work))).digest('hex');}
export function readRequest(input:TaskInput){
 const id=input.read_task!;
 if(/^[JC]\d+$/i.test(id))throw new TaskInputError('不支持旧代任务编号，请使用现行任务或回执编号。');
 if(id.startsWith('route:'))return {op:'route',id:id.slice(6)};
 if(id.startsWith('B:'))return {op:'route',id:id.slice(2)};
 return {op:'read',id,offset:input.offset};
}
