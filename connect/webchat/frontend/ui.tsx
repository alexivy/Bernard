import {
  useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type FormEvent,
} from 'react';
import {
  AssistantRuntimeProvider, MessagePrimitive, ThreadPrimitive, useExternalStoreRuntime,
  type AppendMessage, type ThreadMessageLike,
} from '@assistant-ui/react';
import { consumeStartupToken, createChatClient, MAX_INPUT_LENGTH, MAX_MESSAGES, shouldSubmitOnEnter,
  type ChatMessage, type ChatState } from './client.mjs';
import { MarkdownMessage } from './markdown';

const statusNames: Record<string, string> = {
  submitting: '发送中', accepted: '已受理', queued: '已受理', pending: '已受理',
  processing: '处理中', running: '处理中', completed: '已完成', complete: '已完成',
  unknown: '受理结果待确认', rejected: '未受理', failed: '处理失败', error: '处理失败',
  delivered: '已送达',
};

function timeLabel(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
  }).format(date);
}

function Message({ message }: { message: ChatMessage }) {
  const isUser = message.role === 'user';
  return (
    <MessagePrimitive.Root className={`message ${isUser ? 'user-message' : 'assistant-message'}`}>
      <div className="message-meta">
        <span>{isUser ? '你' : 'Bernard'}</span>
        <time dateTime={message.createdAt}>{timeLabel(message.createdAt)}</time>
      </div>
      <div className="message-body">
        <MessagePrimitive.Parts>
          {({ part }) => part.type === 'text'
            ? isUser ? <p className="message-text">{part.text}</p> : <MarkdownMessage text={part.text} />
            : null}
        </MessagePrimitive.Parts>
        {message.preview && <p className="window-note">未定稿 · 内容可能修订或撤下</p>}
        {message.truncated && <p className="window-note">内容过长，当前显示前段</p>}
      </div>
      {isUser && <div className={`message-receipt ${message.status === 'unknown' ? 'uncertain' : ''}`}>
        <span>{statusNames[message.status ?? ''] ?? '已记录'}</span>
        {['unknown', 'failed', 'error', 'rejected'].includes(message.status ?? '')
          && <span className="request-id" title={message.requestId ?? message.id}>
            编号 {(message.requestId ?? message.id).slice(-8)}
          </span>}
      </div>}
    </MessagePrimitive.Root>
  );
}

function Login({ state, client }: { state: ChatState; client: ReturnType<typeof createChatClient> }) {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  async function login(event: FormEvent) {
    event.preventDefault();
    if (!token.trim() || busy) return;
    setBusy(true);
    try { if (await client.login(token.trim())) setToken(''); }
    finally { setBusy(false); }
  }
  return <main className="login-page">
    <form className="login-card" onSubmit={login}>
      <span className="wordmark">B</span>
      <h1>连接 Bernard</h1>
      <p>输入 Webchat 访问码。实例访问码是本机 config/.env 的 BERNARD_WEBCHAT_TOKEN；合成预览请使用启动终端显示的访问码。</p>
      {state.pending.length > 0 && <p>连接后会恢复此实例的 {state.pending.length} 条待确认消息。</p>}
      <label htmlFor="access-code">访问码</label>
      <input id="access-code" type="password" value={token} autoComplete="off" autoFocus
        spellCheck={false} onChange={(event) => setToken(event.target.value)} disabled={busy} />
      {state.error && <p className="error-text" role="alert">{state.error}</p>}
      <button className="primary-button" disabled={busy || !token.trim()}>{busy ? '连接中…' : '连接'}</button>
    </form>
  </main>;
}

