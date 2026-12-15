import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { MAX_ARTIFACT_FILE_BYTES, isWithinRoot } from './protocol.mjs';

const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const objectSchema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

export const BRANCH_STATUS_TOOL_DEF = Object.freeze({
  name: 'bernard_branch_status',
  description: '报告重要进展、向 main 提问并暂停等待回复，或实时提交候选 Markdown/HTML 产物（交由 main 审阅后公开）。普通 progress 仅记状态不唤醒 main；发现关键前提冲突、高代价歧义或需要主人确认时提交 kind="question" 并等待答复；正常完成直接最终答复。',
  inputSchema: objectSchema({
    kind: { type: 'string', enum: ['progress', 'question', 'artifact'] },
    background: { type: 'string', maxLength: 16000 },
    message: { type: 'string', maxLength: 16000 },
    phase: { type: 'string', maxLength: 120 },
    candidate: objectSchema({
      artifact_id: { type: 'string', maxLength: 128 },
      expected_revision: { type: 'integer', minimum: 0 },
      title: { type: 'string', maxLength: 160 },
      summary: { type: 'string', maxLength: 1000 },
      content: { type: 'string', maxLength: 128000 },
      source_path: { type: 'string', maxLength: 4096 },
      format: { type: 'string', enum: ['markdown', 'html'] },
    }, ['title', 'summary']),
  }, ['kind', 'background', 'message']),
});

export const REVIEW_READ_TOOL_DEF = Object.freeze({
  name: 'bernard_review_read',
  description: '读取复盘所需的本地只读原文件或业务转录（path="@transcript"）；按 offset 分页，不执行文件。',
  inputSchema: objectSchema({
    path: { type: 'string', maxLength: 4096 },
    offset: { type: 'integer', minimum: 0 },
    limit: { type: 'integer', minimum: 1, maximum: 20000 },
  }, ['path']),
});

export function validateBranchStatusArgs(raw) {
  if (!isObj(raw)) throw Error('branch_status_args_invalid');
  const cleaned = Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== null && v !== undefined));
  const allowed = new Set(['kind', 'background', 'message', 'phase', 'candidate']);
  if (Object.keys(cleaned).some(k => !allowed.has(k))) throw Error('branch_status_unknown_field');
  const kind = cleaned.kind;
  if (!['progress', 'question', 'artifact'].includes(kind)) throw Error('branch_status_kind_invalid');
  const background = typeof cleaned.background === 'string' ? cleaned.background.trim() : '';
  const message = typeof cleaned.message === 'string' ? cleaned.message.trim() : '';
  if (!background || background.length > 16000) throw Error('branch_status_background_invalid');
  if (!message || message.length > 16000) throw Error('branch_status_message_invalid');
  const phase = cleaned.phase === undefined ? '' : (typeof cleaned.phase === 'string' && cleaned.phase.length <= 120 ? cleaned.phase.trim() : null);
  if (phase === null) throw Error('branch_status_phase_invalid');

  let candidate;
  if (cleaned.candidate !== undefined) {
    if (kind !== 'artifact') throw Error('branch_status_candidate_requires_artifact');
    if (!isObj(cleaned.candidate)) throw Error('branch_status_candidate_invalid');
    const c = Object.fromEntries(Object.entries(cleaned.candidate).filter(([, v]) => v !== null && v !== undefined));
    const cAllowed = new Set(['artifact_id', 'expected_revision', 'title', 'summary', 'content', 'source_path', 'format']);
    if (Object.keys(c).some(k => !cAllowed.has(k))) throw Error('branch_status_candidate_unknown_field');
    const title = typeof c.title === 'string' ? c.title.trim() : '';
    const summary = typeof c.summary === 'string' ? c.summary.trim() : '';
    if (!title || title.length > 160) throw Error('branch_status_candidate_title_invalid');
    if (!summary || summary.length > 1000) throw Error('branch_status_candidate_summary_invalid');
    const hasContent = typeof c.content === 'string' && c.content.length > 0;
    const hasSource = typeof c.source_path === 'string' && c.source_path.trim().length > 0;
    if (!hasContent && !hasSource) throw Error('branch_status_candidate_source_required');
    if (hasContent && hasSource) throw Error('branch_status_candidate_source_ambiguous');
    if (hasContent && c.content.length > 128000) throw Error('branch_status_candidate_content_too_large');
    if (c.format !== undefined && !['markdown', 'html'].includes(c.format)) throw Error('branch_status_candidate_format_invalid');
    if (c.artifact_id !== undefined && (typeof c.artifact_id !== 'string' || !c.artifact_id.trim() || c.artifact_id.length > 128)) {
      throw Error('branch_status_candidate_artifact_id_invalid');
    }
    if (c.expected_revision !== undefined && (!Number.isSafeInteger(c.expected_revision) || c.expected_revision < 0)) {
      throw Error('branch_status_candidate_revision_invalid');
    }
    candidate = {
      title,
      summary,
      ...(c.artifact_id ? { artifact_id: c.artifact_id.trim() } : {}),
      ...(c.expected_revision !== undefined ? { expected_revision: c.expected_revision } : {}),
      ...(c.format ? { format: c.format } : {}),
      ...(hasContent ? { content: c.content } : {}),
      ...(hasSource ? { source_path: c.source_path.trim() } : {}),
    };
  } else if (kind === 'artifact') {
    throw Error('branch_status_artifact_candidate_required');
  }
  return { kind, background, message, phase, ...(candidate ? { candidate } : {}) };
}

