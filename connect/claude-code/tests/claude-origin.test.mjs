import {mockMainPublication} from '../../../core/agent/tests/mock-main-publication.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createClaudeCodeExecutor} from '../lib/claude-executor.mjs';
import {TaskStore} from '../../../core/agent/src/store.ts';
import {Controller} from '../../../core/agent/src/controller.ts';
import {BranchReportHost} from '../../../core/agent/runtime/branch-reports.ts';
import {ExecutorRegistry,lazyExecutor} from '../../../core/agent/runtime/executors.ts';
import {TeamMessages} from '../../../core/agent/runtime/team-messages.ts';
import {MainIngress} from '../../../core/agent/runtime/main-ingress.ts';
import {createAdmissionSchema} from '../../../core/agent/runtime/admission-store.ts';

const original={role:'front',channel:'bridge:web:synthetic',project:'synthetic'};
const nextSource={role:'front',channel:'feishu:synthetic-owner',project:'synthetic'};
const unknown={role:'front',channel:'',project:''};
const wait=async(check)=>{const end=Date.now()+3000;while(!check()){if(Date.now()>end)throw Error('synthetic lifecycle deadline');await new Promise(resolve=>setTimeout(resolve,5));}};

/** Exercise the real lifecycle and outbox; only the native client, tool bridge,
 * and main inference are synthetic. No provider or channel is contacted. */
