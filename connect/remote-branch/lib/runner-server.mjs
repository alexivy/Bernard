import { randomUUID } from 'node:crypto';
import { closeSync, openSync, readSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import {
  DEFAULT_MEM_QUERY_TIMEOUT_MS,
  MAX_ARTIFACT_CHUNK_BYTES,
  MAX_INSTRUCTION_BYTES,
  MAX_LONG_POLL_WAIT_MS,
  MAX_MEM_QUERY_RESPONSE_BYTES,
  MAX_PENDING_MEM_QUERIES_PER_WORK,
  MAX_REMOTE_RPC_BYTES,
  REMOTE_BRANCH_PROTOCOL_VERSION,
  buildRemoteEnvironmentSummary,
  detectRunnerHostFacts,
  resolveRunnerAuthToken,
  resolveWorkspaceDir,
  shortId,
  validateRunnerConfig,
  verifySecret,
} from './protocol.mjs';
import { RunnerStore } from './runner-store.mjs';
import { MemToolCache } from './mem-tool-cache.mjs';
import { createRemoteCodexDriver } from './codex-driver.mjs';
import { createRemoteAgyDriver } from './agy-driver.mjs';

const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'interrupted', 'waiting_reply']);

function readBodyLimited(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(Error('payload_too_large'), { status: 413, error_code: 'payload_too_large' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', err => reject(err));
  });
}

