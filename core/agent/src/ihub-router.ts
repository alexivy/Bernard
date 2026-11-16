import type {DatabaseSync} from 'node:sqlite';
import type {IHubNode,IHubSnapshot} from '../runtime/ihub-topology.ts';

export type IHubRoutingOptions={snapshot:()=>IHubSnapshot;managerEnabled:boolean;isTrustedRoute?:(routeId:string)=>boolean};
export type IHubManagerDecision={kind:'branch'|'root'|'blocked';root_id?:string;reason?:string};
export type IHubCoordinator={matter_route_id:string;revision:number;root:IHubNode;children:IHubNode[];node?:IHubNode;ownership_version?:number};
export type IHubOwner=IHubCoordinator|{matter_route_id:string;task_id:string;root?:undefined;ownership_version?:0};
type IHubChoice={kind:'branch'|'root'|'manager'|'blocked';reason?:string;scope?:IHubCoordinator;task_id?:string;child_ids?:Array<string|null>};

const matterOperations=`WITH bindings AS (
 SELECT 'route:'||id AS receipt,id AS route_id,ihub_choice AS binding FROM routes
 WHERE json_extract(ihub_choice,'$.kind') IN ('root','branch')
 UNION ALL SELECT 'route:'||id,id,ihub_choice FROM ihub_team_routes
 )`;

const matterForOperation=`COALESCE(json_extract(bindings.binding,'$.scope.matter_route_id'),
 CASE WHEN json_extract(op.action,'$.op')='start' THEN bindings.route_id END)`;

export class IHubRouting{
 readonly db:DatabaseSync;
 readonly options:IHubRoutingOptions;
 constructor(db:DatabaseSync,options:IHubRoutingOptions){
  this.db=db;
  this.options=options;
  if(!db.prepare('PRAGMA table_info(routes)').all().some(row=>row.name==='ihub_choice'))
   db.exec('ALTER TABLE routes ADD COLUMN ihub_choice TEXT');
  db.exec(`CREATE TABLE IF NOT EXISTS ihub_team_routes(id TEXT PRIMARY KEY,ihub_choice TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS ihub_handoffs(
    message_id TEXT PRIMARY KEY,matter_id TEXT NOT NULL,expected_owner TEXT NOT NULL,expected_generation INTEGER NOT NULL,
    candidate TEXT NOT NULL,reason TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'proposed',rejected_reason TEXT
   );
   CREATE UNIQUE INDEX IF NOT EXISTS ihub_handoffs_accepted_generation ON ihub_handoffs(matter_id,expected_generation) WHERE state='accepted';`);
 }

 choice(id:string):IHubChoice|undefined{
  const raw=this.db.prepare('SELECT ihub_choice FROM routes WHERE id=?').get(id)?.ihub_choice;
  return raw?JSON.parse(String(raw)):undefined;
 }

 private scope(id:string,rootId:unknown,snapshot:IHubSnapshot):IHubCoordinator{
  const root=snapshot.nodes.find(node=>node.id===rootId&&!node.parent_id);
  if(!root)throw Error('ihub_unknown_root');
  return {matter_route_id:id,revision:snapshot.revision,root,children:snapshot.nodes.filter(node=>node.parent_id===root.id)};
 }

