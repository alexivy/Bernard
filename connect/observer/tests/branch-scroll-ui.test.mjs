import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const publicRoot=new URL('../public/',import.meta.url);
const endpoint={version:1,generation:'0'.repeat(24),advertisedOrigin:'http://127.0.0.1:9830',apiBase:'/api/observer/'+('0'.repeat(24))+'/',instanceName:'Hybrid Super Agent'};
const task={id:'task:synthetic/branch',title:'Synthetic branch',executor:'pi-subagents-sdk',revision:2,status:'running',updated:1};
const event=id=>({id,ref:'ref:'+id,kind:'assistant',title:id,preview:id});
const settle=async predicate=>{for(let i=0;i<100;i++){if(predicate())return;await new Promise(resolve=>setImmediate(resolve));}assert.fail('branch UI did not settle');};
function fixture(handler){
  const elements=new Map(),calls=[],intervals=[];
  class Element{
    constructor(tag='div'){this.tagName=tag.toUpperCase();this.children=[];this.listeners=new Map();this.attributes={};this.dataset={};this.className='';this.hidden=false;this.disabled=false;this.checked=false;this.value='';this._text='';this.scrollTop=0;this.clientHeight=200;this.parentElement=null;this.classList={toggle(){}};}
    append(...children){for(const child of children){if(child?.parentElement){child.parentElement.children=child.parentElement.children.filter(item=>item!==child);}if(child&&typeof child==='object')child.parentElement=this;this.children.push(child);}}
    insertBefore(child,before){if(child.parentElement)child.remove();const index=before?this.children.indexOf(before):this.children.length;this.children.splice(index,0,child);child.parentElement=this;}
    remove(){if(this.parentElement)this.parentElement.children=this.parentElement.children.filter(item=>item!==this);this.parentElement=null;}
    replaceChildren(...children){for(const child of this.children)if(child&&typeof child==='object')child.parentElement=null;this.children=[];this._text='';this.append(...children);}
    get textContent(){return this._text+this.children.map(child=>typeof child==='string'?child:child.textContent).join('');}
    set textContent(value){this.replaceChildren();this._text=String(value??'');}
    get scrollHeight(){return 200+(this===elements.get('branch-content')||this===elements.get('flow-inspector')?elements.get('event-list').children.length*100:this.children.length*100);}
    setAttribute(name,value){this.attributes[name]=String(value);}
    addEventListener(name,callback){const callbacks=this.listeners.get(name)||[];callbacks.push(callback);this.listeners.set(name,callbacks);}
    removeEventListener(name,callback){this.listeners.set(name,(this.listeners.get(name)||[]).filter(fn=>fn!==callback));}
    emit(name){for(const callback of this.listeners.get(name)||[])callback({target:this,preventDefault(){}});}
    querySelector(){return new Element('details');}
    querySelectorAll(selector){const found=[];for(const child of this.children){if(!(child instanceof Element))continue;if(child.className.split(/\s+/).includes(selector.slice(1)))found.push(child);found.push(...child.querySelectorAll(selector));}return found;}
    focus(){}scrollIntoView(){}
  }
  for(const match of readFileSync(new URL('index.html',publicRoot),'utf8').matchAll(/\bid="([^"]+)"/g))elements.set(match[1],new Element());
  for(const kind of ['user','assistant','thinking','tool','system']){const input=elements.get('event-kind-'+kind);input.value=kind;input.checked=['user','assistant'].includes(kind);}
  for(const id of ['branch-content','branch-inspector-host','flow-inspector','events-latest','events-scroll-status'])if(!elements.has(id))elements.set(id,new Element());
  elements.get('branch-content').append(elements.get('task-view'));
  const document={hidden:false,getElementById:id=>elements.get(id),createElement:tag=>new Element(tag),createTextNode:text=>String(text),addEventListener(){}};
  const timeline=readFileSync(new URL('timeline.js',publicRoot),'utf8').replace('export function createTimeline','function createTimeline');
  const app=readFileSync(new URL('app.js',publicRoot),'utf8').replace(/^import .*;\s*$/gm,'').replace(/\nconnect\(\);\s*$/,'');
  let flowOptions;
  const context={document,URL,URLSearchParams,AbortController,TextDecoder,Intl,Date,Map,Set,JSON,Number,console,createMemoryView:()=>({deactivate(){},reset(){}}),createMainHealthView:()=>({activate(){},deactivate(){},reset(){}}),createFlowsView:options=>{flowOptions=options;return {deactivate(){},reset(){},activate(){}};},location:{hash:'',origin:endpoint.advertisedOrigin},__BERNARD_OBSERVER_ENDPOINT__:endpoint,setInterval:callback=>intervals.push(callback),setTimeout,clearTimeout,fetch:async(url,options)=>{const path=url.replace(endpoint.apiBase,'/api/');calls.push(path);const result=await handler(path,options);return new Response(JSON.stringify(result?.data??result),{status:typeof result?.status==='number'?result.status:200});}};
  vm.runInNewContext(timeline+'\n'+app+'\nglobalThis.branchApp={state,selectTask,loadTasks,loadEvents,inspectTask,resetTaskInspector,clearBranchView,activateView};',context);
  return {elements,calls,intervals,app:context.branchApp,flowOptions};
}

