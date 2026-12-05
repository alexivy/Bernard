import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, realpathSync, mkdirSync, readFileSync, writeFileSync, chmodSync, symlinkSync, linkSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadInstanceAccess, loadInstanceToken} from '../../lib/instance-token.mjs';
import {createObserverServer} from '../lib/server.mjs';
import {createWebchatServer} from '../../webchat/lib/server.mjs';

const OBSERVER = 'synthetic-observer-access-code-0000000000';
const WEBCHAT = 'synthetic-webchat-access-code-00000000000';
function fixture(t, body = `BERNARD_API_KEY=synthetic-model-secret\nBERNARD_OBSERVER_TOKEN=${OBSERVER}\nBERNARD_WEBCHAT_TOKEN=${WEBCHAT}\n`) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ui-token-')));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  mkdirSync(join(root, 'config'), {mode: 0o700});
  const filename = join(root, 'config/.env');
  writeFileSync(filename, body, {mode: 0o600});
  return {root, filename};
}
async function rejects(root, service = 'observer') {
  await assert.rejects(loadInstanceToken(root, service), error => {
    assert.equal(error.code, 'INSTANCE_TOKEN_CONFIG_INVALID');
    assert(!error.message.includes('synthetic-'), 'errors never echo credentials');
    return true;
  });
}

test('each service reads only its own browser access settings from config/.env', async t => {
  const f = fixture(t, `BERNARD_OBSERVER_TOKEN=${OBSERVER}\nBERNARD_OBSERVER_PORT=19830\nBERNARD_OBSERVER_ORIGIN=http://localhost:29830\nBERNARD_WEBCHAT_TOKEN="${WEBCHAT}"\n`);
  const before = readFileSync(f.filename);
  assert.deepEqual(loadInstanceAccess(f.root, 'observer'), {token: OBSERVER, port: 19830, advertisedOrigin:'http://localhost:29830'});
  assert.deepEqual(loadInstanceAccess(f.root, 'webchat'), {token: WEBCHAT, port: 9840});
  assert.deepEqual(readFileSync(f.filename), before, 'loading never rewrites the main config');
});

test('missing, malformed and out-of-range values fail closed without secrets in errors', async t => {
  for (const body of ['BERNARD_API_KEY=synthetic-model-secret\n', 'BERNARD_OBSERVER_TOKEN=short\n',
    `BERNARD_OBSERVER_TOKEN=${OBSERVER}\nBERNARD_OBSERVER_PORT=99999\n`, `BERNARD_OBSERVER_TOKEN=${OBSERVER}\nBERNARD_OBSERVER_PORT=abc\n`,
    'BERNARD_OBSERVER_TOKEN=has space inside the access code\n']) {
    await rejects(fixture(t, body).root);
  }
  await assert.rejects(loadInstanceToken(fixture(t).root, 'unknown'), {code: 'INSTANCE_TOKEN_CONFIG_INVALID'});
});

test('unsafe file permissions, links and a missing config/.env are rejected', async t => {
  const readable = fixture(t); chmodSync(readable.filename, 0o644); await rejects(readable.root);
  const linked = fixture(t), target = join(linked.root, 'target.env');
  writeFileSync(target, `BERNARD_OBSERVER_TOKEN=${OBSERVER}\n`, {mode: 0o600});
  rmSync(linked.filename); symlinkSync(target, linked.filename); await rejects(linked.root);
  const hard = fixture(t); linkSync(hard.filename, join(hard.root, 'second-name')); await rejects(hard.root);
  const missing = fixture(t); rmSync(missing.filename); await rejects(missing.root);
});

test('two instances have independent credentials regardless of cwd/HOME', async t => {
  const one = fixture(t), other = fixture(t, `BERNARD_OBSERVER_TOKEN=${'x'.repeat(32)}\n`);
  assert.equal(await loadInstanceToken(one.root, 'observer'), OBSERVER);
  assert.equal(await loadInstanceToken(other.root, 'observer'), 'x'.repeat(32));
});

test('production server factories require explicit credentials instead of silently generating a new one', () => {
  assert.throws(() => createObserverServer({root: '/synthetic-do-not-open'}), {code: 'OBSERVER_TOKEN_INVALID'});
  assert.throws(() => createWebchatServer({catalog: {}, sender: {}, instanceId: 'synthetic'}), /WEBCHAT_INVALID_OPTIONS/);
});
