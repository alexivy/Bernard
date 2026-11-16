import type { Job,TaskStore,Action } from '../src/store.ts';
import {ExecutionContexts} from './execution-context.ts';
import { Controller } from '../src/controller.ts';
import {installTeamMessaging} from './team-messages.ts';

export function installOriginTables(store:TaskStore){installTeamMessaging(store.db);}
export class OriginController extends Controller{
 override dispatch(actions:Action[],receipt?:string):Job[]{
  if(!receipt)throw new Error('任务派单必须提供持久回执');
  const route=receipt.startsWith('route:')?receipt.slice(6):receipt;
  const source=this.store.db.prepare('SELECT origin FROM route_origins WHERE route_id=?').get(route);
  if(!source)throw new Error('派单来源不存在');
  // Persist routing before kick() can create a worker. The second dispatch uses
  // the same immutable receipt and cannot duplicate actions or side effects.
  const replay=this.store.db.prepare('SELECT 1 FROM receipts WHERE id=?').get(receipt);
  const jobs=this.store.dispatch(replay?actions:this.selectActions(actions,receipt),receipt);
  for(const job of jobs){
   this.store.db.prepare('INSERT OR IGNORE INTO task_origins VALUES(?,?)').run(job.id,String(source.origin));
   this.store.db.prepare('INSERT OR IGNORE INTO task_sources VALUES(?,?,?)').run(job.id,route,String(source.origin));
  }
  new ExecutionContexts(this.store.db).linkTasks(receipt,jobs);
  return super.dispatch(actions,receipt);
 }
}
