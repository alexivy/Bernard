/** Client-handled Codex tools. Business identity comes from the host, never arguments. */
import {readFileSync,lstatSync,realpathSync} from 'node:fs';
import {join,resolve,isAbsolute} from 'node:path';
import {callTool} from './tools.mjs';
import {loadEntry} from './backend.mjs';
import {ROOT} from './config.mjs';
import {ToolFailure,safeErrorText} from '../../../../../core/agent/src/tool-errors.ts';
import {readonlyToolCatalog,READ_ONLY_MEMORY_OPS} from '@bernard/mem';
import {HTML_LIMITS,HTML_BASE64_LIMIT} from '../../../../../core/agent/runtime/artifact-html.mjs';

const object=(properties,required=[])=>({type:'object',properties,required,additionalProperties:false});
const string={type:'string'},integer={type:'integer',minimum:0};
const extra=[
  {name:'bernard_branch_status',description:'报告重要进展、提问或附件，背景和内容交Bernard路由；不选择收件人。普通progress仅记状态不唤醒main。kind=artifact的candidate用title、summary及Markdown content或本地绝对路径source_path；format=html时可用单页content/source_path或files:[{path,content或base64或source_path}]，entry默认index.html。更新带artifact_id和expected_revision，仅main审阅批准后公开；公开不等于联网执行许可。正常完成直接最终答复。',inputSchema:object({
    kind:{enum:['progress','question','artifact']},background:string,message:string,phase:string,
    candidate:object({artifact_id:string,expected_revision:integer,title:{type:'string',maxLength:160},summary:{type:'string',maxLength:1000},content:{type:'string',maxLength:128000},source_path:{type:'string',maxLength:4096},
      format:{type:'string',enum:['markdown','html']},entry:{type:'string',maxLength:HTML_LIMITS.path},files:{type:'array',maxItems:HTML_LIMITS.files,
        items:object({path:{type:'string',maxLength:HTML_LIMITS.path},content:{type:'string',maxLength:HTML_LIMITS.bytes},base64:{type:'string',maxLength:HTML_BASE64_LIMIT},source_path:{type:'string',maxLength:4096}},['path'])}},['title','summary']),
    attachments:{type:'array',maxItems:8,items:object({kind:{enum:['image','file']},path:string,name:string},['kind','path'])}},['kind','background','message'])},
  {name:'bernard_review_read',description:'读取复盘所需的本地原文件；按offset分页，不执行文件。',inputSchema:object({path:string,offset:integer,limit:{type:'integer',minimum:1,maximum:20000}},['path'])},
];
const dynamic=tool=>({type:'function',name:tool.name,description:tool.description,inputSchema:structuredClone(tool.inputSchema),...(tool.annotations?{annotations:structuredClone(tool.annotations)}:{})});
function validate(schema,value,label='arguments'){
  if(value===null||value===undefined)throw new ToolFailure('INVALID_ARGUMENTS',label+'不能为空。',{effect:'none'});
  if(schema.enum&&!schema.enum.includes(value))throw new ToolFailure('INVALID_ARGUMENTS',label+'取值不正确。',{effect:'none'});
  if(schema.type==='object'){
    if(typeof value!=='object'||Array.isArray(value)||schema.additionalProperties===false&&Object.keys(value).some(key=>!Object.hasOwn(schema.properties,key))||
      schema.required?.some(key=>value[key]===undefined))throw new ToolFailure('INVALID_ARGUMENTS',label+'字段不符合工具契约。',{effect:'none'});
    for(const [key,item] of Object.entries(value))validate(schema.properties[key],item,label+'.'+key);
  }else if(schema.type==='array'){
    if(!Array.isArray(value)||value.length>(schema.maxItems??Infinity))throw new ToolFailure('INVALID_ARGUMENTS',label+'需要符合工具契约的数组。',{effect:'none'});
    for(const item of value)validate(schema.items,item,label+'[]');
  }else if(schema.type==='string'&&(typeof value!=='string'||value.length>(schema.maxLength??80000))||schema.type==='integer'&&
    (!Number.isSafeInteger(value)||value<(schema.minimum??0)||value>(schema.maximum??Number.MAX_SAFE_INTEGER)))
    throw new ToolFailure('INVALID_ARGUMENTS',label+'类型或长度不正确。',{effect:'none'});
}
const result=(value,success=true)=>({success,contentItems:[{type:'inputText',text:JSON.stringify(value)}]});
const filePath=(cwd,value)=>{if(typeof value!=='string'||!value||value.includes('\0'))throw new ToolFailure('INVALID_ARGUMENTS','需要文件路径。',{effect:'none'});return resolve(cwd,value);};

