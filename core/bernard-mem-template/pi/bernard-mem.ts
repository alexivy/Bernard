import { readFileSync, appendFileSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// The environment override is for isolated acceptance tests, never prompt input.
const root = resolve(process.env.BERNARD_RULES_ROOT || join(homedir(), "Bernard-mem"));
const marker = "\n<!-- pi-bernard-mem-runtime -->";

function load() {
  return ['pi/BERNARD_ENTRY.md'].map((name) => {
    const path = join(root, name);
    if (!statSync(path).isFile()) throw new Error(`规则不是普通文件：${name}`);
    const text = readFileSync(path, "utf8");
    if (!text.trim()) throw new Error(`规则为空：${name}`);
    return { path, text, sha256: createHash("sha256").update(text).digest("hex") };
  });
}

function audit(event: string, ctx: any, files: ReturnType<typeof load> = []) {
  // No prompt text, model credentials, or conversation contents are recorded.
  mkdirSync(join(root, ".local"), { recursive: true, mode: 0o700 });
  appendFileSync(join(root, ".local/pi-loader.jsonl"), JSON.stringify({
    at: new Date().toISOString(), event, pid: process.pid, cwd: ctx.cwd,
    profile: process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent"),
    sessionId: ctx.sessionManager.getSessionId(), root,
    files: files.map(({ path, sha256 }) => ({ path, sha256 })),
  }) + "\n", { mode: 0o600 });
}

function failure(error: unknown) {
  const code = (error as any)?.code;
  return `Bernard-mem 规则加载失败（${code || "invalid_rule"}），本次任务已停止。根目录：${root}。请恢复当前加载的规则入口后重试。`;
}

export default function bernardMemRules(pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx) => {
    try { audit("session_start", ctx, load()); }
    catch (error) { ctx.ui.notify(failure(error), "error"); }
  });

  pi.on("input", async (_event, ctx) => {
    try { load(); return { action: "continue" as const }; }
    catch (error) {
      audit("input_blocked", ctx);
      pi.sendMessage({ customType: "bernard-mem-error", content: failure(error), display: true });
      return { action: "handled" as const };
    }
  });

  pi.on("before_agent_start", async (event, ctx) => {
    try {
      const files = load();
      audit("rules_injected", ctx, files);
      const base = event.systemPrompt.split(marker)[0];
      return {systemPrompt:base+marker+'\n'+files[0].text};
    } catch (error) {
      audit("rules_blocked", ctx);
      return { systemPrompt: event.systemPrompt.split(marker)[0] + marker + "\n" + failure(error) + "\n仅报告此加载错误，禁止执行任何实质任务或工具。" };
    }
  });

  pi.on("tool_call", async () => {
    try { load(); }
    catch (error) { return { block: true, reason: failure(error) }; }
  });

  pi.on("session_compact", async (_event, ctx) => {
    try { audit("session_compact", ctx, load()); }
    catch { audit("compact_rules_missing", ctx); }
  });
}
