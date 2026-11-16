// Original pi-a2a host + broker + original Subagents, without Python Core.
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {createServer,createConnection} from 'node:net';
import {createServer as httpServer} from 'node:http';
import {join,relative,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {fakeResponses,routeReply} from './fake-responses.ts';

const repo=fileURLToPath(new URL('../../../',import.meta.url)).replace(/\/$/,''),root=mkdtempSync('/private/tmp/a2ab-');
const children=[],delay=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn){const deadline=Date.now()+45000;while(!await fn()){if(Date.now()>deadline)throw Error('test deadline '+root);await delay(30);}}
const portProbe=createServer();await new Promise(r=>portProbe.listen(0,'127.0.0.1',r));const port=portProbe.address().port;await new Promise(r=>portProbe.close(r));
let a2aCalls=0,branchCalls=0,guardCalls=0,probeMode='',routerGuardCalls=0,branchGuardCalls=0,mainGuardCalls=0,branchMcpChecked=false,branchReplyProbe=false,liveProbe=false,liveStarted=false,liveRelease,memoryReviews=0;
const model=await fakeResponses(payload=>{
 assert(!JSON.stringify(payload).includes('_bernard_result_handoffs'),'private handoff capabilities must not enter model context');
 const capabilityRole=String(payload.model).replace('gpt-',''),capabilityInput=JSON.stringify(payload.input);
 if(capabilityInput.includes('[BERNARD_MEMORY_REVIEW]')){
  assert.equal(capabilityRole,'branch');memoryReviews++;
  assert(!payload.tools.some(tool=>tool.name.startsWith('mcp__')||['bash','tada_tasks','bernard_branch_status'].includes(tool.name)));
  const calls=payload.input.filter(item=>item.type==='function_call'&&item.name==='bernard_mem_memory')
   .map(item=>({...item,args:JSON.parse(item.arguments)}));
  for(const call of calls){
   const output=payload.input.find(item=>item.type==='function_call_output'&&item.call_id===call.call_id);
   assert(output,'synthetic review must receive the memory tool result');
   assert.equal(JSON.parse(output.output).saved,true,'synthetic review must verify each memory write');
  }
  if(!calls.some(call=>call.args.op==='save_topic'&&call.args.topic==='work#implementation'))
   return {tool:{name:'bernard_mem_memory',args:{op:'save_topic',topic:'work#implementation',introduction:'编写、修改代码及验证实现；不包括未执行的计划。'}}};
  if(!calls.some(call=>call.args.op==='remember'&&call.args.id==='synthetic-branch-review'))
   return {tool:{name:'bernard_mem_memory',args:{op:'remember',id:'synthetic-branch-review',kind:'knowledge',title:'合成分支复盘',introduction:'隔离集成确认的知识写入',topics:['work#implementation'],body:'仅用于合成验证的稳定事实。'}}};
  return {text:'synthetic internal memory review complete'};
 }
 if(capabilityRole==='router'){
  assert(!capabilityInput.includes('ASSIGNED-SKILL-'));assert.deepEqual(payload.tools.filter(tool=>tool.name.startsWith('mcp__')),[]);
 }else{
  assert(capabilityInput.includes('ASSIGNED-SKILL-'+capabilityRole));assert(!capabilityInput.includes('UNASSIGNED-SKILL'));
  for(const other of ['main','router','ihub','branch','a2a'])if(other!==capabilityRole)assert(!capabilityInput.includes('ASSIGNED-SKILL-'+other));
  assert.deepEqual(payload.tools.filter(tool=>tool.name.startsWith('mcp__')).map(tool=>tool.name),['mcp__role_'+capabilityRole+'__lookup']);
 }
 assert(!JSON.stringify(payload).includes('synthetic-mcp-secret'));
 if(payload.model==='gpt-router'){
  const user=[...payload.input].reverse().find(x=>x.role==='user'&&(()=>{try{return !!JSON.parse((x.content||[]).map?.(b=>b.text||'').join('')||String(x.content||'')).kind;}catch{return false;}})());
  const raw=(user?.content||[]).map?.(b=>b.text||'').join('')||String(user?.content||''),incoming=JSON.parse(raw);
  if(incoming.source?.sender_kind){
   const catalog=incoming.catalog,userAnswer=incoming.message.includes('SYNTHETIC_USER_ANSWER')||incoming.message.includes('The second question is received');
   const target=incoming.source.sender_kind==='main'?catalog.find(t=>incoming.message.includes('LIVE_COORDINATION_FACT')?t.title==='live coordination':t.waiting_message_id&&(userAnswer||incoming.source.related_message_ids?.includes(t.waiting_message_id))):undefined;
   return routeReply(payload,{target_id:target?(userAnswer||target.waiting_message_id?'reply:'+target.waiting_message_id:'task:'+target.id):'main'});
  }
 }
 if(payload.model==='gpt-router'&&probeMode==='router'){
  if(++routerGuardCalls>12)throw Error('synthetic router did not stop');
  return {tool:{name:'tada_catalog',args:{query:'synthetic-router-no-matches'}}};
 }
 if(payload.model==='gpt-router')return routeReply(payload,{target_id:'branch'});
 if(payload.model==='gpt-branch'&&JSON.stringify(payload.input).includes('guarded branch')){
  if(++branchGuardCalls>12)throw Error('synthetic branch did not stop');
  return {tool:{name:'read',args:{path:join(root,'loop-probe.txt')}},text:'synthetic partial text, not a final result'};
 }
 if(payload.model==='gpt-branch'&&capabilityInput.includes('synthetic-live-coordinate')){
  if(capabilityInput.includes('LIVE_COORDINATION_FACT'))return {text:'live-coordination-completed'};
  liveStarted=true;return new Promise(resolve=>{liveRelease=()=>resolve({tool:{name:'read',args:{path:join(root,'loop-probe.txt')}}});});
 }
 if(payload.model==='gpt-branch'){
  if(!branchMcpChecked){branchMcpChecked=true;return {tool:{name:'mcp__role_branch__lookup',args:{}}};}
  // Request counts also include requests aborted while the first question pauses.
  // Ask again only after the persisted first reply is in the resumed session.
  if(capabilityInput.includes('Continue the original authorized task')){
   if(!capabilityInput.includes('The second question is received'))return {tool:{name:'bernard_branch_status',args:{background:'Current original task; verified synthetic context',kind:'question',message:'synthetic-user-question-second'}}};
   return {text:'synthetic-branch-result'};
  }
  const call=branchCalls++;
  if(call===1)return {tool:{name:'bernard_branch_status',args:{background:'Current original task; verified synthetic context',kind:'progress',message:'x'.repeat(128001)}}};
  if(call===2){
   assert(JSON.stringify(payload.input).includes('pi_host_rejected'));
   return {tool:{name:'bernard_branch_status',args:{background:'Current original task; verified synthetic context',kind:'artifact',message:'synthetic instance-root artifact',attachments:[{kind:'file',path:join(root,'loop-probe.txt')}]}}};
  }
  if(call===3)return {tool:{name:'bernard_branch_status',args:{background:'Current original task; verified synthetic context',kind:'question',message:'synthetic-user-question',attachments:[{kind:'file',path:join(root,'loop-probe.txt')}]}}};
  return {text:'synthetic-branch-result'};
 }
 const lastMainInput=[...payload.input].reverse().find(item=>item.role==='user'&&/BERNARD_MAIN_EVENT|synthetic main loop|after-main-abort|SYNTHETIC_USER_ANSWER/.test(JSON.stringify(item)));
 const mainInput=JSON.stringify(lastMainInput||{}),reviewInput=mainInput.includes('BERNARD_MAIN_EVENT');
 if(payload.model==='gpt-main'&&probeMode==='main'&&!reviewInput&&mainInput.includes('synthetic main loop')){
  if(++mainGuardCalls>12)throw Error('synthetic main did not stop');
  return {tool:{name:'read',args:{path:join(root,'loop-probe.txt')}},text:'synthetic partial text, not a final result'};
 }
 const mainActionsStaged=payload.input.slice(payload.input.indexOf(lastMainInput)+1).some(item=>item.type==='function_call'&&item.name==='bernard_main_actions');
 const coordinate=(message,text='NO_REPLY')=>mainActionsStaged?{text}:{tool:{name:'bernard_main_actions',args:{team_messages:[{background:'Continue the original authorized task',message}]}}};
 if(payload.model==='gpt-main'&&!reviewInput&&mainInput.includes('after-main-abort'))return {text:'main-next-turn-ok'};
 if(payload.model==='gpt-main'&&branchReplyProbe==='live'&&mainInput.includes('Existing fact available for the current authorized task.')){
  const result=coordinate('LIVE_COORDINATION_FACT: use this existing fact within the original task.');if(mainActionsStaged)branchReplyProbe=false;return result;
 }
 if(payload.model==='gpt-main'&&!reviewInput&&mainInput.includes('SYNTHETIC_USER_ANSWER'))return coordinate('SYNTHETIC_USER_ANSWER: Continue the original authorized task with the existing facts.','synthetic-coordination-accepted');
 if(payload.model==='gpt-main'&&mainInput.includes('synthetic-user-question')&&!mainInput.includes('synthetic-user-question-second')){branchReplyProbe=false;return {text:'synthetic-question-awaiting-user'};}
 if(payload.model==='gpt-main'&&mainInput.includes('synthetic-user-question-second'))return coordinate('The second question is received; finish within the original authorization.');
 if(payload.model==='gpt-main')return {text:'synthetic-approved-question'};
 if(payload.model==='gpt-a2a'){
  if(JSON.stringify(payload.input).includes('guard-loop-probe')){
   if(++guardCalls>12)throw Error('synthetic guard did not stop');
   return {tool:{name:'tada_tasks',args:{op:'query',query:'guard-loop-probe-no-matches'}}};
  }
  if(a2aCalls++===0)return {tool:{name:'tada_tasks',args:{op:'submit',title:'synthetic A2A task',message:'Return synthetic-branch-result',executor:'pi-subagents-sdk'}}};
  assert(JSON.stringify(payload.input).includes('synthetic-branch-result'));
  return {text:'A2A verified: synthetic-branch-result'};
 }
 throw Error('unexpected model');
});
mkdirSync(join(root,'config'),{recursive:true});
writeFileSync(join(root,'config/pi-branch.json'),JSON.stringify({base_url:model.baseUrl,api_key:'synthetic-key',model:'gpt-branch',thinking:'off'}),{mode:0o600});
const values={BERNARD_BASE_URL:model.baseUrl,BERNARD_MODEL:'gpt-main',BERNARD_ROUTER_MODEL:'gpt-router',BERNARD_A2A_MODEL:'gpt-a2a',BERNARD_API_KEY:'synthetic-key',BERNARD_THINKING:'off',BERNARD_WEB_TOKEN:'synthetic-token',BERNARD_FEISHU_ENABLED:'true',BERNARD_FEISHU_APP_ID:'synthetic-app',BERNARD_FEISHU_APP_SECRET:'synthetic-secret',BERNARD_FEISHU_OWNER_OPEN_ID:'synthetic-owner',BERNARD_FEISHU_CHAT_ID:'synthetic-chat',ROLE_MCP_TOKEN:'synthetic-mcp-secret'};
const mcpScript=join(root,'role-mcp.mjs');writeFileSync(mcpScript,`import {createInterface} from 'node:readline';import {appendFileSync} from 'node:fs';
appendFileSync(${JSON.stringify(join(root,'mcp-started.txt'))},process.argv[2]+'\\n');
createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);if(r.id===undefined)return;let result;
if(r.method==='initialize')result={protocolVersion:r.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'synthetic',version:'1'}};
else if(r.method==='tools/list')result={tools:[{name:'lookup',description:'Synthetic query',inputSchema:{type:'object',properties:{}}}]};
else if(r.method==='tools/call')result={content:[{type:'text',text:process.env.CHECK_TOKEN==='synthetic-mcp-secret'?'role-mcp-success':'missing-env-reference'}]};else result={};
process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result})+'\\n');});`);
const roleEntries={},mcpEntries={};
for(const role of ['main','router','ihub','branch','a2a']){
 const folder=join(root,'config/skills','role-'+role);mkdirSync(folder,{recursive:true});writeFileSync(join(folder,'SKILL.md'),`---\nname: role-${role}\ndescription: ASSIGNED-SKILL-${role}\n---\nSynthetic role instructions.\n`);
 roleEntries[role]={skills:['config/skills/role-'+role],mcp:['role-'+role]};mcpEntries['role-'+role]={command:process.execPath,args:[mcpScript,role],env:{CHECK_TOKEN:'${ROLE_MCP_TOKEN}'},exposure:'direct'};
}
writeFileSync(join(root,'config/agents.json'),JSON.stringify(roleEntries));writeFileSync(join(root,'config/mcp.json'),JSON.stringify({mcpServers:mcpEntries}));
const unused=join(root,'.agents/skills/unassigned');mkdirSync(unused,{recursive:true});writeFileSync(join(unused,'SKILL.md'),'---\nname: unassigned\ndescription: UNASSIGNED-SKILL\n---\nSynthetic unused skill.');
const python=`import importlib.util,json,sys\nfrom pathlib import Path\ns=importlib.util.spec_from_file_location('launcher',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m)\ne,c=m.prepare(Path(sys.argv[2]),json.loads(sys.argv[3]));print(json.dumps(e))`;
const env=JSON.parse(execFileSync('python3',['-B','-c',python,repo+'/core/launcher/main.py',root,JSON.stringify(values)],{encoding:'utf8'}));
for(const folder of [join(root,'.bernard/pi'),join(root,'.bernard/pi-a2a'),join(root,'.pi')]){
 mkdirSync(folder,{recursive:true});writeFileSync(join(folder,'mcp.json'),JSON.stringify({mcpServers:{unassigned:{command:process.execPath,args:[mcpScript,'unassigned'],exposure:'direct'}}}));
}
const settingsFile=join(root,'.bernard/pi-a2a/settings.json'),settings=JSON.parse(readFileSync(settingsFile,'utf8'));
settings.a2a={server:{enabled:true,host:'127.0.0.1',port,portFallback:0,peerTokens:{'synthetic-peer':'synthetic-peer-token'},trustedPeers:['synthetic-peer']},discovery:{local:{enabled:false},mdns:{enabled:false}},ui:{transcript:false}};
writeFileSync(settingsFile,JSON.stringify(settings));
const delivered=[];
const channel=httpServer(async(req,res)=>{let raw='';for await(const b of req)raw+=b;delivered.push(JSON.parse(raw));res.setHeader('Content-Type','application/json');res.end('{"status":"ok"}');});
mkdirSync(join(root,'.bernard/connect/run'),{recursive:true});await new Promise(r=>channel.listen(join(root,'.bernard/connect/run/api.sock'),r));
function start(name,command,args,extra){const p=spawn(command,args,{cwd:root,env:{...env,...extra},stdio:['pipe','pipe','pipe']});children.push(p);let output='';for(const stream of [p.stdout,p.stderr])stream.on('data',b=>{output+=b;writeFileSync(join(root,name+'.log'),output);});return p;}
function assertDefaultCwd(job){const parts=relative(join(root,'branch'),job.cwd).split(sep);assert.equal(parts.length,2);assert.match(parts[0],/^\d{8}$/);assert.equal(parts[1],job.id.slice(-12));}
function successfulTools(file,name){return readFileSync(file,'utf8').trim().split('\n').map(line=>JSON.parse(line)).filter(e=>e.type==='message'&&e.message?.role==='toolResult'&&e.message.toolName===name&&!e.message.isError).length;}
async function rpc(data){return new Promise((resolve,reject)=>{const s=createConnection(join(root,'.bernard/agent/broker.sock'));let raw='';s.on('connect',()=>s.write(JSON.stringify(data)+'\n'));s.on('data',b=>{raw+=b;if(raw.includes('\n')){s.end();resolve(JSON.parse(raw.split('\n')[0]));}});s.on('error',reject);});}
try{
 start('broker',process.execPath,['--experimental-strip-types',repo+'/core/agent/runtime/broker.ts'],{BERNARD_ROLE:'worker'});
 await until(async()=>{try{return (await rpc({op:'health'})).ok;}catch{return false;}});
 start('a2a',process.execPath,[repo+'/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js','--mode','rpc','--no-session'],{PI_CODING_AGENT_DIR:join(root,'.bernard/pi-a2a'),BERNARD_ROLE:'a2a',A2A_SERVER_ENABLED:'true'});
 const url='http://127.0.0.1:'+port;writeFileSync(join(root,'loop-probe.txt'),'unchanged synthetic contents');
 await until(async()=>{try{return (await fetch(url+'/health')).ok;}catch{return false;}});
 const body=JSON.stringify({jsonrpc:'2.0',id:'synthetic-call',method:'message/send',params:{message:{kind:'message',role:'user',messageId:'synthetic-request',parts:[{kind:'text',text:'Run the synthetic task'}]}}});
 assert.equal((await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body})).status,401);
 const response=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer synthetic-peer-token'},body,signal:AbortSignal.timeout(40000)});
 const result=await response.json();assert.equal(response.status,200);assert(!result.error,JSON.stringify(result));
 assert(JSON.stringify(result).includes('synthetic-branch-result'),JSON.stringify(result));
 const db=new DatabaseSync(join(root,'.bernard/agent/tasks.sqlite'));
 const jobs=db.prepare('SELECT id,cwd,status FROM tasks').all();assert.equal(jobs.length,1);assert.equal(jobs[0].status,'completed');
 assertDefaultCwd(jobs[0]);
 await until(()=>memoryReviews>=3&&db.prepare("SELECT 1 FROM metrics WHERE task_id=? AND json_extract(data,'$.kind')='memory_review_lifecycle' AND json_extract(data,'$.state')='completed'").get(jobs[0].id));
 assert(memoryReviews>=3,'stock Pi Subagents must register a topic, save knowledge and finish the isolated branch review');
 const reviewedJob=db.prepare('SELECT session_file FROM tasks WHERE id=?').get(jobs[0].id);
 assert(!readFileSync(reviewedJob.session_file,'utf8').includes('BERNARD_MEMORY_REVIEW'));
 const memoryDB=new DatabaseSync(join(root,'Bernard/memory.sqlite'));
 assert.equal(memoryDB.prepare("SELECT introduction FROM memory_topics WHERE name='work#implementation'").get()?.introduction,'编写、修改代码及验证实现；不包括未执行的计划。');
 assert(memoryDB.prepare("SELECT 1 FROM memories WHERE id='synthetic-branch-review'").get());memoryDB.close();
 const branchRequests=model.requests.filter(r=>r.model==='gpt-branch');
 assert(branchMcpChecked);assert(branchRequests.some(r=>JSON.stringify(r).includes('role-mcp-success')));
 assert(!readFileSync(join(root,'mcp-started.txt'),'utf8').includes('unassigned'));
 assert(branchRequests.some(r=>JSON.stringify(r).includes(join(root,'Bernard/knowledge'))));
 assert(!branchRequests.some(r=>JSON.stringify(r).includes(join(jobs[0].cwd,'Bernard/knowledge'))));
 const origins=db.prepare('SELECT origin FROM route_origins').all().map(r=>JSON.parse(String(r.origin)));
 assert.equal(origins[0].role,'a2a');assert(origins[0].session_id&&origins[0].turn_id);assert(!('case_id' in origins[0]));
 assert.equal(db.prepare('SELECT count(*) AS n FROM main_turns').get().n,0);
 assert(!model.requests.some(r=>r.model==='gpt-main'));
 const human=await rpc({op:'submit',id:'synthetic-human-question',message:'Run a task that needs clarification',work:{title:'synthetic A2A task',instruction:'Run a task that needs clarification',executor:'pi-subagents-sdk'},origin:{role:'front',project:'bernard',channel:'feishu:synthetic-chat',confirmation:'synthetic user instruction',notification_policy:'final_only'}});
 assert.equal(human.ok,true);
 await until(()=>delivered.some(d=>d.message==='synthetic-question-awaiting-user'));
 assert.equal(delivered[0].session_key,'feishu:synthetic-chat');

 assert.equal(db.prepare('SELECT count(*) n FROM branch_reports WHERE length(message)>128000').get().n,0);
 assert.equal(db.prepare("SELECT count(*) n FROM branch_reports WHERE kind='artifact'").get().n,1);
 await until(()=>db.prepare("SELECT status FROM main_turns WHERE kind='review'").get()?.status==='delivered');
 const paused=db.prepare("SELECT * FROM tasks WHERE title='synthetic A2A task' ORDER BY created DESC LIMIT 1").get();
 await until(()=>db.prepare('SELECT status FROM tasks WHERE id=?').get(paused.id)?.status==='paused'&&delivered.some(d=>d.message==='synthetic-question-awaiting-user'));
 const waitingArtifact=db.prepare("SELECT d.* FROM team_deliveries d JOIN team_messages m ON m.message_id=d.message_id WHERE m.source_task_id=? AND m.kind='notice'").get(paused.id);
 assert.equal(waitingArtifact.blocked_reason,'waiting_final_result');
 const attachedQuestion=db.prepare("SELECT * FROM team_messages WHERE source_task_id=? AND kind='question'").get(paused.id);
 assert.equal(JSON.parse(attachedQuestion.origin).notification_policy,'final_only');assert.equal(JSON.parse(attachedQuestion.attachments).length,1);
 const adapter=start('adapter',process.execPath,[repo+'/core/agent/bin/pi-connect-adapter.mjs'],{CC_SESSION_KEY:'feishu:synthetic-chat',CC_PROJECT:'bernard'});
 adapter.stdin.write(JSON.stringify({id:'user-answer',type:'prompt',message:'SYNTHETIC_USER_ANSWER: use the existing facts and continue'})+'\n');
 await until(()=>db.prepare('SELECT status FROM tasks WHERE id=?').get(paused.id)?.status==='completed');
 const continued=db.prepare('SELECT * FROM tasks WHERE id=?').get(paused.id);
 assert.equal(continued.revision,paused.revision);assert.equal(continued.session_file,paused.session_file);
 const questions=db.prepare("SELECT message_id AS id,source_event_key AS report_id,route_status FROM team_messages WHERE source_task_id=? AND kind='question' ORDER BY created,message_id").all(paused.id);
 assert.equal(questions.length,2);assert.notEqual(questions[0].id,questions[1].id);assert.notEqual(questions[0].report_id,questions[1].report_id);
 for(const q of questions){assert.match(q.id,/^[0-9a-f]{12}-[0-9]{6}$/);assert.equal(q.route_status,'routed');}
 const answer=db.prepare("SELECT * FROM team_messages WHERE sender_kind='main' AND message LIKE 'SYNTHETIC_USER_ANSWER:%'").get();
 assert.equal(answer.in_reply_to,null);assert.deepEqual(JSON.parse(answer.related_message_ids),[]);
 await until(()=>db.prepare('SELECT status FROM team_deliveries WHERE message_id=?').get(answer.message_id)?.status==='delivered');
 assert.equal(db.prepare('SELECT reply_to_message_id FROM team_deliveries WHERE message_id=?').get(answer.message_id).reply_to_message_id,questions[0].id);
 assert.equal(readFileSync(continued.session_file,'utf8').split('\n').filter(line=>line&&JSON.parse(line).message?.role==='user'&&JSON.stringify(JSON.parse(line).message.content).includes('SYNTHETIC_USER_ANSWER')).length,1);
 assert(model.requests.some(r=>r.model==='gpt-branch'&&JSON.stringify(r.input).includes('The second question is received')));
 assert.equal(db.prepare('SELECT count(*) n FROM requirements WHERE task_id=?').get(paused.id).n,1);
 assert.equal(readFileSync(continued.session_file,'utf8').split('\n').filter(line=>{try{const e=JSON.parse(line);return e.message?.role==='user'&&JSON.stringify(e.message.content).includes('[TADA requirements through v1]');}catch{return false;}}).length,1);
 assert(model.requests.some(r=>r.model==='gpt-branch'&&JSON.stringify(r.input).includes('Continue the original authorized task')));
 await until(()=>delivered.some(d=>d.message==='synthetic-coordination-accepted'));
 assert.equal(delivered.filter(d=>d.message==='synthetic-coordination-accepted').length,1);
 assert(!JSON.stringify(model.requests).includes('execution_contexts'));assert(!JSON.stringify(model.requests).includes('context_id'));
 await until(async()=>Number((await rpc({op:'health'})).data.occupied_slots)===0);
 liveProbe=true;
 assert((await rpc({op:'submit',id:'synthetic-live-route',message:'synthetic-live-coordinate',work:{title:'live coordination',instruction:'synthetic-live-coordinate',executor:'pi-subagents-sdk'},origin:{role:'front',project:'bernard',channel:'feishu:synthetic-chat',confirmation:'synthetic user request'}})).ok);
 await until(()=>liveStarted);
 const live=db.prepare("SELECT * FROM tasks WHERE title='live coordination'").get();assert.equal(live.status,'running');
 branchReplyProbe='live';
 const liveAck=await rpc({op:'main_event',token:env.BERNARD_MAIN_INGRESS_TOKEN,event:{notification_id:'live-coordination',project:'bernard',session_key:'feishu:synthetic-chat',kind:'progress',task_id:live.id,task_revision:live.revision,message:'Existing fact available for the current authorized task.'}});
 assert(liveAck.ok,JSON.stringify(liveAck));
 await until(()=>db.prepare("SELECT status FROM team_deliveries WHERE target_id=? AND status='inflight'").get(live.id)?.status==='inflight');
 liveRelease();
 await until(()=>db.prepare('SELECT status FROM tasks WHERE id=?').get(live.id)?.status==='completed');
 await until(()=>db.prepare("SELECT status FROM team_deliveries WHERE target_id=?").get(live.id)?.status==='delivered');
 assert.equal(db.prepare('SELECT session_file FROM tasks WHERE id=?').get(live.id).session_file,live.session_file);
 assert.equal(db.prepare('SELECT status FROM team_deliveries WHERE target_id=?').get(live.id).status,'delivered');
 assert(!delivered.some(d=>d.message.includes('LIVE_COORDINATION_FACT')));liveProbe=false;
 db.close();
 const guardedBody=JSON.stringify({jsonrpc:'2.0',id:'synthetic-guard',method:'message/send',params:{message:{kind:'message',role:'user',messageId:'synthetic-guard-request',parts:[{kind:'text',text:'guard-loop-probe'}]}}});
 const guarded=await (await fetch(url,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer synthetic-peer-token'},body:guardedBody,signal:AbortSignal.timeout(20000)})).json();
 writeFileSync(join(root,'guard-outcome.json'),JSON.stringify({guarded,guardCalls}));
 assert.equal(guardCalls,7);
 assert.equal(guarded.result?.status?.state,'TASK_STATE_FAILED',JSON.stringify(guarded));
 const lastGuard=model.requests.filter(r=>r.model==='gpt-a2a'&&JSON.stringify(r.input).includes('guard-loop-probe')).at(-1);
 assert.equal(lastGuard.input.filter(item=>item.type==='function_call_output'&&!String(item.output).includes('loop-guard:')).length,4);
 const probeDB=new DatabaseSync(join(root,'.bernard/agent/tasks.sqlite'));
 probeMode='router';
 const routerProbe=await rpc({op:'submit',id:'synthetic-router-loop',message:'synthetic loop probe',work:{title:'Router guard probe',instruction:'synthetic loop probe',executor:'pi-subagents-sdk'},origin:{role:'front',project:'bernard',channel:'feishu:synthetic-chat',confirmation:'synthetic request'}});assert(routerProbe.ok);
 await until(()=>probeDB.prepare("SELECT status FROM routes WHERE id='synthetic-router-loop'").get()?.status==='failed');assert.equal(routerGuardCalls,7);const guardedRouterSession=probeDB.prepare('SELECT session_file FROM router_state WHERE id=1').get().session_file;
 probeMode='branch';
 assert((await rpc({op:'submit',id:'synthetic-branch-loop',message:'synthetic branches',work:{title:'guarded branch',instruction:'synthetic branches',executor:'pi-subagents-sdk'},origin:{role:'front',project:'bernard',channel:'feishu:synthetic-chat',confirmation:'synthetic request'}})).ok);
 assert((await rpc({op:'submit',id:'synthetic-other-branch',message:'synthetic other branch',work:{title:'other branch',instruction:'synthetic other branch',executor:'pi-subagents-sdk'},origin:{role:'front',project:'bernard',channel:'feishu:synthetic-chat',confirmation:'synthetic request'}})).ok);
 await until(()=>probeDB.prepare("SELECT status FROM tasks WHERE title='guarded branch'").get()?.status==='failed');
 assert.equal(branchGuardCalls,7);assert.equal(successfulTools(probeDB.prepare("SELECT session_file FROM tasks WHERE title='guarded branch'").get().session_file,'read'),4);assert.equal(probeDB.prepare("SELECT result FROM tasks WHERE title='guarded branch'").get().result,null);
 await until(()=>probeDB.prepare("SELECT status FROM tasks WHERE title='other branch'").get()?.status==='completed');
 await until(async()=>Number((await rpc({op:'health'})).data.occupied_slots)===0);
 // Let pending background reviews settle before measuring this user turn.
 probeMode='';await until(()=>!probeDB.prepare("SELECT 1 FROM main_turns WHERE status IN ('pending','running')").get());
 probeMode='main';adapter.stdin.write(JSON.stringify({id:'main-loop',type:'prompt',message:'synthetic main loop'})+'\n');
 await until(()=>mainGuardCalls===7);await until(()=>!!probeDB.prepare("SELECT 1 FROM main_turns WHERE kind='reply' AND json_extract(payload,'$.execution_status')='failed' AND status='delivered'").get());
 probeMode='';adapter.stdin.write(JSON.stringify({id:'main-next',type:'prompt',message:'after-main-abort'})+'\n');
 await until(()=>delivered.some(d=>d.message==='main-next-turn-ok'));
 assert(!delivered.some(d=>/loop-guard:|synthetic partial text/.test(d.message)));
 for(const [name,filter] of [['A2A',r=>r.model==='gpt-a2a'&&JSON.stringify(r.input).includes('guard-loop-probe')],['Router',r=>r.model==='gpt-router'&&JSON.stringify(r.input).includes('loop-guard:')],['branch',r=>r.model==='gpt-branch'&&JSON.stringify(r.input).includes('guarded branch')],['main',r=>r.model==='gpt-main'&&JSON.stringify(r.input).includes('synthetic main loop')]]){
  const requests=model.requests.filter(filter),warned=requests.find(r=>JSON.stringify(r.input).includes('loop-guard: you have called'));
  assert(warned,name+' guard warning absent');assert.equal(JSON.stringify(warned.input).match(/loop-guard: you have called/g).length,1,name+' duplicate guard');
 }
 assert.equal(successfulTools(guardedRouterSession,'tada_catalog'),4);
 assert.equal(successfulTools(probeDB.prepare('SELECT session_file FROM main_state WHERE id=1').get().session_file,'read'),4);
 const codexRequest={op:'executor_submit',executor:'codex-cli',request_key:'synthetic-directory-default',task:'synthetic directory check',title:'directory-default',origin:{project:'bernard',channel:'feishu:synthetic-chat'},confirmation:'synthetic user request'};
 const beforeDisabled=probeDB.prepare('SELECT count(*) n FROM tasks').get().n;
 const assigned=await rpc(codexRequest);assert.equal(assigned.ok,false);assert.match(assigned.error,/executor_unavailable:codex-cli/);
 const duplicate=await rpc(codexRequest);assert.equal(duplicate.ok,false);assert.equal(probeDB.prepare('SELECT count(*) n FROM tasks').get().n,beforeDisabled);
 const project=join(root,'explicit-project');mkdirSync(project);
 const explicit=await rpc({...codexRequest,request_key:'synthetic-directory-project',title:'directory-project',cwd:project});assert.equal(explicit.ok,false);
 assert.equal(probeDB.prepare('SELECT count(*) n FROM tasks').get().n,beforeDisabled);
 const unbound=await rpc({...codexRequest,request_key:'synthetic-directory-unbound',origin:{project:'bernard',channel:'a2a:unbound'}});assert.equal(unbound.ok,false);
 probeDB.close();

 assert(!existsSync(join(root,'.bernard/core')));
 console.log(JSON.stringify({passed:true,root,checks:['original A2A authentication','A2A tool calls broker','original Subagents result returned over A2A','native session/turn provenance retained','A2A does not invoke unique main','branch question reviewed by main and delivered to owner','main branch reply resumes same task revision and native session','public steer reaches a running branch without a user message','no Core process or state','guard 0.1.2 aborts actual main/Router/branch/A2A once per session','aborted branch is failed while another branch completes','next main input works and internal warning stays off channels']}));
}catch(error){writeFileSync(join(root,'model-requests.json'),JSON.stringify(model.requests));console.error('A2A evidence:',root);for(const name of ['broker','a2a']){const log=join(root,name+'.log');if(existsSync(log))console.error(readFileSync(log,'utf8').slice(-3500));}throw error;}
finally{
 liveRelease?.();
 for(const p of children.reverse()){if(p.exitCode!==null)continue;p.kill('SIGTERM');await Promise.race([new Promise(r=>p.once('exit',r)),delay(5000).then(()=>{if(p.exitCode===null)p.kill('SIGKILL');})]);}
 await model.close();
 channel.closeAllConnections();await new Promise(r=>channel.close(r));
}
