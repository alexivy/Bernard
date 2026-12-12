import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const publicRoot=new URL('../public/',import.meta.url);
const endpoint={version:1,generation:'0'.repeat(24),advertisedOrigin:'http://127.0.0.1:9830',apiBase:'/api/observer/'+('0'.repeat(24))+'/',instanceName:'Hybrid Super Agent'};
function fixture(handler){
  const elements=new Map(),intervals=[],calls=[];
  class Element {
    constructor(tag='div'){this.tagName=tag.toUpperCase();this.children=[];this.listeners=new Map();this.dataset={};this.attributes={};this.className='';this.hidden=false;this.disabled=false;this.value='';this.checked=false;this.open=false;this.parentElement=null;this._text='';this.classList={toggle:(name,on)=>{const values=new Set(this.className.split(/\s+/).filter(Boolean));if(on)values.add(name);else values.delete(name);this.className=[...values].join(' ');}};}
    append(...items){for(const item of items){if(item instanceof Element){item.remove();item.parentElement=this;}this.children.push(item);}}
    insertBefore(item,before){item.remove();const index=before?this.children.indexOf(before):this.children.length;this.children.splice(index,0,item);item.parentElement=this;}
    remove(){if(this.parentElement)this.parentElement.children=this.parentElement.children.filter(item=>item!==this);this.parentElement=null;}
    replaceChildren(...items){for(const child of this.children)if(child instanceof Element)child.parentElement=null;this.children=[];this._text='';this.append(...items);}
    set textContent(value){this._text=String(value??'');this.children=[];}
    get textContent(){return this._text+this.children.map(child=>typeof child==='string'?child:child.textContent).join('');}
    setAttribute(name,value){this.attributes[name]=String(value);}
    addEventListener(name,callback){const listeners=this.listeners.get(name)||[];listeners.push(callback);this.listeners.set(name,listeners);}
    emit(name){for(const callback of this.listeners.get(name)||[])callback({preventDefault(){},target:this});}
    focus(){document.activeElement=this;}
    scrollIntoView(){}
    querySelectorAll(selector){const found=[];const visit=element=>{for(const child of element.children){if(!(child instanceof Element))continue;if(selector.startsWith('.')&&child.className.split(/\s+/).includes(selector.slice(1)))found.push(child);visit(child);}};visit(this);return found;}
    querySelector(){return new Element('details');}
  }
  for(const match of readFileSync(new URL('index.html',publicRoot),'utf8').matchAll(/\bid="([^"]+)"/g))elements.set(match[1],new Element());
  elements.get('topic-browser').open=true; // Mirrors the actual default-open HTML.
  for(const kind of ['user','assistant','thinking','tool','system']){const input=elements.get('event-kind-'+kind);input.value=kind;input.checked=['user','assistant'].includes(kind);}
  const document={hidden:false,activeElement:null,getElementById:id=>{if(!elements.has(id))throw Error('Missing DOM ID '+id);return elements.get(id);},createElement:tag=>new Element(tag),createTextNode:text=>String(text),addEventListener(){}};
  const context={document,URL,URLSearchParams,AbortController,TextDecoder,Intl,Date,Map,Set,console,location:{hash:'',origin:endpoint.advertisedOrigin},__BERNARD_OBSERVER_ENDPOINT__:endpoint,setTimeout,clearTimeout,setInterval:fn=>{intervals.push(fn);return intervals.length;},fetch:async(url,options)=>{const path=url.replace(endpoint.apiBase,'/api/');calls.push(path);const result=await handler(path,options);return new Response(JSON.stringify(result?.data??result),{status:result?.status??200,headers:{'content-type':'application/json'}});}};
  const memory=readFileSync(new URL('memory.js',publicRoot),'utf8').replace('export function createMemoryView','function createMemoryView');
  const flows=readFileSync(new URL('flows.js',publicRoot),'utf8').replace(/^import .*;\s*$/gm,'').replace('export function createFlowsView','function createFlowsView');
  const timeline=readFileSync(new URL('timeline.js',publicRoot),'utf8').replace('export function createTimeline','function createTimeline');
  const health=readFileSync(new URL('main-health.js',publicRoot),'utf8').replace('export function createMainHealthView','function createMainHealthView');
  const app=readFileSync(new URL('app.js',publicRoot),'utf8').replace(/^import .*;\s*$/gm,'').replace(/\nconnect\(\);\s*$/,'');
  vm.runInNewContext(`${timeline}\nconst createMemoryView=(()=>{${memory};return createMemoryView;})();\nconst createFlowsView=(()=>{${flows};return createFlowsView;})();\nconst createMainHealthView=(()=>{${health};return createMainHealthView;})();\n${app}\nglobalThis.testApp={state,connect,activateView,disconnect};`,context);
  return {elements,intervals,calls,app:context.testApp};
}
const documents=Array.from({length:23},(_,i)=>({id:'synthetic-'+i,kind:i%2?'notebook':'knowledge',title:'synthetic title '+i,introduction:'synthetic metadata',topics:['system#synthetic'],revision:1,updated:1}));
const wait=async predicate=>{for(let i=0;i<30;i++){if(predicate())return;await new Promise(resolve=>setImmediate(resolve));}assert.fail('UI state did not settle');};
async function connect(f){await f.app.connect();await wait(()=>!f.app.state.taskController);}

