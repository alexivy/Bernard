import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync,existsSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createConnection} from 'node:net';
import {DatabaseSync} from 'node:sqlite';
import {fakeResponses} from './fake-responses.ts';

const repo=fileURLToPath(new URL('../../../',import.meta.url));
const textOf=item=>typeof item?.content==='string'?item.content:(item?.content||[]).map(part=>part.text||'').join('\n');
const tool=(name,args)=>({tool:{name,args}});

function rpc(socketPath,payload,timeoutMs=10000){
 return new Promise((resolve,reject)=>{
  const client=createConnection(socketPath);
  client.setEncoding('utf8');
  let buf='',done=false;
  const timer=setTimeout(()=>{if(!done){done=true;client.destroy();reject(Error('rpc_timeout'));}},timeoutMs);
  client.on('connect',()=>client.write(JSON.stringify(payload)+'\n'));
  client.on('data',chunk=>{
   buf+=chunk;
   const idx=buf.indexOf('\n');
   if(idx===-1)return;
   if(done)return;done=true;clearTimeout(timer);
   client.end();
   try{
    const res=JSON.parse(buf.slice(0,idx));
    if(res?.ok)resolve(res.data);else reject(Error(res?.error||'rpc_failed'));
   }catch(err){reject(err);}
  });
  client.on('error',err=>{if(!done){done=true;clearTimeout(timer);reject(err);}});
 });
}

function prepareInstance(root,values,branchOnly=false){
 const py=`import importlib.util,json,sys
from pathlib import Path
s=importlib.util.spec_from_file_location('launcher',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m)
e,_=m.prepare(Path(sys.argv[2]).resolve(),json.loads(sys.argv[3]),branch_only=sys.argv[4]=='1')
print(json.dumps(e))`;
 const out=execFileSync('python3',['-B','-c',py,join(repo,'core/launcher/main.py'),root,JSON.stringify(values),branchOnly?'1':'0'],{
  encoding:'utf8',
  env:{PATH:process.env.PATH,HOME:process.env.HOME,TMPDIR:process.env.TMPDIR},
 });
 return JSON.parse(out);
}

