import {installTeamMessaging,transaction} from '../runtime/team-messages.ts';
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, existsSync, realpathSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { shortId } from "./short-id.ts";
import {recordTaskNativeExecutorOptions,bindAdmissionNativeExecutorOptions} from '../runtime/native-execution-options.mjs';
import {bindAdmissionRuntimeSnapshot} from '../runtime/runtime-bindings.ts';
import {recordBranchActivity} from '../runtime/display-events.ts';
import type {RuntimeRequest,RuntimeSnapshot} from '../runtime/runtime-profiles.ts';

export type Status = "queued" | "running" | "paused" | "cancelled" | "completed" | "failed";
export type Action = { op: "start" | "update" | "pause" | "resume" | "cancel"; task_id?: string; title?: string; instruction?: string; cwd?: string; executor?:string;runtime?:RuntimeRequest;native_options?:Record<string,unknown> };
export type Requirement = { revision: number; action: string; text: string };
export type Job = {
  id: string; title: string; cwd: string; status: Status; revision: number; applied_revision: number;
  session_file: string | null; result: string | null; result_path: string | null; error: string | null;
  pause_reason?:string|null; waiting_message_id?:string|null; notified_revision: number; created: number; updated: number;
  /** Injected only at the executor boundary from the immutable task-revision row. */
  runtime_snapshot?:RuntimeSnapshot;
};