function fixture(options={}){
  const root=mkdtempSync('/private/tmp/bernard-claude-origin-'),state=join(root,'.bernard/agent');
  mkdirSync(join(root,'.bernard/home/.claude'),{recursive:true});mkdirSync(join(root,'config'));
  const store=new TaskStore(join(state,'tasks.sqlite'),root,join(root,'branch'));
  createAdmissionSchema(store.db);
  const config={cwd:root,stateRoot:state},team=new TeamMessages(store.db),reports=new BranchReportHost(store,config),sessions=new Map();
  const deliveries=[],notices=[],counts={workerRuns:0,businessStarts:0,businessSends:0,mainRuns:0,clientCreations:0,lazyLoads:0};
  let adapter,controller,main,businessClient,release,noticesEnabled=!options.restartBeforeNotice;
  const createAdapter=()=>createClaudeCodeExecutor({store,config,state,reportHost:reports,environment:{PATH:process.env.PATH},
    toolsFactory:()=>({instructions:'Synthetic tools',reviewPrompt:'Synthetic private review',definitions:()=>[],recordSource:async()=>{},close:async()=>{}}),
    bridgeFactory:async()=>({config:{'mcp_servers.bernard_branch':{command:'synthetic',args:[],env:{}}},close:async()=>{}}),
    clientFactory:({onEvent=()=>{}})=>{
      counts.clientCreations++;let params;
      return {async start(){if(options.failure==='client-start')throw Error('Synthetic native initialization failure');},async close(){},async request(op,input={}){
        if(op==='start'){
          params=input;
          if(input.mode==='branch'){counts.businessStarts++;businessClient={onEvent,sessionId:input.sessionId||input.resume};if(options.failure==='start-request')throw Error('Synthetic native authentication failure');}
          if(!input.resume)sessions.set(input.sessionId,[]);
          return {started:true};
        }
        if(op==='send'){
          const records=sessions.get(input.sessionId);records.push({uuid:input.uuid,text:input.text});
          // replay-user-messages echoes each written input before its result.
          onEvent({event:{type:'user',uuid:input.uuid,session_id:input.sessionId,parent_tool_use_id:null,isReplay:true,message:{role:'user',content:input.text}}});
          if(params.mode==='branch')counts.businessSends++;
          const finish=()=>{
            if(params.mode==='branch'&&options.untrackedUser)records.push({uuid:randomUUID(),text:'Synthetic untracked native input'});
            onEvent({event:{type:'result',subtype:'success',is_error:false,session_id:input.sessionId,user_message_uuids:records.map(record=>record.uuid),queued_turn_count:0,result:params.mode==='review'?'SYNTHETIC_PRIVATE_REVIEW':'SYNTHETIC_BUSINESS_RESULT'}});
          };
          if(params.mode==='branch'&&options.holdBusiness)release=finish;else queueMicrotask(finish);
          return {queued:true};
        }
        if(op==='lookup'){
          const records=sessions.get(input.sessionId)||[];
          const own=new Set(input.inputs||[]);
          return {found:input.targets.flatMap(target=>records.filter(record=>record.uuid===target.uuid&&record.text.includes(target.text)).map(record=>({id:target.id,entry_id:record.uuid}))),
            latestUser:records.at(-1)?.uuid,latestInput:records.filter(record=>own.has(record.uuid)).at(-1)?.uuid};
        }
        if(op==='fork'){const sessionId=randomUUID();sessions.set(sessionId,[...(sessions.get(input.sessionId)||[])]);return {sessionId};}
        if(op==='interrupt')return {};
      }};
    }});
  adapter=createAdapter();
  const registryFor=executor=>new ExecutorRegistry(store,{default_executor:'claude-code',allowed_branch_executors:['claude-code']}).register('claude-code',executor);
  let registry=registryFor(adapter);
  reports.setContextResolver(job=>registry.messageContext(job));
  const notify=()=>controller.deliver(job=>notices.push(reports.notice(job,{kind:job.status==='failed'?'failed':'complete',message:job.error||job.result})));
  controller=new Controller(store,async job=>{
    const worker=await registry.factory(job);
    return {...worker,run(...args){counts.workerRuns++;return worker.run(...args);}};
  },1,()=>{if(noticesEnabled)notify();});
  const job=store.dispatch([{op:'start',title:'Synthetic Claude lifecycle',instruction:'Complete one synthetic operation'}])[0];
  store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job.id,JSON.stringify(original));
  let binding;
  const runner={async state(){return {};},async control(){return {};},async close(){},async run(_command,event){
    counts.mainRuns++;
    const text='Synthetic reviewed task outcome';event({type:'agent_end',messages:[{role:'assistant',content:[{type:'text',text}],stopReason:'stop'}]});return mockMainPublication(main,binding,text);
  }};
  main=new MainIngress({db:store.db,root,token:'synthetic-origin-test-token-123456',project:original.project,
    routes:[{channel:'bridge:web-admin:synthetic',origin:original.channel},{channel:nextSource.channel,origin:nextSource.channel}],
    runner,prepare(_r,_p,turn){binding=turn.execution;main.executionContexts.assembled(binding.id,'fixture-main',binding.id,true);},deliver:async(route,message,attachments)=>deliveries.push({route,message,attachments})});
  return {store,team,job,reports,counts,notices,deliveries,controller,main,
    context:()=>registry.messageContext(store.get(job.id)),
    start:()=>controller.kick(),idle:()=>controller.idle(),release:()=>release?.(),
    async restart(){await registry.close();adapter=createAdapter();registry=registryFor(adapter);await registry.recover();},
    async restartLazy(){await registry.close();registry=registryFor(lazyExecutor(async()=>{counts.lazyLoads++;adapter=createAdapter();return adapter;}));await registry.recover();},
    prepareMessageContexts:()=>registry.prepareMessageContexts([store.get(job.id)]),
    notify(){noticesEnabled=true;notify();},
    async followup(origin=nextSource){
      await wait(()=>!!businessClient&&counts.businessSends===1);
      const messageId=team.accept({producer_key:randomUUID(),sender_kind:'main',origin,kind:'message',background:'Synthetic authorized follow-up',message:'Synthetic newer fact'});
      team.acceptPlan(messageId,{deliveries:[{target_kind:'task',target_id:job.id,target_revision:job.revision,executor:'claude-code',background:'Synthetic authorized follow-up',message:'Synthetic newer fact'}],task_actions:[]},'router',{});
      const delivery=store.db.prepare('SELECT * FROM team_deliveries WHERE message_id=?').get(messageId);
      assert.equal(await adapter.acceptDelivery(delivery,()=>{},()=>true),'inflight');return messageId;
    },
    async review(messageId){
      const source=team.get(messageId);
      team.acceptPlan(messageId,{deliveries:[{target_kind:'main',target_id:'main',background:'Synthetic task outcome',message:source.message}],task_actions:[]},'router',{});
      const delivery=store.db.prepare('SELECT * FROM team_deliveries WHERE message_id=?').get(messageId),id=main.enqueueTeam(delivery,source).event_id;
      await wait(()=>['delivered','failed','suppressed'].includes(store.db.prepare('SELECT status FROM main_turns WHERE id=?').get(id)?.status));
      return store.db.prepare('SELECT route,status,error,result,payload FROM main_turns WHERE id=?').get(id);
    },
    async close(){await main.close();await registry.close();await controller.close();}};
}

