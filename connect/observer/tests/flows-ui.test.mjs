import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const publicRoot=new URL('../public/',import.meta.url);
const endpoint={version:1,generation:'0'.repeat(24),advertisedOrigin:'http://127.0.0.1:9830',apiBase:'/api/observer/'+('0'.repeat(24))+'/',instanceName:'Hybrid Super Agent'};
function fixture(handler,{hash='',autoStart=false,origin=endpoint.advertisedOrigin,bootstrap=endpoint}={}){
  const elements=new Map(),intervals=[],calls=[],documentListeners=new Map();
  class Element {
    constructor(tag='div'){this.tagName=tag.toUpperCase();this.children=[];this.listeners=new Map();this.dataset={};this.attributes={};this.className='';this.hidden=false;this.disabled=false;this.value='';this.checked=false;this.open=false;this._text='';this.style={};this.parentElement=null;this.scrollTop=200;this.scrollHeight=1000;this.clientHeight=300;this.classList={toggle:(name,on)=>{const values=new Set(this.className.split(/\s+/).filter(Boolean));if(on)values.add(name);else values.delete(name);this.className=[...values].join(' ');}};}
    append(...items){for(const item of items){if(item instanceof Element){item.remove();item.parentElement=this;}this.children.push(item);}}
    insertBefore(item,before){item.remove();const index=before?this.children.indexOf(before):this.children.length;this.children.splice(index,0,item);item.parentElement=this;}
    remove(){if(this.parentElement)this.parentElement.children=this.parentElement.children.filter(item=>item!==this);this.parentElement=null;}
    replaceChildren(...items){for(const child of this.children)if(child instanceof Element)child.parentElement=null;this.children=[];this._text='';this.append(...items);}
    set textContent(value){this._text=String(value??'');this.children=[];}
    get textContent(){return this._text+this.children.map(child=>typeof child==='string'?child:child.textContent).join('');}
    setAttribute(name,value){this.attributes[name]=String(value);}
    removeAttribute(name){delete this.attributes[name];}
    addEventListener(name,callback){const listeners=this.listeners.get(name)||[];listeners.push(callback);this.listeners.set(name,listeners);}
    removeEventListener(name,callback){this.listeners.set(name,(this.listeners.get(name)||[]).filter(fn=>fn!==callback));}
    emit(name){for(const callback of this.listeners.get(name)||[])callback({preventDefault(){},target:this});}
    focus(){document.activeElement=this;}
    scrollIntoView(){}
    querySelectorAll(selector){const found=[];const visit=element=>{for(const child of element.children){if(!(child instanceof Element))continue;if(selector==='button'&&child.tagName==='BUTTON'||selector.startsWith('.')&&child.className.split(/\s+/).includes(selector.slice(1)))found.push(child);visit(child);}};visit(this);return found;}
    querySelector(selector){return this.querySelectorAll(selector)[0]||null;}
  }
  for(const match of readFileSync(new URL('index.html',publicRoot),'utf8').matchAll(/\bid="([^"]+)"/g))elements.set(match[1],new Element());
  elements.get('brand-name').textContent='Bernard';elements.get('instance-name').textContent='Hybrid Super Agent';
  for(const kind of ['user','assistant','thinking','tool','system']){const input=elements.get('event-kind-'+kind);input.value=kind;input.checked=['user','assistant'].includes(kind);}
  const document={hidden:false,activeElement:null,getElementById:id=>{if(!elements.has(id))throw Error('Missing DOM ID '+id);return elements.get(id);},createElement:tag=>new Element(tag),createTextNode:text=>String(text),addEventListener(name,callback){documentListeners.set(name,callback);},removeEventListener(name){documentListeners.delete(name);}};
  const location={hash,origin};
  const context={document,URL,URLSearchParams,AbortController,TextDecoder,Intl,Date,Map,Set,console,location,__BERNARD_OBSERVER_ENDPOINT__:bootstrap,setTimeout,clearTimeout,setInterval:fn=>{intervals.push(fn);return intervals.length;},fetch:async(url,options)=>{const path=url.replace(endpoint.apiBase,'/api/');calls.push(path);const result=await handler(path,options);return new Response(JSON.stringify(result?.data??result),{status:result?.status??200,headers:{'content-type':'application/json'}});}};
  const timeline=readFileSync(new URL('timeline.js',publicRoot),'utf8').replace('export function createTimeline','function createTimeline');
  const memory=readFileSync(new URL('memory.js',publicRoot),'utf8').replace(/^import .*;\s*$/gm,'').replace('export function createMemoryView','function createMemoryView');
  const flows=readFileSync(new URL('flows.js',publicRoot),'utf8').replace(/^import .*;\s*$/gm,'').replace('export function createFlowsView','function createFlowsView');
  const health=readFileSync(new URL('main-health.js',publicRoot),'utf8').replace('export function createMainHealthView','function createMainHealthView');
  const app=readFileSync(new URL('app.js',publicRoot),'utf8').replace(/^import .*;\s*$/gm,'');
  vm.runInNewContext(`const createTimeline=(()=>{${timeline};return createTimeline;})();\nconst createMemoryView=(()=>{${memory};return createMemoryView;})();\nconst createFlowsView=(()=>{${flows};return createFlowsView;})();\nconst createMainHealthView=(()=>{${health};return createMainHealthView;})();\n${autoStart?app:app.replace(/\nconnect\(\);\s*$/,'')}\nglobalThis.testApp={state,connect,activateView,disconnect,navigateFlow};`,context);
  return {elements,intervals,calls,document,documentListeners,location,app:context.testApp};
}
const records=Array.from({length:24},(_,i)=>({id:'synthetic-route:'+i,kind:'route',title:'Synthetic route '+i,status:'pending',preview:'summary'}));
const wait=async predicate=>{for(let i=0;i<50;i++){if(predicate())return;await new Promise(resolve=>setImmediate(resolve));}assert.fail('UI state did not settle');};
async function connect(f){await f.app.connect();await wait(()=>!f.app.state.taskController);}
function base(path){if(path==='/api/status')return {connected:true};if(path.startsWith('/api/tasks'))return {tasks:[],next_cursor:null};}

