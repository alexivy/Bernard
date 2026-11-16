import { memo } from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

/** Keep links inert unless they are ordinary web/email URLs or relative references. */
function safeUrl(url: string) {
  if (/[\u0000-\u001f\u007f]/.test(url)) return undefined;
  const safe = defaultUrlTransform(url);
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(safe)?.[1]?.toLowerCase();
  return safe && (!scheme || ['http', 'https', 'mailto'].includes(scheme)) ? safe : undefined;
}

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

/** No raw-HTML parser or executable Markdown plugins; React escapes HTML as text. */
export const MarkdownMessage = memo(function MarkdownMessage({ text }: { text: string }) {
  return <div className="markdown-content">
    <ReactMarkdown remarkPlugins={plugins} components={components} urlTransform={safeUrl}>{text}</ReactMarkdown>
  </div>;
});
