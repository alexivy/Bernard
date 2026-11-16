import type {TaskStore,Job} from '../src/store.ts';
import {transaction} from './team-messages.ts';

/** Queue admission and reply correlation are broker policy, independent of SDK. */
export function resumeWaitingReply(store:TaskStore,d:any,kick:()=>void,canResume:()=>boolean,hasLive=false){
 const job=store.get(d.target_id);
 if(!job||job.status==='cancelled'||job.revision!==d.target_revision)return 'obsolete';
 if(d.target_session&&job.session_file!==d.target_session)throw Error('team_bound_session_changed');
 if(job.status==='queued')return 'waiting_executor';
 if(job.status!=='paused')return 'requires_task_action';
 if(hasLive)return 'waiting_executor';
 if(job.pause_reason!=='waiting_reply')return job.pause_reason==='manual'?'manual_pause':'interrupted';
 const message=store.db.prepare('SELECT in_reply_to,related_message_ids,origin FROM team_messages WHERE message_id=?').get(d.message_id);
 if(!message)throw Error('team_message_missing');
 const related=[message.in_reply_to,...JSON.parse(String(message.related_message_ids))];
 if(d.reply_to_message_id&&d.reply_to_message_id!==job.waiting_message_id)return 'obsolete';
 if(!job.waiting_message_id||!d.reply_to_message_id&&!related.includes(job.waiting_message_id))return 'waiting_reply_relation';
 const question=store.db.prepare('SELECT sender_kind,kind,source_task_id,source_revision,origin FROM team_messages WHERE message_id=?').get(job.waiting_message_id);
 if(!question||question.sender_kind!=='branch'||question.kind!=='question'||question.source_task_id!==job.id||question.source_revision!==job.revision)throw Error('team_reply_not_current');
 const incomingOrigin=JSON.parse(String(message.origin)),questionOrigin=JSON.parse(String(question.origin));
 if(!incomingOrigin.channel||!incomingOrigin.project||['role','project','channel'].some(key=>incomingOrigin[key]!==questionOrigin[key]))throw Error('team_reply_origin_denied');
 if(!canResume())return 'waiting_capacity';
 store.db.prepare("UPDATE tasks SET status='queued',pause_reason=NULL,waiting_message_id=NULL,error=NULL,updated=? WHERE id=? AND revision=? AND status='paused' AND pause_reason='waiting_reply'").run(Date.now(),job.id,job.revision);
 kick();return 'waiting_executor';
}

export function pendingBranchDeliveries(store:TaskStore,job:Job,executor:string,sessionRef?:string){
 return store.db.prepare("SELECT * FROM team_deliveries WHERE target_kind='task' AND target_id=? AND target_revision=? AND status IN ('pending','inflight','blocked') AND (executor IS NULL OR executor=?) AND (target_session IS NULL OR target_session=?) AND (depends_on_op IS NULL OR EXISTS(SELECT 1 FROM branch_admission_ops o WHERE o.id=team_deliveries.depends_on_op AND o.status='admitted')) AND COALESCE(blocked_reason,'') NOT IN ('legacy_receipt_review_required','session_evidence_unavailable','waiting_reply_relation','manual_pause','interrupted','admission_failed') ORDER BY delivery_id")
  .all(job.id,job.revision,executor,sessionRef||'');
}

/** An accepted native operation with no durable receipt is not safe to replay. */
export function blockDeliveryEvidence(store:TaskStore,d:any,error='native_receipt_uncertain'){
 store.db.prepare("UPDATE team_deliveries SET status='blocked',blocked_reason='session_evidence_unavailable',error=?,due=0,updated=? WHERE delivery_id=? AND status!='delivered'").run(String(error).slice(0,500),Date.now(),d.delivery_id);
}

/** Bind once before native input; a later default/session change cannot redirect it. */
export function bindBranchDeliveries(store:TaskStore,deliveries:readonly any[],executor:string,sessionRef:string,runId:string){
 transaction(store.db,()=>{
  for(const d of deliveries){
   const current=store.db.prepare('SELECT executor,target_session,status,target_id,target_revision,inflight_run_id FROM team_deliveries WHERE delivery_id=?').get(d.delivery_id);
   if(!current||current.status==='delivered')continue;
   const job=store.get(String(current.target_id));
   if(!job||job.status!=='running'||job.revision!==current.target_revision)throw Error('team_bound_task_changed');
   if(current.executor&&current.executor!==executor)throw Error('team_bound_executor_changed');
   if(current.target_session&&current.target_session!==sessionRef)throw Error('team_bound_session_changed');
   if(current.inflight_run_id&&current.inflight_run_id!==runId)throw Error('team_delivery_attempt_uncertain');
   store.db.prepare("UPDATE team_deliveries SET target_session=COALESCE(target_session,?),executor=COALESCE(executor,?),status='inflight',inflight_run_id=? WHERE delivery_id=? AND status!='delivered'").run(sessionRef,executor,runId,d.delivery_id);
  }
 });
}
