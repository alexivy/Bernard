import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { CodexAppServer } from '../lib/app-server.mjs';
import { CodexSession } from '../lib/codex-session.mjs';

function fixture(handler, options = {}) {
  const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
  child.exitCode = null; child.kill = signal => { child.exitCode = 0; queueMicrotask(() => child.emit('exit', 0, signal)); };
  const requests = [], emit = value => child.stdout.write(JSON.stringify(value) + '\n');
  child.stdin.on('data', chunk => {
    for (const line of chunk.toString().trim().split('\n')) {
      const message = JSON.parse(line); requests.push(message);
      if (message.method === 'initialize') emit({ id: message.id, result: {} });
      else handler?.(message, emit, child);
    }
  });
  const client = new CodexAppServer({ command: 'synthetic-codex', args: ['-c', 'synthetic=true'], cwd: '/synthetic',
    env: { PATH: '/synthetic/bin' }, spawnProcess: () => child, closeTimeoutMs: 30, ...options });
  return { client, child, requests, emit };
}
const toolResult = { success: true, contentItems: [{ type: 'inputText', text: 'synthetic result' }] };

test('public App Server dispatch preserves native tool identity and does not substitute templates', async () => {
  const calls = [], f = fixture(undefined, { onTool: async params => { calls.push(params); return toolResult; } });
  await f.client.start();
  assert.equal(f.client.connected, true);
  f.emit({ id: 'native-tool', method: 'item/tool/call', params: { threadId: 'thread-a', turnId: 'turn-a', callId: 'call-a', tool: 'bernard_probe', arguments: { value: 'synthetic' } } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls[0].threadId, 'thread-a'); assert.equal(calls[0].turnId, 'turn-a'); assert.equal(calls[0].callId, 'call-a');
  assert.deepEqual(f.requests.find(x => x.id === 'native-tool').result, toolResult);
  await assert.rejects(f.client.request('thread/start', { baseInstructions: 'unwanted override' }), { code: 'CODEX_TEMPLATE_OVERRIDE', effect: 'none' });
  await f.client.close();
});
test('native host interaction stays pending on its original RPC until answered and aborts on disconnect',async()=>{
  let resolve,seen,signal;
  const f=fixture(undefined,{onRequest:async(method,params,aborter,request)=>{
    seen={method,params,id:request.id};signal=aborter;return new Promise(ok=>{resolve=ok;});
  }});
  await f.client.start();f.emit({id:'approval-one',method:'item/commandExecution/requestApproval',params:{threadId:'thread-one'}});
  await new Promise(ok=>setImmediate(ok));assert.equal(f.client.connected,true);assert.equal(signal.aborted,false);
  assert.equal(f.requests.some(frame=>frame.id==='approval-one'),false);assert.equal(seen.id,'approval-one');
  resolve({decision:'accept'});await new Promise(ok=>setImmediate(ok));
  assert.deepEqual(f.requests.find(frame=>frame.id==='approval-one').result,{decision:'accept'});
  f.emit({id:'approval-two',method:'item/permissions/requestApproval',params:{threadId:'thread-one'}});
  await new Promise(ok=>setImmediate(ok));await f.client.close();assert.equal(signal.aborted,true);
});

test('RPC rejects explicit failures without replay and distinguishes ambiguous timeout/close', async () => {
  const f = fixture((message, emit) => {
    if (message.method === 'reject') emit({ id: message.id, error: { code: -32600, message: 'synthetic rejection' } });
    if (message.method === 'internal_failure') emit({ id: message.id, error: { code: -32603, message: 'synthetic internal failure' } });
  }, { requestTimeoutMs: 25 });
  await f.client.start();
  await assert.rejects(f.client.request('reject'), { code: 'CODEX_REQUEST_REJECTED', rpcCode: -32600, effect: 'none' });
  await assert.rejects(f.client.request('internal_failure'), { code: 'CODEX_REQUEST_REJECTED', rpcCode: -32603, effect: 'unknown' });
  await assert.rejects(f.client.request('uncertain'), { code: 'CODEX_REQUEST_TIMEOUT', effect: 'unknown' });
  const pending = assert.rejects(f.client.request('pending'), { effect: 'unknown' });
  await f.client.close(); await pending;
  assert.equal(f.requests.filter(x => x.method === 'uncertain').length, 1);
});
test('native resolved notifications revoke pending human interaction and suppress a late answer',async()=>{
  let resolve,signal;
  const f=fixture(undefined,{onRequest:async(_method,_params,requestSignal)=>{
    signal=requestSignal;return new Promise(ok=>{resolve=ok;});
  }});
  await f.client.start();f.emit({id:71,method:'item/commandExecution/requestApproval',params:{threadId:'child'}});
  await new Promise(ok=>setImmediate(ok));assert.equal(signal.aborted,false);
  f.emit({method:'serverRequest/resolved',params:{requestId:71,threadId:'child'}});
  assert.equal(signal.aborted,true);assert.equal(f.client.toolCalls.has(71),false);
  resolve({decision:'accept'});await new Promise(ok=>setImmediate(ok));
  assert.equal(f.requests.some(frame=>frame.id===71),false,'a revoked native request must not receive a stale approval');
  assert.equal(f.client.connected,true);await f.client.close();
});

test('invalid or oversized protocol frames fail pending work and do not get parsed as display text', async () => {
  const f = fixture(undefined, { maxMessageBytes: 512 }); await f.client.start();
  const pending = assert.rejects(f.client.request('pending'), { code: 'CODEX_FRAME_LIMIT' });
  f.child.stdout.write('a'.repeat(513)); await pending; await f.client.close();
  const invalid = fixture(); await invalid.client.start();
  const rejected = assert.rejects(invalid.client.request('pending'), { code: 'CODEX_PROTOCOL_INVALID' });
  invalid.child.stdout.write('not JSON\n'); await rejected; await invalid.client.close();
});

test('native run handles early notifications and filters sibling/old turns and commentary', async () => {
  const f = fixture((message, emit) => {
    if (message.method !== 'turn/start') return;
    emit({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { id: 'previous-compaction', status: 'completed', items: [] } } });
    emit({ method: 'turn/started', params: { threadId: 'thread-a', turn: { id: 'turn-a', status: 'inProgress' } } });
    emit({ method: 'item/completed', params: { threadId: 'other', turnId: 'turn-a', item: { type: 'agentMessage', text: 'wrong sibling' } } });
    emit({ method: 'item/completed', params: { threadId: 'thread-a', turnId: 'old', item: { type: 'agentMessage', text: 'wrong old turn' } } });
    emit({ method: 'item/completed', params: { threadId: 'thread-a', turnId: 'turn-a', item: { type: 'agentMessage', phase: 'commentary', text: 'progress only' } } });
    emit({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { id: 'turn-a', status: 'completed', items: [{ type: 'agentMessage', phase: 'final_answer', text: 'original answer' }] } } });
    emit({ id: message.id, result: { turn: { id: 'turn-a', status: 'inProgress' } } });
  });
  await f.client.start(); const session = new CodexSession(f.client);
  try {
    assert.deepEqual(await session.runTurn({ threadId: 'thread-a', input: [{ type: 'text', text: 'task' }] }),
      { threadId: 'thread-a', turnId: 'turn-a', status: 'completed', text: 'original answer' });
    assert.equal(session.activeTurnId('thread-a'), undefined);
  } finally { session.dispose(); await f.client.close(); }
});
test('native proposed plans use completed plan items and remain distinct from business answers',async()=>{
  const f=fixture((message,emit)=>{
    if(message.method!=='turn/start')return;
    emit({method:'item/plan/delta',params:{threadId:'thread-plan',turnId:'turn-plan',itemId:'plan-one',delta:'draft'}});
    emit({method:'item/completed',params:{threadId:'other-thread',turnId:'turn-plan',item:{type:'plan',id:'wrong',text:'foreign plan'}}});
    emit({method:'turn/completed',params:{threadId:'thread-plan',turn:{id:'turn-plan',status:'completed',items:[{type:'plan',id:'plan-one',text:'authoritative proposed plan'}]}}});
    emit({id:message.id,result:{turn:{id:'turn-plan',status:'inProgress'}}});
  });
  await f.client.start();const session=new CodexSession(f.client);
  try{assert.deepEqual(await session.runTurn({threadId:'thread-plan',input:[],collaborationMode:{mode:'plan',settings:{model:'synthetic',developer_instructions:null}}}),
    {threadId:'thread-plan',turnId:'turn-plan',status:'completed',text:'authoritative proposed plan',plan:{itemId:'plan-one',text:'authoritative proposed plan'}});
  }finally{session.dispose();await f.client.close();}
});

