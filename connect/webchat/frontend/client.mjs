import {emptyStream,reduceStream,cleanExecution} from './stream.mjs';
import {webInputBody} from './attachment-wire.mjs';
import {DEFAULT_INSTANCE_NAME} from '../../lib/instance-name-value.mjs';
/** The browser owns a bounded view; only its draft and unconfirmed inputs survive a reload. */
export const PAGE_SIZE = 50;
export const MAX_MESSAGES = 300;
export const MAX_INPUT_LENGTH = 20000;
export const STORAGE_KEY = 'bernard-webchat-outbox-v1';
export const WEB_INPUT_ACCEPT = '.png,.jpg,.jpeg,.txt,.md,.markdown,.csv,image/png,image/jpeg';
const ATTACHMENT_MIMES=new Set(['image/png','image/jpeg','text/plain','text/markdown','text/csv']);
const MiB=1024*1024;
const imageFile=file=>/\.(png|jpe?g)$/i.test(file.name)||file.type==='image/png'||file.type==='image/jpeg';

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

const stoppablePhases = new Set(['queued', 'processing', 'preparing', 'model_wait', 'model_working',
  'tool', 'retrying', 'compacting', 'writing_reply']);

/** Only a synchronized live view can describe main or target an owner cancellation. */
export function mainStatus(state) {
  const current = state.stream.current;
  if (state.auth !== 'ready' || state.network !== 'connected'
    || state.connection?.connected !== true || ['unavailable', 'reconnecting'].includes(state.connection.status)
    || !state.stream.epoch || current?.activity_visible === false) return { phase: 'unknown', cancelId: null };
  return { phase: current?.state ?? 'idle', cancelId: current && state.windowDirection==='latest' && !state.loadingEarlier && stoppablePhases.has(current.state) ? current.request_id : null };
}

function validMessage(value) {
  return value && typeof value.id === 'string' && value.id.length > 0
    && (value.role === 'user' || value.role === 'assistant')
    && typeof value.text === 'string' && typeof value.createdAt === 'string';
}

function cleanReadingContext(value) {
  if(!value||typeof value!=='object')return undefined;
  if((value.kind===undefined||value.kind==='artifact')&&typeof value.artifactId==='string'&&value.artifactId.length<=160&&Number.isSafeInteger(value.revision)&&value.revision>0)
    return {kind:'artifact',artifactId:value.artifactId,revision:value.revision,viewMode:'reading',...(typeof value.title==='string'?{title:value.title.slice(0,300)}:{}),...(typeof value.workId==='string'?{workId:value.workId.slice(0,300)}:{})};
  if(value.kind==='document'&&typeof value.documentId==='string'&&value.documentId.length<=160&&Number.isSafeInteger(value.revision)&&value.revision>0&&value.viewMode==='reading')
    return {kind:'document',documentId:value.documentId,revision:value.revision,viewMode:'reading',...(typeof value.title==='string'?{title:value.title.slice(0,300)}:{})};
  return undefined;
}
function cleanSelection(value){
 if(!value||typeof value!=='object')return undefined;
 if(value.kind==='artifact'&&typeof value.artifactId==='string'&&Number.isSafeInteger(value.revision)&&value.revision>0&&value.viewMode==='reading')return {kind:'artifact',artifactId:value.artifactId,revision:value.revision,viewMode:'reading'};
 if(value.kind==='document'&&typeof value.documentId==='string'&&Number.isSafeInteger(value.revision)&&value.revision>0&&value.viewMode==='reading')return {kind:'document',documentId:value.documentId,revision:value.revision,viewMode:'reading'};
}
function contextKey(value) {
  if(!value)return '';
  if(value.kind==='document')return `document:${value.documentId}@${value.revision}`;
  return `artifact:${value.artifactId}@${value.revision}`;
}

function cleanArtifact(value, withContent = false) {
  const html = value?.format === 'html';
  const unknown = value?.format !== undefined && value.format !== 'markdown' && !html;
  if (!value || typeof value.id !== 'string' || typeof value.title !== 'string'
    || typeof value.workId !== 'string' || !Number.isSafeInteger(value.revision) || value.revision < 1
    || (withContent && (typeof value.selectionToken!=='string'||(html ? !Array.isArray(value.files) || typeof value.entry !== 'string'
      : !unknown && typeof value.content !== 'string')))) throw new ChatApiError('方案响应格式无效');
  return { id: value.id, title: value.title, workId: value.workId,
    workTitle: typeof value.workTitle === 'string' ? value.workTitle : value.workId,
    revision: value.revision, summary: typeof value.summary === 'string' ? value.summary : '',
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : '',...(withContent?{selectionToken:value.selectionToken}:{}),
    ...(html ? {format: 'html', ...(withContent ? { entry: value.entry, fileCount: value.files.length,
      staticBody: value.staticBody, preview: value.preview === 'available' ? 'available' : 'disabled', localPreview: value.localPreview === true } : {})}
      : unknown ? {format:'unknown'} : withContent ? { content: value.content } : {}) };
}

function cleanCatalogItem(value){
 if(!value||!['document','artifact'].includes(value.kind)||typeof value.selectionToken!=='string'||typeof value.title!=='string'||!Number.isSafeInteger(value.revision)||value.revision<1||!['markdown','html'].includes(value.bodyFormat)||typeof value.editable!=='boolean')throw new ChatApiError('文档目录响应格式无效');
 if(value.kind==='document'&&typeof value.documentId!=='string'||value.kind==='artifact'&&typeof value.artifactId!=='string')throw new ChatApiError('文档目录响应格式无效');
 return {kind:value.kind,...(value.kind==='document'?{documentId:value.documentId}:{artifactId:value.artifactId}),revision:value.revision,selectionToken:value.selectionToken,title:value.title,bodyFormat:value.bodyFormat,editable:value.editable,readonlyReason:value.readonlyReason??null,origin:typeof value.origin==='string'?value.origin:value.kind,...(typeof value.summary==='string'?{summary:value.summary}:{}),...(typeof value.workTitle==='string'?{workTitle:value.workTitle}:{})};
}
function cleanDocument(value){
 if(!value||value.kind!=='document'||typeof value.documentId!=='string'||typeof value.selectionToken!=='string'||!Number.isSafeInteger(value.revision)||value.revision<1||!Number.isSafeInteger(value.headRevision)||value.headRevision<1||typeof value.title!=='string'||typeof value.bodyMarkdown!=='string'||value.bodyFormat!=='markdown'||!Array.isArray(value.revisions)||!Array.isArray(value.assets))throw new ChatApiError('文档响应格式无效');
 return {...value,editable:value.editable===true,revisions:value.revisions.filter(item=>Number.isSafeInteger(item?.revision)&&item.revision>0&&typeof item.title==='string'),assets:value.assets.filter(item=>typeof item?.assetId==='string'&&typeof item.displayName==='string'&&typeof item.mimeType==='string')};
}

