import {mkdirSync,writeFileSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import type {TaskStore,Job} from '../src/store.ts';
import type {Config} from '../src/config.ts';
import {eventKey,digest,transaction} from './team-messages.ts';
import {ExecutionContexts} from './execution-context.ts';
import {Artifacts,resolveArtifactCandidateSources,type ArtifactCandidate} from './artifacts.ts';
import {enqueueBranchNotice} from './branch-notices.ts';
import {NOTICE_TEXT_LIMIT,validateNoticeText,snapshotAttachments} from './notice-contract.ts';
import {recordBranchActivity} from './display-events.ts';

export type BranchReport={kind:'progress'|'question'|'complete'|'failed'|'artifact'|'review';message:string;background?:string;phase?:string;candidate?:ArtifactCandidate;attachments?:{kind:'image'|'file';path:string;name?:string}[]};
export type MessageContext={related?:string[];origin?:any};

/** The broker owns report policy; native tools supply only business fields. */
export class BranchReportHost {
  readonly store:TaskStore;
  readonly config:Config;
  readonly artifacts:Artifacts;
  private contextForJob?:(job:Job)=>MessageContext|undefined;
  constructor(store:TaskStore,config:Config){
    this.store=store;this.config=config;this.artifacts=new Artifacts(store.db);
    store.db.exec(`CREATE TABLE IF NOT EXISTS branch_report_calls(producer_key TEXT PRIMARY KEY,payload_digest TEXT NOT NULL,report_id INTEGER NOT NULL,message_id TEXT);
      CREATE TABLE IF NOT EXISTS branch_reports(task_id TEXT,revision INTEGER,kind TEXT,message TEXT,phase TEXT,created INTEGER);`);
  }
  setContextResolver(resolve:(job:Job)=>MessageContext|undefined){this.contextForJob=resolve;}
  report(job:Job,sessionRef:string,callId:string,report:BranchReport,onQuestion?:(message:string)=>void,context?:MessageContext,producerScope=sessionRef){
    if(!report||typeof report!=='object'||Array.isArray(report)||Object.keys(report).some(key=>!['kind','message','background','phase','attachments','candidate'].includes(key)))throw Error('branch_report_invalid_fields');
    if(report.candidate!==undefined&&report.kind!=='artifact')throw Error('branch_candidate_requires_artifact');
    if(!['progress','question','artifact'].includes(report.kind))throw Error('阶段状态格式无效。');
    validateNoticeText(report.message);
    if(!report.background?.trim())throw Error('team_background_required');
    const key=eventKey('branch-tool',job.id,job.revision,sessionRef,producerScope,callId),fingerprint=digest(report);
    const saved=transaction(this.store.db,()=>{
      const previous=this.store.db.prepare('SELECT c.*,r.task_id,r.revision FROM branch_report_calls c LEFT JOIN branch_reports r ON r.rowid=c.report_id WHERE c.producer_key=?').get(key);
      if(previous){
        if(previous.task_id!==job.id||previous.revision!==job.revision)throw Error('branch_report_binding_mismatch');
        if(previous.payload_digest!==fingerprint)throw Error('team_producer_payload_conflict');
        const artifact=this.store.db.prepare('SELECT artifact_id,revision FROM artifact_calls WHERE producer_key=?').get('branch:'+key);
        return {created:false,result:{accepted:true,message_id:previous.message_id,...(artifact?{artifact:this.artifacts.receipt(String(artifact.artifact_id),Number(artifact.revision))}:{})}};
      }
      const current=this.store.get(job.id);
      if(current?.status!=='running'||current.revision!==job.revision)throw Error('分支要求已变化，请停止旧执行。');
      if(!sessionRef||current.session_file!==sessionRef)throw Error('branch_report_session_mismatch');
      const created=Date.now(),saved=this.store.db.prepare('INSERT INTO branch_reports VALUES(?,?,?,?,?,?)').run(job.id,job.revision,report.kind,report.message,report.phase||'',created);
      new ExecutionContexts(this.store.db).recordReport(job.id,job.revision,Number(saved.lastInsertRowid));
      const display=report.kind==='question'?{action:'waiting_input' as const,text:'Branch 正在等待输入'}:report.kind==='artifact'?{action:'artifact' as const,text:'Branch 提交了候选产物，等待 main 审阅'}:report.attachments?.length?{action:'progress' as const,text:'Branch 提交了新的进展与附件，等待 main 审阅'}:{action:'progress' as const,text:'Branch 更新了阶段进展'};
      recordBranchActivity(this.store.db,{eventId:'branch:report:'+key,taskId:job.id,revision:job.revision,displayText:display.text,action:display.action,createdAt:new Date(created).toISOString()});
      const resolvedCandidate=report.candidate?resolveArtifactCandidateSources(report.candidate,{instanceRoot:this.config.cwd,extraRoots:[current.cwd],allowAttachments:false}) as ArtifactCandidate:undefined;
      const artifact=resolvedCandidate?this.artifacts.saveBranch(current,resolvedCandidate,key):undefined;
      let notice=report;
      if(artifact){
        const reference='\n\n待main审阅的候选产物（尚未公开）：'+JSON.stringify(artifact);
        const marker='\n[阶段说明已截短，完整说明保留在分支报告账本。]';
        let message=report.message;
        if(message.length+reference.length>NOTICE_TEXT_LIMIT){
          message=message.slice(0,NOTICE_TEXT_LIMIT-reference.length-marker.length).replace(/[\uD800-\uDBFF]$/,'')+marker;
        }
        // The original report is already durable; reserve space for the exact
        // candidate reference rather than losing it or rolling back a valid save.
        notice={...report,message:message+reference};
      }
      const messageId=this.notice(job,notice,Number(saved.lastInsertRowid),key,context);
      this.store.db.prepare('INSERT INTO branch_report_calls VALUES(?,?,?,?)').run(key,fingerprint,Number(saved.lastInsertRowid),messageId||null);
      if(report.kind==='question'){
        this.store.db.prepare("UPDATE tasks SET pause_reason='waiting_reply',waiting_message_id=? WHERE id=? AND revision=?").run(messageId||null,job.id,job.revision);
      }
      return {created:true,result:{accepted:true,message_id:messageId,...(artifact?{artifact}:{})}};
    });
    // Native interruption is irreversible; run it only after the report and its
    // reply correlation are durable, and never repeat it for a replayed tool call.
    if(saved.created&&report.kind==='question')onQuestion?.(report.message);
    return saved.result;
  }
  notice(job:Job,report:BranchReport,reportId=0,producerKey?:string,context?:MessageContext){
    const source=this.store.db.prepare('SELECT origin FROM task_origins WHERE task_id=?').get(job.id);
    if(!source)return;
    if(report.kind==='question'&&!reportId)reportId=Number(this.store.db.prepare("SELECT rowid FROM branch_reports WHERE task_id=? AND revision=? AND kind='question' AND message=? ORDER BY rowid DESC LIMIT 1").get(job.id,job.revision,report.message)?.rowid||0);
    const existing=this.store.db.prepare('SELECT message_id,message FROM team_messages WHERE source_event_key=?').get(eventKey('branch-event',job.id,job.revision,report.kind,reportId));
    if(existing&&report.message.length<=NOTICE_TEXT_LIMIT){if(existing.message!==report.message)throw Error('team_source_event_payload_conflict');return String(existing.message_id);}
    const live=context||this.contextForJob?.(job),origin=live?.origin||JSON.parse(String(source.origin));
    if(origin.channel?.startsWith('a2a:')||origin.role==='a2a')return;
    if(report.kind==='progress'&&origin.notification_policy==='final_only')return;
    let message=report.message;
    if(message.length>NOTICE_TEXT_LIMIT&&['complete','failed','review'].includes(report.kind)){
      const directory=join(this.config.stateRoot,'results');mkdirSync(directory,{recursive:true,mode:0o700});
      const filename=report.kind==='review'?join(directory,`${job.id}-v${job.revision}-review.md`):job.result_path||join(directory,`${job.id}-v${job.revision}.md`);
      if(report.kind==='review'||!job.result_path){const temp=filename+'.'+randomUUID();writeFileSync(temp,message,{mode:0o600});renameSync(temp,filename);}
      const reference=`\n\n完整${report.kind==='review'?'复盘报告':'成果'}保留在：${filename}（事项 ${job.id}，版本 ${job.revision}）；按需读取全文。`;
      message=message.slice(0,NOTICE_TEXT_LIMIT-reference.length)+reference;
    }
    if(existing){if(existing.message!==message)throw Error('team_source_event_payload_conflict');return String(existing.message_id);}
    const metadata={...origin,attachments:snapshotAttachments(report.attachments||[],this.config.cwd,join(this.config.stateRoot,'team-attachments')),notice_kind:report.kind==='complete'?'completed':report.kind==='artifact'||report.kind==='review'?'notice':report.kind,task_id:job.id,task_revision:job.revision};
    const background=report.background||this.store.requirements(job.id).map(r=>r.text).join('\n').slice(-8000)||'任务详情：'+job.id;
    const execution=new ExecutionContexts(this.store.db).forTask(job.id,job.revision).at(-1)?.id;
    return enqueueBranchNotice(this.store.db,{task_id:job.id,revision:job.revision,kind:report.kind,report_id:reportId,origin:JSON.stringify(metadata),text:message,background,execution_context_id:execution,producer_key:producerKey,related_message_ids:live?.related});
  }
}
