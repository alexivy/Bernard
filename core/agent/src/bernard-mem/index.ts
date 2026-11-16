import { Type } from 'typebox';
import { defineTool,type ExtensionAPI,type ExtensionContext,type ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { MemoryStore,assemblePrompt,toolCatalog,dispatch } from '@bernard/mem';
import { bernardMemConfig,type BernardMemConfig } from './config.ts';
import { MemoryReview,type PreparedMemoryReview } from './review.ts';
import {ToolFailure,toolFailure,installExternalToolErrors,safeErrorText} from '../tool-errors.ts';

export const BERNARD_MEM_TOOLS=toolCatalog.map(tool=>tool.name);
export type BernardMemPreparedReview={run(signal:AbortSignal):Promise<void>;dispose():Promise<void>};
export type BernardMemReviewHandle={prepare():BernardMemPreparedReview|undefined};
const reviewsKey=Symbol.for('bernard.mem.reviews');
function reviews():Map<string,BernardMemReviewHandle>{return (globalThis as any)[reviewsKey]??=new Map<string,BernardMemReviewHandle>();}
/** Host-owned only: ordinary agent tools cannot start a post-handoff review. */
export function bernardMemReview(sessionId:string){return reviews().get(sessionId);}
export function createBernardMem(overrides:Partial<BernardMemConfig>={},options:{managedPrompt?:boolean}={}):ExtensionFactory {
  // Standalone memory Pi owns its work; only the managed main delegates it.
  const main=options.managedPrompt===true&&(overrides.role??'main')==='main';
  return (pi:ExtensionAPI)=>{
    installExternalToolErrors(pi);
    let memory:MemoryStore|undefined;
    let currentConfig:BernardMemConfig|undefined;
    let sessionContext:ExtensionContext|undefined;
    let review:MemoryReview|undefined,promptFailure:string|undefined;
    let markCandidate=()=>{},retireReview=()=>{},releaseReview=async()=>{};
    function bindReview(context:ExtensionContext){
      retireReview();markCandidate=()=>{};
      if(currentConfig?.role!=='worker')return;
      const runner=review=new MemoryReview(currentConfig,knowledgeTool),id=context.sessionManager.getSessionId();
      let valid=true,candidate=false,leased=false,capsule:BernardMemPreparedReview|undefined,task:Promise<void>|undefined;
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
    const required=()=>{if(!memory)throw new Error('Bernard-mem尚未启动');return memory;};
    const reply=(value:unknown)=>({content:[{type:'text' as const,text:JSON.stringify(value)}],details:{}});
    const evidence=(context:ExtensionContext,message:{role:string;content?:unknown;timestamp?:number;isError?:boolean;toolName?:string;toolCallId?:string})=>{
      if(!memory||!['user','toolResult'].includes(message.role))return;
      const text=typeof message.content==='string'?message.content:Array.isArray(message.content)?message.content
        .filter((block:{type?:string})=>block.type==='text').map((block:{text?:string})=>block.text||'').join('\n'):'';
      if(!text)return;
      const role=message.role==='user'&&(currentConfig?.role!=='main'||text.includes('[BERNARD_MAIN_EVENT]'))?'context':message.role;
      const entry=[...context.sessionManager.getBranch()].reverse().find(entry=>entry.type==='message'&&entry.message.role===message.role&&entry.message.timestamp===message.timestamp);
      return memory.source(context.sessionManager.getSessionId(),role,text,message.timestamp||0,!message.isError,{
        session_file:context.sessionManager.getSessionFile(),entry_id:entry?.id,tool_name:message.toolName,tool_call_id:message.toolCallId,
      });
    };
    async function stop(){retireReview();markCandidate=()=>{};review=undefined;await releaseReview();memory?.close();memory=undefined;sessionContext=undefined;}
    const definitions=toolCatalog.map(tool=>defineTool({name:tool.name,label:tool.name==='bernard_mem_memory'?'Bernard-mem记忆':'Bernard-mem状态',
      description:tool.description+(main&&tool.name==='bernard_mem_memory'?' main只查询事项，不创建或更新entity:matter档案；事项建档和状态维护由实际承办的iHub或执行器负责，不能把建档作为交办前置。':''),parameters:Type.Unsafe<Record<string,unknown>>(tool.inputSchema),annotations:tool.annotations,
      async execute(callId,p,signal,_onUpdate,context){try{
        if(main&&tool.name==='bernard_mem_memory'&&p.entity==='matter'&&p.op==='remember')
          throw new ToolFailure('MAIN_MATTER_READ_ONLY','main只读事项档案，建档和状态更新由实际承办的iHub或执行器完成。',{
            effect:'none',field:'entity',recovery:'按需查询已有事项以完善交办，再交给实际承办方建档维护；不要改用knowledge或tool绕过事项职责。'});
        const manager=(context??sessionContext)?.sessionManager;
        if(!manager)throw new Error('Bernard-mem缺少宿主会话上下文');
        const session=manager.getSessionId();
        const turn=[...manager.getBranch()].reverse().find(entry=>entry.type==='message'&&entry.message.role==='user')?.id;
        const value=await dispatch(required(),tool.name,p,{actor:'ai',client:'pi',session,turn,requestId:`pi:${session}:${callId}`,signal});
        return reply(tool.name==='bernard_mem_context'&&p.op==='status'?{...value as object,role:currentConfig?.role,...(review?{review:review.status}:{})}:value);
      }catch(error){return toolFailure(error,{tool:tool.name,op:typeof p.op==='string'?p.op:undefined});}}}));
    const knowledgeTool=definitions.find(tool=>tool.name==='bernard_mem_memory')!;
    for(const tool of definitions)pi.registerTool(tool);
    pi.on('session_start',async(_event,context)=>{
      await stop();currentConfig=bernardMemConfig(context.cwd,overrides);
      memory=MemoryStore.open(currentConfig.root,{mode:'read-write',create:true});sessionContext=context;
      for(const entry of context.sessionManager.getBranch())if(entry.type==='message')evidence(context,entry.message);
      context.ui.setStatus('bernard-mem','Bernard-mem · 自主记忆');
    });
    pi.on('session_shutdown',stop);
    pi.on('before_agent_start',(event,context)=>{
      try{
        const store=required();bindReview(context);
        if(!options.managedPrompt){
          const bundle=assemblePrompt({root:store.root});event.systemPromptOptions.sections.bernard_memory=bundle.text;
          try{store.recordEvent({operation:'prompt_prepared',actor:'system',client:'pi',session:context.sessionManager.getSessionId(),event:'before_agent_start',prompt_hash:bundle.hash,prompt_version:bundle.version,status:'prepared'});}
          catch{context.ui.setStatus('bernard-mem','Bernard-mem · 提示已装配；观测未记录');}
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
    pi.on('message_end',(event,context)=>{evidence(context,event.message);});
    pi.on('turn_end',async(event,context)=>{
      // message_end runs before native persistence. Refresh references at the
      // public persisted boundary without adding anything to model messages.
      const user=[...context.sessionManager.getBranch()].reverse().find(entry=>entry.type==='message'&&entry.message.role==='user');
      if(user?.type==='message')evidence(context,user.message);
      for(const result of event.toolResults)evidence(context,result);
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
