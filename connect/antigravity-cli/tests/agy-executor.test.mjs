import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,chmodSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TaskStore} from '../../../core/agent/src/store.ts';
import {installOriginTables} from '../../../core/agent/runtime/task-origins.ts';
import {createAdmissionSchema} from '../../../core/agent/runtime/admission-store.ts';
import {nativeEnvironment} from '../../../core/agent/runtime/native-environment.mjs';
import {normalizeProfileCatalog,resolveRuntimeSnapshot} from '../../../core/agent/runtime/runtime-profiles.ts';
import {createAgyExecutor,parseAgySession} from '../lib/agy-executor.mjs';

function makeInstance(){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'bernard-agy-exec-')));
  mkdirSync(join(root,'config'),{recursive:true,mode:0o700});
  mkdirSync(join(root,'Bernard'),{recursive:true,mode:0o700});
  writeFileSync(join(root,'Bernard/ENVIRONMENT.md'),'# Environment\n',{mode:0o600});
  mkdirSync(join(root,'.bernard/home/.gemini/antigravity-cli'),{recursive:true,mode:0o700});
  mkdirSync(join(root,'.bernard/home/.gemini/config'),{recursive:true,mode:0o700});
  mkdirSync(join(root,'.bernard/home/.codex'),{recursive:true,mode:0o700});
  mkdirSync(join(root,'.bernard/home/.claude'),{recursive:true,mode:0o700});
  mkdirSync(join(root,'.bernard/agent'),{recursive:true,mode:0o700});
  writeFileSync(join(root,'.bernard/home/.gemini/antigravity-cli/settings.json'),JSON.stringify({modelProvider:'gemini'}),{mode:0o600});
  writeFileSync(join(root,'.bernard/home/.gemini/executor.env'),'GEMINI_API_KEY="instance-secret-key"\nGOOGLE_GEMINI_BASE_URL="https://gateway.example.test"\n',{mode:0o600});
  writeFileSync(join(root,'config/native-executors.json'),JSON.stringify({
    'antigravity-cli':{mode:'default',allowDangerouslySkipPermissions:true,proxy:{HTTPS_PROXY:'http://127.0.0.1:7890'}},
  }),{mode:0o600});
  chmodSync(join(root,'config/native-executors.json'),0o600);
  return root;
}

