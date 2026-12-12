import { mkdirSync, writeFileSync, renameSync, openSync, closeSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { TaskStore, type Action, type Job, type Requirement } from "./store.ts";
import {randomUUID} from 'node:crypto';
import {recordBranchActivity,type BranchActivityAction} from '../runtime/display-events.ts';

export interface Worker {
  /** Opaque persisted native locator; only the executor may interpret it as a path or URI. */
  sessionFile: string;
  appliedRevision: number;
  run(events: Requirement[], revision: number): Promise<string>;
  review?(signal:AbortSignal):Promise<void>;
  abort(): Promise<void>;
  /** Positive, revision-bound evidence that the native worker did not start or has exited. */
  verifyStopped?(): Promise<boolean>;
  dispose(): void | Promise<void>;
}
export type WorkerFactory = (job: Job) => Promise<Worker>;
type Running = { revision: number; cwd: string; runId:string; abort:AbortController; promise?: Promise<void>; worker?: Worker; abortRequested: boolean; executing?: boolean; stopping?:Promise<boolean> };

export class Controller {
  protected active = new Map<string, Running>();
  protected stopping = false;
  private resultHandoff?:(job:Job,runId:string,signal:AbortSignal)=>Promise<boolean>;
  setResultHandoff(handoff:(job:Job,runId:string,signal:AbortSignal)=>Promise<boolean>){this.resultHandoff=handoff;}
  serializeCwd = true;
  protected taskConsumesLocalSlot(_taskId: string): boolean { return true; }
  protected actionConsumesLocalSlot(_action: Action): boolean { return true; }
  get occupiedSlots():number {
    const ids = new Set([...this.active.keys(),...this.store.occupiedIds()]);
    let count = 0;
    for (const id of ids) if (this.taskConsumesLocalSlot(id)) count++;
    return count;
  }
  protected activeLocalSlots(): number {
    let count = 0;
    for (const id of this.active.keys()) if (this.taskConsumesLocalSlot(id)) count++;
    return count;
  }
  specialists(): { id: string; executor_id: string; responsibility: string }[] { return []; }
  /** Business runs only: claimed slots, result handoff and worker disposal are not execution. */
  *executingTasks(): IterableIterator<{id:string;revision:number}> {
    if (this.stopping) return;
    for (const [id, entry] of this.active) {
      if (entry.executing && !entry.abortRequested) yield { id, revision: entry.revision };
    }
  }
  admissionStatus(receipt:string):{pending:number;failed:number;errors:{id:string;error:string}[];tasks:Job[]}{
    const row=this.store.db.prepare('SELECT response FROM receipts WHERE id=?').get(receipt);
    return {pending:0,failed:0,errors:[],tasks:row?JSON.parse(String(row.response)):[]};
  }
  hasAdmission(_receipt:string):boolean{return false;}
  executionPolicy():{default_executor:string;allowed_branch_executors:string[]}|undefined{return undefined;}
  nativeOptionDescriptions():Record<string,string>{return {};}
  selectActions(actions:Action[],_receipt?:string,_preferred?:string):Action[]{
    if(actions.some(action=>action.executor!==undefined))throw new Error('当前控制器不支持选择执行器。');
    if(actions.some(action=>action.runtime!==undefined))throw new Error('当前控制器不支持选择运行时。');
    if(actions.some(action=>action.native_options!==undefined&&Object.keys(action.native_options).length))throw new Error('当前控制器不支持原生工作模式。');
    return actions;
  }
  validateActions(actions:Action[],receipt?:string):void{this.selectActions(actions,receipt);}
  async prepareActions(actions:Action[],receipt?:string){this.validateActions(actions,receipt);}
  freezeActions(_actions:Action[],_operationIds:string[]):void{}
  private lockPath: string;
  readonly store: TaskStore;
  readonly createWorker: WorkerFactory;
  readonly maxConcurrent: number;
  readonly onChange: () => void;
  constructor(store: TaskStore, createWorker: WorkerFactory, maxConcurrent = 4,
    onChange: () => void = () => {}) {
    this.store = store; this.createWorker = createWorker; this.maxConcurrent = maxConcurrent; this.onChange = onChange;
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) throw new Error("后台并发数必须是正整数。");
    this.lockPath = store.filename + ".lock";
    this.acquireLock();
    store.recover();
  }
  private displayActivity(job:Pick<Job,'id'|'revision'>,runId:string,action:BranchActivityAction,text:string){
    try{recordBranchActivity(this.store.db,{eventId:`branch:lifecycle:${job.id}:${job.revision}:${runId}:${action}`,taskId:job.id,revision:job.revision,displayText:text,action});}catch{}
  }
  private acquireLock(): void {
    try {
      const fd = openSync(this.lockPath, "wx", 0o600);
      writeFileSync(fd, String(process.pid)); closeSync(fd);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const pid = Number(readFileSync(this.lockPath, "utf8"));
      try { process.kill(pid, 0); } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ESRCH") { unlinkSync(this.lockPath); this.acquireLock(); return; }
      }
      throw new Error("这个主会话已有TADA调度器运行，请先关闭另一实例。");
    }
  }
  dispatch(actions: Action[], receipt?: string): Job[] {
    if (this.stopping) throw new Error("TADA正在关闭。");
    const replay=receipt&&this.store.db.prepare('SELECT 1 FROM receipts WHERE id=?').get(receipt);
    const changed = this.store.dispatch(replay?actions:this.selectActions(actions,receipt), receipt);
    for (const job of changed) {
      const running = this.active.get(job.id);
      if (running && running.revision !== (replay?this.store.get(job.id)?.revision:job.revision)) {
        void this.stopRun(job.id,running.revision)?.catch(()=>{});
      }
    }
    this.kick(); this.onChange();
    return changed;
  }
  protected activeRevision(id:string):number|undefined { return this.active.get(id)?.revision; }
  protected stopRun(id:string,revision:number):Promise<boolean>|undefined {
    const entry=this.active.get(id);
    if(!entry||entry.revision!==revision)return;
    if(!entry.stopping){
      entry.abortRequested=true;
      entry.abort.abort();
      // Neither a queued stop signal nor the wrapper's completion proves native exit.
      entry.stopping=Promise.all([Promise.resolve().then(()=>entry.worker?.abort()),entry.promise])
        .then(async()=>await entry.worker?.verifyStopped?.()===true);
    }
    return entry.stopping;
  }
  kick(): void {
    if (this.stopping) return;
    for (const job of this.store.queued()) {
      const needsSlot = this.taskConsumesLocalSlot(job.id);
      if (needsSlot && this.activeLocalSlots() >= this.maxConcurrent) continue;
      if (this.serializeCwd && needsSlot && [...this.active.values()].some(entry => entry.cwd === job.cwd)) continue;
      if (job.status !== "queued" || this.active.has(job.id) || !this.store.claim(job.id, job.revision)) continue;
      const entry: Running = { revision: job.revision, cwd: job.cwd, runId:randomUUID(),abort:new AbortController(),abortRequested: false };
      this.active.set(job.id, entry);
      entry.promise = this.run(job, entry);
    }
  }
  private async run(job: Job, entry: Running): Promise<void> {
    let businessCompleted=false;
    try {
      const worker = entry.worker = await this.createWorker(job);
      this.store.setSession(job.id, worker.sessionFile);
      if (entry.abortRequested || this.stopping || this.store.get(job.id)?.revision !== job.revision) return;
      const events = this.store.requirements(job.id, worker.appliedRevision);
      const pending = worker.run(events, job.revision);
      entry.executing = true;this.displayActivity(job,entry.runId,'running','Branch 正在执行任务');
      this.store.applied(job.id, job.revision);
      const result = await pending;
      entry.executing = false;
      const current = this.store.get(job.id);
      if (this.stopping || current?.revision !== job.revision || current.status !== "running") return;
      const directory = join(this.store.filename, "..", "results");
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const filename = join(directory, `${job.id}-v${job.revision}.md`);
      writeFileSync(filename + ".tmp", result, { mode: 0o600 }); renameSync(filename + ".tmp", filename);
      if(!this.store.finish(job.id, job.revision, result, filename))return;
      businessCompleted=true;this.displayActivity(job,entry.runId,'completed','Branch 已完成执行，等待 main 审阅');
      if(worker.review)await this.reviewCompleted(this.store.get(job.id)!,entry);
      else this.onChange();
    } catch (error) {
      if (!businessCompleted && !this.stopping && !entry.abortRequested) {
        if ((error as {code?:string})?.code === 'WAITING_FOR_USER') {
          this.store.db.prepare("UPDATE tasks SET status='paused',pause_reason='waiting_reply',error=?,updated=? WHERE id=? AND revision=? AND status='running'")
            .run(error instanceof Error ? error.message : String(error),Date.now(),job.id,job.revision);
          this.displayActivity(job,entry.runId,'waiting_input','Branch 正在等待输入');
        } else if(this.store.finish(job.id, job.revision, null, null, error instanceof Error ? error.message : String(error)))this.displayActivity(job,entry.runId,'failed','Branch 执行未完成');
      }
    } finally {
      entry.executing = false;
      try { await entry.worker?.dispose(); }
      finally {
        this.active.delete(job.id);
        if (!this.stopping) { this.kick(); this.onChange(); }
      }
    }
  }
  private reviewMetric(job:Job,entry:Running,state:string){
    try{this.store.metric(job.id,job.revision,{kind:'memory_review_lifecycle',run_id:entry.runId,state,at:Date.now()});}catch{}
  }
  private async reviewCompleted(job:Job,entry:Running){
    const signal=entry.abort.signal;
    this.reviewMetric(job,entry,'business_ready');
    try{
      const handoff=this.resultHandoff?.(job,entry.runId,signal);
      this.onChange();
      if(!handoff){this.reviewMetric(job,entry,'skipped');return;}
      this.reviewMetric(job,entry,'awaiting_handoff');
      if(!await handoff){this.reviewMetric(job,entry,signal.aborted?'aborted':'skipped');return;}
      signal.throwIfAborted();
      const current=this.store.get(job.id);
      if(this.stopping||current?.revision!==job.revision||current.status!=='completed'||current.session_file!==job.session_file||current.result_path!==job.result_path){
        this.reviewMetric(job,entry,'superseded');return;
      }
      this.reviewMetric(job,entry,'handoff_accepted');
      this.reviewMetric(job,entry,'running');
      await entry.worker!.review!(signal);
      signal.throwIfAborted();
      this.reviewMetric(job,entry,'completed');
    }catch{this.reviewMetric(job,entry,signal.aborted?'aborted':'failed');}
  }
  deliver(notify: (job: Job) => void, candidates: readonly Job[] = this.store.pending()): void {
    if (this.stopping) return;
    for (const candidate of candidates) {
      // Re-read immediately before delivery; nothing is awaited between check and send.
      const job = this.store.get(candidate.id);
      if (!job || job.revision !== candidate.revision || job.notified_revision >= job.revision || !["completed", "failed"].includes(job.status)) continue;
      notify(job); this.store.notified(job.id, job.revision);
    }
  }
  async idle(): Promise<void> {
    while (this.active.size) await Promise.all([...this.active.values()].map(e => e.promise));
  }
  async close(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    await Promise.allSettled([...this.active.values()].map(e => { e.abortRequested = true;e.abort.abort(); return e.worker?.abort(); }));
    await this.idle();
    this.store.recover();
    unlinkSync(this.lockPath);
    this.store.close();
  }
}
