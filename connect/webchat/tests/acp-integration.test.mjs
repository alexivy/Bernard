import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,mkdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {MainIngress} from '../../../core/agent/runtime/main-ingress.ts';
import {mockMainPublication} from '../../../core/agent/tests/mock-main-publication.ts';
import {createAttachmentSubject,createConfigLoader} from '../lib/config.mjs';
import {createCatalog} from '../lib/catalog.mjs';
import {createBrokerClient} from '../lib/broker-client.mjs';

async function until(check){const end=Date.now()+5000;while(!check()){if(Date.now()>end)throw Error('ACP fixture deadline');await new Promise(resolve=>setTimeout(resolve,10));}}
async function fixture(t){
  const base=process.platform==='darwin'?'/private/tmp':realpathSync(tmpdir());
  const root=mkdtempSync(join(base,'acp-')),socketPath=join(root,'.bernard/agent/broker.sock');
  const token=randomUUID(),config={version:1,root,broker_socket:socketPath,project:'bernard',channel:'webchat:bernard',instance_name:'Hybrid Super Agent',ingress_token:token};
  for(const dir of ['.bernard/agent','.bernard/config','config'])mkdirSync(join(root,dir),{recursive:true,mode:0o700});
  const rotate=()=>writeFileSync(join(root,'config/.env'),'BERNARD_WEBCHAT_TOKEN='+randomUUID(),{mode:0o600});rotate();
  writeFileSync(join(root,'.bernard/config/webchat.json'),JSON.stringify(config),{mode:0o600});
  const db=new DatabaseSync(join(root,'.bernard/agent/tasks.sqlite')),authority=createAttachmentSubject(root),{load}=createConfigLoader(root),original=authority();
  let calls=0,binding,gate,aborted=false,admitAcp=true;
  const block=()=>{gate=Promise.withResolvers();aborted=false;},release=()=>{gate?.resolve();gate=undefined;};
  const ingress=new MainIngress({root,db,token,project:config.project,routes:[{channel:config.channel,origin:config.channel,delivery:'catalog'}],
    webInput:{authority:()=>({subject:authority()})},
    runner:{async state(){return {};},async close(){},async control(c){if(c.type==='abort'){aborted=true;release();}return {};},async run(command,event){
      calls++;event({type:'agent_start'});event({type:'message_update',assistantMessageEvent:{type:'thinking_delta',delta:'private reasoning'}});
      await gate?.promise;if(aborted){event({type:'agent_settled',aborted:true});return '';}
      return mockMainPublication(ingress,binding,'Approved fixture body');
    }},prepare(route,prompt,turn){binding=turn.execution;ingress.executionContexts.assembled(binding.id,'synthetic-session',binding.id,true);},
    async deliver(){throw Error('catalog decisions must not be delivered on another channel');},
  });
  const sockets=new Set(),clients=new Set(),processes=new Set(),legacy=[];
  const server=createServer(socket=>{
    sockets.add(socket);socket.on('error',()=>{});socket.once('close',()=>sockets.delete(socket));socket.setEncoding('utf8');
    const lines=createInterface({input:socket});lines.once('line',line=>{lines.close();const hello=JSON.parse(line);
      if(hello.protocol&&!admitAcp){socket.end('{"kind":"rejected"}\n');return;}
      if(!hello.protocol)socket.on('data',data=>legacy.push(data));
      ingress.attach(socket,hello);
    });
  });
  await new Promise(resolve=>server.listen(socketPath,resolve));
  t.after(async()=>{release();for(const p of processes)p.kill();for(const c of clients)await c.close();for(const s of sockets)s.destroy();await ingress.close();await new Promise(resolve=>server.close(resolve));db.close();rmSync(root,{recursive:true,force:true});});
  function stdio(){
    const p=spawn(process.execPath,[fileURLToPath(new URL('../lib/acp-stdio.mjs',import.meta.url)),'--root',root],{stdio:['pipe','pipe','ignore']});
    processes.add(p);p.once('exit',()=>processes.delete(p));const frames=[];createInterface({input:p.stdout}).on('line',l=>frames.push(JSON.parse(l)));
    const send=(id,method,params)=>p.stdin.write(JSON.stringify({jsonrpc:'2.0',...(id===undefined?{}:{id}),method,params})+'\n');
    return {send,frames,process:p,async response(id,index=0){const get=()=>frames.filter(f=>f.id===id)[index];await until(get);return get();}};
  }
  function web(){const sender=createBrokerClient({loadConfig:load,acpSubject:original,validateAcpSubject(){assert.equal(authority(),original);},timeout:1500});clients.add(sender);return sender;}
  return {root,stdio,web,legacy,original,rotate,gate:block,release,denyAcp(){admitAcp=false;},calls:()=>calls,
    parent(entry,text,extra={}){return ingress.publishPreview(binding,{action:'parent_text',entry,text,input_version:1,...extra});},
    review(parent){const task=randomUUID();if(parent)db.prepare('INSERT INTO execution_tasks(context_id,task_id,revision) VALUES(?,?,1)').run(parent,task);
      return ingress.enqueue({notification_id:randomUUID(),kind:'completed',task_id:task,task_revision:1,message:'private review input',project:config.project,session_key:config.channel});},
    settled:id=>!!db.prepare('SELECT 1 FROM main_turns WHERE id=? AND approved>0').get(id)};
}

