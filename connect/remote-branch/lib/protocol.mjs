import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import http from 'node:http';
import { release as osRelease } from 'node:os';
import { isAbsolute, join, normalize, posix, win32 } from 'node:path';

export const REMOTE_BRANCH_PROTOCOL_VERSION = 1;
export const MAX_REMOTE_RPC_BYTES = 8 * 1024 * 1024;
export const MAX_INSTRUCTION_BYTES = 256 * 1024;
export const MAX_EVENT_PAYLOAD_BYTES = 16 * 1024;
export const MAX_ARTIFACT_CHUNK_BYTES = 1 * 1024 * 1024;
export const MAX_ARTIFACT_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_ARTIFACTS_PER_WORK = 16;
export const MAX_LONG_POLL_WAIT_MS = 20000;
export const DEFAULT_MAX_INFLIGHT = 8;
export const DEFAULT_INTERACTION_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_MEM_QUERY_TIMEOUT_MS = 30 * 1000;
export const MAX_PENDING_MEM_QUERIES_PER_WORK = 8;
export const MAX_MEM_QUERY_RESPONSE_BYTES = 1 * 1024 * 1024;
export const MAX_RUNNER_ENVIRONMENT_FILE_BYTES = 32 * 1024;
export const MAX_RUNNER_CONTEXT_FILE_BYTES = 16 * 1024;
export const MAX_RUNNER_ENVIRONMENT_SUMMARY_CHARS = 1000;

export const REMOTE_EXECUTOR_TYPES = Object.freeze(['codex-cli', 'claude-code', 'antigravity-cli', 'pi-subagents-sdk']);
export const PHASE1_SUPPORTED_EXECUTORS = Object.freeze(['codex-cli', 'antigravity-cli']);
export const SUPPORTED_REMOTE_EXECUTORS = PHASE1_SUPPORTED_EXECUTORS;
export const REMOTE_REASONING_LEVELS = Object.freeze({
  'antigravity-cli': Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']),
  'codex-cli': Object.freeze(['minimal', 'low', 'medium', 'high', 'xhigh']),
});
export const RUNNER_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/;
export const WORKSPACE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);

const CROCKFORD_BASE32 = '0123456789abcdefghjkmnpqrstvwxyz';

export function encodeBase32Bytes(bytes, length = 8) {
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

export function shortId(prefix, length = 8) {
  const bytes = randomBytes(Math.ceil((length * 5) / 8));
  return `${prefix}_${encodeBase32Bytes(bytes, length)}`;
}

/** Deterministic work_id bound to (parentInstanceId, taskId) — intentionally omits revision
 * so future revisions of the same task share one remote work / native session. */
export function workIdFor(parentInstanceId, taskId) {
  if (typeof parentInstanceId !== 'string' || !parentInstanceId.trim() || typeof taskId !== 'string' || !taskId.trim()) {
    throw Error('remote_work_id_inputs_invalid');
  }
  const digest = createHash('sha256').update(parentInstanceId + '\0' + taskId).digest();
  return 'w_' + encodeBase32Bytes(digest, 8);
}

export function formatRemoteExecutorId(runnerId, executor) {
  if (!RUNNER_ID_RE.test(String(runnerId || '')) || !REMOTE_EXECUTOR_TYPES.includes(String(executor || ''))) {
    throw Error('remote_executor_id_invalid');
  }
  return `remote:${runnerId}:${executor}`;
}

export function parseRemoteExecutorId(value) {
  if (typeof value !== 'string' || !value.startsWith('remote:')) return null;
  const parts = value.split(':');
  if (parts.length !== 3) return null;
  const [, runnerId, executor] = parts;
  if (!RUNNER_ID_RE.test(runnerId) || !REMOTE_EXECUTOR_TYPES.includes(executor)) return null;
  return { runnerId, executor };
}

export function verifySecret(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string' || !expected) return false;
  const a = Buffer.from(actual, 'utf8'), b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function validateHttpUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 2048 || /[\0\r\n]/.test(raw)) {
    throw Error('remote_runner_url_invalid');
  }
  let url;
  try { url = new URL(raw.trim()); } catch { throw Error('remote_runner_url_invalid'); }
  if (url.protocol !== 'http:' || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw Error('remote_runner_url_invalid');
  }
  return url.origin + (url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, ''));
}

export function readPrivateTokenFile(filename) {
  if (typeof filename !== 'string' || !isAbsolute(filename) || filename.includes('\0')) {
    throw Error('remote_auth_token_file_invalid');
  }
  const info = lstatSync(filename);
  const unsafeMode = process.platform !== 'win32' && Boolean(info.mode & 0o077);
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1 || unsafeMode || info.size > 4096) {
    throw Error('remote_auth_token_file_unsafe');
  }
  const token = readFileSync(filename, 'utf8').trim();
  if (token.length < 16 || /[\0\r\n]/.test(token)) throw Error('remote_auth_token_invalid');
  return token;
}

