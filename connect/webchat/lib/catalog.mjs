import {registerPublicReplyFilter} from '../../../core/agent/runtime/public-reply-filter.mjs';
import {DatabaseSync} from 'node:sqlite';
import {lstatSync,realpathSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {ARTIFACT_LIMITS,ARTIFACT_ID,listPublishedArtifacts,readPublishedArtifact,readingReference} from '../../../core/agent/runtime/artifact-reader.mjs';
import {cleanExecution} from '../frontend/stream.mjs';
import {createWebInputStore,publicWebInputs,WEB_INPUT_SHA} from '../../../core/agent/runtime/webchat-attachments.mjs';

export const CATALOG_LIMITS=Object.freeze({messages:50,statuses:300,pageBytes:1024*1024,textChars:262144,textBytes:768*1024});
export const DEFAULT_WEB_ROUTES=Object.freeze(['webchat:bernard','bridge:web:bernard','bridge:web-admin:bernard']);
const statusFor=value=>value==='cancelled'?'cancelled':['failed','interrupted','steer_blocked'].includes(value)?'failed':
  ['decided','sending','delivered','suppressed','completed'].includes(value)?'completed':
  ['pending','running','steering'].includes(value)?'accepted':'unknown';
const safePayload="CASE WHEN json_valid(payload) THEN payload ELSE '{}' END";
const json=name=>`json_extract(${safePayload},'${name}')`;
const jsonType=name=>`json_type(${safePayload},'${name}')`;
const userText=json('$.message'),assistantText=json('$.decision.message');
const privateTurn="kind='web_attachment'";
const userCondition=`${jsonType('$.message')}='text' AND ((${json('$.type')}='prompt' AND length(${userText})>0) OR (${privateTurn} AND ${json('$.type')}='attachment_prompt'))`;
const assistantCondition=`typeof(approved)='integer' AND approved BETWEEN 1 AND 9007199254740991 AND ${jsonType('$.decision.send')}='true' AND ${jsonType('$.decision.message')}='text' AND length(${assistantText})>0 AND CASE WHEN kind IN ('review','scheduled') THEN NOT bernard_withheld_reply(kind,${assistantText},${json('$.publicReplyVersion')}) ELSE 1 END`;
const safeRow="typeof(id)='text' AND length(id) BETWEEN 1 AND 512 AND typeof(created)='integer' AND created BETWEEN 0 AND 8640000000000000 AND rowid BETWEEN 1 AND 9007199254740991";
const fail=(code,message,status=503)=>{throw Object.assign(new Error(message),{code,status});};
const encode=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
const integer=value=>Number.isSafeInteger(value)&&value>=0;
const pair=value=>Array.isArray(value)&&value.length===2&&value.every(integer);
const fingerprint=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,32);
const compare=(left,right)=>left.created-right.created||left.rid-right.rid||left.role_order-right.role_order;
const attachmentError=code=>({web_input_changed:'附件原件无法核对，未交给模型。',web_input_disabled:'Webchat 附件来源不可用，未处理附件。',
  web_input_model_vision:'当前 main 模型或网关不支持图片，未生成回复。',web_input_model_transport:'当前 main 模型请求失败或超时，未生成回复。',
  web_input_model_outcome_unknown:'上游处理结果未确认，系统已停止自动尝试。',
  web_input_model_bad_request:'模型网关拒绝了附件请求（HTTP 400），未生成回复。',
  web_input_model_destination:'模型目的地或授权范围已变化，已停止尝试。',
  web_input_retry_exhausted:'附件问答已用完自动尝试预算，未生成回复。',
  web_input_model_failed:'当前 main 模型没有返回可用的附件回复。',main_outcome_unknown:'服务中断，附件处理结果未确认；不会自动重跑。'})[code];