for(const failure of [undefined,'start-request','client-start'])for(const restartBeforeNotice of [false,true]){
  test(`Claude ${failure||'completion'} keeps its terminal route after ${restartBeforeNotice?'adapter restart':'worker disposal'} and sends one reviewed outbox`,async()=>{
    const f=fixture({failure,restartBeforeNotice});
    try{
      f.start();await f.idle();
      assert.equal(f.store.get(f.job.id).status,failure?'failed':'completed');
      assert.deepEqual(f.context()?.origin||original,original);
      if(restartBeforeNotice){assert.equal(f.notices.length,0);await f.restart();assert.deepEqual(f.context()?.origin||original,original);f.notify();}
      assert.equal(f.notices.length,1);
      const messageId=f.notices[0];assert.deepEqual(JSON.parse(f.team.get(messageId).origin),original);
      const outcome=await f.review(messageId);
      assert.equal(outcome.route,'bridge:web-admin:synthetic');assert.equal(outcome.status,'delivered');assert.equal(outcome.error,null);
      assert.equal(JSON.parse(outcome.payload).decision.send,true);
      assert.deepEqual(f.deliveries,[{route:'bridge:web-admin:synthetic',message:'Synthetic reviewed task outcome',attachments:[]}]);
      f.controller.deliver(()=>assert.fail('terminal event was notified twice'));
      assert.equal(f.reports.notice(f.store.get(f.job.id),{kind:failure?'failed':'complete',message:f.store.get(f.job.id).error||f.store.get(f.job.id).result}),messageId);
      assert.equal(f.counts.workerRuns,1);assert.equal(f.counts.businessSends,failure?0:1);assert.equal(f.counts.mainRuns,1);
    }finally{await f.close();}
  });
}

test('Claude cleanup and adapter restart preserve the newer ACK-verified internal source instead of the original task route',async()=>{
  const f=fixture({holdBusiness:true,restartBeforeNotice:true});
  try{
    f.start();const followup=await f.followup();f.release();await f.idle();
    assert.equal(f.store.get(f.job.id).status,'completed');assert.deepEqual(f.context().origin,nextSource);assert.deepEqual(f.context().related,[followup]);
    await f.restart();assert.deepEqual(f.context().origin,nextSource);assert.deepEqual(f.context().related,[followup]);f.notify();
    assert.deepEqual(JSON.parse(f.team.get(f.notices[0]).origin),nextSource);
    const outcome=await f.review(f.notices[0]);assert.equal(outcome.status,'delivered');assert.equal(outcome.route,nextSource.channel);
    assert.equal(f.deliveries.length,1);assert.equal(f.deliveries[0].route,nextSource.channel);assert.equal(f.counts.workerRuns,1);assert.equal(f.counts.businessSends,2);
  }finally{await f.close();}
});

test('Claude untracked native input stays isolated through disposal, restart and main review',async()=>{
  const f=fixture({untrackedUser:true,holdBusiness:true,restartBeforeNotice:true});
  try{
    // An unknown source degrades routing of the result; the work itself completes.
    f.start();await f.followup();f.release();await f.idle();assert.equal(f.store.get(f.job.id).status,'completed');
    assert.deepEqual(f.context().origin,unknown);await f.restart();assert.deepEqual(f.context().origin,unknown);f.notify();
    assert.deepEqual(JSON.parse(f.team.get(f.notices[0]).origin),unknown);
    const outcome=await f.review(f.notices[0]);assert.equal(outcome.route,'internal:main');assert.equal(outcome.status,'failed');assert.equal(outcome.error,'main_external_route_unbound');
    assert.equal(f.deliveries.length,0);assert.equal(f.counts.workerRuns,1);assert.equal(f.counts.businessSends,2);
  }finally{await f.close();}
});

for(const untrackedUser of [false,true])test(`Claude lazy registry recovery preserves ${untrackedUser?'unknown isolation':'the newer verified source'} without starting a native client`,async()=>{
  const f=fixture({holdBusiness:true,restartBeforeNotice:true,untrackedUser});
  try{
    f.start();await f.followup();f.release();await f.idle();
    assert.equal(f.store.get(f.job.id).status,'completed');
    const clientCreations=f.counts.clientCreations;
    await f.restartLazy();assert.deepEqual(f.context().origin,unknown);assert.equal(f.counts.lazyLoads,0);
    await f.prepareMessageContexts();await f.prepareMessageContexts();
    assert.equal(f.counts.lazyLoads,1);assert.equal(f.counts.clientCreations,clientCreations);
    assert.deepEqual(f.context().origin,untrackedUser?unknown:nextSource);f.notify();
    assert.deepEqual(JSON.parse(f.team.get(f.notices[0]).origin),untrackedUser?unknown:nextSource);
    const outcome=await f.review(f.notices[0]);
    if(untrackedUser){assert.equal(outcome.route,'internal:main');assert.equal(outcome.error,'main_external_route_unbound');assert.equal(f.deliveries.length,0);}
    else{assert.equal(outcome.route,nextSource.channel);assert.equal(outcome.status,'delivered');assert.equal(f.deliveries.length,1);assert.equal(f.deliveries[0].route,nextSource.channel);}
    assert.equal(f.counts.workerRuns,1);assert.equal(f.counts.businessSends,2);assert.equal(f.counts.clientCreations,clientCreations);
  }finally{await f.close();}
});