export function validateWorkspaceName(name) {
  if (typeof name !== 'string' || !WORKSPACE_NAME_RE.test(name) || name === '.' || name === '..' || name.includes('..')) {
    throw Error('remote_workspace_name_invalid');
  }
  return name;
}

export function hasPrivateBernardSegment(targetPath, platform = process.platform) {
  const segments = String(targetPath || '').split(/[\\/]+/).filter(Boolean);
  return segments.some(seg => (platform === 'win32' ? seg.toLowerCase() === '.bernard' : seg === '.bernard'));
}

export function isWithinRoot(realRoot, realTarget, platform = process.platform) {
  if (platform === 'win32') {
    const normRoot = win32.resolve(realRoot).toLowerCase();
    const normTarget = win32.resolve(realTarget).toLowerCase();
    const rel = win32.relative(normRoot, normTarget);
    return rel === '' || (!rel.startsWith('..\\') && rel !== '..' && !win32.isAbsolute(rel));
  }
  const rel = posix.relative(posix.resolve(realRoot), posix.resolve(realTarget));
  return rel === '' || (!rel.startsWith('../') && rel !== '..' && !posix.isAbsolute(rel));
}

export function validateRemoteRunnersConfig(raw) {
  if (!isObj(raw) || !Array.isArray(raw.runners) || Object.keys(raw).some(k => k !== 'runners')) {
    throw Error('remote_runners_config_invalid');
  }
  if (raw.runners.length > 64) throw Error('remote_runners_too_many');
  const seenIds = new Set();
  const allowed = new Set([
    'id', 'enabled', 'description', 'url', 'auth_token', 'auth_token_env', 'auth_token_file',
    'executors', 'workspaces', 'max_inflight', 'memory_read', 'review',
  ]);
  return raw.runners.map(item => {
    if (!isObj(item) || Object.keys(item).some(k => !allowed.has(k))) throw Error('remote_runner_entry_invalid');
    const id = item.id;
    if (typeof id !== 'string' || !RUNNER_ID_RE.test(id) || seenIds.has(id)) throw Error('remote_runner_id_invalid');
    seenIds.add(id);
    const enabled = item.enabled === undefined ? true : Boolean(item.enabled);
    if (item.enabled !== undefined && typeof item.enabled !== 'boolean') throw Error('remote_runner_enabled_invalid');
    const description = item.description === undefined ? '' : item.description;
    if (typeof description !== 'string' || description.length > 1024 || description.includes('\0')) {
      throw Error('remote_runner_description_invalid');
    }
    const url = validateHttpUrl(item.url);
    if (item.auth_token !== undefined && (typeof item.auth_token !== 'string' || item.auth_token.length < 16 || /[\0\r\n]/.test(item.auth_token))) {
      throw Error('remote_runner_auth_token_invalid');
    }
    if (item.auth_token_env !== undefined && (typeof item.auth_token_env !== 'string' || !/^[A-Z0-9_]{2,128}$/.test(item.auth_token_env))) {
      throw Error('remote_runner_auth_token_env_invalid');
    }
    if (item.auth_token_file !== undefined && (typeof item.auth_token_file !== 'string' || !isAbsolute(item.auth_token_file) || item.auth_token_file.includes('\0'))) {
      throw Error('remote_runner_auth_token_file_invalid');
    }
    const authCount = [item.auth_token, item.auth_token_env, item.auth_token_file].filter(v => v !== undefined).length;
    if (authCount !== 1) throw Error('remote_runner_auth_required');
    if (!Array.isArray(item.executors) || !item.executors.length || item.executors.length > 16) {
      throw Error('remote_runner_executors_invalid');
    }
    const executors = [...new Set(item.executors.map(ex => {
      if (typeof ex !== 'string' || !REMOTE_EXECUTOR_TYPES.includes(ex)) throw Error('remote_runner_executor_unsupported:' + String(ex));
      return ex;
    }))];
    let workspaces = [];
    if (item.workspaces !== undefined) {
      if (!Array.isArray(item.workspaces) || item.workspaces.length > 128) throw Error('remote_runner_workspaces_invalid');
      workspaces = [...new Set(item.workspaces.map(validateWorkspaceName))];
    }
    const max_inflight = item.max_inflight === undefined ? DEFAULT_MAX_INFLIGHT : Number(item.max_inflight);
    if (!Number.isSafeInteger(max_inflight) || max_inflight < 1 || max_inflight > 64) {
      throw Error('remote_runner_max_inflight_invalid');
    }
    if (item.memory_read !== undefined && typeof item.memory_read !== 'boolean') {
      throw Error('remote_runner_memory_read_invalid');
    }
    if (item.review !== undefined && typeof item.review !== 'boolean') {
      throw Error('remote_runner_review_invalid');
    }
    const memory_read = item.memory_read === true;
    return {
      id,
      enabled,
      description: description.trim(),
      url,
      ...(item.auth_token !== undefined ? { auth_token: item.auth_token } : {}),
      ...(item.auth_token_env !== undefined ? { auth_token_env: item.auth_token_env } : {}),
      ...(item.auth_token_file !== undefined ? { auth_token_file: normalize(item.auth_token_file) } : {}),
      executors,
      workspaces,
      max_inflight,
      memory_read,
      ...(item.review !== undefined ? { review: item.review } : {}),
    };
  });
}

