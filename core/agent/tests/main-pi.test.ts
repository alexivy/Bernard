import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {MainPi} from '../runtime/main-pi.ts';

const delay=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
const until=async(check:()=>boolean)=>{const deadline=Date.now()+2000;while(!check()){assert(Date.now()<deadline,'synthetic lifecycle deadline');await delay(5);}};

test('native sessions switch by trusted history scope and resume only the matching scope',async()=>{
 const root=mkdtempSync(join(tmpdir(),'main-pi-scope-')),script=join(root,'native.mjs'),starts=join(root,'starts');
 writeFileSync(script,`import{createInterface}from'node:readline';import{appendFileSync}from'node:fs';const at=process.argv.indexOf('--session'),file=at>=0?process.argv[at+1]:${JSON.stringify(root)}+'/session-'+process.pid+'.jsonl';appendFileSync(${JSON.stringify(starts)},JSON.stringify({pid:process.pid,file,resumed:at>=0})+'\\n');const emit=x=>console.log(JSON.stringify(x));createInterface({input:process.stdin}).on('line',line=>{const x=JSON.parse(line);emit({type:'response',id:x.id,command:x.type,success:true,data:{sessionId:file,sessionFile:file}});if(x.type==='prompt'){emit({type:'agent_start'});emit({type:'agent_end',messages:[{role:'assistant',stopReason:'stop',content:[{type:'text',text:file}]}]});emit({type:'agent_settled'});}});`);
 const saved=new Map<string,any>(),selected:string[]=[];
 const runner=new MainPi({command:[process.execPath,script],cwd:root,env:process.env,resume:(scope:string)=>saved.get(scope)?.sessionFile,save:(scope:string,state:any)=>saved.set(scope,state),select:(scope:string)=>selected.push(scope)});
 try{
  await runner.select('webchat:subject-a');const first=await runner.run({message:'a1'},()=>{});
  await runner.select('route:im');const second=await runner.run({message:'b1'},()=>{});
  await runner.select('webchat:subject-a');const resumed=await runner.run({message:'a2'},()=>{});
  assert.equal(resumed,first);assert.notEqual(second,first);
  const processes=readFileSync(starts,'utf8').trim().split('\n').map(line=>JSON.parse(line));
  assert.deepEqual(processes.map(item=>item.resumed),[false,false,true]);assert.deepEqual(selected,['webchat:subject-a','route:im','webchat:subject-a']);
 }finally{await runner.close();}
});

test('history scope selection waits for an idle startup probe before switching sessions',async()=>{
 const root=mkdtempSync(join(tmpdir(),'main-pi-start-switch-')),script=join(root,'native.mjs'),starts=join(root,'starts');
 writeFileSync(script,`import{createInterface}from'node:readline';import{appendFileSync}from'node:fs';appendFileSync(${JSON.stringify(starts)},process.pid+'\\n');const emit=x=>process.stdout.write(JSON.stringify(x)+'\\n');createInterface({input:process.stdin}).on('line',line=>{const x=JSON.parse(line),reply=()=>emit({type:'response',id:x.id,success:true,data:{sessionId:String(process.pid),sessionFile:'session-'+process.pid}});if(x.type==='get_state')setTimeout(reply,40);else{reply();emit({type:'agent_start'});emit({type:'agent_end',messages:[{role:'assistant',stopReason:'stop',content:[{type:'text',text:'scoped'}]}]});emit({type:'agent_settled'});}});`);
 const runner=new MainPi({command:[process.execPath,script],cwd:root,env:process.env,resume:()=>undefined,save:()=>{}});
 try{
  const probing=runner.state(),switching=runner.select('route:scoped');await Promise.all([probing,switching]);
  assert.equal(await runner.run({message:'after probe'},()=>{}),'scoped');
  assert.equal(readFileSync(starts,'utf8').trim().split('\n').length,2);
 }finally{await runner.close();}
});

