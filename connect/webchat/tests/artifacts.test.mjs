import {mockMainPublication} from '../../../core/agent/tests/mock-main-publication.ts';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {get as httpGet} from 'node:http';
import {request as httpsRequest} from 'node:https';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';
import {DatabaseSync} from 'node:sqlite';
import {TaskStore} from '../../../core/agent/src/store.ts';
import {MainIngress} from '../../../core/agent/runtime/main-ingress.ts';
import {BranchReportHost} from '../../../core/agent/runtime/branch-reports.ts';
import {digest} from '../../../core/agent/runtime/team-messages.ts';
import {Artifacts} from '../../../core/agent/runtime/artifacts.ts';
import {HTML_LIMITS,freezeHtml} from '../../../core/agent/runtime/artifact-html.mjs';
import {publicationDigest,readPublishedArtifact} from '../../../core/agent/runtime/artifact-reader.mjs';
import {createCatalog} from '../lib/catalog.mjs';
import {createBrokerClient} from '../lib/broker-client.mjs';
import {createWebchatServer} from '../lib/server.mjs';
import {createHtmlPreview} from '../lib/html-preview.mjs';
import {staticHtml} from '../lib/static-artifact.mjs';

const origin={role:'front',project:'bernard',channel:'webchat:bernard'};
const token='synthetic-artifact-webchat-access-123456';
const ingressToken='synthetic-artifact-ingress-token-123456';
const icon=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/2QAAAAASUVORK5CYII=','base64');
const site={format:'html',title:'Fixture book',summary:'A public, synthetic book.',entry:'pages/home.html',files:[
 {path:'pages/home.html',content:'<!doctype html><link rel="stylesheet" href="../theme.css"><button>Read</button><output></output><img src="../figures/cover.png"><script type="module" src="../scripts/main.mjs"></script>'},
 {path:'scripts/main.mjs',content:'import {label} from "./labels.mjs"; const data=await (await fetch("../data.json")).json(); document.querySelector("button").onclick=()=>{document.querySelector("output").value=label+data.pages;};'},
 {path:'scripts/labels.mjs',content:'export const label="Pages: ";'},
 {path:'theme.css',content:'button { font-weight: 700; }'},
 {path:'data.json',content:'{"pages":24}'},
 {path:'figures/cover.png',base64:icon.toString('base64')},
]};
const single={format:'html',title:'Single page',summary:'Public fixture',content:'<!doctype html><p>Standalone fixture</p>'};
function run(cmd,args){const result=spawnSync(cmd,args,{encoding:'buffer'});assert.equal(result.status,0,result.error?.message||String(result.stderr));return result.stdout;}
function certificate(root){
 const key=join(root,'fixture-key.pem'),cert=join(root,'fixture-cert.pem'),domain='bernard-fixture.ck';
 run('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=Synthetic Preview Only',
  '-addext','subjectAltName=DNS:*.'+domain,'-keyout',key,'-out',cert]);
 return {domain,key:readFileSync(key),cert:readFileSync(cert)};
}
function fixtureRequest(options,launch,path,headers={},body){
 const url=new URL(launch.action);
 return new Promise((resolve,reject)=>{
  const req=httpsRequest({host:'127.0.0.1',port:url.port,servername:url.hostname,path,method:body?'POST':'GET',ca:options.cert,
   headers:{host:url.host,...headers,...(body?{'content-type':'application/x-www-form-urlencoded','content-length':Buffer.byteLength(body)}:{})}},res=>{
    const chunks=[];res.on('data',b=>chunks.push(b));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,bytes:Buffer.concat(chunks)}));
   });req.on('error',reject);req.end(body);
 });
}
async function listen(server,target){await new Promise((resolve,reject)=>{server.once('error',reject);if(typeof target==='string')server.listen(target,resolve);else server.listen(0,'127.0.0.1',resolve);});}
async function wait(check){const end=Date.now()+5000;while(!check()){if(Date.now()>end)throw Error('synthetic artifact timeout');await delay(10);}}

