// Entirely synthetic examples. No instance, provider or account is accessed.
import {createDemoMemory} from './demo-memory.mjs';
import {createDemoFlows} from './demo-flows.mjs';
const executors=['pi-subagents-sdk','codex-cli','claude-code'];
const titles=['核对接口返回结构','整理模块说明','检查本地测试结果','分析队列等待状态','补充回归用例','整理运行环境'];
const kinds=['user','assistant','tool','tool','thinking','system'];
export function createDemoSources(){
  const now=Date.now();
  const tasks=Array.from({length:47},(_,i)=>({id:`demo-${String(i+1).padStart(3,'0')}`,title:titles[i%titles.length]+(i>=6?` · ${i+1}`:''),executor:executors[i%3],
    status:i<3?'running':i===3?'paused':i===4?'failed':'completed',revision:i%3+1,cwd:`/synthetic/branch/example-${i+1}`,created:now-i*100000,updated:now-i*60000,has_session:true,session_file:'synthetic-only'}));
  const checkedOffset=(cursor,max)=>{const n=Number(cursor||0);if(!Number.isSafeInteger(n)||n<0||n>max)throw Object.assign(Error('分页位置无效。'),{code:'OBSERVER_INVALID_CURSOR',status:400});return n;};
  const catalog={listTasks({query='',executor='',status='',cursor,limit=20}={}){
    const selected=tasks.filter(t=>(!query||t.title.includes(query)||t.id.includes(query))&&(!executor||t.executor===executor)&&(!status||t.status===status));
    const start=checkedOffset(cursor,selected.length);return {tasks:selected.slice(start,start+limit),next_cursor:start+limit<selected.length?String(start+limit):null,total:selected.length};
  },getTask(id){return tasks.find(t=>t.id===id)||null;},getRouterTopology(){
    return {revision:2,routing:'enabled',manager:true,nodes:[
      {id:'delivery',responsibility:'负责示例软件交付和整体验收。'},
      {id:'interfaces',parent_id:'delivery',responsibility:'协调示例接口和联调。'},
      {id:'quality',parent_id:'delivery',responsibility:'协调示例质量验证。'},
      {id:'analysis',responsibility:'负责示例数据分析和结果核对。'},
    ]};
  },close(){}};
  const item=(task,index)=>{
    if(task.native_projection==='route-attempts')return {id:`${task.id}:attempt-${index}`,ref:String(index),kind:'tool',toolName:'tada_route',title:`计划校验 · 第 ${index+1} 次`,status:index===0?'rejected':index===1?'unknown':index===2?'accepted':'already_accepted',text:JSON.stringify({attempt:index+1,status:index===0?'rejected':index===1?'unknown':index===2?'accepted':'already_accepted',source:'合成原生调用与结果'},null,2)};
    const kind=kinds[index%kinds.length],text=kind==='tool'?`工具：${index%2?'read':'bash'}\n参数：${index%2?'示例模块文件':'node --test synthetic.test.mjs'}\n\n结果：\n${'合成输出：检查通过；仅用于观察台展示。\n'.repeat(index===2?5000:4)}`:
      kind==='user'?'请核对这个示例模块，并保留实际验证结果。':kind==='assistant'?'已读取模块结构，接下来核对输入字段与错误处理。':kind==='thinking'?'合成思考示例：先确认输入，再比较结果。':'上下文压缩边界 · 示例记录';
    return {id:`${task.id}:${index}`,ref:String(index),kind,title:kind==='tool'?(index%2?'read':'bash'):kind==='system'?'上下文压缩':kind==='thinking'?'思考':'消息',text,status:kind==='tool'?'completed':undefined,timestamp:task.updated-index*1000};
  };
  const readers={async readPage(task,{cursor,limit=30}={}){const start=checkedOffset(cursor,95);return {items:Array.from({length:Math.min(limit,95-start)},(_,i)=>{const {text,...entry}=item(task,start+i);return {...entry,preview:text.slice(0,600),truncated:text.length>600};}),next_cursor:start+limit<95?String(start+limit):null,source:'native-history',order:'desc',notice:'合成数据预览，包含长输出样例；没有读取 Bernard 实例。'};},
    async readDetail(task,ref){const n=checkedOffset(ref,94),entry=item(task,n);return {id:entry.id,text:entry.text.slice(0,16000),truncated:entry.text.length>16000,limit:16000};},close(){}};
  return {catalog,readers,memory:createDemoMemory(),flows:createDemoFlows()};
}
