/** Local synthetic browser fixture. Start only through tests/isolated-main-streaming.sh. */
if(!process.env.BERNARD_TEST_ROOT||!process.env.HOME.startsWith(process.env.BERNARD_TEST_ROOT+'/'))throw Error('isolated test root required');
const {createWebchatServer}=await import('../lib/server.mjs');
const {MainStream}=await import('../../../core/agent/runtime/main-stream.ts');
const {createInterface}=await import('node:readline');
const stream=new MainStream(true),rows=new Map();let id,text='';
const publish=(action,extra={})=>stream.publish(id,{action,input_version:1,...extra});
const sender={status:()=>({connected:true,status:'connected'}),subscribe:fn=>stream.subscribe(fn),
 async submit(requestId,input){id=requestId;rows.set(id,{id,requestId:id,role:'user',text:input,createdAt:new Date().toISOString(),status:'accepted'});stream.begin(id);stream.activity({type:'agent_start'});
  for(const data of [{action:'select',mode:'speak'},{action:'open'},{action:'start'},{action:'delta',text:'第一段：真实增量'}])publish(data.action,data);
  text='第一段：真实增量';return {request_id:id};},async close(){}};
const catalog={getUserMessage:id=>rows.get(id),listMessages:()=>({messages:[...rows.values()],after:'synthetic-cursor',before:null,hasMore:false}),close(){}};
const app=createWebchatServer({sender,catalog,token:'synthetic-browser-fixture-only-00000000',instanceId:'synthetic-stream-fixture'});
await new Promise(r=>app.server.listen(0,'127.0.0.1',r));
process.stdout.write('http://127.0.0.1:'+app.server.address().port+'/#token='+app.token+'\n');
createInterface({input:process.stdin}).on('line',async command=>{
 if(command==='next'){text+='\n第二段：仍未批准';publish('delta',{text:'\n第二段：仍未批准'});}
 if(command==='finish'){text='最终批准正文：第一段与第二段已校准。';publish('end',{text});publish('seal',{text});rows.set('assistant:'+id,{id:'assistant:'+id,requestId:id,role:'assistant',text,createdAt:new Date().toISOString()});stream.complete(id,true);}
 if(command==='fail')stream.complete(id,false);
 if(command==='quit'){await app.close();process.exit(0);}
});
