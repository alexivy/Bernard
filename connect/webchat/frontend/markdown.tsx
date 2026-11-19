import { memo, useMemo } from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

/** Keep links inert unless they are ordinary web/email URLs or relative references. */
function safeUrl(url: string) {
  if (/[\u0000-\u001f\u007f]/.test(url)) return undefined;
  const safe = defaultUrlTransform(url);
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(safe)?.[1]?.toLowerCase();
  return safe && (!scheme || ['http', 'https', 'mailto'].includes(scheme)) ? safe : undefined;
}

export function artifactReference(href: string) {
  const match = /^\/artifacts\/([A-Za-z0-9_-]{1,160})\?revision=([1-9][0-9]*)$/.exec(href);
  if (!match || !Number.isSafeInteger(Number(match[2]))) return null;
  return { id: match[1], revision: Number(match[2]) };
}

type OpenArtifact = (id: string, revision: number) => void;

const components: Components = {
  a: ({ href, title, children }) => href
    ? <a href={href} title={title} target="_blank" rel="noreferrer noopener">{children}</a>
    : <span>{children}</span>,
  // Remote images are explicit links, so rendering a reply never fetches them.
  img: ({ src, alt, title }) => {
    const href = typeof src === 'string' ? safeUrl(src) : undefined;
    const label = alt ? `图片：${alt}` : '查看图片';
    return href ? <a className="markdown-image-link" href={href} title={title}
      target="_blank" rel="noreferrer noopener">{label}</a> : <span>{label}</span>;
  },
  table: ({ children }) => <div className="markdown-table-scroll" role="region" aria-label="表格" tabIndex={0}>
    <table>{children}</table>
  </div>,
};
const plugins = [remarkGfm];

/** 不解析原始 HTML，外部图片也不在阅读时自动加载。 */
export const MarkdownMessage = memo(function MarkdownMessage({ text, onOpenArtifact }: { text: string; onOpenArtifact?: OpenArtifact }) {
  const renderers = useMemo<Components>(() => onOpenArtifact ? { ...components, a: ({ href, title, children }: React.ComponentPropsWithoutRef<'a'>) => {
    const artifact = href && artifactReference(href);
    return artifact ? <button className="artifact-link" onClick={() => onOpenArtifact(artifact.id, artifact.revision)}>
      <span className="artifact-link-mark" aria-hidden="true">▤</span><span><strong>{children}</strong><small>产物 · v{artifact.revision}</small></span><span className="artifact-link-open">打开产物 ↗</span>
    </button> : href ? <a href={href} title={title} target="_blank" rel="noreferrer noopener">{children}</a> : <span>{children}</span>;
  } } : components, [onOpenArtifact]);
  return <div className="markdown-content">
    <ReactMarkdown remarkPlugins={plugins} components={renderers} urlTransform={safeUrl}>{text}</ReactMarkdown>
  </div>;
});