test('the Observer brand stays Bernard while the bootstrap name sets only the instance label and title',()=>{
  const html=readFileSync(new URL('index.html',publicRoot),'utf8');
  assert.match(html,/<strong id="brand-name">Bernard<\/strong><small>Observer<\/small>/);
  for(const instanceName of ['Hybrid Super Agent','hermia','上海 </script> "quoted" 🚀']){
    const f=fixture(base,{bootstrap:{...endpoint,instanceName}});
    assert.equal(f.document.title,'Bernard Observer — '+instanceName);
    assert.equal(f.elements.get('instance-name').textContent,instanceName);
    assert.equal(f.elements.get('brand-name').textContent,'Bernard');
  }
});

test('startup prefers a cookie, retains the fragment, and tries a stale session fallback once',async()=>{
  const token='synthetic-observer-roundtrip+code';
  let cookie=false;
  const handler=(path,options)=>{
    assert(!path.includes(token)&&!path.includes('#'));
    if(path==='/api/login'){
      assert.equal(options.method,'POST');assert.equal(options.mode,'same-origin');assert.equal(options.referrerPolicy,'no-referrer');
      cookie=options.headers.Authorization==='Bearer '+token;
      return cookie?{authenticated:true}:{status:401,data:{error:{message:'访问码无效，请手动连接。'}}};
    }
    assert.equal(options.headers.Authorization,undefined);
    if(path==='/api/status'&&!cookie)return {status:401,data:{}};
    return base(path)??{available:true,records:[]};
  };
  const start=async hash=>{
    const f=fixture(handler,{hash,autoStart:true});
    await wait(()=>!f.elements.get('connect-button').disabled);
    assert.equal(f.location.hash,hash);
    return f;
  };
  const fragment='#token='+encodeURIComponent(token);
  const first=await start(fragment);
  assert(first.app.state.connected);assert.deepEqual(first.calls.slice(0,3),['/api/status','/api/login','/api/status']);
  const refreshed=await start(fragment);
  assert(refreshed.app.state.connected);assert(!refreshed.calls.includes('/api/login'));
  cookie=false;
  const expired=await start(fragment);
  assert(expired.app.state.connected);assert.equal(expired.calls.filter(path=>path==='/api/login').length,1);
  cookie=false;
  const invalid=await start('#token=synthetic-rotated-observer-code');
  assert.equal(invalid.elements.get('auth-panel').hidden,false);assert.match(invalid.elements.get('auth-error').textContent,/手动连接/);
  for(const tick of invalid.intervals)tick();
  assert.deepEqual(invalid.calls,['/api/status','/api/login']);
  invalid.elements.get('access-token').value=token;invalid.elements.get('auth-form').emit('submit');
  await wait(()=>invalid.app.state.connected);
  assert.equal(invalid.elements.get('access-token').value,'');
});
test('a source denial explains the failed check without retrying the token',async()=>{
  const message='浏览器来源标记冲突，请从本机观察台页面重试。';
  const denied={status:403,data:{error:{code:'OBSERVER_FETCH_SITE_DENIED',message}}};
  for(const stage of ['status','login','logout']){
    const f=fixture(path=>path==='/api/'+stage?denied:path==='/api/status'&&stage==='login'?{status:401}:base(path)??{records:[]},{hash:'#token=synthetic-observer-roundtrip-code',autoStart:true});
    await wait(()=>!f.elements.get('connect-button').disabled);
    if(stage==='logout')f.elements.get('disconnect').emit('click');
    await wait(()=>f.elements.get('auth-error').textContent.includes(message));
    assert.equal(f.calls.filter(path=>path==='/api/login').length,stage==='login'?1:0);
  }
});
test('the page uses the generation API without requiring location origin to equal the advertised origin',async()=>{
  let authenticated=false;
  const f=fixture((path,options)=>{
    if(path==='/api/login'){assert.equal(options.headers.Authorization,'Bearer synthetic-observer-roundtrip-code');authenticated=true;return {authenticated:true};}
    if(path==='/api/status')return authenticated?{connected:true}:{status:401,data:{}};
    return base(path)??{available:true,records:[]};
  },{origin:'http://localhost:19830',hash:'#token=synthetic-observer-roundtrip-code',autoStart:true});
  await wait(()=>f.app.state.connected);
  assert.deepEqual(f.calls.slice(0,3),['/api/status','/api/login','/api/status']);assert.equal(f.elements.get('auth-error').textContent,'');
});
function buttons(f,id,selector='.expand-button'){return f.elements.get(id).querySelectorAll(selector);}
const rows=(prefix,count=24)=>Array.from({length:count},(_,i)=>({id:prefix+i,title:prefix+i,preview:'P'.repeat(900),ref:'opaque:'+prefix+'/'+i}));
const detail=(record,items=rows('first-'))=>({record,section:'overview',sections:[{id:'overview',label:'概览'},{id:'deliveries',label:'交付'}],items,next_cursor:'second-items'});

