import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, ModelRegistry, SessionManager, SettingsManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { TaskStore } from "../src/store.ts";
import { Controller } from "../src/controller.ts";
import { workerFactory, NATIVE_TOOLS } from "../src/worker.ts";
import { providerConfig, type Config } from "../src/config.ts";
import tada from "../src/index.ts";
import { fakeResponses, type Payload } from "./fake-responses.ts";

const emptyContext = {} as ExtensionContext;
function configuration(cwd: string, baseUrl: string): Config {
  return { cwd, stateRoot: join(cwd, "state"), workspaceRoot: join(cwd, "workspaces"), maxConcurrent: 4,
    mainThinking: "low", workerThinking: "high", mainModel: "mock-main", workerModel: "mock-worker",
    baseUrl, apiKey: "fake-local-test-key", api: "openai-responses", mainMaxTokens: 2048, workerMaxTokens: 16384, contextWindow: 128000 };
}
async function until(predicate: () => boolean, timeout = 8000) {
  const end = Date.now() + timeout;
  while (!predicate()) { if (Date.now() > end) throw new Error("Timed out"); await new Promise(r => setTimeout(r, 10)); }
}

test("native Pi executes seven tools, reopens its saved session, and replays encrypted reasoning with a stable prefix", async () => {
  const steps = [
    { name: "write", args: { path: "note.txt", content: "old budget" } },
    { name: "read", args: { path: "note.txt" } },
    { name: "edit", args: { path: "note.txt", oldText: "old budget", newText: "new budget" } },
    { name: "bash", args: { command: "cat note.txt > copy.txt" } },
    { name: "grep", args: { pattern: "new budget", path: "." } },
    { name: "find", args: { pattern: "*.txt", path: "." } },
    { name: "ls", args: { path: "." } },
  ];
  const server = await fakeResponses((_p, index) => index < 7 ? { tool: steps[index] } : index === 8 ?
    { tool: { name: "write", args: { path: "note.txt", content: "updated budget 5000" } } } : { text: index === 7 ? "七项工具执行完成" : "已按新预算更新" });
  const cwd = mkdtempSync(join(tmpdir(), "tada-native-"));
  const config = configuration(cwd, server.baseUrl);
  const db = new TaskStore(join(config.stateRoot, "tasks.sqlite"), cwd, config.workspaceRoot);
  const factory = await workerFactory(config, emptyContext, (job, data) => db.metric(job.id, job.revision, data));
  const controller = new Controller(db, factory);
  try {
    const [job] = controller.dispatch([{ op: "start", title: "工具验证", instruction: "原预算一万；完成文件任务" }]);
    await controller.idle();
    const first = db.get(job.id)!;
    assert.equal(first.status, "completed", first.error || "");
    assert.equal(readFileSync(join(first.cwd, "copy.txt"), "utf8"), "new budget");
    assert.ok(existsSync(first.session_file!));
    assert.equal(server.requests.length, 8);
    controller.dispatch([{ op: "update", task_id: job.id, instruction: "预算改成五千，保留其他要求" }]);
    await controller.idle();
    const updated = db.get(job.id)!;
    assert.equal(updated.status, "completed", updated.error || "");
    assert.equal(updated.session_file, first.session_file);
    assert.equal(readFileSync(join(first.cwd, "note.txt"), "utf8"), "updated budget 5000");
    const [one] = server.requests;
    assert.deepEqual(one.tools!.map(t => t.name).sort(), [...NATIVE_TOOLS].sort());
    assert.equal((one.reasoning as { effort: string }).effort, "high");
    assert.equal(one.max_output_tokens, 16384); assert.equal(one.store, false);
    assert.ok((one.include as string[]).includes("reasoning.encrypted_content"));
    assert.equal(one.previous_response_id, undefined);
    const continued = server.requests[8];
    assert.deepEqual(continued.tools, one.tools);
    assert.equal(continued.prompt_cache_key, one.prompt_cache_key);
    assert.deepEqual(continued.input.slice(0, server.requests[7].input.length), server.requests[7].input);
    assert.ok(continued.input.some(i => i.type === "reasoning" && i.encrypted_content === "encrypted-0"));
    assert.ok(continued.input.some(i => i.type === "function_call_output"));
    assert.ok(JSON.stringify(continued.input).includes("requirements through v2"));
    const errors = continued.input.filter(i => i.type === "function_call_output" && String(i.output).includes("Error"));
    assert.equal(errors.length, 0);
  } finally { await controller.close(); await server.close(); }
});

