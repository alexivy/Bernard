import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskStore } from '../../../core/agent/src/store.ts';
import { Controller } from '../../../core/agent/src/controller.ts';
import { installOriginTables } from '../../../core/agent/runtime/task-origins.ts';
import { createAdmissionSchema } from '../../../core/agent/runtime/admission-store.ts';
import { ExecutorRegistry } from '../../../core/agent/runtime/executors.ts';
import { BranchReportHost } from '../../../core/agent/runtime/branch-reports.ts';
import { NativeInteractions } from '../../../core/agent/runtime/native-interactions.ts';
import {
  REMOTE_BRANCH_PROTOCOL_VERSION,
  formatRemoteExecutorId,
  parseRemoteExecutorId,
  remoteHttpRpc,
  resolveWorkspaceDir,
  validateRunnerConfig,
  workIdFor,
} from '../lib/protocol.mjs';
import { RunnerStore } from '../lib/runner-store.mjs';
import { createRemoteRunnerServer } from '../lib/runner-server.mjs';
import { createRemoteCodexDriver } from '../lib/codex-driver.mjs';
import { createRemoteBranchExecutor } from '../lib/remote-branch-executor.mjs';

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
  mkdirSync(join(aRoot, 'config'), { recursive: true, mode: 0o700 });
  mkdirSync(join(aRoot, '.bernard/agent'), { recursive: true, mode: 0o700 });
  const store = new TaskStore(join(aRoot, '.bernard/agent/tasks.sqlite'), aRoot, join(aRoot, 'branch'));
  installOriginTables(store);
  createAdmissionSchema(store.db);
  const config = { cwd: aRoot, stateRoot: join(aRoot, '.bernard/agent/pi'), workspaceRoot: join(aRoot, 'branch') };
  const reportHost = new BranchReportHost(store, config);
  const interactions = new NativeInteractions(store, join(aRoot, '.bernard/agent'));
  const notices = [];
  interactions.setNotifier(notice => { notices.push(notice); }, origin => origin);
  const execId = formatRemoteExecutorId(runnerEntry.id, 'codex-cli');
  const adapter = createRemoteBranchExecutor({
    entry: runnerEntry,
    targetExecutor: 'codex-cli',
    store,
    config,
    reportHost,
    interactions,
    parentInstanceId: 'inst-a',
    env: { TEST_REMOTE_TOKEN: TEST_TOKEN },
    pollWaitMs: 400,
    ...extraOpts,
  });
  const registry = new ExecutorRegistry(store, { default_executor: execId, allowed_branch_executors: [execId] });
  registry.register(execId, adapter);
  reportHost.setContextResolver(job => registry.messageContext(job));
  interactions.setContextResolver(job => registry.messageContext(job));
  const controller = new Controller(store, registry.factory, 2);
  return { store, config, reportHost, interactions, notices, adapter, registry, controller, execId };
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
