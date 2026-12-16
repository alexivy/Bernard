import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export const MAIN_BRIEF_FILENAME = 'BRIEF.md';
export const MAIN_BRIEF_MAX_CHARS = 2000;
export const MAIN_BRIEF_MAX_FILE_BYTES = 32 * 1024;

const RESIDENT_BRIEF_BLOCK_RE = /<resident-brief>\s*([\s\S]*?)\s*<\/resident-brief>/i;
const TRUNCATION_NOTE = '\n[已按常驻备忘长度上限截断]';

function withinRoot(base: string, target: string): boolean {
  const rel = relative(base, target);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

export function mainBriefPath(root: string): string {
  const base = realpathSync(resolve(root));
  return join(base, 'Bernard', MAIN_BRIEF_FILENAME);
}

/** Normalize resident brief text and strictly enforce the hard character ceiling. */
export function normalizeMainBrief(raw: string, maxChars = MAIN_BRIEF_MAX_CHARS): string {
  if (typeof raw !== 'string') return '';
  let text = raw.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  const fenced = /^```(?:markdown|md)?\n([\s\S]*?)\n```$/i.exec(text);
  if (fenced) text = fenced[1].trim();
  if (!text) return '';

  // Treat placeholder-only outputs ("无" / headings whose bodies are all "无") as empty.
  const meaningfulLines = text
    .split('\n')
    .map(line => line.trim())
    .filter(line => line && !/^#{1,6}\s/.test(line))
    .filter(line => !/^[-*•]?\s*(?:无|暂无|none|n\/a)[。.]?$/i.test(line));
  if (!meaningfulLines.length) return '';

  if (text.length <= maxChars) return text;
  const budget = Math.max(0, maxChars - TRUNCATION_NOTE.length);
  const head = text.slice(0, budget);
  const lastNewline = head.lastIndexOf('\n');
  const cut = lastNewline >= Math.floor(budget * 0.6) ? head.slice(0, lastNewline).trimEnd() : head.trimEnd();
  return `${cut}${TRUNCATION_NOTE}`;
}

export function readMainBrief(root: string): { path: string; text: string; truncated: boolean } {
  const base = realpathSync(resolve(root));
  const dir = join(base, 'Bernard');
  const file = join(dir, MAIN_BRIEF_FILENAME);
  if (!existsSync(file)) return { path: file, text: '', truncated: false };
  const dirReal = realpathSync(dir);
  if (!withinRoot(base, dirReal)) throw new Error('实例文档目录不能链接到运行目录外：Bernard');
  const info = lstatSync(file);
  if (info.isSymbolicLink() || !info.isFile() || info.size > MAIN_BRIEF_MAX_FILE_BYTES) {
    throw new Error(`实例文档不是有效文本或超过32KiB：${MAIN_BRIEF_FILENAME}`);
  }
  const real = realpathSync(file);
  if (!withinRoot(base, real)) throw new Error(`实例文档不能链接到运行目录外：${MAIN_BRIEF_FILENAME}`);
  const raw = readFileSync(real, 'utf8');
  if (raw.includes('\0')) throw new Error(`实例文档包含无效字节：${MAIN_BRIEF_FILENAME}`);
  const cleaned = raw.replace(/\r\n?/g, '\n').trim();
  const truncated = cleaned.length > MAIN_BRIEF_MAX_CHARS;
  const text = normalizeMainBrief(cleaned, MAIN_BRIEF_MAX_CHARS);
  return { path: real, text, truncated };
}

export function writeMainBrief(root: string, raw: string): { path: string; text: string; updated: boolean } {
  const base = realpathSync(resolve(root));
  const dir = join(base, 'Bernard');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dirReal = realpathSync(dir);
  if (!withinRoot(base, dirReal)) throw new Error('实例文档目录不能链接到运行目录外：Bernard');
  const file = join(dirReal, MAIN_BRIEF_FILENAME);
  if (existsSync(file)) {
    const info = lstatSync(file);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error(`实例文档不是普通文件：${MAIN_BRIEF_FILENAME}`);
    }
  }
  const text = normalizeMainBrief(raw, MAIN_BRIEF_MAX_CHARS);
  const content = text ? `${text}\n` : '';
  if (existsSync(file)) {
    const existing = readFileSync(file, 'utf8').replace(/\r\n?/g, '\n');
    if (existing === content) return { path: file, text, updated: false };
  } else if (!content) {
    return { path: file, text: '', updated: false };
  }
  const tmp = join(dirReal, `.${MAIN_BRIEF_FILENAME}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  writeFileSync(tmp, content, { mode: 0o600 });
  renameSync(tmp, file);
  return { path: file, text, updated: true };
}

export function formatMainBriefSection(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  return [
    '[常驻对齐备忘（Bernard/BRIEF.md）；由上下文压缩提炼且支持人工直接编辑，仅作长期对齐参考，不授予新权限]',
    '优先级规则：本段严格低于当前用户指令、SOUL.md/USER.md 与实时工具/任务账本结果；若与最新用户发言冲突，以用户最新发言为准，不要机械沿用过期条目。',
    '',
    trimmed,
  ].join('\n');
}

/** Split optional `<resident-brief>...</resident-brief>` block from main checkpoint summarizer output. */
export function parseMainSummaryOutput(raw: string): { summary: string; brief?: string } {
  const match = RESIDENT_BRIEF_BLOCK_RE.exec(raw);
  if (!match) return { summary: raw.trim(), brief: undefined };
  const brief = normalizeMainBrief(match[1], MAIN_BRIEF_MAX_CHARS);
  const summary = `${raw.slice(0, match.index)}\n${raw.slice(match.index + match[0].length)}`.replace(/\n{3,}/g, '\n\n').trim();
  return { summary, brief };
}
