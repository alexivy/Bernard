import type {DatabaseSync} from 'node:sqlite';
import type {AcpHost} from './acp-agent.ts';

// Catch up only the foreground request owning the input. A steered request is not
// a second receipt for its root, and background subscriptions are live-only.
export function acpParentText(db:DatabaseSync,channel:string,subject:string,id:string,after:number){
 return db.prepare(`SELECT p.rowid AS seq,p.id AS messageId,json_extract(p.payload,'$.text') AS text FROM main_turns AS p
  JOIN main_turns AS t ON t.id=json_extract(p.payload,'$.parentId') AND t.route=p.route
  WHERE p.kind='parent_text' AND p.status='published' AND p.approved=0 AND p.route=? AND json_extract(p.payload,'$.parentId')=?
   AND json_extract(p.payload,'$.webSubject')=? AND json_extract(t.payload,'$.webSubject')=? AND t.kind IN ('user','reply')
   AND p.rowid>? ORDER BY p.rowid LIMIT 8`).all(channel,id,subject,subject,after) as ReturnType<NonNullable<AcpHost['parentText']>>;
}

/** 只查询已绑定本人来源的输入。旧的普通 final text 不是 ACP 发布凭据。 */
export function acpOutcome(db:DatabaseSync,channel:string,subject:string,id:string):ReturnType<AcpHost['outcome']>{
 const row=db.prepare(`SELECT kind,status,approved,json_extract(payload,'$.publicReplyVersion') AS version,
   json_type(payload,'$.decision.send') AS send,CASE WHEN approved>0 AND json_extract(payload,'$.publicReplyVersion')=1
    THEN json_extract(payload,'$.decision.message') END AS message
   FROM main_turns WHERE route=? AND id=? AND kind IN ('user','reply') AND json_extract(payload,'$.type')='prompt'
    AND json_extract(payload,'$.webSubject')=?`).get(channel,id,subject);
 if(!row)return {status:'failed'};
 if(['pending','running','steering'].includes(String(row.status)))return {status:'pending'};
 if(row.status==='cancelled')return {status:'cancelled'};
 if(row.status==='completed'&&!row.approved){
  // 追加输入与根输入共用一次批准。正文归根请求，不能再复制给每个追加输入。
  const root=db.prepare(`SELECT 1 AS ok FROM main_inputs i JOIN main_turns t ON t.id=i.execution_id
   WHERE i.input_id=? AND i.version>1 AND i.status='consumed' AND t.route=? AND t.approved>0
    AND json_extract(t.payload,'$.webSubject')=? AND json_extract(t.payload,'$.publicReplyVersion')=1`).get(id,channel,subject);
  return {status:root?'completed':'failed'};
 }
 if(row.version!==1||Number(row.approved)<=0||!['delivered','completed','suppressed'].includes(String(row.status)))return {status:'failed'};
 if(row.send==='false')return {status:'completed'};
 return row.send==='true'&&typeof row.message==='string'&&row.message.length>0?{status:'completed',text:row.message}:{status:'failed'};
}