export function loadRemoteRunnersConfig(root, state) {
  const candidates = [...(state ? [join(state, 'remote-runners.json')] : []), join(root, 'config', 'remote-runners.json')];
  const filename = candidates.find(file => existsSync(file));
  if (!filename) return [];
  const info = lstatSync(filename);
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1 || statSync(filename).size > 512 * 1024) {
    throw Error('remote_runners_file_unsafe');
  }
  return validateRemoteRunnersConfig(JSON.parse(readFileSync(filename, 'utf8')));
}

export function resolveRunnerAuthToken(entry, env = process.env) {
  if (entry.auth_token) return entry.auth_token;
  if (entry.auth_token_file) return readPrivateTokenFile(entry.auth_token_file);
  const value = entry.auth_token_env ? env[entry.auth_token_env] : undefined;
  if (typeof value !== 'string' || value.length < 16 || /[\0\r\n]/.test(value)) {
    throw Error('remote_runner_auth_token_missing:' + entry.id);
  }
  return value;
}

export function validateRunnerRuntimePolicy(raw, executor) {
  const prefix = executor === 'antigravity-cli' ? 'antigravity' : executor === 'codex-cli' ? 'codex' : null;
  if (!prefix) throw Error('runner_runtime_policy_executor_unsupported');
  if (!isObj(raw)) throw Error(`runner_${prefix}_runtime_policy_invalid`);
  const allowed = new Set(['default_model', 'allowed_models', 'default_reasoning_level', 'allowed_reasoning_levels']);
  if (Object.keys(raw).some(k => !allowed.has(k))) {
    throw Error(`runner_${prefix}_runtime_policy_unknown_field`);
  }
  const validLevels = REMOTE_REASONING_LEVELS[executor];
  const policy = {};

  if (raw.default_model !== undefined) {
    if (typeof raw.default_model !== 'string' || !raw.default_model.trim() || raw.default_model.trim().length > 256 || /[\0\r\n]/.test(raw.default_model)) {
      throw Error(`runner_${prefix}_runtime_policy_default_model_invalid`);
    }
    policy.default_model = raw.default_model.trim();
  }

  if (raw.allowed_models !== undefined) {
    if (!Array.isArray(raw.allowed_models) || !raw.allowed_models.length || raw.allowed_models.length > 64) {
      throw Error(`runner_${prefix}_runtime_policy_allowed_models_invalid`);
    }
    const models = [];
    const seen = new Set();
    for (const item of raw.allowed_models) {
      if (typeof item !== 'string' || !item.trim() || item.trim().length > 256 || /[\0\r\n]/.test(item)) {
        throw Error(`runner_${prefix}_runtime_policy_allowed_models_invalid`);
      }
      const trimmed = item.trim();
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        models.push(trimmed);
      }
    }
    if (!policy.default_model) {
      throw Error(`runner_${prefix}_runtime_policy_default_model_required`);
    }
    if (!seen.has(policy.default_model)) {
      throw Error(`runner_${prefix}_runtime_policy_default_model_not_allowed`);
    }
    policy.allowed_models = models;
  }

  if (raw.default_reasoning_level !== undefined) {
    if (typeof raw.default_reasoning_level !== 'string') {
      throw Error(`runner_${prefix}_runtime_policy_default_reasoning_invalid`);
    }
    const level = raw.default_reasoning_level.trim().toLowerCase();
    if (!validLevels.includes(level)) {
      throw Error(`runner_${prefix}_runtime_policy_default_reasoning_invalid`);
    }
    policy.default_reasoning_level = level;
  }

  if (raw.allowed_reasoning_levels !== undefined) {
    if (!Array.isArray(raw.allowed_reasoning_levels) || !raw.allowed_reasoning_levels.length || raw.allowed_reasoning_levels.length > validLevels.length) {
      throw Error(`runner_${prefix}_runtime_policy_allowed_reasoning_invalid`);
    }
    const levels = [];
    const seen = new Set();
    for (const item of raw.allowed_reasoning_levels) {
      if (typeof item !== 'string') {
        throw Error(`runner_${prefix}_runtime_policy_allowed_reasoning_invalid`);
      }
      const level = item.trim().toLowerCase();
      if (!validLevels.includes(level)) {
        throw Error(`runner_${prefix}_runtime_policy_allowed_reasoning_invalid`);
      }
      if (!seen.has(level)) {
        seen.add(level);
        levels.push(level);
      }
    }
    if (!policy.default_reasoning_level) {
      throw Error(`runner_${prefix}_runtime_policy_default_reasoning_required`);
    }
    if (!seen.has(policy.default_reasoning_level)) {
      throw Error(`runner_${prefix}_runtime_policy_default_reasoning_not_allowed`);
    }
    policy.allowed_reasoning_levels = levels;
  }

  return policy;
}

