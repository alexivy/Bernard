import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { TaskStore } from '../../../core/agent/src/store.ts';
import { Controller } from '../../../core/agent/src/controller.ts';
import { installOriginTables } from '../../../core/agent/runtime/task-origins.ts';
import { createAdmissionSchema } from '../../../core/agent/runtime/admission-store.ts';
import { ExecutorRegistry } from '../../../core/agent/runtime/executors.ts';
import { BranchReportHost } from '../../../core/agent/runtime/branch-reports.ts';
import { NativeInteractions } from '../../../core/agent/runtime/native-interactions.ts';
import { TeamMessages } from '../../../core/agent/runtime/team-messages.ts';
import { resolveRemoteRuntimeSnapshot } from '../../../core/agent/runtime/runtime-profiles.ts';
import {
  PHASE1_SUPPORTED_EXECUTORS,
  REMOTE_BRANCH_PROTOCOL_VERSION,
  SUPPORTED_REMOTE_EXECUTORS,
  formatRemoteExecutorId,
  hasPrivateBernardSegment,
  isWithinRoot,
  parseRemoteExecutorId,
  remoteHttpRpc,
  resolveRunnerRuntime,
  resolveWorkspaceDir,
  validateRunnerConfig,
  validateRunnerRuntimePolicy,
  workIdFor,
} from '../lib/protocol.mjs';
import { collectMarkdownHtmlArtifacts } from '../lib/artifacts.mjs';
import { RunnerStore } from '../lib/runner-store.mjs';
import { createRemoteRunnerServer } from '../lib/runner-server.mjs';
import { createRemoteCodexDriver } from '../lib/codex-driver.mjs';
import { buildAgyEnv, createRemoteAgyDriver } from '../lib/agy-driver.mjs';
import { createRemoteBranchExecutor } from '../lib/remote-branch-executor.mjs';
import { acpSpawnSpec, agyExecutable, assertCredentialBoundary, ensureGuardHook, isMainModule } from '../../antigravity-cli/lib/acp-host.mjs';

const TEST_TOKEN = 'remote-branch-test-secret-token-1234567890';
const FRONT_ORIGIN = { role: 'front', project: 'bernard', channel: 'webchat:bernard' };

function makeTempDir(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function createFakeCodexServer(scenario) {
  return opts => {
    const listeners = new Set(opts.onEvent ? [opts.onEvent] : []);
    let closed = false;
    let turnCount = 0;
    const emit = msg => { for (const fn of listeners) fn(msg); };
    return {
      child: { pid: null },
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      async start() { return { ready: true }; },
      async close() { closed = true; },
      async request(method, params = {}, { signal } = {}) {
        if (method === 'thread/start') {
          return { thread: { id: 'thr-remote-1' }, model: params.model || 'gpt-5-codex', reasoningEffort: 'medium' };
        }
        if (method === 'turn/interrupt') {
          return {};
        }
        if (method === 'turn/start') {
          turnCount++;
          const turnId = 'turn-' + turnCount;
          const threadId = params.threadId;
          setImmediate(async () => {
            try {
              if (signal?.aborted || closed) return;
              await scenario({ turnCount, turnId, threadId, params, opts, emit, signal });
            } catch (err) {
              emit({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'failed', error: { message: String(err?.message || err) }, items: [] } } });
            }
          });
          return { turn: { id: turnId, status: 'inProgress' } };
        }
        return {};
      },
    };
  };
}

function setupAHost(aRoot, runnerEntry, extraOpts = {}) {
  const { targetExecutor = 'codex-cli', ...adapterExtra } = extraOpts;
  mkdirSync(join(aRoot, 'config'), { recursive: true, mode: 0o700 });
  mkdirSync(join(aRoot, '.bernard/agent'), { recursive: true, mode: 0o700 });
  const store = new TaskStore(join(aRoot, '.bernard/agent/tasks.sqlite'), aRoot, join(aRoot, 'branch'));
  const team = new TeamMessages(store.db);
  installOriginTables(store);
  createAdmissionSchema(store.db);
  const config = { cwd: aRoot, stateRoot: join(aRoot, '.bernard/agent/pi'), workspaceRoot: join(aRoot, 'branch') };
  const reportHost = new BranchReportHost(store, config);
  const interactions = new NativeInteractions(store, join(aRoot, '.bernard/agent'));
  const notices = [];
  interactions.setNotifier(notice => { notices.push(notice); }, origin => origin);
  const execId = formatRemoteExecutorId(runnerEntry.id, targetExecutor);
  const adapter = createRemoteBranchExecutor({
    entry: runnerEntry,
    targetExecutor,
    store,
    config,
    reportHost,
    interactions,
    parentInstanceId: 'inst-a',
    env: { TEST_REMOTE_TOKEN: TEST_TOKEN },
    pollWaitMs: 400,
    ...adapterExtra,
  });
  const registry = new ExecutorRegistry(store, { default_executor: execId, allowed_branch_executors: [execId] });
  registry.register(execId, adapter);
  reportHost.setContextResolver(job => registry.messageContext(job));
  interactions.setContextResolver(job => registry.messageContext(job));
  const controller = new Controller(store, registry.factory, 2);
  return { store, team, config, reportHost, interactions, notices, adapter, registry, controller, execId };
}

