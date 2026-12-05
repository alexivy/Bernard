import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,rmSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {TaskStore} from '../src/store.ts';
import {TeamMessages} from '../runtime/team-messages.ts';
import {
 BRANCH_PROTOCOL_VERSION,
 validateBranchInstancesConfig,
 validateContextEnvelope,
 validateDelegationChain,
 validatePathRefs,
 validateSafeLocalPath,
} from '../runtime/branch-instance-protocol.ts';
import {UpstreamIngress} from '../runtime/upstream-ingress.ts';

test('branch-instances config validates transport, auth, uniqueness, and blocks self-socket',()=>{
 const valid=validateBranchInstancesConfig({
  instances:[
   {id:'research',responsibility:'深度研究',enabled:true,autostart:true,run_root:'/tmp/research-root',transport:{type:'unix_socket',socket:'/tmp/research.sock'},auth_token_env:'RESEARCH_TOKEN',max_inflight:3},
   {id:'coding',responsibility:'代码开发',transport:{kind:'unix',socket:'/tmp/coding.sock'},auth_token:'direct-secret-token-123456'},
  ],
 },'/tmp/parent.sock');
 assert.equal(valid.length,2);
 assert.equal(valid[0].executor_id,'bernard:research');
 assert.equal(valid[0].autostart,true);
 assert.equal(valid[0].run_root,'/tmp/research-root');
 assert.equal(valid[0].transport.kind,'unix');
 assert.equal(valid[1].executor_id,'bernard:coding');

 assert.throws(()=>validateBranchInstancesConfig({
  instances:[{id:'bad_auto',responsibility:'x',autostart:'yes',transport:{type:'unix_socket',socket:'/tmp/x.sock'},auth_token_env:'TOK'}],
 }),/branch_instance_autostart_invalid/);

 assert.throws(()=>validateBranchInstancesConfig({
  instances:[{id:'bad_root',responsibility:'x',run_root:'relative/path',transport:{type:'unix_socket',socket:'/tmp/x.sock'},auth_token_env:'TOK'}],
 }),/branch_instance_run_root_invalid/);

 assert.throws(()=>validateBranchInstancesConfig({
  instances:[{id:'self',responsibility:'loop',transport:{type:'unix_socket',socket:'/tmp/parent.sock'},auth_token_env:'TOK'}],
 },'/tmp/parent.sock'),/branch_instance_self_socket_denied/);

 assert.throws(()=>validateBranchInstancesConfig({
  instances:[
   {id:'dup',responsibility:'a',transport:{type:'unix_socket',socket:'/tmp/a.sock'},auth_token_env:'TOK'},
   {id:'dup',responsibility:'b',transport:{type:'unix_socket',socket:'/tmp/b.sock'},auth_token_env:'TOK'},
  ],
 }),/branch_instance_id_invalid/);

 assert.throws(()=>validateBranchInstancesConfig({
  instances:[{id:'noauth',responsibility:'a',transport:{type:'unix_socket',socket:'/tmp/a.sock'}}],
 }),/branch_instance_auth_required/);
});

test('path safety rejects .bernard private state paths and relative paths',()=>{
 assert.equal(validateSafeLocalPath('/Users/example/workspace/report.md'),'/Users/example/workspace/report.md');
 assert.throws(()=>validateSafeLocalPath('relative/file.txt'),/branch_path_ref_must_be_absolute/);
 assert.throws(()=>validateSafeLocalPath('/Users/example/.bernard/agent/tasks.sqlite'),/branch_path_ref_private_state_denied/);
 assert.throws(()=>validateSafeLocalPath('/Users/example/.bernard'),/branch_path_ref_private_state_denied/);
 assert.throws(()=>validateSafeLocalPath('/Users/example/sub/.bernard/config/main.json'),/branch_path_ref_private_state_denied/);

 const refs=validatePathRefs([{path:'/tmp/doc.md',kind:'doc',note:'架构说明'}]);
 assert.equal(refs.length,1);
 assert.equal(refs[0].kind,'doc_path');
 assert.equal(refs[0].access,'read_only');
 assert.equal(refs[0].note,'架构说明');
 assert.throws(()=>validatePathRefs([{path:'/tmp/.bernard/secret.json',kind:'file'}]),/branch_path_ref_private_state_denied/);
});

