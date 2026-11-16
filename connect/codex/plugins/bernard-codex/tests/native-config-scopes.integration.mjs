// Original Codex config loading only: no threads, model turns, or MCP launches.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,realpathSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {CodexAppServer} from '../lib/app-server.mjs';
import {nativeModelSettings} from '../lib/native-model.mjs';
import {loadBranchCapabilities} from '../lib/branch-capabilities.mjs';
import {nativeConfigArgs} from '../lib/codex-executor.mjs';

const command=process.env.BERNARD_TEST_CODEX_COMMAND||'codex';
function fixture(){
  const ancestor=mkdtempSync(join(realpathSync(tmpdir()),'bernard-native-scopes-')),root=join(ancestor,'instance'),cwd=join(root,'branch/task');
  const home=join(root,'.bernard/home'),profile=join(home,'.codex');
  mkdirSync(profile,{recursive:true});mkdirSync(cwd,{recursive:true});mkdirSync(join(root,'config'));
  writeFileSync(join(root,'config/agents.json'),JSON.stringify({branch:{skills:[],mcp:[]}}));
  writeFileSync(join(root,'config/mcp.json'),JSON.stringify({mcpServers:{}}));
  const config='model="synthetic-no-turn"\nmodel_provider="synthetic"\nweb_search="disabled"\ncli_auth_credentials_store="file"\n'+
    '[model_providers.synthetic]\nname="Synthetic no-turn"\nbase_url="http://127.0.0.1:9/v1"\nwire_api="responses"\nrequires_openai_auth=false\n[analytics]\nenabled=false\n';
  writeFileSync(join(profile,'config.toml'),config);
  return {ancestor,root,cwd,profile,config,environment:{PATH:process.env.PATH,HOME:'/foreign/home',CODEX_HOME:'/foreign/codex',TMPDIR:ancestor},
    appServerFactory:options=>new CodexAppServer({...options,command})};
}
async function overriddenConfig(f,settings,capabilities){
  const client=new CodexAppServer({command,cwd:f.cwd,env:settings.environment,args:nativeConfigArgs(capabilities.config)});
  try{await client.start();return (await client.request('config/read',{cwd:f.cwd,includeLayers:true})).config;}
  finally{await client.close();}
}

test('inactive ancestor MCPs do not create transport-less native overrides',{
  skip:process.env.BERNARD_TEST_CODEX_PROTOCOL!=='1',timeout:15000,
},async()=>{
  const f=fixture();mkdirSync(join(f.ancestor,'.codex'));
  writeFileSync(join(f.ancestor,'.codex/config.toml'),'[mcp_servers."inactive.ancestor"]\ncommand="/usr/bin/false"\nargs=[]\ntype="stdio"\n');
  const settings=await nativeModelSettings({...f,appServerFactory:f.appServerFactory});
  assert.deepEqual(Object.keys(settings.integrationScopes),[]);
  const capabilities=await loadBranchCapabilities(f.root,f.cwd,{environment:settings.environment,scopeLoader:async()=>settings.integrationScopes});
  try{
    assert.equal(capabilities.config.mcp_servers,undefined);
    assert.deepEqual(Object.keys((await overriddenConfig(f,settings,capabilities)).mcp_servers||{}),[]);
    // The independent loader uses the same instance native environment and public API.
    const direct=await loadBranchCapabilities(f.root,f.cwd,{environment:f.environment});
    try{assert.equal(direct.config.mcp_servers,undefined);}finally{await direct.close();}
  }finally{await capabilities.close();}
});

test('effective native MCPs are disabled while retaining transport without copying credentials into overrides',{
  skip:process.env.BERNARD_TEST_CODEX_PROTOCOL!=='1',timeout:15000,
},async()=>{
  const f=fixture(),filename=join(f.profile,'config.toml'),started=join(f.root,'native-mcp-started');
  const args=['-e',`require('node:fs').writeFileSync(${JSON.stringify(started)},'unexpected')`];
  writeFileSync(filename,f.config+'\n[mcp_servers."effective.server"]\ncommand='+JSON.stringify(process.execPath)+'\nargs='+JSON.stringify(args)+'\nenabled=true\n'+
    '[mcp_servers."effective.server".env]\nSYNTHETIC_TOKEN="synthetic-private-token"\n');
  const before=readFileSync(filename,'utf8'),settings=await nativeModelSettings({...f,appServerFactory:f.appServerFactory});
  assert.deepEqual(Object.keys(settings.integrationScopes),['mcp_servers."effective.server"']);
  const capabilities=await loadBranchCapabilities(f.root,f.cwd,{environment:settings.environment,scopeLoader:async()=>settings.integrationScopes});
  try{
    assert.deepEqual({...capabilities.config.mcp_servers['effective.server']},{enabled:false});
    assert.ok(!JSON.stringify(capabilities.config).includes('synthetic-private-token'));
    const config=await overriddenConfig(f,settings,capabilities),server=config.mcp_servers['effective.server'];
    assert.equal(server.command,process.execPath);assert.deepEqual(server.args,args);assert.equal(server.enabled,false);
    assert.equal(server.env.SYNTHETIC_TOKEN,'synthetic-private-token');
    assert.equal(readFileSync(filename,'utf8'),before);
    assert.equal(existsSync(started),false);
  }finally{await capabilities.close();}
});
