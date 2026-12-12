import {existsSync,lstatSync,mkdirSync,readFileSync,readdirSync,readlinkSync,realpathSync,symlinkSync,unlinkSync} from 'node:fs';
import {userInfo} from 'node:os';
import {dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {readNativeExecutorOptions,readNativeExecutorProxy} from './native-execution-options.mjs';

const directoryName={codex:'.codex',claude:'.claude',agy:'.gemini'};
const executableKey={claude:'BERNARD_CLAUDE_EXECUTABLE',agy:'BERNARD_AGY_EXECUTABLE'};
export function validNativeEnvKey(name,kind){
  if(kind==='claude')return name===executableKey.claude;
  if(kind==='agy'&&name===executableKey.agy)return true;
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)&&
    !/^(?:HOME|USERPROFILE|PATH|TMPDIR|TMP|TEMP|NODE_OPTIONS|NODE_USE_ENV_PROXY|LD_PRELOAD|DYLD_INSERT_LIBRARIES|CODEX_HOME|CLAUDE_CONFIG_DIR|CLAUDE_SECURESTORAGE_CONFIG_DIR)$/i.test(name)&&
    !/^(?:XDG_|BERNARD_|PI_|TADA_)/i.test(name)&&!/^(?:HTTP|HTTPS|ALL|NO)_PROXY$/i.test(name);
}
// Match Python str.strip/\s; only CR/LF delimit physical records in both readers.
const envSpace='[\\x09-\\x0d\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]';
const trimEnv=value=>value.replace(new RegExp('^'+envSpace+'+|'+envSpace+'+$','g'),'');
const envEntry=new RegExp('^(?:export'+envSpace+'+)?([A-Za-z_][A-Za-z0-9_]*)'+envSpace+'*='+envSpace+'*([\\s\\S]*)$');
export function parseNativeEnv(content){
  const values=Object.create(null);
  for(const raw of content.replace(/^\uFEFF/,'').split(/\r\n|\r|\n/)){
    const line=trimEnv(raw);if(!line||line.startsWith('#'))continue;
    const match=envEntry.exec(line);
    if(!match||Object.hasOwn(values,match[1]))throw Error('native_executor_env_invalid');
    let value=match[2];
    if(value.startsWith('"')){try{value=JSON.parse(value);}catch{throw Error('native_executor_env_invalid');}}
    else if(value.startsWith("'")){if(value.length<2||!value.endsWith("'"))throw Error('native_executor_env_invalid');value=value.slice(1,-1);}
    else value=trimEnv(value.split(new RegExp(envSpace+'+#'),1)[0]);
    if(typeof value!=='string'||/[\0\r\n]/.test(value))throw Error('native_executor_env_invalid');
    values[match[1]]=value;
  }
  return values;
}
function executorFile(home){
  if(!home)return;
  const filename=join(home,'executor.env');
  let stat;try{stat=lstatSync(filename);}catch(error){if(error.code==='ENOENT')return;throw error;}
  if(stat.isSymbolicLink()||!stat.isFile()||stat.nlink!==1||(stat.mode&0o077))throw Error('native_executor_env_must_be_private');
  return readFileSync(filename,'utf8');
}
/** Supplemental environment references/bootstrap only; native files own models and tools. */
export function nativeExecutorValues(root,kind){
  const values=parseNativeEnv(executorFile(assertNativeProfile(root,kind))??'');
  if(Object.keys(values).some(name=>!validNativeEnvKey(name,kind)))throw Error('native_executor_env_invalid');
  return values;
}
function otherExecutorKeys(root,kind){
  const content=executorFile(nativeProfileStorage(root,kind,false))??'';
  // Values and unrelated settings syntax cannot affect the selected executor.
  return new Set(content.replace(/^\uFEFF/,'').split(/\r\n|\r|\n/).map(line=>envEntry.exec(trimEnv(line))?.[1]).filter(Boolean));
}
function fixedPaths(base){
  const home=join(base,'.bernard/home'),temporary=join(base,'.bernard/tmp');
  return {HOME:home,USERPROFILE:home,CODEX_HOME:join(home,'.codex'),CLAUDE_CONFIG_DIR:join(home,'.claude'),
    XDG_CONFIG_HOME:join(home,'.config'),XDG_CACHE_HOME:join(home,'.cache'),XDG_DATA_HOME:join(home,'.local/share'),XDG_STATE_HOME:join(home,'.local/state'),
    TMPDIR:temporary,TMP:temporary,TEMP:temporary};
}
/** Native homes are instance-owned state, never links to a user's daily client. */
function nativeProfileStorage(root,kind,required=true){
  if(!Object.hasOwn(directoryName,kind))throw Error('native_executor_invalid');
  const base=realpathSync(resolve(root));
  const parts=['.bernard','.bernard/home','.bernard/home/'+directoryName[kind]];
  for(const part of parts){
    const file=join(base,part);let stat;
    try{stat=lstatSync(file);}catch(error){if(!required&&part===parts[2]&&error.code==='ENOENT')return;throw error;}
    if(stat.isSymbolicLink()||!stat.isDirectory()||realpathSync(file)!==file)throw Error('native_profile_must_be_instance_directory');
  }
  const home=join(base,parts[2]);
  for(const file of [...new Set(Object.values(fixedPaths(base))),join(base,'.bernard/home/.local'),
    ...(kind==='agy'?[join(home,'antigravity-cli'),join(home,'config')]:[])]){
    let stat;try{stat=lstatSync(file);}catch(error){if(error.code==='ENOENT')continue;throw error;}
    if(stat.isSymbolicLink()||!stat.isDirectory())throw Error('native_state_directory_must_be_private');
  }
  const profileFiles=kind==='codex'?['config.toml','auth.json',...readdirSync(home).filter(name=>name.endsWith('.config.toml'))]:
    kind==='claude'?['settings.json','.claude.json','.credentials.json']:
    [join('antigravity-cli','settings.json'),join('config','hooks.json'),join('config','mcp_config.json')];
  for(const name of profileFiles){
    const file=join(home,name);
    let stat;try{stat=lstatSync(file);}catch(error){if(error.code==='ENOENT')continue;throw error;}
    if(stat.isSymbolicLink()||!stat.isFile()||stat.nlink!==1)throw Error('native_profile_file_must_be_private');
  }
  return home;
}
export function assertNativeProfile(root,kind){
  const home=nativeProfileStorage(root,kind),base=realpathSync(resolve(root));
  if(kind==='claude'&&existsSync(join(home,'settings.json'))){
    let settings;try{settings=JSON.parse(readFileSync(join(home,'settings.json'),'utf8'));}catch{throw Error('native_config_invalid');}
    const expected={...fixedPaths(base),CLAUDE_SECURESTORAGE_CONFIG_DIR:home};
    for(const [key,value] of Object.entries(settings.env||{}))if(Object.hasOwn(expected,key)&&value!==expected[key])throw Error('native_config_cannot_redirect_instance_paths:'+key);
  }
  return home;
}

