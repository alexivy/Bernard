// All records below are synthetic. No broker, model or runtime files are accessed.
import {paginateMainGraph} from './main-graph.mjs';
const types=new Set(['route','message','router','main']);
const encode=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
const error=(message,status=400)=>Object.assign(Error(message),{code:'OBSERVER_FLOW_INVALID',status});
const sections={route:[['overview','请求与结果'],['router','Router 执行'],['admission','任务准入'],['links','关联记录']],
  message:[['overview','消息内容'],['plans','路由计划'],['admission','任务准入'],['deliveries','接收与投递'],['router','Router 执行'],['links','关联记录']],
  router:[['overview','执行关联'],['attempts','计划校验']],
  main:[['overview','输入与交付决定'],['routes','派单请求'],['messages','内部消息'],['tasks','关联任务'],['deliveries','交付状态']]};
const identifier=(kind,index)=>`demo-${kind}-${String(index+1).padStart(3,'0')}`;
function decode(value){try{if(typeof value!=='string'||value.length>2048)throw Error();return JSON.parse(Buffer.from(value,'base64url').toString('utf8'));}catch{throw error('分页或详情引用无效。');}}

export function createDemoFlows(){
  const now=Date.now();
  const records=Object.fromEntries([...types].map(kind=>[kind,Array.from({length:43},(_,index)=>({id:identifier(kind,index),kind,
    title:kind==='main'?['用户输入：核对示例模块','后台审阅：无需外发','交付决定：等待重试','用户输入：模型处理失败'][index%4]:kind==='router'?`Router 执行 · ${index+1}`:kind==='message'?`内部协作消息 · ${index+1}`:`普通派单请求 · ${index+1}`,
    status:kind==='main'?['delivered','suppressed','decided','failed'][index%4]:kind==='router'?['completed','completed','interrupted','failed'][index%4]:kind==='message'?['routed','no_delivery','route_failed','routed'][index%4]:['completed','waiting_capacity','failed','completed'][index%4],
    ...(kind==='main'?{source:['user','review','reply','user'][index%4]}:{}),...(kind!=='route'?{created:now-index*60000}:{}),preview:'合成处理链路，仅演示真实 ID 关联的展示方式。',has_session:['router','main'].includes(kind)&&index%4!==3}))]));
  function selected(kind,id){if(!types.has(kind))throw error('记录类型无效。');const index=records[kind].findIndex(row=>row.id===id);if(index<0)throw error('记录不存在。',404);return {record:records[kind][index],index};}
  function rows(kind,id,section){
    const {index}=selected(kind,id),link=(target,targetId,title)=>({id:`link-${target}-${targetId}`,title,preview:`关联编号：${targetId}`,link:{kind:target,id:targetId}});
    const text=(key,title,value,status)=>({id:key,title,status,preview:value.slice(0,600),text:value});
    if(section==='overview')return kind==='main'?[text('input','本轮输入',index%4===1?'合成后台结果：已核对，无需打扰用户。':'合成用户要求：请核对示例模块。'),text('decision','main 交付决定',JSON.stringify({send:index%4!==1,message:index%4===1?'':'已核对示例模块。',attachment_ids:[],delivered_parts:index%4===0?['text']:[],delivery_status:records.main[index].status,model_status:index%4===3?'failed':'completed'},null,2)),text('result','最终正文',index%4===1?'NO_REPLY':'已核对示例模块，并保留了验证结果。'),...(index%4===3?[text('error','处理错误','合成模型处理失败。','failed')]:[])]:
      kind==='router'?[link(index%2?'message':'route',identifier(index%2?'message':'route',index),'对应的输入记录'),text('execution','原生执行关联','合成 Router 会话，每次路由独立关联。具体工具输入与校验结果见会话过程。')]:
      [text('request',kind==='route'?'用户当前原文':'内部消息正文','请在当前授权内核对合成示例模块。'),text('background',kind==='route'?'main 移交前情':'业务背景','已完成基础检查，待核对工具返回与任务执行状态。'),text('result','处理结果','记录以已保存的决定为准；已受理不表示执行完成。')];
    if(section==='router')return [link('router',identifier('router',index),'本次 Router 执行')];
    if(section==='routes')return [link('route',identifier('route',index),'main 提交的派单请求')];
    if(section==='messages')return [link('message',identifier('message',index),'关联内部消息')];
    if(section==='tasks')return [link('task',`demo-${String(index%47+1).padStart(3,'0')}`,'关联执行分支')];
    if(section==='links')return [link('main',identifier('main',index),'main 处理轮次'),link('task',`demo-${String(index%47+1).padStart(3,'0')}`,'任务执行过程')];
    return Array.from({length:43},(_,i)=>section==='plans'||section==='attempts'?text(`attempt-${i+1}`,`第 ${i+1} 次计划校验`,JSON.stringify({attempt:i+1,outcome:i===0?'rejected':'accepted',effect:i===0?'none':'committed',reason:i===0?'合成校验：候选版本已变化。':'合成校验：计划已受理。'},null,2),i===0?'rejected':'accepted'):
      section==='admission'?text(`op-${i+1}`,`准入操作 ${i+1}`,JSON.stringify({op:'start',executor:['pi-subagents-sdk','codex-cli','claude-code'][i%3],status:i===0?'pending':'admitted'},null,2),i===0?'pending':'admitted'):
      {...text(`delivery-${i+1}`,`投递 ${i+1}`,JSON.stringify({status:index%4===2?'blocked':'delivered',attempts:index%4===2?2:1,blocked_reason:index%4===2?'waiting_capacity':null,receipt:index%4===2?'尚未确认':'合成持久接收回执'},null,2),index%4===2?'blocked':'delivered'),...(i===0?{link:{kind:'main',id:identifier('main',index)}}:{})});
  }
  return {
    listRecords({kind='route',query='',status='',source='',cursor=null,limit=20}={}){
      if(!types.has(kind))throw error('记录类型无效。');
      if(!['','user','review','reply'].includes(source)||(source&&kind!=='main'))throw error('Main 事件来源筛选无效。');
      const key=JSON.stringify([kind,query,status,source]),point=cursor?decode(cursor):{offset:0,key};
      if(point.key!==key||!Number.isSafeInteger(point.offset)||point.offset<0)throw error('分页条件已变化。');
      const matches=records[kind].filter(row=>(!query||`${row.id} ${row.kind} ${row.title} ${row.status}`.includes(query))&&(!status||row.status===status)&&(!source||row.source===source));
      return {available:true,records:matches.slice(point.offset,point.offset+limit),next_cursor:point.offset+limit<matches.length?encode({offset:point.offset+limit,key}):null,notice:'合成链路预览；未访问 Bernard 实例。'};
    },
    readRecord(kind,id,{section='overview',cursor=null,limit=20}={}){
      const {record,index}=selected(kind,id),available=sections[kind];if(!available.some(([name])=>name===section))throw error('记录分区无效。');
      const point=cursor?decode(cursor):{kind,id,section,offset:0};
      if(point.kind!==kind||point.id!==id||point.section!==section||!Number.isSafeInteger(point.offset)||point.offset<0)throw error('分页条件已变化。');
      const values=rows(kind,id,section),items=values.slice(point.offset,point.offset+limit).map((value,i)=>{const {text,...item}=value;return {...item,...(text!==undefined?{ref:encode({kind,id,section,index:point.offset+i})}:{})};});
      return {record,section,sections:available.map(([id,label])=>({id,label})),items,next_cursor:point.offset+limit<values.length?encode({...point,offset:point.offset+limit}):null,
        ...(index%4===3?{gaps:['本条合成示例缺少原生会话关联，仅可查看已保存的处理结果。']}:{})};
    },
    readText(kind,id,ref){selected(kind,id);const point=decode(ref);if(point.kind!==kind||point.id!==id||!Number.isSafeInteger(point.index)||point.index<0)throw error('详情引用不属于当前记录。');const item=rows(kind,id,point.section)[point.index];if(!item||typeof item.text!=='string')throw error('详情不存在。',404);return {id:item.id,text:item.text.slice(0,16000),truncated:item.text.length>16000,limit:16000};},
    nativeSession(kind,id){const {record}=selected(kind,id);return record.has_session?{id:`demo-native-${kind}:${id}`,executor:'pi-subagents-sdk',session_file:'synthetic-only',cwd:'/synthetic',revision:1}:null;},
    readGraph(id,{cursor=null}={}){
      const {index}=selected('main',id),nodes=[],edges=[];
      const add=(kind,offset,depth)=>{
        const record=kind==='task'?{id:`demo-${String((index+offset)%47+1).padStart(3,'0')}`,title:'合成执行分支',status:'completed',revision:1}:records[kind][(index+offset)%records[kind].length];
        const value={kind,id:record.id,title:record.title,status:record.status,depth,...(kind==='task'?{revision:1,current_revision:1,historical:false}:{})};value.key=kind+':'+value.id+(kind==='task'?'@1':'');nodes.push(value);return value;
      };
      const connect=(from,to,label)=>edges.push({from:from.key,to:to.key,label});
      let previous=add('main',0,0);
      for(let round=0;round<3;round++){
        const router=add('router',round*2,round*4+1);connect(previous,router,'Main 移交');
        const task=add('task',round*2,round*4+2);connect(router,task,'已准入任务');
        if(round===0){const sibling=add('task',1,2);connect(router,sibling,'已准入任务');}
        const returning=add('router',round*2+1,round*4+3);connect(task,returning,'Branch 消息');
        previous=add('main',round+1,round*4+4);connect(returning,previous,'Main 接收');
      }
      return paginateMainGraph(id,nodes,edges,[],cursor);
    },
    close(){},
  };
}