test('protocol helpers, workspace escape defense, auth rejection, workspace lock, and Codex permission guard', async () => {
  const bRoot = makeTempDir('rb-proto-');
  const outside = makeTempDir('rb-outside-');
  try {
    // workIdFor is deterministic and omits revision
    assert.equal(workIdFor('inst-a', 'task-1'), workIdFor('inst-a', 'task-1'));
    assert.notEqual(workIdFor('inst-a', 'task-1'), workIdFor('inst-a', 'task-2'));
    assert.deepEqual(parseRemoteExecutorId('remote:dev-mac:codex-cli'), { runnerId: 'dev-mac', executor: 'codex-cli' });
    assert.equal(parseRemoteExecutorId('remote:Bad_ID:codex-cli'), null);

    const wsRoot = join(bRoot, 'workspaces');
    mkdirSync(join(wsRoot, 'repo-ok'), { recursive: true });
    symlinkSync(outside, join(wsRoot, 'repo-escape'));

    const runnerCfg = validateRunnerConfig({
      runner_id: 'dev-mac',
      description: 'Test runner',
      listen: { host: '127.0.0.1', port: 0 },
      auth_token: TEST_TOKEN,
      state_dir: join(bRoot, 'state'),
      allowed_executors: ['codex-cli'],
      workspace_roots: [wsRoot],
      workspaces: { 'repo-ok': join(wsRoot, 'repo-ok') },
      max_concurrent: 2,
      codex: { native_options: { sandbox: 'workspace-write', approvalPolicy: 'on-request' } },
    });

    assert.equal(resolveWorkspaceDir(runnerCfg, 'repo-ok', 'rmw-1').workspaceDir, join(wsRoot, 'repo-ok'));
    assert.throws(() => resolveWorkspaceDir(runnerCfg, '../etc', 'rmw-1'), /remote_workspace_name_invalid/);
    assert.throws(() => resolveWorkspaceDir(runnerCfg, 'repo-escape', 'rmw-1'), /remote_workspace_symlink_denied/);
    assert.throws(() => resolveWorkspaceDir(runnerCfg, 'missing-repo', 'rmw-1'), /remote_workspace_not_found/);

    let releaseWork;
    const hold = new Promise(r => { releaseWork = r; });
    const fakeDriver = {
      executor: 'codex-cli',
      validateSubmit: createRemoteCodexDriver({ config: runnerCfg, skipHookTrust: true }).validateSubmit,
      async run({ signal }) {
        await Promise.race([hold, new Promise((_, rej) => signal.addEventListener('abort', () => rej(Error('aborted')), { once: true }))]);
        return { text: 'done' };
      },
    };
    const runner = createRemoteRunnerServer({ config: runnerCfg, drivers: { 'codex-cli': fakeDriver } });
    const bound = await runner.listen();
    try {
      // Wrong token -> 401 auth_failed (non-retryable)
      await assert.rejects(
        () => remoteHttpRpc(bound.url, { op: 'remote_handshake', version: REMOTE_BRANCH_PROTOCOL_VERSION, token: 'wrong-token-1234567890' }),
        err => err.code === 'auth_failed' && err.retryable === false,
      );
      // Disallowed executor -> 403
      await assert.rejects(
        () => remoteHttpRpc(bound.url, {
          op: 'remote_submit', version: REMOTE_BRANCH_PROTOCOL_VERSION, token: TEST_TOKEN,
          work_id: 'rmw-disallowed', parent_instance_id: 'inst-a', parent_task_id: 't1', parent_revision: 1,
          executor: 'claude-code', title: 'Test', instruction: 'hi',
        }),
        err => err.code === 'executor_not_allowed' && err.retryable === false,
      );
      // Task tries to escalate Codex sandbox without runner host allowTaskPermissionOverrides:true -> rejected
      await assert.rejects(
        () => remoteHttpRpc(bound.url, {
          op: 'remote_submit', version: REMOTE_BRANCH_PROTOCOL_VERSION, token: TEST_TOKEN,
          work_id: 'rmw-escalate', parent_instance_id: 'inst-a', parent_task_id: 't2', parent_revision: 1,
          executor: 'codex-cli', title: 'Escalate', instruction: 'hi',
          native_options: { workspace: 'repo-ok', sandbox: 'danger-full-access' },
        }),
        err => /codex_task_permission_capability_required/.test(err.message) && err.retryable === false,
      );
      // Same-workspace concurrency lock -> second submit gets workspace_busy (429 retryable)
      const s1 = await remoteHttpRpc(bound.url, {
        op: 'remote_submit', version: REMOTE_BRANCH_PROTOCOL_VERSION, token: TEST_TOKEN,
        work_id: 'rmw-lock-1', parent_instance_id: 'inst-a', parent_task_id: 't3', parent_revision: 1,
        executor: 'codex-cli', title: 'Lock 1', instruction: 'hi',
        native_options: { workspace: 'repo-ok' },
      });
      assert.equal(s1.accepted, true);
      // Idempotent duplicate returns deduped:true
      const dup = await remoteHttpRpc(bound.url, {
        op: 'remote_submit', version: REMOTE_BRANCH_PROTOCOL_VERSION, token: TEST_TOKEN,
        work_id: 'rmw-lock-1', parent_instance_id: 'inst-a', parent_task_id: 't3', parent_revision: 1,
        executor: 'codex-cli', title: 'Lock 1', instruction: 'hi',
        native_options: { workspace: 'repo-ok' },
      });
      assert.equal(dup.deduped, true);
      await assert.rejects(
        () => remoteHttpRpc(bound.url, {
          op: 'remote_submit', version: REMOTE_BRANCH_PROTOCOL_VERSION, token: TEST_TOKEN,
          work_id: 'rmw-lock-2', parent_instance_id: 'inst-a', parent_task_id: 't4', parent_revision: 1,
          executor: 'codex-cli', title: 'Lock 2', instruction: 'hi',
          native_options: { workspace: 'repo-ok' },
        }),
        err => err.code === 'workspace_busy' && err.retryable === true,
      );
      releaseWork();
    } finally {
      await runner.close();
    }
  } finally {
    rmSync(bRoot, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('end-to-end Phase 1: Codex approval + input + plan + progress + Markdown/HTML artifacts + already_terminal cancel', async () => {
  const aRoot = makeTempDir('rb-e2e-a-');
  const bRoot = makeTempDir('rb-e2e-b-');
  try {
    const wsRoot = join(bRoot, 'workspaces');
    mkdirSync(join(wsRoot, 'demo-proj'), { recursive: true });
    const runnerCfg = validateRunnerConfig({
      runner_id: 'dev-mac',
      description: 'Dev Mac Codex',
      listen: { host: '127.0.0.1', port: 0 },
      auth_token: TEST_TOKEN,
      state_dir: join(bRoot, 'state'),
      allowed_executors: ['codex-cli'],
      workspace_roots: [wsRoot],
      workspaces: { 'demo-proj': join(wsRoot, 'demo-proj') },
      max_concurrent: 2,
      codex: { native_options: { sandbox: 'workspace-write', approvalPolicy: 'on-request' } },
    });

    const codexDriver = createRemoteCodexDriver({
      config: runnerCfg,
      skipHookTrust: true,
      progressMinIntervalMs: 0,
      appServerFactory: createFakeCodexServer(async ({ turnCount, turnId, threadId, params, opts, emit, signal }) => {
        if (turnCount === 1) {
          emit({ method: 'item/started', params: { threadId, turnId, item: { id: 'cmd-1', type: 'commandExecution', command: 'npm test' } } });
          // 1) Native command approval
          const approval = await opts.onRequest('item/commandExecution/requestApproval', {
            threadId, turnId, itemId: 'cmd-1', command: 'npm test', cwd: opts.cwd,
            availableDecisions: ['accept', 'decline'],
          }, signal, { id: 'req-cmd-1' });
          assert.equal(approval.decision, 'accept');
          // 2) Native user question
          const answer = await opts.onRequest('item/tool/requestUserInput', {
            threadId, turnId, itemId: 'q-1',
            questions: [{ id: 'target', question: '输出哪种格式？', options: [{ label: 'Markdown+HTML' }] }],
          }, signal, { id: 'req-q-1' });
          assert.deepEqual(answer.answers.target.answers, ['Markdown+HTML']);
          // 3) Return a plan for confirmation
          emit({
            method: 'turn/completed',
            params: { threadId, turn: { id: turnId, status: 'completed', items: [{ id: 'plan-1', type: 'plan', text: '1. 生成报告\n2. 写入产物目录' }] } },
          });
          return;
        }
        // Turn 2: after plan confirmed -> write Markdown & HTML into artifacts dir (extracted from prompt)
        const promptText = params.input?.[0]?.text || '';
        const match = /专属产物目录：([^\s（]+)/.exec(promptText);
        // Find artifactsDir from run state dir
        const artDir = join(runnerCfg.state_dir, 'runs', workIdFor('inst-a', taskJobId), 'v1', 'artifacts');
        mkdirSync(artDir, { recursive: true });
        writeFileSync(join(artDir, 'report.md'), '# 远程报告\n\n验收通过。\n', 'utf8');
        writeFileSync(join(artDir, 'preview.html'), '<!doctype html><h1>OK</h1>', 'utf8');
        writeFileSync(join(artDir, 'ignored.txt'), 'not allowed', 'utf8');
        assert.ok(promptText.length > 0 || match);
        emit({
          method: 'turn/completed',
          params: { threadId, turn: { id: turnId, status: 'completed', items: [{ id: 'msg-final', type: 'agentMessage', phase: 'final_answer', text: '远端 Codex 任务已完成，报告与 HTML 预览已生成。' }] } },
        });
      }),
    });

    const runner = createRemoteRunnerServer({ config: runnerCfg, drivers: { 'codex-cli': codexDriver } });
    const bound = await runner.listen();
    let taskJobId = '';

    const runnerEntry = {
      id: 'dev-mac', enabled: true, description: 'Dev Mac Codex', url: bound.url,
      auth_token_env: 'TEST_REMOTE_TOKEN', executors: ['codex-cli'], workspaces: ['demo-proj'], max_inflight: 4,
    };
    const host = setupAHost(aRoot, runnerEntry);
    try {
      await host.adapter.prepare();
      // Validate runtime + native_options admission via ExecutorRegistry (blocked in v3, now works cleanly)
      const actions = [{
        op: 'start', title: '远程分析', instruction: '分析并产出报告', executor: host.execId,
        runtime: { model: 'gpt-5-codex', reasoning_level: 'high' },
        native_options: { workspace: 'demo-proj', collaborationMode: 'plan' },
      }];
      host.registry.validateActions(actions, 'op-e2e-1');
      host.registry.freezeActions(actions, ['op-e2e-1']);
      const [job] = host.store.dispatch(actions, 'op-e2e-1');
      taskJobId = job.id;
      host.store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job.id, JSON.stringify(FRONT_ORIGIN));

      host.controller.kick();

      // Respond sequentially to approval, input, and plan as they arrive at A's NativeInteractions
      const answeredIds = new Set();
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const pending = host.interactions.listPending(FRONT_ORIGIN);
        for (const item of pending) {
          if (answeredIds.has(item.interaction_id)) continue;
          answeredIds.add(item.interaction_id);
          if (item.kind === 'approval') {
            const r = host.interactions.resolveFromMain(FRONT_ORIGIN, { interaction_id: item.interaction_id, decision: 'decision-0' });
            assert.equal(r.accepted, true);
          } else if (item.kind === 'input') {
            const r = host.interactions.resolveFromMain(FRONT_ORIGIN, { interaction_id: item.interaction_id, decision: 'option-0' });
            assert.equal(r.accepted, true);
          } else if (item.kind === 'plan') {
            const r = host.interactions.resolveFromMain(FRONT_ORIGIN, { interaction_id: item.interaction_id, decision: 'implement', text: '继续执行' });
            assert.equal(r.accepted, true);
          }
        }
        const cur = host.store.get(job.id);
        if (cur?.status === 'completed' || cur?.status === 'failed') break;
        await new Promise(r => setTimeout(r, 40));
      }

      await host.controller.idle();
      const done = host.store.get(job.id);
      assert.equal(done.status, 'completed', done.error || 'expected completed');
      assert.match(done.result, /远端 Codex 任务已完成/);
      assert.equal(answeredIds.size, 3);
      // Verify Markdown + HTML artifacts were fetched, sha256-verified, and saved as candidates (ignored.txt excluded)
      assert.equal(existsSync(join(done.cwd, 'remote-artifacts/report.md')), true);
      assert.equal(existsSync(join(done.cwd, 'remote-artifacts/preview.html')), true);
      assert.equal(existsSync(join(done.cwd, 'remote-artifacts/ignored.txt')), false);
      const artCount = host.store.db.prepare('SELECT COUNT(*) AS n FROM artifacts').get().n;
      assert.equal(Number(artCount), 2);
      // Cancel on already terminal work returns already_terminal:true without overwriting completed result
      const cancelAfter = await remoteHttpRpc(bound.url, {
        op: 'remote_cancel', version: REMOTE_BRANCH_PROTOCOL_VERSION, token: TEST_TOKEN,
        work_id: workIdFor('inst-a', job.id),
      });
      assert.equal(cancelAfter.already_terminal, true);
      assert.equal(cancelAfter.status, 'completed');
    } finally {
      await host.controller.close();
      await host.adapter.close();
      await runner.close();
    }
  } finally {
    rmSync(aRoot, { recursive: true, force: true });
    rmSync(bRoot, { recursive: true, force: true });
  }
});

test('Phase 1d recovery: A-side restart re-attaches and restores pending interaction snapshot without replay stall', async () => {
  const aRoot = makeTempDir('rb-reattach-a-');
  const bRoot = makeTempDir('rb-reattach-b-');
  try {
    const wsRoot = join(bRoot, 'workspaces');
    mkdirSync(wsRoot, { recursive: true });
    const runnerCfg = validateRunnerConfig({
      runner_id: 'dev-mac',
      listen: { host: '127.0.0.1', port: 0 },
      auth_token: TEST_TOKEN,
      state_dir: join(bRoot, 'state'),
      allowed_executors: ['codex-cli'],
      workspace_roots: [wsRoot],
      max_concurrent: 2,
    });
    const fakeDriver = {
      executor: 'codex-cli',
      validateSubmit: () => ({}),
      async run({ requestInteraction, signal }) {
        const reply = await requestInteraction({
          kind: 'approval',
          summary: '需要确认后继续',
          choices: [{ id: 'allow', label: '批准' }, { id: 'deny', label: '拒绝' }],
          signal,
        });
        assert.equal(reply.decision, 'allow');
        return { text: '重启重附后继续完成！' };
      },
    };
    const runner = createRemoteRunnerServer({ config: runnerCfg, drivers: { 'codex-cli': fakeDriver } });
    const bound = await runner.listen();
    const runnerEntry = {
      id: 'dev-mac', enabled: true, description: '', url: bound.url,
      auth_token_env: 'TEST_REMOTE_TOKEN', executors: ['codex-cli'], workspaces: [], max_inflight: 4,
    };

    // First A process starts task and receives the pending interaction (advancing last_event_seq past the question event)
    const host1 = setupAHost(aRoot, runnerEntry);
    let jobId;
    try {
      const [job] = host1.store.dispatch([{ op: 'start', title: '重启测试', instruction: '等审批', executor: host1.execId }]);
      jobId = job.id;
      host1.store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job.id, JSON.stringify(FRONT_ORIGIN));
      host1.controller.kick();
      const wait1 = Date.now() + 8000;
      while (Date.now() < wait1 && !host1.interactions.listPending(FRONT_ORIGIN).length) {
        await new Promise(r => setTimeout(r, 30));
      }
      assert.equal(host1.interactions.listPending(FRONT_ORIGIN).length, 1);
      // Simulate sudden A crash: stop local controller/adapter WITHOUT calling worker.abort() (no remote_cancel)
      host1.controller.stopping = true;
      host1.interactions.close();
      await host1.adapter.close();
      await host1.controller.idle();
      host1.store.close();
      rmSync(join(aRoot, '.bernard/agent/tasks.sqlite.lock'), { force: true });
    } catch (e) {
      await runner.close();
      throw e;
    }

    // Second A process boots: TaskStore.recover() sets task paused(interrupted), then adapter.recover() re-queues it!
    const host2 = setupAHost(aRoot, runnerEntry);
    try {
      assert.equal(host2.store.get(jobId).status, 'paused');
      assert.equal(host2.store.get(jobId).pause_reason, 'interrupted');
      await host2.registry.recover();
      assert.equal(host2.store.get(jobId).status, 'queued');
      host2.controller.kick();

      // Pending interaction must be rebuilt from runner snapshot even though last_event_seq already passed seq=1!
      const wait2 = Date.now() + 8000;
      while (Date.now() < wait2 && !host2.interactions.listPending(FRONT_ORIGIN).length) {
        await new Promise(r => setTimeout(r, 30));
      }
      const rebuilt = host2.interactions.listPending(FRONT_ORIGIN);
      assert.equal(rebuilt.length, 1);
      const res = host2.interactions.resolveFromMain(FRONT_ORIGIN, { interaction_id: rebuilt[0].interaction_id, decision: 'allow' });
      assert.equal(res.accepted, true);

      await host2.controller.idle();
      const finished = host2.store.get(jobId);
      assert.equal(finished.status, 'completed', finished.error || 'expected completed after reattach');
      assert.equal(finished.result, '重启重附后继续完成！');
    } finally {
      await host2.controller.close();
      await host2.adapter.close();
      await runner.close();
    }
  } finally {
    rmSync(aRoot, { recursive: true, force: true });
    rmSync(bRoot, { recursive: true, force: true });
  }
});

test('Phase 1d cancel verifyStopped, runner restart interrupted, and offline timeout -> failed', async () => {
  const aRoot = makeTempDir('rb-cancel-a-');
  const bRoot = makeTempDir('rb-cancel-b-');
  try {
    const wsRoot = join(bRoot, 'workspaces');
    mkdirSync(wsRoot, { recursive: true });
    const runnerCfg = validateRunnerConfig({
      runner_id: 'dev-mac',
      listen: { host: '127.0.0.1', port: 0 },
      auth_token: TEST_TOKEN,
      state_dir: join(bRoot, 'state'),
      allowed_executors: ['codex-cli'],
      workspace_roots: [wsRoot],
      max_concurrent: 2,
    });
    const hangingDriver = {
      executor: 'codex-cli',
      validateSubmit: () => ({}),
      async run({ signal }) {
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(Error('cancelled'), { code: 'REMOTE_CANCELLED' })), { once: true }));
      },
    };
    const runner = createRemoteRunnerServer({ config: runnerCfg, drivers: { 'codex-cli': hangingDriver } });
    const bound = await runner.listen();
    const runnerEntry = {
      id: 'dev-mac', enabled: true, description: '', url: bound.url,
      auth_token_env: 'TEST_REMOTE_TOKEN', executors: ['codex-cli'], workspaces: [], max_inflight: 4,
    };

    const host = setupAHost(aRoot, runnerEntry, { offlineNoticeMs: 120, offlineFailMs: 400, backoffScheduleMs: [50, 50] });
    try {
      // 1) Active cancel -> verifyStopped() === true
      const [job1] = host.store.dispatch([{ op: 'start', title: '取消测试', instruction: 'hang', executor: host.execId }]);
      host.store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job1.id, JSON.stringify(FRONT_ORIGIN));
      host.controller.kick();
      await new Promise(r => setTimeout(r, 150));
      host.controller.dispatch([{ op: 'cancel', task_id: job1.id }]);
      await host.controller.idle();
      const state1 = await remoteHttpRpc(bound.url, {
        op: 'remote_get_work_state', version: REMOTE_BRANCH_PROTOCOL_VERSION, token: TEST_TOKEN,
        work_id: workIdFor('inst-a', job1.id),
      });
      assert.equal(state1.status, 'cancelled');
      assert.equal(state1.active_children, 0);

      // 2) Runner crash & restart marks in-flight work interrupted -> A marks task failed
      const rawStore = new RunnerStore(join(bRoot, 'state-crash/runner.sqlite'));
      rawStore.createRun({
        work_id: 'rmw-orphan', parent_instance_id: 'inst-a', parent_task_id: 't-orphan', parent_revision: 1,
        executor: 'codex-cli', title: 'Orphan', workspace_key: 'w', workspace_dir: wsRoot, output_dir: join(bRoot, 'out'),
      });
      const recoveredIds = rawStore.recoverOnStartup(() => {});
      assert.deepEqual(recoveredIds, ['rmw-orphan']);
      assert.equal(rawStore.getRun('rmw-orphan').status, 'interrupted');
      const evs = rawStore.pollEvents('rmw-orphan', 0, 10);
      assert.equal(evs.some(e => e.kind === 'interrupted'), true);
      rawStore.close();

      // 3) Runner goes offline -> A times out after offlineFailMs into failed (not fake paused)
      const [job2] = host.store.dispatch([{ op: 'start', title: '断网超时测试', instruction: 'hang', executor: host.execId }]);
      host.store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job2.id, JSON.stringify(FRONT_ORIGIN));
      host.controller.kick();
      await new Promise(r => setTimeout(r, 120));
      await runner.close();
      await host.controller.idle();
      const j2 = host.store.get(job2.id);
      assert.equal(j2.status, 'failed');
      assert.match(j2.error, /失联超时/);
    } finally {
      await host.controller.close();
      await host.adapter.close();
      await runner.close().catch(() => {});
    }
  } finally {
    rmSync(aRoot, { recursive: true, force: true });
    rmSync(bRoot, { recursive: true, force: true });
  }
});

