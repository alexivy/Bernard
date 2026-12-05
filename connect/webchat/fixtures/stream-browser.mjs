/** Local synthetic browser fixture. Start only through tests/isolated-main-streaming.sh. */
if(!process.env.BERNARD_TEST_ROOT||!process.env.HOME.startsWith(process.env.BERNARD_TEST_ROOT+'/'))throw Error('isolated test root required');
const {createWebchatServer}=await import('../lib/server.mjs');
const {MainActivity}=await import('../../../core/agent/runtime/main-activity.ts');
const {createInterface}=await import('node:readline');
const subject='synthetic-owner',activity=new MainActivity('synthetic-epoch',()=>subject),rows=new Map();
let current;
function end(outcome){
 if(!current)return;
 const {id,background}=current;
 if(!background){
  rows.get(id).status=outcome==='approved'?'completed':outcome;
  if(outcome==='approved')rows.set('assistant:'+id,{id:'assistant:'+id,requestId:id,role:'assistant',text:'最终批准正文',createdAt:new Date().toISOString()});
 }
 activity.finish(id,outcome);current=undefined;
}
const sender={status:()=>({connected:true,status:'connected'}),subscribe:fn=>activity.subscribe(fn),
 async submit(id,text){
  if(current)throw Error('synthetic execution active');
  rows.set(id,{id,requestId:id,role:'user',text,createdAt:new Date().toISOString(),status:'accepted'});
  current={id,background:false};activity.begin(id,false,subject);activity.observe(id,{type:'agent_start'});return {request_id:id};
 },async cancel(id){if(!current||current.background||current.id!==id)throw Error('synthetic target unavailable');end('cancelled');return {request_id:id};},async close(){}};
const catalog={getUserMessage:id=>rows.get(id),listMessages:()=>({messages:[...rows.values()],after:'synthetic-cursor',before:null,hasMore:false}),close(){}};
const app=createWebchatServer({sender,catalog,token:'synthetic-browser-fixture-only-00000000',instanceId:'synthetic-stream-fixture'});
await new Promise(r=>app.server.listen(0,'127.0.0.1',r));
process.stdout.write('http://127.0.0.1:'+app.server.address().port+'/#token='+app.token+'\n');
createInterface({input:process.stdin}).on('line',async command=>{
 if(command==='background'&&!current){current={id:'synthetic-internal',background:true};activity.begin(current.id,true,subject);}
 if(command==='next'&&current)activity.observe(current.id,{type:'message_update',assistantMessageEvent:{type:'text_delta',delta:'未批准正文'}});
 if(command==='write'&&current)activity.writing(current.id,1);
 if(command==='finish')end('approved');
 if(command==='fail')end('failed');
 if(command==='quit'){await app.close();process.exit(0);}
});