test('memory UI combines Topic conditions and bounds lists and continuously loads body chunks while suspending branch polling',async()=>{
  const f=fixture(path=>{
    const url=new URL(path,'http://synthetic');
    if(url.pathname==='/api/status')return {connected:true};
    if(url.pathname==='/api/tasks')return {tasks:[],next_cursor:null};
    if(url.pathname==='/api/memory/topics')return {available:true,topics:Array.from({length:24},(_,i)=>({name:'system#synthetic'+i,introduction:'synthetic introduction'})),next_cursor:'older-topics'};
    if(url.pathname.startsWith('/api/memory/documents/'))return {...documents[0],body:url.searchParams.has('cursor')?'B'.repeat(16000):'A'.repeat(16000),offset:url.searchParams.has('cursor')?16000:0,total_chars:32000,next_cursor:url.searchParams.has('cursor')?null:'second-body'};
    return {available:true,documents,next_cursor:'older-memories'};
  });
  await connect(f);f.app.activateView('memory');await wait(()=>f.elements.get('memory-list').children.length===20);
  const branchCalls=f.calls.filter(path=>path.startsWith('/api/tasks')).length;f.elements.get('auto-refresh').checked=true;f.elements.get('follow-events').checked=true;for(const tick of f.intervals)tick();
  assert.equal(f.calls.filter(path=>path.startsWith('/api/tasks')).length,branchCalls);
  await wait(()=>f.elements.get('topic-list').children.length===20);
  f.elements.get('topic-list').children[0].children[0].emit('click');assert.equal(f.elements.get('memory-topics').value,'system#synthetic0');
  assert(f.calls.some(path=>path.startsWith('/api/memory?')&&new URL(path,'http://synthetic').searchParams.get('topics')==='system#synthetic0'));
  const expression='system#synthetic & (work#one | !work#two)';f.elements.get('memory-topics').value=expression;f.elements.get('memory-filter-form').emit('submit');await wait(()=>f.elements.get('memory-list').children.length===20);
  assert(f.calls.some(path=>path.startsWith('/api/memory?')&&new URL(path,'http://synthetic').searchParams.get('topics')===expression));
  f.elements.get('memory-list').children[0].emit('click');await wait(()=>f.elements.get('memory-body').textContent==='A'.repeat(16000));
  f.elements.get('memory-body-more').emit('click');await wait(()=>f.elements.get('memory-body').textContent==='A'.repeat(16000)+'B'.repeat(16000));
  assert.equal(f.elements.get('memory-body').textContent.length,32000);assert.match(f.elements.get('memory-body-scroll-status').textContent,/文档末尾/);assert.equal(f.elements.get('memory-body-more').hidden,true);
  f.app.activateView('branches');assert.equal(f.elements.get('memory-body').textContent,'');assert.equal(f.elements.get('memory-list').children.length,0);assert.equal(f.elements.get('memory-workspace').hidden,true);
});

test('401 and disconnect hide memory and prevent deferred body responses from repopulating it',async()=>{
  let resolveBody,unauthorized=false;
  const f=fixture(path=>{
    if(path==='/api/status')return {connected:true};
    if(path.startsWith('/api/tasks'))return {tasks:[],next_cursor:null};
    if(path.startsWith('/api/memory/documents/'))return new Promise(resolve=>resolveBody=resolve);
    if(unauthorized)return {status:401,data:{error:{message:'synthetic expired token'}}};
    return {available:true,documents:[documents[0]],next_cursor:null};
  });
  await connect(f);f.app.activateView('memory');await wait(()=>f.elements.get('memory-list').children[0]?.dataset.memoryId==='synthetic-0');
  f.elements.get('memory-list').children[0].emit('click');await wait(()=>!!resolveBody);
  f.app.disconnect();resolveBody({...documents[0],body:'must-not-return-after-disconnect',offset:0,total_chars:37,next_cursor:null});
  await new Promise(resolve=>setImmediate(resolve));assert.equal(f.elements.get('memory-body').textContent,'');assert.equal(f.elements.get('memory-workspace').hidden,true);
  for(const id of ['title','introduction','id','updated','kind','version'])assert.equal(f.elements.get('memory-document-'+id).textContent,'');
  await connect(f);f.app.activateView('memory');await wait(()=>f.elements.get('memory-list').children[0]?.dataset.memoryId==='synthetic-0');
  unauthorized=true;f.elements.get('refresh-memory').emit('click');await wait(()=>f.app.state.connected===false);
  assert.equal(f.elements.get('memory-workspace').hidden,true);assert.equal(f.elements.get('workspace').hidden,true);assert.equal(f.elements.get('memory-list').children.length,0);assert.equal(f.elements.get('memory-body').textContent,'');
});

