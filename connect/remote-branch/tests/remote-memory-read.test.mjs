import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore, dispatch } from '@bernard/mem';
import { TaskStore } from '../../../core/agent/src/store.ts';
import { Controller } from '../../../core/agent/src/controller.ts';
import { BranchReportHost } from '../../../core/agent/runtime/branch-reports.ts';
import { createAdmissionSchema } from '../../../core/agent/runtime/admission-store.ts';
import { installBranchNotices } from '../../../core/agent/runtime/branch-notices.ts';
import {
  REMOTE_BRANCH_PROTOCOL_VERSION,
  remoteHttpRpc,
  validateRemoteRunnersConfig,
  validateRunnerConfig,
} from '../lib/protocol.mjs';
import { createRemoteRunnerServer } from '../lib/runner-server.mjs';
import { createRemoteBranchExecutor } from '../lib/remote-branch-executor.mjs';
import { MemToolCache } from '../lib/mem-tool-cache.mjs';

const TEST_TOKEN = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const FRONT_ORIGIN = { role: 'front', channel: 'webchat:bernard', project: '/tmp/test-project' };

function seedMemory(root) {
  const store = MemoryStore.open(root, { mode: 'read-write', create: true });
  dispatch(store, 'bernard_mem_memory', { op: 'save_topic', topic: 'work#remote', introduction: '远端测试知识标签' });
  dispatch(store, 'bernard_mem_memory', {
    op: 'remember', entity: 'knowledge', kind: 'knowledge', id: 'k-remote',
    title: '远端知识', introduction: '供远端读取的知识', body: 'REMOTE_KNOWLEDGE_BODY', topics: ['work#remote'],
  });
  dispatch(store, 'bernard_mem_memory', {
    op: 'remember', entity: 'matter', id: 'm-remote',
    title: '远端事项', introduction: '关联事项', body: 'REMOTE_MATTER_BODY', status: 'processing', topics: ['work#remote'],
  });
  dispatch(store, 'bernard_mem_memory', {
    op: 'remember', entity: 'tool', id: 't-remote', type: 'script',
    title: '远端工具', introduction: '版本化缓存测试脚本', body: '用法说明 v1', topics: ['work#remote'],
    verification: 'verified', files: [{ path: 'run.sh', content: 'echo v1\n', executable: true }],
  });
  store.close();
}

function createHost(root, entry, memoryRoot, extra = {}) {
  const stateRoot = join(root, 'state');
  const workRoot = join(root, 'work');
  mkdirSync(stateRoot, { recursive: true });
  mkdirSync(workRoot, { recursive: true });
  const store = new TaskStore(join(stateRoot, 'tasks.sqlite'), root, workRoot);
  createAdmissionSchema(store.db);
  installBranchNotices(store.db);
  const config = { cwd: root, stateRoot, workRoot, maxConcurrent: 2 };
  const reportHost = new BranchReportHost(store, config);
  const adapter = createRemoteBranchExecutor({
    entry,
    targetExecutor: 'codex-cli',
    store,
    config,
    reportHost,
    parentInstanceId: 'inst-mem-test',
    memoryRoot,
    pollWaitMs: 2500,
    ...extra,
  });
  const controller = new Controller(store, job => adapter.factory(job), 2);
  return { store, controller, adapter, execId: `remote:${entry.id}:codex-cli` };
}

test('validateRemoteRunnersConfig defaults memory_read to false and validates boolean', () => {
  const base = {
    runners: [{
      id: 'dev-box',
      url: 'http://127.0.0.1:9870',
      auth_token: TEST_TOKEN,
      executors: ['codex-cli'],
    }],
  };
  assert.equal(validateRemoteRunnersConfig(base)[0].memory_read, false);
  assert.equal(validateRemoteRunnersConfig({ runners: [{ ...base.runners[0], memory_read: true }] })[0].memory_read, true);
  assert.throws(() => validateRemoteRunnersConfig({ runners: [{ ...base.runners[0], memory_read: 'yes' }] }), /memory_read_invalid/);
});

