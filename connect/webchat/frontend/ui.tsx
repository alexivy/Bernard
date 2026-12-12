import {
  useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type CSSProperties, type FormEvent,
} from 'react';
import { flushSync } from 'react-dom';
import {
  AssistantRuntimeProvider, MessagePrimitive, ThreadPrimitive, useExternalStoreRuntime,
  type AppendMessage, type ThreadMessageLike,
} from '@assistant-ui/react';
import { consumeStartupToken, createChatClient, mainStatus, MAX_INPUT_LENGTH, MAX_MESSAGES, shouldSubmitOnEnter, WEB_INPUT_ACCEPT,
  type ChatClient, type ChatMessage, type ChatState, type ExecutionRecord, type RunActivity } from './client.mjs';
import { artifactReference, MarkdownMessage } from './markdown';
import { ArtifactReader, Icon } from './artifacts';
import { BranchActivity } from './branch-activity';
import {DraftAttachments,SentAttachments,useFileDrop} from './input-attachments';
import {DEFAULT_INSTANCE_NAME} from '../../lib/instance-name-value.mjs';
import {navigationBlockReason} from './navigation-guard.mjs';

const statusNames: Record<string, string> = {
  submitting: '发送中', accepted: '已受理', queued: '已受理', pending: '已受理',
  processing: '处理中', running: '处理中', completed: '已完成', complete: '已完成',
  unknown: '受理结果待确认', rejected: '未受理', failed: '处理失败', error: '处理失败',
  delivered: '已送达', cancelled: '已停止',
};
const terminalStates = new Set(['approved', 'suppressed', 'failed', 'cancelled']);
export const instanceDocumentTitle=(name:string)=>`Bernard Webchat — ${name || DEFAULT_INSTANCE_NAME}`;
type TemporaryLayer='branch'|'library'|null;
export function toggleTemporaryLayer(current:TemporaryLayer,target:Exclude<TemporaryLayer,null>):TemporaryLayer{
  return current===target?null:target;
}
export function closeTemporaryLayer(current:TemporaryLayer,target:Exclude<TemporaryLayer,null>):TemporaryLayer{
  return current===target?null:current;
}
const activityNames: Record<string, string> = {
  unknown: '状态未知', background_processing: '正在处理后台任务返回的消息',
  preparing: '正在准备', model_wait: '等待模型响应', model_working: '模型处理中', writing_reply: '正在撰写回复',
  queued: '等待处理', processing: '正在处理', tool: '正在调用工具', retrying: '正在重试',
  compacting: '正在整理上下文', settled: '正在整理回复', approved: '已完成',
  suppressed: '已结束', failed: '处理未完成', cancelling: '正在停止', cancelled: '已停止',
};
function PhaseAge({since}:{since:string}) {
  const [now,setNow]=useState(Date.now);
  useEffect(()=>{const timer=setInterval(()=>setNow(Date.now()),1000);return ()=>clearInterval(timer);},[]);
  const seconds=Math.floor((now-Date.parse(since))/1000);
  return Number.isFinite(seconds)&&seconds>=1?<small aria-label="当前阶段耗时">本阶段已用 {seconds} 秒</small>:null;
}
function MainTrace({trace}:{trace:NonNullable<RunActivity['trace']>}){
  const [open,setOpen]=useState(false),id=useId();
  if(!trace.length)return null;
  const failed=trace.filter(step=>step.state==='failed').length,running=trace.filter(step=>step.state==='running').length;
  const clock=(value?:string)=>{const date=value?new Date(value):undefined;return date&&!Number.isNaN(date.getTime())?new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}).format(date):'';};
  const mark={running:'…',succeeded:'✓',failed:'✕'} as const,word={running:'进行中',succeeded:'已完成',failed:'未完成'} as const;
  return <>
    <button type="button" className="main-trace-toggle" aria-expanded={open} aria-controls={id} onClick={()=>setOpen(!open)}>
      <span aria-hidden="true">{open?'⌄':'›'}</span>{trace.length} 步{running?` · ${running} 进行中`:''}{failed?` · ${failed} 未完成`:''}
    </button>
    {open&&<ol id={id} className="main-trace" aria-label="main 本次工具调用">{trace.map((step,index)=><li key={index}>
      <span className="trace-mark" aria-hidden="true">{mark[step.state]}</span><span className="trace-name" title={step.name} dir="auto">{step.name}</span>
      <span className="trace-state">{word[step.state]}</span><span className="trace-time">{clock(step.started_at)}</span></li>)}</ol>}
  </>;
}
function timeLabel(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
  }).format(date);
}
function ExecutionTrace({ activity }: { activity: ExecutionRecord }) {
  const [open, setOpen] = useState(false);
  const tools = activity.tools;
  if (!tools.length) return null;
  return <div className="execution-trace">
    <button className="execution-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
      <span aria-hidden="true">{open ? '⌄' : '›'}</span>
      {tools.length} 项历史工具操作
    </button>
    {open && <div className="execution-steps">
      {tools.map(tool => <div key={tool.id} className={`tool-step ${tool.state}`}>
        <span className="step-mark" aria-hidden="true">{tool.state === 'running' ? '◌' : tool.state === 'failed' ? '×' : tool.state === 'cancelled' ? '–' : '✓'}</span>
        <div><span className="tool-name">{tool.name}</span>{tool.summary && <p>{tool.summary}</p>}</div>
        <span className="tool-state">{tool.state === 'running' ? '执行中' : tool.state === 'failed' ? '失败' : tool.state === 'cancelled' ? '已停止' : '完成'}
          {typeof tool.duration_ms === 'number' && ` · ${(tool.duration_ms / 1000).toFixed(1)}s`}</span>
      </div>)}
    </div>}
  </div>;
}

