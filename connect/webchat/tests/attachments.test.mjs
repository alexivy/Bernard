import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {existsSync,readdirSync,utimesSync,appendFileSync} from 'node:fs';
import {join} from 'node:path';
import {PhotonImage} from '@silvia-odwyer/photon-node';
import {attachmentFixture,until} from '../fixtures/attachments.mjs';
import {webInputBody} from '../frontend/attachment-wire.mjs';
import {createChatClient} from '../frontend/client.mjs';

function images(){
  const raster=new PhotonImage(Uint8Array.from({length:16*12*4},(_,index)=>index%4===3?255:(index%12<4?50:220)),16,12);
  try{return [new File([raster.get_bytes()],'截图.png'),new File([raster.get_bytes_jpeg(90)],'照片.jpg')];}
  finally{raster.free();}
}
const MiB=1024*1024;
const documentFile=(text,name='notes.md')=>new File([text],name);
const request=(fixture,cookie,path,options={})=>fetch(fixture.base+path,{...options,headers:{cookie,...options.headers}});
const submit=(fixture,cookie,id,text,files,options={})=>request(fixture,cookie,'/api/messages',{
  method:'POST',body:webInputBody({id,text},files),signal:options.signal,headers:{origin:options.origin??fixture.base},
});
const wireHeader=async body=>{const bytes=Buffer.from(await body.arrayBuffer()),size=bytes.readUInt32BE(0);return JSON.parse(bytes.subarray(4,4+size));};

test('attachment wire preserves an exact saved document reading selection',async()=>{
 const readingSelection={kind:'document',documentId:randomUUID(),revision:7,viewMode:'reading'};
 const header=await wireHeader(webInputBody({id:randomUUID(),text:'inspect',readingSelection},[new File(['x'],'note.txt',{type:'text/plain'})]));
 assert.deepEqual(header.readingSelection,readingSelection);
});
const row=(fixture,id)=>fixture.db.prepare('SELECT * FROM main_turns WHERE id=?').get(id);
const cancel=(fixture,cookie,id)=>request(fixture,cookie,`/api/requests/${id}/cancel`,{
  method:'POST',headers:{origin:fixture.base,'content-type':'application/json'},body:'{}',
});
test('attachment turns use the ordinary main contract and can publish a plan',async t=>{
 let plan;
 const fixture=await attachmentFixture({onOrdinaryTurn({ingress,binding}){
  plan=ingress.artifactTool(binding,{op:'save',title:'Image-backed plan',summary:'',content:'# Image-backed plan'},'image-plan');
  ingress.stageActions(binding,{artifact_publications:[{artifact_id:plan.id,revision:plan.revision}]});
 }});
 t.after(()=>fixture.close());
 const cookie=await fixture.login(),id=randomUUID(),[png]=images(),doc=documentFile('SYNTHETIC DOCUMENT');
 assert.equal((await submit(fixture,cookie,id,'根据附件生成方案',[png,doc])).status,200);
 await until(()=>row(fixture,id)?.status==='delivered');
 assert.equal(fixture.providerCalls.length,0);
 assert.equal(fixture.ordinaryCalls.length,1);
 const [command]=fixture.ordinaryCalls;
 assert.deepEqual(command.images,[{type:'image',data:Buffer.from(await png.arrayBuffer()).toString('base64'),mimeType:'image/png'}]);
 assert.match(command.message,/^\[BERNARD_WEBCHAT_ATTACHMENTS\]/);
 assert.match(command.message,/SYNTHETIC DOCUMENT/);
 assert.match(command.message,/根据附件生成方案\n\[BERNARD_MAIN_DELIVERY\]/);
 assert.ok(plan);
 assert.equal(fixture.catalog.getArtifact(plan.id,plan.revision)?.content,'# Image-backed plan');
 assert.doesNotMatch(row(fixture,id).payload,/SYNTHETIC DOCUMENT|data:image|iVBOR/);
});

test('multiple documents may exceed 4 MiB aggregate while sharing one 12 KiB projection budget',async t=>{
 const fixture=await attachmentFixture();t.after(()=>fixture.close());
 const cookie=await fixture.login(),id=randomUUID();
 const files=[documentFile('A'.repeat(3*MiB),'one.md'),documentFile('B'.repeat(3*MiB),'two.md')];
 assert(files.reduce((total,file)=>total+file.size,0)>4*MiB);
 assert(files.reduce((total,file)=>total+file.size,0)<8*MiB);
 assert.equal((await submit(fixture,cookie,id,'验证每文档和整条预算',files)).status,200);
 await until(()=>row(fixture,id)?.status==='delivered');
 const envelope=JSON.parse(fixture.ordinaryCalls.at(-1).message.split('\n')[1]);
 assert.equal(envelope.items.length,2);
 assert.equal(envelope.items.reduce((total,item)=>total+Buffer.byteLength(item.excerpt),0),12*1024);
 assert(envelope.items.every(item=>item.type==='document'&&item.truncated));
});

