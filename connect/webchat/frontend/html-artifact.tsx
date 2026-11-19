import { useEffect, useRef, useState } from 'react';
import type { ChatClient, HtmlArtifact, PreviewLaunch } from './client.mjs';

type Mode = 'embed' | 'page';

function LocalHtmlPreview({ artifact }: { artifact: HtmlArtifact }) {
  const [allowed, setAllowed] = useState(false);
  const [opened, setOpened] = useState(false);
  const { id, revision, title } = artifact;

  return <>
    <section className="html-launch" aria-label="本机交互预览">
      <p>适用于自包含的单页 HTML。预览限制外部资源和请求，但不是断网环境。</p>
      <label className="html-consent"><input type="checkbox" checked={allowed} onChange={event => {
        setAllowed(event.target.checked);
        if (!event.target.checked) setOpened(false);
      }} /><span>我确认此版本不含私有数据或凭据。</span></label>
      <div className="html-launch-actions">
        <button className="reader-button" disabled={!allowed} onClick={() => setOpened(!opened)}>
          {opened ? '关闭本机预览' : '在阅读区本机运行'}
        </button>
      </div>
      {opened && <p>若页面未加载，请确认仍已登录且浏览器支持隔离预览，或下载同一版本检查。</p>}
    </section>
    {opened && <iframe className="html-preview-frame" title={`${title} v${revision} 的本机预览`} sandbox="allow-scripts"
      src={`/api/artifact-preview?${new URLSearchParams({ id, revision: String(revision) })}`} />}
  </>;
}

/** The reader observes only the trusted server receipt, never messages from the frame. */
export function HtmlArtifactPreview({ artifact, client }: { artifact: HtmlArtifact; client: ChatClient }) {
  const [allowed, setAllowed] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [launch, setLaunch] = useState<(PreviewLaunch & { mode: Mode }) | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [served, setServed] = useState(false);
  const [notice, setNotice] = useState('');
  const form = useRef<HTMLFormElement>(null);
  const sent = useRef<string | undefined>(undefined);
  const consent = useRef(false);
  const { id, revision } = artifact;

  async function prepare(mode: Mode) {
    if (!allowed || preparing) return;
    setPreparing(true);
    setLaunch(null);
    setNotice('');
    setSubmitted(false);
    setServed(false);
    try {
      const next = await client.prepareArtifactPreview(id, revision, mode);
      if (consent.current) setLaunch({ ...next, mode });
    }
    catch (error) { setNotice(error instanceof Error ? error.message : '无法准备同版本预览。'); }
    finally { setPreparing(false); }
  }

  useEffect(() => {
    if (launch?.mode !== 'embed' || !form.current || sent.current === launch.id) return;
    sent.current = launch.id;
    form.current.requestSubmit();
  }, [launch]);

  useEffect(() => {
    if (!launch) return;
    let done = false;
    let timer: ReturnType<typeof setTimeout>;
    const fail = (message: string) => { setLaunch(null); setNotice(message); };
    if (!submitted) {
      timer = setTimeout(() => fail('打开许可已过期。可重新准备同一版本。'), Math.max(0, launch.expires - Date.now()));
    } else {
      const deadline = Date.now() + 12_000;
      const check = async () => {
        try {
          const result = await client.artifactPreviewStatus(id, revision, launch.id);
          if (done) return;
          if (result.state === 'unsafe') return fail('浏览器无法隔离此站点。请下载文件，不会在 Webchat 来源运行。');
          if (result.state === 'expired') return fail('预览许可已过期。可重新打开同一版本。');
          if (result.state === 'served') setServed(true);
          else if (Date.now() >= deadline) return fail(launch.mode === 'embed'
            ? '未能加载隔离预览。浏览器可能不支持嵌入所需的 Cookie，可尝试新标签或下载。'
            : '未能确认新标签读取。请检查浏览器的弹窗、证书或站点设置，或下载文件。');
          timer = setTimeout(() => { void check(); }, result.state === 'served' ? 5000 : 750);
        } catch {
          if (!done) fail('无法确认同版本预览状态。可重试或下载文件。');
        }
      };
      void check();
    }
    return () => { done = true; clearTimeout(timer); };
  }, [launch, submitted, client, id, revision]);

  return <>
    <h1>{artifact.title}</h1>
    <p className="html-summary">{artifact.summary || '此版本未提供摘要。'}</p>
    <p className="html-file-meta">{artifact.fileCount} 个文件 <span aria-hidden="true">/</span> 入口 <code>{artifact.entry}</code></p>
    <p className="html-safety">下载的 HTML 或 ZIP 可能包含脚本；先检查内容，只打开可信文件。</p>
    {artifact.localPreview && <LocalHtmlPreview artifact={artifact} />}
    {artifact.preview === 'disabled' ? !artifact.localPreview && <p role="status">此版本没有可用的交互预览。你仍可查看摘要或下载此版本。</p> :
      <section className="html-launch" aria-label="独立 HTTPS 预览">
        <label className="html-consent"><input type="checkbox" checked={allowed}
          onChange={event => { consent.current = event.target.checked; setAllowed(consent.current); if (!consent.current) setLaunch(null); }} />
          <span>我确认此版本可以联网运行，且不含私有数据或凭据。</span></label>
        <div className="html-launch-actions">
          <button className="reader-button" disabled={!allowed || preparing} onClick={() => { void prepare('embed'); }}>在阅读区运行</button>
          <button className="reader-button" disabled={!allowed || preparing} onClick={() => { void prepare('page'); }}>准备新标签</button>
          {launch?.mode === 'embed' && <button className="text-button" onClick={() => { setLaunch(null); setNotice('已关闭阅读区预览。'); }}>关闭预览</button>}
        </div>
        {(preparing || notice || submitted && launch) && <p role="status">{preparing ? '正在准备隔离预览…' : notice ||
          (served ? '隔离服务已提供入口。这不代表页面脚本或外部资源已加载。' : '正在等待隔离页面…')}</p>}
        {launch && <>
          {launch.mode === 'page' && !submitted && <p>新标签与阅读区使用独立的浏览器存储，从同一版本打开。</p>}
          <form ref={form} action={launch.action} method="post"
            target={launch.mode === 'embed' ? `preview-${launch.id}` : '_blank'}
            rel={launch.mode === 'page' ? 'noopener' : undefined} hidden={launch.mode === 'embed'}
            onSubmit={() => { setSubmitted(true); }}>
            <input type="hidden" name="code" value={launch.code} />
            {launch.mode === 'page' && <button className="reader-button" type="submit" disabled={submitted}>在新标签运行 v{revision}</button>}
          </form>
        </>}
      </section>}
    {launch?.mode === 'embed' && <iframe key={launch.id} className="html-preview-frame" name={`preview-${launch.id}`}
      title={`${artifact.title} v${revision} 的隔离预览`}
      sandbox="allow-same-origin allow-scripts allow-forms allow-downloads allow-modals allow-popups" />}
  </>;
}
