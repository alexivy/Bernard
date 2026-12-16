import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { McpConfig } from './config.js';
import {
  DEFAULT_RPC_TIMEOUT_MS,
  DEFAULT_WAIT_SECONDS,
  MAX_ARTIFACT_CHUNK_BYTES,
  MAX_ARTIFACT_FILE_BYTES,
  MAX_INSTRUCTION_BYTES,
  MAX_LONG_POLL_WAIT_MS,
  MAX_WAIT_SECONDS,
  REMOTE_BRANCH_PROTOCOL_VERSION,
  RemoteArtifactMeta,
  RemoteCancelResult,
  RemoteCapabilities,
  RemoteFetchArtifactChunkResult,
  RemoteHandshakeResult,
  RemoteInspectDeliveryResult,
  RemotePendingInteraction,
  RemotePollEventsResult,
  RemoteReplyQuestionResult,
  RemoteResumeResult,
  RemoteRpcError,
  RemoteRpcInvoker,
  RemoteRunnerEntry,
  RemoteRuntimePolicy,
  RemoteSteerResult,
  RemoteSubmitResult,
  RemoteWorkEvent,
  RemoteWorkStateResult,
  RemoteWorkStatus,
  isPlainObject,
  isRemoteExecutorType,
  isTerminalWorkStatus,
  isWithinRoot,
  remoteHttpRpc,
  resolveRunnerAuthToken,
  validateWorkspaceName,
  shortId,
  workIdFor,
} from './protocol.js';

export const DEFAULT_MAX_INLINE_ARTIFACT_BYTES = 256 * 1024;

export interface ClientCallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface RemoteBranchClientOptions {
  rpc?: RemoteRpcInvoker;
  maxInlineArtifactBytes?: number;
  artifactChunkBytes?: number;
}

export interface RunnerSummary {
  runner_id: string;
  remote_runner_id?: string;
  url: string;
  reachable: boolean;
  description: string;
  configured_executors: string[];
  executors?: string[];
  effective_executors?: string[];
  configured_workspaces: string[];
  workspaces?: string[];
  max_concurrent?: number;
  runtime_policy?: Record<string, RemoteRuntimePolicy>;
  capabilities?: RemoteCapabilities;
  no_main?: boolean;
  version?: number;
  error?: {
    code: string;
    message: string;
    retryable: boolean;
  };
}

export interface ListRunnersResult {
  caller_id: string;
  runners: RunnerSummary[];
}

export interface SubmitParams {
  runner_id: string;
  executor: string;
  title: string;
  instruction: string;
  workspace?: string;
  native_options?: Record<string, unknown>;
  runtime?: Record<string, unknown>;
  task_id?: string;
  wait_seconds?: number;
}

export interface SubmitResponse {
  runner_id: string;
  task_id: string;
  work_id: string;
  executor: string;
  accepted: boolean;
  deduped: boolean;
  status: RemoteWorkStatus;
  is_terminal: boolean;
  workspace?: string;
  parent_revision?: number;
  session_id?: string | null;
  resumable?: boolean;
  latest_seq: number;
  events?: RemoteWorkEvent[];
  pending_interactions: RemotePendingInteraction[];
  artifacts?: RemoteArtifactMeta[];
  result_text?: string | null;
  error?: string | null;
}

export interface WaitParams {
  runner_id: string;
  work_id: string;
  after_seq?: number;
  wait_seconds?: number;
  limit?: number;
}

export interface WaitResponse {
  runner_id: string;
  work_id: string;
  status: RemoteWorkStatus;
  is_terminal: boolean;
  executor?: string;
  workspace?: string;
  parent_revision?: number;
  session_id?: string | null;
  resumable?: boolean;
  latest_seq: number;
  active_children?: number;
  events: RemoteWorkEvent[];
  pending_interactions: RemotePendingInteraction[];
  artifacts?: RemoteArtifactMeta[];
  result_text?: string | null;
  error?: string | null;
}

export interface ReplyInteractionParams {
  runner_id: string;
  work_id: string;
  interaction_id: string;
  decision: string;
  text?: string;
  payload?: unknown;
}

export interface ReplyInteractionResponse extends RemoteReplyQuestionResult {
  runner_id: string;
  work_id: string;
}

export interface SteerParams {
  runner_id: string;
  work_id: string;
  text: string;
  revision?: number;
  delivery_key?: string;
}

export interface SteerResponse extends RemoteSteerResult {
  runner_id: string;
  parent_revision: number;
}

export interface InspectDeliveryParams {
  runner_id: string;
  work_id: string;
  delivery_key: string;
}

export interface InspectDeliveryResponse extends RemoteInspectDeliveryResult {
  runner_id: string;
}

export interface ResumeParams {
  runner_id: string;
  work_id: string;
  instruction: string;
  title?: string;
  revision?: number;
  executor?: string;
  task_id?: string;
  native_options?: Record<string, unknown>;
  runtime?: Record<string, unknown>;
  wait_seconds?: number;
}