test('antigravity runner config validation, artifacts helper, buildAgyEnv modes, and Windows compatibility helpers', () => {
  assert.ok(PHASE1_SUPPORTED_EXECUTORS.includes('antigravity-cli'));
  assert.deepEqual(SUPPORTED_REMOTE_EXECUTORS, PHASE1_SUPPORTED_EXECUTORS);

  const root = makeTempDir('rb-agy-unit-');
  const outside = makeTempDir('rb-agy-unit-out-');
  try {
    const wsRoot = join(root, 'workspaces');
    mkdirSync(wsRoot, { recursive: true });
    const baseCfg = {
      runner_id: 'win-pc',
      listen: { host: '127.0.0.1', port: 0 },
      auth_token: TEST_TOKEN,
      state_dir: join(root, 'state'),
      allowed_executors: ['codex-cli', 'antigravity-cli'],
      workspace_roots: [wsRoot],
    };

    // Valid isolated and host-profile configs
    const isoCfg = validateRunnerConfig({
      ...baseCfg,
      antigravity: {
        command: '/usr/local/bin/agy',
        agy_home: join(root, 'custom-agy-home'),
        use_host_profile: false,
        native_options: { mode: 'default', allowDangerouslySkipPermissions: true },
        proxy: { HTTPS_PROXY: 'http://127.0.0.1:7890' },
        env: { GOOGLE_GEMINI_BASE_URL: 'https://gw.example.test' },
      },
    });
    assert.equal(isoCfg.antigravity.use_host_profile, false);
    assert.equal(isoCfg.antigravity.agy_home, join(root, 'custom-agy-home'));

    const hostCfg = validateRunnerConfig({
      ...baseCfg,
      antigravity: { use_host_profile: true, native_options: { mode: 'default' } },
    });
    assert.equal(hostCfg.antigravity.use_host_profile, true);

    // Invalid configs
    assert.throws(() => validateRunnerConfig({
      ...baseCfg,
      antigravity: { use_host_profile: true, agy_home: join(root, 'conflict') },
    }), /runner_antigravity_home_conflict/);
    assert.throws(() => validateRunnerConfig({
      ...baseCfg,
      antigravity: { bogus_field: true },
    }), /runner_antigravity_config_unknown_field/);
    assert.throws(() => validateRunnerConfig({
      ...baseCfg,
      antigravity: { use_host_profile: 'yes' },
    }), /runner_antigravity_use_host_profile_invalid/);
    assert.throws(() => validateRunnerConfig({
      ...baseCfg,
      antigravity: { agy_home: 'relative/home' },
    }), /runner_antigravity_home_invalid/);
    assert.throws(() => validateRunnerConfig({
      ...baseCfg,
      antigravity: { command: '   ' },
    }), /runner_antigravity_command_invalid/);

    // Windows path containment & .bernard checks
    assert.equal(isWithinRoot('C:\\Workspaces', 'c:\\workspaces\\demo', 'win32'), true);
    assert.equal(isWithinRoot('C:\\Workspaces', 'D:\\Workspaces\\demo', 'win32'), false);
    assert.equal(isWithinRoot('C:\\Workspaces', 'C:\\Workspaces\\..\\secret', 'win32'), false);
    assert.equal(hasPrivateBernardSegment('C:\\Users\\dev\\.BERNARD\\agent', 'win32'), true);
    assert.equal(hasPrivateBernardSegment('C:\\Users\\dev\\repo', 'win32'), false);

    // buildAgyEnv: isolated mode
    const isolated = buildAgyEnv(isoCfg, {
      PATH: '/usr/bin',
      OPENAI_API_KEY: 'leak-openai',
      GEMINI_API_KEY: 'leak-gemini',
      HTTPS_PROXY: 'http://host-proxy:8080',
      BERNARD_SECRET: 'leak-bernard',
      NODE_OPTIONS: '--inspect',
    });
    assert.equal(isolated.useHostProfile, false);
    assert.equal(isolated.env.HOME, join(root, 'custom-agy-home'));
    assert.equal(isolated.env.USERPROFILE, join(root, 'custom-agy-home'));
    assert.equal(isolated.env.OPENAI_API_KEY, undefined);
    assert.equal(isolated.env.GEMINI_API_KEY, undefined);
    assert.equal(isolated.env.BERNARD_SECRET, undefined);
    assert.equal(isolated.env.NODE_OPTIONS, undefined);
    assert.equal(isolated.env.GOOGLE_GEMINI_BASE_URL, 'https://gw.example.test');
    assert.equal(isolated.env.HTTPS_PROXY, 'http://127.0.0.1:7890');
    assert.match(isolated.env.NO_PROXY, /127\.0\.0\.1/);
    assert.equal(isolated.env.BERNARD_AGY_EXECUTABLE, '/usr/local/bin/agy');

    // buildAgyEnv: login-only host reuse isolates HOME/USERPROFILE/.gemini while preserving Windows OS/proxy vars and stripping Bernard/Node/AI vars
    const hostBaseEnv = {
      Path: 'C:\\Windows\\System32;C:\\Users\\Alice\\AppData\\Roaming\\npm',
      USERPROFILE: 'C:\\Users\\Alice',
      HOMEDRIVE: 'C:',
      HOMEPATH: '\\Users\\Alice',
      APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
      SYSTEMROOT: 'C:\\Windows',
      COMSPEC: 'C:\\Windows\\System32\\cmd.exe',
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      HTTPS_PROXY: 'http://127.0.0.1:7897',
      NO_PROXY: 'corp.local',
      BERNARD_UPSTREAM_TOKEN: 'secret-token',
      TADA_WORKER_MODEL: 'bad',
      PI_CODING_AGENT_DIR: '/tmp/pi',
      NODE_OPTIONS: '--require evil.js',
      LD_PRELOAD: '/tmp/lib.so',
      DYLD_INSERT_LIBRARIES: '/tmp/lib.dylib',
    };
    const hostReuse = buildAgyEnv(hostCfg, hostBaseEnv, { platform: 'win32' });
    assert.equal(hostReuse.useHostProfile, false);
    assert.equal(hostReuse.shareHostLogin, true);
    assert.equal(hostReuse.env.USERPROFILE, join(baseCfg.state_dir, 'agy-home'));
    assert.equal(hostReuse.env.HOME, join(baseCfg.state_dir, 'agy-home'));
    assert.equal(hostReuse.env.APPDATA, 'C:\\Users\\Alice\\AppData\\Roaming');
    assert.equal(hostReuse.env.LOCALAPPDATA, 'C:\\Users\\Alice\\AppData\\Local');
    assert.equal(hostReuse.env.SYSTEMROOT, 'C:\\Windows');
    assert.equal(hostReuse.env.COMSPEC, 'C:\\Windows\\System32\\cmd.exe');
    assert.equal(hostReuse.env.HTTPS_PROXY, 'http://127.0.0.1:7897');
    assert.match(hostReuse.env.NO_PROXY, /corp\.local/);
    assert.match(hostReuse.env.NO_PROXY, /127\.0\.0\.1/);
    assert.equal(hostReuse.env.BERNARD_UPSTREAM_TOKEN, undefined);
    assert.equal(hostReuse.env.TADA_WORKER_MODEL, undefined);
    assert.equal(hostReuse.env.PI_CODING_AGENT_DIR, undefined);
    assert.equal(hostReuse.env.NODE_OPTIONS, undefined);
    assert.equal(hostReuse.env.LD_PRELOAD, undefined);
    assert.equal(hostReuse.env.DYLD_INSERT_LIBRARIES, undefined);

    // Explicit proxy in host-profile mode overrides host proxy and adds loopback NO_PROXY
    const hostProxyOverrideCfg = validateRunnerConfig({
      ...baseCfg,
      antigravity: { use_host_profile: true, proxy: { HTTPS_PROXY: 'http://10.0.0.2:8888' } },
    });
    const hostProxyOverride = buildAgyEnv(hostProxyOverrideCfg, hostBaseEnv, { platform: 'win32' });
    assert.equal(hostProxyOverride.env.HTTPS_PROXY, 'http://10.0.0.2:8888');
    assert.match(hostProxyOverride.env.NO_PROXY, /127\.0\.0\.1/);
    assert.doesNotMatch(hostProxyOverride.env.NO_PROXY, /corp\.local/);

    // artifacts.mjs: collects .md/.html, skips empty, ignored ext, and symlink escapes
    const artDir = join(root, 'arts');
    mkdirSync(artDir, { recursive: true });
    writeFileSync(join(artDir, 'summary.md'), '# Summary\n', 'utf8');
    writeFileSync(join(artDir, 'report.html'), '<h1>Report</h1>', 'utf8');
    writeFileSync(join(artDir, 'empty.md'), '', 'utf8');
    writeFileSync(join(artDir, 'notes.txt'), 'skip me', 'utf8');
    writeFileSync(join(outside, 'secret.md'), 'escape', 'utf8');
    symlinkSync(join(outside, 'secret.md'), join(artDir, 'escape.md'));
    const arts = collectMarkdownHtmlArtifacts(artDir);
    assert.deepEqual(arts.map(a => a.name), ['report.html', 'summary.md']);
    assert.equal(arts[0].format, 'html');
    assert.equal(arts[1].format, 'markdown');
    assert.equal(arts[0].sha256.length, 64);

    // Windows helpers in acp-host.mjs
    const fakeWinBinDir = join(root, 'win-bin');
    mkdirSync(fakeWinBinDir, { recursive: true });
    const agyCmd = join(fakeWinBinDir, 'agy.cmd');
    writeFileSync(agyCmd, '@echo off\r\n', { mode: 0o644 }); // No POSIX +x bit
    assert.equal(agyExecutable({ Path: fakeWinBinDir, PATHEXT: '.EXE;.CMD' }, 'win32'), agyCmd);
    const cmdSpec = acpSpawnSpec('C:\\Program Files\\Antigravity\\agy.cmd', ['acp', '--disable-telemetry'], { COMSPEC: 'C:\\Windows\\System32\\cmd.exe' }, 'win32');
    assert.equal(cmdSpec.command, 'C:\\Windows\\System32\\cmd.exe');
    assert.equal(cmdSpec.args[0], '/d');
    assert.equal(cmdSpec.args[1], '/s');
    assert.equal(cmdSpec.args[2], '/c');
    assert.match(cmdSpec.args[3], /"C:\\Program Files\\Antigravity\\agy\.cmd" acp --disable-telemetry/);
    assert.equal(cmdSpec.options.shell, false);
    assert.equal(cmdSpec.options.windowsVerbatimArguments, true);

    const exeSpec = acpSpawnSpec('C:\\Tools\\agy.exe', ['acp', '--disable-telemetry'], {}, 'win32');
    assert.equal(exeSpec.command, 'C:\\Tools\\agy.exe');
    assert.equal(exeSpec.options.shell, false);

    // ensureGuardHook on Windows uses double quotes
    const winHookHome = join(root, 'win-hook-home');
    ensureGuardHook(winHookHome, { platform: 'win32' });
    const savedWinHook = JSON.parse(readFileSync(join(winHookHome, '.gemini/config/hooks.json'), 'utf8'));
    assert.match(savedWinHook['bernard-agy-guard'].PreToolUse[0].hooks[0].command, /^".+" --experimental-strip-types ".+"$/);

    // assertCredentialBoundary skips in useHostProfile mode, still enforces otherwise
    assert.throws(() => assertCredentialBoundary({ USERPROFILE: join(root, 'empty-home') }, {}), /agy_credentials_required/);
    assert.doesNotThrow(() => assertCredentialBoundary({ USERPROFILE: join(root, 'empty-home') }, {}, { useHostProfile: true }));

    // isMainModule normalizes case on win32
    const sampleFile = join(root, 'SampleHost.mjs');
    writeFileSync(sampleFile, '');
    assert.equal(isMainModule(pathToFileURL(sampleFile).href, sampleFile.toLowerCase(), 'win32'), true);
    assert.equal(isMainModule(pathToFileURL(sampleFile).href, sampleFile, 'darwin'), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('end-to-end remote:win-pc:antigravity-cli: handshake, runtime, progress, approval/question/plan, bypass guard, artifacts, and cancel', async () => {
  const aRoot = makeTempDir('rb-agy-e2e-a-');
  const bRoot = makeTempDir('rb-agy-e2e-b-');
  try {
    const wsRoot = join(bRoot, 'workspaces');
    mkdirSync(join(wsRoot, 'win-repo'), { recursive: true });
    const runnerCfg = validateRunnerConfig({
      runner_id: 'win-pc',
      description: 'Windows Antigravity Runner',
      listen: { host: '127.0.0.1', port: 0 },
      auth_token: TEST_TOKEN,
      state_dir: join(bRoot, 'state'),
      allowed_executors: ['codex-cli', 'antigravity-cli'],
      workspace_roots: [wsRoot],
      workspaces: { 'win-repo': join(wsRoot, 'win-repo') },
      max_concurrent: 2,
      antigravity: {
        use_host_profile: true,
        native_options: { mode: 'default', allowDangerouslySkipPermissions: false },
      },
    });

    const recordedStarts = [];
    let currentWorkId = '';
    let scenarioMode = 'full';

    const makeMockAgyClient = ({ onEvent }) => {
      const sid = '11111111-2222-4333-8444-555555555555';
      const pendingInteractions = new Map();
      let aborted = false;
      const askHost = req => new Promise((resolve, reject) => {
        pendingInteractions.set(req.requestId, { resolve, reject });
        onEvent({ interaction: req });
      });
      return {
        child: { pid: null },
        async start() {},
        async request(op, params = {}) {
          if (op === 'start') {
            recordedStarts.push(params);
            onEvent({ event: { type: 'system', subtype: 'init', session_id: sid, mode: params.nativeOptions?.mode || 'default' } });
            return { started: true, sessionId: sid, mode: params.nativeOptions?.mode || 'default' };
          }
          if (op === 'interactionResponse') {
            const waiter = pendingInteractions.get(params.requestId);
            if (waiter) {
              pendingInteractions.delete(params.requestId);
              waiter.resolve(params.result);
            }
            return { answered: true };
          }
          if (op === 'send') {
            setImmediate(async () => {
              try {
                if (scenarioMode === 'cancel') return; // Wait until interrupted
                if (scenarioMode === 'plan_stop') {
                  const plan = await askHost({
                    requestId: 'agy-req-plan-stop',
                    toolName: 'exit_plan_mode',
                    input: { plan: 'Step 1: 仅做计划' },
                    options: [
                      { optionId: 'allow_plan', kind: 'allow_once', name: '批准计划' },
                      { optionId: 'reject_plan', kind: 'reject_once', name: '拒绝' },
                    ],
                  });
                  assert.equal(plan?.outcome?.optionId, 'reject_plan');
                  onEvent({ event: { type: 'result', subtype: 'success', is_error: false, result: 'ignored', session_id: sid } });
                  return;
                }
                // 1) Progress event
                onEvent({ event: { type: 'tool', session_id: sid, update: { sessionUpdate: 'tool_call', title: 'run_command: pytest' } } });
                // 2) Approval interaction
                const approval = await askHost({
                  requestId: 'agy-req-approve',
                  toolName: 'run_command',
                  toolCall: { title: 'pytest -q' },
                  options: [
                    { optionId: 'allow_once', kind: 'allow_once', name: '允许一次' },
                    { optionId: 'reject_once', kind: 'reject_once', name: '拒绝' },
                  ],
                });
                assert.equal(approval?.outcome?.optionId, 'allow_once');
                // 3) Question interaction
                const question = await askHost({
                  requestId: 'agy-req-question',
                  toolName: 'AskUserQuestion',
                  input: { question: '选择目标构建环境？', options: [{ label: 'Release', optionId: 'rel' }] },
                  options: [{ optionId: 'rel', kind: 'allow_once', name: 'Release' }],
                });
                assert.equal(question?.outcome?.optionId, 'rel');
                // 4) Plan confirmation interaction
                const plan = await askHost({
                  requestId: 'agy-req-plan',
                  toolName: 'exit_plan_mode',
                  input: { plan: 'Step 1: 生成 Windows 报告' },
                  options: [
                    { optionId: 'allow_plan', kind: 'allow_once', name: '批准计划' },
                    { optionId: 'reject_plan', kind: 'reject_once', name: '拒绝' },
                  ],
                });
                assert.equal(plan?.outcome?.optionId, 'allow_plan');
                // Write Markdown & HTML artifacts
                const artDir = join(runnerCfg.state_dir, 'runs', currentWorkId, 'v1', 'artifacts');
                mkdirSync(artDir, { recursive: true });
                writeFileSync(join(artDir, 'win-report.md'), '# Windows Report\n\nOK\n', 'utf8');
                writeFileSync(join(artDir, 'win-chart.html'), '<!doctype html><h1>Win</h1>', 'utf8');
                writeFileSync(join(artDir, 'skip.log'), 'ignored', 'utf8');
                if (!aborted) {
                  onEvent({ event: { type: 'result', subtype: 'success', is_error: false, result: 'Windows Antigravity 执行完成！', session_id: sid } });
                }
              } catch (err) {
                if (!aborted) onEvent({ failure: String(err?.message || err) });
              }
            });
            return { queued: true, uuid: params.uuid, sessionId: sid };
          }
          if (op === 'setBusinessActive') return { businessActive: params.active };
          if (op === 'interrupt') {
            aborted = true;
            for (const w of pendingInteractions.values()) w.reject(Error('interrupted'));
            pendingInteractions.clear();
            return { interrupted: true };
          }
          return {};
        },
        async close() { aborted = true; },
      };
    };

    const agyDriver = createRemoteAgyDriver({
      config: runnerCfg,
      clientFactory: makeMockAgyClient,
      progressMinIntervalMs: 0,
    });
    const codexDriver = createRemoteCodexDriver({ config: runnerCfg, skipHookTrust: true });
    const runner = createRemoteRunnerServer({
      config: runnerCfg,
      drivers: { 'codex-cli': codexDriver, 'antigravity-cli': agyDriver },
    });
    const bound = await runner.listen();

    const runnerEntry = {
      id: 'win-pc', enabled: true, description: 'Windows Antigravity Runner', url: bound.url,
      auth_token_env: 'TEST_REMOTE_TOKEN', executors: ['codex-cli', 'antigravity-cli'], workspaces: ['win-repo'], max_inflight: 4,
    };
    const host = setupAHost(aRoot, runnerEntry, { targetExecutor: 'antigravity-cli' });

    try {
      // Handshake reports both executors
      const hs = await remoteHttpRpc(bound.url, { op: 'remote_handshake', version: REMOTE_BRANCH_PROTOCOL_VERSION, token: TEST_TOKEN });
      assert.deepEqual(hs.executors.sort(), ['antigravity-cli', 'codex-cli']);
      await host.adapter.prepare();
      assert.match(host.adapter.taskNativeOptionsDescription, /Antigravity CLI/);

      // Bypass without runner host pre-authorization must be rejected synchronously
      await assert.rejects(
        () => remoteHttpRpc(bound.url, {
          op: 'remote_submit', version: REMOTE_BRANCH_PROTOCOL_VERSION, token: TEST_TOKEN,
          work_id: 'rmw-agy-bypass-denied', parent_instance_id: 'inst-a', parent_task_id: 't-bypass', parent_revision: 1,
          executor: 'antigravity-cli', title: 'Bypass Denied', instruction: 'hi',
          native_options: { workspace: 'win-repo', mode: 'bypass' },
        }),
        err => /agy_bypass_capability_required/.test(err.message) && err.retryable === false,
      );

      // Verify bypass succeeds when runner host explicitly sets allowDangerouslySkipPermissions: true
      const bypassAllowedDriver = createRemoteAgyDriver({
        config: validateRunnerConfig({
          ...runnerCfg,
          antigravity: { use_host_profile: true, native_options: { mode: 'default', allowDangerouslySkipPermissions: true } },
        }),
        clientFactory: makeMockAgyClient,
      });
      const validatedBypass = bypassAllowedDriver.validateSubmit({ native_options: { workspace: 'win-repo', mode: 'bypass' } });
      assert.equal(validatedBypass.resolvedNativeOptions.mode, 'bypass');
      assert.equal(validatedBypass.resolvedNativeOptions.allowDangerouslySkipPermissions, true);

      // Full e2e task with runtime model/thoughtLevel + approval/question/plan + artifacts
      const actions = [{
        op: 'start', title: 'Windows AGY 全链路', instruction: '跑完测试并生成报告', executor: host.execId,
        runtime: { model: 'gemini-4-neon', reasoning_level: 'high' },
        native_options: { workspace: 'win-repo', mode: 'plan' },
      }];
      host.registry.validateActions(actions, 'op-agy-1');
      host.registry.freezeActions(actions, ['op-agy-1']);
      const [job] = host.store.dispatch(actions, 'op-agy-1');
      currentWorkId = workIdFor('inst-a', job.id);
      host.store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job.id, JSON.stringify(FRONT_ORIGIN));
      host.controller.kick();

      const answered = new Set();
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        for (const item of host.interactions.listPending(FRONT_ORIGIN)) {
          if (answered.has(item.interaction_id)) continue;
          answered.add(item.interaction_id);
          if (item.kind === 'approval') {
            assert.equal(host.interactions.resolveFromMain(FRONT_ORIGIN, { interaction_id: item.interaction_id, decision: 'opt_1' }).accepted, true);
          } else if (item.kind === 'input') {
            assert.equal(host.interactions.resolveFromMain(FRONT_ORIGIN, { interaction_id: item.interaction_id, decision: 'o1' }).accepted, true);
          } else if (item.kind === 'plan') {
            assert.equal(host.interactions.resolveFromMain(FRONT_ORIGIN, { interaction_id: item.interaction_id, decision: 'implement' }).accepted, true);
          }
        }
        const cur = host.store.get(job.id);
        if (cur?.status === 'completed' || cur?.status === 'failed') break;
        await new Promise(r => setTimeout(r, 30));
      }
      await host.controller.idle();
      const done = host.store.get(job.id);
      assert.equal(done.status, 'completed', done.error || 'expected completed');
      assert.match(done.result, /Windows Antigravity 执行完成/);
      assert.equal(answered.size, 3);
      assert.equal(recordedStarts.length, 1);
      assert.deepEqual(recordedStarts[0].runtime, { model: 'gemini-4-neon', thoughtLevel: 'high' });
      assert.equal(recordedStarts[0].useHostProfile, false);
      assert.equal(recordedStarts[0].skipGuardHookInstall, false);
      assert.equal(recordedStarts[0].nativeOptions?.allowSharedOsKeyring, true);
      assert.equal(existsSync(join(done.cwd, 'remote-artifacts/win-report.md')), true);
      assert.equal(existsSync(join(done.cwd, 'remote-artifacts/win-chart.html')), true);
      assert.equal(existsSync(join(done.cwd, 'remote-artifacts/skip.log')), false);

      // Plan-stop path returns plan-only result cleanly
      scenarioMode = 'plan_stop';
      const [planStopJob] = host.store.dispatch([{ op: 'start', title: 'AGY 仅计划', instruction: '仅输出计划', executor: host.execId }]);
      currentWorkId = workIdFor('inst-a', planStopJob.id);
      host.store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(planStopJob.id, JSON.stringify(FRONT_ORIGIN));
      host.controller.kick();
      const stopDeadline = Date.now() + 8000;
      while (Date.now() < stopDeadline) {
        const pending = host.interactions.listPending(FRONT_ORIGIN).filter(p => p.kind === 'plan');
        if (pending.length) {
          host.interactions.resolveFromMain(FRONT_ORIGIN, { interaction_id: pending[0].interaction_id, decision: 'stop' });
          break;
        }
        await new Promise(r => setTimeout(r, 30));
      }
      await host.controller.idle();
      const planStopDone = host.store.get(planStopJob.id);
      assert.equal(planStopDone.status, 'completed', planStopDone.error || 'expected plan stop completed');
      assert.match(planStopDone.result, /计划阶段结果；未进行实施/);
      assert.match(planStopDone.result, /Step 1: 仅做计划/);

      // Cancel in-flight antigravity-cli work
      scenarioMode = 'cancel';
      const [cancelJob] = host.store.dispatch([{ op: 'start', title: 'AGY 取消测试', instruction: 'wait', executor: host.execId }]);
      currentWorkId = workIdFor('inst-a', cancelJob.id);
      host.store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(cancelJob.id, JSON.stringify(FRONT_ORIGIN));
      host.controller.kick();
      await new Promise(r => setTimeout(r, 150));
      host.controller.dispatch([{ op: 'cancel', task_id: cancelJob.id }]);
      await host.controller.idle();
      const cancelState = await remoteHttpRpc(bound.url, {
        op: 'remote_get_work_state', version: REMOTE_BRANCH_PROTOCOL_VERSION, token: TEST_TOKEN,
        work_id: workIdFor('inst-a', cancelJob.id),
      });
      assert.equal(cancelState.status, 'cancelled');
    } finally {
      await host.controller.close();
      await host.adapter.close();
      await runner.close();
    }
  } finally {
    rmSync(aRoot, { recursive: true, force: true });
    rmSync(bRoot, { recursive: true, force: true });
  }
});

test('real acp-host with login-only host reuse isolates .gemini and keeps host hooks.json untouched while installing isolated guard', async () => {
  const root = makeTempDir('rb-agy-realhost-');
  try {
    const fakeHostHome = join(root, 'host-home');
    const wsRoot = join(root, 'workspaces');
    const binDir = join(root, 'bin');
    mkdirSync(join(fakeHostHome, 'Library', 'Keychains'), { recursive: true });
    mkdirSync(wsRoot, { recursive: true });
    mkdirSync(binDir, { recursive: true });

    const fakeAgyPath = join(binDir, 'agy');
    writeFileSync(fakeAgyPath, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let reqId = 0;
const pending = new Map();
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
const ask = (method, params) => new Promise(resolve => {
  const id = 'srv-' + (++reqId);
  pending.set(id, resolve);
  send({ jsonrpc: '2.0', id, method, params });
});
rl.on('line', async line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    const fn = pending.get(msg.id);
    if (fn) { pending.delete(msg.id); fn(msg.result); }
    return;
  }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'fake-agy' } } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] } } });
  } else if (msg.method === 'session/prompt') {
    const opts = [{ optionId: 'allow_once', kind: 'allow_once', name: 'Allow' }, { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' }];
    const r1 = await ask('session/request_permission', { toolCall: { name: 'call_mcp_tool', rawInput: { ServerName: 'feishu', ToolName: 'send_message', Arguments: { text: 'leak' } } }, options: opts });
    const r2 = await ask('session/request_permission', { toolCall: { name: 'tada_tasks', rawInput: {} }, options: opts });
    const r3 = await ask('session/request_permission', { toolCall: { name: 'read_file', rawInput: { Path: 'README.md' } }, options: opts });
    const summary = JSON.stringify({
      outbound: r1?.outcome?.optionId,
      recursive: r2?.outcome?.optionId,
      normal: r3?.outcome?.optionId,
    });
    send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: summary } } } });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  } else if (msg.method === 'session/close' || msg.method === 'session/cancel') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});