function Message({ message, client, allowRetry, openArtifact, openDocument, selectRange, rangeSelected }: {
  message: ChatMessage; client: ChatClient; allowRetry: boolean;
  openArtifact: (id: string, revision?: number) => void;openDocument:(id:string,revision:number)=>void;
  selectRange?:()=>void;rangeSelected?:boolean;
}) {
  const isUser = message.role === 'user';
  return <MessagePrimitive.Root className={`message ${isUser ? 'user-message' : 'assistant-message'}`}>
    <div className="message-meta">{selectRange&&<input type="checkbox" className="message-range-check" aria-label={`选择${isUser?'你的':'Bernard 的'}这条消息`} checked={!!rangeSelected} onChange={selectRange}/>}<span>{isUser ? '你' : 'Bernard'}</span><time dateTime={message.createdAt}>{timeLabel(message.createdAt)}</time></div>
    {!isUser && message.execution && <ExecutionTrace activity={message.execution} />}
    {message.text && <div className="message-body">
      <MessagePrimitive.Parts>{({ part }) => part.type === 'text'
        ? isUser||message.privateInput ? <p className="message-text">{part.text}</p>
          : <MarkdownMessage text={part.text} onOpenArtifact={openArtifact} />
        : null}</MessagePrimitive.Parts>
      {message.truncated && <p className="window-note">内容过长，当前显示前段</p>}
    </div>}
    {isUser&&message.attachments?.length&&message.requestId?<SentAttachments requestId={message.requestId} files={message.attachments}/>:null}
    {isUser && message.readingContext && <button className="message-reading-context" title="打开发送时的固定阅读版本"
      onClick={() => {const context=message.readingContext!;if(context.kind==='document')openDocument(context.documentId,context.revision);else openArtifact(context.artifactId,context.revision);}}>
      <Icon name="doc" />{message.readingContext.title || (message.readingContext.kind==='artifact'?'方案':'文档')} · {message.readingContext.kind==='artifact'?'v':'r'}{message.readingContext.revision}
    </button>}
    {isUser && message.execution && ['failed', 'cancelled'].includes(message.status ?? '') && <ExecutionTrace activity={message.execution} />}
    {isUser && <div className={`message-receipt ${message.status === 'unknown' ? 'uncertain' : ''}`}>
      <span>{message.privateInput&&message.status==='accepted'?'附件消息已受理 · 等待处理':statusNames[message.status ?? ''] ?? '已记录'}</span>
      {message.attachmentFailure&&<span className="error-text">{message.attachmentFailure}</span>}
      {['unknown', 'failed', 'error', 'rejected'].includes(message.status ?? '') && <span className="request-id" title={message.requestId ?? message.id}>编号 {(message.requestId ?? message.id).slice(-8)}</span>}
      {!message.privateInput&&['failed', 'error', 'rejected'].includes(message.status ?? '') && <button className="text-button" disabled={!allowRetry}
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
    <img className="wordmark" src="/assets/bernard-mark.svg" alt="" /><h1>连接 Bernard</h1>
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
  const planToggle = useRef<HTMLButtonElement>(null);
  const wasReaderOpen = useRef(false);
  const navigationGuard=useRef<()=>boolean>(()=>true);
  const chooser=useRef<HTMLInputElement>(null);
  useEffect(()=>{document.title=instanceDocumentTitle(state.instanceName);},[state.instanceName]);
  const addFiles=useCallback((files:File[])=>client.addAttachments(files),[client]);
  const fileDrag=useFileDrop(addFiles);
  const [showLatest, setShowLatest] = useState(false);
  const [temporaryLayer, setTemporaryLayer] = useState<TemporaryLayer>(null);
  const [split, setSplit] = useState(43);
  const [mobileView,setMobileView]=useState<'conversation'|'document'>('conversation');
  const [range,setRange]=useState<{startId:string;endId:string}|null>(null),[rangeTitle,setRangeTitle]=useState('');
  const composing = useRef(false);
  const branchOpen=temporaryLayer==='branch',libraryOpen=temporaryLayer==='library';
  const setBranchOpen=useCallback((open:boolean)=>setTemporaryLayer(current=>open?'branch':closeTemporaryLayer(current,'branch')),[]);
  const setLibraryOpen=useCallback((open:boolean)=>setTemporaryLayer(current=>open?'library':closeTemporaryLayer(current,'library')),[]);
  const { phase, cancelId } = mainStatus(state);
  const running = phase !== 'unknown' && phase !== 'idle' && !terminalStates.has(phase);
  const context = state.document ?? state.artifact;
  const reference=state.readingReferenceEnabled?client.readingSnapshot():undefined;
  const unknown = state.pending.some(item => item.text === state.draft.trim()
    && JSON.stringify(item.readingSelection??item.readingContext??null)===JSON.stringify(reference??null));
  const online = state.network !== 'offline';
  const backendReady = state.connection?.connected !== false
    && !['unavailable', 'reconnecting'].includes(String(state.connection?.status ?? ''));
  const hasFiles=state.attachmentFiles.length>0,privatePending=state.pending.some(item=>item.privateInput);
  const canSend = (hasFiles?state.attachmentsEnabled&&!state.pending.length:Boolean(state.draft.trim())) && !state.posting && online && backendReady && !state.restoreBlocked
    && !unknown && !privatePending && !state.unsettledSend && (!state.documentReceipt||['committed','rejected'].includes(state.documentReceipt.status)) && state.draft.trim().length <= MAX_INPUT_LENGTH;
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
  const messages = state.messages;
  const selectableMessages=useMemo(()=>messages.filter(message=>!message.intermediate),[messages]);
  const rangePositions=range?{start:selectableMessages.findIndex(message=>message.id===range.startId),end:selectableMessages.findIndex(message=>message.id===range.endId)}:null;
  const normalizedRange=rangePositions&&rangePositions.start>=0&&rangePositions.end>=0?{start:Math.min(rangePositions.start,rangePositions.end),end:Math.max(rangePositions.start,rangePositions.end)}:null;
  const selectedMessages=normalizedRange?selectableMessages.slice(normalizedRange.start,normalizedRange.end+1):[];
  const convertMessage = useCallback((message: ChatMessage): ThreadMessageLike => ({
    id: message.id, role: message.role, createdAt: new Date(message.createdAt),
    content: [{ type: 'text', text: message.text }],
    ...(message.role === 'assistant' ? { status: { type: 'complete' as const, reason: 'stop' as const } } : {}),
  }), []);
  const onNew = useCallback(async (message: AppendMessage) => {
    const text = message.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
    await client.submit(text);
  }, [client]);
  // assistant-ui synthesizes a message while isRunning. Activity is not a thread message.
  const runtime = useExternalStoreRuntime({ messages, convertMessage, onNew, isRunning: false,
    hasEarlier: state.hasMore, onLoadEarlier: client.loadEarlier });
  const messagesById = useMemo(() => new Map(messages.map(message => [message.id, message])), [messages]);
  useLayoutEffect(() => {
    if (!input.current) return;
    input.current.style.height = 'auto';
    input.current.style.height = `${Math.min(input.current.scrollHeight, 180)}px`;
  }, [state.draft]);
  useLayoutEffect(() => {
    if(state.readerOpen&&!wasReaderOpen.current)setMobileView('document');
    if (!state.readerOpen && wasReaderOpen.current) {
      setLibraryOpen(false);setMobileView('conversation');
      if (document.activeElement === document.body || !document.activeElement?.getClientRects().length)
        planToggle.current?.focus({ preventScroll: true });
    }
    wasReaderOpen.current = state.readerOpen;
  }, [state.readerOpen,setLibraryOpen]);
  const navigationAllowed=useCallback(()=>navigationBlockReason({dirty:false,documentReceipt:state.documentReceipt,unsettledSend:state.unsettledSend})===null&&navigationGuard.current(),[state.documentReceipt,state.unsettledSend]);
  const commitCloseReader=useCallback(()=>{
    planToggle.current?.focus({ preventScroll: true });setLibraryOpen(false);setMobileView('conversation');client.closeArtifact();
  },[client,setLibraryOpen,navigationAllowed]);
  function toggleReader() {
    setBranchOpen(false);
    if(client.getSnapshot().readerOpen){if(navigationAllowed())commitCloseReader();}
    else if(navigationAllowed()){setMobileView('document');setLibraryOpen(!client.showArtifacts());}
  }
  const openArtifact = useCallback((id: string, revision?: number) => {
    if(!navigationAllowed())return;setLibraryOpen(false);setMobileView('document');void client.openArtifact(id, revision);
  }, [client,setLibraryOpen,navigationAllowed]);
  const openDocument=useCallback((id:string,revision:number)=>{if(!navigationAllowed())return;setLibraryOpen(false);setMobileView('document');void client.openDocument(id,revision);},[client,setLibraryOpen,navigationAllowed]);
  const registerNavigationGuard=useCallback((guard:()=>boolean)=>{navigationGuard.current=guard;},[]);
  const switchMobileView=useCallback((view:'conversation'|'document')=>{
    if(!navigationAllowed())return;
    if(view==='document'&&!client.getSnapshot().readerOpen)setLibraryOpen(!client.showArtifacts());
    setMobileView(view);window.requestAnimationFrame(()=>document.getElementById(view==='conversation'?'conversation-heading':'document-workspace-heading')?.focus({preventScroll:true}));
  },[client,setLibraryOpen,navigationAllowed]);
  async function createRangeDocument(){
    if(!selectedMessages.length||!rangeTitle.trim()||!navigationAllowed())return;
    const ids=selectedMessages.map(message=>message.id);await client.createDocumentFromMessages({title:rangeTitle.trim(),startMessageId:ids[0],endMessageId:ids.at(-1)!,messageIds:ids,copyImageAssetIds:[]});setRange(null);setRangeTitle('');setMobileView('document');
  }
  async function latest() {
    if (state.windowDirection === 'earlier') await client.latest();
    if (viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight;
    setShowLatest(false);
  }
  async function send(event?: FormEvent) {
    event?.preventDefault();
    if (!canSend) return;
    const submission = hasFiles?client.submitAttachments():client.submit();
    await latest();
    await submission;
    input.current?.focus();
  }
  const networkLabel = state.network === 'offline' ? '网络已断开'
    : state.network === 'disconnected' ? '正在重新连接'
      : !backendReady ? 'Bernard 暂未连接' : '';
  const sendTitle=!backendReady?'Bernard 暂未连接，连接恢复后可发送。':undefined;
  const constrainSplit = (value: number) => setSplit(Math.max(30, Math.min(55, value)));
  const planToggleLabel = state.readerOpen ? '收起文档工作区' : '打开文档工作区';

  return <AssistantRuntimeProvider runtime={runtime}>
    <ThreadPrimitive.Root className="chat-shell">
      {fileDrag&&<div className="file-drop-overlay" aria-hidden="true">{state.attachmentsEnabled&&!privatePending?'松开以添加附件':'当前无法添加附件'}</div>}
      <header className="chat-header">
        <div className="identity"><img className="wordmark small" src="/assets/bernard-mark.svg" alt="" /><h1>Bernard</h1><span className="main-label" dir="auto">{state.instanceName || DEFAULT_INSTANCE_NAME}</span></div>
        <div className="header-tools">
          <BranchActivity open={branchOpen} onOpenChange={setBranchOpen} tick={state.branchTick} live={!!state.stream.epoch} />
          <button className="toolbar-button plan-button" ref={planToggle} type="button" data-library-toggle data-state={state.readerOpen?'active':'idle'}
            aria-label={planToggleLabel} title={planToggleLabel} aria-controls="artifact-reader" aria-expanded={state.readerOpen}
            onClick={toggleReader}><Icon name="books" /></button>
        </div>
      </header>
      {state.readerOpen&&<nav className="workspace-switch" aria-label="工作区视图"><button type="button" aria-pressed={mobileView==='conversation'} aria-controls="conversation-panel" onClick={()=>switchMobileView('conversation')}>对话</button><button type="button" aria-pressed={mobileView==='document'} aria-controls="artifact-reader" onClick={()=>switchMobileView('document')}>文档</button></nav>}
      <div ref={workspace} className={`chat-workspace${state.readerOpen ? ' reader-open' : ''}`} data-mobile-view={mobileView} style={{ '--chat-width': `${split}%` } as CSSProperties}>
        <section className="chat-panel" id="conversation-panel" aria-label="与 main 对话">
          <div className="chat-panel-heading"><h2 id="conversation-heading" tabIndex={-1}>对话</h2></div>
          <div className="conversation-document-tools"><button type="button" className="reader-button" aria-pressed={range!==null} onClick={()=>{setRange(current=>current?null:{startId:'',endId:''});if(!rangeTitle)setRangeTitle(`对话摘录 ${new Date().toLocaleDateString('zh-CN')}`);}}>{range?'取消选择':'对话转文档'}</button>{range&&<><label>标题<input value={rangeTitle} onChange={event=>setRangeTitle(event.target.value)} maxLength={320}/></label><span role="status">已选择 {selectedMessages.length} 条连续消息</span><button type="button" className="primary-button" disabled={!selectedMessages.length||!rangeTitle.trim()} onClick={()=>void createRangeDocument()}>创建文档</button></>}</div>
          {networkLabel&&<div className="connection-banner" role="status">{networkLabel} <button className="text-button" onClick={() => { void client.resume(); }}>重新连接</button></div>}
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
                  const source = messagesById.get(message.id),selectableIndex=selectableMessages.findIndex(item=>item.id===message.id);
                  return source ? <Message message={source} client={client} openArtifact={openArtifact} openDocument={openDocument}
                    allowRetry={online && backendReady && !state.posting && (!running || phase === 'background_processing')}
                    selectRange={range!==null&&selectableIndex>=0?()=>setRange(current=>!current||!current.startId?{startId:source.id,endId:source.id}:{startId:current.startId,endId:source.id}):undefined}
                    rangeSelected={!!normalizedRange&&selectableIndex>=normalizedRange.start&&selectableIndex<=normalizedRange.end} /> : null;
                }}</ThreadPrimitive.Messages>
                {state.messages.length >= MAX_MESSAGES && <p className="window-note">当前显示 {MAX_MESSAGES} 条消息</p>}
                <div aria-hidden="true" data-last-message={messages.at(-1)?.id} />
              </div>
            </ThreadPrimitive.Viewport>
            {(showLatest || state.windowDirection === 'earlier') && <button className="latest-button" onClick={() => { void latest(); }}>↓ 回到最新消息</button>}
          </div>
          <div className="composer-container">
            {phase !== 'idle' && <div className="main-status" data-active={running}>
              <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">main {activityNames[phase] ?? activityNames.unknown}{state.stream.current?.activity?`。当前活动：${state.stream.current.activity.display_text}`:''}</span>
              <span aria-hidden="true">main {activityNames[phase] ?? activityNames.unknown}</span>
              {state.stream.current?.activity&&<span className="main-activity-line" tabIndex={0} title={state.stream.current.activity.display_text}
                aria-label={`当前活动：${state.stream.current.activity.display_text}`}>{state.stream.current.activity.display_text}</span>}
              {running && state.stream.current && <PhaseAge since={state.stream.current.created_at} />}
              {state.stream.current?.trace&&<MainTrace trace={state.stream.current.trace}/>}
            </div>}
            <form className="composer" onSubmit={event => { void send(event); }}>
              {state.draftSnapshotCandidate?<div className="composer-reading draft" role="group" aria-label="下一条消息的一次性草稿快照"><Icon name="doc"/><span className="reading-title">草稿快照 · 仅下一条</span><span>{state.unsettledSend?'frozen':'armed'}</span><button className="reading-remove" type="button" disabled={!!state.unsettledSend} aria-label="移除草稿快照" onClick={client.disarmDraftSnapshot}>×</button></div>:context&&state.readingReferenceEnabled?<div className="composer-reading" role="group" aria-label="本条消息的固定阅读版本"><Icon name="doc"/><span className="reading-title" title={context.title}>{context.title}</span><span>{state.document?'r':'v'}{state.activeSelection?.exactRevision??context.revision}</span><button className="reading-remove" type="button" aria-label="移除本条消息的固定阅读版本" onClick={client.removeReadingSelection}>×</button></div>:context?<button className="reading-restore" type="button" onClick={client.includeReadingSelection}>添加当前 exact {state.document?'revision':'artifact version'}</button>:null}
              <DraftAttachments files={state.attachmentFiles} locked={privatePending} onRemove={client.removeAttachment}/>
              <div className="composer-input-row">
                <input ref={chooser} type="file" multiple accept={WEB_INPUT_ACCEPT} hidden onChange={event=>{
                  addFiles(Array.from(event.currentTarget.files??[]));event.currentTarget.value='';
                }}/>
                <button className="input-add" type="button" aria-label="添加附件" aria-disabled={!state.attachmentsEnabled||privatePending||state.restoreBlocked}
                  title={state.attachmentsEnabled?'添加图片或文档':'当前未连接到可受理附件的 Bernard 服务'} onClick={()=>{
                    if(state.attachmentsEnabled&&!privatePending&&!state.restoreBlocked)chooser.current?.click();
                  }}>＋</button>
                <label className="sr-only" htmlFor="message-input">给 Bernard 发消息</label>
                <textarea ref={input} id="message-input" value={state.draft} rows={2} readOnly={privatePending}
                  placeholder="和 main 继续聊…" autoComplete="off" maxLength={MAX_INPUT_LENGTH}
                  onPaste={event=>{
                    const images=Array.from(event.clipboardData.files).filter(file=>file.type.startsWith('image/'));
                    if(!images.length)return;
                    if(!event.clipboardData.types.includes('text/plain'))event.preventDefault();
                    addFiles(images);
                  }}
                  onChange={event => client.setDraft(event.target.value)} onCompositionStart={() => { composing.current = true; }}
                  onCompositionEnd={() => { composing.current = false; }} onKeyDown={event => {
                    if (composing.current || !shouldSubmitOnEnter(event.nativeEvent)) return;
                    event.preventDefault(); void send();
                  }} />
                <div className="composer-actions">{cancelId && <button type="button" className="stop-button" disabled={state.cancelling}
                  aria-label="停止本次执行" onClick={() => { void client.cancelRun(cancelId); }}>{state.cancelling ? '停止中…' : '停止'}</button>}
                  <button className="send-button" type="submit" disabled={!canSend} aria-label="发送消息"
                    title={sendTitle}>{state.posting ? '…' : '↑'}</button></div>
              </div>
            </form>
            {state.attachmentError&&<div className="input-attachment-notice" role="status">{state.attachmentError}
              {privatePending&&state.attachmentMissing&&!state.restoreBlocked&&(hasFiles?<button className="text-button" disabled={!online||!state.attachmentsEnabled||state.posting}
                onClick={()=>{void client.retryInput();}}>用原编号重试</button>:<button className="text-button" onClick={client.forgetUnconfirmedInput}>不再追踪此编号</button>)}</div>}
            {state.unsettledSend&&<div className="input-attachment-notice" role="alert">消息 …{state.unsettledSend.requestId.slice(-8)} · {state.unsettledSend.dispatchPhase}/{state.unsettledSend.receiptStatus}<button className="text-button" onClick={()=>void client.queryMessageRequest(state.unsettledSend!.requestId)}>查询</button><button className="text-button" onClick={()=>void client.queryMessageRequest(state.unsettledSend!.requestId,{retry:true})}>同 requestId 重试</button></div>}
            <div className="composer-note"><span>{!state.storageAvailable ? '浏览器未允许保存草稿，刷新前请留意未发送内容。'
              : privatePending?'确认受理前保留原编号，不会自动重传附件。': unknown ? '连接恢复后会继续发送，草稿已保留。' : state.network === 'offline' ? '离线时可以继续编辑，联网后再发送。' : 'Enter 发送 · Shift + Enter 换行'}</span>
              {state.draft.length > MAX_INPUT_LENGTH * .8 && <span>{state.draft.length} / {MAX_INPUT_LENGTH}</span>}</div>
          </div>
        </section>
        {state.readerOpen && <div className="panel-splitter" role="separator" aria-label="调整对话与方案宽度" aria-orientation="vertical"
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
        <ArtifactReader state={state} client={client} libraryOpen={libraryOpen&&state.readerOpen} setLibraryOpen={setLibraryOpen}
          closeReader={commitCloseReader} onNavigationGuardChange={registerNavigationGuard} />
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
    if (state.readerOpen) {
      if (state.artifact) {
        next = `/artifacts/${encodeURIComponent(state.artifact.id)}?revision=${state.artifact.revision}`;
        pinnedLocation.current = true;
      } else if (artifactReference(`${window.location.pathname}${window.location.search}`)) {
        pinnedLocation.current = true;
      }
    } else if (pinnedLocation.current) {
      next = '/';
      pinnedLocation.current = false;
    }
    if (next && next !== `${window.location.pathname}${window.location.search}`)
      window.history.replaceState(window.history.state, '', next);
  }, [state.auth, state.readerOpen, state.artifact]);
  useEffect(() => {
    const token = consumeStartupToken(window.location, window.history);
    void client.start(token);
    const resume = () => { if (document.visibilityState !== 'hidden') void client.resume(); };
    const offline = () => client.offline();
    const pagehide = () => {
      pinnedLocation.current = false;
      flushSync(() => client.hideArtifactData());
    };
    const pageshow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      void client.resume().then(() => {
        const reference = artifactReference(`${window.location.pathname}${window.location.search}`);
        if (reference && client.getSnapshot().auth === 'ready' && !client.getSnapshot().readerOpen)
          void client.openArtifact(reference.id, reference.revision);
      });
    };
    window.addEventListener('focus', resume); window.addEventListener('online', resume); window.addEventListener('offline', offline);
    window.addEventListener('pagehide',pagehide);
    window.addEventListener('pageshow',pageshow);
    document.addEventListener('visibilitychange', resume);
    return () => {
      client.stop(); window.removeEventListener('focus', resume); window.removeEventListener('online', resume);
      window.removeEventListener('pagehide',pagehide);
      window.removeEventListener('pageshow',pageshow);
      window.removeEventListener('offline', offline); document.removeEventListener('visibilitychange', resume);
    };
  }, [client]);
  if (state.auth === 'required') return <Login state={state} client={client} />;
  if (state.auth === 'checking') return <main className="loading-page"><h1>Bernard</h1><p role="status">{state.error || '正在连接…'}</p>
    {state.error && <button className="text-button" onClick={() => { void client.resume(); }}>重新连接</button>}</main>;
  return <Chat state={state} client={client} />;
}
