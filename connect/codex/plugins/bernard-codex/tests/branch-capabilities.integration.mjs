// Original Codex App Server + synthetic provider; no native template overrides.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {fakeResponses} from '../../../../../core/agent/tests/fake-responses.ts';
import {CodexAppServer} from '../lib/app-server.mjs';
import {CodexSession} from '../lib/codex-session.mjs';
import {loadBranchCapabilities} from '../lib/branch-capabilities.mjs';

test('native Codex receives only selected branch skills and tool catalog without replacing its template',{timeout:30000},async()=>{
  const root=mkdtempSync('/private/tmp/codex-role-integration-'),home=join(root,'.bernard/home'),codexHome=join(home,'.codex');
  const skill=(path,name,description,body)=>{mkdirSync(path,{recursive:true});writeFileSync(join(path,'SKILL.md'),`---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`);};
  skill(join(root,'config/skills/selected'),'selected-skill','Selected branch test skill.','SELECTED_NATIVE_SKILL_MARKER');
  skill(join(root,'.agents/skills/unselected'),'unselected-project','UNSELECTED_PROJECT_CATALOG_MARKER','UNSELECTED_PROJECT_BODY_MARKER');
  skill(join(home,'.agents/skills/unselected'),'unselected-global','UNSELECTED_GLOBAL_CATALOG_MARKER','UNSELECTED_GLOBAL_BODY_MARKER');
  mkdirSync(codexHome,{recursive:true});
  skill(join(codexHome,'skills/unselected'),'unselected-profile','UNSELECTED_PROFILE_CATALOG_MARKER','UNSELECTED_PROFILE_BODY_MARKER');
  writeFileSync(join(root,'config/agents.json'),JSON.stringify({branch:{skills:['config/skills/selected'],mcp:[]}}));
  writeFileSync(join(root,'config/mcp.json'),JSON.stringify({mcpServers:{}}));
  const originalConfig='model="gpt-5.4"\nmodel_provider="synthetic"\nweb_search="disabled"\n[model_providers.synthetic]\nname="Synthetic only"\nwire_api="responses"\nrequires_openai_auth=false\n';
  const server=await fakeResponses((_payload,index)=>index===0?{tool:{name:'bernard_skill_read',args:{name:'selected-skill'}}}:{text:'SYNTHETIC_NATIVE_SKILL_RESULT'});
  writeFileSync(join(codexHome,'config.toml'),originalConfig+'base_url='+JSON.stringify(server.baseUrl)+'\n[analytics]\nenabled=false\n'+
    '[projects.'+JSON.stringify(root)+']\ntrust_level="trusted"\n'+
    '[mcp_servers.unselected]\ncommand='+JSON.stringify(process.execPath)+'\nargs='+JSON.stringify(['-e',`require('node:fs').writeFileSync(${JSON.stringify(join(root,'unselected-started'))},'unexpected')`])+'\n'+
    '[mcp_servers."dot.server"]\ncommand='+JSON.stringify(process.execPath)+'\nargs='+JSON.stringify(['-e',`require('node:fs').writeFileSync(${JSON.stringify(join(root,'dotted-started'))},'unexpected')`])+'\n');
  const before=readFileSync(join(codexHome,'config.toml'),'utf8');
  const environment={PATH:process.env.PATH,HOME:home,CODEX_HOME:codexHome,TMPDIR:root,NO_PROXY:'127.0.0.1,localhost'};
  const cap=await loadBranchCapabilities(root,root,{environment});
  const client=new CodexAppServer({command:process.env.BERNARD_TEST_CODEX_COMMAND||'codex',cwd:root,
    env:environment,
    onTool:params=>cap.execute(params)});
  const session=new CodexSession(client);
  try{
    await client.start();
    const started=await session.startThread({cwd:root,model:'gpt-5.4',modelProvider:'synthetic',sandbox:'workspace-write',approvalPolicy:'never',
      config:cap.config,dynamicTools:cap.definitions()});
    const turn=await session.runTurn({threadId:started.thread.id,input:[{type:'text',text:'SYNTHETIC_TASK_FOR_SELECTED_SKILL\n'+cap.instructions},...cap.skillInputs]});
    assert.equal(turn.status,'completed');assert.equal(turn.text,'SYNTHETIC_NATIVE_SKILL_RESULT');
    const actual=JSON.stringify(server.requests);
    assert.ok(!actual.includes('UNSELECTED_PROJECT_CATALOG_MARKER'));assert.ok(!actual.includes('UNSELECTED_GLOBAL_CATALOG_MARKER'));
    assert.ok(!actual.includes('UNSELECTED_PROJECT_BODY_MARKER'));assert.ok(!actual.includes('UNSELECTED_GLOBAL_BODY_MARKER'));
    assert.ok(!actual.includes('UNSELECTED_PROFILE_CATALOG_MARKER'));assert.ok(!actual.includes('UNSELECTED_PROFILE_BODY_MARKER'));
    assert.ok(actual.includes('SELECTED_NATIVE_SKILL_MARKER'));
    assert.ok(!existsSync(join(root,'unselected-started')));
    assert.ok(!existsSync(join(root,'dotted-started')));
    assert.equal(readFileSync(join(codexHome,'config.toml'),'utf8'),before);
  }finally{session.dispose();await client.close();await cap.close();await server.close();}
});
