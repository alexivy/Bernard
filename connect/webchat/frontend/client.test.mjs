import assert from 'node:assert/strict';
import test from 'node:test';
import { consumeStartupToken, createChatClient, MAX_MESSAGES, mergeMessages, shouldSubmitOnEnter, STORAGE_KEY } from './client.mjs';

const message = (id, text = id, status = 'completed') => ({
  id, role: 'user', text, createdAt: '2026-01-01T00:00:00.000Z', status,
});
const response = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json' },
});
function memoryStorage() {
  const values = new Map();
  return { getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value), removeItem: (key) => values.delete(key) };
}
function setup(t, handler) {
  const calls = [];
  const client = createChatClient({
    fetch: async (url, init) => { calls.push({ url, ...init }); return handler(url, init); },
    uuid: () => '11111111-1111-4111-8111-111111111111', pollMs: 60000,
    now: () => '2026-01-01T00:00:00.000Z',
  });
  t.after(() => client.stop());
  return { client, calls };
}

test('lost POST acknowledgement stays unknown and reconciles by its original UUID without resending', async (t) => {
  let accepted;
  const { client, calls } = setup(t, (url, init) => {
    if (url === '/api/session') return response({ authenticated: true, instanceId: 'synthetic-instance-a' });
    if (init.method === 'POST') {
      const input = JSON.parse(init.body);
      accepted = message(input.id, input.text, 'accepted');
      throw new TypeError('connection reset after server acceptance');
    }
    return response({ messages: accepted ? [accepted] : [], cursor: accepted ? 'opaque-next' : 'opaque-start',
      beforeCursor: 'opaque-before', hasMore: false, connection: { status: 'connected' } });
  });
  await client.start();
  client.setDraft('  你好  ');
  assert.equal(await client.submit(), false);
  assert.equal(client.getSnapshot().messages[0].status, 'unknown');
  assert.equal(client.getSnapshot().draft, '  你好  ');
  assert.equal(client.getSnapshot().pending.length, 1);
  await client.sync();
  assert.equal(client.getSnapshot().draft, '');
  assert.equal(client.getSnapshot().pending.length, 0);
  assert.equal(client.getSnapshot().messages.length, 1);
  assert.equal(client.getSnapshot().messages[0].status, 'accepted');
  assert.equal(calls.filter((call) => call.method === 'POST').length, 1);
  assert.ok(calls.some((call) => call.url.includes('after=opaque-start')));
});

test('a draft edited while sending survives an eventual acknowledgement', async (t) => {
  let complete;
  const { client } = setup(t, (url, init) => {
    if (url === '/api/session') return response({ authenticated: true, instanceId: 'synthetic-instance-a' });
    if (init.method === 'POST') return new Promise((resolve) => { complete = () => resolve(response({ message: message(JSON.parse(init.body).id, JSON.parse(init.body).text, 'accepted') })); });
    return response({ messages: [], cursor: 'first', hasMore: false });
  });
  await client.start();
  client.setDraft('第一条');
  const pending = client.submit();
  client.setDraft('第二条尚未发送');
  complete();
  assert.equal(await pending, true);
  assert.equal(client.getSnapshot().draft, '第二条尚未发送');
});

test('401 clears displayed history while retaining a draft and login uses only the cookie session', async (t) => {
  let authorized = true;
  const { client, calls } = setup(t, (url, init) => {
    if (url === '/api/login') { authorized = true; return response({ authenticated: true, instanceId: 'synthetic-instance-a' }); }
    if (!authorized) return response({ error: '需要访问码' }, 401);
    if (url === '/api/session') return response({ authenticated: true, instanceId: 'synthetic-instance-a' });
    return response({ messages: [message('old')], cursor: 'first', hasMore: false });
  });
  await client.start();
  client.setDraft('保留草稿');
  authorized = false;
  await client.sync();
  assert.equal(client.getSnapshot().auth, 'required');
  assert.equal(client.getSnapshot().error, '登录已失效，请重新连接。');
  assert.deepEqual(client.getSnapshot().messages, []);
  assert.equal(client.getSnapshot().draft, '保留草稿');
  assert.equal(await client.login('synthetic-access-code'), true);
  assert.equal(client.getSnapshot().auth, 'ready');
  assert.equal(client.getSnapshot().messages[0].id, 'old');
  const login = calls.find((call) => call.url === '/api/login');
  assert.deepEqual(JSON.parse(login.body), { token: 'synthetic-access-code' });
  assert.ok(calls.every((call) => call.credentials === 'same-origin'));
  assert.ok(calls.every((call) => !Object.hasOwn(call.headers, 'authorization')));
});

