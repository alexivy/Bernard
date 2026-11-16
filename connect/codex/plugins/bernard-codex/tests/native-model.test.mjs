import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,symlinkSync} from 'node:fs';
import {join} from 'node:path';
import {nativeModelSettings} from '../lib/native-model.mjs';

function fixture(config){
  const root=mkdtempSync('/private/tmp/bernard-native-model-'),home=join(root,'.bernard/home'),profile=join(home,'.codex');
  mkdirSync(profile,{recursive:true});mkdirSync(join(root,'config'));
  writeFileSync(join(profile,'config.toml'),'# Synthetic native config\n');
  const calls=[],clients=[];
  const options={root,cwd:join(root,'branch/task'),environment:{HOME:'/foreign/home',OPENAI_API_KEY:'foreign-key',CUSTOM_KEY:'foreign-key',HTTPS_PROXY:'http://foreign.invalid',BERNARD_BRANCH_MODEL:'foreign-model'},
    command:'synthetic-codex',appServerFactory:settings=>{
      const client={settings,closed:false,async start(){},async close(){this.closed=true;},async request(method,params){calls.push({method,params});assert.equal(method,'config/read');return {config};}};
      clients.push(client);return client;
    }};
  return {root,home,profile,calls,clients,options};
}

test('native provider config owns model and auth without exposing a transport override',async()=>{
  const f=fixture({model:'native-model',model_provider:'native-provider',model_providers:{'native-provider':{
    name:'Native provider',base_url:'https://synthetic.invalid/v1',wire_api:'responses',env_key:'CUSTOM_KEY',requires_openai_auth:true,
    env_http_headers:{'x-native-account':'NATIVE_ACCOUNT'},request_max_retries:4,
  }}});
  writeFileSync(join(f.root,'config/.env'),'CUSTOM_KEY=instance-key\nNATIVE_ACCOUNT=instance-account\n');
  const resolved=await nativeModelSettings(f.options);
  assert.equal(resolved.model,'native-model');assert.equal(resolved.provider,'native-provider');
  assert.deepEqual(Object.keys(resolved).sort(),['environment','integrationScopes','model','provider','reasoningEffort']);
  assert.equal(resolved.environment.CUSTOM_KEY,'instance-key');assert.equal(resolved.environment.NATIVE_ACCOUNT,'instance-account');
  for(const key of ['OPENAI_API_KEY','HTTPS_PROXY','BERNARD_BRANCH_MODEL'])assert.equal(resolved.environment[key],undefined);
  assert.equal(resolved.environment.CODEX_HOME,f.profile);assert.equal(resolved.environment.HOME,f.home);
  assert.deepEqual(f.calls,[{method:'config/read',params:{cwd:f.options.cwd,includeLayers:false}}]);
  assert.deepEqual(f.clients[0].settings.args,['-c','cli_auth_credentials_store="file"']);assert.equal(f.clients[0].closed,true);
});

test('built-in OpenAI discovery does not inspect accounts or infer native auth endpoints',async()=>{
  for(const config of [
    {model:null,model_provider:null,model_providers:{}},
    {model_provider:'openai',model_providers:{},openai_base_url:'https://gateway.invalid/custom',chatgpt_base_url:'https://account.invalid/backend-api/'},
  ]){
    const f=fixture(config),resolved=await nativeModelSettings(f.options);
    assert.equal(resolved.provider,'openai');assert.equal(f.calls.length,1);
    assert.deepEqual(f.clients[0].settings.args,['-c','cli_auth_credentials_store="file"']);
    assert.equal(resolved.upstream,undefined);assert.equal(resolved.transportConfig,undefined);
  }
});

test('only effective integration names cross the native configuration boundary',async()=>{
  const f=fixture({mcp_servers:{'dot.server':{command:'synthetic-command',env:{TOKEN:'synthetic-private-token'}}},
    plugins:{'owner.plugin@local':{mcp_servers:{'nested.server':{http_headers:{Authorization:'synthetic-private-header'}}}}},
    profiles:{unselected:{mcp_servers:{'inactive-profile':{command:'never-start'}}}}});
  const settings=await nativeModelSettings(f.options);
  assert.deepEqual({...settings.integrationScopes},{'mcp_servers."dot.server"':[],
    'plugins."owner.plugin@local"':null,'plugins."owner.plugin@local".mcp_servers."nested.server"':[]});
  const serialized=JSON.stringify(settings.integrationScopes);
  for(const value of ['synthetic-command','synthetic-private-token','synthetic-private-header','inactive-profile'])assert.ok(!serialized.includes(value));
  assert.deepEqual(Object.keys((await nativeModelSettings(fixture({}).options)).integrationScopes),[]);
});

