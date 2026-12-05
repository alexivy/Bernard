import {NoticeError,NOTICE_TEXT_LIMIT,validateNoticeText} from './notice-contract.ts';
import {parseWorkOrder,type WorkOrder} from './work-orders.ts';
import type {NotificationUpdate} from './main-notifications.ts';
import type {MainPublicationResult} from './main-publication.ts';
import type {ArtifactPublication} from './artifacts.ts';
import {artifactReference} from './artifact-reader.mjs';
import {webHandoffRefs,type WebHandoffRef} from './webchat-handoff.ts';
export type MainTeamMessage={background:string;message:string;attachment_ids:string[];target_task_id?:string;reply_to_message_id?:string;work?:WorkOrder;web_handoff?:WebHandoffRef[]};
export type MainActions={attachment_ids:string[];team_messages:MainTeamMessage[];artifact_publications?:ArtifactPublication[];artifact_withdrawal?:ArtifactPublication;notification_updates?:NotificationUpdate[];result_for?:string};
export type MainDecision=MainActions&{send:boolean;message:string};
/** Tool arguments select side effects; final assistant text is never parsed as control data. */
export function parseMainActions(value:any,attachments:readonly {id:string}[]=[]):MainActions {
 const invalid=():never=>{throw new NoticeError('invalid_main_decision');};
 if(!value||Array.isArray(value)||typeof value!=='object'||Object.keys(value).some(k=>!['attachment_ids','team_messages','notification_updates','result_for','artifact_publications','artifact_withdrawal'].includes(k)))return invalid();
 const known=new Set(attachments.map(a=>a.id));
 const ids=(v:any)=>{const a=v===undefined?[]:v;if(!Array.isArray(a)||new Set(a).size!==a.length||a.some((id:any)=>typeof id!=='string'||!known.has(id)))return invalid();return a as string[];};
 const selected=ids(value.attachment_ids);
 const team=value.team_messages===undefined?[]:value.team_messages;if(!Array.isArray(team)||team.length>50)return invalid();
 const messages=team.map((m:any)=>{
  if(!m||Array.isArray(m)||Object.keys(m).some(k=>!['background','message','attachment_ids','target_task_id','reply_to_message_id','work','web_handoff'].includes(k))||typeof m.background!=='string'||!m.background.trim()||m.background.length>NOTICE_TEXT_LIMIT)return invalid();
  validateNoticeText(m.message);let work:WorkOrder|undefined;
  const targetTaskId=m.target_task_id===undefined||m.target_task_id===null?undefined:typeof m.target_task_id==='string'&&m.target_task_id.trim()&&m.target_task_id.length<=128&&!m.target_task_id.includes('\0')?m.target_task_id.trim():invalid();
  const replyToMessageId=m.reply_to_message_id===undefined||m.reply_to_message_id===null?undefined:typeof m.reply_to_message_id==='string'&&m.reply_to_message_id.trim()&&m.reply_to_message_id.length<=512&&!m.reply_to_message_id.includes('\0')?m.reply_to_message_id.trim():invalid();
  if(m.work!==undefined){
   let rawWork=m.work;
   if(rawWork&&typeof rawWork==='object'&&!Array.isArray(rawWork)){
    const copy:Record<string,unknown>={...(rawWork as Record<string,unknown>)};
    for(const key of ['title','task_id','expected_revision','executor','cwd','operation'])if(copy[key]===null)delete copy[key];
    if(copy.operation==='pause'||copy.operation==='cancel')throw new NoticeError('branch_control_requires_exact_target');
    if(copy.runtime===null){delete copy.runtime;}
    else if(copy.runtime&&typeof copy.runtime==='object'&&!Array.isArray(copy.runtime)&&Object.getPrototypeOf(copy.runtime)===Object.prototype){
     const cleaned=Object.fromEntries(Object.entries(copy.runtime as Record<string,unknown>).filter(([,item])=>item!==undefined&&item!==null));
     if(Object.keys(cleaned).length)copy.runtime=cleaned;else delete copy.runtime;
    }
    rawWork=copy;
   }
   try{work=parseWorkOrder(rawWork);}catch(error){throw new NoticeError(`invalid_main_decision: ${(error as Error).message}`);}
   if(targetTaskId||replyToMessageId)throw new NoticeError('invalid_main_decision: team_messages 填写 work 时不能同时填写 target_task_id 或 reply_to_message_id；续办已有任务请填 work.task_id。');
  }else if(!targetTaskId&&!replyToMessageId){
   throw new NoticeError('invalid_main_decision: team_messages 必须显式指定 work（新建或续办任务）、target_task_id（向活跃任务补充消息）或 reply_to_message_id（答复待答问题）。');
  }
  const attachment_ids=ids(m.attachment_ids);
  if(m.web_handoff!==undefined&&(!work||work.task_id||attachment_ids.length))return invalid();
  return {background:m.background,message:m.message,attachment_ids,...(targetTaskId?{target_task_id:targetTaskId}:{}),...(replyToMessageId?{reply_to_message_id:replyToMessageId}:{}),...(work?{work}:{}),...(m.web_handoff!==undefined?{web_handoff:webHandoffRefs(m.web_handoff)}:{})};
 });
 const ref=(v:any)=>typeof v==='string'&&!!v.trim()&&v.length<=1024&&!v.includes('\0');
 let updates:NotificationUpdate[]|undefined;
 if(value.notification_updates!==undefined){
  if(!Array.isArray(value.notification_updates)||value.notification_updates.length>20)return invalid();
  const seen=new Set<string>();
  updates=value.notification_updates.map((update:any)=>{
   if(!update||Array.isArray(update)||Object.keys(update).some(key=>!['op','work_ref','target_ref'].includes(key))||!['add','remove'].includes(update.op)||!ref(update.work_ref)||!ref(update.target_ref))return invalid();
   const key=update.work_ref+'\0'+update.target_ref;if(seen.has(key))return invalid();seen.add(key);
   return {op:update.op,work_ref:update.work_ref,target_ref:update.target_ref};
  });
 }
 if(value.result_for!==undefined&&!ref(value.result_for))return invalid();
 const artifactItem=(item:any):ArtifactPublication=>{
  if(!item||typeof item!=='object'||Array.isArray(item)||Object.keys(item).sort().join(',')!=='artifact_id,revision'||item.revision===undefined)return invalid();
  try{artifactReference(item.artifact_id,item.revision);}catch{return invalid();}
  return {artifact_id:item.artifact_id,revision:item.revision};
 };
 const withdrawal=value.artifact_withdrawal===undefined?undefined:artifactItem(value.artifact_withdrawal);
 let publications:ArtifactPublication[]|undefined;
 if(value.artifact_publications!==undefined){
  if(!Array.isArray(value.artifact_publications)||value.artifact_publications.length>20)return invalid();
  const seen=new Set<string>();
  publications=value.artifact_publications.map((raw:any)=>{
   const item=artifactItem(raw);
   if(seen.has(item.artifact_id))return invalid();
   seen.add(item.artifact_id);return item;
  });
 }
 return {attachment_ids:selected,team_messages:messages,...(publications?{artifact_publications:publications}:{}),...(withdrawal?{artifact_withdrawal:withdrawal}:{}),...(updates?{notification_updates:updates}:{}),...(value.result_for!==undefined?{result_for:value.result_for}:{})};
}
export function parseMainDecision(publication:MainPublicationResult,attachments:readonly {id:string}[]=[],actions:unknown={}):MainDecision {
 const selected=parseMainActions(actions,attachments);
 if(publication?.mode==='silent'){
  if(selected.attachment_ids.length||selected.artifact_publications?.length||selected.artifact_withdrawal||selected.result_for)throw new NoticeError('main_publication_silent_delivery');
  return {...selected,message:'',send:false};
 }
 if(publication?.mode!=='speak'||typeof publication.text!=='string'||publication.text.length>NOTICE_TEXT_LIMIT)throw new NoticeError('main_publication_invalid');
 const message=publication.text.trim()?publication.text:'';
 if(!message&&(!selected.attachment_ids.length||selected.result_for||selected.artifact_publications?.length||selected.artifact_withdrawal))throw new NoticeError('main_publication_empty');
 return {...selected,message,send:true};
}