test('flow UI bounds lazy bodies and prepends older records without page navigation',async()=>{
  const f=fixture(path=>{
    const fallback=base(path);if(fallback)return fallback;
    const url=new URL(path,'http://synthetic');
    if(url.pathname==='/api/flows')return {available:true,records:records.map(record=>({...record,title:(url.searchParams.has('cursor')?'page-two ':'')+record.title})),next_cursor:'second-list'};
    if(url.pathname.endsWith('/text'))return {id:'body',text:'B'.repeat(18000),truncated:true};
    return detail(records[0],rows(url.searchParams.has('cursor')?'second-':'first-'));
  });
  await connect(f);f.app.activateView('broker');await wait(()=>f.elements.get('flow-list').children.length===20);
  assert(f.calls.some(path=>path.includes('/api/flows?')&&new URL(path,'http://synthetic').searchParams.get('limit')==='20'));
  const taskReads=f.calls.filter(path=>path.startsWith('/api/tasks')).length;for(const tick of f.intervals)tick();assert.equal(f.calls.filter(path=>path.startsWith('/api/tasks')).length,taskReads);
  f.elements.get('flow-list').children[0].emit('click');await wait(()=>f.elements.get('flow-items').children.length===20);
  assert.equal(f.elements.get('flow-items').children[0].querySelectorAll('.event-preview')[0].textContent.length,600);
  assert.equal(f.calls.filter(path=>path.includes('/text?')).length,0);
  const expand=buttons(f,'flow-items');expand[0].emit('click');await wait(()=>f.elements.get('flow-items').children[0].querySelectorAll('.event-body')[0].hidden===false);
  const firstBody=f.elements.get('flow-items').children[0].querySelectorAll('.event-body')[0];assert.equal(firstBody.children[0].textContent.length,16000);
  expand[1].emit('click');await wait(()=>f.elements.get('flow-items').children[1].querySelectorAll('.event-body')[0].hidden===false);assert.equal(firstBody.children.length,0);assert.equal(firstBody.hidden,true);
  expand[1].emit('click');f.elements.get('flow-inspector').scrollTop=0;f.elements.get('flow-inspector').emit('scroll');await wait(()=>f.elements.get('flow-items').children[0].textContent.includes('second-0'));assert.equal(f.elements.get('flow-items').children.length,40);assert(f.elements.get('flow-items').children.at(-1).textContent.includes('first-19'));
  f.elements.get('flows-next').emit('click');await wait(()=>f.elements.get('flow-list').children[0].textContent.includes('page-two'));assert.equal(f.elements.get('flow-list').children.length,20);
  f.elements.get('flow-query').value='synthetic:a/b';f.elements.get('flow-status').value='pending';f.elements.get('flow-filter-form').emit('submit');await wait(()=>f.calls.some(path=>{const u=new URL(path,'http://synthetic');return u.searchParams.get('query')==='synthetic:a/b'&&u.searchParams.get('status')==='pending';}));
});

test('kind changes cancel reads, clear incompatible filters and reject stale details',async()=>{
  let resolveOld,oldSignal;
  const f=fixture((path,options)=>{
    const fallback=base(path);if(fallback)return fallback;
    const url=new URL(path,'http://synthetic');
    if(url.pathname==='/api/flows')return {available:true,records:[{...records[0],kind:url.searchParams.get('kind')}],next_cursor:null};
    if(url.searchParams.get('section')==='deliveries')return {...detail(records[0],[{id:'delivery',title:'new section',preview:'latest'}]),section:'deliveries',next_cursor:null};
    oldSignal=options.signal;return new Promise(resolve=>{resolveOld=resolve;});
  });
  await connect(f);f.app.activateView('broker');await wait(()=>f.elements.get('flow-list').children.length===1&&f.elements.get('flow-list').attributes['aria-busy']==='false');f.elements.get('flow-list').children[0].emit('click');await wait(()=>Boolean(resolveOld));
  f.elements.get('flow-query').value='route-specific-id';f.elements.get('flow-status').value='waiting_capacity';
  f.elements.get('flow-kind').value='message';f.elements.get('flow-kind').emit('change');await wait(()=>f.elements.get('flow-list').children.length===1&&f.elements.get('flow-list').attributes['aria-busy']==='false');assert.equal(oldSignal.aborted,true);resolveOld(detail(records[0]));await new Promise(resolve=>setImmediate(resolve));assert.equal(f.elements.get('flow-items').children.length,0);assert.equal(f.elements.get('flow-record-title').textContent,'');assert.equal(f.elements.get('flow-document').hidden,true);
  let query=new URL(f.calls.filter(path=>path.startsWith('/api/flows?')).at(-1),'http://synthetic').searchParams;assert.equal(query.get('query'),'');assert.equal(query.get('status'),'');
  f.elements.get('flow-query').value='message-specific-id';f.app.activateView('main');await wait(()=>f.elements.get('flow-list').attributes['aria-busy']==='false');query=new URL(f.calls.filter(path=>path.startsWith('/api/flows?')).at(-1),'http://synthetic').searchParams;assert.equal(query.get('kind'),'main');assert.equal(query.get('query'),'');
  f.app.activateView('branches');assert.equal(f.elements.get('flow-list').children.length,0);assert.equal(f.elements.get('flows-workspace').hidden,true);
});

