import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createRemoteRunnerServer } from '../lib/runner-server.mjs';
import { startMcpServer, loadMcpConfig } from '../../remote-branch-mcp/dist/index.js';

function createMcpHarness(config) {
  const input = new PassThrough();
  const output = new PassThrough();
  const pending = new Map();
  let seq = 0;
  let buf = '';

  output.setEncoding('utf8');
  output.on('data', chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const entry = pending.get(msg.id);
      if (entry) {
        pending.delete(msg.id);
        entry.resolve(msg);
      }
    }
  });

  const serverPromise = startMcpServer({ config, input, output });

  const rpc = (method, params) => {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      input.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) }) + '\n');
    });
  };

  const callTool = async (name, args = {}) => {
    const res = await rpc('tools/call', { name, arguments: args });
    assert.equal(res.error, undefined, `unexpected JSON-RPC error for ${name}: ${JSON.stringify(res.error)}`);
    const parsed = JSON.parse(res.result.content[0].text);
    return { isError: Boolean(res.result.isError), value: parsed };
  };

  const close = async () => {
    input.end();
    await serverPromise;
  };

  return { rpc, callTool, close };
}

test('cross-package integration: @bernard/remote-branch-mcp stdio server <-> real Phase 2 runner-server', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bernard-mcp-e2e-'));
  const token = 'test-shared-token-0123456789abcdef';
  const wsRoot = join(root, 'workspaces');
  const repoDir = join(wsRoot, 'win-repo');
  const artifactSaveDir = join(root, 'saved-artifacts');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(artifactSaveDir, { recursive: true });

  const driverEvents = {
    submits: [],
    steers: [],
    resumes: [],
  };

  const fakeAgyDriver = {
    executor: 'antigravity-cli',
    validateSubmit({ native_options = {}, hasSession = false, priorOptionKeys = [] }) {
      if (hasSession && priorOptionKeys.includes('mode') && !Object.hasOwn(native_options, 'mode')) {
        throw Error('agy_task_permission_selection_required');
      }
      const selectedOptionKeys = ['mode', 'sandbox'].filter(k => Object.hasOwn(native_options, k));
      return { resolvedNativeOptions: native_options, selectedOptionKeys };
    },
    async run({
      workId,
      parentRevision,
      instruction,
      workspaceDir,
      outputDir,
      resumeSessionId,
      signal,
      onSessionId,
      onProgress,
      requestInteraction,
      onArtifacts,
      onHandle,
    }) {
      const sessionId = resumeSessionId || `agy-sess-${workId}`;
      onSessionId?.(sessionId);

      if (!resumeSessionId) {
        driverEvents.submits.push({ workId, parentRevision, instruction, workspaceDir, sessionId });
        let steerReceivedResolve;
        const steerReceived = new Promise(resolve => { steerReceivedResolve = resolve; });

        onHandle?.({
          async steer({ deliveryKey, text }) {
            driverEvents.steers.push({ workId, parentRevision, deliveryKey, text });
            steerReceivedResolve(text);
            return { entryId: `entry-${deliveryKey}`, sessionId };
          },
          async inspectDelivery({ deliveryKey }) {
            const hit = driverEvents.steers.find(s => s.deliveryKey === deliveryKey);
            return hit ? { entryId: `entry-${deliveryKey}`, sessionId } : null;
          },
        });

        try {
          onProgress?.('准备执行 Windows 端操作');
          const decision = await requestInteraction({
            kind: 'approval',
            summary: '是否允许写入构建报告？',
            choices: [
              { id: 'allow', label: '批准' },
              { id: 'deny', label: '拒绝' },
            ],
            payload: { tool: 'write_file' },
            signal,
          });
          assert.equal(decision.decision, 'allow');
          onProgress?.('等待补充 steer 指令');
          const steeredText = await steerReceived;

          mkdirSync(outputDir, { recursive: true });
          const reportPath = join(outputDir, 'summary.md');
          const content = `# Report\nInstruction: ${instruction}\nSteer: ${steeredText}\n`;
          writeFileSync(reportPath, content, 'utf8');
          const sha256 = createHash('sha256').update(content).digest('hex');
          onArtifacts?.([{
            name: 'summary.md',
            format: 'markdown',
            path: reportPath,
            size: Buffer.byteLength(content, 'utf8'),
            sha256,
          }]);
          return { text: `v1 完成（steer=${steeredText}）`, sessionId };
        } finally {
          onHandle?.(null);
        }
      }

      // Revision 2+: resumed session on same sessionId & workspaceDir
      driverEvents.resumes.push({ workId, parentRevision, instruction, workspaceDir, resumeSessionId });
      if (instruction.includes('WAIT_FOR_CANCEL')) {
        await new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            const e = Error('cancelled');
            e.code = 'REMOTE_CANCELLED';
            reject(e);
          }, { once: true });
        });
      }
      onProgress?.('续办执行中');
      return { text: `v${parentRevision} 续办完成（session=${resumeSessionId}）`, sessionId };
    },
  };

  const runner = createRemoteRunnerServer({
    config: {
      runner_id: 'win-pc',
      description: 'Real runner-server for MCP integration',
      listen: { host: '127.0.0.1', port: 0 },
      auth_token: token,
      state_dir: join(root, 'runner-state'),
      allowed_executors: ['antigravity-cli'],
      workspace_roots: [wsRoot],
      workspaces: { 'win-repo': repoDir },
      max_concurrent: 2,
    },
    drivers: { 'antigravity-cli': fakeAgyDriver },
  });

  const bound = await runner.listen();
  const mcpConfig = loadMcpConfig({
    env: {
      REMOTE_RUNNER_URL: bound.url,
      REMOTE_RUNNER_TOKEN: token,
      REMOTE_RUNNER_ID: 'win-pc',
      REMOTE_RUNNER_EXECUTORS: 'antigravity-cli',
      REMOTE_RUNNER_WORKSPACES: 'win-repo',
      REMOTE_BRANCH_MCP_CALLER_ID: 'mcp:test-client',
    },
    artifactDir: artifactSaveDir,
  });

  const mcp1 = createMcpHarness(mcpConfig);
  let workId = '';

  try {
    // 1. initialize + tools/list
    const init = await mcp1.rpc('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'integration-test', version: '1.0.0' },
    });
    assert.equal(init.error, undefined);
    const listedTools = await mcp1.rpc('tools/list');
    assert.equal(listedTools.result.tools.length, 8);

    // 2. remote_list_runners -> verifies Phase 2 capabilities
    const runners = await mcp1.callTool('remote_list_runners');
    assert.equal(runners.isError, false);
    assert.equal(runners.value.runners.length, 1);
    assert.equal(runners.value.runners[0].reachable, true);
    assert.equal(runners.value.runners[0].capabilities.steer, true);
    assert.equal(runners.value.runners[0].capabilities.resume, true);
    assert.equal(runners.value.runners[0].capabilities.delivery_ack, true);

    // 3. remote_submit with native_options.mode
    const submitted = await mcp1.callTool('remote_submit', {
      runner_id: 'win-pc',
      executor: 'antigravity-cli',
      title: 'Windows 联调任务',
      instruction: '生成报告',
      workspace: 'win-repo',
      native_options: { mode: 'default' },
      wait_seconds: 5,
    });
    assert.equal(submitted.isError, false);
    workId = submitted.value.work_id;
    assert.match(workId, /^w_[0-9a-hjkmnp-tv-z]{8}$/);

    // 4. Wait until approval interaction appears
    let cursor = submitted.value.latest_seq || 0;
    let pending = submitted.value.pending_interactions || [];
    for (let i = 0; i < 10 && pending.length === 0; i++) {
      const waited = await mcp1.callTool('remote_wait', {
        runner_id: 'win-pc',
        work_id: workId,
        after_seq: cursor,
        wait_seconds: 2,
      });
      assert.equal(waited.isError, false);
      cursor = waited.value.latest_seq;
      pending = waited.value.pending_interactions;
    }
    assert.equal(pending.length, 1);
    assert.equal(pending[0].kind, 'approval');

    // 5. remote_reply_interaction -> approve
    const replied = await mcp1.callTool('remote_reply_interaction', {
      runner_id: 'win-pc',
      work_id: workId,
      interaction_id: pending[0].interaction_id,
      decision: 'allow',
    });
    assert.equal(replied.isError, false);
    assert.equal(replied.value.accepted, true);

    // 6. remote_steer on running work -> receives deterministic delivery receipt
    const steered = await mcp1.callTool('remote_steer', {
      runner_id: 'win-pc',
      work_id: workId,
      text: '补充关注性能指标',
      delivery_key: 'mcp-steer-1',
    });
    assert.equal(steered.isError, false);
    assert.equal(steered.value.status, 'delivered');
    assert.equal(steered.value.receipt.entry_id, 'entry-mcp-steer-1');

    // 7. remote_wait until completed -> gets result + artifact metadata
    let finalWait;
    for (let i = 0; i < 10; i++) {
      finalWait = await mcp1.callTool('remote_wait', {
        runner_id: 'win-pc',
        work_id: workId,
        after_seq: cursor,
        wait_seconds: 2,
      });
      assert.equal(finalWait.isError, false);
      cursor = finalWait.value.latest_seq;
      if (finalWait.value.is_terminal) break;
    }
    assert.equal(finalWait.value.status, 'completed');
    assert.match(finalWait.value.result_text, /补充关注性能指标/);
    assert.equal(finalWait.value.resumable, true);
    assert.equal(finalWait.value.artifacts.length, 1);

    // 8. remote_fetch_artifact -> inline read + verified save_path
    const artId = finalWait.value.artifacts[0].artifact_id;
    const inlineArt = await mcp1.callTool('remote_fetch_artifact', {
      runner_id: 'win-pc',
      work_id: workId,
      artifact_id: artId,
    });
    assert.equal(inlineArt.isError, false);
    assert.equal(inlineArt.value.verified_sha256, true);
    assert.match(inlineArt.value.content, /补充关注性能指标/);

    const savedArt = await mcp1.callTool('remote_fetch_artifact', {
      runner_id: 'win-pc',
      work_id: workId,
      artifact_id: artId,
      save_path: 'summary.md',
    });
    assert.equal(savedArt.isError, false);
    assert.equal(readFileSync(savedArt.value.saved_path, 'utf8'), inlineArt.value.content);
  } finally {
    await mcp1.close();
  }

  // 9. Simulate fresh MCP server restart (empty in-memory knownWorks cache) -> remote_resume
  const mcp2 = createMcpHarness(mcpConfig);
  try {
    await mcp2.rpc('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'integration-test-restarted', version: '1.0.0' },
    });

    // Omitting previously selected native_options.mode must fail permission continuity check
    const missingMode = await mcp2.callTool('remote_resume', {
      runner_id: 'win-pc',
      work_id: workId,
      instruction: '缺少权限维度应被拒绝',
    });
    assert.equal(missingMode.isError, true);
    assert.match(JSON.stringify(missingMode.value), /agy_task_permission_selection_required/);

    // Providing mode resumes cleanly on revision 2 with same session_id and workspaceDir
    const resumed = await mcp2.callTool('remote_resume', {
      runner_id: 'win-pc',
      work_id: workId,
      instruction: '第二轮续办验证',
      native_options: { mode: 'default' },
      wait_seconds: 5,
    });
    assert.equal(resumed.isError, false);
    assert.equal(resumed.value.parent_revision, 2);
    assert.equal(resumed.value.status, 'completed');
    assert.match(resumed.value.result_text, /v2 续办完成/);
    assert.equal(driverEvents.resumes.length, 1);
    assert.equal(driverEvents.resumes[0].resumeSessionId, `agy-sess-${workId}`);
    assert.equal(driverEvents.resumes[0].workspaceDir, driverEvents.submits[0].workspaceDir);

    // 10. Revision 3 + remote_cancel
    const runningV3 = await mcp2.callTool('remote_resume', {
      runner_id: 'win-pc',
      work_id: workId,
      instruction: 'WAIT_FOR_CANCEL',
      native_options: { mode: 'default' },
      wait_seconds: 0,
    });
    assert.equal(runningV3.isError, false);
    assert.equal(runningV3.value.parent_revision, 3);
    assert.equal(runningV3.value.status, 'running');

    const cancelled = await mcp2.callTool('remote_cancel', {
      runner_id: 'win-pc',
      work_id: workId,
      reason: 'MCP 集成测试取消',
    });
    assert.equal(cancelled.isError, false);
    assert.equal(cancelled.value.status, 'cancelled');
  } finally {
    await mcp2.close();
    await runner.close();
    rmSync(root, { recursive: true, force: true });
  }
});
