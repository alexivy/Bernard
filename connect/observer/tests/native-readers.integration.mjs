import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {CodexAppServer} from '../../codex/plugins/bernard-codex/lib/app-server.mjs';
import {CodexSession} from '../../codex/plugins/bernard-codex/lib/codex-session.mjs';
import {fakeResponses} from '../../../core/agent/tests/fake-responses.ts';
import {createNativeReaders} from '../lib/native-readers.mjs';

test('fresh observer reads a persisted original Codex thread without resume or model calls', {
  skip: process.env.BERNARD_TEST_OBSERVER_CODEX !== '1', timeout: 60000,
}, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'observer-public-codex-'))), home = join(root, '.bernard/home'), profile = join(home, '.codex');
  mkdirSync(profile, {recursive: true}); mkdirSync(join(root, '.bernard/tmp'), {recursive: true});
  const model = await fakeResponses((_request, index) => index === 0 ? {tool: {name: 'synthetic_probe', args: {value: 'synthetic only'}}} : {text: 'SYNTHETIC_OBSERVER_RESULT'});
  const config = 'model="gpt-5.4"\nmodel_provider="synthetic"\nweb_search="disabled"\n[model_providers.synthetic]\nname="Synthetic local"\nbase_url=' + JSON.stringify(model.baseUrl) + '\nwire_api="responses"\nrequires_openai_auth=false\n[analytics]\nenabled=false\n';
  writeFileSync(join(profile, 'config.toml'), config);
  const env = {PATH: process.env.PATH, HOME: home, CODEX_HOME: profile, TMPDIR: join(root, '.bernard/tmp'), NO_PROXY: '127.0.0.1,localhost'};
  const original = new CodexAppServer({cwd: root, env, onTool: async () => ({success: true, contentItems: [{type: 'inputText', text: 'SYNTHETIC_TOOL_RESULT'}]})}), session = new CodexSession(original);
  const calls = [], reader = createNativeReaders({root, codexFactory: options => {
    const client = new CodexAppServer(options), request = client.request.bind(client);
    client.request = (method, ...args) => {calls.push(method); return request(method, ...args);};
    return client;
  }});
  try {
    await original.start();
    const started = await session.startThread({cwd: root, model: 'gpt-5.4', modelProvider: 'synthetic', approvalPolicy: 'never', sandbox: 'workspace-write',
      dynamicTools: [{type: 'function', name: 'synthetic_probe', description: 'Synthetic local probe', inputSchema: {type: 'object', properties: {value: {type: 'string'}}, required: ['value'], additionalProperties: false}}]});
    const threadId = started.thread.id;
    assert.equal((await session.runTurn({threadId, input: [{type: 'text', text: 'SYNTHETIC_OBSERVER_INPUT'}]})).status, 'completed');
    const metadata = await original.request('thread/read', {threadId}), before = readFileSync(metadata.thread.path), requestCount = model.requests.length;
    session.dispose(); await original.close();
    const configBeforeObserve = readFileSync(join(profile, 'config.toml'), 'utf8');
    const task = {id: 'synthetic-task', executor: 'codex-cli', session_file: 'codex-native://' + threadId, cwd: root, revision: 1};
    const page = await reader.readPage(task);
    assert(page.items.some(item => item.kind === 'user')); assert(page.items.some(item => item.kind === 'assistant')); assert(page.items.some(item => item.kind === 'tool'));
    const tool = page.items.find(item => item.kind === 'tool'), detail = await reader.readDetail(task, tool.ref);
    assert(detail.text.includes('SYNTHETIC_TOOL_RESULT')); assert.equal(model.requests.length, requestCount);
    assert(calls.every(method => ['initialize', 'thread/read', 'thread/items/list', 'thread/turns/list'].includes(method)));
    assert.deepEqual(readFileSync(metadata.thread.path), before); assert.equal(readFileSync(join(profile, 'config.toml'), 'utf8'), configBeforeObserve);
  } finally {session.dispose(); await original.close(); await reader.close(); await model.close();}
});
