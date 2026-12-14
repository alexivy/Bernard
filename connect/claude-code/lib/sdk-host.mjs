/** The SDK's session readers use process environment. Run this host in the
 * instance environment rather than changing the broker's global environment. */
import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {accessSync,constants,statSync} from 'node:fs';
import {isAbsolute} from 'node:path';
import {directMessageDelivery} from '../../../core/agent/src/outbound-policy.ts';
import {permissionModes,validateClaudeNativeOptions} from './native-options.mjs';

const textOf=message=>typeof message?.content==='string'?message.content:(message?.content||[]).filter(item=>item.type==='text').map(item=>item.text).join('\n');
// The CLI writes its own user-role entries (task notifications, queued
// commands, Skill and other meta text). They are not inputs from Bernard.
export const injectedUserMessage=item=>item.is_meta===true||item.isMeta===true||item.isQueuedCommand===true||item.isCompactSummary===true||
  item.isSynthetic===true||['task-notification','auto-continuation','observer','observer-activity'].includes(item.origin?.kind);
/** Receipts are matched by the UUID Bernard sent. latestInput is the newest
 * Bernard-sent input found; latestUser is the newest genuine user entry. */
export async function lookupReceipts(sdk,{sessionId,cwd,targets=[],inputs=[],recorded:wanted=[],auditUsers=false}){
  const found=[],seen=new Set(),own=new Set(inputs),asked=new Set(wanted),recorded=[],users=[];let latestUser,latestInput;
  for(let offset=0;;){
    const page=await sdk.getSessionMessages(sessionId,{dir:cwd,offset,limit:100});
    if(!Array.isArray(page))throw Error('claude_session_messages_invalid');
    for(const item of page){
      if(item.session_id!==sessionId||typeof item.uuid!=='string'||seen.has(item.uuid))throw Error('claude_session_evidence_invalid');
      seen.add(item.uuid);
      if(item.type==='user'&&asked.has(item.uuid))recorded.push(item.uuid);
      if(item.type!=='user'||item.parent_tool_use_id||injectedUserMessage(item))continue;
      const body=textOf(item.message);
      if(!body)continue;
      if(auditUsers)users.push(item.uuid);
      latestUser=item.uuid;if(own.has(item.uuid))latestInput=item.uuid;
      for(const target of targets)if(typeof target.text==='string'&&target.text.length&&(!target.uuid||target.uuid===item.uuid)&&body.includes(target.text))
        found.push({id:target.id,entry_id:item.uuid});
    }
    if(page.length<100)break;
    offset+=page.length;
  }
  return {found,latestUser,latestInput,recorded,...(auditUsers?{users}:{})};
}
function inbox(){
  const items=[];let next,ended=false;
  return {push:item=>{if(ended)throw Error('claude_input_closed');if(next){const resolve=next;next=undefined;resolve({value:item,done:false});}else items.push(item);},
    end(){ended=true;next?.({done:true});next=undefined;},
    [Symbol.asyncIterator](){return this;},next(){return items.length?Promise.resolve({value:items.shift(),done:false}):ended?Promise.resolve({done:true}):new Promise(resolve=>next=resolve);}};
}
const bernardTool=name=>String(name||'').startsWith('mcp__bernard_branch__');
/** Bernard's own branch tools are host-validated and never need a native
 * approval, matching Codex approval_mode:'approve'. Outbound, recursive and
 * repeat rules below still deny them first. */
