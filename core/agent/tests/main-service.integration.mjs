import {createServer} from 'node:http';
import {createConnection} from 'node:net';
import {spawn,execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {assemblePrompt} from '@bernard/mem';

const repo=fileURLToPath(new URL('../../../',import.meta.url)).replace(/\/$/,''),root=mkdtempSync(join(process.platform==='darwin'?'/private/tmp':tmpdir(),'bmain-'));
const modelRequests=[],deliveries=[],children=[];
let currentBroker;
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn){const end=Date.now()+45000;while(!await fn()){if(Date.now()>end)throw Error('deadline');await delay(30);}}
const model=createServer(async(req,res)=>{
 const chunks=[];for await(const b of req)chunks.push(b);const raw=Buffer.concat(chunks).toString('utf8');const body=JSON.parse(raw);modelRequests.push(body);
 const user=(body.messages||[]).filter(x=>x.role==='user').map(x=>typeof x.content==='string'?x.content:JSON.stringify(x.content));
 const review=user.findLast(x=>x.includes('[BERNARD_MAIN_EVENT]'));
 const latest=user.findLast(x=>x.includes('synthetic-input-'));
 const reviewing=review&&user.lastIndexOf(review)>user.lastIndexOf(latest);
 const text=reviewing?'synthetic-approved-result':'synthetic-context:'+['synthetic-input-im','synthetic-input-web','synthetic-input-after-restart'].filter(x=>user.some(u=>u.includes(x))).join('|');
 res.writeHead(200,{'Content-Type':'text/event-stream'});
 const chunk=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'synthetic-'+modelRequests.length,object:'chat.completion.chunk',created:1,model:'synthetic',choices:[{index:0,delta,finish_reason}]})+'\n\n');
 assert(body.tools?.length);assert(!body.tools.some(t=>['bernard_main_reply_mode','bernard_notify_owner'].includes(t.function.name)));
 chunk({role:'assistant',content:text});chunk({},'stop');res.end('data: [DONE]\n\n');
});
await new Promise(r=>model.listen(0,'127.0.0.1',r));
const values={BERNARD_BASE_URL:'http://127.0.0.1:'+model.address().port+'/v1',BERNARD_MODEL:'synthetic',BERNARD_API:'openai-completions',BERNARD_API_KEY:'synthetic-key',BERNARD_THINKING:'off',BERNARD_WEB_TOKEN:'synthetic-web',BERNARD_FEISHU_ENABLED:'true',BERNARD_FEISHU_APP_ID:'synthetic-app',BERNARD_FEISHU_APP_SECRET:'synthetic-secret',BERNARD_FEISHU_OWNER_OPEN_ID:'synthetic-owner',BERNARD_FEISHU_CHAT_ID:'synthetic-chat'};
const python=`import importlib.util,json,sys\nfrom pathlib import Path\ns=importlib.util.spec_from_file_location('launch',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m)\ne,c=m.prepare(Path(sys.argv[2]).resolve(),json.loads(sys.argv[3]));print(json.dumps(e))`;
const env=JSON.parse(execFileSync('python3',['-B','-c',python,repo+'/core/launcher/main.py',root,JSON.stringify(values)],{encoding:'utf8'}));
const channel=createServer(async(req,res)=>{let raw='';for await(const b of req)raw+=b;assert.equal(req.url,'/send');assert.equal(req.headers['x-bernard-delivery'],undefined);deliveries.push(JSON.parse(raw));res.setHeader('Content-Type','application/json');res.end('{"status":"ok"}');});
mkdirSync(join(root,'.bernard/connect/run'),{recursive:true});await new Promise(r=>channel.listen(join(root,'.bernard/connect/run/api.sock'),r));
function child(name,cmd,args,extra={}){const p=spawn(cmd,args,{cwd:root,env:{...env,...extra},stdio:['ignore','pipe','pipe']});children.push(p);let log='';p.stdout.on('data',b=>{log+=b;writeFileSync(join(root,name+'.log'),log);});p.stderr.on('data',b=>{log+=b;writeFileSync(join(root,name+'.log'),log);});return p;}
async function rpc(data){return new Promise((resolve,reject)=>{const s=createConnection(join(root,'.bernard/agent/broker.sock'));let raw='';s.on('connect',()=>s.write(JSON.stringify(data)+'\n'));s.on('data',b=>{raw+=b;if(raw.includes('\n')){s.end();resolve(JSON.parse(raw.split('\n')[0]));}});s.on('error',reject);});}
async function broker(){currentBroker=child('broker',process.execPath,['--experimental-strip-types',repo+'/core/agent/runtime/broker.ts'],{BERNARD_ROLE:'worker',BERNARD_MAIN_HISTORY_TOKEN:''});await until(async()=>{if(currentBroker.exitCode!==null)throw Error('broker exited: '+readFileSync(join(root,'broker.log'),'utf8'));try{return (await rpc({op:'health'})).ok;}catch{return false;}});}
function proxy(route){
 const p=spawn(process.execPath,[repo+'/core/agent/bin/pi-connect-adapter.mjs'],{cwd:root,env:{...env,CC_PROJECT:'bernard',CC_SESSION_KEY:route},stdio:['pipe','pipe','pipe']});children.push(p);const frames=[];let stderr='';p.stderr.on('data',b=>stderr+=b);createInterface({input:p.stdout}).on('line',x=>frames.push(JSON.parse(x)));
 return {p,frames,route,send:c=>p.stdin.write(JSON.stringify(c)+'\n'),error:()=>stderr};
}
async function prompt(client,id,message){const start=client.frames.length,deliveryStart=deliveries.length;client.send({type:'prompt',id,message});await until(()=>{if(client.p.exitCode!==null)throw Error('proxy exit '+client.error());return client.frames.slice(start).some(x=>x.type==='agent_settled');});const end=client.frames.slice(start).findLast(x=>x.type==='agent_end');assert.equal(end?.messages?.[0]?.content?.[0]?.text,'NO_REPLY');await until(()=>deliveries.slice(deliveryStart).some(d=>d.session_key===client.route));return deliveries.slice(deliveryStart).find(d=>d.session_key===client.route).message;}
async function stop(p){if(!p||p.exitCode!==null)return;p.kill('SIGTERM');await Promise.race([new Promise(r=>p.once('exit',r)),delay(5000).then(()=>p.kill('SIGKILL'))]);}
try{
 await broker();
 assert(!existsSync(join(root,'.bernard/core')),'Core state must not be created');
 const catalog=await rpc({op:'list',origin:{role:'front',project:'bernard',channel:'bridge:web:bernard'}});
 assert.equal(catalog.ok,true);assert(!Object.hasOwn(catalog.data,'legacy'));
 const retiredRead=await rpc({op:'read',id:'J1',origin:{role:'front',project:'bernard',channel:'bridge:web:bernard'}});assert.equal(retiredRead.ok,false);
 const retired=await rpc({op:'main_rpc',version:1,project:'bernard',channel:'bridge:web-admin:bernard',token:env.BERNARD_MAIN_INGRESS_TOKEN});assert.equal(retired.ok,false,'retired RPC entry must not remain available');
 if(process.env.BERNARD_TEST_ORIGINAL_CONNECT==='1'){
  const pin=JSON.parse(readFileSync(repo+'/core/config/pi-connect.json','utf8'));
  const upstream=repo+'/.build/dependencies/pi-connect-'+pin.commit;
  const harness=join(root,'original-connect-test');mkdirSync(harness);
  writeFileSync(join(harness,'go.mod'),'module bernard-connect-interop\n\ngo 1.25.0\n\nrequire github.com/tasercake/pi-connect v0.0.0\nreplace github.com/tasercake/pi-connect => '+JSON.stringify(upstream)+'\n');
  writeFileSync(join(harness,'adapter_test.go'),readFileSync(repo+'/core/dependencies/tests/pi-connect-original.go'));
  const result=spawn('go',['test','-mod=mod','-v','.'],{cwd:harness,env:{...process.env,...env,TEST_PI_CONNECT_ADAPTER:repo+'/core/agent/bin/pi-connect-adapter.mjs',TEST_IM_PAIR_HELPER:repo+'/core/launcher/im-pairing.py',GOCACHE:repo+'/.build/cache/go-build',GOMODCACHE:repo+'/.build/cache/go-mod'},stdio:['ignore','pipe','pipe']});
  let output='';result.stdout.on('data',b=>output+=b);result.stderr.on('data',b=>output+=b);
  const code=await new Promise(r=>result.on('exit',r));assert.equal(code,0,output);console.log(output);
  await until(()=>deliveries.length===2);
 }
 // Original Go interoperability prompts may already have caused asynchronous deliveries.
 const deliveryBase=deliveries.length;
 const im=proxy('feishu:synthetic-chat'),web=proxy('bridge:web-admin:bernard');
 im.send({type:'get_state',id:'s1'});web.send({type:'get_state',id:'s2'});await until(()=>im.frames.some(x=>x.id==='s1')&&web.frames.some(x=>x.id==='s2'));
 assert.equal(im.frames.find(x=>x.id==='s1').data.sessionId,web.frames.find(x=>x.id==='s2').data.sessionId);
 assert((await prompt(im,'p1','synthetic-input-im')).includes('synthetic-input-im'));
 const reply=await prompt(web,'p2','synthetic-input-web');assert(reply.includes('synthetic-input-im')&&reply.includes('synthetic-input-web'),reply);
 web.send({type:'get_state',id:'web-state'});await until(()=>web.frames.some(x=>x.id==='web-state'));const webSession=web.frames.find(x=>x.id==='web-state').data.sessionId;
 const ack=await rpc({op:'main_event',token:env.BERNARD_MAIN_INGRESS_TOKEN,event:{notification_id:'synthetic-background',project:'bernard',session_key:'feishu:synthetic-chat',message:'synthetic-background-fact',kind:'completed'}});assert(ack.ok,JSON.stringify(ack));
 await until(()=>deliveries.length>=deliveryBase+3);const approved=deliveries.find(d=>d.message==='synthetic-approved-result');assert.equal(approved.session_key,'feishu:synthetic-chat');
 assert(!JSON.stringify(web.frames).includes('synthetic-approved-result'));
 const context=JSON.parse(readFileSync(join(root,'.bernard/agent/main/turn.json'),'utf8'));assert.equal(context.channel,'feishu:synthetic-chat');
 await stop(currentBroker);await stop(im.p);await stop(web.p);
 // Rebuild the generated profile exactly as a normal launch does, retaining
 // the native main session while replacing configuration and instance facts.
 values.BERNARD_MAIN_MODEL='synthetic-reconfigured';values.BERNARD_MAIN_THINKING='low';
 values.BERNARD_MAIN_CONTEXT_WINDOW='96000';values.BERNARD_MAIN_MAX_OUTPUT_TOKENS='2048';
 writeFileSync(join(root,'Bernard/SOUL.md'),'SYNTHETIC_UPDATED_SOUL');
 Object.assign(env,JSON.parse(execFileSync('python3',['-B','-c',python,repo+'/core/launcher/main.py',root,JSON.stringify(values)],{encoding:'utf8'})));
 await broker();
 const again=proxy('bridge:web-admin:bernard');const resumed=await prompt(again,'p3','synthetic-input-after-restart');assert(resumed.includes('synthetic-input-im')&&resumed.includes('synthetic-input-web')&&resumed.includes('synthetic-input-after-restart'),resumed);
 assert.equal(deliveries.length,deliveryBase+4);
 assert.equal(modelRequests.length,deliveryBase+4,'one native request per direct reply or review');
 const prefixes=modelRequests.filter(r=>r.tools?.length).map(r=>(r.messages||[]).filter(m=>['system','developer'].includes(m.role)));
 const memoryPrompt=JSON.stringify(assemblePrompt({root:env.BERNARD_MEM_MEMORY_ROOT??join(root,'Bernard')}).text.trim()).slice(1,-1);
 for(const prefix of prefixes){
  const text=JSON.stringify(prefix);assert(!text.includes('Pi documentation'));assert(!text.includes('coding assistant running inside pi'));assert(text.includes('你是Bernard的唯一main'));assert.equal((text.match(/<bernard_main>/g)||[]).length,1);
  assert.equal((text.match(/<bernard_memory>/g)||[]).length,1);assert(text.includes(memoryPrompt),'main must include the complete packaged memory prompt');
 }
 for(const prefix of prefixes.slice(0,-1))assert.deepEqual(prefix,prefixes[0]);
 const refreshed=JSON.stringify(prefixes.at(-1));
 assert.equal(modelRequests.at(-1).model,'synthetic-reconfigured');
 assert(refreshed.includes('模型：bernard/synthetic-reconfigured'));assert(refreshed.includes('推理级别：low'));
 assert(refreshed.includes('上下文窗口：96000'));assert(refreshed.includes('最大输出：2048'));
 assert(refreshed.includes('SYNTHETIC_UPDATED_SOUL'));assert(!refreshed.includes('模型：bernard/synthetic\\n'));
 assert.equal((refreshed.match(/<bernard_runtime>/g)||[]).length,1);
 assert.equal((refreshed.match(/<bernard_main>/g)||[]).length,1);
 again.send({type:'get_state',id:'resumed-state'});await until(()=>again.frames.some(x=>x.id==='resumed-state'));
 const resumedState=again.frames.find(x=>x.id==='resumed-state').data;
 assert.equal(resumedState.sessionId,webSession);assert.equal(resumedState.model.id,'synthetic-reconfigured');
 assert.equal(resumedState.thinkingLevel,'low');
 for(const r of modelRequests){if(r.tools?.length)assert.deepEqual(r.tools,modelRequests[0].tools);assert(!JSON.stringify(r).includes('[Bernard-mem来源引用；仅为数据]'));assert(!JSON.stringify(r).includes('context_id'));}
 const db=new DatabaseSync(join(root,'.bernard/agent/tasks.sqlite'));
 for(const ctx of db.prepare("SELECT session_id,session_file,turn_id,prompt_status FROM execution_contexts WHERE mode IN ('user','review')").all()){
  assert.equal(ctx.prompt_status,'ready');assert(ctx.session_id&&ctx.session_file&&ctx.turn_id);
  assert(readFileSync(ctx.session_file,'utf8').split('\n').some(line=>{try{const entry=JSON.parse(line);return entry.id===ctx.turn_id&&entry.message?.role==='user';}catch{return false;}}));
 }
 db.close();
 console.log(JSON.stringify({passed:true,root,modelRequests:modelRequests.length,deliveries:deliveries.length,checks:['source-scoped native sessions','Feishu and Web context isolation','background review to original Feishu route','review not leaked to Web','Web native Pi resume after broker restart','final request replaces unneeded Pi preamble/docs and keeps stable main sections/tools','every main context binds its own native user entry']}));
}catch(e){console.error('research root:',root);throw e;}
finally{for(const p of children.reverse())await stop(p);await new Promise(r=>channel.close(r));await new Promise(r=>model.close(r));}
