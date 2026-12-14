import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const DEFAULT_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const sha256 = value => createHash('sha256').update(String(value)).digest('hex');

function safeToolDirName(id) {
  if (typeof id === 'string' && SAFE_ID_RE.test(id) && !id.includes('..')) return id;
  return 'tool-' + sha256(String(id || '')).slice(0, 32);
}

function entryFilename(file, offset = 0) {
  const safeOffset = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
  if (!file) return `meta.o${safeOffset}.json`;
  return `file.${sha256(file).slice(0, 32)}.o${safeOffset}.json`;
}

function atomicWriteJson(filename, value) {
  const tmp = `${filename}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  renameSync(tmp, filename);
}

function dirSizeBytes(dir) {
  let total = 0;
  try {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) total += dirSizeBytes(full);
      else if (ent.isFile()) {
        try { total += statSync(full).size; } catch {}
      }
    }
  } catch {}
  return total;
}

/** Versioned local cache for read-only remote Bernard-mem tool assets.
 * Scoped by parentInstanceId hash + tool id + immutable revision. */
export class MemToolCache {
  constructor(stateDir, { maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES } = {}) {
    this.root = join(stateDir, 'mem-tool-cache');
    this.maxTotalBytes = maxTotalBytes;
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
  }

  privateInstanceDir(parentInstanceId) {
    return join(this.root, sha256(String(parentInstanceId || 'default')).slice(0, 24));
  }

  toolDir(parentInstanceId, toolId) {
    return join(this.privateInstanceDir(parentInstanceId), safeToolDirName(toolId));
  }

  revisionDir(parentInstanceId, toolId, revision) {
    return join(this.toolDir(parentInstanceId, toolId), `r${Number(revision)}`);
  }

  latestRevision(parentInstanceId, toolId) {
    try {
      const latestFile = join(this.toolDir(parentInstanceId, toolId), 'latest.json');
      if (!existsSync(latestFile)) return null;
      const parsed = JSON.parse(readFileSync(latestFile, 'utf8'));
      return Number.isSafeInteger(parsed?.revision) && parsed.revision >= 1 ? parsed.revision : null;
    } catch {
      return null;
    }
  }

  get(parentInstanceId, toolId, revision, file = '', offset = 0) {
    if (!Number.isSafeInteger(revision) || revision < 1) return null;
    try {
      const target = join(this.revisionDir(parentInstanceId, toolId, revision), entryFilename(file, offset));
      if (!existsSync(target)) return null;
      const parsed = JSON.parse(readFileSync(target, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Number(parsed.revision) !== revision) return null;
      return parsed.value ?? null;
    } catch {
      return null;
    }
  }

  put(parentInstanceId, toolId, revision, file = '', offset = 0, value) {
    if (!Number.isSafeInteger(revision) || revision < 1 || !value || typeof value !== 'object') return;
    const tDir = this.toolDir(parentInstanceId, toolId);
    const rDir = this.revisionDir(parentInstanceId, toolId, revision);
    mkdirSync(rDir, { recursive: true, mode: 0o700 });
    const target = join(rDir, entryFilename(file, offset));
    const now = Date.now();
    atomicWriteJson(target, { id: toolId, revision, file: file || null, offset: Number(offset) || 0, cached_at: now, value });
    atomicWriteJson(join(tDir, 'latest.json'), { id: toolId, revision, updated_at: now });
    // Prune older revisions of the same tool id immediately.
    try {
      for (const ent of readdirSync(tDir, { withFileTypes: true })) {
        if (ent.isDirectory() && ent.name.startsWith('r') && ent.name !== `r${revision}`) {
          rmSync(join(tDir, ent.name), { recursive: true, force: true });
        }
      }
    } catch {}
    this.enforceQuota(tDir);
  }

  enforceQuota(keepToolDir) {
    try {
      let total = dirSizeBytes(this.root);
      if (total <= this.maxTotalBytes) return;
      const candidates = [];
      for (const inst of readdirSync(this.root, { withFileTypes: true })) {
        if (!inst.isDirectory()) continue;
        const instDir = join(this.root, inst.name);
        for (const tool of readdirSync(instDir, { withFileTypes: true })) {
          if (!tool.isDirectory()) continue;
          const tDir = join(instDir, tool.name);
          if (tDir === keepToolDir) continue;
          let updatedAt = 0;
          try {
            const latest = JSON.parse(readFileSync(join(tDir, 'latest.json'), 'utf8'));
            updatedAt = Number(latest?.updated_at || 0);
          } catch {}
          candidates.push({ dir: tDir, updatedAt, size: dirSizeBytes(tDir) });
        }
      }
      candidates.sort((a, b) => a.updatedAt - b.updatedAt);
      for (const item of candidates) {
        if (total <= this.maxTotalBytes) break;
        rmSync(item.dir, { recursive: true, force: true });
        total -= item.size;
      }
    } catch {}
  }

  /** Wrap a remote queryMemory function with per-run revision tracking and versioned disk caching for entity="tool". */
  createSessionProxy(parentInstanceId, rawQueryMemory) {
    const verifiedRevisions = new Map(); // toolId -> verified revision in this run
    return async ({ tool, arguments: args = {}, signal } = {}) => {
      const entity = args?.entity || 'knowledge';
      const op = args?.op;

      if (tool === 'bernard_mem_memory' && entity === 'tool' && op === 'read' && typeof args.id === 'string' && args.id) {
        const toolId = args.id;
        const file = typeof args.file === 'string' ? args.file : '';
        const offset = Number.isSafeInteger(args.offset) && args.offset >= 0 ? args.offset : 0;

        // 1. Fast path: revision already verified with A in this work run -> zero network round-trips.
        const verifiedRev = verifiedRevisions.get(toolId);
        if (verifiedRev !== undefined) {
          const hit = this.get(parentInstanceId, toolId, verifiedRev, file, offset);
          if (hit) return { ...hit, _cache: { status: 'hit', revision: verifiedRev } };
        }

        // 2. Revalidate path: send cached_revision to A so A can return lightweight not_modified.
        const cachedRev = verifiedRev ?? this.latestRevision(parentInstanceId, toolId);
        const cachedEntry = cachedRev ? this.get(parentInstanceId, toolId, cachedRev, file, offset) : null;
        const res = await rawQueryMemory({
          tool,
          arguments: args,
          ...(cachedEntry ? { cachedRevision: cachedRev } : {}),
          signal,
        });
        if (res?.not_modified && cachedEntry && Number(res.revision) === cachedRev) {
          verifiedRevisions.set(toolId, cachedRev);
          return { ...cachedEntry, _cache: { status: 'revalidated', revision: cachedRev } };
        }
        const value = res?.value;
        if (value && typeof value === 'object' && Number.isSafeInteger(value.revision) && value.revision >= 1) {
          verifiedRevisions.set(toolId, value.revision);
          this.put(parentInstanceId, toolId, value.revision, file, offset, value);
        }
        return value;
      }

      const res = await rawQueryMemory({ tool, arguments: args, signal });
      const value = res?.value;
      // Learn latest tool revisions from search(entity="tool") metadata for zero-RTT reads later in this run.
      if (tool === 'bernard_mem_memory' && entity === 'tool' && op === 'search' && Array.isArray(value?.documents)) {
        for (const doc of value.documents) {
          if (typeof doc?.id === 'string' && Number.isSafeInteger(doc?.revision) && doc.revision >= 1) {
            verifiedRevisions.set(doc.id, doc.revision);
          }
        }
      }
      return value;
    };
  }
}