export function approvedBernardTool(name,approved){return bernardTool(name)&&approved.has(String(name).slice('mcp__bernard_branch__'.length));}
export function branchToolGuard(mode,approvedTools=[],state={businessActive:true}){
  const counters=new Map(),approved=new Set(approvedTools);
  const stable=value=>Array.isArray(value)?value.map(stable):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])])):value;
  const guard=async input=>{
    const name=String(input.tool_name||'').replace(/^mcp__bernard_branch__/,''),args=input.tool_input||{};
    let reason;
    // SendMessage is native Agent/team communication, not an IM send. Keep
    // provenance when deciding: an MCP tool with that name is not the builtin.
    const internalMessage=input.tool_name==='SendMessage'&&!input.mcp_server;
    if(!internalMessage&&directMessageDelivery(name,args)||/(?:^|__)tada_tasks$/i.test(name)||/^(?:SendUserMessage|SendUserFile|PushNotification)$/.test(name))reason='分支只交内部结果，不直接外发Web/IM或递归创建Bernard任务。';
    if(name==='bernard_mem_memory'&&!['topics','search','read','revisions'].includes(String(args.op)))reason='当前分支共享记忆只读，仅允许 topics/search/read/revisions；待沉淀候选请交由 main 写入。';
    if(name==='bernard_mem_context'||name==='bernard_verified_tool')reason='当前分支共享记忆只读，不开放上下文统计或工具目录写入。';
    if(mode==='review'&&!/^(?:ToolSearch|bernard_mem_memory|bernard_review_read)$/.test(name))reason='隔离只读复盘仅允许检索共享记忆与读取复盘文件，请输出复盘报告交由 main 处理。';
    // Like Codex businessActive: once the business turn settles or pauses, a
    // still-running native subagent cannot keep acting on the task.
    if(mode!=='review'&&state.businessActive===false)reason='Bernard业务轮次已经结束或暂停；此工具调用未执行。';
    const key=input.agent_id||'main',counter=counters.get(key)||{signature:'',count:0,blocks:0};
    const current=JSON.stringify([input.tool_name,stable(args)]);counter.count=current===counter.signature?counter.count+1:1;counter.signature=current;counters.set(key,counter);
    if(counter.count>=5){counter.blocks++;reason='重复工具调用已阻止，请调整方法。';}
    if(counter.blocks>=3)return {continue:false,stopReason:'重复工具调用触发循环保护。'};
    if(reason)return {hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:reason}};
    const allow=mode!=='review'&&approvedBernardTool(input.tool_name,approved)?{permissionDecision:'allow',permissionDecisionReason:'Bernard内部工具由宿主校验。'}:{};
    if(counter.count>=3)return {hookSpecificOutput:{hookEventName:'PreToolUse',...allow,additionalContext:'内部循环保护：相同工具参数已连续重复，请核对已有结果并调整方法。'}};
    return allow.permissionDecision?{hookSpecificOutput:{hookEventName:'PreToolUse',...allow}}:{};
  };
  guard.reset=()=>counters.clear();return guard;
}
export function claudeExecutable(environment=process.env){
  const executable=environment.BERNARD_CLAUDE_EXECUTABLE;
  if(executable===undefined||executable==='')return;
  if(!isAbsolute(executable))throw Error('claude_executable_must_be_absolute');
  try{if(!statSync(executable).isFile())throw Error();accessSync(executable,constants.X_OK);}catch{throw Error('claude_executable_unavailable');}
  return executable;
}
export function queryOptions(params,{environment=process.env,canUseTool,onElicitation,hooks}={}){
  const review=params.mode==='review',native=validateClaudeNativeOptions(params.nativeOptions||{});
  const executable=claudeExecutable(environment);
  const extraMcp=!review&&params.extraMcpServers&&typeof params.extraMcpServers==='object'&&!Array.isArray(params.extraMcpServers)
    ?Object.fromEntries(Object.entries(params.extraMcpServers).filter(([name,cfg])=>name&&name!=='bernard_branch'&&cfg&&typeof cfg==='object'))
    :{};
  return {cwd:params.cwd,env:environment,systemPrompt:{type:'preset',preset:'claude_code',...(params.instructions?{append:params.instructions}:{})},
    // Review still needs the instance's native authentication/model settings.
    // File/plugin hooks are disabled there. The internal bridge independently
    // checks its review catalog, with no native shell/file/skill or discovered MCP tools.
    settingSources:review?['user']:['user','project','local'],
    ...(params.resume?{resume:params.resume}:{}),...(!params.resume?{sessionId:params.sessionId}:{}),
    ...(params.runtime?{model:params.runtime.model,thinking:params.runtime.thinking,effort:params.runtime.effort}:{}),
    ...(executable?{pathToClaudeCodeExecutable:executable}:{}),
    ...(review?{tools:[],skills:[],plugins:[],strictMcpConfig:true,settings:{disableAllHooks:true},permissionMode:'default',allowDangerouslySkipPermissions:false}:native),
    mcpServers:{...extraMcp,bernard_branch:params.mcpServer},
    allowedTools:(params.approvedTools||[]).map(name=>'mcp__bernard_branch__'+name),hooks,canUseTool,onElicitation,
    // The CLI's stderr reaches the host's stderr, which the adapter keeps as a diagnostic tail.
    stderr:data=>{try{process.stderr.write(String(data));}catch{}},
    extraArgs:{'replay-user-messages':null}};
}
export async function serve(sdk){
  const output=value=>process.stdout.write(JSON.stringify(value)+'\n');
  let query,queue,task,permissionSnapshot,business={businessActive:true};const interactions=new Map();
  const finishInteractions=()=>{for(const item of interactions.values())item.cancel();};
  const requestInteraction=(request,options={})=>new Promise(resolve=>{
    const cancelled=()=>request.type==='elicitation'?{action:'cancel'}:{behavior:'deny',message:'原生操作已取消。',interrupt:true};
    if(options.signal?.aborted)return resolve(cancelled());
    const requestId=randomUUID(),cancel=()=>finish(cancelled());
    const finish=value=>{if(!interactions.delete(requestId))return;options.signal?.removeEventListener('abort',cancel);resolve(value);output({interactionClosed:{requestId}});};
    interactions.set(requestId,{finish,cancel,type:request.type});options.signal?.addEventListener('abort',cancel,{once:true});
    const {signal,...details}=options;
    output({interaction:{requestId,...request,details}});
  });
  const ask=(name,input,options)=>requestInteraction({type:'permission',toolName:name,input},options);
  const elicit=(input,options)=>requestInteraction({type:'elicitation',input},options);
  const handle=async request=>{
    const {id,op,params={}}=request;
    try{
      let value;
      if(op==='lookup')value=await lookupReceipts(sdk,params);
      else if(op==='fork')value=await sdk.forkSession(params.sessionId,{dir:params.cwd});
      else if(op==='check'){claudeExecutable();value={ready:typeof sdk.query==='function'&&typeof sdk.getSessionMessages==='function'&&typeof sdk.forkSession==='function'};}
      else if(op==='start'){
        if(query)throw Error('claude_query_already_started');
        queue=inbox();
        business={businessActive:true};
        const guard=branchToolGuard(params.mode,params.approvedTools||[],business),approved=new Set(params.approvedTools||[]);
        // Native subagents receive the same branch rules as the main thread.
        const subagent=async()=>params.mode==='review'||!params.instructions?{}:{hookSpecificOutput:{hookEventName:'SubagentStart',additionalContext:params.instructions}};
        const hooks={PreToolUse:[{hooks:[guard]}],UserPromptSubmit:[{hooks:[async()=>{guard.reset();return {}; }]}],SubagentStart:[{hooks:[subagent]}]};
        const options=queryOptions(params,{hooks,
          // Plan mode can still route a non-read-only tool here after the hook.
          canUseTool:params.mode==='review'?async()=>({behavior:'deny',message:'隔离复盘不请求扩展权限。'}):
            async(name,input,options)=>approvedBernardTool(name,approved)?{behavior:'allow',updatedInput:input}:ask(name,input,options),
          onElicitation:params.mode==='review'?async()=>({action:'decline'}):elicit});
        permissionSnapshot=Object.freeze({review:params.mode==='review',allowBypass:options.allowDangerouslySkipPermissions===true});
        query=sdk.query({prompt:queue,options});
        task=(async()=>{try{for await(const event of query)output({event});}catch(error){output({failure:String(error.message||error)});}finally{output({ended:true});}})();
        const initialized=await query.initializationResult();
        value={started:true,commands:initialized.commands?.map(command=>command.name)||[]};
      }else if(op==='send'){
        if(!queue)throw Error('claude_query_not_started');
        queue.push({type:'user',uuid:params.uuid||randomUUID(),session_id:params.sessionId,message:{role:'user',content:params.text},parent_tool_use_id:null});value={queued:true};
      }else if(op==='interactionResponse'){
        const item=interactions.get(params.requestId);if(!item)throw Error('claude_interaction_expired');
        if(item.type==='elicitation'?!['accept','decline','cancel'].includes(params.result?.action):!['allow','deny'].includes(params.result?.behavior))throw Error('claude_interaction_result_invalid');
        item.finish(params.result);value={answered:true};
      }else if(op==='setPermissionMode'){
        if(!query||!permissionModes.has(params.permissionMode))throw Error('claude_permission_mode_invalid');
        if(params.permissionMode==='bypassPermissions'&&!permissionSnapshot?.allowBypass)throw Error('claude_bypass_capability_required');
        if(permissionSnapshot?.review&&params.permissionMode!=='default')throw Error('claude_review_permission_mode_fixed');
        await query.setPermissionMode(params.permissionMode);value={permissionMode:params.permissionMode};
      }else if(op==='setBusinessActive'){business.businessActive=params.active===true;value={businessActive:business.businessActive};}
      else if(op==='interrupt'){finishInteractions();await query?.interrupt();value={interrupted:true};}
      else if(op==='close'){finishInteractions();queue?.end();query?.close();await task;value={closed:true};}
      else throw Error('claude_host_operation_invalid');
      output({id,value});
    }catch(error){output({id,error:String(error.message||error)});}
  };
  const lines=createInterface({input:process.stdin,crlfDelay:Infinity});
  for await(const line of lines){
    if(Buffer.byteLength(line)>16*1024*1024){output({failure:'claude_host_frame_limit'});break;}
    try{void handle(JSON.parse(line));}catch{output({failure:'claude_host_invalid_json'});}
  }
  finishInteractions();queue?.end();query?.close();await task;
}
if(import.meta.url===pathToFileURL(process.argv[1]||'').href)await serve(await import('@anthropic-ai/claude-agent-sdk'));