test('RPC framing treats Unicode line separators as JSON content',async()=>{
 const root=mkdtempSync(join(tmpdir(),'main-pi-unicode-')),script=join(root,'native.mjs'),text='alpha beta gamma';
 writeFileSync(script,`const text=${JSON.stringify(text)},emit=x=>process.stdout.write(JSON.stringify(x)+'\\n');let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',chunk=>{input+=chunk;for(let end;(end=input.indexOf('\\n'))>=0;){const line=input.slice(0,end);input=input.slice(end+1);if(!line)continue;const x=JSON.parse(line);emit({type:'response',id:x.id,success:true,data:{sessionId:'unicode',sessionFile:'unicode.jsonl',text}});if(x.type==='prompt'){emit({type:'agent_start'});emit({type:'agent_end',messages:[{role:'assistant',stopReason:'stop',content:[{type:'text',text}]}]});emit({type:'agent_settled'});}}});`);
 let state:any;
 const runner=new MainPi({command:[process.execPath,script],cwd:root,env:process.env,resume:()=>undefined,save:(_scope,value)=>{state=value;}});
 try{assert.equal(await runner.run({message:text},()=>{}),text);assert.equal(state.text,text);}finally{await runner.close();}
});

test('a lost prompt ACK retires the old Pi process before the next channel can run',async()=>{
 const root=mkdtempSync(join(tmpdir(),'main-pi-rpc-')),script=join(root,'native.mjs'),pids=join(root,'pids');
 writeFileSync(script,`import{createInterface}from'node:readline';import{appendFileSync}from'node:fs';appendFileSync(${JSON.stringify(pids)},process.pid+'\\n');const emit=x=>console.log(JSON.stringify(x));createInterface({input:process.stdin}).on('line',line=>{const x=JSON.parse(line);if(x.type==='prompt'&&x.message==='lose-ack'){emit({type:'agent_start'});return;}emit({type:'response',id:x.id,command:x.type,success:true,data:{sessionId:'synthetic-main',sessionFile:'synthetic-session'}});if(x.type==='prompt'){emit({type:'agent_start'});emit({type:'agent_end',messages:[{role:'assistant',stopReason:'stop',content:[{type:'text',text:'next-channel-result'}]}]});emit({type:'agent_settled'});}});`);
 const runner=new MainPi({command:[process.execPath,script],cwd:root,env:process.env,resume:()=>undefined,save:()=>{},acceptTimeoutMs:1000});
 try{
  await assert.rejects(runner.run({message:'lose-ack'},()=>{}),/acceptance_unknown/);
  const text=await runner.run({message:'next-channel'},()=>{});assert.equal(text,'next-channel-result');
  const processes=readFileSync(pids,'utf8').trim().split('\n');assert.equal(processes.length,2);assert.notEqual(processes[0],processes[1]);
 }finally{await runner.close();}
});

test('agent_settled completes a run even when the separate prompt ACK was dropped',async()=>{
 const root=mkdtempSync(join(tmpdir(),'main-pi-settled-ack-')),script=join(root,'native.mjs');
 writeFileSync(script,`import{createInterface}from'node:readline';const emit=x=>console.log(JSON.stringify(x));createInterface({input:process.stdin}).on('line',line=>{const x=JSON.parse(line);if(x.type==='get_state'){emit({type:'response',id:x.id,success:true,data:{sessionId:'s',sessionFile:'f'}});return;}if(x.type==='prompt'){emit({type:'agent_start'});emit({type:'agent_end',messages:[{role:'assistant',stopReason:'stop',content:[{type:'text',text:'settled without ACK'}]}]});emit({type:'agent_settled'});}});`);
 const runner=new MainPi({command:[process.execPath,script],cwd:root,env:process.env,resume:()=>undefined,save:()=>{},acceptTimeoutMs:500});
 try{const started=Date.now();assert.equal(await runner.run({message:'run'},()=>{}),'settled without ACK');assert(Date.now()-started<180);}
 finally{await runner.close();}
});

