import {
  useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type CSSProperties, type FormEvent,
} from 'react';
import {
  AssistantRuntimeProvider, MessagePrimitive, ThreadPrimitive, useExternalStoreRuntime,
  type AppendMessage, type ThreadMessageLike,
} from '@assistant-ui/react';
import { consumeStartupToken, createChatClient, MAX_INPUT_LENGTH, MAX_MESSAGES, shouldSubmitOnEnter,
  type ChatClient, type ChatMessage, type ChatState, type RunActivity } from './client.mjs';
import { artifactReference, MarkdownMessage } from './markdown';
import { ArtifactReader, Icon } from './artifacts';
import { BranchActivity } from './branch-activity';

const statusNames: Record<string, string> = {
  submitting: '发送中', accepted: '已受理', queued: '已受理', pending: '已受理',
  processing: '处理中', running: '处理中', completed: '已完成', complete: '已完成',
  unknown: '受理结果待确认', rejected: '未受理', failed: '处理失败', error: '处理失败',
  delivered: '已送达', cancelled: '已停止',
};
const terminalStates = new Set(['approved', 'suppressed', 'failed', 'cancelled']);
const activityNames: Record<string, string> = {
  queued: '等待处理', processing: '正在处理', tool: '正在调用工具', retrying: '正在重试',
  compacting: '正在整理上下文', settled: '正在整理回复', approved: '已完成',
  suppressed: '已结束', failed: '处理未完成', cancelling: '正在停止', cancelled: '已停止',
};
function timeLabel(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
  }).format(date);
}
function ExecutionTrace({ activity }: { activity: Pick<RunActivity, 'state' | 'tools' | 'progress' | 'activity_visible'> }) {
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const running = !terminalStates.has(activity.state);
  const open = expanded ?? running;
  const tools = activity.tools ?? [];
  if (activity.activity_visible === false || (!tools.length && !activity.progress && !running)) return null;
  return <div className={`execution-trace ${running ? 'running' : ''}`}>
    <button className="execution-toggle" aria-expanded={open} onClick={() => setExpanded(!open)}>
      <span aria-hidden="true">{open ? '⌄' : '›'}</span>
      {activityNames[activity.state] ?? '正在处理'}{tools.length ? ` · ${tools.length} 项工具操作` : ''}
    </button>
    {open && <div className="execution-steps">
      {running && activity.progress && <p className="execution-progress">{activity.progress.text}</p>}
      {tools.map(tool => <div key={tool.id} className={`tool-step ${tool.state}`}>
        <span className="step-mark" aria-hidden="true">{tool.state === 'running' ? '◌' : tool.state === 'failed' ? '×' : tool.state === 'cancelled' ? '–' : '✓'}</span>
        <div><span className="tool-name">{tool.name}</span>{tool.summary && <p>{tool.summary}</p>}</div>
        <span className="tool-state">{tool.state === 'running' ? '执行中' : tool.state === 'failed' ? '失败' : tool.state === 'cancelled' ? '已停止' : '完成'}
          {typeof tool.duration_ms === 'number' && ` · ${(tool.duration_ms / 1000).toFixed(1)}s`}</span>
      </div>)}
    </div>}
  </div>;
}

