import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { isAbsolute, normalize, posix, win32 } from 'node:path';

export const REMOTE_BRANCH_PROTOCOL_VERSION = 1 as const;
export const MAX_REMOTE_RPC_BYTES = 8 * 1024 * 1024;
export const MAX_INSTRUCTION_BYTES = 256 * 1024;
export const MAX_EVENT_PAYLOAD_BYTES = 16 * 1024;
export const MAX_ARTIFACT_CHUNK_BYTES = 1 * 1024 * 1024;
export const MAX_ARTIFACT_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_ARTIFACTS_PER_WORK = 16;
export const MAX_LONG_POLL_WAIT_MS = 20_000;
export const MAX_WAIT_SECONDS = 20;
export const DEFAULT_WAIT_SECONDS = 15;
export const DEFAULT_MAX_INFLIGHT = 8;
export const DEFAULT_RPC_TIMEOUT_MS = 15_000;

export const REMOTE_EXECUTOR_TYPES = Object.freeze([
  'codex-cli',
  'claude-code',
  'antigravity-cli',
  'pi-subagents-sdk',
] as const);

export type RemoteExecutorType = (typeof REMOTE_EXECUTOR_TYPES)[number];

export const TERMINAL_WORK_STATUSES = Object.freeze([
  'completed',
  'failed',
  'cancelled',
  'interrupted',
] as const);

export type TerminalWorkStatus = (typeof TERMINAL_WORK_STATUSES)[number];
export type RemoteWorkStatus = 'running' | TerminalWorkStatus | 'missing';

export const RUNNER_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/;
export const WORKSPACE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ENV_NAME_RE = /^[A-Z0-9_]{2,128}$/;

export interface RemoteCapabilities {
  signed_requests?: boolean;
  tls?: boolean;
  long_poll?: boolean;
  artifacts?: string[] | boolean;
  steer?: boolean;
  resume?: boolean;
  delivery_ack?: boolean;
  [key: string]: unknown;
}

export interface RemoteRuntimePolicy {
  default_model?: string;
  allowed_models?: string[];
  default_reasoning_level?: string;
  allowed_reasoning_levels?: string[];
}

export interface RemoteHandshakeResult {
  version: number;
  kind: string;
  no_main: boolean;
  runner_id: string;
  description: string;
  host?: { platform: string; arch: string; shell: string };
  environment_summary?: string;
  capabilities: RemoteCapabilities;
  executors: string[];
  workspaces: string[];
  max_concurrent: number;
  runtime_policy?: Record<string, RemoteRuntimePolicy>;
}

export interface RemoteInteractionChoice {
  id: string;
  label?: string;
  description?: string;
  [key: string]: unknown;
}

export interface RemotePendingInteraction {
  interaction_id: string;
  work_id?: string;
  parent_revision?: number;
  kind: string;
  summary: string;
  choices: RemoteInteractionChoice[];
  payload?: unknown;
  status?: string;
  created_at?: number;
  expires_at?: number;
  [key: string]: unknown;
}

export interface RemoteWorkEvent {
  seq: number;
  work_id?: string;
  parent_revision?: number;
  type: string;
  payload?: unknown;
  created_at?: number;
  [key: string]: unknown;
}

export interface RemoteArtifactMeta {
  artifact_id: string;
  name: string;
  format: string;
  size: number;
  sha256: string;
  created_at?: number;
  [key: string]: unknown;
}

export interface RemoteSubmitResult {
  accepted: boolean;
  deduped: boolean;
  work_id: string;
  status: RemoteWorkStatus;
  workspace?: string;
  latest_seq: number;
  pending_interactions: RemotePendingInteraction[];
}

export interface RemotePollEventsResult {
  work_id: string;
  status: RemoteWorkStatus;
  events: RemoteWorkEvent[];
  latest_seq: number;
  pending_interactions: RemotePendingInteraction[];
}

export interface RemoteWorkStateResult {
  work_id: string;
  status: RemoteWorkStatus;
  executor?: string;
  workspace?: string;
  title?: string;
  parent_task_id?: string;
  parent_revision?: number;
  session_id?: string | null;
  resumable?: boolean;
  latest_seq: number;
  active_children: number;
  pending_interactions: RemotePendingInteraction[];
  artifacts: RemoteArtifactMeta[];
  result_text?: string | null;
  error?: string | null;
}

