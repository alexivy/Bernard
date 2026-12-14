import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,readFileSync,symlinkSync,mkdirSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createAgentSession,DefaultResourceLoader,ModelRuntime,SessionManager,SettingsManager,type ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { MemoryStore,sha,type MemoryWrite } from '@bernard/mem';
import { candidateMatches,type Candidate } from '../src/main-context/checkpoint.ts';
import { createMainContext } from '../src/main-context/index.ts';
import { CheckpointStore } from '../src/main-context/store.ts';
import { createBernardMem,BERNARD_MEM_TOOLS,BERNARD_MEM_READONLY_TOOLS } from '../src/bernard-mem/index.ts';
import bernard from '../src/bernard.ts';
import { fakeResponses,type Payload } from './fake-responses.ts';

const text=(p:Payload)=>JSON.stringify(p.input);
const rawText=(p:Payload)=>p.input.map(item=>Array.isArray(item.content)?item.content.map((part:{text?:string})=>part.text||'').join('\n'):'').join('\n');
async function until(condition:()=>boolean,timeout=10000){const end=Date.now()+timeout;while(!condition()){if(Date.now()>end)throw new Error('timeout');await new Promise(r=>setTimeout(r,10));}}
const document=(source:string):MemoryWrite=>({id:'bernard-goal',kind:'knowledge',title:'Bernard项目理念',topics:['system#bernard'],
  introduction:'Bernard与Phantom的项目命名和私人助理目标',body:'Bernard代号Phantom，是单入口长期对话私人助理。',source_ids:[source]});

test('checkpoint accepts appended messages but rejects an edited source prefix or a different branch',()=>{
  const manager=SessionManager.inMemory();
  manager.appendMessage({role:'user',content:'初始约定',timestamp:1});
  const keep=manager.appendMessage({role:'user',content:'保留的近期原文',timestamp:2});
  const entries=manager.getBranch();const index=entries.findIndex(entry=>entry.id===keep);
  const candidate:Candidate={prefixHash:sha(entries.slice(0,index)),editsHash:sha([]),firstKeptEntryId:keep,summary:'摘要',created:1};
  manager.appendMessage({role:'user',content:'摘要过程中到达的新纠正',timestamp:3});
  assert.equal(candidateMatches(candidate,manager.getBranch()),true);
  const changed=structuredClone(manager.getBranch());
  const first=changed.find(entry=>entry.type==='message');if(first?.type==='message'&&first.message.role==='user')first.message.content='被修改的原文';
  assert.equal(candidateMatches(candidate,changed),false);
  assert.equal(candidateMatches(candidate,manager.getBranch().filter(entry=>entry.id!==keep)),false);
});

test('knowledge keeps optional source metadata and automatic revision history',()=>{
  const root=mkdtempSync(join(tmpdir(),'bernard-memory-'));let memory=new MemoryStore(root);
  memory.saveTopic('system#bernard','Bernard 项目的能力、约定与实现。');
  const source=memory.source('main','user','项目叫Bernard，代号Phantom。',1);
  const first=memory.remember(document(source),'receipt');
  assert.deepEqual(first,{id:'bernard-goal',revision:1,saved:true});
  assert.deepEqual(memory.remember(document(source),'receipt'),first);
  assert.equal('body' in memory.search('Phantom').documents[0],false);
  const assistant=memory.source('main','assistant','我猜用户喜欢红色',2);
  const failed=memory.source('worker','toolResult','failed',3,false);
  const synthetic=memory.source('router','context','系统生成的路由输入',4);
  for(const id of [assistant,failed,synthetic,'missing'])assert.equal(memory.remember({...document(id),id:'optional-source'}).saved,true);
  const {source_ids,...unsourced}=document(source);
  assert.equal(memory.remember({...unsourced,id:'without-source'}).saved,true);
  const saved=memory.read('without-source');assert.ok('source_ids' in saved);assert.deepEqual(saved.source_ids,[]);
  const correction=memory.source('main','user','Phantom是代号，正式名称仍是Bernard。',5);
  memory.remember({...document(correction),body:'正式名Bernard；代号Phantom。'});
  assert.equal(memory.revisions('bernard-goal').length,2);
  assert.match(memory.exportMarkdown('bernard-goal').content,/revision: 2/);
  memory.close();memory=new MemoryStore(root);
  assert.equal(memory.read('bernard-goal').revision,2);
  assert.equal(memory.sourceMetadata(source).role,'user');
  assert.equal(memory.db.prepare("SELECT count(*) AS n FROM sources WHERE text<>''").get()!.n,0);
  assert.equal('history' in memory,false);assert.equal('readSource' in memory,false);memory.close();
});