// Legacy catalog fixtures can open the old schema before the broker adds the format column.
test('legacy Markdown format and byte content survive the additive broker migration',()=>{
 const db=new DatabaseSync(':memory:');
 try{
  new Artifacts(db);db.exec('ALTER TABLE artifact_versions DROP COLUMN format; ALTER TABLE artifact_publications DROP COLUMN content_digest');
  const id=randomUUID();
  db.prepare('INSERT INTO artifacts(artifact_id,work_id,work_title,origin) VALUES(?,?,?,?)').run(id,'test','test',JSON.stringify(origin));
  db.prepare('INSERT INTO artifact_versions(artifact_id,title,summary,content) VALUES(?,?,?,?)').run(id,'Markdown','summary','# Legacy\n');
  db.prepare('INSERT INTO artifact_publications(artifact_id,context_id) VALUES(?,?)').run(id,'legacy');
  const value={title:'Markdown',summary:'summary',content:'# Legacy\n'};
  db.prepare('INSERT INTO artifact_calls(producer_key,fingerprint,artifact_id) VALUES(?,?,?)').run('legacy',digest({work:'test',producer:'',taskRevision:0,value}),id);
  const old=readPublishedArtifact(db,id,1);assert.equal(old.content,'# Legacy\n');assert.equal(old.format,undefined);
  new Artifacts(db);assert.deepEqual(readPublishedArtifact(db,id,1),old);
  db.prepare('UPDATE artifact_versions SET content=? WHERE artifact_id=?').run('changed',id);
  assert.equal(readPublishedArtifact(db,id,1),null);
 }finally{db.close();}
});

test('static projection keeps structural text, never attributes, and bounds markup and depth',async()=>{
 const content='<h1 style="color: red">Heading</h1><p><a href="/not-requested">linked &amp; readable</a></p><ol><li>Item</li></ol>'+
  '<table><tbody><tr><th>Column</th><td><code>&lt;sample&gt;</code></td></tr></tbody></table><img src="/not-requested">'+
  '<script>fixture is not shown</script><style>fixture is not shown</style><form action="/not-requested"><button>submit</button></form>';
 const result=await staticHtml(freezeHtml({content}));
 assert.equal(result.limited,true);
 assert.equal(result.nodes[0].tag,'h1');
 const serialized=JSON.stringify(result);
 for(const text of ['Heading','linked & readable','Item','Column','<sample>'])assert.ok(serialized.includes(text));
 assert.doesNotMatch(serialized,/not-requested|color: red|fixture is not shown|submit/);
 for(const over of ['<div>'.repeat(51)+'too deep','<hr>'.repeat(4097)+'too many','<script>no visible content</script>'])
   assert.deepEqual(await staticHtml(freezeHtml({content:over})),{nodes:[],limited:true});
});

test('invalid static packages are refused before any bytes can be saved',()=>{
 const entry={path:'index.html',content:'<p>Fixture</p>'};
 for(const [files,error] of [
  [[{path:'legal.css',content:''}],/entry_required/],
  [[entry,{path:'/photos/cover.png',base64:''}],/invalid_path/],
  [[entry,{path:'images/../cover.png',base64:''}],/invalid_path/],
  [[entry,{...entry,path:'INDEX.HTML'}],/duplicate_path/],
  [[entry,{path:'report.exe',base64:''}],/unsupported_type/],
  [[entry,{path:'photos/frame.png',base64:'not base64'}],/invalid_base64/],
  [[entry,{path:'photos/frame.png',base64:Buffer.alloc(HTML_LIMITS.bytes).toString('base64')}],/byte_limit/],
  [[entry,...Array.from({length:HTML_LIMITS.files},(_,i)=>({path:`data/${i}.json`,content:'{}'}))],/file_limit/],
 ])assert.throws(()=>freezeHtml({files}),error);
 assert.equal(freezeHtml(single).entry,'index.html');
});