test('main and Router process views use encoded exact IDs and lazy bounded native events',async()=>{
  const record={id:'synthetic:turn/1',kind:'main',title:'Synthetic main',status:'completed',has_session:true};
  const f=fixture(path=>{
    const fallback=base(path);if(fallback)return fallback;
    const url=new URL(path,'http://synthetic');
    if(url.pathname==='/api/flows')return {available:true,records:[record],next_cursor:null};
    if(url.pathname.endsWith('/events'))return {items:Array.from({length:34},(_,i)=>({id:'event-'+i,kind:i%2?'thinking':'tool',title:'native event '+i,preview:'event',ref:'native:ref/'+i})),next_cursor:'older-native',notice:'仅此 Main 轮次的可验证范围'};
    if(url.pathname.endsWith('/event-detail'))return {text:'native body',truncated:false};
    return {...detail(record,[{id:'linked',title:'exact linked Router',preview:'metadata',link:{kind:'router',id:'router:synthetic/2'}}]),next_cursor:null};
  });
  await connect(f);f.app.activateView('main');await wait(()=>f.elements.get('flow-list').children.length===1&&f.elements.get('flow-list').attributes['aria-busy']==='false');f.elements.get('flow-list').children[0].emit('click');await wait(()=>buttons(f,'flow-sections','.flow-section').length===3);
  assert.equal(f.elements.get('flow-record-status').textContent,'处理完成');assert(f.calls.some(path=>path.startsWith('/api/flows/main/synthetic%3Aturn%2F1?')));
  buttons(f,'flow-sections','.flow-section').at(-1).emit('click');await wait(()=>f.elements.get('flow-items').children.length===30);assert(f.calls.some(path=>path.includes('/events?limit=30')));assert(f.elements.get('flow-detail-notice').textContent.includes('可验证范围'));
  buttons(f,'flow-items')[0].emit('click');await wait(()=>f.elements.get('flow-items').textContent.includes('native body'));assert(f.calls.some(path=>path.includes('/event-detail?ref=native%3Aref%2F29')));
  buttons(f,'flow-sections','.flow-section')[0].emit('click');await wait(()=>buttons(f,'flow-items','.flow-link').length===1);buttons(f,'flow-items','.flow-link')[0].emit('click');await wait(()=>f.calls.some(path=>path.startsWith('/api/flows/router/router%3Asynthetic%2F2?')));assert.equal(f.app.state.view,'main');assert.equal(f.elements.get('flow-heading').textContent,'Main');
});

test('Main, Router and linked branch nodes have explicit roles; unknown associations stay neutral',async()=>{
  const f=fixture(path=>{
    const fallback=base(path);if(fallback)return fallback;
    const url=new URL(path,'http://synthetic');
    const kind=url.searchParams.get('kind')||url.pathname.split('/')[3];
    const record={id:'synthetic-role',kind,title:'Role test',status:'failed',has_session:true};
    if(url.pathname==='/api/flows')return {records:[record],next_cursor:null};
    if(url.pathname.endsWith('/events'))return {items:[{id:'event',kind:'tool',title:'tool',status:'failed'}],next_cursor:null};
    return {...detail(record,['main','router','task','unknown'].map((target,i)=>({id:'node-'+i,title:'Linked '+target,link:{kind:target,id:'synthetic-'+i}}))),next_cursor:null};
  });
  await connect(f);
  for(const kind of ['main','router']){
    f.app.activateView(kind==='main'?'main':'broker',{kind});
    await wait(()=>f.elements.get('flow-list').attributes['aria-busy']==='false'&&f.elements.get('flow-list').children[0]?.className.includes('role-'+kind));
    f.elements.get('flow-list').children[0].emit('click');
    await wait(()=>f.elements.get('flow-items').children.length===4);
    assert(f.elements.get('flow-document').className.includes('role-'+kind));
    assert.equal(f.elements.get('flow-record-status').className,'status-badge status-failed');
    const nodes=f.elements.get('flow-items').children;
    for(const [i,role] of ['main','router','branch','neutral'].entries())assert(nodes[i].className.includes('role-'+role));
    for(const [i,label] of ['Main','Router','Branch'].entries())assert(nodes[i].textContent.includes(label));
    buttons(f,'flow-sections','.flow-section').at(-1).emit('click');
    await wait(()=>f.elements.get('flow-items').attributes['aria-busy']==='false'&&f.elements.get('flow-items').children.length===1);
    assert(f.elements.get('flow-items').children[0].className.includes('role-'+kind));
    assert.equal(buttons(f,'flow-items','.event-status')[0].className,'event-status is-error');
  }
});

test('missing observations and gaps are visible; 401 clears all flow text and ignores deferred bodies',async()=>{
  let resolveBody,unauthorized=false;
  const f=fixture(path=>{
    const fallback=base(path);if(fallback)return fallback;
    const url=new URL(path,'http://synthetic');
    if(url.pathname==='/api/flows')return unauthorized?{status:401,data:{error:{message:'synthetic expired'}}}:{available:false,records:[records[0]],next_cursor:null,notice:'执行上下文缺少扩展字段',gaps:['旧路由未记录对应 Router 会话']};
    if(url.pathname.endsWith('/text'))return new Promise(resolve=>{resolveBody=resolve;});
    return {...detail(records[0],[{id:'one',title:'Synthetic body',preview:'preview',ref:'opaque'}]),gaps:['缺少可验证交付关联']};
  });
  await connect(f);f.app.activateView('broker');await wait(()=>f.elements.get('flow-list').children.length===1&&f.elements.get('flow-list').attributes['aria-busy']==='false');assert.equal(f.elements.get('flow-list-notice').hidden,false);assert.match(f.elements.get('flow-list-gaps').textContent,/旧路由/);
  f.elements.get('flow-list').children[0].emit('click');await wait(()=>buttons(f,'flow-items').length===1);assert.match(f.elements.get('flow-detail-gaps').textContent,/交付关联/);buttons(f,'flow-items')[0].emit('click');await wait(()=>Boolean(resolveBody));unauthorized=true;f.elements.get('refresh-flows').emit('click');await wait(()=>!f.app.state.connected);
  resolveBody({text:'must remain invisible'});await new Promise(resolve=>setImmediate(resolve));for(const id of ['flow-items','flow-record-title','flow-record-preview','flow-list','flow-detail-gaps','flow-list-gaps'])assert.equal(f.elements.get(id).textContent,'');assert.equal(f.elements.get('flows-workspace').hidden,true);assert.equal(f.elements.get('view-navigation').hidden,true);
});