test('before cursors are independent of the forward cursor and message windows remain bounded', async (t) => {
  let olderBefore;
  const { client, calls } = setup(t, (url) => {
    if (url === '/api/session') return response({ authenticated: true, instanceId: 'synthetic-instance-a' });
    const query = new URL(url, 'http://localhost').searchParams;
    if (query.has('before')) {
      olderBefore = query.get('before');
      return response({ messages: Array.from({ length: MAX_MESSAGES }, (_, i) => message(`old-${i}`)),
        cursor: 'must-not-replace-forward', beforeCursor: 'older-again', hasMore: true });
    }
    return response({ messages: [message('latest')], cursor: 'forward', beforeCursor: 'oldest', hasMore: true });
  });
  await client.start();
  await client.loadEarlier();
  assert.equal(olderBefore, 'oldest');
  assert.equal(client.getSnapshot().cursor, 'forward');
  assert.equal(client.getSnapshot().messages.length, MAX_MESSAGES);
  assert.equal(client.getSnapshot().windowDirection, 'earlier');
  await client.latest();
  assert.deepEqual(client.getSnapshot().messages.map((item) => item.id), ['latest']);
  assert.equal(client.getSnapshot().windowDirection, 'latest');
  assert.equal(calls.at(-1).url.includes('after='), false);
});

test('connection refresh recovers while reading earlier history without replacing its messages or cursors', async (t) => {
  let connected = false;
  const { client, calls } = setup(t, (url) => {
    if (url === '/api/session') return response({ authenticated: true, instanceId: 'synthetic-instance-a' });
    const connection = { status: connected ? 'connected' : 'reconnecting', connected };
    if (url === '/api/health') return response({ instanceId: 'synthetic-instance-a', connection });
    if (new URL(url, 'http://localhost').searchParams.has('before')) return response({
      messages: [message('earlier')], cursor: 'unused', beforeCursor: 'older', hasMore: true, connection,
    });
    return response({ messages: [message('latest')], cursor: 'forward', beforeCursor: 'oldest', hasMore: true, connection });
  });
  await client.start();
  await client.loadEarlier();
  client.setDraft('合成未发送草稿');
  const earlier = client.getSnapshot();
  assert.equal(earlier.connection.connected, false);
  connected = true;
  await client.resume();
  const recovered = client.getSnapshot();
  assert.equal(recovered.connection.connected, true);
  assert.equal(recovered.network, 'connected');
  assert.equal(recovered.windowDirection, 'earlier');
  assert.equal(recovered.messages, earlier.messages);
  assert.equal(recovered.cursor, earlier.cursor);
  assert.equal(recovered.beforeCursor, earlier.beforeCursor);
  assert.equal(recovered.draft, '合成未发送草稿');
  assert.equal(calls.at(-1).url, '/api/health');
});

test('returning to latest waits for an in-flight history health check and then reloads the latest page', async (t) => {
  let finishHealth;
  const { client, calls } = setup(t, (url) => {
    if (url === '/api/session') return response({ authenticated: true, instanceId: 'synthetic-instance-a' });
    if (url === '/api/health') return new Promise((resolve) => { finishHealth = resolve; });
    if (new URL(url, 'http://localhost').searchParams.has('before')) return response({
      messages: [message('earlier')], cursor: 'unused', beforeCursor: 'older', hasMore: true,
    });
    return response({ messages: [message('latest')], cursor: 'forward', beforeCursor: 'oldest', hasMore: true });
  });
  await client.start();
  await client.loadEarlier();
  const refreshing = client.resume();
  const latest = client.latest();
  assert.equal(calls.at(-1).url, '/api/health');
  finishHealth(response({ connection: { connected: true, status: 'connected' } }));
  await Promise.all([refreshing, latest]);
  assert.equal(client.getSnapshot().windowDirection, 'latest');
  assert.deepEqual(client.getSnapshot().messages.map((item) => item.id), ['latest']);
  assert.equal(calls.at(-1).url, '/api/messages?limit=50');
});