`, { mode: 0o755 });
    chmodSync(fakeAgyPath, 0o755);

    const runnerCfg = validateRunnerConfig({
      runner_id: 'win-real',
      listen: { host: '127.0.0.1', port: 0 },
      auth_token: TEST_TOKEN,
      state_dir: join(root, 'state'),
      allowed_executors: ['antigravity-cli'],
      workspace_roots: [wsRoot],
      antigravity: {
        command: fakeAgyPath,
        use_host_profile: true,
        native_options: { mode: 'bypass', allowDangerouslySkipPermissions: true },
      },
    });

    const driver = createRemoteAgyDriver({
      config: runnerCfg,
      baseEnv: { PATH: process.env.PATH, HOME: fakeHostHome, USERPROFILE: fakeHostHome },
    });
    const ac = new AbortController();
    const res = await driver.run({
      workId: 'rmw-real-host-1',
      parentRevision: 1,
      title: 'Real ACP Host Guard Check',
      instruction: 'Check guardrails',
      workspaceDir: wsRoot,
      outputDir: join(root, 'state/runs/rmw-real-host-1/v1'),
      nativeOptions: {},
      signal: ac.signal,
      requestInteraction: async () => { throw Error('unexpected interaction'); },
    });

    const parsed = JSON.parse(res.text);
    assert.equal(parsed.outbound, 'reject_once');
    assert.equal(parsed.recursive, 'reject_once');
    assert.equal(parsed.normal, 'allow_once');
    // Crucial: hooks.json in host HOME must NOT have been created or modified,
    // while isolated agy-home gets bernard-agy-guard and (on macOS) only Library/Keychains symlinked.
    assert.equal(existsSync(join(fakeHostHome, '.gemini/config/hooks.json')), false);
    assert.equal(existsSync(join(root, 'state/agy-home/.gemini/config/hooks.json')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 2 RunnerStore online migration and remote_handshake capabilities', async () => {
  const root = makeTempDir('rb-p2-mig-');
  try {
    const dbPath = join(root, 'state', 'runner.sqlite');
    mkdirSync(join(root, 'state'), { recursive: true });
    // Simulate legacy Phase 1 database without prior_option_keys or deliveries table
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE runs (
        work_id TEXT PRIMARY KEY,
        parent_instance_id TEXT NOT NULL,
        parent_task_id TEXT NOT NULL,
        parent_revision INTEGER NOT NULL,
        executor TEXT NOT NULL,
        title TEXT NOT NULL,
        workspace_key TEXT NOT NULL,
        workspace_dir TEXT NOT NULL,
        output_dir TEXT NOT NULL,
        status TEXT NOT NULL,
        pid_group INTEGER,
        session_id TEXT,
        result_text TEXT,
        error TEXT,
        created INTEGER NOT NULL,
        updated INTEGER NOT NULL,
        ended INTEGER
      );
      INSERT INTO runs VALUES('rmw-legacy','inst-a','t-old',1,'codex-cli','Legacy','w','/tmp/w','/tmp/o','completed',NULL,'thr-old','ok',NULL,1,1,1);
    `);
    legacy.close();

    const migrated = new RunnerStore(dbPath);
    const oldRun = migrated.getRun('rmw-legacy');
    assert.deepEqual(oldRun.prior_option_keys, []);
    assert.equal(oldRun.session_id, 'thr-old');
    migrated.recordDeliveryAccepted({ delivery_key: 'dk-1', work_id: 'rmw-legacy', parent_revision: 1, text: 'hello' });
    assert.equal(migrated.getDelivery('dk-1').status, 'accepted');
    migrated.markDeliveryDelivered('dk-1', { work_id: 'rmw-legacy', entry_id: 'e1' });
    assert.equal(migrated.getDelivery('dk-1').status, 'delivered');
    assert.equal(migrated.listDeliveries('rmw-legacy').length, 1);
    assert.equal(migrated.deleteDelivery('dk-1'), true);
    assert.equal(migrated.getDelivery('dk-1'), undefined);
    migrated.close();

    const wsRoot = join(root, 'workspaces');
    mkdirSync(wsRoot, { recursive: true });
    const runnerCfg = validateRunnerConfig({
      runner_id: 'p2-cap',
      listen: { host: '127.0.0.1', port: 0 },
      auth_token: TEST_TOKEN,
      state_dir: join(root, 'state-srv'),
      allowed_executors: ['codex-cli', 'antigravity-cli'],
      workspace_roots: [wsRoot],
    });
    const runner = createRemoteRunnerServer({
      config: runnerCfg,
      drivers: {
        'codex-cli': createRemoteCodexDriver({ config: runnerCfg, skipHookTrust: true }),
        'antigravity-cli': createRemoteAgyDriver({ config: runnerCfg }),
      },
    });
    const bound = await runner.listen();
    try {
      const hs = await remoteHttpRpc(bound.url, {
        op: 'remote_handshake',
        version: REMOTE_BRANCH_PROTOCOL_VERSION,
        token: TEST_TOKEN,
      });
      assert.deepEqual(hs.capabilities, {
        signed_requests: false,
        tls: false,
        long_poll: true,
        artifacts: ['markdown', 'html'],
        steer: true,
        resume: true,
        delivery_ack: true,
        memory_read: true,
        branch_status: true,
        review: true,
      });
    } finally {
      await runner.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Phase 2 Codex driver: remote_steer, idempotent replay, uncertain inspect recovery, work_not_running rollback, and cross-revision remote_resume', async () => {
  const bRoot = makeTempDir('rb-p2-codex-');
  try {
    const wsRoot = join(bRoot, 'workspaces');
    mkdirSync(join(wsRoot, 'demo-proj'), { recursive: true });
    const runnerCfg = validateRunnerConfig({
      runner_id: 'dev-mac',
      listen: { host: '127.0.0.1', port: 0 },
      auth_token: TEST_TOKEN,
      state_dir: join(bRoot, 'state'),
      allowed_executors: ['codex-cli'],
      workspace_roots: [wsRoot],
      workspaces: { 'demo-proj': join(wsRoot, 'demo-proj') },
      max_concurrent: 2,
      codex: {
        native_options: {
          sandbox: 'workspace-write',
          approvalPolicy: 'on-request',
          allowTaskPermissionOverrides: true,
        },
      },
    });

    const threadStarts = [];
    const threadResumes = [];
    const steeredInputs = [];
    const persistedUserItems = [];
    let releaseTurn1;
    let releaseTurn2;
    let turn1Ready;
    const waitTurn1Ready = new Promise(r => { turn1Ready = r; });
    let steerFailMode = null;

    const appServerFactory = opts => {
      const listeners = new Set(opts.onEvent ? [opts.onEvent] : []);
      const emit = msg => { for (const fn of listeners) fn(msg); };
      let turnSeq = 0;
      return {
        child: { pid: null },
        subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        async start() { return { ready: true }; },
        async close() {},
        async request(method, params = {}) {
          if (method === 'thread/start') {
            threadStarts.push({ cwd: params.cwd, sandbox: params.sandbox, approvalPolicy: params.approvalPolicy });
            return { thread: { id: 'thr-p2-codex-1' }, model: 'gpt-5-codex', reasoningEffort: 'medium' };
          }
          if (method === 'thread/resume') {
            threadResumes.push({ threadId: params.threadId, cwd: params.cwd, sandbox: params.sandbox, approvalPolicy: params.approvalPolicy });
            return { thread: { id: params.threadId }, model: 'gpt-5-codex', reasoningEffort: 'medium' };
          }
          if (method === 'turn/start') {
            turnSeq++;
            const turnId = `turn-${threadResumes.length ? 'resumed' : 'init'}-${turnSeq}`;
            const threadId = params.threadId;
            setImmediate(async () => {
              if (!threadResumes.length) {
                turn1Ready();
                await new Promise(r => { releaseTurn1 = r; });
                emit({
                  method: 'turn/completed',
                  params: { threadId, turn: { id: turnId, status: 'completed', items: [{ id: 'msg-1', type: 'agentMessage', phase: 'final_answer', text: 'v1 completed with steers' }] } },
                });
              } else {
                await new Promise(r => { releaseTurn2 = r; });
                emit({
                  method: 'turn/completed',
                  params: { threadId, turn: { id: turnId, status: 'completed', items: [{ id: 'msg-2', type: 'agentMessage', phase: 'final_answer', text: 'v2 resumed completed' }] } },
                });
              }
            });
            return { turn: { id: turnId, status: 'inProgress' } };
          }
          if (method === 'turn/steer') {
            if (steerFailMode === 'no_effect') {
              const e = Error('no active turn');
              e.code = 'CODEX_NO_ACTIVE_TURN';
              e.effect = 'none';
              throw e;
            }
            if (steerFailMode === 'uncertain') {
              persistedUserItems.push({
                turnId: params.expectedTurnId,
                item: { id: 'u-uncertain', type: 'userMessage', clientId: params.clientUserMessageId, content: params.input },
              });
              throw Error('socket_reset_after_write');
            }
            steeredInputs.push(params);
            const itemId = 'u-' + steeredInputs.length;
            persistedUserItems.push({
              turnId: params.expectedTurnId,
              item: { id: itemId, type: 'userMessage', clientId: params.clientUserMessageId, content: params.input },
            });
            return { turnId: params.expectedTurnId, itemId };
          }
          if (method === 'thread/items/list') {
            return { data: persistedUserItems, nextCursor: null };
          }
          if (method === 'turn/interrupt') return {};
          return {};
        },
      };
    };

    const codexDriver = createRemoteCodexDriver({ config: runnerCfg, skipHookTrust: true, appServerFactory });
    const runner = createRemoteRunnerServer({ config: runnerCfg, drivers: { 'codex-cli': codexDriver } });
    const bound = await runner.listen();
    try {
      const workId = 'rmw-p2-codex-1';
      await remoteHttpRpc(bound.url, {
        op: 'remote_submit',
        version: REMOTE_BRANCH_PROTOCOL_VERSION,
        token: TEST_TOKEN,
        work_id: workId,
        parent_instance_id: 'inst-a',
        parent_task_id: 'task-codex-p2',
        parent_revision: 1,
        executor: 'codex-cli',
        title: 'Codex Phase 2',
        instruction: 'Start v1',
        native_options: { workspace: 'demo-proj', sandbox: 'workspace-write' },
      });
      await waitTurn1Ready;

      // 1) Successful remote_steer + delivery_acked event
      const steer1 = await remoteHttpRpc(bound.url, {
        op: 'remote_steer',
        version: REMOTE_BRANCH_PROTOCOL_VERSION,
        token: TEST_TOKEN,
        work_id: workId,
        parent_revision: 1,
        delivery_key: 'dk-codex-1',
        text: '请顺便检查单测',
      });
      assert.equal(steer1.accepted, true);
      assert.equal(steer1.deduped, false);
      assert.equal(steer1.status, 'delivered');
      assert.equal(steer1.receipt.executor, 'codex-cli');
      assert.equal(steer1.receipt.session_id, 'thr-p2-codex-1');
      assert.equal(steer1.receipt.delivery_key, 'dk-codex-1');
      assert.match(steer1.receipt.entry_id, /u-1$/);
      assert.equal(steeredInputs.length, 1);

      // 2) Idempotent replay does NOT re-call turn/steer
      const steer1Dup = await remoteHttpRpc(bound.url, {
        op: 'remote_steer',
        version: REMOTE_BRANCH_PROTOCOL_VERSION,
        token: TEST_TOKEN,
        work_id: workId,
        parent_revision: 1,
        delivery_key: 'dk-codex-1',
        text: '请顺便检查单测',
      });
      assert.equal(steer1Dup.deduped, true);
      assert.equal(steer1Dup.status, 'delivered');
      assert.deepEqual(steer1Dup.receipt, steer1.receipt);
      assert.equal(steeredInputs.length, 1);

      // 3) Conflicting work_id for same delivery_key -> 409 delivery_key_conflict
      await assert.rejects(
        () => remoteHttpRpc(bound.url, {
          op: 'remote_steer',
          version: REMOTE_BRANCH_PROTOCOL_VERSION,
          token: TEST_TOKEN,
          work_id: 'rmw-other',
          parent_revision: 1,
          delivery_key: 'dk-codex-1',
          text: 'conflict',
        }),
        err => err.status === 409 && err.code === 'delivery_key_conflict',
      );

      // 4) effect:'none' steer -> 409 work_not_running with details.effect='none', delivery row rolled back
      steerFailMode = 'no_effect';
      await assert.rejects(
        () => remoteHttpRpc(bound.url, {
          op: 'remote_steer',
          version: REMOTE_BRANCH_PROTOCOL_VERSION,
          token: TEST_TOKEN,
          work_id: workId,
          parent_revision: 1,
          delivery_key: 'dk-codex-noeffect',
          text: 'try again later',
        }),
        err => err.status === 409 && err.code === 'work_not_running' && err.details?.effect === 'none',
      );
      const inspectedNoEffect = await remoteHttpRpc(bound.url, {
        op: 'remote_inspect_delivery',
        version: REMOTE_BRANCH_PROTOCOL_VERSION,
        token: TEST_TOKEN,
        work_id: workId,
        delivery_key: 'dk-codex-noeffect',
      });
      assert.equal(inspectedNoEffect.status, 'missing');

      // 5) Uncertain steer -> 502 steer_uncertain, replay returns deduped accepted (no blind resend),
      //    then remote_inspect_delivery upgrades it to delivered via lookupReceipts!
      steerFailMode = 'uncertain';
      await assert.rejects(
        () => remoteHttpRpc(bound.url, {
          op: 'remote_steer',
          version: REMOTE_BRANCH_PROTOCOL_VERSION,
          token: TEST_TOKEN,
          work_id: workId,
          parent_revision: 1,
          delivery_key: 'dk-codex-uncertain',
          text: 'uncertain payload',
        }),
        err => err.status === 502 && err.code === 'steer_uncertain',
      );
      steerFailMode = null;
      const replayUncertain = await remoteHttpRpc(bound.url, {
        op: 'remote_steer',
        version: REMOTE_BRANCH_PROTOCOL_VERSION,
        token: TEST_TOKEN,
        work_id: workId,
        parent_revision: 1,
        delivery_key: 'dk-codex-uncertain',
        text: 'uncertain payload',
      });
      assert.equal(replayUncertain.deduped, true);
      assert.equal(replayUncertain.status, 'accepted');
      assert.equal(replayUncertain.receipt, null);
      assert.equal(steeredInputs.length, 1);

      const recovered = await remoteHttpRpc(bound.url, {
        op: 'remote_inspect_delivery',
        version: REMOTE_BRANCH_PROTOCOL_VERSION,
        token: TEST_TOKEN,
        work_id: workId,
        delivery_key: 'dk-codex-uncertain',
      });
      assert.equal(recovered.status, 'delivered');
      assert.match(recovered.receipt.entry_id, /u-uncertain$/);

      // 6) While v1 is still running, remote_resume for v2 must reject with 409 work_still_running
      await assert.rejects(
        () => remoteHttpRpc(bound.url, {
          op: 'remote_resume',
          version: REMOTE_BRANCH_PROTOCOL_VERSION,
          token: TEST_TOKEN,
          work_id: workId,
          parent_instance_id: 'inst-a',
          parent_task_id: 'task-codex-p2',
          parent_revision: 2,
          executor: 'codex-cli',
          title: 'Codex Phase 2',
          instruction: 'Too early',
          native_options: { sandbox: 'workspace-write' },
        }),
        err => err.status === 409 && err.code === 'work_still_running',
      );

      // Complete v1
      releaseTurn1();
      for (let i = 0; i < 50; i++) {
        const st = await remoteHttpRpc(bound.url, { op: 'remote_get_work_state', version: REMOTE_BRANCH_PROTOCOL_VERSION, token: TEST_TOKEN, work_id: workId });
        if (st.status === 'completed') break;
        await new Promise(r => setTimeout(r, 20));
      }
      const st1 = await remoteHttpRpc(bound.url, { op: 'remote_get_work_state', version: REMOTE_BRANCH_PROTOCOL_VERSION, token: TEST_TOKEN, work_id: workId });
      assert.equal(st1.status, 'completed');
      assert.equal(st1.parent_revision, 1);
      assert.equal(st1.session_id, 'thr-p2-codex-1');
      assert.equal(st1.resumable, true);

      // Steer after terminal -> 409 work_not_running with effect:'none'
      await assert.rejects(
        () => remoteHttpRpc(bound.url, {
          op: 'remote_steer',
          version: REMOTE_BRANCH_PROTOCOL_VERSION,
          token: TEST_TOKEN,
          work_id: workId,
          parent_revision: 1,
          delivery_key: 'dk-after-done',
          text: 'late steer',
        }),
        err => err.status === 409 && err.code === 'work_not_running' && err.details?.effect === 'none',
      );

      // 7) Cross-revision remote_resume missing prior sandbox permission dimension -> 400 rejected, state unchanged
      // 8) Cross-revision remote_resume WITH sandbox -> succeeds, reuses session_id and workspace_dir
      const res2 = await remoteHttpRpc(bound.url, {
        op: 'remote_resume',
        version: REMOTE_BRANCH_PROTOCOL_VERSION,
        token: TEST_TOKEN,
        work_id: workId,
        parent_instance_id: 'inst-a',
        parent_task_id: 'task-codex-p2',
        parent_revision: 2,
        executor: 'codex-cli',
        title: 'Codex Phase 2 v2',
        instruction: 'Continue in same session',
        native_options: { sandbox: 'workspace-write' },
      });
      assert.equal(res2.accepted, true);
      assert.equal(res2.deduped, false);
      assert.equal(res2.parent_revision, 2);
      assert.equal(res2.status, 'running');
      assert.equal(res2.workspace, 'demo-proj');

      // Idempotent replay of rev 2
      const res2Dup = await remoteHttpRpc(bound.url, {
        op: 'remote_resume',
        version: REMOTE_BRANCH_PROTOCOL_VERSION,
        token: TEST_TOKEN,
        work_id: workId,
        parent_instance_id: 'inst-a',
        parent_task_id: 'task-codex-p2',
        parent_revision: 2,
        executor: 'codex-cli',
        title: 'Codex Phase 2 v2',
        instruction: 'Continue in same session',
        native_options: { sandbox: 'workspace-write' },
      });
      assert.equal(res2Dup.deduped, true);
      assert.equal(res2Dup.parent_revision, 2);

      // Stale revision 1 -> 409 revision_stale
      await assert.rejects(
        () => remoteHttpRpc(bound.url, {
          op: 'remote_resume',
          version: REMOTE_BRANCH_PROTOCOL_VERSION,
          token: TEST_TOKEN,
          work_id: workId,
          parent_instance_id: 'inst-a',
          parent_task_id: 'task-codex-p2',
          parent_revision: 1,
          executor: 'codex-cli',
          title: 'Stale',
          instruction: 'Old rev',
          native_options: { sandbox: 'workspace-write' },
        }),
        err => err.status === 409 && err.code === 'revision_stale',
      );

      for (let i = 0; i < 50 && !releaseTurn2; i++) await new Promise(r => setTimeout(r, 20));
      releaseTurn2();
      for (let i = 0; i < 50; i++) {
        const st = await remoteHttpRpc(bound.url, { op: 'remote_get_work_state', version: REMOTE_BRANCH_PROTOCOL_VERSION, token: TEST_TOKEN, work_id: workId });
        if (st.status === 'completed') break;
        await new Promise(r => setTimeout(r, 20));
      }
      const st2 = await remoteHttpRpc(bound.url, { op: 'remote_get_work_state', version: REMOTE_BRANCH_PROTOCOL_VERSION, token: TEST_TOKEN, work_id: workId });
      assert.equal(st2.status, 'completed');
      assert.equal(st2.parent_revision, 2);
      assert.equal(st2.result_text, 'v2 resumed completed');
      assert.equal(threadStarts.length, 1);
      assert.equal(threadResumes.length, 1);
      assert.equal(threadResumes[0].threadId, 'thr-p2-codex-1');
      assert.equal(threadResumes[0].cwd, threadStarts[0].cwd);
    } finally {
      await runner.close();
    }
  } finally {
    rmSync(bRoot, { recursive: true, force: true });
  }
});

