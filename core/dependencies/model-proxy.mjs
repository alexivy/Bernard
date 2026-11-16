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