function routesFor(value){
  if(!Array.isArray(value)||!value.length||value.length>8||value.some(route=>typeof route!=='string'||!route.length||route.length>200||/[\x00-\x20\x7f]/.test(route)||/^(?:internal|a2a):/.test(route)))
    fail('WEBCHAT_INVALID_ROUTES','聊天记录只能绑定明确的 Web 来源。',400);
  return [...new Set(value)].sort();
}
function decode(value,source,kind){
  try{
    if(typeof value!=='string'||value.length>2048||!/^[A-Za-z0-9_-]+$/.test(value))throw Error();
    const cursor=JSON.parse(Buffer.from(value,'base64url').toString('utf8'));
    if(!cursor||Object.keys(cursor).sort().join(',')!=='a,kind,source,u,v'||cursor.v!==1||cursor.kind!==kind||cursor.source!==source||!integer(cursor.u)||!pair(cursor.a))throw Error();
    return cursor;
  }catch{fail('WEBCHAT_INVALID_CURSOR','聊天分页位置无效或来源已改变，请重新加载。',400);}
}
function checkedOptions(input){
  if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(key=>!['after','before','limit'].includes(key)))
    fail('WEBCHAT_INVALID_QUERY','聊天查询参数无效。',400);
  const {after=null,before=null,limit=30}=input;
  if(after!==null&&before!==null||!Number.isSafeInteger(limit)||limit<1||limit>CATALOG_LIMITS.messages)
    fail('WEBCHAT_INVALID_QUERY','请使用一个分页方向，每页最多 50 条消息。',400);
  return {after,before,limit};
}
function clippedText(value){
  let prefix=value.slice(0,CATALOG_LIMITS.textChars);
  if(/[\uD800-\uDBFF]$/.test(prefix))prefix=prefix.slice(0,-1);
  const characters=[...prefix];
  let bytes=0,end=0;
  for(;end<characters.length;end++){
    const size=Buffer.byteLength(characters[end]);
    if(bytes+size>CATALOG_LIMITS.textBytes)break;
    bytes+=size;
  }
  const text=characters.slice(0,end).join('');
  return {text,truncated:text.length<value.length};
}

/** User-visible text only. The source connection is read-only and never migrates broker state.
 * Both directions consume independent user-rowid and assistant-approval prefixes. Creation
 * time chooses between stream heads, but never defines a cursor boundary: late approval of
 * an old row must not hide intervening users when the browser reloads an evicted page.
 */
