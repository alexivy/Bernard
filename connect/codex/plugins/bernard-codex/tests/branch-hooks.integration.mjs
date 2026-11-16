// Original Codex App Server; isolated instance state and local synthetic Responses only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {fakeResponses} from '../../../../../core/agent/tests/fake-responses.ts';
import {CodexAppServer} from '../lib/app-server.mjs';
import {CodexSession} from '../lib/codex-session.mjs';
import {branchHookArgs,ensureBranchHookTrust,hookSessionState} from '../lib/branch-hooks.mjs';

test('public exact hash enrollment hot-loads only Bernard instance hooks and actually guards native tools',
  {skip:process.env.BERNARD_TEST_CODEX_PROTOCOL!=='1',timeout:30000},async()=>{
  const root=mkdtempSync('/private/tmp/bernard-native-hook-trust-'),home=join(root,'.bernard/home'),codexHome=join(home,'.codex'),state=join(root,'hook-state');
  mkdirSync(codexHome,{recursive:true});mkdirSync(state);
  const configFile=join(codexHome,'config.toml');writeFileSync(configFile,'# SYNTHETIC_KEEP_EXISTING_CONFIG\nhide_agent_reasoning=true\n[analytics]\nenabled=false\n');
  const hookDescriptor=join(root,'hook.json');writeFileSync(hookDescriptor,JSON.stringify({state,instructions:'SYNTHETIC_BRANCH_HOOK_CONTEXT',review:'SYNTHETIC_REVIEW_HOOK_CONTEXT'}));
  const userScript=join(root,'untrusted-user-hook.mjs'),userOutput=join(root,'unexpected-user-hook-output');
  writeFileSync(userScript,`import {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(userOutput)},'unexpected');console.log('{}');`);
  const quote=value=>"'"+String(value).replaceAll("'","'\\''")+"'";
  writeFileSync(join(codexHome,'hooks.json'),JSON.stringify({hooks:{SessionStart:[{hooks:[{type:'command',command:quote(process.execPath)+' '+quote(userScript),timeout:10}]}]}}));
  const env={PATH:process.env.PATH,HOME:home,CODEX_HOME:codexHome,TMPDIR:root,NO_PROXY:'127.0.0.1,localhost',BERNARD_CODEX_BRANCH_HOOK:hookDescriptor};
  const server=await fakeResponses(payload=>{
    if(payload.input.some(item=>item.type==='function_call'&&item.name==='exec_command'))return {text:'SYNTHETIC_NATIVE_TOOL_COMPLETED'};
    assert.ok(payload.tools.some(tool=>tool.name==='exec_command'));return {tool:{name:'exec_command',args:{cmd:'printf SYNTHETIC_NATIVE_TOOL_OUTPUT'}}};
  });
  const args=['-c','model="gpt-5.4"','-c','model_provider="synthetic"','-c','model_providers.synthetic.name="synthetic"',
    '-c','model_providers.synthetic.base_url='+JSON.stringify(server.baseUrl),'-c','model_providers.synthetic.wire_api="responses"',
    '-c','model_providers.synthetic.requires_openai_auth=false','-c','model_providers.synthetic.request_max_retries=0','-c','model_providers.synthetic.stream_max_retries=0',...branchHookArgs()];
  const events=[];let diagnostic='';
  const client=new CodexAppServer({command:process.env.BERNARD_TEST_CODEX_COMMAND||'codex',cwd:root,env,args,onEvent:event=>events.push(event),onStderr:chunk=>diagnostic+=chunk});
  const native=new CodexSession(client);
  try{
    await client.start();
    assert.deepEqual(await ensureBranchHookTrust(client,{cwd:root,environment:env}),{trusted:4,updated:true});
    const enrolled=readFileSync(configFile,'utf8');assert.ok(enrolled.includes('SYNTHETIC_KEEP_EXISTING_CONFIG'));assert.match(enrolled,/hide_agent_reasoning\s*=\s*true/);assert.match(enrolled,/enabled\s*=\s*false/);
    assert.deepEqual(await ensureBranchHookTrust(client,{cwd:root,environment:env}),{trusted:4,updated:false});assert.equal(readFileSync(configFile,'utf8'),enrolled);
    const listed=(await client.request('hooks/list',{cwds:[root]})).data[0].hooks;
    assert.equal(listed.filter(hook=>hook.source==='sessionFlags'&&hook.trustStatus==='trusted').length,4);
    assert.equal(listed.find(hook=>hook.source==='user').trustStatus,'untrusted');
    const started=await native.startThread({cwd:root,model:'gpt-5.4',modelProvider:'synthetic',approvalPolicy:'never',sandbox:'workspace-write'});
    const turn=await native.runTurn({threadId:started.thread.id,input:[{type:'text',text:'Execute the synthetic native tool probe.'}]});
    assert.equal(turn.text,'SYNTHETIC_NATIVE_TOOL_COMPLETED');
    const serialized=JSON.stringify(events);assert.ok(serialized.includes('"eventName":"sessionStart"'));assert.ok(serialized.includes('"eventName":"preToolUse"'));assert.ok(serialized.includes('"eventName":"postToolUse"'));
    const persisted=JSON.parse(readFileSync(hookSessionState(state,started.thread.id),'utf8'));assert.equal(persisted.count,1);assert.ok(persisted.signature);assert.equal(persisted.mode,'branch');
    assert.ok(!existsSync(userOutput));assert.ok(!serialized.includes('bypass_hook_trust'));
    assert.ok(server.requests.some(payload=>JSON.stringify(payload.input).includes('SYNTHETIC_BRANCH_HOOK_CONTEXT')));
    console.log(JSON.stringify({passed:true,root,checks:['public config/batchWrite updates only four exact trusted hashes','same App Server hot-loads hook trust','existing config and untrusted user hook preserved','actual SessionStart and PreToolUse persist native state']}));
  }catch(error){console.error('Native hook integration root:',root,'diagnostic:',diagnostic);throw error;}
  finally{native.dispose();await client.close();await server.close();}
});
