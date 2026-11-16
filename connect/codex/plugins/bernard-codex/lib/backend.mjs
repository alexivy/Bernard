import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MemoryStore, API_VERSION, assemblePrompt } from '@bernard/mem';
import { ROOT, hash, AdapterError, requireAccess } from './config.mjs';

const backendContract = () => JSON.parse(readFileSync(join(ROOT, 'backend-contract.json'), 'utf8'));
export function verifyMemoryBackend() {
  const contract = backendContract();
  if (API_VERSION !== contract.memoryApiVersion)
    throw new AdapterError('MEMORY_API_VERSION_CHANGED', 'Bernard-mem公共API版本不匹配；请复核适配契约后升级插件。', { expected: contract.memoryApiVersion, actual: API_VERSION });
  return contract;
}
/** Host task hashes are independent of the reusable memory package's public API. */
export function verifyBackend(config) {
  const contract = verifyMemoryBackend();
  const pkg = JSON.parse(readFileSync(join(config.bernardRoot, 'package.json'), 'utf8'));
  if (pkg.name !== 'bernard-agent' || pkg.version !== contract.bernardVersion)
    throw new AdapterError('BACKEND_CONTRACT_CHANGED', 'Bernard版本已变化；请复核适配契约后升级插件。');
  for (const [rel, expected] of Object.entries(contract.files))
    if (hash(readFileSync(join(config.bernardRoot, rel))) !== expected)
      throw new AdapterError('BACKEND_CONTRACT_CHANGED', 'Bernard接口已变化：' + rel);
  return contract;
}
export async function openMemory(config, write = false) {
  requireAccess(config, write); verifyMemoryBackend();
  // Active AI reads record observations. Read-only mode never initializes or
  // repairs the root, database, projections, or observation tables.
  const readOnly = config.mode !== 'active';
  return MemoryStore.open(config.memoryRoot, { mode: readOnly ? 'read-only' : 'read-write', create: !readOnly });
}
export async function taskContract(config) {
  verifyBackend(config);
  return import(pathToFileURL(join(config.bernardRoot, 'runtime/task-interface.ts')).href);
}
export function loadEntry(config) {
  verifyMemoryBackend();
  const bundle = assemblePrompt({ root: config.memoryRoot });
  return { ...bundle, checked: { api_version: API_VERSION, prompt_version: bundle.version, prompt_hash: bundle.hash, files: bundle.files } };
}