test('attachment authorization stays the raw user text when steer admission is disabled',async t=>{
 let observed;
 const fixture=await attachmentFixture({steer:false,onOrdinaryTurn({binding,command}){observed={binding,command};}});t.after(()=>fixture.close());
 const id=randomUUID(),cookie=await fixture.login(),document=documentFile('PROJECTED_PRIVATE_DOCUMENT');
 assert.equal((await submit(fixture,cookie,id,'只按这句授权',[document])).status,200);
 await until(()=>row(fixture,id)?.status==='delivered');
 assert.equal(observed.binding.authorization,'只按这句授权');
 assert.match(observed.command.message,/PROJECTED_PRIVATE_DOCUMENT/);
 assert.notEqual(observed.command.message,observed.binding.authorization);
});

test('internal delivery uses broker prompt evidence even when native image records exceed scan budgets',async t=>{
 const fixture=await attachmentFixture();t.after(()=>fixture.close());
 const id=randomUUID(),cookie=await fixture.login(),[png]=images();
 assert.equal((await submit(fixture,cookie,id,'先处理图片',[png])).status,200);await until(()=>row(fixture,id)?.status==='delivered');
 appendFileSync(join(fixture.root,'.bernard','agent','fixture-main.jsonl'),JSON.stringify({type:'message',id:'oversized-image-record',parentId:null,message:{role:'user',content:[{type:'image',data:'A'.repeat(2*1024*1024+1),mimeType:'image/png'}]}})+'\n');
 const message=fixture.ingress.team.accept({producer_key:'synthetic-large-image-delivery',sender_kind:'broker',origin:{role:'front',project:'bernard',channel:'webchat:bernard'},kind:'notice',background:'合成内部通知',message:'继续处理内部通知',attachments:[]});
 const plan=fixture.ingress.team.acceptPlan(message,{deliveries:[{target_kind:'main',target_id:'main',background:'合成内部通知',message:'继续处理内部通知',attachments:[]}],task_actions:[]},'bound',{});
 const delivery=fixture.db.prepare('SELECT * FROM team_deliveries WHERE plan_id=?').get(plan);
 const accepted=fixture.ingress.enqueueTeam(delivery,fixture.ingress.team.get(message));
 await until(()=>['completed','delivered','suppressed','failed'].includes(String(row(fixture,accepted.event_id)?.status)));
 assert.equal(row(fixture,accepted.event_id).status,'suppressed');
 assert.equal(fixture.db.prepare('SELECT status FROM team_deliveries WHERE delivery_id=?').get(delivery.delivery_id).status,'delivered');
 assert.equal(fixture.db.prepare('SELECT count(*) AS total FROM main_native_receipts WHERE delivery_id=?').get(delivery.delivery_id).total,1);
});

test('a failed attachment turn records the ordinary catalog failure reply',async t=>{
 const fixture=await attachmentFixture({onOrdinaryTurn(){throw Error('synthetic model failure');}});t.after(()=>fixture.close());
 const id=randomUUID(),cookie=await fixture.login(),[png]=images();
 assert.equal((await submit(fixture,cookie,id,'失败路径',[png])).status,200);
 await until(()=>row(fixture,id)?.status==='failed');
 await until(()=>row(fixture,id+':failure')?.status==='delivered');
 const history=await (await request(fixture,cookie,'/api/messages')).json();
 assert.ok(history.messages.some(message=>message.requestId===id+':failure'&&/未能完成/.test(message.text)));
});