test('failed native completion remains failed and abort uses the expected native turn', async () => {
  const f = fixture((message, emit) => {
    if (message.method === 'turn/start') {
      emit({ id: message.id, result: { turn: { id: 'turn-a', status: 'inProgress' } } });
      emit({ method: 'turn/started', params: { threadId: 'thread-a', turn: { id: 'turn-a', status: 'inProgress' } } });
    } else if (message.method === 'turn/interrupt') {
      assert.deepEqual(message.params, { threadId: 'thread-a', turnId: 'turn-a' });
      emit({ id: message.id, result: {} }); emit({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { id: 'turn-a', status: 'interrupted', items: [] } } });
    }
  });
  await f.client.start(); const session = new CodexSession(f.client), aborter = new AbortController();
  try {
    const first = session.runTurn({ threadId: 'thread-a', input: [], signal: aborter.signal });
    await assert.rejects(session.runTurn({ threadId: 'thread-a', input: [] }), { code: 'CODEX_THREAD_BUSY' });
    aborter.abort(); assert.equal((await first).status, 'interrupted');
    const failed = session.runTurn({ threadId: 'thread-a', input: [] });
    f.emit({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { id: 'turn-a', status: 'failed', error: { message: 'synthetic model failure' }, items: [] } } });
    assert.equal((await failed).status, 'failed');
  } finally { session.dispose(); await f.client.close(); }
});

