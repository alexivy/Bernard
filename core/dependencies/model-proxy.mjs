/** Validate the external HTTP(S) proxy URL used by Pi model requests. */
export function validateLLMProxy(value=''){
 const proxy=value.trim();
 if(!proxy)return '';
 try{
  const url=new URL(proxy);
  if(!['http:','https:'].includes(url.protocol)||!url.hostname||url.hash||url.search||url.pathname!=='/')throw Error();
  return url.href;
 }catch{throw Error('BERNARD_LLM_PROXY 必须为空或有效的 HTTP/HTTPS 代理地址');}
}

const PROXY_ENV_KEYS=['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','http_proxy','https_proxy','all_proxy','no_proxy'];
const LOOPBACK_NO_PROXY=['127.0.0.1','localhost','::1'];
const LEGACY_DISPATCHER=Symbol.for('undici.globalDispatcher.1');
const SAVED_NODE_DISPATCHER=Symbol.for('bernard.node-env-proxy.dispatcher');

function mergeLoopbackNoProxy(existing=''){
 const items=String(existing||'').split(',').map(item=>item.trim()).filter(Boolean);
 return [...new Set([...items,...LOOPBACK_NO_PROXY])].join(',');
}

/**
 * Snapshot Node's built-in `NODE_USE_ENV_PROXY=1` global dispatcher before npm
 * `undici` 8.x (transitively imported by `@earendil-works/pi-coding-agent`)
 * initializes `undici.globalDispatcher.2` and overwrites legacy `.1` with a
 * plain direct `Agent`.
 */
export function captureNodeEnvProxy(){
 if(process.env.NODE_USE_ENV_PROXY!=='1')return undefined;
 const current=globalThis[LEGACY_DISPATCHER];
 if(!globalThis[SAVED_NODE_DISPATCHER]&&current&&current.constructor?.name!=='Dispatcher1Wrapper'){
  globalThis[SAVED_NODE_DISPATCHER]=current;
 }
 return globalThis[SAVED_NODE_DISPATCHER];
}

/**
 * Restore Node's built-in `NODE_USE_ENV_PROXY=1` global dispatcher if importing
 * `@earendil-works/pi-coding-agent` (npm `undici` 8.x) replaced it with a
 * direct-agent `Dispatcher1Wrapper`.
 */
export function restoreNodeEnvProxy(){
 if(process.env.NODE_USE_ENV_PROXY!=='1')return false;
 const saved=globalThis[SAVED_NODE_DISPATCHER];
 if(!saved)return false;
 const current=globalThis[LEGACY_DISPATCHER];
 if(current!==saved&&current?.constructor?.name==='Dispatcher1Wrapper'){
  globalThis[LEGACY_DISPATCHER]=saved;
  return true;
 }
 return false;
}

captureNodeEnvProxy();

/**
 * Configure Node's native environment-variable proxy (`NODE_USE_ENV_PROXY=1`) for
 * Pi LLM / OAuth child processes.
 *
 * - Explicit `BERNARD_LLM_PROXY` (or `rawProxy`): enables `NODE_USE_ENV_PROXY=1`
 *   with HTTP(S)_PROXY set to that proxy and loopback entries in NO_PROXY.
 * - Blank `BERNARD_LLM_PROXY` with `NODE_USE_ENV_PROXY=1` already set in `baseEnv`:
 *   preserves the caller's native Node proxy env and ensures loopback is in NO_PROXY.
 * - Blank `BERNARD_LLM_PROXY` without `NODE_USE_ENV_PROXY=1`: clears proxy env vars
 *   so Pi connects directly without inheriting unrelated shell HTTP(S)_PROXY values.
 */
export function applyNodeLLMProxyEnv(baseEnv={},rawProxy){
 const env={...baseEnv};
 const proxy=validateLLMProxy(rawProxy!==undefined?rawProxy:(env.BERNARD_LLM_PROXY||''));
 if(proxy){
  for(const key of PROXY_ENV_KEYS)delete env[key];
  const noProxy=LOOPBACK_NO_PROXY.join(',');
  env.NODE_USE_ENV_PROXY='1';
  env.HTTP_PROXY=proxy;
  env.HTTPS_PROXY=proxy;
  env.http_proxy=proxy;
  env.https_proxy=proxy;
  env.NO_PROXY=noProxy;
  env.no_proxy=noProxy;
  return env;
 }
 if(env.NODE_USE_ENV_PROXY==='1'){
  const hasProxy=['HTTP_PROXY','HTTPS_PROXY','http_proxy','https_proxy']
   .some(key=>typeof env[key]==='string'&&env[key].trim().length>0);
  if(hasProxy){
   const merged=mergeLoopbackNoProxy(env.NO_PROXY||env.no_proxy||'');
   env.NO_PROXY=merged;
   env.no_proxy=merged;
  }
  return env;
 }
 delete env.NODE_USE_ENV_PROXY;
 for(const key of PROXY_ENV_KEYS)delete env[key];
 return env;
}
