import {DatabaseSync} from 'node:sqlite';
import {lstatSync,realpathSync} from 'node:fs';
import {join,resolve,relative,isAbsolute} from 'node:path';
import {createHash} from 'node:crypto';
import {clipped,displayJSON} from './normalize.mjs';
import {readMainGraph} from './main-graph.mjs';

const KINDS=new Set(['route','message','router','main']);
const MAIN_SOURCES=new Set(['','user','review','reply']);
const TABLES={route:'routes',message:'team_messages',router:'execution_contexts',main:'main_turns'};
const LABELS={route:'普通请求',message:'内部消息',router:'Router 执行',main:'main 消息'};
const SECTION_NAMES={overview:'处理概况',router:'Router 执行',admission:'准入操作',links:'关联记录',plans:'路由计划',deliveries:'消息投递',routes:'派单请求',messages:'内部消息',tasks:'关联任务',attempts:'计划校验'};
const SECTIONS={route:['overview','router','admission','links'],message:['overview','plans','admission','deliveries','router','links'],main:['overview','routes','messages','tasks','deliveries'],router:['overview','attempts']};
const fail=(code,message,status=503)=>{throw Object.assign(new Error(message),{code,status});};
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,24);
const encode=value=>Buffer.from(JSON.stringify({v:1,...value})).toString('base64url');
const validId=value=>typeof value==='string'&&value.length>0&&value.length<=512&&!/[\x00-\x1f\x7f]/.test(value);
const validCursorKey=value=>typeof value==='string'&&value.length>0&&value.length<=1024&&!/[\x00-\x1f\x7f]/.test(value);
const short=(value,limit=600)=>clipped(String(value??''),limit).text;
const json=(column,path)=>`CASE WHEN json_valid(${column}) THEN json_extract(${column},'${path}') END`;
const jsonText=(column,path)=>`CASE WHEN json_valid(${column}) THEN CASE WHEN json_type(${column},'${path}')='text' THEN json_extract(${column},'${path}') END END`;
const jsonArray=(column,path='$')=>`CASE WHEN json_valid(${column}) THEN CASE WHEN json_type(${column},'${path}')='array' THEN json_extract(${column},'${path}') ELSE '[]' END ELSE '[]' END`;
const limited=(expression,limit=601)=>`substr(coalesce(${expression},''),1,${limit})`;
const contains=(root,file)=>{const part=relative(root,file);return part!=='..'&&!part.startsWith('../')&&!isAbsolute(part);};
function decode(value){
  try{if(typeof value!=='string'||value.length>2048||!/^[A-Za-z0-9_-]+$/.test(value))throw Error();const result=JSON.parse(Buffer.from(value,'base64url').toString('utf8'));if(result?.v!==1||Array.isArray(result))throw Error();return result;}
  catch{fail('OBSERVER_FLOW_CURSOR_INVALID','记录分页位置无效，请重新读取。',400);}
}
function argumentsFor(kind,id){if(!KINDS.has(kind)||id!==undefined&&!validId(id))fail('OBSERVER_FLOW_ARGUMENT_INVALID','记录类型或编号无效。',400);}
function limitFor(limit){if(!Number.isSafeInteger(limit)||limit<1||limit>20)fail('OBSERVER_FLOW_ARGUMENT_INVALID','每页记录须为 1 到 20 条。',400);}
const owner=(kind,id,section)=>hash([kind,id,section]);
const reference=(kind,id,type,key)=>encode({owner:owner(kind,id,'text'),type,key});
function parsed(value){
  if(typeof value!=='string'||value.length>131072)return null;
  try{return JSON.parse(value);}catch{return null;}
}
const ids=value=>Array.isArray(value)?value.slice(0,50).filter(item=>typeof item==='string').map(item=>short(item,512)):[];
function action(value){if(!value||typeof value!=='object')return null;return Object.fromEntries(['op','task_id','title','instruction','cwd','executor'].filter(key=>typeof value[key]==='string').map(key=>[key,short(value[key],16000)]));}
function plan(value){
  if(!value||typeof value!=='object')return {notice:'计划没有完整的可展示结构。'};
  return {actions:Array.isArray(value.actions)?value.actions.slice(0,50).map(action):undefined,
    task_actions:Array.isArray(value.task_actions)?value.task_actions.slice(0,50).map(action):undefined,
    deliveries:Array.isArray(value.deliveries)?value.deliveries.slice(0,50).map(item=>Object.fromEntries(['target_kind','target_id','target_revision','background','message','depends_on_action','reply_to_message_id'].filter(key=>typeof item?.[key]==='string'||typeof item?.[key]==='number').map(key=>[key,typeof item[key]==='string'?short(item[key],16000):item[key]]))):undefined,
    question:typeof value.question==='string'?short(value.question,1000):undefined,summary:typeof value.summary==='string'?short(value.summary,1000):undefined,
    no_action:value.no_action?{kind:short(value.no_action.kind,40),reason:short(value.no_action.reason,1000)}:undefined,no_delivery_reason:typeof value.no_delivery_reason==='string'?short(value.no_delivery_reason,1000):undefined};
}
function taskResults(value){return Array.isArray(value)?value.slice(0,50).map(item=>({id:typeof item?.id==='string'?short(item.id,512):'',title:typeof item?.title==='string'?short(item.title,200):'',revision:Number.isSafeInteger(item?.revision)?item.revision:undefined,status:typeof item?.status==='string'?short(item.status,60):'',executor:typeof item?.executor==='string'?short(item.executor,100):undefined})):[];}

