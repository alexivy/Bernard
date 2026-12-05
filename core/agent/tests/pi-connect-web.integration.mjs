import {TeamMessages} from '../runtime/team-messages.ts';
import {snapshotAttachments} from '../runtime/notice-contract.ts';
// Real original Connect binary + launcher + broker + native Pi, synthetic model only.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {mkdtempSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import WebSocket from 'ws';
import {fakeResponses,mainReply} from './fake-responses.ts';

const repo=fileURLToPath(new URL('../../../',import.meta.url)).replace(/\/$/,''),root=mkdtempSync('/private/tmp/pcweb-');
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn){const deadline=Date.now()+45000;while(!await fn()){if(Date.now()>deadline)throw Error('deadline; root='+root);await delay(40);}}
async function port(){const s=createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const p=s.address().port;await new Promise(r=>s.close(r));return p;}
let approvedAttachment;
const model=await fakeResponses(payload=>{
 const userIndex=payload.input.findLastIndex(item=>item.role==='user');
 const review=JSON.stringify(payload.input[userIndex]).includes('[BERNARD_MAIN_EVENT]');
 if(review&&!payload.input.slice(userIndex+1).some(item=>item.name==='bernard_main_actions'))return {tool:{name:'bernard_main_actions',args:{attachment_ids:approvedAttachment?[approvedAttachment]:[]}}};
 return mainReply(payload,review?'web-background-ok':'web-adapter-ok');
});
const web=await port(),bridge=await port(),webhook=await port(),token='synthetic-web-token';
writeFileSync(join(root,'.env'),Object.entries({BERNARD_BASE_URL:model.baseUrl,BERNARD_MODEL:'test',BERNARD_API_KEY:'synthetic',BERNARD_THINKING:'off',BERNARD_WEB_TOKEN:token,BERNARD_WEB_PORT:String(web),BERNARD_BRIDGE_PORT:String(bridge),
 BERNARD_FEISHU_ENABLED:'true',BERNARD_FEISHU_APP_ID:'synthetic-app',BERNARD_FEISHU_APP_SECRET:'synthetic-secret',BERNARD_FEISHU_OWNER_OPEN_ID:'synthetic-owner',BERNARD_FEISHU_CHAT_ID:'synthetic-chat',BERNARD_FEISHU_DOMAIN:'http://127.0.0.1:1',BERNARD_FEISHU_ENCRYPT_KEY:'synthetic-key',BERNARD_FEISHU_WEBHOOK_PORT:String(webhook)}).map(([k,v])=>k+'='+v).join('\n'));
const originalEnv=readFileSync(join(root,'.env'),'utf8');
const child=spawn(repo+'/start.sh',[],{cwd:root,env:{...process.env,PYTHONDONTWRITEBYTECODE:'1'},stdio:['ignore','pipe','pipe']});
let output='';child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>output+=b);let socket;
try{
 await until(async()=>{
  if(child.exitCode!==null)throw Error('launcher exited: '+output);
  try{return (await fetch('http://127.0.0.1:'+web+'/api/v1/status',{headers:{Authorization:'Bearer '+token}})).ok;}catch{return false;}
 });
 assert(!existsSync(join(root,'.env')));assert.equal(readFileSync(join(root,'config/.env'),'utf8'),originalEnv);
 const html=await (await fetch('http://127.0.0.1:'+web+'/')).text();assert(html.includes('<html'));
 const registry=await (await fetch('http://127.0.0.1:'+web+'/api/v1/agents',{headers:{Authorization:'Bearer '+token}})).json();
 const catalog=JSON.parse(readFileSync(repo+'/core/config/im-platforms.json','utf8'));
 for(const type of Object.keys(catalog))assert(registry.data.platforms.includes(type),'original binary is missing '+type);
 const events=[];socket=new WebSocket('ws://127.0.0.1:'+bridge+'/bridge/ws?token='+token);
 socket.on('message',b=>{const f=JSON.parse(String(b));events.push(f);if(f.type==='preview_start')socket.send(JSON.stringify({type:'preview_ack',ref_id:f.ref_id,preview_handle:'synthetic-preview'}));});
 await new Promise((resolve,reject)=>{socket.once('open',resolve);socket.once('error',reject);});
 socket.send(JSON.stringify({type:'register',platform:'web',capabilities:['text','image','file','reconstruct_reply'],metadata:{}}));
 await until(()=>events.some(e=>e.type==='register_ack'&&e.ok));
 socket.send(JSON.stringify({type:'message',project:'bernard',session_key:'bridge:web-admin:bernard',user_id:'web-admin',user_name:'Synthetic',content:'synthetic-web-input',reply_ctx:'bridge:web-admin:bernard',msg_id:'synthetic-1'}));
 await until(()=>JSON.stringify(events).includes('web-adapter-ok'));
 assert(!JSON.stringify(events).includes('NO_REPLY'),'silent receipts must not become visible messages');
 const attachment=join(root,'synthetic.txt');writeFileSync(attachment,'synthetic attachment');
 const hash=text=>createHash('sha256').update(text).digest('hex');approvedAttachment=hash('file\0synthetic.txt\0'+hash('synthetic attachment'));
 const db=new DatabaseSync(join(root,'.bernard/agent/tasks.sqlite'));
 new TeamMessages(db).accept({producer_key:'synthetic-original-web',sender_kind:'broker',origin:{role:'front',project:'bernard',channel:'bridge:web:bernard'},kind:'completed',background:'existing synthetic task',message:'synthetic background facts',attachments:snapshotAttachments([{kind:'file',path:attachment,name:'synthetic.txt'}],root,join(root,'.bernard/agent/team-attachments')),dispatch_class:'internal_bound',trusted_target:{target_kind:'main',target_id:'main'}});
 await until(()=>JSON.stringify(events).includes('web-background-ok')&&JSON.stringify(events).includes('synthetic.txt'));
 await until(()=>db.prepare("SELECT status FROM main_turns WHERE kind='review'").get()?.status==='delivered');
 assert.equal(db.prepare("SELECT status FROM main_turns WHERE kind='review'").get()?.status,'delivered');db.close();
 const config=JSON.parse(readFileSync(join(root,'.bernard/config/main.json'),'utf8'));
 assert.equal(config.turn_helper,repo+'/core/agent/runtime/turn-context.ts');
 assert(existsSync(join(root,'.bernard/agent/tasks.sqlite')));
 assert(!existsSync(join(root,'.bernard/core')));
 assert(!JSON.stringify(events).includes('tool_execution'));
 console.log(JSON.stringify({passed:true,root,checks:['stock Web assets served','stock WebSocket input','original Connect cmd launched pi-connect-adapter','broker/native Pi reply received','background main review via original send API','attachment delivered through original Connect','runtime files remain under run root']}));
}catch(e){console.error(output);if(existsSync(join(root,'.bernard/logs/connect.log')))console.error(readFileSync(join(root,'.bernard/logs/connect.log'),'utf8').slice(-8000));throw e;}
finally{
 socket?.terminate();child.kill('SIGTERM');await Promise.race([new Promise(r=>child.once('exit',r)),delay(10000).then(()=>child.kill('SIGKILL'))]);await model.close();
}
