import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';

test('source extension loads the complete shared charter once and never loads old instance rules',async()=>{
  const root=mkdtempSync(join(tmpdir(),'bernard-public-rules-'));
  const previous=process.env.BERNARD_MEM_MEMORY_ROOT,role=process.env.BERNARD_ROLE;
  const handlers=new Map<string,Function>(),notices:string[]=[];
  const pi={on:(name:string,handler:Function)=>handlers.set(name,handler)} as unknown as ExtensionAPI;
  const ctx={cwd:root,ui:{notify:(message:string)=>notices.push(message)}};
  try{
    process.env.BERNARD_MEM_MEMORY_ROOT=root;process.env.BERNARD_ROLE='worker';
    const extension=await import(new URL('../../extensions/bernard-mem.ts',import.meta.url).href+'?public-rules');extension.default(pi);
    mkdirSync(join(root,'pi'));writeFileSync(join(root,'pi/BERNARD_ENTRY.md'),'UNUSED_LEGACY_RULE');
    const event={systemPromptOptions:{sections:{} as Record<string,string>}};
    handlers.get('before_agent_start')!(event,ctx);
    const first=event.systemPromptOptions.sections.bernard_memory;
    assert.match(first,/Bernard-mem 只读共享记忆协议/);assert.match(first,/按需检索约定/);assert.doesNotMatch(first,/UNUSED_LEGACY_RULE/);
    handlers.get('before_agent_start')!(event,ctx);assert.equal(event.systemPromptOptions.sections.bernard_memory,first);
    assert.equal(handlers.get('tool_call')!(),undefined);
    process.env.BERNARD_MEM_MEMORY_ROOT=root+'\ninvalid';
    assert.throws(()=>handlers.get('before_agent_start')!(event,ctx));assert.equal(handlers.get('tool_call')!().block,true);assert.equal(notices.length,1);
    process.env.BERNARD_MEM_MEMORY_ROOT=root;handlers.get('before_agent_start')!(event,ctx);
    assert.equal(handlers.get('tool_call')!(),undefined);assert.equal(event.systemPromptOptions.sections.bernard_memory,first);
  }finally{
    previous===undefined?delete process.env.BERNARD_MEM_MEMORY_ROOT:process.env.BERNARD_MEM_MEMORY_ROOT=previous;
    role===undefined?delete process.env.BERNARD_ROLE:process.env.BERNARD_ROLE=role;
    rmSync(root,{recursive:true,force:true});
  }
});

for(const filename of ['../../bernard-mem-template/pi/bernard-mem.ts']){
  test(`${filename} loads only the current entry and never falls back to old rules`,async()=>{
    const root=mkdtempSync(join(tmpdir(),'bernard-rule-entry-'));
    mkdirSync(join(root,'pi'));const entry=join(root,'pi/BERNARD_ENTRY.md');writeFileSync(entry,'SYNTHETIC_CURRENT_ENTRY');
    const previous=process.env.BERNARD_RULES_ROOT,role=process.env.BERNARD_ROLE;
    const handlers=new Map<string,Function>();
    const pi={on:(name:string,handler:Function)=>handlers.set(name,handler),sendMessage:()=>{}} as unknown as ExtensionAPI;
    try{
      process.env.BERNARD_RULES_ROOT=root;process.env.BERNARD_ROLE='worker';
      const extension=await import(new URL(filename,import.meta.url).href+'?isolated-rule-entry');extension.default(pi);
    }finally{
      if(previous===undefined)delete process.env.BERNARD_RULES_ROOT;else process.env.BERNARD_RULES_ROOT=previous;
      if(role===undefined)delete process.env.BERNARD_ROLE;else process.env.BERNARD_ROLE=role;
    }
    const notices:string[]=[],ctx={cwd:root,sessionManager:{getSessionId:()=> 'synthetic-session'},ui:{notify:(text:string)=>notices.push(text)}};
    const call=(event:string,args:unknown={})=>handlers.get(event)!(args,ctx);
    try{
      await call('session_start');assert.deepEqual(notices,[]);
      assert.deepEqual(await call('input'),{action:'continue'});
      assert.match((await call('before_agent_start',{systemPrompt:'BASE'})).systemPrompt,/SYNTHETIC_CURRENT_ENTRY/);
      assert.equal(await call('tool_call'),undefined);
      await call('session_compact');
      const audit=join(root,'.local/pi-loader.jsonl');
      assert.ok(readFileSync(audit,'utf8').trim().split('\n').every(line=>{
        const record=JSON.parse(line);return record.files.length===1&&record.files[0].path===entry;
      }));
      for(const name of ['AGENTS.md','charter/principles.md','charter/evolution/policy.md','workshop/WORKSHOP.md']){
        const file=join(root,name);mkdirSync(join(file,'..'),{recursive:true});writeFileSync(file,'');
      }
      assert.equal(await call('tool_call'),undefined);
      writeFileSync(join(root,'workshop/WORKSHOP.md'),'x'.repeat(131073));
      assert.deepEqual(await call('input'),{action:'continue'});
      writeFileSync(entry,' \n');assert.equal((await call('tool_call')).block,true);
      rmSync(entry);assert.deepEqual(await call('input'),{action:'handled'});
      assert.match((await call('before_agent_start',{systemPrompt:'BASE'})).systemPrompt,/仅报告此加载错误/);
      for(const name of ['AGENTS.md','charter/principles.md','charter/evolution/policy.md','workshop/WORKSHOP.md'])
        writeFileSync(join(root,name),'UNUSED_LEGACY_RULE');
      assert.equal((await call('tool_call')).block,true);
      writeFileSync(entry,'SYNTHETIC_RESTORED_ENTRY');
      assert.deepEqual(await call('input'),{action:'continue'});
      const prompt=(await call('before_agent_start',{systemPrompt:'BASE'})).systemPrompt;
      assert.match(prompt,/SYNTHETIC_RESTORED_ENTRY/);assert.doesNotMatch(prompt,/UNUSED_LEGACY_RULE/);
    }finally{rmSync(root,{recursive:true,force:true});}
  });
}