test('validated child Broker phases reach the low-sensitivity observation sink',async()=>{
 const root=mkdtempSync(join(tmpdir(),'main-pi-observation-')),script=join(root,'native.mjs');
 writeFileSync(script,`import{createInterface}from'node:readline';const emit=x=>console.log(JSON.stringify(x));createInterface({input:process.stdin}).on('line',line=>{const x=JSON.parse(line);emit({type:'response',id:x.id,success:true,data:{sessionId:'s',sessionFile:'f'}});if(x.type==='prompt'){process.stderr.write('[BERNARD_OBSERVATION]'+JSON.stringify({correlation_id:'rpc-1',phase:'tool_rpc_sent',state:'sent',elapsed_ms:4})+'\\n');process.stderr.write('[BERNARD_OBSERVATION]'+JSON.stringify({correlation_id:'rpc-bad',phase:'tool_rpc_response',state:'completed',elapsed_ms:5,content:'must-not-pass'})+'\\n');emit({type:'agent_start'});emit({type:'agent_end',messages:[{role:'assistant',stopReason:'stop',content:[{type:'text',text:'observed'}]}]});emit({type:'agent_settled'});}});`);
 const phases:any[]=[],runner=new MainPi({command:[process.execPath,script],cwd:root,env:process.env,resume:()=>undefined,save:()=>{},observe:event=>phases.push(event)});
 try{assert.equal(await runner.run({message:'run'},()=>{}),'observed');await until(()=>phases.some(event=>event.correlation_id==='rpc-1'));assert.deepEqual(phases.filter(event=>event.correlation_id.startsWith('rpc-')),[{correlation_id:'rpc-1',phase:'tool_rpc_sent',state:'sent',elapsed_ms:4}]);}
 finally{await runner.close();}
});

test('agent_settled freezes the business result before a hung maintenance get_state',async()=>{
 const root=mkdtempSync(join(tmpdir(),'main-pi-maintenance-')),script=join(root,'native.mjs');
 writeFileSync(script,`import{createInterface}from'node:readline';let states=0;const emit=x=>console.log(JSON.stringify(x));createInterface({input:process.stdin}).on('line',line=>{const x=JSON.parse(line);if(x.type==='get_state'){if(states++===0)emit({type:'response',id:x.id,success:true,data:{sessionId:'s',sessionFile:'f'}});return;}emit({type:'response',id:x.id,success:true,data:{}});if(x.type==='prompt')setTimeout(()=>{emit({type:'agent_start'});emit({type:'agent_end',messages:[{role:'assistant',stopReason:'stop',content:[{type:'text',text:'settled result'}]}]});emit({type:'agent_settled'});},5);});`);
 const phases:any[]=[],runner=new MainPi({command:[process.execPath,script],cwd:root,env:process.env,resume:()=>undefined,save:()=>{},acceptTimeoutMs:250,observe:(event:any)=>phases.push(event)});
 try{const started=Date.now();assert.equal(await runner.run({message:'run'},()=>{}),'settled result');assert(Date.now()-started<150);await delay(280);assert.deepEqual(phases.map(event=>event.phase),['prompt_sent','prompt_ack','agent_start','agent_end','agent_settled','post_settle_state_start','post_settle_state_end']);assert.equal(phases.at(-1).state,'failed');}
 finally{await runner.close();}
});

test('scope switching only briefly waits for hung post-settle maintenance',async()=>{
 const root=mkdtempSync(join(tmpdir(),'main-pi-maintenance-switch-')),script=join(root,'native.mjs'),starts=join(root,'starts');
 writeFileSync(script,`import{createInterface}from'node:readline';import{appendFileSync}from'node:fs';appendFileSync(${JSON.stringify(starts)},process.pid+'\\n');let states=0;const emit=x=>console.log(JSON.stringify(x));createInterface({input:process.stdin}).on('line',line=>{const x=JSON.parse(line);if(x.type==='get_state'){if(states++===0)emit({type:'response',id:x.id,success:true,data:{sessionId:'s',sessionFile:'f'}});return;}emit({type:'response',id:x.id,success:true,data:{}});if(x.type==='prompt'){emit({type:'agent_start'});emit({type:'agent_end',messages:[{role:'assistant',stopReason:'stop',content:[{type:'text',text:'settled'}]}]});emit({type:'agent_settled'});}});`);
 const runner=new MainPi({command:[process.execPath,script],cwd:root,env:process.env,resume:()=>undefined,save:()=>{},maintenanceTimeoutMs:5000});
 try{assert.equal(await runner.run({message:'run'},()=>{}),'settled');const started=Date.now();await runner.select('route:next');assert(Date.now()-started<1000);assert.equal(readFileSync(starts,'utf8').trim().split('\n').length,1);}
 finally{await runner.close();}
});

