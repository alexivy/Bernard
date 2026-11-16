import type {DatabaseSync} from 'node:sqlite';

export type IHubNode={id:string;parent_id?:string;responsibility:string;prompt:string};
export type IHubSnapshot={revision:number;nodes:IHubNode[]};

const nodeId=/^[a-z][a-z0-9_-]{0,63}$/;
const nodeFields=new Set(['id','parent_id','responsibility','prompt']);

function nodeText(value:unknown,maxLength:number,field:string){
 if(typeof value!=='string'||!value.trim()||value.length>maxLength)throw Error(`ihub_topology_invalid_${field}`);
 return value.trim();
}

function validateNodes(raw:unknown):IHubNode[]{
 if(!Array.isArray(raw)||raw.length>64)throw Error('ihub_topology_invalid_nodes');
 const nodes=new Map<string,IHubNode>();
 for(const value of raw){
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(key=>!nodeFields.has(key)))throw Error('ihub_topology_invalid_node');
  const {id,responsibility,prompt}=value as Record<string,unknown>;
  const parent_id=(value as Record<string,unknown>).parent_id??undefined;
  if(typeof id!=='string'||!nodeId.test(id)||nodes.has(id))throw Error('ihub_topology_invalid_id');
  if(parent_id!==undefined&&(typeof parent_id!=='string'||!nodeId.test(parent_id)))throw Error('ihub_topology_invalid_parent: 根节点的parent_id须省略或为null；子节点须填写有效根ID。');
  nodes.set(id,{id,...(parent_id===undefined?{}:{parent_id}),
   responsibility:nodeText(responsibility,1024,'responsibility'),prompt:nodeText(prompt,8192,'prompt')});
 }
 for(const node of nodes.values()){
  if(!node.parent_id)continue;
  const parent=nodes.get(node.parent_id);
  if(!parent||parent.parent_id)throw Error('ihub_topology_parent_must_be_root');
 }
 return [...nodes.values()];
}

/** Version zero is the empty topology. The broker keeps admitted versions
 * available to work already bound to them when new routing takes effect. */
export class IHubTopology {
 readonly db:DatabaseSync;
 constructor(db:DatabaseSync){
  this.db=db;
  db.exec(`CREATE TABLE IF NOT EXISTS ihub_topology_versions(
   revision INTEGER PRIMARY KEY CHECK(revision>0),
   nodes TEXT NOT NULL CHECK(json_valid(nodes) AND json_type(nodes)='array')
  )`);
 }

 snapshot(revision?:number):IHubSnapshot{
  if(revision===0)return {revision:0,nodes:[]};
  const row=revision===undefined
   ?this.db.prepare('SELECT revision,nodes FROM ihub_topology_versions ORDER BY revision DESC LIMIT 1').get()
   :this.db.prepare('SELECT revision,nodes FROM ihub_topology_versions WHERE revision=?').get(revision);
  if(!row){
   if(revision!==undefined)throw Error('ihub_topology_unknown_revision');
   return {revision:0,nodes:[]};
  }
  return {revision:Number(row.revision),nodes:JSON.parse(String(row.nodes))};
 }

 validateReplacement(expectedRevision:number,raw:unknown):IHubNode[]{
  if(this.snapshot().revision!==expectedRevision)throw Error('ihub_topology_stale_revision');
  return validateNodes(raw);
 }

 replace(expectedRevision:number,raw:unknown):IHubSnapshot{
  const nodes=this.validateReplacement(expectedRevision,raw),revision=expectedRevision+1;
  // One write both checks the base revision and appends the new snapshot. This
  // also works inside the caller's transaction that approves main actions.
  const result=this.db.prepare(`INSERT INTO ihub_topology_versions(revision,nodes)
   SELECT ?,? WHERE COALESCE((SELECT MAX(revision) FROM ihub_topology_versions),0)=?`
  ).run(revision,JSON.stringify(nodes),expectedRevision);
  if(result.changes!==1)throw Error('ihub_topology_stale_revision');
  return {revision,nodes};
 }
}