export function Chat({ state, client }: { state: ChatState; client: ReturnType<typeof createChatClient> }) {
  const viewport = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const [showLatest, setShowLatest] = useState(false);
  const composing = useRef(false);
  const activity=state.stream.current;
  const messages=useMemo(()=>{
    if(state.windowDirection!=='latest'||!activity?.draft||state.messages.some(m=>m.id===activity.message_id))return state.messages;
    return [...state.messages,{id:activity.message_id,role:'assistant' as const,text:activity.draft,createdAt:activity.created_at,requestId:activity.request_id,preview:true}];
  },[state.messages,state.windowDirection,activity]);
  const running=Boolean(activity&&!['approved','suppressed','failed'].includes(activity.state));
  const activityNames:Record<string,string>={queued:'已受理，等待处理',processing:'main 正在处理',tool:'工具调用处理中',retrying:'正在重试',compacting:'正在整理上下文',settled:'main 运行结束，正在校验回复',approved:'回复已定稿',suppressed:'本次无需回复',failed:'本次处理未完成'};
  const lastMessageId = messages.at(-1)?.id;
  const unknown = state.pending.some((item) => item.text === state.draft.trim());
  const online = state.network !== 'offline';
  const backendReady = state.connection?.connected !== false
    && !['unavailable', 'reconnecting'].includes(String(state.connection?.status ?? ''));
  const canSend = Boolean(state.draft.trim()) && !state.posting && online && backendReady && !state.restoreBlocked
    && !unknown && state.draft.trim().length <= MAX_INPUT_LENGTH;

  const convertMessage = useCallback((message: ChatMessage): ThreadMessageLike => ({
    id: message.id, role: message.role, createdAt: new Date(message.createdAt),
    content: [{ type: 'text', text: message.text }],
    ...(message.role === 'assistant' ? { status: message.preview?{type:'running' as const}:{ type: 'complete' as const, reason: 'stop' as const } } : {}),
  }), []);
  const onNew = useCallback(async (message: AppendMessage) => {
    const text = message.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
    await client.submit(text);
  }, [client]);
  const runtime = useExternalStoreRuntime({
    messages, convertMessage, onNew, isRunning: running,
    hasEarlier: state.hasMore, onLoadEarlier: client.loadEarlier,
  });
  const messagesById = useMemo(() => new Map(messages.map((message) => [message.id, message])), [messages]);

  useLayoutEffect(() => {
    if (!input.current) return;
    input.current.style.height = 'auto';
    input.current.style.height = `${Math.min(input.current.scrollHeight, 180)}px`;
  }, [state.draft]);

  async function loadEarlier() {
    await client.loadEarlier();
  }
  async function latest() {
    if (state.windowDirection === 'earlier') await client.latest();
    if (viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight;
    setShowLatest(false);
  }
  async function send(event?: FormEvent) {
    event?.preventDefault();
    if (!canSend) return;
    await latest();
    await client.submit();
    input.current?.focus();
  }
  const networkLabel = state.network === 'offline' ? '网络已断开'
    : state.network !== 'connected' ? '正在重新连接'
      : !backendReady ? 'Bernard 暂未连接' : '已连接';

  return <AssistantRuntimeProvider runtime={runtime}>
    <ThreadPrimitive.Root className="chat-shell">
      <header className="chat-header">
        <div className="identity"><span className="wordmark small">B</span><h1>Bernard</h1></div>
        <div className="connection-state" role="status">
          <span className={`connection-dot ${state.network === 'connected' && backendReady ? 'ready' : ''}`} />
          {networkLabel}
          <button className="text-button" onClick={() => { void client.resume(); }} title="刷新连接和消息">刷新</button>
        </div>
      </header>
      {activity&&activity.activity_visible!==false&&<div className="connection-banner" role="status">{activityNames[activity.state]??'main 正在处理'} · 请求 {activity.request_id.slice(-8)}</div>}
      {state.error && <div className="connection-banner" role="alert">{state.error}</div>}
      {state.restoreBlocked && <div className="connection-banner" role="alert">
        待确认消息来自另一个实例，已暂停恢复。
        <button className="text-button" onClick={() => {
          if (window.confirm('清除旧实例的待确认发送记录？当前草稿会保留。')) client.discardOtherInstanceOutbox();
        }}>清除旧的发送记录</button>
      </div>}
      <div className="message-area">
        <ThreadPrimitive.Viewport ref={viewport} autoScroll className="message-viewport"
          onScroll={() => {
            const element = viewport.current;
            if (!element) return;
            setShowLatest(element.scrollHeight - element.scrollTop - element.clientHeight >= 70);
          }}>
          <div className="message-column">
            {state.hasMore && <button className="history-button" disabled={state.loadingEarlier}
              onClick={() => { void loadEarlier(); }}>{state.loadingEarlier ? '读取中…' : '读取更早的消息'}</button>}
            {!state.messages.length && <div className="empty-state">
              {state.loading ? <p>正在读取消息…</p> : <><span className="empty-mark">B</span><h2>从这里继续</h2><p>和 Bernard 说说你想做的事。</p></>}
            </div>}
            <ThreadPrimitive.Messages>
              {({ message }) => {
                const source = messagesById.get(message.id);
                return source ? <Message message={source} /> : null;
              }}
            </ThreadPrimitive.Messages>
            {state.messages.length >= MAX_MESSAGES && <p className="window-note">当前显示 {MAX_MESSAGES} 条消息</p>}
            <div aria-hidden="true" data-last-message={lastMessageId} />
          </div>
        </ThreadPrimitive.Viewport>
        {(showLatest || state.windowDirection === 'earlier') && <button className="latest-button" onClick={() => { void latest(); }}>↓ 回到最新消息</button>}
      </div>
      <div className="composer-container">
        <form className="composer" onSubmit={(event) => { void send(event); }}>
          <label className="sr-only" htmlFor="message-input">给 Bernard 发消息</label>
          <textarea ref={input} id="message-input" value={state.draft} rows={1}
            placeholder="给 Bernard 发消息…" autoComplete="off" maxLength={MAX_INPUT_LENGTH}
            onChange={(event) => client.setDraft(event.target.value)}
            onCompositionStart={() => { composing.current = true; }}
            onCompositionEnd={() => { composing.current = false; }}
            onKeyDown={(event) => {
              if (composing.current || !shouldSubmitOnEnter(event.nativeEvent)) return;
              event.preventDefault();
              void send();
            }} />
          <button className="send-button" type="submit" disabled={!canSend} aria-label="发送消息"
            title={!backendReady ? 'Bernard 暂未连接，连接恢复后可发送。' : undefined}>
            {state.posting ? '…' : '↑'}
          </button>
        </form>
        <div className="composer-note">
          <span>{!state.storageAvailable ? '浏览器未允许保存草稿，刷新前请留意未发送内容。'
            : unknown ? '连接恢复后会继续发送，草稿已保留。'
              : state.network === 'offline' ? '离线时可以继续编辑，联网后再发送。' : 'Enter 发送 · Shift + Enter 换行'}</span>
          {state.draft.length > MAX_INPUT_LENGTH * .8 && <span>{state.draft.length} / {MAX_INPUT_LENGTH}</span>}
        </div>
      </div>
    </ThreadPrimitive.Root>
  </AssistantRuntimeProvider>;
}

export function App() {
  const client = useMemo(() => createChatClient({
    isVisible: () => document.visibilityState !== 'hidden', isOnline: () => navigator.onLine,
  }), []);
  const state = useSyncExternalStore(client.subscribe, client.getSnapshot);
  useEffect(() => {
    const token = consumeStartupToken(window.location, window.history);
    void client.start(token);
    const resume = () => { if (document.visibilityState !== 'hidden') void client.resume(); };
    const offline = () => client.offline();
    window.addEventListener('focus', resume);
    window.addEventListener('online', resume);
    window.addEventListener('offline', offline);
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