test('plain ACP stdio: negotiate v1; publish only a committed decision before end_turn; retries have no effects',async t=>{
  const f=await fixture(t),c=f.stdio();
  c.send(1,'initialize',{protocolVersion:2,clientCapabilities:{}});
  const init=await c.response(1);assert.equal(init.result.protocolVersion,1);assert.equal(init.result.agentCapabilities.loadSession,false);assert.equal(init.result.agentCapabilities.promptCapabilities.image,false);
  c.send('untrusted-mcp','session/new',{cwd:f.root,mcpServers:[{name:'fixture',command:'not-run',args:[],env:[]}]});assert.equal((await c.response('untrusted-mcp')).error.code,-32003);
  c.send(2,'session/new',{cwd:f.root,mcpServers:[]});const {sessionId}=(await c.response(2)).result;
  const prompt={sessionId,prompt:[{type:'text',text:'fixture'},{type:'resource_link',name:'ref',uri:'urn:fixture:ref'}]};
  f.gate();c.send(3,'session/prompt',prompt);await until(()=>f.calls()===1);assert(!c.frames.some(x=>x.method||x.id===3));
  f.release();assert.equal((await c.response(3)).result.stopReason,'end_turn');
  assert.deepEqual(c.frames.slice(-2,-1),[{jsonrpc:'2.0',method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Approved fixture body'}}}}]);
  c.send(3,'session/prompt',prompt);assert.equal((await c.response(3,1)).result.stopReason,'end_turn');assert.equal(f.calls(),1);
  c.send(3,'session/prompt',{...prompt,prompt:[{type:'text',text:'changed'}]});assert.equal((await c.response(3,2)).error.code,-32009);
  c.send(4,'session/prompt',{...prompt,sessionId:'foreign'});assert.equal((await c.response(4)).error.code,-32602);
  c.send(5,'session/prompt',{sessionId,prompt:[{type:'image',data:'not supported',mimeType:'image/png'}]});assert.equal((await c.response(5)).error.code,-32602);assert.equal(f.calls(),1);
  f.gate();c.send(6,'session/prompt',prompt);await until(()=>f.calls()===2);c.send(undefined,'session/cancel',{sessionId});assert.equal((await c.response(6)).result.stopReason,'cancelled');
  assert(!c.frames.some(x=>JSON.stringify(x).includes('private reasoning')));
});

test('Webchat ACP: immediate durable receipts, source-scoped phases, coarse background and credential rotation',async t=>{
  const f=await fixture(t),web=f.web(),events=[];web.subscribe(frame=>events.push(frame));await until(()=>events.some(e=>e.event==='stream.snapshot'));
  f.gate();const id=randomUUID();assert.equal((await web.submit(id,'web text',undefined,undefined,f.original)).request_id,id);
  await until(()=>events.some(e=>e.state==='model_working'));assert(!events.some(e=>e.event==='reply.commit'));
  f.release();await until(()=>events.some(e=>e.event==='reply.commit'));await web.submit(id,'web text',undefined,undefined,f.original);
  await assert.rejects(web.submit(id,'changed',undefined,undefined,f.original),{status:409});assert.equal(f.calls(),1);
  f.gate();const receipt=f.review(id);await until(()=>events.some(e=>e.state==='background_processing'));const bg=events.find(e=>e.state==='background_processing');
  assert.notEqual(bg.request_id,receipt.event_id);assert(!JSON.stringify(events).includes('private'));assert(!events.some(e=>e.text||e.draft||e.tool||e.progress));
  f.release();await until(()=>events.at(-1)?.current===null);f.rotate();
  await assert.rejects(web.submit(randomUUID(),'old authority',undefined,undefined,f.original));assert.equal(f.calls(),2);assert(!f.legacy.some(l=>l.includes('submit')));
});

test('explicitly subscribed stdio gets a live approved review, never private input or a review across rotation',async t=>{
  const f=await fixture(t),c=f.stdio();c.send(1,'initialize',{protocolVersion:1,clientCapabilities:{_meta:{'bernard/activity':true}}});await c.response(1);
  c.send(2,'session/new',{cwd:f.root,mcpServers:[],_meta:{'bernard/background':true}});const {sessionId}=(await c.response(2)).result;
  const parent=randomUUID(),web=f.web();await web.submit(parent,'authenticated source',undefined,undefined,f.original);await until(()=>f.settled(parent));
  const unbound=f.review();await until(()=>f.settled(unbound.event_id));
  f.gate();f.review(parent);await until(()=>c.frames.some(e=>e.params?.state==='background_processing'));
  assert(!c.frames.some(e=>e.method==='session/update'));f.release();await until(()=>c.frames.some(e=>e.method==='session/update'));
  const updates=()=>c.frames.filter(e=>e.method==='session/update');assert.deepEqual(updates()[0].params,{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Approved fixture body'}}});
  f.gate();f.review(parent);await until(()=>f.calls()===4);f.rotate();f.release();
  c.send(3,'session/prompt',{sessionId,prompt:[{type:'text',text:'revoked'}]});await until(()=>c.process.exitCode!==null);
  assert.equal(updates().length,1);assert(!JSON.stringify(c.frames).includes('private review input'));assert.equal(f.calls(),4);
});

test('bound parent text wakes Webchat polling and only its ACP prompt; catch-up is ordered and does not replay execution',async t=>{
  const f=await fixture(t),web=f.web(),events=[];web.subscribe(e=>events.push(e));await until(()=>events.some(e=>e.event==='stream.snapshot'));
  const catalog=createCatalog(f.root,{attachmentSubject:f.original}),otherCatalog=createCatalog(f.root,{attachmentSubject:'1'.repeat(64)});
  t.after(()=>{catalog.close();otherCatalog.close();});
  async function client(background=false){const c=f.stdio();c.send(1,'initialize',{protocolVersion:1,clientCapabilities:{}});await c.response(1);
    c.send(2,'session/new',{cwd:f.root,mcpServers:[],_meta:{'bernard/background':background}});return {...c,sessionId:(await c.response(2)).result.sessionId};}
  const c=await client(),observer=await client(true),requestId=randomUUID();
  const prompt=c=>c.send(3,'session/prompt',{sessionId:c.sessionId,prompt:[{type:'text',text:'ordinary input'}],_meta:{'bernard/requestId':requestId}});
  const chunks=c=>c.frames.filter(frame=>frame.method==='session/update').map(frame=>frame.params.update.content.text);
  f.gate();prompt(c);await until(()=>f.calls()===1);const cursor=catalog.listMessages().after;
  assert.throws(()=>f.parent('entry','stale',{input_version:2}),/stale/);
  assert.throws(()=>f.parent('entry','invalid',{actions:{}}),/invalid/);
  const text='  intermediate\n\n  ',next='second';assert.deepEqual(f.parent('entry',text),{accepted:true});
  assert.equal(f.parent('entry',text).duplicate,true);assert.throws(()=>f.parent('entry','different'),/conflict/);f.parent('other',next);
  await until(()=>chunks(c).length===2&&events.filter(e=>e.event==='catalog.changed').length===2);
  assert.deepEqual(chunks(c),[text,next]);assert.equal(f.settled(requestId),false);assert(!c.frames.some(x=>x.id===3));assert.deepEqual(chunks(observer),[]);
  const page1=catalog.listMessages({after:cursor,limit:1}),page2=catalog.listMessages({after:page1.after,limit:1});
  assert.deepEqual([...page1.messages,...page2.messages].map(m=>[m.text,m.intermediate]),[[text,true],[next,true]]);
  const publishedIds=c=>c.frames.filter(f=>f.params?.update?._meta?.['bernard/parentText']).map(f=>f.params.update._meta['bernard/messageId']);
  assert.deepEqual(publishedIds(c),[page1.messages[0].id,page2.messages[0].id]);
  assert(!otherCatalog.listMessages().messages.length);assert.deepEqual(catalog.listRecentStatuses().map(m=>m.id),[requestId]);
  f.release();assert.equal((await c.response(3)).result.stopReason,'end_turn');assert.deepEqual(chunks(c),[text,next,'Approved fixture body']);
  assert.deepEqual(catalog.listMessages().messages.map(m=>m.text),['ordinary input',...chunks(c)]);
  assert.deepEqual(catalog.listMessages({after:page2.after}).messages.map(m=>m.text),['Approved fixture body']);
  const retry=await client();prompt(retry);await retry.response(3);assert.deepEqual(chunks(retry),chunks(c));assert.equal(f.calls(),1);
  f.gate();const unbound=f.review();await until(()=>f.calls()===2);assert.equal(f.parent('entry','not public').accepted,false);f.release();await until(()=>f.settled(unbound.event_id));
  f.gate();f.review(requestId);await until(()=>f.calls()===3);f.parent('entry','review intermediate');await until(()=>chunks(observer).length===1);
  assert.deepEqual(chunks(observer),['review intermediate']);assert.equal(chunks(c).length,3);f.rotate();assert.equal(f.parent('revoked','rotated').accepted,false);f.release();
});

test('no legacy resubmit or event-stream fallback if ACP cannot authenticate',async t=>{
  const f=await fixture(t);f.denyAcp();const web=f.web();assert.equal(web.status().connected,false);
  await assert.rejects(web.submit(randomUUID(),'not admitted',undefined,undefined,f.original));assert.deepEqual(f.legacy,[]);assert.equal(f.calls(),0);
});