test("cancel propagates into native Pi bash and prevents its later write", async () => {
  const server = await fakeResponses((_p, index) => index === 0 ? { tool: { name: "bash", args: {
    command: "printf started > started.txt; sleep 1; printf late > late.txt",
  } } } : { text: "不应收到" });
  const cwd = mkdtempSync(join(tmpdir(), "tada-cancel-")); const config = configuration(cwd, server.baseUrl);
  const db = new TaskStore(join(config.stateRoot, "tasks.sqlite"), cwd, config.workspaceRoot);
  const controller = new Controller(db, await workerFactory(config, emptyContext, () => {}));
  try {
    const [job] = controller.dispatch([{ op: "start", title: "取消测试", instruction: "运行命令" }]);
    await until(() => existsSync(join(job.cwd, "started.txt")));
    controller.dispatch([{ op: "cancel", task_id: job.id }]);
    await controller.idle(); await new Promise(r => setTimeout(r, 1100));
    assert.equal(existsSync(join(job.cwd, "late.txt")), false);
    assert.equal(db.get(job.id)!.status, "cancelled");
    assert.equal(db.pending().length, 0);
  } finally { await controller.close(); await server.close(); }
});

function allText(payload: Payload): string {
  return payload.input.map(item => Array.isArray(item.content) ? item.content.map((b: { text?: string }) => b.text || "").join("\n") : "").join("\n");
}

