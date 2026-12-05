import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';
import type {ExecutionBinding} from './execution-context.ts';
import {STEER_TYPE,fingerprint} from './main-steer.ts';

const HOOK_DEADLINE_MS=10000;
type HookControl={deadlineAt:number};
/** Only public Pi boundaries. No abort/replay and no direct delivery/dispatch. */
export function installMainSteer(pi:ExtensionAPI,options:{
 binding:()=>ExecutionBinding|undefined;
 request:(data:unknown,control:HookControl)=>Promise<any>;
 refresh:(snapshot:any)=>void;
 invalid:()=>void;
 continuing?:()=>void;
}){
 let contextVersion=0,unresolved=false,contextId='',completed=false;
 let consumed=new Set<string>();let contextual:string[]=[];
 pi.on('before_agent_start',()=>{contextVersion=0;contextId='';completed=false;unresolved=false;consumed=new Set();contextual=[];});
 pi.on('context_with_system',async(event,ctx)=>{
  const execution=options.binding();if(!execution?.runtime_epoch)return;
  try{
   const proofs:{id:string;entry:string;digest:string}[]=[];
   for(const entry of ctx.sessionManager.getBranch()){
    if(entry.type!=='custom_message'||entry.customType!==STEER_TYPE)continue;
    const details=entry.details as any;
    if(details?.execution_id!==execution.id||details.runtime_epoch!==execution.runtime_epoch)continue;
    if(!event.messages.some((m:any)=>m.role==='custom'&&m.customType===STEER_TYPE&&m.details?.batch_id===details.batch_id&&fingerprint(m.content)===details.digest)){
     if(consumed.has(details.batch_id))continue;
     throw Error('main_steer_missing_from_context');
    }
    proofs.push({id:details.batch_id,entry:entry.id,digest:details.digest});
   }
   const snapshot=await options.request({op:'main_steer_context',execution,leaf:ctx.sessionManager.getLeafId(),batches:proofs},{deadlineAt:Date.now()+HOOK_DEADLINE_MS});
   options.refresh(snapshot);contextVersion=snapshot.authority_version;contextId=snapshot.context_id;contextual=proofs.map(p=>p.id);
   // Only newly appended images need extraction; root images were handled by
   // before_agent_start. The broker snapshot itself never repeats base64 data.
   for(const proof of proofs){
    if(consumed.has(proof.id))continue;
    const entry=ctx.sessionManager.getEntry(proof.entry) as any;
    options.refresh({...snapshot,images:entry.content.filter((b:any)=>b.type==='image')});
   }
  }catch(error){options.invalid();throw error;}
 });
 const checkpoint=async(event:any,settle:boolean)=>{
  const execution=options.binding();if(!execution?.runtime_epoch)return;
  try{
   if(!settle&&event.outcome!=='completed')return;
   const result=await options.request({op:'main_steer_checkpoint',execution,settle:settle&&!event.continue,context_version:contextVersion,context_id:contextId,
    ...(!settle?{outcome:event.outcome,answer:event.messageEntryId}:{})},{deadlineAt:Date.now()+HOOK_DEADLINE_MS});
   if(!settle){for(const id of contextual)consumed.add(id);unresolved=false;}
   if(result.batch){
    options.continuing?.();
    unresolved=true;
    const {content,...details}=result.batch;
    return {entries:[...event.entries,{type:'custom_message' as const,customType:STEER_TYPE,content,display:false,details}],continue:true};
   }
  }catch(error){options.invalid();throw error;}
 };
 pi.on('turn_end',event=>{completed=event.outcome==='completed';return checkpoint(event,false);});
 pi.on('agent_before_settle',event=>completed?checkpoint(event,true):undefined);
 // Compaction may hide a just-appended message before its first provider call.
 // Cancel it until context/response evidence is reconciled. Later compaction is
 // allowed; authorization itself remains in the broker ledger, never a summary.
 pi.on('session_before_compact',()=>unresolved?{cancel:true}:undefined);
}