 select(id:string,plan:unknown,snapshot:IHubSnapshot,allowedTasks:ReadonlySet<string>):IHubChoice{
  if(!plan||typeof plan!=='object'||Array.isArray(plan)||Object.keys(plan).some(key=>!['kind','root_id','reason','task_id'].includes(key)))
   throw Error('ihub_invalid_routing_decision');
  const {kind,root_id:rawRootId,reason,task_id:rawTaskId}=plan as Record<string,unknown>;
  const root_id=typeof rawRootId==='string'&&!rawRootId.trim()?undefined:rawRootId;
  const task_id=typeof rawTaskId==='string'&&!rawTaskId.trim()?undefined:rawTaskId;
  if(kind!=='branch'&&kind!=='root'&&kind!=='manager'&&kind!=='blocked')throw Error('ihub_invalid_routing_kind');
  if(kind==='root'?typeof root_id!=='string':root_id!==undefined)throw Error('ihub_invalid_root_choice');
  if(typeof reason!=='string'||!reason.trim()||reason.length>1000)throw Error('ihub_reason_required');
  if(task_id!==undefined&&(typeof task_id!=='string'||!allowedTasks.has(task_id)))throw Error('ihub_unknown_existing_task');
  const owner=typeof task_id==='string'?this.ownerForTask(task_id):undefined;
  const bound=owner?.root?owner:undefined;
  if(bound&&(kind==='branch'||kind==='root'&&root_id!==bound.root.id)||owner&&!owner.root&&kind==='root')
   throw Error('ihub_task_already_assigned');
  const selectedKind=kind==='manager'&&!this.options.managerEnabled?'blocked':kind;
  const scope=kind==='root'?bound||this.scope(id,root_id,snapshot):bound;
  const choice:IHubChoice={kind:selectedKind,reason:reason.trim(),...(scope?{scope}:{}),...(typeof task_id==='string'?{task_id}:{})};
  this.write(id,choice,"status='running' AND ihub_choice IS NULL");
  return choice;
 }

 pending(){
  if(!this.options.managerEnabled)return [];
  return this.db.prepare(`SELECT r.id,r.request,json_extract(o.origin,'$.confirmation') AS original_request,
   r.context,json_extract(r.ihub_choice,'$.reason') AS reason
   FROM routes AS r JOIN route_origins AS o ON o.route_id=r.id WHERE r.status='waiting_ihub_manager' ORDER BY r.rowid`).all()
   .map(row=>({id:String(row.id),request:String(row.request),original_request:typeof row.original_request==='string'?row.original_request:undefined,context:String(row.context),reason:String(row.reason)}));
 }

 resolve(id:string,decision:IHubManagerDecision){
  if(!this.options.managerEnabled)throw Error('ihub_manager_disabled');
  const prior=this.choice(id);
  if(!prior)throw Error('ihub_manager_route_missing');
  const {kind,root_id,reason}=decision;
  if(!['branch','root','blocked'].includes(kind)||(kind==='root')!==(typeof root_id==='string')||kind!=='root'&&root_id!==undefined)
   throw Error('ihub_manager_invalid_decision');
  if(kind==='blocked'&&(typeof reason!=='string'||!reason.trim()||reason.length>1000))throw Error('ihub_reason_required');
  if(reason!==undefined&&(typeof reason!=='string'||reason.length>1000))throw Error('ihub_manager_invalid_decision');
  if(prior.kind!=='manager'){
   if(prior.kind===kind&&prior.scope?.root.id===root_id&&(kind!=='blocked'||reason?.trim()===prior.reason))return;
   throw Error('ihub_manager_route_already_resolved');
  }
  const owner=prior.task_id?this.ownerForTask(prior.task_id):undefined;
  if(prior.scope&&(kind==='branch'||kind==='root'&&root_id!==prior.scope.root.id)||owner&&!owner.root&&kind==='root')
   throw Error('ihub_task_already_assigned');
  const scope=kind==='root'?prior.scope||this.scope(id,root_id,this.options.snapshot()):undefined;
  this.write(id,{kind,reason:reason?.trim()||prior.reason,...(scope?{scope}:{}),...(prior.task_id?{task_id:prior.task_id}:{})},
   "status='waiting_ihub_manager'");
 }

 private write(id:string,choice:IHubChoice,guard:string){
  const status=choice.kind==='manager'?'waiting_ihub_manager':choice.kind==='blocked'?'failed':
   guard==="status='waiting_ihub_manager'"?'pending':'running';
  const result=choice.kind==='blocked'?JSON.stringify({tasks:[],no_action:{kind:'blocked',reason:choice.reason}}):null;
  const changed=this.db.prepare(`UPDATE routes SET status=?,result=?,error=?,ihub_choice=? WHERE id=? AND ${guard}`)
   .run(status,result,choice.kind==='blocked'?choice.reason||null:null,JSON.stringify(choice),id).changes;
  if(changed!==1)throw Error('ihub_route_state_changed');
 }