function Message({ message, activity, client, allowRetry }: {
  message: ChatMessage; activity?: Pick<RunActivity, 'state' | 'tools' | 'progress' | 'activity_visible'>; client: ChatClient; allowRetry: boolean;
}) {
  const isUser = message.role === 'user';
  const openArtifact = useCallback((id: string, revision: number) => { void client.openArtifact(id, revision); }, [client]);
  return <MessagePrimitive.Root className={`message ${isUser ? 'user-message' : 'assistant-message'}`}>
    <div className="message-meta"><span>{isUser ? '你' : 'Bernard'}</span><time dateTime={message.createdAt}>{timeLabel(message.createdAt)}</time>
      {message.preview && message.text && <span className="draft-label" aria-label="正在生成，尚未定稿" title="尚未定稿">生成中</span>}</div>
    {!isUser && activity && <ExecutionTrace activity={activity} />}
    {message.text && <div className={`message-body ${message.preview ? 'streaming-message' : ''}`}>
      <MessagePrimitive.Parts>{({ part }) => part.type === 'text'
        ? isUser ? <p className="message-text">{part.text}</p>
          : <MarkdownMessage text={part.text} onOpenArtifact={openArtifact} />
        : null}</MessagePrimitive.Parts>
      {message.truncated && <p className="window-note">内容过长，当前显示前段</p>}
    </div>}
    {isUser && message.readingContext && <button className="message-reading-context" title="打开发送时的产物版本"
      onClick={() => { void client.openArtifact(message.readingContext!.artifactId, message.readingContext!.revision); }}>
      <Icon name="doc" />{message.readingContext.title || '产物'} · v{message.readingContext.revision}
    </button>}
    {isUser && message.execution && ['failed', 'cancelled'].includes(message.status ?? '') && <ExecutionTrace activity={message.execution} />}
    {isUser && <div className={`message-receipt ${message.status === 'unknown' ? 'uncertain' : ''}`}>
      <span>{statusNames[message.status ?? ''] ?? '已记录'}</span>
      {['unknown', 'failed', 'error', 'rejected'].includes(message.status ?? '') && <span className="request-id" title={message.requestId ?? message.id}>编号 {(message.requestId ?? message.id).slice(-8)}</span>}
      {['failed', 'error', 'rejected'].includes(message.status ?? '') && <button className="text-button" disabled={!allowRetry}
        onClick={() => {
          if (window.confirm('重新执行可能重复已经完成的操作。重新发送这条消息？')) void client.retry(message);
        }}>重新发送</button>}
    </div>}
  </MessagePrimitive.Root>;
}

function Login({ state, client }: { state: ChatState; client: ChatClient }) {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  async function login(event: FormEvent) {
    event.preventDefault();
    if (!token.trim() || busy) return;
    setBusy(true);
    try { if (await client.login(token.trim())) setToken(''); }
    finally { setBusy(false); }
  }
  return <main className="login-page"><form className="login-card" onSubmit={login}>
    <span className="wordmark">B</span><h1>连接 Bernard</h1>
    <p>输入 Webchat 访问码。</p>
    {state.pending.length > 0 && <p>连接后会恢复此实例的 {state.pending.length} 条待确认消息。</p>}
    <label htmlFor="access-code">访问码</label>
    <input id="access-code" type="password" value={token} autoComplete="off" autoFocus
      spellCheck={false} onChange={(event) => setToken(event.target.value)} disabled={busy} />
    {state.error && <p className="error-text" role="alert">{state.error}</p>}
    <button className="primary-button" disabled={busy || !token.trim()}>{busy ? '连接中…' : '连接'}</button>
  </form></main>;
}