function cleanMessages(values) {
  if (!Array.isArray(values) || !values.every(validMessage)) throw new ChatApiError('消息响应格式无效');
  return values.map(({ id, role, text, intermediate, createdAt, status, requestId, truncated, readingContext, execution, privateInput, handoffInput, attachments, attachmentFailure }) => ({
    id, role, text, createdAt,...(role==='assistant'&&intermediate===true?{intermediate:true}:{}),
    ...(cleanExecution(execution) ? { execution: cleanExecution(execution) } : {}),
    ...(typeof status === 'string' ? { status } : {}),
    ...(typeof requestId === 'string' ? { requestId } : {}),
    ...(truncated === true ? { truncated: true } : {}),
    ...(cleanReadingContext(readingContext) ? { readingContext: cleanReadingContext(readingContext) } : {}),
    ...(privateInput===true?{privateInput:true}:{}),
    ...(privateInput===true&&handoffInput===true?{handoffInput:true}:{}),
    ...(privateInput===true&&role==='user'&&Array.isArray(attachments)&&attachments.length<=4?{attachments:attachments.flatMap((part,index)=>
      part?.index===index&&typeof part.name==='string'&&part.name.length<=240&&ATTACHMENT_MIMES.has(part.mime)&&Number.isSafeInteger(part.size)&&part.size>0
        ? [{index,name:part.name,mime:part.mime,size:part.size}] : [])}:{}),
    ...(typeof attachmentFailure==='string'?{attachmentFailure:attachmentFailure.slice(0,200)}:{}),
  }));
}

function statusUpdates(values) {
  if (values === undefined) return new Map();
  if (!Array.isArray(values) || values.length > MAX_MESSAGES || !values.every((item) =>
    item && typeof item.id === 'string' && ['queued', 'accepted', 'unknown', 'failed', 'completed', 'cancelled'].includes(item.status))) {
    throw new ChatApiError('消息状态响应格式无效');
  }
  return new Map(values.map(({id,status,attachmentFailure})=>[id,{status,...(typeof attachmentFailure==='string'?{attachmentFailure:attachmentFailure.slice(0,200)}:{})}]));
}

