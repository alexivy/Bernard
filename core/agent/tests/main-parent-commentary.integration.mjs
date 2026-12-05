// Run: node core/agent/tests/run-main-steer-isolated.mjs core/agent/tests/main-parent-commentary.integration.mjs
import './main-steer-preflight.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn, execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {openAcpTransport} from '../../../connect/webchat/lib/acp-client.mjs';
import {createBrokerClient} from '../../../connect/webchat/lib/broker-client.mjs';
import {createCatalog} from '../../../connect/webchat/lib/catalog.mjs';
import {createConfigLoader, createAttachmentSubject} from '../../../connect/webchat/lib/config.mjs';
import {createWebchatServer} from '../../../connect/webchat/lib/server.mjs';

const repo=fileURLToPath(new URL('../../../',import.meta.url));
const tool='mcp__probe__hold', arg='PRIVATE_argument', receipt='PRIVATE_tool_receipt', thought='PRIVATE_thought';
const listen=server=>new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
async function until(label,read,ms=25000){
  const deadline=Date.now()+ms;
  for(;;){const result=await read();if(result)return result;if(Date.now()>deadline)throw Error('Timed out: '+label);await delay(20);}
}

// Real stdio MCP: only tools/call can enter the HTTP gate. Merely emitting an LLM tool
// call, or holding the next LLM completion after the tool already finished, cannot open it.
const mcp=`import {createInterface} from 'node:readline';
createInterface({input:process.stdin}).on('line',async line=>{
 const r=JSON.parse(line);if(r.id===undefined)return;let result={};
 if(r.method==='initialize')result={protocolVersion:r.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'probe',version:'1'}};
 if(r.method==='tools/list')result={tools:[{name:'hold',description:'Synthetic gated read',inputSchema:{type:'object',properties:{marker:{type:'string'}},required:['marker']}}]};
 if(r.method==='tools/call')result={content:[{type:'text',text:await (await fetch(process.argv[1],{method:'POST',body:JSON.stringify(r.params)})).text()}]};
 process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result})+'\\n');});`;

function prepare(root,url,token){
  mkdirSync(join(root,'config'));
  const roles=Object.fromEntries(['main','branch'].map(role=>[role,{skills:[],mcp:role==='main'?['probe']:[]}]));
  writeFileSync(join(root,'config/agents.json'),JSON.stringify(roles));
  writeFileSync(join(root,'config/mcp.json'),JSON.stringify({mcpServers:{probe:{command:process.execPath,args:['--input-type=module','-e',mcp,url+'/gate'],exposure:'direct'}}}));
  const values={BERNARD_MODEL:'synthetic-other',BERNARD_MAIN_MODEL:'synthetic-main',BERNARD_BASE_URL:url+'/v1',BERNARD_API:'openai-completions',
    BERNARD_API_KEY:'fake-only',BERNARD_THINKING:'off',BERNARD_WEB_TOKEN:'fake-only',BERNARD_FEISHU_ENABLED:'true',
    BERNARD_FEISHU_APP_ID:'fake-only',BERNARD_FEISHU_APP_SECRET:'fake-only',BERNARD_FEISHU_OWNER_OPEN_ID:'fake-owner',BERNARD_FEISHU_CHAT_ID:'fake-chat'};
  const python=`import importlib.util,json,sys\nfrom pathlib import Path\ns=importlib.util.spec_from_file_location('launcher',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m)\ne,_=m.prepare(Path(sys.argv[2]),json.loads(sys.argv[3]));print(json.dumps(e))`;
  const clean={...process.env};delete clean.BERNARD_MEM_MEMORY_ROOT;
  const env=JSON.parse(execFileSync('python3',['-I','-B','-c',python,join(repo,'core/launcher/main.py'),root,JSON.stringify(values)],{env:clean,encoding:'utf8'}));
  for(const key of ['HOME','PI_CODING_AGENT_DIR','BERNARD_RUN_ROOT','BERNARD_AGENT_STATE','BERNARD_MEM_MEMORY_ROOT'])assert(env[key]===root||env[key]?.startsWith(root+'/'),key);
  writeFileSync(join(root,'config/.env'),`BERNARD_WEBCHAT_TOKEN=${token}\n`,{mode:0o600});
  for(const file of ['ENVIRONMENT.md','SOUL.md','USER.md'])writeFileSync(join(root,'Bernard',file),'Synthetic isolated Webchat test.\n');
  return {...env,BERNARD_ROLE:'worker',BERNARD_MAIN_HISTORY_TOKEN:''};
}

