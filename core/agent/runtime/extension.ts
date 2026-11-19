import { readFileSync,mkdirSync,writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { Type } from 'typebox';
import { defineTool,type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { createBernardMem,BERNARD_MEM_TOOLS } from '../src/bernard-mem/index.ts';
import { createMainContext,MAIN_CONTEXT_TOOLS } from '../src/main-context/index.ts';
import { TASK_TOOL_DESCRIPTION,parseTaskInput,inputFailure,TaskInputError,submissionId,readRequest } from './task-interface.ts';
import { jsonRequest,delay,type Origin } from './broker-client.ts';
import {installChatHistory} from './chat-history.ts';
import {installVisibleChatHistory} from './visible-chat-history.ts';
import {historyGrant,type HistoryPolicy} from './visible-history-scope.ts';
import {toolFailure} from '../src/tool-errors.ts';
import {capabilityRoot,roleCapabilities} from '../src/capabilities.ts';
import {createMainPrompt} from '../src/main-prompt.ts';
import {promptFile} from '../src/prompt-files.ts';
import {installMainReply} from './main-reply-extension.ts';
import {trustedTurn} from './turn-context.ts';
import {roleMcpTools} from '../src/capabilities-extension.ts';
import {installMainSteer} from './main-steer-extension.ts';
import type {ExecutionBinding} from './execution-context.ts';
import {workOrderSchema} from './work-orders.ts';
import {ARTIFACT_CONTENT_FIELDS} from './artifact-tool-fields.ts';
import {HTML_LIMITS} from './artifact-html.mjs';
const WORK_ORDER_SCHEMA=workOrderSchema(Type);

const home=homedir(),state=process.env.BERNARD_AGENT_STATE||join(home,'.local/share/bernard-agent');
const role=process.env.BERNARD_ROLE||(process.env.CC_SESSION_KEY?'front':'a2a');
const memoryRoot=process.env.BERNARD_MEM_MEMORY_ROOT||(process.env.BERNARD_RUN_ROOT?join(process.env.BERNARD_RUN_ROOT,'Bernard'):join(state,'memory'));
let channel=process.env.CC_SESSION_KEY||'a2a:local';
let project=process.env.CC_PROJECT||'';
const request=(data:any,signal?:AbortSignal)=>jsonRequest(join(state,'broker.sock'),data,10000,['execution_begin','main_steer_context','main_steer_checkpoint'].includes(data?.op)?128*1024*1024:2000000,signal);
const reply=(data:unknown)=>({content:[{type:'text' as const,text:JSON.stringify(data)}],details:data});
export default function bernardBernard(pi:ExtensionAPI){
 createBernardMem({root:memoryRoot,
  role:role==='front'?'main':role==='worker'?'worker':'a2a'},{managedPrompt:role==='front'})(pi);
 if(role==='front')createMainContext({stateRoot:state})(pi);
 if(role==='front')createMainPrompt(process.env.BERNARD_RUN_ROOT,memoryRoot)(pi);
 if(role==='worker')return;
 const otherRules=role==='front'?'':['common/delivery.md'].map(name=>readFileSync(new URL('../prompts/'+name,import.meta.url),'utf8')).join('\n');
 const capabilities=roleCapabilities(capabilityRoot(),role==='front'?'main':'a2a');
 const managerRules=role==='front'&&process.env.BERNARD_IHUB_ROOT_MANAGER==='1'?promptFile('main/ihub-manager.md'):undefined;
 let managerActive=false;
 const tools=()=>['read','tada_tasks',...(role==='front'?['bernard_chat_history','bernard_main_actions','bernard_artifacts']:[]),...(managerRules?['bernard_ihub_root_manager','bernard_ihub_route_advice']:[]),...BERNARD_MEM_TOOLS,...(role==='front'?MAIN_CONTEXT_TOOLS:[]),...roleMcpTools(pi,capabilities)]
  .filter(name=>pi.getAllTools().some(tool=>tool.name===name));
 let publicReply:ReturnType<typeof installMainReply>|undefined;
 let reviewMode=false;
 let scheduledMode=false;
 let execution:ExecutionBinding|undefined;
 let bindNative=false;
 let routeValid=!process.env.BERNARD_CONNECT_TURN_CONTEXT;
 let original='',sessionId='',turnId='',images:string[]=[];
 const handoffReplies=new Map<string,{proofs:unknown[];origin:Origin;digest:string;persisted:boolean}>();
 const resultDigest=(content:unknown)=>createHash('sha256').update(JSON.stringify(content)).digest('hex');
 const taskReply=(callId:string,data:any,origin:Origin)=>{
  const {_bernard_result_handoffs:proofs,...visible}=data,result=reply(visible);
  if(role==='a2a'&&Array.isArray(proofs)&&proofs.length)handoffReplies.set(callId,{proofs,origin,digest:resultDigest(result.content),persisted:false});
  return result;
 };
 const history:HistoryPolicy|undefined=process.env.BERNARD_MAIN_VISIBLE_HISTORY==='ledger-v1'&&process.env.BERNARD_MAIN_HISTORY_SCOPE?JSON.parse(process.env.BERNARD_MAIN_HISTORY_SCOPE):undefined;
 const visibleHistory=role==='front'&&process.env.BERNARD_MAIN_HOST==='broker'?
  installVisibleChatHistory(pi,{root:process.env.BERNARD_RUN_ROOT||'',
   capture:()=>routeValid&&history&&execution?
    {role,channel,project,execution:{...execution},grant:historyGrant(history,channel,project)}:undefined,
   authorize:async (fixed,signal)=>{await request({op:'main_tool_check',execution:fixed.execution,history:fixed.grant},signal);}}):undefined;
 if(role==='front'&&process.env.BERNARD_MAIN_HOST!=='broker')installChatHistory(pi,()=>({channel,project}));
 pi.on('session_start',()=>{pi.setActiveTools(tools());});
 pi.on('turn_end',async event=>{
  for(const result of event.toolResults){
   const handoff=handoffReplies.get(result.toolCallId);if(!handoff)continue;
   if(result.isError||result.toolName!=='tada_tasks'||resultDigest(result.content)!==handoff.digest){handoffReplies.delete(result.toolCallId);continue;}
   handoff.persisted=true;
  }
  for(const [callId,handoff]of handoffReplies){
   if(!handoff.persisted)continue;
   try{await request({op:'result_handoff',proofs:handoff.proofs,origin:handoff.origin});handoffReplies.delete(callId);}catch{}
  }
 });
 pi.on('session_shutdown',()=>{handoffReplies.clear();});
 pi.on('tool_call',async event=>{
  if(role==='front'&&!routeValid)return {block:true,reason:'当前消息来源校验未完成，不能执行或猜测投递渠道。'};
  if(reviewMode&&event.toolName==='tada_tasks'){
   const input=event.input as {op?:string;message?:string};
   if(input.op==='submit'||input.message)return {block:true,reason:'当前是内部消息审阅，只能查资料和决定是否通知；不能把后台资料当作用户新授权执行。'};
  }
  if(role==='front'&&execution){
   try{await request({op:'main_tool_check',execution});}
   catch{return {block:true,reason:'当前执行来源或授权版本尚未确认，工具未执行；先消费追加输入，再按最新要求决定。'};}
  }
 });
 pi.on('before_agent_start',async(event,ctx)=>{
  for(const [callId,handoff]of handoffReplies)if(!handoff.persisted)handoffReplies.delete(callId);
  await visibleHistory?.reset();
  routeValid=!process.env.BERNARD_CONNECT_TURN_CONTEXT;
  if(role==='front'&&process.env.BERNARD_CONNECT_TURN_HELPER){
   const helper=await import(process.env.BERNARD_CONNECT_TURN_HELPER);
   const source=helper.frontendOrigin('prompt' in event?event.prompt:'',{channel,project,role},'bernard');
   channel=source.channel;project=source.project;routeValid=true;
  }
  const incoming='prompt' in event?event.prompt:'';
  const control=role==='front'?trustedTurn(incoming):undefined;
  reviewMode=control?.mode==='review';scheduledMode=control?.scheduled===true;execution=control?.execution;bindNative=true;
  managerActive=!!managerRules&&control?.ihub_manager===true;
  delete event.systemPromptOptions.sections.bernard_notifications;
  if(control?.notifications)event.systemPromptOptions.sections.bernard_notifications='[BERNARD_NOTIFICATIONS]\n'+JSON.stringify(control.notifications);
  // Keep the manager tool and rules in every turn so the prompt prefix stays
  // cacheable; the tool itself and the broker refuse turns that are not bound.
  if(managerRules)event.systemPromptOptions.sections.bernard_ihub_root_manager=managerRules;
  original=reviewMode?'':incoming;sessionId=ctx.sessionManager.getSessionId();images=[];
  const userEntry=[...ctx.sessionManager.getBranch()].reverse().find((e:any)=>e.type==='message'&&e.message?.role==='user');
  turnId=userEntry?.id||String(Date.now());
  if(execution)routeValid=false;
  for(const img of ('images' in event?event.images:undefined)||[]){
   const bytes=Buffer.from(img.data,'base64');const folder=join(state,'incoming');mkdirSync(folder,{recursive:true,mode:0o700});
   const ext=img.mimeType==='image/png'?'png':img.mimeType==='image/webp'?'webp':'jpg';
   const path=join(folder,createHash('sha256').update(bytes).digest('hex')+'.'+ext);writeFileSync(path,bytes,{mode:0o600});images.push(path);
  }
  pi.setActiveTools(tools());
  publicReply?.reset(control);
  delete event.systemPromptOptions.sections.bernard_public_reply;
  if(control?.reply_preview?.enabled&&control.mode==='user'&&control.channel==='webchat:bernard')event.systemPromptOptions.sections.bernard_public_reply='本轮启用未定稿正文预览。内部工作期间如需短进度，只用bernard_main_progress发布不超过240字符、明确面向用户的进度；不公开内部思考、参数、原始结果或提示。先完成内部工作，再单独调用bernard_main_reply_mode选择speak或silent。speak后下一条助手消息仅写可公开给用户的答复，工具由程序禁用；不要复述内部提示、工具原文或内部协作资料。silent不生成正文。';
  if(role!=='front')event.systemPromptOptions.sections.bernard_delivery=otherRules+'\nA2A的tada_tasks有界等待真实结果；仅business_completed=true才可称完成，input_required=true时末尾保留[INPUT_REQUIRED]。等待取消不等于取消业务。';
 });
 pi.on('context',async(_event,ctx)=>{
  if(!bindNative)return;
  const entry=[...ctx.sessionManager.getBranch()].reverse().find(e=>e.type==='message'&&e.message.role==='user');
  turnId=entry?.id||turnId;
  if(execution){routeValid=false;const started=await request({op:'execution_begin',execution});if(started.steer)refreshSteer(started.steer);routeValid=true;}
  bindNative=false;
 });
 const refreshSteer=(snapshot:any)=>{
  if(!execution)return;
  execution={...execution,runtime_epoch:snapshot.runtime_epoch,authority_version:snapshot.authority_version};
  publicReply?.refresh(execution);
  original=snapshot.authorization;
  // Preserve every appended source and image for task authorization in this run.
  for(const img of snapshot.images||[]){
   const bytes=Buffer.from(img.data,'base64'),folder=join(state,'incoming');mkdirSync(folder,{recursive:true,mode:0o700});
   const ext=img.mimeType==='image/png'?'png':img.mimeType==='image/webp'?'webp':'jpg';
   const file=join(folder,createHash('sha256').update(bytes).digest('hex')+'.'+ext);writeFileSync(file,bytes,{mode:0o600});
   if(!images.includes(file))images.push(file);
  }
  routeValid=true;
 };
 if(role==='front')installMainSteer(pi,{binding:()=>execution,request,refresh:refreshSteer,invalid:()=>{routeValid=false;},continuing:()=>publicReply?.suspend()});
 // Refresh trusted input before the public-stage context hook runs.
 if(role==='front')publicReply=installMainReply(pi,(execution,data)=>request({op:'main_stream',execution,...data}));
 if(role==='front')pi.registerTool(defineTool({name:'bernard_artifacts',label:'正式产物',
  description:'保存候选产物、读取固定版本、分页查询或导出已公开版本。默认Markdown content；format=html允许单页content或静态站点files:[{path,content或base64}]，entry默认index.html。HTML read返回清单和入口源码，可用path逐件核对。save只存候选，须用bernard_main_actions.artifact_publications选择artifact_id/revision并正常结束后才公开；发布不是联网执行或外发许可。更新用原artifact_id和expected_revision。归属选真实task:ID@版本、ihub:ID；省略则归当前可信回合。list默认仅公开产物；带work_ref可查候选。materialize返回已公开版本的当前轮attachment_id；Webchat用稳定href和下载接口。',
  parameters:Type.Object({op:Type.Union(['save','read','list','materialize'].map(op=>Type.Literal(op))),
   artifact_id:Type.Optional(Type.String()),revision:Type.Optional(Type.Integer({minimum:1})),expected_revision:Type.Optional(Type.Integer({minimum:0})),
   work_ref:Type.Optional(Type.String({maxLength:1024})),title:Type.Optional(Type.String({minLength:1,maxLength:160})),summary:Type.Optional(Type.String({maxLength:1000})),...ARTIFACT_CONTENT_FIELDS,
   path:Type.Optional(Type.String({maxLength:HTML_LIMITS.path})),q:Type.Optional(Type.String({maxLength:200})),limit:Type.Optional(Type.Integer({minimum:1,maximum:50})),cursor:Type.Optional(Type.String({maxLength:512}))},{additionalProperties:false}),
  async execute(callId,input){try{if(!execution)throw Error('main_execution_required');return reply(await request({op:'main_artifact',execution,input,call_id:callId}));}
   catch(error){return toolFailure(error,{tool:'bernard_artifacts'});}}
 }));
 if(role==='front')pi.registerTool(defineTool({name:'bernard_main_actions',label:'交付与内部协作',
  description:'需要发布正式产物、附件、内部协作、追加结果通知或标记最终结果时调用。artifact_publications仅选择已读取核对的候选artifact_id/revision，同正常结算事务公开；不把工具内部结果直接发布。暂存本轮完整选择，再次调用替换草稿，省略字段不删除已批准的通知绑定。正常结束后才持久批准，工具本身不发送。notification_updates仅按用户要求登记/取消指定工作的额外通知，目标选broker提供的target_ref，工作选真实work_ref，不修改来源。result_for标记本轮最终正文所属的真实已结束任务版本或iHub事项；仍有必要后续时不要标记。正文直接写最终普通文本，静默用NO_REPLY。附件仅选本轮快照ID；内部消息由Router选路，不扩大授权。',
  parameters:Type.Object({attachment_ids:Type.Optional(Type.Array(Type.String(),{maxItems:8})),
   team_messages:Type.Optional(Type.Array(Type.Object({background:Type.String({minLength:1,maxLength:128000}),message:Type.String({minLength:1,maxLength:128000}),attachment_ids:Type.Optional(Type.Array(Type.String(),{maxItems:8})),work:Type.Optional(WORK_ORDER_SCHEMA)},{additionalProperties:false}),{maxItems:50})),
   artifact_publications:Type.Optional(Type.Array(Type.Object({artifact_id:Type.String(),revision:Type.Integer({minimum:1})},{additionalProperties:false}),{maxItems:20})),
   notification_updates:Type.Optional(Type.Array(Type.Object({op:Type.Union([Type.Literal('add'),Type.Literal('remove')]),work_ref:Type.String({minLength:1,maxLength:1024}),target_ref:Type.String({minLength:1,maxLength:1024})},{additionalProperties:false}),{maxItems:20})),
   result_for:Type.Optional(Type.String({minLength:1,maxLength:1024,description:'本轮最终正文所属的工作。直接任务用task:完整ID@版本，iHub用ihub:事项ID；route:回执必须能唯一解析。仅真实最终结果使用，不将受理或下游单步完成视作整体验收。'}))},{additionalProperties:false}),
  async execute(_id,actions){
   try{if(!execution)throw Error('main_execution_required');return reply(await request({op:'main_actions',execution,actions}));}
   catch(error){return toolFailure(error,{tool:'bernard_main_actions',effect:'none'});}
  }}));
 if(managerRules){
  pi.registerTool(defineTool({name:'bernard_ihub_root_manager',label:'iHub 根职责目录',
   description:'读取 iHub 职责目录或暂存完整目录替换。list只读取；replace只使用expected_revision和完整nodes；clear撤回本轮暂存的目录与路由建议。根节点parent_id省略或为null，子节点填写所属根ID，不填空字符串。正常结算后由broker生效。',
   parameters:Type.Object({
    op:Type.Union([Type.Literal('list'),Type.Literal('clear'),Type.Literal('replace')]),
    expected_revision:Type.Optional(Type.Integer({minimum:0,description:'replace使用list返回的revision；list和clear不使用。'})),
    nodes:Type.Optional(Type.Array(Type.Object({
     id:Type.String({pattern:'^[a-z][a-z0-9_-]{0,63}$'}),
     parent_id:Type.Optional(Type.Union([Type.String({pattern:'^[a-z][a-z0-9_-]{0,63}$'}),Type.Null()],{description:'根节点省略或为null；子节点填写所属根ID。'})),
     responsibility:Type.String({minLength:1,maxLength:1024}),prompt:Type.String({minLength:1,maxLength:8192})
    },{additionalProperties:false}),{maxItems:64}))
   },{additionalProperties:false}),
   async execute(_id,action){
    try{
     if(!managerActive||!execution)throw Error('ihub_manager_turn_denied');
     return reply(await request({op:'main_ihub_topology',execution,action}));
    }catch(error){return toolFailure(error,{tool:'bernard_ihub_root_manager',effect:'none'});}
   }
  }));
  pi.registerTool(defineTool({name:'bernard_ihub_route_advice',label:'iHub 路由建议',
   description:'仅为broker绑定的路由待裁决回合暂存去向，不修改职责目录。target=root时填写root_id，其他去向省略root_id或设为null；blocked须给出reason。正常结算后由sRouter实际交办。',
   parameters:Type.Object({
    target:Type.Union([Type.Literal('branch'),Type.Literal('root'),Type.Literal('blocked')]),
    root_id:Type.Optional(Type.Union([Type.String({pattern:'^[a-z][a-z0-9_-]{0,63}$'}),Type.Null()],{description:'仅target=root时填写负责根ID，其他去向省略或为null。'})),
    reason:Type.Optional(Type.Union([Type.String({minLength:1,maxLength:1000}),Type.Null()],{description:'去向依据；target=blocked时必填具体原因。'}))
   },{additionalProperties:false}),
   async execute(_id,action){
    try{
     if(!managerActive||!execution)throw Error('ihub_manager_turn_denied');
     return reply(await request({op:'main_ihub_topology',execution,action:{...action,op:'advise'}}));
    }catch(error){return toolFailure(error,{tool:'bernard_ihub_route_advice',effect:'none'});}
   }
  }));
 }
 pi.registerTool(defineTool({name:'tada_tasks',label:'Bernard的智能事项',
  description:TASK_TOOL_DESCRIPTION,
  parameters:Type.Object({op:Type.Union([Type.Literal('query'),Type.Literal('read'),Type.Literal('submit'),Type.Literal('policy')]),
   query:Type.Optional(Type.Union([Type.String(),Type.Null()],{description:'仅query使用；空值列最近事项。'})),
   read_task:Type.Optional(Type.Union([Type.String(),Type.Null()],{description:'仅read使用；填写实际返回的任务或回执编号。'})),
   title:Type.Optional(Type.Union([Type.String({maxLength:120}),Type.Null()])),
   message:Type.Optional(Type.Union([Type.String(),Type.Null()],{description:'仅submit使用：由你组织完整、明确的事项正文，包含目标、必要背景、仍有效的约束及交付要求。sRouter只原样选路，不再替你写工单。用户原始授权由程序另行保存。'})),
   executor:Type.Optional(Type.Union([Type.String(),Type.Null()],{description:'由实际交办上级按policy选择的branch执行器；sRouter不补选。'})),
   native_options:Type.Optional(Type.Union([Type.Record(Type.String(),Type.Unknown()),Type.Null()],{description:'由实际交办上级选择的本次执行模式及权限请求，字段按policy说明；不授予宿主能力。'})),
   cwd:Type.Optional(Type.Union([Type.String(),Type.Null()],{description:'仅用户明确指定的项目目录；否则省略，由broker自动分配。'})),
   operation:Type.Optional(Type.Union([...['start','update','pause','resume','cancel'].map(op=>Type.Literal(op)),Type.Null()],{description:'仅明确的执行控制意图；不指定目标任务，去向由sRouter判断。只补参考资料不恢复暂停任务。'})),
   offset:Type.Optional(Type.Union([Type.Integer({minimum:0}),Type.Null()],{description:'仅query/read分页；默认0。'}))},{additionalProperties:false}),
  async execute(_id,raw,signal,onUpdate){
   let p;try{p=parseTaskInput(raw);}catch(error){if(error instanceof TaskInputError)return inputFailure(error);throw error;}
   let receipt:string|undefined;
   try{
   const origin={channel,project,role,session_id:sessionId,turn_id:turnId,confirmation:role==='front'?original:undefined,original_request:role==='a2a'?original:undefined,notification_policy:original.startsWith('[BERNARD_SCHEDULED_QUIET]')?'final_only':'all'};
   if(p.op==='policy')return reply(await request({op:'dispatch_policy',origin,execution}));
   if(p.op==='query')return reply(await request({op:'list',query:p.query,offset:p.offset,origin,execution}));
   if(p.op==='read')return taskReply(_id,await request({...readRequest(p),origin,execution}),origin);
   const work=p.work!;
   const key=scheduledMode&&execution?execution.id:submissionId(sessionId,turnId+(execution?.authority_version?':authority:'+execution.authority_version:''),work);
   receipt='route:'+key;
   const accepted=await request({op:'submit',id:key,message:work.instruction,work,attachments:images.map(path=>({kind:'image',path})),context:'',execution,
    origin:{channel,project,role,session_id:sessionId,turn_id:turnId,confirmation:role==='front'?original:undefined,original_request:role==='a2a'?original:undefined,
     notification_policy:original.startsWith('[BERNARD_SCHEDULED_QUIET]')?'final_only':'all'}});
   if(execution)await request({op:'execution_tool_finished',execution,receipt:key});
   if(role==='front')return reply({...accepted,read_task:'route:'+key});
   const deadline=Date.now()+20*60*1000;let last='';
   while(Date.now()<deadline&&!signal?.aborted){
    const result=await request({op:'route',id:key,origin});
    const done=result.status==='completed'&&result.tasks.length>0&&result.tasks.every((t:any)=>t.status==='completed');
    const blocked=result.error||result.question||result.tasks.some((t:any)=>['paused','failed','cancelled'].includes(t.status));
    if(done||blocked||(result.status==='completed'&&!result.tasks.length))return taskReply(_id,{...result,business_completed:done,input_required:!done},origin);
    if((result.status==='waiting_capacity'||result.pending_branches>0)&&[...handoffReplies.values()].some(handoff=>!handoff.persisted))
     return taskReply(_id,{...result,read_task:'route:'+key,business_completed:false,input_required:true},origin);
    const text=JSON.stringify(result.tasks.map((t:any)=>({id:t.id,state:t.status})));
    if(text!==last){last=text;onUpdate?.(reply({route_id:key,tasks:result.tasks.map((t:any)=>({id:t.id,state:t.status})),business_completed:false}));}
    await delay(500);
   }
   return taskReply(_id,{route_id:key,...await request({op:'route',id:key,origin}),business_completed:false,input_required:true,wait_cancelled:!!signal?.aborted},origin);
   }catch(error){return toolFailure(error,{tool:'tada_tasks',op:p.op,...(p.op==='submit'?{}:{effect:'none' as const}),...(receipt?{read_task:receipt,
    recovery:`先用tada_tasks读取原回执：${JSON.stringify({op:'read',read_task:receipt})}。本次可能已受理；不要修改message重新派单。`}:{})});}
  }}));
}