export interface ResumeResponse {
  runner_id: string;
  work_id: string;
  parent_revision: number;
  accepted: boolean;
  deduped: boolean;
  status: RemoteWorkStatus;
  is_terminal: boolean;
  executor?: string;
  workspace?: string;
  session_id?: string | null;
  resumable?: boolean;
  latest_seq: number;
  events?: RemoteWorkEvent[];
  pending_interactions: RemotePendingInteraction[];
  artifacts?: RemoteArtifactMeta[];
  result_text?: string | null;
  error?: string | null;
}

export interface CancelParams {
  runner_id: string;
  work_id: string;
  reason?: string;
}

export interface CancelResponse extends RemoteCancelResult {
  runner_id: string;
}

export interface FetchArtifactParams {
  runner_id: string;
  work_id: string;
  artifact_id: string;
  save_path?: string;
}

export interface FetchArtifactResponse {
  runner_id: string;
  work_id: string;
  artifact_id: string;
  name: string;
  format: string;
  size: number;
  sha256: string;
  verified_sha256: true;
  saved_path?: string;
  bytes_written?: number;
  content?: string;
  truncated?: boolean;
  returned_bytes?: number;
  hint?: string;
}

interface KnownWorkRecord {
  taskId: string;
  executor: string;
  title: string;
  workspace?: string;
}

function validateWaitSeconds(raw: number | undefined, defaultValue: number): number {
  if (raw === undefined) return defaultValue;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > MAX_WAIT_SECONDS) {
    throw new RemoteRpcError('invalid_arguments', `wait_seconds must be a number between 0 and ${MAX_WAIT_SECONDS}.`, {
      details: { field: 'wait_seconds' },
    });
  }
  return raw;
}

function validateNonEmptyString(value: unknown, field: string, maxLen = 240): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLen || value.includes('\0')) {
    throw new RemoteRpcError('invalid_arguments', `${field} must be a non-empty string (<= ${maxLen} chars).`, {
      details: { field },
    });
  }
  return value.trim();
}

function validateInstructionText(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
    throw new RemoteRpcError('invalid_arguments', `${field} must be a non-empty string.`, { details: { field } });
  }
  if (Buffer.byteLength(value, 'utf8') > MAX_INSTRUCTION_BYTES) {
    throw new RemoteRpcError('invalid_arguments', `${field} exceeds ${MAX_INSTRUCTION_BYTES} UTF-8 bytes.`, {
      details: { field },
    });
  }
  return value;
}

