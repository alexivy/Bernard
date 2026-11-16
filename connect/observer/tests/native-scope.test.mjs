import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createNativeReaders} from '../lib/native-readers.mjs';

test('main process pages are bounded to the exact native user entry, never adjacent rounds',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'observer-main-scope-'))),directory=join(root,'.bernard/agent');mkdirSync(directory,{recursive:true});
  const file=join(directory,'synthetic-main.jsonl'),entries=[{type:'session',version:3,id:'synthetic-main-session'}];let previous=null;
  const message=(id,role,content,extra={})=>{entries.push({type:'message',id,parentId:previous,message:{role,content,...extra}});previous=id;};
  message('u1','user','SYNTHETIC_FIRST_INPUT');message('a1','assistant',[{type:'text',text:'SYNTHETIC_FIRST_ANSWER'}]);
  message('u2','user','SYNTHETIC_SECOND_INPUT');message('a2','assistant',[{type:'toolCall',id:'call-2',name:'read',arguments:{path:'synthetic.txt'}}]);
  message('r2','toolResult',[{type:'text',text:'SYNTHETIC_SECOND_TOOL'}],{toolCallId:'call-2',toolName:'read'});message('final2','assistant',[{type:'text',text:'SYNTHETIC_SECOND_ANSWER'}]);
  message('u3','user','SYNTHETIC_THIRD_INPUT');message('a3','assistant',[{type:'text',text:'SYNTHETIC_THIRD_ANSWER'}]);
  writeFileSync(file,entries.map(e=>JSON.stringify(e)+'\n').join(''));
  const reader=createNativeReaders({root}),task={id:'observer-main:turn-2',executor:'pi-subagents-sdk',session_file:file,cwd:root,revision:1,native_scope:{session_id:'synthetic-main-session',start_entry_id:'u2'}};
  try{
    const page=await reader.readPage(task),text=JSON.stringify(page);assert(text.includes('SYNTHETIC_SECOND_INPUT'));assert(text.includes('SYNTHETIC_SECOND_ANSWER'));assert(!text.includes('SYNTHETIC_FIRST'));assert(!text.includes('SYNTHETIC_THIRD'));
    const tool=page.items.find(item=>item.kind==='tool'),detail=await reader.readDetail(task,tool.ref);assert(detail.text.includes('SYNTHETIC_SECOND_TOOL'));
    await assert.rejects(reader.readDetail({...task,native_scope:{...task.native_scope,start_entry_id:'u1'}},tool.ref),{code:'SESSION_CHANGED'});
    await assert.rejects(reader.readPage({...task,native_scope:{...task.native_scope,session_id:'different-session'}}),{code:'SESSION_CHANGED'});
    await assert.rejects(reader.readPage({...task,native_scope:{...task.native_scope,start_entry_id:'missing'}}),{code:'SESSION_SCOPE_UNAVAILABLE'});
    const all=await reader.readPage({...task,native_scope:undefined});assert(JSON.stringify(all).includes('SYNTHETIC_FIRST_ANSWER'));assert(JSON.stringify(all).includes('SYNTHETIC_THIRD_ANSWER'));
  }finally{await reader.close();}
});