test('delegation chain rejects cycles and excessive depth',()=>{
 const hopA={instance_id:'inst-parent',task_id:'t1',revision:1,domain:'domain_a'};
 const hopB={instance_id:'inst-a',task_id:'t2',revision:1,domain:'domain_b'};
 const valid=validateDelegationChain([hopA,hopB],'inst-b',4);
 assert.equal(valid.length,2);
 assert.throws(()=>validateDelegationChain([hopA,hopB],'inst-a',4),/branch_delegation_cycle_detected/);
 assert.throws(()=>validateDelegationChain([hopA,hopB],'inst-b',2),/branch_delegation_depth_exceeded/);
});

test('context envelope validates provenance, sha256 materials, context_refs and rejects tampered digests',()=>{
 const digest='a'.repeat(64);
 const env=validateContextEnvelope({
  provenance:{
   instance_id:'parent-1',
   origin_scope:'webchat:bernard',
   original_request:'帮我调研并输出方案',
   notification_policy:'all',
   delegation_chain:[{instance_id:'parent-1',task_id:'t-1',revision:1}],
   max_depth:4,
   trace_id:'trace-1',
  },
  materials:[{id:'m1',name:'spec.txt',mime:'text/plain',size:12,sha256:digest}],
  context_refs:[{kind:'document',source_instance:'parent-1',id:'doc-1',revision:2,title:'Spec',body_digest:digest}],
   path_refs:[{path:'/tmp/shared.md',kind:'file',note:'共享文件'}],
   memory:{root_digest:digest,matter_ids:['m-1']},
   peer_domains:[{id:'domain_arch',responsibility:'负责核心架构与协议评审'}],
  },'child-1');
  assert.equal(env.provenance.instance_id,'parent-1');
  assert.equal(env.materials?.length,1);
  assert.equal(env.context_refs?.length,1);
  assert.equal(env.path_refs?.length,1);
  assert.deepEqual(env.peer_domains,[{id:'domain_arch',responsibility:'负责核心架构与协议评审'}]);

  assert.throws(()=>validateContextEnvelope({
   provenance:{instance_id:'parent-1',origin_scope:'webchat:bernard',original_request:'x',notification_policy:'all',delegation_chain:[],max_depth:4,trace_id:'t-bad'},
   materials:[{id:'m1',name:'bad.txt',mime:'text/plain',size:12,sha256:'not-hex'}],
  },'child-1'),/branch_material_invalid/);
  assert.throws(()=>validateContextEnvelope({
   provenance:{instance_id:'parent-1',origin_scope:'webchat:bernard',original_request:'x',notification_policy:'all',delegation_chain:[],max_depth:4,trace_id:'t-bad-peer-key'},
   peer_domains:[{id:'domain_arch',responsibility:'架构',socket:'/tmp/leak.sock'}],
  },'child-1'),/branch_peer_domain_invalid/);
  assert.throws(()=>validateContextEnvelope({
   provenance:{instance_id:'parent-1',origin_scope:'webchat:bernard',original_request:'x',notification_policy:'all',delegation_chain:[],max_depth:4,trace_id:'t-dup-peer'},
   peer_domains:[{id:'domain_arch',responsibility:'一'},{id:'domain_arch',responsibility:'二'}],
  },'child-1'),/branch_peer_domain_invalid/);
 });

