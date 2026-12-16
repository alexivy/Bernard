import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryStore, READ_ONLY_MEMORY_OPS, assemblePrompt, dispatch } from '@bernard/mem';
import { validateCodexTaskNativeOptions, taskNativeOptionsDescription as codexTaskNativeOptionsDescription } from '../../codex/plugins/bernard-codex/lib/native-options.mjs';
import { validateAgyTaskNativeOptions, taskNativeOptionsDescription as agyTaskNativeOptionsDescription } from '../../antigravity-cli/lib/native-options.mjs';
import { recordBranchActivity } from '../../../core/agent/runtime/display-events.ts';
import {
  bindNativeExecutorOptions,
  getBoundNativeExecutorOptions,
  readTaskNativeExecutorOptions,
} from '../../../core/agent/runtime/native-execution-options.mjs';
import { TeamMessages } from '../../../core/agent/runtime/team-messages.ts';
import { deliveryText } from '../../../core/agent/runtime/team-receiver.ts';
import { bindBranchDeliveries, pendingBranchDeliveries, resumeWaitingReply } from '../../../core/agent/runtime/branch-delivery.ts';
import {
  MAX_ARTIFACT_CHUNK_BYTES,
  MAX_ARTIFACT_FILE_BYTES,
  MAX_LONG_POLL_WAIT_MS,
  REMOTE_BRANCH_PROTOCOL_VERSION,
  RemoteRpcError,
  formatRemoteExecutorId,
  remoteHttpRpc,
  resolveRunnerAuthToken,
  validateWorkspaceName,
  workIdFor,
} from './protocol.mjs';

const SESSION_PREFIX = 'remote-branch://';
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'interrupted', 'waiting_reply']);
const REVIEW_PROMPT_PATH = fileURLToPath(new URL('../../../core/agent/prompts/common/memory-review.md', import.meta.url));
const parse = v => JSON.parse(String(v));
const waiting = message => Object.assign(Error(message), { code: 'WAITING_FOR_USER' });

export function parseRemoteBranchSession(value) {
  if (typeof value !== 'string' || !value.startsWith(SESSION_PREFIX)) throw Error('remote_branch_session_ref_invalid');
  const parts = value.slice(SESSION_PREFIX.length).split('/');
  if (parts.length !== 3 || parts.some(p => !p)) throw Error('remote_branch_session_ref_invalid');
  return { runnerId: parts[0], executor: parts[1], workId: parts[2] };
}

function sleepAbortable(ms, signal) {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    timer.unref();
    signal?.addEventListener('abort', done, { once: true });
  });
}

function safeArtifactFilename(name, artifactId, format) {
  const clean = basename(String(name || '')).replace(/[^A-Za-z0-9._-]/g, '_');
  if (clean && (clean.endsWith('.md') || clean.endsWith('.html'))) return clean;
  return `${String(artifactId).replace(/[^A-Za-z0-9_-]/g, '')}.${format === 'html' ? 'html' : 'md'}`;
}