function safeArtifactBase(name, ext) {
  const clean = basename(String(name || '')).replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
  const base = clean ? clean.replace(/\.(md|markdown|html|htm)$/i, '') : `artifact-${randomUUID().slice(0, 8)}`;
  return `${base.slice(0, 80) || 'artifact'}-${randomUUID().slice(0, 6)}.${ext}`;
}

export function materializeBranchArtifactCandidate(candidate, { workspaceDir, artifactsDir, extraSourceRoots = [] }) {
  mkdirSync(artifactsDir, { recursive: true, mode: 0o700 });
  const allowedRoots = [realpathSync(workspaceDir), realpathSync(artifactsDir), ...extraSourceRoots.map(r => realpathSync(r))];
  let bytes;
  let format = candidate.format;
  let preferredName = candidate.title;

  if (candidate.source_path) {
    if (candidate.source_path.includes('\0')) throw Error('branch_status_candidate_path_invalid');
    const resolved = resolve(workspaceDir, candidate.source_path);
    const st = lstatSync(resolved);
    if (st.isSymbolicLink() || !st.isFile()) throw Error('branch_status_candidate_path_invalid');
    const real = realpathSync(resolved);
    if (!allowedRoots.some(root => isWithinRoot(root, real))) {
      throw Error('branch_status_candidate_path_outside_workspace');
    }
    if (st.size === 0 || st.size > MAX_ARTIFACT_FILE_BYTES) {
      throw Error('branch_status_candidate_size_invalid');
    }
    bytes = readFileSync(real);
    preferredName = basename(real);
    if (!format) {
      const ext = extname(real).toLowerCase();
      format = ext === '.html' || ext === '.htm' ? 'html' : 'markdown';
    }
  } else {
    bytes = Buffer.from(String(candidate.content), 'utf8');
    if (bytes.length === 0 || bytes.length > MAX_ARTIFACT_FILE_BYTES) {
      throw Error('branch_status_candidate_size_invalid');
    }
    format = format || 'markdown';
  }

  const ext = format === 'html' ? 'html' : 'md';
  const name = safeArtifactBase(preferredName, ext);
  const targetPath = join(artifactsDir, name);
  writeFileSync(targetPath, bytes, { mode: 0o600 });
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return {
    name,
    format,
    path: targetPath,
    size: bytes.length,
    sha256,
  };
}

export function executeReviewRead(rawArgs, { workspaceDir, transcriptReader } = {}) {
  if (!isObj(rawArgs)) throw Error('review_read_args_invalid');
  const rawPath = typeof rawArgs.path === 'string' ? rawArgs.path.trim() : '';
  if (!rawPath || rawPath.includes('\0')) throw Error('review_read_path_invalid');
  const offset = rawArgs.offset === undefined || rawArgs.offset === null ? 0 : Number(rawArgs.offset);
  const limit = rawArgs.limit === undefined || rawArgs.limit === null ? 12000 : Number(rawArgs.limit);
  if (!Number.isSafeInteger(offset) || offset < 0) throw Error('review_read_offset_invalid');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20000) throw Error('review_read_limit_invalid');

  if (rawPath === '@transcript') {
    if (typeof transcriptReader !== 'function') throw Error('review_transcript_unavailable');
    return transcriptReader({ offset, limit: Math.min(100, limit) });
  }

  const resolved = resolve(workspaceDir, rawPath);
  const st = lstatSync(resolved);
  if (st.isSymbolicLink() || !st.isFile()) throw Error('review_read_file_invalid');
  const canonical = realpathSync(resolved);
  if (!isWithinRoot(realpathSync(workspaceDir), canonical)) {
    throw Error('review_read_path_outside_workspace');
  }
  const bytes = readFileSync(canonical);
  if (bytes.includes(0) || bytes.length > 2 * 1024 * 1024) throw Error('review_read_file_too_large');
  const text = bytes.toString('utf8');
  return {
    path: canonical,
    text: text.slice(offset, offset + limit),
    next_offset: offset + limit < text.length ? offset + limit : null,
  };
}