/** Read-only projections over existing broker facts; no runtime classes or control socket. */
export function createFlowCatalog(instanceRoot){
  let root;try{root=realpathSync(resolve(instanceRoot));}catch{fail('OBSERVER_FLOW_UNAVAILABLE','实例运行根不可读取。');}
  const filename=join(root,'.bernard/agent/tasks.sqlite');let db,initial,closed=false;
  function paths(){
    try{
      for(const part of ['.bernard','.bernard/agent']){const target=join(root,part),info=lstatSync(target);if(info.isSymbolicLink()||!info.isDirectory()||realpathSync(target)!==target)fail('OBSERVER_FLOW_UNSAFE_SOURCE','运行账本目录不符合实例边界。',403);}
      const info=lstatSync(filename);if(info.isSymbolicLink()||!info.isFile()||info.nlink!==1||realpathSync(filename)!==filename)fail('OBSERVER_FLOW_UNSAFE_SOURCE','运行账本不符合实例边界。',403);
      for(const suffix of ['-wal','-shm']){try{const side=lstatSync(filename+suffix);if(side.isSymbolicLink()||!side.isFile()||side.nlink!==1)fail('OBSERVER_FLOW_UNSAFE_SOURCE','运行账本辅助文件不符合实例边界。',403);}catch(error){if(error.code!=='ENOENT')throw error;}}
      return info;
    }catch(error){if(error.code==='ENOENT')return null;throw error;}
  }
  function read(operation,unavailable){
    if(closed)fail('OBSERVER_FLOW_CLOSED','运行记录连接已关闭。');
    const current=paths();if(!current){if(db)fail('OBSERVER_FLOW_SOURCE_CHANGED','运行账本已移走，请重新连接观察台。',409);return unavailable();}
    if(initial&&(current.dev!==initial.dev||current.ino!==initial.ino))fail('OBSERVER_FLOW_SOURCE_CHANGED','运行账本已被替换，请重新连接观察台。',409);
    if(!db){try{db=new DatabaseSync(filename,{readOnly:true});db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=100;');initial=current;}catch{db?.close();db=undefined;fail('OBSERVER_FLOW_UNAVAILABLE','运行账本暂时不可读取。');}}
    try{return operation();}catch(error){if(error.code?.startsWith('OBSERVER_'))throw error;if(/busy|locked/i.test(error.message||''))fail('OBSERVER_FLOW_BUSY','运行账本暂时忙，请稍后刷新。');fail('OBSERVER_FLOW_SCHEMA_UNAVAILABLE','所需运行记录结构不可读取，观察台不会补建或迁移它。');}
  }
  const table=name=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  const columns=name=>new Set(db.prepare(`PRAGMA table_info(${name})`).all().map(row=>row.name));
  const optional=(name,column,alias,fallback='NULL')=>columns(name).has(column)?`${alias}.${column}`:fallback;
  function contextHas(...required){if(!table('execution_contexts'))return false;const existing=columns('execution_contexts');return required.every(name=>existing.has(name));}
  const routerReady=()=>contextHas('id','mode','created','session_file','parent_context_id','source_route_id','source_message_id','run_status','ended','error');
  function sourceSql(kind){
    if(kind==='route')return `SELECT r.rowid AS _sort,r.id AS _key,r.id,r.status,${limited('r.status',80)} AS _search,${limited('r.request')} AS preview,NULL AS created FROM routes r`;
    if(kind==='message')return `SELECT m.rowid AS _sort,m.message_id AS _key,m.message_id AS id,m.route_status AS status,${limited("coalesce(m.sender_kind,'') || ' ' || coalesce(m.kind,'') || ' ' || coalesce(m.route_status,'')",200)} AS _search,${limited('m.message')} AS preview,m.created,m.sender_kind,m.kind AS message_kind FROM team_messages m`;
    if(kind==='router'){
      const sourceKind="CASE WHEN NULLIF(e.source_route_id,'') IS NOT NULL AND NULLIF(e.source_message_id,'') IS NULL THEN 'task_request' WHEN NULLIF(e.source_message_id,'') IS NOT NULL AND NULLIF(e.source_route_id,'') IS NULL THEN 'team_message' ELSE 'unknown' END";
      return `SELECT e.rowid AS _sort,e.id AS _key,e.id,e.run_status AS status,${limited(`(${sourceKind}) || ' ' || coalesce(e.run_status,'')`,200)} AS _search,${limited('e.error')} AS preview,e.created,${sourceKind} AS router_kind FROM execution_contexts e WHERE e.mode='router'`;
    }
    // A user turn becomes kind=reply after approval. Keep its input origin using
    // the saved prompt marker or the exact execution context, never body text.
    const userContext=contextHas('id','mode')?"EXISTS (SELECT 1 FROM execution_contexts e WHERE e.id=m.id AND e.mode='user')":'0';
    const source=`CASE WHEN m.kind='user' OR (m.kind='reply' AND (${jsonText('m.payload','$.type')}='prompt' OR ${userContext})) THEN 'user' WHEN m.kind='review' THEN 'review' WHEN m.kind='reply' THEN 'reply' ELSE 'unknown' END`;
    return `SELECT m.rowid AS _sort,m.id AS _key,m.id,m.status,${limited("coalesce(m.kind,'') || ' ' || coalesce(m.status,'')",200)} AS _search,${limited(`coalesce(${jsonText('m.payload','$.message')},${jsonText('m.payload','$.notice.message')},${jsonText('m.payload','$.decision.message')},m.result)`)} AS preview,m.created,m.kind AS main_kind,${source} AS main_source FROM main_turns m`;
  }
  function safeFile(value){
    if(typeof value!=='string'||value.length>4096||value.includes('\0'))return null;
    try{const file=realpathSync(resolve(root,value)),info=lstatSync(file);return contains(root,file)&&info.isFile()?file:null;}catch{return null;}
  }
  function session(kind,id){
    if(!['router','main'].includes(kind)||!contextHas('id','mode','session_file','session_id','turn_id'))return null;
    const row=db.prepare(`SELECT substr(session_file,1,4097) AS session_file,session_id,turn_id FROM execution_contexts WHERE id=? AND mode${kind==='router'?"='router'":" IN ('user','review')"}`).get(id);
    const file=row&&safeFile(row.session_file);
    if(kind==='router')return file?{id:'observer-router:'+id,executor:'pi-subagents-sdk',session_file:file,cwd:root,revision:0}:null;
    return file&&validId(row.session_id)&&validId(row.turn_id)?{id:'observer-main:'+id,executor:'pi-subagents-sdk',session_file:file,cwd:root,revision:0,native_scope:{session_id:row.session_id,start_entry_id:row.turn_id}}:null;
  }
  function meta(kind,row){
    const record={id:String(row.id),kind,title:`${LABELS[kind]} · ${short(row.id,24)}`,status:short(row.status,80),preview:short(row.preview),has_session:!!session(kind,String(row.id))};
    if(Number.isFinite(row.created))record.created=Number(row.created);
    if(kind==='main'){record.source=row.main_source;record.title=`${row.main_source==='review'?'main 后台审阅':row.main_source==='user'?'main 用户输入':row.main_source==='reply'?'main 回复／交付':'main 来源未记录'} · ${short(row.id,20)}`;}
    if(kind==='message')record.title=`${short(row.sender_kind,30)} · ${short(row.message_kind,30)} · ${short(row.id,20)}`;
    if(kind==='router')record.title=`Router ${row.router_kind==='task_request'?'普通请求':row.router_kind==='team_message'?'内部消息':'来源未记录'} · ${short(row.id,20)}`;
    return record;
  }
  function get(kind,id){if(!table(TABLES[kind])||kind==='router'&&!routerReady())fail('OBSERVER_FLOW_UNAVAILABLE','此类运行记录所需的执行上下文尚未保存。');const row=db.prepare(`SELECT * FROM (${sourceSql(kind)}) WHERE id=?`).get(id);if(!row)fail('OBSERVER_FLOW_NOT_FOUND','没有找到这项运行记录。',404);return row;}
  function gaps(kind,id){
    const result=[];
    if((kind==='route'||kind==='message')&&(!routerReady()||!db.prepare(`SELECT 1 FROM execution_contexts WHERE mode='router' AND ${kind==='route'?'source_route_id':'source_message_id'}=?`).get(id)))result.push('此记录没有逐次 Router 执行上下文；旧记录和未使用 Router 的记录不会自动重建。');
    if(kind==='router'&&!session(kind,id))result.push('本次 Router 原生会话尚未生成或已不可读取。');
    if(kind==='main'&&!session(kind,id))result.push('未保存可验证的本轮原生会话关联；仅展示已保存的 main 处理与交付记录。');
    if(kind==='main'&&(!contextHas('id','mode','run_status','created','ended','error')||!db.prepare("SELECT 1 FROM execution_contexts WHERE id=? AND mode IN ('user','review') AND run_status IS NOT NULL").get(id)))result.push('未保存本轮 main 执行状态；不会据交付状态推断处理结果。');
    const jsonColumn=kind==='main'?['main_turns','payload','id']:kind==='message'?['team_messages','origin','message_id']:null;
    if(jsonColumn){const [name,column,key]=jsonColumn;if(db.prepare(`SELECT 1 FROM ${name} WHERE ${key}=? AND NOT json_valid(${column})`).get(id))result.push('部分结构化记录无效；其内容没有被推测或自动修复。');}
    return result;
  }
  function queryPage(sql,params,{cursor,limit,owner:bound},present){
    const after=cursor?decode(cursor):null;
    if(after&&(after.owner!==bound||!Number.isSafeInteger(after.sort)||!validCursorKey(after.key)))fail('OBSERVER_FLOW_CURSOR_INVALID','筛选或记录分区已改变，请重新读取。',400);
    const where=after?'WHERE (_sort < ? OR (_sort = ? AND _key > ?))':'';
    const values=after?[...params,after.sort,after.sort,after.key,limit+1]:[...params,limit+1];
    const rows=db.prepare(`SELECT * FROM (${sql}) ${where} ORDER BY _sort DESC,_key ASC LIMIT ?`).all(...values),page=rows.slice(0,limit),last=page.at(-1);
    return {items:page.map(present),next_cursor:rows.length>limit?encode({owner:bound,sort:last._sort,key:last._key}):null};
  }
  function field(kind,id,key,title){const value=textValue(kind,id,{type:'field',key});return {id:'field:'+key,title,preview:short(value.text),ref:reference(kind,id,'field',key)};}
  function overview(kind,id){
    if(kind==='route')return [field(kind,id,'user_original','当前用户原文'),field(kind,id,'handoff','main 移交要求'),field(kind,id,'context','必要近期上下文'),field(kind,id,'result','路由处理结果'),field(kind,id,'error','路由错误')];
    if(kind==='message')return [field(kind,id,'background','业务背景'),field(kind,id,'message','内部消息正文'),field(kind,id,'source','受信来源与关联'),field(kind,id,'routing','路由状态与重试'),field(kind,id,'error','路由错误')];
    if(kind==='main'){
      const error=db.prepare('SELECT substr(error,1,16001) AS error FROM main_turns WHERE id=?').get(id)?.error;
      return [field(kind,id,'input','本次输入／后台消息'),field(kind,id,'background','后台业务背景'),field(kind,id,'source','入口与交付渠道'),field(kind,id,'processing','main 执行状态'),field(kind,id,'result','最终正文'),field(kind,id,'decision','交付决定与进度'),...(typeof error==='string'&&error.trim()?[field(kind,id,'error','处理错误')]:[])];
    }
    const row=db.prepare("SELECT source_route_id AS route_id,source_message_id AS message_id FROM execution_contexts WHERE id=? AND mode='router'").get(id);
    return [field(kind,id,'execution','执行状态与已保存关联'),...(validId(row.route_id)?[{id:'route:'+row.route_id,title:'来源普通请求',preview:short(row.route_id),link:{kind:'route',id:row.route_id}}]:[]),...(validId(row.message_id)?[{id:'message:'+row.message_id,title:'来源内部消息',preview:short(row.message_id),link:{kind:'message',id:row.message_id}}]:[])];
  }
  function sectionQuery(kind,id,section){
    const no=notice=>({sql:'SELECT 0 AS _sort,\'none\' AS _key WHERE 0',params:[],notice});
    const router=()=>routerReady()?{sql:`SELECT rowid AS _sort,id AS _key,id,run_status AS status,${limited('error')} AS preview FROM execution_contexts WHERE mode='router' AND ${kind==='route'?'source_route_id':'source_message_id'}=?`,params:[id],type:'router'}:no('尚无逐次 Router 执行上下文。');
    if(section==='router'&&(kind==='route'||kind==='message'))return router();
    if(section==='attempts'&&kind==='router')return no('校验尝试从绑定原生会话按需读取');
    if(section==='plans'&&kind==='message')return table('team_route_plans')?{sql:`SELECT rowid AS _sort,cast(plan_id AS TEXT) AS _key,plan_id AS id,status,${limited("coalesce(error,'') || ' ' || source")} AS preview FROM team_route_plans WHERE message_id=?`,params:[id],type:'plan'}:no('尚无已保存的内部路由计划。');
    if(section==='admission'&&(kind==='route'||kind==='message')){
      if(!table('branch_admission_ops'))return no('尚无操作级准入记录。');
      if(kind==='message'&&!table('team_route_plans'))return no('没有已受理计划中的明确操作关联。');
      const match=kind==='route'?'o.batch_receipt=?':`o.id IN (SELECT ref.value FROM team_route_plans p,json_each(${jsonArray('p.operation_refs')}) ref WHERE p.message_id=? AND p.status='accepted' AND ref.type='text')`;
      const preview=`coalesce(o.error,'') || ' ' || coalesce(${jsonText('o.action','$.op')},'') || ' ' || coalesce(${jsonText('o.action','$.executor')},'')`;
      return {sql:`SELECT o.rowid AS _sort,o.id AS _key,o.id,o.status,${limited(preview)} AS preview,o.task_id FROM branch_admission_ops o WHERE ${match}`,params:[kind==='route'?'route:'+id:id],type:'operation'};
    }
    if(section==='deliveries'&&kind==='message')return table('team_deliveries')?{sql:`SELECT d.rowid AS _sort,cast(d.delivery_id AS TEXT) AS _key,d.delivery_id AS id,d.status,${limited("d.target_kind || ':' || d.target_id || ' ' || coalesce(d.blocked_reason,'')")} AS preview FROM team_deliveries d WHERE d.message_id=?`,params:[id],type:'delivery'}:no('尚无内部消息投递记录。');
    if(section==='routes'&&kind==='main')return table('execution_receipts')&&table('routes')?{sql:`SELECT r.rowid AS _sort,r.id AS _key,r.id,r.status,${limited('r.request')} AS preview FROM execution_receipts e JOIN routes r ON r.id=e.receipt_id WHERE e.context_id=?`,params:[id],type:'route'}:no('尚无本轮派单请求关联。');
    if(section==='tasks'&&kind==='main')return table('execution_tasks')&&table('tasks')?{sql:`SELECT t.rowid AS _sort,t.id || ':' || e.revision AS _key,t.id,t.status,${limited('t.title')} AS preview FROM execution_tasks e JOIN tasks t ON t.id=e.task_id WHERE e.context_id=?`,params:[id],type:'task'}:no('尚无本轮任务关联。');
    if(section==='messages'&&kind==='main'){
      if(!table('team_messages'))return no('尚无内部消息记录。');
      let where='m.execution_context_id=?';
      if(table('team_deliveries'))where+=` OR m.message_id IN (SELECT d.message_id FROM team_deliveries d,main_turns mt,json_each(${jsonArray('mt.payload','$.delivery_ids')}) incoming WHERE mt.id=? AND incoming.type='integer' AND d.delivery_id=incoming.value)`;
      return {sql:`SELECT m.rowid AS _sort,m.message_id AS _key,m.message_id AS id,m.route_status AS status,${limited('m.message')} AS preview FROM team_messages m WHERE ${where}`,params:table('team_deliveries')?[id,id]:[id],type:'message'};
    }
    if(section==='deliveries'&&kind==='main'){
      if(!table('team_deliveries')||!table('team_messages'))return no('尚无本轮内部消息投递关联。');
      return {sql:`SELECT d.rowid AS _sort,cast(d.delivery_id AS TEXT) AS _key,d.delivery_id AS id,d.status,${limited("d.target_kind || ':' || d.target_id || ' ' || coalesce(d.blocked_reason,'')")} AS preview FROM team_deliveries d JOIN team_messages m ON m.message_id=d.message_id WHERE m.execution_context_id=?`,params:[id],type:'delivery'};
    }
    if(section==='links'&&kind==='route'){
      const parts=[],params=[];
      if(table('execution_receipts')&&table('main_turns')){parts.push(`SELECT mt.rowid AS _sort,'main:' || mt.id AS _key,mt.id,mt.status,'main 处理轮次' AS preview,'main' AS link_kind FROM execution_receipts e JOIN main_turns mt ON mt.id=e.context_id WHERE e.receipt_id=?`);params.push(id);}
      if(table('tasks')){
        const sources=[];
        if(table('task_sources')){sources.push('SELECT s.task_id FROM task_sources s WHERE s.route_id=?');params.push(id);}
        if(table('branch_admission_ops')){sources.push(`SELECT ${jsonText('job.value','$.id')} FROM branch_admission_ops o,json_each(${jsonArray('o.result')}) job WHERE o.batch_receipt=? AND job.type='object'`);params.push('route:'+id);}
        if(sources.length)parts.push(`SELECT t.rowid AS _sort,'task:' || t.id AS _key,t.id,t.status,${limited('t.title')} AS preview,'task' AS link_kind FROM tasks t WHERE t.id IN (${sources.join(' UNION ')})`);
      }
      return parts.length?{sql:parts.join(' UNION '),params,type:'link'}:no('尚无可验证的 main 或任务关联。');
    }
    if(section==='links'&&kind==='message'){
      const parts=[],params=[];
      if(table('tasks')){parts.push(`SELECT t.rowid AS _sort,'source-task:' || t.id AS _key,t.id,t.status,${limited('t.title')} AS preview,'task' AS link_kind FROM tasks t JOIN team_messages m ON m.source_task_id=t.id WHERE m.message_id=?`);params.push(id);}
      if(table('team_deliveries')&&table('main_turns')){parts.push(`SELECT mt.rowid AS _sort,'main:' || mt.id AS _key,mt.id,mt.status,'main 接收审阅轮次' AS preview,'main' AS link_kind FROM team_deliveries d JOIN main_turns mt ON mt.id=d.receiver_key WHERE d.message_id=? AND d.target_kind='main'`);params.push(id);}
      if(table('team_deliveries')&&table('tasks')){parts.push(`SELECT t.rowid AS _sort,'target-task:' || t.id AS _key,t.id,t.status,${limited('t.title')} AS preview,'task' AS link_kind FROM tasks t JOIN team_deliveries d ON d.target_id=t.id WHERE d.message_id=? AND d.target_kind='task'`);params.push(id);}
      return parts.length?{sql:parts.join(' UNION '),params,type:'link'}:no('尚无可验证的来源任务或接收轮次关联。');
    }
    return no('此分区没有可读取的记录。');
  }
  function allowedChild(kind,id,type,key){
    if(type==='plan')return kind==='message'&&table('team_route_plans')&&!!db.prepare('SELECT 1 FROM team_route_plans WHERE message_id=? AND plan_id=?').get(id,key);
    if(type==='operation'){
      if(!table('branch_admission_ops'))return false;
      if(kind==='route')return !!db.prepare('SELECT 1 FROM branch_admission_ops WHERE batch_receipt=? AND id=?').get('route:'+id,key);
      return kind==='message'&&table('team_route_plans')&&!!db.prepare(`SELECT 1 FROM team_route_plans p,json_each(${jsonArray('p.operation_refs')}) ref JOIN branch_admission_ops o ON o.id=ref.value WHERE p.message_id=? AND p.status='accepted' AND ref.type='text' AND o.id=?`).get(id,key);
    }
    if(type==='delivery'){
      if(!table('team_deliveries'))return false;
      if(kind==='message')return !!db.prepare('SELECT 1 FROM team_deliveries WHERE message_id=? AND delivery_id=?').get(id,key);
      if(kind==='main'&&table('team_messages'))return !!db.prepare('SELECT 1 FROM team_deliveries d JOIN team_messages m ON m.message_id=d.message_id WHERE m.execution_context_id=? AND d.delivery_id=?').get(id,key);
    }
    return false;
  }
  function textValue(kind,id,{type,key}){
    const select=(sql,params=[id])=>db.prepare(sql).get(...params);
    const string=(sql,params)=>{const row=select(sql,params);return row?clipped(String(row.text??'未记录'),16000):{text:'未记录',truncated:false};};
    if(type==='field'){
      if(kind==='route'){
        if(key==='user_original')return table('route_origins')?string(`SELECT ${limited(jsonText('origin','$.confirmation'),16001)} AS text FROM route_origins WHERE route_id=?`):{text:'未保存独立用户原文。',truncated:false};
        const fields={handoff:'request',context:'context',error:'error'};
        if(fields[key])return string(`SELECT substr(${fields[key]},1,16001) AS text FROM routes WHERE id=?`);
        if(key==='result'){
          const row=select('SELECT substr(result,1,131073) AS data FROM routes WHERE id=?'),value=parsed(row?.data);
          return displayJSON(value?{tasks:taskResults(value.tasks),summary:typeof value.summary==='string'?short(value.summary,1000):undefined,question:typeof value.question==='string'?short(value.question,1000):undefined,no_action:value.no_action?{kind:short(value.no_action.kind,60),reason:short(value.no_action.reason,1000)}:undefined,pending_branches:Number.isSafeInteger(value.pending_branches)?value.pending_branches:undefined,failed_operations:Number.isSafeInteger(value.failed_operations)?value.failed_operations:undefined,admission_errors:Array.isArray(value.admission_errors)?value.admission_errors.slice(0,50).map(entry=>({id:short(entry?.id,512),error:short(entry?.error,1000)})):undefined}:{notice:row?.data?'路由结果过大或结构无效，未展开完整对象。':'尚无路由结果。'});
        }
      }
      if(kind==='message'){
        if(['background','message'].includes(key))return string(`SELECT substr(${key},1,16001) AS text FROM team_messages WHERE message_id=?`);
        if(key==='error')return string('SELECT substr(error,1,16001) AS text FROM team_messages WHERE message_id=?');
        if(key==='routing')return displayJSON(select('SELECT route_status,attempts,due AS next_retry_due,substr(error,1,1000) AS error FROM team_messages WHERE message_id=?'));
        if(key==='source'){
          const row=select(`SELECT sender_kind,source_task_id,source_revision,execution_context_id,in_reply_to,${limited(jsonText('origin','$.role'),80)} AS role,${limited(jsonText('origin','$.project'),200)} AS project,${limited(jsonText('origin','$.channel'),200)} AS channel,dispatch_class,route_status,attempts FROM team_messages WHERE message_id=?`);
          return displayJSON(row);
        }
      }
      if(kind==='main'){
        if(key==='source')return displayJSON(select('SELECT substr(route,1,200) AS delivery_route,kind AS input_kind FROM main_turns WHERE id=?'));
        if(key==='processing'){
          const row=contextHas('id','mode','run_status','created','ended','error')?select("SELECT run_status AS processing_status,created AS started,ended,substr(error,1,1000) AS error FROM execution_contexts WHERE id=? AND mode IN ('user','review')"):null;
          return displayJSON(row?.processing_status?row:{notice:'没有本轮 main 执行状态；历史状态不会据交付状态推断。'});
        }
        if(key==='input')return string(`SELECT ${limited(`coalesce(${jsonText('payload','$.message')},${jsonText('payload','$.notice.message')})`,16001)} AS text FROM main_turns WHERE id=?`);
        if(key==='background')return string(`SELECT ${limited(`coalesce(${jsonText('payload','$.notice.background')},${jsonText('payload','$.background')})`,16001)} AS text FROM main_turns WHERE id=?`);
        if(key==='result')return string(`SELECT ${limited(`coalesce(${jsonText('payload','$.decision.message')},result)`,16001)} AS text FROM main_turns WHERE id=?`);
        if(key==='error')return string('SELECT substr(error,1,16001) AS text FROM main_turns WHERE id=?');
        if(key==='decision'){
          const row=select(`SELECT status,kind,due,${optional('main_turns','attempts','main_turns','0')} AS attempts,${optional('main_turns','approved','main_turns','0')} AS approved,
            ${json('payload','$.decision.send')} AS send,${limited(json('payload','$.decision.attachment_ids'),8192)} AS attachment_ids,${limited(json('payload','$.delivered'),8192)} AS delivered,${jsonText('payload','$.reply_mode')} AS reply_mode FROM main_turns WHERE id=?`);
          return displayJSON({delivery_status:row.status,input_kind:row.kind,send:row.send===1?true:row.send===0?false:'尚未保存有效交付决定',attachment_ids:ids(parsed(row.attachment_ids)),delivered_parts:ids(parsed(row.delivered)),attempts:row.attempts,next_delivery_due:row.due,approved_order:row.approved,reply_mode:row.reply_mode,
            notice:'处理完成、批准外发和实际投递分别以各自已保存状态为准；静默不等于失败。'});
        }
      }
      if(kind==='router'&&key==='execution')return displayJSON(select("SELECT mode,source_route_id,source_message_id,parent_context_id,run_status AS processing_status,created AS started,ended,substr(error,1,1000) AS error FROM execution_contexts WHERE id=? AND mode='router'"));
      fail('OBSERVER_FLOW_REFERENCE_INVALID','此记录没有该正文引用。',400);
    }
    if(!allowedChild(kind,id,type,key))fail('OBSERVER_FLOW_REFERENCE_INVALID','正文引用不属于当前记录。',400);
    if(type==='plan'){
      const row=select('SELECT plan_id,attempt_no,status,source,substr(error,1,1000) AS error,substr(decision,1,131073) AS decision,substr(input_snapshot,1,131073) AS input_snapshot FROM team_route_plans WHERE plan_id=?',[key]);
      const snapshot=parsed(row.input_snapshot),source=snapshot?.source;
      return displayJSON({plan_id:row.plan_id,attempt:row.attempt_no,status:row.status,source:row.source,error:row.error,decision:plan(parsed(row.decision)),input:snapshot?{background:short(snapshot.background,16000),message:short(snapshot.message,16000),source:source?{sender_kind:short(source.sender_kind,40),source_task_id:short(source.source_task_id,512),source_revision:Number.isSafeInteger(source.source_revision)?source.source_revision:undefined,role:short(source.origin?.role,40),project:short(source.origin?.project,200),channel:short(source.origin?.channel,200)}:undefined}:{notice:'没有读取完整输入快照。'}});
    }
    if(type==='operation'){
      const row=select('SELECT id,seq,status,task_id,substr(action,1,131073) AS action,substr(result,1,131073) AS result,substr(error,1,1000) AS error,created FROM branch_admission_ops WHERE id=?',[key]);
      return displayJSON({id:row.id,seq:row.seq,status:row.status,task_id:row.task_id,action:action(parsed(row.action)),result:taskResults(parsed(row.result)),error:row.error,created:row.created});
    }
    const row=select('SELECT delivery_id,target_kind,target_id,target_revision,executor,status,blocked_reason,attempts,due,substr(error,1,1000) AS error,receiver_key,substr(receipt,1,8192) AS receipt FROM team_deliveries WHERE delivery_id=?',[key]);
    const receipt=parsed(row.receipt);delete row.receipt;
    return displayJSON({...row,receipt:receipt?{executor:short(receipt.executor,100),session_id:short(receipt.session_id,512),entry_id:short(receipt.entry_id,512),native_turn_id:short(receipt.native_turn_id,512),native_item_id:short(receipt.native_item_id,512)}:null});
  }
  return {
    root,
    listRecords({kind='route',query='',status='',source='',cursor=null,limit=20}={}){
      argumentsFor(kind);limitFor(limit);
      if(typeof query!=='string'||query.length>120||typeof status!=='string'||status.length>80)fail('OBSERVER_FLOW_ARGUMENT_INVALID','记录关键词或状态无效。',400);
      if(!MAIN_SOURCES.has(source)||(source&&kind!=='main'))fail('OBSERVER_FLOW_ARGUMENT_INVALID','Main 事件来源筛选无效。',400);
      const filter=hash([kind,query.trim(),status,source]);
      return read(()=>{
        if(!table(TABLES[kind])||kind==='router'&&!routerReady())return {available:false,records:[],next_cursor:null,gaps:[kind==='router'?'Router 执行上下文所需字段尚未保存；观察台没有创建或迁移它。':`${LABELS[kind]}记录表尚不存在；观察台没有创建或迁移它。`]};
        const clauses=[],params=[];
        if(query.trim()){clauses.push("(id LIKE ? ESCAPE '\\' OR _search LIKE ? ESCAPE '\\')");const word='%'+query.trim().replace(/[\\%_]/g,value=>'\\'+value)+'%';params.push(word,word);}
        if(status){clauses.push('status=?');params.push(status);}
        if(source){clauses.push('main_source=?');params.push(source);}
        const sql=`SELECT * FROM (${sourceSql(kind)}) ${clauses.length?'WHERE '+clauses.join(' AND '):''}`;
        const result=queryPage(sql,params,{cursor,limit,owner:filter},row=>meta(kind,row));
        return {available:true,records:result.items,next_cursor:result.next_cursor,...(kind==='route'?{notice:'普通派单记录没有独立创建时间，按账本记录顺序排列。'}:{})};
      },()=>({available:false,records:[],next_cursor:null,gaps:['运行账本尚不可读取。']}));
    },
    readRecord(kind,id,{section='overview',cursor=null,limit=20}={}){
      argumentsFor(kind,id);limitFor(limit);if(!SECTIONS[kind].includes(section))fail('OBSERVER_FLOW_ARGUMENT_INVALID','记录分区无效。',400);
      return read(()=>{
        const row=get(kind,id),record=meta(kind,row),sections=SECTIONS[kind].map(value=>({id:value,label:SECTION_NAMES[value]})),missing=gaps(kind,id),bound=owner(kind,id,section);
        if(section==='overview'){
          const values=overview(kind,id),after=cursor?decode(cursor):{owner:bound,offset:0};
          if(after.owner!==bound||!Number.isSafeInteger(after.offset)||after.offset<0||after.offset>values.length)fail('OBSERVER_FLOW_CURSOR_INVALID','概况分页位置无效。',400);
          return {record,section,sections,items:values.slice(after.offset,after.offset+limit),next_cursor:after.offset+limit<values.length?encode({owner:bound,offset:after.offset+limit}):null,gaps:missing};
        }
        const spec=sectionQuery(kind,id,section),result=queryPage(spec.sql,spec.params,{cursor,limit,owner:bound},item=>{
          const type=spec.type||'link',linkKind=type==='link'?item.link_kind:type;
          return {id:String(item._key),title:`${type==='operation'?'准入操作':type==='delivery'?'内部投递':type==='plan'?'路由计划':LABELS[linkKind]||'关联任务'} · ${short(item.id,60)}`,status:short(item.status,80),preview:short(item.preview),
            ...(['plan','operation','delivery'].includes(type)?{ref:reference(kind,id,type,String(item.id))}:{}),...(type==='operation'&&validId(item.task_id)?{link:{kind:'task',id:item.task_id}}:(KINDS.has(linkKind)||linkKind==='task')&&validId(item.id)?{link:{kind:linkKind,id:String(item.id)}}:{})};
        });
        return {record,section,sections,...result,gaps:missing,...(spec.notice?{notice:spec.notice}:{})};
      },()=>fail('OBSERVER_FLOW_UNAVAILABLE','运行账本尚不可读取。'));
    },
    readText(kind,id,ref){
      argumentsFor(kind,id);const value=decode(ref);if(value.owner!==owner(kind,id,'text')||typeof value.type!=='string'||!validId(value.key))fail('OBSERVER_FLOW_REFERENCE_INVALID','正文引用不属于当前记录。',400);
      return read(()=>{get(kind,id);const result=textValue(kind,id,value);return {id:short(value.type+':'+value.key,600),text:result.text.slice(0,16000),truncated:!!result.truncated,limit:16000};},()=>fail('OBSERVER_FLOW_UNAVAILABLE','运行账本尚不可读取。'));
    },
    nativeSession(kind,id){argumentsFor(kind,id);return read(()=>{get(kind,id);return session(kind,id);},()=>null);},
    readGraph(id,options={}){argumentsFor('main',id);return read(()=>{db.exec('BEGIN');try{return readMainGraph(db,id,options);}finally{db.exec('ROLLBACK');}},()=>fail('OBSERVER_FLOW_UNAVAILABLE','运行账本尚不可读取。'));},
    close(){if(!closed){closed=true;db?.close();}},
  };
}
