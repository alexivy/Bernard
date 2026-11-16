/** Optional human-input/progress bridge. Final answers come from pi-subagents. */
import {Type} from 'typebox';
import {defineTool,type ExtensionAPI} from '@earendil-works/pi-coding-agent';
import {NOTICE_TEXT_LIMIT} from './notice-contract.ts';
const KEY=Symbol.for('bernard.subagents.bindings');
export default function bernardSubagentStatus(pi:ExtensionAPI){
  const bindings=(globalThis as any)[KEY] as Map<string,{report:(report:unknown,callId:string)=>unknown;received?:()=>void}>|undefined;
  if(!bindings||process.env.BERNARD_ROLE!=='worker')return;
  const failed=(ctx:any)=>{(globalThis as any)[Symbol.for('bernard.pi.control.failure')]='pi_branch_source_evidence_unavailable';void ctx.abort();};
  const ready=async()=>{await (globalThis as any)[Symbol.for('bernard.subagents.ready')]?.();};
  const refresh=async(ctx:any)=>{await ready();await bindings.get(ctx.sessionManager.getSessionId())?.received?.();};
  pi.on('before_agent_start',async(_event,ctx)=>{try{await ready();}catch{failed(ctx);}});
  pi.on('context',async(_event,ctx)=>{try{await refresh(ctx);}catch{failed(ctx);return {messages:[]};}});
  // The first native user can still be buffered at context time. Once an
  // assistant tool call is persisted, refresh source evidence before tools run.
  pi.on('tool_call',async(_event,ctx)=>{
    try{if((globalThis as any)[Symbol.for('bernard.pi.control.failure')])throw Error();await refresh(ctx);}
    catch{failed(ctx);return {block:true,reason:'pi_branch_source_evidence_unavailable'};}
  });
  pi.registerTool(defineTool({name:'bernard_branch_status',label:'分支进展或提问',
    description:`有重要新进展时提交progress后继续；需要主人补充时提交question并暂停。artifact提交附件供main审阅；阶段文字最多${NOTICE_TEXT_LIMIT}个UTF-16代码单元，更长正文保存为成果文件。正常完成直接最终答复。`,
    parameters:Type.Object({background:Type.String(),kind:Type.Union([Type.Literal('progress'),Type.Literal('question'),Type.Literal('artifact')]),message:Type.String(),phase:Type.Optional(Type.String()),attachments:Type.Optional(Type.Array(Type.Object({kind:Type.Union([Type.Literal('image'),Type.Literal('file')]),path:Type.String(),name:Type.Optional(Type.String())}),{maxItems:8}))}),
    async execute(_id,input,_signal,_update,ctx){
      const binding=bindings.get(ctx.sessionManager.getSessionId());
      if(!binding)throw new Error('当前会话没有有效事项关联。');
      const result=await binding.report(input,_id);
      return {content:[{type:'text',text:JSON.stringify(result)}],details:{}};
    }}));
}