export function Chat({ state, client }: { state: ChatState; client: ChatClient }) {
  const viewport = useRef<HTMLDivElement>(null);
  const workspace = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const [showLatest, setShowLatest] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [split, setSplit] = useState(43);
  const previousRuns = useRef(new Map<string, RunActivity>());
  const lastActivity = useRef<RunActivity | null>(null);
  const composing = useRef(false);
  const activity = state.stream.current;
  const running = Boolean(activity && !terminalStates.has(activity.state));
  const canCancel = running && !['settled', 'cancelling'].includes(activity?.state ?? '');
  const context = state.readerOpen ? state.artifact : null;
  const unknown = state.pending.some(item => item.text === state.draft.trim()
    && (item.readingContext?.artifactId ?? '') === (context?.id ?? '')
    && (item.readingContext?.revision ?? 0) === (context?.revision ?? 0));
  const online = state.network !== 'offline';
  const backendReady = state.connection?.connected !== false
    && !['unavailable', 'reconnecting'].includes(String(state.connection?.status ?? ''));
  const canSend = Boolean(state.draft.trim()) && !state.posting && online && backendReady && !state.restoreBlocked
    && !unknown && state.draft.trim().length <= MAX_INPUT_LENGTH;
  useEffect(() => {
    const previous = lastActivity.current;
    if (previous && previous.request_id !== activity?.request_id) {
      previousRuns.current.set(previous.request_id, previous);
      if (previousRuns.current.size > MAX_MESSAGES) previousRuns.current.delete(previousRuns.current.keys().next().value!);
    }
    lastActivity.current = activity;
  }, [activity]);
  useEffect(() => {
    if (libraryOpen) return;
    let pending = false;
    const refresh = async () => {
      if (pending || document.visibilityState === 'hidden' || !navigator.onLine) return;
      pending = true;
      try { await client.loadArtifacts(); } finally { pending = false; }
    };
    void refresh();
    const timer = setInterval(() => { void refresh(); }, 4000);
    return () => clearInterval(timer);
  }, [client, libraryOpen]);
  const messages = useMemo(() => {
    if (state.windowDirection !== 'latest' || !activity || state.messages.some(m => m.id === activity.message_id)) return state.messages;
    if (['failed', 'cancelled'].includes(activity.state) && state.messages.some(message => message.id === activity.request_id && message.execution)) return state.messages;
    if (!activity.draft && activity.activity_visible === false) return state.messages;
    if (!activity.draft && !activity.tools?.length && !activity.progress && terminalStates.has(activity.state)) return state.messages;
    return [...state.messages, { id: activity.message_id, role: 'assistant' as const, text: activity.draft ?? '',
      createdAt: activity.created_at, requestId: activity.request_id, preview: !terminalStates.has(activity.state) }];
  }, [state.messages, state.windowDirection, activity]);
  const convertMessage = useCallback((message: ChatMessage): ThreadMessageLike => ({
    id: message.id, role: message.role, createdAt: new Date(message.createdAt),
    content: [{ type: 'text', text: message.text }],
    ...(message.role === 'assistant' ? { status: message.preview ? { type: 'running' as const } : { type: 'complete' as const, reason: 'stop' as const } } : {}),
  }), []);
  const onNew = useCallback(async (message: AppendMessage) => {
    const text = message.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
    await client.submit(text);
  }, [client]);
  const runtime = useExternalStoreRuntime({ messages, convertMessage, onNew, isRunning: running,
    hasEarlier: state.hasMore, onLoadEarlier: client.loadEarlier });
  const messagesById = useMemo(() => new Map(messages.map(message => [message.id, message])), [messages]);
  useLayoutEffect(() => {
    if (!input.current) return;
    input.current.style.height = 'auto';
    input.current.style.height = `${Math.min(input.current.scrollHeight, 180)}px`;
  }, [state.draft]);
  async function latest() {
    if (state.windowDirection === 'earlier') await client.latest();
    if (viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight;
    setShowLatest(false);
  }
  async function send(event?: FormEvent) {
    event?.preventDefault();
    if (!canSend) return;
    const submission = client.submit();
    await latest();
    await submission;
    input.current?.focus();
  }
  const networkLabel = state.network === 'offline' ? '网络已断开'
    : state.network !== 'connected' ? '正在重新连接'
      : !backendReady ? 'Bernard 暂未连接' : running && activity?.activity_visible !== false ? 'main 正在处理' : '已连接';
  const constrainSplit = (value: number) => setSplit(Math.max(30, Math.min(55, value)));
  const htmlReaderOpen = state.readerOpen && state.artifact?.format === 'html';

  return <AssistantRuntimeProvider runtime={runtime}>
    <ThreadPrimitive.Root className="chat-shell">
      <header className="chat-header">
        <div className="identity"><BranchActivity /><span className="wordmark small">B</span><h1>Bernard</h1><span className="main-label">唯一 main</span></div>
        <div className="header-actions"><div className="connection-state" role="status">
          <span className={`connection-dot ${state.network === 'connected' && backendReady ? 'ready' : ''}`} />{networkLabel}
          <button className="text-button" onClick={() => { void client.resume(); }} title="刷新连接和消息">刷新</button>
        </div><button className="reader-button" data-library-toggle onClick={() => { client.showArtifacts(); setLibraryOpen(true); }}><Icon name="books" />产物</button></div>
      </header>
      <div ref={workspace} className={`chat-workspace${state.readerOpen ? ' reader-open' : ''}${htmlReaderOpen ? ' html-reader-open' : ''}`} style={{ '--chat-width': `${split}%` } as CSSProperties}>
        <section className="chat-panel" aria-label="与 main 对话">
          <div className="chat-panel-heading"><h2>对话</h2></div>
          {state.error && <div className="connection-banner" role="alert">{state.error}</div>}
          {state.restoreBlocked && <div className="connection-banner" role="alert">待确认消息来自另一个实例，已暂停恢复。
            <button className="text-button" onClick={() => {
              if (window.confirm('清除旧实例的待确认发送记录？当前草稿会保留。')) client.discardOtherInstanceOutbox();
            }}>清除旧的发送记录</button>
          </div>}
          <div className="message-area">
            <ThreadPrimitive.Viewport ref={viewport} autoScroll className="message-viewport" onScroll={() => {
              const element = viewport.current;
              if (element) setShowLatest(element.scrollHeight - element.scrollTop - element.clientHeight >= 70);
            }}>
              <div className="message-column">
                {state.hasMore && <button className="history-button" disabled={state.loadingEarlier}
                  onClick={() => { void client.loadEarlier(); }}>{state.loadingEarlier ? '读取中…' : '读取更早的消息'}</button>}
                {!messages.length && <div className="empty-state">{state.loading ? <p>正在读取消息…</p>
                  : <><span className="empty-mark">B</span><h2>从这里继续</h2><p>和 Bernard 说说你想做的事。</p></>}</div>}
                <ThreadPrimitive.Messages>{({ message }) => {
                  const source = messagesById.get(message.id);
                  const trace = source?.requestId === activity?.request_id ? activity
                    : source?.execution ?? previousRuns.current.get(source?.requestId ?? '');
                  return source ? <Message message={source} activity={trace ?? undefined} client={client} allowRetry={online && backendReady && !state.posting && !running} /> : null;
                }}</ThreadPrimitive.Messages>
                {state.messages.length >= MAX_MESSAGES && <p className="window-note">当前显示 {MAX_MESSAGES} 条消息</p>}
                <div aria-hidden="true" data-last-message={messages.at(-1)?.id} />
              </div>
            </ThreadPrimitive.Viewport>
            {(showLatest || state.windowDirection === 'earlier') && <button className="latest-button" onClick={() => { void latest(); }}>↓ 回到最新消息</button>}
          </div>
          <div className="composer-container">
            <form className="composer" onSubmit={event => { void send(event); }}>
              {context && <div className="composer-reading"><Icon name="doc" /><span title={context.title}>正在阅读：{context.title}</span><span>v{context.revision}</span></div>}
              <div className="composer-input-row">
                <label className="sr-only" htmlFor="message-input">给 Bernard 发消息</label>
                <textarea ref={input} id="message-input" value={state.draft} rows={2}
                  placeholder="和 main 继续聊…" autoComplete="off" maxLength={MAX_INPUT_LENGTH}
                  onChange={event => client.setDraft(event.target.value)} onCompositionStart={() => { composing.current = true; }}
                  onCompositionEnd={() => { composing.current = false; }} onKeyDown={event => {
                    if (composing.current || !shouldSubmitOnEnter(event.nativeEvent)) return;
                    event.preventDefault(); void send();
                  }} />
                <div className="composer-actions">{canCancel && <button type="button" className="stop-button" disabled={state.cancelling || !backendReady}
                  aria-label="停止本次执行" onClick={() => { if (activity) void client.cancelRun(activity.request_id); }}>{state.cancelling ? '停止中…' : '停止'}</button>}
                  <button className="send-button" type="submit" disabled={!canSend} aria-label="发送消息"
                    title={!backendReady ? 'Bernard 暂未连接，连接恢复后可发送。' : undefined}>{state.posting ? '…' : '↑'}</button></div>
              </div>
            </form>
            <div className="composer-note"><span>{!state.storageAvailable ? '浏览器未允许保存草稿，刷新前请留意未发送内容。'
              : unknown ? '连接恢复后会继续发送，草稿已保留。' : state.network === 'offline' ? '离线时可以继续编辑，联网后再发送。' : 'Enter 发送 · Shift + Enter 换行'}</span>
              {state.draft.length > MAX_INPUT_LENGTH * .8 && <span>{state.draft.length} / {MAX_INPUT_LENGTH}</span>}</div>
          </div>
        </section>
        {state.readerOpen && <div className="panel-splitter" role="separator" aria-label="调整对话与产物宽度" aria-orientation="vertical"
          aria-valuemin={30} aria-valuemax={55} aria-valuenow={Math.round(split)} tabIndex={0}
          onPointerDown={event => { if (event.button === 0) { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); } }}
          onPointerMove={event => {
            if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
            const bounds = workspace.current?.getBoundingClientRect();
            if (bounds) constrainSplit((event.clientX - bounds.left) / bounds.width * 100);
          }} onPointerUp={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); }}
          onKeyDown={event => { if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            event.preventDefault(); constrainSplit(split + (event.key === 'ArrowRight' ? 2 : -2));
          } }} />}
        <ArtifactReader state={state} client={client} libraryOpen={libraryOpen} setLibraryOpen={setLibraryOpen} />
      </div>
    </ThreadPrimitive.Root>
  </AssistantRuntimeProvider>;
}

