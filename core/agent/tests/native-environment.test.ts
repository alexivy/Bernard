import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,symlinkSync,linkSync,chmodSync,unlinkSync,rmdirSync} from 'node:fs';
import {join} from 'node:path';
import {nativeEnvironment,assertNativeProfile,nativeExecutorValues,parseNativeEnv} from '../runtime/native-environment.mjs';

function fixture(){
 const root=mkdtempSync('/private/tmp/bernard-native-env-');
 for(const relative of ['config','.bernard/home/.codex','.bernard/home/.claude'])mkdirSync(join(root,relative),{recursive:true});
 return root;
}
test('native children ignore daily profiles and inherited model credentials without mutating the parent',()=>{
 const root=fixture(),other=fixture(),source={PATH:'/usr/bin',HOME:'/daily',CODEX_HOME:'/daily/.codex',CLAUDE_CONFIG_DIR:'/daily/.claude',
  OPENAI_API_KEY:'global',ANTHROPIC_API_KEY:'global',CLAUDE_CODE_OAUTH_TOKEN:'global',AWS_PROFILE:'global',
  HTTP_PROXY:'http://global.invalid',https_proxy:'http://global.invalid',NODE_USE_ENV_PROXY:'1',BERNARD_LLM_PROXY:'http://global.invalid',
  BERNARD_BRANCH_MODEL_API_KEY:'shared',BERNARD_BRANCH_MODEL:'shared',BERNARD_UPSTREAM_TOKEN:'upstream-secret',
  BERNARD_ROUTER_MODEL:'router-model',BERNARD_ROUTER_BASE_URL:'https://router.invalid',BERNARD_CONTEXT_WINDOW:'999',
  BERNARD_MAX_OUTPUT_TOKENS:'888',CUSTOM_NATIVE_KEY:'global',ROLE_MCP_TOKEN:'role'};
 writeFileSync(join(root,'config/.env'),'CUSTOM_NATIVE_KEY=instance-only\n');
 const env=nativeEnvironment(root,'codex',source,{envKeys:['CUSTOM_NATIVE_KEY']});
 assert.equal(env.HOME,join(root,'.bernard/home'));assert.equal(env.CODEX_HOME,join(root,'.bernard/home/.codex'));
 assert.equal(env.CLAUDE_CONFIG_DIR,join(root,'.bernard/home/.claude'));assert.equal(env.CUSTOM_NATIVE_KEY,'instance-only');
 for(const key of ['OPENAI_API_KEY','ANTHROPIC_API_KEY','CLAUDE_CODE_OAUTH_TOKEN','AWS_PROFILE','HTTP_PROXY','https_proxy','NODE_USE_ENV_PROXY','BERNARD_LLM_PROXY','BERNARD_BRANCH_MODEL_API_KEY','BERNARD_BRANCH_MODEL','BERNARD_UPSTREAM_TOKEN','BERNARD_ROUTER_MODEL','BERNARD_ROUTER_BASE_URL','BERNARD_CONTEXT_WINDOW','BERNARD_MAX_OUTPUT_TOKENS'])assert.equal(env[key],undefined,key);
 assert.equal(env.ROLE_MCP_TOKEN,'role');assert.equal(source.HOME,'/daily');assert.equal(source.CUSTOM_NATIVE_KEY,'global');
 const second=nativeEnvironment(other,'codex',source,{envKeys:['CUSTOM_NATIVE_KEY']});
 assert.notEqual(second.CODEX_HOME,env.CODEX_HOME);assert.equal(second.CUSTOM_NATIVE_KEY,undefined);
 assert.equal(readFileSync(join(root,'config/.env'),'utf8'),'CUSTOM_NATIVE_KEY=instance-only\n');
});
test('private references use only the selected executor, detect source conflict and ignore shared proxies',()=>{
 const root=fixture(),file=join(root,'.bernard/home/.codex/executor.env'),claude=join(root,'.bernard/home/.claude/executor.env');
 writeFileSync(file,'NATIVE_KEY="synthetic $key # literal"\nUNREFERENCED_KEY=private\n',{mode:0o600});
 writeFileSync(claude,'BERNARD_CLAUDE_EXECUTABLE='+JSON.stringify(process.execPath)+'\n',{mode:0o600});
 writeFileSync(join(root,'config/.env'),'HTTPS_PROXY=http://shared.invalid\nSHARED_MCP_KEY=shared\nBERNARD_CLAUDE_EXECUTABLE=/synthetic/obsolete\n');
 const source={NATIVE_KEY:'foreign',UNREFERENCED_KEY:'foreign',BERNARD_CLAUDE_EXECUTABLE:'/foreign',SHARED_MCP_KEY:'foreign'};
 const env=nativeEnvironment(root,'codex',source,{envKeys:['NATIVE_KEY','SHARED_MCP_KEY']});
 assert.equal(env.NATIVE_KEY,'synthetic $key # literal');assert.equal(env.SHARED_MCP_KEY,'shared');
 assert.equal(env.HTTPS_PROXY,undefined);assert.equal(env.UNREFERENCED_KEY,undefined);assert.equal(env.BERNARD_CLAUDE_EXECUTABLE,undefined);
 const other=nativeEnvironment(root,'claude',source);assert.equal(other.NATIVE_KEY,undefined);assert.equal(other.UNREFERENCED_KEY,undefined);
 assert.equal(other.BERNARD_CLAUDE_EXECUTABLE,process.execPath);
 writeFileSync(join(root,'config/.env'),'NATIVE_KEY="synthetic $key # literal"\n');
 assert.equal(nativeEnvironment(root,'codex',source,{envKeys:['NATIVE_KEY']}).NATIVE_KEY,'synthetic $key # literal');
 writeFileSync(join(root,'config/.env'),'NATIVE_KEY=different\n');
 assert.throws(()=>nativeEnvironment(root,'codex',source,{envKeys:['NATIVE_KEY']}),/source_conflict:NATIVE_KEY/);
 assert.equal(source.NATIVE_KEY,'foreign');
});
test('private executor files reject unsafe storage, duplicates, process controls and multiline values without exposing values',()=>{
 const root=fixture(),file=join(root,'.bernard/home/.codex/executor.env');
 for(const content of ['HOME=sentinel-private','NODE_OPTIONS=sentinel-private','NODE_USE_ENV_PROXY=1','HTTPS_PROXY=sentinel-private','BERNARD_API_KEY=sentinel-private','NATIVE_KEY=one\nNATIVE_KEY=sentinel-private','NATIVE_KEY="sentinel-private\\nnewline"','NATIVE_KEY="sentinel-private']){
  writeFileSync(file,content,{mode:0o600});
  assert.throws(()=>nativeExecutorValues(root,'codex'),error=>error instanceof Error&&/invalid/.test(error.message)&&!error.message.includes('sentinel-private'));
 }
 writeFileSync(file,'NATIVE_KEY=synthetic\n');chmodSync(file,0o644);
 assert.throws(()=>nativeExecutorValues(root,'codex'),/private/);chmodSync(file,0o600);
 const original=join(root,'config/original');writeFileSync(original,'NATIVE_KEY=synthetic\n',{mode:0o600});
 unlinkSync(file);linkSync(original,file);assert.throws(()=>nativeExecutorValues(root,'codex'),/private/);
 unlinkSync(file);symlinkSync(original,file);assert.throws(()=>nativeExecutorValues(root,'codex'),/private/);
});
test('shared and private env use the launcher JSON/literal grammar, retaining conflict checks',()=>{
 const root=fixture(),file=join(root,'.bernard/home/.codex/executor.env');
 for(const value of ['synthetic\\path','synthetic\\"quote','# $ literal','', '\u2028','\u2029','\u0085']){
  const content='\uFEFFexport NATIVE_KEY='+JSON.stringify(value)+'\r\n';
  writeFileSync(file,content,{mode:0o600});writeFileSync(join(root,'config/.env'),content);
  assert.equal(parseNativeEnv(content).NATIVE_KEY,value);
  assert.equal(nativeEnvironment(root,'codex',{}, {envKeys:['NATIVE_KEY']}).NATIVE_KEY,value);
  writeFileSync(join(root,'config/.env'),'');
  assert.equal(nativeEnvironment(root,'codex',{}, {envKeys:['NATIVE_KEY']}).NATIVE_KEY,value);
 }
 assert.deepEqual({...parseNativeEnv("SINGLE='literal \\ # $'\rPLAIN=abc#literal\nCOMMENT=abc # comment\nEMPTY=\n")},
  {SINGLE:'literal \\ # $',PLAIN:'abc#literal',COMMENT:'abc',EMPTY:''});
 writeFileSync(join(root,'config/.env'),'NATIVE_KEY=actually-different\n');
 assert.throws(()=>nativeEnvironment(root,'codex',{}, {envKeys:['NATIVE_KEY']}),/source_conflict/);
});
test('only selected settings and values are parsed; the other executor still has storage safety checks',()=>{
 const root=fixture(),claude=join(root,'.bernard/home/.claude'),codex=join(root,'.bernard/home/.codex');
 writeFileSync(join(claude,'settings.json'),'{"unfinished":');
 writeFileSync(join(claude,'executor.env'),'BERNARD_CLAUDE_EXECUTABLE="unfinished\n',{mode:0o600});
 assert.equal(nativeEnvironment(root,'codex',{}).CODEX_HOME,codex);
 assert.throws(()=>nativeEnvironment(root,'claude',{}),/native_config_invalid/);
 writeFileSync(join(claude,'settings.json'),'{}');writeFileSync(join(claude,'executor.env'),'');
 writeFileSync(join(codex,'config.toml'),'syntactically unfinished [');
 writeFileSync(join(codex,'executor.env'),'OTHER_PRIVATE="unfinished\n',{mode:0o600});
 assert.equal(nativeEnvironment(root,'claude',{OTHER_PRIVATE:'host-sentinel'}).OTHER_PRIVATE,undefined);
 assert.throws(()=>nativeEnvironment(root,'codex',{}),/env_invalid/);
 chmodSync(join(codex,'executor.env'),0o644);
 assert.throws(()=>nativeEnvironment(root,'claude',{}),/private/);
 chmodSync(join(codex,'executor.env'),0o600);
 writeFileSync(join(codex,'executor.env'),'');
 const original=join(root,'config/foreign');writeFileSync(original,'{}');
 unlinkSync(join(claude,'settings.json'));symlinkSync(original,join(claude,'settings.json'));
 assert.throws(()=>nativeEnvironment(root,'codex',{}),/private/);
 unlinkSync(join(claude,'settings.json'));writeFileSync(join(claude,'settings.json'),'{}');
 unlinkSync(join(codex,'config.toml'));symlinkSync(original,join(codex,'config.toml'));
 assert.throws(()=>nativeEnvironment(root,'claude',{}),/private/);
});
test('a single installed profile works, and an absent selected profile or dangling other link still fails',()=>{
 for(const kind of ['codex','claude'] as const){
  const root=fixture(),other=join(root,'.bernard/home',kind==='codex'?'.claude':'.codex');
  rmdirSync(other);
  assert.ok(nativeEnvironment(root,kind,{}).HOME);
  assert.throws(()=>nativeEnvironment(root,kind==='codex'?'claude':'codex',{}),/ENOENT/);
  symlinkSync(join(root,'missing'),other);
  assert.throws(()=>nativeEnvironment(root,kind,{}),/private|instance_directory/);
 }
});
test('native executors isolate Codex proxy configuration from shared and Pi proxies',()=>{
 const root=fixture(),source={BERNARD_LLM_PROXY:'http://host.invalid',HTTPS_PROXY:'http://host.invalid'};
 writeFileSync(join(root,'config/.env'),'BERNARD_LLM_PROXY="  "\nHTTPS_PROXY=http://shared.invalid:8080\nBERNARD_API_KEY=pi-secret\n');
 writeFileSync(join(root,'config/native-executors.json'),JSON.stringify({'codex-cli':{proxy:{HTTPS_PROXY:'http://codex.invalid:8080',http_proxy:''}}}),{mode:0o600});
 for(const kind of ['codex','claude'] as const){
  const env=nativeEnvironment(root,kind,source);
  assert.equal(env.BERNARD_LLM_PROXY,undefined);assert.equal(env.HTTPS_PROXY,kind==='codex'?'http://codex.invalid:8080':undefined);
  assert.equal(env.http_proxy,kind==='codex'?'':undefined);assert.equal(env.BERNARD_API_KEY,undefined);
 }
 assert.equal(source.BERNARD_LLM_PROXY,'http://host.invalid');
});
test('native config links cannot alias another profile',()=>{
 const root=fixture(),other=fixture();writeFileSync(join(other,'config/codex.toml'),'model="private"\n');
 symlinkSync(join(other,'config/codex.toml'),join(root,'.bernard/home/.codex/config.toml'));
 assert.throws(()=>assertNativeProfile(root,'codex'),/private/);
 const another=fixture();linkSync(join(other,'config/codex.toml'),join(another,'.bernard/home/.codex/config.toml'));
 assert.throws(()=>assertNativeProfile(another,'codex'),/private/);
});
test('only explicit instance proxy values are forwarded and Claude cannot redirect its profile',()=>{
 const root=fixture();writeFileSync(join(root,'config/.env'),'HTTPS_PROXY=http://instance.invalid:8080\n');
 const env=nativeEnvironment(root,'claude',{HTTP_PROXY:'http://daily.invalid',HTTPS_PROXY:'http://daily.invalid'});
 assert.equal(env.HTTP_PROXY,undefined);assert.equal(env.HTTPS_PROXY,undefined);
 writeFileSync(join(root,'.bernard/home/.claude/settings.json'),JSON.stringify({env:{CLAUDE_CONFIG_DIR:'/daily/.claude'}}));
 assert.throws(()=>nativeEnvironment(root,'claude',{}),/cannot_redirect/);
 const other=fixture();symlinkSync('/private/tmp',join(other,'.bernard/home/.cache'));
 assert.throws(()=>nativeEnvironment(other,'codex',{}),/private/);
});