/** Resolve effective executor runtime by applying runner default + allowlist policy.
 * When an allowlist is configured, caller values outside the allowlist fall back to the runner default. */
export function resolveRunnerRuntime(runtime, policy = {}, executor) {
  const validLevels = REMOTE_REASONING_LEVELS[executor];
  if (!validLevels) throw Error('remote_runtime_executor_unsupported');
  if (runtime !== undefined && runtime !== null && !isObj(runtime)) {
    throw Error('remote_runtime_invalid');
  }
  const safePolicy = isObj(policy) ? policy : {};
  const requestedModel = typeof runtime?.resolved_model === 'string' && runtime.resolved_model.trim()
    ? runtime.resolved_model.trim()
    : typeof runtime?.model === 'string' && runtime.model.trim()
      ? runtime.model.trim()
      : undefined;
  const nativeReasoningKey = executor === 'antigravity-cli' ? 'thoughtLevel' : 'reasoningEffort';
  const rawReasoning = typeof runtime?.resolved_native_reasoning?.[nativeReasoningKey] === 'string' && runtime.resolved_native_reasoning[nativeReasoningKey].trim()
    ? runtime.resolved_native_reasoning[nativeReasoningKey].trim().toLowerCase()
    : typeof runtime?.reasoning_level === 'string' && runtime.reasoning_level.trim()
      ? runtime.reasoning_level.trim().toLowerCase()
      : undefined;

  const fallbacks = [];
  let effectiveModel;
  if (Array.isArray(safePolicy.allowed_models)) {
    if (requestedModel && safePolicy.allowed_models.includes(requestedModel)) {
      effectiveModel = requestedModel;
    } else {
      effectiveModel = safePolicy.default_model;
      if (requestedModel && requestedModel !== effectiveModel) {
        fallbacks.push({ field: 'model', requested: requestedModel, applied: effectiveModel });
      }
    }
  } else {
    effectiveModel = requestedModel || safePolicy.default_model;
  }

  let effectiveReasoning;
  if (Array.isArray(safePolicy.allowed_reasoning_levels)) {
    if (rawReasoning && safePolicy.allowed_reasoning_levels.includes(rawReasoning)) {
      effectiveReasoning = rawReasoning;
    } else {
      effectiveReasoning = safePolicy.default_reasoning_level;
      if (rawReasoning && rawReasoning !== effectiveReasoning) {
        fallbacks.push({ field: 'reasoning_level', requested: rawReasoning, applied: effectiveReasoning });
      }
    }
  } else {
    if (rawReasoning && !validLevels.includes(rawReasoning)) {
      throw Error('remote_runtime_reasoning_invalid');
    }
    effectiveReasoning = rawReasoning || safePolicy.default_reasoning_level;
  }

  const normalizedRuntime = (effectiveModel || effectiveReasoning)
    ? {
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(effectiveReasoning ? { [nativeReasoningKey]: effectiveReasoning } : {}),
      }
    : undefined;
  return { runtime: normalizedRuntime, fallbacks };
}

