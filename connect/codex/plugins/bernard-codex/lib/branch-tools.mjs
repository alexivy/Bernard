/** Client-handled Codex tools. Business identity comes from the host, never arguments. */
import {readFileSync,lstatSync,realpathSync,mkdirSync,copyFileSync,renameSync,unlinkSync} from 'node:fs';
import {join,resolve,dirname,basename,isAbsolute} from 'node:path';
import {randomUUID} from 'node:crypto';
import {TOOLS,callTool} from './tools.mjs';
import {loadEntry,openMemory} from './backend.mjs';
import {ROOT} from './config.mjs';
import {ToolFailure,safeErrorText} from '../../../../../core/agent/src/tool-errors.ts';
import {reviewToolWrite} from '@bernard/mem';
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
  {name:'bernard_verified_tool',description:'把已有成功证据且已读取核对的脚本或模板原样保存到实例工具目录；不执行或改写原件，不能保存推测工具。',inputSchema:object({source_path:string,relative_path:string},['source_path','relative_path'])},
];
const dynamic=tool=>({type:'function',name:tool.name,description:tool.description,inputSchema:structuredClone(tool.inputSchema)});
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
  toolsRoot=rulesRoot?join(memoryRoot,'tools'):undefined,cwd=process.cwd(),report,status=()=>({}),
  executor='codex-cli',sessionPrefix='codex-native://',sourcePrefix='codex:'}={}){
  if(!memoryRoot||!isAbsolute(memoryRoot))throw Error('Codex branch需要实例的绝对记忆根。');
  const config={mode:'active',executor,bernardRoot,memoryRoot,bernardMemRoot:rulesRoot};
  const bundle=loadEntry(config),prompt=bundle.text;
  const readPaths=new Map();
  let closed=false,sourceStore,sourceOpening,promptObservation;
  const sourceMemory=()=>{
    if(sourceStore)return Promise.resolve(sourceStore);
    sourceOpening??=openMemory(config,true).then(store=>sourceStore=store).finally(()=>{sourceOpening=undefined;});
    return sourceOpening;
  };
  const definitions=(mode='branch')=>[
    ...TOOLS.filter(tool=>tool.name!=='tada_tasks').map(dynamic),
    ...extra.filter(tool=>mode!=='review'||tool.name!=='bernard_branch_status').filter(tool=>tool.name!=='bernard_verified_tool'||toolsRoot).map(dynamic),
  ];
  const reviewPrompt=readFileSync(join(bernardRoot,'prompts/common/memory-review.md'),'utf8').trim();
  return {
    definitions,reviewPrompt,
    async recordPrompt(context={}){
      try{const memory=await sourceMemory();promptObservation=memory.recordEvent({operation:'prompt_prepared',actor:'system',client:executor,session:context.sessionId||context.threadId,event:context.event||'native_branch',prompt_hash:bundle.hash,prompt_version:bundle.version,status:'prepared'});}
      catch(error){promptObservation={recorded:false,error_code:error.code||'MEMORY_OBSERVATION_UNAVAILABLE'};}
      return promptObservation;
    },
    instructions:`${prompt}\n你是Bernard执行分支；任务和来源由宿主绑定。不要递归派单或直接发送Web/IM消息。重要进展、提问或附件通过bernard_branch_status交main审阅。\n`+
      `动手前先核对前提与现状：若发现关键前提冲突、高代价歧义或不可逆方案选择，不得静默脑补跑完实现，立即用bernard_branch_status(kind="question")说明已核实事实与选项并等待确认。涉及代码改动、排查分析或方案研究时，最终答复简明写清结论、实测覆盖与未覆盖缺口（不以“测试通过”代指全面验证）、自行补齐的假设或风险及可抽检的关键文件路径/commit/产物位置（简单查询保持直答）。\n`+
      (toolsRoot?`已验证可复用工具目录：${toolsRoot}。核对原件后用bernard_mem_memory的entity:"tool",op:"remember"保存说明、验证范围与完整files，纳入共享检索。bernard_verified_tool仅拷原件，不能代替共享登记。`:'复用工具通过bernard_mem_memory的entity:"tool"保存文件本体与索引，不猜原生文件写入目录。'),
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
        if(name==='bernard_mem_memory'||name==='bernard_mem_context'){
          if(review&&name==='bernard_mem_memory'&&['restore','delete','delete_topic','replace_topic'].includes(args?.op))throw new ToolFailure('BRANCH_TOOL_FORBIDDEN','内部复盘不执行历史恢复、删除或 Topic 替换维护操作。',{effect:'none'});
          const session=sessionPrefix+sessionId;
          const value=await callTool(config,name,args,callId,context.signal,{client:executor,session,turn:context.turnId||params.turnId,
            requestId:JSON.stringify([executor,session,callId]),requestIdentityScope:context.requestIdentityScope,
            contextManager:sessionPrefix.startsWith('claude-')?'claude-native':sessionPrefix.startsWith('agy-')?'agy-native':'codex-native'});
          return result(name==='bernard_mem_context'&&args?.op==='status'?{...value,host:{...value.host,...await status(context),prompt_observation:promptObservation,mode:review?'review':'branch'}}:value);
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
          const key=sessionId+':'+(review?'review':'branch');
          const read=readPaths.get(key)||new Map();read.set(canonical,{dev:stat.dev,ino:stat.ino,size:stat.size,mtimeMs:stat.mtimeMs});readPaths.set(key,read);
          return result({path:canonical,text:text.slice(offset,offset+limit),next_offset:offset+limit<text.length?offset+limit:null});
        }
        if(name==='bernard_verified_tool'){
          if(!toolsRoot)throw new ToolFailure('BRANCH_TOOL_FORBIDDEN','实例未配置工具目录。',{effect:'none'});
          const source=filePath(cwd,args.source_path),stat=lstatSync(source);
          if(stat.isSymbolicLink()||!stat.isFile())throw new ToolFailure('BRANCH_FILE_INVALID','工具原件必须是普通文件。',{effect:'none'});
          const canonical=realpathSync(source),read=readPaths.get(sessionId+':'+(review?'review':'branch'))?.get(canonical);
          if(!read||['dev','ino','size','mtimeMs'].some(key=>read[key]!==stat[key]))throw new ToolFailure('BRANCH_TOOL_READ_REQUIRED','先读取并核对当前工具原件，再保存。',{effect:'none'});
          if(isAbsolute(args.relative_path)||!args.relative_path||args.relative_path.includes('\0'))throw new ToolFailure('BRANCH_TOOL_PATH_INVALID','目标使用工具目录内的相对路径。',{effect:'none'});
          const parent=dirname(resolve(toolsRoot));
          if(lstatSync(parent).isSymbolicLink())throw new ToolFailure('BRANCH_TOOL_PATH_INVALID','工具目录父目录不能是符号链接。',{effect:'none'});
          const directory=join(realpathSync(parent),basename(toolsRoot));
          try{const st=lstatSync(directory);if(st.isSymbolicLink()||!st.isDirectory())throw Error('invalid');}
          catch(error){if(error.code!=='ENOENT')throw new ToolFailure('BRANCH_TOOL_PATH_INVALID','工具目录无效。',{effect:'none'});mkdirSync(directory,{mode:0o700});}
          const target=resolve(directory,args.relative_path);
          if(!reviewToolWrite(directory,cwd,target))throw new ToolFailure('BRANCH_TOOL_PATH_INVALID','目标只能位于实例工具目录，不能经过符号链接。',{effect:'none'});
          if(target===canonical)throw new ToolFailure('BRANCH_TOOL_PATH_INVALID','原件已经位于目标，不重复覆盖。',{effect:'none'});
          mkdirSync(dirname(target),{recursive:true,mode:0o700});
          context.signal?.throwIfAborted();
          const temporary=join(dirname(target),'.bernard-tool-'+randomUUID()+'.tmp');
          try{copyFileSync(canonical,temporary);renameSync(temporary,target);}
          catch(error){try{unlinkSync(temporary);}catch{}throw error;}
          return result({saved:true,indexed:false,path:target,source:canonical,note:'文件已拷贝；要纳入共享检索，还需以entity:tool保存说明和完整文件。'});
        }
      }catch(error){return result({error:{code:error.code||'BRANCH_TOOL_FAILED',message:safeErrorText(error),
        retryable:false,effect:error.context?.effect||'unknown',...(error.context||{})}},false);}
    },
    async recordSource({sessionId,threadId,turnId,itemId,role,text,timestamp=Date.now(),valid=true,toolName,toolCallId}){
      if(closed)return;
      const session=sessionId||threadId;
      if(!session||!['user','context','toolResult'].includes(role)||typeof text!=='string'||!text)return;
      const entryId=itemId&&turnId&&!itemId.includes('/')?turnId+'/'+itemId:itemId||turnId;
      const store=await sourceMemory();
      if(closed)return;
      return store.source(sourcePrefix+session,role==='user'?'context':role,text,timestamp,valid,
        {session_file:sessionPrefix+session,entry_id:entryId,tool_name:toolName,tool_call_id:toolCallId});
    },
    async metric(value){
      if(closed)return;
      const store=await sourceMemory();
      if(!closed)store.metric(value);
    },
    async close(){
      closed=true;readPaths.clear();
      if(sourceOpening)try{await sourceOpening;}catch{/* Opening errors already belong to the source/metric call. */}
      sourceStore?.close();sourceStore=undefined;
    },
  };
}
