import {createHash} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {Action} from '../src/store.ts';
import type {Origin} from './broker-client.ts';
const canonicalWork=(value:any):string=>Array.isArray(value)?'['+value.map(canonicalWork).join(',')+']':value&&typeof value==='object'?'{'+Object.keys(value).filter(key=>value[key]!==undefined).sort().map(key=>JSON.stringify(key)+':'+canonicalWork(value[key])).join(',')+'}':JSON.stringify(value);

export type WorkOrder={title:string;instruction:string;executor?:string;native_options?:Record<string,unknown>;cwd?:string;operation?:Action['op']};
export type WorkParent={kind:'main'}|{kind:'ihub';mail_id:string}|{kind:'task';task_id:string;revision:number;message_id:string};
export type WorkEnvelope={
 id:string;kind:'work'|'report'|'question'|'consultation'|'answer';work?:WorkOrder;
 origin:Origin;background:string;message:string;attachments:any[];parent:WorkParent;
 authority:{route_id?:string;message_id?:string;request:string;allow_dispatch:boolean;root_ids?:string[];task_ids?:string[];task_revisions?:Record<string,number>};
 source_task_id?:string;source_revision?:number;source_message_id?:string;related_message_ids?:string[];
};
export type RouteTarget={id:string;kind:'branch'|'task'|'ihub'|'main'|'manager'|'blocked';task_id?:string;revision?:number;node_id?:string;reply_to_message_id?:string;description?:string};
export type IHubReceipt={mail_id:string;matter_id:string;session_id:string};
export type RouteChoice={target_id:string|string[];reason:string};
export function resolveRouteTargets(choice:RouteChoice,candidates:Iterable<RouteTarget>):RouteTarget[]{
 const ids=typeof choice.target_id==='string'?[choice.target_id]:choice.target_id;
 if(!Array.isArray(ids)||!ids.length||ids.length>50||ids.some(id=>typeof id!=='string'||!id.trim()))throw Error('route_invalid_targets');
 const available=new Map([...candidates].map(target=>[target.id,target])),seen=new Set<string>();
 const targets=ids.map(id=>{
  const target=available.get(id);if(!target)throw Error('route_unknown_target');
  const key=target.task_id?'task:'+target.task_id:target.id;
  if(seen.has(key))throw Error('route_duplicate_target');seen.add(key);return target;
 });
 if(targets.length>1&&targets.some(target=>target.kind==='blocked'||target.kind==='manager'))throw Error('route_exclusive_target');
 return targets;
}
const fields=new Set(['title','instruction','executor','native_options','cwd','operation']);
export function workOrderSchema(Type:typeof import('typebox').Type){return Type.Object({title:Type.Optional(Type.String({minLength:1,maxLength:120})),instruction:Type.String({minLength:1,maxLength:30000}),
 executor:Type.Optional(Type.String({minLength:1})),native_options:Type.Optional(Type.Record(Type.String(),Type.Unknown())),cwd:Type.Optional(Type.String({minLength:1})),
 operation:Type.Optional(Type.Union(['start','update','pause','resume','cancel'].map(op=>Type.Literal(op))))},{additionalProperties:false});}
export function parseWorkOrder(value:unknown):WorkOrder{
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(key=>!fields.has(key)))throw Error('work_order_invalid_fields');
 const work=value as Record<string,unknown>;
 if(typeof work.instruction!=='string'||!work.instruction.trim()||work.instruction.length>30000)throw Error('work_order_instruction_required');
 if(work.title!==undefined&&(typeof work.title!=='string'||!work.title.trim()||work.title.length>120))throw Error('work_order_title_invalid');
 for(const key of ['executor','cwd'])if(work[key]!==undefined&&(typeof work[key]!=='string'||!(work[key] as string).trim()||(work[key] as string).includes('\0')))throw Error('work_order_'+key+'_invalid');
 if(work.native_options!==undefined&&(!work.native_options||typeof work.native_options!=='object'||Array.isArray(work.native_options)||JSON.stringify(work.native_options).length>16000))throw Error('work_order_native_options_invalid');
 if(work.operation!==undefined&&!['start','update','resume','pause','cancel'].includes(String(work.operation)))throw Error('work_order_operation_invalid');
 return {title:typeof work.title==='string'?work.title:work.instruction.trim().split('\n')[0].slice(0,120),instruction:work.instruction,
  ...(work.executor!==undefined?{executor:work.executor as string}:{}),...(work.native_options!==undefined?{native_options:structuredClone(work.native_options) as Record<string,unknown>}:{}),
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
export function workAction(work:WorkOrder,task?:{id:string;executor?:string}):Action{
 if(!task){
  if(work.operation&&work.operation!=='start')throw Error('work_order_existing_target_required');
  return {op:'start',title:work.title,instruction:work.instruction,...(work.executor?{executor:work.executor}:{}),...(work.native_options?{native_options:work.native_options}:{}),...(work.cwd?{cwd:work.cwd}:{})};
 }
 if(work.operation==='start')throw Error('work_order_new_target_required');
 if(work.cwd)throw Error('已有事项目录固定；不能通过续办更换路径。');
 if(work.executor&&work.executor!==task.executor)throw Error('已有任务的执行器绑定不可更改。');
 const op=work.operation||'update';
 if(['pause','cancel'].includes(op)&&work.native_options!==undefined)throw Error('此操作不能选择原生权限。');
 return {op,task_id:task.id,instruction:work.instruction,...(work.native_options?{native_options:work.native_options}:{})};
}
