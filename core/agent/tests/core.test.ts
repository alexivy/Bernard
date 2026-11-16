import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskStore, type Requirement } from "../src/store.ts";
import { Controller, type Worker } from "../src/controller.ts";
import { taskSnapshot, taskResultPage, resultNotice } from "../src/prompts.ts";

function store() {
  const cwd = mkdtempSync(join(tmpdir(), "tada-core-"));
  return new TaskStore(join(cwd, "state", "tasks.sqlite"), cwd, join(cwd, "workspaces"));
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

test('task readers preserve null output and separate errors from display summaries',()=>{
  const db=store();
  try{
    const [job]=db.dispatch([{op:'start',title:'Synthetic failure',instruction:'Synthetic only'}]);db.claim(job.id,job.revision);
    db.finish(job.id,job.revision,null,null,'success');const failed=db.get(job.id)!;
    assert.deepEqual(taskResultPage(failed),{result:null,error:'success',next_offset:null});
    assert.deepEqual(taskResultPage(failed,8000),{result:null,error:'success',next_offset:null});
    const view=taskSnapshot([failed]).tasks[0];assert.equal(view.result,null);assert.equal(view.error,'success');assert.equal(view.summary,'success');
    assert.match(resultNotice(failed),/失败/);assert.match(resultNotice(failed),/success/);
    const completed={...failed,status:'completed' as const,result:'a'.repeat(8000)+'tail',error:null};
    assert.deepEqual(taskResultPage(completed),{result:'a'.repeat(8000),error:null,next_offset:8000});
    assert.deepEqual(taskResultPage(completed,8000),{result:'tail',error:null,next_offset:null});
    assert.equal(db.get(job.id)!.result,null,'reading does not rewrite historical failure');
  }finally{db.close();}
});

test('controller preserves native and output persistence errors without creating successful results',async()=>{
  for(const persistenceFailure of [false,true]){
    const db=store();
    if(persistenceFailure)writeFileSync(join(db.filename,'..','results'),'Synthetic blocking file');
    const controller=new Controller(db,async()=>({sessionFile:'synthetic-session',appliedRevision:0,
      async run(){if(!persistenceFailure)throw Error('Claude Code API failure HTTP 502');return 'Synthetic valid output';},async abort(){},dispose(){}}));
    try{
      const [job]=controller.dispatch([{op:'start',title:'Synthetic terminal failure',instruction:'Synthetic only'}]);await controller.idle();
      const failed=db.get(job.id)!;assert.equal(failed.status,'failed');assert.equal(failed.result,null);assert.equal(failed.result_path,null);
      assert.match(failed.error!,persistenceFailure?/EEXIST/:/HTTP 502/);
    }finally{await controller.close();}
  }
});
async function until(predicate: () => boolean) {
  const end = Date.now() + 3000;
  while (!predicate()) { if (Date.now() > end) throw new Error("Timed out"); await new Promise(r => setTimeout(r, 5)); }
}

test("batch changes are atomic, revision numbers deterministic, and tool retries idempotent", () => {
  const db = store();
  try {
    const [job] = db.dispatch([{ op: "start", title: "预算", instruction: "预算一万" }], "call-1");
    assert.equal(job.revision, 1);
    assert.equal(db.dispatch([{ op: "start", title: "重复", instruction: "不应创建" }], "call-1")[0].id, job.id);
    assert.equal(db.list().length, 1);
    assert.throws(() => db.dispatch([{ op: "update", task_id: job.id, instruction: "五千" }, { op: "cancel", task_id: "missing" }]));
    assert.equal(db.get(job.id)!.revision, 1);
    db.dispatch([{ op: "update", task_id: job.id, instruction: "五千" }]);
    assert.equal(db.get(job.id)!.revision, 2);
    assert.equal(db.requirements(job.id)[1].text, "五千");
    assert.equal(db.claim(job.id, 1), false);
    assert.equal(db.claim(job.id, 2), true);
    assert.equal(db.finish(job.id, 1, "旧结果", null), false);
    assert.equal(db.finish(job.id, 2, "新结果", null), true);
  } finally { db.close(); }
});

test("seven jobs execute with bounded concurrency and separate default working directories", async () => {
  const db = store(); let peak = 0; let count = 0;
  const controller = new Controller(db, async job => ({
    sessionFile: join(job.cwd, "session.jsonl"), appliedRevision: 0,
    async run() { count++; peak = Math.max(peak, count); await new Promise(r => setTimeout(r, 15)); count--; return job.title; },
    async abort() {}, dispose() {},
  }), 3);
  try {
    controller.dispatch(Array.from({ length: 7 }, (_, n) => ({ op: "start", title: `任务${n}`, instruction: `要求${n}` })));
    await controller.idle();
    assert.equal(db.list().filter(j => j.status === "completed").length, 7);
    assert.equal(peak, 3);
    assert.equal(new Set(db.list().map(j => j.cwd)).size, 7);
  } finally { await controller.close(); }
});

test("update suppresses a late uncooperative old result and reuses the task session", async () => {
  const db = store(); const old = deferred<string>(); const runs: { revision: number; events: Requirement[]; session: string | null }[] = [];
  let aborts = 0;
  const controller = new Controller(db, async job => ({
    sessionFile: job.session_file || join(job.cwd, "saved.jsonl"), appliedRevision: job.revision === 1 ? 0 : 1,
    async run(events, revision) { runs.push({ revision, events, session: job.session_file }); return revision === 1 ? old.promise : "按五千预算完成"; },
    async abort() { aborts++; }, dispose() {},
  }));
  try {
    const [job] = controller.dispatch([{ op: "start", title: "旅行", instruction: "预算一万" }]);
    await until(() => runs.length === 1);
    controller.dispatch([{ op: "update", task_id: job.id, instruction: "预算五千" }]);
    assert.equal(db.get(job.id)!.revision, 2);
    old.resolve("预算一万的旧结果");
    await controller.idle();
    const current = db.get(job.id)!;
    assert.equal(aborts, 1);
    assert.equal(current.result, "按五千预算完成");
    assert.equal(current.status, "completed");
    assert.deepEqual(runs.map(r => r.revision), [1, 2]);
    assert.equal(runs[1].session, current.session_file);
    assert.deepEqual(runs[1].events.map(e => e.revision), [2]);
    assert.equal(readFileSync(current.result_path!, "utf8"), "按五千预算完成");
    const notices: number[] = [];
    controller.deliver(j => notices.push(j.revision)); controller.deliver(j => notices.push(j.revision));
    assert.deepEqual(notices, [2]);
  } finally { old.resolve("done"); await controller.close(); }
});

test("a completed result waiting for main becomes invalid after an update", async () => {
  const db = store(); const controller = new Controller(db, async job => ({ sessionFile: join(job.cwd, "s.jsonl"), appliedRevision: 0,
    async run(_events, revision) { return `v${revision}`; }, async abort() {}, dispose() {} }));
  try {
    const [job] = controller.dispatch([{ op: "start", title: "报告", instruction: "初稿" }]);
    await controller.idle(); assert.equal(db.pending().length, 1);
    controller.dispatch([{ op: "update", task_id: job.id, instruction: "换格式" }]);
    const notices: number[] = []; controller.deliver(j => notices.push(j.revision));
    assert.equal(notices.length, 0);
    await controller.idle(); controller.deliver(j => notices.push(j.revision));
    assert.deepEqual(notices, [2]);
  } finally { await controller.close(); }
});

test("a prepared notification snapshot defers new outcomes and rechecks revisions and prior notification", async () => {
  const db = store(); const controller = new Controller(db, async job => ({ sessionFile: join(job.cwd, "s.jsonl"), appliedRevision: 0,
    async run(_events, revision) { return `v${revision}`; }, async abort() {}, dispose() {} }));
  try {
    const [first] = controller.dispatch([{ op: "start", title: "Synthetic prepared", instruction: "Synthetic first outcome" }]);
    await controller.idle(); const prepared = db.pending();
    const [later] = controller.dispatch([{ op: "start", title: "Synthetic later", instruction: "Synthetic later outcome" }]);
    await controller.idle();
    const notices: string[] = [];
    controller.deliver(j => notices.push(`${j.id}:${j.revision}`), prepared);
    controller.deliver(j => notices.push(`${j.id}:${j.revision}`), prepared);
    assert.deepEqual(notices, [`${first.id}:1`]); assert.deepEqual(db.pending().map(j => j.id), [later.id]);
    const outdated = db.pending();
    controller.dispatch([{ op: "update", task_id: later.id, instruction: "Synthetic revised requirement" }]);
    await controller.idle(); controller.deliver(j => notices.push(`${j.id}:${j.revision}`), outdated);
    assert.equal(notices.length, 1); assert.equal(db.pending()[0].revision, 2);
    controller.deliver(j => notices.push(`${j.id}:${j.revision}`));
    assert.deepEqual(notices, [`${first.id}:1`, `${later.id}:2`]); assert.equal(db.pending().length, 0);
  } finally { await controller.close(); }
});

test("cancel before worker creation returns does not start its tools", async () => {
  const db = store(); const pending = deferred<Worker>(); let ran = false;
  const controller = new Controller(db, () => pending.promise);
  const [job] = controller.dispatch([{ op: "start", title: "取消", instruction: "不应执行" }]);
  controller.dispatch([{ op: "cancel", task_id: job.id }]);
  pending.resolve({ sessionFile: join(job.cwd, "s.jsonl"), appliedRevision: 0, async run() { ran = true; return "bad"; }, async abort() {}, dispose() {} });
  try { await controller.idle(); assert.equal(ran, false); assert.equal(db.get(job.id)!.status, "cancelled"); }
  finally { await controller.close(); }
});

test("pause and resume retain the task and requirements", async () => {
  const db = store(); const pending = deferred<string>(); let runs = 0;
  const controller = new Controller(db, async job => ({ sessionFile: join(job.cwd, "s.jsonl"), appliedRevision: 0,
    async run() { runs++; return runs === 1 ? pending.promise : "恢复完成"; }, async abort() { pending.resolve("interrupted"); }, dispose() {} }));
  try {
    const [job] = controller.dispatch([{ op: "start", title: "暂停", instruction: "约束A" }]);
    await until(() => runs === 1);
    controller.dispatch([{ op: "pause", task_id: job.id }]); await controller.idle();
    assert.equal(db.get(job.id)!.status, "paused");
    controller.dispatch([{ op: "resume", task_id: job.id }]); await controller.idle();
    assert.equal(db.get(job.id)!.result, "恢复完成"); assert.equal(db.requirements(job.id).length, 3);
  } finally { await controller.close(); }
});

test("restart pauses interrupted execution and preserves history; a second owner is refused", async () => {
  const db = store(); const [job] = db.dispatch([{ op: "start", title: "恢复", instruction: "要求" }]); db.claim(job.id, 1);
  const factory = async (): Promise<Worker> => { throw new Error("not called"); };
  const controller = new Controller(db, factory);
  try {
    assert.equal(db.get(job.id)!.status, "paused");
    assert.throws(() => new TaskStore(db.filename, db.projectCwd, db.workspaceRoot), /已有TADA调度器/);
    assert.equal(db.requirements(job.id)[0].text, "要求");
  } finally { await controller.close(); }
});

test("jobs sharing a working directory execute serially", async () => {
  const db = store(); let running = 0; let peak = 0;
  const controller = new Controller(db, async job => ({ sessionFile: join(job.cwd, `${job.id}.jsonl`), appliedRevision: 0,
    async run() { running++; peak = Math.max(peak, running); await new Promise(r => setTimeout(r, 15)); running--; return "done"; },
    async abort() {}, dispose() {} }), 4);
  try {
    controller.dispatch(Array.from({ length: 3 }, (_, i) => ({ op: "start", title: `共享${i}`, instruction: "改代码", cwd: db.projectCwd })));
    await controller.idle(); assert.equal(peak, 1); assert.equal(db.list().filter(j => j.status === "completed").length, 3);
  } finally { await controller.close(); }
});

test("main gets a bounded task directory while older jobs remain searchable", () => {
  const db = store();
  try {
    db.dispatch(Array.from({ length: 45 }, (_, i) => ({ op: "start", title: `主题-${i}`, instruction: `要求-${i}` })));
    const page = taskSnapshot(db.list());
    assert.equal(page.total, 45); assert.equal(page.tasks.length, 24); assert.equal(page.next_offset, 24);
    assert.equal(taskSnapshot(db.list(), "主题-44").tasks[0].title, "主题-44");
    assert.equal(taskSnapshot(db.list(), "", 24).tasks.length, 21);
  } finally { db.close(); }
});