function sendJson(res, status, body) {
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(payload.length),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function groupAlive(pid) {
  if (process.platform === 'win32' || !Number.isInteger(pid) || pid <= 1) return false;
  try { process.kill(-pid, 0); return true; }
  catch (err) { return err.code === 'EPERM'; }
}

export function createRemoteRunnerServer({
  config: rawConfig,
  env = process.env,
  store: providedStore,
  drivers: providedDrivers,
} = {}) {
  const config = validateRunnerConfig(rawConfig);
  const expectedToken = resolveRunnerAuthToken({
    id: config.runner_id,
    auth_token: config.auth_token,
    auth_token_env: config.auth_token_env,
    auth_token_file: config.auth_token_file,
  }, env);
  const store = providedStore || new RunnerStore(join(config.state_dir, 'runner.sqlite'));
  const recovered = store.recoverOnStartup();

  const drivers = new Map();
  if (providedDrivers) {
    for (const [k, v] of Object.entries(providedDrivers)) drivers.set(k, v);
  } else {
    if (config.allowed_executors.includes('codex-cli')) {
      drivers.set('codex-cli', createRemoteCodexDriver({ config, baseEnv: env }));
    }
    if (config.allowed_executors.includes('antigravity-cli')) {
      drivers.set('antigravity-cli', createRemoteAgyDriver({ config, baseEnv: env }));
    }
  }

  const liveRuns = new Map(); // work_id -> { abort: AbortController, promise, pidGroup }
  const liveReviews = new Map(); // review_id -> { reviewId, workId, parentRevision, abort: AbortController, promise }
  const liveInteractions = new Map(); // interaction_id -> { resolve, reject, timer, cleanup }
  const liveMemQueries = new Map(); // query_id -> { queryId, workId, parentRevision, tool, arguments, cachedRevision, created, resolve, reject, timer, cleanup }
  const memToolCache = new MemToolCache(config.state_dir);
  let closing = false;

  async function cancelWorkReviews(workId) {
    const matching = [...liveReviews.values()].filter(r => r.workId === workId);
    if (!matching.length) return;
    for (const r of matching) r.abort.abort();
    await Promise.race([
      Promise.allSettled(matching.map(r => r.promise)),
      new Promise(resolve => setTimeout(resolve, 5000).unref()),
    ]);
  }

  const availableWorkspaceNames = () => Object.keys(config.workspaces || {});

  function parseMemoryReadOption(raw) {
    if (!isObj(raw) || raw.enabled !== true) return { enabled: false, prompt: '' };
    const prompt = typeof raw.prompt === 'string' ? raw.prompt.slice(0, 32000) : '';
    return { enabled: true, prompt };
  }

  function settleLiveMemQuery(queryId, err, response) {
    const entry = liveMemQueries.get(queryId);
    if (!entry) return;
    liveMemQueries.delete(queryId);
    clearTimeout(entry.timer);
    entry.cleanup?.();
    err ? entry.reject(err) : entry.resolve(response);
  }

  function cancelWorkMemQueries(workId, reason = 'work_ended') {
    for (const [queryId, entry] of [...liveMemQueries.entries()]) {
      if (entry.workId === workId) {
        settleLiveMemQuery(queryId, Error(`remote_mem_query_${reason}`));
      }
    }
  }

  function pendingMemQueriesForWork(workId) {
    const list = [];
    for (const entry of liveMemQueries.values()) {
      if (entry.workId !== workId) continue;
      list.push({
        query_id: entry.queryId,
        work_id: entry.workId,
        parent_revision: entry.parentRevision,
        tool: entry.tool,
        arguments: entry.arguments,
        ...(entry.cachedRevision !== undefined ? { cached_revision: entry.cachedRevision } : {}),
        created: entry.created,
      });
    }
    return list;
  }

  function createMemQueryWaiter({ workId, parentRevision, tool, arguments: args, cachedRevision, signal }) {
    if (signal?.aborted) return Promise.reject(Error('remote_mem_query_aborted'));
    if (closing) return Promise.reject(Error('runner_closing'));
    const activeForWork = pendingMemQueriesForWork(workId).length;
    if (activeForWork >= MAX_PENDING_MEM_QUERIES_PER_WORK) {
      return Promise.reject(Error('remote_mem_query_concurrency_limit'));
    }
    const queryId = randomUUID();
    const created = Date.now();
    return new Promise((resolve, reject) => {
      const onAbort = () => settleLiveMemQuery(queryId, Error('remote_mem_query_aborted'));
      const timer = setTimeout(() => {
        settleLiveMemQuery(queryId, Error('remote_mem_query_timeout'));
      }, DEFAULT_MEM_QUERY_TIMEOUT_MS);
      timer.unref();
      const cleanup = () => signal?.removeEventListener('abort', onAbort);
      liveMemQueries.set(queryId, {
        queryId,
        workId,
        parentRevision,
        tool,
        arguments: args,
        ...(Number.isSafeInteger(cachedRevision) && cachedRevision >= 1 ? { cachedRevision } : {}),
        created,
        resolve,
        reject,
        timer,
        cleanup,
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      store.notify(workId);
    });
  }

  function settleLiveInteraction(interactionId, err, response) {
    const entry = liveInteractions.get(interactionId);
    if (!entry) return;
    liveInteractions.delete(interactionId);
    clearTimeout(entry.timer);
    entry.cleanup?.();
    err ? entry.reject(err) : entry.resolve(response);
  }

  function createInteractionWaiter({ workId, parentRevision, kind, summary, choices, payload, signal }) {
    if (signal?.aborted) return Promise.reject(Error('interaction_aborted'));
    let interactionId = shortId('i');
    while (store.getInteraction(interactionId)) interactionId = shortId('i');
    const record = store.createInteraction({
      interactionId,
      workId,
      parentRevision,
      kind,
      summary,
      choices,
      payload,
      ttlMs: config.interaction_ttl_ms,
    });
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        store.closeInteraction(interactionId, 'cancelled');
        settleLiveInteraction(interactionId, Error('interaction_cancelled'));
      };
      const timer = setTimeout(() => {
        store.closeInteraction(interactionId, 'expired');
        const denyChoice = (record.choices || []).find(c => ['deny', 'cancel', 'decline', 'stop'].includes(c.id))
          || (record.choices || []).at(-1);
        settleLiveInteraction(interactionId, null, {
          decision: denyChoice?.id || 'cancel',
          text: '原生交互等待超时，按拒绝处理。',
        });
      }, config.interaction_ttl_ms);
      timer.unref();
      const cleanup = () => signal?.removeEventListener('abort', onAbort);
      liveInteractions.set(interactionId, { resolve, reject, timer, cleanup });
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  function validateInteractionResponse(interaction, input) {
    const decision = typeof input?.decision === 'string' ? input.decision.trim() : '';
    if (!decision || !interaction.choices.some(c => c.id === decision)) {
      throw Object.assign(Error('invalid_interaction_choice'), { status: 400, error_code: 'invalid_choice' });
    }
    const response = { decision };
    if (input.text !== undefined) {
      if (typeof input.text !== 'string' || input.text.length > 64000) {
        throw Object.assign(Error('interaction_text_too_large'), { status: 400, error_code: 'invalid_reply' });
      }
      response.text = input.text;
    }
    if (input.payload !== undefined) {
      if (JSON.stringify(input.payload).length > 64000) {
        throw Object.assign(Error('interaction_payload_too_large'), { status: 400, error_code: 'invalid_reply' });
      }
      // Only structured elicitation form payloads are forwarded; never accept arbitrary permission escalation overrides.
      if (interaction.kind === 'input') response.payload = input.payload;
    }
    return response;
  }

  function startBackgroundRun(runRow, { instruction, nativeOptions, runtime, driver, resumeSessionId = null, priorOptionKeys = [], branchStatusEnabled = false, memoryRead = { enabled: false, prompt: '' } }) {
    const abort = new AbortController();
    const live = { abort, pidGroup: null, promise: null, handle: null, parentRevision: Number(runRow.parent_revision) };
    liveRuns.set(runRow.work_id, live);
    const queryMemory = memoryRead?.enabled
      ? memToolCache.createSessionProxy(runRow.parent_instance_id, ({ tool, arguments: args, cachedRevision, signal }) =>
        createMemQueryWaiter({
          workId: runRow.work_id,
          parentRevision: runRow.parent_revision,
          tool,
          arguments: args,
          cachedRevision,
          signal: signal ? AbortSignal.any([abort.signal, signal]) : abort.signal,
        }),
      )
      : undefined;

    const onBranchStatus = branchStatusEnabled
      ? async report => {
        if (abort.signal.aborted) return { ignored: true };
        if (report.kind === 'progress') {
          store.appendEvent(runRow.work_id, runRow.parent_revision, 'branch_status', {
            kind: 'progress',
            call_id: report.callId,
            background: report.background,
            message: report.message,
            phase: report.phase || '',
          });
          return { kind: 'progress' };
        }
        if (report.kind === 'artifact') {
          const rec = store.recordArtifact({
            workId: runRow.work_id,
            parentRevision: runRow.parent_revision,
            emitEvent: false,
            ...report.artifact,
          });
          store.appendEvent(runRow.work_id, runRow.parent_revision, 'branch_status', {
            kind: 'artifact',
            call_id: report.callId,
            background: report.background,
            message: report.message,
            phase: report.phase || '',
            artifact: {
              artifact_id: rec.artifact_id,
              name: rec.name,
              format: rec.format,
              size: rec.size,
              sha256: rec.sha256,
            },
            candidate_meta: {
              ...(report.candidate?.artifact_id ? { artifact_id: report.candidate.artifact_id } : {}),
              ...(report.candidate?.expected_revision !== undefined ? { expected_revision: report.candidate.expected_revision } : {}),
              title: report.candidate?.title || rec.name,
              summary: report.candidate?.summary || report.message,
              format: rec.format,
            },
          });
          return { kind: 'artifact', artifact_id: rec.artifact_id };
        }
        if (report.kind === 'question') {
          store.appendEvent(runRow.work_id, runRow.parent_revision, 'branch_question', {
            call_id: report.callId,
            background: report.background,
            message: report.message,
            phase: report.phase || '',
          });
          return { kind: 'question' };
        }
        return {};
      }
      : undefined;

    live.promise = (async () => {
      try {
        const outcome = await driver.run({
          workId: runRow.work_id,
          parentRevision: runRow.parent_revision,
          title: runRow.title,
          instruction,
          workspaceDir: runRow.workspace_dir,
          outputDir: runRow.output_dir,
          nativeOptions,
          runtime,
          ...(resumeSessionId ? { resumeSessionId } : {}),
          priorOptionKeys,
          branchStatusEnabled,
          ...(onBranchStatus ? { onBranchStatus } : {}),
          ...(memoryRead?.enabled ? { memoryRead, queryMemory } : {}),
          signal: abort.signal,
          onHandle: handle => {
            if (liveRuns.get(runRow.work_id) === live) live.handle = handle || null;
          },
          onPidGroup: pid => {
            live.pidGroup = pid;
            store.setPidGroup(runRow.work_id, pid);
          },
          onSessionId: sid => store.setSessionId(runRow.work_id, sid),
          onProgress: msg => {
            if (!abort.signal.aborted && msg) {
              store.appendEvent(runRow.work_id, runRow.parent_revision, 'progress', { message: msg });
            }
          },
          requestInteraction: req => createInteractionWaiter({
            workId: runRow.work_id,
            parentRevision: runRow.parent_revision,
            ...req,
          }),
          onArtifacts: items => {
            for (const item of items) {
              store.recordArtifact({
                workId: runRow.work_id,
                parentRevision: runRow.parent_revision,
                ...item,
              });
            }
          },
        });
        if (outcome?.sessionId) store.setSessionId(runRow.work_id, outcome.sessionId);
        if (outcome?.waitingReply) {
          store.cancelWorkInteractions(runRow.work_id, 'waiting_reply');
          cancelWorkMemQueries(runRow.work_id, 'waiting_reply');
          const finalRun = store.getRun(runRow.work_id);
          if (store.finishRun(runRow.work_id, 'waiting_reply', { error: outcome.waitingReply.message })) {
            store.appendEvent(runRow.work_id, runRow.parent_revision, 'waiting_reply', {
              call_id: outcome.waitingReply.callId,
              background: outcome.waitingReply.background,
              message: outcome.waitingReply.message,
              phase: outcome.waitingReply.phase || '',
              session_id: outcome.sessionId || finalRun?.session_id || null,
            });
          }
          return;
        }
        store.cancelWorkInteractions(runRow.work_id, 'work_completed');
        cancelWorkMemQueries(runRow.work_id, 'work_completed');
        if (store.finishRun(runRow.work_id, 'completed', { resultText: outcome.text })) {
          const finalRun = store.getRun(runRow.work_id);
          store.appendEvent(runRow.work_id, runRow.parent_revision, 'completed', {
            message: outcome.text,
            plan_only: !!outcome.planOnly,
            session_id: outcome.sessionId || finalRun?.session_id || null,
          });
        }
      } catch (err) {
        store.cancelWorkInteractions(runRow.work_id, abort.signal.aborted ? 'cancelled' : 'failed');
        cancelWorkMemQueries(runRow.work_id, abort.signal.aborted ? 'cancelled' : 'failed');
        const cancelled = abort.signal.aborted || err?.code === 'REMOTE_CANCELLED';
        const status = cancelled ? 'cancelled' : 'failed';
        const message = String(err?.message || err || (cancelled ? '任务已取消。' : '远端执行失败。'));
        if (store.finishRun(runRow.work_id, status, { error: message })) {
          store.appendEvent(runRow.work_id, runRow.parent_revision, status, { error: message });
        }
      } finally {
        live.handle = null;
        if (liveRuns.get(runRow.work_id) === live) liveRuns.delete(runRow.work_id);
      }
    })();
  }

  async function handleOp(body, reqSignal) {
    const op = String(body.op || '');
    if (body.version !== REMOTE_BRANCH_PROTOCOL_VERSION) {
      throw Object.assign(Error('remote_protocol_version_mismatch'), { status: 400, error_code: 'protocol_version_mismatch' });
    }
    if (op === 'remote_handshake') {
      const runtimePolicy = {};
      if (config.allowed_executors.includes('codex-cli') && drivers.has('codex-cli') && Object.keys(config.codex?.runtime_policy || {}).length) {
        runtimePolicy['codex-cli'] = config.codex.runtime_policy;
      }
      if (config.allowed_executors.includes('antigravity-cli') && drivers.has('antigravity-cli') && Object.keys(config.antigravity?.runtime_policy || {}).length) {
        runtimePolicy['antigravity-cli'] = config.antigravity.runtime_policy;
      }
      const hostFacts = detectRunnerHostFacts(config);
      const environmentSummary = buildRemoteEnvironmentSummary(config);
      return {
        version: REMOTE_BRANCH_PROTOCOL_VERSION,
        kind: 'runner',
        no_main: true,
        runner_id: config.runner_id,
        description: config.description,
        host: { platform: hostFacts.platform, arch: hostFacts.arch, shell: hostFacts.shell },
        environment_summary: environmentSummary,
        capabilities: {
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
        },
        executors: config.allowed_executors.filter(ex => drivers.has(ex)),
        workspaces: availableWorkspaceNames(),
        max_concurrent: config.max_concurrent,
        ...(Object.keys(runtimePolicy).length ? { runtime_policy: runtimePolicy } : {}),
      };
    }
    if (op === 'remote_submit') {
      if (closing) throw Object.assign(Error('runner_closing'), { status: 503, error_code: 'runner_closing' });
      const workId = typeof body.work_id === 'string' && body.work_id.trim() ? body.work_id.trim() : '';
      const parentInstanceId = typeof body.parent_instance_id === 'string' && body.parent_instance_id.trim() ? body.parent_instance_id.trim() : '';
      const parentTaskId = typeof body.parent_task_id === 'string' && body.parent_task_id.trim() ? body.parent_task_id.trim() : '';
      const parentRevision = Number(body.parent_revision);
      const executor = typeof body.executor === 'string' ? body.executor.trim() : '';
      const title = typeof body.title === 'string' ? body.title.trim() : '';
      const instruction = typeof body.instruction === 'string' ? body.instruction : '';
      if (!workId || !parentInstanceId || !parentTaskId || !Number.isSafeInteger(parentRevision) || parentRevision < 1) {
        throw Object.assign(Error('remote_submit_identity_invalid'), { status: 400, error_code: 'invalid_submit' });
      }
      if (!title || title.length > 240 || !instruction.trim() || Buffer.byteLength(instruction, 'utf8') > MAX_INSTRUCTION_BYTES) {
        throw Object.assign(Error('remote_submit_payload_invalid'), { status: 400, error_code: 'invalid_submit' });
      }
      // Idempotent replay for the same work_id
      const existing = store.getRun(workId);
      if (existing) {
        if (existing.parent_instance_id !== parentInstanceId || existing.parent_task_id !== parentTaskId) {
          throw Object.assign(Error('remote_work_id_conflict'), { status: 409, error_code: 'work_id_conflict' });
        }
        return {
          accepted: true,
          deduped: true,
          work_id: workId,
          status: existing.status,
          latest_seq: store.latestSeq(workId),
          pending_interactions: store.pendingInteractions(workId),
        };
      }
      if (!config.allowed_executors.includes(executor) || !drivers.has(executor)) {
        throw Object.assign(Error('remote_executor_not_allowed:' + executor), { status: 403, error_code: 'executor_not_allowed' });
      }
      const driver = drivers.get(executor);
      const nativeOptions = isObj(body.native_options) ? body.native_options : {};
      // Validate executor native options & permissions synchronously before allocating slots.
      let validated;
      try {
        validated = driver.validateSubmit({
          native_options: nativeOptions,
          runtime: body.runtime,
          hasSession: false,
          priorOptionKeys: [],
        });
      } catch (err) {
        throw Object.assign(Error(String(err?.message || err)), { status: 400, error_code: String(err?.message || 'invalid_native_options') });
      }
      const selectedOptionKeys = Array.isArray(validated?.selectedOptionKeys) ? validated.selectedOptionKeys : [];
      let workspace;
      try {
        workspace = resolveWorkspaceDir(config, nativeOptions.workspace, workId);
      } catch (err) {
        throw Object.assign(Error(String(err?.message || err)), { status: 400, error_code: String(err?.message || 'invalid_workspace') });
      }
      if (store.activeRunCount() >= config.max_concurrent) {
        throw Object.assign(Error('remote_runner_busy'), { status: 429, error_code: 'peer_busy' });
      }
      if (store.hasActiveWorkspace(workspace.workspaceDir)) {
        throw Object.assign(Error('remote_workspace_busy'), { status: 429, error_code: 'workspace_busy' });
      }
      const outputDir = join(config.state_dir, 'runs', workId, 'v' + parentRevision);
      const runRow = store.createRun({
        work_id: workId,
        parent_instance_id: parentInstanceId,
        parent_task_id: parentTaskId,
        parent_revision: parentRevision,
        executor,
        title,
        workspace_key: workspace.workspaceKey,
        workspace_dir: workspace.workspaceDir,
        output_dir: outputDir,
        prior_option_keys: selectedOptionKeys,
      });
      const memoryRead = parseMemoryReadOption(body.memory_read);
      const branchStatusEnabled = body.branch_status === true;
      startBackgroundRun(runRow, { instruction, nativeOptions, runtime: body.runtime, driver, branchStatusEnabled, memoryRead });
      return {
        accepted: true,
        deduped: false,
        work_id: workId,
        status: 'running',
        workspace: workspace.workspaceKey,
        latest_seq: store.latestSeq(workId),
        pending_interactions: [],
        ...(validated?.runtime && Object.keys(validated.runtime).length ? { effective_runtime: validated.runtime } : {}),
        ...(Array.isArray(validated?.runtimeFallbacks) && validated.runtimeFallbacks.length ? { runtime_fallbacks: validated.runtimeFallbacks } : {}),
      };
    }
    if (op === 'remote_steer') {
      const workId = typeof body.work_id === 'string' ? body.work_id.trim() : '';
      const deliveryKey = typeof body.delivery_key === 'string' ? body.delivery_key.trim() : '';
      const parentRevision = Number(body.parent_revision);
      const text = typeof body.text === 'string' ? body.text : '';
      if (
        !workId
        || !deliveryKey
        || deliveryKey.length > 256
        || !Number.isSafeInteger(parentRevision)
        || parentRevision < 1
        || !text.trim()
        || Buffer.byteLength(text, 'utf8') > MAX_INSTRUCTION_BYTES
      ) {
        throw Object.assign(Error('remote_steer_payload_invalid'), { status: 400, error_code: 'invalid_steer' });
      }
      const existingDelivery = store.getDelivery(deliveryKey);
      if (existingDelivery) {
        if (existingDelivery.work_id !== workId) {
          throw Object.assign(Error('remote_delivery_key_conflict'), { status: 409, error_code: 'delivery_key_conflict' });
        }
        if (existingDelivery.status === 'delivered') {
          return {
            accepted: true,
            deduped: true,
            status: 'delivered',
            delivery_key: deliveryKey,
            work_id: workId,
            receipt: existingDelivery.receipt,
          };
        }
        if (existingDelivery.status === 'accepted') {
          return {
            accepted: true,
            deduped: true,
            status: 'accepted',
            delivery_key: deliveryKey,
            work_id: workId,
            receipt: null,
          };
        }
      }
      const run = store.getRun(workId);
      if (!run) {
        throw Object.assign(Error('remote_work_not_found'), { status: 404, error_code: 'work_not_found' });
      }
      const live = liveRuns.get(workId);
      if (
        closing
        || run.status !== 'running'
        || Number(run.parent_revision) !== parentRevision
        || !live
        || typeof live.handle?.steer !== 'function'
      ) {
        throw Object.assign(Error('remote_work_not_running'), {
          status: 409,
          error_code: 'work_not_running',
          details: { effect: 'none', status: run.status, current_revision: Number(run.parent_revision) },
        });
      }
      store.recordDeliveryAccepted({
        delivery_key: deliveryKey,
        work_id: workId,
        parent_revision: parentRevision,
        text,
      });
      try {
        const steered = await live.handle.steer({ deliveryKey, text });
        const entryId = typeof steered?.entryId === 'string' && steered.entryId.trim() ? steered.entryId.trim() : '';
        if (!entryId) throw Error('remote_steer_entry_id_missing');
        const latestRun = store.getRun(workId) || run;
        const receipt = {
          work_id: workId,
          parent_revision: parentRevision,
          executor: latestRun.executor,
          session_id: steered?.sessionId || latestRun.session_id || null,
          delivery_key: deliveryKey,
          entry_id: entryId,
          accepted_at: Date.now(),
        };
        store.markDeliveryDelivered(deliveryKey, receipt);
        store.appendEvent(workId, parentRevision, 'delivery_acked', { delivery_key: deliveryKey, receipt });
        return {
          accepted: true,
          deduped: false,
          status: 'delivered',
          delivery_key: deliveryKey,
          work_id: workId,
          receipt,
        };
      } catch (err) {
        if (err?.effect === 'none' || err?.code === 'REMOTE_STEER_NO_EFFECT') {
          store.deleteDelivery(deliveryKey);
          const curRun = store.getRun(workId) || run;
          throw Object.assign(Error(String(err?.message || 'remote_work_not_running')), {
            status: 409,
            error_code: 'work_not_running',
            details: { effect: 'none', status: curRun.status, current_revision: Number(curRun.parent_revision) },
          });
        }
        throw Object.assign(Error(String(err?.message || 'remote_steer_uncertain')), {
          status: 502,
          error_code: 'steer_uncertain',
        });
      }
    }
    if (op === 'remote_inspect_delivery') {
      const workId = typeof body.work_id === 'string' ? body.work_id.trim() : '';
      const deliveryKey = typeof body.delivery_key === 'string' ? body.delivery_key.trim() : '';
      if (!workId || !deliveryKey || deliveryKey.length > 256) {
        throw Object.assign(Error('remote_inspect_delivery_invalid'), { status: 400, error_code: 'invalid_inspect_delivery' });
      }
      const rec = store.getDelivery(deliveryKey);
      if (!rec || rec.work_id !== workId) {
        return { work_id: workId, delivery_key: deliveryKey, status: 'missing', receipt: null };
      }
      if (rec.status === 'delivered') {
        return { work_id: workId, delivery_key: deliveryKey, status: 'delivered', receipt: rec.receipt };
      }
      if (rec.status === 'accepted') {
        const run = store.getRun(workId);
        const live = liveRuns.get(workId);
        const driver = run ? drivers.get(run.executor) : undefined;
        let found = null;
        if (typeof live?.handle?.inspectDelivery === 'function') {
          try {
            found = await live.handle.inspectDelivery({
              deliveryKey,
              text: rec.text,
              sessionId: run?.session_id || null,
              workspaceDir: run?.workspace_dir || null,
            });
          } catch {}
        } else if (run?.session_id && typeof driver?.inspectDelivery === 'function') {
          try {
            found = await driver.inspectDelivery({
              deliveryKey,
              text: rec.text,
              sessionId: run.session_id,
              workspaceDir: run.workspace_dir,
            });
          } catch {}
        }
        if (found?.entryId) {
          const receipt = {
            work_id: workId,
            parent_revision: rec.parent_revision,
            executor: run?.executor || null,
            session_id: found.sessionId || run?.session_id || null,
            delivery_key: deliveryKey,
            entry_id: String(found.entryId),
            accepted_at: Date.now(),
          };
          store.markDeliveryDelivered(deliveryKey, receipt);
          store.appendEvent(workId, rec.parent_revision, 'delivery_acked', { delivery_key: deliveryKey, receipt });
          return { work_id: workId, delivery_key: deliveryKey, status: 'delivered', receipt };
        }
        return { work_id: workId, delivery_key: deliveryKey, status: 'accepted', receipt: null };
      }
      return { work_id: workId, delivery_key: deliveryKey, status: rec.status, receipt: rec.receipt ?? null };
    }
    if (op === 'remote_resume') {
      if (closing) throw Object.assign(Error('runner_closing'), { status: 503, error_code: 'runner_closing' });
      const workId = typeof body.work_id === 'string' && body.work_id.trim() ? body.work_id.trim() : '';
      const parentInstanceId = typeof body.parent_instance_id === 'string' && body.parent_instance_id.trim() ? body.parent_instance_id.trim() : '';
      const parentTaskId = typeof body.parent_task_id === 'string' && body.parent_task_id.trim() ? body.parent_task_id.trim() : '';
      const parentRevision = Number(body.parent_revision);
      const executor = typeof body.executor === 'string' ? body.executor.trim() : '';
      const title = typeof body.title === 'string' ? body.title.trim() : '';
      const instruction = typeof body.instruction === 'string' ? body.instruction : '';
      if (!workId || !parentInstanceId || !parentTaskId || !Number.isSafeInteger(parentRevision) || parentRevision < 1) {
        throw Object.assign(Error('remote_resume_identity_invalid'), { status: 400, error_code: 'invalid_resume' });
      }
      if (!title || title.length > 240 || !instruction.trim() || Buffer.byteLength(instruction, 'utf8') > MAX_INSTRUCTION_BYTES) {
        throw Object.assign(Error('remote_resume_payload_invalid'), { status: 400, error_code: 'invalid_resume' });
      }
      const run = store.getRun(workId);
      if (!run) {
        throw Object.assign(Error('remote_work_not_found'), { status: 404, error_code: 'work_not_found' });
      }
      if (run.parent_instance_id !== parentInstanceId || run.parent_task_id !== parentTaskId || run.executor !== executor) {
        throw Object.assign(Error('remote_work_id_conflict'), { status: 409, error_code: 'work_id_conflict' });
      }
      const resumeKey = typeof body.resume_key === 'string' && body.resume_key.trim() ? body.resume_key.trim().slice(0, 256) : null;
      const deliveryKeys = Array.isArray(body.delivery_keys)
        ? [...new Set(body.delivery_keys.filter(k => typeof k === 'string' && k.trim()).map(k => k.trim().slice(0, 256)))]
        : [];
      const isSameRevisionWaitingReplyResume = parentRevision === Number(run.parent_revision)
        && run.status === 'waiting_reply'
        && Boolean(resumeKey)
        && resumeKey !== (run.last_resume_key || null);

      if (parentRevision === Number(run.parent_revision) && !isSameRevisionWaitingReplyResume) {
        const deliveryReceipts = {};
        for (const key of deliveryKeys) {
          const rec = store.getDelivery(key);
          if (rec?.status === 'delivered' && rec.receipt) deliveryReceipts[key] = rec.receipt;
        }
        return {
          accepted: true,
          deduped: true,
          work_id: workId,
          parent_revision: Number(run.parent_revision),
          status: run.status,
          workspace: run.workspace_key,
          latest_seq: store.latestSeq(workId),
          pending_interactions: store.pendingInteractions(workId),
          ...(Object.keys(deliveryReceipts).length ? { delivery_receipts: deliveryReceipts } : {}),
        };
      }
      if (parentRevision < Number(run.parent_revision)) {
        throw Object.assign(Error('remote_revision_stale'), { status: 409, error_code: 'revision_stale' });
      }
      if (run.status === 'running' || !TERMINAL.has(run.status)) {
        throw Object.assign(Error('remote_work_still_running'), { status: 409, error_code: 'work_still_running' });
      }
      if (!config.allowed_executors.includes(executor) || !drivers.has(executor)) {
        throw Object.assign(Error('remote_executor_not_allowed:' + executor), { status: 403, error_code: 'executor_not_allowed' });
      }
      await cancelWorkReviews(workId);
      const driver = drivers.get(executor);
      const nativeOptions = isObj(body.native_options) ? body.native_options : {};
      const priorOptionKeys = Array.isArray(run.prior_option_keys) ? run.prior_option_keys : [];
      let validated;
      try {
        validated = driver.validateSubmit({
          native_options: nativeOptions,
          runtime: body.runtime,
          hasSession: Boolean(run.session_id),
          priorOptionKeys,
        });
      } catch (err) {
        throw Object.assign(Error(String(err?.message || err)), { status: 400, error_code: String(err?.message || 'invalid_native_options') });
      }
      const selectedOptionKeys = Array.isArray(validated?.selectedOptionKeys) ? validated.selectedOptionKeys : [];
      if (store.activeRunCount() >= config.max_concurrent) {
        throw Object.assign(Error('remote_runner_busy'), { status: 429, error_code: 'peer_busy' });
      }
      if (store.hasActiveWorkspace(run.workspace_dir, workId)) {
        throw Object.assign(Error('remote_workspace_busy'), { status: 429, error_code: 'workspace_busy' });
      }
      const outputDir = join(config.state_dir, 'runs', workId, 'v' + parentRevision);
      const mergedOptionKeys = [...new Set([...priorOptionKeys, ...selectedOptionKeys])].sort();
      const resumedRun = store.resumeRun({
        work_id: workId,
        parent_revision: parentRevision,
        title,
        output_dir: outputDir,
        prior_option_keys: mergedOptionKeys,
        resume_key: resumeKey,
      });
      if (!resumedRun) {
        throw Object.assign(Error('remote_work_still_running'), { status: 409, error_code: 'work_still_running' });
      }
      const deliveryReceipts = {};
      const acceptedAt = Date.now();
      for (const key of deliveryKeys) {
        const existing = store.getDelivery(key);
        if (existing?.status === 'delivered' && existing.receipt) {
          deliveryReceipts[key] = existing.receipt;
          continue;
        }
        if (!existing) {
          store.recordDeliveryAccepted({
            delivery_key: key,
            work_id: workId,
            parent_revision: parentRevision,
            text: instruction,
          });
        }
        const receipt = {
          work_id: workId,
          parent_revision: parentRevision,
          executor,
          session_id: run.session_id || null,
          delivery_key: key,
          entry_id: `resume:${resumeKey || `${parentRevision}:${acceptedAt}`}`,
          accepted_at: acceptedAt,
        };
        store.markDeliveryDelivered(key, receipt);
        deliveryReceipts[key] = receipt;
      }
      const memoryRead = parseMemoryReadOption(body.memory_read);
      const branchStatusEnabled = body.branch_status === true;
      startBackgroundRun(resumedRun, {
        instruction,
        nativeOptions,
        runtime: body.runtime,
        driver,
        resumeSessionId: run.session_id || null,
        priorOptionKeys,
        branchStatusEnabled,
        memoryRead,
      });
      return {
        accepted: true,
        deduped: false,
        work_id: workId,
        parent_revision: parentRevision,
        status: 'running',
        workspace: resumedRun.workspace_key,
        latest_seq: store.latestSeq(workId),
        pending_interactions: [],
        ...(Object.keys(deliveryReceipts).length ? { delivery_receipts: deliveryReceipts } : {}),
        ...(validated?.runtime && Object.keys(validated.runtime).length ? { effective_runtime: validated.runtime } : {}),
        ...(Array.isArray(validated?.runtimeFallbacks) && validated.runtimeFallbacks.length ? { runtime_fallbacks: validated.runtimeFallbacks } : {}),
      };
    }
    if (op === 'remote_poll_events') {
      const workId = typeof body.work_id === 'string' ? body.work_id.trim() : '';
      const run = store.getRun(workId);
      if (!run) throw Object.assign(Error('remote_work_not_found'), { status: 404, error_code: 'work_not_found' });
      const afterSeq = Math.max(0, Number(body.after_seq) || 0);
      const limit = Math.max(1, Math.min(200, Number(body.limit) || 50));
      const waitMs = Math.max(0, Math.min(MAX_LONG_POLL_WAIT_MS, Number(body.wait_ms) || 0));
      const knownMemIds = new Set(Array.isArray(body.known_mem_query_ids) ? body.known_mem_query_ids.map(String) : []);
      store.expireStaleInteractions(workId);
      let events = store.pollEvents(workId, afterSeq, limit);
      let pendingMem = pendingMemQueriesForWork(workId);
      let unseenMem = pendingMem.filter(q => !knownMemIds.has(q.query_id));
      const hasLiveReview = [...liveReviews.values()].some(r => r.workId === workId);
      if (!events.length && !unseenMem.length && waitMs > 0 && (run.status === 'running' || hasLiveReview) && !closing) {
        await store.waitForChange(workId, waitMs, reqSignal);
        store.expireStaleInteractions(workId);
        events = store.pollEvents(workId, afterSeq, limit);
        pendingMem = pendingMemQueriesForWork(workId);
      }
      const current = store.getRun(workId);
      return {
        work_id: workId,
        status: current.status,
        events,
        latest_seq: store.latestSeq(workId),
        pending_interactions: store.pendingInteractions(workId),
        pending_mem_queries: pendingMem,
      };
    }
    if (op === 'remote_get_work_state') {
      const workId = typeof body.work_id === 'string' ? body.work_id.trim() : '';
      const run = store.getRun(workId);
      if (!run) {
        return {
          work_id: workId,
          status: 'missing',
          parent_revision: null,
          session_id: null,
          resumable: false,
          active_children: 0,
          latest_seq: 0,
          pending_interactions: [],
          artifacts: [],
        };
      }
      store.expireStaleInteractions(workId);
      const live = liveRuns.get(workId);
      const activeChildren = live || (run.pid_group && groupAlive(Number(run.pid_group))) ? 1 : 0;
      return {
        work_id: workId,
        status: run.status,
        parent_task_id: run.parent_task_id,
        title: run.title,
        parent_revision: Number(run.parent_revision),
        executor: run.executor,
        workspace: run.workspace_key,
        session_id: run.session_id || null,
        resumable: TERMINAL.has(run.status),
        latest_seq: store.latestSeq(workId),
        active_children: activeChildren,
        pending_interactions: store.pendingInteractions(workId),
        pending_mem_queries: pendingMemQueriesForWork(workId),
        artifacts: store.listArtifacts(workId),
        result_text: run.result_text || null,
        error: run.error || null,
      };
    }
    if (op === 'remote_reply_question') {
      const workId = typeof body.work_id === 'string' ? body.work_id.trim() : '';
      const interactionId = typeof body.interaction_id === 'string' ? body.interaction_id.trim() : '';
      const existing = store.getInteraction(interactionId);
      if (!existing || existing.work_id !== workId) {
        throw Object.assign(Error('question_stale'), { status: 409, error_code: 'question_stale' });
      }
      const response = validateInteractionResponse(existing, body);
      const saved = store.respondInteraction(interactionId, response);
      if (!saved.accepted) {
        throw Object.assign(Error(saved.reason || 'question_stale'), { status: 409, error_code: 'question_stale' });
      }
      settleLiveInteraction(interactionId, null, response);
      return { accepted: true, interaction_id: interactionId, decision: response.decision };
    }
    if (op === 'remote_reply_mem_query') {
      const workId = typeof body.work_id === 'string' ? body.work_id.trim() : '';
      const queryId = typeof body.query_id === 'string' ? body.query_id.trim() : '';
      const existing = liveMemQueries.get(queryId);
      if (!existing || existing.workId !== workId) {
        throw Object.assign(Error('mem_query_stale'), { status: 409, error_code: 'mem_query_stale' });
      }
      const serializedSize = Buffer.byteLength(JSON.stringify(body.value ?? body.error ?? null), 'utf8');
      if (serializedSize > MAX_MEM_QUERY_RESPONSE_BYTES) {
        settleLiveMemQuery(queryId, Error('remote_mem_query_response_too_large'));
        throw Object.assign(Error('mem_query_response_too_large'), { status: 413, error_code: 'payload_too_large' });
      }
      if (body.ok === false) {
        const msg = typeof body.error === 'string'
          ? body.error
          : (body.error && typeof body.error.message === 'string' ? body.error.message : 'remote_mem_query_failed');
        const err = Object.assign(Error(msg), { code: body.error?.code || 'REMOTE_MEM_QUERY_FAILED' });
        settleLiveMemQuery(queryId, err);
      } else if (body.not_modified === true) {
        settleLiveMemQuery(queryId, null, { not_modified: true, revision: Number(body.revision) });
      } else {
        settleLiveMemQuery(queryId, null, { value: body.value });
      }
      return { accepted: true, query_id: queryId };
    }
    if (op === 'remote_review') {
      if (closing) throw Object.assign(Error('runner_closing'), { status: 503, error_code: 'runner_closing' });
      const workId = typeof body.work_id === 'string' ? body.work_id.trim() : '';
      const parentRevision = Number(body.parent_revision);
      const prompt = typeof body.prompt === 'string' ? body.prompt : '';
      if (!workId || !Number.isSafeInteger(parentRevision) || parentRevision < 1 || !prompt.trim() || Buffer.byteLength(prompt, 'utf8') > MAX_INSTRUCTION_BYTES) {
        throw Object.assign(Error('remote_review_payload_invalid'), { status: 400, error_code: 'invalid_review' });
      }
      const run = store.getRun(workId);
      if (!run) throw Object.assign(Error('remote_work_not_found'), { status: 404, error_code: 'work_not_found' });
      if (run.status !== 'completed' || Number(run.parent_revision) !== parentRevision || liveRuns.has(workId)) {
        throw Object.assign(Error('remote_review_requires_completed_business'), { status: 409, error_code: 'review_not_ready' });
      }
      const driver = drivers.get(run.executor);
      if (!driver || typeof driver.review !== 'function') {
        throw Object.assign(Error('remote_review_unsupported'), { status: 400, error_code: 'review_unsupported' });
      }
      const reviewId = randomUUID();
      const reviewAbort = new AbortController();
      const memoryRead = parseMemoryReadOption(body.memory_read);
      const queryMemory = memoryRead.enabled
        ? memToolCache.createSessionProxy(run.parent_instance_id, ({ tool, arguments: args, cachedRevision, signal }) =>
          createMemQueryWaiter({
            workId,
            parentRevision,
            tool,
            arguments: args,
            cachedRevision,
            signal: signal ? AbortSignal.any([reviewAbort.signal, signal]) : reviewAbort.signal,
          }),
        )
        : undefined;
      const latestSeq = store.latestSeq(workId);
      const entry = { reviewId, workId, parentRevision, abort: reviewAbort, promise: null };
      liveReviews.set(reviewId, entry);
      entry.promise = (async () => {
        try {
          const outcome = await driver.review({
            workId,
            parentRevision,
            title: run.title,
            sessionId: run.session_id || null,
            workspaceDir: run.workspace_dir,
            outputDir: run.output_dir,
            prompt,
            runtime: body.runtime,
            ...(memoryRead.enabled ? { memoryRead, queryMemory } : {}),
            signal: reviewAbort.signal,
          });
          store.appendEvent(workId, parentRevision, 'review_completed', {
            review_id: reviewId,
            report: typeof outcome?.report === 'string' ? outcome.report.trim() : '',
          });
        } catch (err) {
          store.appendEvent(workId, parentRevision, 'review_failed', {
            review_id: reviewId,
            error: String(err?.message || err || 'remote_review_failed'),
          });
        } finally {
          cancelWorkMemQueries(workId, 'review_ended');
          liveReviews.delete(reviewId);
          store.notify(workId);
        }
      })();
      return { accepted: true, review_id: reviewId, work_id: workId, parent_revision: parentRevision, latest_seq: latestSeq };
    }
    if (op === 'remote_cancel_review') {
      const reviewId = typeof body.review_id === 'string' ? body.review_id.trim() : '';
      const workId = typeof body.work_id === 'string' ? body.work_id.trim() : '';
      if (reviewId && liveReviews.has(reviewId)) {
        const entry = liveReviews.get(reviewId);
        entry.abort.abort();
        await Promise.race([entry.promise, new Promise(r => setTimeout(r, 5000).unref())]);
        return { cancelled: true, review_id: reviewId };
      }
      if (workId) {
        await cancelWorkReviews(workId);
        return { cancelled: true, work_id: workId };
      }
      return { cancelled: false };
    }
    if (op === 'remote_cancel') {
      const workId = typeof body.work_id === 'string' ? body.work_id.trim() : '';
      await cancelWorkReviews(workId);
      const run = store.getRun(workId);
      if (!run) return { work_id: workId, status: 'missing', already_terminal: true };
      if (TERMINAL.has(run.status)) {
        return { work_id: workId, status: run.status, already_terminal: true };
      }
      store.cancelWorkInteractions(workId, 'cancelled');
      cancelWorkMemQueries(workId, 'cancelled');
      const live = liveRuns.get(workId);
      if (live) {
        live.abort.abort();
        await Promise.race([live.promise, new Promise(r => setTimeout(r, 10000).unref())]);
      } else {
        if (run.pid_group && groupAlive(Number(run.pid_group))) {
          try { process.kill(-Number(run.pid_group), 'SIGTERM'); } catch {}
        }
        if (store.finishRun(workId, 'cancelled', { error: String(body.reason || '上级取消任务。') })) {
          store.appendEvent(workId, run.parent_revision, 'cancelled', { error: String(body.reason || '上级取消任务。') });
        }
      }
      const after = store.getRun(workId);
      return { work_id: workId, status: after.status, already_terminal: false };
    }
    if (op === 'remote_fetch_artifact') {
      const workId = typeof body.work_id === 'string' ? body.work_id.trim() : '';
      const artifactId = typeof body.artifact_id === 'string' ? body.artifact_id.trim() : '';
      const art = store.getArtifact(artifactId);
      if (!art || art.work_id !== workId) {
        throw Object.assign(Error('artifact_not_found'), { status: 404, error_code: 'artifact_not_found' });
      }
      const offset = Math.max(0, Number(body.offset) || 0);
      const length = Math.max(1, Math.min(MAX_ARTIFACT_CHUNK_BYTES, Number(body.length) || MAX_ARTIFACT_CHUNK_BYTES));
      if (offset > art.size) throw Object.assign(Error('artifact_offset_invalid'), { status: 400, error_code: 'invalid_offset' });
      const toRead = Math.min(length, art.size - offset);
      const buf = Buffer.alloc(toRead);
      if (toRead > 0) {
        const fd = openSync(art.path, 'r');
        try { readSync(fd, buf, 0, toRead, offset); } finally { closeSync(fd); }
      }
      return {
        artifact_id: art.artifact_id,
        name: art.name,
        format: art.format,
        size: art.size,
        sha256: art.sha256,
        offset,
        length: toRead,
        eof: offset + toRead >= art.size,
        data_base64: buf.toString('base64'),
      };
    }
    throw Object.assign(Error('remote_op_unsupported:' + op), { status: 400, error_code: 'unsupported_op' });
  }

  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      sendJson(res, 200, { ok: true, runner_id: config.runner_id, version: REMOTE_BRANCH_PROTOCOL_VERSION });
      return;
    }
    if (req.method !== 'POST' || req.url !== '/rpc') {
      sendJson(res, 404, { ok: false, error_code: 'not_found', error: 'Not found' });
      return;
    }
    const reqAbort = new AbortController();
    req.on('close', () => { if (!res.writableEnded) reqAbort.abort(); });
    try {
      const raw = await readBodyLimited(req, MAX_REMOTE_RPC_BYTES);
      let body;
      try { body = JSON.parse(raw); } catch {
        sendJson(res, 400, { ok: false, error_code: 'invalid_json', error: 'Invalid JSON request body.' });
        return;
      }
      if (!isObj(body) || !verifySecret(body.token, expectedToken)) {
        sendJson(res, 401, { ok: false, error_code: 'auth_failed', error: 'Authentication failed.' });
        return;
      }
      const data = await handleOp(body, reqAbort.signal);
      sendJson(res, 200, { ok: true, data });
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 500;
      const error_code = String(err?.error_code || (status === 500 ? 'internal_error' : 'remote_error'));
      sendJson(res, status, {
        ok: false,
        error_code,
        error: String(err?.message || err),
        ...(err?.details !== undefined ? { details: err.details } : {}),
      });
    }
  });

  return {
    config,
    store,
    recovered,
    server,
    async listen() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.listen.port, config.listen.host, () => {
          server.removeListener('error', reject);
          resolve();
        });
      });
      const addr = server.address();
      return { host: addr.address, port: addr.port, url: `http://${addr.address}:${addr.port}` };
    },
    async close() {
      if (closing) return;
      closing = true;
      for (const live of liveRuns.values()) live.abort.abort();
      for (const rev of liveReviews.values()) rev.abort.abort();
      for (const [id] of [...liveInteractions]) settleLiveInteraction(id, Error('runner_closed'));
      for (const [id] of [...liveMemQueries]) settleLiveMemQuery(id, Error('runner_closed'));
      await Promise.allSettled([...liveRuns.values()].map(l => l.promise));
      await Promise.allSettled([...liveReviews.values()].map(r => r.promise));
      await new Promise(resolve => server.close(() => resolve()));
      store.close();
    },
  };
}
