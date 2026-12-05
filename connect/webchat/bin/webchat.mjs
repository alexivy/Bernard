#!/usr/bin/env node
import {access,readFile} from 'node:fs/promises';
import {Socket} from 'node:net';
import {isAbsolute} from 'node:path';
import {isatty} from 'node:tty';
import {createHtmlPreview} from '../lib/html-preview.mjs';
import {createCatalog} from '../lib/catalog.mjs';
import {createConfigLoader} from '../lib/config.mjs';
import {createBrokerClient} from '../lib/broker-client.mjs';
import {createWebchatServer} from '../lib/server.mjs';
import {createDemoSources} from '../lib/demo.mjs';
import {loadInstanceAccess} from '../../lib/instance-token.mjs';
import {createWebInputStore,webInputSubject} from '../../../core/agent/runtime/webchat-attachments.mjs';

const help=`Bernard Webchat 0.1.0 — 独立聊天界面

用法：
  npm run webchat -- --root /absolute/run-directory [--port 端口] [--local-html-preview]
  npm run webchat -- --demo [--port 9840]

明确指定已有实例运行根；仅监听 127.0.0.1。
访问码和端口取自运行根 config/.env 的 BERNARD_WEBCHAT_TOKEN、BERNARD_WEBCHAT_PORT（默认 9840），由 start.sh --init 新建配置时生成；--port 优先于配置。
终端仅显示访问地址；Ctrl+C 仅停止 Webchat。
--demo 使用合成消息，不读取实例或调用模型。
页面由根 install.sh 构建，运行实例须已由更新后的 start.sh 准备并启动。
HTML 交互预览默认关闭。--local-html-preview 在阅读区运行自包含的单页 HTML，不需要域名、证书或额外 Cookie。
独立 HTTPS 预览仍可用 --preview-domain、--preview-port、--preview-cert、--preview-key 配置；详见 Webchat README。
`;
const previewFlags=new Set(['--preview-domain','--preview-port','--preview-cert','--preview-key']);

async function launcherAllowsLoginLink(fd){
  if(fd===undefined)return false;
  let socket;
  try{socket=new Socket({fd});}catch{return false;}
  if(!isatty(1)){socket.destroy();return false;}
  return new Promise(resolve=>{
    const finish=allowed=>{socket.destroy();resolve(allowed);};
    socket.once('data',reply=>finish(reply.toString()==='+'));
    socket.once('close',()=>resolve(false));
    socket.once('error',()=>finish(false));
    socket.setTimeout(2000,()=>finish(false));
    socket.write('?');
  });
}