test('branch opens at newest saved events and prepends older pages without changing the reading anchor',async()=>{
  const f=fixture(url=>{const params=new URL(url,'http://synthetic').searchParams;return params.has('cursor')?{items:[event('e2'),event('e1')],order:'desc',next_cursor:null}:{items:[event('e4'),event('e3')],order:'desc',next_cursor:'older'};});
  assert.equal(f.app.state.view,'main');f.app.state.connected=true;f.app.state.view='branches';f.app.selectTask(task);await settle(()=>!f.app.state.eventController);
  assert.deepEqual(Array.from(f.app.state.eventItems,item=>item.id),['e3','e4']);assert.equal(f.elements.get('branch-content').scrollTop,f.elements.get('branch-content').scrollHeight);
  f.elements.get('branch-content').scrollTop=40;await f.app.loadEvents({mode:'older'});
  assert.deepEqual(Array.from(f.app.state.eventItems,item=>item.id),['e1','e2','e3','e4']);assert.equal(f.elements.get('branch-content').scrollTop,240);assert.match(f.elements.get('events-scroll-status').textContent,/最早/);
  assert(f.calls.every(url=>new URL(url,'http://synthetic').searchParams.get('order')==='desc'));
});

test('branch catches a multi-page burst completely and offers a jump while the user reads earlier content',async()=>{
  let initial=true;
  const f=fixture(url=>{const cursor=new URL(url,'http://synthetic').searchParams.get('cursor');if(initial)return {items:[event('e3'),event('e2')],next_cursor:'older',order:'desc'};return cursor==='new-2'?{items:[event('e4'),event('e3')],next_cursor:'older',order:'desc'}:cursor==='new-1'?{items:[event('e6'),event('e5')],next_cursor:'new-2',order:'desc'}:{items:[event('e8'),event('e7')],next_cursor:'new-1',order:'desc'};});
  f.app.state.connected=true;f.app.state.view='branches';f.app.selectTask(task);await settle(()=>!f.app.state.eventController);initial=false;f.elements.get('branch-content').scrollTop=0;
  await f.app.loadEvents({mode:'poll'});
  assert.deepEqual(Array.from(f.app.state.eventItems,item=>item.id),['e2','e3','e4','e5','e6','e7','e8']);assert.equal(f.elements.get('branch-content').scrollTop,0);assert.equal(f.elements.get('events-latest').hidden,false);
  await f.app.loadEvents({mode:'poll'});assert.equal(f.elements.get('events-latest').hidden,false,'unread content remains indicated after an unchanged poll');
  f.elements.get('events-latest').emit('click');await settle(()=>f.elements.get('events-latest').hidden&&!f.app.state.eventController);assert.equal(f.elements.get('branch-content').scrollTop,f.elements.get('branch-content').scrollHeight);
});