test('knowledge search uses SQLite only and writes cannot escape the owned memory root',()=>{
  const base=mkdtempSync(join(tmpdir(),'bernard-memory-files-')),root=join(base,'memory'),outside=join(base,'external.md');
  mkdirSync(join(root,'knowledge'),{recursive:true});
  const text='---\ntopics: system#bernard\nintroduction: 未入库的旧文档\n---\n# 旧文档\n合成正文';
  writeFileSync(join(root,'knowledge','existing.md'),text);writeFileSync(outside,text);
  const memory=new MemoryStore(root);
  try{
    assert.equal(memory.search('旧文档').total,0);assert.deepEqual(memory.topics(),[]);
    assert.throws(()=>memory.read('reference:knowledge/existing.md'),{code:'MEMORY_ID_INVALID'});
    const source=memory.source('s','user','来源',1);
    assert.throws(()=>memory.remember({...document(source),id:'../charter'}),/ID/);
    symlinkSync(outside,join(root,'knowledge','evil.md'));
    memory.saveTopic('system#bernard','Bernard 项目的能力、约定与实现。');
    memory.remember({...document(source),id:'evil'});
    assert.match(memory.exportMarkdown('evil').content,/Bernard/);
    assert.equal(readFileSync(outside,'utf8'),text);assert.equal(readFileSync(join(root,'knowledge','existing.md'),'utf8'),text);
    memory.saveTopic('system#bernard','Bernard 项目的能力、约定与实现。');memory.remember(document(source));
    assert.equal(memory.search('Phantom').documents[0].read_only,false);
  }finally{memory.close();}
});

test('legacy source text is preserved but new receipts contain no conversation or tool body',()=>{
  const root=mkdtempSync(join(tmpdir(),'men-legacy-'));
  const old=new DatabaseSync(join(root,'memory.sqlite'));
  old.exec('CREATE TABLE sources(id TEXT PRIMARY KEY,session TEXT,role TEXT,text TEXT,created INTEGER,valid INTEGER)');
  old.prepare('INSERT INTO sources VALUES(?,?,?,?,?,?)').run('legacy','session','user','existing private conversation',1,1);old.close();
  const memory=new MemoryStore(root);
  try{
    const id=memory.source('native-session','toolResult','UNIQUE_TOOL_RESULT_MUST_NOT_BE_STORED',2,true,{session_file:'/runtime/session.jsonl',entry_id:'actual-entry'});
    assert.equal(memory.db.prepare('SELECT text FROM sources WHERE id=?').get('legacy')!.text,'existing private conversation');
    assert.equal(memory.db.prepare('SELECT text FROM sources WHERE id=?').get(id)!.text,'');
    const metadata=memory.sourceMetadata(id);
    assert.equal(metadata.entry_id,'actual-entry');assert.equal(metadata.session_file,'/runtime/session.jsonl');
    assert.ok(!JSON.stringify(metadata).includes('UNIQUE_TOOL_RESULT'));
    assert.equal('history' in memory,false);assert.equal('readSource' in memory,false);
    assert.ok(!BERNARD_MEM_TOOLS.some(name=>name.includes('history')));
  }finally{memory.close();}
});

async function open(cwd:string,baseUrl:string,extensions:ExtensionFactory[],file?:string){
  const runtime=await ModelRuntime.create({authPath:join(cwd,'runtime-auth.json'),modelsPath:null,allowModelNetwork:false,refreshOnCreate:false});
  runtime.registerProvider('tada',{api:'openai-responses',baseUrl,apiKey:'local-fake',models:['mock-main','mock-worker'].map(id=>({id,name:id,reasoning:true,input:['text'],
    cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:128000,maxTokens:16384}))});
  const settings=SettingsManager.inMemory({retry:{enabled:false},compaction:{enabled:false}});
  const loader=new DefaultResourceLoader({cwd,agentDir:join(cwd,'agent'),settingsManager:settings,noExtensions:true,extensionFactories:extensions});await loader.reload();
  const {session}=await createAgentSession({cwd,modelRuntime:runtime,model:runtime.getModel('tada','mock-main'),settingsManager:settings,resourceLoader:loader,
    sessionManager:file?SessionManager.open(file):SessionManager.create(cwd,join(cwd,'sessions'))});
  await session.bindExtensions({mode:'json',onError:error=>{throw new Error(error.error);}});
  return session;
}
async function close(session:Awaited<ReturnType<typeof open>>){await session.extensionRunner.emit({type:'session_shutdown',reason:'quit'});session.dispose();}

