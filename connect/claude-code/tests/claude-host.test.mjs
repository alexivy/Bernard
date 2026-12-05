import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawn,execFileSync} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {PassThrough,Writable} from 'node:stream';
import {ClaudeClient} from '../lib/claude-client.mjs';
import {queryOptions} from '../lib/sdk-host.mjs';

test('SDK query options apply the exact frozen model, thinking and effort without changing permissions',()=>{
  const options=queryOptions({cwd:'/synthetic',mode:'branch',mcpServer:{},approvedTools:[],nativeOptions:{permissionMode:'plan'},
    runtime:{model:'claude-opus-5-5',thinking:{type:'adaptive'},effort:'high'}});
  assert.equal(options.model,'claude-opus-5-5');assert.deepEqual(options.thinking,{type:'adaptive'});assert.equal(options.effort,'high');
  assert.equal(options.permissionMode,'plan');assert.equal(options.allowDangerouslySkipPermissions,undefined);
});

test('client distinguishes invalid JSON, process exit, request timeout and write failure without raw transport data',async()=>{
  for(const kind of ['json','shape','handler','exit','signal','timeout','write']){
    const child=new EventEmitter(),events=[];
    child.stdout=new PassThrough();child.stderr=new PassThrough();child.exitCode=null;
    child.kill=()=>{child.exitCode=9;child.emit('exit',9,null);};
    child.stdin=new Writable({write(chunk,_encoding,done){
      const request=JSON.parse(chunk.toString());
      if(request.op==='check')queueMicrotask(()=>child.stdout.write(JSON.stringify({id:request.id,value:{ready:true}})+'\n'));
      else if(request.op==='close')queueMicrotask(()=>child.stdout.write(JSON.stringify({id:request.id,value:{closed:true}})+'\n'));
      done();
    }});
    const client=new ClaudeClient({cwd:'/synthetic',environment:{PATH:process.env.PATH},spawnProcess:()=>child,timeoutMs:25,onEvent:event=>{if(event.event)throw Error('synthetic-private-handler-data');events.push(event);}});
    try{
      await client.start();const pending=client.request('synthetic');
      const expected={json:'claude_host_invalid_json',shape:'claude_host_invalid_json',handler:'claude_host_event_handler_failed',exit:'claude_host_disconnected',signal:'claude_host_disconnected',timeout:'claude_host_request_uncertain',write:'claude_host_write_failed'}[kind];
      const rejected=assert.rejects(pending,error=>error.message.includes(expected));
      if(kind==='json')child.stdout.write('synthetic-private-invalid-frame\n');
      if(kind==='shape')child.stdout.write('null\n');
      if(kind==='handler')child.stdout.write('{"event":{"type":"synthetic"}}\n');
      if(kind==='exit'){child.exitCode=7;child.emit('exit',7,null);}
      if(kind==='signal'){child.exitCode=1;child.emit('exit',null,'SIGTERM');}
      if(kind==='write')child.stdin.emit('error',Error('synthetic-private-write-data'));
      await rejected;
      if(kind==='exit')assert.ok(events.some(event=>event.host_exit_code===7&&event.host_exit_signal===null));
      if(kind==='signal')assert.ok(events.some(event=>event.host_exit_code===null&&event.host_exit_signal==='SIGTERM'));
      assert.doesNotMatch(JSON.stringify(events),/synthetic-private/);
    }finally{child.exitCode=0;await client.close();}
  }
});

test('SDK host keeps elicitation live, returns its typed answer and invalidates cancellation',async()=>{
  const root=mkdtempSync('/private/tmp/claude-host-elicitation-'),file=join(root,'fake-sdk-host.mjs');
  writeFileSync(file,`import {serve} from ${JSON.stringify(new URL('../lib/sdk-host.mjs',import.meta.url).href)};
let finish,controller;
const sdk={getSessionMessages:async()=>[],forkSession:async()=>({}),query({options}){
 controller=new AbortController();
 const events=(async function*(){
  const result=await options.onElicitation({serverName:'synthetic',mode:'form',message:'Synthetic form',requestedSchema:{type:'object',properties:{n:{type:'integer'}}}},{signal:controller.signal,requestId:'synthetic-native-request'});
  yield {type:'synthetic_elicitation_result',result};
  await new Promise(resolve=>finish=resolve);
 })();
 events.initializationResult=async()=>({commands:[]});events.interrupt=async()=>controller.abort();events.close=()=>{controller.abort();finish?.();};return events;
}};await serve(sdk);`);
  for(const cancel of [false,true]){
    let request,observed,observedResult;const received=new Promise(resolve=>observed=resolve),result=new Promise(resolve=>observedResult=resolve);
    const client=new ClaudeClient({cwd:root,environment:{PATH:process.env.PATH},spawnProcess:(_command,_args,options)=>spawn(process.execPath,['--experimental-strip-types',file],options),
      onEvent:message=>{if(message.interaction){request=message.interaction;observed();}if(message.event?.type==='synthetic_elicitation_result')observedResult(message.event.result);}});
    try{
      await client.start();await client.request('start',{mode:'branch',cwd:root,mcpServer:{}});await received;
      assert.equal(request.type,'elicitation');assert.equal(request.details.requestId,'synthetic-native-request');
      if(cancel){await client.request('interrupt');await assert.rejects(client.request('interactionResponse',{requestId:request.requestId,result:{action:'accept',content:{n:1}}}),/expired/);}
      else assert.deepEqual(await client.request('interactionResponse',{requestId:request.requestId,result:{action:'accept',content:{n:1}}}),{answered:true});
      assert.deepEqual(await result,cancel?{action:'cancel'}:{action:'accept',content:{n:1}});
    }finally{await client.close();}
  }
});

