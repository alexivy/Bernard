import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const endpoint={version:1,generation:'0'.repeat(24),advertisedOrigin:'http://127.0.0.1:9830',apiBase:'/api/observer/'+('0'.repeat(24))+'/',instanceName:'Hybrid Super Agent'};

function fixture(){
  const elements = new Map();
  class Element {
    constructor(){this.children=[];this.dataset={};this.value='';this.listeners={};this.checked=false;this.parentElement=null;this.classList={toggle(){}};}
    append(...children){for(const child of children){if(child&&typeof child==='object')child.parentElement=this;this.children.push(child);}}
    replaceChildren(...children){this.children=[];this.append(...children);}
    insertBefore(child,before){child.remove();const index=before?this.children.indexOf(before):this.children.length;this.children.splice(index,0,child);child.parentElement=this;}
    remove(){if(this.parentElement)this.parentElement.children=this.parentElement.children.filter(child=>child!==this);this.parentElement=null;}
    setAttribute(){}
    addEventListener(name,fn){this.listeners[name]=fn;}
    querySelectorAll(){return [];}
  }
  const html=readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
  for(const match of html.matchAll(/\bid="([^"]+)"/g))elements.set(match[1],new Element());
  for(const kind of ['user','assistant','thinking','tool','system']){const input=elements.get('event-kind-'+kind);input.value=kind;input.checked=['user','assistant'].includes(kind);}
  const document={getElementById:id=>elements.get(id),createElement:()=>new Element(),createTextNode:text=>text,addEventListener(){}};
  const app=readFileSync(new URL('../public/app.js',import.meta.url),'utf8').replace(/^import .*;\s*$/gm,'').replace(/\nconnect\(\);\s*$/,'');
  const context={document,URL,URLSearchParams,AbortController,Map,Set,Intl,Date,location:{origin:endpoint.advertisedOrigin},__BERNARD_OBSERVER_ENDPOINT__:endpoint,setInterval(){},setTimeout,clearTimeout,createMemoryView:()=>({}),createFlowsView:()=>({}),createMainHealthView:()=>({deactivate(){},reset(){},activate(){}})};
  vm.runInNewContext(app+'\nglobalThis.testApp={state,renderFilteredEvents};',context);
  return {elements,...context.testApp};
}

test('branch defaults to input and assistant and supports independent checkbox combinations', () => {
  const {elements,state,renderFilteredEvents}=fixture();
  state.eventItems=[{id:'input',kind:'user',title:'input'},{id:'assistant',kind:'assistant',title:'reply'},{id:'tool',kind:'tool',title:'tool'},{id:'thought',kind:'thinking',title:'thought'}];
  renderFilteredEvents(0,'task');assert.equal(elements.get('event-list').children.length,2);assert.equal(elements.get('event-kind-summary').textContent,'输入、助手');
  elements.get('event-kind-tool').checked=true;elements.get('event-kind-filter').listeners.change();
  assert.equal(elements.get('event-list').children.length,3);assert.equal(elements.get('event-list').children[2].className,'event-card role-branch kind-tool');
  elements.get('event-kind-user').checked=false;elements.get('event-kind-assistant').checked=false;elements.get('event-kind-filter').listeners.change();
  assert.equal(elements.get('event-list').children.length,1);assert.equal(elements.get('event-list').children[0].className,'event-card role-branch kind-tool');
  elements.get('event-kind-tool').checked=false;elements.get('event-kind-filter').listeners.change();
  assert.equal(elements.get('event-list').children[0].textContent,'请选择要展示的过程信息类型。');assert.equal(elements.get('event-kind-summary').textContent,'未选择类型');
});