export function createCatalog(instanceRoot,{allowedRoutes=DEFAULT_WEB_ROUTES,attachmentSubject}={}){
  const routes=routesFor(allowedRoutes);
  let root;
  try{
    if(typeof instanceRoot!=='string'||!instanceRoot.trim())throw Error();
    const requested=resolve(instanceRoot),info=lstatSync(requested);
    if(info.isSymbolicLink())fail('WEBCHAT_UNSAFE_SOURCE','实例运行根不能是符号链接。',403);
    if(!info.isDirectory())throw Error();
    root=realpathSync(requested);
  }catch(error){if(error.code?.startsWith('WEBCHAT_'))throw error;fail('WEBCHAT_NOT_CONNECTED','请明确指定已有的 Bernard 实例运行根。');}
  const filename=join(root,'.bernard/agent/tasks.sqlite');
  function paths(){
    try{
      for(const part of ['.bernard','.bernard/agent']){
        const target=join(root,part),info=lstatSync(target);
        if(info.isSymbolicLink()||!info.isDirectory()||realpathSync(target)!==target)fail('WEBCHAT_UNSAFE_SOURCE','实例账本目录不安全。',403);
      }
      const info=lstatSync(filename);
      if(info.isSymbolicLink()||!info.isFile()||info.nlink!==1||realpathSync(filename)!==filename)fail('WEBCHAT_UNSAFE_SOURCE','实例账本必须是普通文件。',403);
      for(const suffix of ['-wal','-shm']){
        try{const side=lstatSync(filename+suffix);if(side.isSymbolicLink()||!side.isFile()||side.nlink!==1)fail('WEBCHAT_UNSAFE_SOURCE','实例账本辅助文件不安全。',403);}
        catch(error){if(error.code!=='ENOENT')throw error;}
      }
      return info;
    }catch(error){if(error.code?.startsWith('WEBCHAT_'))throw error;fail('WEBCHAT_NOT_CONNECTED','实例账本不存在或不可读取。');}
  }
  if(attachmentSubject!==undefined&&!WEB_INPUT_SHA.test(attachmentSubject))fail('WEBCHAT_INVALID_SOURCE','附件主体无效。');
  const inputStore=createWebInputStore(root);
  const inputScope=attachmentSubject?`route='webchat:bernard' AND ${json('$.webSubject')}='${attachmentSubject}'`:'0';
  // Both kinds occupy the assistant cursor, but an intermediate append has no decision or approval.
  const parentTextCondition=`kind='parent_text' AND status='published' AND approved=0 AND (${inputScope}) AND ${jsonType('$.text')}='text' AND length(${json('$.text')})>0 AND ${jsonType('$.afterApproval')}='integer'`;
  const published=`((kind!='parent_text' AND ${assistantCondition}) OR (${parentTextCondition}))`;
  const sequence=`CASE WHEN kind='parent_text' THEN ${json('$.afterApproval')} ELSE approved END`;
  const initial=paths(),source=fingerprint([root,initial.dev,initial.ino,initial.birthtimeMs,routes,...(attachmentSubject?[attachmentSubject]:[])]);
  let db,closed=false,invalidated=false;
  const same=info=>info.dev===initial.dev&&info.ino===initial.ino&&info.birthtimeMs===initial.birthtimeMs;
  const reviewScope=attachmentSubject?`${json('$.webActivitySubject')}='${attachmentSubject}'`:'0';
  const routeCondition=`route IN (${routes.map(()=>'?').join(',')}) AND ${safeRow} AND (${jsonType('$.webActivitySubject')} IS NULL OR ${jsonType('$.webActivitySubject')}='null' OR ${reviewScope}) AND ((${jsonType('$.webSubject')} IS NULL AND kind IS NOT 'web_attachment') OR (${inputScope}))`;
  const publicError=attachmentSubject?`CASE WHEN ${privateTurn} THEN substr(error,1,64) ELSE NULL END AS error`:'NULL AS error';
  try{
    db=new DatabaseSync(filename,{readOnly:true});registerPublicReplyFilter(db);
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=100;');
    db.prepare('SELECT rowid,id,route,payload,status,created,approved FROM main_turns LIMIT 0').all();
    if(!same(paths()))fail('WEBCHAT_SOURCE_CHANGED','实例账本已被替换，请重新启动聊天服务。',409);
  }catch(error){db?.close();if(error.code?.startsWith('WEBCHAT_'))throw error;fail('WEBCHAT_INCOMPATIBLE_SOURCE','实例账本结构不可读取；聊天服务不会初始化或迁移它。');}
  function read(operation){
    if(closed)fail('WEBCHAT_CLOSED','聊天记录连接已关闭。');
    if(invalidated)fail('WEBCHAT_SOURCE_CHANGED','实例账本已改变，请重新启动聊天服务。',409);
    try{
      if(!same(paths())){invalidated=true;fail('WEBCHAT_SOURCE_CHANGED','实例账本已被替换，请重新启动聊天服务。',409);}
      db.exec('BEGIN;');
      try{const result=operation();if(!same(paths())){invalidated=true;fail('WEBCHAT_SOURCE_CHANGED','实例账本已被替换，请重新启动聊天服务。',409);}return result;}
      finally{db.exec('ROLLBACK;');}
    }catch(error){
      if(error.code?.startsWith('WEBCHAT_')){if(['WEBCHAT_UNSAFE_SOURCE','WEBCHAT_NOT_CONNECTED'].includes(error.code))invalidated=true;throw error;}
      if(/busy|locked/i.test(error.message||''))fail('WEBCHAT_SOURCE_BUSY','实例账本暂时忙，请稍后重试。');
      fail('WEBCHAT_READ_FAILED','暂时无法读取聊天记录。');
    }
  }
  const descriptor=(role,extra='')=>`SELECT rowid AS rid,id,kind,${publicError},created,substr(coalesce(status,''),1,48) AS status,${role==='user'?'0':sequence} AS pub_seq,${role==='user'?0:1} AS role_order FROM main_turns WHERE ${routeCondition} AND ${role==='user'?userCondition:published} ${extra}`;
  function upper(){
    const u=db.prepare(`SELECT max(rowid) AS n FROM main_turns WHERE ${routeCondition} AND ${userCondition}`).get(...routes).n||0;
    const a=db.prepare(descriptor('assistant')+' ORDER BY pub_seq DESC,rid DESC LIMIT 1').get(...routes);
    return {v:1,kind:'live',source,u,a:a?[a.pub_seq,a.rid]:[0,0]};
  }
  function message(row){
    if(row.kind==='parent_text'){
      const raw=db.prepare(`SELECT ${json('$.text')} AS text FROM main_turns WHERE rowid=?`).get(row.rid);
      return {id:row.id,role:'assistant',text:raw.text,createdAt:new Date(row.created).toISOString(),intermediate:true};
    }
    const role=row.role_order===0?'user':'assistant',expression=role==='user'?userText:assistantText;
    const value=db.prepare(`SELECT substr(${expression},1,?) AS text,substr(${json('$.readingContext')},1,4096) AS reading,substr(${json('$.execution')},1,131072) AS execution FROM main_turns WHERE rowid=?`).get(CATALOG_LIMITS.textChars+1,row.rid);
    const clipped=clippedText(value.text);
    let readingContext;
    if(role==='user'&&value.reading){try{
      const ref=JSON.parse(value.reading);
      if((ref.kind===undefined||ref.kind==='artifact')&&ARTIFACT_ID.test(ref.artifactId)&&Number.isSafeInteger(ref.revision)&&ref.revision>0&&typeof ref.title==='string'&&ref.title.length<=ARTIFACT_LIMITS.title&&typeof ref.workId==='string'&&ref.workId.length<=1024)
        readingContext={kind:'artifact',artifactId:ref.artifactId,revision:ref.revision,title:ref.title,workId:ref.workId,viewMode:'reading'};
      else if(ref.kind==='document'&&ARTIFACT_ID.test(ref.documentId)&&Number.isSafeInteger(ref.revision)&&ref.revision>0&&typeof ref.title==='string'&&ref.title.length<=ARTIFACT_LIMITS.title&&ref.viewMode==='reading')
        readingContext={kind:'document',documentId:ref.documentId,revision:ref.revision,title:ref.title,viewMode:'reading'};
    }catch{}}
    let execution;
    if(value.execution){try{execution=cleanExecution(JSON.parse(value.execution));if(execution?.id!==row.id)execution=undefined;}catch{}}
    let attachmentFields;
    if(row.kind==='web_attachment'){
      const raw=role==='user'&&db.prepare(`SELECT substr(${json('$.webParts')},1,8192) AS parts FROM main_turns WHERE rowid=?`).get(row.rid)?.parts;
      let attachments;
      if(raw)try{attachments=publicWebInputs(JSON.parse(raw));}catch{}
      const attachmentFailure=role==='user'&&attachmentError(row.error);
      const handoffInput=role==='user'&&db.prepare(`SELECT 1 AS found FROM main_turns WHERE rowid=? AND ${jsonType('$.webHandoff')}='array'`).get(row.rid);
      attachmentFields={privateInput:true,...(handoffInput?{handoffInput:true}:{}),...(attachments?.length?{attachments}:{}),...(attachmentFailure?{attachmentFailure}:{})};
    }
    if(role==='user'&&row.kind!=='web_attachment'&&attachmentError(row.error))attachmentFields={attachmentFailure:attachmentError(row.error)};
    return {id:role==='user'?row.id:'assistant:'+row.id,role,text:clipped.text,createdAt:new Date(row.created).toISOString(),status:statusFor(row.status),requestId:row.id,...(readingContext?{readingContext}:{}),...(execution?{execution}:{}),...(clipped.truncated?{truncated:true}:{}),...attachmentFields};
  }
  function fill(rows,limit){
    const selected=[];let bytes=4096;
    for(const row of rows){
      if(selected.length>=limit)break;
      const item=message(row),size=Buffer.byteLength(JSON.stringify(item))+1;
      if(bytes+size>CATALOG_LIMITS.pageBytes)break;
      selected.push({row,item});bytes+=size;
    }
    return selected;
  }
  function merge(users,assistants,limit,descending=false){
    const merged=[];let u=0,a=0;
    // Each stream is consumed in its own key order, even when creation times differ.
    while(merged.length<=limit&&(u<users.length||a<assistants.length)){
      if(u<users.length&&(a>=assistants.length||(descending?compare(users[u],assistants[a])>=0:compare(users[u],assistants[a])<=0)))merged.push(users[u++]);
      else merged.push(assistants[a++]);
    }
    return merged;
  }
  function artifactRead(operation){return read(()=>{try{return operation();}catch(error){
    if(['artifact_invalid_reference','artifact_invalid_query','artifact_invalid_cursor','artifact_invalid_reading_context'].includes(error.code))fail('WEBCHAT_INVALID_QUERY','方案查询参数或阅读引用无效。',400);
    throw error;
  }});}
  return {
    root,
    listArtifacts(input={}){return artifactRead(()=>listPublishedArtifacts(db,input,source));},
    getArtifact(id,revision,options){return artifactRead(()=>readPublishedArtifact(db,id,revision,'bernard',options));},
    resolveReadingContext(value){return artifactRead(()=>{
      const ref=readingReference(value);if(!ref)return undefined;
      const artifact=readPublishedArtifact(db,ref.artifactId,ref.revision,'bernard',{metadataOnly:true});
      if(!artifact)fail('WEBCHAT_ARTIFACT_NOT_FOUND','方案尚未公开或版本不存在。',404);
      return {...ref,title:artifact.title,workId:artifact.workId};
    });},
    assertSource(){return read(()=>true);},
    listRecentStatuses(limit=CATALOG_LIMITS.statuses){
      if(!Number.isSafeInteger(limit)||limit<1||limit>CATALOG_LIMITS.statuses)
        fail('WEBCHAT_INVALID_QUERY','每次最多读取 300 条最近消息状态。',400);
      return read(()=>db.prepare(`SELECT id,kind,${publicError},substr(coalesce(status,''),1,48) AS status FROM main_turns WHERE ${routeCondition} AND ${userCondition} ORDER BY rowid DESC LIMIT ?`)
        .all(...routes,limit).map(row=>({id:row.id,status:statusFor(row.status),...(attachmentError(row.error)?{attachmentFailure:attachmentError(row.error)}:{})})));
    },
    getInputAttachment(requestId,index){
      if(!Number.isInteger(index)||index<0||index>3)return null;
      return read(()=>{
        const row=db.prepare(`SELECT ${json('$.webBatch')} AS batch,substr(${json('$.webParts')},1,8192) AS parts FROM main_turns WHERE ${routeCondition} AND ${privateTurn} AND id=?`).get(...routes,requestId);
        if(!row)return null;
        try{return inputStore.read(row.batch,JSON.parse(row.parts),index);}catch{return null;}
      });
    },
    getUserMessage(requestId){
      if(typeof requestId!=='string'||!requestId.length||requestId.length>512||/[\x00-\x1f\x7f]/.test(requestId))
        fail('WEBCHAT_INVALID_REQUEST','消息编号无效。',400);
      return read(()=>{
        const row=db.prepare(descriptor('user','AND id=?')+' LIMIT 1').get(...routes,requestId);
        return row?message(row):null;
      });
    },
    listMessages(input={}){
      const {after,before,limit}=checkedOptions(input);
      return read(()=>{
        if(after!==null){
          const cursor=decode(after,source,'live');
          const users=db.prepare(descriptor('user','AND rowid>?')+' ORDER BY rowid ASC LIMIT ?').all(...routes,cursor.u,limit+1);
          const assistants=db.prepare(descriptor('assistant','AND (pub_seq>? OR (pub_seq=? AND rowid>?))')+' ORDER BY pub_seq ASC,rowid ASC LIMIT ?').all(...routes,cursor.a[0],cursor.a[0],cursor.a[1],limit+1);
          const merged=merge(users,assistants,limit);
          const selected=fill(merged,limit),next={...cursor,a:[...cursor.a]};
          for(const {row} of selected){if(row.role_order===0)next.u=row.rid;else next.a=[row.pub_seq,row.rid];}
          // The preceding prefix is the input live cursor, regardless of this page's timestamps.
          const history=selected.length?encode({...cursor,kind:'history'}):null;
          return {messages:selected.map(value=>value.item),after:encode(next),before:history,hasMore:selected.length<merged.length};
        }
        const cursor=before===null?upper():decode(before,source,'history');
        const users=db.prepare(descriptor('user','AND rowid<=?')+' ORDER BY rowid DESC LIMIT ?').all(...routes,cursor.u,limit+1);
        const assistants=db.prepare(descriptor('assistant','AND (pub_seq<? OR (pub_seq=? AND rowid<=?))')+' ORDER BY pub_seq DESC,rowid DESC LIMIT ?').all(...routes,cursor.a[0],cursor.a[0],cursor.a[1],limit+1);
        const rows=merge(users,assistants,limit,true),selected=fill(rows,limit),next={...cursor,kind:'history',a:[...cursor.a]};
        for(const {row} of selected){if(row.role_order===0)next.u=row.rid-1;else next.a=[row.pub_seq,row.rid-1];}
        const hasMore=selected.length<rows.length;
        return {messages:selected.map(value=>value.item).reverse(),after:encode({v:1,kind:'live',source,u:cursor.u,a:cursor.a}),
          before:hasMore?encode(next):null,hasMore};
      });
    },
    close(){if(!closed){closed=true;db.close();}},
  };
}
