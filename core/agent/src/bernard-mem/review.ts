import {
  createAgentSession,DefaultResourceLoader,ModelRuntime,SessionManager,SettingsManager,getAgentDir,
  type AgentSession,type ExtensionAPI,type ExtensionContext,type ToolDefinition,type SessionEntry,
} from '@earendil-works/pi-coding-agent';
import {existsSync,readFileSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {MemoryStore,READ_ONLY_MEMORY_OPS,readonlyToolCatalog,dispatch} from '@bernard/mem';
import {Type} from 'typebox';
import type {BernardMemConfig} from './config.ts';
import {promptFile} from '../prompt-files.ts';
import {installExternalToolErrors,safeErrorText,toolFailure} from '../tool-errors.ts';
import {loopGuardExtensionPath} from '../../../dependencies/loop-guard.ts';
export {reviewToolWrite} from '@bernard/mem';

export const MEMORY_REVIEW_PROMPT=promptFile('common/memory-review.md');
const READ_TOOLS=['read','grep','find','ls'];
const REVIEW_REPORT_LIMIT=32*1024;
export function normalizeReviewReport(value:unknown):string|undefined{
  if(typeof value!=='string')return undefined;
  const trimmed=value.trim();
  if(!trimmed||/^NO_REVIEW_CANDIDATES\b/i.test(trimmed))return undefined;
  return trimmed.length>REVIEW_REPORT_LIMIT?trimmed.slice(0,REVIEW_REPORT_LIMIT)+'\n…[复盘报告已截短]':trimmed;
}

/** Copies are deliberately owned by a new manager: native compaction must never
 * append to the branch, share mutable messages, or rotate its persisted session. */
function snapshotEntries(context:ExtensionContext){
  // Materialize the active projection, including context edits, rather than
  // copying summarized/omitted raw history back into the review's memory.
  const entries=structuredClone(context.sessionManager.buildSessionProjection().entries
    .filter(entry=>entry.messages.length).map(({sourceEntry,messages})=>{
      if(sourceEntry.type==='message')return {...sourceEntry,message:messages[0]} as SessionEntry;
      if(sourceEntry.type==='custom_message'&&messages[0].role==='custom')return {...sourceEntry,content:messages[0].content};
      if(sourceEntry.type==='compaction')return {...sourceEntry,firstKeptEntryId:sourceEntry.id};
      return sourceEntry;
    }));
  let parentId:string|null=null;
  for(const entry of entries){entry.parentId=parentId;parentId=entry.id;}
  return entries;
}
export function reviewSnapshot(context:ExtensionContext){return SessionManager.inMemory(context.cwd,undefined,snapshotEntries(context));}
// Provider registrations may contain public stream/OAuth callbacks. Copy their
// data without resolving credentials or cloning callbacks into another context.
function configurationCopy<T>(value:T):T{
  if(Array.isArray(value))return value.map(configurationCopy) as T;
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,child])=>[key,configurationCopy(child)])) as T;
  return value;
}
export type PreparedMemoryReview={sessionId:string;error?:unknown;snapshot?:{
  cwd:string;agentDir:string;entries:SessionEntry[];model:ExtensionContext['model'];profile?:Record<string,unknown>;
  registered?:ReturnType<ExtensionContext['modelRegistry']['getRegisteredProviderConfig']>;
  nativeProvider?:ReturnType<ExtensionContext['modelRegistry']['getRegisteredNativeProvider']>;
  settings:ReturnType<ExtensionAPI['getSettings']>;thinkingLevel:ReturnType<ExtensionAPI['getThinkingLevel']>;systemPrompt:string;
}};

