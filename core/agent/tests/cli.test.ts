import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fakeResponses } from "./fake-responses.ts";

test("the shipped launcher loads the extension in the real Pi CLI and delivers a background result over RPC", { timeout: 20000 }, async () => {
  let main = 0; let worker = 0;
  const server = await fakeResponses(p => {
    if (p.model === "mock-main") return main++ === 0 ? { tool: { name: "tada_tasks", args: { actions: [
      { op: "start", title: "CLI验证", instruction: "写一份文件" },
    ] } } } : { text: "已安排，你可以继续聊天。" };
    return worker++ === 0 ? { tool: { name: "write", args: { path: "cli-proof.txt", content: "native CLI success" } } } : { text: "CLI后台任务完成" };
  });
  const cwd = mkdtempSync(join(tmpdir(), "tada-cli-"));
  const envfile = join(cwd, ".env");
  writeFileSync(envfile, `TADA_BASE_URL=${server.baseUrl}\nTADA_API_KEY=fake-local-test-key\nTADA_MAIN_MODEL=mock-main\nTADA_WORKER_MODEL=mock-worker\n`);
  const child = spawn(process.execPath, [fileURLToPath(new URL("../bin/tada.mjs", import.meta.url)), "--mode", "rpc", "--no-extensions", "--no-mcp", "--offline", "--session-dir", join(cwd, "main-sessions")], {
    cwd, env: { ...process.env, INIT_CWD: cwd, TADA_ENV_FILE: envfile, PI_CODING_AGENT_DIR: join(cwd, "pi-agent"), PI_OFFLINE: "1", PI_TELEMETRY: "0" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let output = ""; let stderr = ""; let exited = false;
  child.stdout.on("data", data => { output += data.toString(); });
  child.stderr.on("data", data => { stderr += data.toString(); });
  const exit = new Promise<void>(resolve => child.on("exit", () => { exited = true; resolve(); }));
  try {
    child.stdin.write(JSON.stringify({ id: "prompt-1", type: "prompt", message: "帮我写一份文件。" }) + "\n");
    const end = Date.now() + 15000;
    while (!output.includes('"customType":"tada-result"')) {
      if (exited || Date.now() > end) throw new Error(`CLI did not deliver result. stdout=${output.slice(-5000)} stderr=${stderr.slice(-2000)}`);
      await new Promise(r => setTimeout(r, 20));
    }
    const lines = output.trim().split("\n").map(line => { try { return JSON.parse(line); } catch { return null; } });
    const notice = lines.find(e => e?.type === "message_end" && e.message?.customType === "tada-result");
    assert.ok(notice, output.slice(-2000));
    assert.match(notice.message.content, /CLI后台任务完成/);
    const resultPath = notice.message.details.result_path;
    assert.ok(existsSync(resultPath));
    assert.match(readFileSync(resultPath, "utf8"), /CLI后台任务完成/);
    assert.ok(!stderr.includes("TADA启动失败"), stderr);
    assert.equal(main, 2); assert.equal(worker, 2);
  } finally {
    child.kill("SIGTERM");
    await Promise.race([exit, new Promise<void>(resolve => setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 2000).unref())]);
    await server.close();
  }
});