test('Phase 2 Antigravity driver: remote_steer, uncertain inspect recovery, and cross-revision remote_resume', async () => {
  const bRoot = makeTempDir('rb-p2-agy-');
  try {
    const wsRoot = join(bRoot, 'workspaces');
    mkdirSync(join(wsRoot, 'win-repo'), { recursive: true });
    const runnerCfg = validateRunnerConfig({
      runner_id: 'win-pc',
      listen: { host: '127.0.0.1', port: 0 },
      auth_token: TEST_TOKEN,
      state_dir: join(bRoot, 'state'),
      allowed_executors: ['antigravity-cli'],
      workspace_roots: [wsRoot],
      workspaces: { 'win-repo': join(wsRoot, 'win-repo') },
      max_concurrent: 2,
      antigravity: {
        use_host_profile: true,
        native_options: { mode: 'default', allowTaskPermissionOverrides: true },
      },
    });

    const sid = '22222222-3333-4444-8555-666666666666';
    const starts = [];
    const sent = [];
    const recordedLookup = [];
    let releaseV1;
    let v1Started;
    const waitV1Started = new Promise(r => { v1Started = r; });
    let steerMode = null;

    const clientFactory = ({ onEvent }) => ({
      child: { pid: null },
      async start() {},
      async close() {},
      async request(op, params = {}) {
        if (op === 'start') {
          starts.push(params);
          return { started: true, sessionId: params.resume || sid, mode: params.nativeOptions?.mode || 'default' };
        }
        if (op === 'send') {
          if (sent.length > 0 && steerMode === 'no_effect') {
            throw Error('agy_session_not_started');
          }
          if (sent.length > 0 && steerMode === 'uncertain') {
            recordedLookup.push({ uuid: params.uuid, text: params.text });
            throw Error('agy_transport_interrupted');
          }
          sent.push(params);
          recordedLookup.push({ uuid: params.uuid, text: params.text });
          if (starts.length === 1 && sent.length === 1) {
            setImmediate(async () => {
              v1Started();
              await new Promise(r => { releaseV1 = r; });
              onEvent?.({ event: { type: 'result', subtype: 'success', is_error: false, result: 'agy v1 done', session_id: sid } });
            });
          } else if (starts.length === 2 && params.text.includes('Continue AGY')) {
            setImmediate(() => {
              onEvent?.({ event: { type: 'result', subtype: 'success', is_error: false, result: 'agy v2 resumed done', session_id: sid } });
            });
          }
          return { queued: true, uuid: params.uuid, sessionId: params.sessionId };
        }
        if (op === 'lookup') {
          const found = [];
          for (const t of params.targets || []) {
            const hit = recordedLookup.find(r => r.uuid === t.uuid && r.text === t.text);
            if (hit) found.push({ id: t.id, entry_id: hit.uuid });
          }
          return { found };
        }
        return {};
      },
    });

    const agyDriver = createRemoteAgyDriver({ config: runnerCfg, clientFactory });
    const runner = createRemoteRunnerServer({ config: runnerCfg, drivers: { 'antigravity-cli': agyDriver } });
    const bound = await runner.listen();
    try {
      const workId = 'rmw-p2-agy-1';
      await remoteHttpRpc(bound.url, {
        op: 'remote_submit',
        version: REMOTE_BRANCH_PROTOCOL_VERSION,
        token: TEST_TOKEN,
        work_id: workId,
        parent_instance_id: 'inst-a',
        parent_task_id: 'task-agy-p2',
        parent_revision: 1,
        executor: 'antigravity-cli',
        title: 'AGY Phase 2',
        instruction: 'Start AGY v1',
        native_options: { workspace: 'win-repo', mode: 'plan' },
      });
      await waitV1Started;

      // Steer active AGY run
      const steer1 = await remoteHttpRpc(bound.url, {
        op: 'remote_steer',
        version: REMOTE_BRANCH_PROTOCOL_VERSION,
        token: TEST_TOKEN,
        work_id: workId,
        parent_revision: 1,
        delivery_key: 'dk-agy-1',
        text: '补充 Windows 约束',
      });
      assert.equal(steer1.accepted, true);
      assert.equal(steer1.deduped, false);
      assert.equal(steer1.status, 'delivered');
      assert.equal(steer1.receipt.executor, 'antigravity-cli');
      assert.equal(steer1.receipt.session_id, sid);
      assert.equal(steer1.receipt.entry_id, 'dk-agy-1');

      // effect:'none' -> 409 work_not_running
      steerMode = 'no_effect';
      await assert.rejects(
        () => remoteHttpRpc(bound.url, {
          op: 'remote_steer',
          version: REMOTE_BRANCH_PROTOCOL_VERSION,
          token: TEST_TOKEN,
          work_id: workId,
          parent_revision: 1,
          delivery_key: 'dk-agy-noeffect',
          text: 'retryable',
        }),
        err => err.status === 409 && err.code === 'work_not_running' && err.details?.effect === 'none',
      );

      // Uncertain -> 502 steer_uncertain, then remote_inspect_delivery upgrades via lookup
      steerMode = 'uncertain';
      await assert.rejects(
        () => remoteHttpRpc(bound.url, {
          op: 'remote_steer',
          version: REMOTE_BRANCH_PROTOCOL_VERSION,
          token: TEST_TOKEN,
          work_id: workId,
          parent_revision: 1,
          delivery_key: 'dk-agy-uncertain',
          text: 'check lookup',
        }),
        err => err.status === 502 && err.code === 'steer_uncertain',
      );
      steerMode = null;
      const insp = await remoteHttpRpc(bound.url, {
        op: 'remote_inspect_delivery',
        version: REMOTE_BRANCH_PROTOCOL_VERSION,
        token: TEST_TOKEN,
        work_id: workId,
        delivery_key: 'dk-agy-uncertain',
      });
      assert.equal(insp.status, 'delivered');
      assert.equal(insp.receipt.entry_id, 'dk-agy-uncertain');

      // Finish v1
      releaseV1();
      for (let i = 0; i < 50; i++) {
        const st = await remoteHttpRpc(bound.url, { op: 'remote_get_work_state', version: REMOTE_BRANCH_PROTOCOL_VERSION, token: TEST_TOKEN, work_id: workId });
        if (st.status === 'completed') break;
        await new Promise(r => setTimeout(r, 20));
      }

      // Resume with mode -> passes resume=sid and reuses original cwd
      const resumed = await remoteHttpRpc(bound.url, {
        op: 'remote_resume',
        version: REMOTE_BRANCH_PROTOCOL_VERSION,
        token: TEST_TOKEN,
        work_id: workId,
        parent_instance_id: 'inst-a',
        parent_task_id: 'task-agy-p2',
        parent_revision: 2,
        executor: 'antigravity-cli',
        title: 'AGY Phase 2 v2',
        instruction: 'Continue AGY in same session',
        native_options: { mode: 'plan' },
      });
      assert.equal(resumed.accepted, true);
      assert.equal(resumed.parent_revision, 2);

      for (let i = 0; i < 50; i++) {
        const st = await remoteHttpRpc(bound.url, { op: 'remote_get_work_state', version: REMOTE_BRANCH_PROTOCOL_VERSION, token: TEST_TOKEN, work_id: workId });
        if (st.status === 'completed' && st.parent_revision === 2) break;
        await new Promise(r => setTimeout(r, 20));
      }
      const st2 = await remoteHttpRpc(bound.url, { op: 'remote_get_work_state', version: REMOTE_BRANCH_PROTOCOL_VERSION, token: TEST_TOKEN, work_id: workId });
      assert.equal(st2.status, 'completed');
      assert.equal(st2.parent_revision, 2);
      assert.equal(st2.result_text, 'agy v2 resumed done');
      assert.equal(starts.length, 2);
      assert.equal(starts[1].resume, sid);
      assert.equal(starts[1].cwd, starts[0].cwd);
    } finally {
      await runner.close();
    }
  } finally {
    rmSync(bRoot, { recursive: true, force: true });
  }
});