export class TaskStore {
  readonly db: DatabaseSync;
  readonly filename: string;
  readonly projectCwd: string;
  readonly workspaceRoot: string;
  constructor(filename: string, projectCwd: string, workspaceRoot: string) {
    this.filename = filename; this.projectCwd = projectCwd; this.workspaceRoot = workspaceRoot;
    mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
    // The existing scheduler lock also protects schema switching. Check it
    // before opening a writable connection, so a second broker cannot migrate
    // the first broker's live database.
    if(existsSync(filename+'.lock')){
      const pid=Number(readFileSync(filename+'.lock','utf8'));
      if(!Number.isSafeInteger(pid)||pid<1)throw Error('team_migration_invalid_broker_lock');
      try{process.kill(pid,0);throw Error('这个主会话已有TADA调度器运行，请先关闭另一实例。');}
      catch(error){if((error as NodeJS.ErrnoException).code!=='ESRCH')throw error;}
    }
    this.db = new DatabaseSync(filename);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, cwd TEXT NOT NULL, status TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1, applied_revision INTEGER NOT NULL DEFAULT 0,
        session_file TEXT, result TEXT, result_path TEXT, error TEXT, pause_reason TEXT, waiting_message_id TEXT,
        notified_revision INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, updated INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS tasks_by_status ON tasks(status,created,id);
      CREATE TABLE IF NOT EXISTS requirements (task_id TEXT, revision INTEGER, action TEXT, text TEXT,
        PRIMARY KEY(task_id, revision));
      CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, response TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS metrics (id INTEGER PRIMARY KEY, task_id TEXT, revision INTEGER, data TEXT NOT NULL);
    `);
    installTeamMessaging(this.db);
    this.db.exec('CREATE TABLE IF NOT EXISTS task_executors(task_id TEXT PRIMARY KEY,executor TEXT NOT NULL)');
  }
  list(): Job[] { return this.db.prepare("SELECT * FROM tasks ORDER BY created,id").all() as unknown as Job[]; }
  queued(): Job[] { return this.db.prepare("SELECT * FROM tasks WHERE status='queued' ORDER BY created,id").all() as unknown as Job[]; }
  occupiedIds(): string[] { return this.db.prepare("SELECT id FROM tasks WHERE status IN ('queued','running')").all().map(row=>String(row.id)); }
  count():number { return Number(this.db.prepare('SELECT count(*) n FROM tasks').get()!.n); }
  get(id: string): Job | undefined { return this.db.prepare("SELECT * FROM tasks WHERE id=?").get(id) as unknown as Job | undefined; }
  requirements(id: string, after = 0): Requirement[] {
    return this.db.prepare("SELECT revision,action,text FROM requirements WHERE task_id=? AND revision>? ORDER BY revision").all(id, after) as unknown as Requirement[];
  }
  resolveId(id: string): string {
    const trimmed = id.trim();
    if(this.db.prepare("SELECT id FROM tasks WHERE id=?").get(trimmed))return trimmed;
    const matches = trimmed.length>=6?this.db.prepare("SELECT id FROM tasks WHERE substr(id,1,length(?))=? LIMIT 2").all(trimmed,trimmed):[];
    if (matches.length !== 1) throw new Error("任务ID不存在或不唯一，请从任务列表选择。");
    return String(matches[0].id);
  }
  dispatch(actions: Action[], receipt?: string): Job[] {
    if (!Array.isArray(actions) || actions.length > 50) throw new Error("每批最多50个操作。");
    return transaction(this.db,()=>{
      if (receipt) {
        const previous = this.db.prepare("SELECT response FROM receipts WHERE id=?").get(receipt) as { response: string } | undefined;
        if (previous) return JSON.parse(previous.response);
      }
      const changed: Job[] = [];
      for (const action of actions) {
        if (!["start", "update", "pause", "resume", "cancel"].includes(action.op)) throw new Error("未知任务操作。");
        if(action.executor!==undefined&&(action.op!=='start'||typeof action.executor!=='string'||!action.executor.trim()))throw new Error('仅新任务可以指定有效执行器。');
        if(action.runtime!==undefined&&!['start','update','resume'].includes(action.op))throw new Error('此操作不能选择运行时。');
        if(action.native_options!==undefined&&!['start','update','resume'].includes(action.op))throw new Error('此操作不能选择原生工作模式。');
        const now = Date.now();
        if (action.op === "start") {
          if (!action.title?.trim() || !action.instruction?.trim()) throw new Error("新任务需要名称和要求。");
          let id = shortId("t");
          while (this.db.prepare("SELECT 1 FROM tasks WHERE id=?").get(id)) id = shortId("t");
          let cwd: string;
          if(action.cwd){
            const target=resolve(this.projectCwd,action.cwd);
            cwd=existsSync(target)?realpathSync(target):target;
          }
          else {
            const date=new Date(now),day=String(date.getFullYear()).padStart(4,'0')+String(date.getMonth()+1).padStart(2,'0')+String(date.getDate()).padStart(2,'0');
            cwd=resolve(this.workspaceRoot,day,id.length<=16?id:id.slice(-12));
          }
          this.db.prepare("INSERT INTO tasks(id,title,cwd,status,created,updated) VALUES(?,?,?,'queued',?,?)").run(id, action.title.slice(0, 120), cwd, now, now);
          this.db.prepare("INSERT INTO requirements VALUES(?,1,'start',?)").run(id, action.instruction);
          if(action.executor!==undefined)this.db.prepare('INSERT INTO task_executors VALUES(?,?)').run(id,action.executor);
          if(action.native_options!==undefined)recordTaskNativeExecutorOptions(this,{id,revision:1},action.native_options);
          bindAdmissionRuntimeSnapshot(this,receipt,{id,revision:1},action.executor,action.runtime);
          bindAdmissionNativeExecutorOptions(this,receipt,{id,revision:1});
          changed.push(this.get(id)!);
        } else {
          if (!action.task_id) throw new Error("修改操作需要任务ID。");
          const id = this.resolveId(action.task_id);
          const old = this.get(id)!;
          if (action.cwd) throw new Error("已有任务的目录固定；换目录请新建任务。");
          if (action.op === "update" && !action.instruction?.trim()) throw new Error("修改要求不能为空。");
          const revision = old.revision + 1;
          const status = action.op === "cancel" ? "cancelled" : action.op === "pause" ? "paused" : "queued";
          if(action.op==='cancel')recordBranchActivity(this.db,{eventId:`branch:lifecycle:${id}:${old.revision}:cancelled`,taskId:id,revision:old.revision,displayText:'Branch 已停止',action:'cancelled',createdAt:new Date(now).toISOString()});
          this.db.prepare("UPDATE tasks SET revision=?,status=?,result=NULL,result_path=NULL,error=NULL,pause_reason=?,waiting_message_id=NULL,updated=? WHERE id=?").run(revision, status, action.op==='pause'?'manual':null, now, id);
          this.db.prepare("INSERT INTO requirements VALUES(?,?,?,?)").run(id, revision, action.op, action.instruction || action.op);
          if(action.native_options!==undefined)recordTaskNativeExecutorOptions(this,{id,revision},action.native_options);
          const executor=this.db.prepare('SELECT executor FROM task_executors WHERE task_id=?').get(id)?.executor;
          bindAdmissionRuntimeSnapshot(this,receipt,{id,revision},executor===undefined?undefined:String(executor),action.runtime);
          bindAdmissionNativeExecutorOptions(this,receipt,{id,revision});
          changed.push(this.get(id)!);
        }
      }
      if (receipt) this.db.prepare("INSERT INTO receipts VALUES(?,?)").run(receipt, JSON.stringify(changed));
      return changed;
    });
  }
  claim(id: string, revision: number): boolean {
    return Number(this.db.prepare("UPDATE tasks SET status='running',updated=? WHERE id=? AND revision=? AND status='queued'").run(Date.now(), id, revision).changes) === 1;
  }
  setSession(id: string, filename: string): void { this.db.prepare("UPDATE tasks SET session_file=? WHERE id=?").run(filename, id); }
  applied(id: string, revision: number): void { this.db.prepare("UPDATE tasks SET applied_revision=? WHERE id=?").run(revision, id); }
  finish(id: string, revision: number, result: string | null, path: string | null, error: string | null = null): boolean {
    return Number(this.db.prepare("UPDATE tasks SET status=?,result=?,result_path=?,error=?,updated=? WHERE id=? AND revision=? AND status='running'")
      .run(error ? "failed" : "completed", result, path, error, Date.now(), id, revision).changes) === 1;
  }
  pending(): Job[] { return this.db.prepare("SELECT * FROM tasks WHERE status IN ('completed','failed') AND notified_revision<revision ORDER BY created,id").all() as unknown as Job[]; }
  notified(id: string, revision: number): void {
    this.db.prepare("UPDATE tasks SET notified_revision=? WHERE id=? AND revision=? AND status IN ('completed','failed')").run(revision, id, revision);
  }
  metric(id: string, revision: number, data: unknown): void {
    this.db.prepare("INSERT INTO metrics(task_id,revision,data) VALUES(?,?,?)").run(id, revision, JSON.stringify(data));
  }
  recover(): void {
    this.db.exec("UPDATE tasks SET status='paused',pause_reason='interrupted',error='上次执行被中断，恢复后继续；已发生的文件写入不会回滚。' WHERE status='running'");
  }
  close(): void { this.db.close(); }
}
