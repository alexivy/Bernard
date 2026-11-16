import {createHash} from 'node:crypto';

const MAX_NODES=480, MAX_EDGES=960, MAX_DEPTH=30, CHILD_LIMIT=120;
const failure=(code,message,status=400)=>Object.assign(new Error(message),{code,status});
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,24);
const validId=id=>typeof id==='string'&&id.length>0&&id.length<=512&&!/[\x00-\x1f\x7f]/.test(id);
const revision=value=>Number.isSafeInteger(value)&&value>0;
const parsed=value=>{if(typeof value!=='string'||value.length>131072)return null;try{return JSON.parse(value);}catch{return null;}};
const keyFor=node=>node.kind+':'+node.id+(node.kind==='task'?'@'+node.revision:'');
const compact=value=>String(value??'').slice(0,160);

/** Projects only persisted ID/revision relations. It never reconstructs links by time or text. */
export function readMainGraph(db,mainId,{cursor=null}={}){
  if(!validId(mainId))throw failure('OBSERVER_FLOW_ARGUMENT_INVALID','Main 编号无效。');
  const schema=new Map(),gaps=new Set();
  const columns=name=>{if(!schema.has(name))schema.set(name,new Set(db.prepare(`PRAGMA table_info(${name})`).all().map(row=>row.name)));return schema.get(name);};
  const has=(name,...required)=>required.every(column=>columns(name).has(column));
  const rows=(sql,...values)=>{const found=db.prepare(sql+' LIMIT '+(CHILD_LIMIT+1)).all(...values);if(found.length>CHILD_LIMIT)gaps.add('单个节点关联超过 120 项，仅展示读取限额内的关系。');return found.slice(0,CHILD_LIMIT);};
  const canMain=has('main_turns','id','kind','status','payload');
  const canRouter=has('execution_contexts','id','mode','parent_context_id','source_route_id','source_message_id','run_status');
  const canMessage=has('team_messages','message_id','sender_kind','source_task_id','source_revision','execution_context_id');
  const canDelivery=has('team_deliveries','delivery_id','message_id','target_kind','target_id','target_revision','receiver_key');
  const canOps=has('branch_admission_ops','id','batch_receipt','status','result');
  const canPlans=has('team_route_plans','message_id','status','operation_refs');
  if(!canMain)throw failure('OBSERVER_FLOW_UNAVAILABLE','Main 记录结构尚不可读取。',503);
  if(!canRouter)gaps.add('缺少逐次 Router 来源字段；只显示已有明确关联，不重建历史 Router。');
  if(!canMessage)gaps.add('缺少内部消息的任务版本来源，无法展开该部分返回链路。');
  const mainRow=id=>db.prepare(`SELECT id,kind,status,
    CASE WHEN json_valid(payload) THEN substr(json_extract(payload,'$.notice.task_id'),1,513) END AS notice_task_id,
    CASE WHEN json_valid(payload) THEN json_extract(payload,'$.notice.task_revision') END AS notice_task_revision,
    CASE WHEN json_valid(payload) THEN substr(json_extract(payload,'$.batch_id'),1,513) END AS batch_id
    FROM main_turns WHERE id=?`).get(id);
  const routerRow=id=>canRouter?db.prepare("SELECT id,run_status,source_route_id,source_message_id FROM execution_contexts WHERE id=? AND mode='router'").get(id):null;
  const taskRow=id=>has('tasks','id','title','status','revision')?db.prepare('SELECT id,substr(title,1,160) AS title,status,revision FROM tasks WHERE id=?').get(id):null;
  const root=mainRow(mainId);if(!root)throw failure('OBSERVER_FLOW_NOT_FOUND','没有找到这项 Main 记录。',404);
  function node(ref){
    if(!validId(ref.id))return null;
    if(ref.kind==='main'){const value=mainRow(ref.id);return value?{kind:'main',id:ref.id,title:(value.kind==='review'?'Main 后台审阅':'Main 输入／交付')+' · '+ref.id.slice(0,20),status:compact(value.status)}:null;}
    if(ref.kind==='router'){const value=routerRow(ref.id);return value?{kind:'router',id:ref.id,title:'Router · '+ref.id.slice(0,20),status:compact(value.run_status)}:null;}
    if(ref.kind==='task'&&revision(ref.revision)){
      const value=taskRow(ref.id);if(!value){gaps.add('部分已关联任务已不可读取；未使用其他任务替代。');return null;}
      const historical=value.revision!==ref.revision;
      if(historical)gaps.add('存在历史 Branch 修订；其节点仅展示原修订关联，当前任务会话不能代表该历史修订。');
      return {kind:'task',id:ref.id,revision:ref.revision,current_revision:value.revision,historical,title:compact(value.title)||'Branch · '+ref.id.slice(0,20),status:historical?'historical':compact(value.status),...(historical?{notice:'历史修订 v'+ref.revision+'；当前任务为 v'+value.revision+'，不能用当前会话替代。'}:{})};
    }
    return null;
  }
  const taskRefs=value=>{
    if(!Array.isArray(value))return [];
    if(value.length>CHILD_LIMIT)gaps.add('某次任务结果超过 120 项，仅展示读取限额内的版本关联。');
    return value.slice(0,CHILD_LIMIT).filter(item=>validId(item?.id)&&revision(item?.revision)).map(item=>({kind:'task',id:item.id,revision:item.revision}));
  };
  function routerCount(column,id){return canRouter?db.prepare(`SELECT count(*) AS count FROM execution_contexts WHERE mode='router' AND ${column}=?`).get(id).count:0;}
  function outputs(router){
    const values=[],keys=new Set(),add=(ref,label)=>{const key=keyFor(ref);if(keys.has(key))return;keys.add(key);if(values.length<CHILD_LIMIT)values.push({...ref,label});else gaps.add('单次 Router 下游超过 120 项，仅展示读取限额内的关系。');};
    const sourceRoute=router.source_route_id,sourceMessage=router.source_message_id;
    if(sourceRoute&&sourceMessage){gaps.add('某 Router 同时记录两类来源，无法确认来源方向，未展开其下游。');return values;}
    if(sourceRoute){
      if(routerCount('source_route_id',sourceRoute)!==1){gaps.add('同一请求有多次 Router 执行；账本没有逐次计划归属，不把最终任务归因到其中任一次。');return values;}
      if(has('routes','id','result')){const row=db.prepare('SELECT substr(result,1,131073) AS result FROM routes WHERE id=?').get(sourceRoute);for(const ref of taskRefs(parsed(row?.result)?.tasks))add(ref,'派单请求');}
      if(canOps)for(const row of rows("SELECT substr(result,1,131073) AS result FROM branch_admission_ops WHERE batch_receipt=? AND status='admitted' ORDER BY rowid",'route:'+sourceRoute))for(const ref of taskRefs(parsed(row.result)))add(ref,'已准入任务');
    }
    if(sourceMessage){
      if(routerCount('source_message_id',sourceMessage)!==1){gaps.add('同一消息有多次 Router 执行；账本没有逐次计划归属，不把最终计划归因到其中任一次。');return values;}
      if(canOps&&canPlans){
        for(const row of rows("SELECT substr(o.result,1,131073) AS result FROM team_route_plans p JOIN json_each(CASE WHEN json_valid(p.operation_refs) THEN CASE WHEN json_type(p.operation_refs)='array' THEN p.operation_refs ELSE '[]' END ELSE '[]' END) ref JOIN branch_admission_ops o ON o.id=ref.value WHERE p.message_id=? AND p.status='accepted' AND o.status='admitted' AND ref.type='text' ORDER BY o.rowid",sourceMessage))for(const ref of taskRefs(parsed(row.result)))add(ref,'已准入任务');
      }
      if(canDelivery)for(const row of rows('SELECT target_kind,target_id,target_revision,receiver_key FROM team_deliveries WHERE message_id=? ORDER BY delivery_id',sourceMessage)){
        if(row.target_kind==='main'&&validId(row.receiver_key))add({kind:'main',id:row.receiver_key},'Main 接收');
        else if(row.target_kind==='task'&&revision(row.target_revision))add({kind:'task',id:row.target_id,revision:row.target_revision},'Branch 接收');
      }
    }
    return values;
  }
  const outputCache=new Map();
  const routerOutputs=value=>{if(!outputCache.has(value.id))outputCache.set(value.id,outputs(value));return outputCache.get(value.id);};
  function children(current){
    const result=[],keys=new Set(),add=(ref,label)=>{const key=keyFor(ref);if(keys.has(key))return;keys.add(key);if(result.length<CHILD_LIMIT)result.push({...ref,label});else gaps.add('单个节点下游超过 120 项，仅展示读取限额内的关系。');};
    if(current.kind==='router')return routerOutputs(routerRow(current.id));
    if(current.kind==='main'){
      const routers=[];
      if(canRouter){
        const predicates=['e.parent_context_id=? AND e.source_route_id IS NOT NULL'],params=[current.id];
        if(has('execution_receipts','context_id','receipt_id')){
          predicates.push("e.source_route_id IN (SELECT receipt_id FROM execution_receipts WHERE context_id=?) AND (e.parent_context_id=? OR (e.parent_context_id IS NULL AND (SELECT count(DISTINCT context_id) FROM execution_receipts WHERE receipt_id=e.source_route_id)=1))");params.push(current.id,current.id);
          if(db.prepare("SELECT 1 FROM execution_contexts e WHERE e.mode='router' AND e.parent_context_id IS NULL AND e.source_route_id IN (SELECT receipt_id FROM execution_receipts WHERE context_id=?) AND (SELECT count(DISTINCT context_id) FROM execution_receipts WHERE receipt_id=e.source_route_id)>1 LIMIT 1").get(current.id))gaps.add('同一派单回执绑定多个执行上下文，Router 未保存唯一父级；不将其归因到任一 Main。');
        }
        if(canMessage){predicates.push("e.source_message_id IN (SELECT message_id FROM team_messages WHERE execution_context_id=? AND sender_kind='main') AND (e.parent_context_id=? OR e.parent_context_id IS NULL)");params.push(current.id,current.id);}
        if(predicates.length)routers.push(...rows("SELECT e.id,e.source_route_id,e.source_message_id FROM execution_contexts e WHERE e.mode='router' AND ("+predicates.join(' OR ')+') ORDER BY e.rowid',...params));
      }
      const covered=new Set();for(const router of routers){add({kind:'router',id:router.id},'Main 移交');for(const ref of routerOutputs(router))if(ref.kind==='task')covered.add(keyFor(ref));}
      const payload=mainRow(current.id);
      if(validId(payload?.batch_id)&&payload.batch_id!==current.id)add({kind:'main',id:payload.batch_id},'合并审阅');
      if(has('execution_tasks','context_id','task_id','revision')){
        for(const ref of rows('SELECT task_id,revision FROM execution_tasks WHERE context_id=? ORDER BY rowid',current.id)){
          if(ref.task_id===payload?.notice_task_id&&ref.revision===payload?.notice_task_revision)continue; // Review input is not a newly dispatched task.
          const target={kind:'task',id:ref.task_id,revision:ref.revision};
          if(!covered.has(keyFor(target))){add(target,'已保存任务关联');gaps.add('部分任务只有 Main 与版本关联，未保存可唯一归属的 Router 执行。');}
        }
      }
      return result;
    }
    if(current.kind==='task'){
      if(canMessage)for(const message of rows('SELECT message_id FROM team_messages WHERE source_task_id=? AND source_revision=? ORDER BY rowid',current.id,current.revision)){
        const routers=canRouter?rows("SELECT id FROM execution_contexts WHERE mode='router' AND source_message_id=? ORDER BY rowid",message.message_id):[];
        for(const router of routers)add({kind:'router',id:router.id},'Branch 消息');
        if(routers.length!==1&&canDelivery)for(const delivery of rows("SELECT receiver_key FROM team_deliveries WHERE message_id=? AND target_kind='main' ORDER BY delivery_id",message.message_id))add({kind:'main',id:delivery.receiver_key},'Main 接收');
      }
      // Legacy saved notices already carry an explicit task and revision. No ID-prefix matching.
      for(const row of rows("SELECT id FROM main_turns WHERE kind='review' AND CASE WHEN json_valid(payload) THEN json_extract(payload,'$.notice.task_id') END=? AND CASE WHEN json_valid(payload) THEN json_extract(payload,'$.notice.task_revision') END=? ORDER BY rowid",current.id,current.revision)){
        const covered=canDelivery&&canMessage&&db.prepare("SELECT 1 FROM team_deliveries d JOIN team_messages m ON m.message_id=d.message_id WHERE d.receiver_key=? AND d.target_kind='main' AND m.source_task_id=? AND m.source_revision=? LIMIT 1").get(row.id,current.id,current.revision);
        if(!covered)add({kind:'main',id:row.id},'已保存任务通知');
      }
    }
    return result;
  }
  const nodes=[],edges=[],seen=new Map(),edgeKeys=new Set();
  const first={...node({kind:'main',id:mainId}),depth:0};first.key=keyFor(first);nodes.push(first);seen.set(first.key,first);
  for(let index=0;index<nodes.length;index++){
    const current=nodes[index];
    if(current.depth>=MAX_DEPTH){gaps.add('链路已达到 30 层读取上限。');continue;}
    for(const ref of children(current)){
      const value=node(ref);if(!value)continue;value.key=keyFor(value);
      let target=seen.get(value.key);
      if(!target){if(nodes.length>=MAX_NODES){gaps.add('链路超过 480 个节点，仅展示读取限额内的关系。');continue;}target={...value,depth:current.depth+1};nodes.push(target);seen.set(target.key,target);}
      const edge={from:current.key,to:target.key,label:ref.label},edgeKey=hash(edge);
      if(!edgeKeys.has(edgeKey)){if(edges.length>=MAX_EDGES){gaps.add('链路超过 960 条关联，仅展示读取限额内的关系。');continue;}edges.push(edge);edgeKeys.add(edgeKey);}
    }
  }
  return paginateMainGraph(mainId,nodes,edges,[...gaps],cursor);
}