export function validateRunnerConfig(raw) {
  if (!isObj(raw)) throw Error('runner_config_invalid');
  const allowed = new Set([
    'runner_id', 'description', 'listen', 'auth_token', 'auth_token_env', 'auth_token_file',
    'state_dir', 'allowed_executors', 'workspace_roots', 'workspaces', 'max_concurrent',
    'interaction_ttl_ms', 'environment_file', 'environment_summary', 'codex', 'antigravity',
  ]);
  if (Object.keys(raw).some(k => !allowed.has(k))) throw Error('runner_config_unknown_field');
  if (typeof raw.runner_id !== 'string' || !RUNNER_ID_RE.test(raw.runner_id)) throw Error('runner_id_invalid');
  const description = raw.description === undefined ? '' : raw.description;
  if (typeof description !== 'string' || description.length > 1024 || description.includes('\0')) {
    throw Error('runner_description_invalid');
  }
  let environment_file;
  if (raw.environment_file !== undefined) {
    if (typeof raw.environment_file !== 'string' || !isAbsolute(raw.environment_file) || /[\0\r\n]/.test(raw.environment_file)) {
      throw Error('runner_environment_file_invalid');
    }
    environment_file = normalize(raw.environment_file);
  }
  let environment_summary;
  if (raw.environment_summary !== undefined) {
    if (typeof raw.environment_summary !== 'string' || raw.environment_summary.length > MAX_RUNNER_ENVIRONMENT_SUMMARY_CHARS || raw.environment_summary.includes('\0')) {
      throw Error('runner_environment_summary_invalid');
    }
    environment_summary = raw.environment_summary.trim();
  }
  if (!isObj(raw.listen) || typeof raw.listen.host !== 'string' || !raw.listen.host.trim() || /[\0\r\n\s]/.test(raw.listen.host)) {
    throw Error('runner_listen_host_required');
  }
  const port = Number(raw.listen.port);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw Error('runner_listen_port_invalid');
  const authCount = [raw.auth_token, raw.auth_token_env, raw.auth_token_file].filter(v => v !== undefined).length;
  if (authCount !== 1) throw Error('runner_auth_required');
  if (raw.auth_token !== undefined && (typeof raw.auth_token !== 'string' || raw.auth_token.length < 16)) throw Error('runner_auth_token_invalid');
  if (raw.auth_token_env !== undefined && (typeof raw.auth_token_env !== 'string' || !/^[A-Z0-9_]{2,128}$/.test(raw.auth_token_env))) throw Error('runner_auth_token_env_invalid');
  if (raw.auth_token_file !== undefined && (typeof raw.auth_token_file !== 'string' || !isAbsolute(raw.auth_token_file))) throw Error('runner_auth_token_file_invalid');
  if (typeof raw.state_dir !== 'string' || !isAbsolute(raw.state_dir) || raw.state_dir.includes('\0')) throw Error('runner_state_dir_invalid');
  if (!Array.isArray(raw.allowed_executors) || !raw.allowed_executors.length) throw Error('runner_allowed_executors_required');
  const allowed_executors = [...new Set(raw.allowed_executors.map(ex => {
    if (typeof ex !== 'string' || !REMOTE_EXECUTOR_TYPES.includes(ex)) throw Error('runner_executor_unsupported:' + String(ex));
    return ex;
  }))];
  if (!Array.isArray(raw.workspace_roots) || !raw.workspace_roots.length || raw.workspace_roots.length > 32) {
    throw Error('runner_workspace_roots_required');
  }
  const workspace_roots = raw.workspace_roots.map(r => {
    if (typeof r !== 'string' || !isAbsolute(r) || r.includes('\0') || hasPrivateBernardSegment(r)) {
      throw Error('runner_workspace_root_invalid');
    }
    return normalize(r);
  });
  const workspaces = {};
  if (raw.workspaces !== undefined) {
    if (!isObj(raw.workspaces)) throw Error('runner_workspaces_invalid');
    for (const [name, dir] of Object.entries(raw.workspaces)) {
      validateWorkspaceName(name);
      if (typeof dir !== 'string' || !isAbsolute(dir) || dir.includes('\0') || hasPrivateBernardSegment(dir)) {
        throw Error('runner_workspace_path_invalid:' + name);
      }
      workspaces[name] = normalize(dir);
    }
  }
  const max_concurrent = raw.max_concurrent === undefined ? 2 : Number(raw.max_concurrent);
  if (!Number.isSafeInteger(max_concurrent) || max_concurrent < 1 || max_concurrent > 32) {
    throw Error('runner_max_concurrent_invalid');
  }
  const interaction_ttl_ms = raw.interaction_ttl_ms === undefined ? DEFAULT_INTERACTION_TTL_MS : Number(raw.interaction_ttl_ms);
  if (!Number.isSafeInteger(interaction_ttl_ms) || interaction_ttl_ms < 5000 || interaction_ttl_ms > 7 * 24 * 60 * 60 * 1000) {
    throw Error('runner_interaction_ttl_invalid');
  }
  let codex = {};
  if (raw.codex !== undefined) {
    if (!isObj(raw.codex)) throw Error('runner_codex_config_invalid');
    const codexAllowed = new Set(['command', 'codex_home', 'native_options', 'runtime_policy', 'proxy', 'env', 'context_file']);
    if (Object.keys(raw.codex).some(k => !codexAllowed.has(k))) throw Error('runner_codex_config_unknown_field');
    if (raw.codex.command !== undefined && (typeof raw.codex.command !== 'string' || !raw.codex.command.trim())) {
      throw Error('runner_codex_command_invalid');
    }
    if (raw.codex.codex_home !== undefined && (typeof raw.codex.codex_home !== 'string' || !isAbsolute(raw.codex.codex_home) || raw.codex.codex_home.includes('\0'))) {
      throw Error('runner_codex_home_invalid');
    }
    if (raw.codex.context_file !== undefined && (typeof raw.codex.context_file !== 'string' || !isAbsolute(raw.codex.context_file) || /[\0\r\n]/.test(raw.codex.context_file))) {
      throw Error('runner_codex_context_file_invalid');
    }
    if (raw.codex.native_options !== undefined && !isObj(raw.codex.native_options)) throw Error('runner_codex_native_options_invalid');
    const codexRuntimePolicy = raw.codex.runtime_policy !== undefined
      ? validateRunnerRuntimePolicy(raw.codex.runtime_policy, 'codex-cli')
      : undefined;
    if (raw.codex.proxy !== undefined && !isObj(raw.codex.proxy)) throw Error('runner_codex_proxy_invalid');
    if (raw.codex.env !== undefined && !isObj(raw.codex.env)) throw Error('runner_codex_env_invalid');
    codex = structuredClone(raw.codex);
    if (codex.context_file !== undefined) codex.context_file = normalize(codex.context_file);
    if (codexRuntimePolicy !== undefined) codex.runtime_policy = codexRuntimePolicy;
  }
  let antigravity = {};
  if (raw.antigravity !== undefined) {
    if (!isObj(raw.antigravity)) throw Error('runner_antigravity_config_invalid');
    const agyAllowed = new Set(['command', 'agy_home', 'use_host_profile', 'native_options', 'runtime_policy', 'proxy', 'env', 'context_file']);
    if (Object.keys(raw.antigravity).some(k => !agyAllowed.has(k))) throw Error('runner_antigravity_config_unknown_field');
    if (raw.antigravity.command !== undefined && (typeof raw.antigravity.command !== 'string' || !raw.antigravity.command.trim() || /[\0\r\n]/.test(raw.antigravity.command))) {
      throw Error('runner_antigravity_command_invalid');
    }
    if (raw.antigravity.agy_home !== undefined && (typeof raw.antigravity.agy_home !== 'string' || !isAbsolute(raw.antigravity.agy_home) || raw.antigravity.agy_home.includes('\0'))) {
      throw Error('runner_antigravity_home_invalid');
    }
    if (raw.antigravity.context_file !== undefined && (typeof raw.antigravity.context_file !== 'string' || !isAbsolute(raw.antigravity.context_file) || /[\0\r\n]/.test(raw.antigravity.context_file))) {
      throw Error('runner_antigravity_context_file_invalid');
    }
    if (raw.antigravity.use_host_profile !== undefined && typeof raw.antigravity.use_host_profile !== 'boolean') {
      throw Error('runner_antigravity_use_host_profile_invalid');
    }
    if (raw.antigravity.use_host_profile === true && raw.antigravity.agy_home !== undefined) {
      throw Error('runner_antigravity_home_conflict');
    }
    if (raw.antigravity.native_options !== undefined && !isObj(raw.antigravity.native_options)) throw Error('runner_antigravity_native_options_invalid');
    const agyRuntimePolicy = raw.antigravity.runtime_policy !== undefined
      ? validateRunnerRuntimePolicy(raw.antigravity.runtime_policy, 'antigravity-cli')
      : undefined;
    if (raw.antigravity.proxy !== undefined && !isObj(raw.antigravity.proxy)) throw Error('runner_antigravity_proxy_invalid');
    if (raw.antigravity.env !== undefined && !isObj(raw.antigravity.env)) throw Error('runner_antigravity_env_invalid');
    antigravity = structuredClone(raw.antigravity);
    if (antigravity.agy_home !== undefined) antigravity.agy_home = normalize(antigravity.agy_home);
    if (antigravity.context_file !== undefined) antigravity.context_file = normalize(antigravity.context_file);
    if (agyRuntimePolicy !== undefined) antigravity.runtime_policy = agyRuntimePolicy;
  }
  return {
    runner_id: raw.runner_id,
    description: description.trim(),
    listen: { host: raw.listen.host.trim(), port },
    ...(raw.auth_token !== undefined ? { auth_token: raw.auth_token } : {}),
    ...(raw.auth_token_env !== undefined ? { auth_token_env: raw.auth_token_env } : {}),
    ...(raw.auth_token_file !== undefined ? { auth_token_file: normalize(raw.auth_token_file) } : {}),
    state_dir: normalize(raw.state_dir),
    allowed_executors,
    workspace_roots,
    workspaces,
    max_concurrent,
    interaction_ttl_ms,
    ...(environment_file !== undefined ? { environment_file } : {}),
    ...(environment_summary !== undefined ? { environment_summary } : {}),
    codex,
    antigravity,
  };
}