test('SDK host binds bypass capability at start and rejects control payload injection and review escalation',async()=>{
  const root=mkdtempSync('/private/tmp/claude-host-permissions-'),file=join(root,'fake-sdk-host.mjs');
  writeFileSync(file,`import {serve} from ${JSON.stringify(new URL('../lib/sdk-host.mjs',import.meta.url).href)};
const sdk={getSessionMessages:async()=>[],forkSession:async()=>({}),query({options}){
 let finish;
 const events=(async function*(){await new Promise(resolve=>finish=resolve);})();
 events.initializationResult=async()=>({commands:[]});events.close=()=>finish?.();
 events.setPermissionMode=async mode=>{if(mode==='bypassPermissions'&&options.allowDangerouslySkipPermissions!==true)throw Error('SDK_CALLED_WITHOUT_CAPABILITY');};
 return events;
}};await serve(sdk);`);
  for(const scenario of [
    {nativeOptions:{},allowed:false},
    {nativeOptions:{allowDangerouslySkipPermissions:false},allowed:false},
    {nativeOptions:{allowDangerouslySkipPermissions:true},allowed:true},
    {nativeOptions:{permissionMode:'bypassPermissions',allowDangerouslySkipPermissions:true},mode:'review',allowed:false},
    {nativeOptions:{permissionMode:'bypassPermissions'},invalid:true},
  ]){
    const client=new ClaudeClient({cwd:root,environment:{PATH:process.env.PATH},spawnProcess:(_command,_args,options)=>spawn(process.execPath,['--experimental-strip-types',file],options)});
    try{
      await client.start();const start=client.request('start',{mode:scenario.mode||'branch',cwd:root,mcpServer:{},nativeOptions:scenario.nativeOptions});
      if(scenario.invalid){await assert.rejects(start,/capability_required/);continue;}
      await start;
      if(scenario.allowed){
        assert.deepEqual(await client.request('setPermissionMode',{permissionMode:'bypassPermissions'}),{permissionMode:'bypassPermissions'});
        await client.request('setPermissionMode',{permissionMode:'plan'});
        await client.request('setPermissionMode',{permissionMode:'bypassPermissions'});
      }else{
        await assert.rejects(client.request('setPermissionMode',{permissionMode:'bypassPermissions',allowDangerouslySkipPermissions:true,nativeOptions:{allowDangerouslySkipPermissions:true}}),/claude_bypass_capability_required/);
        if(scenario.mode==='review')await assert.rejects(client.request('setPermissionMode',{permissionMode:'acceptEdits'}),/review_permission_mode_fixed/);
      }
      assert.deepEqual(await client.request('setPermissionMode',{permissionMode:'default'}),{permissionMode:'default'});
    }finally{await client.close();}
  }
});


const alive=pid=>{try{process.kill(pid,0);return true;}catch(error){if(error.code==='ESRCH')return false;throw error;}};
async function until(check,timeout=3500){
  const deadline=Date.now()+timeout;
  while(!check()){if(Date.now()>=deadline)throw Error('synthetic process deadline exceeded');await new Promise(resolve=>setTimeout(resolve,20));}
}