test('pre-prompt compaction pauses prompt acceptance timeout and completes without retiring Pi',async()=>{
 const root=mkdtempSync(join(tmpdir(),'main-pi-pre-compact-')),script=join(root,'native.mjs'),pids=join(root,'pids');
 writeFileSync(script,`import{createInterface}from'node:readline';import{appendFileSync}from'node:fs';appendFileSync(${JSON.stringify(pids)},process.pid+'\\n');const emit=x=>console.log(JSON.stringify(x));createInterface({input:process.stdin}).on('line',line=>{const x=JSON.parse(line);if(x.type==='get_state'){emit({type:'response',id:x.id,success:true,data:{sessionId:'s',sessionFile:'f'}});return;}if(x.type==='prompt'){emit({type:'compaction_start',reason:'threshold'});setTimeout(()=>{emit({type:'compaction_end',reason:'threshold',result:{summary:'ok'},aborted:false,willRetry:false});emit({type:'response',id:x.id,command:'prompt',success:true,data:{disposition:'started'}});setTimeout(()=>{emit({type:'agent_start'});emit({type:'agent_end',messages:[{role:'assistant',stopReason:'stop',content:[{type:'text',text:'after pre-compaction'}]}]});emit({type:'agent_settled'});},5);},260);}});`);
 const phases:any[]=[],runner=new MainPi({command:[process.execPath,script],cwd:root,env:process.env,resume:()=>undefined,save:()=>{},acceptTimeoutMs:120,observe:(event:any)=>phases.push(event)});
 try{
  assert.equal(await runner.run({message:'run'},()=>{}),'after pre-compaction');
  assert.equal(readFileSync(pids,'utf8').trim().split('\n').length,1);
  assert.deepEqual(phases.filter(e=>!e.phase.startsWith('post_settle_')).map(e=>e.phase),['prompt_sent','compaction_start','compaction_end','prompt_ack','agent_start','agent_end','agent_settled']);
 }finally{await runner.close();}
});

test('a lost prompt ACK after compaction_end re-arms acceptance timeout and retires Pi',async()=>{
 const root=mkdtempSync(join(tmpdir(),'main-pi-compact-lost-ack-')),script=join(root,'native.mjs'),pids=join(root,'pids');
 writeFileSync(script,`import{createInterface}from'node:readline';import{appendFileSync}from'node:fs';appendFileSync(${JSON.stringify(pids)},process.pid+'\\n');const emit=x=>console.log(JSON.stringify(x));createInterface({input:process.stdin}).on('line',line=>{const x=JSON.parse(line);if(x.type==='get_state'){emit({type:'response',id:x.id,success:true,data:{sessionId:'s',sessionFile:'f'}});return;}if(x.type==='prompt'&&x.message==='lose-after-compact'){emit({type:'compaction_start',reason:'threshold'});setTimeout(()=>{emit({type:'compaction_end',reason:'threshold',result:{summary:'ok'},aborted:false,willRetry:false});},180);return;}emit({type:'response',id:x.id,command:x.type,success:true,data:{disposition:'started'}});if(x.type==='prompt'){emit({type:'agent_start'});emit({type:'agent_end',messages:[{role:'assistant',stopReason:'stop',content:[{type:'text',text:'recovered'}]}]});emit({type:'agent_settled'});}});`);
 const runner=new MainPi({command:[process.execPath,script],cwd:root,env:process.env,resume:()=>undefined,save:()=>{},acceptTimeoutMs:120});
 try{
  const started=Date.now();
  await assert.rejects(runner.run({message:'lose-after-compact'},()=>{}),/main_acceptance_unknown/);
  assert(Date.now()-started>=270,'prompt timer should pause during compaction and expire after compaction_end');
  assert.equal(await runner.run({message:'next'},()=>{}),'recovered');
  const processes=readFileSync(pids,'utf8').trim().split('\n');assert.equal(processes.length,2);assert.notEqual(processes[0],processes[1]);
 }finally{await runner.close();}
});

