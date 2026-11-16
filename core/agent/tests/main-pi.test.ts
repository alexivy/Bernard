import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {MainPi} from '../runtime/main-pi.ts';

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