const foreignVariable=name=>/^(?:OPENAI_|ANTHROPIC_|CLAUDE_|CODEX_|AGY_|ANTIGRAVITY_|TADA_|AWS_|AZURE_|BEDROCK_|VERTEX_|GOOGLE_|GEMINI_|GCLOUD_|CLOUD_ML_|CLOUDSDK_|PI_CODING_AGENT_DIR$|NODE_OPTIONS$|NODE_USE_ENV_PROXY$|LD_PRELOAD$|DYLD_INSERT_LIBRARIES$)/i.test(name)||
  /^(?:(?:HTTP|HTTPS|ALL|NO)_PROXY|BERNARD_LLM_PROXY|BERNARD_UPSTREAM_TOKEN|BERNARD_(?:MAIN|ROUTER|BRANCH|A2A)_(?:MODEL|BASE_URL|API|THINKING|CONTEXT_WINDOW|MAX_OUTPUT_TOKENS)(?:_.*)?|BERNARD_(?:API_KEY|BASE_URL|MODEL|API|THINKING|CONTEXT_WINDOW|MAX_OUTPUT_TOKENS))$/i.test(name);

function mergeLoopbackNoProxy(proxy){
  const hasProxy=Object.keys(proxy).some(key=>/^(?:HTTP|HTTPS|ALL)_PROXY$/i.test(key)&&proxy[key]?.trim());
  if(!hasProxy)return proxy;
  const loopback=['127.0.0.1','localhost','::1'];
  const existing=String(proxy.NO_PROXY||proxy.no_proxy||'').split(',').map(item=>item.trim()).filter(Boolean);
  const merged=[...new Set([...existing,...loopback])].join(',');
  return {...proxy,NO_PROXY:merged,no_proxy:merged};
}

