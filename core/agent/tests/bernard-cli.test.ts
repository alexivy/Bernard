import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync,writeFileSync,readFileSync,readdirSync,existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeResponses,routeReply } from './fake-responses.ts';

test('Bernard launcher loads both plugins, smart-routes over RPC and executes a real native tool', {timeout:20000}, async()=>{
  let main=0,worker=0,router=0,reviews=0;
  const server=await fakeResponses(p=>{
    if(JSON.stringify(p.input).includes('[BERNARD_MEMORY_REVIEW]')){
      const received=readdirSync(join(cwd,'sessions')).filter(name=>name.endsWith('.jsonl')).some(name=>
        readFileSync(join(cwd,'sessions',name),'utf8').split('\n').some(line=>{try{const entry=JSON.parse(line);return entry.type==='custom_message'&&entry.customType==='tada-result';}catch{return false;}}));
      assert.ok(received,'standalone review starts only after the upper session persists the result');
      reviews++;assert.equal(p.model,'mock-worker');
      assert.ok(!p.tools?.some(tool=>['tada_tasks','bash'].includes(tool.name)));
      return {text:'没有新增可复用经验。'};
    }
    if(p.tools?.some(tool=>tool.name==='tada_route')){router++;return routeReply(p,{target_id:'branch'});}
    if(p.model==='mock-main')return main++===0?{tool:{name:'tada_tasks',args:{op:'submit',title:'RPC文件验证',message:'写cli-proof.txt并返回路径'}}}:{text:'已受理文件任务。'};
    return worker++===0?{tool:{name:'write',args:{path:'cli-proof.txt',content:'Bernard native success'}}}:{text:'真实文件已写入。'};
  });
  const cwd=mkdtempSync(join(tmpdir(),'bernard-cli-'));const envfile=join(cwd,'.env');
  writeFileSync(envfile,`TADA_BASE_URL=${server.baseUrl}\nTADA_API_KEY=local-fake\nTADA_MAIN_MODEL=mock-main\nTADA_WORKER_MODEL=mock-worker\nBERNARD_MAIN_AUTO_COMPACT=false\n`);
  const child=spawn(process.execPath,[fileURLToPath(new URL('../bin/bernard.mjs',import.meta.url)),'--mode','rpc','--no-extensions','--no-mcp','--offline','--session-dir',join(cwd,'sessions')],
    {cwd,env:{...process.env,INIT_CWD:cwd,BERNARD_ENV_FILE:envfile,PI_CODING_AGENT_DIR:join(cwd,'agent'),PI_OFFLINE:'1',PI_TELEMETRY:'0'},stdio:['pipe','pipe','pipe']});
  let output='',error='',exited=false;child.stdout.on('data',data=>output+=data);child.stderr.on('data',data=>error+=data);
  const endPromise=new Promise<void>(resolve=>child.on('exit',()=>{exited=true;resolve();}));
  try{
    child.stdin.write(JSON.stringify({id:'one',type:'prompt',message:'帮我写个文件。'})+'\n');
    const end=Date.now()+12000;
    while(!output.includes('"customType":"tada-result"')){if(exited||Date.now()>end)throw new Error(`RPC未完成 ${output.slice(-2500)} ${error.slice(-1000)}`);await new Promise(r=>setTimeout(r,20));}
    const events=output.split('\n').map(line=>{try{return JSON.parse(line);}catch{return null;}});
    const notice=events.find(event=>event?.type==='message_end'&&event.message?.customType==='tada-result');assert.ok(notice);
    const id=notice.message.details.task_id;
    const dates=readdirSync(join(cwd,'branch'));assert.equal(dates.length,1);assert.match(dates[0],/^\d{8}$/);
    assert.equal(readFileSync(join(cwd,'branch',dates[0],id.slice(-12),'cli-proof.txt'),'utf8'),'Bernard native success');
    while(reviews<1){if(exited||Date.now()>end)throw Error('post-handoff review did not start');await new Promise(resolve=>setTimeout(resolve,20));}
    assert.equal(main,2);assert.equal(router,1);assert.equal(worker,2);assert.equal(reviews,1);
    assert.ok(!JSON.stringify(notice.message).includes('没有新增可复用经验'));
  }finally{
    child.kill('SIGTERM');await Promise.race([endPromise,new Promise<void>(resolve=>setTimeout(()=>{child.kill('SIGKILL');resolve();},2000).unref())]);await server.close();
  }
});

test('a first standalone command without a durable front session delivers but does not authorize review',{timeout:20000},async()=>{
  let reviews=0;
  const server=await fakeResponses(payload=>{
    if(JSON.stringify(payload.input).includes('[BERNARD_MEMORY_REVIEW]'))reviews++;
    return {text:'synthetic command result'};
  });
  const cwd=mkdtempSync(join(tmpdir(),'bernard-command-')),envfile=join(cwd,'.env'),sessions=join(cwd,'sessions');
  writeFileSync(envfile,`TADA_BASE_URL=${server.baseUrl}\nTADA_API_KEY=local-fake\nTADA_MAIN_MODEL=mock-main\nTADA_WORKER_MODEL=mock-worker\nBERNARD_MAIN_AUTO_COMPACT=false\n`);
  const child=spawn(process.execPath,[fileURLToPath(new URL('../bin/bernard.mjs',import.meta.url)),'--mode','rpc','--no-extensions','--no-mcp','--offline','--session-dir',sessions],
    {cwd,env:{...process.env,INIT_CWD:cwd,BERNARD_ENV_FILE:envfile,PI_CODING_AGENT_DIR:join(cwd,'agent'),PI_OFFLINE:'1',PI_TELEMETRY:'0'},stdio:['pipe','pipe','pipe']});
  let output='',error='',exited=false;child.stdout.on('data',data=>output+=data);child.stderr.on('data',data=>error+=data);
  const ended=new Promise<void>(resolve=>child.on('exit',()=>{exited=true;resolve();}));
  try{
    child.stdin.write(JSON.stringify({id:'command',type:'prompt',message:'/tada new synthetic | Return a synthetic command result'})+'\n');
    const deadline=Date.now()+12000;
    while(!output.includes('"customType":"tada-result"')){if(exited||Date.now()>deadline)throw Error(`command result missing ${output.slice(-1500)} ${error.slice(-1000)}`);await new Promise(resolve=>setTimeout(resolve,20));}
    await new Promise(resolve=>setTimeout(resolve,600));
    assert.equal(reviews,0);
    assert.equal(existsSync(sessions)?readdirSync(sessions).filter(name=>name.endsWith('.jsonl')).length:0,0);
  }finally{
    child.kill('SIGTERM');await Promise.race([ended,new Promise<void>(resolve=>setTimeout(()=>{child.kill('SIGKILL');resolve();},2000).unref())]);await server.close();
  }
});
