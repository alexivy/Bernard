import {createServer} from 'node:https';
import {randomBytes,timingSafeEqual,X509Certificate} from 'node:crypto';
import {htmlBytes,htmlContentType,htmlPath,htmlUrlPath} from '../../../core/agent/runtime/artifact-html.mjs';

const launchPath='/_bernard_preview/launch';
const cookieName='__Host-bernard-preview';
const token=()=>randomBytes(32).toString('hex');
const grantId=()=>randomBytes(20).toString('hex');
const matches=(left,right)=>typeof left==='string'&&left.length===right.length&&timingSafeEqual(Buffer.from(left,'ascii'),Buffer.from(right));
const maxGrants=128,launchMs=30_000,defaultLifetime=10*60_000;
const domainPattern=/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){1,4}[a-z]{2,63}$/;
const closed=(res,status,text)=>{res.writeHead(status,{'content-type':'text/plain; charset=utf-8'});res.end(text);};
const noAccess=res=>closed(res,404,'此预览未授权或已过期。请回到 Bernard 重新打开同一版本。');
const cookieValues=(req,name)=>String(req.headers.cookie||'').split(';').map(part=>part.trim()).filter(part=>part.startsWith(name+'=')).map(part=>part.slice(name.length+1));

async function launchCode(req){
 if(req.headers['content-type']!=='application/x-www-form-urlencoded'||req.headers['content-length']!=='69'||req.headers['transfer-encoding'])return;
 const chunks=[];for await(const chunk of req)chunks.push(chunk);
 const value=Buffer.concat(chunks).toString('utf8');
 return /^code=[0-9a-f]{64}$/.test(value)?value.slice(5):undefined;
}

function requestFile(pkg,pathname){
 if(pathname==='/')return pkg.files.find(file=>file.path==='index.html');
 let path;
 try{
  const components=pathname.slice(1).split('/').map(part=>decodeURIComponent(part));
  if(components.some(part=>part.includes('/')))return;
  path=htmlPath(components.join('/')+(pathname.endsWith('/')?'index.html':''));
 }catch{return;}
 return pkg.files.find(file=>file.path===path);
}

