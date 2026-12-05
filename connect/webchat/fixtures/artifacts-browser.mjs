/** Local synthetic artifact-reader fixture. Start only through tests/isolated-main-streaming.sh. */
if(!process.env.BERNARD_TEST_ROOT||!process.env.HOME.startsWith(process.env.BERNARD_TEST_ROOT+'/'))throw Error('isolated test root required');

const {createServer}=await import('node:http');
const {request}=await import('node:http');
const {createInterface}=await import('node:readline');
const {createWebchatServer}=await import('../lib/server.mjs');
const {freezeHtml}=await import('../../../core/agent/runtime/artifact-html.mjs');

export const fixtureToken='synthetic-artifact-browser-access-000001';
export const markdownId='00000000-0000-4000-8000-000000000101';
export const secondMarkdownId='00000000-0000-4000-8000-000000000102';
export const htmlId='00000000-0000-4000-8000-000000000103';
export const zipId='00000000-0000-4000-8000-000000000104';

const longTitle='合成固定方案：用于验证很长标题、窄屏阅读头、版本固定与焦点恢复，不包含任何真实实例数据';
const wideTable='| 列一 | 列二 | 列三 | 列四 | 列五 | 列六 |\n| --- | --- | --- | --- | --- | --- |\n| '+Array.from({length:6},(_,index)=>`超宽合成单元格 ${index+1} ${'内容'.repeat(8)}`).join(' | ')+' |';
const sections=Array.from({length:36},(_,index)=>`## 合成章节 ${index+1}\n\n第 ${index+1} 节仅用于制造稳定的滚动距离。${'可验证正文。'.repeat(8)}`).join('\n\n');
export const markdownV1=`# ${longTitle}\n\n${wideTable}\n\n\`\`\`text\n${'deterministic-code-line '.repeat(10)}\n\`\`\`\n\n${sections}\n`;
export const markdownV2=`# ${longTitle}（第二版）\n\n这是明确刷新后才显示的 v2。\n\n${wideTable}\n\n${sections.replaceAll('可验证正文。','第二版正文。')}\n`;
export const secondMarkdown='# 第二份合成方案\n\n这份方案用于确认滚动位置不会跨 artifact 泄漏。\n\n'+sections.slice(0,2400)+'\n';
export const singleHtml='<!doctype html><meta charset="utf-8"><title>Synthetic HTML</title><main><h1>Deterministic HTML</h1><p>exact synthetic bytes</p></main>';
const zipPackage=freezeHtml({entry:'index.html',files:[
 {path:'index.html',content:'<!doctype html><meta charset="utf-8"><h1>Deterministic ZIP</h1><script type="module" src="app.mjs"></script>'},
 {path:'app.mjs',content:'document.body.dataset.fixture="artifact-browser";\n'},
 {path:'data.json',content:'{"fixture":"deterministic","revision":1}\n'},
]});
const singlePackage=freezeHtml({content:singleHtml});

const timestamp=revision=>`2026-11-${String(20+revision).padStart(2,'0')}T08:00:00.000Z`;
const markdown=(revision=1)=>({id:markdownId,revision,title:revision===1?longTitle:`${longTitle}（第二版）`,summary:`固定 Markdown v${revision}`,workId:'synthetic-reader-work',workTitle:'合成阅读体验专项',content:revision===1?markdownV1:markdownV2,updatedAt:timestamp(revision)});
const second={id:secondMarkdownId,revision:1,title:'第二份合成方案',summary:'滚动隔离样例',workId:'synthetic-reader-work',workTitle:'合成阅读体验专项',content:secondMarkdown,updatedAt:timestamp(1)};
const html={id:htmlId,revision:1,title:'确定性 HTML 下载',summary:'单文件 HTML',workId:'synthetic-download-work',workTitle:'合成下载校验',format:'html',package:singlePackage,updatedAt:timestamp(1)};
const zip={id:zipId,revision:1,title:'确定性 ZIP 下载',summary:'多文件 HTML 包',workId:'synthetic-download-work',workTitle:'合成下载校验',format:'html',package:zipPackage,updatedAt:timestamp(1)};

