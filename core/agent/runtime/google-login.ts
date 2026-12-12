import {spawn,type ChildProcess} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {existsSync,lstatSync,mkdirSync,readFileSync,realpathSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {applyNodeLLMProxyEnv,validateLLMProxy} from '../../dependencies/model-proxy.mjs';
import {BASE_PROFILE} from './profile-switch.ts';

const PROFILE_NAME=/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const GOOGLE_AI_ULTRA_PROVIDER='google-ai-ultra';
const MAX_ENV_BYTES=1024*1024;
const MAX_AUTH_BYTES=1024*1024;
const DEFAULT_LOGIN_TTL_MS=10*60*1000;
const DEFAULT_STARTUP_TIMEOUT_MS=15*1000;
const DEFAULT_EXCHANGE_TIMEOUT_MS=35*1000;

export const GOOGLE_LOGIN_REDACTED_MESSAGE='/login-google [callback-redacted]';

const USAGE=[
 '用法：',
 '• /login-google — 为当前 profile 发起 Google AI Ultra OAuth 登录',
 '• /login-google <profile> — 为指定 profile 发起登录',
 '• /login-google <回调链接> — 提交异地浏览器跳转后的 http://127.0.0.1:<端口>/oauth2callback?... 链接',
 '• /login-google status [profile] — 查看登录状态与访问令牌有效期',
 '• /login-google cancel — 取消进行中的登录会话',
].join('\n');

export type GoogleLoginCommand=
 |{kind:'start';profile?:string}
 |{kind:'callback';url:string;redactedMessage:string}
 |{kind:'status';profile?:string}
 |{kind:'cancel'}
 |{kind:'help'}
 |{kind:'invalid';message:string;redactedMessage?:string};

export type GoogleLoginContext={
 requestId:string;
 route:string;
 webSubject?:string;
};

export type GoogleLoginCommandResult={
 reply:string;
};

export type GoogleLoginOutcomeNotice={
 requestId:string;
 route:string;
 webSubject?:string;
 text:string;
};

export type GoogleLoginControllerOptions={
 root:string;
 state:string;
 onAsyncOutcome?:(notice:GoogleLoginOutcomeNotice)=>void;
 helperScript?:string;
 loginTtlMs?:number;
 startupTimeoutMs?:number;
 exchangeTimeoutMs?:number;
 now?:()=>number;
};

export type GoogleLoginController={
 handleCommand:(cmd:GoogleLoginCommand,ctx:GoogleLoginContext)=>Promise<GoogleLoginCommandResult>;
 close:()=>Promise<void>;
};

function unwrapToken(raw:string):string{
 let value=raw.trim();
 while(value.length>=2){
  const first=value[0],last=value[value.length-1];
  if((first==='<'&&last==='>')||(first==='`'&&last==='`')||(first==='"'&&last==='"')||(first==="'"&&last==="'")||(first==='“'&&last==='”')||(first==='‘'&&last==='’')){
   value=value.slice(1,-1).trim();
   continue;
  }
  break;
 }
 return value;
}

function containsSensitiveCallbackHint(text:string):boolean{
 return /(?:https?:\/\/|[?&](?:code|state)=|oauth2callback)/i.test(text);
}

export function parseGoogleLoginCommand(text:string):GoogleLoginCommand|undefined{
 const trimmed=text.trim();
 if(trimmed!=='/login-google'&&!/^\/login-google(?:\s|$)/.test(trimmed))return undefined;
 const rest=trimmed.slice('/login-google'.length).trim();
 if(!rest)return {kind:'start'};
 const tokens=rest.split(/\s+/);
 const single=tokens.length===1?unwrapToken(tokens[0]):'';
 if(tokens.length===1&&/^https?:\/\//i.test(single)){
  try{
   const parsed=new URL(single);
   const hostOk=parsed.hostname==='127.0.0.1'||parsed.hostname==='localhost';
   const state=parsed.searchParams.get('state')?.trim();
   const code=parsed.searchParams.get('code')?.trim();
   const error=parsed.searchParams.get('error')?.trim();
   if(parsed.protocol!=='http:'||!hostOk||parsed.pathname!=='/oauth2callback'||!state||(!code&&!error)){
    return {
     kind:'invalid',
     message:'回调链接无效：请完整复制浏览器地址栏中以 http://127.0.0.1:<端口>/oauth2callback? 开头的最终跳转链接。',
     redactedMessage:GOOGLE_LOGIN_REDACTED_MESSAGE,
    };
   }
   return {kind:'callback',url:parsed.toString(),redactedMessage:GOOGLE_LOGIN_REDACTED_MESSAGE};
  }catch{
   return {
    kind:'invalid',
    message:'回调链接格式错误：请完整复制浏览器地址栏中的最终跳转链接。',
    redactedMessage:GOOGLE_LOGIN_REDACTED_MESSAGE,
   };
  }
 }
 if(containsSensitiveCallbackHint(rest)){
  return {
   kind:'invalid',
   message:'请仅发送 `/login-google <完整回调链接>`（不要附带额外说明文字）。',
   redactedMessage:GOOGLE_LOGIN_REDACTED_MESSAGE,
  };
 }
 const head=tokens[0];
 if(head==='help'||head==='--help'||head==='-h'){
  return tokens.length===1?{kind:'help'}:{kind:'invalid',message:USAGE};
 }
 if(head==='cancel'){
  return tokens.length===1?{kind:'cancel'}:{kind:'invalid',message:USAGE};
 }
 if(head==='status'){
  if(tokens.length===1)return {kind:'status'};
  if(tokens.length===2){
   if(!PROFILE_NAME.test(tokens[1]))return {kind:'invalid',message:'配置预设名称无效（仅允许字母、数字、点、下划线、连字符，1-64 字符）。'};
   return {kind:'status',profile:tokens[1]};
  }
  return {kind:'invalid',message:USAGE};
 }
 if(tokens.length===1){
  if(!PROFILE_NAME.test(head))return {kind:'invalid',message:'配置预设名称无效（仅允许字母、数字、点、下划线、连字符，1-64 字符）。'};
  return {kind:'start',profile:head};
 }
 return {kind:'invalid',message:USAGE};
}

function readSafeJson(filename:string,maxBytes=MAX_AUTH_BYTES):Record<string,any>|undefined{
 if(!existsSync(filename))return undefined;
 try{
  const info=lstatSync(filename);
  if(info.isSymbolicLink()||!info.isFile()||info.nlink!==1||info.size>maxBytes)return undefined;
  const parsed=JSON.parse(readFileSync(filename,'utf8'));
  return parsed&&typeof parsed==='object'&&!Array.isArray(parsed)?parsed:undefined;
 }catch{return undefined;}
}

function readCurrentProfileName(root:string,state:string):string{
 const fromEnv=process.env.BERNARD_ACTIVE_PROFILE?.trim();
 if(fromEnv&&PROFILE_NAME.test(fromEnv))return fromEnv;
 const projected=readSafeJson(join(state,'active-profile.json'),65536);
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

function profileExistsOnDisk(root:string,name:string):boolean{
 if(name===BASE_PROFILE)return true;
 if(!PROFILE_NAME.test(name))return false;
 const parent=join(root,'config','profiles');
 const dir=join(parent,name);
 if(!existsSync(dir))return false;
 try{
  if(lstatSync(parent).isSymbolicLink())return false;
  const info=lstatSync(dir);
  if(info.isSymbolicLink()||!info.isDirectory())return false;
  return realpathSync(dir)===join(realpathSync(parent),name);
 }catch{return false;}
}

function parseEnvContent(content:string):Record<string,string>{
 const values:Record<string,string>={};
 const lines=content.replace(/^\ufeff/,'').split(/\r?\n/);
 for(let index=0;index<lines.length;index++){
  const line=lines[index].trim();
  if(!line||line.startsWith('#'))continue;
  const match=/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
  if(!match)throw new Error(`.env 第 ${index+1} 行格式错误`);
  const key=match[1];
  let value=match[2];
  if(value.startsWith('"')){
   try{
    const parsed=JSON.parse(value);
    if(typeof parsed!=='string')throw new Error();
    value=parsed;
   }catch{
    throw new Error(`.env 第 ${index+1} 行双引号未正确闭合`);
   }
  }else if(value.startsWith("'")){
   if(value.length<2||!value.endsWith("'"))throw new Error(`.env 第 ${index+1} 行单引号未正确闭合`);
   value=value.slice(1,-1);
  }else{
   value=value.split(/\s+#/,1)[0].trim();
  }
  values[key]=value;
 }
 return values;
}

function readSafeEnvFile(filename:string):Record<string,string>|undefined{
 if(!existsSync(filename))return undefined;
 const info=lstatSync(filename);
 if(info.isSymbolicLink()||!info.isFile()||info.nlink!==1||info.size>MAX_ENV_BYTES){
  throw new Error('环境配置文件必须是至多 1MiB 的独立普通文件');
 }
 return parseEnvContent(readFileSync(filename,'utf8'));
}

function resolveProfileProxy(root:string,targetProfile:string,activeProfile:string):string{
 const baseFile=join(root,'config','.env');
 const baseValues=readSafeEnvFile(baseFile);
 let merged:Record<string,string>|undefined=baseValues?{...baseValues}:undefined;
 if(targetProfile!==BASE_PROFILE){
  const overlayFile=join(root,'config','profiles',targetProfile,'.env');
  const overlayValues=readSafeEnvFile(overlayFile);
  if(overlayValues)merged={...(merged||{}),...overlayValues};
 }
 const rawProxy=merged!==undefined
  ?(merged.BERNARD_LLM_PROXY||'')
  :(targetProfile===activeProfile?(process.env.BERNARD_LLM_PROXY||''):'');
 return validateLLMProxy(rawProxy);
}

function resolveProfileAuthPath(root:string,targetProfile:string,ensureDir:boolean):string{
 if(!PROFILE_NAME.test(targetProfile))throw new Error('配置预设名称无效');
 const bernardDir=join(root,'.bernard');
 const piDir=join(bernardDir,'pi');
 const profilesDir=join(piDir,'profiles');
 const profileDir=join(profilesDir,targetProfile);
 const authPath=join(profileDir,'auth.json');
 const dirs=[bernardDir,piDir,profilesDir,profileDir];
 for(const dir of dirs){
  if(existsSync(dir)){
   const info=lstatSync(dir);
   if(info.isSymbolicLink()||!info.isDirectory())throw new Error('Pi 凭据目录路径无效（不允许符号链接）');
  }else if(ensureDir){
   mkdirSync(dir,{recursive:true,mode:0o700});
  }
 }
 if(existsSync(authPath)){
  const info=lstatSync(authPath);
  if(info.isSymbolicLink()||!info.isFile()||info.nlink!==1)throw new Error('Pi 凭据文件无效（必须是实例内独立普通文件）');
 }
 return authPath;
}

function formatLocalTime(timestampMs:number):string{
 const date=new Date(timestampMs);
 if(Number.isNaN(date.getTime()))return '未知';
 const pad=(n:number)=>String(n).padStart(2,'0');
 const offsetMin=-date.getTimezoneOffset();
 const sign=offsetMin>=0?'+':'-';
 const abs=Math.abs(offsetMin);
 const tz=`${sign}${pad(Math.floor(abs/60))}:${pad(abs%60)}`;
 return `${date.getFullYear()}-${pad(date.getMonth()+1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())} (${tz})`;
}

function hasValidDpopKey(value:unknown):boolean{
 if(!value||typeof value!=='object'||Array.isArray(value))return false;
 const key=value as Record<string,unknown>;
 return ['kty','crv','x','y','d'].every(field=>typeof key[field]==='string'&&String(key[field]).length>0);
}

function describeAuthStatus(authPath:string,targetProfile:string,activeProfile:string,nowMs:number,pendingHere:boolean):string{
 const activeTag=targetProfile===activeProfile?'（当前激活）':'';
 const pendingLine=pendingHere?'\n• 登录会话：当前有进行中的登录等待回调（可粘贴回调链接或发送 `/login-google cancel` 取消）':'';
 if(!existsSync(authPath)){
  return `Google AI Ultra 登录状态（profile: ${targetProfile}${activeTag}）：未登录\n• 尚未找到凭据文件；发送 \`/login-google${targetProfile===activeProfile?'':' '+targetProfile}\` 可开始登录。${pendingLine}`;
 }
 let mtimeMs=0;
 try{
  const info=lstatSync(authPath);
  if(info.isSymbolicLink()||!info.isFile()||info.nlink!==1){
   return `Google AI Ultra 登录状态（profile: ${targetProfile}${activeTag}）：凭据文件异常（非独立普通文件）。${pendingLine}`;
  }
  mtimeMs=info.mtimeMs;
 }catch{
  return `Google AI Ultra 登录状态（profile: ${targetProfile}${activeTag}）：无法读取凭据文件状态。${pendingLine}`;
 }
 const data=readSafeJson(authPath,MAX_AUTH_BYTES);
 const cred=data?.[GOOGLE_AI_ULTRA_PROVIDER];
 if(!cred||typeof cred!=='object'||cred.type!=='oauth'||typeof cred.access!=='string'||!cred.access||typeof cred.refresh!=='string'||!cred.refresh||!hasValidDpopKey(cred.dpopKey)){
  return `Google AI Ultra 登录状态（profile: ${targetProfile}${activeTag}）：未登录（或缺少有效 OAuth 凭据）\n• 发送 \`/login-google${targetProfile===activeProfile?'':' '+targetProfile}\` 可重新登录。${pendingLine}`;
 }
 const expires=typeof cred.expires==='number'&&Number.isFinite(cred.expires)?cred.expires:undefined;
 let expiryLine='未知';
 if(expires!==undefined){
  const diffMin=Math.round((expires-nowMs)/60000);
  if(diffMin>0){
   expiryLine=`${formatLocalTime(expires)}（约 ${diffMin} 分钟后自动续期）`;
  }else{
   expiryLine=`${formatLocalTime(expires)}（当前 access_token 已过 1 小时窗口；若距上次登录未满 7 天，下次请求会自动续期，否则需重新 \`/login-google\`）`;
  }
 }
 const mtimeLine=mtimeMs>0?formatLocalTime(mtimeMs):'未知';
 return [
  `Google AI Ultra 登录状态（profile: ${targetProfile}${activeTag}）：已登录`,
  `• 访问令牌有效期：${expiryLine}`,
  `• 凭据最近更新：${mtimeLine}`,
  `• 提示：Google AI Ultra 的 OAuth 授权约 7 天过期，过期前或失效后可随时运行 \`/login-google${targetProfile===activeProfile?'':' '+targetProfile}\` 刷新。`,
 ].join('\n')+pendingLine;
}

function sanitizeOutcomeError(raw:string):string{
 const compact=raw
  .replace(/([?&](?:code|state|access_token|refresh_token|id_token|client_secret)=)[^&\s]+/gi,'$1[redacted]')
  .replace(/\s+/g,' ')
  .trim();
 return compact.slice(0,260)||'未知错误';
}

type HelperOutcome=
 |{ok:true;mode:'manual'|'loopback';expires?:number}
 |{ok:false;error:string;cancelled?:boolean};

type ActiveLoginSession={
 id:string;
 requestId:string;
 profile:string;
 authPath:string;
 route:string;
 webSubject?:string;
 expectedState:string;
 child:ChildProcess;
 createdAt:number;
 expiresAt:number;
 timeoutTimer:ReturnType<typeof setTimeout>;
 awaitingManual:boolean;
 cancelledByUser:boolean;
 settled:boolean;
 donePromise:Promise<HelperOutcome>;
};

const DEFAULT_HELPER_SCRIPT=fileURLToPath(new URL('./google-login-helper.ts',import.meta.url));

function sameOwner(session:ActiveLoginSession,ctx:GoogleLoginContext):boolean{
 return session.route===ctx.route&&(session.webSubject||'')===(ctx.webSubject||'');
}

function buildHelperEnv(authPath:string,proxy:string):NodeJS.ProcessEnv{
 const env:NodeJS.ProcessEnv={
  BERNARD_GOOGLE_LOGIN_AUTH_PATH:authPath,
 };
 for(const key of ['PATH','HOME','TMPDIR','TEMP','TMP','TZ','LANG','LC_ALL','NODE_EXTRA_CA_CERTS','SSL_CERT_FILE','SSL_CERT_DIR']){
  if(process.env[key]!==undefined)env[key]=process.env[key];
 }
 if(!proxy&&process.env.NODE_USE_ENV_PROXY==='1'){
  for(const key of ['NODE_USE_ENV_PROXY','HTTP_PROXY','HTTPS_PROXY','http_proxy','https_proxy','NO_PROXY','no_proxy']){
   if(process.env[key]!==undefined)env[key]=process.env[key];
  }
 }
 return applyNodeLLMProxyEnv(env,proxy);
}

export function createGoogleLoginController(options:GoogleLoginControllerOptions):GoogleLoginController{
 const root=resolve(options.root);
 const state=resolve(options.state);
 const helperScript=options.helperScript||DEFAULT_HELPER_SCRIPT;
 const loginTtlMs=options.loginTtlMs??DEFAULT_LOGIN_TTL_MS;
 const startupTimeoutMs=options.startupTimeoutMs??DEFAULT_STARTUP_TIMEOUT_MS;
 const exchangeTimeoutMs=options.exchangeTimeoutMs??DEFAULT_EXCHANGE_TIMEOUT_MS;
 const now=options.now||Date.now;

 let activeSession:ActiveLoginSession|undefined;
 let closing=false;
 let serialized=Promise.resolve();

 const runSerialized=<T>(fn:()=>Promise<T>):Promise<T>=>{
  const next=serialized.then(fn,fn);
  serialized=next.then(()=>undefined,()=>undefined);
  return next;
 };

 async function terminateSession(session:ActiveLoginSession,reason:'replaced'|'cancelled'|'timeout'|'closing'):Promise<void>{
  session.cancelledByUser=true;
  clearTimeout(session.timeoutTimer);
  if(activeSession?.id===session.id)activeSession=undefined;
  if(session.child.exitCode===null&&session.child.signalCode===null){
   try{
    if(session.child.stdin&&!session.child.stdin.destroyed){
     session.child.stdin.write(JSON.stringify({type:'cancel',reason})+'\n');
     session.child.stdin.end();
    }
   }catch{}
   try{session.child.kill('SIGTERM');}catch{}
   let killTimer:ReturnType<typeof setTimeout>|undefined;
   try{
    await Promise.race([
     new Promise<void>(resolve=>session.child.once('exit',()=>resolve())),
     new Promise<void>(resolve=>{
      killTimer=setTimeout(()=>{
       if(session.child.exitCode===null&&session.child.signalCode===null){
        try{session.child.kill('SIGKILL');}catch{}
       }
       resolve();
      },1500);
      killTimer.unref?.();
     }),
    ]);
   }finally{
    if(killTimer)clearTimeout(killTimer);
   }
  }
 }

 async function startLogin(targetProfile:string,activeProfile:string,ctx:GoogleLoginContext):Promise<GoogleLoginCommandResult>{
  if(closing)return {reply:'服务正在停止，暂无法发起 Google 登录。'};
  if(!profileExistsOnDisk(root,targetProfile)){
   return {reply:`配置预设 "${targetProfile}" 不存在。请先确认 config/profiles/${targetProfile} 目录，或使用 \`/login-google\` 登录当前 profile。`};
  }
  let authPath:string;
  let proxy:string;
  try{
   authPath=resolveProfileAuthPath(root,targetProfile,true);
   proxy=resolveProfileProxy(root,targetProfile,activeProfile);
  }catch(error){
   return {reply:`无法发起 Google 登录：${sanitizeOutcomeError(error instanceof Error?error.message:String(error))}`};
  }

  let replacedPrevious=false;
  if(activeSession){
   replacedPrevious=true;
   await terminateSession(activeSession,'replaced');
  }

  const child=spawn(process.execPath,['--experimental-strip-types',helperScript],{
   cwd:dirname(authPath),
   env:buildHelperEnv(authPath,proxy),
   stdio:['pipe','pipe','pipe'],
  });

  let stderr='';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data',chunk=>{
   if(stderr.length<4096)stderr+=String(chunk);
  });

  let resolveAuthUrl!:((url:string)=>void);
  let rejectAuthUrl!:((error:Error)=>void);
  const authUrlPromise=new Promise<string>((resolve,reject)=>{
   resolveAuthUrl=resolve;
   rejectAuthUrl=reject;
  });
  let authUrlSettled=false;

  let resolveDone!:((outcome:HelperOutcome)=>void);
  const donePromise=new Promise<HelperOutcome>(resolve=>{resolveDone=resolve;});
  let doneSettled=false;
  let sessionRef:ActiveLoginSession|undefined;

  const finishDone=(outcome:HelperOutcome)=>{
   if(doneSettled)return;
   doneSettled=true;
   if(sessionRef){
    sessionRef.settled=true;
    clearTimeout(sessionRef.timeoutTimer);
    if(activeSession?.id===sessionRef.id)activeSession=undefined;
   }
   if(!authUrlSettled){
    authUrlSettled=true;
    rejectAuthUrl(new Error(outcome.ok?'unexpected_early_completion':outcome.error));
   }
   resolveDone(outcome);
   if(sessionRef&&!sessionRef.awaitingManual&&!sessionRef.cancelledByUser&&!closing){
    if(outcome.ok){
     const expiryPart=outcome.expires?`\n• 访问令牌有效期至：${formatLocalTime(outcome.expires)}`:'';
     const targetLabel=sessionRef.profile===activeProfile?`${sessionRef.profile}（当前激活）`:sessionRef.profile;
     options.onAsyncOutcome?.({
      requestId:sessionRef.requestId,
      route:sessionRef.route,
      webSubject:sessionRef.webSubject,
      text:`Google AI Ultra 登录成功（profile: ${targetLabel}，通过本机回调完成）。${expiryPart}\n• 凭据已写入并即时生效，无需重启 Bernard。`,
     });
    }else if(!outcome.cancelled){
     options.onAsyncOutcome?.({
      requestId:sessionRef.requestId,
      route:sessionRef.route,
      webSubject:sessionRef.webSubject,
      text:`Google AI Ultra 登录未完成（profile: ${sessionRef.profile}）：${sanitizeOutcomeError(outcome.error)}`,
     });
    }
   }
  };

  const rl=createInterface({input:child.stdout!});
  rl.on('line',line=>{
   const trimmed=line.trim();
   if(!trimmed)return;
   let msg:Record<string,unknown>;
   try{msg=JSON.parse(trimmed);}catch{return;}
   if(msg.type==='auth_url'&&typeof msg.url==='string'){
    if(!authUrlSettled){
     authUrlSettled=true;
     resolveAuthUrl(msg.url);
    }
   }else if(msg.type==='done'){
    const mode=msg.mode==='manual'?'manual':'loopback';
    const expires=typeof msg.expires==='number'&&Number.isFinite(msg.expires)?msg.expires:undefined;
    finishDone({ok:true,mode,expires});
   }else if(msg.type==='error'){
    const message=typeof msg.message==='string'&&msg.message.trim()?msg.message.trim():'Google 登录失败';
    finishDone({ok:false,error:message,cancelled:/cancel/i.test(message)});
   }
  });

  child.once('error',error=>{
   finishDone({ok:false,error:error.message||'登录子进程启动失败'});
  });
  child.once('exit',(code,signal)=>{
   rl.close();
   if(!doneSettled){
    const detail=stderr.trim()||(signal?`登录进程被信号中止 (${signal})`:`登录进程异常退出 (exit ${code??1})`);
    finishDone({ok:false,error:detail,cancelled:sessionRef?.cancelledByUser});
   }
  });

  let authUrl:string;
  let startupTimer:ReturnType<typeof setTimeout>|undefined;
  try{
   authUrl=await Promise.race([
    authUrlPromise,
    new Promise<never>((_,reject)=>{
     startupTimer=setTimeout(()=>reject(new Error('生成 Google 登录链接超时')),startupTimeoutMs);
     startupTimer.unref?.();
    }),
   ]);
  }catch(error){
   if(child.exitCode===null&&child.signalCode===null){
    try{child.kill('SIGTERM');}catch{}
   }
   return {reply:`发起 Google 登录失败：${sanitizeOutcomeError(error instanceof Error?error.message:String(error))}`};
  }finally{
   if(startupTimer)clearTimeout(startupTimer);
  }

  if(closing){
   if(child.exitCode===null&&child.signalCode===null){
    try{child.kill('SIGTERM');}catch{}
   }
   return {reply:'服务正在停止，暂无法发起 Google 登录。'};
  }

  let expectedState='';
  try{
   expectedState=new URL(authUrl).searchParams.get('state')||'';
  }catch{}
  if(!expectedState){
   if(child.exitCode===null&&child.signalCode===null){
    try{child.kill('SIGTERM');}catch{}
   }
   return {reply:'发起 Google 登录失败：未获取到有效的 OAuth state 参数。'};
  }

  const createdAt=now();
  const expiresAt=createdAt+loginTtlMs;
  const session:ActiveLoginSession={
   id:randomUUID(),
   requestId:ctx.requestId,
   profile:targetProfile,
   authPath,
   route:ctx.route,
   webSubject:ctx.webSubject,
   expectedState,
   child,
   createdAt,
   expiresAt,
   timeoutTimer:setTimeout(()=>{
    if(!session.settled&&!session.awaitingManual){
     void terminateSession(session,'timeout');
    }
   },loginTtlMs),
   awaitingManual:false,
   cancelledByUser:false,
   settled:false,
   donePromise,
  };
  session.timeoutTimer.unref?.();
  sessionRef=session;
  activeSession=session;

  const targetLabel=targetProfile===activeProfile?`${targetProfile}（当前激活）`:targetProfile;
  const inheritedNodeProxy=!proxy&&process.env.NODE_USE_ENV_PROXY==='1'
   &&(process.env.HTTPS_PROXY||process.env.https_proxy||process.env.HTTP_PROXY||process.env.http_proxy||'').trim();
  const proxyHint=proxy
   ?`已配置代理 (${proxy})`
   :(inheritedNodeProxy?`Node 环境代理 (${inheritedNodeProxy})`:'直连（未配置代理）');
  const replaceHint=replacedPrevious?'（已自动替换上一次未完成的登录会话）':'';
  const ttlMinutes=Math.max(1,Math.round(loginTtlMs/60000));
  return {
   reply:[
    `已为 profile **${targetLabel}** 发起 Google AI Ultra 登录。${replaceHint}`,
    `1. 在任意设备的浏览器打开以下授权链接并完成 Google 登录与授权：`,
    authUrl,
    '',
    `2. 完成授权后：`,
    `• 若浏览器与 Bernard 在**同一台机器**，页面会自动回调并完成登录；`,
    `• 若在**手机或其他电脑**，浏览器最终会跳到一个打不开的 \`http://127.0.0.1:<端口>/oauth2callback?...\` 页面（正常现象），请**完整复制浏览器地址栏中的该链接**，发送：`,
    `\`/login-google <完整回调链接>\``,
    '',
    `• 令牌交换网络：${proxyHint}`,
    `• 会话有效期：约 ${ttlMinutes} 分钟（发送 \`/login-google cancel\` 可随时取消；为保护隐私，提交的回调链接不会以明文保存在对话记录中）。`,
   ].join('\n'),
  };
 }

 async function submitCallback(url:string,activeProfile:string,ctx:GoogleLoginContext):Promise<GoogleLoginCommandResult>{
  const session=activeSession;
  if(!session||session.settled){
   return {reply:'当前没有进行中的 Google 登录会话。请先发送 `/login-google` 获取新的授权链接。'};
  }
  if(!sameOwner(session,ctx)){
   return {reply:'当前登录会话属于另一个发起渠道，请回到原发起会话提交回调链接，或先重新发送 `/login-google`。'};
  }
  let parsed:URL;
  try{
   parsed=new URL(url);
  }catch{
   return {reply:'回调链接格式无效，请重新完整复制浏览器地址栏中的跳转链接。'};
  }
  const stateParam=parsed.searchParams.get('state')||'';
  if(stateParam!==session.expectedState){
   return {reply:'该回调链接的 state 与当前登录会话不匹配（可能是旧的登录链接）。请复制最新一次 `/login-google` 对应的回调链接重试，或发送 `/login-google cancel` 取消。'};
  }
  session.awaitingManual=true;
  try{
   if(!session.child.stdin||session.child.stdin.destroyed){
    throw new Error('登录进程连接已关闭，请重新发送 /login-google');
   }
   session.child.stdin.write(JSON.stringify({type:'callback',url})+'\n');
  }catch(error){
   await terminateSession(session,'cancelled');
   return {reply:`提交回调链接失败：${sanitizeOutcomeError(error instanceof Error?error.message:String(error))}`};
  }

  let timedOut=false;
  let exchangeTimer:ReturnType<typeof setTimeout>|undefined;
  let outcome:HelperOutcome;
  try{
   outcome=await Promise.race([
    session.donePromise,
    new Promise<HelperOutcome>(resolve=>{
     exchangeTimer=setTimeout(()=>{
      timedOut=true;
      resolve({ok:false,error:'向 Google 交换令牌超时，请检查该 profile 的 BERNARD_LLM_PROXY 网络连通性后重试。'});
     },exchangeTimeoutMs);
     exchangeTimer.unref?.();
    }),
   ]);
  }finally{
   if(exchangeTimer)clearTimeout(exchangeTimer);
  }
  if(timedOut){
   await terminateSession(session,'timeout');
   return {reply:`Google AI Ultra 登录失败：${outcome.ok?'':outcome.error}`};
  }
  if(outcome.ok){
   const targetLabel=session.profile===activeProfile?`${session.profile}（当前激活）`:session.profile;
   const expiryLine=outcome.expires?`\n• 访问令牌有效期至：${formatLocalTime(outcome.expires)}（后续 7 天内将由 Pi 自动续期）`:'';
   return {
    reply:[
     `Google AI Ultra 登录成功（profile: ${targetLabel}）。`,
     `• 凭据已安全写入当前 profile 的隔离 auth.json，即时生效，无需重启 Bernard。`,
    ].join('\n')+expiryLine,
   };
  }
  return {reply:`Google AI Ultra 登录失败（profile: ${session.profile}）：${sanitizeOutcomeError(outcome.error)}\n请重新发送 \`/login-google${session.profile===activeProfile?'':' '+session.profile}\` 重试。`};
 }

 async function cancelLogin(ctx:GoogleLoginContext):Promise<GoogleLoginCommandResult>{
  const session=activeSession;
  if(!session||session.settled){
   return {reply:'当前没有进行中的 Google 登录会话。'};
  }
  if(!sameOwner(session,ctx)){
   return {reply:'当前登录会话属于另一个发起渠道，请在原发起会话取消。'};
  }
  const profile=session.profile;
  await terminateSession(session,'cancelled');
  return {reply:`已取消 profile **${profile}** 的 Google AI Ultra 登录会话。`};
 }

 function checkStatus(targetProfile:string,activeProfile:string):GoogleLoginCommandResult{
  if(!profileExistsOnDisk(root,targetProfile)){
   return {reply:`配置预设 "${targetProfile}" 不存在。`};
  }
  try{
   const authPath=resolveProfileAuthPath(root,targetProfile,false);
   const pendingHere=!!activeSession&&!activeSession.settled&&activeSession.profile===targetProfile;
   return {reply:describeAuthStatus(authPath,targetProfile,activeProfile,now(),pendingHere)};
  }catch(error){
   return {reply:`无法查看登录状态：${sanitizeOutcomeError(error instanceof Error?error.message:String(error))}`};
  }
 }

 return {
  handleCommand(cmd:GoogleLoginCommand,ctx:GoogleLoginContext):Promise<GoogleLoginCommandResult>{
   return runSerialized(async()=>{
    const activeProfile=readCurrentProfileName(root,state);
    if(cmd.kind==='help')return {reply:USAGE};
    if(cmd.kind==='invalid')return {reply:cmd.message};
    if(cmd.kind==='status')return checkStatus(cmd.profile||activeProfile,activeProfile);
    if(cmd.kind==='cancel')return await cancelLogin(ctx);
    if(cmd.kind==='callback')return await submitCallback(cmd.url,activeProfile,ctx);
    return await startLogin(cmd.profile||activeProfile,activeProfile,ctx);
   });
  },
  async close():Promise<void>{
   closing=true;
   if(activeSession){
    await terminateSession(activeSession,'closing');
   }
  },
 };
}
