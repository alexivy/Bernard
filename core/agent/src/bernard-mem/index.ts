import { Type } from 'typebox';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { defineTool,type ExtensionAPI,type ExtensionContext,type ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { MemoryStore,assemblePrompt,toolCatalog,readonlyToolCatalog,dispatch } from '@bernard/mem';
import { bernardMemConfig,type BernardMemConfig } from './config.ts';
import { MemoryReview,type PreparedMemoryReview } from './review.ts';
import {toolFailure,installExternalToolErrors,safeErrorText} from '../tool-errors.ts';

export const BERNARD_MEM_TOOLS=toolCatalog.map(tool=>tool.name);
export const BERNARD_MEM_READONLY_TOOLS=readonlyToolCatalog.map(tool=>tool.name);
export type BernardMemPreparedReview={run(signal:AbortSignal):Promise<string|undefined>;dispose():Promise<void>};
export type BernardMemReviewHandle={prepare():BernardMemPreparedReview|undefined};
const reviewsKey=Symbol.for('bernard.mem.reviews');
function reviews():Map<string,BernardMemReviewHandle>{return (globalThis as any)[reviewsKey]??=new Map<string,BernardMemReviewHandle>();}
/** Host-owned only: ordinary agent tools cannot start a post-handoff review. */
export function bernardMemReview(sessionId:string){return reviews().get(sessionId);}
export function createBernardMem(overrides:Partial<BernardMemConfig>={},options:{managedPrompt?:boolean;authorizeWrite?:(input:Record<string,unknown>,signal?:AbortSignal)=>Promise<void>}={}):ExtensionFactory {
  return (pi:ExtensionAPI)=>{
    installExternalToolErrors(pi);
    const workerRole=overrides.role==='worker';
    let memory:MemoryStore|undefined;
    let currentConfig:BernardMemConfig|undefined;
    let sessionContext:ExtensionContext|undefined;
    let review:MemoryReview|undefined,promptFailure:string|undefined;
    let markCandidate=()=>{},retireReview=()=>{},releaseReview=async()=>{};
    const isReadOnly=()=>workerRole||currentConfig?.role==='worker';
    function bindReview(context:ExtensionContext){
      retireReview();markCandidate=()=>{};
      if(currentConfig?.role!=='worker')return;
      const runner=review=new MemoryReview(currentConfig,knowledgeTool),id=context.sessionManager.getSessionId();
      let valid=true,candidate=false,leased=false,capsule:BernardMemPreparedReview|undefined,task:Promise<string|undefined>|undefined;
      const handle:BernardMemReviewHandle={prepare(){
        if(!valid||!candidate)return;
        if(!capsule){
          let frozen:PreparedMemoryReview|undefined=runner.prepare(pi,context);leased=true;
          capsule={run:signal=>frozen?(task??=runner.run(frozen,signal)):Promise.reject(Error('memory_review_closed')),
            dispose:async()=>{await runner.close();frozen=undefined;}};
        }
        return capsule;
      }};
      reviews().set(id,handle);markCandidate=()=>{candidate=true;};
      retireReview=()=>{valid=false;capsule=undefined;if(reviews().get(id)===handle)reviews().delete(id);};
      // Preparing explicitly transfers capsule ownership to the host. Upstream
      // may retire the business session, but only the host closes this capsule.
      releaseReview=async()=>{if(!leased)await runner.close();};
    }
    const ensureOpen=()=>{
      if(memory)return memory;
      if(!currentConfig)throw new Error('Bernard-mem尚未启动');
      if(isReadOnly()){
        if(!existsSync(join(currentConfig.root,'memory.sqlite')))return undefined;
        memory=MemoryStore.open(currentConfig.root,{mode:'read-only',create:false});
        return memory;
      }
      memory=MemoryStore.open(currentConfig.root,{mode:'read-write',create:true});
      return memory;
    };
    const required=()=>{const store=ensureOpen();if(!store)throw new Error('Bernard-mem尚未启动');return store;};
    const reply=(value:unknown)=>({content:[{type:'text' as const,text:JSON.stringify(value)}],details:{}});
    async function stop(){retireReview();markCandidate=()=>{};review=undefined;await releaseReview();memory?.close();memory=undefined;sessionContext=undefined;}
    const catalog=workerRole?readonlyToolCatalog:toolCatalog;
    const definitions=catalog.map(tool=>defineTool({name:tool.name,label:tool.name==='bernard_mem_memory'?'Bernard-mem记忆':'Bernard-mem状态',
      description:tool.description,parameters:Type.Unsafe<Record<string,unknown>>(tool.inputSchema),annotations:tool.annotations,
      async execute(callId,p,signal,_onUpdate,context){try{
        const manager=(context??sessionContext)?.sessionManager;
        if(!manager)throw new Error('Bernard-mem缺少宿主会话上下文');
        const session=manager.getSessionId();
        const turn=[...manager.getBranch()].reverse().find(entry=>entry.type==='message'&&entry.message.role==='user')?.id;
        const readOnly=isReadOnly();
        if(!readOnly&&options.authorizeWrite&&tool.name==='bernard_mem_memory'&&['save_topic','remember','restore','delete','delete_topic','replace_topic','mark_consolidation'].includes(String(p.op)))
          await options.authorizeWrite(Object.fromEntries(Object.entries(p).filter(([,value])=>value!==null)),signal);
        const store=ensureOpen();
        if(!store&&readOnly){
          const op=String(p.op||'');
          if(op==='topics')return reply({topics:[],observation:{recorded:false,reason:'not_initialized'}});
          if(op==='search')return reply({total:0,documents:[],next_offset:null,observation:{recorded:false,reason:'not_initialized'}});
        }
        const value=await dispatch(store??required(),tool.name,p,{actor:'ai',client:'pi',session,turn,mode:readOnly?'read-only':'read-write',signal});
        return reply(tool.name==='bernard_mem_context'&&p.op==='status'?{...value as object,role:currentConfig?.role,...(review?{review:review.status}:{})}:value);
      }catch(error){return toolFailure(error,{tool:tool.name,op:typeof p.op==='string'?p.op:undefined});}}}));
    const knowledgeTool=definitions.find(tool=>tool.name==='bernard_mem_memory')!;
    for(const tool of definitions)pi.registerTool(tool);
    pi.on('session_start',async(_event,context)=>{
      await stop();currentConfig=bernardMemConfig(context.cwd,overrides);sessionContext=context;
      if(isReadOnly()){
        ensureOpen();
        context.ui.setStatus('bernard-mem','Bernard-mem · 只读记忆');
      }else{
        memory=MemoryStore.open(currentConfig.root,{mode:'read-write',create:true});
        context.ui.setStatus('bernard-mem','Bernard-mem · 自主记忆');
      }
    });
    pi.on('session_shutdown',stop);
    pi.on('before_agent_start',(event,context)=>{
      try{
        if(!currentConfig)throw new Error('Bernard-mem尚未启动');
        const readOnly=isReadOnly();
        const store=readOnly?ensureOpen():required();
        bindReview(context);
        if(!options.managedPrompt){
          const bundle=assemblePrompt({root:store?.root??currentConfig.root,mode:readOnly?'read-only':'read-write'});
          event.systemPromptOptions.sections.bernard_memory=bundle.text;
          if(store&&!store.readOnly){
            try{store.recordEvent({operation:'prompt_prepared',actor:'system',client:'pi',session:context.sessionManager.getSessionId(),event:'before_agent_start',prompt_hash:bundle.hash,prompt_version:bundle.version,status:'prepared'});}
            catch{context.ui.setStatus('bernard-mem','Bernard-mem · 提示已装配；观测未记录');}
          }
        }
        promptFailure=undefined;
      }catch(error){
        promptFailure='Bernard-mem提示装配失败：'+safeErrorText(error);
        event.systemPromptOptions.sections.bernard_memory=promptFailure+'；本轮停止执行，不绕过规则加载。';
        context.ui.notify(promptFailure,'error');
        throw error;
      }
    });
    pi.on('tool_call',()=>promptFailure?{block:true,reason:promptFailure}:undefined);
    pi.on('turn_end',async(event,context)=>{
      // Eligibility is only a candidate. The host freezes the final effective
      // projection after native settle and invokes it only after business handoff.
      if(review&&event.outcome==='completed'&&!event.continue&&!context.hasPendingMessages()&&
        event.message.role==='assistant'&&event.message.stopReason==='stop'&&
        !event.message.content.some(block=>block.type==='toolCall'))markCandidate();
    });
    pi.registerCommand('bernard-mem',{description:'显示Bernard-mem记忆目录',handler:async(_args,context)=>{
      context.ui.notify(JSON.stringify({root:currentConfig?.root}));}});
  };
}
export default createBernardMem();