let authorized=true,downloadDenied=false,delayDetails=false;
const published=new Set([1]);
const revoked=new Set();
const pending=[];
const availableRevision=()=>[...published].sort((a,b)=>b-a).find(revision=>!revoked.has(`${markdownId}@${revision}`));
const byId=(id,revision)=>{
 if(id===markdownId){const selected=revision??availableRevision();return selected&&published.has(selected)&&!revoked.has(`${id}@${selected}`)?markdown(selected):null;}
 for(const artifact of [second,html,zip])if(id===artifact.id&&!revoked.has(`${id}@${artifact.revision}`)&&(revision===undefined||revision===artifact.revision))return artifact;
 return null;
};
const summary=artifact=>({id:artifact.id,revision:artifact.revision,title:artifact.title,summary:artifact.summary,workId:artifact.workId,workTitle:artifact.workTitle,updatedAt:artifact.updatedAt,...(artifact.format?{format:artifact.format}:{})});
const unauthorized=()=>{if(!authorized)throw Object.assign(Error('合成会话已失效，请重新连接。'),{status:401,code:'WEBCHAT_UNAUTHORIZED'});};
const catalog={
 assertSource:unauthorized,
 listMessages:()=>({messages:[{id:'synthetic-artifact-intro',role:'assistant',text:'使用右上角“打开方案”进入合成阅读区。',createdAt:'2026-11-22T08:00:00.000Z'}],after:'synthetic-cursor',before:null,hasMore:false}),
 listArtifacts({q='' }={}){unauthorized();const values=[byId(markdownId),second,html,zip].filter(Boolean).map(summary);const query=q.trim().toLowerCase();return {artifacts:query?values.filter(item=>(item.title+' '+item.summary+' '+item.workTitle).toLowerCase().includes(query)):values,nextCursor:null};},
 getArtifact(id,revision){unauthorized();return byId(id,revision);},
 close(){},
};
const sender={status:()=>({connected:true,status:'connected'}),subscribe:()=>()=>{},async submit(){throw Error('synthetic fixture does not submit messages');},async close(){}};
const app=createWebchatServer({catalog,sender,token:fixtureToken,instanceId:'synthetic-artifact-browser',instanceName:'合成阅读验收',validateAttachmentSource:unauthorized});
await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
const upstreamPort=app.server.address().port;

function isArtifactDetail(url=''){
 const value=new URL(url,'http://fixture.invalid');
 return /^\/api\/artifacts\/[0-9a-f-]{36}$/.test(value.pathname);
}
function forward(req,res){
 if(res.destroyed)return;
 const headers={...req.headers,host:`127.0.0.1:${upstreamPort}`};
 if(headers.origin)headers.origin=`http://127.0.0.1:${upstreamPort}`;
 const upstream=request({host:'127.0.0.1',port:upstreamPort,path:req.url,method:req.method,headers},response=>{
  if(res.destroyed){response.resume();return;}
  res.writeHead(response.statusCode,response.headers);response.pipe(res);
 });
 upstream.on('error',error=>{if(!res.headersSent)res.writeHead(502,{'content-type':'text/plain; charset=utf-8'});res.end(`synthetic proxy error: ${error.message}`);});
 req.pipe(upstream);
}
const proxy=createServer((req,res)=>{
 const path=new URL(req.url,'http://fixture.invalid').pathname;
 if(req.method==='POST'&&path==='/__fixture/expire-session'){
  authorized=false;res.writeHead(204).end();return;
 }
 if(req.method==='POST'&&path==='/__fixture/restore-session'){
  authorized=true;res.writeHead(204).end();return;
 }
 if(req.method==='POST'&&path==='/__fixture/deny-download'){
  downloadDenied=true;res.writeHead(204).end();return;
 }
 if(req.method==='POST'&&path==='/__fixture/allow-download'){
  downloadDenied=false;res.writeHead(204).end();return;
 }
 if(downloadDenied&&req.method==='GET'&&/\/api\/artifacts\/[0-9a-f-]{36}\/download$/.test(path)){
  res.writeHead(401,{'content-type':'application/json; charset=utf-8'}).end(JSON.stringify({error:'合成下载会话已失效。',code:'WEBCHAT_UNAUTHORIZED'}));return;
 }
 if(delayDetails&&req.method==='GET'&&isArtifactDetail(req.url)){pending.push(()=>forward(req,res));return;}
 forward(req,res);
});
await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve));
const publicPort=proxy.address().port;
process.stdout.write(`http://127.0.0.1:${publicPort}/#token=${fixtureToken}\n`);

function report(command,extra={}){
 process.stdout.write(JSON.stringify({command,authorized,downloadDenied,delayDetails,published:[...published].sort(),revoked:[...revoked],pending:pending.length,...extra})+'\n');
}
const lines=createInterface({input:process.stdin});
lines.on('line',async raw=>{
 const command=raw.trim();
 if(command==='publish-v1'){published.add(1);revoked.delete(`${markdownId}@1`);report(command);return;}
 if(command==='publish-v2'){published.add(2);revoked.delete(`${markdownId}@2`);report(command);return;}
 if(command==='revoke-current'){const revision=availableRevision();if(revision)revoked.add(`${markdownId}@${revision}`);report(command,{revision});return;}
 if(command==='delay-detail'){delayDetails=true;report(command);return;}
 if(command==='release-detail'){delayDetails=false;const releases=pending.splice(0);for(const release of releases)release();report(command,{released:releases.length});return;}
 if(command==='expire-session'){authorized=false;report(command);return;}
 if(command==='restore-session'){authorized=true;report(command);return;}
 if(command==='status'){report(command);return;}
 if(command==='quit'){
  lines.close();for(const release of pending.splice(0))release();await new Promise(resolve=>proxy.close(resolve));await app.close();process.exit(0);
 }
 report(command,{error:'unknown command'});
});
