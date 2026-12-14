import {readFileSync,realpathSync,statSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {loadInstanceAccess} from '../../lib/instance-token.mjs';
import {webInputSubject} from '../../../core/agent/runtime/webchat-attachments.mjs';
import {normalizeInstanceName} from '../../lib/instance-name.mjs';

const invalid=()=>Object.assign(new Error('Webchat 接入配置不可用；请由使用者通过更新后的 start.sh 正常启动该实例。'),{code:'WEBCHAT_CONFIG_UNAVAILABLE'});
function instanceIdentity(instanceRoot){
  let root,identity;
  try{
    root=realpathSync(resolve(instanceRoot));
    identity=statSync(join(root,'.bernard/agent/tasks.sqlite'));
    if(!identity.isFile())throw invalid();
  }catch{throw invalid();}
  const instanceId=createHash('sha256').update(JSON.stringify([root,identity.dev,identity.ino,identity.birthtimeMs])).digest('hex').slice(0,32);
  return {root,instanceId};
}

export function createAttachmentAuthority(instanceRoot){
  const {root,instanceId}=instanceIdentity(instanceRoot);
  return ()=>{
    try{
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
  const {root,instanceId}=instanceIdentity(instanceRoot);
  const filename=join(root,'.bernard/config/webchat.json'),brokerSocket=join(root,'.bernard/agent/broker.sock');
  function load(){
    try{
      const config=JSON.parse(readFileSync(filename,'utf8'));
      if(config.version!==1||config.root!==root||config.project!=='bernard'||config.channel!=='webchat:bernard'
        ||normalizeInstanceName(config.instance_name,{missingDefault:false})!==config.instance_name
        ||config.broker_socket!==brokerSocket||typeof config.ingress_token!=='string'||config.ingress_token.length<24||config.ingress_token.length>256)throw invalid();
      return config;
    }catch{throw invalid();}
  }
  load();
  return {root,load,instanceId};
}
