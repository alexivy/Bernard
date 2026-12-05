import {lstatSync,readFileSync,realpathSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {loadInstanceAccess} from '../../lib/instance-token.mjs';
import {webInputSubject} from '../../../core/agent/runtime/webchat-attachments.mjs';
import {normalizeInstanceName} from '../../lib/instance-name.mjs';

const invalid=()=>Object.assign(new Error('Webchat 接入配置不可用；请由使用者通过更新后的 start.sh 正常启动该实例。'),{code:'WEBCHAT_CONFIG_UNAVAILABLE'});
function instanceIdentity(instanceRoot){
  let root;
  try{const requested=resolve(instanceRoot);root=realpathSync(requested);if(lstatSync(requested).isSymbolicLink())throw invalid();}catch{throw invalid();}
  const database=join(root,'.bernard/agent/tasks.sqlite');
  let identity;
  try{identity=lstatSync(database);if(identity.isSymbolicLink()||!identity.isFile()||identity.nlink!==1)throw invalid();}catch{throw invalid();}
  function checkIdentity(){
    const current=lstatSync(database);
    if(current.isSymbolicLink()||!current.isFile()||current.nlink!==1||current.dev!==identity.dev||current.ino!==identity.ino||current.birthtimeMs!==identity.birthtimeMs)throw invalid();
  }
  const instanceId=createHash('sha256').update(JSON.stringify([root,identity.dev,identity.ino,identity.birthtimeMs])).digest('hex').slice(0,32);
  return {root,instanceId,checkIdentity};
}

export function createAttachmentAuthority(instanceRoot){
  const {root,instanceId,checkIdentity}=instanceIdentity(instanceRoot);
  return ()=>{
    try{
      checkIdentity();
      const {token}=loadInstanceAccess(root,'webchat');
      return {subject:webInputSubject(instanceId,token)};
    }catch{return undefined;}
  };
}

export function createAttachmentSubject(instanceRoot){
  const authority=createAttachmentAuthority(instanceRoot);
  return ()=>authority()?.subject;
}

export function createConfigLoader(instanceRoot){
  const {root,instanceId,checkIdentity}=instanceIdentity(instanceRoot);
  const filename=join(root,'.bernard/config/webchat.json'),brokerSocket=join(root,'.bernard/agent/broker.sock');
  function load(){
    try{
      for(const part of ['.bernard','.bernard/config','.bernard/agent']){
        const target=join(root,part),info=lstatSync(target);
        if(!info.isDirectory()||info.isSymbolicLink()||realpathSync(target)!==target)throw invalid();
      }
      const info=lstatSync(filename);
      if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1||(info.mode&0o077)!==0||info.size>16384)throw invalid();
      const config=JSON.parse(readFileSync(filename,'utf8'));
      checkIdentity();
      try{const socket=lstatSync(brokerSocket);if(socket.isSymbolicLink()||!socket.isSocket())throw invalid();}
      catch(error){if(error.code!=='ENOENT')throw error;}
      if(config.version!==1||config.root!==root||config.project!=='bernard'||config.channel!=='webchat:bernard'
        ||normalizeInstanceName(config.instance_name,{missingDefault:false})!==config.instance_name
        ||config.broker_socket!==brokerSocket||typeof config.ingress_token!=='string'||config.ingress_token.length<24||config.ingress_token.length>256)throw invalid();
      return config;
    }catch{throw invalid();}
  }
  load();
  return {root,load,instanceId};
}
