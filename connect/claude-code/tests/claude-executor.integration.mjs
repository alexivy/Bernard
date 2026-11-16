import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {MemoryStore} from '@bernard/mem';
import {createClaudeCodeExecutor} from '../lib/claude-executor.mjs';
import {TaskStore} from '../../../core/agent/src/store.ts';
import {installOriginTables} from '../../../core/agent/runtime/task-origins.ts';
import {createAdmissionSchema} from '../../../core/agent/runtime/admission-store.ts';
import {BranchReportHost} from '../../../core/agent/runtime/branch-reports.ts';
import {TeamMessages} from '../../../core/agent/runtime/team-messages.ts';

test('real Claude executor keeps native AskUserQuestion pending, answers in the same process and forks private review',
  {skip:process.env.BERNARD_TEST_CLAUDE_PROTOCOL!=='1',timeout:90000},async()=>{
    let stage=0,reviews=0;const requests=[];
    const server=createServer(async(req,res)=>{
      const chunks=[];for await(const chunk of req)chunks.push(chunk);let body={};try{body=JSON.parse(Buffer.concat(chunks).toString());}catch{}
      if(req.url.includes('count_tokens')){res.setHeader('content-type','application/json');res.end('{"input_tokens":10}');return;}
      if(!req.url.startsWith('/v1/messages')){res.writeHead(404);res.end('{}');return;}
      requests.push(body);let tool,text;
      const messages=JSON.stringify(body.messages),review=messages.includes('[BERNARD_MEMORY_REVIEW]');
      if(review){reviews++;text='PRIVATE_REVIEW_RESULT';}
      else if(stage===0){stage++;tool={name:'mcp__bernard_branch__bernard_mem_memory',args:{op:'topics'}};}
      else if(stage===1){stage++;tool={name:'mcp__bernard_branch__bernard_mem_memory',args:{op:'read',id:'synthetic-shared-claude'}};}
      else if(stage===2){stage++;tool={name:'AskUserQuestion',args:{questions:[{question:'SYNTHETIC_QUESTION?',header:'Probe',options:[{label:'First',description:'First synthetic option'},{label:'Second',description:'Second synthetic option'}],multiSelect:false}]}};}
      else text='BUSINESS_RESULT_PRESERVED';
      res.writeHead(200,{'content-type':'text/event-stream'});const event=(type,value)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...value})+'\n\n');
      event('message_start',{message:{id:'msg_'+randomUUID(),type:'message',role:'assistant',model:body.model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:0}}});
      if(tool){event('content_block_start',{index:0,content_block:{type:'tool_use',id:'toolu_'+stage,name:tool.name,input:{}}});event('content_block_delta',{index:0,delta:{type:'input_json_delta',partial_json:JSON.stringify(tool.args)}});}
      else{event('content_block_start',{index:0,content_block:{type:'text',text:''}});event('content_block_delta',{index:0,delta:{type:'text_delta',text}});}
      event('content_block_stop',{index:0});event('message_delta',{delta:{stop_reason:tool?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:5}});event('message_stop',{});res.end();
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const root=mkdtempSync('/private/tmp/bernard-claude-full-'),state=join(root,'.bernard/agent'),home=join(root,'.bernard/home'),native=join(home,'.claude'),rules=join(home,'Bernard-mem');
    for(const dir of [native,join(root,'Bernard'),join(root,'config'),join(rules,'pi')])mkdirSync(dir,{recursive:true});
    writeFileSync(join(rules,'pi/BERNARD_ENTRY.md'),'Synthetic rules for protocol test.');
    writeFileSync(join(root,'Bernard/ENVIRONMENT.md'),'Synthetic isolated local environment.');
    const seed=new MemoryStore(join(root,'Bernard'));seed.saveTopic('work#memory','Synthetic memory protocol.');seed.remember({id:'synthetic-shared-claude',kind:'knowledge',title:'Synthetic fact',introduction:'Protocol fixture',topics:['work#memory'],body:'SYNTHETIC_SHARED_BODY'});seed.close();
    writeFileSync(join(root,'config/native-executors.json'),JSON.stringify({'claude-code':{permissionMode:'default'}}));
    writeFileSync(join(native,'settings.json'),JSON.stringify({model:'claude-synthetic-native',env:{ANTHROPIC_BASE_URL:'http://127.0.0.1:'+server.address().port,ANTHROPIC_API_KEY:'synthetic-key',DISABLE_TELEMETRY:'1',DISABLE_ERROR_REPORTING:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'}}));
    const store=new TaskStore(join(state,'tasks.sqlite'),root,join(root,'branch'));installOriginTables(store);createAdmissionSchema(store.db);
    const config={cwd:root,stateRoot:join(state,'pi')},reportHost=new BranchReportHost(store,config);
    const environment={PATH:process.env.PATH,HOME:home,CLAUDE_CONFIG_DIR:native,BERNARD_SOURCE_ROOT:resolve(fileURLToPath(new URL('../../../',import.meta.url))),BERNARD_RUN_ROOT:root,BERNARD_MEM_MEMORY_ROOT:join(root,'Bernard'),BERNARD_RULES_ROOT:rules};
    let resolveAnswer,requestInteraction;const awaitingQuestion=new Promise(resolve=>requestInteraction=resolve);
    const interactions={request:async(job,request)=>{requestInteraction({job,request});return new Promise(resolve=>resolveAnswer=resolve);}};
    const executor=createClaudeCodeExecutor({store,config,state,reportHost,environment,interactions});reportHost.setContextResolver(job=>executor.messageContext(job));
    let worker;
    try{
      const job=store.dispatch([{op:'start',title:'Synthetic complete Claude branch',instruction:'Use Bernard tools and ask a synthetic question, then deliver the business result.'}])[0];
      const origin={role:'front',channel:'synthetic:owner',project:'synthetic-project'};
      store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job.id,JSON.stringify(origin));store.claim(job.id,job.revision);
      worker=await executor.factory(job);
      const running=worker.run(store.requirements(job.id),job.revision),question=await awaitingQuestion;
      const ref=worker.sessionFile;assert.equal(store.get(job.id).status,'running');assert.equal(question.request.kind,'input');assert.equal(question.request.sessionRef,ref);
      assert.equal(question.request.summary,'SYNTHETIC_QUESTION?');assert.equal(executor.nativeStatus(job).pending_interactions,1);
      resolveAnswer({decision:'answer',text:'SYNTHETIC_ANSWER'});
      assert.equal(await running,'BUSINESS_RESULT_PRESERVED');
      assert.equal(worker.sessionFile,ref);assert.equal(store.get(job.id).session_file,ref);
      assert.equal(reviews,0,'business returns before the controller triggers review');
      await worker.review(new AbortController().signal);
      assert.ok(reviews>0,JSON.stringify(executor.nativeStatus(job)));
      assert.equal(readFileSync(join(state,'claude-runs',job.id,'v1/final.txt'),'utf8'),'BUSINESS_RESULT_PRESERVED');
      assert.ok(requests.some(request=>JSON.stringify(request.messages).includes('SYNTHETIC_ANSWER')));
      assert.ok(requests.some(request=>JSON.stringify(request.messages).includes('SYNTHETIC_SHARED_BODY')));
      const observed=new MemoryStore(join(root,'Bernard'));assert.ok(observed.usageStats().ai_body_reads.some(row=>row.id==='synthetic-shared-claude'));assert.ok(observed.listEvents().events.some(row=>row.operation==='prompt_prepared'));observed.close();
      const memory=new DatabaseSync(join(root,'Bernard/memory.sqlite'),{readOnly:true});
      try{
        const refs=memory.prepare('SELECT data FROM source_refs').all().map(row=>JSON.parse(row.data));
        assert.ok(refs.length>0);assert.ok(refs.every(source=>source.session.startsWith('claude:')&&source.session_file.startsWith('claude-native://')));
        assert.equal(memory.prepare("SELECT COUNT(*) n FROM sources WHERE text!=''").get().n,0);
      }finally{memory.close();}
    }finally{await worker?.dispose();await executor.close();store.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  });