test('bounded Topic tags report the full metadata count and clear headings on view change',async()=>{
  const entry={...documents[0],topics:Array.from({length:50},(_,i)=>'system#synthetic'+i),topics_total:65,topics_truncated:true};
  const f=fixture(path=>path==='/api/status'?{connected:true}:path.startsWith('/api/tasks')?{tasks:[],next_cursor:null}:path.startsWith('/api/memory/documents/')?{...entry,body:'synthetic body',offset:0,total_chars:14,next_cursor:null}:{available:true,documents:[entry],next_cursor:null});
  await connect(f);f.app.activateView('memory');await wait(()=>f.elements.get('memory-list').children[0]?.dataset.memoryId==='synthetic-0');
  f.elements.get('memory-list').children[0].emit('click');await wait(()=>f.elements.get('memory-body').textContent==='synthetic body');
  assert.equal(f.elements.get('memory-document-topics').children.length,21);assert.match(f.elements.get('memory-document-topics').textContent,/另有 45 个 Topic/);
  f.app.activateView('branches');for(const id of ['title','introduction','id','updated','kind','version'])assert.equal(f.elements.get('memory-document-'+id).textContent,'');
});

test('missing stores and invalid Topic expressions remain explicit read-only UI states',async()=>{
  let invalid=false;
  const f=fixture(path=>path==='/api/status'?{connected:true}:path.startsWith('/api/tasks')?{tasks:[],next_cursor:null}:invalid?{status:400,data:{error:{message:'Topic 条件缺少右括号'}}}:{available:false,documents:[],next_cursor:null,notice:'尚未创建记忆库'});
  await connect(f);f.app.activateView('memory');await wait(()=>f.elements.get('memory-notice').textContent==='尚未创建记忆库');
  assert.match(f.elements.get('memory-list').textContent,/尚未就绪/);
  invalid=true;f.elements.get('memory-topics').value='system#synthetic & (';f.elements.get('memory-filter-form').emit('submit');await wait(()=>f.elements.get('memory-error').textContent==='Topic 条件缺少右括号');
  assert.equal(f.elements.get('memory-body').textContent,'');assert(f.calls.every(path=>path.startsWith('/api/')));
});

test('long memory documents scroll across a bounded window in both directions',async()=>{
  const f=fixture(path=>{
    if(path==='/api/status')return {connected:true};
    const url=new URL(path,'http://synthetic');
    if(url.pathname==='/api/flows')return {records:[],next_cursor:null};
    if(url.pathname.startsWith('/api/memory/documents/')){
      const index=Number(url.searchParams.get('cursor')||0);
      return {...documents[0],body:`chunk-${index} 文🙂\n`,offset:index*12,total_chars:13*12,next_cursor:index<12?String(index+1):null};
    }
    return {available:true,documents:[documents[0]],topics:[],next_cursor:null};
  });
  await connect(f);f.app.activateView('memory');await wait(()=>f.elements.get('memory-list').children[0]?.dataset.memoryId==='synthetic-0');
  f.elements.get('memory-list').children[0].emit('click');await wait(()=>f.elements.get('memory-body').textContent.startsWith('chunk-0'));
  const root=f.elements.get('memory-content');root.scrollTop=500;root.scrollHeight=600;root.clientHeight=200;
  for(let i=1;i<=12;i++){root.emit('scroll');await wait(()=>f.elements.get('memory-body').textContent.endsWith(`chunk-${i} 文🙂\n`));}
  assert(!f.elements.get('memory-body').textContent.includes('chunk-2 '));assert(f.elements.get('memory-body').textContent.startsWith('chunk-3 '));
  root.scrollTop=0;root.emit('scroll');await wait(()=>f.elements.get('memory-body').textContent.startsWith('chunk-2 '));
  assert(f.elements.get('memory-body').textContent.endsWith('chunk-11 文🙂\n'));
  assert.equal(f.elements.get('memory-body').textContent.split('\n').length,11);
});