function ensurePrivateDir(dir){
  let stat;
  try{stat=lstatSync(dir);}catch(error){if(error.code==='ENOENT'){mkdirSync(dir,{mode:0o700});return;}throw error;}
  if(stat.isSymbolicLink()||!stat.isDirectory())throw Error('agy_keyring_home_unsafe');
}
function ensureManagedSymlink(linkPath,targetPath){
  try{
    const stat=lstatSync(linkPath);
    if(!stat.isSymbolicLink())throw Error('agy_keyring_home_unsafe');
    if(readlinkSync(linkPath)===targetPath)return;
    unlinkSync(linkPath);
  }catch(error){if(error.code!=='ENOENT')throw error;}
  symlinkSync(targetPath,linkPath);
}
function hostKeychainsDirectory(base,hostHome){
  const resolvedHome=hostHome||userInfo().homedir;
  if(!resolvedHome||!isAbsolute(resolvedHome))throw Error('agy_shared_os_keyring_unavailable');
  const keychains=join(resolve(resolvedHome),'Library','Keychains');
  let stat;
  try{stat=lstatSync(keychains);}catch{throw Error('agy_shared_os_keyring_unavailable');}
  if(stat.isSymbolicLink()||!stat.isDirectory())throw Error('agy_shared_os_keyring_unavailable');
  const realKeychains=realpathSync(keychains),rel=relative(base,realKeychains);
  if(rel===''||(!rel.startsWith('..'+sep)&&rel!=='..'&&!isAbsolute(rel)))throw Error('agy_shared_os_keyring_unavailable');
  return realKeychains;
}
function prepareAgySharedKeyringHome(base,{hostHome}={}){
  const keychains=hostKeychainsDirectory(base,hostHome);
  const agyHome=join(base,'.bernard','agy-keyring-home');
  ensurePrivateDir(agyHome);
  ensurePrivateDir(join(agyHome,'Library'));
  ensureManagedSymlink(join(agyHome,'.gemini'),join(base,'.bernard','home','.gemini'));
  ensureManagedSymlink(join(agyHome,'Library','Keychains'),keychains);
  return agyHome;
}
function cleanupAgySharedKeyringHome(base){
  const linkPath=join(base,'.bernard','agy-keyring-home','Library','Keychains');
  try{if(lstatSync(linkPath).isSymbolicLink())unlinkSync(linkPath);}
  catch(error){if(error.code!=='ENOENT'&&error.code!=='ENOTDIR')throw error;}
}

/** Explicit native references prefer the private executor file; shared refs may use .env. */
export function nativeEnvironment(root,kind,environment=process.env,{envKeys=[],platform=process.platform,hostHome}={}){
  assertNativeProfile(root,kind);const base=realpathSync(resolve(root));
  const dedicated=nativeExecutorValues(root,kind);
  const other=new Set();
  for(const sibling of Object.keys(directoryName))if(sibling!==kind)for(const key of otherExecutorKeys(root,sibling))other.add(key);
  const allExecKeys=new Set(Object.values(executableKey));
  const env={...environment};
  for(const name of Object.keys(env))if(foreignVariable(name)||envKeys.includes(name)||Object.hasOwn(dedicated,name)||other.has(name)||allExecKeys.has(name))delete env[name];
  const envOverride=environment.BERNARD_ENV_FILE?.trim();
  const filename=envOverride?resolve(envOverride):join(base,'config/.env');
  const envParent=dirname(filename);
  if(envOverride){
    const rel=relative(base,filename);
    if(!rel||rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel))throw Error('native_credentials_file_must_be_private');
  }
  if(existsSync(filename)){
    const stat=lstatSync(filename);
    if(realpathSync(envParent)!==envParent||stat.isSymbolicLink()||!stat.isFile()||stat.nlink!==1)throw Error('native_credentials_file_must_be_private');
  }
  const values=existsSync(filename)?parseNativeEnv(readFileSync(filename,'utf8')):{};
  if(kind==='codex')Object.assign(env,readNativeExecutorProxy(root,'codex-cli'));
  if(kind==='agy')Object.assign(env,mergeLoopbackNoProxy(readNativeExecutorProxy(root,'antigravity-cli')));
  for(const name of envKeys){
    if(!validNativeEnvKey(name,'codex'))throw Error('native_provider_env_key_invalid');
    if(Object.hasOwn(dedicated,name)&&Object.hasOwn(values,name)&&dedicated[name]!==values[name])throw Error('native_executor_env_source_conflict:'+name);
    if(Object.hasOwn(dedicated,name))env[name]=dedicated[name];
    else if(Object.hasOwn(values,name))env[name]=values[name];
  }
  if(kind==='agy'){
    for(const [name,value] of Object.entries(dedicated)){
      if(name===executableKey.agy)continue;
      env[name]=value;
    }
    env.AGY_CLI_DISABLE_AUTO_UPDATE='true';
  }
  const execKey=executableKey[kind];
  if(execKey&&dedicated[execKey]?.trim())env[execKey]=dedicated[execKey].trim();
  // A launcher-resolved fallback is safe only when there is no explicit private selection.
  else if(execKey&&environment[execKey])env[execKey]=environment[execKey];
  const temporary=join(base,'.bernard/tmp');
  try{const stat=lstatSync(temporary);if(stat.isSymbolicLink()||!stat.isDirectory())throw Error('native_tmp_must_be_private');}catch(error){if(error.code!=='ENOENT')throw error;mkdirSync(temporary,{mode:0o700});}
  const paths=fixedPaths(base);
  if(kind==='agy'){
    const agyOptions=readNativeExecutorOptions(root,'antigravity-cli');
    if(agyOptions.allowSharedOsKeyring===true&&platform==='darwin'){
      const agyHome=prepareAgySharedKeyringHome(base,{hostHome});
      paths.HOME=agyHome;
      paths.USERPROFILE=agyHome;
    }else{
      cleanupAgySharedKeyringHome(base);
    }
  }
  return {...env,...paths,
    BERNARD_MAIN_HISTORY_TOKEN:'',BERNARD_MAIN_INGRESS_TOKEN:''};
}