test('nativeEnvironment isolates agy credentials, strips foreign vars, and preserves loopback NO_PROXY',()=>{
  const root=makeInstance();
  try{
    const env=nativeEnvironment(root,'agy',{
      PATH:process.env.PATH,
      GEMINI_API_KEY:'host-leaked-key',
      OPENAI_API_KEY:'host-openai-key',
      HTTPS_PROXY:'http://host-proxy:9999',
      BERNARD_AGY_EXECUTABLE:'/opt/homebrew/bin/agy',
    });
    assert.equal(env.HOME,join(root,'.bernard/home'));
    assert.equal(env.GEMINI_API_KEY,'instance-secret-key');
    assert.equal(env.GOOGLE_GEMINI_BASE_URL,'https://gateway.example.test');
    assert.equal(env.OPENAI_API_KEY,undefined);
    assert.equal(env.HTTPS_PROXY,'http://127.0.0.1:7890');
    assert.match(env.NO_PROXY,/127\.0\.0\.1/);
    assert.match(env.NO_PROXY,/localhost/);
    assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE,'true');
    assert.equal(env.BERNARD_AGY_EXECUTABLE,'/opt/homebrew/bin/agy');
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('runtime-profiles supports antigravity-cli and agy alias with thoughtLevel mapping',()=>{
  const catalog=normalizeProfileCatalog({
    version:1,
    defaults:{'branch:antigravity-cli':'agy_fast'},
    profiles:{
      agy_fast:{executor:'agy',connection_ref:'native:antigravity-cli',model:'gemini-4-neon',reasoning:{level:'high'}},
    },
  });
  assert.equal(catalog.profiles.agy_fast.executor,'antigravity-cli');
  const snap=resolveRuntimeSnapshot(catalog,{profile:'agy_fast'},'agy');
  assert.equal(snap.executor,'antigravity-cli');
  assert.equal(snap.resolved_model,'gemini-4-neon');
  assert.deepEqual(snap.resolved_native_reasoning,{thoughtLevel:'high'});

  const oneOff=resolveRuntimeSnapshot(catalog,{model:'gemini-3.8-flash',reasoning_level:'max'},'antigravity-cli');
  assert.deepEqual(oneOff.resolved_native_reasoning,{thoughtLevel:'max'});
});

test('createAgyExecutor runs full business lifecycle, transcript provenance, and isolated review',async()=>{
  const root=makeInstance();
  const state=join(root,'.bernard/agent');
  const store=new TaskStore(join(state,'tasks.sqlite'),root,join(root,'branch'));
  installOriginTables(store);createAdmissionSchema(store.db);
  const sessionId='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const reviewSessionId='ffffffff-1111-4222-8333-444444444444';
  const calls=[];
  let clientIndex=0;

  const clientFactory=({onEvent})=>{
    const idx=++clientIndex;
    const isReview=idx===2;
    const sid=isReview?reviewSessionId:sessionId;
    const client={
      stopVerified:false,
      async start(){calls.push({idx,op:'startClient'});},
      async request(op,params={}){
        calls.push({idx,op,params});
        if(op==='start'){
          onEvent({event:{type:'system',subtype:'init',session_id:sid,mode:params.nativeOptions?.mode||'default'}});
          return {started:true,sessionId:sid,mode:'default'};
        }
        if(op==='send'){
          if(!isReview){
            // Simulate native transcript drop on disk so refresh() proves input.
            const logsDir=join(root,'.bernard/home/.gemini/antigravity-cli/brain',sid,'.system_generated','logs');
            mkdirSync(logsDir,{recursive:true});
            writeFileSync(join(logsDir,'transcript.jsonl'),JSON.stringify({
              step_index:0,source:'USER_EXPLICIT',type:'USER_INPUT',status:'DONE',
              content:`<USER_REQUEST>\n[bernard-input:${params.uuid}]\n${params.text}\n</USER_REQUEST>`,
            })+'\n');
          }
          queueMicrotask(()=>onEvent({
            event:{type:'result',subtype:'success',is_error:false,result:isReview?'REVIEW_DONE':'AGY_BUSINESS_OK',stop_reason:'end_turn',session_id:sid,user_message_uuids:[params.uuid]},
          }));
          return {queued:true,uuid:params.uuid,sessionId:sid};
        }
        if(op==='lookup')return {found:[],latestUser:undefined,latestInput:undefined,recorded:[]};
        if(op==='setBusinessActive')return {businessActive:params.active};
        if(op==='setMode')return {mode:params.mode};
        if(op==='interrupt')return {interrupted:true};
        return {};
      },
      async close(){client.stopVerified=true;calls.push({idx,op:'closeClient'});},
    };
    return client;
  };

  try{
    const workdir=join(root,'branch/work1');
    mkdirSync(workdir,{recursive:true});
    const [job]=store.dispatch([{op:'start',title:'Verify agy executor',cwd:workdir,instruction:'Run check'}],'route-1');
    store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job.id,JSON.stringify({role:'front',channel:'web',project:''}));
    const executor=createAgyExecutor({
      store,
      config:{cwd:root,stateRoot:join(state,'pi')},
      state,
      reportHost:{async report(){return {ok:true};}},
      clientFactory,
      environment:{PATH:process.env.PATH,BERNARD_RUN_ROOT:root},
      memoryRoot:join(root,'Bernard'),
      bridgeFactory:async({execute})=>({
        config:{'mcp_servers.bernard_branch':{command:process.execPath,args:['stub.mjs'],env:{}}},
        execute,
        async close(){},
      }),
    });

    const worker=await executor.factory(job);
    const out=await worker.run([{revision:1,action:'start',text:'Run check'}],1);
    assert.equal(out,'AGY_BUSINESS_OK');
    assert.equal(parseAgySession(worker.sessionFile),sessionId);
    assert.equal(readFileSync(join(state,'agy-runs',job.id,'v1/final.txt'),'utf8'),'AGY_BUSINESS_OK');
    assert.equal(executor.messageContext(store.get(job.id)).origin.channel,'web');

    // Run isolated post-handoff review.
    const ac=new AbortController();
    await worker.review(ac.signal);
    assert.equal(executor.nativeStatus(job).review.state,'completed');
    assert.equal(executor.nativeStatus(job).review.session_id,reviewSessionId);
    assert.ok(calls.some(c=>c.idx===1&&c.op==='setBusinessActive'&&c.params.active===false));
    assert.ok(calls.some(c=>c.idx===2&&c.op==='start'&&c.params.mode==='review'&&c.params.fork===sessionId));

    await worker.dispose();
    assert.equal(await worker.verifyStopped(),true);
    await executor.close();
  }finally{
    store.db.close();
    rmSync(root,{recursive:true,force:true});
  }
});
