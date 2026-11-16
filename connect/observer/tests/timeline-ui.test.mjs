import test from 'node:test';
import assert from 'node:assert/strict';
import {createTimeline} from '../public/timeline.js';

function element(){return {scrollTop:200,scrollHeight:1000,clientHeight:300,hidden:true,disabled:false,listeners:new Map(),setAttribute(){},addEventListener(name,fn){this.listeners.set(name,fn);},removeEventListener(name){this.listeners.delete(name);}};}

test('timeline keeps prepend position and new indication until reaching the bottom',async()=>{
  const container=element(),jump=element();let reads=0;
  const timeline=createTimeline({container,jump,loadOlder(){reads++;},isActive:()=>true});
  timeline.update({hasOlder:true,hasNew:true});assert.equal(jump.hidden,false);
  timeline.update({hasOlder:false});assert.equal(jump.hidden,false);
  timeline.preservePrepend(()=>{container.scrollHeight+=350;});assert.equal(container.scrollTop,550);
  container.scrollTop=0;timeline.update({hasOlder:true});await container.listeners.get('scroll')();assert.equal(reads,1);assert.equal(jump.hidden,false);
  container.scrollTop=1100;await container.listeners.get('scroll')();assert.equal(jump.hidden,true);
});

test('latest jump waits for a complete read and preserves the arrow after incomplete or failed reads',async()=>{
  const container=element(),jump=element();let ready=false;
  const timeline=createTimeline({container,jump,loadLatest:async()=>ready});
  timeline.update({hasNew:true});await jump.listeners.get('click')();assert.equal(container.scrollTop,200);assert.equal(jump.hidden,false);
  ready=true;await jump.listeners.get('click')();assert.equal(container.scrollTop,1000);assert.equal(jump.hidden,true);
  timeline.destroy();assert.equal(container.listeners.has('scroll'),false);assert.equal(jump.listeners.has('click'),false);
});