test('an attachment steer supersedes an unapproved final seal and preserves its native image block',async t=>{
 const active=Promise.withResolvers(),release=Promise.withResolvers();let rootBinding,calls=0;
 const fixture=await attachmentFixture({steer:true,onOrdinaryTurn:async({ingress,binding})=>{
  if(++calls!==1)return;
  rootBinding=binding;
  ingress.publishPreview(binding,{action:'seal_final',entry:'old-entry',text:'旧草稿',input_version:1});
  active.resolve();await release.promise;
 }});
 const events=[];const unsubscribe=fixture.ingress.activity.subscribe(event=>events.push(event));
 t.after(()=>{release.resolve();unsubscribe();return fixture.close();});
 const cookie=await fixture.login(),root=randomUUID(),append=randomUUID(),[first,second]=images();
 assert.equal((await submit(fixture,cookie,root,'根输入',[first])).status,200);
 await active.promise;
 assert(!JSON.stringify([events,fixture.ingress.activity.snapshot()]).includes('旧草稿'));
 assert.equal((await submit(fixture,cookie,append,'追加图片',[second])).status,200);
 await until(()=>fixture.ingress.activity.snapshot().current?.input_version===2);
 const snapshot=fixture.ingress.activity.snapshot();
 assert.equal(snapshot.current.draft,undefined);
 assert.ok(events.some(event=>event.event==='run.state'&&event.input_version===2));
 const checkpoint=fixture.ingress.steerRequest(rootBinding,'main_steer_checkpoint',{context_version:1});
 assert.equal(checkpoint.batch.version,2);
 assert.deepEqual(checkpoint.batch.content.slice(1),[{type:'image',data:Buffer.from(await second.arrayBuffer()).toString('base64'),mimeType:'image/jpeg'}]);
});

test('a running attachment turn cancels through the ordinary main runner',async t=>{
 let release,startedResolve;
 const started=new Promise(resolve=>{startedResolve=resolve;});
 const held=new Promise(resolve=>{release=resolve;});
 const fixture=await attachmentFixture({onOrdinaryTurn:async()=>{startedResolve();await held;}});t.after(()=>{release();return fixture.close();});
 const id=randomUUID(),cookie=await fixture.login(),[png]=images();
 assert.equal((await submit(fixture,cookie,id,'等待取消',[png])).status,200);
 await started;
 const response=await cancel(fixture,cookie,id);assert.equal(response.status,202,await response.clone().text());
 assert.equal((await response.json()).status,'cancelling');
 release();await until(()=>row(fixture,id)?.status==='cancelled');
 assert.equal(row(fixture,id).error,'main_turn_cancelled');
 assert.equal(fixture.ordinaryCalls.length,1);assert.equal(fixture.providerCalls.length,0);
});

test('a pending attachment cancellation prevents execution and preserves its bound audit asset',async t=>{
 const active=Promise.withResolvers(),release=Promise.withResolvers();let calls=0;
 const fixture=await attachmentFixture({onOrdinaryTurn:async()=>{if(++calls===1){active.resolve();await release.promise;}}});
 t.after(()=>{release.resolve();return fixture.close();});
 const cookie=await fixture.login(),running=randomUUID(),pending=randomUUID(),[first,second]=images();
 assert.equal((await submit(fixture,cookie,running,'占用普通 main',[first])).status,200);await active.promise;
 assert.equal((await submit(fixture,cookie,pending,'取消前不得执行',[second])).status,200);await until(()=>row(fixture,pending)?.status==='pending');
 const payload=JSON.parse(row(fixture,pending).payload);fixture.store.checkBound(payload.webBatch,payload.webParts,0);
 const response=await cancel(fixture,cookie,pending);assert.equal(response.status,200,await response.clone().text());
 assert.equal((await response.json()).status,'cancelled');assert.equal(row(fixture,pending).error,'main_cancelled_before_start');
 fixture.store.checkBound(payload.webBatch,payload.webParts,0);
 release.resolve();await until(()=>row(fixture,running)?.status==='delivered');
 assert.equal(fixture.ordinaryCalls.length,1);assert.equal(fixture.providerCalls.length,0);
});

