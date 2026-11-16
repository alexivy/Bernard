import {parseTopicExpression,matchesTopicExpression} from '@bernard/mem/query';

const fault=(code,message,status=400)=>Object.assign(new Error(message),{code,message,status});
const encode=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
function decode(value){try{if(typeof value!=='string'||value.length>2048)throw Error();return JSON.parse(Buffer.from(value,'base64url').toString('utf8'));}catch{throw fault('MEMORY_INVALID_CURSOR','分页位置无效，请重新读取。');}}

/** Synthetic memory examples only; this source never opens a runtime database. */
export function createDemoMemory(){
  const now=Date.now();
  const definitions=[
    {name:'system#bernard',introduction:'合成示例：Bernard 运行与协作。'},
    {name:'work#implementation',introduction:'合成示例：实现和验证代码改动。'},
    {name:'work#design-review',introduction:'合成示例：评审方案和数据契约。'},
    {name:'work#testing',introduction:'合成示例：测试与验证。'},
    {name:'system#synthetic',introduction:'合成示例：仅用于观察台验收。'},
    {name:'scenario#unused',introduction:'合成示例：已登记但尚未用于文档的 Topic。'},
  ];
  const documents=Array.from({length:47},(_,i)=>({id:`sample-memory-${i+1}`,kind:i%3===1?'notebook':'knowledge',
    title:i===0?'长正文分段示例':['分支交付约定','配置读取经验','工具结果核对','异常排查笔记'][i%4]+` · ${i+1}`,
    introduction:'观察台合成记忆，用于演示只读浏览和 Topic 组合筛选。',topics:[i%3===2?'system#synthetic':'system#bernard',i%2?'work#design-review':'work#implementation',...(i%5===0?['work#testing']:[])],revision:1,updated:now-i*60000,
    body:i===0?'# 长正文分段示例\n\n'+('这是合成段落 🙂，用于确认分页不丢失内容、页面不无限追加。\n'.repeat(1400)):
      '# 合成记忆\n\n这是一条用于观察台预览的示例文档。\n\n工具和页面均只读；此内容没有来自真实知识库。\n\n<script>示例文本按原文显示，不会执行。</script>'}));
  const metadata=({body,...document})=>document;
  const page=(items,cursor,limit,key)=>{
    const value=cursor?decode(cursor):{offset:0,key};
    if(value.key!==key||!Number.isSafeInteger(value.offset)||value.offset<0||value.offset>items.length)throw fault('MEMORY_INVALID_CURSOR','分页条件已变化，请重新查询。');
    return {items:items.slice(value.offset,value.offset+limit),next_cursor:value.offset+limit<items.length?encode({key,offset:value.offset+limit}):null};
  };
  return {
    listDocuments({query='',kind='',topics='',cursor=null,limit=20}={}){
      let tree;try{tree=parseTopicExpression(topics);}catch(error){if(error.code==='MEMORY_TOPICS_INVALID')throw fault('OBSERVER_MEMORY_TOPICS_INVALID',error.message);throw error;}
      const words=query.trim().toLowerCase().split(/\s+/).filter(Boolean);
      const selected=documents.filter(doc=>(!kind||doc.kind===kind)&&matchesTopicExpression(tree,doc.topics)&&words.every(word=>`${doc.id} ${doc.title} ${doc.introduction} ${doc.topics.join(' ')}`.toLowerCase().includes(word))).map(metadata);
      const result=page(selected,cursor,limit,JSON.stringify([query,kind,topics]));
      return {available:true,documents:result.items,next_cursor:result.next_cursor,notice:'合成记忆预览，未读取 Bernard 实例。'};
    },
    listTopics({query='',cursor=null,limit=20}={}){
      const result=page(definitions.filter(topic=>`${topic.name} ${topic.introduction}`.includes(query)),cursor,limit,query);
      return {available:true,topics:result.items,next_cursor:result.next_cursor};
    },
    readDocument(id,{cursor=null,limit=16000}={}){
      const document=documents.find(value=>value.id===id);if(!document)throw fault('MEMORY_NOT_FOUND','记忆文档不存在。',404);
      const point=cursor?decode(cursor):{id,revision:document.revision,offset:0};
      if(point.id!==id||point.revision!==document.revision)throw fault('MEMORY_CHANGED','文档已更新，请重新读取。',409);
      const chars=Array.from(document.body);
      if(!Number.isSafeInteger(point.offset)||point.offset<0||point.offset>chars.length)throw fault('MEMORY_INVALID_CURSOR','正文分页位置无效。');
      let body='',offset=point.offset;
      while(offset<chars.length&&body.length+chars[offset].length<=limit)body+=chars[offset++];
      return {...metadata(document),body,offset:point.offset,total_chars:chars.length,next_cursor:offset<chars.length?encode({id,revision:document.revision,offset}):null};
    },
    close(){},
  };
}