function sliceUtf8Clean(buf: Buffer, maxBytes: number): { text: string; byteLength: number } {
  if (buf.length <= maxBytes) {
    return { text: buf.toString('utf8'), byteLength: buf.length };
  }
  // Avoid splitting a multi-byte UTF-8 sequence at the truncation boundary.
  let end = maxBytes;
  while (end > 0 && end > maxBytes - 4 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  if (end === 0) end = maxBytes;
  return { text: buf.subarray(0, end).toString('utf8'), byteLength: end };
}

export function resolveSafeArtifactSavePath(
  savePath: string,
  artifactDir: string | undefined,
  platform: NodeJS.Platform = process.platform,
): string {
  if (typeof savePath !== 'string' || !savePath.trim() || /[\0\r\n]/.test(savePath)) {
    throw new RemoteRpcError('artifact_save_path_invalid', 'save_path must be a non-empty path without control characters.');
  }
  const trimmed = savePath.trim();
  if (trimmed.split(/[\\/]+/).includes('..')) {
    throw new RemoteRpcError('artifact_path_traversal', 'save_path must not contain ".." path traversal segments.');
  }
  if (artifactDir) {
    mkdirSync(artifactDir, { recursive: true, mode: 0o700 });
    const canonicalRoot = realpathSync(artifactDir);
    const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(canonicalRoot, trimmed);
    let checkDir = dirname(candidate);
    while (checkDir !== dirname(checkDir)) {
      try { checkDir = realpathSync(checkDir); break; } catch { checkDir = dirname(checkDir); }
    }
    const resolvedTarget = join(checkDir, relative(dirname(candidate), candidate));
    if (candidate === canonicalRoot || !isWithinRoot(canonicalRoot, candidate, platform) || !isWithinRoot(canonicalRoot, checkDir, platform)) {
      throw new RemoteRpcError(
        'artifact_path_outside_dir',
        `save_path must resolve strictly inside configured artifact_dir (${artifactDir}).`,
      );
    }
    return resolvedTarget;
  }
  if (!isAbsolute(trimmed)) {
    throw new RemoteRpcError(
      'artifact_save_path_not_absolute',
      'save_path must be an absolute path when --artifact-dir is not configured.',
    );
  }
  return resolve(trimmed);
}

function writeArtifactAtomic(targetPath: string, data: Buffer): void {
  const parentDir = dirname(targetPath);
  mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  const tempPath = join(parentDir, `.${basename(targetPath)}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tempPath, data, { flag: 'wx', mode: 0o600 });
    renameSync(tempPath, targetPath);
  } catch (err) {
    try {
      unlinkSync(tempPath);
    } catch {
      // Ignore cleanup error when temp file was never created.
    }
    throw err;
  }
}

export class RemoteBranchClient {
  readonly config: McpConfig;
  private readonly runnersById: Map<string, RemoteRunnerEntry>;
  private readonly disabledRunnerIds: Set<string>;
  private readonly rpc: RemoteRpcInvoker;
  private readonly maxInlineArtifactBytes: number;
  private readonly artifactChunkBytes: number;
  private readonly knownWorks = new Map<string, KnownWorkRecord>();

  constructor(config: McpConfig, options: RemoteBranchClientOptions = {}) {
    this.config = config;
    this.runnersById = new Map(config.runners.map((r) => [r.id, r]));
    this.disabledRunnerIds = new Set(config.disabledRunnerIds);
    this.rpc = options.rpc ?? remoteHttpRpc;
    this.maxInlineArtifactBytes = options.maxInlineArtifactBytes ?? DEFAULT_MAX_INLINE_ARTIFACT_BYTES;
    this.artifactChunkBytes = Math.max(
      1,
      Math.min(MAX_ARTIFACT_CHUNK_BYTES, options.artifactChunkBytes ?? MAX_ARTIFACT_CHUNK_BYTES),
    );
  }

  get callerId(): string {
    return this.config.callerId;
  }

  private getRunner(runnerId: string): RemoteRunnerEntry {
    const cleanId = validateNonEmptyString(runnerId, 'runner_id', 64);
    const runner = this.runnersById.get(cleanId);
    if (runner) return runner;
    if (this.disabledRunnerIds.has(cleanId)) {
      throw new RemoteRpcError('runner_disabled', `Runner "${cleanId}" is disabled in configuration.`);
    }
    const available = [...this.runnersById.keys()];
    throw new RemoteRpcError(
      'runner_not_found',
      `Unknown runner "${cleanId}". Available runners: ${available.length ? available.join(', ') : '(none)'}.`,
      { details: { available_runners: available } },
    );
  }

  private tokenFor(runner: RemoteRunnerEntry): string {
    return resolveRunnerAuthToken(runner, this.config.env, this.config.platform);
  }

  private callRunner<T>(
    runner: RemoteRunnerEntry,
    op: string,
    body: Record<string, unknown>,
    options: ClientCallOptions = {},
  ): Promise<T> {
    const token = this.tokenFor(runner);
    return this.rpc<T>(
      runner.url,
      { op, version: REMOTE_BRANCH_PROTOCOL_VERSION, token, ...body },
      { timeoutMs: options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS, signal: options.signal },
    );
  }

  async listRunners(params: { runner_id?: string } = {}, options: ClientCallOptions = {}): Promise<ListRunnersResult> {
    const targets = params.runner_id !== undefined
      ? [this.getRunner(params.runner_id)]
      : [...this.runnersById.values()];

    const summaries = await Promise.all(
      targets.map(async (runner): Promise<RunnerSummary> => {
        try {
          const data = await this.callRunner<RemoteHandshakeResult>(runner, 'remote_handshake', {}, options);
          const remoteExecutors = Array.isArray(data.executors) ? data.executors : [];
          const effectiveExecutors = runner.executors.length > 0
            ? remoteExecutors.filter((ex) => runner.executors.includes(ex as never))
            : remoteExecutors;
          return {
            runner_id: runner.id,
            remote_runner_id: data.runner_id,
            url: runner.url,
            reachable: true,
            description: data.description || runner.description,
            configured_executors: runner.executors,
            executors: remoteExecutors,
            effective_executors: effectiveExecutors,
            configured_workspaces: runner.workspaces,
            workspaces: Array.isArray(data.workspaces) ? data.workspaces : [],
            max_concurrent: data.max_concurrent,
            ...(data.runtime_policy && Object.keys(data.runtime_policy).length ? { runtime_policy: data.runtime_policy } : {}),
            capabilities: data.capabilities,
            no_main: data.no_main,
            version: data.version,
          };
        } catch (err) {
          if (options.signal?.aborted) throw err;
          const rpcErr = err instanceof RemoteRpcError
            ? err
            : new RemoteRpcError('network_error', String((err as Error)?.message || err), { retryable: true });
          return {
            runner_id: runner.id,
            url: runner.url,
            reachable: false,
            description: runner.description,
            configured_executors: runner.executors,
            configured_workspaces: runner.workspaces,
            error: {
              code: rpcErr.code,
              message: rpcErr.message,
              retryable: rpcErr.retryable,
            },
          };
        }
      }),
    );

    return {
      caller_id: this.callerId,
      runners: summaries,
    };
  }

  async submit(params: SubmitParams, options: ClientCallOptions = {}): Promise<SubmitResponse> {
    const runner = this.getRunner(params.runner_id);
    const executor = validateNonEmptyString(params.executor, 'executor', 64);
    if (!isRemoteExecutorType(executor)) {
      throw new RemoteRpcError('executor_not_supported', `Unsupported executor "${executor}".`, {
        details: { field: 'executor' },
      });
    }
    if (runner.executors.length > 0 && !runner.executors.includes(executor)) {
      throw new RemoteRpcError(
        'executor_not_allowed',
        `Executor "${executor}" is not configured for runner "${runner.id}". Allowed: ${runner.executors.join(', ')}.`,
      );
    }

    const title = validateNonEmptyString(params.title, 'title', 240);
    const instruction = validateInstructionText(params.instruction, 'instruction');
    const waitSeconds = validateWaitSeconds(params.wait_seconds, 0);

    let nativeOptions: Record<string, unknown> = {};
    if (params.native_options !== undefined) {
      if (!isPlainObject(params.native_options)) {
        throw new RemoteRpcError('invalid_arguments', 'native_options must be a JSON object.', {
          details: { field: 'native_options' },
        });
      }
      nativeOptions = structuredClone(params.native_options);
    }

    let workspace: string | undefined;
    if (params.workspace !== undefined) {
      workspace = validateWorkspaceName(params.workspace);
      if (nativeOptions.workspace !== undefined && nativeOptions.workspace !== workspace) {
        throw new RemoteRpcError('invalid_arguments', 'workspace conflicts with native_options.workspace.', {
          details: { field: 'workspace' },
        });
      }
      nativeOptions.workspace = workspace;
    } else if (nativeOptions.workspace !== undefined) {
      workspace = validateWorkspaceName(nativeOptions.workspace);
      nativeOptions.workspace = workspace;
    }

    if (workspace && runner.workspaces.length > 0 && !runner.workspaces.includes(workspace)) {
      throw new RemoteRpcError(
        'workspace_not_allowed',
        `Workspace "${workspace}" is not in configured workspaces for runner "${runner.id}".`,
      );
    }

    if (params.runtime !== undefined && !isPlainObject(params.runtime)) {
      throw new RemoteRpcError('invalid_arguments', 'runtime must be a JSON object.', { details: { field: 'runtime' } });
    }

    const taskId = params.task_id !== undefined
      ? validateNonEmptyString(params.task_id, 'task_id', 128)
      : shortId('t');
    const workId = workIdFor(this.callerId, taskId);

    const submitRes = await this.callRunner<RemoteSubmitResult>(
      runner,
      'remote_submit',
      {
        work_id: workId,
        parent_instance_id: this.callerId,
        parent_task_id: taskId,
        parent_revision: 1,
        executor,
        title,
        instruction,
        ...(Object.keys(nativeOptions).length > 0 ? { native_options: nativeOptions } : {}),
        ...(params.runtime !== undefined ? { runtime: params.runtime } : {}),
      },
      options,
    );

    this.knownWorks.set(workId, {
      taskId,
      executor,
      title,
      workspace: submitRes.workspace ?? workspace,
    });

    const pendingInteractions = Array.isArray(submitRes.pending_interactions) ? submitRes.pending_interactions : [];

    if (waitSeconds > 0 && submitRes.status === 'running' && pendingInteractions.length === 0) {
      const waited = await this.wait(
        {
          runner_id: runner.id,
          work_id: workId,
          after_seq: submitRes.latest_seq ?? 0,
          wait_seconds: waitSeconds,
        },
        options,
      );
      return {
        runner_id: runner.id,
        task_id: taskId,
        work_id: workId,
        executor,
        accepted: submitRes.accepted,
        deduped: submitRes.deduped,
        status: waited.status,
        is_terminal: waited.is_terminal,
        workspace: waited.workspace ?? submitRes.workspace ?? workspace,
        parent_revision: waited.parent_revision ?? 1,
        ...(waited.session_id !== undefined ? { session_id: waited.session_id } : {}),
        ...(waited.resumable !== undefined ? { resumable: waited.resumable } : {}),
        latest_seq: waited.latest_seq,
        events: waited.events,
        pending_interactions: waited.pending_interactions,
        ...(waited.artifacts !== undefined ? { artifacts: waited.artifacts } : {}),
        ...(waited.result_text !== undefined ? { result_text: waited.result_text } : {}),
        ...(waited.error !== undefined ? { error: waited.error } : {}),
      };
    }

    if (waitSeconds > 0 && isTerminalWorkStatus(submitRes.status)) {
      const state = await this.getWorkState(runner, workId, options);
      return {
        runner_id: runner.id,
        task_id: taskId,
        work_id: workId,
        executor: state.executor || executor,
        accepted: submitRes.accepted,
        deduped: submitRes.deduped,
        status: state.status,
        is_terminal: isTerminalWorkStatus(state.status),
        workspace: state.workspace ?? submitRes.workspace ?? workspace,
        parent_revision: state.parent_revision ?? 1,
        ...(state.session_id !== undefined ? { session_id: state.session_id } : {}),
        ...(state.resumable !== undefined ? { resumable: state.resumable } : {}),
        latest_seq: state.latest_seq,
        pending_interactions: state.pending_interactions ?? [],
        artifacts: state.artifacts ?? [],
        result_text: state.result_text ?? null,
        error: state.error ?? null,
      };
    }

    return {
      runner_id: runner.id,
      task_id: taskId,
      work_id: workId,
      executor,
      accepted: submitRes.accepted,
      deduped: submitRes.deduped,
      status: submitRes.status,
      is_terminal: isTerminalWorkStatus(submitRes.status),
      ...(submitRes.workspace !== undefined || workspace !== undefined
        ? { workspace: submitRes.workspace ?? workspace }
        : {}),
      parent_revision: 1,
      latest_seq: submitRes.latest_seq ?? 0,
      pending_interactions: pendingInteractions,
    };
  }

  private getWorkState(runner: RemoteRunnerEntry, workId: string, options: ClientCallOptions = {}): Promise<RemoteWorkStateResult> {
    return this.callRunner<RemoteWorkStateResult>(runner, 'remote_get_work_state', { work_id: workId }, options);
  }

  async wait(params: WaitParams, options: ClientCallOptions = {}): Promise<WaitResponse> {
    const runner = this.getRunner(params.runner_id);
    const workId = validateNonEmptyString(params.work_id, 'work_id', 128);
    const waitSeconds = validateWaitSeconds(params.wait_seconds, DEFAULT_WAIT_SECONDS);

    let afterSeq = 0;
    if (params.after_seq !== undefined) {
      if (typeof params.after_seq !== 'number' || !Number.isSafeInteger(params.after_seq) || params.after_seq < 0) {
        throw new RemoteRpcError('invalid_arguments', 'after_seq must be a non-negative safe integer.', {
          details: { field: 'after_seq' },
        });
      }
      afterSeq = params.after_seq;
    }

    let limit = 50;
    if (params.limit !== undefined) {
      if (typeof params.limit !== 'number' || !Number.isSafeInteger(params.limit) || params.limit < 1 || params.limit > 200) {
        throw new RemoteRpcError('invalid_arguments', 'limit must be an integer between 1 and 200.', {
          details: { field: 'limit' },
        });
      }
      limit = params.limit;
    }

    // wait_seconds === 0: non-blocking status snapshot (plus unseen events if after_seq was requested).
    if (waitSeconds === 0) {
      const state = await this.getWorkState(runner, workId, options);
      let events: RemoteWorkEvent[] = [];
      if (params.after_seq !== undefined && state.status !== 'missing') {
        const polled = await this.callRunner<RemotePollEventsResult>(
          runner,
          'remote_poll_events',
          { work_id: workId, after_seq: afterSeq, limit, wait_ms: 0 },
          options,
        );
        events = Array.isArray(polled.events) ? polled.events : [];
      }
      return {
        runner_id: runner.id,
        work_id: workId,
        status: state.status,
        is_terminal: isTerminalWorkStatus(state.status),
        ...(state.executor !== undefined ? { executor: state.executor } : {}),
        ...(state.workspace !== undefined ? { workspace: state.workspace } : {}),
        ...(state.parent_revision !== undefined ? { parent_revision: state.parent_revision } : {}),
        ...(state.session_id !== undefined ? { session_id: state.session_id } : {}),
        ...(state.resumable !== undefined ? { resumable: state.resumable } : {}),
        latest_seq: state.latest_seq ?? 0,
        active_children: state.active_children ?? 0,
        events,
        pending_interactions: Array.isArray(state.pending_interactions) ? state.pending_interactions : [],
        artifacts: Array.isArray(state.artifacts) ? state.artifacts : [],
        result_text: state.result_text ?? null,
        error: state.error ?? null,
      };
    }

    const waitMs = Math.min(MAX_LONG_POLL_WAIT_MS, Math.round(waitSeconds * 1000));
    const pollTimeoutMs = options.timeoutMs ?? Math.max(DEFAULT_RPC_TIMEOUT_MS, waitMs + 10_000);
    const poll = await this.callRunner<RemotePollEventsResult>(
      runner,
      'remote_poll_events',
      { work_id: workId, after_seq: afterSeq, limit, wait_ms: waitMs },
      { signal: options.signal, timeoutMs: pollTimeoutMs },
    );

    const events = Array.isArray(poll.events) ? poll.events : [];
    const pendingInteractions = Array.isArray(poll.pending_interactions) ? poll.pending_interactions : [];

    // Automatically read full work state upon reaching any terminal status.
    if (isTerminalWorkStatus(poll.status)) {
      const state = await this.getWorkState(runner, workId, options);
      return {
        runner_id: runner.id,
        work_id: workId,
        status: state.status,
        is_terminal: isTerminalWorkStatus(state.status),
        ...(state.executor !== undefined ? { executor: state.executor } : {}),
        ...(state.workspace !== undefined ? { workspace: state.workspace } : {}),
        ...(state.parent_revision !== undefined ? { parent_revision: state.parent_revision } : {}),
        ...(state.session_id !== undefined ? { session_id: state.session_id } : {}),
        ...(state.resumable !== undefined ? { resumable: state.resumable } : {}),
        latest_seq: Math.max(poll.latest_seq ?? 0, state.latest_seq ?? 0),
        active_children: state.active_children ?? 0,
        events,
        pending_interactions: Array.isArray(state.pending_interactions) ? state.pending_interactions : pendingInteractions,
        artifacts: Array.isArray(state.artifacts) ? state.artifacts : [],
        result_text: state.result_text ?? null,
        error: state.error ?? null,
      };
    }

    return {
      runner_id: runner.id,
      work_id: workId,
      status: poll.status,
      is_terminal: false,
      latest_seq: poll.latest_seq ?? 0,
      events,
      pending_interactions: pendingInteractions,
    };
  }

  async replyInteraction(params: ReplyInteractionParams, options: ClientCallOptions = {}): Promise<ReplyInteractionResponse> {
    const runner = this.getRunner(params.runner_id);
    const workId = validateNonEmptyString(params.work_id, 'work_id', 128);
    const interactionId = validateNonEmptyString(params.interaction_id, 'interaction_id', 128);
    const decision = validateNonEmptyString(params.decision, 'decision', 128);

    if (params.text !== undefined && (typeof params.text !== 'string' || params.text.length > 64_000)) {
      throw new RemoteRpcError('invalid_arguments', 'text must be a string <= 64000 chars.', { details: { field: 'text' } });
    }

    const res = await this.callRunner<RemoteReplyQuestionResult>(
      runner,
      'remote_reply_question',
      {
        work_id: workId,
        interaction_id: interactionId,
        decision,
        ...(params.text !== undefined ? { text: params.text } : {}),
        ...(params.payload !== undefined ? { payload: params.payload } : {}),
      },
      options,
    );

    return {
      runner_id: runner.id,
      work_id: workId,
      ...res,
    };
  }

  async steer(params: SteerParams, options: ClientCallOptions = {}): Promise<SteerResponse> {
    const runner = this.getRunner(params.runner_id);
    const workId = validateNonEmptyString(params.work_id, 'work_id', 128);
    const text = validateInstructionText(params.text, 'text');

    let parentRevision: number;
    if (params.revision !== undefined) {
      if (typeof params.revision !== 'number' || !Number.isSafeInteger(params.revision) || params.revision < 1) {
        throw new RemoteRpcError('invalid_arguments', 'revision must be a positive safe integer.', {
          details: { field: 'revision' },
        });
      }
      parentRevision = params.revision;
    } else {
      const state = await this.getWorkState(runner, workId, options);
      if (state.status === 'missing') {
        throw new RemoteRpcError('work_not_found', `Remote work "${workId}" not found on runner "${runner.id}".`, {
          status: 404,
        });
      }
      parentRevision = Number.isSafeInteger(state.parent_revision) && (state.parent_revision as number) >= 1
        ? (state.parent_revision as number)
        : 1;
    }

    const deliveryKey = params.delivery_key !== undefined
      ? validateNonEmptyString(params.delivery_key, 'delivery_key', 128)
      : `steer-${randomUUID()}`;

    const res = await this.callRunner<RemoteSteerResult>(
      runner,
      'remote_steer',
      {
        work_id: workId,
        parent_revision: parentRevision,
        delivery_key: deliveryKey,
        text,
      },
      options,
    );

    return {
      runner_id: runner.id,
      parent_revision: parentRevision,
      ...res,
    };
  }

  async inspectDelivery(params: InspectDeliveryParams, options: ClientCallOptions = {}): Promise<InspectDeliveryResponse> {
    const runner = this.getRunner(params.runner_id);
    const workId = validateNonEmptyString(params.work_id, 'work_id', 128);
    const deliveryKey = validateNonEmptyString(params.delivery_key, 'delivery_key', 128);

    const res = await this.callRunner<RemoteInspectDeliveryResult>(
      runner,
      'remote_inspect_delivery',
      {
        work_id: workId,
        delivery_key: deliveryKey,
      },
      options,
    );

    return {
      runner_id: runner.id,
      ...res,
    };
  }

  async resume(params: ResumeParams, options: ClientCallOptions = {}): Promise<ResumeResponse> {
    const runner = this.getRunner(params.runner_id);
    const workId = validateNonEmptyString(params.work_id, 'work_id', 128);
    const instruction = validateInstructionText(params.instruction, 'instruction');
    const waitSeconds = validateWaitSeconds(params.wait_seconds, 0);

    if (params.native_options !== undefined && !isPlainObject(params.native_options)) {
      throw new RemoteRpcError('invalid_arguments', 'native_options must be a JSON object.', {
        details: { field: 'native_options' },
      });
    }
    if (params.runtime !== undefined && !isPlainObject(params.runtime)) {
      throw new RemoteRpcError('invalid_arguments', 'runtime must be a JSON object.', { details: { field: 'runtime' } });
    }
    if (params.revision !== undefined && (typeof params.revision !== 'number' || !Number.isSafeInteger(params.revision) || params.revision < 1)) {
      throw new RemoteRpcError('invalid_arguments', 'revision must be a positive safe integer.', {
        details: { field: 'revision' },
      });
    }

    const cached = this.knownWorks.get(workId);
    const state = await this.getWorkState(runner, workId, options);
    if (state.status === 'missing') {
      throw new RemoteRpcError('work_not_found', `Remote work "${workId}" not found on runner "${runner.id}".`, {
        status: 404,
      });
    }

    const currentRevision = Number.isSafeInteger(state.parent_revision) && (state.parent_revision as number) >= 1
      ? (state.parent_revision as number)
      : 1;
    const parentRevision = params.revision ?? currentRevision + 1;

    const executor = params.executor ?? state.executor ?? cached?.executor;
    if (!executor || !isRemoteExecutorType(executor)) {
      throw new RemoteRpcError(
        'resume_executor_unknown',
        `Cannot determine executor for work "${workId}" on runner "${runner.id}".`,
      );
    }

    const title = params.title !== undefined
      ? validateNonEmptyString(params.title, 'title', 240)
      : (state.title?.trim() || cached?.title || `Resume ${workId}`);
    const parentTaskId = params.task_id !== undefined
      ? validateNonEmptyString(params.task_id, 'task_id', 128)
      : (state.parent_task_id?.trim() || cached?.taskId || workId);

    const resumeRes = await this.callRunner<RemoteResumeResult>(
      runner,
      'remote_resume',
      {
        work_id: workId,
        parent_instance_id: this.callerId,
        parent_task_id: parentTaskId,
        parent_revision: parentRevision,
        executor,
        title,
        instruction,
        ...(params.native_options !== undefined ? { native_options: params.native_options } : {}),
        ...(params.runtime !== undefined ? { runtime: params.runtime } : {}),
      },
      options,
    );

    this.knownWorks.set(workId, {
      taskId: parentTaskId,
      executor,
      title,
      workspace: resumeRes.workspace ?? state.workspace ?? cached?.workspace,
    });

    const pendingInteractions = Array.isArray(resumeRes.pending_interactions) ? resumeRes.pending_interactions : [];

    if (waitSeconds > 0 && resumeRes.status === 'running' && pendingInteractions.length === 0) {
      const waited = await this.wait(
        {
          runner_id: runner.id,
          work_id: workId,
          after_seq: resumeRes.latest_seq ?? 0,
          wait_seconds: waitSeconds,
        },
        options,
      );
      return {
        runner_id: runner.id,
        work_id: workId,
        parent_revision: resumeRes.parent_revision ?? parentRevision,
        accepted: resumeRes.accepted,
        deduped: resumeRes.deduped,
        status: waited.status,
        is_terminal: waited.is_terminal,
        executor: waited.executor ?? executor,
        workspace: waited.workspace ?? resumeRes.workspace ?? state.workspace,
        ...(waited.session_id !== undefined ? { session_id: waited.session_id } : {}),
        ...(waited.resumable !== undefined ? { resumable: waited.resumable } : {}),
        latest_seq: waited.latest_seq,
        events: waited.events,
        pending_interactions: waited.pending_interactions,
        ...(waited.artifacts !== undefined ? { artifacts: waited.artifacts } : {}),
        ...(waited.result_text !== undefined ? { result_text: waited.result_text } : {}),
        ...(waited.error !== undefined ? { error: waited.error } : {}),
      };
    }

    return {
      runner_id: runner.id,
      work_id: workId,
      parent_revision: resumeRes.parent_revision ?? parentRevision,
      accepted: resumeRes.accepted,
      deduped: resumeRes.deduped,
      status: resumeRes.status,
      is_terminal: isTerminalWorkStatus(resumeRes.status),
      executor,
      ...(resumeRes.workspace !== undefined || state.workspace !== undefined
        ? { workspace: resumeRes.workspace ?? state.workspace }
        : {}),
      latest_seq: resumeRes.latest_seq ?? 0,
      pending_interactions: pendingInteractions,
    };
  }

  async cancel(params: CancelParams, options: ClientCallOptions = {}): Promise<CancelResponse> {
    const runner = this.getRunner(params.runner_id);
    const workId = validateNonEmptyString(params.work_id, 'work_id', 128);
    if (params.reason !== undefined && (typeof params.reason !== 'string' || params.reason.length > 1000)) {
      throw new RemoteRpcError('invalid_arguments', 'reason must be a string <= 1000 chars.', {
        details: { field: 'reason' },
      });
    }

    const res = await this.callRunner<RemoteCancelResult>(
      runner,
      'remote_cancel',
      {
        work_id: workId,
        ...(params.reason !== undefined ? { reason: params.reason } : {}),
      },
      options,
    );

    return {
      runner_id: runner.id,
      ...res,
    };
  }

  async fetchArtifact(params: FetchArtifactParams, options: ClientCallOptions = {}): Promise<FetchArtifactResponse> {
    const runner = this.getRunner(params.runner_id);
    const workId = validateNonEmptyString(params.work_id, 'work_id', 128);
    const artifactId = validateNonEmptyString(params.artifact_id, 'artifact_id', 128);

    // Validate save_path BEFORE transferring bytes so bad paths fail fast without network waste.
    const safeSavePath = params.save_path !== undefined
      ? resolveSafeArtifactSavePath(params.save_path, this.config.artifactDir, this.config.platform)
      : undefined;

    const chunks: Buffer[] = [];
    let offset = 0;
    let totalSize: number | undefined;
    let expectedSha256: string | undefined;
    let name = '';
    let format = '';
    let iterations = 0;
    const maxIterations = Math.ceil(MAX_ARTIFACT_FILE_BYTES / this.artifactChunkBytes) + 4;

    while (true) {
      iterations += 1;
      if (iterations > maxIterations) {
        throw new RemoteRpcError('protocol_error', 'Artifact chunk download exceeded maximum iteration bound.');
      }
      const chunk = await this.callRunner<RemoteFetchArtifactChunkResult>(
        runner,
        'remote_fetch_artifact',
        {
          work_id: workId,
          artifact_id: artifactId,
          offset,
          length: this.artifactChunkBytes,
        },
        options,
      );

      if (
        typeof chunk.size !== 'number'
        || !Number.isSafeInteger(chunk.size)
        || chunk.size < 0
        || chunk.size > MAX_ARTIFACT_FILE_BYTES
      ) {
        throw new RemoteRpcError('artifact_too_large', `Artifact size is invalid or exceeds ${MAX_ARTIFACT_FILE_BYTES} bytes.`);
      }
      if (typeof chunk.sha256 !== 'string' || !/^[a-fA-F0-9]{64}$/.test(chunk.sha256)) {
        throw new RemoteRpcError('protocol_error', 'Artifact response missing valid SHA-256 digest.');
      }
      if (typeof chunk.data_base64 !== 'string') {
        throw new RemoteRpcError('protocol_error', 'Artifact response missing base64 chunk payload.');
      }

      if (totalSize === undefined) {
        totalSize = chunk.size;
        expectedSha256 = chunk.sha256.toLowerCase();
        name = String(chunk.name || artifactId);
        format = String(chunk.format || 'unknown');
      } else if (chunk.size !== totalSize || chunk.sha256.toLowerCase() !== expectedSha256) {
        throw new RemoteRpcError('protocol_error', 'Artifact metadata changed mid-download.');
      }

      if (chunk.offset !== offset) {
        throw new RemoteRpcError('protocol_error', `Artifact chunk offset mismatch: expected ${offset}, got ${chunk.offset}.`);
      }

      const data = Buffer.from(chunk.data_base64, 'base64');
      if (data.length !== chunk.length) {
        throw new RemoteRpcError('protocol_error', `Artifact chunk byte length mismatch: expected ${chunk.length}, decoded ${data.length}.`);
      }
      if (offset + data.length > totalSize) {
        throw new RemoteRpcError('protocol_error', 'Artifact download exceeded declared size.');
      }

      if (data.length > 0) {
        chunks.push(data);
        offset += data.length;
      }

      if (chunk.eof) break;
      if (data.length === 0) {
        throw new RemoteRpcError('protocol_error', 'Artifact download stalled (0-byte chunk without eof).');
      }
    }

    const full = Buffer.concat(chunks);
    if (full.length !== totalSize) {
      throw new RemoteRpcError('protocol_error', `Artifact truncated: expected ${totalSize} bytes, received ${full.length}.`);
    }

    const actualSha256 = createHash('sha256').update(full).digest('hex');
    if (actualSha256 !== expectedSha256) {
      throw new RemoteRpcError(
        'artifact_sha256_mismatch',
        `Artifact SHA-256 verification failed: expected ${expectedSha256}, got ${actualSha256}.`,
        { details: { expected_sha256: expectedSha256, actual_sha256: actualSha256 } },
      );
    }

    if (safeSavePath) {
      // Re-verify safe path right before atomic rename in case filesystem state changed during transfer.
      const finalPath = resolveSafeArtifactSavePath(params.save_path!, this.config.artifactDir, this.config.platform);
      writeArtifactAtomic(finalPath, full);
      return {
        runner_id: runner.id,
        work_id: workId,
        artifact_id: artifactId,
        name,
        format,
        size: full.length,
        sha256: actualSha256,
        verified_sha256: true,
        saved_path: finalPath,
        bytes_written: full.length,
      };
    }

    if (full.length > this.maxInlineArtifactBytes) {
      const preview = sliceUtf8Clean(full, this.maxInlineArtifactBytes);
      return {
        runner_id: runner.id,
        work_id: workId,
        artifact_id: artifactId,
        name,
        format,
        size: full.length,
        sha256: actualSha256,
        verified_sha256: true,
        content: preview.text,
        truncated: true,
        returned_bytes: preview.byteLength,
        hint: `Artifact is ${full.length} bytes (exceeds ${this.maxInlineArtifactBytes}-byte inline limit). Content was truncated to ${preview.byteLength} bytes; call remote_fetch_artifact with save_path to save the full verified file to disk.`,
      };
    }

    return {
      runner_id: runner.id,
      work_id: workId,
      artifact_id: artifactId,
      name,
      format,
      size: full.length,
      sha256: actualSha256,
      verified_sha256: true,
      content: full.toString('utf8'),
      truncated: false,
    };
  }
}
