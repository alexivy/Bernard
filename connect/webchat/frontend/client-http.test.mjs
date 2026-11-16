import assert from 'node:assert/strict';
import test from 'node:test';
import { createWebchatServer } from '../lib/server.mjs';
import { createDemoSources } from '../lib/demo.mjs';
import { consumeStartupToken, createChatClient, STORAGE_KEY } from './client.mjs';

test('browser client contracts work against the synthetic HTTP service after a lost POST response and reload', async (t) => {
  const service = createWebchatServer({ ...createDemoSources(), token: 'synthetic-webchat-access-code-123456' });
  await new Promise((resolve, reject) => {
    service.server.once('error', reject);
    service.server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => service.close());
  const base = `http://127.0.0.1:${service.server.address().port}`;
  const values = new Map();
  const storage = { getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value), removeItem: (key) => values.delete(key) };
  let cookie = '', messagePosts = 0, dropAcknowledgement = true;
  const launchLocation = new URL(`${base}/#token=synthetic-webchat-access-code-123456`);
  const requests = [];
  let fragmentCleared = false;
  const transport = async (url, init) => {
    assert.equal(fragmentCleared, true, 'the fragment must be cleared before the first request');
    requests.push(url);
    const result = await fetch(new URL(url, base), { ...init, headers: {
      ...init.headers, origin: base, ...(cookie ? { cookie } : {}),
    } });
    const setCookie = result.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    if (url === '/api/messages' && init.method === 'POST') {
      messagePosts++;
      if (dropAcknowledgement) {
        dropAcknowledgement = false;
        await result.body.cancel();
        throw new TypeError('synthetic lost acknowledgement');
      }
    }
    return result;
  };
  const options = { fetch: transport, storage, pollMs: 60000,
    uuid: () => '11111111-1111-4111-8111-111111111111' };
  const first = createChatClient(options);
  const token = consumeStartupToken(launchLocation, { state: null, replaceState(_state, _title, url) {
    launchLocation.href = new URL(url, base).href; fragmentCleared = true;
  } });
  const startup = first.start(token);
  await Promise.all([startup, first.resume()]);
  assert.equal(launchLocation.hash, '');
  assert.equal(first.getSnapshot().auth, 'ready');
  assert.deepEqual(requests.slice(0, 3), ['/api/login', '/api/session', '/api/messages?limit=50']);
  first.setDraft('仅用于合成服务的消息');
  assert.equal(await first.submit(), false);
  assert.equal(JSON.parse(storage.getItem(STORAGE_KEY)).pending[0].id, options.uuid());
  first.stop();
  const second = createChatClient(options);
  t.after(() => second.stop());
  await second.start();
  assert.equal(second.getSnapshot().pending.length, 0);
  assert.equal(second.getSnapshot().draft, '');
  assert.equal(second.getSnapshot().messages.filter((message) => message.id === options.uuid()).length, 1);
  assert.equal(second.getSnapshot().messages.filter((message) => message.id === `assistant:${options.uuid()}`).length, 1);
  assert.equal(messagePosts, 1);
});
