import { CodexProtocolError } from './app-server.mjs';

export const codexSessionRef = id => 'codex-native://' + id;
export function parseSessionRef(value) {
  if (typeof value !== 'string' || !value.startsWith('codex-native://') || !value.slice(15) || value.slice(15).includes('/') || value.includes('\0'))
    throw new CodexProtocolError('CODEX_SESSION_INVALID', 'Invalid Codex native session reference.', { effect: 'none' });
  return value.slice(15);
}
const abortError = () => new CodexProtocolError('CODEX_ABORTED', 'Codex execution aborted.', { effect: 'unknown' });
const textInput = content => (content || []).filter(part => part.type === 'text').map(part => String(part.text || '')).join('\n');
const exactEnvelope = (content, expected) => {
  let from = 0, at;
  while ((at = content.indexOf(expected, from)) >= 0) {
    if ((at === 0 || content[at - 1] === '\n') && (at + expected.length === content.length || content[at + expected.length] === '\n')) return true;
    from = at + 1;
  }
  return false;
};

/** Public native-session operations. No raw rollout parsing and no transcript cache. */
export class CodexSession {
  constructor(client, { maxResultBytes = 262144, abortTimeoutMs = 10000 } = {}) {
    this.client = client; this.maxResultBytes = maxResultBytes; this.abortTimeoutMs = abortTimeoutMs;
    this.runs = new Map(); this.receiptModes = new Map(); this.unsubscribe = client.subscribe(event => this._event(event));
  }
  activeTurnId(threadId) { return this.runs.get(threadId)?.turnId; }
  startThread(params) { return this.client.request('thread/start', { historyMode: 'paginated', ...params }); }
  resumeThread(params) { return this.client.request('thread/resume', { excludeTurns: true, ...params }); }
  forkThread(params) { return this.client.request('thread/fork', { ephemeral: true, excludeTurns: true, ...params }); }
  compact(threadId) { return this.client.request('thread/compact/start', { threadId }); }
  interrupt({ threadId, turnId = this.activeTurnId(threadId) }) {
    return turnId ? this.client.request('turn/interrupt', { threadId, turnId }) : Promise.resolve({});
  }
  steer({ threadId, expectedTurnId = this.activeTurnId(threadId), input, clientUserMessageId, ...params }) {
    if (!expectedTurnId) return Promise.reject(new CodexProtocolError('CODEX_NO_ACTIVE_TURN', 'Codex has no active turn to receive input.', { effect: 'none' }));
    return this.client.request('turn/steer', { threadId, expectedTurnId, input, ...params,
      ...(clientUserMessageId ? { clientUserMessageId } : {}) });
  }
  async runTurn({ threadId, input, signal, ...params }) {
    if (this.runs.has(threadId)) throw new CodexProtocolError('CODEX_THREAD_BUSY', 'The Codex thread already has an active operation.', { effect: 'none' });
    if (signal?.aborted) throw abortError();
    let resolve, reject;
    const completed = new Promise((ok, fail) => { resolve = ok; reject = fail; });
    // Native notifications may precede the turn/start response.
    completed.catch(() => {});
    const run = { threadId, turnId: undefined, text: '', delta: '', final: '', resolve, reject, signal, abortRequested: false, confirmed: false, early: new Map() };
    const abort = () => {
      run.abortRequested = true;
      if (run.turnId) void this.interrupt({ threadId, turnId: run.turnId }).catch(() => {});
      run.abortTimer ||= setTimeout(() => run.reject(abortError()), this.abortTimeoutMs);
    };
    this.runs.set(threadId, run); signal?.addEventListener('abort', abort, { once: true });
    try {
      const started = await this.client.request('turn/start', { threadId, input, ...params }, { signal });
      if (!started?.turn?.id) throw new CodexProtocolError('CODEX_TURN_INVALID', 'Codex did not return a native turn identifier.', { effect: 'unknown' });
      run.turnId = started.turn.id; run.confirmed = true;
      const early = run.early.get(run.turnId);
      if (early) {
        run.text = early.text; run.final = early.final; run.delta = early.delta; run.deltaItem = early.deltaItem;
        run.plan=early.plan;run.planDelta=early.planDelta;
        if (early.terminal) this._finish(run, early.terminal);
      }
      run.early.clear();
      if (run.abortRequested) void this.interrupt({ threadId, turnId: run.turnId }).catch(() => {});
      if (['completed', 'failed', 'interrupted'].includes(started.turn.status)) this._finish(run, started.turn);
      return await completed;
    } finally {
      clearTimeout(run.abortTimer); signal?.removeEventListener('abort', abort); this.runs.delete(threadId);
    }
  }
  _agentText(run, item) {
    if(item?.type==='plan'){
      const text=String(item.text||'');
      if(Buffer.byteLength(text)>this.maxResultBytes){run.reject(new CodexProtocolError('CODEX_RESULT_LIMIT','Codex proposed plan exceeds the configured limit.',{effect:'unknown'}));return;}
      run.plan={itemId:item.id,text};return;
    }
    if (item?.type !== 'agentMessage') return;
    const value = String(item.text || '');
    if (Buffer.byteLength(value) > this.maxResultBytes) { run.reject(new CodexProtocolError('CODEX_RESULT_LIMIT', 'Codex final answer is too large.', { effect: 'unknown' })); return; }
    run.text = value; if (item.phase === 'final_answer') run.final = value;
  }
  _finish(run, turn) {
    for (const item of turn.items || []) this._agentText(run, item);
    run.resolve({ threadId: run.threadId, turnId: turn.id, status: turn.status,
      text: run.final || run.plan?.text || run.text || run.delta, ...(run.plan?{plan:run.plan}:{}),
      ...(turn.error ? { error: turn.error } : {}), ...(run.usage ? { usage: run.usage } : {}) });
  }
  _event(event) {
    if (event.method === 'bernard/disconnected') {
      for (const run of this.runs.values()) run.reject(new CodexProtocolError('CODEX_DISCONNECTED', 'Codex disconnected before native completion.', { effect: 'unknown' })); return;
    }
    const params = event.params || {}, run = this.runs.get(params.threadId); if (!run) return;
    if (event.method === 'thread/tokenUsage/updated') { run.usage = params.tokenUsage; return; }
    const turnId = params.turnId || params.turn?.id;
    if (!run.confirmed) {
      if (!turnId) return;
      let early = run.early.get(turnId);
      if (!early) {
        if (run.early.size >= 8) { run.reject(new CodexProtocolError('CODEX_TURN_AMBIGUOUS', 'Too many native turns preceded the start response.', { effect: 'unknown' })); return; }
        early = { text: '', final: '', delta: '', reject: run.reject }; run.early.set(turnId, early);
      }
      if (event.method === 'item/completed') this._agentText(early, params.item);
      else if(event.method==='item/plan/delta')this._planDelta(early,params);
      else if (event.method === 'item/agentMessage/delta') {
        if (params.itemId !== early.deltaItem) { early.deltaItem = params.itemId; early.delta = ''; }
        early.delta += String(params.delta || '');
        if (Buffer.byteLength(early.delta) > this.maxResultBytes) run.reject(new CodexProtocolError('CODEX_RESULT_LIMIT', 'Codex streamed answer is too large.', { effect: 'unknown' }));
      } else if (event.method === 'turn/completed') {
        for (const item of params.turn.items || []) this._agentText(early, item);
        early.terminal = { id: params.turn.id, status: params.turn.status, ...(params.turn.error ? { error: params.turn.error } : {}) };
      }
      return;
    }
    if (event.method === 'turn/started') {
      if (!run.turnId) run.turnId = turnId;
      if (run.abortRequested && run.turnId) void this.interrupt({ threadId: run.threadId, turnId: run.turnId }).catch(() => {});
    }
    if (!turnId || (run.turnId && turnId !== run.turnId)) return;
    if (event.method === 'item/completed') this._agentText(run, params.item);
    else if(event.method==='item/plan/delta')this._planDelta(run,params);
    else if (event.method === 'item/agentMessage/delta') {
      if (params.itemId !== run.deltaItem) { run.deltaItem = params.itemId; run.delta = ''; }
      run.delta += String(params.delta || '');
      if (Buffer.byteLength(run.delta) > this.maxResultBytes) run.reject(new CodexProtocolError('CODEX_RESULT_LIMIT', 'Codex streamed answer is too large.', { effect: 'unknown' }));
    } else if (event.method === 'turn/completed') this._finish(run, params.turn);
  }
  _planDelta(run,params){
    run.planDelta=(run.planDelta||'')+String(params.delta||'');
    if(Buffer.byteLength(run.planDelta)>this.maxResultBytes)run.reject(new CodexProtocolError('CODEX_RESULT_LIMIT','Codex proposed plan exceeds the configured limit.',{effect:'unknown'}));
  }
  /** Inspect persisted paginated user items. A matching client ID alone is not
   * native deduplication: both the whole expected envelope and session must match. */
  async lookupReceipts({ threadId, sessionRef = codexSessionRef(threadId), deliveries, signal, pageSize = 32 }) {
    if (parseSessionRef(sessionRef) !== threadId) throw new CodexProtocolError('CODEX_SESSION_MISMATCH', 'Native receipt query refers to a different Codex session.', { effect: 'none' });
    const expected = new Map(), byId = new Map();
    for (const delivery of deliveries) {
      if (delivery.id === undefined || typeof delivery.clientId !== 'string' || !delivery.clientId || typeof delivery.text !== 'string' || !delivery.text)
        throw new CodexProtocolError('CODEX_RECEIPT_QUERY_INVALID', 'Native receipt queries require an id, clientId and complete envelope.', { effect: 'none' });
      const prior = byId.get(delivery.id);
      if (prior && (prior.clientId !== delivery.clientId || prior.text !== delivery.text)) throw new CodexProtocolError('CODEX_RECEIPT_QUERY_CONFLICT', 'Receipt delivery ID has conflicting input or content.', { effect: 'none' });
      if (prior) continue;
      byId.set(delivery.id, delivery);
      const group = expected.get(delivery.clientId) || []; group.push(delivery); expected.set(delivery.clientId, group);
    }
    const found = new Map(), cursors = new Set(); let cursor;
    while (byId.size > found.size) {
      let page;
      if (this.receiptModes.get(threadId) !== 'turns') {
        try { page = await this.client.request('thread/items/list', { threadId, limit: pageSize, sortDirection: 'desc', ...(cursor ? { cursor } : {}) }, { signal }); }
        catch (error) {
          if (error.code !== 'CODEX_REQUEST_REJECTED' || error.rpcCode !== -32601 || cursor) throw error;
          this.receiptModes.set(threadId, 'turns');
        }
      }
      if (!page) {
        const turns = await this.client.request('thread/turns/list', { threadId, itemsView: 'full', limit: pageSize, sortDirection: 'desc', ...(cursor ? { cursor } : {}) }, { signal });
        if (!Array.isArray(turns?.data)) throw new CodexProtocolError('CODEX_RECEIPT_PAGE_INVALID', 'Codex returned invalid persisted turn evidence.', { effect: 'unknown' });
        page = { data: turns.data.flatMap(turn => (turn.items || []).map(item => ({ item, turnId: turn.id }))), nextCursor: turns.nextCursor };
      }
      if (!Array.isArray(page?.data)) throw new CodexProtocolError('CODEX_RECEIPT_PAGE_INVALID', 'Codex returned invalid persisted item evidence.', { effect: 'unknown' });
      for (const entry of page.data) {
        const item = entry.item, deliveries = item?.type === 'userMessage' ? expected.get(item.clientId) : undefined;
        if (!deliveries || deliveries.every(delivery => found.has(delivery.id))) continue;
        if (typeof entry.turnId !== 'string' || typeof item.id !== 'string' || !Array.isArray(item.content))
          throw new CodexProtocolError('CODEX_RECEIPT_INVALID', 'Codex user receipt has no native item identity.', { effect: 'unknown' });
        const body = textInput(item.content);
        for (const delivery of deliveries) {
          if (!exactEnvelope(body, delivery.text)) throw new CodexProtocolError('CODEX_RECEIPT_CONFLICT', 'Native client ID is associated with different delivery content.', { effect: 'unknown' });
          found.set(delivery.id, { executor: 'codex-cli', session_id: threadId, session_file: sessionRef,
            entry_id: entry.turnId + '/' + item.id, native_turn_id: entry.turnId, native_item_id: item.id, client_id: item.clientId });
        }
      }
      const next = page.nextCursor;
      if (!next) break;
      if (typeof next !== 'string' || cursors.has(next)) throw new CodexProtocolError('CODEX_RECEIPT_CURSOR_INVALID', 'Codex persisted evidence pagination did not advance.', { effect: 'unknown' });
      cursors.add(next); cursor = next;
    }
    return found;
  }
  dispose() {
    this.unsubscribe();
    for (const run of this.runs.values()) run.reject(new CodexProtocolError('CODEX_CLOSED', 'Codex native session adapter closed.', { effect: 'unknown' }));
    this.runs.clear();
  }
}