export interface RemoteReplyQuestionResult {
  accepted: boolean;
  interaction_id: string;
  decision: string;
}

export interface RemoteSteerResult {
  accepted: boolean;
  deduped: boolean;
  status: string;
  delivery_key: string;
  work_id: string;
  receipt?: unknown;
}

export interface RemoteInspectDeliveryResult {
  work_id: string;
  delivery_key: string;
  status: string;
  receipt?: unknown;
}

export interface RemoteResumeResult {
  accepted: boolean;
  deduped: boolean;
  work_id: string;
  parent_revision: number;
  status: RemoteWorkStatus;
  workspace?: string;
  latest_seq: number;
  pending_interactions: RemotePendingInteraction[];
}

export interface RemoteCancelResult {
  work_id: string;
  status: RemoteWorkStatus;
  already_terminal: boolean;
}

export interface RemoteFetchArtifactChunkResult {
  artifact_id: string;
  name: string;
  format: string;
  size: number;
  sha256: string;
  offset: number;
  length: number;
  eof: boolean;
  data_base64: string;
}

export interface RemoteRunnerEntry {
  id: string;
  enabled: boolean;
  description: string;
  url: string;
  auth_token?: string;
  auth_token_env?: string;
  auth_token_file?: string;
  executors: RemoteExecutorType[];
  workspaces: string[];
  max_inflight: number;
}

export interface RemoteRpcErrorOptions {
  status?: number;
  retryable?: boolean;
  details?: unknown;
}

export class RemoteRpcError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryable: boolean;
  readonly details?: unknown;

  constructor(code: string, message?: string, options: RemoteRpcErrorOptions = {}) {
    super(message || code);
    this.name = 'RemoteRpcError';
    this.code = code;
    this.status = options.status ?? 0;
    this.retryable = options.retryable === true;
    if (options.details !== undefined) {
      this.details = options.details;
    }
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isTerminalWorkStatus(status: unknown): status is TerminalWorkStatus {
  return typeof status === 'string' && (TERMINAL_WORK_STATUSES as readonly string[]).includes(status);
}

export function isRemoteExecutorType(value: unknown): value is RemoteExecutorType {
  return typeof value === 'string' && (REMOTE_EXECUTOR_TYPES as readonly string[]).includes(value);
}

const CROCKFORD_BASE32 = '0123456789abcdefghjkmnpqrstvwxyz';

export function encodeBase32Bytes(bytes: Uint8Array, length = 8): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (let i = 0; i < bytes.length && out.length < length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5 && out.length < length) {
      bits -= 5;
      out += CROCKFORD_BASE32[(value >>> bits) & 31];
      value &= (1 << bits) - 1;
    }
  }
  if (out.length < length && bits > 0) {
    out += CROCKFORD_BASE32[(value << (5 - bits)) & 31];
  }
  return out;
}

export function shortId(prefix: string, length = 8): string {
  const bytes = randomBytes(Math.ceil((length * 5) / 8));
  return `${prefix}_${encodeBase32Bytes(bytes, length)}`;
}

/** Deterministic work_id bound to (parentInstanceId, taskId). */
export function workIdFor(parentInstanceId: string, taskId: string): string {
  if (typeof parentInstanceId !== 'string' || !parentInstanceId.trim() || typeof taskId !== 'string' || !taskId.trim()) {
    throw new RemoteRpcError('invalid_arguments', 'parentInstanceId and taskId must be non-empty strings.');
  }
  const digest = createHash('sha256').update(`${parentInstanceId}\0${taskId}`).digest();
  return 'w_' + encodeBase32Bytes(digest, 8);
}