test('plain remote-branch read-only mem proxy works over single-direction long-poll with versioned tool cache', async () => {
  const aRoot = mkdtempSync(join(tmpdir(), 'rb-mem-a-'));
  const bRoot = mkdtempSync(join(tmpdir(), 'rb-mem-b-'));
  const memoryRoot = join(aRoot, 'Bernard');
  const wsRoot = join(bRoot, 'ws');
  mkdirSync(wsRoot, { recursive: true });
  seedMemory(memoryRoot);

  const rpcLog = [];
  const rawRpc = async (url, body, opts) => {
    const res = await remoteHttpRpc(url, body, opts);
    if (body.op === 'remote_reply_mem_query') {
      rpcLog.push({
        query_id: body.query_id,
        ok: body.ok,
        not_modified: body.not_modified === true,
        revision: body.revision ?? body.value?.revision,
      });
    }
    return res;
  };

  let runCount = 0;
  const driverObserved = [];
  const fakeDriver = {
    executor: 'codex-cli',
    validateSubmit: () => ({ resolvedNativeOptions: {}, runtime: undefined, selectedOptionKeys: [] }),
    async run({ memoryRead, queryMemory }) {
      const idx = ++runCount;
      if (!memoryRead?.enabled) {
        driverObserved.push({ idx, enabled: false, hasQueryFn: typeof queryMemory === 'function' });
        return { text: 'NO_MEM_DONE', sessionId: `sid-${idx}` };
      }
      assert.equal(memoryRead.prompt.includes(memoryRoot), false, 'remote prompt must not leak A host path');
      assert.ok(memoryRead.prompt.includes('远程只读代理'));

      const topics = await queryMemory({ tool: 'bernard_mem_memory', arguments: { op: 'topics' } });
      const kRead = await queryMemory({ tool: 'bernard_mem_memory', arguments: { op: 'read', entity: 'knowledge', id: 'k-remote' } });
      const mRead = await queryMemory({ tool: 'bernard_mem_memory', arguments: { op: 'read', entity: 'matter', id: 'm-remote' } });
      const revs = await queryMemory({ tool: 'bernard_mem_memory', arguments: { op: 'revisions', entity: 'knowledge', id: 'k-remote' } });

      // Tool read #1 (meta + file) and #2 (same file again in same run -> zero-RTT hit)
      const toolMeta = await queryMemory({ tool: 'bernard_mem_memory', arguments: { op: 'read', entity: 'tool', id: 't-remote' } });
      assert.equal('directory' in toolMeta, false, 'remote tool metadata must omit A local directory');
      const file1 = await queryMemory({ tool: 'bernard_mem_memory', arguments: { op: 'read', entity: 'tool', id: 't-remote', file: 'run.sh' } });
      const file2 = await queryMemory({ tool: 'bernard_mem_memory', arguments: { op: 'read', entity: 'tool', id: 't-remote', file: 'run.sh' } });

      // Write op must fail with MEMORY_READ_ONLY
      let writeErr;
      try {
        await queryMemory({ tool: 'bernard_mem_memory', arguments: { op: 'remember', entity: 'knowledge', kind: 'knowledge', id: 'bad', title: 'X', introduction: 'X', body: 'X', topics: ['work#remote'] } });
      } catch (err) {
        writeErr = err;
      }

      driverObserved.push({
        idx,
        enabled: true,
        topics: topics.topics.map(t => t.name),
        kBody: kRead.body,
        mBody: mRead.body,
        revs: revs.revisions.length,
        toolRev: toolMeta.revision,
        file1Body: file1.body,
        file1Cache: file1._cache?.status || 'miss',
        file2Body: file2.body,
        file2Cache: file2._cache?.status || 'miss',
        writeErrCode: writeErr?.code,
      });
      return { text: `MEM_RUN_${idx}_OK`, sessionId: `sid-${idx}` };
    },
  };

  const runnerCfg = validateRunnerConfig({
    runner_id: 'dev-mac',
    listen: { host: '127.0.0.1', port: 0 },
    auth_token: TEST_TOKEN,
    state_dir: join(bRoot, 'runner-state'),
    allowed_executors: ['codex-cli'],
    workspace_roots: [wsRoot],
  });
  const runner = createRemoteRunnerServer({
    config: runnerCfg,
    drivers: { 'codex-cli': fakeDriver },
  });
  const bound = await runner.listen();

  try {
    // 1) Default memory_read: false -> B never gets queryMemory
    const hostOff = createHost(join(aRoot, 'off'), {
      id: 'dev-mac', enabled: true, description: '', url: bound.url, auth_token: TEST_TOKEN,
      executors: ['codex-cli'], workspaces: [], max_inflight: 4, memory_read: false,
    }, memoryRoot, { rpc: rawRpc });
    try {
      const [j0] = hostOff.store.dispatch([{ op: 'start', title: '关闭记忆测试', instruction: 'run', executor: hostOff.execId }]);
      hostOff.store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(j0.id, JSON.stringify(FRONT_ORIGIN));
      hostOff.controller.kick();
      await hostOff.controller.idle();
      assert.equal(hostOff.store.get(j0.id).status, 'completed');
      assert.deepEqual(driverObserved[0], { idx: 1, enabled: false, hasQueryFn: false });
    } finally {
      await hostOff.controller.close();
      await hostOff.adapter.close();
    }

    // 2) memory_read: true -> Run #1 (cache miss -> populate -> in-run hit), Run #2 (304 revalidated), Run #3 (after rev 2 update -> refreshed)
    const hostOn = createHost(join(aRoot, 'on'), {
      id: 'dev-mac', enabled: true, description: '', url: bound.url, auth_token: TEST_TOKEN,
      executors: ['codex-cli'], workspaces: [], max_inflight: 4, memory_read: true,
    }, memoryRoot, { rpc: rawRpc });
    try {
      // Run #1: cold cache
      const [j1] = hostOn.store.dispatch([{ op: 'start', title: '首次远程读记忆', instruction: 'read 1', executor: hostOn.execId }]);
      hostOn.store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(j1.id, JSON.stringify(FRONT_ORIGIN));
      hostOn.controller.kick();
      await hostOn.controller.idle();
      assert.equal(hostOn.store.get(j1.id).status, 'completed');

      const obs1 = driverObserved[1];
      assert.equal(obs1.enabled, true);
      assert.deepEqual(obs1.topics, ['work#remote']);
      assert.equal(obs1.kBody, 'REMOTE_KNOWLEDGE_BODY');
      assert.equal(obs1.mBody, 'REMOTE_MATTER_BODY');
      assert.equal(obs1.revs, 1);
      assert.equal(obs1.toolRev, 1);
      assert.equal(obs1.file1Body, 'echo v1\n');
      assert.equal(obs1.file1Cache, 'miss');
      assert.equal(obs1.file2Body, 'echo v1\n');
      assert.equal(obs1.file2Cache, 'hit');
      assert.equal(obs1.writeErrCode, 'MEMORY_READ_ONLY');

      // Run #2: new task on same runner -> cached tool revalidated via lightweight not_modified (304)
      const repliesBeforeRun2 = rpcLog.length;
      const [j2] = hostOn.store.dispatch([{ op: 'start', title: '复用工具缓存', instruction: 'read 2', executor: hostOn.execId }]);
      hostOn.store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(j2.id, JSON.stringify(FRONT_ORIGIN));
      hostOn.controller.kick();
      await hostOn.controller.idle();
      assert.equal(hostOn.store.get(j2.id).status, 'completed');

      const obs2 = driverObserved[2];
      assert.equal(obs2.file1Body, 'echo v1\n');
      // Meta was revalidated (not_modified), which verified rev 1 for this run, so file1 was a zero-RTT local hit!
      assert.equal(obs2.file1Cache, 'hit');
      assert.equal(obs2.file2Cache, 'hit');
      const run2Replies = rpcLog.slice(repliesBeforeRun2);
      assert.ok(run2Replies.some(r => r.not_modified === true && r.revision === 1), 'expected lightweight not_modified reply for cached tool');

      // Update tool on A to revision 2
      const rw = MemoryStore.open(memoryRoot, { mode: 'read-write' });
      dispatch(rw, 'bernard_mem_memory', {
        op: 'remember', entity: 'tool', id: 't-remote', type: 'script',
        title: '远端工具', introduction: '版本化缓存测试脚本', body: '用法说明 v2', topics: ['work#remote'],
        verification: 'verified', files: [{ path: 'run.sh', content: 'echo v2\n', executable: true }],
      });
      rw.close();

      // Run #3: A detects cached_revision 1 != current revision 2 -> refreshes cache to r2
      const [j3] = hostOn.store.dispatch([{ op: 'start', title: '工具升级刷新缓存', instruction: 'read 3', executor: hostOn.execId }]);
      hostOn.store.db.prepare('INSERT INTO task_origins VALUES(?,?)').run(j3.id, JSON.stringify(FRONT_ORIGIN));
      hostOn.controller.kick();
      await hostOn.controller.idle();
      assert.equal(hostOn.store.get(j3.id).status, 'completed');

      const obs3 = driverObserved[3];
      assert.equal(obs3.toolRev, 2);
      assert.equal(obs3.file1Body, 'echo v2\n');
      assert.equal(obs3.file1Cache, 'miss');
      assert.equal(obs3.file2Body, 'echo v2\n');
      assert.equal(obs3.file2Cache, 'hit');
    } finally {
      await hostOn.controller.close();
      await hostOn.adapter.close();
    }
  } finally {
    await runner.close();
    rmSync(aRoot, { recursive: true, force: true });
    rmSync(bRoot, { recursive: true, force: true });
  }
});

