import { lstatSync, readFileSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { isAbsolute, normalize, resolve } from 'node:path';
import {
  DEFAULT_MAX_INFLIGHT,
  RemoteExecutorType,
  RemoteRpcError,
  RemoteRunnerEntry,
  isPlainObject,
  isRemoteExecutorType,
  resolveRunnerAuthToken,
  validateAuthToken,
  validateHttpUrl,
  validateRemoteRunnersConfig,
  validateRunnerId,
  validateWorkspaceName,
} from './protocol.js';

const MAX_CONFIG_FILE_BYTES = 512 * 1024;
const CALLER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;

export interface LoadMcpConfigOptions {
  configPath?: string;
  callerId?: string;
  artifactDir?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  validateTokens?: boolean;
}

export interface McpConfig {
  source: 'file' | 'env';
  configPath?: string;
  callerId: string;
  artifactDir?: string;
  runners: RemoteRunnerEntry[];
  disabledRunnerIds: string[];
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
}

function parseCsvList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

export function validateCallerId(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new RemoteRpcError('caller_id_invalid', 'caller_id must be a non-empty string.');
  }
  const trimmed = raw.trim();
  if (!trimmed || !CALLER_ID_RE.test(trimmed)) {
    throw new RemoteRpcError(
      'caller_id_invalid',
      'caller_id must be 1..128 characters matching /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/.',
    );
  }
  return trimmed;
}

export function defaultCallerId(host = hostname()): string {
  const safeHost = String(host || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return safeHost ? `mcp-${safeHost}` : 'mcp-local';
}

export function validateArtifactDir(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim() || /[\0\r\n]/.test(raw) || !isAbsolute(raw.trim())) {
    throw new RemoteRpcError('artifact_dir_invalid', 'artifact_dir must be an absolute path without control characters.');
  }
  return normalize(raw.trim());
}

function readConfigFile(configPath: string, cwd: string): { path: string; raw: Record<string, unknown> } {
  if (!configPath.trim() || /[\0\r\n]/.test(configPath)) {
    throw new RemoteRpcError('remote_runners_file_invalid', 'Config file path is invalid.');
  }
  const fullPath = resolve(cwd, configPath.trim());
  let info;
  try {
    info = lstatSync(fullPath);
  } catch (err) {
    throw new RemoteRpcError(
      'remote_runners_file_not_found',
      `Cannot read remote runners config file ${fullPath}: ${String((err as Error)?.message || err)}`,
    );
  }
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1 || statSync(fullPath).size > MAX_CONFIG_FILE_BYTES) {
    throw new RemoteRpcError(
      'remote_runners_file_unsafe',
      'Config file must be a regular, non-symlink file no larger than 512 KiB.',
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(fullPath, 'utf8'));
  } catch (err) {
    throw new RemoteRpcError('remote_runners_config_invalid', `Config file is not valid JSON: ${String((err as Error)?.message || err)}`);
  }
  if (!isPlainObject(parsed)) {
    throw new RemoteRpcError('remote_runners_config_invalid', 'Config file root must be a JSON object.');
  }
  return { path: fullPath, raw: parsed };
}

