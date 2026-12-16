/** ACP host process for Antigravity CLI (`agy acp`). Runs inside the instance
 * environment and private POSIX process group, enforcing credential boundaries,
 * PreToolUse + permission guardrails, and clean teardown. */
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {accessSync,constants,existsSync,lstatSync,mkdirSync,readdirSync,readFileSync,renameSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {extname,isAbsolute,join,resolve,win32} from 'node:path';
import {StringDecoder} from 'node:string_decoder';
import {branchToolGuard,approvedBernardTool,extractToolInvocation} from '../hooks/pre-tool-guard.mjs';
import {agyModes,validateAgyNativeOptions} from './native-options.mjs';
import {isPlanRequest,isQuestionRequest} from './native-interaction.mjs';
import {lookupReceipts} from './transcript.mjs';

const HOOK_SCRIPT=fileURLToPath(new URL('../hooks/pre-tool-guard.mjs',import.meta.url));
const HOOK_KEY='bernard-agy-guard';
const MAX_FRAME_BYTES=16*1024*1024;
const THOUGHT_SUFFIX=/-(low|medium|high|xhigh|max)$/i;

const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const shellQuote=value=>`'${String(value).replace(/'/g,`'\\''`)}'`;
const winQuote=value=>`"${String(value).replace(/"/g,'\\"')}"`;

function readEnvInsensitive(environment,name){
  if(!environment||typeof environment!=='object')return undefined;
  if(environment[name]!==undefined)return environment[name];
  const target=name.toLowerCase();
  for(const [k,v] of Object.entries(environment)){
    if(k.toLowerCase()===target)return v;
  }
  return undefined;
}

function isExecutableFile(candidate,platform=process.platform){
  try{
    if(!statSync(candidate).isFile())return false;
    if(platform!=='win32')accessSync(candidate,constants.X_OK);
    return true;
  }catch{
    return false;
  }
}

function winPathExtensions(environment){
  const raw=String(readEnvInsensitive(environment,'PATHEXT')||'.COM;.EXE;.BAT;.CMD');
  const exts=[];
  for(const item of raw.split(';')){
    const clean=item.trim().toLowerCase();
    if(clean&&clean.startsWith('.')&&!exts.includes(clean))exts.push(clean);
  }
  for(const fallback of ['.exe','.cmd','.bat','.com']){
    if(!exts.includes(fallback))exts.push(fallback);
  }
  return exts;
}

function findInPath(binary,environment=process.env,platform=process.platform){
  const pathEnv=typeof environment==='string'?environment:readEnvInsensitive(environment,'PATH')||'';
  const delim=platform==='win32'?';':':';
  const hasExt=Boolean(extname(binary));
  const names=platform==='win32'
    ?(hasExt?[binary]:[...winPathExtensions(typeof environment==='object'?environment:{}).map(ext=>binary+ext),binary])
    :[binary];
  for(const rawDir of String(pathEnv).split(delim)){
    const dir=platform==='win32'?rawDir.trim().replace(/^"(.*)"$/,'$1'):rawDir;
    if(!dir)continue;
    for(const name of names){
      const candidate=join(dir,name);
      if(isExecutableFile(candidate,platform))return candidate;
    }
  }
  return undefined;
}

export function agyExecutable(environment=process.env,platform=process.platform){
  const explicit=environment.BERNARD_AGY_EXECUTABLE;
  if(explicit!==undefined&&explicit!==''){
    const abs=platform==='win32'?(win32.isAbsolute(explicit)||isAbsolute(explicit)):isAbsolute(explicit);
    if(!abs)throw Error('agy_executable_must_be_absolute');
    if(!isExecutableFile(explicit,platform))throw Error('agy_executable_unavailable');
    return explicit;
  }
  const found=findInPath('agy',environment,platform);
  if(!found)throw Error('agy_executable_unavailable');
  return found;
}