test('ordered mixed attachments reach the ordinary main contract without entering the ledger body',async t=>{
  const fixture=await attachmentFixture();t.after(()=>fixture.close());
  const cookie=await fixture.login(),id=randomUUID(),[png,jpeg]=images();
  const markdown=documentFile('合成文档\n'+'z'.repeat(15000)+'不应进入模型'),csv=documentFile('a,b\n1,2','table.csv');
  const files=[png,markdown,jpeg,csv];
  const response=await submit(fixture,cookie,id,'查看附件',files);
  assert.equal(response.status,200,await response.clone().text());
  const {message}=await response.json();
  assert.deepEqual(message.attachments.map(({name,mime})=>[name,mime]),[['截图.png','image/png'],['notes.md','text/markdown'],['照片.jpg','image/jpeg'],['table.csv','text/csv']]);
  assert.ok(message.attachments.every(part=>Object.keys(part).sort().join(',')==='index,mime,name,size'));
  await until(()=>row(fixture,id)?.status==='delivered');
  assert.equal(fixture.providerCalls.length,0);
  assert.equal(fixture.ordinaryCalls.length,1);
  const call=fixture.ordinaryCalls[0];
  assert.deepEqual(call.images,[
    {type:'image',data:Buffer.from(await png.arrayBuffer()).toString('base64'),mimeType:'image/png'},
    {type:'image',data:Buffer.from(await jpeg.arrayBuffer()).toString('base64'),mimeType:'image/jpeg'},
  ]);
  const projected=JSON.parse(call.message.split('\n')[1]);
  assert.deepEqual(projected.items.map(item=>item.type),['image','document','image','document']);
  assert.match(projected.items[1].excerpt,/合成文档/);assert.equal(projected.items[1].truncated,true);
  assert.doesNotMatch(projected.items[1].excerpt,/不应进入模型/);assert.equal(projected.items[3].excerpt,'a,b\n1,2');
  assert.equal(fixture.external.length,0);
  const authority=fixture.db.prepare('SELECT status,version FROM main_inputs WHERE input_id=?').get(id);assert.deepEqual({...authority},{status:'root',version:1});
  assert.doesNotMatch(row(fixture,id).payload,/data:image|合成文档|不应进入模型/);
  const status=fixture.ingress.status(id);
  assert.equal(status.kind,'web_attachment');assert.deepEqual(status.team_messages,[]);
  assert.doesNotMatch(String(status.payload),/data:image|合成文档|不应进入模型/);
  const history=await (await request(fixture,cookie,'/api/messages')).json();
  assert.ok(history.messages.some(item=>item.id===id&&item.attachments?.length===4));
  assert.ok(history.messages.some(item=>item.requestId===id&&item.text==='合成文本回复'));
  const imagePath=`/api/requests/${id}/attachments/0`,docPath=`/api/requests/${id}/attachments/1`;
  assert.equal((await request(fixture,'',imagePath)).status,401);
  const preview=await request(fixture,cookie,imagePath);
  assert.equal(preview.headers.get('content-type'),'image/png');assert.match(preview.headers.get('content-disposition'),/^inline/);
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()),Buffer.from(await png.arrayBuffer()));
  const download=await request(fixture,cookie,docPath);
  assert.equal(download.headers.get('content-type'),'application/octet-stream');assert.match(download.headers.get('content-disposition'),/^attachment/);
  assert.equal(await download.text(),await markdown.text());
  const payload=JSON.parse(row(fixture,id).payload);
  fixture.db.prepare('UPDATE main_turns SET payload=? WHERE id=?').run(JSON.stringify({...payload,webSubject:'0'.repeat(64)}),id);
  assert.equal((await request(fixture,cookie,imagePath)).status,404);
  fixture.db.prepare('UPDATE main_turns SET payload=? WHERE id=?').run(JSON.stringify(payload),id);

  const textId=randomUUID();
  const ordinary=await request(fixture,cookie,'/api/messages',{method:'POST',headers:{origin:fixture.base,'content-type':'application/json'},body:JSON.stringify({id:textId,text:'后续纯文本'})});
  assert.equal(ordinary.status,200,await ordinary.clone().text());
  await until(()=>fixture.ordinaryCalls.length===2);
  assert.match(JSON.stringify(fixture.ordinaryCalls[1]),/后续纯文本/);
  assert.doesNotMatch(JSON.stringify(fixture.ordinaryCalls[1]),/截图|合成文档|合成文本回复/);
  assert.equal(fixture.providerCalls.length,0);
});

test('configured provider API does not create a separate attachment model path',async t=>{
  const fixture=await attachmentFixture({api:'openai-responses'});t.after(()=>fixture.close());
  const id=randomUUID(),cookie=await fixture.login(),[png,jpeg]=images();
  assert.equal((await submit(fixture,cookie,id,'',[png,documentFile('SYNTHETIC DOC'),jpeg,documentFile('a,b\n1,2','table.csv')])).status,200);
  await until(()=>row(fixture,id)?.status==='delivered');
  assert.equal(fixture.providerCalls.length,0);assert.equal(fixture.ordinaryCalls.length,1);
  assert.deepEqual(fixture.ordinaryCalls[0].images.map(image=>image.mimeType),['image/png','image/jpeg']);
  const projected=JSON.parse(fixture.ordinaryCalls[0].message.split('\n')[1]);
  assert.equal(projected.items[1].excerpt,'SYNTHETIC DOC');assert.equal(projected.items[3].excerpt,'a,b\n1,2');
});