export function readSafeRunnerContextFile(filename, maxBytes = MAX_RUNNER_ENVIRONMENT_FILE_BYTES, codePrefix = 'runner_context_file') {
  if (typeof filename !== 'string' || !isAbsolute(filename) || /[\0\r\n]/.test(filename)) {
    throw Error(`${codePrefix}_invalid`);
  }
  if (!existsSync(filename)) throw Error(`${codePrefix}_missing`);
  const info = lstatSync(filename);
  if (info.isSymbolicLink() || !info.isFile() || info.size > maxBytes) {
    throw Error(`${codePrefix}_unsafe`);
  }
  const text = readFileSync(filename, 'utf8');
  if (text.includes('\0')) throw Error(`${codePrefix}_unsafe`);
  return text.trim();
}

export function detectRunnerHostFacts(runnerConfig = {}, { platform = process.platform, arch = process.arch, env = process.env } = {}) {
  const shell = platform === 'win32'
    ? (env.ComSpec || 'powershell.exe')
    : (env.SHELL || '/bin/sh');
  const workspaceNames = Object.keys(runnerConfig.workspaces || {});
  return {
    platform,
    arch,
    release: osRelease(),
    shell,
    node_version: process.version,
    workspaces: workspaceNames,
  };
}

export function buildRemoteEnvironmentSummary(runnerConfig = {}, envOverrides) {
  const host = detectRunnerHostFacts(runnerConfig, envOverrides);
  const parts = [`宿主 ${host.platform}/${host.arch}（shell=${host.shell}，Node ${host.node_version}）`];
  if (runnerConfig.environment_summary) {
    parts.push(runnerConfig.environment_summary.replace(/\s+/g, ' ').trim());
  } else if (runnerConfig.environment_file) {
    try {
      const text = readSafeRunnerContextFile(runnerConfig.environment_file, MAX_RUNNER_ENVIRONMENT_FILE_BYTES, 'runner_environment_file');
      if (text) {
        const compact = text
          .split(/\r?\n/)
          .map(line => line.trim())
          .filter(line => line && !line.startsWith('<!--'))
          .join('；');
        if (compact) parts.push(compact);
      }
    } catch { /* Handshake remains resilient; strict validation runs when launching a branch. */ }
  }
  const joined = parts.join('；').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return joined.length <= MAX_RUNNER_ENVIRONMENT_SUMMARY_CHARS
    ? joined
    : joined.slice(0, MAX_RUNNER_ENVIRONMENT_SUMMARY_CHARS - 1) + '…';
}

