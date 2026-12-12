// 真实 broker → 真实 Pi RPC 子进程 → 本实例扩展链 的端到端遥测验证。假模型服务，隔离根目录（由 run-main-steer-isolated.mjs 提供），不读真实记忆库/运行目录。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer as httpServer} from 'node:http';
import {createConnection} from 'node:net';
import {createInterface} from 'node:readline';
import {spawn,execFileSync} from 'node:child_process';
import {realpathSync,mkdtempSync,mkdirSync,writeFileSync,readFileSync,readdirSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';

const repo=fileURLToPath(new URL('../../../',import.meta.url)).replace(/\/$/,'');
const until=async(fn,ms=30000)=>{const end=Date.now()+ms;while(!await fn()){assert(Date.now()<end,'synthetic test deadline');await new Promise(r=>setTimeout(r,20));}};
const stop=async child=>{if(!child||child.exitCode!==null||child.signalCode!==null)return;child.kill('SIGTERM');await new Promise(resolve=>{const timer=setTimeout(()=>child.kill('SIGKILL'),3000);child.once('exit',()=>{clearTimeout(timer);resolve();});});};
const CANARY='CANARY-integration-6e21-USER-TEXT',KEY='sk-live-INTEG9999yyyy8888xxxx7777';

async function session(enabled){
 const root=realpathSync(mkdtempSync(join(tmpdir(),'rpc-telemetry-'))),requests=[],clients=[];let child,db,log='';
 const model=httpServer(async(req,res)=>{
  let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw),index=requests.push(body);
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  const chunk=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'synthetic-'+index,object:'chat.completion.chunk',created:1,model:'synthetic',choices:[{index:0,delta,finish_reason}]})+'\n\n');
  if(index%2===1){chunk({role:'assistant',tool_calls:[{index:0,id:'synthetic-action-'+index,type:'function',function:{name:'bernard_main_actions',arguments:JSON.stringify({})}}]});chunk({},'tool_calls');}
  else{chunk({role:'assistant',content:'synthetic answer'});chunk({},'stop');}
  res.write('data: '+JSON.stringify({id:'u'+index,object:'chat.completion.chunk',created:1,model:'synthetic',choices:[],usage:{prompt_tokens:1000,completion_tokens:12,total_tokens:1012,prompt_tokens_details:{cached_tokens:600}}})+'\n\n');
  res.end('data: [DONE]\n\n');
 });
 await new Promise(r=>model.listen(0,'127.0.0.1',r));
 const values={BERNARD_BASE_URL:'http://127.0.0.1:'+model.address().port+'/v1',BERNARD_MODEL:'synthetic',BERNARD_API:'openai-completions',BERNARD_API_KEY:'fake-only',BERNARD_THINKING:'off',BERNARD_WEB_TOKEN:'synthetic-web',BERNARD_FEISHU_ENABLED:'true',BERNARD_FEISHU_APP_ID:'synthetic-app',BERNARD_FEISHU_APP_SECRET:'fake-only',BERNARD_FEISHU_OWNER_OPEN_ID:'synthetic-owner',BERNARD_FEISHU_CHAT_ID:'synthetic-chat',...(enabled?{BERNARD_MAIN_TELEMETRY:'1'}:{})};
 const python="import importlib.util,json,sys\nfrom pathlib import Path\ns=importlib.util.spec_from_file_location('launch',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m)\ne,c=m.prepare(Path(sys.argv[2]).resolve(),json.loads(sys.argv[3]));print(json.dumps(e))";
 const env=JSON.parse(execFileSync('python3',['-B','-c',python,repo+'/core/launcher/main.py',root,JSON.stringify(values)],{encoding:'utf8',env:{PATH:process.env.PATH,HOME:process.env.HOME,TMPDIR:process.env.TMPDIR}}));
 for(const name of ['ENVIRONMENT.md','SOUL.md','USER.md'])writeFileSync(join(root,'Bernard',name),'Synthetic telemetry test identity.\n');
 for(const key of ['BERNARD_RUN_ROOT','BERNARD_AGENT_STATE','BERNARD_MEM_MEMORY_ROOT','HOME','PI_CODING_AGENT_DIR'])assert(env[key]?.startsWith(root+'/')||env[key]===root,key);
 const channel=httpServer(async(req,res)=>{for await(const _ of req){}res.end('{"status":"ok"}');});
 const close=async()=>{clients.forEach(c=>c.destroy());await stop(child);db?.close();channel.closeAllConnections();model.closeAllConnections();if(channel.listening)await new Promise(r=>channel.close(r));if(model.listening)await new Promise(r=>model.close(r));};
 try{
  mkdirSync(join(root,'.bernard/connect/run'),{recursive:true});await new Promise((resolve,reject)=>{channel.once('error',reject);channel.listen(join(root,'.bernard/connect/run/api.sock'),resolve);});
  child=spawn(process.execPath,['--experimental-strip-types',repo+'/core/agent/runtime/broker.ts'],{cwd:root,env:{...env,BERNARD_ROLE:'worker',BERNARD_MAIN_HISTORY_TOKEN:''},stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',b=>log+=b);child.stderr.on('data',b=>log+=b);
  const socket=join(root,'.bernard/agent/broker.sock');
  const rpc=data=>new Promise((resolve,reject)=>{const s=createConnection(socket);let raw='';s.on('connect',()=>s.write(JSON.stringify(data)+'\n'));s.on('error',reject);s.on('data',b=>{raw+=b;if(raw.includes('\n')){s.end();resolve(JSON.parse(raw.split('\n')[0]));}});});
  await until(async()=>{if(child.exitCode!==null)throw Error('synthetic broker failed: '+log);try{return (await rpc({op:'health'})).ok;}catch{return false;}});
  db=new DatabaseSync(join(root,'.bernard/agent/tasks.sqlite'),{readOnly:true});db.exec('PRAGMA query_only=ON');
  const s=createConnection(socket),frames=[];clients.push(s);createInterface({input:s}).on('line',line=>frames.push(JSON.parse(line)));
  await new Promise(r=>s.once('connect',r));s.write(JSON.stringify({op:'conversation',version:1,project:'bernard',channel:'webchat:bernard',token:env.BERNARD_MAIN_INGRESS_TOKEN})+'\n');await until(()=>frames.some(f=>f.kind==='ready'));
  const submit=async(id,text)=>{const command=randomUUID();s.write(JSON.stringify({id:command,method:'submit',params:{request_id:id,text}})+'\n');await until(()=>frames.some(f=>f.id===command));};
  return {root,env,db,requests,log:()=>log,submit,rpc,close};
 }catch(error){await close();throw error;}
}

test('enabled: real broker + real Pi child produce one exactly-correlated row per turn with hashes, tool-loop timing and no leaked content',async()=>{
 const f=await session(true);
 try{
  const id=randomUUID();await f.submit(id,CANARY+' '+KEY);
  await until(()=>Number(f.db.prepare('SELECT approved FROM main_turns WHERE id=?').get(id)?.approved)>0);
  const file=join(f.root,'.bernard/agent/main-telemetry.sqlite');await until(()=>existsSync(file));
  let row;await until(()=>{try{const d=new DatabaseSync(file,{readOnly:true});row=d.prepare('SELECT * FROM main_turn_metrics WHERE turn_id=?').get(id);d.close();return !!row;}catch{return false;}});
  assert.equal(row.kind,'user');assert.equal(row.outcome,'approved');assert.equal(row.model_call_count,2,'tool loop = two model calls');assert.equal(row.quality&2,2,'child line matched the broker turn by exact turn_id');
  assert.equal(row.quality&1,1);assert.match(row.preamble_hash,/^[0-9a-f]{12}$/);assert.match(row.tools_hash,/^[0-9a-f]{12}$/);assert.equal(row.first_after_restart,1,'first turn after process start');assert.equal(row.compaction_since_last_turn,2);
  assert.equal(row.api,'openai-completions');assert.equal(row.hit_rate_first,null);assert.equal(row.hit_rate_reason,'unverified_api','completions stays unverified');assert.equal(row.usage_first_cache_read,600,'raw cacheRead kept');assert.equal(row.usage_first_input,400,'input already excludes cache');
  assert.ok(row.first_ttft_ms>=0&&row.model_calls_total_ms>=0&&row.total_ms>=row.model_calls_total_ms-1);assert.ok(Array.isArray(JSON.parse(row.sections))&&JSON.parse(row.sections).length>=4);
  const parsed=JSON.parse(row.composition);assert.ok(parsed.system>0&&parsed.dialog>0);
  const d=new DatabaseSync(file,{readOnly:true});const calls=d.prepare('SELECT * FROM main_call_metrics WHERE turn_id=? ORDER BY seq').all(id);assert.equal(calls.length,2);d.close();
  assert.equal(new DatabaseSync(file,{readOnly:true}).prepare('SELECT count(*) n FROM main_turn_metrics').get().n,1,'exactly one row');
  const bytes=readdirSync(join(f.root,'.bernard/agent')).filter(n=>n.startsWith('main-telemetry.sqlite')).map(n=>readFileSync(join(f.root,'.bernard/agent',n)).toString('latin1')).join('\n');
  assert.ok(!bytes.includes(CANARY)&&!bytes.includes(KEY),'user text never reaches the telemetry database');

 }finally{await f.close();}
});

test('disabled (default): identical behaviour, no telemetry database, no extra hook output on the child stderr channel',async()=>{
 const f=await session(false);
 try{
  const id=randomUUID();await f.submit(id,'hello');
  await until(()=>Number(f.db.prepare('SELECT approved FROM main_turns WHERE id=?').get(id)?.approved)>0);
  await new Promise(r=>setTimeout(r,800));
  assert.deepEqual(readdirSync(join(f.root,'.bernard/agent')).filter(n=>n.includes('telemetry')),[],'no telemetry files at all');
  assert.equal(f.db.prepare('SELECT result FROM main_turns WHERE id=?').get(id).result,'synthetic answer');
  assert.ok(!f.log().includes('BERNARD_MAIN_TELEMETRY'));assert.equal(f.requests.length,2,'same number of model calls as before');
 }finally{await f.close();}
});