test('UpstreamIngress enforces auth, idempotent delivery, parent_fetch grant verification, and report lifecycle',async()=>{
 const root=mkdtempSync(join(tmpdir(),'bernard-upstream-unit-'));
 const stateDir=join(root,'.bernard','agent');
 mkdirSync(stateDir,{recursive:true});
 const store=new TaskStore(join(stateDir,'tasks.sqlite'),root,join(root,'branch'));
 const token='synthetic-upstream-token-1234567890';
 const upstream=new UpstreamIngress({store,stateDir,memoryRoot:join(root,'Bernard'),token,instanceId:'child-inst'});
 const enqueued:any[]=[];
 const fakeMain={
  ensureDynamicRoute(){},
  enqueueUpstreamTurn(turn:any){enqueued.push(turn);return {id:turn.id,duplicate:false};},
 };
 upstream.bind({controller:{} as any,main:fakeMain as any});
 try{
  // Handshake auth
  await assert.rejects(()=>upstream.handleRpc({op:'branch_handshake',version:BRANCH_PROTOCOL_VERSION,token:'wrong'}),/upstream_auth_required/);
  const hs=await upstream.handleRpc({op:'branch_handshake',version:BRANCH_PROTOCOL_VERSION,token});
  assert.equal(hs.instance_id,'child-inst');
  assert.equal(hs.capabilities.main_native_interactions,true);

  // Scoped parent_fetch grant verification (material + context resource)
  const content=Buffer.from('hello non-llm material');
  const contentSha=createHash('sha256').update(content).digest('hex');
  const grant=upstream.issueParentGrant({
   materials:[{id:'mat-1',name:'hello.txt',mime:'text/plain',sha256:contentSha,bytes:()=>content}],
   resources:[{key:'document:d1@1',kind:'document',body_markdown:'# Doc',body_digest:createHash('sha256').update('# Doc').digest('hex'),assets:[]}],
  });
  assert.throws(()=>upstream.handleParentFetch({op:'branch_fetch_material',grant_token:'bad',material_id:'mat-1'}),/parent_fetch_grant_denied/);
  const matRes=upstream.handleParentFetch({op:'branch_fetch_material',grant_id:grant.grant_id,grant_token:grant.grant_token,material_id:'mat-1'});
  assert.equal(matRes.sha256,contentSha);
  assert.equal(Buffer.from(matRes.base64,'base64').toString('utf8'),'hello non-llm material');
  const docRes=upstream.handleParentFetch({op:'branch_fetch_context_resource',grant_id:grant.grant_id,grant_token:grant.grant_token,ref_key:'document:d1@1'});
  assert.equal(docRes.body_markdown,'# Doc');

  // Idempotent submit + conflict detection
  const baseEnvelope={
   provenance:{instance_id:'parent-inst',origin_scope:'webchat:bernard',original_request:'完成分析',notification_policy:'all' as const,delegation_chain:[],max_depth:4,trace_id:'trace-unit-1'},
  };
  const envelope={
   ...baseEnvelope,
   peer_domains:[{id:'code',responsibility:'负责核心代码与接口定义'}],
  };
  const submitReq={
   op:'branch_submit_work',version:BRANCH_PROTOCOL_VERSION,token,
   parent_instance_id:'parent-inst',parent_task_id:'task-1',parent_revision:1,
   delivery_id:'rev:1',work:{title:'分析任务',instruction:'执行分析'},context_envelope:envelope,
  };
  const first=await upstream.handleRpc(submitReq);
  assert.equal(first.accepted,true);
  assert.equal(enqueued.length,1);
  const dup=await upstream.handleRpc(submitReq);
  assert.equal(dup.duplicate,true);
  assert.equal(enqueued.length,1);
  await assert.rejects(()=>upstream.handleRpc({...submitReq,work:{title:'改写',instruction:'冲突'}}),/upstream_delivery_conflict/);

  // Inspect receipts
  const inspected=await upstream.handleRpc({
   op:'branch_inspect_receipts',version:BRANCH_PROTOCOL_VERSION,token,
   parent_instance_id:'parent-inst',parent_task_id:'task-1',parent_revision:1,delivery_ids:['rev:1'],
  });
  assert.equal(inspected.receipts['rev:1'].work_id,first.work_id);

  // Main reports progress, artifact, peer_request, complete
  const routeChannel=enqueued[0].route;
  const turnId=enqueued[0].id;
  upstream.reportFromMain(turnId,routeChannel,'c1',{op:'progress',message:'已完成初查'});
  const artRep=upstream.reportFromMain(turnId,routeChannel,'c2',{
   op:'artifact',message:'提交分析报告',
   candidate:{title:'分析报告',summary:'核心结论',format:'markdown',content:'# 结论\n一切正常'},
  });
  const fetchedArt=await upstream.handleRpc({
   op:'branch_fetch_artifact',version:BRANCH_PROTOCOL_VERSION,token,
   parent_instance_id:'parent-inst',parent_task_id:'task-1',artifact_id:artRep.artifact_id,revision:1,
  });
  assert.equal(fetchedArt.candidate.title,'分析报告');
  assert.throws(()=>upstream.reportFromMain(turnId,routeChannel,'c3-bad',{op:'peer_request',title:'缺少目标域',message:'请核对接口定义'}),/upstream_peer_request_target_domain_invalid/);
  upstream.reportFromMain(turnId,routeChannel,'c3',{op:'peer_request',target_domain:'code',title:'需要代码域核对',message:'请核对接口定义',path_refs:[{path:'/tmp/api.md',kind:'doc'}]});
  upstream.reportFromMain(turnId,routeChannel,'c4',{op:'complete',message:'全部完成',path_refs:[{path:'/tmp/out.md',kind:'file'}]});

  const polled=await upstream.handleRpc({
   op:'branch_poll_events',version:BRANCH_PROTOCOL_VERSION,token,
   parent_instance_id:'parent-inst',parent_task_id:'task-1',after_seq:0,limit:20,
  });
  assert.deepEqual(polled.events.map((e:any)=>e.kind),['progress','artifact','peer_request','completed']);
  assert.ok(String(polled.events[2].payload.path_refs[0].path).endsWith('/tmp/api.md'));
  assert.ok(String(polled.events[3].payload.path_refs[0].path).endsWith('/tmp/out.md'));

  // Verify auto-complete on single-turn approval without active subtasks (and no peer_domains prompt when absent)
  const second=await upstream.handleRpc({...submitReq,parent_task_id:'task-2',delivery_id:'rev:1',context_envelope:baseEnvelope});
  assert(!enqueued[1].message.includes('header.peer_domains'));
  upstream.onMainTurnApproved(enqueued[1].id,enqueued[1].route,'直接答复结果',false);
  const state2=await upstream.handleRpc({op:'branch_get_work_state',version:BRANCH_PROTOCOL_VERSION,token,parent_instance_id:'parent-inst',parent_task_id:'task-2'});
  assert.equal(state2.status,'completed');
  assert.equal(state2.summary,'直接答复结果');

  // Terminal upstream work rejects new reports while keeping idempotent replay of the completing call
  assert.throws(()=>upstream.reportFromMain(turnId,routeChannel,'c5',{op:'progress',message:'已完成后的孤儿进展'}),/upstream_work_terminal/);
  const replayComplete=upstream.reportFromMain(turnId,routeChannel,'c4',{op:'complete',message:'全部完成',path_refs:[{path:'/tmp/out.md',kind:'file'}]});
  assert.equal(replayComplete.accepted,true);

  // Pending team_messages staged via bernard_main_actions must prevent premature auto-complete
  store.db.exec(`CREATE TABLE IF NOT EXISTS execution_tasks(context_id TEXT,task_id TEXT,revision INTEGER,PRIMARY KEY(context_id,task_id,revision));`);
  const team=new TeamMessages(store.db);
  const third=await upstream.handleRpc({...submitReq,parent_task_id:'task-3',delivery_id:'rev:1'});
  const turn3=enqueued[2].id,route3=enqueued[2].route;
  const msgId=team.accept({
   producer_key:'test-staged-work-1',
   sender_kind:'main',
   execution_context_id:turn3,
   origin:{role:'front',project:'bernard',channel:route3},
   kind:'message',
   background:'已暂存工单',
   message:'请创建 Claude Code 子任务',
  });
  upstream.onMainTurnApproved(turn3,route3,'已暂存子分支工单，等待路由执行。',false);
  const state3=await upstream.handleRpc({op:'branch_get_work_state',version:BRANCH_PROTOCOL_VERSION,token,parent_instance_id:'parent-inst',parent_task_id:'task-3'});
  assert.equal(state3.status,'running');
  assert.equal(state3.summary,null);

  // Bounced team_delivery without task_id still binds review turn back to its upstream work
  const bouncePlan=team.acceptPlan(msgId,{deliveries:[{target_kind:'main',target_id:'main',background:'已暂存工单',message:'请创建 Claude Code 子任务'}],task_actions:[],routing_reason:'路由退回测试'},'router',{target_id:'main'});
  const bounceDelivery=store.db.prepare('SELECT delivery_id FROM team_deliveries WHERE plan_id=?').get(bouncePlan) as {delivery_id:number};
  assert.deepEqual(upstream.bindReviewTurn(`team-delivery:${bounceDelivery.delivery_id}`,route3,undefined),{work_id:third.work_id});

  // Unlinked execution_tasks are synced before auto-complete check (no 500ms timer race)
  const fourth=await upstream.handleRpc({...submitReq,parent_task_id:'task-4',delivery_id:'rev:1'});
  const turn4=enqueued[3].id,route4=enqueued[3].route;
  const childJob=store.dispatch([{op:'start',title:'Child impl',instruction:'Do work'}])[0];
  store.db.prepare('INSERT INTO execution_tasks(context_id,task_id,revision) VALUES(?,?,?)').run(turn4,childJob.id,childJob.revision);
  upstream.onMainTurnApproved(turn4,route4,'子任务已启动，继续等待结果。',false);
  const state4=await upstream.handleRpc({op:'branch_get_work_state',version:BRANCH_PROTOCOL_VERSION,token,parent_instance_id:'parent-inst',parent_task_id:'task-4'});
  assert.equal(state4.status,'running');
  assert.equal(upstream.activeSubtasks(fourth.work_id).length,1);

  // peer_domains are surfaced in [BERNARD_UPSTREAM_WORK] header and cross-domain prompt guidance
  const withPeers=await upstream.handleRpc({
   ...submitReq,
   parent_task_id:'task-5',
   delivery_id:'rev:1',
   context_envelope:{...envelope,peer_domains:[{id:'domain_arch',responsibility:'负责核心架构与协议评审'}]},
  });
  assert.equal(withPeers.accepted,true);
  const promptWithPeers=enqueued[4].message;
  const parsedHeader=JSON.parse(promptWithPeers.match(/\[BERNARD_UPSTREAM_WORK\]\n(\{[^\n]+\})/)![1]);
  assert.equal(parsedHeader.collaboration_role,'primary');
  assert.deepEqual(parsedHeader.peer_domains,[{id:'domain_arch',responsibility:'负责核心架构与协议评审'}]);
  assert(promptWithPeers.includes('header.peer_domains'));
  assert(promptWithPeers.includes('唯一主推进者'));
  assert(promptWithPeers.includes('bernard_upstream_report(op="peer_request", target_domain='));

  // Assisting peer collaboration work is marked as assistant and cannot publish user-facing artifacts or cascade peer_request
  const assistWork=await upstream.handleRpc({
   ...submitReq,
   parent_task_id:'task-6-assist',
   delivery_id:'rev:1',
   context_envelope:{
    ...envelope,
    provenance:{...envelope.provenance,requester:{domain:'domain_ui',task_id:'primary-task-1',revision:1}},
    peer_domains:[{id:'domain_ui',responsibility:'负责交互与前端'}],
   },
  });
  assert.equal(assistWork.accepted,true);
  const assistPrompt=enqueued[5].message;
  const assistHeader=JSON.parse(assistPrompt.match(/\[BERNARD_UPSTREAM_WORK\]\n(\{[^\n]+\})/)![1]);
  assert.equal(assistHeader.collaboration_role,'assistant');
  assert(assistPrompt.includes('【协助方】'));
  assert.throws(()=>upstream.reportFromMain(enqueued[5].id,enqueued[5].route,'a1',{
   op:'artifact',work_id:assistWork.work_id,message:'尝试直接对外发产物',
   candidate:{title:'越权产物',summary:'不应允许',format:'markdown',content:'# nope'},
  }),/upstream_assistant_artifact_denied/);
  assert.throws(()=>upstream.reportFromMain(enqueued[5].id,enqueued[5].route,'a2',{
   op:'peer_request',work_id:assistWork.work_id,message:'尝试再转派',
  }),/upstream_assistant_peer_request_denied/);
  const assistDone=upstream.reportFromMain(enqueued[5].id,enqueued[5].route,'a3',{
   op:'complete',work_id:assistWork.work_id,message:'已向主推进者提供架构建议',
  });
  assert.equal(assistDone.accepted,true);
  void readFileSync;
 }finally{
  store.close();
  rmSync(root,{recursive:true,force:true});
 }
});