test('Main inspects a branch in place and refuses to substitute the current session for a historical revision',async()=>{
  const f=fixture(url=>url.includes('/events?')?{items:[event('native')],next_cursor:null,order:'desc'}:task);
  f.app.state.connected=true;await f.app.inspectTask({kind:'task',id:task.id,revision:task.revision});await settle(()=>!f.app.state.eventController);
  assert.equal(f.app.state.view,'main');assert.equal(f.elements.get('task-view').parentElement,f.elements.get('branch-inspector-host'));assert(f.elements.get('event-list').textContent.includes('native'),JSON.stringify({calls:f.calls,event:f.elements.get('event-list').textContent,error:f.elements.get('event-error').textContent,source:f.elements.get('source-notice').textContent,task:f.app.state.task}));
  f.app.resetTaskInspector();assert.equal(f.elements.get('task-view').parentElement,f.elements.get('branch-content'));assert.equal(f.elements.get('event-list').textContent,'');
  const reads=f.calls.filter(url=>url.includes('/events?')).length;await f.app.inspectTask({kind:'task',id:task.id,revision:1});assert.match(f.elements.get('source-notice').textContent,/历史修订 v1/);assert.equal(f.calls.filter(url=>url.includes('/events?')).length,reads);assert.equal(f.app.state.task,null);
});

test('switching away aborts a branch read and prevents deferred native content from reappearing',async()=>{
  let release,signal;
  const f=fixture((url,options)=>{signal=options.signal;return new Promise(resolve=>{release=resolve;});});f.app.state.connected=true;f.app.state.view='branches';f.app.selectTask(task);await settle(()=>Boolean(release));f.app.clearBranchView();assert.equal(signal.aborted,true);release({items:[event('stale')],next_cursor:null,order:'desc'});await settle(()=>!f.app.state.eventController);assert.equal(f.elements.get('event-list').textContent,'');assert.equal(f.elements.get('task-title').textContent,'');
});


test('branch keeps a burst larger than one catch-up budget pending until every page is connected',async()=>{
  let started=false;
  const f=fixture(url=>{if(!started)return {items:[event('e1')],next_cursor:null,order:'desc'};const cursor=new URL(url,'http://synthetic').searchParams.get('cursor'),number=cursor?Number(cursor):30;return {items:[event('e'+number)],next_cursor:number>1?String(number-1):null,order:'desc'};});
  f.app.state.connected=true;f.app.state.view='branches';f.app.selectTask(task);await settle(()=>!f.app.state.eventController);started=true;f.elements.get('branch-content').scrollTop=0;
  await f.app.loadEvents({mode:'poll'});assert(f.app.state.eventPending);assert.deepEqual(Array.from(f.app.state.eventItems,item=>item.id),['e1']);assert.equal(f.elements.get('events-latest').hidden,false);
  f.elements.get('events-latest').emit('click');await settle(()=>!f.app.state.eventController&&!f.app.state.eventPending&&f.elements.get('events-latest').hidden);
  assert.deepEqual(Array.from(f.app.state.eventItems,item=>item.id),Array.from({length:30},(_,i)=>'e'+(i+1)));assert.equal(f.elements.get('branch-content').scrollTop,f.elements.get('branch-content').scrollHeight);
});

test('a failed jump retains the unread arrow and the user position',async()=>{
  let stage=0;
  const f=fixture(()=>stage===0?{items:[event('e1')],next_cursor:null,order:'desc'}:stage===1?{items:[event('e2'),event('e1')],next_cursor:null,order:'desc'}:{status:503,data:{error:{message:'synthetic busy'}}});
  f.app.state.connected=true;f.app.state.view='branches';f.app.selectTask(task);await settle(()=>!f.app.state.eventController);f.elements.get('branch-content').scrollTop=0;stage=1;await f.app.loadEvents({mode:'poll'});stage=2;
  f.elements.get('events-latest').emit('click');await settle(()=>!f.app.state.eventController&&!f.elements.get('events-latest').disabled);assert.equal(f.elements.get('events-latest').hidden,false);assert.equal(f.elements.get('branch-content').scrollTop,0);assert.match(f.elements.get('event-error').textContent,/synthetic busy/);
});