test('lost acknowledgement reconciles by original ID; duplicates and changed bytes or ordering do not execute',async t=>{
  const abort=new AbortController();let first=true;
  const fixture=await attachmentFixture({historicalDocuments:true,onReceipt:async(_args,receipt)=>{
    if(first&&!receipt.duplicate){first=false;abort.abort();await new Promise(resolve=>setTimeout(resolve,40));}
  }});t.after(()=>fixture.close());
  const cookie=await fixture.login(),id=randomUUID(),one=documentFile('first','first.txt'),two=documentFile('second','second.txt');
  await assert.rejects(submit(fixture,cookie,id,'',[one,two],{signal:abort.signal}),{name:'AbortError'});
  const queried=await request(fixture,cookie,`/api/requests/${id}`);
  assert.equal(queried.status,200);assert.equal((await queried.json()).message.text,'');
  await until(()=>row(fixture,id)?.status==='delivered');
  await new Promise(resolve=>setTimeout(resolve,60));
  assert.equal((await submit(fixture,cookie,id,'',[one,two])).status,200);
  for(const [text,files] of [['modified',[one,two]],['',[two,one]],['',[documentFile('other','first.txt'),two]]]){
    const conflict=await submit(fixture,cookie,id,text,files);assert.equal(conflict.status,409,await conflict.text());
  }
  assert.equal((await request(fixture,cookie,'/api/messages',{method:'POST',headers:{origin:fixture.base,'content-type':'application/json'},body:JSON.stringify({id,text:'ordinary'})})).status,409);
  assert.equal(fixture.providerCalls.length,0);assert.equal(fixture.ordinaryCalls.length,1);
});

test('disabled, wrong origin and invalid format reject while valid mixed input reaches main',async t=>{
  const disabled=await attachmentFixture({enabled:false});t.after(()=>disabled.close());
  const cookie=await disabled.login(),file=documentFile('synthetic');
  const unavailable=await submit(disabled,cookie,randomUUID(),'', [file]);
  assert.equal(unavailable.status,403,await unavailable.text());
  assert.equal(existsSync(join(disabled.root,'.bernard','agent','webchat-input')),false);
  const fixture=await attachmentFixture();t.after(()=>fixture.close());
  const readyCookie=await fixture.login(),[png]=images();
  const cases=[
    [403,[file],{origin:'http://127.0.0.1:1'}],
    [422,[file,new File([Uint8Array.of(255,254)],'invalid.txt')],{}],
  ];
  for(const [status,files,options] of cases){
    const id=randomUUID(),rejection=await submit(fixture,readyCookie,id,'must not run',files,options);
    assert.equal(rejection.status,status,await rejection.text());assert.equal(row(fixture,id),undefined);
  }
  const accepted=randomUUID();assert.equal((await submit(fixture,readyCookie,accepted,'run normally',[file,png])).status,200);
  await until(()=>row(fixture,accepted)?.status==='delivered');
  assert.equal(fixture.providerCalls.length,0);assert.equal(fixture.ordinaryCalls.length,1);
});

test('a failed ledger insert releases only the batch proven uncommitted',async t=>{
  const fixture=await attachmentFixture();t.after(()=>fixture.close());
  const cookie=await fixture.login(),id=randomUUID();
  fixture.db.exec("CREATE TRIGGER fixture_reject_input BEFORE INSERT ON main_turns WHEN NEW.kind='web_attachment' BEGIN SELECT RAISE(ABORT,'synthetic failure'); END");
  assert.equal((await submit(fixture,cookie,id,'',[documentFile('synthetic')])).status,503);
  assert.equal(row(fixture,id),undefined);assert.equal(fixture.providerCalls.length,0);
  assert.deepEqual(readdirSync(join(fixture.root,'.bernard','agent','webchat-input')),[]);
  assert.equal((await request(fixture,cookie,`/api/requests/${id}`)).status,404);
});

