import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ArtifactSummary, ChatClient, ChatState } from './client.mjs';
import { MarkdownMessage } from './markdown';
import { HtmlArtifactPreview } from './html-artifact';

const paths: Record<string, string> = {
  doc: 'M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8ZM14 3v5h5M8 12h8M8 16h6',
  books: 'M4 4h4v16H4zM11 4h4v16h-4zM18 5l3 14M2 21h20',
  close: 'm6 6 12 12M6 18 18 6',
  copy: 'M8 8h12v13H8zM16 8V3H3v13h5',
  download: 'M12 3v12m-4-4 4 4 4-4M4 16v4h16v-4',
  search: 'M16 10a6 6 0 1 1-12 0 6 6 0 0 1 12 0m-1 5 5 5',
  down: 'm7 10 5 5 5-5',
  refresh: 'M20 7v5h-5M4 17v-5h5M19 10a7 7 0 0 0-12-5L4 8m16 8-3 3A7 7 0 0 1 5 14',
};
export function Icon({ name }: { name: string }) {
  return <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d={paths[name] ?? paths.doc} /></svg>;
}

export function ArtifactReader({ state, client, libraryOpen, setLibraryOpen }: {
  state: ChatState; client: ChatClient; libraryOpen: boolean; setLibraryOpen: (open: boolean) => void;
}) {
  const [query, setQuery] = useState('');
  const [notice, setNotice] = useState('');
  const scroll = useRef<HTMLDivElement>(null);
  const library = useRef<HTMLElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const positions = useRef(new Map<string, number>());
  const artifact = state.artifact;
  const openReference = useCallback((id: string, revision: number) => { void client.openArtifact(id, revision); }, [client]);
  const latest = state.latestArtifact;
  const hasUpdate = Boolean(artifact && latest?.id === artifact.id && latest.revision > artifact.revision);
  const groups = useMemo(() => {
    const result = new Map<string, { title: string; items: ArtifactSummary[] }>();
    for (const item of state.artifacts) {
      if (!result.has(item.workId)) result.set(item.workId, { title: item.workTitle, items: [] });
      result.get(item.workId)!.items.push(item);
    }
    return [...result.entries()];
  }, [state.artifacts]);

  useEffect(() => {
    if (query === state.artifactQuery) return;
    const timer = setTimeout(() => { void client.loadArtifacts({ query }); }, 250);
    return () => clearTimeout(timer);
  }, [query, state.artifactQuery, client]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 3500);
    return () => clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    if (!libraryOpen) return;
    search.current?.focus();
    void client.loadArtifacts({ query });
    const dismiss = (event: PointerEvent) => {
      if (!(event.target instanceof Element) || event.target.closest('[data-library-toggle]')) return;
      if (!library.current?.contains(event.target)) setLibraryOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setLibraryOpen(false);
        document.querySelector<HTMLButtonElement>('#library-toggle')?.focus();
      }
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', dismiss); document.removeEventListener('keydown', escape); };
  }, [libraryOpen, setLibraryOpen]);
  useLayoutEffect(() => {
    if (scroll.current && artifact) scroll.current.scrollTop = positions.current.get(artifact.id) ?? 0;
  }, [artifact?.id, artifact?.revision, state.readerOpen]);

  async function copy() {
    if (!artifact || artifact.format === 'html') return;
    try { await navigator.clipboard.writeText(artifact.content); setNotice('已复制 Markdown'); }
    catch { setNotice('无法访问剪贴板，请手动复制或下载文档。'); }
  }
  function open(id: string) { setLibraryOpen(false); void client.openArtifact(id); }
  return <section className="artifact-reader" aria-label="产物阅读区" hidden={!state.readerOpen}>
    <header className="reader-header">
      <div className="breadcrumb"><Icon name="doc" /><span title={artifact?.workTitle}>{artifact?.workTitle || '产物'}</span></div>
      <div className="reader-tools">
        <button className="reader-button" id="library-toggle" data-library-toggle aria-expanded={libraryOpen}
          aria-controls="artifact-library" onClick={() => setLibraryOpen(!libraryOpen)}><Icon name="books" />全部产物<Icon name="down" /></button>
        {artifact?.format !== 'html' && <button className="icon-button" onClick={() => { void copy(); }} disabled={!artifact || state.artifactLoading}
          title="复制 Markdown" aria-label="复制 Markdown"><Icon name="copy" /></button>}
        {artifact && !state.artifactLoading
          ? <a className="icon-button" href={`/api/artifacts/${encodeURIComponent(artifact.id)}/download?revision=${artifact.revision}`}
              download title={artifact.format === 'html' ? '下载此版本（含脚本）' : '下载 Markdown'}
              aria-label={artifact.format === 'html' ? '下载此版本（含脚本）' : '下载 Markdown'}><Icon name="download" /></a>
          : <button className="icon-button" disabled aria-label="下载产物"><Icon name="download" /></button>}
        <button className="icon-button" onClick={() => { client.closeArtifact(); setLibraryOpen(false); }}
          title="收起阅读区" aria-label="收起阅读区"><Icon name="close" /></button>
      </div>
    </header>
    {hasUpdate && <div className="artifact-update" role="status"><Icon name="refresh" />
      <span>有新版本 v{latest!.revision}</span><button className="reader-button" disabled={state.artifactLoading}
        onClick={() => { void client.refreshArtifact(); }}>{state.artifactLoading ? '加载中…' : `刷新到 v${latest!.revision}`}</button>
    </div>}
    {state.artifactError && <div className="artifact-error" role="alert">{state.artifactError}
      <button className="text-button" onClick={() => { void client.retryArtifact(); }}>重试</button></div>}
    {notice && <div className="reader-notice" role="status">{notice}</div>}
    <div className="artifact-scroll" ref={scroll} aria-busy={state.artifactLoading}
      onScroll={() => { if (artifact && scroll.current) positions.current.set(artifact.id, scroll.current.scrollTop); }}>
      {artifact ? <article className={`artifact-document${artifact.format === 'html' ? ' html-artifact' : ''}`}>
        <div className="document-meta"><span className="version-label">v{artifact.revision}</span><span>{artifact.format === 'html' ? 'HTML' : 'Markdown'}</span>
          <time dateTime={artifact.updatedAt}>{artifact.updatedAt ? new Date(artifact.updatedAt).toLocaleString('zh-CN') : ''}</time></div>
        {artifact.format === 'html'
          ? state.readerOpen && !state.artifactLoading && <HtmlArtifactPreview key={`${artifact.id}@${artifact.revision}`} artifact={artifact} client={client} />
          : <>{!/^#\s+\S/m.test(artifact.content) && <h1>{artifact.title}</h1>}
            <MarkdownMessage text={artifact.content} onOpenArtifact={openReference} /></>}
      </article> : <div className="reader-empty"><Icon name="doc" /><h2>{state.artifactLoading ? '正在读取产物…' : '打开一份产物'}</h2>
        {!state.artifactLoading && <button className="reader-button" data-library-toggle onClick={() => setLibraryOpen(true)}>浏览全部产物</button>}</div>}
    </div>
    {artifact && <footer className="reader-footer"><span>{artifact.title}</span><span>v{artifact.revision}</span></footer>}
    <section className="artifact-library" id="artifact-library" ref={library} role="dialog" aria-label="全部产物" hidden={!libraryOpen}>
      <div className="library-heading"><strong>全部产物</strong><button className="icon-button" aria-label="关闭产物目录"
        onClick={() => setLibraryOpen(false)}><Icon name="close" /></button></div>
      <label className="artifact-search"><Icon name="search" /><input ref={search} type="search" maxLength={200}
        value={query} onChange={event => setQuery(event.target.value)} aria-label="搜索事项或文档" placeholder="搜索事项或文档" /></label>
      <div className="library-results" aria-busy={state.artifactsLoading}>
        {groups.map(([id, group]) => <section className="library-group" key={id}><h3>{group.title}</h3>
          {group.items.map(item => <button key={item.id} className={`library-item ${artifact?.id === item.id ? 'selected' : ''}`}
            aria-current={artifact?.id === item.id ? 'true' : undefined} onClick={() => open(item.id)}>
            <Icon name="doc" /><span><strong>{item.title}</strong><small>v{item.revision}{item.summary ? ` · ${item.summary}` : ''}</small></span>
            {artifact?.id === item.id && item.revision > artifact.revision && <em>有更新</em>}
          </button>)}
        </section>)}
        {!groups.length && <p className="library-empty">{state.artifactsLoading ? '正在读取…' : query ? '没有匹配的产物' : '暂无产物'}</p>}
        {state.artifactCursor && <button className="history-button" disabled={state.artifactsLoading}
          onClick={() => { void client.loadArtifacts({ more: true }); }}>加载更多</button>}
      </div>
    </section>
  </section>;
}