test('poll refreshes a changed tool behind an unchanged latest event without appending older rows',async()=>{
  let changed=false;
  const tool=()=>({...event('tool'),kind:'tool',status:changed?'completed':'pending',preview:changed?'tool finished':'tool running',ref:changed?'tool-ref-finished':'tool-ref-pending'});
  const f=fixture(url=>url.includes('/detail?')?{text:'completed tool detail',truncated:false}:{items:changed?[event('latest'),tool(),event('older-unloaded')]:[event('latest'),tool()],next_cursor:'older',order:'desc'});
  f.app.state.connected=true;f.app.state.view='branches';f.app.selectTask(task);await settle(()=>!f.app.state.eventController);f.elements.get('event-kind-tool').checked=true;f.elements.get('event-kind-filter').emit('change');f.elements.get('branch-content').scrollTop=25;changed=true;
  await f.app.loadEvents({mode:'poll'});
  assert.deepEqual(Array.from(f.app.state.eventItems,item=>item.id),['tool','latest']);assert.equal(f.app.state.eventItems[0].status,'completed');assert.equal(f.app.state.eventItems[0].ref,'tool-ref-finished');assert.equal(f.elements.get('branch-content').scrollTop,25);assert.equal(f.elements.get('events-latest').hidden,false);
  const expand=f.elements.get('event-list').querySelectorAll('.expand-button')[0];assert.equal(expand.dataset.detailRef,'tool-ref-finished');expand.emit('click');await settle(()=>!f.app.state.detailInFlight);assert(f.calls.some(url=>url.includes('/detail?ref=tool-ref-finished')));assert(f.elements.get('event-list').textContent.includes('completed tool detail'));
});


test('manually seeing the latest branch content clears unread state across later unchanged polls',async()=>{
  let added=false;
  const f=fixture(()=>({items:added?[event('e2'),event('e1')]:[event('e1')],next_cursor:null,order:'desc'}));
  f.app.state.connected=true;f.app.state.view='branches';f.app.selectTask(task);await settle(()=>!f.app.state.eventController);const scroller=f.elements.get('branch-content');scroller.scrollTop=0;added=true;await f.app.loadEvents({mode:'poll'});assert.equal(f.elements.get('events-latest').hidden,false);assert.equal(f.app.state.eventHasNew,true);
  scroller.scrollTop=scroller.scrollHeight;scroller.emit('scroll');assert.equal(f.elements.get('events-latest').hidden,true);assert.equal(f.app.state.eventHasNew,false);
  scroller.scrollTop=0;scroller.emit('scroll');await f.app.loadEvents({mode:'poll'});assert.equal(f.elements.get('events-latest').hidden,true);assert.equal(f.app.state.eventHasNew,false);assert.equal(scroller.scrollTop,0);
});


test('background polls retain unchanged event nodes and do not flash the reading toolbar',async()=>{
  let added=false,release;
  const f=fixture(()=>release?new Promise(resolve=>{release=resolve;}):{items:added?[event('e2'),event('e1')]:[event('e1')],next_cursor:null,order:'desc'});
  f.app.state.connected=true;f.app.state.view='branches';f.app.selectTask(task);await settle(()=>!f.app.state.eventController);
  const list=f.elements.get('event-list'),original=list.children[0];
  await f.app.loadEvents({mode:'poll'});assert.equal(list.children[0],original);
  added=true;await f.app.loadEvents({mode:'poll'});assert.equal(list.children[0],original);assert.equal(list.children.length,2);
  release=true;const poll=f.app.loadEvents({mode:'poll'});await settle(()=>typeof release==='function');
  assert.equal(f.elements.get('native-read-status').hidden,true);assert.equal(f.elements.get('event-kind-user').disabled,false);assert.equal(f.elements.get('refresh-events').disabled,false);
  release({items:[event('e2'),event('e1')],next_cursor:null,order:'desc'});await poll;assert.equal(list.children[0],original);
});

test('quiet task refresh preserves unchanged cards and scroll while updating only changed tasks',async()=>{
  let changed=false;
  const other={...task,id:'task:other',title:'Other task'};
  const f=fixture(()=>({tasks:[changed?{...task,status:'completed'}:task,other],next_cursor:null,total:2}));
  f.app.state.connected=true;f.app.state.view='branches';await f.app.loadTasks();
  const list=f.elements.get('task-list'),first=list.children[0],second=list.children[1];list.scrollTop=73;
  await f.app.loadTasks({quiet:true});assert.equal(list.children[0],first);assert.equal(list.children[1],second);assert.equal(list.scrollTop,73);
  changed=true;await f.app.loadTasks({quiet:true});assert.notEqual(list.children[0],first);assert.equal(list.children[1],second);assert.equal(list.scrollTop,73);
});