test('MemToolCache prunes older revisions and enforces total quota', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mem-tool-cache-'));
  try {
    const cache = new MemToolCache(dir, { maxTotalBytes: 2048 });
    cache.put('inst-1', 'tool-a', 1, 'a.txt', 0, { id: 'tool-a', revision: 1, body: 'x'.repeat(800) });
    assert.equal(cache.latestRevision('inst-1', 'tool-a'), 1);
    assert.ok(cache.get('inst-1', 'tool-a', 1, 'a.txt', 0));

    // Upgrading tool-a to revision 2 prunes r1
    cache.put('inst-1', 'tool-a', 2, 'a.txt', 0, { id: 'tool-a', revision: 2, body: 'y'.repeat(800) });
    assert.equal(cache.latestRevision('inst-1', 'tool-a'), 2);
    assert.equal(cache.get('inst-1', 'tool-a', 1, 'a.txt', 0), null);
    assert.equal(existsSync(cache.revisionDir('inst-1', 'tool-a', 1)), false);

    // Adding large entries for tool-b & tool-c evicts oldest tool-a under 2048-byte quota
    cache.put('inst-1', 'tool-b', 1, 'b.txt', 0, { id: 'tool-b', revision: 1, body: 'b'.repeat(1200) });
    cache.put('inst-1', 'tool-c', 1, 'c.txt', 0, { id: 'tool-c', revision: 1, body: 'c'.repeat(1200) });
    assert.equal(cache.latestRevision('inst-1', 'tool-a'), null);
    assert.equal(cache.latestRevision('inst-1', 'tool-c'), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