test('multi-instance Bernard-as-a-Branch: 1B routing, slot isolation, non-LLM context, peer_request collaboration, 2B shared session & question flow',{timeout:120000},async()=>{
 const base=realpathSync(mkdtempSync('/tmp/b-bi-'));
 const rootP=join(base,'p'),rootA=join(base,'a'),rootB=join(base,'b');
 for(const dir of [rootP,rootA,rootB])mkdirSync(join(dir,'config'),{recursive:true});

 const tokenA='synthetic-child-a-upstream-token-123456';
 const tokenB='synthetic-child-b-upstream-token-654321';
 const sockP=join(rootP,'.bernard/agent/broker.sock');
 const sockA=join(rootA,'.bernard/agent/broker.sock');
 const sockB=join(rootB,'.bernard/agent/broker.sock');

 // Shared workspace files outside .bernard/ (briefFile inside Parent root so snapshotAttachments accepts it)
 const briefFile=join(rootP,'brief.txt');
 writeFileSync(briefFile,'ATTACHMENT_SECRET_PAYLOAD_12345');
 const sharedSpec=join(base,'shared-spec.md');
 writeFileSync(sharedSpec,'# Shared Spec\nAPI v2 contract');
 const auditDoc=join(base,'b-audit-result.md');
 writeFileSync(auditDoc,'# Audit Result\nAPI v2 verified');

 let failure=null;
 let domainAFirstWorkId='';
 let domainAQuestionWorkId='';
 let domainASawMaterialPath='';
 let domainASawAuditRef='';
 let domainBSawSpecRef='';
 let domainBSawRequester='';
 const domainARequests=[];
 let releaseQuestionReply=()=>{};
 const questionReplyGate=new Promise(resolve=>{releaseQuestionReply=resolve;});

 const model=await fakeResponses(async payload=>{
  try{
   const user=payload.input.findLast(item=>item.role==='user');
   const text=textOf(user);
   const after=payload.input.slice(payload.input.indexOf(user)+1);

   // --- Parent local Pi branch ---
   if(payload.model==='gpt-p-branch'){
    return {text:'LOCAL_BRANCH_DONE'};
   }

   // --- Parent main ---
   if(payload.model==='gpt-p-main'){
    if(text.includes('[BERNARD_MAIN_EVENT]')&&text.includes('是否启用严格模式')){
     const jsonLine=text.slice(text.lastIndexOf('\n{')+1);
     const facts=JSON.parse(jsonLine);
     assert.ok(facts.message_id,'question review facts must expose message_id for reply_to_message_id');
     if(!after.some(item=>item.name==='bernard_main_actions')){
      await questionReplyGate;
      return tool('bernard_main_actions',{team_messages:[{reply_to_message_id:facts.message_id,background:'答复 A 域提问',message:'是的，请启用严格模式'}]});
     }
     return {text:''};
    }
    return {text:'PARENT_MAIN_ACK'};
   }

   // --- Child A main (persistent domain session) ---
   if(payload.model==='gpt-a-main'){
    assert(!(payload.tools??[]).some(item=>(item.function?.name??item.name)==='bernard_chat_history'),'branch-only Child A must not expose main chat history');
    domainARequests.push(text.slice(0,200));
    const headerMatch=text.match(/\[BERNARD_UPSTREAM_WORK\]\n(\{[^\n]+\})/);
    assert(headerMatch,`Child A expected [BERNARD_UPSTREAM_WORK] header: ${text.slice(0,300)}`);
    const header=JSON.parse(headerMatch[1]);

    // Flow 1: initial work with attachment -> emit progress, artifact, peer_request -> wait for steer from B -> complete!
    if(header.kind==='branch_submit_work'&&text.includes('DOMAIN_A_COLLAB_TASK')){
     domainAFirstWorkId=header.work_id;
     assert.equal(header.materials.length,1,'Child A must receive pulled material');
     assert.equal(header.collaboration_role,'primary','Child A must be primary owner');
     assert.equal(header.peer_domains?.length,1,'Child A must receive sibling peer_domains catalog');
     assert.equal(header.peer_domains[0].id,'domain_b');
     assert.deepEqual(Object.keys(header.peer_domains[0]).sort(),['id','responsibility'],'peer_domains must not leak transport or token fields');
     assert(text.includes('header.peer_domains')&&text.includes('peer_request'),'Child A prompt must include cross-domain alignment guidance');
     domainASawMaterialPath=header.materials[0].local_path;
     assert(existsSync(domainASawMaterialPath),'pulled material file must exist locally in Child A');
     assert(domainASawMaterialPath.startsWith(rootA),'material must live in Child A state, not Parent');
     assert.equal(readFileSync(domainASawMaterialPath,'utf8'),'ATTACHMENT_SECRET_PAYLOAD_12345');

     const calls=after.filter(item=>item.name==='bernard_upstream_report');
     if(calls.length===0){
      return tool('bernard_upstream_report',{op:'progress',work_id:header.work_id,message:'A 域已接收材料，开始处理'});
     }
     if(calls.length===1){
      return tool('bernard_upstream_report',{
       op:'artifact',work_id:header.work_id,message:'提交 A 域架构草案',
       candidate:{title:'A域架构草案',summary:'初版设计',format:'markdown',content:'# A域设计\n验证跨实例产物上传'},
      });
     }
     if(calls.length===2){
      return tool('bernard_upstream_report',{
       op:'peer_request',work_id:header.work_id,target_domain:'domain_b',title:'请 B 域审计 API 规范',
       message:'请核对共享文档中的 API v2 规范并返回结论',
       path_refs:[{path:sharedSpec,kind:'doc',note:'共享接口规范'}],
      });
     }
     return {text:'已向 B 域发起跨领域协作，等待结果。'};
    }

    // Steered reply from Parent delivering Child B's collaboration result!
    if(header.kind==='branch_steer_work'&&header.work_id===domainAFirstWorkId){
     assert(text.includes('B域核对通过：API v2 合规'),`Child A steer missing Child B result: ${text}`);
     domainASawAuditRef=(header.path_refs||[])[0]?.path||'';
     assert.equal(domainASawAuditRef,auditDoc,'Child A must receive Child B completed path_refs');
     if(!after.some(item=>item.name==='bernard_upstream_report')){
      return tool('bernard_upstream_report',{
       op:'complete',work_id:header.work_id,
       message:'DOMAIN_A_FINAL_WITH_B_AUDIT: 已综合 B 域结论完成交付',
       path_refs:[{path:auditDoc,kind:'doc',note:'最终审计依据'}],
      });
     }
     return {text:'已交卷。'};
    }

    // Flow 2: Question & natural-language reply in the same shared domain main session
    if(header.kind==='branch_submit_work'&&text.includes('DOMAIN_A_QUESTION_TASK')){
     domainAQuestionWorkId=header.work_id;
     if(!after.some(item=>item.name==='bernard_upstream_report')){
      return tool('bernard_upstream_report',{
       op:'question',work_id:header.work_id,
       message:'请上级自然语言确认：是否启用严格模式？',
      });
     }
     return {text:'已向上级提问，等待回复。'};
    }
    if(header.kind==='branch_reply_question'&&header.work_id===domainAQuestionWorkId){
     assert(text.includes('是的，请启用严格模式'),`Child A reply missing natural-language answer: ${text}`);
     if(!after.some(item=>item.name==='bernard_upstream_report')){
      return tool('bernard_upstream_report',{
       op:'complete',work_id:header.work_id,
       message:'STRICT_MODE_ENABLED_DONE',
      });
     }
     return {text:'已按严格模式完成。'};
    }

    return {text:'A_DEFAULT_DONE'};
   }

   // --- Child B main ---
   if(payload.model==='gpt-b-main'){
    assert(!(payload.tools??[]).some(item=>(item.function?.name??item.name)==='bernard_chat_history'),'branch-only Child B must not expose main chat history');
    const headerMatch=text.match(/\[BERNARD_UPSTREAM_WORK\]\n(\{[^\n]+\})/);
    assert(headerMatch,`Child B expected [BERNARD_UPSTREAM_WORK] header: ${text.slice(0,300)}`);
    const header=JSON.parse(headerMatch[1]);
    domainBSawSpecRef=(header.path_refs||[])[0]?.path||'';
    domainBSawRequester=header.provenance?.requester?.domain||'';
    assert.equal(domainBSawSpecRef,sharedSpec,'Child B must receive sharedSpec path_ref from Child A peer_request');
    assert.equal(domainBSawRequester,'domain_a','Child B must see provenance.requester.domain === domain_a');
    assert.equal(header.collaboration_role,'assistant','Child B collaboration work must be assistant role');
    assert(text.includes('【协助方】'),'Child B prompt must clarify assistant role');
    assert.equal(header.peer_domains?.length,1,'Child B must receive sibling peer_domains catalog');
    assert.equal(header.peer_domains[0].id,'domain_a');
    assert.deepEqual(Object.keys(header.peer_domains[0]).sort(),['id','responsibility']);
    if(!after.some(item=>item.name==='bernard_upstream_report')){
     return tool('bernard_upstream_report',{
      op:'complete',work_id:header.work_id,
      message:'B域核对通过：API v2 合规',
      path_refs:[{path:auditDoc,kind:'doc',note:'B域审计结论'}],
     });
    }
    return {text:'B 域已回报。'};
   }

   return {text:'FALLBACK_OK'};
  }catch(err){failure=err;throw err;}
 });

 const brokers=[];
 const logs={p:'',a:'',b:''};
 const startBroker=(name,root,env)=>{
  const proc=spawn(process.execPath,['--experimental-strip-types',join(repo,'core/agent/runtime/broker.ts')],{
   cwd:root,
   env:{...env,BERNARD_ROLE:'worker',BERNARD_MAIN_HISTORY_TOKEN:''},
   stdio:['ignore','pipe','pipe'],
  });
  for(const s of [proc.stdout,proc.stderr])s.on('data',chunk=>{logs[name]=(logs[name]+chunk).slice(-16000);});
  brokers.push(proc);
  return proc;
 };

 const until=async(check,label,timeoutMs=30000)=>{
  const deadline=Date.now()+timeoutMs;
  for(;;){
   if(failure)throw failure;
   const val=await check();
   if(val)return val;
   if(Date.now()>deadline)throw Error(`timeout waiting for ${label}\n--- P ---\n${logs.p}\n--- A ---\n${logs.a}\n--- B ---\n${logs.b}`);
   if(brokers.some(b=>b.exitCode!=null))throw Error(`broker exited prematurely during ${label}\n--- P ---\n${logs.p}\n--- A ---\n${logs.a}\n--- B ---\n${logs.b}`);
   await new Promise(r=>setTimeout(r,40));
  }
 };

 let dbP,dbA;
 try{
  const commonModel={BERNARD_BASE_URL:model.baseUrl,BERNARD_API:'openai-responses',BERNARD_API_KEY:'synthetic-key',BERNARD_THINKING:'off',BERNARD_LLM_PROXY:''};

  // Prepare Child A & Child B in --branch-only mode (no IM, no web token needed!)
  const envA=prepareInstance(rootA,{...commonModel,BERNARD_MODEL:'gpt-a-main',BERNARD_UPSTREAM_TOKEN:tokenA},true);
  const envB=prepareInstance(rootB,{...commonModel,BERNARD_MODEL:'gpt-b-main',BERNARD_UPSTREAM_TOKEN:tokenB},true);

  // Configure Parent with branch-instances.json pointing to Child A & Child B, and max_active_branches = 1!
  writeFileSync(join(rootP,'config/branch-instances.json'),JSON.stringify({
   instances:[
    {id:'domain_a',responsibility:'代码与架构实现域',enabled:true,transport:{type:'unix_socket',socket:sockA},auth_token_env:'BERNARD_BRANCH_A_TOKEN',max_inflight:4},
    {id:'domain_b',responsibility:'数据核查与合规审计域',enabled:true,transport:{type:'unix_socket',socket:sockB},auth_token_env:'BERNARD_BRANCH_B_TOKEN',max_inflight:4},
   ],
  }));
  const envP=prepareInstance(rootP,{
   ...commonModel,
   BERNARD_MODEL:'gpt-p-main',BERNARD_MAX_ACTIVE_BRANCHES:'1',
   BERNARD_WEB_TOKEN:'synthetic-parent-web-token-123456',
   BERNARD_UPSTREAM_TOKEN:'synthetic-parent-upstream-token-123456',
   BERNARD_BRANCH_A_TOKEN:tokenA,
   BERNARD_BRANCH_B_TOKEN:tokenB,
   BERNARD_FEISHU_ENABLED:'true',BERNARD_FEISHU_APP_ID:'syn',BERNARD_FEISHU_APP_SECRET:'syn',
   BERNARD_FEISHU_OWNER_OPEN_ID:'syn',BERNARD_FEISHU_CHAT_ID:'syn',
  },false);
  // Set Parent's Pi branch model explicitly to gpt-p-branch
  const piBranchFile=join(rootP,'config/pi-branch.json');
  const piBranch=JSON.parse(readFileSync(piBranchFile,'utf8'));
  piBranch.model='gpt-p-branch';
  writeFileSync(piBranchFile,JSON.stringify(piBranch,null,2),{mode:0o600});
  const envP2=prepareInstance(rootP,{
   ...commonModel,
   BERNARD_MODEL:'gpt-p-main',BERNARD_MAX_ACTIVE_BRANCHES:'1',
   BERNARD_WEB_TOKEN:'synthetic-parent-web-token-123456',
   BERNARD_UPSTREAM_TOKEN:'synthetic-parent-upstream-token-123456',
   BERNARD_BRANCH_A_TOKEN:tokenA,
   BERNARD_BRANCH_B_TOKEN:tokenB,
   BERNARD_FEISHU_ENABLED:'true',BERNARD_FEISHU_APP_ID:'syn',BERNARD_FEISHU_APP_SECRET:'syn',
   BERNARD_FEISHU_OWNER_OPEN_ID:'syn',BERNARD_FEISHU_CHAT_ID:'syn',
  },false);

  // Start Child A, Child B, then Parent
  startBroker('a',rootA,envA);
  startBroker('b',rootB,envB);
  await until(()=>logs.a.includes('"ready":true')&&logs.b.includes('"ready":true'),'child brokers ready');
  startBroker('p',rootP,envP2);
  await until(()=>logs.p.includes('"ready":true'),'parent broker ready');

  const healthP=await rpc(sockP,{op:'health'});
  const healthA=await rpc(sockA,{op:'health'});
  assert.equal(healthA.upstream_enabled,true);
  assert.deepEqual(healthP.branch_instances.map(s=>s.id).sort(),['domain_a','domain_b']);
  assert.equal(healthP.max_active_branches,1);

  dbP=new DatabaseSync(join(rootP,'.bernard/agent/tasks.sqlite'),{readOnly:true});
  dbA=new DatabaseSync(join(rootA,'.bernard/agent/tasks.sqlite'),{readOnly:true});

  const origin={role:'front',project:'bernard',channel:'webchat:bernard',confirmation:'用户明确授权执行'};

  // 1. Submit domain_a task with an attachment
  await rpc(sockP,{
   op:'submit',id:'route-collab-1',origin,
   message:'DOMAIN_A_COLLAB_TASK: 请阅读附件并协同 B 域完成接口规范审计',
   work:{title:'跨域协作任务',instruction:'DOMAIN_A_COLLAB_TASK: 请阅读附件并协同 B 域完成接口规范审计',executor:'bernard:domain_a'},
   attachments:[{id:'att-brief',kind:'file',name:'brief.txt',path:briefFile}],
  });

  // Wait until task_A is admitted and running on bernard:domain_a
  const taskA=await until(()=>dbP.prepare("SELECT t.*,e.executor FROM tasks t JOIN task_executors e ON e.task_id=t.id WHERE e.executor='bernard:domain_a'").get(),'task_A admitted on bernard:domain_a');
  assert.equal(taskA.executor,'bernard:domain_a');

  // Verify consumesLocalSlot = false: even while task_A is running, Parent occupied_slots is 0 and a local Pi task runs immediately!
  const healthDuringA=await rpc(sockP,{op:'health'});
  assert.equal(healthDuringA.occupied_slots,0,'Bernard domain instance must NOT occupy Parent local branch slot');

  await rpc(sockP,{
   op:'submit',id:'route-local-1',origin,
   message:'LOCAL_PI_TASK: 立即运行本地任务',
   work:{title:'本地并发任务',instruction:'LOCAL_PI_TASK: 立即运行本地任务',executor:'pi-subagents-sdk'},
  });
  const localTask=await until(()=>{
   const row=dbP.prepare("SELECT t.* FROM tasks t JOIN task_executors e ON e.task_id=t.id WHERE e.executor='pi-subagents-sdk'").get();
   return row?.status==='completed'?row:null;
  },'local Pi branch completes concurrently');
  assert.equal(localTask.result,'LOCAL_BRANCH_DONE');

  // Wait for full cross-domain collaboration: Child A -> peer_request(target_domain=domain_b) -> Parent broker -> Child B -> team_deliveries -> Child A -> complete!
  const doneA=await until(()=>{
   const row=dbP.prepare('SELECT * FROM tasks WHERE id=?').get(taskA.id);
   assert.notEqual(row?.status,'failed',`taskA failed: ${row?.error}`);
   return row?.status==='completed'?row:null;
  },'task_A completes after Child B collaboration');
  assert.match(doneA.result,/DOMAIN_A_FINAL_WITH_B_AUDIT/);
  assert.match(doneA.result,/b-audit-result\.md/);

  // Verify task_collaborations table recorded task_B -> task_A
  const collabRow=dbP.prepare('SELECT * FROM task_collaborations WHERE requester_task_id=?').get(taskA.id);
  assert.ok(collabRow,'task_collaborations must link task_B to task_A');
  const taskB=dbP.prepare('SELECT t.*,e.executor FROM tasks t JOIN task_executors e ON e.task_id=t.id WHERE t.id=?').get(collabRow.task_id);
  assert.equal(taskB.executor,'bernard:domain_b');
  assert.equal(taskB.status,'completed');

  // Verify upward ArtifactCandidate landed in Parent's artifact_versions
  const artRow=dbP.prepare("SELECT title,content FROM artifact_versions WHERE title='A域架构草案'").get();
  assert.ok(artRow,'Parent must persist Child A upward ArtifactCandidate');
  assert.match(String(artRow.content),/验证跨实例产物上传/);

  // Verify non-LLM assertions captured during execution
  assert.equal(domainBSawSpecRef,sharedSpec);
  assert.equal(domainBSawRequester,'domain_a');
  assert.equal(domainASawAuditRef,auditDoc);

  // 2. Test Question -> Natural-Language Reply & 2B shared domain main session!
  await rpc(sockP,{
   op:'submit',id:'route-question-1',origin,
   message:'DOMAIN_A_QUESTION_TASK: 执行前请先向我确认模式',
   work:{title:'提问测试任务',instruction:'DOMAIN_A_QUESTION_TASK: 执行前请先向我确认模式',executor:'bernard:domain_a'},
  });
  const pausedQ=await until(()=>{
   const row=dbP.prepare("SELECT * FROM tasks WHERE title='提问测试任务'").get();
   assert.notEqual(row?.status,'failed',`taskQ failed: ${row?.error}`);
   return row?.status==='paused'&&row?.pause_reason==='waiting_reply'?row:null;
  },'task_q enters waiting_reply after Child A question');
  assert.match(String(pausedQ.error),/是否启用严格模式/);

  // Reply to Child A's question directly via Parent main's bernard_main_actions(reply_to_message_id) -> team_deliveries -> branch_reply_question!
  await until(()=>dbP.prepare("SELECT * FROM team_messages WHERE source_task_id=? AND kind='question' ORDER BY created DESC LIMIT 1").get(pausedQ.id),'question message recorded in Parent');
  releaseQuestionReply();

  const doneQ=await until(()=>{
   const row=dbP.prepare('SELECT * FROM tasks WHERE id=?').get(pausedQ.id);
   assert.notEqual(row?.status,'failed',`taskQ failed after reply: ${row?.error}`);
   return row?.status==='completed'?row:null;
  },'Parent task_q resumes and completes after direct reply_to_message_id from main');
  assert.match(String(doneQ.result),/STRICT_MODE_ENABLED_DONE/);

  const workQDone=await until(()=>{
   const row=dbA.prepare('SELECT status,summary FROM upstream_works WHERE work_id=?').get(domainAQuestionWorkId);
   return row?.status==='completed'?row:null;
  },'Child A upstream_works marked completed');
  assert.equal(workQDone.summary,'STRICT_MODE_ENABLED_DONE');

  // Verify 2B: Both taskA and taskQ on the same (parent_instance_id, origin_scope) shared ONE persistent main session on Child A!
  const aSessions=dbA.prepare('SELECT count(*) AS n FROM main_sessions').get();
  assert.equal(Number(aSessions.n),1,`Child A must reuse 1 persistent domain main session for same origin_scope, got ${aSessions.n}`);
  const aWorks=dbA.prepare('SELECT count(*) AS n FROM upstream_works').get();
  assert.equal(Number(aWorks.n),2,'Child A must track 2 distinct upstream_works in the shared session');
 }finally{
  releaseQuestionReply();
  dbP?.close();dbA?.close();
  for(const proc of brokers){
   if(proc.exitCode===null&&proc.signalCode===null){
    proc.kill('SIGTERM');
    await new Promise(resolve=>{const t=setTimeout(()=>proc.kill('SIGKILL'),3000);proc.once('exit',()=>{clearTimeout(t);resolve();});});
   }
  }
  await model.close();
  rmSync(base,{recursive:true,force:true});
 }
});
