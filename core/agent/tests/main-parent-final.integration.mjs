// Run with: node core/agent/tests/run-main-steer-isolated.mjs core/agent/tests/main-parent-final.integration.mjs
// The launcher cleans the environment; refuse direct invocation against an existing instance.
import './main-steer-preflight.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn, execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {createServer} from 'node:http';
import {createConnection} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {TaskStore} from '../src/store.ts';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {openAcpTransport} from '../../../connect/webchat/lib/acp-client.mjs';
import {createBrokerClient} from '../../../connect/webchat/lib/broker-client.mjs';
import {createCatalog} from '../../../connect/webchat/lib/catalog.mjs';
import {createConfigLoader, createAttachmentSubject} from '../../../connect/webchat/lib/config.mjs';
import {createWebchatServer} from '../../../connect/webchat/lib/server.mjs';

const repo=fileURLToPath(new URL('../../../',import.meta.url));
const describe='bernard_config', artifacts='bernard_artifacts', actions='bernard_main_actions';
const publicRead='普通回合：已核对。\n\n第二段  保留间距。\n';
const publicResult='  正式结果：核对完成。\n\n- 第一项\n- 第二项  保留间距。\n';
const candidate='合成 Markdown 产物。\n\n固定版本 1。';
const tools=b=>(b.tools??[]).map(t=>t.function.name);
async function until(what,read){
  const deadline=Date.now()+25000;
  for(;;){const result=await read();if(result)return result;if(Date.now()>deadline)throw Error('Timed out: '+what);await delay(15);}
}
const listen=server=>new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
function rpc(path,data){return new Promise((resolve,reject)=>{
  const socket=createConnection(path);let raw='';socket.setEncoding('utf8');socket.setTimeout(5000,()=>socket.destroy(Error('RPC timeout')));
  socket.on('error',reject);socket.once('connect',()=>socket.write(JSON.stringify(data)+'\n'));
  socket.on('data',chunk=>{raw+=chunk;if(raw.includes('\n')){socket.destroy();resolve(JSON.parse(raw.split('\n')[0]));}});
  socket.on('end',()=>reject(Error('RPC ended without response')));
});}
function prepare(root,url,token){
  const values={BERNARD_MODEL:'synthetic-other',BERNARD_MAIN_MODEL:'synthetic-main',BERNARD_BASE_URL:url,BERNARD_API:'openai-completions',
    BERNARD_API_KEY:'fake-only',BERNARD_THINKING:'off',BERNARD_WEB_TOKEN:'fake-only',BERNARD_FEISHU_ENABLED:'true',
    BERNARD_FEISHU_APP_ID:'fake-only',BERNARD_FEISHU_APP_SECRET:'fake-only',BERNARD_FEISHU_OWNER_OPEN_ID:'fake-owner',BERNARD_FEISHU_CHAT_ID:'fake-chat'};
  const python=`import importlib.util,json,sys\nfrom pathlib import Path\ns=importlib.util.spec_from_file_location('launcher',sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m)\ne,_=m.prepare(Path(sys.argv[2]),json.loads(sys.argv[3])); print(json.dumps(e))`;
  const clean={...process.env};delete clean.BERNARD_MEM_MEMORY_ROOT;
  const env=JSON.parse(execFileSync('python3',['-I','-B','-c',python,join(repo,'core/launcher/main.py'),root,JSON.stringify(values)],{env:clean,encoding:'utf8'}));
  for(const key of ['HOME','PI_CODING_AGENT_DIR','BERNARD_RUN_ROOT','BERNARD_AGENT_STATE','BERNARD_MEM_MEMORY_ROOT'])assert(env[key]===root||env[key]?.startsWith(root+'/'),key);
  writeFileSync(join(root,'config/.env'),`BERNARD_WEBCHAT_TOKEN=${token}\n`,{mode:0o600});
  for(const file of ['ENVIRONMENT.md','SOUL.md','USER.md'])writeFileSync(join(root,'Bernard',file),'Synthetic isolated Webchat test.\n');
  return {...env,BERNARD_ROLE:'worker',BERNARD_MAIN_HISTORY_TOKEN:''};
}