/** Dedicated TLS listener with no Webchat routes. A host is a routing key, not a credential. */
export function createHtmlPreview({catalog,domain,cert,key,port,lifetime=defaultLifetime}){
 if(typeof domain!=='string'||!domainPattern.test(domain)||domain.length>200||/\.(?:localhost|local)$/.test(domain)||
   !Number.isInteger(port)||port<0||port>65535||!Number.isInteger(lifetime)||lifetime<1000||lifetime>defaultLifetime)throw Error('HTML_PREVIEW_CONFIG');
 const certificate=new X509Certificate(cert),testHost=`${grantId()}.${domain}`;
 if(certificate.checkHost(testHost,{subject:'never',partialWildcards:false})!==`*.${domain}`||
   Date.parse(certificate.validFrom)>Date.now()||Date.parse(certificate.validTo)<=Date.now())throw Error('HTML_PREVIEW_CERT');
 const suffixes=domain.split('.').map((_,i,parts)=>parts.slice(i).join('.')).filter(suffix=>suffix.includes('.'));
 const grants=new Map();
 const valid=grant=>grant&&Date.now()<grant.expires&&grant.sessionActive();
 const reap=()=>{for(const [id,grant] of grants)if(!valid(grant))grants.delete(id);};
 const boundPort=()=>server.listening?server.address()?.port:undefined;
 const grantHost=id=>`${id}.${domain}`;
 const authority=id=>grantHost(id)+(boundPort()===443?'':`:${boundPort()}`);
 const artifactFor=grant=>{
  const artifact=catalog.getArtifact(grant.artifactId,grant.revision);
  return artifact?.format==='html'&&artifact.id===grant.artifactId&&artifact.revision===grant.revision?artifact:null;
 };
 const attrs=grant=>`HttpOnly; Secure; Path=/; ${grant.mode==='embed'?'SameSite=None; Partitioned':'SameSite=Lax'}`;
 // Browsers must accept the host-only cookie and reject all parent-domain probes.
 // This additionally checks the configured site boundary before any artifact runs.
 const scopeCookie=id=>`__Secure-bernard-boundary-${id}`;
 const scopeProbes=(grant,maxAge)=>suffixes.map(suffix=>`${scopeCookie(grant.id)}=1; Domain=${suffix}; ${attrs(grant)}; Max-Age=${maxAge}`);
 const server=createServer({cert,key,minVersion:'TLSv1.2'},async(req,res)=>{
  res.setHeader('cache-control','no-store');res.setHeader('x-content-type-options','nosniff');
  res.setHeader('referrer-policy','no-referrer');res.setHeader('origin-agent-cluster','?1');
  res.setHeader('cross-origin-resource-policy','same-origin');
  res.setHeader('content-security-policy',"default-src 'none'; frame-ancestors 'none'");
  try{
   const host=req.socket.servername,id=typeof host==='string'?host.split('.')[0]:'';
   const grant=grants.get(id);
   if(!valid(grant)||host!==grantHost(id)||req.headers.host!==authority(id))return noAccess(res);
   if(grant.mode==='page')res.setHeader('cross-origin-opener-policy','same-origin');
   else res.setHeader('content-security-policy',`default-src 'none'; frame-ancestors ${grant.webOrigin}`);
   const target=req.url||'';
   if(!target.startsWith('/')||target.startsWith('//')||target.length>4096)return noAccess(res);
   if(req.method==='POST'&&target===launchPath){
    if(!grant.code||req.headers.origin!==grant.webOrigin)return noAccess(res);
    const code=await launchCode(req);
    if(!valid(grant)||!grant.code||!matches(code,grant.code))return noAccess(res);
    const artifact=artifactFor(grant);if(!artifact)return noAccess(res);
    grant.code=null;grant.secret=token();grant.expires=Date.now()+lifetime;grant.state='waiting';
    res.writeHead(303,{location:htmlUrlPath(artifact.package.entry),'set-cookie':[
     `${cookieName}=${grant.secret}; ${attrs(grant)}; Max-Age=${Math.floor(lifetime/1000)}`,...scopeProbes(grant,Math.floor(lifetime/1000))
    ]});res.end();return;
   }
   if((req.method!=='GET'&&req.method!=='HEAD')||req.headers['service-worker']||req.headers['sec-fetch-dest']==='serviceworker'||!grant.secret)return noAccess(res);
   const cookies=cookieValues(req,cookieName);
   if(cookies.length!==1||!/^[0-9a-f]{64}$/.test(cookies[0])||!matches(cookies[0],grant.secret))return noAccess(res);
   if(cookieValues(req,scopeCookie(id)).length){
    grant.state='unsafe';grant.secret=null;
    res.setHeader('set-cookie',[`${cookieName}=; ${attrs(grant)}; Max-Age=0`,...scopeProbes(grant,0)]);
    return closed(res,403,'浏览器未能隔离此站点的 Cookie。预览未执行。');
   }
   const artifact=artifactFor(grant),pathname=target.split('?')[0];
   if(!artifact)return noAccess(res);
   const file=requestFile(artifact.package,pathname);
   if(!file&&pathname==='/'){res.writeHead(302,{location:htmlUrlPath(artifact.package.entry)});res.end();return;}
   if(!file)return closed(res,404,'包内文件不存在。');
   res.setHeader('content-security-policy',`frame-ancestors ${grant.mode==='embed'?grant.webOrigin:"'none'"}`);
   if(file.path===artifact.package.entry&&req.method==='GET')grant.state='served';
   res.writeHead(200,{'content-type':htmlContentType(file),'content-length':file.size});
   res.end(req.method==='HEAD'?undefined:htmlBytes(file));
  }catch{
   if(!res.headersSent)closed(res,503,'预览暂时不可用。请返回 Bernard。');else res.end();
  }
 });
 server.requestTimeout=10_000;server.headersTimeout=5000;server.maxHeadersCount=32;
 const cleanup=setInterval(reap,30_000);cleanup.unref();
 return {
  get source(){return boundPort()?`https://*.${domain}${boundPort()===443?'':':'+boundPort()}`:null;},
  async start(){await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',()=>{server.off('error',reject);resolve();});});},
  issue({artifactId,revision,webOrigin,session,sessionActive,mode}){
   reap();if(!boundPort()||grants.size>=maxGrants)return null;
   const id=grantId(),code=token(),expires=Date.now()+launchMs;
   grants.set(id,{id,artifactId,revision,webOrigin,session,sessionActive,mode,code,expires,state:'issued'});
   return {id,code,action:`https://${authority(id)}${launchPath}`,expires};
  },
  status({session,id,artifactId,revision}){
   const grant=grants.get(id);
   if(grant?.session!==session||grant.artifactId!==artifactId||grant.revision!==revision)return null;
   if(!valid(grant))return {state:'expired'};
   return {state:grant.state,expires:grant.expires};
  },
  revoke(session){for(const [id,grant] of grants)if(grant.session===session)grants.delete(id);},
  async close(){clearInterval(cleanup);grants.clear();server.closeAllConnections();await new Promise(resolve=>server.close(()=>resolve()));},
 };
}
