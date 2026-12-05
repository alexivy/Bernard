import {randomBytes} from 'node:crypto';

const LOOPBACK_HOSTS=new Set(['127.0.0.1','localhost','[::1]']);
const failure=(code,message)=>Object.assign(new Error(message),{code,status:400});
const freeze=value=>{
  if(value&&typeof value==='object'&&!Object.isFrozen(value)){
    for(const child of Object.values(value))freeze(child);
    Object.freeze(value);
  }
  return value;
};
const displayHost=host=>host.includes(':')&&!host.startsWith('[')?`[${host}]`:host;
const effectivePort=url=>url.port||(url.protocol==='http:'?'80':'443');

function parseAdvertisedOrigin(value){
  if(typeof value!=='string'||!value)throw failure('OBSERVER_ORIGIN_CONFIG_INVALID','Observer advertised origin 必须是明确的回环 HTTP authority。');
  let url;try{url=new URL(value);}catch{throw failure('OBSERVER_ORIGIN_CONFIG_INVALID','Observer advertised origin 必须是明确的回环 HTTP authority。');}
  if(url.protocol!=='http:'||!LOOPBACK_HOSTS.has(url.hostname.toLowerCase())||!url.port||url.username||url.password||url.pathname!=='/'||url.search||url.hash||url.origin!==value){
    throw failure('OBSERVER_ORIGIN_CONFIG_INVALID','Observer advertised origin 只接受带端口、无凭据、路径、查询或片段的回环 HTTP origin。');
  }
  return url;
}

export const validateObserverAdvertisedOrigin=value=>parseAdvertisedOrigin(value).origin;

export function createObserverEndpoint({address,advertisedOrigin,generation}={}){
  if(!address||typeof address==='string'||!Number.isInteger(address.port)||address.port<1||address.port>65535){
    throw failure('OBSERVER_ENDPOINT_UNAVAILABLE','Observer 必须先成功监听 TCP 端口。');
  }
  const listenHost=String(address.address).toLowerCase();
  if(!['127.0.0.1','::1'].includes(listenHost))throw failure('OBSERVER_LISTEN_ADDRESS_DENIED','Observer 只允许实际监听明确的回环地址。');
  const listenHostname=displayHost(listenHost),listenAuthority=`${listenHostname}:${address.port}`;
  const advertised=advertisedOrigin?parseAdvertisedOrigin(advertisedOrigin):new URL(`http://${listenAuthority}`);
  if(advertised.hostname.toLowerCase()==='[::1]'&&listenHost!=='::1'){
    throw failure('OBSERVER_ORIGIN_CONFIG_INVALID','只有实际监听 IPv6 回环时才能发布 IPv6 Observer origin。');
  }
  generation??=randomBytes(12).toString('hex');
  if(typeof generation!=='string'||!/^[a-f0-9]{24}$/.test(generation))throw failure('OBSERVER_ENDPOINT_GENERATION_INVALID','Observer endpoint generation 无效。');
  const apiBase=`/api/observer/${generation}/`,advertisedAuthority=advertised.host.toLowerCase();
  const allowedRequestHosts=[...new Set([listenAuthority.toLowerCase(),advertisedAuthority])];
  return freeze({
    generation,
    listen:{host:listenHost,port:address.port,authority:listenAuthority.toLowerCase()},
    advertisedOrigin:advertised.origin,
    advertisedAuthority,
    allowedRequestHosts,
    apiBase,
    cookiePath:apiBase,
    url:advertised.origin+'/',
    bootstrap:{version:1,generation,advertisedOrigin:advertised.origin,apiBase},
  });
}

function parseHost(value){
  if(typeof value!=='string'||!value||value.length>255)return null;
  try{
    const url=new URL(`http://${value}/`);
    if(url.username||url.password||url.pathname!=='/'||url.search||url.hash||url.host.toLowerCase()!==value.toLowerCase())return null;
    return url;
  }catch{return null;}
}
function parseOrigin(value){
  if(typeof value!=='string'||!value||value.length>512||value==='null')return null;
  try{
    const url=new URL(value);
    if(url.username||url.password||url.pathname!=='/'||url.search||url.hash||url.origin!==value)return null;
    return url;
  }catch{return null;}
}
function mismatch(url,expected,{scheme=true}={}){
  if(!url)return 7;
  let bits=0;
  if(scheme&&url.protocol!==expected.protocol)bits|=1;
  if(url.hostname.toLowerCase()!==expected.hostname.toLowerCase())bits|=2;
  if(effectivePort(url)!==effectivePort(expected))bits|=4;
  return bits;
}

export function classifyObserverSource(headers,endpoint){
  const advertised=new URL(endpoint.advertisedOrigin),rawHost=headers.host,host=parseHost(rawHost);
  const normalizedHost=host?.host.toLowerCase();
  let hostCategory='foreign';
  if(rawHost===undefined)hostCategory='missing';
  else if(!host)hostCategory='invalid';
  else if(normalizedHost===endpoint.advertisedAuthority)hostCategory='advertised';
  else if(normalizedHost===endpoint.listen.authority)hostCategory='listener';
  const rawOrigin=headers.origin,origin=parseOrigin(rawOrigin);
  let originCategory='foreign';
  if(rawOrigin===undefined)originCategory='missing';
  else if(rawOrigin==='null')originCategory='null';
  else if(!origin)originCategory='invalid';
  else if(origin.origin===endpoint.advertisedOrigin)originCategory='advertised';
  else if(['http:','https:'].includes(origin.protocol)&&LOOPBACK_HOSTS.has(origin.hostname.toLowerCase()))originCategory='loopback';
  return freeze({
    host:{category:hostCategory,mismatch:mismatch(host,advertised,{scheme:false}),allowed:!!normalizedHost&&endpoint.allowedRequestHosts.includes(normalizedHost)},
    origin:{category:originCategory,mismatch:rawOrigin===undefined?0:mismatch(origin,advertised)},
  });
}