export class MemoryReview {
  private active?:Promise<string|undefined>;
  private aborter?:AbortController;
  private closed=false;
  private state:'idle'|'running'|'completed'|'aborted'|'failed'='idle';
  private lastError?:string;
  private store?:MemoryStore;
  private modelDir?:string;
  private config:BernardMemConfig;
  private knowledgeTool:Omit<ToolDefinition,'execute'>;
  constructor(config:BernardMemConfig,knowledgeTool:ToolDefinition){
    this.config=config;
    const ro=readonlyToolCatalog[0];
    const {execute:_execute,...definition}=knowledgeTool;
    this.knowledgeTool={...definition,name:ro.name,description:ro.description,parameters:Type.Unsafe<Record<string,unknown>>(ro.inputSchema),annotations:ro.annotations};
  }
  get status(){return {state:this.state,...(this.lastError?{last_error:this.lastError}:{})};}
  // Local copies only: no store open, loader/runtime creation, or auth lookup
  // may delay the business handoff. Provider callbacks are not invoked here.
  prepare(pi:ExtensionAPI,context:ExtensionContext):PreparedMemoryReview{
    const sessionId=context.sessionManager.getSessionId();
    try{
      const model=structuredClone(context.model),agentDir=getAgentDir();
      let profile:Record<string,unknown>|undefined;
      try{
        const local=JSON.parse(readFileSync(join(agentDir,'models.json'),'utf8'));
        if(model&&local.providers?.[model.provider])profile={providers:{[model.provider]:local.providers[model.provider]}};
      }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
      return {sessionId,snapshot:{cwd:context.cwd,agentDir,entries:snapshotEntries(context),model,profile,
        registered:model?configurationCopy(context.modelRegistry.getRegisteredProviderConfig(model.provider)):undefined,
        nativeProvider:model?configurationCopy(context.modelRegistry.getRegisteredNativeProvider(model.provider)):undefined,
        settings:structuredClone(pi.getSettings()),thinkingLevel:context.thinkingLevel??pi.getThinkingLevel(),systemPrompt:context.getSystemPrompt()}};}
    catch(error){return {sessionId,error};}
  }
  async run(prepared:PreparedMemoryReview,signal:AbortSignal):Promise<string|undefined>{
    if(this.closed)throw Error('memory_review_closed');
    if(this.active)return this.active;
    const task=this.execute(prepared,signal);this.active=task;
    try{return await task;}finally{if(this.active===task)this.active=undefined;}
  }
  async close(){
    this.closed=true;this.aborter?.abort();await this.active?.catch(()=>{});
    this.store?.close();this.store=undefined;
    if(this.modelDir){rmSync(this.modelDir,{recursive:true,force:true});this.modelDir=undefined;}
  }
  private async execute(prepared:PreparedMemoryReview,parentSignal:AbortSignal):Promise<string|undefined>{
    const aborter=new AbortController();this.aborter=aborter;
    const cancel=()=>aborter.abort();
    parentSignal?.addEventListener('abort',cancel,{once:true});
    if(parentSignal?.aborted)cancel();
    let session:AgentSession|undefined,cancellation:Promise<void>|undefined;
    const stop=()=>{cancellation??=session?.abort().catch(()=>{});};
    aborter.signal.addEventListener('abort',stop,{once:true});
    this.state='running';this.lastError=undefined;
    try{
      if(existsSync(join(this.config.root,'memory.sqlite'))){
        this.store=MemoryStore.open(this.config.root,{mode:'read-only',create:false});
      }
      aborter.signal.throwIfAborted();
      if(prepared.error)throw prepared.error;
      const source=prepared.snapshot;if(!source)throw Error('memory_review_not_prepared');
      const model=source.model;if(!model)throw Error('memory_review_model_unavailable');
      // Only the isolated manager is mutable. The handed-off business projection
      // stays frozen even if native review compaction rewrites its own history.
      const snapshot=SessionManager.inMemory(source.cwd,undefined,structuredClone(source.entries));
      // All runtime/auth setup is post-handoff. A private models file retains
      // profile model headers/OAuth semantics without reopening mutable config
      // or holding the original session's ModelRegistry alive.
      let modelsPath:string|null=null;
      if(source.profile){
        this.modelDir=mkdtempSync(join(tmpdir(),'bernard-review-models-'));modelsPath=join(this.modelDir,'models.json');
        writeFileSync(modelsPath,JSON.stringify(source.profile),{mode:0o600});
      }
      const runtime=await ModelRuntime.create({authPath:join(source.agentDir,'auth.json'),modelsPath,
        allowModelNetwork:false,refreshOnCreate:false,signal:aborter.signal});
      if(source.nativeProvider)runtime.registerNativeProvider(source.nativeProvider);
      else if(source.registered){
        const headers=source.registered.models?.find(entry=>entry.id===model.id&&(entry.type??'chat')==='chat')?.headers;
        runtime.registerProvider(model.provider,{...source.registered,models:[{...model,headers}]});
      }
      const effective=structuredClone(source.settings);
      const settings=SettingsManager.inMemory({...effective,cacheWarming:'off',compaction:{...effective.compaction,enabled:true}});
      const tools=[...READ_TOOLS,this.knowledgeTool.name];
      const loader=new DefaultResourceLoader({cwd:source.cwd,agentDir:source.agentDir,settingsManager:settings,noExtensions:true,noContextFiles:true,
        // Keep the review's role in its own system prompt across native compaction.
        noSkills:true,noPromptTemplates:true,noThemes:true,systemPrompt:source.systemPrompt+'\n\n'+MEMORY_REVIEW_PROMPT,
        additionalExtensionPaths:[loopGuardExtensionPath(),fileURLToPath(new URL('../../../extensions/pi-guard.ts',import.meta.url))],
        extensionFactories:[reviewPi=>{
          installExternalToolErrors(reviewPi);
          reviewPi.on('tool_call',event=>{
            const input=event.input as Record<string,unknown>;
            if(!tools.includes(event.toolName)||event.toolName===this.knowledgeTool.name&&!(READ_ONLY_MEMORY_OPS as readonly string[]).includes(String(input.op)))
              return {block:true,reason:'内部只读复盘仅允许检索共享记忆与只读文件，不直接写入记忆库或磁盘；请把候选结论写入复盘报告交由 main 处理。'};
          });
        }]});
      await loader.reload();
      if(loader.getExtensions().errors.length)throw Error('memory_review_extension_unavailable');
      aborter.signal.throwIfAborted();
      ({session}=await createAgentSession({cwd:source.cwd,modelRuntime:runtime,model:{...model},
        thinkingLevel:source.thinkingLevel,settingsManager:settings,sessionManager:snapshot,
        resourceLoader:loader,tools,customTools:[{...this.knowledgeTool,
          // Bind directly to the capsule's read-only store, never to the original
          // extension context (which upstream may already have shut down).
          execute:async(id,raw,signal,_update,context)=>{const params=raw as Record<string,unknown>;try{
            const manager=context.sessionManager,sessionId=manager.getSessionId();
            const turn=[...manager.getBranch()].reverse().find(entry=>entry.type==='message'&&entry.message.role==='user')?.id;
            if(!this.store&&existsSync(join(this.config.root,'memory.sqlite'))){
              this.store=MemoryStore.open(this.config.root,{mode:'read-only',create:false});
            }
            if(!this.store){
              const op=String(params.op||'');
              if(op==='topics')return {content:[{type:'text',text:JSON.stringify({topics:[],observation:{recorded:false,reason:'not_initialized'}})}],details:{}};
              if(op==='search')return {content:[{type:'text',text:JSON.stringify({total:0,documents:[],next_offset:null,observation:{recorded:false,reason:'not_initialized'}})}],details:{}};
              throw Error('记忆库尚未初始化。');
            }
            const value=await dispatch(this.store,this.knowledgeTool.name,params,{actor:'ai',client:'pi',session:sessionId,turn,mode:'read-only',
              requestId:`pi:${sessionId}:${id}`,signal});
            return {content:[{type:'text',text:JSON.stringify(value)}],details:{}};
          }catch(error){return toolFailure(error,{tool:this.knowledgeTool.name,op:typeof params.op==='string'?params.op:undefined});}}}]}));
      await session.bindExtensions({mode:'json'});
      aborter.signal.throwIfAborted();
      await session.prompt('[BERNARD_MEMORY_REVIEW]\n请按内部只读复盘规则审查以上资料，并输出面向 main 的精炼复盘/总结/记忆候选报告（若无可沉淀候选，仅回复 NO_REVIEW_CANDIDATES）。\n共享记忆根（只读）：'+this.config.root,{expandPromptTemplates:false});
      aborter.signal.throwIfAborted();
      const last=[...session.messages].reverse().find(message=>message.role==='assistant');
      if(last?.role!=='assistant'||last.stopReason!=='stop')throw Error('memory_review_incomplete');
      const reportText=normalizeReviewReport(session.getLastAssistantText());
      this.state='completed';
      return reportText;
    }catch(error){
      this.state=aborter.signal.aborted?'aborted':'failed';
      if(this.state==='failed')this.lastError=safeErrorText(error);
      throw error;
    }finally{
      await cancellation;
      session?.dispose();
      parentSignal?.removeEventListener('abort',cancel);
      aborter.signal.removeEventListener('abort',stop);
      this.aborter=undefined;
    }
  }
}