test('a superseded earlier page or error cannot replace the latest window after returning to latest', async (t) => {
  for (const lateError of [false, true]) {
    let finishEarlier;
    const { client } = setup(t, (url) => {
      if (url === '/api/session') return response({ authenticated: true, instanceId: 'synthetic-instance-a' });
      if (new URL(url, 'http://localhost').searchParams.has('before')) {
        return new Promise((resolve, reject) => { finishEarlier = () => lateError
          ? reject(new Error('superseded history request failed'))
          : resolve(response({ messages: [message('stale-earlier')], cursor: 'unused', beforeCursor: 'old-stale', hasMore: true })); });
      }
      return response({ messages: [message('latest')], cursor: 'forward', beforeCursor: 'oldest', hasMore: true });
    });
    await client.start();
    client.setDraft('合成保留草稿');
    const earlier = client.loadEarlier();
    await client.latest();
    finishEarlier();
    await earlier;
    const state = client.getSnapshot();
    assert.equal(state.windowDirection, 'latest');
    assert.deepEqual(state.messages.map((item) => item.id), ['latest']);
    assert.equal(state.beforeCursor, 'oldest');
    assert.equal(state.cursor, 'forward');
    assert.equal(state.draft, '合成保留草稿');
    assert.equal(state.error, '');
    assert.equal(state.loadingEarlier, false);
    client.stop();
  }
});

test('offline sends retain drafts and do not attempt a POST', async (t) => {
  let online = true;
  let posts = 0;
  const client = createChatClient({ pollMs: 60000, isOnline: () => online,
    fetch: async (url, init) => {
      if (init.method === 'POST') posts++;
      return response(url === '/api/session' ? { authenticated: true, instanceId: 'synthetic-instance-a' }
        : { messages: [], cursor: 'first', hasMore: false });
    } });
  t.after(() => client.stop());
  await client.start();
  client.setDraft('离线草稿');
  online = false;
  assert.equal(await client.submit(), false);
  assert.equal(posts, 0);
  assert.equal(client.getSnapshot().draft, '离线草稿');
  assert.equal(client.getSnapshot().network, 'offline');
});

test('IME confirmation, modifier Enter and Shift+Enter never submit', () => {
  assert.equal(shouldSubmitOnEnter({ key: 'Enter' }), true);
  for (const extra of [{ shiftKey: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true },
    { isComposing: true }, { keyCode: 229 }]) {
    assert.equal(shouldSubmitOnEnter({ key: 'Enter', ...extra }), false);
  }
  assert.equal(shouldSubmitOnEnter({ key: 'a' }), false);
});

test('updates from another tab replace the same message ID without duplicating it', () => {
  const merged = mergeMessages([message('one', '正文', 'accepted')], [message('one', '正文', 'completed'), message('two')]);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].status, 'completed');
  assert.equal(mergeMessages(merged, [message('one', '正文', 'completed')]), merged);
  assert.equal(mergeMessages([], [message('one'), message('one')]).length, 1);
});

test('server text truncation metadata survives loading and later polling updates', async (t) => {
  const { client } = setup(t, (url) => url === '/api/session'
    ? response({ authenticated: true, instanceId: 'synthetic-instance-a' })
    : response({ messages: [{ ...message('long', '合成正文前段'), truncated: true }],
      cursor: 'first', beforeCursor: null, hasMore: false }));
  await client.start();
  assert.equal(client.getSnapshot().messages[0].truncated, true);
  await client.sync();
  assert.equal(client.getSnapshot().messages[0].truncated, true);
});

test('status-only polls update loaded users to failed or completed without adding messages or body', async (t) => {
  let polls = 0;
  const { client } = setup(t, (url) => {
    if (url === '/api/session') return response({ authenticated: true, instanceId: 'synthetic-instance-a' });
    polls++;
    return response(polls === 1 ? {
      messages: [message('will-fail', '失败样例正文', 'accepted'), message('will-complete', '完成样例正文', 'accepted')],
      cursor: 'first', hasMore: false,
    } : { messages: [], cursor: 'next', hasMore: false,
      statuses: [{ id: 'will-fail', status: 'failed' }, { id: 'will-complete', status: 'completed' },
        { id: 'not-loaded', status: 'completed' }] });
  });
  await client.start();
  await client.sync();
  assert.equal(client.getSnapshot().messages.length, 2);
  assert.equal(client.getSnapshot().messages[0].status, 'failed');
  assert.equal(client.getSnapshot().messages[1].status, 'completed');
  assert.equal(client.getSnapshot().messages[0].text, '失败样例正文');
  assert.equal(client.getSnapshot().messages[1].text, '完成样例正文');
});