/** Shared with the synthetic preview so its expansion and bounds match real graphs. */
export function paginateMainGraph(mainId,nodes,edges,gaps=[],cursor=null){
  let point={depth:3,nodes:0,edges:0};
  if(cursor){
    try{if(typeof cursor!=='string'||cursor.length>2048||!/^[A-Za-z0-9_-]+$/.test(cursor))throw Error();point=JSON.parse(Buffer.from(cursor,'base64url').toString('utf8'));if(point.v!==1||point.root!==mainId||!Number.isSafeInteger(point.depth)||point.depth<3||point.depth>MAX_DEPTH||point.depth%3!==0||!Number.isSafeInteger(point.nodes)||point.nodes<0||point.nodes>MAX_NODES||!Number.isSafeInteger(point.edges)||point.edges<0||point.edges>MAX_EDGES||typeof point.topology!=='string')throw Error();}catch{throw failure('OBSERVER_FLOW_CURSOR_INVALID','关联图展开位置无效，请重新读取。');}
  }
  const topology=hash([nodes.map(item=>[item.key,item.depth]),edges]),seen=new Map(nodes.map(item=>[item.key,item]));
  if(cursor&&point.topology!==topology)throw failure('OBSERVER_FLOW_GRAPH_CHANGED','关联图已有新节点或关联，请刷新链路后继续展开。',409);
  const floor=point.depth===3?-1:point.depth-3;
  const eligibleNodes=nodes.filter(item=>item.depth>floor&&item.depth<=point.depth),nodeEnd=Math.min(eligibleNodes.length,point.nodes+80);
  const eligibleEdges=edges.filter(item=>{const depth=Math.max(seen.get(item.from).depth,seen.get(item.to).depth);return depth>floor&&depth<=point.depth;}),edgeEnd=Math.min(eligibleEdges.length,point.edges+160);
  if(point.nodes>eligibleNodes.length||point.edges>eligibleEdges.length)throw failure('OBSERVER_FLOW_CURSOR_INVALID','关联图展开位置无效，请重新读取。');
  let next=null;
  if(nodeEnd<eligibleNodes.length||edgeEnd<eligibleEdges.length)next={depth:point.depth,nodes:nodeEnd,edges:edgeEnd};
  else if(nodes.some(item=>item.depth>point.depth))next={depth:Math.min(MAX_DEPTH,point.depth+3),nodes:0,edges:0};
  return {root:{kind:'main',id:mainId,key:nodes[0].key},nodes:eligibleNodes.slice(point.nodes,nodeEnd),edges:eligibleEdges.slice(point.edges,edgeEnd),next_cursor:next?Buffer.from(JSON.stringify({v:1,root:mainId,...next,topology})).toString('base64url'):null,gaps,depth:point.depth};
}