let webchat,preview;
try{
  const args=process.argv.slice(2),previewArgs=new Map();let root,port,loginFd,demo=false,localHtmlPreview=false;
  for(let index=0;index<args.length;index++){
    const arg=args[index];
    if(arg==='--help'||arg==='-h'){process.stdout.write(help);process.exit(0);}
    if(arg==='--demo'){demo=true;continue;}
    if(arg==='--local-html-preview'){localHtmlPreview=true;continue;}
    if(arg==='--launcher-login-fd'&&loginFd===undefined&&/^\d{1,9}$/.test(args[index+1]||'')&&Number(args[index+1])>=3){
      loginFd=Number(args[++index]);continue;
    }
    if(arg==='--root'&&args[index+1]){root=args[++index];continue;}
    if(arg==='--port'&&/^\d{1,5}$/.test(args[index+1]||'')){port=Number(args[++index]);continue;}
    if(previewFlags.has(arg)&&args[index+1]&&!args[index+1].startsWith('--')&&!previewArgs.has(arg)){
      previewArgs.set(arg,args[++index]);continue;
    }
    throw Error('参数无效；使用 --help 查看用法。');
  }
  if((!root&&!demo)||(root&&demo))throw Error('请指定 --root 或 --demo，两者只选一个。');
  if(demo&&localHtmlPreview)throw Error('--local-html-preview 仅适用于已有实例。');
  if(port!==undefined&&(port<0||port>65535))throw Error('端口须为 0 到 65535。');
  try{await access(new URL('../../../.build/webchat/index.html',import.meta.url));}catch{throw Error('缺少 Webchat 构建产物，请执行源码根 install.sh。');}
  let sources;
  if(demo){sources=createDemoSources();port??=9840;}
  else{
    const config=createConfigLoader(root),instance=loadInstanceAccess(config.root,'webchat'),token=instance.token;
    const attachmentSubject=webInputSubject(config.instanceId,token),catalog=createCatalog(config.root,{attachmentSubject});port??=instance.port;
    const validateAttachmentSource=()=>{
      if(loadInstanceAccess(config.root,'webchat').token!==token)throw Object.assign(new Error('本机访问码已变更，请重新启动 Webchat 后登录。'),{code:'WEBCHAT_SOURCE_CHANGED',status:403});
    };
    try{sources={catalog,sender:createBrokerClient({loadConfig:config.load,acpSubject:attachmentSubject,validateAcpSubject:validateAttachmentSource}),instanceId:config.instanceId,instanceName:config.load().instance_name,token,attachmentStore:createWebInputStore(config.root),attachmentSubject,validateAttachmentSource};}
    catch(error){catalog.close();throw error;}
  }
  if(previewArgs.size){
    try{
      const domain=previewArgs.get('--preview-domain'),portText=previewArgs.get('--preview-port')||'',
        certPath=previewArgs.get('--preview-cert')||'',keyPath=previewArgs.get('--preview-key')||'';
      if(demo||previewArgs.size!==previewFlags.size||!/^\d{1,5}$/.test(portText)||!Number(portText)||!isAbsolute(certPath)||!isAbsolute(keyPath))throw Error();
      const [cert,key]=await Promise.all([readFile(certPath),readFile(keyPath)]);
      preview=createHtmlPreview({catalog:sources.catalog,domain,cert,key,port:Number(portText)});
      await preview.start();
    }catch{
      await preview?.close().catch(()=>{});preview=undefined;
      process.stderr.write('Webchat: 独立 HTTPS 预览未启动。请检查专用站点、证书和端口配置。\n');
    }
  }
  webchat=createWebchatServer({...sources,preview,localHtmlPreview});
  await new Promise((resolve,reject)=>{webchat.server.once('error',reject);webchat.server.listen(port,'127.0.0.1',resolve);});
  const address=webchat.server.address();
  const loginLink=demo||(address.address==='127.0.0.1'&&await launcherAllowsLoginLink(loginFd)&&isatty(1));
  // Keep punctuation outside the URL's unreserved set encoded for terminal link detection.
  const fragment=loginLink?'#token='+encodeURIComponent(webchat.token).replace(/[!'()*]/g,char=>'%'+char.charCodeAt(0).toString(16).toUpperCase()):'';
  const url=`http://127.0.0.1:${address.port}/${fragment}`;
  process.stdout.write(`Bernard Webchat 0.1.0 — 实例：${webchat.instanceName} · ${demo?'合成预览':'唯一 main 聊天'}\nLocal: ${url}\n${loginLink?'':'访问码：运行根 config/.env 的 BERNARD_WEBCHAT_TOKEN（不在终端输出）。\n'}`);
  let stopping=false;
  const stop=async()=>{if(stopping)return;stopping=true;await webchat.close();};
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
}catch(error){
  process.stderr.write(`Webchat: ${error.code==='EADDRINUSE'?'端口已被占用，请通过 --port 选择其它端口。':['WEBCHAT_CONFIG_UNAVAILABLE','INSTANCE_TOKEN_CONFIG_INVALID'].includes(error.code)?error.message:error.code?'无法启动，请检查运行根、接入配置和依赖。':error.message}\n`);
  await webchat?.close().catch(()=>{});process.exitCode=1;
}
