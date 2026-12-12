import {execFile} from 'node:child_process';
import {existsSync,lstatSync,readdirSync,readFileSync,realpathSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {promisify} from 'node:util';

const execFileAsync=promisify(execFile);

export const PROFILE_SWITCH_EXIT_CODE=75;
export const BASE_PROFILE='base';
const PROFILE_NAME=/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export type ProfileCommand=
 |{kind:'list'}
 |{kind:'switch';target:string;force:boolean}
 |{kind:'invalid';message:string};

export type ProfileSwitchContext={
 requestId:string;
 route:string;
 webSubject?:string;
};

export type ProfileCommandResult={
 reply:string;
 triggerReload:boolean;
};

export type ProfileSwitchOutcomeNotice={
 requestId:string;
 route:string;
 webSubject?:string;
 text:string;
};

export function parseProfileCommand(text:string):ProfileCommand|undefined{
 const trimmed=text.trim();
 if(trimmed!=='/profile'&&!/^\/profile(?:\s|$)/.test(trimmed))return undefined;
 const tokens=trimmed.split(/\s+/).slice(1);
 if(tokens.length===0)return {kind:'list'};
 if(tokens.length===1&&(tokens[0]==='list'||tokens[0]==='status'))return {kind:'list'};
 let force=false;
 let target:string|undefined;
 for(const token of tokens){
  if(token==='--force'||token==='-f'){force=true;continue;}
  if(token.startsWith('-'))return {kind:'invalid',message:'用法：/profile [list | <配置名> [--force]]'};
  if(target!==undefined)return {kind:'invalid',message:'用法：/profile [list | <配置名> [--force]]'};
  target=token;
 }
 if(!target)return {kind:'invalid',message:'用法：/profile [list | <配置名> [--force]]'};
 if(!PROFILE_NAME.test(target))return {kind:'invalid',message:'配置预设名称无效（仅允许字母、数字、点、下划线、连字符，1-64 字符）。'};
 return {kind:'switch',target,force};
}

function readSafeJson(filename:string,maxBytes=65536):Record<string,any>|undefined{
 if(!existsSync(filename))return undefined;
 try{
  const info=lstatSync(filename);
  if(info.isSymbolicLink()||!info.isFile()||info.nlink!==1||info.size>maxBytes)return undefined;
  const parsed=JSON.parse(readFileSync(filename,'utf8'));
  return parsed&&typeof parsed==='object'&&!Array.isArray(parsed)?parsed:undefined;
 }catch{return undefined;}
}

function writeAtomicJson(filename:string,value:unknown){
 const tmp=filename+'.new';
 writeFileSync(tmp,JSON.stringify(value,null,2)+'\n',{mode:0o600});
 renameSync(tmp,filename);
}

function scanProfilesOnDisk(root:string):string[]{
 const names=[BASE_PROFILE];
 const dir=join(root,'config','profiles');
 if(!existsSync(dir))return names;
 try{
  const info=lstatSync(dir);
  if(info.isSymbolicLink()||!info.isDirectory())return names;
  for(const entry of readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
   if(entry.name===BASE_PROFILE||!PROFILE_NAME.test(entry.name))continue;
   const full=join(dir,entry.name);
   try{
    const sub=lstatSync(full);
    if(!sub.isSymbolicLink()&&sub.isDirectory())names.push(entry.name);
   }catch{}
  }
 }catch{}
 return names;
}

function profileExistsOnDisk(root:string,name:string):boolean{
 if(name===BASE_PROFILE)return true;
 if(!PROFILE_NAME.test(name))return false;
 const dir=join(root,'config','profiles',name);
 if(!existsSync(dir))return false;
 try{
  const parent=join(root,'config','profiles');
  if(lstatSync(parent).isSymbolicLink()||realpathSync(parent)!==parent)return false;
  const info=lstatSync(dir);
  return !info.isSymbolicLink()&&info.isDirectory()&&realpathSync(dir)===dir;
 }catch{return false;}
}

function readCurrentProfileName(root:string,state:string):string{
 const fromEnv=process.env.BERNARD_ACTIVE_PROFILE?.trim();
 if(fromEnv&&PROFILE_NAME.test(fromEnv))return fromEnv;
 const projected=readSafeJson(join(state,'active-profile.json'));
 if(typeof projected?.active_profile==='string'&&PROFILE_NAME.test(projected.active_profile))return projected.active_profile;
 const file=join(root,'config','active-profile');
 if(existsSync(file)){
  try{
   const info=lstatSync(file);
   if(!info.isSymbolicLink()&&info.isFile()&&info.size<=256){
    const raw=readFileSync(file,'utf8').trim();
    if(raw&&PROFILE_NAME.test(raw))return raw;
   }
  }catch{}
 }
 return BASE_PROFILE;
}

function launcherManaged(root:string):boolean{
 const data=readSafeJson(join(root,'.bernard','launcher.json'),16384);
 const pid=typeof data?.pid==='number'?data.pid:NaN;
 if(!Number.isInteger(pid)||pid<=0)return false;
 try{process.kill(pid,0);return true;}catch{return false;}
}

function formatSummaryLines(summary:Record<string,any>|undefined):string[]{
 if(!summary)return [];
 const lines:string[]=[];
 if(typeof summary.main_model==='string'&&summary.main_model){
  const api=typeof summary.main_api==='string'&&summary.main_api?summary.main_api:'';
  const thinking=typeof summary.main_thinking==='string'&&summary.main_thinking?`thinking=${summary.main_thinking}`:'';
  const detail=[api,thinking].filter(Boolean).join(', ');
  lines.push(`- main：${summary.main_model}${detail?` (${detail})`:''}`);
 }
 if(typeof summary.default_executor==='string'&&summary.default_executor){
  const allowed=Array.isArray(summary.allowed_branch_executors)?summary.allowed_branch_executors.filter((item):item is string=>typeof item==='string'):[];
  lines.push(`- 默认执行器：${summary.default_executor}${allowed.length?`（允许：${allowed.join(', ')}）`:''}`);
 }
 return lines;
}

export type ProfileControllerOptions={
 root:string;
 state:string;
 sourceRoot?:string;
 python?:string;
 activeBranches:()=>string[];
 activeMainTurn:()=>boolean;
 checkProfile?:(target:string)=>Promise<{ok:boolean;error?:string}>;
 isLauncherManaged?:()=>boolean;
 onReload:()=>void;
};

export function createProfileController(options:ProfileControllerOptions){
 const root=realpathSync(resolve(options.root));
 const state=resolve(options.state);
 const sourceRoot=options.sourceRoot||process.env.BERNARD_SOURCE_ROOT||resolve(import.meta.dirname,'../../..');
 const python=options.python||process.env.BERNARD_PYTHON||'python3';
 let switching=false;
 let checking=false;

 async function runPreflightCheck(target:string):Promise<{ok:boolean;error?:string}>{
  if(options.checkProfile)return options.checkProfile(target);
  const launcher=join(sourceRoot,'core/launcher/main.py');
  const args=[launcher,'--check','--profile',target];
  if(process.env.BERNARD_BRANCH_ONLY==='1')args.push('--branch-only');
  try{
   await execFileAsync(python,args,{cwd:root,env:process.env,timeout:15000,maxBuffer:256*1024});
   return {ok:true};
  }catch(error:any){
   const stderr=typeof error?.stderr==='string'?error.stderr.trim():'';
   const stdout=typeof error?.stdout==='string'?error.stdout.trim():'';
   const detail=(stderr||stdout||String(error?.message||'预检失败')).split(/\r?\n/).filter(Boolean).slice(-3).join('\n');
   return {ok:false,error:detail.slice(0,500)};
  }
 }

 function listReply():string{
  const active=readCurrentProfileName(root,state);
  const projected=readSafeJson(join(state,'active-profile.json'));
  const diskNames=scanProfilesOnDisk(root);
  const summaryMap=new Map<string,Record<string,any>>();
  if(Array.isArray(projected?.available_profiles)){
   for(const item of projected.available_profiles){
    if(item&&typeof item.name==='string')summaryMap.set(item.name,item);
   }
  }
  const lines=[`当前配置预设：${active}`,...formatSummaryLines(projected),'','可用配置预设：'];
  for(const name of diskNames){
   const marker=name===active?'*':'-';
   const item=summaryMap.get(name);
   if(item?.valid===true&&typeof item.main_model==='string'&&typeof item.default_executor==='string'){
    lines.push(`${marker} ${name}（main: ${item.main_model}, executor: ${item.default_executor}）`);
   }else if(item?.valid===false){
    lines.push(`${marker} ${name}（配置有误）`);
   }else{
    lines.push(`${marker} ${name}`);
   }
  }
  lines.push('','发送 `/profile <名称>` 切换配置（若有运行中任务，可加 `--force` 强制切换）。');
  return lines.join('\n');
 }

 async function handleCommand(command:ProfileCommand,context:ProfileSwitchContext):Promise<ProfileCommandResult>{
  if(command.kind==='invalid')return {reply:command.message,triggerReload:false};
  if(command.kind==='list')return {reply:listReply(),triggerReload:false};
  const {target,force}=command;
  if(switching||checking)return {reply:'当前已有配置切换正在进行，请稍候片刻。',triggerReload:false};
  if(!profileExistsOnDisk(root,target)){
   const available=scanProfilesOnDisk(root).join(', ');
   return {reply:`未找到配置预设「${target}」。\n可用预设：${available}`,triggerReload:false};
  }
  const active=readCurrentProfileName(root,state);
  if(target===active&&!force){
   return {reply:`当前已激活配置预设「${target}」。如需重新加载，请发送 \`/profile ${target} --force\`。`,triggerReload:false};
  }
  if(!force){
   const branches=options.activeBranches();
   const mainBusy=options.activeMainTurn();
   if(branches.length||mainBusy){
    const parts:string[]=[];
    if(mainBusy)parts.push('main 正在处理上一条回复');
    if(branches.length)parts.push(`${branches.length} 个后台分支任务正在运行（${branches.slice(0,5).join(', ')}）`);
    return {
     reply:`当前有活跃任务（${parts.join('，')}），已取消切换。\n请等待完成后重试，或发送 \`/profile ${target} --force\` 强制中止并切换。`,
     triggerReload:false,
    };
   }
  }
  const managed=options.isLauncherManaged?options.isLauncherManaged():launcherManaged(root);
  checking=true;
  let preflight:{ok:boolean;error?:string};
  try{
   preflight=await runPreflightCheck(target);
  }finally{
   checking=false;
  }
  if(!preflight.ok){
   return {reply:`配置预设「${target}」预检失败，未执行切换：\n${preflight.error||'配置校验未通过'}`,triggerReload:false};
  }
  if(!managed){
   return {reply:`配置预设「${target}」预检通过，但当前实例未由 start.sh 托管，无法远程自动重载；请在终端执行 \`start.sh --profile ${target}\` 启动。`,triggerReload:false};
  }
  switching=true;
  writeAtomicJson(join(state,'profile-switch-request.json'),{
   version:1,
   request_id:context.requestId,
   from_profile:active,
   to_profile:target,
   route:context.route,
   ...(context.webSubject?{web_subject:context.webSubject}:{}),
   requested_at:Date.now(),
  });
  return {
   reply:`预检通过，正在切换至配置预设「${target}」，核心服务将短暂重载（约 3~5 秒）...`,
   triggerReload:true,
  };
 }

 function triggerReload(){
  options.onReload();
 }

 function consumeSwitchResult():ProfileSwitchOutcomeNotice|undefined{
  const filename=join(state,'profile-switch-result.json');
  const data=readSafeJson(filename,32768);
  if(!data){
   try{if(existsSync(filename))unlinkSync(filename);}catch{}
   return undefined;
  }
  try{unlinkSync(filename);}catch{}
  const requestId=typeof data.request_id==='string'?data.request_id.trim():'';
  const route=typeof data.route==='string'?data.route.trim():'';
  if(!requestId||!route)return undefined;
  const webSubject=typeof data.web_subject==='string'&&data.web_subject?data.web_subject:undefined;
  const active=typeof data.active_profile==='string'?data.active_profile:BASE_PROFILE;
  const target=typeof data.to_profile==='string'?data.to_profile:active;
  const summaryLines=formatSummaryLines(data.summary);
  let text:string;
  if(data.ok===true){
   text=[`已切换至配置预设「${active}」`,...summaryLines].join('\n');
  }else if(data.rolled_back===true){
   const err=typeof data.error==='string'&&data.error?data.error:'启动健康检查未通过';
   text=[`切换至配置预设「${target}」失败，已自动回滚至「${active}」`,`原因：${err}`,...summaryLines].join('\n');
  }else{
   const err=typeof data.error==='string'&&data.error?data.error:'未知错误';
   text=`配置预设「${target}」切换未完成：${err}`;
  }
  return {requestId,route,webSubject,text};
 }

 return {handleCommand,triggerReload,consumeSwitchResult};
}
