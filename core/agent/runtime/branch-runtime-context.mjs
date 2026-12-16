import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { release as osRelease } from 'node:os';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { readNativeExecutorContextFile } from './native-execution-options.mjs';

export const MAX_EXECUTOR_CONTEXT_FILE_BYTES = 16 * 1024;

const PREAPPROVAL_KEYS = new Set([
  'allowDangerouslySkipPermissions',
  'allowTaskPermissionOverrides',
  'allowSharedOsKeyring',
]);

function withinRoot(base, target) {
  const rel = relative(base, target);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

/** Read optional executor-level static context_file configured in config/native-executors.json. */
export function readNativeExecutorContext(root, executor) {
  if (!root || !executor) return '';
  const configured = readNativeExecutorContextFile(root, executor);
  if (!configured) return '';
  const base = realpathSync(resolve(root));
  const candidate = isAbsolute(configured) ? resolve(configured) : resolve(base, configured);
  if (!existsSync(candidate)) {
    throw Error(`native_executor_context_file_missing: ${executor} (${configured})`);
  }
  const info = lstatSync(candidate);
  if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_EXECUTOR_CONTEXT_FILE_BYTES) {
    throw Error(`native_executor_context_file_unsafe: ${executor}`);
  }
  const real = realpathSync(candidate);
  if (!withinRoot(base, real)) {
    throw Error(`native_executor_context_file_outside_root: ${executor}`);
  }
  const text = readFileSync(real, 'utf8');
  if (text.includes('\0')) throw Error(`native_executor_context_file_unsafe: ${executor}`);
  return text.trim();
}

function summarizeRuntimeSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return '默认';
  const parts = [];
  if (typeof snapshot.resolved_model === 'string' && snapshot.resolved_model) {
    parts.push(`model=${snapshot.resolved_model}`);
  }
  const reasoning = snapshot.resolved_native_reasoning;
  if (reasoning && typeof reasoning === 'object') {
    for (const [k, v] of Object.entries(reasoning)) {
      if (v !== undefined && v !== null && v !== '') parts.push(`${k}=${String(v)}`);
    }
  }
  return parts.length ? parts.join(', ') : '默认';
}

function summarizeNativeOptions(options) {
  if (!options || typeof options !== 'object') return '默认';
  const entries = Object.entries(options)
    .filter(([k, v]) => !PREAPPROVAL_KEYS.has(k) && v !== undefined && v !== null)
    .map(([k, v]) => `${k}=${JSON.stringify(v)}`);
  return entries.length ? entries.join(', ') : '默认';
}

/** Build fixed runtime facts + optional executor context file for a local Bernard branch. */
export function buildLocalBranchContext({
  root,
  executor,
  taskId,
  revision,
  cwd,
  nativeOptions,
  runtimeSnapshot,
  isolatedHome,
  env = process.env,
}) {
  const shell = process.platform === 'win32'
    ? (env.ComSpec || 'powershell.exe')
    : (env.SHELL || '/bin/sh');
  const lines = [
    '[当前分支运行事实；由宿主实时生成，不授予额外权限]',
    `执行器：${executor}`,
    ...(taskId ? [`任务 ID：${taskId}${revision ? `（版本 v${revision}）` : ''}`] : []),
    `运行平台：${process.platform}/${process.arch}（OS ${osRelease()}，shell=${shell}，Node ${process.version}）`,
    ...(cwd ? [`任务工作目录：${cwd}`] : []),
    `已冻结模型/推理：${summarizeRuntimeSnapshot(runtimeSnapshot)}`,
    ...(nativeOptions !== undefined ? [`已冻结权限/模式：${summarizeNativeOptions(nativeOptions)}`] : []),
    ...(isolatedHome ? [`私有配置根：${isolatedHome}（实例隔离，不共享宿主全局配置）`] : []),
  ];
  const sections = [lines.join('\n')];
  if (root) {
    const extra = readNativeExecutorContext(root, executor);
    if (extra) {
      sections.push(`[执行器补充上下文（${executor}）；静态描述，不改变权限和程序路径]\n${extra}`);
    }
  }
  return sections.join('\n\n');
}