test('post-turn retry backoff, continuation, and post-turn compaction settle without retirement',async()=>{
 const root=mkdtempSync(join(tmpdir(),'main-pi-post-turn-')),script=join(root,'native.mjs'),pids=join(root,'pids');
 writeFileSync(script,`import{createInterface}from'node:readline';import{appendFileSync}from'node:fs';appendFileSync(${JSON.stringify(pids)},process.pid+'\\n');const emit=x=>console.log(JSON.stringify(x));createInterface({input:process.stdin}).on('line',line=>{const x=JSON.parse(line);emit({type:'response',id:x.id,success:true,data:{sessionId:'s',sessionFile:'f'}});if(x.type==='prompt'){emit({type:'agent_start'});emit({type:'agent_end',messages:[{role:'assistant',stopReason:'error',errorMessage:'transient',content:[]}]});emit({type:'auto_retry_start',attempt:1,maxAttempts:3,delayMs:100});setTimeout(()=>{emit({type:'agent_start'});emit({type:'auto_retry_end',success:true,attempt:1});emit({type:'agent_end',messages:[{role:'assistant',stopReason:'stop',content:[{type:'text',text:'after retry and compact'}]}]});emit({type:'compaction_start',reason:'threshold'});setTimeout(()=>{emit({type:'compaction_end',reason:'threshold',result:{summary:'ok'},aborted:false,willRetry:false});emit({type:'agent_settled'});},120);},120);}});`);
 const runner=new MainPi({command:[process.execPath,script],cwd:root,env:process.env,resume:()=>undefined,save:()=>{}});
 try{assert.equal(await runner.run({message:'run'},()=>{}),'after retry and compact');assert.equal(readFileSync(pids,'utf8').trim().split('\n').length,1);}
 finally{await runner.close();}
});

test('a rejected explicit abort lets the running turn complete without retiring Pi',async()=>{
 const root=mkdtempSync(join(tmpdir(),'main-pi-abort-rejected-')),script=join(root,'native.mjs');
 writeFileSync(script,`import{createInterface}from'node:readline';const emit=x=>console.log(JSON.stringify(x));createInterface({input:process.stdin}).on('line',line=>{const x=JSON.parse(line);if(x.type==='abort'){emit({type:'response',id:x.id,success:false,error:'abort_rejected'});return;}emit({type:'response',id:x.id,success:true,data:{sessionId:'s',sessionFile:'f'}});if(x.type==='prompt'){emit({type:'agent_start'});setTimeout(()=>{emit({type:'agent_end',messages:[{role:'assistant',stopReason:'stop',content:[{type:'text',text:'continued'}]}]});emit({type:'agent_settled'});},140);}});`);
 const phases:any[]=[],runner=new MainPi({command:[process.execPath,script],cwd:root,env:process.env,resume:()=>undefined,save:()=>{},observe:(event:any)=>phases.push(event)});
 try{const running=runner.run({message:'run'},()=>{});await until(()=>phases.some(event=>event.phase==='agent_start'));await assert.rejects(runner.control({type:'abort'}),/main_command_rejected/);assert.equal(await running,'continued');assert.equal(phases.some(event=>event.phase==='retire_start'),false);}
 finally{await runner.close();}
});