test('abort cancels a pending turn/start response without promoting unconfirmed early turns', {timeout:2000},async()=>{
  const f=fixture((message,emit)=>{
    if(message.method==='turn/start'){
      emit({method:'turn/started',params:{threadId:'thread-a',turn:{id:'early-unconfirmed',status:'inProgress'}}});
      // Native execution can start before its RPC response. Deliberately leave
      // this response pending so cancellation must cancel the request itself.
    }
  },{requestTimeoutMs:1500});
  await f.client.start();
  const session=new CodexSession(f.client,{abortTimeoutMs:1000}),aborter=new AbortController();
  try{
    const pending=session.runTurn({threadId:'thread-a',input:[],signal:aborter.signal});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(session.activeTurnId('thread-a'),undefined);
    aborter.abort();
    await assert.rejects(pending,{code:'CODEX_ABORTED',effect:'unknown'});
    assert.equal(session.activeTurnId('thread-a'),undefined);
    assert.equal(f.requests.filter(request=>request.method==='turn/start').length,1);
    assert.equal(f.requests.filter(request=>request.method==='turn/interrupt').length,0);
    assert.equal(f.client.pending.size,0);
  }finally{session.dispose();await f.client.close();}
});

test('receipt inspection pages persisted native user items and requires full envelope plus identity', async () => {
  const calls = [], pages = [
    { data: [{ turnId: 'turn-3', item: { type: 'agentMessage', id: 'spoof', text: '[delivery-1]', clientId: 'client-1' } }], nextCursor: 'older' },
    { data: [{ turnId: 'turn-2', item: { type: 'userMessage', id: 'user-2', clientId: 'client-1', content: [{ type: 'text', text: '[delivery-1]' }] } }], nextCursor: null },
  ];
  const client = { subscribe: () => () => {}, request: async (method, params) => { calls.push([method, params]); return pages.shift(); } };
  const session = new CodexSession(client);
  const receipts = await session.lookupReceipts({ threadId: 'thread-a', deliveries: [{ id: 1, clientId: 'client-1', text: '[delivery-1]' }] });
  assert.equal(calls.length, 2); assert.equal(calls[1][1].cursor, 'older');
  assert.deepEqual(receipts.get(1), { executor: 'codex-cli', session_id: 'thread-a', session_file: 'codex-native://thread-a', entry_id: 'turn-2/user-2', native_turn_id: 'turn-2', native_item_id: 'user-2', client_id: 'client-1' });
  await assert.rejects(session.lookupReceipts({ threadId: 'thread-a', sessionRef: 'codex-native://other', deliveries: [] }), { code: 'CODEX_SESSION_MISMATCH' });
  session.dispose();
});