export function verifySecret(actual: unknown, expected: unknown): boolean {
  if (typeof actual !== 'string' || typeof expected !== 'string' || !expected) return false;
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function validateRunnerId(id: unknown): string {
  if (typeof id !== 'string' || !RUNNER_ID_RE.test(id)) {
    throw new RemoteRpcError('remote_runner_id_invalid', `Invalid runner id: ${String(id ?? '')}`);
  }
  return id;
}

export function validateWorkspaceName(name: unknown): string {
  if (typeof name !== 'string' || !WORKSPACE_NAME_RE.test(name) || name === '.' || name === '..' || name.includes('..')) {
    throw new RemoteRpcError('remote_workspace_name_invalid', `Invalid workspace name: ${String(name ?? '')}`);
  }
  return name;
}

export function validateHttpUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 2048 || /[\0\r\n]/.test(raw)) {
    throw new RemoteRpcError('remote_runner_url_invalid', 'Remote runner URL must be a valid HTTP(S) URL.');
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new RemoteRpcError('remote_runner_url_invalid', 'Remote runner URL could not be parsed.');
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:')
    || !url.hostname
    || url.username
    || url.password
    || url.search
    || url.hash
  ) {
    throw new RemoteRpcError('remote_runner_url_invalid', 'Remote runner URL must be an HTTP(S) base URL without credentials, query, or fragment.');
  }
  return url.origin + (url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, ''));
}

export function validateAuthToken(raw: unknown, code = 'remote_auth_token_invalid'): string {
  if (typeof raw !== 'string' || raw.length < 16 || /[\0\r\n]/.test(raw)) {
    throw new RemoteRpcError(code, 'Remote runner auth token must be at least 16 characters without control characters.');
  }
  return raw;
}

export function readPrivateTokenFile(filename: string, platform: NodeJS.Platform = process.platform): string {
  if (typeof filename !== 'string' || !isAbsolute(filename) || filename.includes('\0')) {
    throw new RemoteRpcError('remote_auth_token_file_invalid', 'Auth token file must be an absolute path.');
  }
  let info;
  try {
    info = lstatSync(filename);
  } catch (err) {
    throw new RemoteRpcError('remote_auth_token_file_unreadable', `Cannot stat auth token file: ${String((err as Error)?.message || err)}`);
  }
  const unsafeMode = platform !== 'win32' && Boolean(info.mode & 0o077);
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1 || unsafeMode || info.size > 4096) {
    throw new RemoteRpcError(
      'remote_auth_token_file_unsafe',
      'Auth token file must be a regular, non-symlink file (mode 0600 on POSIX, <= 4096 bytes).',
    );
  }
  const token = readFileSync(filename, 'utf8').trim();
  return validateAuthToken(token, 'remote_auth_token_invalid');
}

export function isWithinRoot(realRoot: string, realTarget: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === 'win32') {
    const normRoot = win32.resolve(realRoot).toLowerCase();
    const normTarget = win32.resolve(realTarget).toLowerCase();
    const rel = win32.relative(normRoot, normTarget);
    return rel === '' || (!rel.startsWith('..\\') && rel !== '..' && !win32.isAbsolute(rel));
  }
  const rel = posix.relative(posix.resolve(realRoot), posix.resolve(realTarget));
  return rel === '' || (!rel.startsWith('../') && rel !== '..' && !posix.isAbsolute(rel));
}

