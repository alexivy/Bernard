import {readFileSync,mkdirSync,writeFileSync,renameSync,chmodSync,existsSync,readdirSync,realpathSync,openSync,readSync,closeSync} from 'node:fs';
import {join,relative,isAbsolute} from 'node:path';
import {createHash} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {MainPi,type MainPiObservation} from './main-pi.ts';
import {MainIngress,connectDelivery,type MainNotice} from './main-ingress.ts';
import type {HostActivity} from './host-activity.ts';
import {createAttachmentAuthority} from '../../../connect/webchat/lib/config.mjs';
import {createMainTelemetry} from './main-telemetry.ts';
import {applyNodeLLMProxyEnv} from '../../dependencies/model-proxy.mjs';

/** Adopt only the exact main referenced by Connect's persisted owner binding.
 * Never choose a session by modification time or read conversation bodies. */
export function previousMainSession(cwd:string,owner:string):string|undefined{
 const data=join(cwd,'.bernard/connect'),name='bernard_'+createHash('sha256').update(cwd).digest('hex').slice(0,8);
 const snapshot=[join(data,name+'.json'),join(data,name+'.sessions.json'),join(data,'sessions',name+'.json')].find(existsSync);
 if(!snapshot)return;
 const within=(path:string)=>{const rel=relative(realpathSync(cwd),realpathSync(path));if(rel==='..'||rel.startsWith('../')||isAbsolute(rel))throw Error('previous_main_reference_outside_instance');};
 within(snapshot);
 const state=JSON.parse(readFileSync(snapshot,'utf8'));
 const active=state.sessions?.[state.active_session?.[owner]],id=active?.agent_session_id;
 if(!id||id==='__continue__')return;
 if(typeof id!=='string'||!/^[0-9a-f-]{36}$/i.test(id))throw Error('previous_main_reference_invalid');
 const directory=join(cwd,'.bernard/pi/sessions'),matches:string[]=[];
 const visit=(folder:string)=>{if(!existsSync(folder))return;for(const entry of readdirSync(folder,{withFileTypes:true})){
  const path=join(folder,entry.name);
  if(entry.isDirectory())visit(path);else if(entry.isFile()&&entry.name.endsWith('_'+id+'.jsonl'))matches.push(path);
 }};
 visit(directory);
 if(matches.length!==1)throw Error('previous_main_session_unavailable');
 const file=matches[0];within(file);
 const fd=openSync(file,'r'),buffer=Buffer.alloc(8192);let header;
 try{const size=readSync(fd,buffer,0,buffer.length,0);header=JSON.parse(buffer.subarray(0,size).toString('utf8').split('\n')[0]);}finally{closeSync(fd);}
 if(header.type!=='session'||header.id!==id)throw Error('previous_main_session_mismatch');
 return file;
}

export function writeMainObservation(event:MainPiObservation,write:(line:string)=>unknown=line=>process.stderr.write(line)){
 try{write(JSON.stringify(event)+'\n');}catch{}
}

export function scopedPreviousMainSession(cwd:string,owner:string):string|undefined{
 const file=previousMainSession(cwd,owner);if(!file)return;
 const fd=openSync(file,'r'),buffer=Buffer.alloc(64*1024);let carry='';
 try{for(;;){const size=readSync(fd,buffer,0,buffer.length,null);if(!size)break;const text=carry+buffer.subarray(0,size).toString('utf8');if(/bernard-main-private-turn|"type"\s*:\s*"image"/.test(text))return;carry=text.slice(-128);}}
 finally{closeSync(fd);}
 return file;
}
function nativeSessionId(file:string){
 const fd=openSync(file,'r'),buffer=Buffer.alloc(8192);try{const size=readSync(fd,buffer,0,buffer.length,0);return String(JSON.parse(buffer.subarray(0,size).toString('utf8').split('\n')[0]).id);}finally{closeSync(fd);}
}