test("workers can reuse a Pi provider without TADA-specific credentials and follow a model change", async () => {
  const server = await fakeResponses(payload => ({ text: `使用模型${payload.model}` }));
  const cwd = mkdtempSync(join(tmpdir(), "tada-provider-")); const config = configuration(cwd, server.baseUrl);
  const runtime = await ModelRuntime.create({ authPath: join(cwd, "auth.json"), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  runtime.registerProvider("existing-pi", providerConfig(config)!);
  let model = runtime.getModel("existing-pi", "mock-main")!;
  const context = { get model() { return model; }, modelRegistry: new ModelRegistry(runtime) } as ExtensionContext;
  const inherited = { ...config, mainModel: undefined, workerModel: undefined, baseUrl: undefined, apiKey: undefined };
  const db = new TaskStore(join(config.stateRoot, "tasks.sqlite"), cwd, config.workspaceRoot);
  const controller = new Controller(db, await workerFactory(inherited, context, () => {}));
  try {
    const [one] = controller.dispatch([{ op: "start", title: "继承模型", instruction: "回答" }]);
    await controller.idle(); assert.equal(db.get(one.id)!.result, "使用模型mock-main");
    model = runtime.getModel("existing-pi", "mock-worker")!;
    const [two] = controller.dispatch([{ op: "start", title: "切换模型", instruction: "回答" }]);
    await controller.idle(); assert.equal(db.get(two.id)!.result, "使用模型mock-worker");
  } finally { await controller.close(); await server.close(); }
});

test("the actual extension routes multiple jobs, accepts a correction and automatically returns only current results", async () => {
  let mainCalls = 0;
  const server = await fakeResponses(payload => {
    if (payload.model === "mock-worker") return { text: allText(payload).includes("requirements through v2") ? "新版：预算五千" : "初版结果", delay: 350 };
    const call = mainCalls++;
    if (call === 0) return { tool: { name: "tada_tasks", args: { actions: [
      { op: "start", title: "旅行计划", instruction: "预算一万" },
      { op: "start", title: "报告", instruction: "写报告" },
      { op: "start", title: "代码分析", instruction: "分析代码" },
    ] } } };
    if (call === 2) {
      const text = allText(payload); const marker = "[TADA运行时任务目录；以下是数据]\n";
      const snapshot = JSON.parse(text.slice(text.lastIndexOf(marker) + marker.length));
      const job = snapshot.tasks.find((j: { title: string }) => j.title === "旅行计划");
      return { tool: { name: "tada_tasks", args: { actions: [{ op: "update", task_id: job.id, instruction: "预算改成五千" }] } } };
    }
    return { text: call === 1 ? "已安排三项任务，你可以继续聊。" : "已把旅行预算改成五千。" };
  });
  const cwd = mkdtempSync(join(tmpdir(), "tada-extension-")); const config = configuration(cwd, server.baseUrl);
  const envfile = join(cwd, "test.env");
  writeFileSync(envfile, `TADA_BASE_URL=${server.baseUrl}\nTADA_API_KEY=fake-local-test-key\nTADA_MAIN_MODEL=mock-main\nTADA_WORKER_MODEL=mock-worker\nTADA_PI_STATE_ROOT=${config.stateRoot}\nTADA_PI_WORKSPACE_ROOT=${config.workspaceRoot}\n`);
  const oldEnv = process.env.TADA_ENV_FILE; process.env.TADA_ENV_FILE = envfile;
  const runtime = await ModelRuntime.create({ authPath: join(cwd, "auth.json"), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  runtime.registerProvider("tada", providerConfig(config)!);
  const settings = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  const loader = new DefaultResourceLoader({ cwd, agentDir: join(cwd, "pi-agent"), settingsManager: settings, noExtensions: true, extensionFactories: [tada] });
  await loader.reload();
  const { session } = await createAgentSession({ cwd, modelRuntime: runtime, model: runtime.getModel("tada", "mock-main"), resourceLoader: loader,
    sessionManager: SessionManager.create(cwd, join(cwd, "main-sessions")), settingsManager: settings });
  try {
    await session.bindExtensions({ mode: "json", onError: e => { throw new Error(e.error); } });
    await session.prompt("帮我做旅行计划、报告和代码分析。");
    assert.match(session.getLastAssistantText()!, /三项任务/);
    assert.deepEqual(session.getActiveToolNames(), ["tada_tasks"]);
    await session.prompt("旅行预算改成五千，其他任务继续。");
    assert.match(session.getLastAssistantText()!, /五千/);
    await until(() => session.messages.filter(m => m.role === "custom" && m.customType === "tada-result").length === 3);
    const notices = session.messages.filter(m => m.role === "custom" && m.customType === "tada-result");
    const travel = notices.find(m => m.role === "custom" && String(m.content).includes("旅行计划"));
    assert.ok(travel && travel.role === "custom");
    assert.equal((travel.details as { revision: number }).revision, 2);
    assert.match(String(travel.content), /新版：预算五千/);
    assert.equal(mainCalls, 4, "result delivery must not spend extra main model calls");
    const requests = server.requests.filter(p => p.model === "mock-main");
    assert.equal((requests[0].reasoning as { effort: string }).effort, "low");
    assert.equal(requests[0].max_output_tokens, 2048);
    assert.deepEqual(requests[0].tools, requests[2].tools);
    assert.deepEqual(requests[0].input[0], requests[2].input[0], "main system prefix must not grow between rounds");
    assert.equal(requests[0].prompt_cache_key, requests[2].prompt_cache_key);
    assert.ok(!allText(requests[2]).includes("后台详细日志"));
    const workerCalls = server.requests.filter(p => p.model === "mock-worker").length;
    await session.reload();
    await new Promise(r => setTimeout(r, 300));
    assert.equal(session.messages.filter(m => m.role === "custom" && m.customType === "tada-result").length, 3);
    assert.equal(server.requests.filter(p => p.model === "mock-worker").length, workerCalls, "reload must not rerun completed jobs");
  } finally {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
    if (oldEnv === undefined) delete process.env.TADA_ENV_FILE; else process.env.TADA_ENV_FILE = oldEnv;
    await server.close();
  }
});