/** Preserve server ordering and stable references when a polling result has no changes. */
export function mergeMessages(current, incoming, prepend = false) {
  const updates = new Map(incoming.map((message) => [message.id, message]));
  const known = new Set(current.map((message) => message.id));
  const newMessages = [...updates.values()].filter((message) => !known.has(message.id));
  let changed = newMessages.length > 0;
  const existing = current.map((message) => {
    const next = updates.get(message.id);
    if (!next || (['role', 'text', 'createdAt', 'status', 'requestId', 'truncated','privateInput','attachmentFailure'].every((key) => message[key] === next[key])
      && JSON.stringify(message.readingContext) === JSON.stringify(next.readingContext)
      && JSON.stringify(message.attachments) === JSON.stringify(next.attachments)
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
    if (!value.pending.every((item) => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(item?.id)
      && typeof item.createdAt === 'string' && (item.privateInput===true || (typeof item.text === 'string' && item.text.length <= MAX_INPUT_LENGTH
      && typeof item.draft === 'string' && typeof item.createdAt === 'string'
      && (item.readingContext === undefined || cleanReadingContext(item.readingContext)))))) return null;
    return { ...value, pending: value.pending.map((item) => item.privateInput===true
      ? {id:item.id,createdAt:item.createdAt,privateInput:true,scope:item.scope,text:'',draft:'',status:'unknown'} : ({ ...item, status: 'unknown',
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
  const artifactPollMs = options.artifactPollMs ?? 4000;
  const requestTimeoutMs = options.requestTimeoutMs ?? 15000;
  const listeners = new Set();
  const controllers = new Set();
  const beforeCursors = new Map();
  const defaultVersions = new Map();
  const inputAttempts=new Set(saved?.pending.filter(item=>item.privateInput).map(item=>item.id));
  let artifactViewVersion = 0, artifactListVersion = 0;
  let requestedArtifact = null;
  let accessArtifact = null; // Keep checking the last verified version while the reader is closed.
  let accessTimer;
  let state = {
    artifacts: [], artifactCursor: null, artifactQuery: '', artifactsLoading: false,
    catalogItems:[],catalogCursor:null,catalogQuery:'',catalogLoading:false,document:null,activeSelection:null,editorSession:null,draftSnapshotCandidate:null,unsettledSend:null,documentReceipt:null,
    artifact: null, latestArtifact: null, readerOpen: false, artifactLoading: false, artifactError: '', cancelling: false,
    readingReferenceEnabled:saved?.readingReferenceEnabled!==false, instanceName:'',
    stream:emptyStream(), auth: 'checking', messages: [], draft: saved?.draft ?? '', cursor: null, beforeCursor: null,
    hasMore: false, loading: false, loadingEarlier: false, posting: false,
    connection: null, network: 'connecting', error: '', pending: saved?.pending ?? [],
    windowDirection: 'latest', instanceId: null, outboxInstanceId: saved?.instanceId ?? null,
    attachmentFiles:[],attachmentsEnabled:false,attachmentError:'',attachmentMissing:false,attachmentScope:null,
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
      emit({ stream });
      if((frame?.event==='reply.commit'||frame?.event==='catalog.changed')&&stream.epoch){
        if(!syncing)void sync();
        else if(!refreshQueued){refreshQueued=true;void syncing.then(()=>{refreshQueued=false;void sync();});}
      }
      if(!stream.epoch&&frame?.event!=='stream.unavailable'){closeStream();streamTimer=setTimeout(openStream,2500);}
    });
    current.onerror=()=>{if(source!==current)return;closeStream();emit({stream:emptyStream()});
      if(!stopped&&state.auth==='ready')streamTimer=setTimeout(openStream,2500);};
  }
  let timer;
  let stopped = false;
  let epoch = 0;
  let syncing = null, refreshQueued = false;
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
      const draft=state.attachmentFiles.length||state.pending.some(item=>item.privateInput)?'':state.draft;
      if (!draft && !state.pending.length && state.readingReferenceEnabled) storage.removeItem(STORAGE_KEY);
      else storage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, draft,
        pending: state.pending.map(item=>item.privateInput?{id:item.id,createdAt:item.createdAt,privateInput:true,scope:item.scope}:item.v10?{id:item.id,createdAt:item.createdAt,text:'',draft:'',status:'unknown',v10:true,frozen:true}:item), instanceId: state.outboxInstanceId ?? state.instanceId,
        requiresLogin: state.requiresLogin, readingReferenceEnabled:state.readingReferenceEnabled }));
    } catch { state = { ...state, storageAvailable: false }; }
  }
  const emit = (patch) => {
    state = { ...state, ...patch };
    if (['draft', 'pending', 'instanceId', 'outboxInstanceId', 'requiresLogin','attachmentFiles','readingReferenceEnabled'].some((key) => Object.hasOwn(patch, key))) persist();
    for (const listener of listeners) listener();
  };
  const clearTimer = () => { clearTimeout(timer); timer = undefined; };
  const schedule = () => {
    clearTimer();
    if (!stopped && state.auth === 'ready' && authKind !== 'login' && isVisible() && isOnline()) {
      timer = setTimeout(() => { void sync(); }, pollMs);
    }
  };
  const request = async (url, init = {}, deadline = requestTimeoutMs) => {
    const controller = new AbortController();
    controllers.add(controller);
    const timeout = setTimeout(() => controller.abort(), deadline);
    try {
      const response = await fetcher(url, {
        ...init, signal: controller.signal, credentials: 'same-origin', cache: 'no-store',
        headers: { accept: 'application/json', ...init.headers },
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        const detail = typeof body?.error === 'string' ? body.error
          : typeof body?.message === 'string' ? body.message : `请求失败（${response.status}）`;
        throw Object.assign(new ChatApiError(detail, response.status),{code:body?.code});
      }
      if (!body || typeof body !== 'object') throw new ChatApiError('服务响应格式无效');
      return body;
    } finally {
      clearTimeout(timeout);
      controllers.delete(controller);
    }
  };
  function clearArtifacts(error='', close=false, selection=null) {
    clearTimeout(accessTimer);
    requestedArtifact = selection;
    accessArtifact = null;
    if (close) defaultVersions.clear();
    artifactViewVersion++;
    artifactListVersion++;
    emit({artifacts:[],artifactCursor:null,catalogItems:close?[]:state.catalogItems,catalogCursor:close?null:state.catalogCursor,document:null,artifact:null,activeSelection:null,editorSession:null,draftSnapshotCandidate:null,latestArtifact:null,
      artifactLoading:false,artifactsLoading:false,catalogLoading:false,artifactError:error,...(close?{readerOpen:false}:{})});
  }
  const fail = (error, context = 'session') => {
    if (error?.status === 401) {
      epoch++;closeStream();
      for (const controller of controllers) controller.abort();
      clearTimer();
      beforeCursors.clear();
      clearArtifacts('',true);
      emit({ instanceName:'',
        stream:emptyStream(),auth: 'required', messages: [], cursor: null, beforeCursor: null, connection: null,
        hasMore: false, network: 'disconnected',
        requiresLogin: state.requiresLogin || hasAuthenticated || state.pending.length > 0,
        error: context === 'login' ? error.message || '访问码不正确，请重新输入。'
          : hasAuthenticated ? '登录已失效，请重新连接。' : '' });
    } else {
      if(error?.code==='WEBCHAT_SOURCE_CHANGED'||error?.code==='WEBCHAT_UNSAFE_SOURCE')clearArtifacts('方案来源已失效。',true);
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
    const confirmed = state.pending.filter((item) => ids.has(item.id)&&(!item.privateInput||incoming.some(message=>message.id===item.id&&message.privateInput&&(message.handoffInput||message.attachments?.length))));
    const confirmedIds=new Set(confirmed.map(item=>item.id));
    const draft = confirmed.some((item) => item.draft === state.draft) ? '' : state.draft;
    for(const id of confirmedIds)inputAttempts.delete(id);
    return { pending: state.pending.filter((item) => !confirmedIds.has(item.id)), draft,
      ...(confirmed.some(item=>item.privateInput)?{attachmentFiles:[],attachmentError:'',attachmentMissing:false}:{}) };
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
        status: item.status, ...(item.privateInput?{privateInput:true}:{}), ...(item.readingContext ? { readingContext: item.readingContext } : {}) })));
    if (statuses.size) {
      const updated = messages.map((message) => message.role === 'user' && statuses.has(message.id)
        && (statuses.get(message.id).status !== message.status||statuses.get(message.id).attachmentFailure!==message.attachmentFailure)
        ? { ...message, ...statuses.get(message.id) } : message);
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
      ...(typeof data.attachmentsEnabled==='boolean'?{attachmentsEnabled:data.attachmentsEnabled}:{}),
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
          if (!stopped && epoch === runEpoch && viewVersion === runView) emit({ connection: data.connection ?? state.connection, network: 'connected', error: '',
            ...(typeof data.attachmentsEnabled==='boolean'?{attachmentsEnabled:data.attachmentsEnabled}:{}) });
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
    if(state.instanceId&&state.instanceId!==instanceId)clearArtifacts('',true);
    const attachmentScope=/^[a-f0-9]{64}$/.test(data.attachmentScope)?data.attachmentScope:null;
    const restoreBlocked = state.pending.length > 0 && (!instanceId || state.outboxInstanceId !== instanceId||
      state.pending.some(item=>item.privateInput&&(!attachmentScope||item.scope!==attachmentScope)));
    hasAuthenticated = true;
    emit({ auth: 'ready', error: '', instanceId, instanceName:typeof data.instanceName==='string'&&data.instanceName?data.instanceName:DEFAULT_INSTANCE_NAME, restoreBlocked,attachmentScope,attachmentsEnabled:data.attachmentsEnabled===true,
      ...(state.instanceId&&(state.instanceId!==instanceId||state.attachmentScope!==attachmentScope)?{attachmentFiles:[],attachmentMissing:false,attachmentError:''}:{}),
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
    epoch++;closeStream();clearArtifacts('',true);emit({stream:emptyStream()});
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
        status: 'submitting', ...(item.privateInput?{privateInput:true}:{}), ...(item.readingContext ? { readingContext: item.readingContext } : {}),
        ...(item.readingSelection?.kind==='document'?{readingContext:{...item.readingSelection,title:state.document?.title}}:item.readingSelection?.kind==='artifact'?{readingContext:{...item.readingSelection,title:state.artifact?.title,workId:state.artifact?.workId}}:{}) }]) });
    try {
      const reference=item.readingContext&&(item.readingContext.kind===undefined||item.readingContext.kind==='artifact')?{artifactId:item.readingContext.artifactId,revision:item.readingContext.revision}:undefined;
      const payload=item.v10?{requestId:item.id,text:item.text,messageAttachments:item.messageAttachments||[],readingSelection:item.draftSnapshotCandidate?null:item.readingSelection??null,draftSnapshotCandidate:item.draftSnapshotCandidate??null}:{id:item.id,text:item.text,...(item.readingSelection!==undefined?{readingSelection:item.readingSelection}:{}),...(reference?{readingContext:reference}:{}),webHandoff:item.webHandoff};
      if(item.privateInput)inputAttempts.add(item.id);
      const data = await request('/api/messages', {
        method: 'POST', ...(item.privateInput&&state.attachmentFiles.length?{headers:{...(item.v10?{'idempotency-key':item.id}: {})},body:webInputBody(payload,state.attachmentFiles)}:{headers:{'content-type':'application/json',...(item.v10?{'idempotency-key':item.id}:{})},body:JSON.stringify(payload)}),
      });
      if (stopped || epoch !== runEpoch) return false;
      if (!validMessage(data.message) || data.message.id !== item.id) throw new ChatApiError('服务未返回可核对的受理记录');
      const accepted = cleanMessages([data.message])[0];
      if(item.privateInput&&(!accepted.privateInput||(item.webHandoff?!accepted.handoffInput:!accepted.attachments?.length)))throw new ChatApiError('服务未返回可核对的附件受理记录');
      if((item.v10||item.v10Attachment)&&!['committed','rejected'].includes(data.receiptStatus)){emit({unsettledSend:{requestId:item.id,receiptStatus:data.receiptStatus||'unknown',dispatchPhase:data.dispatchPhase||'frozen',readingContext:data.readingContext},pending:state.pending.map(entry=>entry.id===item.id?{...entry,status:'unknown',frozen:true}:entry),messages:mergeMessages(state.messages,[{...accepted,status:'unknown'}]),network:'connected'});return false;}
      if((item.v10||item.v10Attachment)&&data.receiptStatus==='rejected'){emit({unsettledSend:null,draftSnapshotCandidate:null,pending:state.pending.filter(entry=>entry.id!==item.id),messages:mergeMessages(state.messages,[{...accepted,status:'rejected'}])});return false;}
      inputAttempts.delete(item.id);
      emit({ messages: mergeMessages(state.messages, [accepted]), draft: state.draft === item.draft ? '' : state.draft,
        pending: state.pending.filter((entry) => entry.id !== item.id), network: 'connected', error: '',...(item.v10?{unsettledSend:null,draftSnapshotCandidate:null}:{}),
        ...(item.privateInput?{attachmentFiles:[],attachmentError:'',attachmentMissing:false}:{}) });
      return true;
    } catch (error) {
      if (stopped || epoch !== runEpoch) return false;
      const rejected = error instanceof ChatApiError && [400, 403, 404, 405, 409, 413, 415, 422, 429].includes(error.status)
        && !(item.privateInput&&['WEBCHAT_ATTACHMENT_BUSY','WEBCHAT_SOURCE_CHANGED'].includes(error.code));
      if(rejected)inputAttempts.delete(item.id);
      emit({ messages: state.messages.map((message) => message.id === item.id
        ? { ...message, status: rejected ? 'rejected' : 'unknown' } : message),
        pending: state.pending.map((entry) => entry.id === item.id ? { ...entry, status: 'unknown' } : entry)
          .filter((entry) => !rejected || entry.id !== item.id),
        ...(item.privateInput?{attachmentError:rejected?error.message:'受理未确认，正在用原编号查询；不会自动重传。',attachmentMissing:false}
          : {error: rejected ? error.message : '连接恢复后将继续发送这条消息。'}),
      });
      if (error?.status === 401) fail(error);
      else if (!rejected) emit({ network: isOnline() ? 'disconnected' : 'offline' });
      return false;
    } finally { if (!stopped) emit({ posting: false }); }
  }
  async function checkAttachmentReceipt(item){
    const runEpoch=epoch;
    try{
      const data=await request(`/api/requests/${encodeURIComponent(item.id)}`);
      if(stopped||epoch!==runEpoch||!state.pending.some(entry=>entry.id===item.id))return false;
      const [message]=cleanMessages([data.message]);
      if(message.id!==item.id||!message.privateInput||!(message.handoffInput||message.attachments?.length)||
        state.attachmentFiles.length&&(message.text!==item.text||contextKey(message.readingContext)!==contextKey(item.readingContext)))
        throw new ChatApiError('此编号的记录不能确认本条附件消息。');
      emit({...reconcile([message]),messages:mergeMessages(state.messages,[message])});return true;
    }catch(error){
      if(stopped||epoch!==runEpoch||!state.pending.some(entry=>entry.id===item.id))return false;
      if(error.status===401)fail(error);
      const missing=error.status===404;
      emit({attachmentMissing:missing,attachmentError:missing?(state.attachmentFiles.length?'尚未查到受理记录，可按原编号重试。':'尚未查到受理记录；刷新前的原件不在此页，无法重传。'):'还未能确认附件受理，请保持原编号。'});
      return false;
    }
  }
  async function queryDocumentRequest(requestId=state.documentReceipt?.requestId){if(!requestId)return null;const data=await request(`/api/document-requests/${encodeURIComponent(requestId)}`);if(data.status==='committed'){emit({documentReceipt:{requestId,status:'committed',result:data.result},editorSession:null,draftSnapshotCandidate:null});if(data.result?.documentId&&data.result?.revision)await openDocument(data.result.documentId,data.result.revision);}else emit({documentReceipt:{...state.documentReceipt,requestId,status:data.status,error:data.error}});return data;}
  async function retryDocumentRequest(){const receipt=state.documentReceipt;if(!receipt||receipt.status!=='missing')return null;try{const result=await mutation(receipt.url,receipt.method,receipt.payload,{},receipt.requestId);emit({documentReceipt:{requestId:receipt.requestId,status:'committed',result},editorSession:null,draftSnapshotCandidate:null});if(result.documentId&&result.revision)await openDocument(result.documentId,result.revision);return result;}catch(error){emit({documentReceipt:{...receipt,status:error?.status?'rejected':'missing',error:error?.message}});throw error;}}
  async function queryMessageRequest(requestId,{retry=false}={}){
    const data=await request(`/api/message-requests/${encodeURIComponent(requestId)}${retry?'/retry':''}`,retry?{method:'POST',headers:{'idempotency-key':requestId}}:{});const terminal=['committed','rejected'].includes(data.receiptStatus);if(terminal){const rejected=data.receiptStatus==='rejected',pending=state.pending.find(item=>item.id===requestId),privateInput=!!pending?.privateInput;emit({unsettledSend:null,draftSnapshotCandidate:null,pending:state.pending.filter(item=>item.id!==requestId),messages:state.messages.map(message=>message.id===requestId?{...message,status:rejected?'rejected':'accepted',...(data.readingContext?{readingContext:data.readingContext}:{})}:message),...(privateInput?{attachmentFiles:[],attachmentError:'',attachmentMissing:false}:{}),...(rejected?{error:data.error?.code||'消息已拒绝。'}:{draft:pending?.draft===state.draft?'':state.draft})});}else emit({unsettledSend:{requestId,receiptStatus:data.receiptStatus||'unknown',dispatchPhase:data.dispatchPhase||'frozen',readingContext:data.readingContext},pending:state.pending.map(item=>item.id===requestId?{...item,status:'unknown',frozen:true}:item)});return data;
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
        if (!await ((item.v10||item.v10Attachment)&&item.frozen?queryMessageRequest(item.id):item.privateInput&&inputAttempts.has(item.id)?checkAttachmentReceipt(item):postPending(item))) break;
      }
    })();
    try { await flushing; } finally { flushing = null; }
  }
  function readingSnapshot() {
    if(!state.readingReferenceEnabled||!state.activeSelection)return undefined;
    return {selectionToken:state.activeSelection.selectionToken,editorSessionId:state.activeSelection.kind==='document'&&state.editorSession?.baseRevision===state.activeSelection.exactRevision?state.editorSession.editorSessionId:null};
  }
  async function submit(text = state.draft, context = readingSnapshot(), preserveDraft = false) {
    const value = text.trim(),opaque=context&&typeof context==='object'&&typeof context.selectionToken==='string'?context:null,legacy=opaque?undefined:cleanReadingContext(context),readingSelection=opaque, draftSnapshotCandidate=state.draftSnapshotCandidate;
    const displayContext=draftSnapshotCandidate&&state.document?{kind:'documentDraftSnapshot',documentId:state.document.documentId,baseRevision:state.document.revision,title:draftSnapshotCandidate.draftTitleCandidate,viewMode:'editing'}:state.document&&readingSelection?{kind:'document',documentId:state.document.documentId,revision:state.activeSelection?.exactRevision,title:state.document.title,viewMode:state.editorSession?'editing':'reading'}:state.artifact&&readingSelection?{kind:'artifact',artifactId:state.artifact.id,revision:state.activeSelection?.exactRevision,title:state.artifact.title,viewMode:'reading'}:legacy;
    if (state.auth !== 'ready' || state.posting || state.restoreBlocked||state.unsettledSend) return false;
    if (!value||state.attachmentFiles.length||state.pending.some(item=>item.privateInput)) return false;
    if (value.length > MAX_INPUT_LENGTH) { emit({ error: `消息不能超过 ${MAX_INPUT_LENGTH} 字符。` }); return false; }
    if (!state.instanceId) { emit({ error: '服务未提供实例标识，请刷新连接。' }); return false; }
    const key=JSON.stringify([readingSelection??null,draftSnapshotCandidate??null,legacy??null]),existing = state.pending.find((item) => item.text === value && JSON.stringify([item.readingSelection??null,item.draftSnapshotCandidate??null,item.readingContext??null])===key);
    const item = existing ?? { id: uuid(), text: value, draft: preserveDraft ? '' : state.draft, createdAt: now(), status: 'unknown',v10:Boolean(readingSelection||draftSnapshotCandidate),messageAttachments:[],
      ...(readingSelection?{readingSelection}:{}),...(draftSnapshotCandidate?{draftSnapshotCandidate}:{}),...(legacy?{readingContext:legacy}:{}) };
    if (!existing) emit({ pending: [...state.pending, item], outboxInstanceId: state.instanceId,
      messages: mergeMessages(state.messages, [{ id: item.id, role: 'user', text: value, createdAt: item.createdAt,
        status: 'unknown', ...(displayContext ? { readingContext:displayContext } : {}) }]), error: '' });
    if (!isOnline()) { emit({ network: 'offline', error: '联网后将继续发送，草稿已保留。' }); return false; }
    await flushPending();
    schedule();
    return !state.pending.some((entry) => entry.id === item.id)
      && state.messages.find((message) => message.id === item.id)?.status !== 'rejected';
  }
  function addAttachments(files){
    if(!files.length||state.auth!=='ready'||state.restoreBlocked||state.pending.some(item=>item.privateInput))return;
    if(!state.attachmentsEnabled){emit({attachmentError:'当前未连接到可受理附件的 Bernard 服务。'});return;}
    const additions=[...state.attachmentFiles];
    for(const file of files)if(!additions.includes(file))additions.push(file);
    if(additions.some(file=>!file.size||(!imageFile(file)&&!/\.(txt|md|markdown|csv)$/i.test(file.name)))){
      emit({attachmentError:'支持静态 PNG/JPEG、UTF-8 TXT、Markdown 和 CSV。'});return;
    }
    if(additions.length>4||additions.some(file=>file.size>4*MiB)||additions.reduce((sum,file)=>sum+file.size,0)>8*MiB||
      additions.filter(imageFile).reduce((sum,file)=>sum+file.size,0)>4*MiB){emit({attachmentError:'最多 4 件，图片合计与单文档最多 4 MiB，整单不超过 8 MiB。'});return;}
    emit({attachmentFiles:additions,attachmentError:''});
  }
  async function submitAttachments(handoffSelection=[]){
    if(!state.attachmentsEnabled||!state.attachmentScope||state.auth!=='ready'||state.posting||state.restoreBlocked||!state.instanceId||(!state.attachmentFiles.length&&!handoffSelection.length)||state.pending.length||!isOnline())return false;
    const text=state.draft.trim();
    if(new TextEncoder().encode(text).length>8192){emit({attachmentError:'附件消息正文至多 8 KiB。'});return false;}
    const readingSelection=readingSnapshot(),item={id:uuid(),text,draft:state.draft,createdAt:now(),...(readingSelection?{readingSelection,v10Attachment:true}:{}),status:'unknown',privateInput:true,scope:state.attachmentScope};
    const webHandoff=[...handoffSelection,...state.attachmentFiles.map((_,index)=>({request_id:item.id,index}))];
    if(webHandoff.length){
      if(!text||webHandoff.length>4){emit({attachmentError:'附件交办须有明确的正文，最多选择四件。'});return false;}
      item.webHandoff=webHandoff;
    }
    emit({pending:[item],outboxInstanceId:state.instanceId,attachmentError:'',attachmentMissing:false});
    await flushPending();schedule();return !state.pending.some(entry=>entry.id===item.id)&&state.messages.find(message=>message.id===item.id)?.status!=='rejected';
  }
  async function loadArtifacts({ query = state.artifactQuery, more = false } = {}) {
    if (stopped || state.auth !== 'ready' || !isOnline() || (more && !state.artifactCursor)) return;
    const version = ++artifactListVersion, runEpoch = epoch;
    emit({ artifactsLoading: true, artifactQuery: query,
      ...(!more ? { artifacts: [], artifactCursor: null } : {}) });
    try {
      const params = new URLSearchParams({ limit: '30' });
      if (query) params.set('q', query.slice(0, 200));
      if (more && state.artifactCursor) params.set('cursor', state.artifactCursor);
      const data = await request(`/api/artifacts?${params}`);
      if (stopped || epoch !== runEpoch || version !== artifactListVersion) return;
      if (!Array.isArray(data.artifacts)) throw new ChatApiError('方案目录响应格式无效');
      const incoming = data.artifacts.map(value => cleanArtifact(value));
      const seen = new Set(incoming.map(item => item.id));
      const artifacts = more ? [...state.artifacts.filter(item => !seen.has(item.id)), ...incoming] : incoming;
      emit({ artifacts, artifactCursor: typeof data.nextCursor === 'string' ? data.nextCursor : null, artifactError: '' });
      const latest = incoming.find(item => item.id === state.artifact?.id);
      if (latest) emit({ latestArtifact: latest });
    } catch (error) {
      if (!stopped && epoch === runEpoch && version === artifactListVersion) {
        if (error?.status === 401) fail(error);
        else if(error?.status===403||error?.status===409)clearArtifacts('方案来源已失效。');
        else emit({ artifacts:[],artifactCursor:null,artifactError: error?.message || '暂时无法读取方案目录。' });
      }
    } finally {
      if (!stopped && epoch === runEpoch && version === artifactListVersion) emit({ artifactsLoading: false });
    }
  }
  async function loadDocumentCatalog({query=state.catalogQuery,more=false}={}){
    if(stopped||state.auth!=='ready'||!isOnline()||(more&&!state.catalogCursor))return;
    emit({catalogLoading:true,catalogQuery:query,...(!more?{catalogItems:[],catalogCursor:null}:{})});
    try{const params=new URLSearchParams({limit:'30'});if(query)params.set('q',query.slice(0,200));if(more&&state.catalogCursor)params.set('cursor',state.catalogCursor);const data=await request(`/api/document-catalog?${params}`);if(!Array.isArray(data.items))throw new ChatApiError('文档目录响应格式无效');const incoming=data.items.map(cleanCatalogItem),keys=new Set(incoming.map(item=>`${item.kind}:${item.documentId||item.artifactId}`));emit({catalogItems:more?[...state.catalogItems.filter(item=>!keys.has(`${item.kind}:${item.documentId||item.artifactId}`)),...incoming]:incoming,catalogCursor:typeof data.nextCursor==='string'?data.nextCursor:null,artifactError:''});}
    catch(error){if(error?.status===401)fail(error);else emit({catalogItems:[],catalogCursor:null,artifactError:error?.message||'暂时无法读取文档目录。'});}finally{emit({catalogLoading:false});}
  }
  async function openDocument(id,revision){
    if(state.auth!=='ready')return;const version=++artifactViewVersion,runEpoch=epoch;clearTimeout(accessTimer);requestedArtifact=null;accessArtifact=null;emit({readerOpen:true,artifactLoading:true,artifactError:'',document:null,artifact:null,activeSelection:null,editorSession:null,draftSnapshotCandidate:null,latestArtifact:null});
    try{const data=await request(`/api/documents/${encodeURIComponent(id)}?revision=${revision}`);if(stopped||epoch!==runEpoch||version!==artifactViewVersion)return;const document=cleanDocument(data.document);if(document.documentId!==id||document.revision!==revision)throw new ChatApiError('文档版本不匹配');emit({document,artifact:null,activeSelection:{kind:'document',documentId:document.documentId,exactRevision:document.revision,selectionToken:document.selectionToken},editorSession:null,artifactLoading:false});}
    catch(error){if(stopped||epoch!==runEpoch||version!==artifactViewVersion)return;if(error?.status===401)fail(error);else emit({artifactError:error?.message||'暂时无法读取文档。',artifactLoading:false});}
  }
  async function openCatalogItem(item){return item.kind==='document'?openDocument(item.documentId,item.revision):openArtifact(item.artifactId,item.revision);}
  async function renewReadingSelection(){if(!state.activeSelection)return;const value=await request('/api/reading-selections/renew',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({selectionToken:state.activeSelection.selectionToken})});emit({activeSelection:{...state.activeSelection,selectionToken:value.selectionToken}});return value;}
  async function startEditorSession(){if(!state.document||state.activeSelection?.kind!=='document')throw new ChatApiError('没有可编辑的 exact document selection。');const requestId=uuid(),value=await request(`/api/documents/${encodeURIComponent(state.document.documentId)}/editor-sessions`,{method:'POST',headers:{'content-type':'application/json','idempotency-key':requestId},body:JSON.stringify({selectionToken:state.activeSelection.selectionToken})});emit({editorSession:value});return value;}
  async function endEditorSession(reason='cancel'){if(!state.document||!state.editorSession)return;const requestId=uuid(),session=state.editorSession;await request(`/api/documents/${encodeURIComponent(state.document.documentId)}/editor-sessions/${encodeURIComponent(session.editorSessionId)}`,{method:'DELETE',headers:{'idempotency-key':requestId}});emit({editorSession:null,draftSnapshotCandidate:null});return{invalidated:true,reason};}
  function disarmDraftSnapshot(){if(state.unsettledSend)return false;emit({draftSnapshotCandidate:null});return true;}
  function armDraftSnapshot(candidate){if(!state.document||!state.editorSession||!candidate||typeof candidate.bodyMarkdown!=='string'||typeof candidate.draftTitleCandidate!=='string'||!Array.isArray(candidate.assetIds))return false;emit({draftSnapshotCandidate:{editorSessionId:state.editorSession.editorSessionId,draftTitleCandidate:candidate.draftTitleCandidate,bodyMarkdown:candidate.bodyMarkdown,assetIds:[...candidate.assetIds]}});return true;}
  function getNavigationState(){return{documentReceipt:state.documentReceipt,unsettledSend:state.unsettledSend};}
  const mutation=async(url,method,value,extraHeaders={},requestId=uuid())=>{const receipt={requestId,status:'pending',url,method,payload:value};emit({documentReceipt:receipt});try{const result=await request(url,{method,headers:{'idempotency-key':requestId,...extraHeaders,...(value===undefined||value instanceof FormData?{}:{'content-type':'application/json'})},...(value===undefined?{}:{body:value instanceof FormData?value:JSON.stringify(value)})}),committed={...result,requestId};emit({documentReceipt:{...receipt,status:'committed',result:committed}});return committed;}catch(error){const status=Number(error?.status),terminal=status>=400&&status<500;emit({documentReceipt:{...receipt,status:terminal?'rejected':'missing',error:error?.message}});throw error;}};
  async function importDocument(files,pathMappings){
   const markdown=files.filter(file=>/\.(md|markdown)$/i.test(file.name)),images=files.filter(file=>!markdown.includes(file));if(markdown.length!==1)throw new ChatApiError('一次必须选择恰好一份 Markdown。');const form=new FormData();form.append('markdownFile',markdown[0]);for(const image of images)form.append('imageFiles',image);form.append('pathMappings',JSON.stringify(pathMappings));const result=await mutation('/api/documents/import','POST',form);await openDocument(result.documentId,result.revision);return result;
  }
  async function createDocumentFromMessages(input){const result=await mutation('/api/documents/from-messages','POST',input);await openDocument(result.documentId,result.revision);return result;}
  async function saveDocument(input){if(!state.document||!state.editorSession)throw new ChatApiError('没有有效 editor session。');const result=await mutation(`/api/documents/${encodeURIComponent(state.document.documentId)}`,'PUT',{...input,editorSessionId:state.editorSession.editorSessionId});emit({editorSession:null,draftSnapshotCandidate:null});await openDocument(result.documentId,result.revision);return result;}
  async function restoreDocument(sourceRevision,expectedRevision){if(!state.document)throw new ChatApiError('没有打开可恢复的文档。');const result=await mutation(`/api/documents/${encodeURIComponent(state.document.documentId)}/restore`,'POST',{sourceRevision,expectedRevision});await openDocument(result.documentId,result.revision);return result;}
  async function uploadDocumentAsset(file,expectedRevision){if(!state.document)throw new ChatApiError('没有打开可编辑的文档。');if(!state.editorSession)throw new ChatApiError('没有有效 editor session。');const form=new FormData();form.append('expectedRevision',String(expectedRevision));form.append('editorSessionId',state.editorSession.editorSessionId);form.append('imageFile',file);return mutation(`/api/documents/${encodeURIComponent(state.document.documentId)}/assets`,'POST',form);}
  async function deleteDocumentAsset(assetId,expectedRevision){if(!state.document)throw new ChatApiError('没有打开可编辑的文档。');return mutation(`/api/documents/${encodeURIComponent(state.document.documentId)}/assets/${encodeURIComponent(assetId)}`,'DELETE',undefined,{'if-match-document-revision':String(expectedRevision)});}
  async function rebindDocumentAsset(assetId,expectedRevision){if(!state.document)throw new ChatApiError('没有打开可编辑的文档。');if(!state.editorSession)throw new ChatApiError('没有有效 editor session。');return mutation(`/api/documents/${encodeURIComponent(state.document.documentId)}/assets/${encodeURIComponent(assetId)}/rebind`,'POST',{expectedRevision,editorSessionId:state.editorSession.editorSessionId});}
  async function saveArtifactAsDocument(artifactId,revision,title){const result=await mutation(`/api/artifacts/${encodeURIComponent(artifactId)}/revisions/${revision}/save-as-document`,'POST',{title});await openDocument(result.documentId,result.revision);return result;}
  function scheduleArtifactCheck(ref, delay = artifactPollMs) {
    clearTimeout(accessTimer);
    const version=artifactViewVersion,runEpoch=epoch;
    accessTimer=setTimeout(async()=>{
      const current=()=>!stopped&&epoch===runEpoch&&version===artifactViewVersion;
      if(!current())return;
      try{
        const result=await request(`/api/artifacts/${encodeURIComponent(ref.id)}/access?revision=${ref.revision}`,{},2000);
        if(result.available!==true)throw new ChatApiError('方案已不可用');
        if(current())scheduleArtifactCheck(ref);
      }catch(error){
        if(!current())return;
        if(error.status===401)fail(error);
        else clearArtifacts('此方案版本已不可读取。', false, error.status===404 ? ref : null);
      }
    },delay);
    accessTimer.unref?.();
  }
  async function authorizeArtifactDownload(id, revision) {
    if (state.auth !== 'ready' || state.artifact?.id !== id || state.artifact.revision !== revision) return false;
    const version=artifactViewVersion,runEpoch=epoch;
    try {
      const result=await request(`/api/artifacts/${encodeURIComponent(id)}/access?revision=${revision}`,{},2000);
      return !stopped&&epoch===runEpoch&&version===artifactViewVersion&&result.available===true;
    } catch(error) {
      if(stopped||epoch!==runEpoch||version!==artifactViewVersion)return false;
      if(error.status===401)fail(error);
      else clearArtifacts('此方案版本已不可读取。',false,error.status===404?{id,revision}:null);
      return false;
    }
  }
  async function openArtifact(id, revision) {
    if (state.auth !== 'ready') return;
    const unversioned=revision===undefined;
    revision??=defaultVersions.get(id);
    requestedArtifact = { id, revision };
    accessArtifact = null;
    const version = ++artifactViewVersion, runEpoch = epoch;
    clearTimeout(accessTimer);
    emit({ readerOpen: true, artifactLoading: true, artifactError: '',
      document:null,artifact:null,activeSelection:null,editorSession:null,draftSnapshotCandidate:null,latestArtifact:null });
    try {
      const query = revision === undefined ? '' : `?revision=${revision}`;
      const data = await request(`/api/artifacts/${encodeURIComponent(id)}${query}`);
      const artifact = cleanArtifact(data.artifact, true);
      if (artifact.id !== id || (revision !== undefined && artifact.revision !== revision)) throw new ChatApiError('方案版本不匹配');
      if (stopped || epoch !== runEpoch || artifactViewVersion !== version) return;
      requestedArtifact = { id, revision: artifact.revision };
      if(unversioned)defaultVersions.set(id,artifact.revision);
      const known = state.artifacts.find(item => item.id === id);
      accessArtifact = requestedArtifact;
      scheduleArtifactCheck(accessArtifact);
      emit({ artifact,document:null,activeSelection:{kind:'artifact',artifactId:artifact.id,exactRevision:artifact.revision,selectionToken:artifact.selectionToken},editorSession:null, artifactLoading: false, latestArtifact: known && known.revision > artifact.revision ? known : cleanArtifact(artifact) });
    } catch (error) {
      if (!stopped && epoch === runEpoch && artifactViewVersion === version) {
        if (error?.status === 401) fail(error);
        else if(error?.status===403||error?.status===409)clearArtifacts('方案来源已失效。');
        else emit({ artifacts: state.artifacts.filter(item=>item.id!==id),artifactError: error?.message || '暂时无法读取方案。' });
      }
    } finally {
      if (!stopped && epoch === runEpoch && artifactViewVersion === version && state.artifactLoading) emit({ artifactLoading: false });
    }
  }
  async function cancelRun(requestId) {
    if (state.cancelling || !requestId || mainStatus(state).cancelId !== requestId) return false;
    const runEpoch = epoch, current = state.stream.current;
    emit({ cancelling: true });
    try {
      await request(`/api/requests/${encodeURIComponent(requestId)}/cancel`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ executionId: current.execution_id, runtimeEpoch: state.stream.epoch }),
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
    setDraft(draft) { if(!state.pending.some(item=>item.privateInput))emit({ draft }); },
    addAttachments,submitAttachments,
    removeAttachment(index){if(!state.pending.some(item=>item.privateInput))emit({attachmentFiles:state.attachmentFiles.filter((_,position)=>position!==index),attachmentError:''});},
    async retryInput(){
      const item=state.pending.find(entry=>entry.privateInput);
      if(!item||!state.attachmentMissing||!state.attachmentFiles.length||!state.attachmentsEnabled||state.posting||state.restoreBlocked||flushing)return false;
      if(await checkAttachmentReceipt(item))return true;
      if(!state.attachmentMissing||state.posting||flushing||!state.pending.some(entry=>entry.id===item.id))return false;
      inputAttempts.delete(item.id);await flushPending();schedule();return !state.pending.some(entry=>entry.id===item.id);
    },
    forgetUnconfirmedInput(){
      if(!state.attachmentMissing||state.attachmentFiles.length)return;
      const ids=new Set(state.pending.filter(item=>item.privateInput).map(item=>item.id));
      for(const id of ids)inputAttempts.delete(id);
      emit({pending:state.pending.filter(item=>!ids.has(item.id)),messages:state.messages.filter(message=>!ids.has(message.id)),attachmentMissing:false,attachmentError:''});
    },
    async start(token) {
      stopped = false;
      if (typeof token === 'string' && token.trim()) await login(token.trim());
      else await checkSession();
    },
    stop() { closeStream();stopped = true;clearTimeout(accessTimer);emit({stream:emptyStream()}); epoch++; clearTimer(); for (const controller of controllers) controller.abort(); },
    async resume() {
      if (stopped) return;
      if (authenticating) { await authenticating; return; }
      if (state.auth !== 'ready') await checkSession();
      else {
        if(accessArtifact)scheduleArtifactCheck(accessArtifact,0);
        openStream();await sync(); await flushPending(); schedule();
      }
    },
    offline() { closeStream();clearTimer();clearArtifacts('连接断开，无法确认方案访问权限。');emit({stream:emptyStream(), network: 'offline' }); },
    hideArtifactData(){clearArtifacts('',true);},
    sync, submit, login, loadArtifacts,loadDocumentCatalog,openDocument,openCatalogItem,renewReadingSelection,startEditorSession,endEditorSession,armDraftSnapshot,disarmDraftSnapshot,getNavigationState,queryDocumentRequest,retryDocumentRequest,queryMessageRequest,importDocument,createDocumentFromMessages,saveDocument,restoreDocument,uploadDocumentAsset,deleteDocumentAsset,rebindDocumentAsset,saveArtifactAsDocument,openArtifact, authorizeArtifactDownload, cancelRun,
    readingSnapshot,
    showArtifacts() {
      if(state.readerOpen)return true;
      if(requestedArtifact){void openArtifact(requestedArtifact.id,requestedArtifact.revision);return true;}
      emit({ readerOpen: true });return false;
    },
    removeReadingSelection(){if(state.unsettledSend)return false;emit({readingReferenceEnabled:false,draftSnapshotCandidate:null});return true;},
    includeReadingSelection(){emit({readingReferenceEnabled:true});},
    toggleReadingReference(){emit({readingReferenceEnabled:!state.readingReferenceEnabled});},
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
    closeArtifact() {
      artifactViewVersion++;
      if(accessArtifact)scheduleArtifactCheck(accessArtifact);
      emit({readerOpen:false,artifactLoading:false,document:null,artifact:null,activeSelection:null,editorSession:null,draftSnapshotCandidate:null,latestArtifact:null});
    },
    async retryArtifact() {
      if (requestedArtifact) await openArtifact(requestedArtifact.id, requestedArtifact.revision);
      else await loadArtifacts();
    },
    async refreshArtifact() {
      if (state.artifact&&state.latestArtifact) await openArtifact(state.artifact.id, state.latestArtifact.revision);
    },
    async retry(message) {
      if (message.privateInput||message.role !== 'user' || !['failed', 'error', 'rejected'].includes(message.status)) return false;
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
