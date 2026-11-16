import { readFileSync, mkdirSync, writeFileSync, renameSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, join, dirname, isAbsolute } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export const ROOT = resolve(import.meta.dirname, '..');
export const hash = value => createHash('sha256').update(value).digest('hex');
export class AdapterError extends Error {
  constructor(code, message, context = {}) { super(message); this.code = code; this.context = context; }
}
export function loadConfig(filename = process.env.BERNARD_CODEX_CONFIG || join(homedir(), '.config/bernard-codex/config.json')) {
  const raw = JSON.parse(readFileSync(filename, 'utf8'));
  // bernardMemRoot names only the current rules directory; memoryRoot owns the database.
  const keys = ['schema', 'mode', 'executor', 'bernardRoot', 'bernardState', 'bernardMemRoot', 'pluginState', 'memoryRoot'];
  if (Object.keys(raw).some(k => !keys.includes(k)) || raw.schema !== 1 ||
      !['staged', 'read-only', 'active'].includes(raw.mode) || !['pi-subagents-sdk', 'codex-cli'].includes(raw.executor))
    throw new AdapterError('INVALID_CONFIG', '配置无效；执行端必须是受支持的Bernard分支执行端。');
  for (const key of ['bernardRoot','bernardState','bernardMemRoot','pluginState']) if (typeof raw[key] !== 'string' || !isAbsolute(raw[key]))
    throw new AdapterError('INVALID_CONFIG', key + '必须是绝对路径。');
  if(raw.memoryRoot!==undefined&&(typeof raw.memoryRoot!=='string'||!isAbsolute(raw.memoryRoot)))
    throw new AdapterError('INVALID_CONFIG','memoryRoot必须是绝对路径。');
  const memoryRoot=process.env.BERNARD_MEM_MEMORY_ROOT||raw.memoryRoot||
    (process.env.BERNARD_RUN_ROOT?join(process.env.BERNARD_RUN_ROOT,'Bernard'):undefined);
  if(typeof memoryRoot!=='string'||!isAbsolute(memoryRoot))throw new AdapterError('INVALID_CONFIG','请显式指定同一绝对memoryRoot，不能按客户端猜测记忆目录。');
  // Read-only diagnostics can reduce access; environment variables cannot activate staged writes.
  if (process.env.BERNARD_CODEX_ACCESS === 'read-only') raw.mode = 'read-only';
  return { ...raw, filename: resolve(filename), memoryRoot,
    brokerSocket: join(raw.bernardState, 'broker.sock') };
}
export function requireAccess(config, write = false) {
  if (config.mode === 'staged') throw new AdapterError('INTEGRATION_STAGED', '接入已准备但尚未启用。');
  if (write && config.mode !== 'active') throw new AdapterError('READ_ONLY', '只读验收不允许派单或写入记忆。');
}
export function atomicJson(path, data) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = path + '.' + randomUUID() + '.tmp';
  writeFileSync(tmp, JSON.stringify(data) + '\n', { mode: 0o600 });
  renameSync(tmp, path); chmodSync(path, 0o600);
}
export function checkFields(value, allowed, required = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(k => !allowed.includes(k)) || required.some(k => value[k] === undefined))
    throw new AdapterError('INVALID_ARGUMENTS', '参数不符合工具契约。');
}
export function nonnegative(n = 0) {
  if (!Number.isSafeInteger(n) || n < 0) throw new AdapterError('INVALID_ARGUMENTS', 'offset必须为非负整数。');
  return n;
}