test('reload retries an uncertain input using the persisted UUID and clears its outbox after acceptance', async (t) => {
  const storage = memoryStorage();
  const posts = [];
  let firstAttempt = true;
  let uuids = 0;
  const handler = async (url, init) => {
    if (url === '/api/session') return response({ authenticated: true, instanceId: 'instance-a' });
    if (init.method === 'POST') {
      const input = JSON.parse(init.body);
      posts.push(input);
      if (firstAttempt) { firstAttempt = false; throw new TypeError('lost response'); }
      return response({ message: message(input.id, input.text, 'accepted') });
    }
    return response({ messages: [], cursor: 'forward', beforeCursor: 'before', hasMore: false });
  };
  const makeClient = () => createChatClient({ storage, fetch: handler, pollMs: 60000,
    uuid: () => { uuids++; return '11111111-1111-4111-8111-111111111111'; } });
  const first = makeClient();
  await first.start();
  first.setDraft('刷新前的草稿');
  assert.equal(await first.submit(), false);
  const saved = JSON.parse(storage.getItem(STORAGE_KEY));
  assert.equal(saved.pending.length, 1);
  assert.equal(Object.hasOwn(saved, 'messages'), false);
  first.stop();
  const second = makeClient();
  t.after(() => second.stop());
  await second.start();
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[0], posts[1]);
  assert.equal(uuids, 1);
  assert.equal(second.getSnapshot().draft, '');
  assert.equal(second.getSnapshot().pending.length, 0);
  assert.equal(storage.getItem(STORAGE_KEY), null);
});

test('expired authorization requires an explicit login before the original input resumes', async (t) => {
  const storage = memoryStorage();
  const posts = [];
  let allowPost = false;
  const handler = async (url, init) => {
    if (url === '/api/session') return response({ authenticated: true, instanceId: 'instance-a' });
    if (url === '/api/login') { allowPost = true; return response({ ok: true }); }
    if (init.method === 'POST') {
      const input = JSON.parse(init.body); posts.push(input);
      return allowPost ? response({ message: message(input.id, input.text, 'accepted') }) : response({ error: 'expired' }, 401);
    }
    return response({ messages: [], cursor: 'forward', beforeCursor: 'before', hasMore: false });
  };
  const options = { storage, fetch: handler, pollMs: 60000, uuid: () => '11111111-1111-4111-8111-111111111111' };
  const first = createChatClient(options);
  await first.start(); first.setDraft('等待本人重新连接'); await first.submit(); first.stop();
  assert.equal(JSON.parse(storage.getItem(STORAGE_KEY)).requiresLogin, true);
  const second = createChatClient(options); t.after(() => second.stop());
  await second.start();
  assert.equal(second.getSnapshot().auth, 'required');
  assert.equal(posts.length, 1);
  await second.login('synthetic-code');
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[0], posts[1]);
  assert.equal(second.getSnapshot().pending.length, 0);
});

test('a different instance never receives the saved input automatically', async (t) => {
  const storage = memoryStorage();
  storage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, instanceId: 'instance-old', draft: '原实例草稿',
    requiresLogin: true, pending: [{ id: '11111111-1111-4111-8111-111111111111', text: '原实例草稿',
      draft: '原实例草稿', createdAt: '2026-01-01T00:00:00.000Z', status: 'unknown' }] }));
  let posts = 0;
  const client = createChatClient({ storage, pollMs: 60000, fetch: async (url, init) => {
    if (url === '/api/login') return response({ ok: true });
    if (url === '/api/session') return response({ authenticated: true, instanceId: 'instance-new' });
    if (init.method === 'POST') posts++;
    return response({ messages: [], cursor: 'first', hasMore: false });
  } });
  t.after(() => client.stop());
  await client.start(); await client.login('synthetic-code'); await client.resume();
  assert.equal(client.getSnapshot().restoreBlocked, true);
  assert.equal(posts, 0);
  assert.equal(client.getSnapshot().draft, '原实例草稿');
  assert.equal(client.getSnapshot().pending.length, 1);
});