test('legacy pending image fields drain through native main while legacy running rows are not replayed',async t=>{
 const fixture=await attachmentFixture();t.after(()=>fixture.close());
 const pending=randomUUID(),staged=await fixture.store.stage([{name:'legacy.md',bytes:Buffer.from('legacy document')}]);fixture.store.bind(staged.batch);
 const payload={type:'attachment_prompt',message:'legacy pending',webSubject:fixture.subject,webFingerprint:'f'.repeat(64),webBatch:staged.batch,webParts:staged.parts,
  webMainVision:{config:'retired',scope:'retired'},webMainReceipt:'retired',webMainProtected:true,webModelScope:{config:'retired'},webNativeHistory:{pin:'retired'}};
 fixture.db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created) VALUES(?,'webchat:bernard','web_attachment',?,'pending',?)").run(pending,JSON.stringify(payload),Date.now());
 fixture.ingress.kick();await until(()=>row(fixture,pending)?.status==='delivered');
 assert.match(fixture.ordinaryCalls.at(-1).message,/legacy document/);
 const running=randomUUID();fixture.db.prepare("INSERT INTO main_turns(id,route,kind,payload,status,created) VALUES(?,'webchat:bernard','web_attachment',?,'running',?)").run(running,JSON.stringify(payload),Date.now());
 const calls=fixture.ordinaryCalls.length;await fixture.restart();assert.equal(row(fixture,running).status,'interrupted');assert.equal(fixture.ordinaryCalls.length,calls);
});

test('age-based staging cleanup never removes a bound receipt',async t=>{
  const fixture=await attachmentFixture({historicalDocuments:true});t.after(()=>fixture.close());
  const cookie=await fixture.login(),id=randomUUID(),file=documentFile('bound');
  assert.equal((await submit(fixture,cookie,id,'',[file])).status,200);
  await until(()=>row(fixture,id)?.status==='delivered');
  const bound=JSON.parse(row(fixture,id).payload).webBatch;
  const orphan=await fixture.store.stage([{name:'orphan.txt',bytes:Buffer.from('temporary')}]);
  const path=(batch,state)=>join(fixture.root,'.bernard','agent','webchat-input',batch.split('-')[0],state+'-'+batch.slice(batch.indexOf('-')+1));
  const old=new Date(Date.now()-7200_000);
  utimesSync(path(orphan.batch,'staged'),old,old);utimesSync(path(bound,'bound'),old,old);
  const next=await fixture.store.stage([{name:'next.txt',bytes:Buffer.from('temporary')}]);
  assert.equal(existsSync(path(orphan.batch,'staged')),false);
  assert.equal(await (await request(fixture,cookie,`/api/requests/${id}/attachments/0`)).text(),'bound');
  fixture.store.release(next.batch);
});

test('new text and image requests send the exact reading reference only while it is visible and enabled',async t=>{
  let plan;
  const seed='Publish synthetic reading plan';
  const fixture=await attachmentFixture({onOrdinaryTurn({ingress,binding,command}){
    if(plan&&command.message.includes(`/撤回方案 ${plan.id} 1`)){
      ingress.stageActions(binding,{artifact_withdrawal:{artifact_id:plan.id,revision:1}});return;
    }
    if(!command.message.includes(seed))return;
    plan=ingress.artifactTool(binding,{op:'save',title:'Synthetic plan',summary:'',content:'# Synthetic reading plan'},'plan-fixture');
    ingress.stageActions(binding,{artifact_publications:[{artifact_id:plan.id,revision:plan.revision}]});
  }});
  t.after(()=>fixture.close());
  const cookie=await fixture.login(),posts=[];
  const client=createChatClient({pollMs:60000,fetch:async(url,init)=>{
    if(init.method==='POST'){
      if(typeof init.body==='string')posts.push(JSON.parse(init.body));
      else{
        const wire=Buffer.from(await init.body.arrayBuffer());
        posts.push(JSON.parse(wire.subarray(4,4+wire.readUInt32BE(0))));
      }
    }
    return request(fixture,cookie,url,{...init,headers:{...init.headers,origin:fixture.base}});
  }});
  t.after(()=>client.stop());
  await client.start();assert.equal(await client.submit(seed),true);
  await until(()=>!!plan&&!!fixture.catalog.getArtifact(plan.id,1));
  await client.openArtifact(plan.id,1);
  assert.equal(client.getSnapshot().artifact.content,'# Synthetic reading plan');
  const exactSelection=client.readingSnapshot();assert.equal(typeof exactSelection.selectionToken,'string');
  client.closeArtifact();
  for(const mode of ['closed','visible','disabled']){
    if(mode==='visible'){
      assert.equal(client.showArtifacts(),true);
      await until(()=>client.getSnapshot().artifact?.revision===1);
    }
    if(mode==='disabled')client.toggleReadingReference();
    const visibleSelection=mode==='visible'?client.readingSnapshot():undefined;
    for(const image of [false,true]){
      const text=`Synthetic ${mode} ${image?'image':'text'}`;
      client.setDraft(text);
      if(image)client.addAttachments([images()[0]]);
      const sent=await (image?client.submitAttachments():client.submit());
      const wire=posts.at(-1),wireId=wire.requestId??wire.id;
      if(mode==='visible')assert.deepEqual(wire.readingSelection,visibleSelection);
      else assert.ok(!Object.hasOwn(wire,'readingSelection'));
      if(image)assert.deepEqual(wire.webHandoff,[{request_id:wire.id,index:0}]);
      else assert.ok(!Object.hasOwn(wire,'webHandoff'));
      await until(()=>row(fixture,wireId)?.status==='delivered');
      if(mode==='visible'){assert.equal(sent,false);await client.queryMessageRequest(wireId);assert.equal(client.getSnapshot().unsettledSend,null);}else assert.equal(sent,true);
      const admitted=JSON.parse(row(fixture,wireId).payload);
      if(mode==='visible')assert.equal(admitted.readingContext?.revision,1);
      else assert.ok(!Object.hasOwn(admitted,'readingContext'));
      if(image){assert.equal(admitted.webParts[0].mime,'image/png');assert.deepEqual(admitted.webHandoff,[{request_id:wire.id,index:0}]);}
    }
  }
  assert.equal(await client.submit(`/撤回方案 ${plan.id} 1`),true);
  await until(()=>!fixture.catalog.getArtifact(plan.id,1));
  const id=randomUUID(),providerCalls=fixture.providerCalls.length;
  const rejected=await request(fixture,cookie,'/api/messages',{method:'POST',headers:{origin:fixture.base},
    body:webInputBody({id,text:'Synthetic withdrawn image reference',readingContext:{artifactId:plan.id,revision:1}},[images()[0]])});
  assert.equal(rejected.status,400);assert.equal((await rejected.json()).code,'WEBCHAT_INVALID_READING_CONTEXT');
  assert.equal(row(fixture,id),undefined);assert.equal(fixture.providerCalls.length,providerCalls);
});