 assignChildren(id:string,childIds:Array<string|null>){
  this.db.prepare("UPDATE routes SET ihub_choice=json_set(ihub_choice,'$.child_ids',json(?)) WHERE id=? AND status='running'")
   .run(JSON.stringify(childIds),id);
 }

 private acceptedOwner(matterId:string):IHubCoordinator|undefined{
  const row=this.db.prepare("SELECT candidate FROM ihub_handoffs WHERE matter_id=? AND state='accepted' ORDER BY expected_generation DESC LIMIT 1").get(matterId);
  return row?JSON.parse(String(row.candidate)):undefined;
 }

 ownerForTask(taskId:string):IHubOwner|undefined{
  const row=this.db.prepare(`${matterOperations}
   SELECT bindings.binding,op.seq,${matterForOperation} matter_id
   FROM bindings JOIN branch_admission_ops op ON op.batch_receipt=bindings.receipt
   WHERE op.status='admitted' AND op.task_id=? AND ${matterForOperation} IS NOT NULL
   ORDER BY op.rowid LIMIT 1`).get(taskId);
  if(!row)return;
  const binding=JSON.parse(String(row.binding)) as IHubChoice;
  const matterId=String(row.matter_id);
  const owner=this.acceptedOwner(matterId);
  const scope=owner||binding.scope;
  if(!scope)return {matter_route_id:matterId,task_id:taskId};
  if(owner&&owner.ownership_version!==binding.scope?.ownership_version)return owner;
  const node=scope.children.find(child=>child.id===binding.child_ids?.[Number(row.seq)])??binding.scope?.node;
  return node?{...scope,node}:scope;
 }

 forTask(taskId:string):IHubCoordinator|undefined{
  const owner=this.ownerForTask(taskId);
  return owner?.root?owner:undefined;
 }

 members(matterId:string):string[]{
  return this.db.prepare(`${matterOperations}
   SELECT DISTINCT op.task_id FROM bindings JOIN branch_admission_ops op ON op.batch_receipt=bindings.receipt
   WHERE op.status='admitted' AND ${matterForOperation}=? ORDER BY op.task_id`).all(matterId).map(row=>String(row.task_id));
 }

 private ownerKey(owner:IHubOwner){return owner.root?'root:'+owner.root.id:'branch:'+owner.task_id;}

 assertOwner(owner:IHubOwner){
  const current=this.acceptedOwner(owner.matter_route_id)||
   (owner.root?this.choice(owner.matter_route_id)?.scope:this.ownerForTask(owner.task_id));
  if(!current||current.matter_route_id!==owner.matter_route_id||this.ownerKey(owner)!==this.ownerKey(current)||
    (owner.ownership_version??0)!==(current.ownership_version??0))throw Error('ihub_matter_owner_changed');
 }

 getHandoff(messageId:string){
  const row=this.db.prepare('SELECT * FROM ihub_handoffs WHERE message_id=?').get(messageId);
  return row?{candidate:JSON.parse(String(row.candidate)) as IHubCoordinator,reason:String(row.reason),accepted:row.state==='accepted',
   ...(row.rejected_reason?{rejected_reason:String(row.rejected_reason)}:{})}:undefined;
 }