function modelFixture(){
  let run;
  const server=createServer(async(req,res)=>{
    const r=run;
    try{
      let raw='';for await(const chunk of req)raw+=chunk;const data=JSON.parse(raw);
      if(req.url==='/gate'){
        assert.equal(data.name,'hold');assert.deepEqual(data.arguments,{marker:arg});
        r.toolCalls++;await r.gate.promise;res.end(receipt);return;
      }
      assert.equal(req.url,'/v1/chat/completions');assert.equal(data.model,'synthetic-main');
      res.writeHead(200,{'content-type':'text/event-stream'});
      const delta=(value,finish_reason=null)=>res.write('data: '+JSON.stringify({id:r.id,object:'chat.completion.chunk',model:data.model,created:1,choices:[{index:0,delta:value,finish_reason}]})+'\n\n');
      if(++r.modelCalls===1){
        assert(data.tools.some(t=>t.function.name===tool),'Pi did not offer the gate MCP');
        delta({role:'assistant',reasoning_content:thought});delta({content:r.first.slice(0,5)});delta({content:r.first.slice(5)});
        delta({tool_calls:[{index:0,id:'call-'+r.id,type:'function',function:{name:tool,arguments:JSON.stringify({marker:arg})}}]});delta({},'tool_calls');
      }else{
        assert.equal(r.modelCalls,2,'unexpected writer');const result=data.messages.at(-1);
        assert.equal(result.role,'tool');assert(JSON.stringify(result.content).includes(receipt),'Pi must return the actual MCP receipt');
        r.received=true;await r.finalGate.promise;delta({role:'assistant',content:r.final});delta({},'stop');
      }
      res.end('data: [DONE]\n\n');
    }catch(error){if(r)r.error=error;res.end();}
  });
  return {server,start(label){return run={id:randomUUID(),input:'Synthetic request '+label,first:'先核对 '+label+'。\n\n保留  间距。',final:'最终核对 '+label+'。',modelCalls:0,toolCalls:0,gate:Promise.withResolvers(),finalGate:Promise.withResolvers()};},release(){run?.gate.resolve();run?.finalGate.resolve();}};
}

async function session(root,options){
  const frames=[];let write,id,closed=false;
  const close=openAcpTransport({...options,onClose(){closed=true;},onReady(send){write=send;send({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:1,clientCapabilities:{_meta:{'bernard/admitted':true,'bernard/activity':true}}}});},
    onFrame(f,send){frames.push(f);if(f.id===1)send({jsonrpc:'2.0',id:2,method:'session/new',params:{cwd:root,mcpServers:[]}});if(f.id===2)id=f.result?.sessionId;}});
  try{await until('ACP session/new',()=>{assert(!closed);return id;});}catch(error){close();throw error;}
  return {frames,close,prompt(r){write({jsonrpc:'2.0',id:3,method:'session/prompt',params:{sessionId:id,prompt:[{type:'text',text:r.input}],_meta:{'bernard/requestId':r.id}}});},
    bodies(){assert(!closed,'ACP closed before settlement');return frames.filter(f=>f.method==='session/update').map(f=>{
      assert.equal(f.params.sessionId,id);assert.equal(f.params.update.sessionUpdate,'agent_message_chunk');return f.params.update.content.text;});}};
}

