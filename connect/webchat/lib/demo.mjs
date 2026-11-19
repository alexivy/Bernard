import {randomUUID} from 'node:crypto';

/** Synthetic preview only. It never opens an instance, broker or model. */
export function createDemoSources(){
  let sequence=0;
  const messages=[];
  const append=(role,text,id=randomUUID(),requestId=id)=>{const message={id,role,text,requestId,createdAt:new Date().toISOString(),status:'completed',seq:++sequence};messages.push(message);return message;};
  append('assistant','这是 Bernard Webchat 的合成预览，只展示消息流和聊天框，未连接实际实例。');
  append('user','帮我跟进一下刚才的事项。');
  append('assistant','可以。你可以在这里继续补充要求，后台结果也会回到同一条消息流。');
  const cursor=n=>Buffer.from(String(n)).toString('base64url');
  const decode=value=>{const number=Number(Buffer.from(value,'base64url').toString());if(!Number.isSafeInteger(number)||number<0)throw Object.assign(Error('预览分页位置无效。'),{code:'WEBCHAT_INVALID_CURSOR',status:400});return number;};
  const catalog={listMessages({after,before,limit=50}={}){
    const rows=after?messages.filter(m=>m.seq>decode(after)):before?messages.filter(m=>m.seq<decode(before)):messages;
    const page=after?rows.slice(0,limit):rows.slice(-limit);
    return {messages:page.map(({seq,...item})=>item),after:cursor(after?(page.at(-1)?.seq??decode(after)):sequence),
      before:page.length?cursor(page[0].seq):null,hasMore:rows.length>page.length};
  },getUserMessage:id=>messages.find(message=>message.id===id&&message.role==='user'),
    listArtifacts:()=>({artifacts:[],nextCursor:null}),getArtifact:()=>null,close(){}};
  const sender={status:()=>({status:'connected',connected:true}),async submit(id,text){
    if(!messages.some(message=>message.id===id)){
      append('user',text,id);
      append('assistant','已收到你的预览消息。正式连接实例后，这里显示唯一 main 确认的回复。','assistant:'+id,id);
    }
    return {request_id:id};
  },async close(){}};
  return {catalog,sender,instanceId:'synthetic-webchat-demo-v1',demo:true};
}