test('the client always authorizes every current upload and preserves multi-file order',async t=>{
  const id=randomUUID(),scope='b'.repeat(64),headers=[];
  const client=createChatClient({storage:null,uuid:()=>id,pollMs:100000,fetch:async(path,init={})=>{
    if(path==='/api/session')return Response.json({authenticated:true,instanceId:'fixture',attachmentsEnabled:true,attachmentScope:scope});
    if(init.method==='POST'){
      const header=await wireHeader(init.body);headers.push(header);
      return Response.json({message:{id:header.id,text:header.text,createdAt:new Date().toISOString(),role:'user',status:'accepted',privateInput:true,handoffInput:true,
        attachments:header.files.map((file,index)=>({index,name:file.name,mime:'text/plain',size:file.size}))}});
    }
    return Response.json({messages:[],cursor:'cursor',hasMore:false});
  }});
  t.after(()=>client.stop());await client.start();client.setDraft('明确处理这两个附件');
  client.addAttachments([documentFile('first','first.txt'),documentFile('second','second.txt')]);
  assert.equal(await client.submitAttachments(),true);
  assert.deepEqual(headers[0].webHandoff,[{request_id:id,index:0},{request_id:id,index:1}]);
  assert.deepEqual(headers[0].files.map(file=>file.name),['first.txt','second.txt']);
  assert.equal(client.getSnapshot().attachmentFiles.length,0);
});

test('plain messages and drafts with every upload removed carry no attachment authorization',async t=>{
  let sequence=0;const payloads=[];
  const client=createChatClient({storage:null,uuid:()=>`11111111-1111-4111-8111-${String(++sequence).padStart(12,'0')}`,pollMs:100000,fetch:async(path,init={})=>{
    if(path==='/api/session')return Response.json({authenticated:true,instanceId:'fixture',attachmentsEnabled:true,attachmentScope:'c'.repeat(64)});
    if(init.method==='POST'){
      const payload=JSON.parse(init.body);payloads.push(payload);
      return Response.json({message:{id:payload.id,text:payload.text,createdAt:new Date().toISOString(),role:'user',status:'accepted'}});
    }
    return Response.json({messages:[],cursor:'cursor',hasMore:false});
  }});
  t.after(()=>client.stop());await client.start();client.setDraft('普通文字');assert.equal(await client.submit(),true);
  client.setDraft('删除附件后仍是普通文字');client.addAttachments([documentFile('temporary','temporary.txt')]);client.removeAttachment(0);
  assert.equal(client.getSnapshot().attachmentFiles.length,0);assert.equal(await client.submit(),true);
  assert.equal(payloads.length,2);assert(payloads.every(payload=>!Object.hasOwn(payload,'webHandoff')));
});

