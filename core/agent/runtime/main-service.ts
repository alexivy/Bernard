import {readFileSync,mkdirSync,writeFileSync,renameSync,chmodSync,existsSync,readdirSync,realpathSync,openSync,readSync,closeSync} from 'node:fs';
import {join,relative,isAbsolute} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {MainPi} from './main-pi.ts';
import {MainIngress,connectDelivery,type MainIHubManager,type MainNotice} from './main-ingress.ts';
import {historyPolicy} from './visible-history-scope.ts';
import type {HostActivity} from './host-activity.ts';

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

/** Only process assembly lives here; Router and branch policy are unchanged. */
export function createMainService(db:DatabaseSync,state:string,current:(notice:MainNotice,approved?:boolean)=>boolean,ihubManager?:MainIHubManager,hostActivity?:HostActivity){
 const filename=process.env.BERNARD_MAIN_CONFIG;if(!filename)return;
 const token=process.env.BERNARD_MAIN_INGRESS_TOKEN;
 delete process.env.BERNARD_MAIN_INGRESS_TOKEN;
 if(!token||token.length<24)throw Error('main_ingress_capability_required');
 const config=JSON.parse(readFileSync(filename,'utf8'));
 const history=historyPolicy(config.history,config.routes);
 const directory=join(state,'main');mkdirSync(directory,{recursive:true,mode:0o700});chmodSync(directory,0o700);
 const turn=join(directory,'turn.json'),conversation='unique-main:'+config.project;
 const env:NodeJS.ProcessEnv={...process.env,...config.env,BERNARD_ROLE:'front',CC_PROJECT:config.project,CC_SESSION_KEY:config.routes[0].origin,
  BERNARD_CONNECT_TURN_CONTEXT:turn,BERNARD_CONNECT_CONVERSATION_KEY:conversation,BERNARD_CONNECT_TURN_HELPER:config.turn_helper,
  BERNARD_MAIN_HISTORY_TOKEN:'',BERNARD_RUN_ROOT:config.cwd,BERNARD_IHUB_ROOT_MANAGER:ihubManager?'1':'0',
  // [CC] Absent explicit policy stays closed; routes alone never grant history access.
  BERNARD_MAIN_VISIBLE_HISTORY:history?'ledger-v1':'',BERNARD_MAIN_HISTORY_SCOPE:history?JSON.stringify(history):''};
delete env.BERNARD_BRANCH_ID;
 // The frontend capability was removed before constructing the main or branch
 // child environments. Only the launcher/Connect retain it.
 const runner=new MainPi({command:config.command,cwd:config.cwd,env,activity:hostActivity,
  resume:()=>{const row=db.prepare('SELECT session_file FROM main_state WHERE id=1').get();return row?.session_file?String(row.session_file):previousMainSession(config.cwd,config.previous_owner_route);},
  save:value=>{if(value.sessionFile&&value.sessionId)db.prepare('INSERT INTO main_state(id,session_file,session_id) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET session_file=excluded.session_file,session_id=excluded.session_id').run(value.sessionFile,value.sessionId);},
 });
 const preview=process.env.BERNARD_WEBCHAT_REPLY_PREVIEW!=='0'&&process.env.BERNARD_WEBCHAT_REPLY_PREVIEW!=='false';
 const ingress=new MainIngress({hostActivity,db,token,preview,history,activity:process.env.BERNARD_WEBCHAT_ACTIVITY!=='0',root:config.cwd,attachmentRoot:join(directory,'attachments'),project:config.project,routes:config.routes,runner,current,ihubManager,steer:process.env.BERNARD_MAIN_STEER!=='0',
  validatePrompt:id=>{
   const control=JSON.parse(readFileSync(turn,'utf8')),ack=JSON.parse(readFileSync(turn+'.prompt.ack','utf8')),source=JSON.parse(readFileSync(turn+'.bernard.ack','utf8'));
   return {ok:ack.ok===true&&!!ack.session_id&&!!ack.native_turn_id&&control.execution.id===id&&ack.context_id===id&&ack.turn_id===control.turn_id&&source.turn_id===id&&source.conversation===conversation&&source.channel===control.channel,session_id:ack.session_id,turn_id:ack.native_turn_id};
  },
  prepare:(route,prompt,binding)=>{
   const bytes=Buffer.from(prompt),payload={version:1,conversation,channel:route.origin,project:config.project,allowed_routes:[...config.routes.map((r:any)=>r.origin),'internal:main'],turn_id:binding.id,mode:binding.mode,execution:binding.execution,scheduled:binding.scheduled,ihub_manager:binding.ihubManager,notifications:ingress.notificationContext(binding.id),reply_preview:{enabled:preview&&binding.mode==='user'&&!binding.scheduled&&route.channel==='webchat:bernard'&&route.delivery==='catalog',input_version:1},created_ms:Date.now(),prompt_bytes:bytes.length,prompt_sha256:createHash('sha256').update(bytes).digest('hex')};
   const temp=turn+'.new';writeFileSync(temp,JSON.stringify(payload),{mode:0o600});renameSync(temp,turn);
  },deliver:connectDelivery(config.connect_socket,config.project)});
 return ingress;
}