 proposeHandoff(owner:IHubOwner,messageId:string,rootId:string,reason:string):IHubCoordinator{
  const prior=this.getHandoff(messageId);
  if(prior){
   if(prior.candidate.matter_route_id!==owner.matter_route_id||prior.candidate.root.id!==rootId||prior.reason!==reason)
    throw Error('ihub_handoff_proposal_changed');
   return prior.candidate;
  }
  this.assertOwner(owner);
  if(owner.root?.id===rootId)throw Error('ihub_handoff_requires_other_root');
  if(typeof reason!=='string'||!reason.trim()||reason.length>4000)throw Error('ihub_handoff_reason_required');
  const generation=owner.ownership_version??0;
  const candidate={...this.scope(owner.matter_route_id,rootId,this.options.snapshot()),ownership_version:generation+1};
  this.db.prepare(`INSERT INTO ihub_handoffs(message_id,matter_id,expected_owner,expected_generation,candidate,reason)
   VALUES(?,?,?,?,?,?)`).run(messageId,owner.matter_route_id,this.ownerKey(owner),generation,JSON.stringify(candidate),reason);
  return candidate;
 }

 finishHandoff(owner:IHubOwner,messageId:string,reason?:string):IHubCoordinator{
  const row=this.db.prepare('SELECT * FROM ihub_handoffs WHERE message_id=?').get(messageId);
  if(!row||row.matter_id!==owner.matter_route_id||row.expected_owner!==this.ownerKey(owner)||
   row.expected_generation!==(owner.ownership_version??0))throw Error('ihub_handoff_proposal_missing');
  const candidate=JSON.parse(String(row.candidate)) as IHubCoordinator;
  const next=reason===undefined?'accepted':'rejected';
  if(row.state===next&&row.rejected_reason===(reason??null))return candidate;
  if(row.state!=='proposed')throw Error('ihub_handoff_already_decided');
  this.assertOwner(owner);
  if(reason===undefined){
   const target=this.options.snapshot().nodes.find(node=>!node.parent_id&&node.id===candidate.root.id);
   if(!target||JSON.stringify(target)!==JSON.stringify(candidate.root))throw Error('ihub_handoff_target_changed');
  }else if(typeof reason!=='string'||!reason.trim()||reason.length>4000)throw Error('ihub_handoff_reason_required');
  const changed=this.db.prepare(`UPDATE ihub_handoffs SET state=?,rejected_reason=? WHERE message_id=? AND state='proposed'
   AND expected_generation=COALESCE((SELECT MAX(expected_generation)+1 FROM ihub_handoffs
    WHERE matter_id=? AND state='accepted'),0)`).run(next,reason??null,messageId,owner.matter_route_id).changes;
  if(changed!==1)throw Error('ihub_matter_owner_changed');
  return candidate;
 }

 bindFollowup(id:string,scope:IHubCoordinator){
  if(!/^message:.+/.test(id))throw Error('ihub_invalid_followup_receipt');
  const binding=JSON.stringify({kind:'root',scope});
  this.db.prepare('INSERT OR IGNORE INTO ihub_team_routes(id,ihub_choice) VALUES(?,?)').run(id,binding);
  if(this.db.prepare('SELECT ihub_choice FROM ihub_team_routes WHERE id=?').get(id)?.ihub_choice!==binding)
   throw Error('ihub_followup_binding_changed');
 }

 assertBudget(matterId:string,starts:number){
  if(!starts)return;
  const row=this.db.prepare(`${matterOperations}
   SELECT COUNT(*) n FROM bindings JOIN branch_admission_ops op ON op.batch_receipt=bindings.receipt
   WHERE ${matterForOperation}=? AND json_extract(op.action,'$.op')='start'`).get(matterId);
  if(Number(row?.n)+starts>32)throw Error('ihub_matter_branch_budget_exhausted');
 }

 sameOriginTaskIds(routeId:string):Set<string>{
  const ids=this.db.prepare(`SELECT task.task_id FROM task_origins AS task JOIN route_origins AS route ON route.route_id=?
   WHERE json_extract(task.origin,'$.project')=json_extract(route.origin,'$.project')
     AND json_extract(task.origin,'$.channel')=json_extract(route.origin,'$.channel')`).all(routeId);
  return new Set(ids.map(row=>String(row.task_id)));
 }
}
