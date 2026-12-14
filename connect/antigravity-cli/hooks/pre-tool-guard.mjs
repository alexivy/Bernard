import {existsSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {directMessageDelivery} from '../../../core/agent/src/outbound-policy.ts';

const BERNARD_PREFIX=/^(?:mcp__bernard_branch__|mcp_bernard_branch_|bernard_branch[:/.])/;
const REVIEW_TOOLS=new Set(['bernard_mem_memory','bernard_review_read']);
const READ_ONLY_MEM_OPS=new Set(['topics','search','read','revisions']);

const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const stable=value=>Array.isArray(value)?value.map(stable):
  object(value)?Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])])):value;

/** Extract normalized tool identity from Antigravity PreToolUse hook payloads
 * (camelCase toolCall.{name,args} including lazy call_mcp_tool and eager
 * mcp_<server>_<tool>) as well as host-side ACP permission checks. */
export function extractToolInvocation(input={}){
  const toolCall=object(input.toolCall)?input.toolCall:{};
  const rawName=String(toolCall.name||input.toolName||input.tool_name||'').trim();
  const rawArgs=object(toolCall.args)?toolCall.args:object(input.input)?input.input:object(input.tool_input)?input.tool_input:{};
  if(rawName==='call_mcp_tool'){
    const server=String(rawArgs.ServerName||rawArgs.serverName||rawArgs.server||'').trim();
    const tool=String(rawArgs.ToolName||rawArgs.toolName||rawArgs.tool||'').trim();
    const args=object(rawArgs.Arguments)?rawArgs.Arguments:object(rawArgs.arguments)?rawArgs.arguments:{};
    return {
      rawName,
      effectiveName:server?`mcp_${server}_${tool}`:tool||rawName,
      toolName:tool||rawName,
      mcpServer:server||undefined,
      isBernardTool:server==='bernard_branch',
      args,
    };
  }
  if(BERNARD_PREFIX.test(rawName)){
    const tool=rawName.replace(BERNARD_PREFIX,'');
    return {rawName,effectiveName:rawName,toolName:tool,mcpServer:'bernard_branch',isBernardTool:true,args:rawArgs};
  }
  const eagerMatch=/^mcp_([a-z0-9-]+)_(.+)$/i.exec(rawName);
  if(eagerMatch){
    return {rawName,effectiveName:rawName,toolName:eagerMatch[2],mcpServer:eagerMatch[1],isBernardTool:eagerMatch[1]==='bernard_branch',args:rawArgs};
  }
  return {
    rawName,
    effectiveName:rawName,
    toolName:rawName,
    mcpServer:typeof input.mcp_server==='string'&&input.mcp_server?input.mcp_server:undefined,
    isBernardTool:false,
    args:rawArgs,
  };
}

export function approvedBernardTool(input,approved){
  if(!approved)return false;
  const set=approved instanceof Set?approved:new Set(approved);
  const info=typeof input==='string'?extractToolInvocation({toolName:input}):extractToolInvocation(input);
  return info.isBernardTool&&set.has(info.toolName);
}

/** Shared guard for ACP permission interception and Antigravity PreToolUse hooks.
 * Enforces outbound IM blocking, recursive task blocking, review isolation,
 * post-business freeze, and 3/5/3 repeat loop protection per agent/conversation. */
