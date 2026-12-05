import type { TaskStore,Action } from '../src/store.ts';
import type {Origin} from './broker-client.ts';
export async function authorizePlan(store:TaskStore,routeId:string,actions:Action[]){preparePlanAuthorization(store,routeId,actions)();}
export function preparePlanAuthorization(store:TaskStore,routeId:string,actions:Action[],explicitOrigin?:Origin):()=>void{
 const source=explicitOrigin?undefined:store.db.prepare('SELECT origin FROM route_origins WHERE route_id=?').get(routeId);
 if(!explicitOrigin&&!source)throw new Error('缺少真实来源');
 const origin:Origin=explicitOrigin??JSON.parse(String(source!.origin)),adopt:string[]=[];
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
