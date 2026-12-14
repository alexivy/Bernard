import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { extname, isAbsolute, join, relative, sep } from 'node:path';
import { MAX_ARTIFACTS_PER_WORK, MAX_ARTIFACT_FILE_BYTES, isWithinRoot } from './protocol.mjs';

/** Collect verified Markdown/HTML artifact files from a work's dedicated artifacts directory.
 * Rejects symlinks, hardlinks, empty/oversized files, and any path escaping the directory. */
export function collectMarkdownHtmlArtifacts(artifactsDir, { platform = process.platform } = {}) {
  if (!existsSync(artifactsDir)) return [];
  const realBase = realpathSync(artifactsDir);
  const entries = readdirSync(realBase).sort();
  const collected = [];
  for (const name of entries) {
    if (collected.length >= MAX_ARTIFACTS_PER_WORK) break;
    const ext = extname(name).toLowerCase();
    if (ext !== '.md' && ext !== '.html') continue;
    const full = join(realBase, name);
    let info;
    try { info = lstatSync(full); } catch { continue; }
    if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) continue;
    if (info.size === 0 || info.size > MAX_ARTIFACT_FILE_BYTES) continue;
    const real = realpathSync(full);
    const rel = relative(realBase, real);
    if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel) || !isWithinRoot(realBase, real, platform)) {
      continue;
    }
    const bytes = readFileSync(real);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    collected.push({
      name,
      format: ext === '.html' ? 'html' : 'markdown',
      path: real,
      size: bytes.length,
      sha256,
    });
  }
  return collected;
}
