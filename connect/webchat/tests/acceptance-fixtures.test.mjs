import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,readFileSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {PhotonImage} from '@silvia-odwyer/photon-node';
import {createAcceptanceFixtures} from './fixtures/webchat-acceptance.mjs';
import {createWebInputStore,projectWebInputForMain,WEB_INPUT_LIMITS} from '../../../core/agent/runtime/webchat-attachments.mjs';

const repo=fileURLToPath(new URL('../../../',import.meta.url));
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const pixel=(pixels,width,x,y)=>Array.from(pixels.slice((y*width+x)*4,(y*width+x+1)*4));

test('synthetic acceptance fixtures expose image facts and a bounded document prefix',async t=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'webchat-acceptance-'))),agent=join(root,'.bernard','agent');
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const files=await createAcceptanceFixtures(root),manifest=JSON.parse(readFileSync(files.manifest,'utf8'));
 assert.deepEqual(manifest.image.facts,['left red square','right blue circle']);
 assert.equal(manifest.image.width,320);
 assert.equal(manifest.image.height,180);
 assert.equal(manifest.document.begin_marker,'BEGIN_MARKER_VISIBLE');
 assert.equal(manifest.document.tail_marker,'TAIL_MARKER_MUST_NOT_BE_CLAIMED');
 const image=readFileSync(files.image),document=readFileSync(files.document);
 assert.equal(digest(image),manifest.image.sha256);
 assert.equal(digest(document),manifest.document.sha256);
 assert(document.length>WEB_INPUT_LIMITS.excerpt);
 assert(document.indexOf(Buffer.from(manifest.document.tail_marker))>=WEB_INPUT_LIMITS.excerpt);
 const decoded=PhotonImage.new_from_byteslice(image);
 try{
  assert.equal(decoded.get_width(),manifest.image.width);
  assert.equal(decoded.get_height(),manifest.image.height);
  const pixels=decoded.get_raw_pixels();
  assert.deepEqual(pixel(pixels,manifest.image.width,60,60),[220,35,45,255]);
  assert.deepEqual(pixel(pixels,manifest.image.width,240,90),[35,85,220,255]);
  assert.deepEqual(pixel(pixels,manifest.image.width,0,0),[248,248,244,255]);
  assert.deepEqual(pixel(pixels,manifest.image.width,39,50),[248,248,244,255]);
  assert.deepEqual(pixel(pixels,manifest.image.width,281,90),[248,248,244,255]);
 }finally{decoded.free();}
 mkdirSync(agent,{recursive:true,mode:0o700});
 const store=createWebInputStore(root),staged=await store.stage([{name:'acceptance.png',bytes:image},{name:'acceptance.md',bytes:document}]);
 store.bind(staged.batch);
 const projected=projectWebInputForMain('synthetic acceptance',store.readBound(staged.batch,staged.parts));
 const envelope=JSON.parse(projected.message.split('\n')[1]);
 assert.equal(projected.images.length,1);
 assert(envelope.items[1].excerpt.includes(manifest.document.begin_marker));
 assert.equal(envelope.items[1].excerpt.includes(manifest.document.tail_marker),false);
});

test('attachment documentation matches executable upload and projection limits',()=>{
 const contract='每份文档原件最多 4 MiB，图片原件合计最多 4 MiB，整条附件合计最多 8 MiB；所有文档共同分享 12 KiB 的模型可见前缀预算';
 for(const file of ['connect/webchat/README.md','docs/DEPLOYMENT.md','docs/REVIEW.md']){
  assert.match(readFileSync(join(repo,file),'utf8'),new RegExp(contract),file);
 }
});
