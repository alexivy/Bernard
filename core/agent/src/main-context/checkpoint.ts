import { estimateTokens, findCutPoint,
  type ExtensionContext, type SessionBeforeCompactEvent, type SessionEntry } from '@earendil-works/pi-coding-agent';
import type { Usage } from '@earendil-works/pi-ai';
import { createHash } from 'node:crypto';
import {safeErrorText} from '../tool-errors.ts';
import { mainContextBudget,type MainContextConfig } from './config.ts';
import type { CheckpointStore } from './store.ts';
import { CHECKPOINT_INSTRUCTIONS, MAIN_CHECKPOINT_FORMAT, serializeMainMessages, summarizeMainContext } from './summarizer.ts';
import { readMainBrief, writeMainBrief } from './brief.ts';

export { CHECKPOINT_INSTRUCTIONS, MAIN_CHECKPOINT_FORMAT };
const sha=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export type Candidate = { prefixHash:string; editsHash:string; firstKeptEntryId:string; summary:string; brief?:string; baseBriefHash?:string; usage?:Usage; created:number };
const CJK_CHAR=/[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/g;
const ESTIMATED_IMAGE_TOKENS=1200;
function estimateTextTokens(text:string):number{
  if(!text)return 0;
  const cjk=text.match(CJK_CHAR)?.length??0;
  return cjk+Math.ceil((text.length-cjk)/4);
}
function estimateContentTokens(content:unknown):number{
  if(typeof content==='string')return estimateTextTokens(content);
  if(!Array.isArray(content))return 0;
  let tokens=0;
  for(const block of content){
    if(!block||typeof block!=='object')continue;
    const item=block as {type?:string;text?:string;thinking?:string;name?:string;arguments?:unknown};
    if(item.type==='text'&&typeof item.text==='string')tokens+=estimateTextTokens(item.text);
    else if(item.type==='thinking'&&typeof item.thinking==='string')tokens+=estimateTextTokens(item.thinking);
    else if(item.type==='toolCall')tokens+=estimateTextTokens(String(item.name||''))+estimateTextTokens(JSON.stringify(item.arguments??{}));
    else if(item.type==='image')tokens+=ESTIMATED_IMAGE_TOKENS;
  }
  return tokens;
}
export function estimateMainMessageTokens(message:unknown):number{
  if(!message||typeof message!=='object')return 0;
  const m=message as Record<string,unknown>;
  if(m.role==='system'){
    let tokens=estimateContentTokens(m.content);
    if(m.sections&&typeof m.sections==='object'){
      for(const section of Object.values(m.sections as Record<string,unknown>)){
        if(typeof section==='string')tokens+=estimateTextTokens(section);
      }
    }
    if(m.toolsAdded)tokens+=estimateTextTokens(JSON.stringify(m.toolsAdded));
    return tokens;
  }
  if(m.role==='user'||m.role==='assistant'||m.role==='custom'||m.role==='toolResult')return estimateContentTokens(m.content);
  if(m.role==='compactionSummary'||m.role==='branchSummary')return estimateTextTokens(String(m.summary||''));
  if(m.role==='bashExecution'&&m.excludeFromContext!==true)return estimateTextTokens(String(m.command||''))+estimateTextTokens(String(m.output||''));
  return estimateTokens(message as Parameters<typeof estimateTokens>[0]);
}
const prefixEditsHash=(entries:SessionEntry[],cutIndex:number)=>{
  const prefixIds=new Set(entries.slice(0,cutIndex).map(entry=>entry.id));
  return sha(entries.filter(entry=>entry.type==='compaction'||(entry.type==='context_edit'&&prefixIds.has(entry.targetId))));
};
export function candidateMatches(candidate:Candidate, entries:SessionEntry[]) {
  const index=entries.findIndex(entry=>entry.id===candidate.firstKeptEntryId);
  return index>0 && sha(entries.slice(0,index))===candidate.prefixHash && prefixEditsHash(entries,index)===candidate.editsHash;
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
  readonly briefRoot?:string;
  constructor(config:MainContextConfig,store:CheckpointStore,briefRoot?:string){this.config=config;this.store=store;this.briefRoot=briefRoot||undefined;}
  private currentBrief():{text:string;hash:string}{
    if(!this.briefRoot)return {text:'',hash:sha('')};
    try{const text=readMainBrief(this.briefRoot).text;return {text,hash:sha(text)};}
    catch(error){this.store.metric({kind:'brief_read_failed',message:safeErrorText(error)});return {text:'',hash:sha('')};}
  }
  private commitBrief(brief:string|undefined,source:string,expectedBaseHash?:string){
    if(!this.briefRoot||brief===undefined)return;
    try{
      if(expectedBaseHash!==undefined){
        const currentHash=sha(readMainBrief(this.briefRoot).text);
        if(currentHash!==expectedBaseHash){
          this.store.metric({kind:'brief_commit_skipped_concurrent_edit',source});
          return;
        }
      }
      const res=writeMainBrief(this.briefRoot,brief);
      this.store.metric({kind:'brief_committed',source,updated:res.updated,chars:res.text.length});
    }catch(error){
      this.store.metric({kind:'brief_commit_failed',source,message:safeErrorText(error)});
    }
  }
  briefStatus(){
    if(!this.briefRoot)return undefined;
    try{const res=readMainBrief(this.briefRoot);return {path:res.path,chars:res.text.length,truncated:res.truncated};}
    catch(error){return {error:safeErrorText(error)};}
  }
  private matches(candidate:Candidate,entries:SessionEntry[]){
    return candidateMatches(candidate,entries);
  }
  private details(candidate:Candidate){
    return {main_context:true,format:MAIN_CHECKPOINT_FORMAT,prefixHash:candidate.prefixHash,sourceCut:candidate.firstKeptEntryId};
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
    const projection=ctx.sessionManager.buildSessionProjection();
    const entries=projection.entries.map(item=>item.sourceEntry);
    const messages=projection.messages;
    const estimated=messages.reduce((total,message)=>total+estimateMainMessageTokens(message),0);
    const reported=typeof ctx.getContextUsage==='function'?ctx.getContextUsage()?.tokens:null;
    const tokens=typeof reported==='number'&&Number.isFinite(reported)&&reported>0?Math.max(reported,estimated):estimated;
    const budget=mainContextBudget(this.config,ctx.model,ctx.getSystemPrompt().length);
    if(!force&&(tokens<budget.soft||budget.soft<=budget.keep))return skip('CHECKPOINT_BELOW_THRESHOLD');
    if(!force&&Date.now()-this.failedAt<30000)return skip('CHECKPOINT_FAILURE_COOLDOWN');
    const raw=ctx.sessionManager.getBranch();
    if(this.candidate&&this.matches(this.candidate,raw))return;
    const cut=findCutPoint(entries,0,entries.length,budget.keep).firstKeptEntryIndex;
    if(cut<=0||cut>=entries.length)return skip('CHECKPOINT_NOT_ENOUGH_HISTORY');
    const prefixProjected=projection.entries.slice(0,cut);
    const previousSummary=prefixProjected[0]?.sourceEntry.type==='compaction'?prefixProjected[0].sourceEntry.summary:undefined;
    const toSummarize=prefixProjected.flatMap(item=>item.messages).filter(message=>message.role!=='system'&&message.role!=='compactionSummary');
    if(!toSummarize.length||!serializeMainMessages(toSummarize).trim())return skip('CHECKPOINT_NO_MESSAGES');
    const firstKeptEntryId=entries[cut].id;
    const rawCut=raw.findIndex(entry=>entry.id===firstKeptEntryId);
    if(rawCut<=0)return skip('CHECKPOINT_SOURCE_CHANGED');
    const prefixHash=sha(raw.slice(0,rawCut));const sourceEdits=prefixEditsHash(raw,rawCut);
    const generation=++this.generation;
    this.aborter=new AbortController();
    this.lastError=undefined;this.skipReason=undefined;
    this.preparing=(async()=>{
      const auth=await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model!);
      if(!auth.ok)throw new Error(auth.error);
      const headers=Object.fromEntries(Object.entries(auth.headers||{}).filter((v):v is [string,string]=>typeof v[1]==='string'));
      // Bound only this isolated summary model; never mutate the user's main/worker model configuration.
      const summaryModel={...ctx.model!,maxTokens:budget.summary};
      const extractBrief=Boolean(this.briefRoot);
      const baseBrief=extractBrief?this.currentBrief():undefined;
      const result=await summarizeMainContext({
        messages:toSummarize,
        previousSummary,
        ...(extractBrief&&baseBrief?{currentBrief:baseBrief.text,extractBrief:true}:{}),
        model:summaryModel,
        apiKey:auth.apiKey,
        headers,
        signal:this.aborter!.signal,
        thinkingLevel:'low',
        retry:{enabled:false,maxRetries:0,baseDelayMs:0},
        sessionId:ctx.sessionManager.getSessionId(),
      });
      if(this.closed||generation!==this.generation)return;
      const candidate:Candidate={prefixHash,editsHash:sourceEdits,firstKeptEntryId,summary:result.text,
        ...(result.brief!==undefined?{brief:result.brief,baseBriefHash:baseBrief?.hash}:{}),usage:result.usage,created:Date.now()};
      this.store.checkpoint(ctx.sessionManager.getSessionId(),candidate);
      this.store.metric({kind:'checkpoint_prepared',format:MAIN_CHECKPOINT_FORMAT,tokensBefore:tokens,hasBrief:result.brief!==undefined,usage:result.usage});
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
      this.commitBrief(this.candidate.brief,'draft_settled',this.candidate.baseBriefHash);
      this.candidate=undefined;this.store.checkpoint(ctx.sessionManager.getSessionId(),null);
    }
    this.applying=false;
  }
  async hook(event:SessionBeforeCompactEvent,ctx:ExtensionContext) {
    const branch=event.branchEntries||ctx.sessionManager.getBranch();
    if(this.candidate&&this.matches(this.candidate,branch)){
      const tokensBefore=event.preparation?.tokensBefore
        ??ctx.sessionManager.buildSessionProjection().messages.reduce((n,m)=>n+estimateTokens(m),0);
      this.commitBrief(this.candidate.brief,'session_before_compact_candidate',this.candidate.baseBriefHash);
      return {compaction:{summary:this.candidate.summary,firstKeptEntryId:this.candidate.firstKeptEntryId,
        tokensBefore,usage:this.candidate.usage,details:this.details(this.candidate)}};
    }
    if(this.closed||!ctx.model||!event.preparation)return {cancel:true};
    if(event.signal?.aborted)return {cancel:true};
    // Abort any stale background draft before running a synchronous fallback compaction.
    this.generation++;
    this.aborter?.abort();
    try{
      const auth=await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
      if(!auth.ok)throw new Error(auth.error);
      const headers=Object.fromEntries(Object.entries(auth.headers||{}).filter((v):v is [string,string]=>typeof v[1]==='string'));
      const budget=mainContextBudget(this.config,ctx.model,ctx.getSystemPrompt().length);
      const summaryModel={...ctx.model,maxTokens:budget.summary};
      const extractBrief=Boolean(this.briefRoot);
      const baseBrief=extractBrief?this.currentBrief():undefined;
      const result=await summarizeMainContext({
        messages:event.preparation.messagesToSummarize,
        turnPrefixMessages:event.preparation.turnPrefixMessages,
        previousSummary:event.preparation.previousSummary,
        ...(extractBrief&&baseBrief?{currentBrief:baseBrief.text,extractBrief:true}:{}),
        customInstructions:event.customInstructions,
        model:summaryModel,
        apiKey:auth.apiKey,
        headers,
        signal:event.signal,
        thinkingLevel:'low',
        retry:{enabled:true,maxRetries:2,baseDelayMs:1000},
        sessionId:ctx.sessionManager.getSessionId(),
      });
      this.commitBrief(result.brief,'session_before_compact_fallback',baseBrief?.hash);
      this.candidate=undefined;
      this.store.checkpoint(ctx.sessionManager.getSessionId(),null);
      this.store.metric({kind:'checkpoint_fallback_compact',format:MAIN_CHECKPOINT_FORMAT,reason:event.reason,tokensBefore:event.preparation.tokensBefore,hasBrief:result.brief!==undefined,usage:result.usage});
      return {compaction:{
        summary:result.text,
        firstKeptEntryId:event.preparation.firstKeptEntryId,
        tokensBefore:event.preparation.tokensBefore,
        usage:result.usage,
        details:{main_context:true,format:MAIN_CHECKPOINT_FORMAT,source:'session_before_compact',reason:event.reason},
      }};
    }catch(error){
      if(!event.signal?.aborted)this.failed(error,ctx);
      return {cancel:true};
    }
  }
  async close(){this.closed=true;this.generation++;this.aborter?.abort();await this.preparing;}
}
