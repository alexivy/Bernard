import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:net';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

async function handoff(role:'front'|'a2a',original:string,message:string){
 const root=mkdtempSync(join(tmpdir(),'task-handoff-'));
 const variables=['BERNARD_AGENT_STATE','BERNARD_ROLE','BERNARD_RUN_ROOT','BERNARD_MEM_MEMORY_ROOT','BERNARD_CONNECT_TURN_CONTEXT','BERNARD_CONNECT_TURN_HELPER','CC_SESSION_KEY'] as const;
 const previous=new Map(variables.map(key=>[key,process.env[key]]));
 process.env.BERNARD_AGENT_STATE=root;process.env.BERNARD_ROLE=role;process.env.BERNARD_RUN_ROOT=root;process.env.BERNARD_MEM_MEMORY_ROOT=join(root,'memory');
 delete process.env.BERNARD_CONNECT_TURN_CONTEXT;delete process.env.BERNARD_CONNECT_TURN_HELPER;process.env.CC_SESSION_KEY=role==='front'?'feishu:synthetic':'a2a:synthetic';
 const calls:any[]=[];
 let shutdown:(()=>Promise<void>)|undefined;
 const server=createServer(socket=>socket.once('data',raw=>{
  const data=JSON.parse(String(raw));calls.push(data);
  socket.end(JSON.stringify({ok:true,data:data.op==='submit'?{accepted:true,route_id:data.id,status:'pending'}:{route_id:data.id,status:'completed',tasks:[]}})+'\n');
 }));
 try{
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(join(root,'broker.sock'),resolve);});
  // Each role has its own process-start settings in normal use.
  const {default:extension}=await import(new URL('../runtime/extension.ts',import.meta.url).href+'?handoff='+role);
  const tools=new Map<string,any>(),hooks=new Map<string,((...args:any[])=>any)[]>();
  extension({on(name:string,fn:(...args:any[])=>any){hooks.set(name,[...(hooks.get(name)||[]),fn]);},registerTool(tool:any){tools.set(tool.name,tool);},registerCommand(){},
   setActiveTools(){},getAllTools(){return [...tools.values()];},getActiveTools(){return [];}} as any);
  mkdirSync(join(root,'Bernard'));
  for(const name of ['ENVIRONMENT.md','SOUL.md','USER.md'])writeFileSync(join(root,'Bernard',name),'Synthetic handoff fixture.');
  const context={cwd:root,ui:{setStatus(){}},thinkingLevel:'off',
   model:{provider:'synthetic',id:'handoff',api:'openai-completions',contextWindow:32000,maxTokens:4096},
   sessionManager:{getSessionId:()=> 'synthetic-session',getBranch:()=>[{id:'synthetic-turn',type:'message',message:{role:'user'}}],buildSessionProjection:()=>({messages:[]})}};
  shutdown=async()=>{for(const handler of hooks.get('session_shutdown')||[])await handler({},context);};
  for(const handler of hooks.get('session_start')||[])await handler({},context);
  // Pi invokes every registered handler in order; the last may only reset a helper.
  const event={prompt:original,systemPromptOptions:{sections:{}}};
  for(const handler of hooks.get('before_agent_start')||[])await handler(event,context);
  const result=await tools.get('tada_tasks').execute('submit',{op:'submit',message});
  assert.notEqual(result.isError,true);
  return calls;
 }finally{
  await shutdown?.();
  for(const [key,value] of previous)value===undefined?delete process.env[key]:process.env[key]=value;
  await new Promise<void>(resolve=>server.close(()=>resolve()));rmSync(root,{recursive:true,force:true});
 }
}

test('front handoff preserves actual user text independently from AI-added path constraints',async()=>{
 const original='Try the same synthetic read-only query again.';
 const context='Related task synthetic-old has no executor binding; continue that task and stop if unavailable.';
 const calls=await handoff('front',original,context);
 assert.equal(calls.length,1);assert.equal(calls[0].op,'submit');
 assert.equal(calls[0].message,context);
 assert.equal(calls[0].origin.confirmation,original);
 assert.equal(calls[0].origin.role,'front');
 assert(!calls[0].message.includes(original));
});

test('A2A keeps its existing original-input handoff without gaining front confirmation',async()=>{
 const original='Synthetic external protocol request.';
 const context='Synthetic delegated task and necessary facts.';
 const calls=await handoff('a2a',original,context);
 assert.equal(calls[0].op,'submit');
 assert.equal(calls[0].message,context);assert.equal(calls[0].origin.original_request,original);
 assert.equal(calls[0].origin.role,'a2a');assert.equal(calls[0].origin.confirmation,undefined);
 assert.deepEqual(calls.map(call=>call.op),['submit','route']);
});
