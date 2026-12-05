import {AsyncLocalStorage} from 'node:async_hooks';
import {Agent as HttpAgent} from 'node:http';
import {Agent as HttpsAgent} from 'node:https';
import {Agent,ProxyAgent,fetch} from 'undici';
import {HttpsProxyAgent} from 'https-proxy-agent';
import WebSocket from 'ws';
import {getApiProvider} from '@earendil-works/pi-ai/compat';
import {validateLLMProxy} from './model-proxy.mjs';
export {validateLLMProxy} from './model-proxy.mjs';

// Only provider requests enter this context. Non-model traffic passes straight
// through to the process's original fetch/WebSocket without global dispatcher changes.
const scope=new AsyncLocalStorage();
const transports=new Map();
const SCOPED_FETCH_APIS=new Set(['google-generative-ai','google-vertex']);
const SCOPED_FETCH_FLAG=Symbol.for('bernard.llm-proxy.scoped-fetch');
function transport(proxy){
 if(!transports.has(proxy))transports.set(proxy,{
  dispatcher:proxy?new ProxyAgent({uri:proxy,proxyTunnel:true}):new Agent(),
  socketAgent:proxy?new HttpsProxyAgent(proxy):undefined,
  directHttp:new HttpAgent(),directHttps:new HttpsAgent(),
 });
 return transports.get(proxy);
}
export function installScopedFetch(){
 if(globalThis.fetch?.[SCOPED_FETCH_FLAG])return;
 const baseFetch=globalThis.fetch;
 const scopedFetch=function bernardScopedFetch(input,init){
  const current=scope.getStore();
  if(current?.useScopedFetch&&current.fetch)return current.fetch(input,init);
  return baseFetch.call(this,input,init);
 };
 scopedFetch[SCOPED_FETCH_FLAG]=true;
 globalThis.fetch=scopedFetch;
}
export class ModelWebSocket extends WebSocket{
 constructor(url,protocols,options){
  const current=scope.getStore();
  if(protocols&&typeof protocols==='object'&&!Array.isArray(protocols)){options=protocols;protocols=undefined;}
  if(current){
   const t=transport(current.proxy);
   options={...options,agent:t.socketAgent||(String(url).startsWith('wss:')?t.directHttps:t.directHttp)};
  }
  super(url,protocols,options);
 }
}
export function modelFetch(proxy){
 const {dispatcher}=transport(proxy);
 return (input,init)=>fetch(input,{...init,redirect:'error',dispatcher});
}
export function modelStream(model,context,options={},proxy='',fetchOverride){
 const provider=getApiProvider(model.api);
 if(!provider)throw Error('模型传输不可用：'+model.api);
 const requestFetch=fetchOverride||modelFetch(proxy);
 if(SCOPED_FETCH_APIS.has(model.api)){
  installScopedFetch();
  // Pi's Google adapters reject custom options.fetch and call globalThis.fetch
  // inside @google/genai. Route only this async request scope through requestFetch.
  const {fetch:_ignored,...rest}=options||{};
  return scope.run({proxy,fetch:requestFetch,useScopedFetch:true},()=>provider.streamSimple(model,context,rest));
 }
 // The provider creates its async stream inside this context; WebSocket opens
 // later in that stream retain the same request scope, including HTTP fallback.
 return scope.run({proxy},()=>provider.streamSimple(model,context,{...options,fetch:requestFetch}));
}
export default function installLLMProxy(pi){
 const proxy=validateLLMProxy(process.env.BERNARD_LLM_PROXY||'');
 globalThis.WebSocket=ModelWebSocket;
 installScopedFetch();
 pi.on('session_start',(_event,ctx)=>{
  for(const name of ['bernard','bernard-branch']){
   const selected=ctx.modelRegistry.getAll().find(model=>model.provider===name);
   if(!selected)continue;
   pi.registerProvider(name,{api:selected.api,streamSimple:(model,context,options)=>modelStream(model,context,options,proxy)});
  }
 });
}
