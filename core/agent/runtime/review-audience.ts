import type {DatabaseSync} from 'node:sqlite';

// 回报可能跨越访问码轮换。当前访问码不是旧任务的来源证明。
export function reviewAudience(db:DatabaseSync,project:string,channel:string,evidence:{task?:unknown;revision?:unknown;context?:unknown;route?:unknown}){
 const roots=new Set<string>();
 if(typeof evidence.context==='string'&&evidence.context)roots.add(evidence.context);
 if(typeof evidence.task==='string'&&Number.isSafeInteger(evidence.revision))for(const row of db.prepare('SELECT context_id FROM execution_tasks WHERE task_id=? AND revision=? LIMIT 65').all(evidence.task,Number(evidence.revision)))roots.add(String(row.context_id));
 if(typeof evidence.route==='string'&&evidence.route)for(const row of db.prepare('SELECT context_id FROM execution_receipts WHERE receipt_id=? LIMIT 65').all(evidence.route))roots.add(String(row.context_id));
 if(!roots.size||roots.size>64)return undefined;
 const read=db.prepare(`SELECT CASE WHEN c.mode='user' THEN json_extract(t.payload,'$.webSubject') ELSE json_extract(t.payload,'$.webActivitySubject') END AS subject
  FROM main_turns t JOIN execution_contexts c ON c.id=t.id WHERE t.id=? AND t.route=? AND json_extract(c.origin,'$.project')=? AND json_extract(c.origin,'$.channel')=? AND json_extract(c.origin,'$.role')='front'`);
 const subjects=new Set<string>();
 for(const id of roots){const row=read.get(id,channel,project,channel);if(!row)return undefined;if(typeof row.subject!=='string'||!/^[0-9a-f]{64}$/.test(row.subject))return undefined;subjects.add(row.subject);}
 return subjects.size===1?[...subjects][0]:undefined;
}