export function App() {
  const client = useMemo(() => createChatClient({
    isVisible: () => document.visibilityState !== 'hidden', isOnline: () => navigator.onLine,
  }), []);
  const state = useSyncExternalStore(client.subscribe, client.getSnapshot);
  const initialArtifact = useRef(false);
  const pinnedLocation = useRef(false);
  useEffect(() => {
    if (state.auth !== 'ready') { initialArtifact.current = false; pinnedLocation.current = false; return; }
    if (initialArtifact.current) return;
    initialArtifact.current = true;
    const reference = artifactReference(`${window.location.pathname}${window.location.search}`);
    if (reference) void client.openArtifact(reference.id, reference.revision);
  }, [state.auth, client]);
  useEffect(() => {
    if (state.auth !== 'ready') return;
    let next: string | undefined;
    if (state.readerOpen && !state.artifactLoading && state.artifact) {
      next = `/artifacts/${encodeURIComponent(state.artifact.id)}?revision=${state.artifact.revision}`;
      pinnedLocation.current = true;
    } else if (!state.readerOpen && pinnedLocation.current) {
      next = '/';
      pinnedLocation.current = false;
    }
    if (next && next !== `${window.location.pathname}${window.location.search}`)
      window.history.replaceState(window.history.state, '', next);
  }, [state.auth, state.readerOpen, state.artifactLoading, state.artifact]);
  useEffect(() => {
    const token = consumeStartupToken(window.location, window.history);
    void client.start(token);
    const resume = () => { if (document.visibilityState !== 'hidden') void client.resume(); };
    const offline = () => client.offline();
    window.addEventListener('focus', resume); window.addEventListener('online', resume); window.addEventListener('offline', offline);
    document.addEventListener('visibilitychange', resume);
    return () => {
      client.stop(); window.removeEventListener('focus', resume); window.removeEventListener('online', resume);
      window.removeEventListener('offline', offline); document.removeEventListener('visibilitychange', resume);
    };
  }, [client]);
  if (state.auth === 'required') return <Login state={state} client={client} />;
  if (state.auth === 'checking') return <main className="loading-page"><h1>Bernard</h1><p role="status">{state.error || '正在连接…'}</p>
    {state.error && <button className="text-button" onClick={() => { void client.resume(); }}>重新连接</button>}</main>;
  return <Chat state={state} client={client} />;
}
