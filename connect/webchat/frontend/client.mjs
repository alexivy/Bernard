import {emptyStream,reduceStream,cleanExecution} from './stream.mjs';
/** The browser owns a bounded view; only its draft and unconfirmed inputs survive a reload. */
export const PAGE_SIZE = 50;
export const MAX_MESSAGES = 300;
export const MAX_INPUT_LENGTH = 20000;
export const STORAGE_KEY = 'bernard-webchat-outbox-v1';

/** Consume a launch credential before starting any request; never persist it or leave it in the URL. */
export function consumeStartupToken(location, history) {
  const fragment = new URLSearchParams(location.hash.replace(/^#/, ''));
  if (!fragment.has('token')) return undefined;
  const token = fragment.get('token')?.trim();
  fragment.delete('token');
  const remaining = fragment.toString();
  history.replaceState(history.state, '', `${location.pathname}${location.search}${remaining ? `#${remaining}` : ''}`);
  return token || undefined;
}

export class ChatApiError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = 'ChatApiError';
    this.status = status;
  }
}

export function shouldSubmitOnEnter(event) {
  return event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.altKey
    && !event.metaKey && !event.isComposing && event.keyCode !== 229;
}

function validMessage(value) {
  return value && typeof value.id === 'string' && value.id.length > 0
    && (value.role === 'user' || value.role === 'assistant')
    && typeof value.text === 'string' && typeof value.createdAt === 'string';
}

function cleanReadingContext(value) {
  if (!value || typeof value.artifactId !== 'string' || value.artifactId.length > 160
    || !Number.isSafeInteger(value.revision) || value.revision < 1) return undefined;
  return { artifactId: value.artifactId, revision: value.revision,
    ...(typeof value.title === 'string' ? { title: value.title.slice(0, 300) } : {}),
    ...(typeof value.workId === 'string' ? { workId: value.workId.slice(0, 300) } : {}) };
}

function contextKey(value) {
  return value ? `${value.artifactId}@${value.revision}` : '';
}

function cleanArtifact(value, withContent = false) {
  const html = value?.format === 'html';
  if (!value || typeof value.id !== 'string' || typeof value.title !== 'string'
    || typeof value.workId !== 'string' || !Number.isSafeInteger(value.revision) || value.revision < 1
    || (withContent && (html ? !Array.isArray(value.files) || typeof value.entry !== 'string'
      : typeof value.content !== 'string'))) throw new ChatApiError('产物响应格式无效');
  return { id: value.id, title: value.title, workId: value.workId,
    workTitle: typeof value.workTitle === 'string' ? value.workTitle : value.workId,
    revision: value.revision, summary: typeof value.summary === 'string' ? value.summary : '',
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : '',
    ...(html ? {format: 'html', ...(withContent ? { entry: value.entry, fileCount: value.files.length,
      preview: value.preview === 'available' ? 'available' : 'disabled', localPreview: value.localPreview === true } : {})}
      : withContent ? { content: value.content } : {}) };
}

function cleanMessages(values) {
  if (!Array.isArray(values) || !values.every(validMessage)) throw new ChatApiError('消息响应格式无效');
  return values.map(({ id, role, text, createdAt, status, requestId, truncated, readingContext, execution }) => ({
    id, role, text, createdAt,
    ...(cleanExecution(execution) ? { execution: cleanExecution(execution) } : {}),
    ...(typeof status === 'string' ? { status } : {}),
    ...(typeof requestId === 'string' ? { requestId } : {}),
    ...(truncated === true ? { truncated: true } : {}),
    ...(cleanReadingContext(readingContext) ? { readingContext: cleanReadingContext(readingContext) } : {}),
  }));
}

function statusUpdates(values) {
  if (values === undefined) return new Map();
  if (!Array.isArray(values) || values.length > MAX_MESSAGES || !values.every((item) =>
    item && typeof item.id === 'string' && ['queued', 'accepted', 'unknown', 'failed', 'completed', 'cancelled'].includes(item.status))) {
    throw new ChatApiError('消息状态响应格式无效');
  }
  return new Map(values.map((item) => [item.id, item.status]));
}

/** Preserve server ordering and stable references when a polling result has no changes. */
export function mergeMessages(current, incoming, prepend = false) {
  const updates = new Map(incoming.map((message) => [message.id, message]));
  const known = new Set(current.map((message) => message.id));
  const newMessages = [...updates.values()].filter((message) => !known.has(message.id));
  let changed = newMessages.length > 0;
  const existing = current.map((message) => {
    const next = updates.get(message.id);
    if (!next || (['role', 'text', 'createdAt', 'status', 'requestId', 'truncated'].every((key) => message[key] === next[key])
      && JSON.stringify(message.readingContext) === JSON.stringify(next.readingContext)
      && JSON.stringify(message.execution) === JSON.stringify(next.execution))) return message;
    changed = true;
    return next;
  });
  if (!changed) return current;
  return prepend ? [...newMessages, ...existing] : [...existing, ...newMessages];
}

function browserStorage() {
  try { return globalThis.sessionStorage ?? null; } catch { return null; }
}
function readSaved(storage) {
  try {
    const raw = storage?.getItem(STORAGE_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw);
    if (value.version !== 1 || typeof value.draft !== 'string' || value.draft.length > MAX_INPUT_LENGTH
      || !Array.isArray(value.pending) || value.pending.length > 50
      || (value.instanceId !== null && typeof value.instanceId !== 'string')) return null;
    if (!value.pending.every((item) => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(item.id)
      && typeof item.text === 'string' && item.text.length <= MAX_INPUT_LENGTH
      && typeof item.draft === 'string' && typeof item.createdAt === 'string'
      && (item.readingContext === undefined || cleanReadingContext(item.readingContext)))) return null;
    return { ...value, pending: value.pending.map((item) => ({ ...item, status: 'unknown',
      ...(item.readingContext ? { readingContext: cleanReadingContext(item.readingContext) } : {}) })) };
  } catch { return null; }
}

/** Inject fetch/storage/clock/UUID to test recovery without a browser or model. */
export function createChatClient(options = {}) {
  const fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
  const uuid = options.uuid ?? (() => globalThis.crypto.randomUUID());
  const now = options.now ?? (() => new Date().toISOString());
  const isVisible = options.isVisible ?? (() => true);
  const isOnline = options.isOnline ?? (() => true);
  const storage = options.storage === undefined ? browserStorage() : options.storage;
  const saved = readSaved(storage);
  const pollMs = options.pollMs ?? 2500;
  const requestTimeoutMs = options.requestTimeoutMs ?? 15000;
  const listeners = new Set();
  const controllers = new Set();
  const beforeCursors = new Map();
  const artifactCache = new Map();
  let artifactViewVersion = 0, artifactListVersion = 0;
  let requestedArtifact = null;
  let state = {
    artifacts: [], artifactCursor: null, artifactQuery: '', artifactsLoading: false,
    artifact: null, latestArtifact: null, readerOpen: false, artifactLoading: false, artifactError: '', cancelling: false,
    stream:emptyStream(), auth: 'checking', messages: [], draft: saved?.draft ?? '', cursor: null, beforeCursor: null,
    hasMore: false, loading: false, loadingEarlier: false, posting: false,
    connection: null, network: 'connecting', error: '', pending: saved?.pending ?? [],
    windowDirection: 'latest', instanceId: null, outboxInstanceId: saved?.instanceId ?? null,
    requiresLogin: saved?.requiresLogin === true, restoreBlocked: false, storageAvailable: Boolean(storage),
  };
  let source,streamTimer;
  const eventSource=options.eventSource??(globalThis.EventSource?(url=>new globalThis.EventSource(url)):null);
  function closeStream(){clearTimeout(streamTimer);source?.close();source=undefined;}
  function openStream(){
    if(source||!eventSource||stopped||state.auth!=='ready'||!isOnline())return;
    const runEpoch=epoch,current=eventSource('/api/events');source=current;
    current.addEventListener('main',event=>{
      if(stopped||source!==current||runEpoch!==epoch)return;
      let frame;try{frame=JSON.parse(event.data);}catch{closeStream();emit({stream:emptyStream()});return;}
      const stream = reduceStream(state.stream, frame);
      const run = stream.current;
      const execution = run && ['approved', 'suppressed', 'failed', 'cancelled'].includes(run.state)
        ? cleanExecution({ id: run.execution_id, runtimeEpoch: stream.epoch, state: run.state, tools: run.tools ?? [], progress: run.progress }) : undefined;
      emit({ stream, ...(execution ? { messages: state.messages.map(message => message.requestId === execution.id || message.id === execution.id
        ? { ...message, execution } : message) } : {}) });
      if(frame.event==='reply.commit')void sync();
      if(!stream.epoch&&frame.event!=='stream.unavailable'){closeStream();streamTimer=setTimeout(openStream,2500);}
    });
    current.onerror=()=>{if(source!==current)return;closeStream();emit({stream:emptyStream()});
      if(!stopped&&state.auth==='ready')streamTimer=setTimeout(openStream,2500);};
  }
  let timer;
  let stopped = false;
  let epoch = 0;
  let syncing = null;
  let authenticating = null;
  let authKind = null;
  let authVersion = 0;
  let syncVersion = 0;
  let viewVersion = 0;
  let historyVersion = 0;
  let flushing = null;
  let hasAuthenticated = false;

  function persist() {
    if (!storage) return;
    try {
      if (!state.draft && !state.pending.length) storage.removeItem(STORAGE_KEY);
      else storage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, draft: state.draft,
        pending: state.pending, instanceId: state.outboxInstanceId ?? state.instanceId,
        requiresLogin: state.requiresLogin }));
    } catch { state = { ...state, storageAvailable: false }; }
  }
  const emit = (patch) => {
    state = { ...state, ...patch };
    if (['draft', 'pending', 'instanceId', 'outboxInstanceId', 'requiresLogin'].some((key) => Object.hasOwn(patch, key))) persist();
    for (const listener of listeners) listener();
  };
  const clearTimer = () => { clearTimeout(timer); timer = undefined; };
  const schedule = () => {
    clearTimer();
    if (!stopped && state.auth === 'ready' && authKind !== 'login' && isVisible() && isOnline()) {
      timer = setTimeout(() => { void sync(); }, pollMs);
    }
  };
  const request = async (url, init = {}) => {
    const controller = new AbortController();
    controllers.add(controller);
    const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);
    try {
      const response = await fetcher(url, {
        ...init, signal: controller.signal, credentials: 'same-origin', cache: 'no-store',
        headers: { accept: 'application/json', ...init.headers },
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        const detail = typeof body?.error === 'string' ? body.error
          : typeof body?.message === 'string' ? body.message : `请求失败（${response.status}）`;
        throw new ChatApiError(detail, response.status);
      }
      if (!body || typeof body !== 'object') throw new ChatApiError('服务响应格式无效');
      return body;
    } finally {
      clearTimeout(timeout);
      controllers.delete(controller);
    }
  };
  const fail = (error, context = 'session') => {
    if (error?.status === 401) {
      epoch++;closeStream();
      for (const controller of controllers) controller.abort();
      clearTimer();
      beforeCursors.clear();
      artifactCache.clear(); requestedArtifact = null; artifactViewVersion++; artifactListVersion++;
      emit({ artifacts: [], artifactCursor: null, artifact: null, latestArtifact: null, readerOpen: false,
        artifactLoading: false, artifactsLoading: false, artifactError: '',
        stream:emptyStream(),auth: 'required', messages: [], cursor: null, beforeCursor: null, connection: null,
        hasMore: false, network: 'disconnected',
        requiresLogin: state.requiresLogin || hasAuthenticated || state.pending.length > 0,
        error: context === 'login' ? error.message || '访问码不正确，请重新输入。'
          : hasAuthenticated ? '登录已失效，请重新连接。' : '' });
    } else {
      closeStream();
      emit({ stream:emptyStream(),network: isOnline() ? 'disconnected' : 'offline',
        error: error instanceof TypeError || error?.name === 'AbortError'
          ? '暂时无法连接 Webchat 服务，请确认服务仍在运行。'
          : error instanceof Error ? error.message : '暂时无法连接服务' });
      if(!stopped&&state.auth==='ready'&&isOnline())streamTimer=setTimeout(openStream,2500);
    }
  };
  const reconcile = (incoming) => {
    const ids = new Set(incoming.flatMap((message) => [message.id, message.requestId].filter(Boolean)));
    const confirmed = state.pending.filter((item) => ids.has(item.id));
    const draft = confirmed.some((item) => item.draft === state.draft) ? '' : state.draft;
    return { pending: state.pending.filter((item) => !ids.has(item.id)), draft };
  };
  const page = (data, { earlier = false, reset = false } = {}) => {
    const incoming = cleanMessages(data.messages);
    const statuses = statusUpdates(data.statuses);
    if (reset) beforeCursors.clear();
    if (incoming.length && typeof data.beforeCursor === 'string') beforeCursors.set(incoming[0].id, data.beforeCursor);
    const pendingUpdate = state.restoreBlocked ? { pending: state.pending, draft: state.draft } : reconcile(incoming);
    let messages = reset ? incoming : mergeMessages(state.messages, incoming, earlier);
    if (!state.restoreBlocked) messages = mergeMessages(messages,
      pendingUpdate.pending.map((item) => ({ id: item.id, role: 'user', text: item.text, createdAt: item.createdAt,
        status: item.status, ...(item.readingContext ? { readingContext: item.readingContext } : {}) })));
    if (statuses.size) {
      const updated = messages.map((message) => message.role === 'user' && statuses.has(message.id)
        && statuses.get(message.id) !== message.status ? { ...message, status: statuses.get(message.id) } : message);
      if (updated.some((message, index) => message !== messages[index])) messages = updated;
    }
    const trimmed = messages.length > MAX_MESSAGES;
    if (trimmed) {
      if (earlier) messages = messages.slice(0, MAX_MESSAGES);
      else {
        // Drop a whole page boundary; never manufacture an opaque cursor from a UUID.
        let start = messages.length - MAX_MESSAGES;
        while (start < messages.length - 1 && !beforeCursors.has(messages[start].id)) start++;
        messages = messages.slice(start);
      }
    }
    const retained = new Set(messages.map((message) => message.id));
    for (const id of beforeCursors.keys()) if (!retained.has(id)) beforeCursors.delete(id);
    emit({ ...pendingUpdate, messages, connection: data.connection ?? state.connection, network: 'connected', error: '',
      ...(earlier ? { beforeCursor: data.beforeCursor ?? null, hasMore: Boolean(data.hasMore), windowDirection: 'earlier' }
        : { cursor: typeof data.cursor === 'string' ? data.cursor : state.cursor,
          ...(reset || trimmed ? { beforeCursor: trimmed ? beforeCursors.get(messages[0]?.id) ?? null : data.beforeCursor ?? null,
            hasMore: trimmed || Boolean(data.hasMore), windowDirection: 'latest' } : {}) }),
    });
    return data.hasMore === true;
  };
  async function sync({ reset = false } = {}) {
    if (reset) {
      viewVersion++;
      historyVersion++;
      if (state.loadingEarlier) emit({ loadingEarlier: false });
    }
    if (syncing) {
      await syncing;
      if (reset) return sync({ reset: true });
      return;
    }
    if (stopped || state.auth !== 'ready' || !isOnline()) {
      if (!isOnline()) emit({ network: 'offline' });
      return;
    }
    const runEpoch = epoch;
    const runView = viewVersion;
    const version = ++syncVersion;
    clearTimer();
    syncing = (async () => {
      if (reset || state.cursor === null) emit({ loading: true });
      try {
        // Historical pages keep their message window, but still refresh the
        // backend status that enables sending and notices expired sessions.
        if (!reset && state.windowDirection === 'earlier') {
          const data = await request('/api/health');
          if (!stopped && epoch === runEpoch && viewVersion === runView) emit({ connection: data.connection ?? state.connection, network: 'connected', error: '' });
          return;
        }
        let remaining = 5;
        let again;
        do {
          const query = new URLSearchParams({ limit: String(PAGE_SIZE) });
          if (!reset && state.cursor) query.set('after', state.cursor);
          const previous = state.cursor;
          const data = await request(`/api/messages?${query}`);
          if (stopped || epoch !== runEpoch || viewVersion !== runView || (!reset && state.windowDirection === 'earlier')) return;
          again = page(data, { reset });
          if (reset || previous === null || state.cursor === previous) again = false;
          reset = false;
        } while (again && --remaining > 0);
      } catch (error) {
        if (!stopped && epoch === runEpoch && viewVersion === runView) fail(error);
      } finally {
        if (!stopped && epoch === runEpoch) emit({ loading: false });
        if (syncVersion === version) {
          syncing = null;
          await flushPending();
          schedule();
        }
      }
    })();
    return syncing;
  }
  function acceptSession(data, explicitLogin = false) {
    if (data.authenticated !== true) { emit({ auth: 'required', network: 'disconnected' }); return false; }
    if (state.requiresLogin && !explicitLogin) { emit({ auth: 'required', network: 'disconnected' }); return false; }
    const instanceId = typeof data.instanceId === 'string' && data.instanceId ? data.instanceId : null;
    const restoreBlocked = state.pending.length > 0 && (!instanceId || state.outboxInstanceId !== instanceId);
    hasAuthenticated = true;
    emit({ auth: 'ready', error: '', instanceId, restoreBlocked,
      ...(explicitLogin ? { requiresLogin: false } : {}),
      ...(!state.pending.length ? { outboxInstanceId: instanceId } : {}),
    });
    openStream();
    return true;
  }
  async function checkSession() {
    if (authenticating) return authenticating;
    const runEpoch = epoch;
    const version = ++authVersion;
    authKind = 'session';
    authenticating = (async () => {
      try {
        const data = await request('/api/session');
        if (stopped || epoch !== runEpoch || !acceptSession(data)) return;
        await sync({ reset: true });
      } catch (error) {
        if (!stopped && epoch === runEpoch) fail(error);
      } finally { if (authVersion === version) { authenticating = null; authKind = null; } }
    })();
    return authenticating;
  }
  async function login(token) {
    if (authenticating && authKind === 'login') { await authenticating; return state.auth === 'ready'; }
    // A user-supplied credential takes priority over an old cookie check or poll.
    epoch++;closeStream();emit({stream:emptyStream()});
    syncVersion++;
    syncing = null;
    for (const controller of controllers) controller.abort();
    clearTimer();
    const runEpoch = epoch;
    const version = ++authVersion;
    authKind = 'login';
    authenticating = (async () => {
      try {
        await request('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
        const data = await request('/api/session');
        if (stopped || epoch !== runEpoch || !acceptSession(data, true)) return false;
        await sync({ reset: true });
        return state.auth === 'ready';
      } catch (error) { if (!stopped && epoch === runEpoch) fail(error, 'login'); return false; }
      finally { if (authVersion === version) { authenticating = null; authKind = null; schedule(); } }
    })();
    return authenticating;
  }
  async function postPending(item) {
    const runEpoch = epoch;
    emit({ posting: true, pending: state.pending.map((entry) => entry.id === item.id ? { ...entry, status: 'submitting' } : entry),
      messages: mergeMessages(state.messages, [{ id: item.id, role: 'user', text: item.text, createdAt: item.createdAt,
        status: 'submitting', ...(item.readingContext ? { readingContext: item.readingContext } : {}) }]) });
    try {
      const data = await request('/api/messages', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: item.id, text: item.text,
          ...(item.readingContext ? { readingContext: { artifactId: item.readingContext.artifactId, revision: item.readingContext.revision } } : {}) }),
      });
      if (stopped || epoch !== runEpoch) return false;
      if (!validMessage(data.message) || data.message.id !== item.id) throw new ChatApiError('服务未返回可核对的受理记录');
      const accepted = cleanMessages([data.message])[0];
      emit({ messages: mergeMessages(state.messages, [accepted]), draft: state.draft === item.draft ? '' : state.draft,
        pending: state.pending.filter((entry) => entry.id !== item.id), network: 'connected', error: '' });
      return true;
    } catch (error) {
      if (stopped || epoch !== runEpoch) return false;
      const rejected = error instanceof ChatApiError && [400, 403, 404, 405, 409, 413, 415, 422, 429].includes(error.status);
      emit({ messages: state.messages.map((message) => message.id === item.id
        ? { ...message, status: rejected ? 'rejected' : 'unknown' } : message),
        pending: state.pending.map((entry) => entry.id === item.id ? { ...entry, status: 'unknown' } : entry)
          .filter((entry) => !rejected || entry.id !== item.id),
        error: rejected ? error.message : '连接恢复后将继续发送这条消息。',
      });
      if (error?.status === 401) fail(error);
      else if (!rejected) emit({ network: isOnline() ? 'disconnected' : 'offline' });
      return false;
    } finally { if (!stopped) emit({ posting: false }); }
  }
  async function flushPending() {
    if (flushing) return flushing;
    if (stopped || state.auth !== 'ready' || state.requiresLogin || state.restoreBlocked || !isOnline()
      || !state.instanceId || state.outboxInstanceId !== state.instanceId || !state.pending.length) return;
    flushing = (async () => {
      // Every attempt uses the stored UUID. The broker owns durable deduplication.
      for (const item of [...state.pending]) {
        if (stopped || state.auth !== 'ready' || !isOnline()) break;
        if (!state.pending.some((entry) => entry.id === item.id)) continue;
        if (!await postPending(item)) break;
      }
    })();
    try { await flushing; } finally { flushing = null; }
  }
  function readingSnapshot() {
    const artifact = state.readerOpen && state.artifact;
    return artifact ? { artifactId: artifact.id, revision: artifact.revision, title: artifact.title, workId: artifact.workId } : undefined;
  }
  async function submit(text = state.draft, context = readingSnapshot(), preserveDraft = false) {
    const value = text.trim();
    const readingContext = cleanReadingContext(context);
    if (state.auth !== 'ready' || state.posting || state.restoreBlocked) return false;
    if (!value) return false;
    if (value.length > MAX_INPUT_LENGTH) { emit({ error: `消息不能超过 ${MAX_INPUT_LENGTH} 字符。` }); return false; }
    if (!state.instanceId) { emit({ error: '服务未提供实例标识，请刷新连接。' }); return false; }
    const existing = state.pending.find((item) => item.text === value && contextKey(item.readingContext) === contextKey(readingContext));
    const item = existing ?? { id: uuid(), text: value, draft: preserveDraft ? '' : state.draft, createdAt: now(), status: 'unknown',
      ...(readingContext ? { readingContext } : {}) };
    if (!existing) emit({ pending: [...state.pending, item], outboxInstanceId: state.instanceId,
      messages: mergeMessages(state.messages, [{ id: item.id, role: 'user', text: value, createdAt: item.createdAt,
        status: 'unknown', ...(readingContext ? { readingContext } : {}) }]), error: '' });
    if (!isOnline()) { emit({ network: 'offline', error: '联网后将继续发送，草稿已保留。' }); return false; }
    await flushPending();
    schedule();
    return !state.pending.some((entry) => entry.id === item.id)
      && state.messages.find((message) => message.id === item.id)?.status !== 'rejected';
  }
  async function loadArtifacts({ query = state.artifactQuery, more = false } = {}) {
    if (stopped || state.auth !== 'ready' || !isOnline() || (more && !state.artifactCursor)) return;
    const version = ++artifactListVersion, runEpoch = epoch;
    const changedQuery = query !== state.artifactQuery;
    emit({ artifactsLoading: true, artifactQuery: query,
      ...(changedQuery ? { artifacts: [], artifactCursor: null } : {}) });
    try {
      const params = new URLSearchParams({ limit: '30' });
      if (query) params.set('q', query.slice(0, 200));
      if (more && state.artifactCursor) params.set('cursor', state.artifactCursor);
      const data = await request(`/api/artifacts?${params}`);
      if (stopped || epoch !== runEpoch || version !== artifactListVersion) return;
      if (!Array.isArray(data.artifacts)) throw new ChatApiError('产物目录响应格式无效');
      const incoming = data.artifacts.map(value => cleanArtifact(value));
      const seen = new Set(incoming.map(item => item.id));
      const artifacts = more ? [...state.artifacts.filter(item => !seen.has(item.id)), ...incoming] : incoming;
      emit({ artifacts, artifactCursor: typeof data.nextCursor === 'string' ? data.nextCursor : null, artifactError: '' });
      const selected = state.artifact;
      if (selected) {
        const latest = incoming.find(item => item.id === selected.id);
        if (latest) emit({ latestArtifact: latest });
        else {
          const result = await request(`/api/artifacts/${encodeURIComponent(selected.id)}`);
          if (!stopped && epoch === runEpoch && state.artifact?.id === selected.id)
            emit({ latestArtifact: cleanArtifact(result.artifact) });
        }
      }
    } catch (error) {
      if (!stopped && epoch === runEpoch && version === artifactListVersion) {
        if (error?.status === 401) fail(error);
        else emit({ artifactError: error?.message || '暂时无法读取产物目录。' });
      }
    } finally {
      if (!stopped && epoch === runEpoch && version === artifactListVersion) emit({ artifactsLoading: false });
    }
  }
  async function openArtifact(id, revision, refresh = false) {
    if (state.auth !== 'ready') return;
    requestedArtifact = { id, revision };
    const version = ++artifactViewVersion, runEpoch = epoch;
    const cached = artifactCache.get(id);
    if (!refresh && cached && (revision === undefined || cached.revision === revision)) {
      emit({ readerOpen: true, artifact: cached, artifactLoading: false, artifactError: '',
        latestArtifact: state.artifacts.find(item => item.id === id) ?? cached });
      return;
    }
    emit({ readerOpen: true, artifactLoading: true, artifactError: '',
      ...(refresh ? {} : { artifact: null, latestArtifact: null }) });
    try {
      const query = revision === undefined ? '' : `?revision=${revision}`;
      const data = await request(`/api/artifacts/${encodeURIComponent(id)}${query}`);
      const artifact = cleanArtifact(data.artifact, true);
      if (artifact.id !== id || (revision !== undefined && artifact.revision !== revision)) throw new ChatApiError('产物版本不匹配');
      if (stopped || epoch !== runEpoch || artifactViewVersion !== version) return;
      requestedArtifact = { id, revision: artifact.revision };
      artifactCache.delete(id); artifactCache.set(id, artifact);
      if (artifactCache.size > 20) artifactCache.delete(artifactCache.keys().next().value);
      const known = state.artifacts.find(item => item.id === id);
      emit({ artifact, latestArtifact: known && known.revision > artifact.revision ? known : artifact });
    } catch (error) {
      if (!stopped && epoch === runEpoch && artifactViewVersion === version) {
        if (error?.status === 401) fail(error);
        else emit({ artifactError: error?.message || '暂时无法读取产物。' });
      }
    } finally {
      if (!stopped && epoch === runEpoch && artifactViewVersion === version) emit({ artifactLoading: false });
    }
  }
  async function cancelRun(requestId) {
    if (state.cancelling || state.auth !== 'ready') return false;
    const runEpoch = epoch, current = state.stream.current;
    emit({ cancelling: true });
    try {
      await request(`/api/requests/${encodeURIComponent(requestId)}/cancel`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...(current?.request_id === requestId
          ? { executionId: current.execution_id, runtimeEpoch: state.stream.epoch } : {}) }),
      });
      if (!stopped && epoch === runEpoch) await sync();
      return true;
    } catch (error) {
      if (!stopped && epoch === runEpoch) {
        if (error?.status === 401) fail(error);
        else emit({ error: error?.message || '停止请求未成功，请检查当前状态。' });
      }
      return false;
    } finally { if (!stopped && epoch === runEpoch) emit({ cancelling: false }); }
  }
  return {
    getSnapshot: () => state,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    setDraft(draft) { emit({ draft }); },
    async start(token) {
      stopped = false;
      if (typeof token === 'string' && token.trim()) await login(token.trim());
      else await checkSession();
    },
    stop() { closeStream();stopped = true;emit({stream:emptyStream()}); epoch++; clearTimer(); for (const controller of controllers) controller.abort(); },
    async resume() {
      if (stopped) return;
      if (authenticating) { await authenticating; return; }
      if (state.auth !== 'ready') await checkSession();
      else { openStream();await sync(); await flushPending(); schedule(); }
    },
    offline() { closeStream();clearTimer(); emit({stream:emptyStream(), network: 'offline' }); },
    sync, submit, login, loadArtifacts, openArtifact, cancelRun,
    readingSnapshot,
    showArtifacts() { emit({ readerOpen: true }); },
    async prepareArtifactPreview(id, revision, mode) {
      const data = await request(`/api/artifacts/${encodeURIComponent(id)}/preview?revision=${revision}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ acknowledgePublic: true, mode }),
      });
      const action = new URL(data.action);
      if (!/^[0-9a-f]{40}$/.test(data.id) || !/^[0-9a-f]{64}$/.test(data.code) || !Number.isSafeInteger(data.expires)
        || action.protocol !== 'https:' || !action.hostname.startsWith(data.id + '.') || action.pathname !== '/_bernard_preview/launch'
        || action.username || action.password || action.search || action.hash) throw new ChatApiError('预览许可响应格式无效');
      return { id: data.id, code: data.code, action: action.href, expires: data.expires };
    },
    async artifactPreviewStatus(id, revision, grant) {
      return request(`/api/artifacts/${encodeURIComponent(id)}/preview/${encodeURIComponent(grant)}?revision=${revision}`);
    },
    closeArtifact() { artifactViewVersion++; emit({ readerOpen: false, artifactLoading: false }); },
    async retryArtifact() {
      if (requestedArtifact) await openArtifact(requestedArtifact.id, requestedArtifact.revision, true);
      else await loadArtifacts();
    },
    async refreshArtifact() {
      if (state.artifact) await openArtifact(state.artifact.id, state.latestArtifact?.revision, true);
    },
    async retry(message) {
      if (message.role !== 'user' || !['failed', 'error', 'rejected'].includes(message.status)) return false;
      return submit(message.text, message.readingContext ?? null, true);
    },
    async loadEarlier() {
      if (!state.hasMore || state.loadingEarlier || state.auth !== 'ready' || !state.beforeCursor) return;
      emit({ loadingEarlier: true });
      const runEpoch = epoch;
      const runView = ++viewVersion;
      const version = ++historyVersion;
      try {
        const query = new URLSearchParams({ before: state.beforeCursor, limit: String(PAGE_SIZE) });
        const data = await request(`/api/messages?${query}`);
        if (!stopped && epoch === runEpoch && viewVersion === runView) page(data, { earlier: true });
      } catch (error) { if (!stopped && epoch === runEpoch && viewVersion === runView) fail(error); }
      finally { if (!stopped && epoch === runEpoch && historyVersion === version) emit({ loadingEarlier: false }); }
    },
    async latest() { await sync({ reset: true }); },
    discardOtherInstanceOutbox() {
      if (!state.restoreBlocked) return;
      emit({ pending: [], restoreBlocked: false, outboxInstanceId: state.instanceId, error: '' });
    },
  };
}