export type UpstreamMainHooks={
 onApproved?:(turnId:string,routeChannel:string,finalText:string,isReview:boolean)=>void;
 onReview?:(turnId:string,routeChannel:string,taskId?:string)=>{work_id:string}|undefined;
 onFailed?:(turnId:string,routeChannel:string,error:string)=>void;
};
/** Only process assembly lives here; Router and branch policy are unchanged. */
export function createMainService(db:DatabaseSync,state:string,current:(notice:MainNotice,approved?:boolean)=>boolean,hostActivity?:HostActivity,upstreamHooks?:UpstreamMainHooks){
 const filename=process.env.BERNARD_MAIN_CONFIG;if(!filename)return;
 const token=process.env.BERNARD_MAIN_INGRESS_TOKEN;
 delete process.env.BERNARD_MAIN_INGRESS_TOKEN;
 if(!token||token.length<24)throw Error('main_ingress_capability_required');
 const config=JSON.parse(readFileSync(filename,'utf8'));
 const directory=join(state,'main');mkdirSync(directory,{recursive:true,mode:0o700});chmodSync(directory,0o700);
 const turn=join(directory,'turn.json'),conversation='unique-main:'+config.project;
 const baseEnv:NodeJS.ProcessEnv={...process.env,...config.env,BERNARD_ROLE:'front',BERNARD_MAIN_HOST:'broker',CC_PROJECT:config.project,CC_SESSION_KEY:config.routes[0]?.origin||'internal:main',
  BERNARD_CONNECT_TURN_CONTEXT:turn,BERNARD_CONNECT_CONVERSATION_KEY:conversation,BERNARD_CONNECT_TURN_HELPER:config.turn_helper,
  BERNARD_RUN_ROOT:config.cwd};
 for(const name of ['BERNARD_BRANCH_ID','BERNARD_MAIN_HISTORY_TOKEN','BERNARD_MAIN_VISIBLE_HISTORY','BERNARD_MAIN_HISTORY_SCOPE'])delete baseEnv[name];
 const env=applyNodeLLMProxyEnv(baseEnv);
 const routeScope=(origin:string)=>'route:'+createHash('sha256').update(origin).digest('hex');
 const telemetry=createMainTelemetry(join(state));
 const runner=new MainPi({command:config.command,cwd:config.cwd,env:telemetry?{...env,BERNARD_MAIN_TELEMETRY:'1'}:env,activity:hostActivity,observe:writeMainObservation,...(telemetry?{telemetryLine:(line:string)=>telemetry.childLine(line)}:{}),
  resume:scope=>{
   const found=db.prepare('SELECT session_file FROM main_sessions WHERE scope=?').get(scope);if(found?.session_file)return String(found.session_file);
   if(scope!==routeScope(config.previous_owner_route||'')||config.previous_owner_route==='webchat:bernard')return;
   const file=scopedPreviousMainSession(config.cwd,config.previous_owner_route);if(!file)return;
   db.prepare('INSERT OR IGNORE INTO main_sessions(scope,session_file,session_id) VALUES(?,?,?)').run(scope,file,nativeSessionId(file));return file;
  },
  select:scope=>{
   const found=db.prepare('SELECT session_file,session_id FROM main_sessions WHERE scope=?').get(scope);
   if(found)db.prepare('INSERT INTO main_state(id,session_file,session_id) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET session_file=excluded.session_file,session_id=excluded.session_id').run(found.session_file,found.session_id);
   else db.prepare('DELETE FROM main_state WHERE id=1').run();
  },
  save:(scope,value)=>{if(value.sessionFile&&value.sessionId){
   db.prepare('INSERT INTO main_sessions(scope,session_file,session_id) VALUES(?,?,?) ON CONFLICT(scope) DO UPDATE SET session_file=excluded.session_file,session_id=excluded.session_id').run(scope,value.sessionFile,value.sessionId);
   db.prepare('INSERT INTO main_state(id,session_file,session_id) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET session_file=excluded.session_file,session_id=excluded.session_id').run(value.sessionFile,value.sessionId);
  }},
 });
 const webInput=config.routes.some((route:any)=>route.channel==='webchat:bernard'&&route.delivery==='catalog')
  ?{authority:createAttachmentAuthority(config.cwd)}:undefined;
 const ingress=new MainIngress({telemetry,hostActivity,db,token,activity:process.env.BERNARD_WEBCHAT_ACTIVITY!=='0',root:config.cwd,attachmentRoot:join(directory,'attachments'),project:config.project,routes:config.routes,runner,current,webInput,onUpstreamApproved:upstreamHooks?.onApproved,onUpstreamReview:upstreamHooks?.onReview,onUpstreamFailed:upstreamHooks?.onFailed,steer:process.env.BERNARD_MAIN_STEER!=='0',
  validatePrompt:id=>{
   const control=JSON.parse(readFileSync(turn,'utf8')),ack=JSON.parse(readFileSync(turn+'.prompt.ack','utf8')),source=JSON.parse(readFileSync(turn+'.bernard.ack','utf8'));
   return {ok:ack.ok===true&&!!ack.session_id&&!!ack.native_turn_id&&control.execution.id===id&&ack.context_id===id&&ack.turn_id===control.turn_id&&source.turn_id===id&&source.conversation===conversation&&source.channel===control.channel,session_id:ack.session_id,turn_id:ack.native_turn_id};
  },
  prepare:(route,prompt,binding)=>{
   const bytes=Buffer.from(prompt),payload={version:1,conversation,channel:route.origin,project:config.project,allowed_routes:[...ingress.allowedRouteOrigins(),'internal:main'],turn_id:binding.id,mode:binding.mode,execution:binding.execution,history_scope:binding.historyScope,reading_reference:binding.readingReference,scheduled:binding.scheduled,upstream:binding.upstream,notifications:ingress.notificationContext(binding.id),reply_control:{required:true,input_version:1,parentBound:binding.parentBound},created_ms:Date.now(),prompt_bytes:bytes.length,prompt_sha256:createHash('sha256').update(bytes).digest('hex')};
   const temp=turn+'.new';writeFileSync(temp,JSON.stringify(payload),{mode:0o600});renameSync(temp,turn);
  },deliver:connectDelivery(config.connect_socket,config.project)});
 db.exec('CREATE TABLE IF NOT EXISTS main_sessions(scope TEXT PRIMARY KEY,session_file TEXT NOT NULL,session_id TEXT NOT NULL)');
 return ingress;
}