test('fatal transport and host-first exit clean the owned process group, including TERM-resistant descendants',
  {skip:process.platform==='win32',timeout:30000},async()=>{
  for(const kind of ['json','limit','handler','exit','close']){
    const root=mkdtempSync(join(tmpdir(),'claude-tree-')),file=join(root,'host.mjs'),pidfile=join(root,'descendant.pid');
    writeFileSync(file,`import {spawn,execFileSync} from 'node:child_process';
import {writeFileSync} from 'node:fs';import {createInterface} from 'node:readline';
const descendant=spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});console.log('READY');setInterval(()=>{},1000)"],{stdio:['ignore','pipe','ignore']});
descendant.stdout.once('data',()=>writeFileSync(${JSON.stringify(pidfile)},String(descendant.pid)));
process.on('SIGTERM',()=>{});
createInterface({input:process.stdin}).on('line',line=>{
 const {id,op}=JSON.parse(line);
 if(op==='check')process.stdout.write(JSON.stringify({id,value:{ready:true}})+'\\n');
 if(op==='close'){process.stdout.write(JSON.stringify({id,value:{closed:true}})+'\\n',()=>process.exit(0));}
 if(op==='trigger'){
  if(${JSON.stringify(kind)}==='json')process.stdout.write('INVALID_SYNTHETIC_JSON\\n');
  if(${JSON.stringify(kind)}==='limit')process.stdout.write('x'.repeat(16*1024*1024+1));
  if(${JSON.stringify(kind)}==='handler')process.stdout.write('{"event":{"type":"synthetic"}}\\n');
  if(${JSON.stringify(kind)}==='exit')process.exit(7);
 }
});`);
    let descendant;const events=[];
    const client=new ClaudeClient({cwd:root,environment:{PATH:process.env.PATH},timeoutMs:5000,
      spawnProcess:(_command,_args,options)=>spawn(process.execPath,[file],options),
      onEvent:message=>{if(message.event)throw Error('synthetic handler failure');events.push(message);}});
    try{
      await client.start();await until(()=>existsSync(pidfile));descendant=Number(readFileSync(pidfile,'utf8'));
      assert.ok(alive(descendant));
      const group=pid=>Number(execFileSync('/bin/ps',['-o','pgid=','-p',String(pid)],{encoding:'utf8'}).trim());
      assert.equal(group(client.child.pid),client.child.pid);assert.equal(group(descendant),client.child.pid);assert.notEqual(group(process.pid),client.child.pid);
      const expected={json:'claude_host_invalid_json',limit:'claude_host_frame_limit',handler:'claude_host_event_handler_failed',exit:'claude_host_disconnected'}[kind];
      if(kind!=='close')await assert.rejects(client.request('trigger'),error=>error.message.includes(expected));
      await Promise.all([client.close(),client.close()]);await client.close();
      await until(()=>!alive(descendant));assert.equal(alive(client.child.pid),false);
      assert.equal(events.filter(event=>event.failure).length,kind==='close'?0:1,kind);
      if(kind==='exit')assert.equal(events[0].host_exit_code,7);
      await assert.rejects(client.request('send'),/claude_host_/);
    }finally{
      try{await client.close();}finally{
        // Signal this fixture's group only while one of its known processes is
        // still alive; a completed close must never signal the old group again.
        if(client.child?.pid&&(client.child.exitCode===null||descendant&&alive(descendant))){
          try{process.kill(-client.child.pid,'SIGKILL');}catch(error){if(error.code!=='ESRCH')throw error;}
        }
        if(descendant)await until(()=>!alive(descendant));
        rmSync(root,{recursive:true,force:true});
      }
    }
  }
});

test('host stderr reaches the onStderr callback instead of being discarded',async()=>{
  const child=new EventEmitter(),chunks=[];child.exitCode=null;child.stdout=new PassThrough();child.stderr=new PassThrough();
  child.kill=()=>{child.exitCode=0;child.emit('exit',0,null);};
  child.stdin=new Writable({write(chunk,_encoding,done){
    const request=JSON.parse(chunk.toString());
    queueMicrotask(()=>child.stdout.write(JSON.stringify({id:request.id,value:request.op==='check'?{ready:true}:{closed:true}})+'\n'));done();
  }});
  const client=new ClaudeClient({cwd:tmpdir(),environment:{},spawnProcess:()=>child,onStderr:text=>chunks.push(text)});
  try{await client.start();child.stderr.write('synthetic native diagnostic');await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(chunks,['synthetic native diagnostic']);}finally{await client.close();}
});
test('close tolerates EPERM while the owned process group is exiting',{skip:process.platform==='win32'},async()=>{
  const child=new EventEmitter(),pid=2147483000,calls=[];
  child.pid=pid;child.exitCode=null;child.stdout=new PassThrough();child.stderr=new PassThrough();
  child.stdin=new Writable({write(chunk,_encoding,done){
    const request=JSON.parse(chunk.toString());
    queueMicrotask(()=>child.stdout.write(JSON.stringify({id:request.id,value:request.op==='check'?{ready:true}:{closed:true}})+'\n'));
    done();
  }});
  const kill=process.kill;
  // Synthetic group: TERM and the first liveness probes report EPERM, as macOS
  // does for a group whose members are exiting; then the group is gone.
  process.kill=(target,signal)=>{
    if(target!==-pid)return kill.call(process,target,signal);
    calls.push(signal);
    const error=Error('synthetic');error.code=signal===0&&calls.filter(value=>value===0).length>3?'ESRCH':'EPERM';
    if(error.code==='ESRCH')queueMicrotask(()=>{child.exitCode=0;child.emit('exit',0,null);});
    throw error;
  };
  try{
    const client=new ClaudeClient({cwd:tmpdir(),environment:{},spawnProcess:()=>child});
    await client.start();assert.equal(client.group,pid);
    await client.close();
    assert.equal(calls[0],'SIGTERM');assert.ok(calls.filter(value=>value===0).length>3);
    assert.equal(client.group,undefined);assert.equal(client.stopVerified,true);
  }finally{process.kill=kill;}
});