export function createRemoteBranchExecutor({
  entry,
  targetExecutor = 'codex-cli',
  store,
  config,
  reportHost,
  interactions,
  parentInstanceId,
  memoryRoot,
  env = process.env,
  rpc = remoteHttpRpc,
  pollWaitMs = MAX_LONG_POLL_WAIT_MS,
  offlineNoticeMs = 5 * 60 * 1000,
  offlineFailMs = 30 * 60 * 1000,
  backoffScheduleMs = [500, 1000, 2000, 5000, 10000],
} = {}) {
  const executorId = formatRemoteExecutorId(entry.id, targetExecutor);
  const memoryReadEnabled = entry.memory_read === true;
  const reviewEnabled = entry.review !== undefined ? entry.review === true : memoryReadEnabled;
  const resolvedMemoryRoot = memoryRoot || (config?.cwd ? join(config.cwd, 'Bernard') : undefined);
  const live = new Map();
  let closing = false;
  let cachedWorkspaces = [...(entry.workspaces || [])];
  let cachedDescription = entry.description || '';
  let cachedRuntimePolicy = null;
  let cachedEnvironmentSummary = '';
  let cachedReviewCapable = true;

  store.db.exec(`
    CREATE TABLE IF NOT EXISTS remote_runs(
      task_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      executor TEXT NOT NULL,
      runner_id TEXT NOT NULL,
      work_id TEXT NOT NULL,
      last_event_seq INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'running',
      cancel_requested INTEGER NOT NULL DEFAULT 0,
      offline_since INTEGER,
      origin TEXT NOT NULL,
      started INTEGER NOT NULL,
      ended INTEGER,
      error TEXT,
      PRIMARY KEY(task_id,revision)
    );
    CREATE INDEX IF NOT EXISTS remote_runs_by_status ON remote_runs(executor,status);
  `);

  const token = () => resolveRunnerAuthToken(entry, env);

  function taskOrigin(job) {
    const row = store.db.prepare('SELECT origin FROM task_origins WHERE task_id=?').get(job.id);
    return row ? parse(row.origin) : { role: 'front', project: config.cwd, channel: 'standalone:' + config.cwd };
  }

  function validateTaskNativeOptions(value = {}) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('remote_task_native_options_invalid');
    const copy = structuredClone(value);
    const { workspace, ...rest } = copy;
    if (workspace !== undefined) validateWorkspaceName(workspace);
    if (targetExecutor === 'codex-cli') {
      validateCodexTaskNativeOptions(rest);
    } else if (targetExecutor === 'antigravity-cli') {
      validateAgyTaskNativeOptions(rest);
    } else if (Object.keys(rest).length) {
      throw Error('remote_executor_task_native_options_unsupported:' + targetExecutor);
    }
    return copy;
  }

  function validateRemoteOptionTransition(rawOptions = {}) {
    return validateTaskNativeOptions(rawOptions || {});
  }

  function deliveryKeyFor(d) {
    try {
      const parsed = d?.inflight_run_id ? JSON.parse(String(d.inflight_run_id)) : null;
      if (typeof parsed?.delivery_key === 'string' && parsed.delivery_key) return parsed.delivery_key;
    } catch {}
    return `bernard-remote-delivery:${d.delivery_id}`;
  }

  function normalizeRemoteReceipt(raw, sessionRef) {
    if (!raw || typeof raw !== 'object' || !raw.work_id || !raw.entry_id) return undefined;
    return {
      executor: executorId,
      remote_executor: String(raw.executor || targetExecutor),
      work_id: String(raw.work_id),
      parent_revision: Number(raw.parent_revision),
      session_id: raw.session_id ? String(raw.session_id) : null,
      session_file: sessionRef,
      delivery_key: String(raw.delivery_key || ''),
      entry_id: String(raw.entry_id),
      accepted_at: Number(raw.accepted_at || 0),
    };
  }

  function resolveWorkForDelivery(d) {
    if (d?.target_session) {
      const parsed = parseRemoteBranchSession(d.target_session);
      if (parsed.runnerId !== entry.id || parsed.executor !== targetExecutor) {
        throw Error('remote_branch_session_binding_mismatch');
      }
      return { workId: parsed.workId, sessionRef: d.target_session };
    }
    const targetId = d?.target_id ? String(d.target_id) : '';
    if (!targetId) return undefined;
    const liveRun = live.get(targetId);
    if (liveRun) return { workId: liveRun.workId, sessionRef: liveRun.sessionRef };
    const job = store.get(targetId);
    if (job?.session_file) {
      const parsed = parseRemoteBranchSession(job.session_file);
      if (parsed.runnerId === entry.id && parsed.executor === targetExecutor) {
        return { workId: parsed.workId, sessionRef: job.session_file };
      }
    }
    return undefined;
  }

  function ack(d, receipt) {
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
      throw Error('remote_branch_receipt_invalid');
    }
    if (receipt.executor !== executorId || !receipt.work_id || !receipt.entry_id) {
      throw Error('remote_branch_receipt_binding_invalid');
    }
    if (d.target_session) {
      const parsed = parseRemoteBranchSession(d.target_session);
      if (parsed.runnerId !== entry.id || parsed.executor !== targetExecutor || parsed.workId !== receipt.work_id) {
        throw Error('remote_branch_receipt_binding_invalid');
      }
    }
    new TeamMessages(store.db).ack(Number(d.delivery_id), receipt);
  }

  function buildDescription() {
    const desc = cachedDescription ? `（${cachedDescription}）` : '';
    const ws = cachedWorkspaces.length
      ? `远端可用 workspace 项目名：${cachedWorkspaces.join(', ')}（可省略以在远端自动建默认工作目录）。`
      : '可选 native_options.workspace 指定远端已存在的项目名（不含 / 与 ..），省略则在远端建默认目录。';
    const execHint = targetExecutor === 'codex-cli'
      ? `远端 Codex 支持 ${codexTaskNativeOptionsDescription} 宿主级权限预授权（如 allowTaskPermissionOverrides）由远端 runner 本地强制校验。`
      : targetExecutor === 'antigravity-cli'
        ? `远端 Antigravity CLI 支持 ${agyTaskNativeOptionsDescription} 宿主级权限预授权（如 allowDangerouslySkipPermissions / allowTaskPermissionOverrides）由远端 runner 本地强制校验。`
        : '';
    const memHint = memoryReadEnabled
      ? '已开启上级共享记忆只读代理（可只读 bernard_mem_memory，不写库）。'
      : '未开启共享记忆访问，必要背景须由 main 内联写入工单。';
    const policyParts = [];
    if (cachedRuntimePolicy?.default_model) policyParts.push(`默认模型=${cachedRuntimePolicy.default_model}`);
    if (Array.isArray(cachedRuntimePolicy?.allowed_models) && cachedRuntimePolicy.allowed_models.length) {
      policyParts.push(`允许模型=[${cachedRuntimePolicy.allowed_models.join(', ')}]`);
    }
    if (cachedRuntimePolicy?.default_reasoning_level) policyParts.push(`默认思考等级=${cachedRuntimePolicy.default_reasoning_level}`);
    if (Array.isArray(cachedRuntimePolicy?.allowed_reasoning_levels) && cachedRuntimePolicy.allowed_reasoning_levels.length) {
      policyParts.push(`允许思考等级=[${cachedRuntimePolicy.allowed_reasoning_levels.join(', ')}]`);
    }
    const policyHint = policyParts.length
      ? `远端运行策略：${policyParts.join('，')}（未下发或不在白名单内时自动回落远端默认配置）。`
      : '';
    const envHint = cachedEnvironmentSummary
      ? `远端环境：${cachedEnvironmentSummary}。`
      : '';
    const reviewHint = reviewEnabled
      ? '业务完成后自动执行远端只读复盘并将记忆候选转交 main。'
      : '';
    return `远端裸执行器 ${executorId}${desc}。${envHint}${ws}${execHint}${policyHint}${memHint}${reviewHint}支持 bernard_branch_status（主动汇报/提问暂停等待回复/实时产物）、同任务跨版本同会话续办（沿用原远端工作目录，历史版本已显式声明的权限维度续办时不得省略）以及运行中 steer 与确定性回执 ACK。`;
  }

  async function callRunner(op, params = {}, { timeoutMs = 15000, signal } = {}) {
    return await rpc(entry.url, {
      op,
      version: REMOTE_BRANCH_PROTOCOL_VERSION,
      token: token(),
      ...params,
    }, { timeoutMs, signal });
  }

  async function fetchArtifactToLocal(job, workId, artifactMeta, signal) {
    const artifactId = String(artifactMeta.artifact_id || '');
    const format = artifactMeta.format === 'html' ? 'html' : 'markdown';
    const dir = join(job.cwd, 'remote-artifacts');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const filename = safeArtifactFilename(artifactMeta.name, artifactId, format);
    const targetPath = join(dir, filename);
    const tmpPath = `${targetPath}.${Date.now()}.tmp`;

    const chunks = [];
    let offset = 0, total = 0, expectedSha = '', expectedSize = 0;
    while (true) {
      signal?.throwIfAborted();
      const page = await callRunner('remote_fetch_artifact', {
        work_id: workId,
        artifact_id: artifactId,
        offset,
        length: MAX_ARTIFACT_CHUNK_BYTES,
      }, { timeoutMs: 20000, signal });
      expectedSha = String(page.sha256 || expectedSha);
      expectedSize = Number(page.size || expectedSize);
      const buf = Buffer.from(String(page.data_base64 || ''), 'base64');
      total += buf.length;
      if (total > MAX_ARTIFACT_FILE_BYTES) throw Error('remote_artifact_too_large');
      chunks.push(buf);
      offset += buf.length;
      if (page.eof || buf.length === 0) break;
    }
    const full = Buffer.concat(chunks);
    if (expectedSize && full.length !== expectedSize) throw Error('remote_artifact_size_mismatch');
    const actualSha = createHash('sha256').update(full).digest('hex');
    if (expectedSha && actualSha !== expectedSha) throw Error('remote_artifact_sha256_mismatch');
    writeFileSync(tmpPath, full, { mode: 0o600 });
    renameSync(tmpPath, targetPath);
    return { path: targetPath, name: filename, format, size: full.length, sha256: actualSha };
  }

  const adapter = {
    consumesLocalSlot: false,
    get taskNativeOptionsDescription() { return buildDescription(); },
    validateTaskNativeOptions,
    validateNativeOptions: validateTaskNativeOptions,
    resolveNativeOptions: (_host, task, context) => validateRemoteOptionTransition(task || {}, context),

    async prepare() {
      if (closing) throw Error('remote_branch_executor_closed');
      const res = await callRunner('remote_handshake', {}, { timeoutMs: 10000 });
      if (res?.version !== REMOTE_BRANCH_PROTOCOL_VERSION || res?.kind !== 'runner') {
        throw Error('remote_runner_protocol_mismatch');
      }
      if (res.runner_id !== entry.id) throw Error('remote_runner_id_mismatch');
      if (!Array.isArray(res.executors) || !res.executors.includes(targetExecutor)) {
        throw Error('remote_runner_executor_unavailable:' + targetExecutor);
      }
      if (Array.isArray(res.workspaces) && res.workspaces.length) cachedWorkspaces = [...new Set([...cachedWorkspaces, ...res.workspaces])];
      if (typeof res.description === 'string' && res.description.trim()) cachedDescription = res.description.trim();
      if (typeof res.environment_summary === 'string') {
        cachedEnvironmentSummary = res.environment_summary.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 1000);
      }
      const targetPolicy = res.runtime_policy && typeof res.runtime_policy === 'object' ? res.runtime_policy[targetExecutor] : undefined;
      cachedRuntimePolicy = targetPolicy && typeof targetPolicy === 'object' && Object.keys(targetPolicy).length ? targetPolicy : null;
      if (res.capabilities && typeof res.capabilities.review === 'boolean') {
        cachedReviewCapable = res.capabilities.review;
      }
    },

    validate(job) {
      if (closing) throw Error('remote_branch_executor_closed');
      token();
      if (!job?.session_file) return;
      const parsed = parseRemoteBranchSession(job.session_file);
      if (parsed.runnerId !== entry.id || parsed.executor !== targetExecutor) {
        throw Error('remote_branch_session_binding_mismatch');
      }
    },

    sessionRef(job) { return job.session_file || undefined; },
    deliveryState(d) {
      const run = live.get(String(d.target_id));
      return [run?.runId, run?.workId, run?.lastSeq, run?.epoch, run?.stopped];
    },
    async inspectDelivery(d) {
      const target = resolveWorkForDelivery(d);
      if (!target) return undefined;
      const deliveryKey = deliveryKeyFor(d);
      try {
        const res = await callRunner('remote_inspect_delivery', {
          work_id: target.workId,
          delivery_key: deliveryKey,
        }, { timeoutMs: 10000 });
        if (res?.status === 'delivered' && res.receipt) {
          return normalizeRemoteReceipt(res.receipt, target.sessionRef);
        }
        return undefined;
      } catch (err) {
        if (d?.inflight_run_id) throw err;
        return undefined;
      }
    },
    ackDelivery: ack,
    async acceptDelivery(d, kick, canResume, evidence) {
      const receipt = evidence?.file === d.target_session ? evidence.receipt : await adapter.inspectDelivery(d);
      if (receipt) {
        ack(d, receipt);
        return 'delivered';
      }
      const job = store.get(String(d.target_id));
      if (!job || job.status === 'cancelled' || job.revision !== d.target_revision) return 'obsolete';
      if (d.executor && d.executor !== executorId) return 'unsupported';
      if (d.target_session && job.session_file && job.session_file !== d.target_session) {
        throw Error('team_bound_session_changed');
      }
      const run = live.get(job.id);
      if (job.status === 'running') {
        if (!run || run.stopped || run.abort.signal.aborted) return 'waiting_executor';
        if (run.job.revision !== d.target_revision) return 'obsolete';
        if (d.inflight_run_id || run.sending.has(Number(d.delivery_id))) return 'inflight';
        const deliveryKey = deliveryKeyFor(d);
        bindBranchDeliveries(
          store,
          [d],
          executorId,
          run.sessionRef,
          JSON.stringify({ run: run.runId, delivery_key: deliveryKey }),
        );
        run.sending.add(Number(d.delivery_id));
        run.epoch++;
        try {
          const res = await callRunner('remote_steer', {
            work_id: run.workId,
            parent_revision: job.revision,
            delivery_key: deliveryKey,
            text: deliveryText(d),
          }, { timeoutMs: 15000, signal: run.abort.signal });
          if (res?.status === 'delivered' && res.receipt) {
            const normalized = normalizeRemoteReceipt(res.receipt, run.sessionRef);
            if (normalized) {
              ack(d, normalized);
              return 'delivered';
            }
          }
          return 'inflight';
        } catch (err) {
          if (err instanceof RemoteRpcError && (err.code === 'work_not_running' || err.details?.effect === 'none')) {
            store.db.prepare('UPDATE team_deliveries SET inflight_run_id=NULL WHERE delivery_id=?').run(d.delivery_id);
            return 'waiting_executor';
          }
          return 'session_evidence_unavailable';
        } finally {
          run.sending.delete(Number(d.delivery_id));
        }
      }
      if (d.inflight_run_id) return 'session_evidence_unavailable';
      return resumeWaitingReply(store, d, kick, canResume, !!run);
    },

    messageContext(job) {
      const current = store.get(job.id);
      if (!current || current.revision !== job.revision) return { origin: { role: 'front', channel: '', project: '' } };
      const row = store.db.prepare('SELECT origin FROM remote_runs WHERE task_id=? AND revision=?').get(job.id, job.revision);
      if (row) return { origin: parse(row.origin) };
      return { origin: taskOrigin(job) };
    },

    async recover() {
      const inflight = store.db.prepare("SELECT * FROM remote_runs WHERE executor=? AND status='running'").all(executorId);
      for (const row of inflight) {
        const taskId = String(row.task_id), revision = Number(row.revision), workId = String(row.work_id);
        const job = store.get(taskId);
        if (!job || job.revision !== revision || ['completed', 'failed', 'cancelled'].includes(job.status) || Number(row.cancel_requested) === 1) {
          if (Number(row.cancel_requested) === 1 || job?.status === 'cancelled') {
            try { await callRunner('remote_cancel', { work_id: workId, reason: '重启后补发取消意图' }, { timeoutMs: 15000 }); } catch {}
          }
          const nextStatus = job && job.revision === revision && (job.status === 'completed' || job.status === 'failed')
            ? job.status
            : 'cancelled';
          const fallbackError = nextStatus === 'cancelled'
            ? 'A 重启前已取消或改版'
            : (job?.error || 'A 重启前已结束');
          store.db.prepare("UPDATE remote_runs SET status=?,ended=?,error=COALESCE(error,?) WHERE task_id=? AND revision=? AND status='running'")
            .run(nextStatus, Date.now(), fallbackError, taskId, revision);
          continue;
        }
        if (job.status === 'paused' && job.pause_reason === 'waiting_reply') {
          store.db.prepare("UPDATE remote_runs SET status='waiting_reply',ended=? WHERE task_id=? AND revision=? AND status='running'")
            .run(Date.now(), taskId, revision);
          continue;
        }
        // TaskStore.recover() marks running tasks paused(interrupted) before executor.recover().
        // Re-queue matching in-flight remote runs so Controller.kick() cleanly re-attaches them.
        if (job.status === 'paused' && job.pause_reason === 'interrupted') {
          store.db.prepare("UPDATE tasks SET status='queued',pause_reason=NULL,error=NULL,updated=? WHERE id=? AND revision=? AND status='paused' AND pause_reason='interrupted'")
            .run(Date.now(), taskId, revision);
        }
      }
    },

    async factory(job) {
      if (closing) throw Error('remote_branch_executor_closed');
      if (live.size >= entry.max_inflight) throw Error('remote_runner_max_inflight_exceeded:' + entry.id);
      adapter.validate(job);

      const priorSameRev = store.db.prepare('SELECT * FROM remote_runs WHERE task_id=? AND revision=?').get(job.id, job.revision);
      const isReattach = !!priorSameRev && priorSameRev.status === 'running';
      const isResume = !isReattach && Boolean(job.session_file);
      const priorLatestRun = store.db.prepare('SELECT last_event_seq FROM remote_runs WHERE task_id=? ORDER BY revision DESC LIMIT 1').get(job.id);
      const workId = priorSameRev
        ? String(priorSameRev.work_id)
        : job.session_file
          ? parseRemoteBranchSession(job.session_file).workId
          : workIdFor(parentInstanceId, job.id);
      const sessionRef = `${SESSION_PREFIX}${entry.id}/${targetExecutor}/${workId}`;
      const origin = taskOrigin(job);

      const selectedOptions = getBoundNativeExecutorOptions(store, job, executorId);
      const effectiveNativeOptions = validateTaskNativeOptions(selectedOptions ?? readTaskNativeExecutorOptions(store, job));
      if (selectedOptions === undefined || selectedOptions === null) {
        bindNativeExecutorOptions(store, job, executorId, effectiveNativeOptions);
      }

      const run = {
        runId: randomUUID(),
        job,
        workId,
        sessionRef,
        origin,
        abort: new AbortController(),
        stopped: false,
        epoch: 0,
        sending: new Set(),
        lastSeq: isReattach
          ? Number(priorSameRev.last_event_seq || 0)
          : Number(priorLatestRun?.last_event_seq || 0),
        activeInteractions: new Map(),
        activeMemQueries: new Map(),
      };
      live.set(job.id, run);
      mkdirSync(job.cwd, { recursive: true, mode: 0o700 });

      if (!isReattach) {
        store.db.prepare(`
          INSERT OR REPLACE INTO remote_runs(task_id,revision,executor,runner_id,work_id,last_event_seq,status,cancel_requested,offline_since,origin,started,ended,error)
          VALUES(?,?,?,?,?,?, 'running',0,NULL,?,?,NULL,NULL)
        `).run(job.id, job.revision, executorId, entry.id, workId, run.lastSeq, JSON.stringify(origin), Date.now());
      }

      const cancelLocalInteractions = () => {
        for (const ctrl of run.activeInteractions.values()) ctrl.abort();
        run.activeInteractions.clear();
        for (const ctrl of run.activeMemQueries.values()) ctrl.abort();
        run.activeMemQueries.clear();
      };

      const executeLocalReadOnlyMemoryQuery = (item, signal) => {
        if (!memoryReadEnabled || !resolvedMemoryRoot) {
          return { ok: false, error: { code: 'MEMORY_READ_DISABLED', message: '该远端执行器未开启共享记忆只读代理。' } };
        }
        const toolName = String(item.tool || '');
        const args = item.arguments && typeof item.arguments === 'object' && !Array.isArray(item.arguments) ? item.arguments : {};
        if (toolName !== 'bernard_mem_memory' || !READ_ONLY_MEMORY_OPS.includes(String(args.op || ''))) {
          return { ok: false, error: { code: 'MEMORY_READ_ONLY', message: '远端记忆代理仅允许只读操作（topics/search/read/revisions）。' } };
        }
        const dbFile = join(resolvedMemoryRoot, 'memory.sqlite');
        if (!existsSync(dbFile)) {
          if (args.op === 'topics') return { ok: true, value: { topics: [], observation: { recorded: false, reason: 'not_initialized' } } };
          if (args.op === 'search') return { ok: true, value: { total: 0, documents: [], next_offset: null, observation: { recorded: false, reason: 'not_initialized' } } };
          return { ok: false, error: { code: 'MEMORY_NOT_INITIALIZED', message: '记忆库尚未初始化。' } };
        }
        const memStore = MemoryStore.open(resolvedMemoryRoot, { mode: 'read-only', create: false });
        try {
          // Fast-path versioned tool cache validation: avoid transferring unchanged tool payloads.
          const cachedRevision = Number(item.cached_revision);
          if (
            args.op === 'read'
            && args.entity === 'tool'
            && typeof args.id === 'string'
            && args.id
            && Number.isSafeInteger(cachedRevision)
            && cachedRevision >= 1
            && memStore.table('assets')
          ) {
            const row = memStore.db.prepare('SELECT data FROM assets WHERE id=?').get(args.id);
            if (row) {
              const asset = JSON.parse(String(row.data));
              const fileOk = !args.file || (Array.isArray(asset.files) && asset.files.some(f => f?.path === args.file));
              if (fileOk && Number(asset.revision) === cachedRevision) {
                return { ok: true, not_modified: true, revision: cachedRevision };
              }
            }
          }
          const value = dispatch(memStore, 'bernard_mem_memory', args, {
            actor: 'ai',
            client: 'remote:' + entry.id,
            session: sessionRef,
            mode: 'read-only',
            remote: true,
            signal,
          });
          return { ok: true, value };
        } catch (err) {
          return {
            ok: false,
            error: {
              code: typeof err?.code === 'string' ? err.code : 'MEMORY_OPERATION_FAILED',
              message: String(err?.message || err || '远端只读记忆查询失败。').slice(0, 1000),
            },
          };
        } finally {
          memStore.close();
        }
      };

      const spawnMemQuery = item => {
        const queryId = String(item?.query_id || '');
        if (!queryId || run.activeMemQueries.has(queryId) || run.abort.signal.aborted) return;
        const ctrl = new AbortController();
        run.activeMemQueries.set(queryId, ctrl);
        const combinedSignal = AbortSignal.any([run.abort.signal, ctrl.signal]);
        void (async () => {
          try {
            const outcome = executeLocalReadOnlyMemoryQuery(item, combinedSignal);
            for (let attempt = 0; attempt < 3 && !combinedSignal.aborted; attempt++) {
              try {
                await callRunner('remote_reply_mem_query', {
                  work_id: workId,
                  query_id: queryId,
                  ...outcome,
                }, { timeoutMs: 10000, signal: combinedSignal });
                break;
              } catch (err) {
                if (err?.code === 'mem_query_stale' || err?.code === 'aborted' || err?.retryable === false) break;
                await sleepAbortable(backoffScheduleMs[Math.min(attempt, backoffScheduleMs.length - 1)], combinedSignal);
              }
            }
          } catch {
            // Cancelled or stale query.
          } finally {
            run.activeMemQueries.delete(queryId);
          }
        })();
      };

      const syncPendingMemQueries = pendingList => {
        if (!Array.isArray(pendingList)) return;
        const aliveIds = new Set();
        for (const item of pendingList) {
          if (!item?.query_id) continue;
          aliveIds.add(String(item.query_id));
          spawnMemQuery(item);
        }
        for (const [id, ctrl] of [...run.activeMemQueries.entries()]) {
          if (!aliveIds.has(id)) {
            ctrl.abort();
            run.activeMemQueries.delete(id);
          }
        }
      };

      const spawnInteraction = item => {
        const interactionId = String(item.interaction_id || '');
        if (!interactionId || run.activeInteractions.has(interactionId) || run.abort.signal.aborted) return;
        if (!interactions?.request) return;
        const ctrl = new AbortController();
        run.activeInteractions.set(interactionId, ctrl);
        const combinedSignal = AbortSignal.any([run.abort.signal, ctrl.signal]);
        void (async () => {
          try {
            const reply = await interactions.request(job, {
              executor: executorId,
              sessionRef,
              kind: item.kind,
              nativeRequestId: interactionId,
              summary: String(item.summary || '远端执行器请求原生确认'),
              choices: Array.isArray(item.choices) && item.choices.length ? item.choices : [{ id: 'cancel', label: '取消' }],
              payload: item.payload,
              signal: combinedSignal,
              messageContext: { origin },
            });
            for (let attempt = 0; attempt < 5 && !combinedSignal.aborted; attempt++) {
              try {
                await callRunner('remote_reply_question', {
                  work_id: workId,
                  interaction_id: interactionId,
                  decision: reply.decision,
                  ...(reply.text !== undefined ? { text: reply.text } : {}),
                  ...(reply.payload !== undefined ? { payload: reply.payload } : {}),
                }, { timeoutMs: 15000, signal: combinedSignal });
                break;
              } catch (err) {
                if (err?.code === 'question_stale' || err?.code === 'aborted' || err?.retryable === false) break;
                await sleepAbortable(backoffScheduleMs[Math.min(attempt, backoffScheduleMs.length - 1)], combinedSignal);
              }
            }
          } catch {
            // Cancelled or invalidated locally (e.g. remote closed or task aborted).
          } finally {
            run.activeInteractions.delete(interactionId);
          }
        })();
      };

      const syncPendingInteractions = pendingList => {
        if (!Array.isArray(pendingList)) return;
        const aliveIds = new Set();
        for (const item of pendingList) {
          if (!item?.interaction_id) continue;
          aliveIds.add(String(item.interaction_id));
          spawnInteraction(item);
        }
        for (const [id, ctrl] of [...run.activeInteractions.entries()]) {
          if (!aliveIds.has(id)) {
            ctrl.abort();
            run.activeInteractions.delete(id);
          }
        }
      };

      let stopPending = null;
      let disposePending = null;
      let runStarted = false;
      let businessCompleted = false;

      const markRunFailed = (revision, err) => {
        const msg = String(err?.message || err);
        try {
          store.db.prepare("UPDATE remote_runs SET status='failed',error=?,ended=? WHERE task_id=? AND revision=? AND status='running'")
            .run(msg, Date.now(), job.id, revision);
        } catch {}
        return Error(msg);
      };

      const worker = {
        sessionFile: sessionRef,
        appliedRevision: job.session_file ? job.applied_revision : 0,

        async run(events, revision) {
          runStarted = true;
          try {
            const taskNativeOptions = effectiveNativeOptions;
            const candidates = pendingBranchDeliveries(store, job, executorId, sessionRef);
            for (const d of candidates.filter(item => item.inflight_run_id)) {
              let rec;
              try { rec = await adapter.inspectDelivery(d); } catch {}
              if (rec) ack(d, rec);
              else {
                store.db.prepare("UPDATE team_deliveries SET status='blocked',blocked_reason='session_evidence_unavailable',error='原生输入已经尝试，接收证据待核对。' WHERE delivery_id=?")
                  .run(d.delivery_id);
              }
            }
            const deliveries = candidates.filter(item => !item.inflight_run_id);
            const parts = [
              ...events.map(e => e.text).filter(Boolean),
              ...deliveries.map(d => deliveryText(d)).filter(Boolean),
            ];
            const instruction = parts.join('\n\n') || store.requirements(job.id, 0).map(e => e.text).join('\n\n');
            const runtime = job.runtime_snapshot ? {
              resolved_model: job.runtime_snapshot.resolved_model,
              resolved_native_reasoning: job.runtime_snapshot.resolved_native_reasoning,
              profile_id: job.runtime_snapshot.profile_id,
            } : undefined;
            const memoryReadPayload = memoryReadEnabled
              ? { enabled: true, prompt: assemblePrompt({ mode: 'read-only', remote: true }).text }
              : undefined;

            if (isReattach) {
              let state;
              try {
                state = await callRunner('remote_get_work_state', { work_id: workId }, { timeoutMs: 15000, signal: run.abort.signal });
              } catch (err) {
                if (run.abort.signal.aborted) throw err;
                throw markRunFailed(revision, err);
              }
              if (state.status === 'missing') {
                throw markRunFailed(revision, 'remote_work_missing_on_reattach: 远端 runner 未找到该任务记录。');
              }
              syncPendingInteractions(state.pending_interactions);
              syncPendingMemQueries(state.pending_mem_queries);
            } else if (isResume) {
              const deliveryKeys = [];
              for (const d of deliveries) {
                const key = deliveryKeyFor(d);
                deliveryKeys.push(key);
                bindBranchDeliveries(
                  store,
                  [d],
                  executorId,
                  sessionRef,
                  JSON.stringify({ run: run.runId, delivery_key: key }),
                );
              }
              const resumeKey = deliveries.length
                ? `deliveries:${deliveries.map(d => d.delivery_id).join(',')}`
                : undefined;
              let resumed = false;
              for (let attempt = 0; !resumed && !run.abort.signal.aborted; attempt++) {
                try {
                  const res = await callRunner('remote_resume', {
                    work_id: workId,
                    parent_instance_id: parentInstanceId,
                    parent_task_id: job.id,
                    parent_revision: revision,
                    executor: targetExecutor,
                    title: job.title,
                    instruction,
                    native_options: taskNativeOptions,
                    branch_status: true,
                    ...(resumeKey ? { resume_key: resumeKey } : {}),
                    ...(deliveryKeys.length ? { delivery_keys: deliveryKeys } : {}),
                    ...(runtime ? { runtime } : {}),
                    ...(memoryReadPayload ? { memory_read: memoryReadPayload } : {}),
                  }, { timeoutMs: 20000, signal: run.abort.signal });
                  if (!res.deduped && Number.isFinite(Number(res.latest_seq))) {
                    run.lastSeq = Math.max(run.lastSeq, Number(res.latest_seq));
                    store.db.prepare('UPDATE remote_runs SET last_event_seq=? WHERE task_id=? AND revision=?').run(run.lastSeq, job.id, revision);
                  }
                  if (deliveries.length && res.delivery_receipts && typeof res.delivery_receipts === 'object') {
                    for (const d of deliveries) {
                      const rawRec = res.delivery_receipts[deliveryKeyFor(d)];
                      const normalized = normalizeRemoteReceipt(rawRec, sessionRef);
                      if (normalized) ack(d, normalized);
                    }
                  }
                  syncPendingInteractions(res.pending_interactions);
                  resumed = true;
                } catch (err) {
                  if (run.abort.signal.aborted) throw err;
                  const retryableBusy = err instanceof RemoteRpcError && (err.retryable || err.code === 'work_still_running');
                  if (!retryableBusy || attempt >= 4) {
                    throw markRunFailed(revision, err);
                  }
                  await sleepAbortable(backoffScheduleMs[Math.min(attempt, backoffScheduleMs.length - 1)], run.abort.signal);
                }
              }
            } else {
              let submitted = false;
              for (let attempt = 0; !submitted && !run.abort.signal.aborted; attempt++) {
                try {
                  const res = await callRunner('remote_submit', {
                    work_id: workId,
                    parent_instance_id: parentInstanceId,
                    parent_task_id: job.id,
                    parent_revision: revision,
                    executor: targetExecutor,
                    title: job.title,
                    instruction,
                    native_options: taskNativeOptions,
                    branch_status: true,
                    ...(runtime ? { runtime } : {}),
                    ...(memoryReadPayload ? { memory_read: memoryReadPayload } : {}),
                  }, { timeoutMs: 20000, signal: run.abort.signal });
                  syncPendingInteractions(res.pending_interactions);
                  submitted = true;
                } catch (err) {
                  if (run.abort.signal.aborted) throw err;
                  if (!(err instanceof RemoteRpcError) || !err.retryable || attempt >= 4) {
                    throw markRunFailed(revision, err);
                  }
                  await sleepAbortable(backoffScheduleMs[Math.min(attempt, backoffScheduleMs.length - 1)], run.abort.signal);
                }
              }
            }

            let consecutiveErrors = 0;
            let offlineSince = priorSameRev?.offline_since ? Number(priorSameRev.offline_since) : null;
            let offlineNoticed = false;

            while (!run.abort.signal.aborted && !closing) {
              let polled;
              try {
                polled = await callRunner('remote_poll_events', {
                  work_id: workId,
                  after_seq: run.lastSeq,
                  limit: 50,
                  wait_ms: pollWaitMs,
                  ...(run.activeMemQueries.size ? { known_mem_query_ids: [...run.activeMemQueries.keys()] } : {}),
                }, { timeoutMs: pollWaitMs + 5000, signal: run.abort.signal });
                consecutiveErrors = 0;
                if (offlineSince !== null) {
                  offlineSince = null;
                  offlineNoticed = false;
                  store.db.prepare('UPDATE remote_runs SET offline_since=NULL WHERE task_id=? AND revision=?').run(job.id, revision);
                }
              } catch (err) {
                if (run.abort.signal.aborted || closing) break;
                if (err instanceof RemoteRpcError && (!err.retryable || err.code === 'auth_failed')) {
                  const msg = err.code === 'auth_failed'
                    ? '远端 runner 鉴权失败，已停止重试。'
                    : String(err.message || err.code);
                  store.db.prepare("UPDATE remote_runs SET status='failed',error=?,ended=? WHERE task_id=? AND revision=?").run(msg, Date.now(), job.id, revision);
                  throw Error(msg);
                }
                const now = Date.now();
                if (offlineSince === null) {
                  offlineSince = now;
                  store.db.prepare('UPDATE remote_runs SET offline_since=? WHERE task_id=? AND revision=?').run(offlineSince, job.id, revision);
                }
                const elapsed = now - offlineSince;
                if (elapsed >= offlineFailMs) {
                  const msg = '远端 runner 失联超时，任务已终止（远端状态未确认）。';
                  store.db.prepare("UPDATE remote_runs SET status='failed',error=?,ended=? WHERE task_id=? AND revision=?").run(msg, now, job.id, revision);
                  throw Error(msg);
                }
                if (elapsed >= offlineNoticeMs && !offlineNoticed) {
                  offlineNoticed = true;
                  try {
                    recordBranchActivity(store.db, {
                      eventId: `remote:offline:${job.id}:${revision}:${offlineSince}`,
                      taskId: job.id,
                      revision,
                      displayText: `远端 runner（${entry.id}）暂时离线，正在重连`,
                      action: 'progress',
                    });
                  } catch {}
                  try {
                    reportHost.report(job, sessionRef, `remote-offline:${offlineSince}`, {
                      kind: 'progress',
                      background: '远端执行器连接状态',
                      message: `远端 runner（${entry.id}）暂时不可达，正在持续退避重连。`,
                    }, undefined, { origin });
                  } catch {}
                }
                const delay = backoffScheduleMs[Math.min(consecutiveErrors, backoffScheduleMs.length - 1)];
                consecutiveErrors++;
                await sleepAbortable(delay, run.abort.signal);
                continue;
              }

              syncPendingInteractions(polled.pending_interactions);
              syncPendingMemQueries(polled.pending_mem_queries);

              for (const event of polled.events || []) {
                run.lastSeq = Math.max(run.lastSeq, Number(event.seq));
                run.epoch++;
                store.db.prepare('UPDATE remote_runs SET last_event_seq=? WHERE task_id=? AND revision=?').run(run.lastSeq, job.id, revision);
                if (event.parent_revision !== undefined && Number(event.parent_revision) !== revision) continue;
                if (event.kind === 'progress') {
                  const msg = String(event.payload?.message || '').trim();
                  if (msg) {
                    reportHost.report(job, sessionRef, event.event_id, {
                      kind: 'progress',
                      background: `远端执行进展（${entry.id}）`,
                      message: msg,
                    }, undefined, { origin });
                  }
                } else if (event.kind === 'delivery_acked') {
                  const rec = normalizeRemoteReceipt(event.payload?.receipt, sessionRef);
                  const deliveryKey = String(event.payload?.delivery_key || rec?.delivery_key || '');
                  if (rec && deliveryKey) {
                    try {
                      const match = store.db.prepare(
                        "SELECT * FROM team_deliveries WHERE target_kind='task' AND target_id=? AND target_revision=? AND status!='delivered'",
                      ).all(job.id, revision).find(row => deliveryKeyFor(row) === deliveryKey);
                      if (match) ack(match, rec);
                    } catch {}
                  }
                } else if (event.kind === 'question') {
                  if (event.payload?.interaction_id) {
                    const stillPending = (polled.pending_interactions || []).find(p => p.interaction_id === event.payload.interaction_id);
                    if (stillPending) spawnInteraction(stillPending);
                  }
                } else if (event.kind === 'interaction_closed') {
                  const closedId = String(event.payload?.interaction_id || '');
                  if (closedId && run.activeInteractions.has(closedId)) {
                    run.activeInteractions.get(closedId).abort();
                    run.activeInteractions.delete(closedId);
                  }
                } else if (event.kind === 'branch_status') {
                  const statusKind = String(event.payload?.kind || '');
                  const callId = String(event.payload?.call_id || event.event_id);
                  if (statusKind === 'progress') {
                    const msg = String(event.payload?.message || '').trim();
                    if (msg) {
                      reportHost.report(job, sessionRef, callId, {
                        kind: 'progress',
                        background: String(event.payload?.background || `远端执行进展（${entry.id}）`),
                        message: msg,
                        ...(event.payload?.phase ? { phase: String(event.payload.phase) } : {}),
                      }, undefined, { origin });
                    }
                  } else if (statusKind === 'artifact' && event.payload?.artifact) {
                    const localFile = await fetchArtifactToLocal(job, workId, event.payload.artifact, run.abort.signal);
                    const meta = event.payload.candidate_meta && typeof event.payload.candidate_meta === 'object' ? event.payload.candidate_meta : {};
                    reportHost.report(job, sessionRef, callId, {
                      kind: 'artifact',
                      background: String(event.payload?.background || `远端执行产物（${entry.id}）`),
                      message: String(event.payload?.message || `远端执行器提交了产物文件：${localFile.name}`),
                      ...(event.payload?.phase ? { phase: String(event.payload.phase) } : {}),
                      candidate: {
                        ...(meta.artifact_id ? { artifact_id: String(meta.artifact_id) } : {}),
                        ...(meta.expected_revision !== undefined ? { expected_revision: Number(meta.expected_revision) } : {}),
                        title: String(meta.title || localFile.name),
                        summary: String(meta.summary || `来自远端 runner（${entry.id}）的 ${localFile.format} 产物（${localFile.size} 字节）`),
                        format: localFile.format,
                        source_path: localFile.path,
                      },
                    }, undefined, { origin });
                  }
                } else if (event.kind === 'branch_question') {
                  const callId = String(event.payload?.call_id || event.event_id);
                  const msg = String(event.payload?.message || '需要补充信息。').trim();
                  reportHost.report(job, sessionRef, callId, {
                    kind: 'question',
                    background: String(event.payload?.background || `远端分支提问（${entry.id}）`),
                    message: msg,
                    ...(event.payload?.phase ? { phase: String(event.payload.phase) } : {}),
                  }, undefined, { origin });
                } else if (event.kind === 'waiting_reply') {
                  cancelLocalInteractions();
                  const callId = String(event.payload?.call_id || event.event_id);
                  const msg = String(event.payload?.message || '远端分支正在等待输入。').trim();
                  try {
                    reportHost.report(job, sessionRef, callId, {
                      kind: 'question',
                      background: String(event.payload?.background || `远端分支提问（${entry.id}）`),
                      message: msg,
                      ...(event.payload?.phase ? { phase: String(event.payload.phase) } : {}),
                    }, undefined, { origin });
                  } catch {}
                  store.db.prepare("UPDATE remote_runs SET status='waiting_reply',error=?,ended=? WHERE task_id=? AND revision=?").run(msg, Date.now(), job.id, revision);
                  throw waiting(msg);
                } else if (event.kind === 'artifact') {
                  const localFile = await fetchArtifactToLocal(job, workId, event.payload || {}, run.abort.signal);
                  reportHost.report(job, sessionRef, event.event_id, {
                    kind: 'artifact',
                    background: `远端执行产物（${entry.id}）`,
                    message: `远端执行器提交了产物文件：${localFile.name}`,
                    candidate: {
                      title: localFile.name,
                      summary: `来自远端 runner（${entry.id}）的 ${localFile.format} 产物（${localFile.size} 字节）`,
                      format: localFile.format,
                      source_path: localFile.path,
                    },
                  }, undefined, { origin });
                } else if (event.kind === 'completed') {
                  cancelLocalInteractions();
                  const text = String(event.payload?.message || '').trim();
                  store.db.prepare("UPDATE remote_runs SET status='completed',ended=? WHERE task_id=? AND revision=?").run(Date.now(), job.id, revision);
                  businessCompleted = true;
                  return text || '远端执行已完成。';
                } else if (event.kind === 'failed' || event.kind === 'cancelled' || event.kind === 'interrupted') {
                  cancelLocalInteractions();
                  const errText = String(event.payload?.error || event.payload?.message || `远端执行状态：${event.kind}`);
                  store.db.prepare('UPDATE remote_runs SET status=?,error=?,ended=? WHERE task_id=? AND revision=?').run(event.kind, errText, Date.now(), job.id, revision);
                  throw Error(errText);
                }
              }

              // Fallback when re-attaching after terminal event already passed cursor
              if (TERMINAL_STATUSES.has(polled.status) && !(polled.events || []).length) {
                const state = await callRunner('remote_get_work_state', { work_id: workId }, { timeoutMs: 10000, signal: run.abort.signal });
                if (state.parent_revision == null || Number(state.parent_revision) === revision) {
                  cancelLocalInteractions();
                  if (state.status === 'completed') {
                    store.db.prepare("UPDATE remote_runs SET status='completed',ended=? WHERE task_id=? AND revision=?").run(Date.now(), job.id, revision);
                    businessCompleted = true;
                    return String(state.result_text || '远端执行已完成。');
                  }
                  if (state.status === 'waiting_reply') {
                    const msg = String(state.error || '远端分支正在等待输入。');
                    store.db.prepare("UPDATE remote_runs SET status='waiting_reply',error=?,ended=? WHERE task_id=? AND revision=?").run(msg, Date.now(), job.id, revision);
                    throw waiting(msg);
                  }
                  const errText = String(state.error || `远端执行状态：${state.status}`);
                  store.db.prepare('UPDATE remote_runs SET status=?,error=?,ended=? WHERE task_id=? AND revision=?').run(state.status, errText, Date.now(), job.id, revision);
                  throw Error(errText);
                }
              }
            }
            throw Error('remote_branch_aborted');
          } finally {
            cancelLocalInteractions();
            run.stopped = true;
          }
        },

        abort() {
          if (stopPending) return stopPending;
          stopPending = (async () => {
            try {
              store.db.prepare('UPDATE remote_runs SET cancel_requested=1 WHERE task_id=? AND revision=?').run(job.id, job.revision);
            } catch {}
            let finalStatus = null;
            for (let attempt = 0; attempt < 3; attempt++) {
              try {
                const res = await callRunner('remote_cancel', { work_id: workId, reason: '上级取消或暂停任务' }, { timeoutMs: 15000 });
                finalStatus = typeof res?.status === 'string' ? res.status : null;
                break;
              } catch (err) {
                if (err instanceof RemoteRpcError && !err.retryable) break;
                await new Promise(r => setTimeout(r, 300).unref());
              }
            }
            if (finalStatus === 'running') {
              for (let poll = 0; poll < 10; poll++) {
                await new Promise(r => setTimeout(r, 300).unref());
                try {
                  const state = await callRunner('remote_get_work_state', { work_id: workId }, { timeoutMs: 5000 });
                  if (TERMINAL_STATUSES.has(state?.status) || state?.status === 'missing') {
                    finalStatus = state.status;
                    break;
                  }
                } catch {
                  break;
                }
              }
            }
            if (finalStatus && (TERMINAL_STATUSES.has(finalStatus) || finalStatus === 'missing')) {
              const dbStatus = finalStatus === 'missing' ? 'cancelled' : finalStatus;
              try {
                store.db.prepare("UPDATE remote_runs SET status=?,ended=?,error=COALESCE(error,?) WHERE task_id=? AND revision=? AND status='running'")
                  .run(dbStatus, Date.now(), dbStatus === 'cancelled' ? '上级取消或改版任务' : null, job.id, job.revision);
              } catch {}
            }
          })();
          run.abort.abort();
          cancelLocalInteractions();
          return stopPending;
        },

        async verifyStopped() {
          if (stopPending) {
            try { await stopPending; } catch {}
          }
          try {
            const state = await callRunner('remote_get_work_state', { work_id: workId }, { timeoutMs: 5000 });
            return (TERMINAL_STATUSES.has(state.status) || state.status === 'missing') && (state.active_children || 0) === 0;
          } catch {
            return false;
          }
        },

        dispose() {
          if (disposePending) return disposePending;
          run.abort.abort();
          cancelLocalInteractions();
          run.stopped = true;
          disposePending = Promise.resolve().then(async () => {
            if (stopPending) {
              try { await stopPending; } catch {}
            } else if (!closing && !runStarted) {
              try {
                store.db.prepare("UPDATE remote_runs SET status='cancelled',ended=?,error=COALESCE(error,'任务启动前已取消') WHERE task_id=? AND revision=? AND status='running'")
                  .run(Date.now(), job.id, job.revision);
              } catch {}
            }
            if (live.get(job.id) === run) live.delete(job.id);
          });
          return disposePending;
        },
      };

      if (reviewEnabled && cachedReviewCapable) {
        worker.review = async signal => {
          if (!businessCompleted) throw Error('remote_review_requires_completed_business');
          const combined = AbortSignal.any([run.abort.signal, signal]);
          combined.throwIfAborted();
          const reviewPrompt = readFileSync(REVIEW_PROMPT_PATH, 'utf8').trim();
          const runtime = job.runtime_snapshot ? {
            resolved_model: job.runtime_snapshot.resolved_model,
            resolved_native_reasoning: job.runtime_snapshot.resolved_native_reasoning,
            profile_id: job.runtime_snapshot.profile_id,
          } : undefined;
          const memoryReadPayload = memoryReadEnabled
            ? { enabled: true, prompt: assemblePrompt({ mode: 'read-only', remote: true }).text }
            : undefined;
          const started = await callRunner('remote_review', {
            work_id: workId,
            parent_revision: job.revision,
            prompt: reviewPrompt,
            ...(runtime ? { runtime } : {}),
            ...(memoryReadPayload ? { memory_read: memoryReadPayload } : {}),
          }, { timeoutMs: 20000, signal: combined });
          const reviewId = String(started.review_id || '');
          if (!reviewId) throw Error('remote_review_id_missing');
          let afterSeq = Math.max(run.lastSeq, Number(started.latest_seq || 0));
          const onAbort = () => {
            void callRunner('remote_cancel_review', { work_id: workId, review_id: reviewId }, { timeoutMs: 8000 }).catch(() => {});
          };
          combined.addEventListener('abort', onAbort, { once: true });
          try {
            while (!combined.aborted && !closing) {
              const polled = await callRunner('remote_poll_events', {
                work_id: workId,
                after_seq: afterSeq,
                limit: 50,
                wait_ms: pollWaitMs,
                ...(run.activeMemQueries.size ? { known_mem_query_ids: [...run.activeMemQueries.keys()] } : {}),
              }, { timeoutMs: pollWaitMs + 5000, signal: combined });
              syncPendingMemQueries(polled.pending_mem_queries);
              for (const event of polled.events || []) {
                afterSeq = Math.max(afterSeq, Number(event.seq));
                if (afterSeq > run.lastSeq) {
                  run.lastSeq = afterSeq;
                  store.db.prepare('UPDATE remote_runs SET last_event_seq=? WHERE task_id=? AND revision=?').run(run.lastSeq, job.id, job.revision);
                }
                if (event.kind === 'review_completed' && String(event.payload?.review_id || '') === reviewId) {
                  return typeof event.payload?.report === 'string' ? event.payload.report.trim() : '';
                }
                if (event.kind === 'review_failed' && String(event.payload?.review_id || '') === reviewId) {
                  throw Error(String(event.payload?.error || 'remote_review_failed'));
                }
              }
            }
            throw Error('remote_review_aborted');
          } finally {
            combined.removeEventListener('abort', onAbort);
            cancelLocalInteractions();
          }
        };
      }
      return worker;
    },

    async close() {
      closing = true;
      for (const run of live.values()) run.abort.abort();
      live.clear();
    },
  };

  return adapter;
}