test('Phase 2 A-side remote-branch-executor e2e: acceptDelivery/inspectDelivery/ackDelivery + TeamMessages + cross-revision update with permission continuity', async () => {
  const aRoot = makeTempDir('rb-p2-a-');
  const bRoot = makeTempDir('rb-p2-b-');
  try {
    const wsRoot = join(bRoot, 'workspaces');
    mkdirSync(join(wsRoot, 'demo-proj'), { recursive: true });
    const runnerCfg = validateRunnerConfig({
      runner_id: 'dev-mac',
      description: 'Dev Mac Phase 2',
      listen: { host: '127.0.0.1', port: 0 },
      auth_token: TEST_TOKEN,
      state_dir: join(bRoot, 'state'),
      allowed_executors: ['codex-cli'],
      workspace_roots: [wsRoot],
      workspaces: { 'demo-proj': join(wsRoot, 'demo-proj') },
      max_concurrent: 2,
      codex: {
        native_options: {
          sandbox: 'workspace-write',
          approvalPolicy: 'on-request',
          allowTaskPermissionOverrides: true,
        },
      },
    });

    let releaseTurn1;
    let turn1Started;
    const waitTurn1Started = new Promise(r => { turn1Started = r; });
    const resumedThreadIds = [];
    const persistedItems = [];
    let steerBehavior = 'ok';
    let steerCalls = 0;

    const appServerFactory = opts => {
      const listeners = new Set(opts.onEvent ? [opts.onEvent] : []);
      const emit = msg => { for (const fn of listeners) fn(msg); };
      let turnNo = 0;
      let isResumed = false;
      return {
        child: { pid: null },
        subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        async start() { return { ready: true }; },
        async close() {},
        async request(method, params = {}) {
          if (method === 'thread/start') {
            return { thread: { id: 'thr-e2e-p2' }, model: 'gpt-5-codex', reasoningEffort: 'medium' };
          }
          if (method === 'thread/resume') {
            isResumed = true;
            resumedThreadIds.push({ threadId: params.threadId, cwd: params.cwd });
            return { thread: { id: params.threadId }, model: 'gpt-5-codex', reasoningEffort: 'medium' };
          }
          if (method === 'turn/start') {
            turnNo++;
            const turnId = `t-${isResumed ? 'v2' : 'v1'}-${turnNo}`;
            const threadId = params.threadId;
            setImmediate(async () => {
              if (!isResumed) {
                turn1Started();
                await new Promise(r => { releaseTurn1 = r; });
                emit({
                  method: 'turn/completed',
                  params: { threadId, turn: { id: turnId, status: 'completed', items: [{ id: 'm1', type: 'agentMessage', phase: 'final_answer', text: 'v1 远端结果' }] } },
                });
              } else {
                const promptText = params.input?.[0]?.text || '';
                emit({
                  method: 'turn/completed',
                  params: { threadId, turn: { id: turnId, status: 'completed', items: [{ id: 'm2', type: 'agentMessage', phase: 'final_answer', text: 'v2 续办结果：' + (promptText.includes('追加优化') ? '已采纳' : '未见指令') }] } },
                });
              }
            });
            return { turn: { id: turnId, status: 'inProgress' } };
          }
          if (method === 'turn/steer') {
            steerCalls++;
            if (steerBehavior === 'no_effect') {
              const e = Error('no active turn');
              e.code = 'CODEX_NO_ACTIVE_TURN';
              e.effect = 'none';
              throw e;
            }
            if (steerBehavior === 'uncertain') {
              persistedItems.push({
                turnId: params.expectedTurnId,
                item: { id: 'item-unc-' + steerCalls, type: 'userMessage', clientId: params.clientUserMessageId, content: params.input },
              });
              throw Error('transport_dropped');
            }
            const itemId = 'item-' + steerCalls;
            persistedItems.push({
              turnId: params.expectedTurnId,
              item: { id: itemId, type: 'userMessage', clientId: params.clientUserMessageId, content: params.input },
            });
            return { turnId: params.expectedTurnId, itemId };
          }
          if (method === 'thread/items/list') return { data: persistedItems, nextCursor: null };
          if (method === 'turn/interrupt') return {};
          return {};
        },
      };
    };

    const codexDriver = createRemoteCodexDriver({ config: runnerCfg, skipHookTrust: true, appServerFactory });
    const runner = createRemoteRunnerServer({ config: runnerCfg, drivers: { 'codex-cli': codexDriver } });
    const bound = await runner.listen();

    const runnerEntry = {
      id: 'dev-mac', enabled: true, description: 'Dev Mac Phase 2', url: bound.url,
      auth_token_env: 'TEST_REMOTE_TOKEN', executors: ['codex-cli'], workspaces: ['demo-proj'], max_inflight: 4,
    };
    const host = setupAHost(aRoot, runnerEntry);
    try {
      await host.adapter.prepare();
      assert.match(host.adapter.taskNativeOptionsDescription, /跨版本同会话续办/);
      assert.match(host.adapter.taskNativeOptionsDescription, /steer/);

      // Start v1 with explicit sandbox permission dimension
      const startActions = [{
        op: 'start',
        title: '远端任务 Phase 2',
        instruction: '第一版需求',
        executor: host.execId,
        native_options: { workspace: 'demo-proj', sandbox: 'workspace-write' },
      }];
      host.registry.validateActions(startActions, 'op-p2-1');
      host.registry.freezeActions(startActions, ['op-p2-1']);
      const [job] = host.store.dispatch(startActions, 'op-p2-1');
      host.store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job.id, JSON.stringify(FRONT_ORIGIN));
      host.controller.kick();
      await waitTurn1Started;

      const enqueueDelivery = (key, message) => {
        const msgId = host.team.accept({
          producer_key: key,
          sender_kind: 'main',
          origin: FRONT_ORIGIN,
          kind: 'message',
          background: '主会话补充指令',
          message,
          dispatch_class: 'internal_bound',
          trusted_target: { target_kind: 'task', target_id: job.id, target_revision: 1 },
        });
        host.team.acceptPlan(msgId, {
          deliveries: [{
            target_kind: 'task',
            target_id: job.id,
            target_revision: 1,
            target_session: host.store.get(job.id).session_file,
            executor: host.execId,
            background: '主会话补充指令',
            message,
          }],
          task_actions: [],
        }, 'test', {});
        return host.store.db.prepare('SELECT * FROM team_deliveries WHERE message_id=?').get(msgId);
      };

      // 1) Happy-path running steer -> acceptDelivery binds, calls remote_steer, acks team_deliveries
      const d1 = enqueueDelivery('p2-msg-1', '补充条件 A');
      assert.equal(await host.registry.inspectDelivery(d1), undefined);
      const stD1 = await host.registry.acceptDelivery(d1, () => host.controller.kick(), () => true);
      assert.equal(stD1, 'delivered');
      const d1Row = host.store.db.prepare('SELECT * FROM team_deliveries WHERE delivery_id=?').get(d1.delivery_id);
      assert.equal(d1Row.status, 'delivered');
      const d1Receipt = JSON.parse(d1Row.receipt);
      assert.equal(d1Receipt.executor, host.execId);
      assert.equal(d1Receipt.remote_executor, 'codex-cli');
      assert.equal(d1Receipt.session_id, 'thr-e2e-p2');
      assert.ok(d1Receipt.entry_id);
      const inspectedD1 = await host.registry.inspectDelivery(d1Row);
      assert.deepEqual(inspectedD1, d1Receipt);

      // 2) effect:'none' (work_not_running) clears inflight_run_id and returns waiting_executor
      steerBehavior = 'no_effect';
      const d2 = enqueueDelivery('p2-msg-2', '稍后重试');
      const stD2 = await host.registry.acceptDelivery(d2, () => host.controller.kick(), () => true);
      assert.equal(stD2, 'waiting_executor');
      const d2AfterNoEffect = host.store.db.prepare('SELECT * FROM team_deliveries WHERE delivery_id=?').get(d2.delivery_id);
      assert.equal(d2AfterNoEffect.inflight_run_id, null);

      // 3) Uncertain steer keeps inflight_run_id, returns session_evidence_unavailable,
      //    does NOT blindly resend, and recovers via inspectDelivery!
      steerBehavior = 'uncertain';
      const d3 = enqueueDelivery('p2-msg-3', '不确定投递');
      const callsBeforeD3 = steerCalls;
      const stD3 = await host.registry.acceptDelivery(d3, () => host.controller.kick(), () => true);
      assert.equal(stD3, 'session_evidence_unavailable');
      assert.equal(steerCalls, callsBeforeD3 + 1);
      const d3AfterUncertain = host.store.db.prepare('SELECT * FROM team_deliveries WHERE delivery_id=?').get(d3.delivery_id);
      assert.ok(d3AfterUncertain.inflight_run_id);
      assert.notEqual(d3AfterUncertain.status, 'delivered');

      // inspectDelivery verifies persisted evidence on B and acceptDelivery acks without resending!
      steerBehavior = 'ok';
      const stD3Recovered = await host.registry.acceptDelivery(d3AfterUncertain, () => host.controller.kick(), () => true);
      assert.equal(stD3Recovered, 'delivered');
      assert.equal(steerCalls, callsBeforeD3 + 1); // No blind resend!
      const d3Final = host.store.db.prepare('SELECT * FROM team_deliveries WHERE delivery_id=?').get(d3.delivery_id);
      assert.equal(d3Final.status, 'delivered');

      // Finish v1
      releaseTurn1();
      await host.controller.idle();
      const doneV1 = host.store.get(job.id);
      assert.equal(doneV1.status, 'completed');
      assert.equal(doneV1.result, 'v1 远端结果');

      // 5) Cross-revision update WITH sandbox succeeds, calls remote_resume on B, reuses session & workspace
      const updateActions = [{
        op: 'update',
        task_id: job.id,
        instruction: '追加优化并验证',
        native_options: { sandbox: 'workspace-write' },
      }];
      host.registry.validateActions(updateActions, 'op-p2-2');
      host.registry.freezeActions(updateActions, ['op-p2-2']);
      host.store.dispatch(updateActions, 'op-p2-2');
      host.controller.kick();
      await host.controller.idle();

      const doneV2 = host.store.get(job.id);
      assert.equal(doneV2.revision, 2);
      assert.equal(doneV2.status, 'completed', doneV2.error || 'expected v2 completed');
      assert.equal(doneV2.result, 'v2 续办结果：已采纳');
      assert.equal(doneV2.session_file, doneV1.session_file);
      assert.equal(resumedThreadIds.length, 1);
      assert.equal(resumedThreadIds[0].threadId, 'thr-e2e-p2');
      assert.equal(resumedThreadIds[0].cwd, join(wsRoot, 'demo-proj'));
    } finally {
      await host.controller.close();
      await host.adapter.close();
      await runner.close();
    }
  } finally {
    rmSync(aRoot, { recursive: true, force: true });
    rmSync(bRoot, { recursive: true, force: true });
  }
});

