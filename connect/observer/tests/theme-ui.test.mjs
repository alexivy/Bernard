import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../public/theme.js', import.meta.url), 'utf8');
function fixture({stored, systemDark=false, readError=false, writeError=false, mediaError=false}={}) {
  const saved=[],attributes={},button={addEventListener(name,fn){this[name]=fn;},setAttribute(name,value){attributes[name]=value;}};
  let ready;
  const document={documentElement:{dataset:{}},getElementById:()=>button,addEventListener(name,fn){assert.equal(name,'DOMContentLoaded');ready=fn;}};
  vm.runInNewContext(source,{document,localStorage:{getItem(key){assert.equal(key,'bernard-observer-theme');if(readError)throw Error('blocked');return stored;},setItem(key,value){if(writeError)throw Error('blocked');saved.push([key,value]);}},matchMedia(query){assert.equal(query,'(prefers-color-scheme: dark)');if(mediaError)throw Error('unavailable');return {matches:systemDark};}});
  return {document,button,attributes,saved,ready:()=>ready()};
}

test('theme is applied before DOM ready, toggles accessibly and restores a saved choice after refresh',()=>{
  const f=fixture({systemDark:true});
  assert.equal(f.document.documentElement.dataset.theme,'dark');
  f.ready();assert.equal(f.attributes['aria-pressed'],'true');assert.equal(f.button.title,'切换为浅色模式');
  f.button.click();assert.equal(f.document.documentElement.dataset.theme,'light');assert.equal(f.attributes['aria-pressed'],'false');
  assert.deepEqual(f.saved,[['bernard-observer-theme','light']]);
  const refreshed=fixture({stored:f.saved.at(-1)[1],systemDark:true});refreshed.ready();
  assert.equal(refreshed.document.documentElement.dataset.theme,'light');
  refreshed.button.click();assert.equal(refreshed.document.documentElement.dataset.theme,'dark');
});

test('invalid, absent and blocked preferences degrade to the system, then light if APIs fail',()=>{
  for(const stored of [undefined,null,'invalid','<script>','']){
    assert.equal(fixture({stored,systemDark:true}).document.documentElement.dataset.theme,'dark');
    assert.equal(fixture({stored}).document.documentElement.dataset.theme,'light');
  }
  const blocked=fixture({readError:true,writeError:true,systemDark:true});blocked.ready();
  blocked.button.click();assert.equal(blocked.document.documentElement.dataset.theme,'light');
  assert.equal(blocked.saved.length,0);
  assert.equal(fixture({readError:true,mediaError:true}).document.documentElement.dataset.theme,'light');
  assert.equal(fixture({stored:'dark',mediaError:true}).document.documentElement.dataset.theme,'dark');
});

const css=readFileSync(new URL('../public/theme.css',import.meta.url),'utf8');
function palette(selector){const block=css.slice(css.indexOf(selector)).match(/\{([^}]+)\}/)[1];return Object.fromEntries([...block.matchAll(/--([a-z-]+):\s*(#[\da-f]{6})/gi)].map(([,key,value])=>[key,value]));}
function luminance(hex){const rgb=hex.slice(1).match(/../g).map(v=>parseInt(v,16)/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4);return rgb[0]*.2126+rgb[1]*.7152+rgb[2]*.0722;}
function contrast(a,b){const x=luminance(a),y=luminance(b);return (Math.max(x,y)+.05)/(Math.min(x,y)+.05);}
test('light/dark semantic text and role tokens meet 4.5:1 on their surfaces (not a browser visual test)',()=>{
  for(const selector of [':root {',':root[data-theme="dark"]']){
    const p=palette(selector);
    for(const background of ['canvas','paper','panel','soft','hover','selected','main-bg','router-bg','branch-bg','neutral-bg']){
      for(const ink of ['text','secondary','muted'])assert(contrast(p[ink],p[background])>=4.5,`${selector}: ${ink} on ${background}`);
    }
    for(const role of ['main','router','branch','neutral']){
      for(const surface of ['paper','panel',role+'-bg'])assert(contrast(p[role],p[surface])>=4.5,`${selector}: ${role} on ${surface}`);
    }
    for(const state of ['success','error','warning'])assert(contrast(p[state],p[state+'-bg'])>=4.5,`${selector}: ${state}`);
    assert(contrast(p['accent-ink'],p.accent)>=4.5,`${selector}: primary button`);
  }
});

test('early same-origin theme assets and role hooks cover auth, navigation and branch view',()=>{
  const html=readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
  assert(html.indexOf('src="/theme.js"')<html.indexOf('href="/style.css"'));
  assert(html.includes('href="/theme.css"'));assert.match(html,/id="theme-toggle"[^>]+aria-pressed="false"/);
  assert.match(html,/id="workspace" class="workspace role-branch"/);
  for(const selector of ['.auth-panel','.memory-body','.flow-section.is-active','button:disabled','textarea,summary):focus-visible','.event-status.is-error','.role-router','.role-main','.role-branch'])assert(css.includes(selector),selector);
});