test('task links fetch exact task metadata and switch to the branch process view',async()=>{
  const task={id:'task:synthetic/3',title:'Synthetic linked task',executor:'pi-subagents-sdk',status:'completed',revision:1,updated:1};
  const f=fixture(path=>{
    if(path==='/api/status')return {connected:true};
    if(path.startsWith('/api/tasks?'))return {tasks:[],next_cursor:null};
    if(path==='/api/tasks/task%3Asynthetic%2F3')return {task};
    if(path.startsWith('/api/tasks/task%3Asynthetic%2F3/events'))return {items:[],next_cursor:null};
    if(path.startsWith('/api/flows?'))return {available:true,records:[records[0]],next_cursor:null};
    return {...detail(records[0],[{id:'task-link',title:'关联任务',link:{kind:'task',id:task.id}}]),next_cursor:null};
  });
  await connect(f);f.app.activateView('broker');await wait(()=>f.elements.get('flow-list').children.length===1&&f.elements.get('flow-list').attributes['aria-busy']==='false');f.elements.get('flow-list').children[0].emit('click');await wait(()=>buttons(f,'flow-items','.flow-link').length===1);buttons(f,'flow-items','.flow-link')[0].emit('click');await wait(()=>f.elements.get('task-title').textContent===task.title);assert.equal(f.app.state.view,'branches');assert(f.calls.includes('/api/tasks/task%3Asynthetic%2F3'));assert.equal(f.elements.get('flow-list').children.length,0);
});

test('changing a section or record drops expanded text and prevents deferred text from reappearing',async()=>{
  let resolveText,textSignal;
  const f=fixture((path,options)=>{
    const fallback=base(path);if(fallback)return fallback;
    const url=new URL(path,'http://synthetic');
    if(url.pathname==='/api/flows')return {available:true,records:records.slice(0,2),next_cursor:null};
    if(url.pathname.endsWith('/text')){textSignal=options.signal;return new Promise(resolve=>{resolveText=resolve;});}
    const second=url.pathname.includes('synthetic-route%3A1');
    const delivery=url.searchParams.get('section')==='deliveries';
    return {...detail(records[second?1:0],delivery?[{id:'delivery-only',title:'delivery page',preview:'delivery metadata'}]:[{id:'body-only',title:'body entry',ref:'opaque'}]),section:delivery?'deliveries':'overview',next_cursor:null};
  });
  await connect(f);f.app.activateView('broker');await wait(()=>f.elements.get('flow-list').children.length===2);f.elements.get('flow-list').children[0].emit('click');await wait(()=>buttons(f,'flow-items').length===1);buttons(f,'flow-items')[0].emit('click');await wait(()=>Boolean(resolveText));buttons(f,'flow-sections','.flow-section')[1].emit('click');await wait(()=>f.elements.get('flow-items').textContent.includes('delivery page'));assert.equal(textSignal.aborted,true);resolveText({text:'old deferred body'});await new Promise(resolve=>setImmediate(resolve));assert(!f.elements.get('flow-items').textContent.includes('old deferred body'));f.elements.get('flow-list').children[1].emit('click');await wait(()=>f.elements.get('flow-record-title').textContent===records[1].title);assert(!f.elements.get('flow-items').textContent.includes('delivery page'));
});

test('Main graph keeps its root and menu while inspecting Router, then expands linked layers',async()=>{
  const root={id:'main:graph/1',kind:'main',title:'Graph root',status:'delivered'};
  const router={key:'router:router:graph/2',id:'router:graph/2',kind:'router',title:'Graph router',status:'completed',depth:1};
  const task={key:'task:task:graph/3@4',id:'task:graph/3',kind:'task',title:'Versioned branch',revision:4,status:'completed',depth:2};
  const f=fixture(path=>{
    const fallback=base(path);if(fallback)return fallback;
    const url=new URL(path,'http://synthetic');
    if(url.pathname==='/api/flows')return {records:[root],next_cursor:null};
    if(url.pathname.endsWith('/graph'))return {root:{kind:'main',id:root.id},nodes:url.searchParams.has('cursor')?[task]:[{...root,key:'main:'+root.id,depth:0},router],edges:[{from:'main:'+root.id,to:router.key,label:'route'}],next_cursor:url.searchParams.has('cursor')?null:'three-more',gaps:[]};
    const record=url.pathname.includes('/router/')?router:root;
    return {...detail(record,[{id:'one',title:record.title}]),next_cursor:null};
  });
  await connect(f);f.app.activateView('main');await wait(()=>f.elements.get('flow-list').children.length===1&&f.elements.get('flow-list').attributes['aria-busy']==='false');f.elements.get('flow-list').children[0].emit('click');await wait(()=>buttons(f,'graph-nodes','.graph-node').length===2);
  buttons(f,'graph-nodes','.graph-node')[1].emit('click');await wait(()=>f.elements.get('flow-record-title').textContent===router.title);
  assert.equal(f.app.state.view,'main');assert.equal(f.elements.get('flow-heading').textContent,'Main');assert.equal(f.elements.get('flow-list').children[0].attributes['aria-pressed'],'true');assert.equal(f.elements.get('graph-panel').hidden,false);
  f.elements.get('graph-more').emit('click');await wait(()=>buttons(f,'graph-nodes','.graph-node').length===3);assert.equal(f.elements.get('graph-more').hidden,true);assert(buttons(f,'graph-nodes','.graph-node')[2].textContent.includes('v4'));
  f.app.activateView('branches');assert.equal(f.elements.get('graph-nodes').textContent,'');assert.equal(f.elements.get('flow-record-title').textContent,'');
});