export function branchToolGuard(mode='branch',approvedTools=[],state={businessActive:true},counters=new Map()){
  const approved=new Set(approvedTools);
  const guard=async input=>{
    const info=extractToolInvocation(input);
    const {rawName,effectiveName,toolName,mcpServer,isBernardTool,args}=info;
    let reason;
    // Antigravity's native subagent messaging tool is `send_message` (not MCP).
    const internalMessage=(rawName==='send_message'||rawName==='SendMessage')&&!mcpServer;
    if((!internalMessage&&directMessageDelivery(toolName,args))||
      /(?:^|__|_|:|\/)tada_tasks$/i.test(effectiveName)||
      /^(?:SendUserMessage|SendUserFile|PushNotification)$/.test(toolName)){
      reason='分支只交内部结果，不直接外发Web/IM或递归创建Bernard任务。';
    }
    if(toolName==='bernard_mem_memory'&&!READ_ONLY_MEM_OPS.has(String(args.op))){
      reason='当前分支共享记忆只读，仅允许 topics/search/read/revisions；待沉淀候选请交由 main 写入。';
    }
    if(toolName==='bernard_mem_context'||toolName==='bernard_verified_tool'){
      reason='当前分支共享记忆只读，不开放上下文统计或工具目录写入。';
    }
    if(mode==='review'){
      const allowed=isBernardTool&&REVIEW_TOOLS.has(toolName);
      if(!allowed)reason='隔离只读复盘仅允许检索共享记忆与读取复盘文件，请输出复盘报告交由 main 处理。';
    }
    if(mode!=='review'&&state.businessActive===false){
      reason='Bernard业务轮次已经结束或暂停；此工具调用未执行。';
    }
    const key=String(input?.agent_id||input?.agentId||input?.conversationId||'main');
    const counter=counters.get(key)||{signature:'',count:0,blocks:0};
    const current=JSON.stringify([effectiveName,stable(args)]);
    counter.count=current===counter.signature?counter.count+1:1;
    counter.signature=current;
    counters.set(key,counter);
    if(counter.count>=5){counter.blocks++;reason='重复工具调用已阻止，请调整方法。';}
    if(counter.blocks>=3)return {decision:'deny',reason:'重复工具调用触发循环保护。',abortLoop:true};
    if(reason)return {decision:'deny',reason};
    if(isBernardTool&&approved.has(toolName)){
      if(counter.count>=3)return {decision:'auto_approve',reason:'Bernard内部工具由宿主校验；注意相同工具参数已连续重复，请核对已有结果并调整方法。',warnRepeat:true};
      return {decision:'auto_approve',reason:'Bernard内部工具由宿主校验。'};
    }
    if(counter.count>=3)return {decision:'allow',reason:'内部循环保护：相同工具参数已连续重复，请核对已有结果并调整方法。',warnRepeat:true};
    return {decision:'allow'};
  };
  guard.reset=()=>counters.clear();
  guard.counters=counters;
  return guard;
}

function loadState(file){
  if(!file||!existsSync(file))return {businessActive:true,counters:{}};
  try{
    const parsed=JSON.parse(readFileSync(file,'utf8'));
    if(!object(parsed))return {businessActive:true,counters:{}};
    return {businessActive:parsed.businessActive!==false,counters:object(parsed.counters)?parsed.counters:{}};
  }catch{
    return {businessActive:true,counters:{}};
  }
}

function saveState(file,state,counters){
  if(!file)return;
  const serialized=JSON.stringify({businessActive:state.businessActive!==false,counters:Object.fromEntries(counters)});
  const tmp=`${file}.${process.pid}.tmp`;
  try{
    writeFileSync(tmp,serialized,{mode:0o600});
    renameSync(tmp,file);
  }catch{
    try{writeFileSync(file,serialized,{mode:0o600});}catch{}
  }
}

const isMainEntry=Boolean(process.argv[1])&&(
  process.platform==='win32'
    ?resolve(fileURLToPath(import.meta.url)).toLowerCase()===resolve(process.argv[1]).toLowerCase()
    :resolve(fileURLToPath(import.meta.url))===resolve(process.argv[1])
);

if(isMainEntry){
  const raw=readFileSync(0,'utf8').trim();
  const payload=raw?JSON.parse(raw):{};
  // When invoked outside a Bernard-managed ACP session (e.g. `--native agy`),
  // pass through without altering manual CLI behavior.
  const stateFile=process.env.BERNARD_AGY_GUARD_STATE_FILE||'';
  const mode=process.env.BERNARD_AGY_GUARD_MODE||'';
  if(!stateFile&&!mode){
    process.stdout.write(JSON.stringify({decision:'allow'})+'\n');
    process.exit(0);
  }
  const persisted=loadState(stateFile);
  const counters=new Map(Object.entries(persisted.counters||{}));
  const state={businessActive:persisted.businessActive};
  const approved=String(process.env.BERNARD_AGY_APPROVED_TOOLS||'').split(',').map(item=>item.trim()).filter(Boolean);
  const result=await branchToolGuard(mode==='review'?'review':'branch',approved,state,counters)(payload);
  saveState(stateFile,state,counters);
  const output={decision:result.decision,...(result.reason?{reason:result.reason}:{})};
  process.stdout.write(JSON.stringify(output)+'\n');
}
