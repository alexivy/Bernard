import { join } from 'node:path';
import { Type } from 'typebox';
import { defineTool,type ExtensionAPI,type ExtensionContext,type ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { mainContextConfig,mainContextBudget,type MainContextConfig } from './config.ts';
import { Checkpoints } from './checkpoint.ts';
import { foldSettledTurn } from './fold.ts';
import { CheckpointStore } from './store.ts';
import { toolFailure } from '../tool-errors.ts';

export const MAIN_CONTEXT_TOOLS=['bernard_main_context'];

/** Background checkpoints for the single main session only. Router, branches
 * and A2A never load this; their hosts own their own context handling. */
export function createMainContext(options:{stateRoot:string|((cwd:string)=>string);briefRoot?:string|((cwd:string)=>string|undefined)}&Partial<MainContextConfig>):ExtensionFactory {
  const {stateRoot,briefRoot,...overrides}=options;
  return (pi:ExtensionAPI)=>{
    let store:CheckpointStore|undefined,checkpoints:Checkpoints|undefined,ctx:ExtensionContext|undefined,config:MainContextConfig|undefined;
    const reply=(value:unknown)=>({content:[{type:'text' as const,text:JSON.stringify(value)}],details:{}});
    async function stop(){const previous=checkpoints;checkpoints=undefined;await previous?.close();store?.close();store=undefined;ctx=undefined;}
    pi.on('session_start',async(_event,context)=>{
      await stop();ctx=context;config=mainContextConfig(context.cwd,overrides);
      const resolvedBriefRoot=briefRoot!==undefined?(typeof briefRoot==='function'?briefRoot(context.cwd):briefRoot):process.env.BERNARD_RUN_ROOT;
      store=new CheckpointStore(join(typeof stateRoot==='function'?stateRoot(context.cwd):stateRoot,'main-context.sqlite'));checkpoints=new Checkpoints(config,store,resolvedBriefRoot||undefined);
      checkpoints.restore(context);
    });
    pi.on('session_shutdown',stop);
    pi.on('agent_settled',(_event,context)=>{
      if(!config?.autoCompact||!checkpoints)return;
      checkpoints.settled(context);
      // Spawn summarization without awaiting it on the user's response path.
      void checkpoints.prepare(context);
    });
    pi.on('agent_before_settle',(event,context)=>{
      if(event.entries.some(entry=>entry.type==='context_edit'||entry.type==='compaction'))return;
      const edits=foldSettledTurn(event,context);
      const draft=checkpoints?.draft(context);
      const appended=[...edits,...(draft?[draft]:[])];
      if(appended.length)return {entries:[...event.entries,...appended]};
    });
    pi.on('session_before_compact',(event,context)=>checkpoints?.hook(event,context));
    pi.registerTool(defineTool({name:'bernard_main_context',label:'main上下文',description:'查看main会话检查点状态或在后台准备候选摘要；prepare不阻塞等待摘要完成。',
      parameters:Type.Object({op:Type.Union([Type.Literal('status'),Type.Literal('prepare')])}),
      async execute(_id,p){try{
        if(!checkpoints||!config)throw new Error('main上下文尚未启动');
        // prepare sets its initial status synchronously; completion remains asynchronous.
        if(p.op==='prepare'&&ctx)void checkpoints.prepare(ctx,true);
        const budget=ctx?.model?mainContextBudget(config,ctx.model,ctx.getSystemPrompt().length):undefined;
        const brief=checkpoints.briefStatus();
        return reply({...checkpoints.status,...(budget?{budget}:{}),...(brief?{brief}:{})});
      }catch(error){return toolFailure(error,{tool:'bernard_main_context',op:p.op});}}}));
    pi.registerCommand('bernard-main-compact',{description:'在空闲时准备main会话检查点',handler:async(_args,context)=>{
      if(!context.isIdle())throw new Error('请等待当前回复结束');void checkpoints?.prepare(context,true);
      context.ui.notify('已在后台准备检查点；就绪后于下一轮回复结束边界应用，原始对话保留。');}});
  };
}