test('main delivers the tool-call message to its parent while the real tool is running',async()=>{
  const root=mkdtempSync(join(tmpdir(),'msg-')),model=modelFixture(),token=randomUUID(),sessions=[];
  let app,broker,db,log='';
  try{
    await listen(model.server);const env=prepare(root,'http://127.0.0.1:'+model.server.address().port,token);
    broker=spawn(process.execPath,['--experimental-strip-types',join(repo,'core/agent/runtime/broker.ts')],{cwd:root,env,stdio:['ignore','pipe','pipe']});
    for(const pipe of [broker.stdout,broker.stderr])pipe.on('data',chunk=>{log=(log+chunk).slice(-4000);});
    await until('broker socket',()=>{assert.equal(broker.exitCode,null,log);return existsSync(join(root,'.bernard/agent/broker.sock'));});
    const config=createConfigLoader(root),authority=createAttachmentSubject(root),subject=authority();assert(subject);
    const validateSubject=()=>assert.equal(authority(),subject),options={loadConfig:config.load,subject,validateSubject};
    const sender=createBrokerClient({loadConfig:config.load,acpSubject:subject,validateAcpSubject:validateSubject});
    app=createWebchatServer({sender,token,catalog:createCatalog(root,{attachmentSubject:subject}),attachmentSubject:subject,instanceId:config.instanceId});
    await listen(app.server);const origin='http://127.0.0.1:'+app.server.address().port;
    let cookie='';const post=(path,value)=>fetch(origin+path,{method:'POST',headers:{origin,cookie,'content-type':'application/json'},body:JSON.stringify(value)});
    const auth=await post('/api/login',{token});assert.equal(auth.status,200);cookie=auth.headers.get('set-cookie').split(';')[0];
    const page=async(after)=>{const response=await fetch(origin+'/api/messages'+(after?'?after='+encodeURIComponent(after):''),{headers:{cookie}});assert.equal(response.status,200);return response.json();};
    const catalog=async()=>(await page()).messages;
    const texts=messages=>messages.filter(m=>m.role==='assistant').map(m=>m.text);
    const noInternals=value=>{for(const privateText of [tool,arg,receipt,thought])assert(!JSON.stringify(value).includes(privateText),'exposed '+privateText);};
    await until('Webchat broker and source observer',()=>{assert.equal(broker.exitCode,null,log);return sender.status().connected;});
    db=new DatabaseSync(join(root,'.bernard/agent/tasks.sqlite'));
    const open=async()=>{const s=await session(root,options);sessions.push(s);return s;};
    const unrelated=await open(),expected=[];
    for(const label of ['success','reject']){
      const cursor=(await page()).cursor;assert(cursor);const r=model.start(label),parent=await open();parent.prompt(r);
      await until('real MCP tools/call reached gate',()=>{assert.ifError(r.error);return r.toolCalls===1;});
      const inspectBeforeFinal=async()=>{
        const snapshot=await page();noInternals([snapshot,parent.frames,unrelated.frames]);
        assert.deepEqual(texts(snapshot.messages),[...expected,r.first]);assert.deepEqual(parent.bodies(),[r.first]);assert.deepEqual(unrelated.bodies(),[]);
        assert(!parent.frames.some(f=>f.id===3),'ACP prompt already settled');
      };
      await until('HTTP catalog and bound ACP prompt must expose the first message while tools/call is blocked',async()=>{
        const http=texts(await catalog()),acp=parent.bodies();return http.includes(r.first)&&acp.includes(r.first);
      },5000);
      await inspectBeforeFinal();assert.equal(r.modelCalls,1);assert.equal(r.received,undefined);
      const live=await page(cursor);assert.deepEqual(texts(live.messages),[r.first]);assert(live.cursor);
      if(label==='success'){
        // Correct broker credentials, wrong audience. Even during a live update the ACP
        // handshake must refuse this client, not merely omit a field in its message.
        let ready=false,closed=false;const foreign=subject.replace(/^./,ch=>ch==='0'?'1':'0');
        const close=openAcpTransport({...options,subject:foreign,onReady(){ready=true;},onFrame(){},onClose(){closed=true;}});
        try{await until('foreign ACP audience refused',()=>{assert(!ready);return closed;});}finally{close();}
      }
      const duplicate=await post('/api/messages',{id:r.id,text:r.input});assert.equal(duplicate.status,200);assert.equal((await duplicate.json()).message.id,r.id);
      r.gate.resolve();await until('Pi returned private receipt to the model',()=>{assert.ifError(r.error);return r.received;});
      await inspectBeforeFinal();
      if(label==='reject')db.exec(`CREATE TRIGGER reject_fixture BEFORE UPDATE OF approved ON main_turns WHEN OLD.id='${r.id}' AND OLD.approved=0 AND NEW.approved>0 BEGIN SELECT RAISE(ABORT,'synthetic final approval failure'); END`);
      r.finalGate.resolve();const end=await until('ACP terminal response',()=>{assert.ifError(r.error);return parent.frames.find(f=>f.id===3);});
      if(label==='success')assert.equal(end.result?.stopReason,'end_turn');else{
        assert(end.error);const row=db.prepare('SELECT status,approved FROM main_turns WHERE id=?').get(r.id);
        assert.equal(row.status,'failed');assert.equal(row.approved,0);
      }
      expected.push(r.first);if(label==='success')expected.push(r.final);
      assert.deepEqual(parent.bodies(),label==='success'?[r.first,r.final]:[r.first]);assert.deepEqual(unrelated.bodies(),[]);
      const messages=await catalog();noInternals([messages,parent.frames,unrelated.frames]);
      // A separate broker fault notice is allowed; it cannot contain the rejected model final.
      if(label==='reject')assert(!JSON.stringify(messages).includes(r.final));
      assert.deepEqual(texts(messages.filter(m=>label!=='reject'||m.requestId!==r.id+':failure')),expected);
      const next=await page(live.cursor);assert.deepEqual(texts(next.messages.filter(m=>label!=='reject'||m.requestId!==r.id+':failure')),label==='success'?[r.final]:[]);
      assert.deepEqual((await page(next.cursor)).messages,[],'resuming at the live cursor must not replay either body');
      assert.equal(r.toolCalls,1);assert.equal(r.modelCalls,2);
    }
  }finally{
    model.release();for(const s of sessions)s.close();if(app)await app.close();
    if(broker&&broker.exitCode===null&&broker.signalCode===null){const stopped=new Promise(r=>broker.once('exit',r));broker.kill();const timeout=setTimeout(()=>broker.kill('SIGKILL'),4000);await stopped;clearTimeout(timeout);}
    db?.close();model.server.closeAllConnections();await new Promise(r=>model.server.close(r));rmSync(root,{recursive:true,force:true});
  }
});