test('first visit without a cookie opens normal login without an expired-code error', async (t) => {
  const { client } = setup(t, () => response({ error: '请使用启动时显示的访问码连接。' }, 401));
  await client.start();
  assert.equal(client.getSnapshot().auth, 'required');
  assert.equal(client.getSnapshot().error, '');
  assert.equal(client.getSnapshot().requiresLogin, false);
});

test('incorrect launch token preserves the login error without sending a cookie check first', async (t) => {
  const { client, calls } = setup(t, () => response({ error: '访问码不正确。' }, 401));
  await client.start('synthetic-wrong-token');
  assert.equal(client.getSnapshot().auth, 'required');
  assert.equal(client.getSnapshot().error, '访问码不正确。');
  assert.deepEqual(calls.map((call) => call.url), ['/api/login']);
});

test('explicit login supersedes an unresponsive old cookie check and ignores its late 401', async (t) => {
  let finishOldSession;
  let finishLogin;
  let sessions = 0;
  const { client, calls } = setup(t, (url) => {
    if (url === '/api/session' && ++sessions === 1) return new Promise((resolve) => { finishOldSession = resolve; });
    if (url === '/api/login') return new Promise((resolve) => { finishLogin = resolve; });
    if (url === '/api/session') return response({ authenticated: true, instanceId: 'synthetic-instance-a' });
    return response({ messages: [], cursor: 'first', hasMore: false });
  });
  const initial = client.start();
  const login = client.login('synthetic-valid-token');
  const resume = client.resume();
  assert.equal(calls[0].signal.aborted, true);
  assert.deepEqual(calls.map((call) => call.url), ['/api/session', '/api/login']);
  finishLogin(response({ authenticated: true }));
  assert.equal(await login, true);
  await resume;
  assert.equal(client.getSnapshot().auth, 'ready');
  finishOldSession(response({ error: 'old cookie rejected' }, 401));
  await initial;
  assert.equal(client.getSnapshot().auth, 'ready');
  assert.equal(client.getSnapshot().error, '');
  assert.equal(calls.filter((call) => call.url === '/api/login').length, 1);
});

test('a superseded session finally cannot remove the active login barrier', async (t) => {
  let finishOldSession, finishLogin;
  let sessions = 0;
  const { client, calls } = setup(t, (url) => {
    if (url === '/api/session' && ++sessions === 1) return new Promise((resolve) => { finishOldSession = resolve; });
    if (url === '/api/login') return new Promise((resolve) => { finishLogin = resolve; });
    if (url === '/api/session') return response({ authenticated: true, instanceId: 'synthetic-instance-a' });
    return response({ messages: [], cursor: 'first', hasMore: false });
  });
  const initial = client.start();
  const login = client.login('synthetic-valid-token');
  finishOldSession(response({ error: 'old cookie rejected' }, 401));
  await initial;
  const resumed = client.resume();
  assert.deepEqual(calls.map((call) => call.url), ['/api/session', '/api/login']);
  finishLogin(response({ authenticated: true }));
  await Promise.all([login, resumed]);
  assert.equal(client.getSnapshot().auth, 'ready');
  assert.equal(calls.filter((call) => call.url === '/api/session').length, 2);
});

test('launch tokens are removed synchronously while preserving the path, query and unrelated fragment', () => {
  const location = new URL('http://localhost:9999/chat?mode=demo#token=synthetic%20code&view=latest');
  let replacement;
  const originalState = { view: 'chat' };
  const token = consumeStartupToken(location, { state: originalState,
    replaceState: (...args) => { replacement = args; } });
  assert.equal(token, 'synthetic code');
  assert.deepEqual(replacement, [originalState, '', '/chat?mode=demo#view=latest']);
});

test('an unavailable service remains a connection error instead of an access-code error', async (t) => {
  const { client } = setup(t, () => { throw new TypeError('Failed to fetch'); });
  await client.start('synthetic-token');
  assert.equal(client.getSnapshot().auth, 'checking');
  assert.equal(client.getSnapshot().error, '暂时无法连接 Webchat 服务，请确认服务仍在运行。');
  assert.equal(client.getSnapshot().requiresLogin, false);
});