export function buildRemoteBranchContext({
  runnerConfig = {},
  executor,
  workId,
  parentRevision,
  workspaceDir,
  nativeOptions = {},
  runtime,
  branchStatusEnabled = false,
  memoryReadEnabled = false,
  artifactsDir = '',
}) {
  const host = detectRunnerHostFacts(runnerConfig);
  const optionSummary = Object.entries(nativeOptions || {})
    .filter(([k]) => !['allowDangerouslySkipPermissions', 'allowTaskPermissionOverrides', 'allowSharedOsKeyring'].includes(k))
    .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
    .join(', ');
  const runtimeSummary = runtime && typeof runtime === 'object' && Object.keys(runtime).length
    ? Object.entries(runtime).map(([k, v]) => `${k}=${String(v)}`).join(', ')
    : '执行器默认';
  const sections = [
    [
      '[Bernard 远端执行分支运行事实；由宿主机实时生成，不授予额外权限]',
      `runner_id：${runnerConfig.runner_id || 'unknown'}`,
      `执行器：${executor}`,
      `远端工作 ID：${workId}（版本 v${parentRevision}）`,
      `宿主机环境：${host.platform}/${host.arch}（OS ${host.release}，shell=${host.shell}，Node ${host.node_version}）`,
      `工作目录：${workspaceDir}`,
      `已冻结权限/模式：${optionSummary || '默认'}`,
      `已冻结模型/推理：${runtimeSummary}`,
      `能力开关：branch_status=${branchStatusEnabled ? 'enabled' : 'disabled'}，memory_read=${memoryReadEnabled ? 'read-only' : 'disabled'}${artifactsDir ? `，artifacts_dir=${artifactsDir}` : ''}`,
      '注意：运行在独立隔离的远端执行环境，不修改宿主机全局配置；若执行平台为 Windows 请使用兼容命令语法。',
    ].join('\n'),
  ];

  if (runnerConfig.environment_file) {
    const envText = readSafeRunnerContextFile(runnerConfig.environment_file, MAX_RUNNER_ENVIRONMENT_FILE_BYTES, 'runner_environment_file');
    if (envText) {
      sections.push(`[远端宿主机环境说明；静态描述，不改变权限和程序路径]\n${envText}`);
    }
  }

  const execSection = executor === 'codex-cli' ? runnerConfig.codex : executor === 'antigravity-cli' ? runnerConfig.antigravity : undefined;
  if (execSection?.context_file) {
    const ctxText = readSafeRunnerContextFile(execSection.context_file, MAX_RUNNER_CONTEXT_FILE_BYTES, 'runner_executor_context_file');
    if (ctxText) {
      sections.push(`[远端执行器补充上下文（${executor}）；静态描述，不改变权限和程序路径]\n${ctxText}`);
    }
  }

  return sections.join('\n\n');
}

export function loadRunnerConfig(filename) {
  if (typeof filename !== 'string' || !isAbsolute(filename)) throw Error('runner_config_path_invalid');
  const info = lstatSync(filename);
  const unsafeMode = process.platform !== 'win32' && Boolean(info.mode & 0o077);
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1 || unsafeMode || info.size > 512 * 1024) {
    throw Error('runner_config_file_unsafe');
  }
  return validateRunnerConfig(JSON.parse(readFileSync(filename, 'utf8')));
}