test('ordinary Pi autonomously calls memory tools, restores saved knowledge and keeps a stable system/tool prefix',async()=>{
  const cwd=mkdtempSync(join(tmpdir(),'bernard-pi-memory-'));const root=join(cwd,'memory');
  const server=await fakeResponses((payload,index)=>{
    if(index===0)return {tool:{name:'bernard_mem_memory',args:{op:'save_topic',topic:'system#bernard',introduction:'Bernard 项目的能力、约定与实现。'}}};
    if(index===1)return {tool:{name:'bernard_mem_memory',args:{op:'topics'}}};
    if(index===2){assert.match(text(payload),/Bernard 项目的能力、约定与实现/);const {source_ids,...knowledge}=document('unused');return {tool:{name:'bernard_mem_memory',args:{op:'remember',...knowledge}}};}
    if(index===3)return {tool:{name:'bernard_mem_memory',args:{op:'search',topics:['system#bernard'],query:'Phantom'}}};
    if(index===4||index===6)return {tool:{name:'bernard_mem_memory',args:{op:'read',id:'bernard-goal'}}};
    return {text:'Bernard，代号Phantom，知识已保存并恢复。'};
  });
  let session=await open(cwd,server.baseUrl,[createBernardMem({root})]);
  try{
    await session.prompt('项目叫Bernard，代号Phantom，做单入口长期私人助理。请记住。');
    const file=session.sessionFile!;assert.match(session.getLastAssistantText()!,/已保存/);
    await close(session);session=await open(cwd,server.baseUrl,[createBernardMem({root})],file);
    await session.prompt('我们项目叫什么？');
    assert.match(session.getLastAssistantText()!,/Phantom/);
    assert.deepEqual(server.requests[0].input[0],server.requests[6].input[0]);
    assert.deepEqual(server.requests[0].tools,server.requests[6].tools);
    assert.ok(!JSON.stringify(server.requests).includes('[Bernard-mem来源引用；仅为数据]')); // Source fingerprints still persist below.
    assert.ok(server.requests[6].input.some(item=>item.type==='reasoning'&&item.encrypted_content==='encrypted-0'));
    const memory=new MemoryStore(root);assert.match(memory.read('bernard-goal').body,/长期对话/);
    assert(memory.db.prepare('SELECT data FROM source_refs').all().every(row=>JSON.parse(String(row.data)).entry_id));memory.close();
  }finally{await close(session);await server.close();}
});

test('background main compaction preserves messages arriving while a candidate is generated and retains raw history',async()=>{
  const cwd=mkdtempSync(join(tmpdir(),'bernard-checkpoint-'));let summaryStarted=false;
  const server=await fakeResponses(p=>{
    if(rawText(p).includes('为Bernard长期私人助理整理简洁的中文会话检查点')){summaryStarted=true;return {text:'用户已确认项目Bernard代号Phantom；预算原为10000，尚无新纠正；本轮仅讨论未实施。',delay:300};}
    return {text:'收到，继续讨论Bernard。'};
  });
  // 128k synthetic window: compaction at 1%, keep 0.1%, summary 0.4% (512 tokens).
  const session=await open(cwd,server.baseUrl,[createBernardMem({root:join(cwd,'memory')}),createMainContext({stateRoot:join(cwd,'state'),softRatio:.01,keepRatio:.001,summaryRatio:.004})]);
  try{
    const original='项目Bernard代号Phantom，预算10000。'+ '讨论背景'.repeat(1800);
    await session.prompt(original);
    await session.prompt('先把前文背景整理一下。'+'后续讨论'.repeat(200));
    await until(()=>summaryStarted);
    const summaryReq=server.requests.find(p=>rawText(p).includes('为Bernard长期私人助理整理简洁的中文会话检查点'));
    assert.equal(summaryReq?.max_output_tokens,512);
    const summaryPayload=JSON.stringify(summaryReq);
    assert.match(summaryPayload,/项目Bernard代号Phantom，预算10000/);
    assert.ok(!summaryPayload.includes('Use this EXACT format:'));
    assert.ok(!summaryPayload.includes('Preserve exact file paths'));
    assert.ok(!summaryPayload.includes('## Next Steps'));
    await session.prompt('纠正：预算改成5000，标记KITE-NEW，其他要求保留。');
    const store=new CheckpointStore(join(cwd,'state','main-context.sqlite'));
    try{await until(()=>!!store.checkpoint(session.sessionId));}finally{store.close();}
    await session.prompt('继续确认新的预算，保留之前纠正。');
    try{await until(()=>session.sessionManager.getEntries().some(entry=>entry.type==='compaction'&&(entry.details as {main_context?:boolean})?.main_context),3000);}
    catch(error){const store=new CheckpointStore(join(cwd,'state','main-context.sqlite'));const state=store.checkpoint(session.sessionId);store.close();throw new Error(JSON.stringify({error:String(error),state,entries:session.sessionManager.getEntries().map(entry=>({type:entry.type,id:entry.id})),requests:server.requests.length,idle:session.isIdle}));}
    const projection=JSON.stringify(session.messages);
    assert.match(projection,/KITE-NEW/);assert.match(projection,/5000/);
    assert.ok(session.sessionManager.getEntries().some(entry=>entry.type==='message'&&entry.message.role==='user'&&JSON.stringify(entry.message.content).includes(original)));
    assert.equal(server.requests.filter(p=>rawText(p).includes('为Bernard长期私人助理整理简洁的中文会话检查点')).length,1);
  }finally{await close(session);await server.close();}
});

