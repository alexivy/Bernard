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

/** Batch form of `reviewAudience` for task evidence only. Same channel semantics: `channel` is compared with both
 * `main_turns.route` and `execution_contexts.origin.channel`. Any unresolved, partial or ambiguous task maps to
 * `undefined` (fail closed). Contexts are read once per call. */
export function reviewAudienceBatch(db:DatabaseSync,project:string,channel:string,tasks:readonly {id:string;revision:number}[]):Map<string,string|undefined>{
 const result=new Map<string,string|undefined>(),key=(id:string,revision:number)=>id+'\0'+revision;
 try{
  // pause/cancel go through `BranchController.control()` -> `store.dispatch`, which bumps the revision without linking a
  // context. Evidence therefore comes from the newest linked revision <= the current one; ambiguity still hides the task.
  const rootsOf=db.prepare('SELECT context_id FROM execution_tasks WHERE task_id=? AND revision=(SELECT max(revision) FROM execution_tasks WHERE task_id=? AND revision<=?) LIMIT 65');
  const read=db.prepare(`SELECT CASE WHEN c.mode='user' THEN json_extract(t.payload,'$.webSubject') ELSE json_extract(t.payload,'$.webActivitySubject') END AS subject
   FROM main_turns t JOIN execution_contexts c ON c.id=t.id WHERE t.id=? AND t.route=? AND json_extract(c.origin,'$.project')=? AND json_extract(c.origin,'$.channel')=? AND json_extract(c.origin,'$.role')='front'`);
  const contexts=new Map<string,string|undefined>();
  const context=(id:string)=>{
   if(!contexts.has(id)){const row=read.get(id,channel,project,channel);contexts.set(id,row&&typeof row.subject==='string'&&/^[0-9a-f]{64}$/.test(row.subject)?row.subject:undefined);}
   return contexts.get(id);
  };
  for(const {id,revision} of tasks){
   const roots=rootsOf.all(id,id,revision).map(row=>String(row.context_id));
   const subjects=new Set<string>();let ok=roots.length>0&&roots.length<=64;
   if(ok)for(const root of roots){const subject=context(root);if(!subject){ok=false;break;}subjects.add(subject);}
   result.set(key(id,revision),ok&&subjects.size===1?[...subjects][0]:undefined);
  }
 }catch{for(const {id,revision} of tasks)result.set(key(id,revision),undefined);}
 return result;
}
export const audienceKey=(id:string,revision:number)=>id+'\0'+revision;