export function validateRemoteRunnersConfig(raw: unknown): RemoteRunnerEntry[] {
  if (!isPlainObject(raw) || !Array.isArray(raw.runners)) {
    throw new RemoteRpcError('remote_runners_config_invalid', 'Config must be a JSON object containing a "runners" array.');
  }
  const topAllowed = new Set(['runners', 'caller_id', 'artifact_dir']);
  for (const key of Object.keys(raw)) {
    if (!topAllowed.has(key)) {
      throw new RemoteRpcError('remote_runners_config_invalid', `Unknown top-level config field: ${key}`);
    }
  }
  if (raw.runners.length > 64) {
    throw new RemoteRpcError('remote_runners_too_many', 'At most 64 remote runners may be configured.');
  }
  const seenIds = new Set<string>();
  const entryAllowed = new Set([
    'id',
    'enabled',
    'description',
    'url',
    'auth_token',
    'auth_token_env',
    'auth_token_file',
    'executors',
    'workspaces',
    'max_inflight',
  ]);

  return raw.runners.map((item) => {
    if (!isPlainObject(item)) {
      throw new RemoteRpcError('remote_runner_entry_invalid', 'Each runner entry must be a JSON object.');
    }
    for (const key of Object.keys(item)) {
      if (!entryAllowed.has(key)) {
        throw new RemoteRpcError('remote_runner_entry_invalid', `Unknown runner config field: ${key}`);
      }
    }
    const id = validateRunnerId(item.id);
    if (seenIds.has(id)) {
      throw new RemoteRpcError('remote_runner_id_invalid', `Duplicate runner id: ${id}`);
    }
    seenIds.add(id);

    if (item.enabled !== undefined && typeof item.enabled !== 'boolean') {
      throw new RemoteRpcError('remote_runner_enabled_invalid', `Runner ${id} "enabled" must be boolean.`);
    }
    const enabled = item.enabled === undefined ? true : item.enabled;

    const description = item.description === undefined ? '' : item.description;
    if (typeof description !== 'string' || description.length > 1024 || description.includes('\0')) {
      throw new RemoteRpcError('remote_runner_description_invalid', `Runner ${id} "description" is invalid.`);
    }

    const url = validateHttpUrl(item.url);

    if (item.auth_token !== undefined) {
      validateAuthToken(item.auth_token, 'remote_runner_auth_token_invalid');
    }
    if (item.auth_token_env !== undefined && (typeof item.auth_token_env !== 'string' || !ENV_NAME_RE.test(item.auth_token_env))) {
      throw new RemoteRpcError('remote_runner_auth_token_env_invalid', `Runner ${id} "auth_token_env" is invalid.`);
    }
    if (
      item.auth_token_file !== undefined
      && (typeof item.auth_token_file !== 'string' || !isAbsolute(item.auth_token_file) || item.auth_token_file.includes('\0'))
    ) {
      throw new RemoteRpcError('remote_runner_auth_token_file_invalid', `Runner ${id} "auth_token_file" must be an absolute path.`);
    }

    const authCount = [item.auth_token, item.auth_token_env, item.auth_token_file].filter((v) => v !== undefined).length;
    if (authCount !== 1) {
      throw new RemoteRpcError(
        'remote_runner_auth_required',
        `Runner ${id} must specify exactly one of auth_token, auth_token_env, or auth_token_file.`,
      );
    }

    let executors: RemoteExecutorType[] = [];
    if (item.executors !== undefined) {
      if (!Array.isArray(item.executors) || item.executors.length === 0 || item.executors.length > 16) {
        throw new RemoteRpcError('remote_runner_executors_invalid', `Runner ${id} "executors" must be a non-empty array of 1..16 executors.`);
      }
      executors = [
        ...new Set(
          item.executors.map((ex) => {
            if (!isRemoteExecutorType(ex)) {
              throw new RemoteRpcError('remote_runner_executor_unsupported', `Unsupported executor: ${String(ex)}`);
            }
            return ex;
          }),
        ),
      ];
    }

    let workspaces: string[] = [];
    if (item.workspaces !== undefined) {
      if (!Array.isArray(item.workspaces) || item.workspaces.length > 128) {
        throw new RemoteRpcError('remote_runner_workspaces_invalid', `Runner ${id} "workspaces" must be an array of at most 128 names.`);
      }
      workspaces = [...new Set(item.workspaces.map(validateWorkspaceName))];
    }

    const max_inflight = item.max_inflight === undefined ? DEFAULT_MAX_INFLIGHT : Number(item.max_inflight);
    if (!Number.isSafeInteger(max_inflight) || max_inflight < 1 || max_inflight > 64) {
      throw new RemoteRpcError('remote_runner_max_inflight_invalid', `Runner ${id} "max_inflight" must be an integer between 1 and 64.`);
    }

    return {
      id,
      enabled,
      description: description.trim(),
      url,
      ...(item.auth_token !== undefined ? { auth_token: item.auth_token as string } : {}),
      ...(item.auth_token_env !== undefined ? { auth_token_env: item.auth_token_env as string } : {}),
      ...(item.auth_token_file !== undefined ? { auth_token_file: normalize(item.auth_token_file as string) } : {}),
      executors,
      workspaces,
      max_inflight,
    };
  });
}

export function resolveRunnerAuthToken(
  entry: Pick<RemoteRunnerEntry, 'id' | 'auth_token' | 'auth_token_env' | 'auth_token_file'>,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (entry.auth_token) return validateAuthToken(entry.auth_token, 'remote_runner_auth_token_invalid');
  if (entry.auth_token_file) return readPrivateTokenFile(entry.auth_token_file, platform);
  const value = entry.auth_token_env ? env[entry.auth_token_env] : undefined;
  if (typeof value !== 'string' || value.length < 16 || /[\0\r\n]/.test(value)) {
    throw new RemoteRpcError(
      'remote_runner_auth_token_missing',
      `Missing or invalid auth token in environment variable ${entry.auth_token_env ?? '(unset)'} for runner ${entry.id}.`,
    );
  }
  return value;
}