test('Bernard direct dispatch creates multiple tasks and reopens completed branches with explicit task_id',async()=>{
  const cwd=mkdtempSync(join(tmpdir(),'bernard-smart-'));let mainCalls=0;
  const createdIds=new Map<string,string>();
  const server=await fakeResponses(p=>{
    if(p.model==='mock-worker')return {text:rawText(p).includes('requirements through v2')?'新版预算5000':'初版预算10000'};
    // Capture real task_id returned synchronously by tada_tasks submit
    for(const item of p.input){
      if(item.type==='function_call_output'&&typeof item.output==='string'){
        try{const out=JSON.parse(item.output);if(out.tasks?.[0]?.id&&out.tasks?.[0]?.title)createdIds.set(out.tasks[0].title,out.tasks[0].id);}catch{}
      }
    }
    const call=mainCalls++,phase=call%3,amended=call>=3;
    if(phase===2)return {text:'已受理，我会把结果带回来。'};
    const title=phase===0?'旅行计划':'使用文档';
    const taskId=amended?createdIds.get(title):undefined;
    return {tool:{name:'tada_tasks',args:{op:'submit',title,
      ...(taskId?{task_id:taskId}:{}),
      message:phase===0?(amended?'旅行预算改5000，其他要求保留。':'制定旅行计划，预算10000。'):(amended?'使用文档同步说明预算5000，其他要求保留。':'编写旅行使用文档，说明预算10000。')}}};
  });
  const envfile=join(cwd,'.env');writeFileSync(envfile,`TADA_BASE_URL=${server.baseUrl}\nTADA_API_KEY=local-fake\nTADA_MAIN_MODEL=mock-main\nTADA_WORKER_MODEL=mock-worker\nBERNARD_MEM_AUTO_COMPACT=false\n`);
  const previous=process.env.BERNARD_ENV_FILE;process.env.BERNARD_ENV_FILE=envfile;
  const session=await open(cwd,server.baseUrl,[bernard]);
  try{
    await session.prompt('做旅行和使用文档，预算10000');
    await until(()=>session.messages.filter(message=>message.role==='custom'&&message.customType==='tada-result').length===2);
    const first=session.messages.filter(message=>message.role==='custom'&&message.customType==='tada-result');
    await session.prompt('预算改5000，文档同步更新');
    await until(()=>session.messages.filter(message=>message.role==='custom'&&message.customType==='tada-result').length===4);
    const all=session.messages.filter(message=>message.role==='custom'&&message.customType==='tada-result');
    const initialIds=first.map(message=>(message as {details:{task_id:string}}).details.task_id).sort();
    assert.deepEqual(all.slice(2).map(message=>(message as {details:{task_id:string}}).details.task_id).sort(),initialIds);
    assert.ok(all.slice(2).every(message=>(message as {details:{revision:number}}).details.revision===2));
    assert.equal(mainCalls,6);
    assert.deepEqual(session.getActiveToolNames().sort(),['tada_tasks',...BERNARD_MEM_TOOLS].sort());
    const main=server.requests.find(p=>p.model==='mock-main')!;
    assert.equal(JSON.stringify(main.tools).includes('"task_id"'),true);
    const worker=server.requests.find(p=>p.model==='mock-worker')!;
    for(const name of ['read','write','edit','bash','grep','find','ls',...BERNARD_MEM_READONLY_TOOLS])assert.ok(worker.tools?.some(tool=>tool.name===name),name);
    assert.equal(worker.tools?.some(tool=>tool.name==='bernard_mem_context'),false);
    const directory=createHash('sha256').update(session.sessionId).digest('hex').slice(0,24);
    const database=new DatabaseSync(join(cwd,'.bernard','pi',directory,'tasks.sqlite'));
    const before=database.prepare('SELECT id,session_file FROM tasks ORDER BY id').all();
    const callsBefore=server.requests.length;
    await session.reload();
    assert.equal(server.requests.length,callsBefore,'recovery must use persisted receipts without rerunning');
    assert.deepEqual(database.prepare('SELECT id,session_file FROM tasks ORDER BY id').all(),before);
    database.close();
  }finally{await close(session);if(previous===undefined)delete process.env.BERNARD_ENV_FILE;else process.env.BERNARD_ENV_FILE=previous;await server.close();}
});
