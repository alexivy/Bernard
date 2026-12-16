import type {DatabaseSync} from 'node:sqlite';
import {TeamMessages,eventKey,installTeamMessaging} from './team-messages.ts';
import {BRANCH_NOTICE_ID_RE} from '../src/short-id.ts';
export const BRANCH_NOTICE_ID=BRANCH_NOTICE_ID_RE;
export function installBranchNotices(db:DatabaseSync){installTeamMessaging(db);}
export function enqueueBranchNotice(db:DatabaseSync,event:{task_id:string;revision:number;kind:string;report_id:number;origin:string;text:string;background?:string;execution_context_id?:string;producer_key?:string;related_message_ids?:string[]}){
 const source=eventKey('branch-event',event.task_id,event.revision,event.kind,event.report_id),origin=JSON.parse(event.origin);
 return new TeamMessages(db).accept({producer_key:event.producer_key||source,source_event_key:source,sender_kind:'branch',source_task_id:event.task_id,source_revision:event.revision,execution_context_id:event.execution_context_id,origin,kind:event.kind==='complete'?'completed':event.kind==='artifact'||event.kind==='review'?'notice':event.kind,background:event.background||'当前任务要求及详情：'+event.task_id,message:event.text,attachments:origin.attachments||[],related_message_ids:event.related_message_ids,in_reply_to:event.related_message_ids?.length===1?event.related_message_ids[0]:undefined});
}
