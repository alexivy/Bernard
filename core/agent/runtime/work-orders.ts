import {createHash} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {Action} from '../src/store.ts';
import type {Origin} from './broker-client.ts';
import {validateRuntimeRequest,type RuntimeRequest} from './runtime-profiles.ts';
const canonicalWork=(value:any):string=>Array.isArray(value)?'['+value.map(canonicalWork).join(',')+']':value&&typeof value==='object'?'{'+Object.keys(value).filter(key=>value[key]!==undefined).sort().map(key=>JSON.stringify(key)+':'+canonicalWork(value[key])).join(',')+'}':JSON.stringify(value);

export type WorkOrder={title:string;instruction:string;task_id?:string;expected_revision?:number;executor?:string;runtime?:RuntimeRequest;native_options?:Record<string,unknown>;cwd?:string;operation?:Action['op']};
export type WorkParent={kind:'main'}|{kind:'task';task_id:string;revision:number;message_id:string};
export type WorkEnvelope={
 id:string;kind:'work'|'report'|'question'|'peer_request'|'answer'|'steer';work?:WorkOrder;
 origin:Origin;background:string;message:string;attachments:any[];parent:WorkParent;
 authority:{route_id?:string;message_id?:string;request:string;allow_dispatch:boolean;root_ids?:string[];task_ids?:string[];task_revisions?:Record<string,number>};
 source_task_id?:string;source_revision?:number;source_message_id?:string;related_message_ids?:string[];
 downstream_event?:{kind:string;question_id?:string};
 in_reply_to?:string;
};
const fields=new Set(['title','instruction','task_id','expected_revision','executor','runtime','native_options','cwd','operation']);
export function workOrderSchema(Type:typeof import('typebox').Type){return Type.Object({title:Type.Optional(Type.String({minLength:1,maxLength:120})),instruction:Type.String({minLength:1,maxLength:30000}),
 task_id:Type.Optional(Type.String({minLength:1,maxLength:128,description:'续办或恢复已有事项时填写目标任务ID；新建事项省略。'})),
 expected_revision:Type.Optional(Type.Integer({minimum:1,description:'可选：续办或恢复已有事项时的预期版本号，用于防并发覆盖。'})),
 executor:Type.Optional(Type.String({minLength:1,description:'新建事项时按policy选择执行器（含普通执行器与领域实例 bernard:<领域ID>）；省略使用默认执行器。续办已有事项不可更改执行器。'})),
 runtime:Type.Optional(Type.Object({profile:Type.Optional(Type.String({minLength:1,maxLength:64,description:'预配置profile ID；与model/reasoning_level互斥，一次性指定模型时省略。'})),model:Type.Optional(Type.String({minLength:1,maxLength:512,description:'一次性模型ID；与profile互斥。'})),reasoning_level:Type.Optional(Type.String({minLength:1,maxLength:32,description:'一次性推理等级；与profile互斥。'}))},{additionalProperties:false,description:'可选运行时配置：填写profile，或一次性填写model/reasoning_level（两者互斥）。'})),
 native_options:Type.Optional(Type.Record(Type.String(),Type.Unknown(),{description:'按policy填写执行模式或权限选项；不授予宿主能力。'})),
 cwd:Type.Optional(Type.String({minLength:1,description:'仅新建事项且用户明确指定项目目录时提供；否则省略由broker自动分配。'})),
 operation:Type.Optional(Type.Union(['start','update','resume','pause','cancel'].map(op=>Type.Literal(op)),{description:'新建事项填start或省略（且不填task_id）；续办已有事项填update或省略（须填task_id）；恢复手动暂停事项填resume（须填task_id）；暂停或取消请用bernard_branch_control。'}))},{additionalProperties:false});}
