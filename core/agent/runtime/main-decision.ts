import {NoticeError,NOTICE_TEXT_LIMIT,validateNoticeText} from './notice-contract.ts';
import {parseWorkOrder,type WorkOrder} from './work-orders.ts';
import type {NotificationUpdate} from './main-notifications.ts';
import type {ArtifactPublication} from './artifacts.ts';
import {artifactReference} from './artifact-reader.mjs';
export type MainTeamMessage={background:string;message:string;attachment_ids:string[];work?:WorkOrder};
export type MainActions={attachment_ids:string[];team_messages:MainTeamMessage[];artifact_publications?:ArtifactPublication[];notification_updates?:NotificationUpdate[];result_for?:string};
export type MainDecision=MainActions&{send:boolean;message:string};
/** Tool arguments select side effects; final assistant text is never parsed as control data. */
export function parseMainActions(value:any,attachments:readonly {id:string}[]=[]):MainActions {
 const invalid=():never=>{throw new NoticeError('invalid_main_decision');};
 if(!value||Array.isArray(value)||typeof value!=='object'||Object.keys(value).some(k=>!['attachment_ids','team_messages','notification_updates','result_for','artifact_publications'].includes(k)))return invalid();
 const known=new Set(attachments.map(a=>a.id));
 const ids=(v:any)=>{const a=v===undefined?[]:v;if(!Array.isArray(a)||new Set(a).size!==a.length||a.some((id:any)=>typeof id!=='string'||!known.has(id)))return invalid();return a as string[];};
 const selected=ids(value.attachment_ids);
 const team=value.team_messages===undefined?[]:value.team_messages;if(!Array.isArray(team)||team.length>50)return invalid();
 const messages=team.map((m:any)=>{
  if(!m||Array.isArray(m)||Object.keys(m).some(k=>!['background','message','attachment_ids','work'].includes(k))||typeof m.background!=='string'||!m.background.trim()||m.background.length>NOTICE_TEXT_LIMIT)return invalid();
  validateNoticeText(m.message);let work:WorkOrder|undefined;
  if(m.work!==undefined){try{work=parseWorkOrder(m.work);}catch{return invalid();}}
  return {background:m.background,message:m.message,attachment_ids:ids(m.attachment_ids),...(work?{work}:{})};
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
 let publications:ArtifactPublication[]|undefined;
 if(value.artifact_publications!==undefined){
  if(!Array.isArray(value.artifact_publications)||value.artifact_publications.length>20)return invalid();
  const seen=new Set<string>();
  publications=value.artifact_publications.map((item:any)=>{
   if(!item||typeof item!=='object'||Array.isArray(item)||Object.keys(item).sort().join(',')!=='artifact_id,revision'||item.revision===undefined||seen.has(item.artifact_id))return invalid();
   try{artifactReference(item.artifact_id,item.revision);}catch{return invalid();}
   seen.add(item.artifact_id);return {artifact_id:item.artifact_id,revision:item.revision};
  });
 }
 return {attachment_ids:selected,team_messages:messages,...(publications?{artifact_publications:publications}:{}),...(updates?{notification_updates:updates}:{}),...(value.result_for!==undefined?{result_for:value.result_for}:{})};
}
export function parseMainDecision(text:string,attachments:readonly {id:string}[]=[],actions:unknown={}):MainDecision {
 if(typeof text!=='string'||text.length>NOTICE_TEXT_LIMIT)throw new NoticeError('invalid_main_reply');
 const selected=parseMainActions(actions,attachments);
 const message=text.trim()==='NO_REPLY'||!text.trim()?'':text;
 return {...selected,message,send:!!message||selected.attachment_ids.length>0};
}