test('a slow model is not retired before final agent_end',async()=>{
 const root=mkdtempSync(join(tmpdir(),'main-pi-slow-')),script=join(root,'native.mjs'),pids=join(root,'pids');
 writeFileSync(script,`import{createInterface}from'node:readline';import{appendFileSync}from'node:fs';appendFileSync(${JSON.stringify(pids)},process.pid+'\\n');const emit=x=>console.log(JSON.stringify(x));createInterface({input:process.stdin}).on('line',line=>{const x=JSON.parse(line);emit({type:'response',id:x.id,success:true,data:{sessionId:'s',sessionFile:'f'}});if(x.type==='prompt'){emit({type:'agent_start'});setTimeout(()=>{emit({type:'agent_end',messages:[{role:'assistant',stopReason:'stop',content:[{type:'text',text:'slow result'}]}]});emit({type:'agent_settled'});},140);}});`);
 const runner=new MainPi({command:[process.execPath,script],cwd:root,env:process.env,resume:()=>undefined,save:()=>{}});
 try{assert.equal(await runner.run({message:'run'},()=>{}),'slow result');assert.equal(readFileSync(pids,'utf8').trim().split('\n').length,1);}
 finally{await runner.close();}
});

test('replacement start waits for delayed old child exit during retirement',async()=>{
 const root=mkdtempSync(join(tmpdir(),'main-pi-overlap-')),script=join(root,'native.mjs'),events=join(root,'events');
 writeFileSync(script,`import{createInterface}from'node:readline';import{appendFileSync}from'node:fs';const log=kind=>appendFileSync(${JSON.stringify(events)},kind+' '+process.pid+' '+Date.now()+'\\n');log('start');process.on('SIGTERM',()=>{log('term');setTimeout(()=>{log('exit');process.exit(0);},140);});const emit=x=>console.log(JSON.stringify(x));createInterface({input:process.stdin}).on('line',line=>{const x=JSON.parse(line);if(x.type==='prompt'){emit({type:'agent_start'});return;}emit({type:'response',id:x.id,success:true,data:{sessionId:'s',sessionFile:'f'}});});`);
 const runner=new MainPi({command:[process.execPath,script],cwd:root,env:process.env,resume:()=>undefined,save:()=>{},acceptTimeoutMs:150});
 try{
  await runner.state();const lost=runner.run({message:'lose'},()=>{});void lost.catch(()=>{});await until(()=>{try{return readFileSync(events,'utf8').includes('term');}catch{return false;}});const control=runner.control({type:'get_state'});
  await assert.rejects(lost,/acceptance_unknown/);await control;
  const rows=readFileSync(events,'utf8').trim().split('\n').map(line=>{const [kind,pid,time]=line.split(' ');return {kind,pid,time:Number(time)};});
  const starts=rows.filter(row=>row.kind==='start'),exit=rows.find(row=>row.kind==='exit');assert.equal(starts.length,2);assert(exit);assert(starts[1].time>=exit.time);
 }finally{await runner.close();}
});

test('close joins an in-flight retirement until the old child really exits',async()=>{
 const root=mkdtempSync(join(tmpdir(),'main-pi-close-retire-')),script=join(root,'native.mjs'),events=join(root,'events');
 writeFileSync(script,`import{createInterface}from'node:readline';import{appendFileSync}from'node:fs';const log=kind=>appendFileSync(${JSON.stringify(events)},kind+' '+Date.now()+'\\n');process.on('SIGTERM',()=>{log('term');setTimeout(()=>{log('exit');process.exit(0);},120);});const emit=x=>console.log(JSON.stringify(x));createInterface({input:process.stdin}).on('line',line=>{const x=JSON.parse(line);if(x.type==='prompt'){emit({type:'agent_start'});return;}emit({type:'response',id:x.id,success:true,data:{sessionId:'s',sessionFile:'f'}});});`);
 const runner=new MainPi({command:[process.execPath,script],cwd:root,env:process.env,resume:()=>undefined,save:()=>{},acceptTimeoutMs:150});
 await runner.state();const lost=runner.run({message:'lose'},()=>{});void lost.catch(()=>{});await until(()=>{try{return readFileSync(events,'utf8').includes('term');}catch{return false;}});let closed=false;const closing=runner.close().then(()=>closed=true);await delay(40);assert.equal(closed,false);await assert.rejects(lost,/acceptance_unknown/);await closing;
 const rows=readFileSync(events,'utf8').trim().split('\n').map(line=>line.split(' ')[0]);assert.deepEqual(rows,['term','exit']);
});
