import {mockMainPublication} from '../../../core/agent/tests/mock-main-publication.ts';
import {createServer as socketServer} from 'node:net';
import {createInterface} from 'node:readline';
import {mkdtempSync,mkdirSync,realpathSync,rmSync,writeFileSync,appendFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createWebchatServer} from '../lib/server.mjs';
import {createCatalog} from '../lib/catalog.mjs';
import {createBrokerClient} from '../lib/broker-client.mjs';
import {MainIngress} from '../../../core/agent/runtime/main-ingress.ts';
import {WebchatHandoffs} from '../../../core/agent/runtime/webchat-handoff.ts';
import {installTeamMessaging} from '../../../core/agent/runtime/team-messages.ts';
import {createWebInputStore,webInputSubject} from '../../../core/agent/runtime/webchat-attachments.mjs';

export const fixtureToken='webchat-synthetic-attachment-fixture-000001';
const ingressToken='webchat-synthetic-ingress-fixture-000002';
export const fixtureInstance='webchat-attachment-synthetic-instance';
const listen=(server,...args)=>new Promise((resolve,reject)=>{server.once('error',reject);server.listen(...args,resolve);});
export async function until(check){
  const end=Date.now()+5000;
  while(!await check()){
    if(Date.now()>end)throw Error('synthetic attachment fixture deadline');
    await new Promise(resolve=>setTimeout(resolve,15));
  }
}

export async function attachmentFixture({enabled=true,onReceipt,onOrdinaryTurn,instanceName,now,authorized=()=>true,steer=false}={}){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'wa-'))),directory=join(root,'.bernard','agent');
  mkdirSync(directory,{recursive:true,mode:0o700});
  const db=new DatabaseSync(join(directory,'tasks.sqlite'));db.exec('PRAGMA journal_mode=WAL');
  installTeamMessaging(db);
  const subject=webInputSubject(fixtureInstance,fixtureToken),brokerPath=join(root,'broker.sock');
  const ordinaryCalls=[],external=[];
  const providerCalls=[];
  const routes=[{channel:'webchat:bernard',origin:'webchat:bernard',delivery:'catalog'},
    {channel:'bridge:web:bernard',origin:'bridge:web:bernard'},{channel:'im:fixture',origin:'im:fixture'}];
  let binding;
  const clock=now??Date.now;
  const webHandoffs=new WebchatHandoffs(db,root,()=>authorized()?subject:undefined,clock);
  const invalid=(message,status,code)=>{throw Object.assign(Error(message),{status,code});};
  const sessionFile=join(directory,'fixture-main.jsonl');writeFileSync(sessionFile,JSON.stringify({type:'session',id:'fixture-main',version:3})+'\n',{mode:0o600});
  let aborted=false,nativeLeaf=null,nativeSerial=0;
  const appendNative=(type,fields)=>{const entry={id:'fixture-entry-'+(++nativeSerial),parentId:nativeLeaf,type,...fields};appendFileSync(sessionFile,JSON.stringify(entry)+'\n');nativeLeaf=entry.id;return entry;};
  const ingressOptions={db,root,token:ingressToken,project:'bernard',routes,steer,now,webHandoffs,
    validatePrompt:id=>({ok:true,session_id:'fixture-main',turn_id:id}),
    ...(enabled?{webInput:{authority:()=>authorized()?{subject}:undefined}}:{}),
    runner:{async state(){return {};},async control(command){if(command.type==='abort')aborted=true;return {};},async close(){},async run(command,event){
      aborted=false;
      ordinaryCalls.push(command);
      const user=appendNative('message',{message:{role:'user',content:[{type:'text',text:command.message},...(command.images||[])]}});
      event({type:'agent_start'});const begun=ingress.beginExecution(binding);let context;
      if(begun.steer){binding={...binding,...begun.steer};context=ingress.steerRequest(binding,'main_steer_context',{leaf:user.id,batches:[]});binding={...binding,...context};}
      await onOrdinaryTurn?.({ingress,binding,command});
      if(aborted){event({type:'agent_settled',aborted:true});throw Error('main_turn_aborted');}
      const assistant=appendNative('message',{message:{role:'assistant',content:[{type:'text',text:'合成文本回复'}],stopReason:'stop'}});
      mockMainPublication(ingress,binding,'合成文本回复',assistant.id);
      if(context)ingress.steerRequest(binding,'main_steer_checkpoint',{settle:true,outcome:'completed',answer:assistant.id,context_version:binding.authority_version,context_id:context.context_id});
      event({type:'agent_end',messages:[{role:'assistant',content:[{type:'text',text:'合成文本回复'}],stopReason:'stop'}]});event({type:'agent_settled'});
      return '合成文本回复';
    }},
    prepare(_route,_prompt,info){binding=info.execution;},deliver:async(...args)=>{external.push(args);}};
  let ingress;
  function start(){
    ingress=new MainIngress(ingressOptions);
    db.prepare('INSERT INTO main_state(id,session_file,session_id) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET session_file=excluded.session_file,session_id=excluded.session_id').run(sessionFile,'fixture-main');
    ingress.kick();
  }
  start();
  const broker=socketServer(socket=>{const lines=createInterface({input:socket});lines.once('line',line=>{lines.close();ingress.attach(socket,JSON.parse(line));});});
  await listen(broker,brokerPath);
  const config={broker_socket:brokerPath,project:'bernard',channel:'webchat:bernard',ingress_token:ingressToken};
  const sender=createBrokerClient({loadConfig:()=>config});
  const catalog=createCatalog(root,{attachmentSubject:subject}),store=createWebInputStore(root);
  const app=createWebchatServer({catalog,sender:{...sender,submit:async(...args)=>{const receipt=await sender.submit(...args);await onReceipt?.(args,receipt);return receipt;}},token:fixtureToken,instanceId:fixtureInstance,instanceName,attachmentStore:store,attachmentSubject:subject,localHtmlPreview:true});
  await listen(app.server,0,'127.0.0.1');
  await until(()=>sender.status().connected);
  const base=`http://127.0.0.1:${app.server.address().port}`;
  async function login(){
    const response=await fetch(base+'/api/login',{method:'POST',headers:{origin:base,'content-type':'application/json'},body:JSON.stringify({token:fixtureToken})});
    if(response.status!==200)throw Error('synthetic login failed');
    return response.headers.get('set-cookie').split(';')[0];
  }
  return {root,db,store,subject,catalog,providerCalls,ordinaryCalls,external,base,login,config,
    get ingress(){return ingress;},
    async restart(){await ingress.close();await until(()=>!sender.status().connected);start();await until(()=>sender.status().connected);},
    async close(){
      await app.close();await ingress.close();await new Promise(resolve=>broker.close(resolve));
db.close();rmSync(root,{recursive:true,force:true});
    }};
}
