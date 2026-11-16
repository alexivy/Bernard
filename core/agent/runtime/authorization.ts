import type { TaskStore,Action } from '../src/store.ts';
import type {Origin} from './broker-client.ts';
export async function authorizePlan(store:TaskStore,routeId:string,actions:Action[]){preparePlanAuthorization(store,routeId,actions)();}
export function preparePlanAuthorization(store:TaskStore,routeId:string,actions:Action[]):()=>void{
 const source=store.db.prepare('SELECT origin FROM route_origins WHERE route_id=?').get(routeId);
 if(!source)throw new Error('缺少真实来源');const origin:Origin=JSON.parse(String(source.origin)),adopt:string[]=[];
 for(const action of actions){
  if(action.op==='start')continue;
  const id=store.resolveId(action.task_id!);
  const old=store.db.prepare('SELECT origin FROM task_origins WHERE task_id=?').get(id);
  if(!old)throw new Error('原事项缺少来源');
  if(origin.role==='front'&&(origin.channel.startsWith('feishu:')||origin.channel.startsWith('bridge:web:')||origin.channel==='webchat:bernard')&&origin.project&&origin.confirmation?.trim())adopt.push(id);
  else if(JSON.parse(String(old.origin)).channel!==origin.channel)throw new Error('当前来源尚未关联原事项');
 }
 return ()=>{for(const id of adopt)store.db.prepare('UPDATE task_origins SET origin=? WHERE task_id=?').run(JSON.stringify(origin),id);};
}

/** Dynamic organization changes can only originate in a host-bound human main turn. */
export function verifiedIHubOrigin(store:TaskStore,routeId:string):Origin|undefined {
 const source=store.db.prepare(`SELECT o.origin FROM route_origins o
  JOIN execution_receipts r ON r.receipt_id=o.route_id
  JOIN execution_contexts c ON c.id=r.context_id
  JOIN main_turns m ON m.id=c.id
  WHERE o.route_id=? AND c.mode='user' AND c.prompt_status='ready' AND m.kind IN ('user','reply')
   AND json_extract(o.origin,'$.role')='front' AND json_extract(c.origin,'$.role')='front'
   AND json_extract(o.origin,'$.channel')=json_extract(c.origin,'$.channel')
   AND json_extract(o.origin,'$.project')=json_extract(c.origin,'$.project')
   AND length(trim(json_extract(o.origin,'$.confirmation')))>0 LIMIT 1`).get(routeId);
 return source?JSON.parse(String(source.origin)) as Origin:undefined;
}
