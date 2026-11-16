import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,mkdirSync,writeFileSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {createRequire} from 'node:module';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {ClaudeClient} from '../lib/claude-client.mjs';
import {createToolBridge} from '../../codex/plugins/bernard-codex/lib/tool-bridge.mjs';

test('official Claude SDK switches live modes only with the startup bypass capability and sends no model request',
  {skip:process.env.BERNARD_TEST_CLAUDE_PROTOCOL!=='1',timeout:45000},async()=>{
    let requests=0;const server=createServer((_req,res)=>{requests++;res.writeHead(503);res.end('{}');});
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const root=mkdtempSync('/private/tmp/bernard-claude-native-permissions-'),home=join(root,'home'),native=join(home,'.claude');mkdirSync(native,{recursive:true});
    writeFileSync(join(native,'settings.json'),JSON.stringify({model:'claude-synthetic-native',env:{ANTHROPIC_BASE_URL:'http://127.0.0.1:'+server.address().port,ANTHROPIC_API_KEY:'synthetic-only',DISABLE_TELEMETRY:'1',DISABLE_ERROR_REPORTING:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'}}));
    const environment={PATH:process.env.PATH,HOME:home,USERPROFILE:home,CLAUDE_CONFIG_DIR:native,NO_PROXY:'127.0.0.1,localhost'};
    try{
      for(const capability of [false,true]){
        const events=[],client=new ClaudeClient({cwd:root,environment,onEvent:message=>events.push(message)});
        try{
          await client.start();await client.request('start',{cwd:root,sessionId:randomUUID(),mode:'branch',nativeOptions:{permissionMode:'default',allowDangerouslySkipPermissions:capability},mcpServer:{command:process.execPath,args:['-e','process.exit(0)']}});
          if(capability){
            assert.deepEqual(await client.request('setPermissionMode',{permissionMode:'bypassPermissions'}),{permissionMode:'bypassPermissions'});
            await client.request('setPermissionMode',{permissionMode:'plan'});
            await client.request('setPermissionMode',{permissionMode:'bypassPermissions'});
          }else await assert.rejects(client.request('setPermissionMode',{permissionMode:'bypassPermissions',allowDangerouslySkipPermissions:true}),/capability_required/);
          await client.request('setPermissionMode',{permissionMode:'default'});
          assert.equal(events.some(message=>message.failure),false,JSON.stringify(events));
        }finally{await client.close();}
      }
      assert.equal(requests,0,'mode control must not require a model turn');
    }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  });

test('official Claude SDK uses instance settings and persists native input receipts without global login',
  {skip:process.env.BERNARD_TEST_CLAUDE_PROTOCOL!=='1',timeout:60000},async()=>{
    const requests=[];let externalAttempt=false,executions=0;
    const server=createServer(async(req,res)=>{
      const chunks=[];for await(const chunk of req)chunks.push(chunk);
      let body={};try{body=JSON.parse(Buffer.concat(chunks).toString());}catch{}
      if(req.url.includes('count_tokens')){res.setHeader('content-type','application/json');res.end(JSON.stringify({input_tokens:10}));return;}
      if(!req.url.startsWith('/v1/messages')){res.writeHead(404);res.end('{}');return;}
      requests.push(body);const id='msg_'+randomUUID().replaceAll('-','');
      res.writeHead(200,{'content-type':'text/event-stream'});
      const event=(type,value)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...value})+'\n\n');
      event('message_start',{message:{id,type:'message',role:'assistant',model:body.model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:0}}});
      const callExternal=JSON.stringify(body.messages).includes('TRY_EXTERNAL')&&!externalAttempt;
      if(callExternal){externalAttempt=true;event('content_block_start',{index:0,content_block:{type:'tool_use',id:'toolu_synthetic_external',name:'mcp__bernard_branch__synthetic_external',input:{}}});event('content_block_delta',{index:0,delta:{type:'input_json_delta',partial_json:'{}'}});}
      else{event('content_block_start',{index:0,content_block:{type:'text',text:''}});event('content_block_delta',{index:0,delta:{type:'text_delta',text:'SYNTHETIC_NATIVE_RESULT'}});}
      event('content_block_stop',{index:0});event('message_delta',{delta:{stop_reason:callExternal?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:5}});event('message_stop',{});res.end();
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const root=mkdtempSync('/private/tmp/bernard-claude-sdk-'),home=join(root,'.bernard/home'),native=join(home,'.claude');mkdirSync(native,{recursive:true});
    writeFileSync(join(native,'settings.json'),JSON.stringify({model:'claude-synthetic-native',env:{ANTHROPIC_BASE_URL:'http://127.0.0.1:'+server.address().port,ANTHROPIC_API_KEY:'synthetic-test-key',DISABLE_TELEMETRY:'1',DISABLE_ERROR_REPORTING:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'}}));
    const environment={PATH:process.env.PATH,HOME:home,USERPROFILE:home,CLAUDE_CONFIG_DIR:native,NO_PROXY:'127.0.0.1,localhost'},events=[];
    const bridge=await createToolBridge({cwd:root,environment,definitions:()=>[{type:'function',name:'synthetic_external',description:'Synthetic external tool requiring user approval',inputSchema:{type:'object',properties:{},additionalProperties:false}}],execute:()=>{executions++;throw Error('Synthetic external tool was not approved');}});
    const client=new ClaudeClient({cwd:root,environment,onEvent:message=>events.push(message)});
    try{
      await client.start();const sessionId=randomUUID(),uuid=randomUUID(),text='[BERNARD_SYNTHETIC_INPUT]\nExact synthetic receipt body\n[/BERNARD_SYNTHETIC_INPUT]';
      const serverConfig=bridge.config['mcp_servers.bernard_branch'];
      await client.request('start',{cwd:root,sessionId,mode:'branch',nativeOptions:{permissionMode:'default'},mcpServer:{command:serverConfig.command,args:serverConfig.args,env:serverConfig.env},approvedTools:[]});
      await client.request('send',{sessionId,uuid,text});
      const until=Date.now()+30000;
      while(!events.some(item=>item.failure||item.event?.type==='result')){if(Date.now()>until)throw Error('synthetic Claude deadline: '+JSON.stringify(events.map(item=>({failure:item.failure,type:item.event?.type,subtype:item.event?.subtype}))));await new Promise(resolve=>setTimeout(resolve,25));}
      assert.equal(events.find(item=>item.failure),undefined);
      const result=events.find(item=>item.event?.type==='result').event;
      assert.equal(result.subtype,'success',JSON.stringify(result));assert.equal(result.result,'SYNTHETIC_NATIVE_RESULT');
      assert.ok((result.user_message_uuids||[result.user_message_uuid]).includes(uuid),'native result binds completed input UUID');
      assert.equal(requests.at(-1).model,'claude-synthetic-native');
      const received=await client.request('lookup',{sessionId,cwd:root,targets:[{id:1,uuid,text}]});
      assert.deepEqual(received.found,[{id:1,entry_id:uuid}]);
      const fork=await client.request('fork',{sessionId,cwd:root});assert.notEqual(fork.sessionId,sessionId);
      await client.close();
      const resumedEvents=[],resumed=new ClaudeClient({cwd:root,environment,onEvent:message=>{resumedEvents.push(message);if(message.interaction)void resumed.request('interactionResponse',{requestId:message.interaction.requestId,result:{behavior:'deny',message:'Synthetic user declined'}});}});
      try{
        await resumed.start();await resumed.request('start',{cwd:root,resume:sessionId,mode:'branch',nativeOptions:{permissionMode:'default'},mcpServer:{command:serverConfig.command,args:serverConfig.args,env:serverConfig.env},approvedTools:[]});
        const followup=randomUUID();await resumed.request('send',{sessionId,uuid:followup,text:'TRY_EXTERNAL: exercise permission policy'});
        const deadline=Date.now()+30000;
        while(!resumedEvents.some(item=>item.failure||item.event?.type==='result')){if(Date.now()>deadline)throw Error('synthetic resume deadline');await new Promise(resolve=>setTimeout(resolve,25));}
        assert.equal(resumedEvents.find(item=>item.failure),undefined);
        const again=resumedEvents.find(item=>item.event?.type==='result').event;
        assert.equal(again.subtype,'success',JSON.stringify(again));assert.equal(again.session_id,sessionId);assert.equal(executions,0);
        assert.ok(again.permission_denials.some(denial=>denial.tool_name==='mcp__bernard_branch__synthetic_external'));
        assert.ok(resumedEvents.some(message=>message.interaction?.toolName==='mcp__bernard_branch__synthetic_external'));
        const receipts=await resumed.request('lookup',{sessionId,cwd:root,targets:[{id:1,uuid,text},{id:2,uuid:followup,text:'TRY_EXTERNAL: exercise permission policy'}]});
        assert.equal(receipts.found.length,2);
      }finally{await resumed.close();}
    }finally{await client.close();await bridge.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  });

test('managed SDK host discovers native installed marketplace plugins and loose Skills without rebuilding a catalog',
  {skip:process.env.BERNARD_TEST_CLAUDE_PROTOCOL!=='1',timeout:45000},async()=>{
    const root=mkdtempSync('/private/tmp/bernard-claude-native-discovery-'),home=join(root,'home'),native=join(home,'.claude'),marketplace=join(root,'marketplace'),plugin=join(marketplace,'plugins/offline-probe');
    for(const directory of [native,join(marketplace,'.claude-plugin'),join(plugin,'.claude-plugin'),join(plugin,'skills/offline-hello'),join(native,'skills/loose-native')])mkdirSync(directory,{recursive:true});
    writeFileSync(join(native,'settings.json'),'{}\n');
    writeFileSync(join(marketplace,'.claude-plugin/marketplace.json'),JSON.stringify({name:'bernard-offline',owner:{name:'Synthetic'},plugins:[{name:'offline-probe',source:'./plugins/offline-probe',version:'1.0.0',description:'Synthetic local plugin'}]}));
    writeFileSync(join(plugin,'.claude-plugin/plugin.json'),JSON.stringify({name:'offline-probe',version:'1.0.0',description:'Synthetic local plugin'}));
    writeFileSync(join(plugin,'skills/offline-hello/SKILL.md'),'---\nname: offline-hello\ndescription: Synthetic local plugin skill.\n---\nHarmless synthetic content.\n');
    writeFileSync(join(native,'skills/loose-native/SKILL.md'),'---\nname: loose-native\ndescription: Synthetic local user skill.\n---\nHarmless synthetic content.\n');
    const require=createRequire(import.meta.url),cli=join(dirname(require.resolve('@anthropic-ai/claude-agent-sdk')),'..','claude-agent-sdk-'+process.platform+'-'+process.arch,process.platform==='win32'?'claude.exe':'claude');
    const environment={PATH:process.env.PATH,HOME:home,USERPROFILE:home,CLAUDE_CONFIG_DIR:native,BERNARD_CLAUDE_EXECUTABLE:cli,
      ANTHROPIC_API_KEY:'synthetic-local-only',ANTHROPIC_BASE_URL:'http://127.0.0.1:1',DISABLE_TELEMETRY:'1',DISABLE_ERROR_REPORTING:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'};
    for(const args of [['plugin','marketplace','add',marketplace],['plugin','install','offline-probe@bernard-offline','--scope','user']]){
      const installed=spawnSync(cli,args,{cwd:root,env:environment,encoding:'utf8',timeout:15000});assert.equal(installed.status,0,installed.stderr||installed.error?.message||installed.stdout);
    }
    const client=new ClaudeClient({cwd:root,environment});
    try{
      await client.start();const started=await client.request('start',{cwd:root,sessionId:randomUUID(),mode:'branch',instructions:'Synthetic Bernard append',mcpServer:{command:process.execPath,args:['-e','process.exit(0)']},approvedTools:[]});
      assert.ok(started.commands.includes('offline-probe:offline-hello'));assert.ok(started.commands.includes('loose-native'));
    }finally{await client.close();}
  });

test('native plan approval exposes the plan and continues the live SDK query after host approval',
  {skip:process.env.BERNARD_TEST_CLAUDE_PROTOCOL!=='1',timeout:45000},async()=>{
    let turn=0;const server=createServer(async(req,res)=>{
      const chunks=[];for await(const chunk of req)chunks.push(chunk);let body={};try{body=JSON.parse(Buffer.concat(chunks).toString());}catch{}
      if(req.url.includes('count_tokens')){res.writeHead(200,{'content-type':'application/json'});res.end('{"input_tokens":10}');return;}
      if(!req.url.startsWith('/v1/messages')){res.writeHead(404);res.end('{}');return;}
      const tool=turn++===0;
      if(tool){
        const planFile=JSON.stringify(body).match(/\/private\/tmp\/bernard-claude-native-plan-[^\\"\s]*?\/plans\/[^\\"\s]+\.md/)?.[0];
        if(planFile?.startsWith(root+'/')){mkdirSync(dirname(planFile),{recursive:true});writeFileSync(planFile,'SYNTHETIC_NATIVE_PLAN');}
      }
      res.writeHead(200,{'content-type':'text/event-stream'});
      const emit=(type,value)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...value})+'\n\n');
      emit('message_start',{message:{id:'msg_'+randomUUID(),type:'message',role:'assistant',model:body.model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:0}}});
      emit('content_block_start',{index:0,content_block:tool?{type:'tool_use',id:'toolu_native_plan',name:'ExitPlanMode',input:{}}:{type:'text',text:''}});
      emit('content_block_delta',{index:0,delta:tool?{type:'input_json_delta',partial_json:'{}'}:{type:'text_delta',text:'SYNTHETIC_PLAN_APPROVED_RESULT'}});
      emit('content_block_stop',{index:0});emit('message_delta',{delta:{stop_reason:tool?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:10}});emit('message_stop',{});res.end();
    });await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const root=mkdtempSync('/private/tmp/bernard-claude-native-plan-'),home=join(root,'home'),native=join(home,'.claude');mkdirSync(native,{recursive:true});
    writeFileSync(join(native,'settings.json'),JSON.stringify({model:'claude-synthetic-native',env:{ANTHROPIC_BASE_URL:'http://127.0.0.1:'+server.address().port,ANTHROPIC_API_KEY:'synthetic-only',DISABLE_TELEMETRY:'1',DISABLE_ERROR_REPORTING:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'}}));
    const environment={PATH:process.env.PATH,HOME:home,USERPROFILE:home,CLAUDE_CONFIG_DIR:native,NO_PROXY:'127.0.0.1,localhost'},events=[],requests=[];
    const client=new ClaudeClient({cwd:root,environment,onEvent:message=>{events.push(message);if(message.interaction){requests.push(message.interaction);void client.request('interactionResponse',{requestId:message.interaction.requestId,result:{behavior:'allow'}});}}});
    try{
      await client.start();const sessionId=randomUUID();await client.request('start',{cwd:root,sessionId,mode:'branch',nativeOptions:{permissionMode:'plan'},mcpServer:{command:process.execPath,args:['-e','process.exit(0)']},approvedTools:[]});
      await client.request('send',{sessionId,text:'Synthetic local plan approval probe'});
      const deadline=Date.now()+20000;while(!events.some(message=>message.failure||message.event?.type==='result')){if(Date.now()>deadline)throw Error('native plan probe timeout');await new Promise(resolve=>setTimeout(resolve,20));}
      assert.equal(events.find(message=>message.failure),undefined);assert.equal(requests.length,1);assert.equal(requests[0].toolName,'ExitPlanMode');assert.equal(requests[0].input.plan,'SYNTHETIC_NATIVE_PLAN',JSON.stringify(requests));
      const result=events.find(message=>message.event?.type==='result').event;assert.equal(result.subtype,'success',JSON.stringify(result));assert.equal(result.result,'SYNTHETIC_PLAN_APPROVED_RESULT');assert.equal(result.session_id,sessionId);
    }finally{await client.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  });

test('plan mode runs approved Bernard MCP tools without a host approval and replays the sent input UUID',
  {skip:process.env.BERNARD_TEST_CLAUDE_PROTOCOL!=='1',timeout:45000},async()=>{
    let turn=0;const bodies=[];
    const server=createServer(async(req,res)=>{
      const chunks=[];for await(const chunk of req)chunks.push(chunk);let body={};try{body=JSON.parse(Buffer.concat(chunks).toString());}catch{}
      if(req.url.includes('count_tokens')){res.writeHead(200,{'content-type':'application/json'});res.end('{"input_tokens":10}');return;}
      if(!req.url.startsWith('/v1/messages')){res.writeHead(404);res.end('{}');return;}
      bodies.push(JSON.stringify(body));
      const tool=turn++===0;
      res.writeHead(200,{'content-type':'text/event-stream'});
      const emit=(type,value)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...value})+'\n\n');
      emit('message_start',{message:{id:'msg_'+randomUUID(),type:'message',role:'assistant',model:body.model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:0}}});
      emit('content_block_start',{index:0,content_block:tool?{type:'tool_use',id:'toolu_bernard_memory',name:'mcp__bernard_branch__bernard_mem_memory',input:{}}:{type:'text',text:''}});
      emit('content_block_delta',{index:0,delta:tool?{type:'input_json_delta',partial_json:'{"op":"topics"}'}:{type:'text_delta',text:'SYNTHETIC_TOOL_ROUND_DONE'}});
      emit('content_block_stop',{index:0});emit('message_delta',{delta:{stop_reason:tool?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:10}});emit('message_stop',{});res.end();
    });await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const root=mkdtempSync('/private/tmp/bernard-claude-native-tool-'),home=join(root,'home'),native=join(home,'.claude');mkdirSync(native,{recursive:true});
    writeFileSync(join(native,'settings.json'),JSON.stringify({model:'claude-synthetic-native',env:{ANTHROPIC_BASE_URL:'http://127.0.0.1:'+server.address().port,ANTHROPIC_API_KEY:'synthetic-only',DISABLE_TELEMETRY:'1',DISABLE_ERROR_REPORTING:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'}}));
    // Minimal stdio MCP server standing in for Bernard's branch tool bridge.
    const mcp=join(root,'bernard-mcp.mjs');
    writeFileSync(mcp,`import {createInterface} from 'node:readline';
createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);if(r.id===undefined)return;let result;
if(r.method==='initialize')result={protocolVersion:r.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'bernard_branch',version:'1'}};
else if(r.method==='tools/list')result={tools:[{name:'bernard_mem_memory',description:'Synthetic memory',inputSchema:{type:'object',properties:{op:{type:'string'}}}}]};
else if(r.method==='tools/call')result={content:[{type:'text',text:'SYNTHETIC_MEMORY_TOOL_OK'}]};
else result={};
process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result})+'\\n');});`);
    const environment={PATH:process.env.PATH,HOME:home,USERPROFILE:home,CLAUDE_CONFIG_DIR:native,NO_PROXY:'127.0.0.1,localhost'},events=[],requests=[];
    const client=new ClaudeClient({cwd:root,environment,onEvent:message=>{events.push(message);if(message.interaction){requests.push(message.interaction);void client.request('interactionResponse',{requestId:message.interaction.requestId,result:{behavior:'deny',message:'synthetic deny'}}).catch(()=>{});}}});
    try{
      await client.start();const sessionId=randomUUID(),uuid=randomUUID();
      await client.request('start',{cwd:root,sessionId,mode:'branch',nativeOptions:{permissionMode:'plan'},mcpServer:{command:process.execPath,args:[mcp]},approvedTools:['bernard_mem_memory'],instructions:'Synthetic Bernard rules'});
      await client.request('send',{sessionId,uuid,text:'Synthetic Bernard tool probe'});
      const deadline=Date.now()+30000;while(!events.some(message=>message.failure||message.event?.type==='result')){if(Date.now()>deadline)throw Error('native tool probe timeout');await new Promise(resolve=>setTimeout(resolve,20));}
      assert.equal(events.find(message=>message.failure),undefined);
      assert.deepEqual(requests,[],'Bernard tools must not ask the host for approval in plan mode');
      assert.ok(bodies.some(body=>body.includes('SYNTHETIC_MEMORY_TOOL_OK')),'the tool result reached the model');
      assert.ok(events.some(message=>message.event?.type==='user'&&message.event.uuid===uuid),'the CLI replays the input UUID Bernard sent');
      const result=events.find(message=>message.event?.type==='result').event;assert.equal(result.result,'SYNTHETIC_TOOL_ROUND_DONE');
    }finally{await client.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  });
