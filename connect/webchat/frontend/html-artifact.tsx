import type { HtmlArtifact } from './client.mjs';

export function LocalHtmlPreview({ artifact: { id, revision, title } }: { artifact: HtmlArtifact }) {
  return <iframe className="html-preview-frame" title={`${title} v${revision} 的本机预览`} sandbox="allow-scripts"
    src={`/api/artifact-preview?${new URLSearchParams({ id, revision: String(revision) })}`} />;
}
