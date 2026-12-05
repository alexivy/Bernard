import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as webInputs from '../runtime/webchat-attachments.mjs';

const imagePart={name:'screen.png',mime:'image/png',size:4,sha:'a'.repeat(64),width:1,height:1};
const docPart={name:'notes.md',mime:'text/markdown',size:16000,sha:'b'.repeat(64)};

test('verified Webchat attachments project into an ordinary Pi prompt',()=>{
 assert.equal(typeof webInputs.projectWebInputForMain,'function');
 const project=(webInputs as typeof webInputs&{projectWebInputForMain:(message:string,items:any[])=>any}).projectWebInputForMain;
 const beginning='BEGIN_MARKER_VISIBLE',tail='TAIL_MARKER_MUST_NOT_BE_CLAIMED';
 const document=Buffer.from(beginning+'\n'+'z'.repeat(15987)+'\n'+tail);
 const result=project('按附件继续处理',[{part:imagePart,bytes:Buffer.from([1,2,3,4])},{part:{...docPart,size:document.length},bytes:document}]);
 assert.deepEqual(result.images,[{type:'image',data:'AQIDBA==',mimeType:'image/png'}]);
 assert.match(result.message,/^\[BERNARD_WEBCHAT_ATTACHMENTS\]\n/);
 assert.match(result.message,/按附件继续处理$/);
 const raw=result.message.slice(result.message.indexOf('\n')+1,result.message.indexOf('\n\[\/BERNARD_WEBCHAT_ATTACHMENTS\]'));
 const data=JSON.parse(raw);
 assert.deepEqual(data.items.map((item:any)=>({index:item.index,name:item.name,mime:item.mime,size:item.size,type:item.type})),[
  {index:0,name:'screen.png',mime:'image/png',size:4,type:'image'},
  {index:1,name:'notes.md',mime:'text/markdown',size:document.length,type:'document'},
 ]);
 assert.equal(data.items[1].truncated,true);
 assert.match(data.items[1].excerpt,new RegExp('^'+beginning));
 assert.equal(data.items[1].excerpt.includes(tail),false);
 assert.ok(Buffer.byteLength(data.items[1].excerpt)<=webInputs.WEB_INPUT_LIMITS.excerpt);
 assert.equal(result.message.includes(tail),false);
});

test('document projection shares one bounded UTF-8 budget without splitting characters',()=>{
 assert.equal(typeof webInputs.projectWebInputForMain,'function');
 const project=(webInputs as typeof webInputs&{projectWebInputForMain:(message:string,items:any[])=>any}).projectWebInputForMain;
 const starts=['DOC1-BEGIN!!','DOC2-BEGIN!!'],tails=['DOC1-TAIL-HIDDEN','DOC2-TAIL-HIDDEN'];
 const one=Buffer.from(starts[0]+'甲'.repeat(5000)+tails[0]),two=Buffer.from(starts[1]+'乙'.repeat(5000)+tails[1]);
 const result=project('',[
  {part:{...docPart,name:'one.md',size:one.length},bytes:one},
  {part:{...docPart,name:'two.md',size:two.length},bytes:two},
 ]);
 const data=JSON.parse(result.message.split('\n')[1]);
 assert.equal(Buffer.byteLength(data.items[0].excerpt)+Buffer.byteLength(data.items[1].excerpt),webInputs.WEB_INPUT_LIMITS.excerpt);
 assert.ok(data.items.every((item:any,index:number)=>item.truncated&&item.excerpt.isWellFormed()&&item.excerpt.startsWith(starts[index])&&!item.excerpt.includes(tails[index])));
 assert.deepEqual(result.images,[]);
});
