import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,existsSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {TaskStore} from '../../../core/agent/src/store.ts';
import {installOriginTables} from '../../../core/agent/runtime/task-origins.ts';
import {createAdmissionSchema} from '../../../core/agent/runtime/admission-store.ts';
import {createAgyExecutor,parseAgySession} from '../lib/agy-executor.mjs';
import {lookupReceipts} from '../lib/transcript.mjs';

const enabled=process.env.BERNARD_TEST_AGY_PROTOCOL==='1';
const agyCheck=enabled?spawnSync('which',['agy'],{encoding:'utf8'}):{status:1};
const agyPath=agyCheck.status===0?agyCheck.stdout.trim():'';

test('live agy acp end-to-end with mock Gemini SSE gateway, real MCP tool bridge, hooks, transcript, and isolated review',{skip:!enabled||!agyPath},async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'bernard-agy-live-')));
  const state=join(root,'.bernard/agent');
  const store=new TaskStore(join(state,'tasks.sqlite'),root,join(root,'branch'));
  installOriginTables(store);createAdmissionSchema(store.db);
  const requests=[];
  const server=http.createServer((req,res)=>{
    let body='';
    req.on('data',chunk=>{body+=chunk;});
    req.on('end',()=>{
      const isReview=body.includes('隔离只读复盘');
      requests.push({
        url:req.url,
        hasSystemAppend:body.includes('Bernard')||body.includes('隔离只读复盘'),
        hasBernardBranchMcp:body.includes('bernard_branch'),
        hasInheritedBusinessHistory:body.includes('Say hello')&&body.includes('LIVE_AGY_E2E_SUCCESS'),
        isReview,
      });
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      const text=isReview?'LIVE_REVIEW_COMPLETE':'LIVE_AGY_E2E_SUCCESS';
      const chunk={
        candidates:[{content:{role:'model',parts:[{text}]},finishReason:'STOP'}],
        usageMetadata:{promptTokenCount:12,candidatesTokenCount:6,totalTokenCount:18},
      };
      res.end(`data: ${JSON.stringify(chunk)}\n\n`);
    });
  });

  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port=server.address().port;

  try{
    mkdirSync(join(root,'config'),{recursive:true,mode:0o700});
    mkdirSync(join(root,'Bernard'),{recursive:true,mode:0o700});
    writeFileSync(join(root,'Bernard/ENVIRONMENT.md'),'# Environment\n',{mode:0o600});
    mkdirSync(join(root,'.bernard/home/.gemini/antigravity-cli'),{recursive:true,mode:0o700});
    mkdirSync(join(root,'.bernard/home/.gemini/config'),{recursive:true,mode:0o700});
    mkdirSync(join(root,'.bernard/home/.codex'),{recursive:true,mode:0o700});
    mkdirSync(join(root,'.bernard/home/.claude'),{recursive:true,mode:0o700});
    mkdirSync(join(root,'.bernard/agent'),{recursive:true,mode:0o700});
    writeFileSync(join(root,'.bernard/home/.gemini/antigravity-cli/settings.json'),JSON.stringify({modelProvider:'gemini'}),{mode:0o600});
    writeFileSync(join(root,'.bernard/home/.gemini/executor.env'),`BERNARD_AGY_EXECUTABLE="${agyPath}"\nGEMINI_API_KEY="synthetic-live-key"\nGOOGLE_GEMINI_BASE_URL="http://127.0.0.1:${port}"\n`,{mode:0o600});
    writeFileSync(join(root,'config/native-executors.json'),JSON.stringify({'antigravity-cli':{mode:'default'}}),{mode:0o600});

    const workdir=join(root,'branch/live-1');
    mkdirSync(workdir,{recursive:true});
    const [job]=store.dispatch([{op:'start',title:'Live ACP smoke',cwd:workdir,instruction:'Say hello'}],'route-live-1');
    store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job.id,JSON.stringify({role:'front',channel:'web',project:''}));

    const executor=createAgyExecutor({
      store,
      config:{cwd:root,stateRoot:join(state,'pi')},
      state,
      reportHost:{async report(){return {ok:true};}},
      environment:{PATH:process.env.PATH,BERNARD_RUN_ROOT:root},
      memoryRoot:join(root,'Bernard'),
    });

    await executor.prepare();
    const worker=await executor.factory(job);
    const output=await worker.run([{revision:1,action:'start',text:'Say hello'}],1);
    assert.equal(output,'LIVE_AGY_E2E_SUCCESS');

    const sessionId=parseAgySession(worker.sessionFile);
    assert.ok(existsSync(join(root,'.bernard/home/.gemini/config/hooks.json')));
    const hooksJson=JSON.parse(readFileSync(join(root,'.bernard/home/.gemini/config/hooks.json'),'utf8'));
    assert.ok(hooksJson['bernard-agy-guard']);

    // Verify real transcript was written by agy acp and matched by lookupReceipts.
    const receiptCheck=lookupReceipts({home:join(root,'.bernard/home'),sessionId,targets:[{id:1,text:'Say hello'}]});
    assert.equal(receiptCheck.found.length,1);

    // Verify business requests saw both appended Bernard instructions and bernard_branch MCP tools.
    const businessReq=requests.find(r=>!r.isReview&&r.hasBernardBranchMcp);
    assert.ok(businessReq,'expected live agy acp request to expose bernard_branch MCP server');
    assert.equal(businessReq.hasSystemAppend,true);

    // Run isolated post-handoff review via native ACP session/fork against live agy acp.
    await worker.review(new AbortController().signal);
    const reviewStatus=executor.nativeStatus(job).review;
    assert.equal(reviewStatus.state,'completed');
    assert.ok(reviewStatus.session_id&&reviewStatus.session_id!==sessionId,'expected forked review session id distinct from business session');
    const reviewReq=requests.find(r=>r.isReview);
    assert.ok(reviewReq,'expected isolated review session to hit model');
    assert.equal(reviewReq.hasInheritedBusinessHistory,true,'expected forked review request to inherit full business conversation history');

    await worker.dispose();
    assert.equal(await worker.verifyStopped(),true);
    await executor.close();
  }finally{
    server.close();
    store.db.close();
    rmSync(root,{recursive:true,force:true});
  }
});
