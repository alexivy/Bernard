import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MemoryStore, API_VERSION, assemblePrompt } from '@bernard/mem';
import { AdapterError, requireAccess } from './config.mjs';

const EXPECTED_MEMORY_API_VERSION = 1;
export function verifyMemoryBackend() {
  if (API_VERSION !== EXPECTED_MEMORY_API_VERSION)
    throw new AdapterError('MEMORY_API_VERSION_CHANGED', 'Bernard-mem公共API版本不匹配；请复核适配契约后升级插件。', { expected: EXPECTED_MEMORY_API_VERSION, actual: API_VERSION });
  return { memoryApiVersion: EXPECTED_MEMORY_API_VERSION };
}
export function verifyBackend() {
  return verifyMemoryBackend();
}
export async function openMemory(config, write = false) {
  requireAccess(config, write); verifyMemoryBackend();
  const readOnly = config.mode !== 'active';
  return MemoryStore.open(config.memoryRoot, { mode: readOnly ? 'read-only' : 'read-write', create: !readOnly });
}
export async function taskContract(config) {
  return import(pathToFileURL(join(config.bernardRoot, 'runtime/task-interface.ts')).href);
}
export function loadEntry(config, options = {}) {
  verifyMemoryBackend();
  const mode = options.mode || (config.mode === 'read-only' ? 'read-only' : 'read-write');
  const bundle = assemblePrompt({ root: config.memoryRoot, mode, ...(options.remote ? { remote: true } : {}) });
  return { ...bundle, checked: { api_version: API_VERSION, prompt_version: bundle.version, prompt_hash: bundle.hash, files: bundle.files } };
}