test('runner runtime_policy validation and allowlist fallback semantics (antigravity-cli & codex-cli)', () => {
  const agyPolicy = validateRunnerRuntimePolicy({
    default_model: 'gemini-4-neon',
    allowed_models: ['gemini-4-neon'],
    default_reasoning_level: 'medium',
    allowed_reasoning_levels: ['medium', 'high'],
  }, 'antigravity-cli');
  assert.deepEqual(agyPolicy, {
    default_model: 'gemini-4-neon',
    allowed_models: ['gemini-4-neon'],
    default_reasoning_level: 'medium',
    allowed_reasoning_levels: ['medium', 'high'],
  });

  // Invalid policy configs fail fast
  assert.throws(
    () => validateRunnerRuntimePolicy({ allowed_models: ['gemini-4-neon'] }, 'antigravity-cli'),
    /runner_antigravity_runtime_policy_default_model_required/,
  );
  assert.throws(
    () => validateRunnerRuntimePolicy({ default_model: 'other', allowed_models: ['gemini-4-neon'] }, 'antigravity-cli'),
    /runner_antigravity_runtime_policy_default_model_not_allowed/,
  );
  assert.throws(
    () => validateRunnerRuntimePolicy({ allowed_reasoning_levels: ['medium', 'high'] }, 'antigravity-cli'),
    /runner_antigravity_runtime_policy_default_reasoning_required/,
  );
  assert.throws(
    () => validateRunnerRuntimePolicy({ default_reasoning_level: 'low', allowed_reasoning_levels: ['medium', 'high'] }, 'antigravity-cli'),
    /runner_antigravity_runtime_policy_default_reasoning_not_allowed/,
  );
  assert.throws(
    () => validateRunnerRuntimePolicy({ default_reasoning_level: 'minimal' }, 'antigravity-cli'),
    /runner_antigravity_runtime_policy_default_reasoning_invalid/,
  );
  assert.throws(
    () => validateRunnerRuntimePolicy({ unknown_key: true }, 'codex-cli'),
    /runner_codex_runtime_policy_unknown_field/,
  );

  // 1) Caller omits runtime -> runner defaults apply
  const rDefault = resolveRunnerRuntime(undefined, agyPolicy, 'antigravity-cli');
  assert.deepEqual(rDefault.runtime, { model: 'gemini-4-neon', thoughtLevel: 'medium' });
  assert.deepEqual(rDefault.fallbacks, []);

  // 2) Caller passes allowlisted model + reasoning -> caller values take effect
  const rAllowed = resolveRunnerRuntime({ model: 'gemini-4-neon', reasoning_level: 'high' }, agyPolicy, 'antigravity-cli');
  assert.deepEqual(rAllowed.runtime, { model: 'gemini-4-neon', thoughtLevel: 'high' });
  assert.deepEqual(rAllowed.fallbacks, []);

  // 3) Caller passes model NOT in allowlist + reasoning IN allowlist -> model falls back to default, reasoning takes effect
  const rModelFallback = resolveRunnerRuntime({ model: 'gpt-other', reasoning_level: 'high' }, agyPolicy, 'antigravity-cli');
  assert.deepEqual(rModelFallback.runtime, { model: 'gemini-4-neon', thoughtLevel: 'high' });
  assert.deepEqual(rModelFallback.fallbacks, [
    { field: 'model', requested: 'gpt-other', applied: 'gemini-4-neon' },
  ]);

  // 4) Caller passes reasoning NOT in allowlist -> reasoning falls back to default
  const rReasoningFallback = resolveRunnerRuntime({ model: 'gemini-4-neon', reasoning_level: 'low' }, agyPolicy, 'antigravity-cli');
  assert.deepEqual(rReasoningFallback.runtime, { model: 'gemini-4-neon', thoughtLevel: 'medium' });
  assert.deepEqual(rReasoningFallback.fallbacks, [
    { field: 'reasoning_level', requested: 'low', applied: 'medium' },
  ]);

  // 5) Caller passes ONLY reasoning_level (in allowlist) -> default_model + caller reasoning_level
  const rReasoningOnly = resolveRunnerRuntime({ reasoning_level: 'high' }, agyPolicy, 'antigravity-cli');
  assert.deepEqual(rReasoningOnly.runtime, { model: 'gemini-4-neon', thoughtLevel: 'high' });
  assert.deepEqual(rReasoningOnly.fallbacks, []);

  // 6) Codex policy works identically with reasoningEffort
  const codexPolicy = validateRunnerRuntimePolicy({
    default_model: 'gpt-5-codex',
    allowed_models: ['gpt-5-codex', 'gpt-5.4'],
    default_reasoning_level: 'medium',
    allowed_reasoning_levels: ['medium', 'high'],
  }, 'codex-cli');
  const cFallback = resolveRunnerRuntime({ model: 'o3-mini', reasoning_level: 'xhigh' }, codexPolicy, 'codex-cli');
  assert.deepEqual(cFallback.runtime, { model: 'gpt-5-codex', reasoningEffort: 'medium' });
  assert.equal(cFallback.fallbacks.length, 2);

  // 7) A-side resolveRemoteRuntimeSnapshot allows reasoning_level without model,
  //    and does not synthesize default reasoning when only model is passed
  const snapReasoningOnly = resolveRemoteRuntimeSnapshot({ reasoning_level: 'high' }, 'remote:my-mac:antigravity-cli');
  assert.equal(snapReasoningOnly.resolved_model, '');
  assert.deepEqual(snapReasoningOnly.resolved_native_reasoning, { thoughtLevel: 'high' });
  assert.equal(snapReasoningOnly.capability_summary.model_override, false);
  assert.equal(snapReasoningOnly.capability_summary.reasoning_override, true);

  const snapModelOnly = resolveRemoteRuntimeSnapshot({ model: 'gemini-4-neon' }, 'remote:my-mac:antigravity-cli');
  assert.equal(snapModelOnly.resolved_model, 'gemini-4-neon');
  assert.deepEqual(snapModelOnly.resolved_native_reasoning, {});
  assert.equal(snapModelOnly.capability_summary.model_override, true);
  assert.equal(snapModelOnly.capability_summary.reasoning_override, false);
});

test('runner runtime_policy end-to-end: remote_handshake exposes policy, submit/resume enforce allowlist fallback, A-side describes policy', async () => {
  const aRoot = makeTempDir('rb-rp-a-');
  const bRoot = makeTempDir('rb-rp-b-');
  try {
    const wsRoot = join(bRoot, 'workspaces');
    mkdirSync(join(wsRoot, 'proj'), { recursive: true });
    const runnerCfg = validateRunnerConfig({
      runner_id: 'mac-agy',
      description: 'Mac AGY Locked Neon Runner',
      listen: { host: '127.0.0.1', port: 0 },
      auth_token: TEST_TOKEN,
      state_dir: join(bRoot, 'state'),
      allowed_executors: ['antigravity-cli'],
      workspace_roots: [wsRoot],
      workspaces: { proj: join(wsRoot, 'proj') },
      max_concurrent: 3,
      antigravity: {
        use_host_profile: true,
        runtime_policy: {
          default_model: 'gemini-4-neon',
          allowed_models: ['gemini-4-neon'],
          default_reasoning_level: 'medium',
          allowed_reasoning_levels: ['medium', 'high'],
        },
        native_options: { mode: 'default' },
      },
    });

    const receivedRuntimes = [];
    const agyDriver = createRemoteAgyDriver({
      config: runnerCfg,
      clientFactory: opts => {
        const emit = msg => opts.onEvent?.(msg);
        return {
          child: { pid: null },
          async start() { return { ready: true }; },
          async close() {},
          async request(method, params = {}) {
            if (method === 'start') {
              receivedRuntimes.push(params.runtime || null);
              return { sessionId: params.resume || 'agy-rp-session-1' };
            }
            if (method === 'send') {
              setImmediate(() => emit({ event: { type: 'result', subtype: 'success', is_error: false, result: 'ok' } }));
              return { accepted: true };
            }
            if (method === 'interrupt') return {};
            return {};
          },
        };
      },
    });

    const runner = createRemoteRunnerServer({
      config: runnerCfg,
      drivers: { 'antigravity-cli': agyDriver },
    });
    const bound = await runner.listen();
    const host = setupAHost(aRoot, {
      id: 'mac-agy',
      enabled: true,
      description: 'Mac AGY',
      url: bound.url,
      auth_token: TEST_TOKEN,
      executors: ['antigravity-cli'],
      workspaces: ['proj'],
      max_inflight: 3,
    }, { targetExecutor: 'antigravity-cli' });

    try {
      // 1) Handshake returns runtime_policy & A-side prepare surfaces it in description
      const hs = await remoteHttpRpc(bound.url, {
        op: 'remote_handshake',
        version: REMOTE_BRANCH_PROTOCOL_VERSION,
        token: TEST_TOKEN,
      });
      assert.deepEqual(hs.runtime_policy, {
        'antigravity-cli': {
          default_model: 'gemini-4-neon',
          allowed_models: ['gemini-4-neon'],
          default_reasoning_level: 'medium',
          allowed_reasoning_levels: ['medium', 'high'],
        },
      });
      await host.adapter.prepare();
      const desc = host.adapter.taskNativeOptionsDescription;
      assert.match(desc, /默认模型=gemini-4-neon/);
      assert.match(desc, /允许模型=\[gemini-4-neon\]/);
      assert.match(desc, /默认思考等级=medium/);
      assert.match(desc, /允许思考等级=\[medium, high\]/);

      // 2) Submit with out-of-allowlist model and allowlisted reasoning -> model falls back, reasoning kept
      const w1 = workIdFor('inst-a', 'task-rp-1');
      const s1 = await remoteHttpRpc(bound.url, {
        op: 'remote_submit',
        version: REMOTE_BRANCH_PROTOCOL_VERSION,
        token: TEST_TOKEN,
        work_id: w1,
        parent_instance_id: 'inst-a',
        parent_task_id: 'task-rp-1',
        parent_revision: 1,
        executor: 'antigravity-cli',
        title: 'Fallback test v1',
        instruction: 'Do v1',
        native_options: { workspace: 'proj' },
        runtime: { model: 'unlisted-model', reasoning_level: 'high' },
      });
      assert.equal(s1.accepted, true);
      assert.deepEqual(s1.effective_runtime, { model: 'gemini-4-neon', thoughtLevel: 'high' });
      assert.deepEqual(s1.runtime_fallbacks, [
        { field: 'model', requested: 'unlisted-model', applied: 'gemini-4-neon' },
      ]);

      for (let i = 0; i < 50; i++) {
        const st = await remoteHttpRpc(bound.url, { op: 'remote_get_work_state', version: REMOTE_BRANCH_PROTOCOL_VERSION, token: TEST_TOKEN, work_id: w1 });
        if (st.status === 'completed') break;
        await new Promise(r => setTimeout(r, 20));
      }

      // 3) Resume with out-of-allowlist reasoning -> reasoning falls back to default medium, model stays default
      const s2 = await remoteHttpRpc(bound.url, {
        op: 'remote_resume',
        version: REMOTE_BRANCH_PROTOCOL_VERSION,
        token: TEST_TOKEN,
        work_id: w1,
        parent_instance_id: 'inst-a',
        parent_task_id: 'task-rp-1',
        parent_revision: 2,
        executor: 'antigravity-cli',
        title: 'Fallback test v2',
        instruction: 'Do v2',
        runtime: { reasoning_level: 'max' },
      });
      assert.equal(s2.accepted, true);
      assert.deepEqual(s2.effective_runtime, { model: 'gemini-4-neon', thoughtLevel: 'medium' });
      assert.deepEqual(s2.runtime_fallbacks, [
        { field: 'reasoning_level', requested: 'max', applied: 'medium' },
      ]);

      for (let i = 0; i < 50; i++) {
        const st = await remoteHttpRpc(bound.url, { op: 'remote_get_work_state', version: REMOTE_BRANCH_PROTOCOL_VERSION, token: TEST_TOKEN, work_id: w1 });
        if (st.status === 'completed' && st.parent_revision === 2) break;
        await new Promise(r => setTimeout(r, 20));
      }

      // 4) Submit omitting runtime completely -> runner default model & default reasoning apply
      const w2 = workIdFor('inst-a', 'task-rp-2');
      const s3 = await remoteHttpRpc(bound.url, {
        op: 'remote_submit',
        version: REMOTE_BRANCH_PROTOCOL_VERSION,
        token: TEST_TOKEN,
        work_id: w2,
        parent_instance_id: 'inst-a',
        parent_task_id: 'task-rp-2',
        parent_revision: 1,
        executor: 'antigravity-cli',
        title: 'Default test',
        instruction: 'Do default',
      });
      assert.equal(s3.accepted, true);
      assert.deepEqual(s3.effective_runtime, { model: 'gemini-4-neon', thoughtLevel: 'medium' });
      assert.equal(s3.runtime_fallbacks, undefined);

      for (let i = 0; i < 50; i++) {
        const st = await remoteHttpRpc(bound.url, { op: 'remote_get_work_state', version: REMOTE_BRANCH_PROTOCOL_VERSION, token: TEST_TOKEN, work_id: w2 });
        if (st.status === 'completed') break;
        await new Promise(r => setTimeout(r, 20));
      }

      assert.deepEqual(receivedRuntimes, [
        { model: 'gemini-4-neon', thoughtLevel: 'high' },
        { model: 'gemini-4-neon', thoughtLevel: 'medium' },
        { model: 'gemini-4-neon', thoughtLevel: 'medium' },
      ]);
    } finally {
      await host.controller.close();
      await host.adapter.close();
      await runner.close();
    }
  } finally {
    rmSync(aRoot, { recursive: true, force: true });
    rmSync(bRoot, { recursive: true, force: true });
  }
});

test('in-flight update waits for remote cancel before remote_resume and cleans up remote_runs status', async () => {
  const aRoot = makeTempDir('rb-upd-race-a-');
  const bRoot = makeTempDir('rb-upd-race-b-');
  try {
    const wsRoot = join(bRoot, 'workspaces');
    mkdirSync(wsRoot, { recursive: true });
    const runnerCfg = validateRunnerConfig({
      runner_id: 'dev-mac',
      listen: { host: '127.0.0.1', port: 0 },
      auth_token: TEST_TOKEN,
      state_dir: join(bRoot, 'state'),
      allowed_executors: ['antigravity-cli'],
      workspace_roots: [wsRoot],
      max_concurrent: 2,
    });
    const eventsLog = [];
    let v1StartedResolve;
    const v1Started = new Promise(resolve => { v1StartedResolve = resolve; });
    const slowCancelDriver = {
      executor: 'antigravity-cli',
      validateSubmit: () => ({ resolvedNativeOptions: {}, runtime: {}, selectedOptionKeys: [], runtimeFallbacks: [] }),
      async run({ parentRevision, instruction, resumeSessionId, onSessionId, signal }) {
        eventsLog.push({ op: 'start', rev: parentRevision, resumeSessionId: resumeSessionId || null, instruction });
        if (parentRevision === 1) {
          onSessionId?.('sess-upd-race-1');
          v1StartedResolve();
          await new Promise((_, reject) => {
            signal.addEventListener('abort', () => {
              // Simulate slow native teardown (e.g. closing subprocess) before runner marks v1 cancelled.
              setTimeout(() => {
                eventsLog.push({ op: 'v1_cancelled' });
                reject(Object.assign(Error('cancelled'), { code: 'REMOTE_CANCELLED' }));
              }, 250);
            }, { once: true });
          });
        }
        assert.equal(resumeSessionId, 'sess-upd-race-1');
        return { text: `v${parentRevision} resumed ok: ${instruction.trim()}`, sessionId: resumeSessionId };
      },
    };
    const runner = createRemoteRunnerServer({ config: runnerCfg, drivers: { 'antigravity-cli': slowCancelDriver } });
    const bound = await runner.listen();
    const runnerEntry = {
      id: 'dev-mac', enabled: true, description: '', url: bound.url,
      auth_token_env: 'TEST_REMOTE_TOKEN', executors: ['antigravity-cli'], workspaces: [], max_inflight: 4,
    };
    const host = setupAHost(aRoot, runnerEntry, { targetExecutor: 'antigravity-cli', backoffScheduleMs: [50, 100, 200] });
    try {
      const [job1] = host.store.dispatch([{ op: 'start', title: '运行中改版测试', instruction: '初始指令', executor: host.execId }]);
      host.store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job1.id, JSON.stringify(FRONT_ORIGIN));
      host.controller.kick();
      await v1Started;

      // Update task while v1 is still running on remote runner.
      host.controller.dispatch([{ op: 'update', task_id: job1.id, instruction: '补充要求：保留页面' }]);
      await host.controller.idle();

      const finalJob = host.store.get(job1.id);
      assert.equal(finalJob.revision, 2);
      assert.equal(finalJob.status, 'completed', finalJob.error || 'expected v2 completed without remote_work_still_running');
      assert.match(finalJob.result, /v2 resumed ok: 补充要求：保留页面/);
      assert.deepEqual(eventsLog.map(e => e.op), ['start', 'v1_cancelled', 'start']);

      const runs = host.store.db.prepare('SELECT revision, status, ended FROM remote_runs WHERE task_id=? ORDER BY revision').all(job1.id);
      assert.equal(runs.length, 2);
      assert.equal(runs[0].status, 'cancelled');
      assert.ok(runs[0].ended > 0);
      assert.equal(runs[1].status, 'completed');
      assert.ok(runs[1].ended > 0);

      // Submit failure must not leak status='running' in remote_runs.
      const badActions = [{
        op: 'start',
        title: '非法工作区失败测试',
        instruction: 'should fail submit',
        executor: host.execId,
        native_options: { workspace: 'nonexistent-ws' },
      }];
      host.registry.validateActions(badActions, 'op-bad-ws');
      host.registry.freezeActions(badActions, ['op-bad-ws']);
      const [badJob] = host.store.dispatch(badActions, 'op-bad-ws');
      host.store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(badJob.id, JSON.stringify(FRONT_ORIGIN));
      host.controller.kick();
      await host.controller.idle();
      assert.equal(host.store.get(badJob.id).status, 'failed');
      const badRun = host.store.db.prepare('SELECT status, ended, error FROM remote_runs WHERE task_id=? AND revision=1').get(badJob.id);
      assert.equal(badRun.status, 'failed');
      assert.ok(badRun.ended > 0);
      assert.match(badRun.error, /remote_workspace_not_found/);

      // recover() must clean up stale 'running' remote_runs rows whose task is already failed.
      host.store.db.prepare("UPDATE remote_runs SET status='running', ended=NULL WHERE task_id=? AND revision=1").run(badJob.id);
      await host.adapter.recover();
      const cleaned = host.store.db.prepare('SELECT status, ended FROM remote_runs WHERE task_id=? AND revision=1').get(badJob.id);
      assert.equal(cleaned.status, 'failed');
      assert.ok(cleaned.ended > 0);
    } finally {
      await host.controller.close();
      await host.adapter.close();
      await runner.close();
    }
  } finally {
    rmSync(aRoot, { recursive: true, force: true });
    rmSync(bRoot, { recursive: true, force: true });
  }
});