test('new native pages are joined through the known anchor and keep the latest arrow until scrolling',async()=>{
  const record={id:'main-new',kind:'main',title:'New records',status:'running',has_session:true};let growing=false;
  const event=i=>({id:'event-'+i,kind:'assistant',title:'event '+i,preview:'saved '+i});
  const f=fixture(path=>{
    const fallback=base(path);if(fallback)return fallback;const url=new URL(path,'http://synthetic');
    if(url.pathname==='/api/flows')return {records:[record],next_cursor:null};
    if(url.pathname.endsWith('/graph'))return {nodes:[],edges:[],next_cursor:null,gaps:[]};
    if(url.pathname.endsWith('/events')){
      if(!growing)return {items:[event(3),event(2),event(1)],next_cursor:null,order:'desc'};
      return url.searchParams.has('cursor')?{items:[event(4),event(3),event(2)],next_cursor:null,order:'desc'}:{items:[event(7),event(6),event(5)],next_cursor:'bridge',order:'desc'};
    }
    return {...detail(record,[]),next_cursor:null};
  });
  await connect(f);f.app.activateView('main');await wait(()=>f.elements.get('flow-list').children.length===1&&f.elements.get('flow-list').attributes['aria-busy']==='false');f.elements.get('flow-list').children[0].emit('click');await wait(()=>buttons(f,'flow-sections','.flow-section').length===3);buttons(f,'flow-sections','.flow-section').at(-1).emit('click');await wait(()=>f.elements.get('flow-items').children.length===3);
  const scroller=f.elements.get('flow-inspector');scroller.scrollTop=200;growing=true;for(const tick of f.intervals)tick();await wait(()=>f.elements.get('flow-items').children.length===7);
  assert.deepEqual(f.elements.get('flow-items').children.map(el=>el.dataset.itemId),Array.from({length:7},(_,i)=>'event-'+(i+1)));assert.equal(f.elements.get('flow-items-latest').hidden,false);assert.equal(scroller.scrollTop,200);
  for(const tick of f.intervals)tick();await wait(()=>f.elements.get('flow-items').attributes['aria-busy']==='false');assert.equal(f.elements.get('flow-items-latest').hidden,false);
  f.elements.get('flow-items-latest').emit('click');await wait(()=>f.elements.get('flow-items-latest').hidden);assert.equal(scroller.scrollTop,1000);
});

test('poll refreshes every known native item in the overlapping page and uses its new detail reference',async()=>{
  const record={id:'same-items',kind:'main',title:'Mutable native item',status:'running',has_session:true};let completed=false;
  const f=fixture(path=>{
    const fallback=base(path);if(fallback)return fallback;const url=new URL(path,'http://synthetic');
    if(url.pathname==='/api/flows')return {records:[record],next_cursor:null};
    if(url.pathname.endsWith('/graph'))return {nodes:[],edges:[],next_cursor:null,gaps:[]};
    if(url.pathname.endsWith('/events'))return {items:[{id:'last',kind:'assistant',title:'unchanged',preview:'same',ref:'last-ref'},{id:'tool',kind:'tool',title:'saved tool',status:completed?'completed':'running',preview:completed?'tool finished':'tool executing',ref:completed?'fresh-tool-ref':'old-tool-ref'},{id:'first',kind:'user',title:'input',preview:'start',ref:'input-ref'}],next_cursor:null,order:'desc'};
    if(url.pathname.endsWith('/event-detail'))return {text:'tool result using current reference'};
    return {...detail(record,[]),next_cursor:null};
  });
  await connect(f);f.app.activateView('main');await wait(()=>f.elements.get('flow-list').attributes['aria-busy']==='false');f.elements.get('flow-list').children[0].emit('click');await wait(()=>buttons(f,'flow-sections','.flow-section').length===3);buttons(f,'flow-sections','.flow-section').at(-1).emit('click');await wait(()=>f.elements.get('flow-items').children.length===3);
  const scroller=f.elements.get('flow-inspector');scroller.scrollTop=230;completed=true;for(const tick of f.intervals)tick();await wait(()=>f.elements.get('flow-items').textContent.includes('tool finished'));
  assert.equal(f.elements.get('flow-items').children.length,3);assert.equal(scroller.scrollTop,230);assert.equal(f.elements.get('flow-items-latest').hidden,false);assert.equal(buttons(f,'flow-items','.event-status')[0].textContent,'处理完成');
  buttons(f,'flow-items')[1].emit('click');await wait(()=>f.calls.some(path=>path.includes('/event-detail?ref=fresh-tool-ref')));assert(!f.calls.some(path=>path.includes('/event-detail?ref=old-tool-ref')));
});