test('native custom provider credentials never fall back to inherited host values',async()=>{
  const f=fixture({model_provider:'native',model_providers:{native:{env_key:'CUSTOM_KEY',env_http_headers:{'x-account':'CUSTOM_HEADER'}}}});
  f.options.environment.CUSTOM_HEADER='foreign-header';
  const settings=await nativeModelSettings(f.options);
  assert.equal(settings.environment.CUSTOM_KEY,undefined);assert.equal(settings.environment.CUSTOM_HEADER,undefined);
  assert.equal(f.options.environment.CUSTOM_KEY,'foreign-key');assert.equal(f.options.environment.CUSTOM_HEADER,'foreign-header');
});
test('native MCP explicit credential references use the instance env without inheriting daily secrets',async()=>{
  const f=fixture({mcp_servers:{stdio:{env_vars:['MCP_STDIO_TOKEN']},remote:{bearer_token_env_var:'MCP_BEARER_TOKEN',env_http_headers:{'x-account':'MCP_HEADER'}}},
    plugins:{synthetic:{mcp_servers:{nested:{env_vars:['NESTED_MCP_TOKEN']}}}}});
  Object.assign(f.options.environment,{MCP_STDIO_TOKEN:'foreign',MCP_BEARER_TOKEN:'foreign',MCP_HEADER:'foreign',NESTED_MCP_TOKEN:'foreign'});
  writeFileSync(join(f.root,'config/.env'),'MCP_STDIO_TOKEN=instance-stdio\nMCP_BEARER_TOKEN=instance-bearer\nNESTED_MCP_TOKEN=instance-nested\n');
  const {environment}=await nativeModelSettings(f.options);
  assert.equal(environment.MCP_STDIO_TOKEN,'instance-stdio');assert.equal(environment.MCP_BEARER_TOKEN,'instance-bearer');
  assert.equal(environment.NESTED_MCP_TOKEN,'instance-nested');assert.equal(environment.MCP_HEADER,undefined);
});

test('native provider routing is not parsed or restricted by Bernard discovery',async()=>{
  for(const provider of [{wire_api:'chat',base_url:'https://synthetic.invalid'},{base_url:'https://key@synthetic.invalid'},{},undefined]){
    const f=fixture({model_provider:'native.special',model_providers:{'native.special':provider}});
    assert.equal((await nativeModelSettings(f.options)).provider,'native.special');
    assert.equal(f.clients[0].closed,true);assert.equal(f.calls.length,1);
  }
});

test('native configuration cannot link to a global config file',async()=>{
  const f=fixture({model_provider:'openai',model_providers:{}});
  const foreign=join(f.root,'foreign-auth.json');writeFileSync(foreign,'{}');symlinkSync(foreign,join(f.profile,'auth.json'));
  await assert.rejects(nativeModelSettings(f.options),/native_profile_file_must_be_private/);
  assert.equal(f.clients.length,0);
});

test('standard instance proxy variables remain native while Bernard Pi proxy and model settings are excluded',async()=>{
  const f=fixture({model_provider:'native',model:'native-model',model_providers:{native:{base_url:'https://synthetic.invalid/v1'}}});
  f.options.environment.BERNARD_LLM_PROXY='http://host.invalid:8080';
  const proxy={HTTPS_PROXY:'http://instance-https.invalid:8080',HTTP_PROXY:'http://instance-http.invalid:8080',ALL_PROXY:'http://instance-all.invalid:8080',NO_PROXY:'.direct.invalid,other.invalid:8443',https_proxy:'http://instance-lowercase.invalid:8080'};
  writeFileSync(join(f.root,'config/.env'),Object.entries({BERNARD_LLM_PROXY:'http://pi-only.invalid:8080',BERNARD_BRANCH_MODEL:'pi-model',BERNARD_API_KEY:'pi-secret'}).map(([key,value])=>key+'='+value).join('\n')+'\n');
  writeFileSync(join(f.root,'config/native-executors.json'),JSON.stringify({'codex-cli':{proxy}}),{mode:0o600});
  const resolved=await nativeModelSettings(f.options);
  for(const [key,value] of Object.entries(proxy)){
    assert.equal(resolved.environment[key],value);assert.equal(f.clients[0].settings.env[key],value);
  }
  for(const key of ['BERNARD_LLM_PROXY','BERNARD_BRANCH_MODEL','BERNARD_API_KEY','OPENAI_API_KEY']){
    assert.equal(resolved.environment[key],undefined,key);assert.equal(f.clients[0].settings.env[key],undefined,'initial '+key);
  }
  assert.equal(resolved.proxy,undefined);assert.equal(f.options.environment.BERNARD_LLM_PROXY,'http://host.invalid:8080');
});
