#!/usr/bin/env node
import {access} from 'node:fs/promises';
import {createCatalog} from '../lib/catalog.mjs';
import {createConfigLoader} from '../lib/config.mjs';
import {createBrokerClient} from '../lib/broker-client.mjs';
import {createWebchatServer} from '../lib/server.mjs';
import {createDemoSources} from '../lib/demo.mjs';
import {loadInstanceAccess} from '../../lib/instance-token.mjs';

const help=`Bernard Webchat 0.1.0 — 独立聊天界面

用法：
  npm run webchat -- --root /absolute/run-directory [--port 端口]
  npm run webchat -- --demo [--port 9840]

明确指定已有实例运行根；仅监听 127.0.0.1。
访问码和端口取自运行根 config/.env 的 BERNARD_WEBCHAT_TOKEN、BERNARD_WEBCHAT_PORT（默认 9840），由 start.sh --init 新建配置时生成；--port 优先于配置。
终端仅显示访问地址；Ctrl+C 仅停止 Webchat。
--demo 使用合成消息，不读取实例或调用模型。
页面由根 install.sh 构建，运行实例须已由更新后的 start.sh 准备并启动。
`;
let webchat;
try{
  const args=process.argv.slice(2);let root,port,demo=false;
  for(let index=0;index<args.length;index++){
    const arg=args[index];
    if(arg==='--help'||arg==='-h'){process.stdout.write(help);process.exit(0);}
    if(arg==='--demo'){demo=true;continue;}
    if(arg==='--root'&&args[index+1]){root=args[++index];continue;}
    if(arg==='--port'&&/^\d{1,5}$/.test(args[index+1]||'')){port=Number(args[++index]);continue;}
    throw Error('参数无效；使用 --help 查看用法。');
  }
  if((!root&&!demo)||(root&&demo))throw Error('请指定 --root 或 --demo，两者只选一个。');
  if(port!==undefined&&(port<0||port>65535))throw Error('端口须为 0 到 65535。');
  try{await access(new URL('../../../.build/webchat/index.html',import.meta.url));}catch{throw Error('缺少 Webchat 构建产物，请执行源码根 install.sh。');}
  let sources;
  if(demo){sources=createDemoSources();port??=9840;}
  else{
    const config=createConfigLoader(root),instance=loadInstanceAccess(config.root,'webchat'),token=instance.token,catalog=createCatalog(config.root);port??=instance.port;
    try{sources={catalog,sender:createBrokerClient({loadConfig:config.load}),instanceId:config.instanceId,token};}
    catch(error){catalog.close();throw error;}
  }
  webchat=createWebchatServer(sources);
  await new Promise((resolve,reject)=>{webchat.server.once('error',reject);webchat.server.listen(port,'127.0.0.1',resolve);});
  const url=`http://127.0.0.1:${webchat.server.address().port}/${demo?'#token='+encodeURIComponent(webchat.token):''}`;
  process.stdout.write(`Bernard Webchat 0.1.0 · ${demo?'合成预览':'唯一 main 聊天'}\nLocal: ${url}\n${demo?'':'访问码：运行根 config/.env 的 BERNARD_WEBCHAT_TOKEN（不在终端输出）。\n'}`);
  let stopping=false;
  const stop=async()=>{if(stopping)return;stopping=true;await webchat.close();};
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
}catch(error){
  process.stderr.write(`Webchat: ${error.code==='EADDRINUSE'?'端口已被占用，请通过 --port 选择其它端口。':['WEBCHAT_CONFIG_UNAVAILABLE','INSTANCE_TOKEN_CONFIG_INVALID'].includes(error.code)?error.message:error.code?'无法启动，请检查运行根、接入配置和依赖。':error.message}\n`);
  await webchat?.close().catch(()=>{});process.exitCode=1;
}