export interface RemoteHttpRpcOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  maxBytes?: number;
}

export type RemoteRpcInvoker = <T = unknown>(
  baseUrl: string,
  payload: Record<string, unknown>,
  options?: RemoteHttpRpcOptions,
) => Promise<T>;

export function remoteHttpRpc<T = unknown>(
  baseUrl: string,
  payload: Record<string, unknown>,
  options: RemoteHttpRpcOptions = {},
): Promise<T> {
  const { timeoutMs = DEFAULT_RPC_TIMEOUT_MS, signal, maxBytes = MAX_REMOTE_RPC_BYTES } = options;
  if (signal?.aborted) {
    return Promise.reject(new RemoteRpcError('aborted', 'Remote RPC aborted.', { retryable: false }));
  }
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  if (body.length > maxBytes) {
    return Promise.reject(new RemoteRpcError('payload_too_large', 'Outgoing RPC payload exceeds byte limit.', { retryable: false }));
  }

  let target: URL;
  try {
    target = new URL('/rpc', `${validateHttpUrl(baseUrl)}/`);
  } catch {
    return Promise.reject(new RemoteRpcError('invalid_url', 'Invalid remote runner URL.', { retryable: false }));
  }

  const transport = target.protocol === 'https:' ? https : http;
  const defaultPort = target.protocol === 'https:' ? 443 : 80;

  return new Promise<T>((resolvePromise, rejectPromise) => {
    let settled = false;
    const finish = (err: Error | null, val?: T) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) rejectPromise(err);
      else resolvePromise(val as T);
    };

    const req = transport.request(
      {
        hostname: target.hostname,
        port: target.port ? Number(target.port) : defaultPort,
        path: target.pathname,
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'content-length': String(body.length),
          connection: 'close',
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.length;
          if (total > maxBytes) {
            req.destroy();
            finish(
              new RemoteRpcError('response_too_large', 'Remote RPC response exceeds byte limit.', {
                status: res.statusCode || 0,
                retryable: false,
              }),
            );
            return;
          }
          chunks.push(buf);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode || 0;
          let parsed: Record<string, unknown>;
          try {
            const candidate = JSON.parse(text);
            if (!isPlainObject(candidate)) throw new Error('non_object_json');
            parsed = candidate;
          } catch {
            finish(
              new RemoteRpcError('protocol_error', `Remote runner returned invalid JSON (HTTP ${status}).`, {
                status,
                retryable: status >= 500 || status === 0,
              }),
            );
            return;
          }

          if (status === 401 || parsed.error_code === 'auth_failed') {
            finish(
              new RemoteRpcError('auth_failed', String(parsed.error || 'Remote runner authentication failed.'), {
                status: 401,
                retryable: false,
              }),
            );
            return;
          }
          if (status >= 200 && status < 300 && parsed.ok === true) {
            finish(null, parsed.data as T);
            return;
          }
          const code = String(
            parsed.error_code || (status === 429 ? 'peer_busy' : status >= 500 ? 'remote_internal_error' : 'remote_error'),
          );
          const retryable = status === 429 || status >= 500 || code === 'peer_busy' || code === 'workspace_busy';
          finish(
            new RemoteRpcError(code, String(parsed.error || `Remote runner error (HTTP ${status})`), {
              status,
              retryable,
              details: parsed.details,
            }),
          );
        });
        res.on('error', (err) => {
          finish(new RemoteRpcError('network_error', String(err?.message || err), { retryable: true }));
        });
      },
    );

    const onAbort = () => {
      req.destroy();
      finish(new RemoteRpcError('aborted', 'Remote RPC aborted.', { retryable: false }));
    };

    const timer = timeoutMs > 0
      ? setTimeout(() => {
        req.destroy();
        finish(new RemoteRpcError('timeout', `Remote RPC timed out after ${timeoutMs}ms.`, { retryable: true }));
      }, timeoutMs)
      : null;
    if (timer) timer.unref();

    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('error', (err) => {
      finish(new RemoteRpcError('network_error', String(err?.message || err), { retryable: true }));
    });
    req.end(body);
  });
}
