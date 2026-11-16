import type {Origin} from './broker-client.ts';
import {eventKey,type TeamInput} from './team-messages.ts';
import {safeErrorText} from '../src/tool-errors.ts';

export type RouteFeedbackRow={id:string;result:string|null;error:string|null;parent_route_id?:string|null};

/** Route processing is distinct from performing the requested work. */
export function routeFeedback(row:RouteFeedbackRow,origin?:Origin):TeamInput|undefined{
 const result=row.result?JSON.parse(row.result):{};
 // Each failed admission operation already produces its own bound fault.
 if(row.error&&result.admission_errors?.length)return;
 let text:string|undefined;
 if(result.no_action?.kind==='blocked')text='本次未安排任何任务动作。阻塞原因：'+safeErrorText(result.no_action.reason);
 else if(result.no_action?.kind==='not_needed')text='本次无需安排任务动作。原因：'+safeErrorText(result.no_action.reason);
 else if(result.question)text='任务安排需要补充信息：'+safeErrorText(result.question);
 else if(row.error&&row.parent_route_id)text='多目标交办 '+row.parent_route_id+' 的一个目标安排失败；其它目标按各自回执继续，不重发整批。原因：'+safeErrorText(row.error);
 else if(row.error&&result.targets?.length)text='多目标交办存在失败；已受理或完成的目标不会重派，请按各目标回执核对。原因：'+safeErrorText(row.error);
 else if(row.error)text='本次任务安排失败，尚未确认执行。原因：'+safeErrorText(row.error);
 if(!text)return; // Routine route receipts stay internal.
 if(origin?.role!=='front'||!origin.project||!origin.channel||origin.channel.startsWith('a2a:'))return;
 return {producer_key:eventKey('route-feedback',row.id),sender_kind:'broker',origin,kind:'control_fault',
  background:'任务准入回执 '+row.id,message:text,dispatch_class:'internal_bound',trusted_target:{target_kind:'main',target_id:'main'}};
}
