import { buildSessionProjection, estimateTokens, findCutPoint, generateSummaryWithUsage,
  type ExtensionContext, type SessionEntry } from '@earendil-works/pi-coding-agent';
import type { Usage } from '@earendil-works/pi-ai';
import { createHash } from 'node:crypto';
import {safeErrorText} from '../tool-errors.ts';
import { mainContextBudget,type MainContextConfig } from './config.ts';
import type { CheckpointStore } from './store.ts';

export const CHECKPOINT_INSTRUCTIONS = `为Bernard长期私人助理整理简洁的中文会话检查点。必须保留：当前焦点和指代、用户目标及约束、已确认约定和必要理由、未决问题和AI建议、未完成承诺及事项引用、原文/知识恢复线索。
用户目标以最近一条用户消息为准：后来的纠正覆盖之前的说法，用户撤回或否定的要求不再写进目标，只在必要时注明已撤回。
明确区分用户已确认、AI建议、已受理和实际完成。关键纠正、日期、金额保留准确来源；没有证据不能把任务改成已完成。已存台账和知识只保留相关索引，不能将所有历史塞进摘要。保留来源消息引用，避免把推测变成长期事实。`;
const sha=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export type Candidate = { prefixHash:string; editsHash:string; firstKeptEntryId:string; summary:string; usage?:Usage; created:number };
const editsHash=(entries:SessionEntry[])=>sha(entries.filter(entry=>entry.type==='context_edit'||entry.type==='compaction'));
export function candidateMatches(candidate:Candidate, entries:SessionEntry[]) {
  const index=entries.findIndex(entry=>entry.id===candidate.firstKeptEntryId);
  return index>0 && sha(entries.slice(0,index))===candidate.prefixHash && editsHash(entries)===candidate.editsHash;
}
export class Checkpoints {
  private candidate?:Candidate;
  private preparing?:Promise<void>;
  private aborter?:AbortController;
  private closed=false;
  private applying=false;
  private generation=0;
  private failedAt=0;
  private lastError?:{code:string;message:string;recovery:string;at:number};
  private skipReason?:string;
  readonly config:MainContextConfig;
  readonly store:CheckpointStore;
  constructor(config:MainContextConfig,store:CheckpointStore){this.config=config;this.store=store;}
  private matches(candidate:Candidate,entries:SessionEntry[]){
    return candidateMatches(candidate,entries);
  }
  private details(candidate:Candidate){
    return {main_context:true,prefixHash:candidate.prefixHash,sourceCut:candidate.firstKeptEntryId};
  }
  get status(){return {preparing:!!this.preparing,ready:!!this.candidate,applying:this.applying,
    state:this.closed?'closed':this.applying?'applying':this.preparing?'preparing':this.candidate?'ready':this.lastError?'failed':this.skipReason?'skipped':'idle',
    skip_reason:this.skipReason,last_error:this.lastError};}
  private failed(error:unknown,ctx:ExtensionContext){
    if(this.closed)return;
    this.failedAt=Date.now();this.skipReason=undefined;
    this.lastError={code:'CHECKPOINT_PREPARE_FAILED',message:safeErrorText(error),at:this.failedAt,
      recovery:'原会话保留；检查模型鉴权、上下文预算或存储状态后再prepare，不要宣称摘要已就绪。'};
    ctx.ui.notify(`main上下文后台摘要未完成，保留原文：${this.lastError.message}`,'warning');
  }
  async prepare(ctx:ExtensionContext,force=false) {
    try{
    const skip=(reason:string)=>{this.skipReason=reason;};
    if(this.closed)return skip('CHECKPOINT_CLOSED');
    if(this.preparing||this.applying)return;
    if(!ctx.model)return skip('CHECKPOINT_MODEL_UNAVAILABLE');
    const entries=ctx.sessionManager.buildContextEntries();
    const messages=ctx.sessionManager.buildSessionProjection().messages;
    const tokens=messages.reduce((total,message)=>total+estimateTokens(message),0);
    const budget=mainContextBudget(this.config,ctx.model,ctx.getSystemPrompt().length);
    if(!force&&(tokens<budget.soft||budget.soft<=budget.keep))return skip('CHECKPOINT_BELOW_THRESHOLD');
    if(!force&&Date.now()-this.failedAt<30000)return skip('CHECKPOINT_FAILURE_COOLDOWN');
    const raw=ctx.sessionManager.getBranch();
    if(this.candidate&&this.matches(this.candidate,raw))return;
    const cut=findCutPoint(entries,0,entries.length,budget.keep).firstKeptEntryIndex;
    if(cut<=0||cut>=entries.length)return skip('CHECKPOINT_NOT_ENOUGH_HISTORY');
    const prefix=entries.slice(0,cut);
    const toSummarize=buildSessionProjection(prefix).messages;
    if(!toSummarize.length)return skip('CHECKPOINT_NO_MESSAGES');
    const firstKeptEntryId=entries[cut].id;
    const rawCut=raw.findIndex(entry=>entry.id===firstKeptEntryId);
    if(rawCut<=0)return skip('CHECKPOINT_SOURCE_CHANGED');
    const prefixHash=sha(raw.slice(0,rawCut));const sourceEdits=editsHash(raw);
    const generation=++this.generation;
    this.aborter=new AbortController();
    this.lastError=undefined;this.skipReason=undefined;
    this.preparing=(async()=>{
      const auth=await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model!);
      if(!auth.ok)throw new Error(auth.error);
      const headers=Object.fromEntries(Object.entries(auth.headers||{}).filter((v):v is [string,string]=>typeof v[1]==='string'));
      // Pi 1.4 ignores reserveTokens for summaries. Bound only this isolated
      // summary model; never mutate the user's main/worker model configuration.
      const summaryModel={...ctx.model!,maxTokens:budget.summary};
      const result=await generateSummaryWithUsage(toSummarize,summaryModel,budget.summary,auth.apiKey,headers,
        this.aborter!.signal,CHECKPOINT_INSTRUCTIONS,undefined,'low',undefined,undefined,{enabled:false,maxRetries:0,baseDelayMs:0},undefined,ctx.sessionManager.getSessionId());
      if(this.closed||generation!==this.generation)return;
      if(!result.text.trim()||result.text.length>40000)throw new Error('候选检查点为空或过长');
      const candidate:Candidate={prefixHash,editsHash:sourceEdits,firstKeptEntryId,summary:result.text,usage:result.usage,created:Date.now()};
      this.store.checkpoint(ctx.sessionManager.getSessionId(),candidate);
      this.store.metric({kind:'checkpoint_prepared',tokensBefore:tokens,usage:result.usage});
      this.candidate=candidate;
    })().catch(error=>this.failed(error,ctx))
      .finally(()=>{this.preparing=undefined;this.aborter=undefined;});
    await this.preparing;
    }catch(error){this.failed(error,ctx);}
  }
  restore(ctx:ExtensionContext) {
    const value=this.store.checkpoint(ctx.sessionManager.getSessionId());
    if(value?.prefixHash&&value?.firstKeptEntryId&&typeof value.summary==='string'&&this.matches(value,ctx.sessionManager.getBranch()))this.candidate=value;
  }
  // Native boundary drafts commit without manual compact(), which aborts runs
  // and requires Pi's own keepRecentTokens preparation before its hook fires.
  draft(ctx:ExtensionContext) {
    if(this.closed||this.applying||!this.candidate)return;
    if(!this.matches(this.candidate,ctx.sessionManager.getBranch())){this.candidate=undefined;return;}
    this.applying=true;
    return {type:'compaction' as const,summary:this.candidate.summary,firstKeptEntryId:this.candidate.firstKeptEntryId,usage:this.candidate.usage,
      details:this.details(this.candidate)};
  }
  settled(ctx:ExtensionContext){
    if(this.candidate&&ctx.sessionManager.getBranch().some(entry=>entry.type==='compaction'&&(entry.details as {prefixHash?:string})?.prefixHash===this.candidate!.prefixHash)){
      this.candidate=undefined;this.store.checkpoint(ctx.sessionManager.getSessionId(),null);
    }
    this.applying=false;
  }
  hook(ctx:ExtensionContext) {
    const branch=ctx.sessionManager.getBranch();
    if(!this.candidate||!this.matches(this.candidate,branch))return;
    return {compaction:{summary:this.candidate.summary,firstKeptEntryId:this.candidate.firstKeptEntryId,
      tokensBefore:ctx.sessionManager.buildSessionProjection().messages.reduce((n,m)=>n+estimateTokens(m),0),usage:this.candidate.usage,
      details:this.details(this.candidate)}};
  }
  async close(){this.closed=true;this.generation++;this.aborter?.abort();await this.preparing;}
}