// Only the model endpoint is scripted. Drive the next call from Pi's actual tool receipt,
// not predetermined UUIDs. An extra writer request always returns a distinct canary.
function fakeModel(){
  let run;
  const server=createServer(async(req,res)=>{
    let raw='';for await(const part of req)raw+=part;
    const body=JSON.parse(raw),r=run,index=r.requests.push(body);
    res.writeHead(200,{'content-type':'text/event-stream'});
    const delta=(value,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'fake-'+index,object:'chat.completion.chunk',created:1,model:'synthetic-main',choices:[{index:0,delta:value,finish_reason}]})+'\n\n');
    const call=(name,args)=>{
      assert(tools(body).includes(name),'Pi must offer '+name);
      delta({role:'assistant',content:'Checking step '+r.label+'_'+index});
      delta({tool_calls:[{index:0,id:'call-'+randomUUID(),type:'function',function:{name,arguments:JSON.stringify(args)}}]});delta({},'tool_calls');
    };
    const result=()=>{const m=body.messages.at(-1);assert.equal(m.role,'tool');return JSON.parse(m.content);};
    try{
      if(r.label==='user'&&index===1)call(describe,{op:'describe'});
      else if(r.work&&index===1)call(artifacts,{request:{op:'save',work_ref:r.work,title:'Synthetic '+r.label,summary:'Synthetic report',content:candidate}});
      else if(r.work&&index===2){
        const saved=result();assert(saved.id,'save did not return id: '+JSON.stringify(saved));assert.equal(saved.revision,1);assert.equal(saved.published,false);
        r.item={artifact_id:saved.id,revision:saved.revision};call(artifacts,{request:{op:'read',...r.item}});
      }else if(r.work&&index===3){
        const read=result();assert.equal(read.id,r.item.artifact_id);assert.equal(read.revision,r.item.revision);assert.equal(read.content,candidate);
        call(actions,{artifact_publications:[r.item],result_for:r.work});
      }else{
        const final=index===(r.work?4:r.label==='user'?2:1);
        if(final&&r.work){const receipt=result();assert.equal(receipt.staged,true,JSON.stringify(receipt));assert.deepEqual(receipt.artifact_publications,[r.item]);assert.equal(receipt.result_for,r.work);}
        if(final&&r.label==='user')assert.equal(result().mutation_available,false);
        const text=final?r.text:'PRIVATE_unexpected_second_writer';
        delta({role:'assistant',content:text.slice(0,6)});delta({content:text.slice(6)});
        if(final&&r.work){r.atFinal=true;await r.release.promise;}
        delta({},'stop');
      }
    }catch(e){r.error=e;delta({role:'assistant',content:'PRIVATE_fixture_protocol_error'});delta({},'stop');}
    res.end('data: [DONE]\n\n');
  });
  return {server,start(label,text,work){return run={label,text,work,requests:[],release:Promise.withResolvers()};},release(){run?.release.resolve();}};
}

function subscriber(root,options){
  const frames=[];let closed=false;
  const close=openAcpTransport({...options,onClose(){closed=true;},onReady(send){send({id:1,jsonrpc:'2.0',method:'initialize',params:{protocolVersion:1,clientCapabilities:{}}});},
    onFrame(f,send){frames.push(f);if(f.id===1)send({id:2,jsonrpc:'2.0',method:'session/new',params:{cwd:root,mcpServers:[],_meta:{'bernard/background':true}}});}});
  return {close,frames,async ready(){await until('ACP subscribed',()=>{assert(!closed);return frames.some(f=>f.id===2&&f.result?.sessionId);});
    assert.equal(frames.find(f=>f.id===1).result.agentCapabilities._meta['bernard/review'],true);},
    bodies(){assert(!closed,'ACP subscriber disconnected');return frames.filter(f=>f.method==='session/update').map(f=>f.params.update.content.text);}};
}

