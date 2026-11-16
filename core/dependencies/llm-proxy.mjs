import {AsyncLocalStorage} from 'node:async_hooks';
import {Agent as HttpAgent} from 'node:http';
import {Agent as HttpsAgent} from 'node:https';
import {Agent,ProxyAgent,fetch} from 'undici';
import {HttpsProxyAgent} from 'https-proxy-agent';
import WebSocket from 'ws';
import {getApiProvider} from '@earendil-works/pi-ai/compat';
import {validateLLMProxy} from './model-proxy.mjs';
export {validateLLMProxy} from './model-proxy.mjs';

// Only provider requests enter this context. No global fetch/dispatcher changes.
const scope=new AsyncLocalStorage();
const transports=new Map();
function transport(proxy){
 if(!transports.has(proxy))transports.set(proxy,{
  dispatcher:proxy?new ProxyAgent({uri:proxy,proxyTunnel:true}):new Agent(),
  socketAgent:proxy?new HttpsProxyAgent(proxy):undefined,
  directHttp:new HttpAgent(),directHttps:new HttpsAgent(),
 });
 return transports.get(proxy);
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
export function modelStream(model,context,options={},proxy=''){
 const provider=getApiProvider(model.api);
 if(!provider)throw Error('模型传输不可用：'+model.api);
 const t=transport(proxy);
 const modelFetch=(input,init)=>fetch(input,{...init,dispatcher:t.dispatcher});
 // The provider creates its async stream inside this context; WebSocket opens
 // later in that stream retain the same request scope, including HTTP fallback.
 return scope.run({proxy},()=>provider.streamSimple(model,context,{...options,fetch:modelFetch}));
}
export default function installLLMProxy(pi){
 const proxy=validateLLMProxy(process.env.BERNARD_LLM_PROXY||'');
 globalThis.WebSocket=ModelWebSocket;
 pi.on('session_start',(_event,ctx)=>{
  for(const name of ['bernard','bernard-router','bernard-ihub','bernard-branch','bernard-a2a']){
   const selected=ctx.modelRegistry.getAll().find(model=>model.provider===name);
   if(!selected)continue;
   pi.registerProvider(name,{api:selected.api,streamSimple:(model,context,options)=>modelStream(model,context,options,proxy)});
  }
 });
}