export function createBranchTools({bernardRoot=resolve(ROOT,'../../../../core/agent'),memoryRoot,rulesRoot,
  cwd=process.cwd(),report,
  executor='codex-cli',sessionPrefix='codex-native://'}={}){
  if(!memoryRoot||!isAbsolute(memoryRoot))throw Error('Codex branch需要实例的绝对记忆根。');
  const config={mode:'read-only',executor,bernardRoot,memoryRoot,bernardMemRoot:rulesRoot};
  const bundle=loadEntry(config,{mode:'read-only'}),prompt=bundle.text;
  let closed=false;
  const definitions=(mode='branch')=>[
    ...readonlyToolCatalog.map(dynamic),
    ...extra.filter(tool=>mode!=='review'||tool.name!=='bernard_branch_status').map(dynamic),
  ];
  const reviewPrompt=readFileSync(join(bernardRoot,'prompts/common/memory-review.md'),'utf8').trim();
  return {
    definitions,reviewPrompt,
    async recordPrompt(){
      return {recorded:false,reason:'read_only'};
    },
    instructions:`${prompt}\n你是Bernard执行分支；任务和来源由宿主绑定。不要递归派单或直接发送Web/IM消息。重要进展、提问或附件通过bernard_branch_status交main审阅。\n`+
      `动手前先核对前提与现状：若发现关键前提冲突、高代价歧义或不可逆方案选择，不得静默脑补跑完实现，立即用bernard_branch_status(kind="question")说明已核实事实与选项并等待确认。涉及代码改动、排查分析或方案研究时，最终答复简明写清结论、实测覆盖与未覆盖缺口（不以“测试通过”代指全面验证）、自行补齐的假设或风险及可抽检的关键文件路径/commit/产物位置（简单查询保持直答）。\n`+
      `当前分支对 Bernard-mem 为只读接入（不直接写入或建档）；如本次执行产出了已验证的新知识、过期知识修正或可复用脚本/模板/Skill，请在最终答复末尾列出候选说明与本地绝对路径，交由 main 审阅入库。`,
    async execute(params,context={}){
      const name=params.tool||params.name,review=context.review===true||context.mode==='review';
      const sessionId=context.sessionId||context.threadId||params.threadId;
      const callId=context.callId||params.callId;
      try{
        if(closed)throw new ToolFailure('BRANCH_TOOLS_CLOSED','执行分支工具已经关闭。',{effect:'none'});
        context.signal?.throwIfAborted();
        if(typeof sessionId!=='string'||!sessionId||typeof callId!=='string'||!callId)
          throw new ToolFailure('BRANCH_CONTEXT_REQUIRED','缺少宿主绑定的原生会话或工具调用标识。',{effect:'none'});
        const tool=definitions(review?'review':'branch').find(tool=>tool.name===name);
        if(!tool)throw new ToolFailure('BRANCH_TOOL_FORBIDDEN','当前执行模式不提供此工具。',{effect:'none'});
        let args=params.arguments??params.input??{};
        if(typeof args==='string')args=JSON.parse(args);
        if(name==='bernard_mem_memory'){
          if(!READ_ONLY_MEMORY_OPS.includes(args?.op))throw new ToolFailure('MEMORY_READ_ONLY','当前分支记忆接入只读，仅支持 topics/search/read/revisions；请将待沉淀候选交由 main 处理。',{effect:'none'});
          const session=sessionPrefix+sessionId;
          const value=await callTool(config,name,args,callId,context.signal,{client:executor,session,mode:'read-only',turn:context.turnId||params.turnId,
            requestId:JSON.stringify([executor,session,callId]),requestIdentityScope:context.requestIdentityScope,
            contextManager:sessionPrefix.startsWith('claude-')?'claude-native':sessionPrefix.startsWith('agy-')?'agy-native':'codex-native'});
          return result(value);
        }
        args=Object.fromEntries(Object.entries(args).filter(([,value])=>value!==null));
        validate(tool.inputSchema,args);
        if(name==='bernard_branch_status'){
          if(typeof report!=='function')throw new ToolFailure('BRANCH_REPORT_UNAVAILABLE','当前分支未绑定报告处理器。',{effect:'none'});
          return result(await report(args,{...context,sessionId,callId}));
        }
        if(name==='bernard_review_read'){
          const path=filePath(cwd,args.path),stat=lstatSync(path);
          if(stat.isSymbolicLink()||!stat.isFile())throw new ToolFailure('BRANCH_FILE_INVALID','只读取普通文件，不跟随文件符号链接。',{effect:'none'});
          const canonical=realpathSync(path),bytes=readFileSync(canonical);
          if(bytes.includes(0)||bytes.length>2*1024*1024)throw new ToolFailure('BRANCH_FILE_TOO_LARGE','仅读取不超过2MiB的文本文件。',{effect:'none'});
          const text=bytes.toString('utf8'),offset=args.offset??0,limit=args.limit??12000;
          return result({path:canonical,text:text.slice(offset,offset+limit),next_offset:offset+limit<text.length?offset+limit:null});
        }
      }catch(error){return result({error:{code:error.code||'BRANCH_TOOL_FAILED',message:safeErrorText(error),
        retryable:false,effect:error.context?.effect||'unknown',...(error.context||{})}},false);}
    },
    async recordSource(){return undefined;},
    async metric(){return undefined;},
    async close(){closed=true;},
  };
}