test('one latest click continues beyond one catch-up budget until every new page reaches the anchor',async()=>{
  const record={id:'many-new-pages',kind:'main',title:'Catch-up pages',status:'running',has_session:true};let growing=false;
  const event=i=>({id:'seq-'+i,kind:'assistant',title:'sequence '+i,preview:'record '+i});
  const f=fixture(path=>{
    const fallback=base(path);if(fallback)return fallback;const url=new URL(path,'http://synthetic');
    if(url.pathname==='/api/flows')return {records:[record],next_cursor:null};
    if(url.pathname.endsWith('/graph'))return {nodes:[],edges:[],next_cursor:null,gaps:[]};
    if(url.pathname.endsWith('/events')){const i=growing?Number(url.searchParams.get('cursor')??30):0;return {items:[event(i)],next_cursor:i>0?String(i-1):null,order:'desc'};}
    return {...detail(record,[]),next_cursor:null};
  });
  await connect(f);f.app.activateView('main');await wait(()=>f.elements.get('flow-list').attributes['aria-busy']==='false');f.elements.get('flow-list').children[0].emit('click');await wait(()=>buttons(f,'flow-sections','.flow-section').length===3);buttons(f,'flow-sections','.flow-section').at(-1).emit('click');await wait(()=>f.elements.get('flow-items').children[0]?.dataset.itemId==='seq-0');
  growing=true;for(const tick of f.intervals)tick();await wait(()=>f.elements.get('flow-items-scroll-status').textContent.includes('正在连续读取'));assert.equal(f.elements.get('flow-items').children.length,1);assert.equal(f.elements.get('flow-items-latest').hidden,false);
  f.elements.get('flow-items-latest').emit('click');await wait(()=>f.elements.get('flow-items').children.length===31&&f.elements.get('flow-items-latest').hidden);
  assert.deepEqual(f.elements.get('flow-items').children.map(el=>el.dataset.itemId),Array.from({length:31},(_,i)=>'seq-'+i));assert.equal(f.elements.get('flow-inspector').scrollTop,1000);
});

test('Main source defaults to user, resets pagination on change, and polling uses only applied filters',async()=>{
  const record={id:'source-filter',kind:'main',title:'Source filter',status:'delivered'};
  const f=fixture(path=>{const fallback=base(path);if(fallback)return fallback;return {records:[record],next_cursor:'next-source-page'};});
  await connect(f);await wait(()=>f.elements.get('flow-list').attributes['aria-busy']==='false');
  const query=()=>new URL(f.calls.filter(path=>path.startsWith('/api/flows?')).at(-1),'http://synthetic').searchParams;
  assert.equal(query().get('kind'),'main');assert.equal(query().get('source'),'user');assert.equal(f.elements.get('flow-source').hidden,false);
  f.elements.get('flows-next').emit('click');await wait(()=>f.elements.get('flow-list').attributes['aria-busy']==='false');assert.equal(query().get('cursor'),'next-source-page');
  f.elements.get('flow-query').value='unfinished search';f.elements.get('flow-status').value='failed';
  for(const tick of f.intervals)tick();await wait(()=>f.elements.get('flow-list').attributes['aria-busy']==='false');
  assert.equal(query().get('query'),'');assert.equal(query().get('status'),'');assert.equal(query().get('cursor'),'next-source-page');
  f.elements.get('flow-source').value='review';f.elements.get('flow-source').emit('change');await wait(()=>f.elements.get('flow-list').attributes['aria-busy']==='false');
  assert.equal(query().get('source'),'review');assert.equal(query().has('cursor'),false);assert.equal(query().get('query'),'');assert.equal(f.elements.get('flows-page').textContent,'第 1 页');
  f.elements.get('flow-filter-form').emit('submit');await wait(()=>f.elements.get('flow-list').attributes['aria-busy']==='false');assert.equal(query().get('query'),'unfinished search');assert.equal(query().get('status'),'failed');
  f.app.activateView('broker');await wait(()=>f.elements.get('flow-list').attributes['aria-busy']==='false');assert.equal(query().has('source'),false);assert.equal(f.elements.get('flow-source').hidden,true);
});

test('empty Main results replace the loading message and a delayed poll keeps cards and controls stable',async()=>{
  let stage='empty',releaseList,releaseDetail;
  const record={id:'stable-main',kind:'main',title:'Stable Main',status:'running'};
  const first={id:'stable-input',title:'Input',preview:'same input'},second={id:'changed-result',title:'Result',preview:'pending'};
  const response=()=>({...detail(record,[first,second]),gaps:['Synthetic gap'],next_cursor:null});
  const f=fixture(path=>{
    const fallback=base(path);if(fallback)return fallback;const url=new URL(path,'http://synthetic');
    if(url.pathname==='/api/flows')return stage==='empty'?{records:[],next_cursor:null}:stage==='poll'?new Promise(resolve=>{releaseList=resolve;}):{records:[record],next_cursor:null};
    if(url.pathname.endsWith('/graph'))return {nodes:[],edges:[],next_cursor:null,gaps:[]};
    return stage==='poll'?new Promise(resolve=>{releaseDetail=resolve;}):response();
  });
  await connect(f);await wait(()=>f.elements.get('flow-list').attributes['aria-busy']==='false');assert.equal(f.elements.get('flow-list').textContent,'没有匹配的运行记录。');
  stage='initial';f.elements.get('refresh-flows').emit('click');await wait(()=>f.elements.get('flow-list').children[0]?.dataset.recordId===record.id);f.elements.get('flow-list').children[0].emit('click');await wait(()=>f.elements.get('flow-items').children.length===2);
  const card=f.elements.get('flow-list').children[0],input=f.elements.get('flow-items').children[0],result=f.elements.get('flow-items').children[1],section=f.elements.get('flow-sections').children[0],gap=f.elements.get('flow-detail-gaps').children[0];f.elements.get('flow-inspector').scrollTop=157;
  stage='poll';for(const tick of f.intervals)tick();await wait(()=>releaseList&&releaseDetail);
  assert.equal(f.elements.get('flow-list').children[0],card);assert.equal(f.elements.get('flow-items').children[0],input);assert.equal(f.elements.get('refresh-flows').disabled,false);assert.equal(f.elements.get('refresh-flow-record').disabled,false);
  const updated=response();updated.items=[first,{...second,preview:'finished'}];releaseList({records:[record],next_cursor:null});releaseDetail(updated);await wait(()=>f.elements.get('flow-items').textContent.includes('finished'));
  assert.equal(f.elements.get('flow-list').children[0],card);assert.equal(f.elements.get('flow-items').children[0],input);assert.notEqual(f.elements.get('flow-items').children[1],result);assert.equal(f.elements.get('flow-sections').children[0],section);assert.equal(f.elements.get('flow-detail-gaps').children[0],gap);assert.equal(f.elements.get('flow-inspector').scrollTop,157);
});

