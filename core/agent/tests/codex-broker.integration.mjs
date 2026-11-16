// Real broker + original Pi main/Router + original Codex App Server. Synthetic I/O only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {createServer as httpServer} from 'node:http';
import {createConnection} from 'node:net';
import {join,relative,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {fakeResponses,routeReply} from './fake-responses.ts';

const repo=fileURLToPath(new URL('../../../',import.meta.url)).replace(/\/$/,'');
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function nativeTool(payload,name,args){
  const namespaces=[...(payload.tools||[]),...payload.input.filter(item=>item.type==='tool_search_output').flatMap(item=>item.tools||[])].filter(tool=>tool.type==='namespace');
  for(const namespace of namespaces){const tool=namespace.tools.find(tool=>tool.name===name||tool.name?.endsWith('__'+name));if(tool)return {tool:{name:tool.name,namespace:namespace.name,args}};}
  const tool=payload.tools?.find(tool=>tool.name===name||tool.name?.endsWith('__'+name));
  return tool?{tool:{name:tool.name,args}}:{toolSearch:{query:name,limit:1}};
}

test('real broker routes Codex reports, main review and same-session question replies through the generic executor contract',
  {skip:process.env.BERNARD_TEST_CODEX_PROTOCOL!=='1',timeout:120000},async()=>{
  const root=mkdtempSync('/private/tmp/bernard-codex-broker-'),children=[],delivered=[];
  let db,channel,broker,progressCalls=0,questionCalls=0,reviewCalls=0;
  const until=async(fn,label)=>{const deadline=Date.now()+65000;while(!await fn()){
    if(broker?.exitCode!==null&&broker?.exitCode!==undefined)throw Error('broker exited: '+readFileSync(join(root,'broker.log'),'utf8').slice(-7000));
    if(Date.now()>deadline)throw Error('deadline '+label+' root='+root+' broker='+readFileSync(join(root,'broker.log'),'utf8').slice(-3500));
    await delay(30);
  }};
  const model=await fakeResponses(payload=>{
    const input=JSON.stringify(payload.input);
    if(payload.model==='gpt-5.4'){
      if(input.includes('[BERNARD_MEMORY_REVIEW]')){reviewCalls++;return {text:'CODEX_INTERNAL_REVIEW_ONLY'};}
      if(input.includes('CODEX_BROKER_EXPLICIT_TASK'))return {text:'CODEX_BROKER_EXPLICIT_RESULT'};
      if(input.includes('CODEX_BROKER_ANSWER'))return {text:'CODEX_BROKER_RESULT_ANSWERED'};
      if(!progressCalls){const reply=nativeTool(payload,'bernard_branch_status',{kind:'progress',background:'Synthetic authorized Codex task',message:'CODEX_BROKER_PROGRESS'});if(reply.tool)progressCalls++;return reply;}
      if(!questionCalls){const reply=nativeTool(payload,'bernard_branch_status',{kind:'question',background:'Synthetic original task needs an existing fact',message:'CODEX_BROKER_QUESTION'});if(reply.tool)questionCalls++;return reply;}
      return {text:'This synthetic native turn awaits the question pause.'};
    }
    if(payload.model==='gpt-router'){
      const user=[...payload.input].reverse().find(item=>item.role==='user');
      const raw=(user?.content||[]).map?.(block=>block.text||'').join('')||String(user?.content||'');
      const incoming=JSON.parse(raw);
      assert.equal(incoming.branch_executors,undefined);
      if(incoming.source?.sender_kind){
        const answer=incoming.source.sender_kind==='main'&&incoming.message.includes('CODEX_BROKER_ANSWER');
        const target=answer&&incoming.catalog.find(job=>job.waiting_message_id);
        return routeReply(payload,{target_id:target?'reply:'+target.waiting_message_id:'main'});
      }
      return routeReply(payload,{target_id:'branch'});
    }
    if(payload.model==='gpt-main'){
      const last=[...payload.input].reverse().find(item=>item.role==='user'),latest=JSON.stringify(last||{}),review=latest.includes('[BERNARD_MAIN_EVENT]');
      if(!review&&latest.includes('CODEX_BROKER_USER_ANSWER')){
        const staged=payload.input.slice(payload.input.indexOf(last)+1).some(item=>item.type==='function_call'&&item.name==='bernard_main_actions');
        return staged?{text:'CODEX_BROKER_COORDINATION_ACCEPTED'}:{tool:{name:'bernard_main_actions',args:{team_messages:[{background:'Continue the same authorized Codex task',message:'CODEX_BROKER_ANSWER: use the verified existing fact and finish.'}]}}};
      }
      if(latest.includes('CODEX_BROKER_EXPLICIT_RESULT'))return {text:'MAIN_REVIEWED_CODEX_EXPLICIT_RESULT'};
      if(latest.includes('CODEX_BROKER_QUESTION'))return {text:'MAIN_REVIEWED_CODEX_QUESTION'};
      if(latest.includes('CODEX_BROKER_RESULT_ANSWERED'))return {text:'MAIN_REVIEWED_CODEX_RESULT'};
      return {text:'MAIN_REVIEWED_CODEX_PROGRESS'};
    }
    throw Error('unexpected synthetic model '+payload.model);
  });
  mkdirSync(join(root,'config'),{recursive:true});
  writeFileSync(join(root,'config/pi-branch.json'),JSON.stringify({base_url:model.baseUrl,api_key:'synthetic-key',model:'gpt-5.4',thinking:'low'}),{mode:0o600});
  const values={BERNARD_BASE_URL:model.baseUrl,BERNARD_MODEL:'gpt-main',BERNARD_ROUTER_MODEL:'gpt-router',
    BERNARD_API_KEY:'synthetic-key',BERNARD_THINKING:'low',BERNARD_WEB_TOKEN:'synthetic-web-token',
    BERNARD_FEISHU_ENABLED:'true',BERNARD_FEISHU_APP_ID:'synthetic-app',BERNARD_FEISHU_APP_SECRET:'synthetic-secret',
    BERNARD_FEISHU_OWNER_OPEN_ID:'synthetic-owner',BERNARD_FEISHU_CHAT_ID:'synthetic-chat'};
  const python="import importlib.util,json,sys\nfrom pathlib import Path\ns=importlib.util.spec_from_file_location('launcher',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m)\ne,c=m.prepare(Path(sys.argv[2]),json.loads(sys.argv[3]));print(json.dumps(e))";
  const env=JSON.parse(execFileSync('python3',['-B','-c',python,repo+'/core/launcher/main.py',root,JSON.stringify(values)],{encoding:'utf8'}));
  delete env.OPENAI_API_KEY;delete env.ANTHROPIC_API_KEY;
  Object.assign(env,{NO_PROXY:'127.0.0.1,localhost',HTTP_PROXY:'',HTTPS_PROXY:'',ALL_PROXY:'',BERNARD_LLM_PROXY:'',BERNARD_ROLE:'worker'});
  mkdirSync(env.CODEX_HOME,{recursive:true});
  writeFileSync(join(env.CODEX_HOME,'config.toml'),`model="gpt-5.4"\nmodel_provider="synthetic-codex"\nmodel_reasoning_effort="low"\ncli_auth_credentials_store="file"\n[model_providers.synthetic-codex]\nname="Synthetic native provider"\nbase_url=${JSON.stringify(model.baseUrl)}\nwire_api="responses"\nrequires_openai_auth=false\nrequest_max_retries=0\nstream_max_retries=0\n`);
  writeFileSync(join(root,'.bernard/agent/execution-policy.json'),JSON.stringify({default_executor:'pi-subagents-sdk',allowed_branch_executors:['pi-subagents-sdk','codex-cli']}));
  mkdirSync(join(root,'.codex'));
  writeFileSync(join(root,'.codex/config.toml'),'[mcp_servers."synthetic.ancestor"]\ncommand="/usr/bin/false"\nargs=[]\n');
  mkdirSync(join(root,'.bernard/connect/run'),{recursive:true});
  channel=httpServer(async(req,res)=>{let raw='';for await(const bytes of req)raw+=bytes;assert.equal(req.url,'/send');delivered.push(JSON.parse(raw));res.setHeader('Content-Type','application/json');res.end('{"status":"ok"}');});
  await new Promise(resolve=>channel.listen(join(root,'.bernard/connect/run/api.sock'),resolve));
  const start=(name,command,args,extra={})=>{
    const child=spawn(command,args,{cwd:root,env:{...env,...extra},stdio:['pipe','pipe','pipe']});children.push(child);let log='';
    for(const stream of [child.stdout,child.stderr])stream.on('data',bytes=>{log+=bytes;writeFileSync(join(root,name+'.log'),log);});return child;
  };
  const rpc=data=>new Promise((resolve,reject)=>{
    const socket=createConnection(join(root,'.bernard/agent/broker.sock'));let raw='';const timer=setTimeout(()=>{socket.destroy();reject(Error('RPC timeout '+data.op));},15000);
    socket.on('connect',()=>socket.write(JSON.stringify(data)+'\n'));
    socket.on('data',bytes=>{raw+=bytes;if(raw.includes('\n')){clearTimeout(timer);socket.end();resolve(JSON.parse(raw.split('\n')[0]));}});
    socket.on('error',error=>{clearTimeout(timer);reject(error);});
  });
  const stop=async child=>{if(!child||child.exitCode!==null)return;child.kill('SIGTERM');await Promise.race([new Promise(resolve=>child.once('exit',resolve)),delay(6000).then(()=>child.kill('SIGKILL'))]);};
  try{
    broker=start('broker',process.execPath,['--experimental-strip-types',repo+'/core/agent/runtime/broker.ts']);
    await until(async()=>{try{return (await rpc({op:'health'})).ok;}catch{return false;}},'broker health');
    db=new DatabaseSync(join(root,'.bernard/agent/tasks.sqlite'));
    const accepted=await rpc({op:'submit',id:'synthetic-codex-route',message:'Run CODEX_BROKER_TASK with the existing facts.',work:{title:'Synthetic native Codex task',instruction:'Run CODEX_BROKER_TASK with the existing facts.',executor:'codex-cli'},origin:{role:'front',project:'bernard',channel:'feishu:synthetic-chat',confirmation:'Run CODEX_BROKER_TASK with the existing facts.'}});
    assert.equal(accepted.ok,true,JSON.stringify(accepted));
    await until(()=>db.prepare("SELECT status FROM tasks WHERE title='Synthetic native Codex task'").get()?.status==='paused','Codex question pause');
    const paused=db.prepare("SELECT * FROM tasks WHERE title='Synthetic native Codex task'").get();
    assert.equal(paused.pause_reason,'waiting_reply');assert.match(paused.session_file,/^codex-native:\/\//);
    assert.equal(db.prepare('SELECT executor FROM task_executors WHERE task_id=?').get(paused.id).executor,'codex-cli');
    const parts=relative(join(root,'branch'),paused.cwd).split(sep);assert.equal(parts.length,2);assert.match(parts[0],/^\d{8}$/);assert.equal(parts[1],paused.id.slice(-12));
    await until(()=>delivered.some(item=>item.message==='MAIN_REVIEWED_CODEX_QUESTION'),'main reviewed question');
    assert.equal(db.prepare("SELECT d.status FROM team_deliveries d JOIN team_messages m ON m.message_id=d.message_id WHERE m.source_task_id=? AND m.kind='progress'").get(paused.id)?.status,'delivered');
    assert.ok(delivered.every(item=>item.session_key==='feishu:synthetic-chat'));
    const question=db.prepare("SELECT * FROM team_messages WHERE source_task_id=? AND kind='question'").get(paused.id);
    assert.equal(paused.waiting_message_id,question.message_id);
    const adapter=start('adapter',process.execPath,[repo+'/core/agent/bin/pi-connect-adapter.mjs'],{CC_PROJECT:'bernard',CC_SESSION_KEY:'feishu:synthetic-chat'});
    adapter.stdin.write(JSON.stringify({id:'synthetic-codex-answer',type:'prompt',message:'CODEX_BROKER_USER_ANSWER: use the existing fact and continue the same task.'})+'\n');
    await until(()=>db.prepare('SELECT status FROM tasks WHERE id=?').get(paused.id)?.status==='completed','Codex same-session completion');
    const completed=db.prepare('SELECT * FROM tasks WHERE id=?').get(paused.id);
    assert.equal(completed.revision,paused.revision);assert.equal(completed.session_file,paused.session_file);assert.equal(completed.result,'CODEX_BROKER_RESULT_ANSWERED');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM requirements WHERE task_id=?').get(paused.id).n,1);
    const reply=db.prepare("SELECT d.* FROM team_deliveries d JOIN team_messages m ON m.message_id=d.message_id WHERE d.target_id=? AND m.sender_kind='main'").get(paused.id);
    await until(()=>db.prepare('SELECT status FROM team_deliveries WHERE delivery_id=?').get(reply.delivery_id)?.status==='delivered','Codex persistent ACK');
    const receipt=JSON.parse(String(db.prepare('SELECT receipt FROM team_deliveries WHERE delivery_id=?').get(reply.delivery_id).receipt));
    assert.equal(receipt.executor,'codex-cli');assert.equal(receipt.session_file,completed.session_file);assert.ok(receipt.entry_id);assert.equal(reply.reply_to_message_id,question.message_id);
    await until(()=>delivered.some(item=>item.message==='MAIN_REVIEWED_CODEX_RESULT'),'main reviewed Codex completion');
    const direct={op:'executor_submit',executor:'codex-cli',request_key:'synthetic-explicit-codex',title:'Synthetic explicit Codex task',
      task:'CODEX_BROKER_EXPLICIT_TASK: return the synthetic result.',origin:{channel:'feishu:synthetic-chat',project:'bernard'},confirmation:'Run the synthetic explicit Codex task.'};
    const explicit=await rpc(direct);assert.equal(explicit.ok,true,JSON.stringify(explicit));
    const explicitId=explicit.data.tasks[0].id;
    const directCwd=db.prepare('SELECT cwd FROM tasks WHERE id=?').get(explicitId).cwd,directParts=relative(join(root,'branch'),directCwd).split(sep);
    assert.equal(directParts.length,2);assert.match(directParts[0],/^\d{8}$/);assert.equal(directParts[1],explicitId.slice(-12));
    await until(()=>db.prepare('SELECT status FROM tasks WHERE id=?').get(explicitId)?.status==='completed','explicit Codex completion');
    assert.equal(db.prepare('SELECT executor FROM task_executors WHERE task_id=?').get(explicitId).executor,'codex-cli');
    assert.equal(db.prepare('SELECT result FROM tasks WHERE id=?').get(explicitId).result,'CODEX_BROKER_EXPLICIT_RESULT');
    assert.equal((await rpc(direct)).ok,true);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM tasks WHERE title='Synthetic explicit Codex task'").get().n,1);
    await until(()=>delivered.some(item=>item.message==='MAIN_REVIEWED_CODEX_EXPLICIT_RESULT'),'main reviewed explicit Codex completion');
    const project=join(root,'explicit-project');mkdirSync(project);
    const projectRequest=await rpc({...direct,request_key:'synthetic-explicit-project',title:'Synthetic project task',cwd:project});assert.equal(projectRequest.ok,true,JSON.stringify(projectRequest));
    const projectId=projectRequest.data.tasks[0].id;assert.equal(db.prepare('SELECT cwd FROM tasks WHERE id=?').get(projectId).cwd,project);
    await until(()=>db.prepare('SELECT status FROM tasks WHERE id=?').get(projectId)?.status==='completed','explicit project completion');
    assert.equal(progressCalls,1);assert.equal(questionCalls,1);assert.ok(reviewCalls>0);
    assert.ok(!delivered.some(item=>String(item.message).includes('CODEX_INTERNAL_REVIEW_ONLY')));
    assert.ok(!existsSync(join(root,'.bernard/core')));
    console.log(JSON.stringify({passed:true,root,modelRequests:model.requests.length,checks:['real broker preserves upper Codex choice while Pi remains default','ancestor MCP does not break isolated native startup','original Codex via public tools reports progress and question','main alone reviews channel output','reply resumes same task revision and native session','Codex native receipt confirms existing broker queue','explicit executor_submit shares the generic task path and deduplicates','isolated review stays off user channels']}));
  }catch(error){console.error('Codex broker integration root:',root);throw error;}
  finally{for(const child of children.reverse())await stop(child);db?.close();await new Promise(resolve=>channel.close(resolve));await model.close();}
});
