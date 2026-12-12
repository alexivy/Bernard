import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nativeLaunch } from '../../../connect/codex/plugins/bernard-codex/lib/native-launch.mjs';

const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const LAUNCH_ENV_KEYS = ['PATH', 'PREFIX', 'TERMUX_VERSION', 'SHELL', 'LD_PRELOAD'];
export const INSTANCE_MCP_BRIDGE_SCRIPT = fileURLToPath(
  new URL('../../../connect/codex/plugins/bernard-codex/bin/instance-mcp-stdio.mjs', import.meta.url),
);
const DEFAULT_SOURCE_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function resolveInstanceFile(base, defaultRel, overrideValue) {
  const override = typeof overrideValue === 'string' ? overrideValue.trim() : '';
  const target = override ? resolve(override) : join(base, defaultRel);
  if (!existsSync(target)) {
    if (override) {
      const rel = relative(base, target);
      if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
        throw Error('native_branch_mcp_override_outside_instance');
      }
    }
    return undefined;
  }
  const info = lstatSync(target);
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) {
    throw Error('native_branch_mcp_config_must_be_private');
  }
  const realTarget = realpathSync(target);
  if (override) {
    const rel = relative(base, realTarget);
    if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
      throw Error('native_branch_mcp_override_outside_instance');
    }
  }
  return realTarget;
}

function readJsonFile(filename) {
  if (!filename) return undefined;
  try {
    return JSON.parse(readFileSync(filename, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return undefined;
  }
}

/** Extract native Codex mcp_servers names from nativeIntegrationScopes keys. */
export function codexNativeMcpNames(scopes = {}) {
  const names = new Set();
  if (!isRecord(scopes)) return names;
  for (const key of Object.keys(scopes)) {
    if (!key.startsWith('mcp_servers.')) continue;
    const raw = key.slice('mcp_servers.'.length);
    try {
      const parsed = raw.startsWith('"') ? JSON.parse(raw) : raw;
      if (typeof parsed === 'string' && parsed) names.add(parsed);
    } catch {
      if (raw) names.add(raw);
    }
  }
  return names;
}

/** Extract natively configured Claude Code MCP server names so native entries win on collision. */
export function claudeNativeMcpNames(root, cwd) {
  const names = new Set();
  const base = realpathSync(resolve(root));
  const claudeHome = join(base, '.bernard', 'home', '.claude');
  const candidates = [
    join(claudeHome, '.claude.json'),
    join(claudeHome, 'settings.json'),
    ...(cwd ? [join(resolve(cwd), '.mcp.json')] : []),
  ];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    let info;
    try {
      info = lstatSync(file);
    } catch {
      continue;
    }
    if (info.isSymbolicLink() || !info.isFile()) continue;
    const parsed = readJsonFile(file);
    const map = isRecord(parsed?.mcpServers) ? parsed.mcpServers : undefined;
    if (!map) continue;
    for (const name of Object.keys(map)) {
      if (name) names.add(name);
    }
  }
  return names;
}

/**
 * Resolve instance `config/agents.json` (`branch.mcp`) + `config/mcp.json` into
 * stdio bridge server descriptors (`instance-mcp-stdio.mjs`) for native branch
 * executors (`codex-cli`, `claude-code`, `antigravity-cli`).
 *
 * Native executor-configured servers take precedence via `excludeNames`.
 */
export function resolveBranchBridgeMcpServers(root, { environment = process.env, cwd, excludeNames } = {}) {
  if (!root || !existsSync(INSTANCE_MCP_BRIDGE_SCRIPT)) return [];
  const base = realpathSync(resolve(root));
  const agentsFile = resolveInstanceFile(base, join('config', 'agents.json'), environment?.BERNARD_AGENTS_FILE);
  const mcpFile = resolveInstanceFile(base, join('config', 'mcp.json'), environment?.BERNARD_MCP_FILE);
  if (!agentsFile || !mcpFile) return [];

  const agents = readJsonFile(agentsFile);
  const mcp = readJsonFile(mcpFile);
  const refs = Array.isArray(agents?.branch?.mcp) ? agents.branch.mcp : [];
  const defs = isRecord(mcp?.mcpServers) ? mcp.mcpServers : {};
  if (!refs.length) return [];

  const excluded = new Set(['bernard_branch']);
  if (excludeNames) {
    for (const name of excludeNames) if (typeof name === 'string' && name) excluded.add(name);
  }

  const launchEnvironment = Object.fromEntries(
    LAUNCH_ENV_KEYS.filter(key => typeof environment?.[key] === 'string').map(key => [key, environment[key]]),
  );
  const sourceRoot = typeof environment?.BERNARD_SOURCE_ROOT === 'string' && environment.BERNARD_SOURCE_ROOT.trim()
    ? resolve(environment.BERNARD_SOURCE_ROOT.trim())
    : DEFAULT_SOURCE_ROOT;
  const mcpOverride = typeof environment?.BERNARD_MCP_FILE === 'string' && environment.BERNARD_MCP_FILE.trim()
    ? mcpFile
    : undefined;
  const envOverride = typeof environment?.BERNARD_ENV_FILE === 'string' && environment.BERNARD_ENV_FILE.trim()
    ? resolveInstanceFile(base, join('config', '.env'), environment.BERNARD_ENV_FILE)
    : undefined;

  const servers = [];
  for (const name of refs) {
    if (typeof name !== 'string' || !SERVER_NAME.test(name) || excluded.has(name)) continue;
    const raw = defs[name];
    if (!isRecord(raw) || raw.enabled === false || raw.disabled === true) continue;
    excluded.add(name);
    const launch = nativeLaunch(process.execPath, [INSTANCE_MCP_BRIDGE_SCRIPT, base, name], launchEnvironment);
    const env = {
      ...launch.env,
      BERNARD_SOURCE_ROOT: sourceRoot,
      ...(mcpOverride ? { BERNARD_MCP_FILE: mcpOverride } : {}),
      ...(envOverride ? { BERNARD_ENV_FILE: envOverride } : {}),
    };
    const timeoutSec = typeof raw.timeout === 'number' && Number.isFinite(raw.timeout) && raw.timeout > 0
      ? Math.ceil(raw.timeout)
      : 90;
    servers.push({
      name,
      command: launch.command,
      args: launch.args,
      cwd: cwd || base,
      env,
      timeoutSec,
    });
  }
  return servers;
}

/** Build Codex runtime config overrides and corresponding review disable scopes. */
export function codexBridgeMcpConfig(servers = []) {
  const config = Object.create(null);
  const scopes = Object.create(null);
  for (const server of servers) {
    if (!server?.name || !server?.command) continue;
    config['mcp_servers.' + server.name] = {
      command: server.command,
      args: server.args || [],
      cwd: server.cwd || process.cwd(),
      env: server.env || {},
      enabled: true,
      tool_timeout_sec: server.timeoutSec || 90,
    };
    scopes['mcp_servers.' + JSON.stringify(server.name)] = [];
  }
  return { config, scopes };
}