function loadSingleRunnerFromEnv(env: NodeJS.ProcessEnv): RemoteRunnerEntry {
  const url = validateHttpUrl(env.REMOTE_RUNNER_URL);
  const id = validateRunnerId(env.REMOTE_RUNNER_ID?.trim() || 'default');
  const description = (env.REMOTE_RUNNER_DESCRIPTION ?? '').trim();
  if (description.length > 1024 || description.includes('\0')) {
    throw new RemoteRpcError('remote_runner_description_invalid', 'REMOTE_RUNNER_DESCRIPTION is invalid.');
  }

  const rawToken = env.REMOTE_RUNNER_TOKEN;
  const rawTokenFile = env.REMOTE_RUNNER_TOKEN_FILE;
  if (!rawToken && !rawTokenFile) {
    throw new RemoteRpcError(
      'remote_runner_auth_required',
      'REMOTE_RUNNER_TOKEN (or REMOTE_RUNNER_TOKEN_FILE) is required when using REMOTE_RUNNER_URL.',
    );
  }
  if (rawToken && rawTokenFile) {
    throw new RemoteRpcError(
      'remote_runner_auth_conflict',
      'Set only one of REMOTE_RUNNER_TOKEN or REMOTE_RUNNER_TOKEN_FILE.',
    );
  }

  const authField: Pick<RemoteRunnerEntry, 'auth_token' | 'auth_token_file'> = rawToken
    ? { auth_token: validateAuthToken(rawToken, 'remote_runner_auth_token_invalid') }
    : {
        auth_token_file: (() => {
          const p = String(rawTokenFile).trim();
          if (!isAbsolute(p) || p.includes('\0')) {
            throw new RemoteRpcError('remote_runner_auth_token_file_invalid', 'REMOTE_RUNNER_TOKEN_FILE must be an absolute path.');
          }
          return normalize(p);
        })(),
      };

  const executors = [
    ...new Set(
      parseCsvList(env.REMOTE_RUNNER_EXECUTORS).map((ex): RemoteExecutorType => {
        if (!isRemoteExecutorType(ex)) {
          throw new RemoteRpcError('remote_runner_executor_unsupported', `Unsupported executor in REMOTE_RUNNER_EXECUTORS: ${ex}`);
        }
        return ex;
      }),
    ),
  ];

  const workspaces = [...new Set(parseCsvList(env.REMOTE_RUNNER_WORKSPACES).map(validateWorkspaceName))];

  let max_inflight = DEFAULT_MAX_INFLIGHT;
  if (env.REMOTE_RUNNER_MAX_INFLIGHT !== undefined && env.REMOTE_RUNNER_MAX_INFLIGHT.trim() !== '') {
    const n = Number(env.REMOTE_RUNNER_MAX_INFLIGHT);
    if (!Number.isSafeInteger(n) || n < 1 || n > 64) {
      throw new RemoteRpcError('remote_runner_max_inflight_invalid', 'REMOTE_RUNNER_MAX_INFLIGHT must be an integer between 1 and 64.');
    }
    max_inflight = n;
  }

  return {
    id,
    enabled: true,
    description,
    url,
    ...authField,
    executors,
    workspaces,
    max_inflight,
  };
}

export function loadMcpConfig(options: LoadMcpConfigOptions = {}): McpConfig {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const platform = options.platform ?? process.platform;
  const validateTokens = options.validateTokens !== false;

  const configPathArg = options.configPath ?? env.REMOTE_BRANCH_MCP_CONFIG;

  let source: 'file' | 'env';
  let resolvedConfigPath: string | undefined;
  let allRunners: RemoteRunnerEntry[];
  let fileCallerId: unknown;
  let fileArtifactDir: unknown;

  if (configPathArg && configPathArg.trim() !== '') {
    source = 'file';
    const loaded = readConfigFile(configPathArg, cwd);
    resolvedConfigPath = loaded.path;
    allRunners = validateRemoteRunnersConfig(loaded.raw);
    fileCallerId = loaded.raw.caller_id;
    fileArtifactDir = loaded.raw.artifact_dir;
  } else if (env.REMOTE_RUNNER_URL && env.REMOTE_RUNNER_URL.trim() !== '') {
    source = 'env';
    allRunners = [loadSingleRunnerFromEnv(env)];
  } else {
    throw new RemoteRpcError(
      'remote_mcp_config_missing',
      'No remote runner configured. Provide --config / REMOTE_BRANCH_MCP_CONFIG (remote-runners.json) or REMOTE_RUNNER_URL + REMOTE_RUNNER_TOKEN.',
    );
  }

  const runners = allRunners.filter((r) => r.enabled);
  const disabledRunnerIds = allRunners.filter((r) => !r.enabled).map((r) => r.id);

  if (validateTokens) {
    for (const runner of runners) {
      resolveRunnerAuthToken(runner, env, platform);
    }
  }

  const rawCallerId = options.callerId ?? env.REMOTE_BRANCH_MCP_CALLER_ID ?? fileCallerId;
  const callerId = rawCallerId !== undefined && rawCallerId !== ''
    ? validateCallerId(rawCallerId)
    : defaultCallerId();

  const rawArtifactDir = options.artifactDir ?? env.REMOTE_BRANCH_MCP_ARTIFACT_DIR ?? fileArtifactDir;
  const artifactDir = rawArtifactDir !== undefined && rawArtifactDir !== ''
    ? validateArtifactDir(rawArtifactDir)
    : undefined;

  return {
    source,
    ...(resolvedConfigPath ? { configPath: resolvedConfigPath } : {}),
    callerId,
    ...(artifactDir ? { artifactDir } : {}),
    runners,
    disabledRunnerIds,
    env,
    platform,
  };
}