test('receipt conflicts and nonadvancing pages block rather than falsely acknowledging or resending', async () => {
  const client = { subscribe: () => () => {}, request: async () => ({ data: [{ turnId: 'turn-a', item: { type: 'userMessage', id: 'user-a', clientId: 'client-a', content: [{ type: 'text', text: 'different payload' }] } }], nextCursor: null }) };
  const session = new CodexSession(client), query = { threadId: 'thread-a', deliveries: [{ id: 1, clientId: 'client-a', text: 'expected payload' }] };
  await assert.rejects(session.lookupReceipts(query), { code: 'CODEX_RECEIPT_CONFLICT' });
  client.request = async () => ({ data: [], nextCursor: 'same' });
  await assert.rejects(session.lookupReceipts(query), { code: 'CODEX_RECEIPT_CURSOR_INVALID' });
  session.dispose();
});

test('one first-turn input can acknowledge multiple distinct delivery envelopes', async () => {
  const client = { subscribe: () => () => {}, request: async () => ({ data: [{ turnId: 'turn-a', item: {
    type: 'userMessage', id: 'user-a', clientId: 'cohort-a', content: [{ type: 'text', text: 'task\n[first delivery]\n\n[second delivery]' }],
  } }], nextCursor: null }) };
  const session = new CodexSession(client), deliveries = [
    { id: 1, clientId: 'cohort-a', text: '[first delivery]' }, { id: 2, clientId: 'cohort-a', text: '[second delivery]' },
  ];
  const receipts = await session.lookupReceipts({ threadId: 'thread-a', deliveries });
  assert.equal(receipts.size, 2); assert.equal(receipts.get(1).entry_id, receipts.get(2).entry_id);
  await assert.rejects(session.lookupReceipts({ threadId: 'thread-a', deliveries: [...deliveries, { ...deliveries[0], text: 'conflict' }] }), { code: 'CODEX_RECEIPT_QUERY_CONFLICT' });
  session.dispose();
});

test('legacy native threads use public turn pagination when item pagination is unavailable', async () => {
  const calls = [], client = { subscribe: () => () => {}, request: async (method, params) => {
    calls.push([method, params]);
    if (method === 'thread/items/list') throw Object.assign(Error('not supported'), { code: 'CODEX_REQUEST_REJECTED', rpcCode: -32601 });
    return { data: [{ id: 'legacy-turn', items: [{ type: 'userMessage', id: 'legacy-user', clientId: 'client-a', content: [{ type: 'text', text: 'payload' }] }] }], nextCursor: null };
  } };
  const session = new CodexSession(client), query = { threadId: 'legacy-thread', deliveries: [{ id: 1, clientId: 'client-a', text: 'payload' }] };
  assert.equal((await session.lookupReceipts(query)).get(1).entry_id, 'legacy-turn/legacy-user');
  await session.lookupReceipts(query);
  assert.equal(calls.filter(([method]) => method === 'thread/items/list').length, 1);
  assert.ok(calls.filter(([method]) => method === 'thread/turns/list').every(([, params]) => params.limit && params.itemsView === 'full'));
  session.dispose();
});