test('real Pi commentary is independent of atomic parent final and artifact publication',async t=>{
  const root=mkdtempSync(join(tmpdir(),'own-')),model=fakeModel(),token=randomUUID();
  let broker,db,app,sub,log='';
  try{
    await listen(model.server);const env=prepare(root,'http://127.0.0.1:'+model.server.address().port+'/v1',token);
    const socket=join(root,'.bernard/agent/broker.sock'),ledger=join(root,'.bernard/agent/tasks.sqlite');
    // Finish synthetic jobs through the production lifecycle before the broker takes its scheduler lock.
    // Notifications themselves are replayed below with the isolated ingress token.
    const jobs={},store=new TaskStore(ledger,root,join(root,'branch'));
    try{for(const label of ['success','reject','empty','unbound','unboundText']){
      const [job]=store.dispatch([{op:'start',title:'Synthetic '+label,instruction:'Synthetic acceptance fixture'}]);
      assert(store.claim(job.id,1));store.applied(job.id,1);assert(store.finish(job.id,1,'PRIVATE_branch_result',null));store.notified(job.id,1);
      jobs[label]=store.get(job.id);assert.equal(jobs[label].status,'completed');
    }}finally{store.close();}
    broker=spawn(process.execPath,['--experimental-strip-types',join(repo,'core/agent/runtime/broker.ts')],{cwd:root,env,stdio:['ignore','pipe','pipe']});
    for(const pipe of [broker.stdout,broker.stderr])pipe.on('data',b=>{log=(log+b).slice(-4000);});
    await until('broker ready',async()=>{assert.equal(broker.exitCode,null,log);try{return (await rpc(socket,{op:'health'})).ok;}catch{return false;}});
    db=new DatabaseSync(join(root,'.bernard/agent/tasks.sqlite'));const config=createConfigLoader(root),authority=createAttachmentSubject(root),subject=authority();assert(subject);
    const validate=()=>assert.equal(authority(),subject),sender=createBrokerClient({loadConfig:config.load,acpSubject:subject,validateAcpSubject:validate});
    app=createWebchatServer({catalog:createCatalog(root,{attachmentSubject:subject}),sender,token,attachmentSubject:subject,instanceId:config.instanceId});
    await listen(app.server);const origin='http://127.0.0.1:'+app.server.address().port;
    let cookie='';const post=(path,body)=>fetch(origin+path,{method:'POST',headers:{origin,cookie,'content-type':'application/json'},body:JSON.stringify(body)});
    const auth=await post('/api/login',{token});assert.equal(auth.status,200);cookie=auth.headers.get('set-cookie').split(';')[0];
    const catalog=async()=>{const r=await fetch(origin+'/api/messages',{headers:{cookie}});assert.equal(r.status,200);return (await r.json()).messages;};
    const texts=async()=>(await catalog()).filter(m=>m.role==='assistant').map(m=>m.text);
    await until('Webchat ACP ready',()=>sender.status().connected);
    sub=subscriber(root,{loadConfig:config.load,subject,validateSubject:validate});await sub.ready();
    const parent=randomUUID();
    const rowFor=id=>db.prepare('SELECT id,status,approved,error,payload FROM main_turns WHERE id=?').get(id);
    const finished=row=>row&&['delivered','completed','suppressed','failed','superseded','cancelled'].includes(row.status)&&row;
    const artifact=item=>fetch(origin+'/api/artifacts/'+item.artifact_id+'?revision='+item.revision,{headers:{cookie}});
    const checkCalls=(run,n)=>{assert.ifError(run.error);assert.equal(run.requests.length,n,'unexpected model completion/writer');};
    await t.test('ordinary user receives the exact parent final after a real tool call',async()=>{
      const run=model.start('user',publicRead),r=await post('/api/messages',{id:parent,text:'Synthetic user input'});
      assert.equal(r.status,200);assert.equal((await r.json()).message.id,parent);
      const row=await until('user settlement',()=>finished(rowFor(parent)));assert.equal(row.status,'delivered',row.error);assert(row.approved>0);
      assert.deepEqual(await texts(),['Checking step user_1',publicRead]);checkCalls(run,2);
    });
    // The fixture provides only upstream provenance for the replay. The host creates every
    // review context, resolves its audience, binds its task version and validates result_for.
    const parentContext=db.prepare("SELECT origin FROM execution_contexts WHERE id=? AND mode='user'").get(parent);
    assert(parentContext);for(const [label,job] of Object.entries(jobs)){
      db.prepare('INSERT INTO task_origins(task_id,origin) VALUES(?,?)').run(job.id,parentContext.origin);
      if(!label.startsWith('unbound'))db.prepare('INSERT INTO execution_tasks(context_id,task_id,revision) VALUES(?,?,?)').run(parent,job.id,job.revision);
    }
    const review=async(label)=>{
      const {id,revision}=jobs[label],event={notification_id:randomUUID(),project:'bernard',session_key:'webchat:bernard',task_id:id,task_revision:revision,kind:'completed',message:'PRIVATE_event_'+label};
      const submit=async()=>{const ack=await rpc(socket,{op:'main_event',token:env.BERNARD_MAIN_INGRESS_TOKEN,event});assert(ack.ok,JSON.stringify(ack));return ack;};
      const ack=await submit(),read=()=>db.prepare("SELECT * FROM main_turns WHERE kind='review' AND json_extract(payload,'$.notice.message')=?").get(event.message);
      return {ack,submit,read,done:()=>until(label+' review settlement',()=>finished(read()))};
    };
    await t.test('unbound completed event cannot publish a nonempty parent final',async()=>{
      const before=await texts(),run=model.start('unboundText','PRIVATE_no_audience');const r=await review('unboundText'),row=await r.done();
      assert.equal(JSON.parse(row.payload).webActivitySubject??null,null);assert.notEqual(row.status,'delivered');checkCalls(run,1);
      assert.deepEqual(await texts(),before);assert.deepEqual(sub.bodies(),[]);
    });
    const scenarios=[
      ['success',publicResult,'approved text, selected version and terminal result commit once; duplicate event is inert'],
      ['empty','','empty parent final cannot publish selected artifact or result'],
      ['unbound','PRIVATE_unbound_final','terminal result and candidate do not grant a WebChat audience'],
      ['reject','PRIVATE_rolled_back_final','late approval fault rolls back selected artifact and final text'],
    ];
    for(const [label,text,title] of scenarios)await t.test(title,async()=>{
      const before=await texts(),frames=sub.bodies(),job=jobs[label],work='task:'+job.id+'@'+job.revision;
      const run=model.start(label,text,work);
      const progress=label==='unbound'?[]:[1,2,3].map(i=>'Checking step '+label+'_'+i);
      const visible=[...before,...progress],live=[...frames,...progress];
      if(label==='reject')db.exec(`CREATE TRIGGER reject_only_fixture_review BEFORE UPDATE OF approved ON main_turns
        WHEN NEW.approved>0 AND OLD.kind='review' AND json_extract(OLD.payload,'$.notice.message')='PRIVATE_event_reject'
        AND EXISTS (SELECT 1 FROM artifact_publications WHERE context_id=NEW.id)
        BEGIN SELECT RAISE(ABORT,'synthetic review approval failure'); END`);
      try{
        const r=await review(label);
        try{
          await until('Pi read and staged the candidate',()=>{assert.ifError(run.error);return run.atFinal;});
          const staged=r.read(),payload=JSON.parse(staged.payload);
          assert.equal(staged.approved,0);assert.equal(payload.webActivitySubject??null,label==='unbound'?null:subject);assert.deepEqual(payload.actions.artifact_publications,[run.item]);assert.equal(payload.actions.result_for,work);
          assert(db.prepare('SELECT 1 FROM execution_tasks WHERE context_id=? AND task_id=? AND revision=?').get(staged.id,job.id,job.revision),'host did not bind this review to the terminal version');
          assert.equal((await artifact(run.item)).status,404);assert.deepEqual(await texts(),visible);assert.deepEqual(sub.bodies(),live);
        }finally{run.release.resolve();}
        const row=await r.done(),payload=JSON.parse(row.payload);
        checkCalls(run,4);
        if(label!=='success'){
          assert.notEqual(row.status,'delivered');assert(!payload.notification_result);assert.equal((await artifact(run.item)).status,404);
          assert.equal(row.status,'failed');assert.equal(row.approved,0);
          if(label==='reject')assert.equal(row.error,'main_turn_failed','unexpected SQLite errors are normalized');
          assert.deepEqual(await texts(),visible);assert.deepEqual(sub.bodies(),live);return;
        }
        assert.equal(row.status,'delivered',row.error);assert(row.approved>0);assert.equal(payload.decision.message,publicResult);
        assert.deepEqual(payload.notification_result,{work_ref:work,result_ref:work+':completed'});
        const published=await artifact(run.item);assert.equal(published.status,200);assert.equal((await published.json()).artifact.content,candidate);
        const publicationRows=db.prepare('SELECT context_id FROM artifact_publications WHERE artifact_id=? AND revision=?').all(run.item.artifact_id,run.item.revision);
        assert.deepEqual(publicationRows.map(p=>p.context_id),[row.id]);
        await until('approved ACP update',()=>sub.bodies().length>live.length);assert.deepEqual(sub.bodies(),[...live,publicResult]);
        assert.deepEqual(await texts(),[...visible,publicResult]);assert.deepEqual(await r.submit(),r.ack);
        assert.equal(db.prepare("SELECT COUNT(*) AS n FROM main_turns WHERE kind='review' AND json_extract(payload,'$.notice.message')=?").get('PRIVATE_event_success').n,1);
        assert.deepEqual(await texts(),[...visible,publicResult]);assert.deepEqual(sub.bodies(),[...live,publicResult]);checkCalls(run,4);
      }finally{if(label==='reject')db.exec('DROP TRIGGER reject_only_fixture_review');}
    });
    assert(!JSON.stringify(await catalog()).includes('PRIVATE_'));assert(!JSON.stringify(sub.frames).includes('PRIVATE_'));
  }finally{
    model.release();sub?.close();if(app)await app.close();
    if(broker&&broker.exitCode===null&&broker.signalCode===null){const exit=new Promise(r=>broker.once('exit',r));broker.kill('SIGTERM');const kill=setTimeout(()=>broker.kill('SIGKILL'),4000);await exit;clearTimeout(kill);}
    db?.close();model.server.closeAllConnections();await new Promise(r=>model.server.close(r));rmSync(root,{recursive:true,force:true});
  }
});