test('manual retry reuses the same upload authorization and request ID after an unknown result',async t=>{
  const id=randomUUID(),scope='d'.repeat(64),headers=[];let posts=0;
  const client=createChatClient({storage:null,uuid:()=>id,pollMs:100000,fetch:async(path,init={})=>{
    if(path==='/api/session')return Response.json({authenticated:true,instanceId:'fixture',attachmentsEnabled:true,attachmentScope:scope});
    if(path===`/api/requests/${id}`)return Response.json({error:'missing'},{status:404});
    if(init.method==='POST'){
      const header=await wireHeader(init.body);headers.push(header);posts++;
      if(posts===1)throw new TypeError('synthetic lost acknowledgement');
      return Response.json({message:{id,text:header.text,createdAt:new Date().toISOString(),role:'user',status:'accepted',privateInput:true,handoffInput:true,
        attachments:[{index:0,name:'retry.txt',mime:'text/plain',size:5}]}});
    }
    return Response.json({messages:[],cursor:'cursor',hasMore:false});
  }});
  t.after(()=>client.stop());await client.start();client.setDraft('重试同一附件');client.addAttachments([documentFile('retry','retry.txt')]);
  assert.equal(await client.submitAttachments(),false);await client.sync();assert.equal(client.getSnapshot().attachmentMissing,true);
  assert.equal(await client.retryInput(),true);assert.equal(posts,2);assert.deepEqual(headers[0],headers[1]);
  assert.deepEqual(headers[1].webHandoff,[{request_id:id,index:0}]);
});

test('the client uploads only on send, then checks the same ID without replay after refresh',async t=>{
  const id=randomUUID(),scope='a'.repeat(64),createdAt=new Date().toISOString(),calls=[];
  let saved,accepted=false;
  const storage={getItem:()=>saved,setItem:(_key,value)=>{saved=value;},removeItem:()=>{saved=undefined;}};
  const session={authenticated:true,instanceId:'fixture',attachmentsEnabled:true,attachmentScope:scope};
  const message={id,text:'合成附件正文',createdAt,role:'user',status:'accepted',privateInput:true,handoffInput:true,attachments:[{index:0,name:'keep.txt',mime:'text/plain',size:4}]};
  const options={storage,uuid:()=>id,pollMs:100000,fetch:async(path,init)=>{
    calls.push({path,method:init.method??'GET',body:init.body});
    if(path==='/api/session')return Response.json(session);
    if(path.startsWith('/api/requests/'))return accepted?Response.json({message}):Response.json({error:'unconfirmed'},{status:404});
    if(init.method==='POST')throw new TypeError('synthetic lost ACK');
    return Response.json({messages:[],cursor:'cursor',hasMore:false});
  }};
  const client=createChatClient(options);t.after(()=>client.stop());await client.start();
  client.setDraft(message.text);
  const keep=documentFile('keep','keep.txt');
  client.addAttachments([keep,keep,documentFile('drop','remove.txt')]);
  assert.equal(client.getSnapshot().attachmentFiles.length,2);
  client.removeAttachment(1);
  assert.equal(client.getSnapshot().attachmentFiles.length,1);assert.equal(calls.filter(call=>call.method==='POST').length,0);
  await Promise.all([client.submitAttachments(),client.submitAttachments()]);
  const posted=calls.filter(call=>call.method==='POST');assert.equal(posted.length,1);
  const body=Buffer.from(await posted[0].body.arrayBuffer()),headerLength=body.readUInt32BE(0);
  assert.deepEqual(JSON.parse(body.subarray(4,4+headerLength)),{id,text:message.text,webHandoff:[{request_id:id,index:0}],files:[{name:'keep.txt',size:4}]});
  assert.equal(body.subarray(4+headerLength).toString(),'keep');
  assert.match(saved,new RegExp(id));assert.doesNotMatch(saved,/keep|合成附件正文/);
  await client.sync();assert.equal(calls.at(-1).path,`/api/requests/${id}`);
  client.stop();accepted=true;
  const refreshed=createChatClient(options);t.after(()=>refreshed.stop());await refreshed.start();
  assert.equal(calls.filter(call=>call.method==='POST').length,1);assert.equal(calls.at(-1).path,`/api/requests/${id}`);
  assert.equal(refreshed.getSnapshot().pending.length,0);assert.equal(refreshed.getSnapshot().messages[0].attachments[0].name,'keep.txt');
});