test('main and branch review freeze HTML bytes for authenticated downloads and disposable TLS previews',async()=>{
 const root=mkdtempSync(join(tmpdir(),'bernard-html-'));
 const agent=join(root,'.bernard/agent');mkdirSync(agent,{recursive:true});
 const store=new TaskStore(join(agent,'tasks.sqlite'),root,join(root,'branch')),db=store.db;
 db.exec('PRAGMA journal_mode=WAL');
 const branch=new BranchReportHost(store,{cwd:root,stateRoot:agent});
 const subject='a'.repeat(64);let binding,next=()=>{},prompt;
 const ingress=new MainIngress({db,root,token:ingressToken,project:origin.project,routes:[{channel:origin.channel,origin:origin.channel,delivery:'catalog'}],
  webInput:{authority:()=>({subject})},validatePrompt:id=>({ok:true,session_id:'fixture-main',turn_id:id}),prepare:(_route,_prompt,info)=>{binding=info.execution;},
  runner:{async state(){return {};},async close(){},async control(){return {};},async run(command,event){
   prompt=command.message;event({type:'agent_start'});ingress.beginExecution(binding);
   const run=next;next=()=>{};await run();return mockMainPublication(ingress,binding,'合成公开产物说明。');
  }},deliver:async()=>{throw Error('No external delivery in fixture');}});
 const socket=join(agent,'broker.sock'),native=createServer(peer=>{peer.on('error',()=>{});const first=createInterface({input:peer});first.once('line',line=>{first.close();ingress.attach(peer,JSON.parse(line));});});
 const tls=certificate(root);let app,preview;
 const loadConfig=()=>({project:origin.project,channel:origin.channel,broker_socket:socket,ingress_token:ingressToken});
 async function start(enabled){
  const catalog=createCatalog(root,{attachmentSubject:subject});
  if(enabled){preview=createHtmlPreview({catalog,...tls,port:0,lifetime:4000});await preview.start();}
  app=createWebchatServer({catalog,attachmentSubject:subject,preview,localHtmlPreview:enabled,sender:createBrokerClient({loadConfig,retryMs:10}),token,instanceId:'artifact-fixture'});
  await listen(app.server);
  const url=`http://127.0.0.1:${app.server.address().port}`;
  const login=async()=>{
   const response=await fetch(url+'/api/login',{method:'POST',headers:{origin:url,'content-type':'application/json'},body:JSON.stringify({token})});
   assert.equal(response.status,200);return response.headers.get('set-cookie').split(';')[0];
  };
  const cookie=await login();
  const request=(path,value,session=cookie)=>fetch(url+path,{headers:{cookie:session,origin:url,...(value?{'content-type':'application/json'}:{})},
    ...(value?{method:'POST',body:JSON.stringify(value)}:{})});
  const get=async path=>{const response=await request(path);assert.equal(response.status,200);return response.json();};
  const submit=async(text,readingContext,{fails=false}={})=>{
   const id=randomUUID(),response=await request('/api/messages',{id,text,readingContext});assert.equal(response.status,200);
   await wait(()=>{
    const turn=db.prepare('SELECT approved,status FROM main_turns WHERE id=?').get(id);
    return fails?turn?.status==='failed':Number(turn?.approved)>0;
   });return id;
  };
  return {url,cookie,request,login,get,submit};
 }
 const save=(candidate,key)=>ingress.artifactTool(binding,{op:'save',...candidate},key);
 const read=(receipt,path)=>ingress.artifactTool(binding,{op:'read',artifact_id:receipt.id,revision:receipt.revision,path},'read');
 const publish=(...receipts)=>ingress.stageActions(binding,{artifact_publications:receipts.map(({id,revision})=>({artifact_id:id,revision}))});
 const ref=receipt=>`/api/artifacts/${receipt.id}`;
 const pinned=(receipt,action='')=>`${ref(receipt)}${action}?revision=${receipt.revision}`;
 const localPath=({id,revision})=>`/api/artifact-preview?id=${id}`+(revision===undefined?'':`&revision=${revision}`);
 const iframeHeaders={'sec-fetch-dest':'iframe','sec-fetch-mode':'navigate','sec-fetch-site':'same-origin'};
 const localEntry=(browser,receipt,session=browser.cookie)=>new Promise((resolve,reject)=>{
  httpGet(browser.url+localPath(receipt),{headers:{cookie:session,...iframeHeaders}},res=>{
   const chunks=[];res.on('data',chunk=>chunks.push(chunk));res.on('error',reject);
   res.on('end',()=>resolve(new Response(Buffer.concat(chunks),{status:res.statusCode,headers:res.headers})));
  }).on('error',reject);
 });
 const permit=Object.freeze({acknowledgePublic:true,mode:'embed'});
 let md,one,oneUpdated,multi,updated;
 const updatedContent='<!doctype html><p>Standalone fixture (new revision)</p>';
 try{
  await listen(native,socket);
  let browser=await start(false);
  next=()=>{
   md=save({title:'Legacy note',summary:'Markdown',content:'# Notes\n'},'md');
   one=save(single,'html');assert.equal(read(one).content,single.content);
   assert.equal(one.published,false);publish(md,one);
  };
  const parent=await browser.submit('create Markdown and HTML');
  assert.equal((await browser.get(pinned(md))).artifact.content,'# Notes\n');
  const mdFile=await browser.request(pinned(md,'/download'));
  assert.equal(mdFile.headers.get('content-type'),'text/markdown; charset=utf-8');
  assert.equal(mdFile.headers.get('content-disposition'),`attachment; filename="${md.id}-r${md.revision}.md"`);
  assert.equal(await mdFile.text(),'# Notes\n');
  const disabled=(await browser.get(pinned(one))).artifact;
  assert.equal(disabled.preview,'disabled');assert.equal(disabled.localPreview,false);assert.equal(disabled.content,undefined);
  assert.deepEqual(disabled.staticBody,{nodes:[{tag:'p',children:['Standalone fixture']}],limited:false});
  assert.equal((await localEntry(browser,one)).status,403);
  assert.equal((await browser.request(pinned(one,'/preview'),permit)).status,403);
  const htmlFile=await browser.request(pinned(one,'/download'));
  assert.equal(htmlFile.headers.get('content-type'),'application/octet-stream');
  assert.equal(htmlFile.headers.get('content-disposition'),`attachment; filename="${one.id}-r${one.revision}.html"`);
  assert.equal(await htmlFile.text(),single.content);

  const [job]=store.dispatch([{op:'start',title:'Fixture branch',instruction:'Prepare a synthetic static site.',executor:'pi'}]);
  db.prepare('INSERT INTO execution_tasks(context_id,task_id,revision) VALUES(?,?,?)').run(parent,job.id,job.revision);
  store.claim(job.id,job.revision);store.setSession(job.id,'fixture-branch-session');
  db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job.id,JSON.stringify(origin));
  const report=candidate=>({kind:'artifact',message:'Synthetic site ready for review.',background:'Synthetic branch fixture.',candidate});
  const admission=branch.report(job,'fixture-branch-session','candidate-1',report(site));multi=admission.artifact;
  assert.equal(branch.report(job,'fixture-branch-session','candidate-1',report(site)).artifact.id,multi.id);
  updated=branch.report(job,'fixture-branch-session','candidate-2',report({...site,artifact_id:multi.id,expected_revision:1,
   files:site.files.map(f=>f.path==='data.json'?{...f,content:'{"pages":99}'}:f)})).artifact;
  assert.throws(()=>branch.report(job,'fixture-branch-session','stale',report({...site,artifact_id:multi.id,expected_revision:1})),/artifact_revision_conflict/);
  async function review(message,decision){
   next=decision;
   const source=ingress.team.get(message.message_id);
   const plan=ingress.team.acceptPlan(source.message_id,{deliveries:[{target_kind:'main',target_id:'main',message:source.message,background:source.background}],task_actions:[]},'bound',{fixture:true});
   const delivery=db.prepare('SELECT * FROM team_deliveries WHERE plan_id=?').get(plan);
   const {event_id}=ingress.enqueueTeam(delivery,source);
   await wait(()=>Number(db.prepare('SELECT approved FROM main_turns WHERE id=?').get(event_id)?.approved)>0);
  }
  await review(admission,()=>{
   const candidate=read(multi);assert.equal(candidate.files.length,6);assert.equal(candidate.path,site.entry);
   assert.equal(read(multi,'figures/cover.png').base64,icon.toString('base64'));
   publish(multi);
  });
  assert.equal((await browser.request(pinned(updated))).status,404);
  assert.equal((await browser.request(pinned(updated,'/download'))).status,404);
  assert.equal((await browser.get(ref(multi))).artifact.revision,1);
  await browser.submit('Read exact branch version', {artifactId:multi.id,revision:1});
  assert.match(prompt,/BERNARD_READING_CONTEXT/);assert.match(prompt,/"revision":1/);
  assert.equal((await browser.get('/api/artifacts')).artifacts.find(entry=>entry.id===multi.id).format,'html');

  await app.close();app=undefined;browser=await start(true);
  const caps=await browser.get(pinned(multi));assert.equal(caps.artifact.preview,'available');assert.equal(caps.artifact.localPreview,false);
  assert.equal((await browser.get(pinned(one))).artifact.localPreview,true);
  const policy=(await browser.request('/api/session')).headers.get('content-security-policy');
  assert.match(policy,/script-src 'self';/);assert.match(policy,/connect-src 'self';/);
  assert.ok(policy.includes(`; frame-src ${browser.url}/api/artifact-preview https://`));
  assert.equal((await browser.request(localPath(one))).status,403);
  assert.equal((await localEntry(browser,one,'')).status,401);
  assert.equal((await localEntry(browser,{id:one.id,revision:undefined})).status,400);
  assert.equal((await localEntry(browser,{id:one.id,revision:9})).status,404);
  const foreignId=randomUUID();
  db.prepare('INSERT INTO artifacts(artifact_id,work_id,work_title,origin) VALUES(?,?,?,?)').run(foreignId,'foreign-work','Other project',JSON.stringify({...origin,project:'other-project'}));
  db.prepare('INSERT INTO artifact_versions(artifact_id,title,summary,content,format) VALUES(?,?,?,?,?)').run(foreignId,'Foreign fixture','Synthetic',JSON.stringify(freezeHtml(single)),'html');
  const rawVersion=id=>db.prepare('SELECT a.*,v.revision,v.title,v.summary,v.content,v.format,v.task_revision FROM artifacts AS a JOIN artifact_versions AS v USING(artifact_id) WHERE a.artifact_id=?').get(id);
  const recordPublication=id=>db.prepare('INSERT INTO artifact_publications(artifact_id,context_id,content_digest) VALUES(?,?,?)').run(id,'fixture-review',publicationDigest(rawVersion(id)));
  recordPublication(foreignId);
  assert.equal(readPublishedArtifact(db,foreignId,1,'other-project').id,foreignId);
  assert.equal((await localEntry(browser,{id:foreignId,revision:1})).status,404);
  for(const action of ['', '/access','/download'])assert.equal((await browser.request(pinned({id:foreignId,revision:1},action))).status,404);
  assert.equal((await browser.request('/api/messages',{id:randomUUID(),text:'Foreign project',readingContext:{artifactId:foreignId,revision:1}})).status,404);
  assert.ok(!(await browser.get('/api/artifacts')).artifacts.some(row=>row.id===foreignId));
  const unknown={id:randomUUID(),revision:1},foreignBytes='verified synthetic unsupported bytes';
  db.prepare('INSERT INTO artifacts(artifact_id,work_id,work_title,origin) VALUES(?,?,?,?)').run(unknown.id,'future-work','Synthetic future format',JSON.stringify(origin));
  db.prepare('INSERT INTO artifact_versions(artifact_id,title,summary,content,format) VALUES(?,?,?,?,?)').run(unknown.id,'Future fixture','Synthetic',foreignBytes,'future-format');
  recordPublication(unknown.id);
  const unknownBody=(await browser.get(pinned(unknown))).artifact;
  assert.equal(unknownBody.format,'unknown');assert.equal(unknownBody.content,undefined);
  const unknownDownload=await browser.request(pinned(unknown,'/download'));
  assert.equal(unknownDownload.headers.get('content-type'),'application/octet-stream');assert.equal(await unknownDownload.text(),foreignBytes);
  assert.equal((await localEntry(browser,md)).status,403);
  assert.equal((await localEntry(browser,multi)).status,403);
  next=()=>{oneUpdated=save({...single,artifact_id:one.id,expected_revision:1,content:updatedContent},'update-html');};
  await browser.submit('Stage a new standalone version');
  assert.equal((await localEntry(browser,oneUpdated)).status,404);
  const localFrame=await localEntry(browser,one);
  assert.equal(localFrame.status,200);assert.equal(await localFrame.text(),single.content);
  assert.equal(localFrame.headers.get('cache-control'),'no-store');
  assert.equal(localFrame.headers.get('set-cookie'),null);
  assert.match(localFrame.headers.get('content-security-policy'),/frame-ancestors 'self'; sandbox allow-scripts$/);
  assert.match(localFrame.headers.get('content-security-policy'),/^default-src 'none';/);
  next=()=>publish(oneUpdated);
  await browser.submit('Approve the new standalone version');
  assert.equal((await browser.get(ref(one))).artifact.revision,2);
  assert.equal(await (await localEntry(browser,oneUpdated)).text(),updatedContent);
  assert.equal(await (await localEntry(browser,one)).text(),single.content);
  assert.equal((await browser.request(pinned(updated,'/preview'),permit)).status,404);
  assert.equal((await browser.request(pinned(multi,'/preview'),{...permit,acknowledgePublic:false})).status,403);
  assert.equal((await browser.request(pinned(multi,'/preview'),permit,'')).status,401);
  const grant=await (await browser.request(pinned(multi,'/preview'),permit)).json();
  const launchPath=new URL(grant.action).pathname,code='code='+grant.code;
  assert.equal(new URL(grant.action).search,'');
  const callbacks=`/preview/${grant.id}`;
  assert.equal((await browser.request(pinned(multi,callbacks),undefined,await browser.login())).status,404);
  const entryPath='/'+site.entry;
  assert.equal((await fixtureRequest(tls,grant,entryPath)).status,404);
  const boot=await fixtureRequest(tls,grant,launchPath,{origin:browser.url},code);
  assert.equal(boot.status,303);assert.equal(boot.headers.location,entryPath);
  assert.match(boot.headers['set-cookie'][0],/HttpOnly; Secure; Path=\/; SameSite=None; Partitioned/);
  const session={cookie:boot.headers['set-cookie'][0].split(';')[0]};
  assert.equal((await fixtureRequest(tls,grant,launchPath,{origin:browser.url},code)).status,404);
  assert.equal((await browser.get(pinned(multi,callbacks))).state,'waiting');
  const entry=await fixtureRequest(tls,grant,entryPath,session);
  assert.equal(entry.status,200);assert.equal(entry.headers['content-security-policy'],`frame-ancestors ${browser.url}`);
  assert.equal(entry.bytes.toString(),site.files[0].content);
  assert.equal((await browser.get(pinned(multi,callbacks))).state,'served');
  for(const file of site.files){
   const resource=await fixtureRequest(tls,grant,'/'+file.path+'?version=fixture',session);
   assert.equal(resource.status,200);assert.deepEqual(resource.bytes,file.base64?Buffer.from(file.base64,'base64'):Buffer.from(file.content));
  }
  assert.match((await fixtureRequest(tls,grant,'/scripts/main.mjs',session)).headers['content-type'],/^text\/javascript/);
  assert.equal((await fixtureRequest(tls,grant,'/data.json')).status,404);
  assert.equal((await fixtureRequest(tls,grant,'/unknown.json',session)).status,404);
  const download=await browser.request(pinned(multi,'/download'));assert.equal(download.headers.get('content-type'),'application/zip');
  assert.equal(download.headers.get('content-disposition'),`attachment; filename="${multi.id}-r${multi.revision}.zip"`);
  const zip=join(root,'fixture.zip');writeFileSync(zip,Buffer.from(await download.arrayBuffer()));
  const names=run('unzip',['-Z1',zip]).toString().trim().split('\n');assert.deepEqual(names,site.files.map(f=>f.path).sort());
  for(const file of site.files)assert.deepEqual(run('unzip',['-p',zip,file.path]),file.base64?Buffer.from(file.base64,'base64'):Buffer.from(file.content));

  const rootEntry=await fixtureRequest(tls,grant,'/',session);
  assert.equal(rootEntry.status,302);assert.equal(rootEntry.headers.location,entryPath);
  next=()=>{publish(updated);throw Error('Synthetic abort after staging publication');};
  await browser.submit('Stage branch update in a turn that fails',undefined,{fails:true});
  assert.equal((await browser.request(pinned(updated,'/preview'),permit)).status,404);
  assert.equal((await browser.request(pinned(updated,'/download'))).status,404);
  next=()=>{assert.equal(read(updated,'data.json').content,'{"pages":99}');publish(updated);};
  await browser.submit('Approve reviewed v2');
  assert.equal((await browser.get(ref(multi))).artifact.revision,2);
  assert.equal((await fixtureRequest(tls,grant,'/data.json',session)).bytes.toString(),'{"pages":24}');
  const page=await (await browser.request(pinned(updated,'/preview'),{...permit,mode:'page'})).json();
  assert.notEqual(new URL(page.action).origin,new URL(grant.action).origin);
  const opened=await fixtureRequest(tls,page,new URL(page.action).pathname,{origin:browser.url},'code='+page.code);
  assert.equal(opened.status,303);assert.match(opened.headers['set-cookie'][0],/SameSite=Lax/);assert.doesNotMatch(opened.headers['set-cookie'][0],/Partitioned/);
  const pageSession={cookie:opened.headers['set-cookie'][0].split(';')[0]};
  assert.equal((await fixtureRequest(tls,page,'/data.json',session)).status,404);
  const standalone=await fixtureRequest(tls,page,opened.headers.location,pageSession);
  assert.equal(standalone.headers['cross-origin-opener-policy'],'same-origin');
  assert.equal(standalone.headers['content-security-policy'],"frame-ancestors 'none'");
  assert.equal((await fixtureRequest(tls,page,'/data.json',pageSession)).bytes.toString(),'{"pages":99}');

  const boundary=await (await browser.request(pinned(one,'/preview'),{...permit,mode:'page'})).json();
  const boundaryBoot=await fixtureRequest(tls,boundary,new URL(boundary.action).pathname,{origin:browser.url},'code='+boundary.code);
  const browserAcceptedParentCookie=boundaryBoot.headers['set-cookie'].map(c=>c.split(';')[0]).join('; ');
  assert.equal((await fixtureRequest(tls,boundary,boundaryBoot.headers.location,{cookie:browserAcceptedParentCookie})).status,403);
  assert.equal((await browser.get(pinned(one,`/preview/${boundary.id}`))).state,'unsafe');

  await delay(4050);
  assert.equal((await fixtureRequest(tls,page,'/data.json',pageSession)).status,404);
  const live=await (await browser.request(pinned(one,'/preview'),permit)).json();
  const liveBoot=await fixtureRequest(tls,live,new URL(live.action).pathname,{origin:browser.url},'code='+live.code);
  assert.equal(liveBoot.status,303);
  const withdraw={artifact_id:one.id,revision:one.revision};
  next=()=>assert.throws(()=>ingress.stageActions(binding,{artifact_withdrawal:withdraw}),/artifact_work_denied/);
  await browser.submit('Quoted example only: /撤回方案 '+one.id+' '+one.revision);
  assert.equal((await browser.request(pinned(one,'/access'))).status,200);
  next=()=>ingress.stageActions(binding,{artifact_withdrawal:withdraw});
  await browser.submit(`/撤回方案 ${one.id} ${one.revision}`);
  for(const action of ['', '/access','/download'])assert.equal((await browser.request(pinned(one,action))).status,404);
  assert.equal((await browser.request('/api/messages',{id:randomUUID(),text:'Not accepted',readingContext:{artifactId:one.id,revision:one.revision}})).status,404);
  assert.ok(!(await browser.get('/api/artifacts')).artifacts.some(row=>row.id===one.id&&row.revision===one.revision));
  assert.equal((await fixtureRequest(tls,live,liveBoot.headers.location,{cookie:liveBoot.headers['set-cookie'][0].split(';')[0]})).status,404);
  next=()=>assert.throws(()=>publish(one),/artifact_withdrawn/);
  await browser.submit('Do not republish the withdrawn version');
  const updateRow=db.prepare('SELECT content FROM artifact_versions WHERE artifact_id=? AND revision=?').get(updated.id,updated.revision);
  const changed=freezeHtml({...site,files:site.files.map(file=>file.path==='data.json'?{...file,content:'{"pages":100}'}:file)});
  db.prepare('UPDATE artifact_versions SET content=? WHERE artifact_id=? AND revision=?').run(JSON.stringify(changed),updated.id,updated.revision);
  for(const action of ['', '/access','/download'])assert.equal((await browser.request(pinned(updated,action))).status,404);
  assert.equal((await browser.request('/api/messages',{id:randomUUID(),text:'Changed package not accepted',readingContext:{artifactId:updated.id,revision:updated.revision}})).status,404);
  assert.equal((await browser.request(pinned(multi))).status,200);
  assert.equal((await browser.get(ref(multi))).artifact.revision,multi.revision);
  const legacyDownload=await browser.request(ref(multi)+'/download');
  assert.equal(new URL(legacyDownload.url).search,`?revision=${multi.revision}`);
  db.prepare('UPDATE artifact_versions SET content=? WHERE artifact_id=? AND revision=?').run(updateRow.content,updated.id,updated.revision);
  assert.equal((await browser.request('/api/logout',{})).status,200);
  assert.equal((await localEntry(browser,one)).status,401);
  assert.equal((await fixtureRequest(tls,live,liveBoot.headers.location,{cookie:liveBoot.headers['set-cookie'][0].split(';')[0]})).status,404);
  const nextSession=await browser.login(),database=join(agent,'tasks.sqlite');
  renameSync(database,database+'.displaced');
  try{
   for(const path of ['/api/artifacts',pinned(multi),pinned(multi,'/access'),pinned(multi,'/download')]){
    const response=await browser.request(path,undefined,nextSession);
    assert.ok([403,409,503].includes(response.status));assert.ok(!(await response.text()).includes(site.title));
   }
   const response=await browser.request('/api/messages',{id:randomUUID(),text:'Ledger unavailable',readingContext:{artifactId:multi.id,revision:1}},nextSession);
   assert.ok([403,409,503].includes(response.status));
  }finally{renameSync(database+'.displaced',database);}
 }finally{await app?.close();await ingress.close();await new Promise(resolve=>native.close(resolve));db.close();}
});