export function acpSpawnSpec(executable,args,environment=process.env,platform=process.platform){
  if(platform==='win32'&&/\.(?:cmd|bat)$/i.test(String(executable||''))){
    const comspec=readEnvInsensitive(environment,'COMSPEC')||'cmd.exe';
    const quoteCmd=value=>`"${String(value).replace(/"/g,'""')}"`;
    const rendered=[quoteCmd(executable),...args.map(arg=>/[\s"&|<>^()]/.test(String(arg))?quoteCmd(arg):String(arg))].join(' ');
    return {
      command:comspec,
      args:['/d','/s','/c',`"${rendered}"`],
      options:{shell:false,windowsVerbatimArguments:true},
    };
  }
  return {command:executable,args,options:{shell:false}};
}

export function isMainModule(metaUrl,argv1=process.argv[1],platform=process.platform){
  if(!argv1)return false;
  const selfPath=resolve(fileURLToPath(metaUrl));
  const entryPath=resolve(argv1);
  return platform==='win32'
    ?selfPath.toLowerCase()===entryPath.toLowerCase()
    :selfPath===entryPath;
}

function hasPrivateAuthState(home){
  if(!home)return false;
  for(const dir of [join(home,'.gemini','antigravity-cli'),join(home,'.gemini')]){
    if(!existsSync(dir))continue;
    try{
      for(const entry of readdirSync(dir)){
        if(['hooks.json','mcp_config.json','executor.env','antigravity-cli','config','brain','log','updater'].includes(entry))continue;
        const full=join(dir,entry);
        const st=lstatSync(full);
        if(!st.isFile()||st.isSymbolicLink()||st.size===0)continue;
        if(entry==='settings.json'){
          try{const parsed=JSON.parse(readFileSync(full,'utf8'));if(object(parsed)&&Object.keys(parsed).length>0)return true;}catch{}
          continue;
        }
        return true;
      }
    }catch{}
  }
  return false;
}

export function assertCredentialBoundary(environment=process.env,nativeOptions={},options={}){
  if(options?.useHostProfile===true)return;
  if(nativeOptions.allowSharedOsKeyring===true)return;
  if(environment.GEMINI_API_KEY?.trim()||environment.ANTIGRAVITY_API_KEY?.trim())return;
  if(environment.AGY_ADC_AUTH==='true')return;
  const gac=environment.GOOGLE_APPLICATION_CREDENTIALS?.trim();
  if(gac&&isAbsolute(gac)&&existsSync(gac))return;
  if(hasPrivateAuthState(environment.HOME||environment.USERPROFILE))return;
  throw Error('agy_credentials_required: 未配置实例私有凭据（GEMINI_API_KEY / GOOGLE_APPLICATION_CREDENTIALS / AGY_ADC_AUTH / 实例私有配置），且未授权 allowSharedOsKeyring。');
}

/** Ensure Bernard's PreToolUse guard hook is registered in <HOME>/.gemini/config/hooks.json
 * without disturbing any user-defined hooks in the same file. */
export function ensureGuardHook(home,{platform=process.platform}={}){
  if(!home)return;
  const configDir=join(resolve(home),'.gemini','config');
  mkdirSync(configDir,{recursive:true,mode:0o700});
  const hooksFile=join(configDir,'hooks.json');
  let current={};
  if(existsSync(hooksFile)){
    const info=lstatSync(hooksFile);
    if(info.isSymbolicLink()||!info.isFile())throw Error('agy_hooks_file_must_be_private');
    try{
      const parsed=JSON.parse(readFileSync(hooksFile,'utf8'));
      if(!object(parsed))throw Error();
      current=parsed;
    }catch{throw Error('agy_hooks_config_invalid');}
  }
  const quote=platform==='win32'?winQuote:shellQuote;
  const command=`${quote(process.execPath)} --experimental-strip-types ${quote(HOOK_SCRIPT)}`;
  const desired={
    enabled:true,
    PreToolUse:[{matcher:'*',hooks:[{type:'command',command,timeout:15}]}],
  };
  const next={...current,[HOOK_KEY]:desired};
  const serialized=JSON.stringify(next,null,2)+'\n';
  if(existsSync(hooksFile)&&readFileSync(hooksFile,'utf8')===serialized)return;
  const tmp=`${hooksFile}.${process.pid}.${randomUUID().slice(0,8)}.tmp`;
  writeFileSync(tmp,serialized,{mode:0o600});
  renameSync(tmp,hooksFile);
}

function readInstanceMcpMap(home){
  if(!home)return {};
  const file=join(home,'.gemini','config','mcp_config.json');
  if(!existsSync(file))return {};
  const info=lstatSync(file);
  if(info.isSymbolicLink()||!info.isFile())throw Error('agy_mcp_config_must_be_private');
  let parsed;
  try{parsed=JSON.parse(readFileSync(file,'utf8'));}catch{return {};}
  return object(parsed?.mcpServers)?parsed.mcpServers:{};
}

export function readInstanceMcpServers(home){
  const map=readInstanceMcpMap(home);
  const servers=[];
  for(const [name,raw] of Object.entries(map)){
    if(!name||name==='bernard_branch'||!object(raw))continue;
    if(raw.disabled===true||raw.enabled===false)continue;
    if(typeof raw.command==='string'&&raw.command.trim()){
      const env=object(raw.env)?Object.entries(raw.env).map(([k,v])=>({name:String(k),value:String(v)})):[];
      servers.push({
        name,
        command:raw.command.trim(),
        args:Array.isArray(raw.args)?raw.args.map(String):[],
        env,
      });
    }else if((typeof raw.serverUrl==='string'&&raw.serverUrl.trim())||(typeof raw.url==='string'&&raw.url.trim())){
      const url=String(raw.serverUrl||raw.url).trim();
      const headers=object(raw.headers)?Object.entries(raw.headers).map(([k,v])=>({name:String(k),value:String(v)})):[];
      const type=raw.type==='sse'?'sse':'http';
      servers.push({type,name,url,headers});
    }
  }
  return servers;
}

export function buildAcpMcpServers(mcpServer,{home,review=false,extraMcpServers=[]}={}){
  const list=[];
  if(mcpServer&&mcpServer.command){
    const envArray=Object.entries(mcpServer.env||{}).map(([name,value])=>({name:String(name),value:String(value)}));
    list.push({
      name:'bernard_branch',
      command:String(mcpServer.command),
      args:Array.isArray(mcpServer.args)?mcpServer.args.map(String):[],
      env:envArray,
    });
  }
  if(!review){
    const nativeMap=home?readInstanceMcpMap(home):{};
    const nativeServers=home?readInstanceMcpServers(home):[];
    const seen=new Set(['bernard_branch',...Object.keys(nativeMap),...nativeServers.map(item=>item.name)]);
    list.push(...nativeServers);
    for(const extra of Array.isArray(extraMcpServers)?extraMcpServers:[]){
      if(!extra||!extra.name||!extra.command||seen.has(extra.name))continue;
      seen.add(extra.name);
      const envArray=Array.isArray(extra.env)
        ?extra.env.filter(item=>item&&typeof item.name==='string').map(item=>({name:String(item.name),value:String(item.value??'')}))
        :Object.entries(extra.env||{}).map(([name,value])=>({name:String(name),value:String(value)}));
      list.push({
        name:String(extra.name),
        command:String(extra.command),
        args:Array.isArray(extra.args)?extra.args.map(String):[],
        env:envArray,
      });
    }
  }
  return list;
}

function findOptionId(options,kinds){
  if(!Array.isArray(options))return undefined;
  for(const kind of kinds){
    const hit=options.find(item=>object(item)&&item.kind===kind&&typeof item.optionId==='string');
    if(hit)return hit.optionId;
  }
  return undefined;
}

function writeGuardState(file,state){
  if(!file)return;
  const payload=JSON.stringify({businessActive:state.businessActive!==false,counters:Object.fromEntries(state.counters||[])});
  const tmp=`${file}.${process.pid}.tmp`;
  writeFileSync(tmp,payload,{mode:0o600});
  renameSync(tmp,file);
}

/** Resolve ACP model & thought_level config options from Bernard's frozen runtime snapshot. */
export function planRuntimeConfigUpdates(sessionResult,runtime){
  if(!runtime||!object(runtime))return [];
  const updates=[];
  const configOptions=Array.isArray(sessionResult?.configOptions)?sessionResult.configOptions:[];
  const modelOpt=configOptions.find(opt=>opt?.id==='model'||opt?.category==='model');
  const thinkOpt=configOptions.find(opt=>opt?.id==='thought_level'||opt?.category==='thought_level');
  const modelValues=new Set((modelOpt?.options||[]).map(item=>item?.value).filter(Boolean));
  const availableModelIds=new Set((sessionResult?.models?.availableModels||[]).map(item=>item?.modelId).filter(Boolean));

  let requestedModel=typeof runtime.model==='string'&&runtime.model.trim()?runtime.model.trim():undefined;
  let requestedThought=typeof runtime.thoughtLevel==='string'&&runtime.thoughtLevel.trim()?runtime.thoughtLevel.trim().toLowerCase():undefined;

  if(requestedModel){
    const suffixMatch=THOUGHT_SUFFIX.exec(requestedModel);
    if(suffixMatch&&!modelValues.has(requestedModel)){
      const base=requestedModel.slice(0,-suffixMatch[0].length);
      if(modelValues.has(base)){
        requestedModel=base;
        if(!requestedThought)requestedThought=suffixMatch[1].toLowerCase();
      }
    }
    if(modelOpt){
      updates.push({method:'session/set_config_option',params:{configId:modelOpt.id,value:requestedModel}});
    }else if(availableModelIds.size){
      updates.push({method:'session/set_model',params:{modelId:requestedModel}});
    }else{
      updates.push({method:'session/set_config_option',params:{configId:'model',value:requestedModel}});
    }
  }
  if(requestedThought&&thinkOpt){
    updates.push({method:'session/set_config_option',params:{configId:thinkOpt.id,value:requestedThought}});
  }
  return updates;
}

export async function applyRuntimeConfigUpdates(acpRequest,sessionId,sessionRes,runtime,{warn=msg=>{try{process.stderr.write(msg+'\n');}catch{}}}={}){
  const warnings=[];
  const thoughtId=sessionRes?.configOptions?.find(opt=>opt?.id==='thought_level'||opt?.category==='thought_level')?.id||'thought_level';
  for(const step of planRuntimeConfigUpdates(sessionRes,runtime)){
    const isThought=step.method==='session/set_config_option'&&step.params?.configId===thoughtId;
    try{
      await acpRequest(step.method,{sessionId,...step.params});
    }catch(error){
      if(!isThought)throw error;
      const detail=String(error?.message||error||'thought_level_unsupported');
      const warning={code:'agy_thought_level_fallback',requested:step.params?.value??null,error:detail};
      warnings.push(warning);
      warn(`[bernard-agy] thought_level_fallback: requested=${warning.requested} error=${detail}`);
    }
  }
  return warnings;
}

export function acpSpawnArgs(nativeOptions={}){
  const args=['acp','--disable-telemetry'];
  if(nativeOptions.sandbox===true)args.push('--sandbox');
  // Never pass --dangerously-skip-permissions to agy: bypass mode is gated by
  // branchToolGuard in this host before approving permission requests.
  return args;
}

export async function serve({spawnProcess=spawn,environment=process.env}={}){
  const output=value=>process.stdout.write(JSON.stringify(value)+'\n');
  let child,sessionId,permissionSnapshot,guard,approvedSet=new Set(),business={businessActive:true},guardStateFile;
  let acpSerial=0,acpBuffer='',acpClosed=false,currentMode='default',availableModes=new Set(['default','accept-edits','plan']);
  let activePrompts=0,promptText='',promptUsage=null,promptUuids=[],aborting=false;
  const acpPending=new Map();
  const interactions=new Map();

  const cleanupGuardState=()=>{
    if(guardStateFile){try{rmSync(guardStateFile,{force:true});}catch{}guardStateFile=undefined;}
  };

  const finishInteractions=()=>{
    for(const item of interactions.values())item.cancel();
  };

  const requestInteraction=(request)=>new Promise(resolve=>{
    const rejectId=findOptionId(request.options,['reject_once','reject_always']);
    const cancelled=()=>rejectId?{outcome:{outcome:'selected',optionId:rejectId}}:{outcome:{outcome:'cancelled'}};
    const requestId=randomUUID();
    const finish=value=>{
      if(!interactions.delete(requestId))return;
      resolve(value);
      output({interactionClosed:{requestId}});
    };
    interactions.set(requestId,{finish,cancel:()=>finish(cancelled())});
    output({interaction:{requestId,...request}});
  });

  const acpSend=payload=>{
    if(!child||acpClosed||!child.stdin.writable)throw Error('agy_acp_not_running');
    child.stdin.write(JSON.stringify(payload)+'\n');
  };

  const acpRequest=(method,params={},timeoutMs=30000)=>new Promise((resolve,reject)=>{
    if(!child||acpClosed)return reject(Error('agy_acp_not_running'));
    const id=++acpSerial;
    const timer=timeoutMs>0?setTimeout(()=>{acpPending.delete(id);reject(Error(`agy_acp_timeout:${method}`));},timeoutMs):null;
    acpPending.set(id,{resolve,reject,timer});
    try{acpSend({jsonrpc:'2.0',id,method,params});}
    catch(error){if(timer)clearTimeout(timer);acpPending.delete(id);reject(error);}
  });

  const handlePermissionRequest=async(rpcId,params)=>{
    const options=Array.isArray(params?.options)?params.options:[];
    const allowId=findOptionId(options,['allow_once','allow_always']);
    const rejectId=findOptionId(options,['reject_once','reject_always']);
    const allowOutcome=()=>allowId?{outcome:{outcome:'selected',optionId:allowId}}:{outcome:{outcome:'cancelled'}};
    const denyOutcome=()=>rejectId?{outcome:{outcome:'selected',optionId:rejectId}}:{outcome:{outcome:'cancelled'}};

    const toolCall=object(params?.toolCall)?params.toolCall:{};
    const toolName=String(toolCall.toolName||toolCall.name||toolCall.title||'native_tool');
    const rawInput=object(toolCall.rawInput)?toolCall.rawInput:object(toolCall.args)?toolCall.args:{};
    const requestPayload={toolName,input:rawInput,toolCall,options};

    try{
      // Always evaluate branchToolGuard first (outbound, recursive, review, freeze, loop).
      if(guard){
        const verdict=await guard({toolCall:{name:toolName,args:rawInput},conversationId:sessionId});
        if(verdict.decision==='deny'){
          acpSend({jsonrpc:'2.0',id:rpcId,result:denyOutcome()});
          return;
        }
      }
      // Isolated review only permits host-approved Bernard review tools.
      if(permissionSnapshot?.review){
        const ok=approvedBernardTool({toolCall:{name:toolName,args:rawInput}},approvedSet);
        acpSend({jsonrpc:'2.0',id:rpcId,result:ok?allowOutcome():denyOutcome()});
        return;
      }
      // Host-approved Bernard branch MCP tools skip redundant native prompts.
      if(approvedBernardTool({toolCall:{name:toolName,args:rawInput}},approvedSet)){
        acpSend({jsonrpc:'2.0',id:rpcId,result:allowOutcome()});
        return;
      }
      // Plan confirmation and AskUserQuestion always route to the authenticated front user.
      if(permissionSnapshot?.bypass&&permissionSnapshot?.allowBypass&&!isPlanRequest(requestPayload)&&!isQuestionRequest(requestPayload)){
        acpSend({jsonrpc:'2.0',id:rpcId,result:allowOutcome()});
        return;
      }
      const response=await requestInteraction(requestPayload);
      acpSend({jsonrpc:'2.0',id:rpcId,result:response?.outcome?response:denyOutcome()});
    }catch{
      try{acpSend({jsonrpc:'2.0',id:rpcId,result:denyOutcome()});}catch{}
    }
  };

  const handleAcpMessage=message=>{
    // Response to our outgoing JSON-RPC request
    if(message.id!==undefined&&!message.method){
      const pending=acpPending.get(message.id);
      if(!pending)return;
      acpPending.delete(message.id);
      if(pending.timer)clearTimeout(pending.timer);
      if(message.error){
        const err=Error(String(message.error.message||'agy_acp_error'));
        err.code=message.error.code;
        err.data=message.error.data;
        pending.reject(err);
      }else{
        pending.resolve(message.result);
      }
      return;
    }
    // Incoming server request (e.g. session/request_permission)
    if(message.id!==undefined&&message.method){
      if(message.method==='session/request_permission'){
        void handlePermissionRequest(message.id,message.params);
      }else{
        try{acpSend({jsonrpc:'2.0',id:message.id,error:{code:-32601,message:`Unsupported client method: ${message.method}`}});}catch{}
      }
      return;
    }
    // Incoming server notification
    if(message.method==='session/update'){
      const update=message.params?.update;
      if(!object(update))return;
      if(update.sessionUpdate==='agent_message_chunk'&&update.content?.type==='text'&&typeof update.content.text==='string'){
        promptText+=update.content.text;
        output({event:{type:'text_delta',session_id:sessionId,text:update.content.text}});
      }else if(update.sessionUpdate==='usage_update'){
        promptUsage={used:update.used,size:update.size};
        output({event:{type:'usage',session_id:sessionId,usage:promptUsage}});
      }else if(update.sessionUpdate==='current_mode_update'&&typeof update.currentModeId==='string'){
        currentMode=update.currentModeId;
        output({event:{type:'system',subtype:'status',session_id:sessionId,mode:currentMode}});
      }else if(update.sessionUpdate==='tool_call'||update.sessionUpdate==='tool_call_update'){
        output({event:{type:'tool',session_id:sessionId,update}});
      }
    }
  };

  const stopChild=async()=>{
    acpClosed=true;
    finishInteractions();
    for(const item of acpPending.values()){if(item.timer)clearTimeout(item.timer);item.reject(Error('agy_acp_closed'));}
    acpPending.clear();
    if(child&&child.exitCode===null){
      try{child.stdin.end();}catch{}
      try{process.platform==='win32'?child.kill():child.kill('SIGTERM');}catch{}
      await Promise.race([
        new Promise(resolve=>child.once('exit',resolve)),
        new Promise(resolve=>setTimeout(resolve,1000)),
      ]);
      if(child.exitCode===null)try{process.platform==='win32'?child.kill():child.kill('SIGKILL');}catch{}
    }
    cleanupGuardState();
  };

  const effectiveHome=environment.HOME||environment.USERPROFILE;

  const handle=async request=>{
    const {id,op,params={}}=request;
    try{
      let value;
      if(op==='lookup'){
        value=lookupReceipts({home:effectiveHome,...params});
      }else if(op==='check'){
        const executable=agyExecutable(environment);
        value={ready:true,executable};
      }else if(op==='start'){
        if(child)throw Error('agy_session_already_started');
        const executable=agyExecutable(environment);
        const review=params.mode==='review';
        const useHostProfile=params.useHostProfile===true;
        const skipGuardHookInstall=params.skipGuardHookInstall===true;
        const native=validateAgyNativeOptions(params.nativeOptions||{});
        assertCredentialBoundary(environment,native,{useHostProfile});
        if(!skipGuardHookInstall){
          ensureGuardHook(effectiveHome);
        }

        business={businessActive:true};
        approvedSet=new Set(Array.isArray(params.approvedTools)?params.approvedTools:[]);
        guard=branchToolGuard(review?'review':'branch',[...approvedSet],business);
        permissionSnapshot=Object.freeze({
          review,
          bypass:!review&&native.mode==='bypass',
          allowBypass:!review&&native.allowDangerouslySkipPermissions===true,
        });

        const tmpDir=environment.TMPDIR||environment.TEMP||environment.TMP||effectiveHome||tmpdir();
        mkdirSync(tmpDir,{recursive:true,mode:0o700});
        guardStateFile=join(tmpDir,`agy-guard-${randomUUID()}.json`);
        writeGuardState(guardStateFile,{businessActive:true,counters:guard.counters});

        const childEnv={
          ...environment,
          AGY_CLI_DISABLE_AUTO_UPDATE:'true',
          BERNARD_AGY_GUARD_MODE:review?'review':'branch',
          BERNARD_AGY_APPROVED_TOOLS:[...approvedSet].join(','),
          BERNARD_AGY_GUARD_STATE_FILE:guardStateFile,
        };
        const args=acpSpawnArgs(review?{sandbox:false}:native);
        const spec=acpSpawnSpec(executable,args,childEnv);
        acpClosed=false;
        child=spawnProcess(spec.command,spec.args,{cwd:params.cwd,env:childEnv,stdio:['pipe','pipe','pipe'],...spec.options});
        const decoder=new StringDecoder('utf8');
        child.stdout.on('data',chunk=>{
          if(acpClosed)return;
          acpBuffer+=decoder.write(chunk);
          if(Buffer.byteLength(acpBuffer)>MAX_FRAME_BYTES){
            output({failure:'agy_acp_frame_limit'});
            void stopChild();
            return;
          }
          let nl;
          while((nl=acpBuffer.indexOf('\n'))>=0){
            const line=acpBuffer.slice(0,nl).trim();
            acpBuffer=acpBuffer.slice(nl+1);
            if(!line)continue;
            let parsed;
            try{parsed=JSON.parse(line);}catch{continue;}
            handleAcpMessage(parsed);
          }
        });
        child.stderr.on('data',chunk=>{try{process.stderr.write(String(chunk));}catch{}});
        child.on('error',err=>{
          if(!acpClosed)output({failure:`agy_acp_process_error: ${String(err?.message||err)}`});
          void stopChild();
        });
        child.on('exit',(code,signal)=>{
          const wasClosed=acpClosed;
          acpClosed=true;
          finishInteractions();
          for(const item of acpPending.values()){if(item.timer)clearTimeout(item.timer);item.reject(Error(`agy_acp_exited (code=${code}, signal=${signal})`));}
          acpPending.clear();
          if(!wasClosed){
            if(activePrompts>0)output({failure:`agy_acp_exited (code=${code}, signal=${signal})`});
            output({ended:true,code,signal});
          }
        });

        const initRes=await acpRequest('initialize',{
          protocolVersion:1,
          clientCapabilities:{fs:{readTextFile:false,writeTextFile:false},terminal:false},
          clientInfo:{name:'bernard-agy-branch',version:'1.0.0'},
        });
        const mcpServers=buildAcpMcpServers(params.mcpServer,{home:effectiveHome,review,extraMcpServers:review?[]:params.extraMcpServers});
        if(params.resume&&params.fork)throw Error('agy_session_start_conflict');
        const supportsFork=Boolean(initRes?.agentCapabilities?.sessionCapabilities?.fork||initRes?.agentCapabilities?.session_capabilities?.fork);
        if(params.fork&&!supportsFork){
          throw Error('agy_session_fork_unsupported: 当前 Antigravity CLI 不支持 ACP session/fork，请升级 agy 至 >= 1.5.23。');
        }
        const antigravityMeta={
          ...(params.instructions?{systemPrompt:{append:String(params.instructions)}}:{}),
          ...(mcpServers.some(server=>server?.name==='bernard_branch')?{eagerMcpServers:['bernard_branch']}:{}),
        };
        const meta=Object.keys(antigravityMeta).length?{antigravity:antigravityMeta}:undefined;

        const openSession=async()=>{
          if(params.fork){
            const res=await acpRequest('session/fork',{sessionId:params.fork,cwd:params.cwd,mcpServers,...(meta?{_meta:meta}:{})});
            if(!res?.sessionId||res.sessionId===params.fork)throw Error('agy_fork_session_id_invalid');
            return res;
          }
          if(params.resume){
            const res=await acpRequest('session/resume',{sessionId:params.resume,cwd:params.cwd,mcpServers,...(meta?{_meta:meta}:{})});
            return {...res,sessionId:res?.sessionId||params.resume};
          }
          return await acpRequest('session/new',{cwd:params.cwd,mcpServers,...(meta?{_meta:meta}:{})});
        };

        let sessionRes;
        try{
          sessionRes=await openSession();
        }catch(error){
          // When settings.json did not explicitly set modelProvider:"gemini"
          // but GEMINI_API_KEY is supplied, authenticate via public ACP method.
          if(error?.code===-32000&&environment.GEMINI_API_KEY?.trim()){
            await acpRequest('authenticate',{methodId:'gemini-api-key'});
            sessionRes=await openSession();
          }else{
            throw error;
          }
        }

        sessionId=sessionRes?.sessionId;
        if(!sessionId||typeof sessionId!=='string')throw Error('agy_session_id_missing');
        if(Array.isArray(sessionRes?.modes?.availableModes)){
          availableModes=new Set(sessionRes.modes.availableModes.map(item=>item?.id).filter(Boolean));
        }
        currentMode=sessionRes?.modes?.currentModeId||'default';

        // Apply requested execution mode (bypass stays on default ACP mode and is gated in host).
        const desiredMode=review?'default':native.mode&&native.mode!=='bypass'?native.mode:undefined;
        if(desiredMode&&desiredMode!==currentMode){
          if(!availableModes.has(desiredMode)&&desiredMode!=='auto')throw Error(`agy_mode_unsupported:${desiredMode}`);
          await acpRequest('session/set_mode',{sessionId,modeId:desiredMode});
          currentMode=desiredMode;
        }

        // Apply frozen runtime model and thought_level.
        // Model mismatch fails closed; unsupported thought_level warns and falls back to model default.
        const runtimeWarnings=await applyRuntimeConfigUpdates(acpRequest,sessionId,sessionRes,params.runtime);

        output({
          event:{
            type:'system',
            subtype:'init',
            session_id:sessionId,
            mode:currentMode,
            agent_info:initRes?.agentInfo,
            capabilities:initRes?.agentCapabilities,
            models:sessionRes?.models,
            config_options:sessionRes?.configOptions,
            ...(runtimeWarnings.length?{runtime_warnings:runtimeWarnings}:{}),
          },
        });
        value={started:true,sessionId,mode:currentMode,agentInfo:initRes?.agentInfo};
      }else if(op==='send'){
        if(!child||acpClosed||!sessionId)throw Error('agy_session_not_started');
        const uuid=params.uuid||randomUUID();
        const text=String(params.text||'');
        const markedText=`[bernard-input:${uuid}]\n${text}`;
        activePrompts++;
        promptUuids.push(uuid);
        // Fire session/prompt without blocking the control channel so concurrent
        // steering sends, permission callbacks, and cancel requests remain responsive.
        void acpRequest('session/prompt',{sessionId,prompt:[{type:'text',text:markedText}]},0)
          .then(res=>{
            activePrompts=Math.max(0,activePrompts-1);
            if(res?.usage)promptUsage=res.usage;
            if(activePrompts===0){
              const resultText=promptText.trim();
              const stopReason=String(res?.stopReason||'end_turn');
              const uuids=[...promptUuids];
              promptText='';
              promptUuids=[];
              const isError=stopReason==='error';
              output({
                event:{
                  type:'result',
                  subtype:stopReason==='end_turn'?'success':stopReason,
                  is_error:isError,
                  result:resultText,
                  stop_reason:stopReason,
                  usage:promptUsage,
                  session_id:sessionId,
                  user_message_uuids:uuids,
                },
              });
            }
          })
          .catch(error=>{
            activePrompts=Math.max(0,activePrompts-1);
            if(!aborting&&!acpClosed){
              output({failure:`agy_prompt_failed: ${String(error?.message||error)}`});
            }
          });
        value={queued:true,uuid,sessionId};
      }else if(op==='interactionResponse'){
        const item=interactions.get(params.requestId);
        if(!item)throw Error('agy_interaction_expired');
        item.finish(params.result);
        value={answered:true};
      }else if(op==='setMode'){
        if(!child||acpClosed||!sessionId||!agyModes.has(params.mode))throw Error('agy_mode_invalid');
        if(params.mode==='bypass'&&!permissionSnapshot?.allowBypass)throw Error('agy_bypass_capability_required');
        if(permissionSnapshot?.review&&params.mode!=='default')throw Error('agy_review_mode_fixed');
        if(params.mode==='bypass'){
          permissionSnapshot=Object.freeze({...permissionSnapshot,bypass:true});
        }else{
          permissionSnapshot=Object.freeze({...permissionSnapshot,bypass:false});
          await acpRequest('session/set_mode',{sessionId,modeId:params.mode});
          currentMode=params.mode;
        }
        value={mode:params.mode};
      }else if(op==='setBusinessActive'){
        business.businessActive=params.active===true;
        writeGuardState(guardStateFile,{businessActive:business.businessActive,counters:guard?.counters});
        value={businessActive:business.businessActive};
      }else if(op==='interrupt'){
        aborting=true;
        finishInteractions();
        if(child&&!acpClosed&&sessionId){
          try{acpSend({jsonrpc:'2.0',method:'session/cancel',params:{sessionId}});}catch{}
        }
        value={interrupted:true};
      }else if(op==='close'){
        aborting=true;
        if(child&&!acpClosed&&sessionId){
          try{await acpRequest('session/close',{sessionId},3000);}catch{}
        }
        await stopChild();
        value={closed:true};
      }else{
        throw Error('agy_host_operation_invalid');
      }
      output({id,value});
    }catch(error){
      output({id,error:String(error?.message||error)});
    }
  };

  process.on('exit',cleanupGuardState);
  const input=createInterface({input:process.stdin,crlfDelay:Infinity});
  input.on('line',line=>{
    if(!line.trim())return;
    let message;
    try{message=JSON.parse(line);}catch{return;}
    void handle(message);
  });
  input.on('close',()=>{void stopChild().finally(()=>process.exit(0));});
}

if(isMainModule(import.meta.url)){
  await serve();
}