test('graph fullscreen preserves selection and nodes, restores scroll and exits with Escape or view change',async()=>{
  const record={id:'fullscreen-main',kind:'main',title:'Fullscreen Main',status:'running'},node={...record,key:'main:fullscreen-main',depth:0};
  const f=fixture(path=>{const fallback=base(path);if(fallback)return fallback;const url=new URL(path,'http://synthetic');if(url.pathname==='/api/flows')return {records:[record],next_cursor:null};if(url.pathname.endsWith('/graph'))return {nodes:[node],edges:[],next_cursor:null,gaps:[]};return {...detail(record,[]),next_cursor:null};});
  await connect(f);await wait(()=>f.elements.get('flow-list').attributes['aria-busy']==='false');f.elements.get('flow-list').children[0].emit('click');await wait(()=>buttons(f,'graph-nodes','.graph-node').length===1);
  const panel=f.elements.get('graph-panel'),toggle=f.elements.get('graph-fullscreen'),graphNode=buttons(f,'graph-nodes','.graph-node')[0];panel.scrollTop=133;toggle.emit('click');
  assert(panel.className.includes('is-fullscreen'));assert.equal(panel.attributes.role,'dialog');assert.equal(panel.attributes['aria-modal'],'true');assert.equal(toggle.attributes['aria-pressed'],'true');assert.equal(f.elements.get('flow-inspector').inert,true);assert.equal(f.elements.get('view-navigation').inert,true);assert.equal(f.document.activeElement,toggle);assert.equal(buttons(f,'graph-nodes','.graph-node')[0],graphNode);
  panel.scrollTop=9;f.documentListeners.get('keydown')({key:'Escape',preventDefault(){}});assert(!panel.className.includes('is-fullscreen'));assert.equal(toggle.textContent,'全屏');assert.equal(panel.attributes.role,undefined);assert.equal(panel.scrollTop,133);assert.equal(f.elements.get('flow-inspector').inert,false);assert.equal(f.elements.get('view-navigation').inert,false);
  toggle.emit('click');f.app.activateView('branches');assert(!panel.className.includes('is-fullscreen'));assert.equal(f.elements.get('view-navigation').inert,false);assert.equal(toggle.attributes['aria-pressed'],'false');
});

test('Router opens connected domain Bernard branch instances and refreshes live status',async()=>{
  const longResponsibility='协调交付与验收。'.repeat(90)+'<示例>';
  const nodes=[
    {id:'delivery',executor_id:'bernard:delivery',responsibility:longResponsibility},
    {id:'research',executor_id:'bernard:research',responsibility:'核对研究证据'},
  ];
  let topology={revision:1,nodes,routing:'enabled',upstream_enabled:true};
  const f=fixture(path=>{
    const fallback=base(path);if(fallback)return fallback;
    if(path==='/api/router-topology')return topology;
    return {records:[],next_cursor:null};
  });
  await connect(f);
  assert.equal(f.elements.get('open-router-topology').hidden,true);
  f.app.activateView('broker');
  assert.equal(f.elements.get('open-router-topology').hidden,false);
  assert(!f.calls.includes('/api/router-topology'));
  f.elements.get('open-router-topology').emit('click');
  const box=f.elements.get('router-topology-roots');
  await wait(()=>box.textContent.includes(longResponsibility));
  assert.equal(f.elements.get('flow-topology').hidden,false);
  assert.match(f.elements.get('router-topology-version').textContent,/2/);
  assert.match(f.elements.get('router-topology-status').textContent,/已接入/);
  assert.equal(box.children.length,2);
  assert.match(box.children[0].textContent,/delivery/);
  assert.equal(box.children[0].querySelector('.topology-responsibility').textContent,longResponsibility);
  assert.match(box.children[1].textContent,/research.*核对研究证据/s);

  topology={revision:1,nodes:[nodes[1]],routing:'unavailable',upstream_enabled:null};
  f.elements.get('refresh-router-topology').emit('click');
  await wait(()=>f.elements.get('router-topology-version').textContent.includes('1'));
  assert.match(f.elements.get('router-topology-notice').textContent,/已投影/);
  assert(!box.textContent.includes('delivery'));
  f.elements.get('close-router-topology').emit('click');
  assert.equal(f.elements.get('flow-topology').hidden,true);
  assert.equal(box.textContent,'');
});

test('leaving Router cancels a topology read and clears its content',async()=>{
  let finishTopology, signal;
  const f=fixture((path,options)=>{
    const fallback=base(path);if(fallback)return fallback;
    if(path==='/api/router-topology'){
      signal=options.signal;
      return new Promise(resolve=>{finishTopology=resolve;});
    }
    return {records:[],next_cursor:null};
  });
  await connect(f);
  f.app.activateView('broker');
  f.elements.get('open-router-topology').emit('click');
  await wait(()=>Boolean(finishTopology));
  f.app.activateView('main');
  assert.equal(signal.aborted,true);
  finishTopology({revision:1,nodes:[{id:'late',responsibility:'过时的职责'}],routing:'enabled',upstream_enabled:false});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.elements.get('flow-topology').hidden,true);
  assert.equal(f.elements.get('router-topology-roots').textContent,'');
});
