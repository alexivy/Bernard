import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {createServer as createHttpServer} from 'node:http';
import {createServer as createHttpsServer} from 'node:https';
import {connect,createConnection,createServer as createNetServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {
 createGoogleLoginController,
 GOOGLE_LOGIN_REDACTED_MESSAGE,
 parseGoogleLoginCommand,
} from '../runtime/google-login.ts';
import {MainIngress} from '../runtime/main-ingress.ts';
import type {Frame,MainRunner} from '../runtime/main-pi.ts';
import {installTeamMessaging} from '../runtime/team-messages.ts';

const token='synthetic-google-login-token-123456';
const wait=async(fn:()=>boolean,ms=8000)=>{
 const end=Date.now()+ms;
 while(!fn()){
  if(Date.now()>end)throw new Error('test deadline');
  await new Promise(r=>setTimeout(r,20));
 }
};

class SpyRunner implements MainRunner {
 calls:Frame[]=[];
 async state(){return {sessionId:'synthetic-main',sessionFile:'/synthetic/main.jsonl'};}
 async control(){return {data:{}};}
 async run(c:Frame,event:(e:Frame)=>void){
  this.calls.push(c);
  event({type:'agent_start'});
  event({type:'agent_end',messages:[{role:'assistant',content:[{type:'text',text:'llm-fallback'}],stopReason:'stop'}]});
  event({type:'agent_settled'});
  return 'llm-fallback';
 }
 async close(){}
}

function generateOAuthTlsCert(dir:string):{key:string;cert:string}|undefined{
 const key=join(dir,'oauth-key.pem');
 const cert=join(dir,'oauth-cert.pem');
 const cfg=join(dir,'openssl.cnf');
 writeFileSync(cfg,[
  '[req]',
  'distinguished_name=dn',
  'x509_extensions=v3_req',
  'prompt=no',
  '[dn]',
  'CN=oauth2.googleapis.com',
  '[v3_req]',
  'subjectAltName=DNS:oauth2.googleapis.com',
 ].join('\n'));
 try{
  execFileSync('openssl',[
   'req','-x509','-newkey','rsa:2048','-nodes',
   '-keyout',key,'-out',cert,'-days','1','-config',cfg,
  ],{stdio:'ignore'});
  return {key,cert};
 }catch{
  return undefined;
 }
}

function makeFakeIdToken(claims:Record<string,unknown>):string{
 const header=Buffer.from(JSON.stringify({alg:'RS256',typ:'JWT'})).toString('base64url');
 const payload=Buffer.from(JSON.stringify(claims)).toString('base64url');
 return `${header}.${payload}.synthetic-signature`;
}

async function startMockGoogleOAuthProxy(tls:{key:string;cert:string}){
 let expectedNonce='';
 let tokenCalls=0;
 let tunneled=0;
 const connections=new Set<any>();
 const oauthServer=createHttpsServer({
  key:readFileSync(tls.key),
  cert:readFileSync(tls.cert),
 },async(req,res)=>{
  let body='';
  for await(const chunk of req)body+=chunk;
  if(req.method==='POST'&&req.url==='/token'){
   const params=new URLSearchParams(body);
   const code=params.get('code')||'';
   const clientId=params.get('client_id')||'';
   const dpop=String(req.headers.dpop||'');
   const parts=dpop.split('.');
   assert.equal(parts.length,3,'expected ES256 DPoP JWT');
   const dpopPayload=JSON.parse(Buffer.from(parts[1],'base64url').toString('utf8'));
   const expectedJti=createHash('sha256').update(code).digest('base64url');
   assert.equal(dpopPayload.jti,expectedJti,'DPoP jti must hash authorization code');
   tokenCalls++;
   res.writeHead(200,{'Content-Type':'application/json'});
   res.end(JSON.stringify({
    access_token:'synthetic-ultra-access-secret',
    refresh_token:'synthetic-ultra-refresh-secret',
    expires_in:3600,
    token_type:'Bearer',
    scope:'openid email profile https://www.googleapis.com/auth/generative-language.peruserquota',
    id_token:makeFakeIdToken({
     iss:'https://accounts.google.com',
     aud:clientId,
     nonce:expectedNonce,
     exp:Math.floor(Date.now()/1000)+3600,
    }),
   }));
   return;
  }
  res.writeHead(404);
  res.end();
 });
 const proxy=createHttpServer();
 proxy.on('connect',(_req,socket,head)=>{
  tunneled++;
  const addr=oauthServer.address();
  const port=typeof addr==='object'&&addr?addr.port:0;
  const remote=connect(port,'127.0.0.1',()=>{
   socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
   if(head.length)remote.write(head);
   socket.pipe(remote);
   remote.pipe(socket);
  });
  for(const s of [socket,remote]){
   connections.add(s);
   s.on('close',()=>connections.delete(s));
   s.on('error',()=>{socket.destroy();remote.destroy();});
  }
 });
 await new Promise<void>(r=>oauthServer.listen(0,'127.0.0.1',r));
 await new Promise<void>(r=>proxy.listen(0,'127.0.0.1',r));
 const proxyAddr=proxy.address();
 const proxyPort=typeof proxyAddr==='object'&&proxyAddr?proxyAddr.port:0;
 return {
  proxyUrl:`http://127.0.0.1:${proxyPort}`,
  setExpectedNonce(nonce:string){expectedNonce=nonce;},
  getTokenCalls:()=>tokenCalls,
  getTunneled:()=>tunneled,
  async close(){
   for(const s of connections)s.destroy();
   oauthServer.closeAllConnections();
   proxy.closeAllConnections();
   await Promise.all([
    new Promise<void>(r=>oauthServer.close(()=>r())),
    new Promise<void>(r=>proxy.close(()=>r())),
   ]);
  },
 };
}

test('parseGoogleLoginCommand parses subcommands, unwraps IM callback URLs, and redacts sensitive inputs',()=>{
 assert.deepEqual(parseGoogleLoginCommand('/login-google'),{kind:'start'});
 assert.deepEqual(parseGoogleLoginCommand('  /login-google   google-ultra  '),{kind:'start',profile:'google-ultra'});
 assert.deepEqual(parseGoogleLoginCommand('/login-google status'),{kind:'status'});
 assert.deepEqual(parseGoogleLoginCommand('/login-google status base'),{kind:'status',profile:'base'});
 assert.deepEqual(parseGoogleLoginCommand('/login-google cancel'),{kind:'cancel'});
 assert.deepEqual(parseGoogleLoginCommand('/login-google help'),{kind:'help'});
 assert.equal(parseGoogleLoginCommand('/login-google-extra'),undefined);
 assert.equal(parseGoogleLoginCommand('hello /login-google'),undefined);

 const rawUrl='http://127.0.0.1:54321/oauth2callback?state=abc123&code=secret-code-xyz';
 for(const wrapped of [
  `/login-google ${rawUrl}`,
  `/login-google <${rawUrl}>`,
  `/login-google \`${rawUrl}\``,
  `/login-google "${rawUrl}"`,
  `/login-google\n${rawUrl}`,
 ]){
  const parsed=parseGoogleLoginCommand(wrapped);
  assert.deepEqual(parsed,{kind:'callback',url:rawUrl,redactedMessage:GOOGLE_LOGIN_REDACTED_MESSAGE});
 }

 const nonLoopback=parseGoogleLoginCommand('/login-google https://evil.example/oauth2callback?state=s&code=c');
 assert.equal(nonLoopback?.kind,'invalid');
 assert.equal(nonLoopback&&'redactedMessage' in nonLoopback?nonLoopback.redactedMessage:undefined,GOOGLE_LOGIN_REDACTED_MESSAGE);

 const mixedText=parseGoogleLoginCommand('/login-google here is http://127.0.0.1:54321/oauth2callback?state=s&code=c');
 assert.equal(mixedText?.kind,'invalid');
 assert.equal(mixedText&&'redactedMessage' in mixedText?mixedText.redactedMessage:undefined,GOOGLE_LOGIN_REDACTED_MESSAGE);

 const badProfile=parseGoogleLoginCommand('/login-google ../escape');
 assert.equal(badProfile?.kind,'invalid');
});

test('controller enforces status secrecy, owner isolation, cancel, and profile validation',async()=>{
 const root=mkdtempSync(join(tmpdir(),'bernard-google-login-unit-'));
 const state=join(root,'.bernard','agent');
 mkdirSync(join(root,'config','profiles','google-ultra'),{recursive:true});
 mkdirSync(state,{recursive:true});
 const prevActive=process.env.BERNARD_ACTIVE_PROFILE;
 delete process.env.BERNARD_ACTIVE_PROFILE;
 const controller=createGoogleLoginController({root,state});
 try{
  const unlogged=await controller.handleCommand({kind:'status'},{requestId:'r1',route:'feishu:owner'});
  assert.match(unlogged.reply,/未登录/);
  assert.match(unlogged.reply,/profile: base/);

  const missing=await controller.handleCommand({kind:'start',profile:'nonexistent'},{requestId:'r2',route:'feishu:owner'});
  assert.match(missing.reply,/不存在/);

  const authDir=join(root,'.bernard','pi','profiles','google-ultra');
  mkdirSync(authDir,{recursive:true,mode:0o700});
  writeFileSync(join(authDir,'auth.json'),JSON.stringify({
   'google-ai-ultra':{
    type:'oauth',
    access:'SUPER_SECRET_ACCESS_TOKEN',
    refresh:'SUPER_SECRET_REFRESH_TOKEN',
    expires:Date.now()+30*60*1000,
    dpopKey:{kty:'EC',crv:'P-256',x:'xval',y:'yval',d:'SUPER_SECRET_DPOP_D'},
   },
  }),{mode:0o600});
  const logged=await controller.handleCommand({kind:'status',profile:'google-ultra'},{requestId:'r3',route:'feishu:owner'});
  assert.match(logged.reply,/已登录/);
  assert.doesNotMatch(logged.reply,/SUPER_SECRET_/);

  const started=await controller.handleCommand({kind:'start',profile:'google-ultra'},{requestId:'r4',route:'webchat:bernard',webSubject:'subj-a'});
  assert.match(started.reply,/https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/);

  const urlMatch=started.reply.match(/https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?\S+/);
  assert(urlMatch,'expected Google authorize URL in reply');
  const authUrl=new URL(urlMatch[0]);
  const redirectUri=authUrl.searchParams.get('redirect_uri')!;
  const stateParam=authUrl.searchParams.get('state')!;

  // Different webSubject or different route cannot submit callback or cancel.
  const wrongSubject=await controller.handleCommand(
   {kind:'callback',url:`${redirectUri}?state=${stateParam}&code=abc`,redactedMessage:GOOGLE_LOGIN_REDACTED_MESSAGE},
   {requestId:'r5',route:'webchat:bernard',webSubject:'subj-b'},
  );
  assert.match(wrongSubject.reply,/另一个发起渠道/);

  const wrongRouteCancel=await controller.handleCommand({kind:'cancel'},{requestId:'r6',route:'feishu:owner'});
  assert.match(wrongRouteCancel.reply,/另一个发起渠道/);

  // Wrong state does not abort the active session.
  const wrongState=await controller.handleCommand(
   {kind:'callback',url:`${redirectUri}?state=stale-state&code=abc`,redactedMessage:GOOGLE_LOGIN_REDACTED_MESSAGE},
   {requestId:'r7',route:'webchat:bernard',webSubject:'subj-a'},
  );
  assert.match(wrongState.reply,/state 与当前登录会话不匹配/);

  // Original owner can cancel cleanly.
  const cancelled=await controller.handleCommand({kind:'cancel'},{requestId:'r8',route:'webchat:bernard',webSubject:'subj-a'});
  assert.match(cancelled.reply,/已取消/);

  const cancelAgain=await controller.handleCommand({kind:'cancel'},{requestId:'r9',route:'webchat:bernard',webSubject:'subj-a'});
  assert.match(cancelAgain.reply,/没有进行中/);
 }finally{
  await controller.close();
  if(prevActive===undefined)delete process.env.BERNARD_ACTIVE_PROFILE;else process.env.BERNARD_ACTIVE_PROFILE=prevActive;
  rmSync(root,{recursive:true,force:true});
 }
});

test('MainIngress end-to-end /login-google remote callback and loopback auto-completion with redaction and 0 LLM calls',async(t)=>{
 const root=mkdtempSync(join(tmpdir(),'bernard-google-login-e2e-'));
 const tls=generateOAuthTlsCert(root);
 if(!tls){
  rmSync(root,{recursive:true,force:true});
  t.skip('openssl unavailable');
  return;
 }
 const mock=await startMockGoogleOAuthProxy(tls);
 const prevCa=process.env.NODE_EXTRA_CA_CERTS;
 const prevActive=process.env.BERNARD_ACTIVE_PROFILE;
 process.env.NODE_EXTRA_CA_CERTS=tls.cert;
 delete process.env.BERNARD_ACTIVE_PROFILE;

 const state=join(root,'.bernard','agent');
 mkdirSync(join(root,'config','profiles','google-ultra'),{recursive:true});
 mkdirSync(state,{recursive:true});
 writeFileSync(join(root,'config','.env'),`BERNARD_LLM_PROXY="${mock.proxyUrl}"\n`);
 writeFileSync(join(root,'config','profiles','google-ultra','.env'),`BERNARD_LLM_PROXY="${mock.proxyUrl}"\n`);

 const db=new DatabaseSync(join(state,'tasks.sqlite'));
 installTeamMessaging(db);
 const runner=new SpyRunner();
 const delivered:{route:string;message:string}[]=[];
 const ingress=new MainIngress({
  db,root,token,project:'synthetic',
  routes:[{channel:'feishu:owner',origin:'feishu:owner'},{channel:'webchat:bernard',origin:'webchat:bernard',delivery:'catalog'}],
  runner,
  prepare:()=>{},
  deliver:async(route,message)=>{delivered.push({route,message});},
 });
 const controller=createGoogleLoginController({
  root,state,
  onAsyncOutcome:notice=>{ingress.publishGoogleLoginOutcome(notice);},
 });
 ingress.setGoogleLoginController(controller);

 const socketPath=join(root,'broker.sock');
 const server=createNetServer(s=>{
  const first=createInterface({input:s});
  first.once('line',line=>{first.close();ingress.attach(s,JSON.parse(line));});
 });
 await new Promise<void>(r=>server.listen(socketPath,r));

 const openPeer=async(channel:string,deferred=false)=>{
  const s=createConnection(socketPath);
  const frames:Frame[]=[];
  createInterface({input:s}).on('line',line=>frames.push(JSON.parse(line)));
  await new Promise<void>(r=>s.once('connect',r));
  s.write(JSON.stringify({op:'conversation',version:1,project:'synthetic',channel,token,...(deferred?{delivery:'deferred'}:{})})+'\n');
  await wait(()=>frames.length>0);
  frames.length=0;
  return {
   frames,
   send:(id:string,text:string,requestId?:string)=>s.write(JSON.stringify({id,method:'submit',params:{text,...(requestId?{request_id:requestId}:{})}})+'\n'),
   close:()=>s.destroy(),
  };
 };

 const feishu=await openPeer('feishu:owner',true);
 try{
  // 1. Start remote login for google-ultra profile via deferred IM channel.
  feishu.send('cmd-1','/login-google google-ultra');
  await wait(()=>delivered.length===1);
  assert.equal(runner.calls.length,0,'must not invoke main LLM');
  const startReply=delivered[0].message;
  const authUrlMatch=startReply.match(/https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?\S+/);
  assert(authUrlMatch,'expected authorize URL');
  const authUrl=new URL(authUrlMatch[0]);
  const redirectUri=authUrl.searchParams.get('redirect_uri')!;
  const oauthState=authUrl.searchParams.get('state')!;
  const nonce=authUrl.searchParams.get('nonce')!;
  mock.setExpectedNonce(nonce);

  // 2. Submit remote callback URL (wrapped in angle brackets like IM auto-links).
  const callbackReqId=randomUUID();
  const callbackMsg=`/login-google <${redirectUri}?state=${oauthState}&code=synthetic-remote-code-999>`;
  feishu.send('cmd-2',callbackMsg,callbackReqId);
  await wait(()=>delivered.length===2);
  assert.equal(runner.calls.length,0,'callback must not invoke main LLM');
  assert.match(delivered[1].message,/Google AI Ultra 登录成功/);
  assert.match(delivered[1].message,/google-ultra/);
  assert.doesNotMatch(delivered[1].message,/synthetic-ultra-access-secret|synthetic-ultra-refresh-secret|synthetic-remote-code-999/);

  // 3. Verify main_turns redacted the callback URL and never persisted the raw code/state.
  const storedTurn=db.prepare('SELECT payload,result FROM main_turns WHERE id=?').get(callbackReqId) as any;
  assert(storedTurn,'expected main_turns record');
  const storedPayload=JSON.parse(String(storedTurn.payload));
  assert.equal(storedPayload.message,GOOGLE_LOGIN_REDACTED_MESSAGE);
  assert.doesNotMatch(String(storedTurn.payload),/synthetic-remote-code-999/);
  assert.doesNotMatch(String(storedTurn.result),/synthetic-remote-code-999/);

  // 4. Verify request_id idempotency works for identical callback and rejects mutated callback.
  const beforeFrames=feishu.frames.length;
  feishu.send('cmd-2-dup',callbackMsg,callbackReqId);
  await wait(()=>feishu.frames.length>beforeFrames);
  assert.equal(feishu.frames.at(-1)?.ok,true);
  assert.equal(feishu.frames.at(-1)?.data?.duplicate,true);

  const beforeMut=feishu.frames.length;
  feishu.send('cmd-2-mut',`/login-google ${redirectUri}?state=${oauthState}&code=other-code`,callbackReqId);
  await wait(()=>feishu.frames.length>beforeMut);
  assert.equal(feishu.frames.at(-1)?.ok,false);
  assert.equal(feishu.frames.at(-1)?.error,'main_request_payload_changed');

  // 5. Verify profile-isolated auth.json was written cleanly and base was untouched.
  const ultraAuthPath=join(root,'.bernard','pi','profiles','google-ultra','auth.json');
  const baseAuthPath=join(root,'.bernard','pi','profiles','base','auth.json');
  assert.equal(existsSync(ultraAuthPath),true);
  assert.equal(existsSync(baseAuthPath),false);
  assert.equal(lstatSync(ultraAuthPath).mode&0o777,0o600);
  const ultraAuth=JSON.parse(readFileSync(ultraAuthPath,'utf8'));
  assert.equal(ultraAuth['google-ai-ultra']?.access,'synthetic-ultra-access-secret');
  assert.equal(ultraAuth['google-ai-ultra']?.refresh,'synthetic-ultra-refresh-secret');
  assert.equal(mock.getTokenCalls(),1);
  assert(mock.getTunneled()>=1,'expected token exchange over BERNARD_LLM_PROXY');

  // 6. Verify /login-google status google-ultra reports logged-in without exposing secrets.
  feishu.send('cmd-3','/login-google status google-ultra');
  await wait(()=>delivered.length===3);
  assert.match(delivered[2].message,/已登录/);
  assert.doesNotMatch(delivered[2].message,/synthetic-ultra-access-secret|synthetic-ultra-refresh-secret/);

  // 7. Verify same-machine loopback callback automatically completes and pushes async outcome notice.
  feishu.send('cmd-4','/login-google');
  await wait(()=>delivered.length===4);
  const baseAuthUrlMatch=delivered[3].message.match(/https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?\S+/);
  assert(baseAuthUrlMatch,'expected base authorize URL');
  const baseAuthUrl=new URL(baseAuthUrlMatch[0]);
  const baseRedirectUri=baseAuthUrl.searchParams.get('redirect_uri')!;
  const baseState=baseAuthUrl.searchParams.get('state')!;
  mock.setExpectedNonce(baseAuthUrl.searchParams.get('nonce')!);

  const loopbackRes=await fetch(`${baseRedirectUri}?state=${encodeURIComponent(baseState)}&code=synthetic-loopback-code-777`);
  assert.equal(loopbackRes.status,200);
  await wait(()=>delivered.length===5);
  assert.match(delivered[4].message,/通过本机回调完成/);
  assert.equal(existsSync(baseAuthPath),true);
  assert.equal(mock.getTokenCalls(),2);
  assert.equal(runner.calls.length,0,'entire flow must use 0 LLM calls');

  // 8. Verify internal:main is NOT intercepted by /login-google.
  const internal=await openPeer('internal:main',false);
  try{
   const internalFramesBefore=internal.frames.length;
   internal.send('cmd-internal','/login-google status');
   await wait(()=>runner.calls.length===1&&internal.frames.length>internalFramesBefore);
   assert.equal(runner.calls.length,1,'internal:main must fall through without slash-command interception');
  }finally{
   internal.close();
  }
 }finally{
  feishu.close();
  await controller.close();
  await ingress.close();
  await new Promise<void>(r=>server.close(()=>r()));
  db.close();
  await mock.close();
  if(prevCa===undefined)delete process.env.NODE_EXTRA_CA_CERTS;else process.env.NODE_EXTRA_CA_CERTS=prevCa;
  if(prevActive===undefined)delete process.env.BERNARD_ACTIVE_PROFILE;else process.env.BERNARD_ACTIVE_PROFILE=prevActive;
  rmSync(root,{recursive:true,force:true});
 }
});
