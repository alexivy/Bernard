import {lstatSync,readFileSync,realpathSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';

const invalid=()=>Object.assign(new Error('Webchat 接入配置不可用；请由使用者通过更新后的 start.sh 正常启动该实例。'),{code:'WEBCHAT_CONFIG_UNAVAILABLE'});
export function createConfigLoader(instanceRoot){
  let root;
  try{const requested=resolve(instanceRoot);root=realpathSync(requested);if(lstatSync(requested).isSymbolicLink())throw invalid();}catch{throw invalid();}
  const filename=join(root,'.bernard/config/webchat.json'),brokerSocket=join(root,'.bernard/agent/broker.sock');
  const database=join(root,'.bernard/agent/tasks.sqlite');
  let identity;
  try{identity=lstatSync(database);if(identity.isSymbolicLink()||!identity.isFile()||identity.nlink!==1)throw invalid();}catch{throw invalid();}
  function load(){
    try{
      for(const part of ['.bernard','.bernard/config','.bernard/agent']){
        const target=join(root,part),info=lstatSync(target);
        if(!info.isDirectory()||info.isSymbolicLink()||realpathSync(target)!==target)throw invalid();
      }
      const info=lstatSync(filename);
      if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1||(info.mode&0o077)!==0||info.size>16384)throw invalid();
      const config=JSON.parse(readFileSync(filename,'utf8'));
      const current=lstatSync(database);
      if(current.isSymbolicLink()||!current.isFile()||current.nlink!==1||current.dev!==identity.dev||current.ino!==identity.ino||current.birthtimeMs!==identity.birthtimeMs)throw invalid();
      try{const socket=lstatSync(brokerSocket);if(socket.isSymbolicLink()||!socket.isSocket())throw invalid();}
      catch(error){if(error.code!=='ENOENT')throw error;}
      if(config.version!==1||config.root!==root||config.project!=='bernard'||config.channel!=='webchat:bernard'
        ||config.broker_socket!==brokerSocket||typeof config.ingress_token!=='string'||config.ingress_token.length<24||config.ingress_token.length>256)throw invalid();
      return config;
    }catch{throw invalid();}
  }
  load();
  const instanceId=createHash('sha256').update(JSON.stringify([root,identity.dev,identity.ino,identity.birthtimeMs])).digest('hex').slice(0,32);
  return {root,load,instanceId};
}