/** Resolve a workspace name (or default per-work directory) strictly inside workspace_roots. */
export function resolveWorkspaceDir(runnerConfig, workspaceName, workId, now = Date.now()) {
  const realRoots = runnerConfig.workspace_roots.map(r => {
    mkdirSync(r, { recursive: true, mode: 0o700 });
    return realpathSync(r);
  });
  const checkInsideRoots = target => {
    if (!existsSync(target)) throw Error('remote_workspace_not_found');
    const info = lstatSync(target);
    if (info.isSymbolicLink()) throw Error('remote_workspace_symlink_denied');
    const real = realpathSync(target);
    if (hasPrivateBernardSegment(real) || !statSync(real).isDirectory()) throw Error('remote_workspace_outside_roots');
    if (!realRoots.some(root => isWithinRoot(root, real))) throw Error('remote_workspace_outside_roots');
    return real;
  };
  if (workspaceName !== undefined && workspaceName !== null && workspaceName !== '') {
    const clean = validateWorkspaceName(workspaceName);
    if (Object.hasOwn(runnerConfig.workspaces || {}, clean)) {
      return { workspaceKey: clean, workspaceDir: checkInsideRoots(runnerConfig.workspaces[clean]) };
    }
    for (const root of realRoots) {
      const candidate = join(root, clean);
      if (existsSync(candidate)) {
        return { workspaceKey: clean, workspaceDir: checkInsideRoots(candidate) };
      }
    }
    throw Error('remote_workspace_not_found');
  }
  const date = new Date(now);
  const day = String(date.getFullYear()).padStart(4, '0') + String(date.getMonth() + 1).padStart(2, '0') + String(date.getDate()).padStart(2, '0');
  const cleanWorkId = String(workId).replace(/[^A-Za-z0-9_-]/g, '');
  const shortWorkId = (cleanWorkId.length <= 16 ? cleanWorkId : cleanWorkId.slice(-12)) || 'work';
  const dir = join(realRoots[0], day, shortWorkId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { workspaceKey: `${day}/${shortWorkId}`, workspaceDir: checkInsideRoots(dir) };
}

export class RemoteRpcError extends Error {
  constructor(code, message, { status = 0, retryable = false, details } = {}) {
    super(message || code);
    this.name = 'RemoteRpcError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    if (details !== undefined) this.details = details;
  }
}

export function remoteHttpRpc(baseUrl, payload, { timeoutMs = 15000, signal, maxBytes = MAX_REMOTE_RPC_BYTES } = {}) {
  if (signal?.aborted) return Promise.reject(new RemoteRpcError('aborted', 'Remote RPC aborted.', { retryable: false }));
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  if (body.length > maxBytes) {
    return Promise.reject(new RemoteRpcError('payload_too_large', 'Outgoing RPC payload exceeds byte limit.', { retryable: false }));
  }
  let target;
  try { target = new URL('/rpc', validateHttpUrl(baseUrl) + '/'); } catch {
    return Promise.reject(new RemoteRpcError('invalid_url', 'Invalid remote runner URL.', { retryable: false }));
  }
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      err ? rejectPromise(err) : resolvePromise(val);
    };
    const req = http.request({
      hostname: target.hostname,
      port: target.port ? Number(target.port) : 80,
      path: target.pathname,
      method: 'POST',
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(body.length),
        connection: 'close',
      },
    }, res => {
      const chunks = [];
      let total = 0;
      res.on('data', chunk => {
        total += chunk.length;
        if (total > maxBytes) {
          req.destroy();
          finish(new RemoteRpcError('response_too_large', 'Remote RPC response exceeds byte limit.', { status: res.statusCode || 0, retryable: false }));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed;
        try { parsed = JSON.parse(text); } catch {
          const status = res.statusCode || 0;
          finish(new RemoteRpcError('protocol_error', `Remote runner returned invalid JSON (HTTP ${status}).`, { status, retryable: status >= 500 || status === 0 }));
          return;
        }
        const status = res.statusCode || 0;
        if (status === 401 || parsed?.error_code === 'auth_failed') {
          finish(new RemoteRpcError('auth_failed', String(parsed?.error || 'Remote runner authentication failed.'), { status: 401, retryable: false }));
          return;
        }
        if (status >= 200 && status < 300 && parsed?.ok === true) {
          finish(null, parsed.data);
          return;
        }
        const code = String(parsed?.error_code || (status === 429 ? 'peer_busy' : status >= 500 ? 'remote_internal_error' : 'remote_error'));
        const retryable = status === 429 || status >= 500 || code === 'peer_busy' || code === 'workspace_busy';
        finish(new RemoteRpcError(code, String(parsed?.error || `Remote runner error (HTTP ${status})`), { status, retryable, details: parsed?.details }));
      });
      res.on('error', err => finish(new RemoteRpcError('network_error', String(err?.message || err), { retryable: true })));
    });
    const onAbort = () => {
      req.destroy();
      finish(new RemoteRpcError('aborted', 'Remote RPC aborted.', { retryable: false }));
    };
    const timer = timeoutMs > 0 ? setTimeout(() => {
      req.destroy();
      finish(new RemoteRpcError('timeout', `Remote RPC timed out after ${timeoutMs}ms.`, { retryable: true }));
    }, timeoutMs) : null;
    if (timer) timer.unref();
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('error', err => finish(new RemoteRpcError('network_error', String(err?.message || err), { retryable: true })));
    req.end(body);
  });
}