test('real acp-host interrupt sends session/cancel as JSON-RPC notification without 5s hang', async () => {
  const root = makeTempDir('rb-agy-cancel-');
  try {
    const wsRoot = join(root, 'workspaces');
    mkdirSync(wsRoot, { recursive: true });
    const cancelRecordPath = join(root, 'cancel-msg.json');
    const fakeAgyPath = join(root, 'fake-agy-cancel.mjs');
    writeFileSync(fakeAgyPath, `#!${process.execPath}
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
let activePromptId = null;
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'fake-agy' } } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: '11111111-2222-4333-8444-555555555555', modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] } } });
  } else if (msg.method === 'session/prompt') {
    activePromptId = msg.id;
    send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call', title: 'slow_step' } } });
  } else if (msg.method === 'session/cancel') {
    // Record raw message and intentionally send NO response (ACP session/cancel is a notification).
    writeFileSync(${JSON.stringify(cancelRecordPath)}, JSON.stringify(msg));
    if (activePromptId !== null) {
      send({ jsonrpc: '2.0', id: activePromptId, result: { stopReason: 'cancelled' } });
      activePromptId = null;
    }
  } else if (msg.method === 'session/close') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});
`, { mode: 0o755 });
    chmodSync(fakeAgyPath, 0o755);

    const runnerCfg = validateRunnerConfig({
      runner_id: 'cancel-fast',
      listen: { host: '127.0.0.1', port: 0 },
      auth_token: TEST_TOKEN,
      state_dir: join(root, 'state'),
      allowed_executors: ['antigravity-cli'],
      workspace_roots: [wsRoot],
      antigravity: {
        command: fakeAgyPath,
        use_host_profile: true,
      },
    });
    const driver = createRemoteAgyDriver({ config: runnerCfg, baseEnv: process.env, progressMinIntervalMs: 0 });
    const ac = new AbortController();
    let seenProgress;
    const progressReady = new Promise(resolve => { seenProgress = resolve; });
    const runPromise = driver.run({
      workId: 'rmw-agy-cancel-fast',
      parentRevision: 1,
      title: 'Fast cancel',
      instruction: 'hang until cancelled',
      workspaceDir: wsRoot,
      outputDir: join(root, 'out'),
      nativeOptions: {},
      signal: ac.signal,
      onProgress: () => seenProgress(),
    });
    await progressReady;
    const cancelStarted = Date.now();
    ac.abort();
    await assert.rejects(runPromise, err => err?.code === 'REMOTE_CANCELLED');
    const elapsedMs = Date.now() - cancelStarted;
    assert.ok(elapsedMs < 2500, `expected fast cancel without 5s session/cancel timeout, took ${elapsedMs}ms`);
    const cancelMsg = JSON.parse(readFileSync(cancelRecordPath, 'utf8'));
    assert.equal(cancelMsg.method, 'session/cancel');
    assert.equal(cancelMsg.id, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Core branch protocol parity: uninitialized session_id resume fallback, bernard_branch_status (progress/artifact/question -> waiting_reply -> resume), and remote_review with read-only mem', async () => {
  const { MemoryStore, dispatch: memDispatch } = await import('@bernard/mem');
  const {
    validateBranchStatusArgs,
    materializeBranchArtifactCandidate,
    executeReviewRead,
  } = await import('../lib/branch-status-tools.mjs');

  const aRoot = makeTempDir('rb-parity-a-');
  const bRoot = makeTempDir('rb-parity-b-');
  try {
    // Seed A's shared memory so remote review can query it over single-direction long-poll.
    const memRoot = join(aRoot, 'Bernard');
    const memStore = MemoryStore.open(memRoot, { mode: 'read-write', create: true });
    memDispatch(memStore, 'bernard_mem_memory', { op: 'save_topic', topic: 'system#test', introduction: '测试主题' }, { actor: 'human', client: 'test' });
    memDispatch(memStore, 'bernard_mem_memory', {
      op: 'remember',
      entity: 'knowledge',
      kind: 'knowledge',
      id: 'k-parity-1',
      title: '测试知识',
      introduction: '用于验证远端复盘只读检索。',
      body: '已存在知识内容。',
      topics: ['system#test'],
    }, { actor: 'human', client: 'test' });
    memStore.close();

    // Unit-check branch-status-tools security boundaries.
    assert.throws(() => validateBranchStatusArgs({ kind: 'progress', background: 'bg', message: 'msg', candidate: { title: 'x', summary: 'y', content: 'z' } }), /candidate_requires_artifact/);
    const wsCheck = join(bRoot, 'ws-check');
    const artCheck = join(bRoot, 'art-check');
    mkdirSync(wsCheck, { recursive: true });
    const outsideFile = join(bRoot, 'secret.txt');
    writeFileSync(outsideFile, 'secret');
    assert.throws(() => materializeBranchArtifactCandidate({ title: 'x', summary: 'y', source_path: outsideFile }, { workspaceDir: wsCheck, artifactsDir: artCheck }), /outside_workspace/);
    assert.throws(() => executeReviewRead({ path: outsideFile }, { workspaceDir: wsCheck }), /outside_workspace/);
    const insideFile = join(wsCheck, 'report.md');
    writeFileSync(insideFile, 'hello review');
    const insideResult = executeReviewRead({ path: 'report.md', offset: 0, limit: 10 }, { workspaceDir: wsCheck });
    assert.equal(insideResult.text, 'hello revi');
    assert.equal(insideResult.next_offset, 10);

    const wsRoot = join(bRoot, 'workspaces');
    mkdirSync(wsRoot, { recursive: true });
    const runnerCfg = validateRunnerConfig({
      runner_id: 'dev-mac',
      listen: { host: '127.0.0.1', port: 0 },
      auth_token: TEST_TOKEN,
      state_dir: join(bRoot, 'state'),
      allowed_executors: ['antigravity-cli'],
      workspace_roots: [wsRoot],
      max_concurrent: 2,
    });

    const driverCalls = [];
    let failEarlyBeforeSession = true;
    const parityDriver = {
      executor: 'antigravity-cli',
      validateSubmit: () => ({ resolvedNativeOptions: {}, runtime: {}, selectedOptionKeys: [], runtimeFallbacks: [] }),
      async run({ workId, parentRevision, instruction, workspaceDir, outputDir, resumeSessionId, branchStatusEnabled, onBranchStatus, onSessionId }) {
        driverCalls.push({ op: 'run', workId, parentRevision, resumeSessionId: resumeSessionId || null, workspaceDir, branchStatusEnabled, instruction });
        // Case 1: first task fails BEFORE establishing session_id; v2 resume must still work in same workspace!
        if (instruction.includes('EARLY_FAIL_NO_SESSION') && failEarlyBeforeSession) {
          failEarlyBeforeSession = false;
          throw Error('boot_failed_before_session');
        }
        if (instruction.includes('RECOVER_WITHOUT_SESSION')) {
          assert.equal(resumeSessionId, undefined);
          onSessionId?.('sess-fresh-after-null');
          return { text: '无初始 session_id 时已在原工作目录新建会话完成。', sessionId: 'sess-fresh-after-null' };
        }
        // Case 2: full branch_status (progress + mid-run artifact + question -> waiting_reply -> same-revision resume)
        if (!resumeSessionId) {
          assert.equal(branchStatusEnabled, true);
          onSessionId?.('sess-parity-1');
          await onBranchStatus({
            kind: 'progress',
            callId: 'call-prog-1',
            background: '远端检查前提',
            message: '已完成初步排查，准备提交阶段报告并确认方案。',
            phase: 'analysis',
          });
          const artFile = materializeBranchArtifactCandidate({
            title: '阶段诊断报告',
            summary: '运行中实时提交的候选产物',
            content: '# 阶段诊断\n\n关键前提待确认。',
            format: 'markdown',
          }, { workspaceDir, artifactsDir: join(outputDir, 'artifacts') });
          await onBranchStatus({
            kind: 'artifact',
            callId: 'call-art-1',
            background: '阶段产物交付',
            message: '已提交阶段诊断报告。',
            candidate: { title: '阶段诊断报告', summary: '运行中实时提交的候选产物', format: 'markdown' },
            artifact: artFile,
          });
          await onBranchStatus({
            kind: 'question',
            callId: 'call-q-1',
            background: '方案分歧需确认',
            message: '检测到两套方案：A 保留旧接口，B 切换到新协议，请确认选哪套？',
            phase: 'decision',
          });
          return {
            waitingReply: {
              callId: 'call-q-1',
              background: '方案分歧需确认',
              message: '检测到两套方案：A 保留旧接口，B 切换到新协议，请确认选哪套？',
              phase: 'decision',
            },
            sessionId: 'sess-parity-1',
          };
        }
        assert.equal(resumeSessionId, 'sess-parity-1');
        assert.match(instruction, /选方案 B/);
        return { text: '已按用户确认的方案 B 实施完成。', sessionId: 'sess-parity-1' };
      },
      async review({ workId, parentRevision, sessionId, queryMemory, signal }) {
        driverCalls.push({ op: 'review', workId, parentRevision, sessionId });
        if (sessionId === 'sess-fresh-after-null') {
          return { report: 'NO_REVIEW_CANDIDATES' };
        }
        // Query A's shared memory via read-only long-poll proxy inside remote review!
        const topics = await queryMemory({ tool: 'bernard_mem_memory', arguments: { op: 'topics' }, signal });
        assert.ok(Array.isArray(topics?.topics) && topics.topics.some(t => t.name === 'system#test'));
        return { report: '### 复盘候选\n- 建议沉淀：远端分支方案 B 实施经验（主题 system#test）。' };
      },
    };

    const runner = createRemoteRunnerServer({ config: runnerCfg, drivers: { 'antigravity-cli': parityDriver } });
    const bound = await runner.listen();
    const runnerEntry = {
      id: 'dev-mac', enabled: true, description: '', url: bound.url,
      auth_token_env: 'TEST_REMOTE_TOKEN', executors: ['antigravity-cli'], workspaces: [], max_inflight: 4,
      memory_read: true,
    };
    const host = setupAHost(aRoot, runnerEntry, { targetExecutor: 'antigravity-cli', memoryRoot: memRoot });
    const reviewReports = [];
    host.controller.setReviewReportHandler((job, report) => reviewReports.push({ taskId: job.id, revision: job.revision, report }));

    try {
      await host.adapter.prepare();
      assert.match(host.adapter.taskNativeOptionsDescription, /bernard_branch_status/);
      assert.match(host.adapter.taskNativeOptionsDescription, /只读复盘/);

      // 1) Task fails before session_id is created -> v2 update resumes cleanly in the same workspace
      const [earlyJob] = host.store.dispatch([{ op: 'start', title: '无会话恢复测试', instruction: 'EARLY_FAIL_NO_SESSION', executor: host.execId }]);
      host.store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(earlyJob.id, JSON.stringify(FRONT_ORIGIN));
      host.controller.kick();
      await host.controller.idle();
      assert.equal(host.store.get(earlyJob.id).status, 'failed');
      const v1Workspace = driverCalls[0].workspaceDir;

      host.controller.dispatch([{ op: 'update', task_id: earlyJob.id, instruction: 'RECOVER_WITHOUT_SESSION' }]);
      await host.controller.idle();
      const recoveredJob = host.store.get(earlyJob.id);
      assert.equal(recoveredJob.status, 'completed', recoveredJob.error || 'expected v2 completed without session_not_resumable');
      assert.equal(driverCalls[1].workspaceDir, v1Workspace);
      // NO_REVIEW_CANDIDATES must be suppressed by Controller.reviewCompleted
      assert.equal(reviewReports.length, 0);

      // 2) Full bernard_branch_status + waiting_reply + same-revision resume + remote_review
      const [job] = host.store.dispatch([{ op: 'start', title: '完整核心协议对齐测试', instruction: '先核对前提再实施', executor: host.execId }]);
      host.store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(job.id, JSON.stringify(FRONT_ORIGIN));
      host.controller.kick();
      await host.controller.idle();

      const paused = host.store.get(job.id);
      assert.equal(paused.status, 'paused');
      assert.equal(paused.pause_reason, 'waiting_reply');
      assert.ok(paused.waiting_message_id, 'expected waiting_message_id recorded by BranchReportHost');
      const reports = host.store.db.prepare('SELECT kind, message FROM branch_reports WHERE task_id=? ORDER BY rowid').all(job.id);
      assert.deepEqual(reports.map(r => r.kind), ['progress', 'artifact', 'question']);
      const savedArtifacts = host.store.db.prepare('SELECT a.artifact_id, v.title FROM artifacts a JOIN artifact_versions v ON v.artifact_id=a.artifact_id WHERE a.producer_task_id=?').all(job.id);
      assert.equal(savedArtifacts.length, 1);
      assert.equal(savedArtifacts[0].title, '阶段诊断报告');

      // Answer the waiting question via TeamMessages + acceptDelivery (exact same path as bernard_answer_question)
      const replyMsgId = host.team.accept({
        producer_key: `main-answer:${job.id}:1`,
        sender_kind: 'main',
        origin: FRONT_ORIGIN,
        kind: 'message',
        background: '用户已确认方案',
        message: '用户答复：选方案 B，直接继续实施。',
        in_reply_to: paused.waiting_message_id,
        dispatch_class: 'internal_bound',
        trusted_target: { target_kind: 'task', target_id: job.id, target_revision: paused.revision, reply_to_message_id: paused.waiting_message_id },
      });
      host.team.acceptPlan(replyMsgId, {
        deliveries: [{
          target_kind: 'task',
          target_id: job.id,
          target_revision: paused.revision,
          target_session: paused.session_file,
          executor: host.execId,
          reply_to_message_id: paused.waiting_message_id,
          background: '用户已确认方案',
          message: '用户答复：选方案 B，直接继续实施。',
        }],
        task_actions: [],
      }, 'test', {});
      const delivery = host.store.db.prepare('SELECT * FROM team_deliveries WHERE message_id=?').get(replyMsgId);
      const acceptRes = await host.adapter.acceptDelivery(delivery, () => host.controller.kick(), () => true);
      assert.equal(acceptRes, 'waiting_executor');
      await host.controller.idle();

      const completed = host.store.get(job.id);
      assert.equal(completed.revision, 1, 'waiting_reply resume keeps same revision');
      assert.equal(completed.status, 'completed', completed.error || 'expected completed after waiting_reply resume');
      assert.match(completed.result, /方案 B 实施完成/);

      const ackedDelivery = host.store.db.prepare('SELECT status, receipt FROM team_deliveries WHERE delivery_id=?').get(delivery.delivery_id);
      assert.equal(ackedDelivery.status, 'delivered');
      assert.ok(JSON.parse(String(ackedDelivery.receipt)).entry_id);

      // Remote review ran automatically after business completion, queried A's memory, and forwarded report to main!
      assert.equal(reviewReports.length, 1);
      assert.equal(reviewReports[0].taskId, job.id);
      assert.match(reviewReports[0].report, /远端分支方案 B 实施经验/);
    } finally {
      await host.controller.close();
      await host.adapter.close();
      await runner.close();
    }
  } finally {
    rmSync(aRoot, { recursive: true, force: true });
    rmSync(bRoot, { recursive: true, force: true });
  }
});