export function parseWorkOrder(value:unknown):WorkOrder{
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(key=>!fields.has(key)))throw Error('work_order_invalid_fields');
 const work=value as Record<string,unknown>;
 if(typeof work.instruction!=='string'||!work.instruction.trim()||work.instruction.length>30000)throw Error('work_order_instruction_required');
 if(work.title!==undefined&&(typeof work.title!=='string'||!work.title.trim()||work.title.length>120))throw Error('work_order_title_invalid');
 for(const key of ['task_id','executor','cwd'])if(work[key]!==undefined&&(typeof work[key]!=='string'||!(work[key] as string).trim()||(work[key] as string).includes('\0')))throw Error('work_order_'+key+'_invalid');
 if(work.expected_revision!==undefined&&(!Number.isSafeInteger(work.expected_revision)||Number(work.expected_revision)<1))throw Error('work_order_expected_revision_invalid');
 if(work.expected_revision!==undefined&&work.task_id===undefined)throw Error('work_order_existing_target_required');
 let runtime:RuntimeRequest|undefined;if(work.runtime!==undefined)runtime=validateRuntimeRequest(work.runtime);
 if(work.native_options!==undefined&&(!work.native_options||typeof work.native_options!=='object'||Array.isArray(work.native_options)||JSON.stringify(work.native_options).length>16000))throw Error('work_order_native_options_invalid');
 if(work.operation!==undefined&&!['start','update','resume','pause','cancel'].includes(String(work.operation)))throw Error('work_order_operation_invalid');
 if(work.operation==='start'&&work.task_id!==undefined)throw Error('work_order_new_target_required');
 if(work.operation!==undefined&&work.operation!=='start'&&work.task_id===undefined)throw Error('work_order_existing_target_required');
 if(work.cwd!==undefined&&(work.task_id!==undefined||(work.operation!==undefined&&work.operation!=='start')))throw Error('work_order_cwd_conflict');
 return {title:typeof work.title==='string'?work.title:work.instruction.trim().split('\n')[0].slice(0,120),instruction:work.instruction,
  ...(work.task_id!==undefined?{task_id:(work.task_id as string).trim()}:{}),
  ...(work.expected_revision!==undefined?{expected_revision:Number(work.expected_revision)}:{}),
  ...(work.executor!==undefined?{executor:work.executor as string}:{}),...(runtime?{runtime}:{}),...(work.native_options!==undefined?{native_options:structuredClone(work.native_options) as Record<string,unknown>}:{}),
  ...(work.cwd!==undefined?{cwd:work.cwd as string}:{}),...(work.operation!==undefined?{operation:work.operation as Action['op']}:{})};
}
export function workFingerprint(value:WorkOrder){return createHash('sha256').update(canonicalWork(value)).digest('hex');}
export function putWorkOrder(db:DatabaseSync,key:string,value:WorkOrder,attachments:any[]=[]){
 const work=parseWorkOrder(value),body={work,attachments},fingerprint=createHash('sha256').update(canonicalWork(body)).digest('hex');
 db.exec('CREATE TABLE IF NOT EXISTS work_orders(id TEXT PRIMARY KEY,body TEXT NOT NULL,fingerprint TEXT NOT NULL)');
 db.prepare('INSERT OR IGNORE INTO work_orders VALUES(?,?,?)').run(key,JSON.stringify(body),fingerprint);
 if(db.prepare('SELECT fingerprint FROM work_orders WHERE id=?').get(key)?.fingerprint!==fingerprint)throw Error('work_order_receipt_conflict');
 return work;
}
export function getWorkOrder(db:DatabaseSync,key:string):WorkOrder|undefined{
 if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_orders'").get())return;
 const row=db.prepare('SELECT body FROM work_orders WHERE id=?').get(key);return row?parseWorkOrder(JSON.parse(String(row.body)).work):undefined;
}
export function getWorkAttachments(db:DatabaseSync,key:string):any[]{
 if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_orders'").get())return [];
 const row=db.prepare('SELECT body FROM work_orders WHERE id=?').get(key);return row?JSON.parse(String(row.body)).attachments:[];
}
export function sameWorkOrigin(a:Pick<Origin,'role'|'project'|'channel'>,b:Pick<Origin,'role'|'project'|'channel'>){return a.role===b.role&&a.project===b.project&&a.channel===b.channel;}
export function workAction(work:WorkOrder,task?:{id:string;executor?:string;cwd?:string}):Action{
 if(!task){
  if(work.task_id)throw Error('work_order_new_target_required');
  if(work.operation&&work.operation!=='start')throw Error('work_order_existing_target_required');
  return {op:'start',title:work.title,instruction:work.instruction,...(work.executor?{executor:work.executor}:{}),...(work.runtime?{runtime:work.runtime}:{}),...(work.native_options?{native_options:work.native_options}:{}),...(work.cwd?{cwd:work.cwd}:{})};
 }
 if(work.operation==='start')throw Error('work_order_new_target_required');
 if(work.cwd&&work.cwd!==task.cwd)throw Error('已有事项目录固定；不能通过续办更换路径。');
 if(work.executor&&work.executor!==task.executor)throw Error('已有任务的执行器绑定不可更改。');
 const op=work.operation||'update';
 if(['pause','cancel'].includes(op)&&(work.runtime!==undefined||work.native_options!==undefined))throw Error('此操作不能选择运行时或原生权限。');
 return {op,task_id:task.id,instruction:work.instruction,...(work.runtime?{runtime:work.runtime}:{}),...(work.native_options?{native_options:work.native_options}:{})};
}
