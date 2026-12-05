#!/usr/bin/env node
import {Socket} from 'node:net';
import {isatty} from 'node:tty';
import {createObserverServer} from '../lib/server.mjs';
import {createDemoSources} from '../lib/demo.mjs';
import {loadInstanceAccess} from '../../lib/instance-token.mjs';
import {loadInstanceName} from '../../lib/instance-name.mjs';

const help=`Bernard Observer 0.1.0 — 本机只读过程观察台

用法：
  node connect/observer/bin/observer.mjs --root /absolute/run-directory [--port 端口]
  node connect/observer/bin/observer.mjs --demo [--port 9830]

明确指定 Bernard 运行根，查看分支原生会话、Broker / Router 链路、Main 处理和当前记忆。
只监听 127.0.0.1；访问码、端口及可选发布地址取自运行根 config/.env 的 BERNARD_OBSERVER_TOKEN、BERNARD_OBSERVER_PORT（默认 9830）、BERNARD_OBSERVER_ORIGIN。
访问码由 start.sh --init 新建配置时生成；--port 优先于配置。Ctrl+C 停止观察台。
--demo 使用合成数据，不读取实例。无需额外构建。
`;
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

let observer;
try{
  const args=process.argv.slice(2);let root,port,loginFd,demo=false;
  for(let i=0;i<args.length;i++){
    if(args[i]==='--help'||args[i]==='-h'){process.stdout.write(help);process.exit(0);}
    if(args[i]==='--demo'){demo=true;continue;}
    if(args[i]==='--launcher-login-fd'&&loginFd===undefined&&/^\d{1,9}$/.test(args[i+1]||'')&&Number(args[i+1])>=3){loginFd=Number(args[++i]);continue;}
    if(args[i]==='--root'&&args[i+1]){root=args[++i];continue;}
    if(args[i]==='--port'&&args[i+1]&&/^\d{1,5}$/.test(args[i+1])){port=Number(args[++i]);continue;}
    throw Error('参数无效；使用 --help 查看用法。');
  }
  if(port!==undefined&&(!Number.isInteger(port)||port<0||port>65535))throw Error('端口须为 0 到 65535。');
  if((!root&&!demo)||(root&&demo))throw Error('请指定 --root 或 --demo，两者只选一个。');
  const access=demo?{token:undefined,port:9830}:loadInstanceAccess(root,'observer'),token=access.token;port??=access.port;
  const instanceName=demo?undefined:loadInstanceName(root);
  observer=createObserverServer({root,token,instanceName,demo,advertisedOrigin:access.advertisedOrigin,...(demo?createDemoSources():{})});
  await new Promise((resolve,reject)=>{observer.server.once('error',reject);observer.server.listen(port,'127.0.0.1',resolve);});
  let stopping=false;
  const stop=async()=>{if(stopping)return;stopping=true;await observer.close();};
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
  const address=observer.server.address(),endpoint=observer.endpoint;
  const loginLink=demo||(address.address==='127.0.0.1'&&await launcherAllowsLoginLink(loginFd)&&isatty(1));
  if(!stopping){
    const fragment=loginLink?'#token='+encodeURIComponent(observer.token).replace(/[!'()*]/g,char=>'%'+char.charCodeAt(0).toString(16).toUpperCase()):'';
    process.stdout.write(`Bernard Observer 0.1.0 — 实例：${observer.instanceName} · ${demo?'合成预览':'只读历史'}\nLocal: ${endpoint.url}${fragment}\n${loginLink?'':'访问码：运行根 config/.env 的 BERNARD_OBSERVER_TOKEN（不在终端输出）。\n'}`);
  }
}catch(error){
  process.stderr.write(`Observer: ${error.code==='EADDRINUSE'?'端口已被占用，请通过 --port 选择其它端口。':['INSTANCE_TOKEN_CONFIG_INVALID','INSTANCE_NAME_CONFIG_INVALID'].includes(error.code)?error.message:error.code?`无法启动（${error.code}）；请检查运行根和依赖。`:error.message}\n`);
  await observer?.close().catch(()=>{});process.exitCode=1;
}
