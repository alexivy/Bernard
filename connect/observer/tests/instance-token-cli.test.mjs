import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {spawn} from 'node:child_process';
import {createServer as createNetServer} from 'node:net';
import {once} from 'node:events';
import {mkdtempSync, realpathSync, mkdirSync, writeFileSync, readFileSync, cpSync, rmSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';

const source = fileURLToPath(new URL('../../../', import.meta.url));
const configured = 'synthetic-preexisting-browser-code-0000000';
function fixture(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ui-cli-'))), root = join(base, 'run');
  t.after(() => rmSync(base, {recursive: true, force: true}));
  mkdirSync(join(root, '.bernard/agent'), {recursive: true}); mkdirSync(join(root, '.bernard/config'));
  mkdirSync(join(root, 'config'), {mode: 0o700});
  const database = join(root, '.bernard/agent/tasks.sqlite'), db = new DatabaseSync(database);
  db.exec(`CREATE TABLE tasks(id TEXT PRIMARY KEY,title TEXT,cwd TEXT,status TEXT,revision INTEGER,session_file TEXT,created INTEGER,updated INTEGER);
    CREATE TABLE task_executors(task_id TEXT PRIMARY KEY,executor TEXT);
    CREATE TABLE main_turns(id TEXT,route TEXT,payload TEXT,status TEXT,created INTEGER,approved INTEGER);`);
  db.close();
  const ingress = join(root, '.bernard/config/webchat.json');
  writeFileSync(ingress, JSON.stringify({version: 1, root, project: 'bernard', channel: 'webchat:bernard',
    instance_name: 'Hybrid Super Agent',
    broker_socket: join(root, '.bernard/agent/broker.sock'), ingress_token: 'synthetic-ingress-never-browser-00000000'}), {mode: 0o600});
  // Copy Webchat's actual CLI/modules into a synthetic source tree with a tiny
  // static asset, so tests need neither install/build nor a live broker/model.
  const webSource = join(base, 'source');
  for (const path of ['connect/webchat/bin', 'connect/webchat/lib', 'connect/lib', 'connect/webchat/frontend','core/agent/runtime']) {
    mkdirSync(join(webSource, path, '..'), {recursive: true});
    cpSync(join(source, path), join(webSource, path), {recursive: true});
  }
  mkdirSync(join(webSource, '.build/webchat'), {recursive: true});
  writeFileSync(join(webSource, '.build/webchat/index.html'), '<html>synthetic asset</html>');
  symlinkSync(join(source,'node_modules'),join(webSource,'node_modules'),'dir');
  return {base, root, database, ingress, webSource};
}
async function start(t, f, service, port='0') {
  const cli = join(service === 'webchat' ? f.webSource : source, `connect/${service}/bin/${service}.mjs`);
  const child = spawn(process.execPath, [cli, '--root', f.root, '--port', String(port)], {
    cwd: f.base, env: {PATH: process.env.PATH, TMPDIR: f.base,
      BERNARD_WEB_TOKEN: 'synthetic-irrelevant-web-0000000', BERNARD_OBSERVER_TOKEN: 'synthetic-irrelevant-observer-00000',
      BERNARD_WEBCHAT_TOKEN: 'synthetic-irrelevant-webchat-00000'},
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', data => {stdout += data;}); child.stderr.on('data', data => {stderr += data;});
  const stop = async () => {if (child.exitCode === null) {const exited = once(child, 'exit'); child.kill('SIGTERM'); await exited;}};
  t.after(stop);
  const deadline = Date.now() + 5000;
  while (!stdout.includes('Local: ') && child.exitCode === null && Date.now() < deadline) await delay(10);
  assert.match(stdout, /Local: http:\/\/127\.0\.0\.1:\d+\/\n/, stderr);
  assert.match(stdout,new RegExp(`Bernard ${service==='webchat'?'Webchat':'Observer'} 0\\.1\\.0 — 实例：Hybrid Super Agent`));
  assert(!stdout.includes('#token='));
  const url = stdout.match(/Local: (http:\/\/127\.0\.0\.1:\d+\/)/)[1];
  return {url, stop, output: () => stdout + stderr};
}

async function unusedPort(){
  const server=createNetServer();await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const port=server.address().port;await new Promise(resolve=>server.close(resolve));return port;
}

for (const service of ['observer', 'webchat']) {
  test(`${service} actual CLI authenticates with the config/.env access code across restarts`, async t => {
    const f = fixture(t), env = join(f.root, 'config/.env'), key = `BERNARD_${service.toUpperCase()}_TOKEN`;
    writeFileSync(env, `BERNARD_API_KEY=synthetic-model-secret\n${key}=${configured}\n`, {mode: 0o600});
    const dbBefore = readFileSync(f.database), ingressBefore = readFileSync(f.ingress), envBefore = readFileSync(env);
    const check = async app => {
      if (service === 'observer') {
        assert.equal((await fetch(app.url + 'api/tasks')).status, 401);
        assert.equal((await fetch(app.url + 'api/tasks', {headers: {authorization: 'Bearer ' + configured}})).status, 200);
      } else {
        const login = value => fetch(app.url + 'api/login', {method: 'POST', headers: {origin: app.url.slice(0, -1), 'content-type': 'application/json'}, body: JSON.stringify({token: value})});
        assert.equal((await login('synthetic-ingress-never-browser-00000000')).status, 401);
        const response = await login(configured); assert.equal(response.status, 200);
        assert.equal((await fetch(app.url + 'api/session', {headers: {cookie: response.headers.get('set-cookie').split(';')[0]}})).status, 200);
      }
      assert(!app.output().includes(configured));
    };
    const first = await start(t, f, service); await check(first); await first.stop();
    const second = await start(t, f, service); await check(second); await second.stop();
    assert.deepEqual(readFileSync(env), envBefore);
    assert.deepEqual(readFileSync(f.database), dbBefore);
    assert.deepEqual(readFileSync(f.ingress), ingressBefore);
  });
}

test('Observer CLI honors a fixed available port and reports an occupied port without falling back',async t=>{
  const f=fixture(t),env=join(f.root,'config/.env');writeFileSync(env,`BERNARD_OBSERVER_TOKEN=${configured}\n`,{mode:0o600});
  const fixed=await unusedPort(),app=await start(t,f,'observer',fixed);assert.equal(new URL(app.url).port,String(fixed));await app.stop();
  const occupied=createNetServer();await new Promise((resolve,reject)=>{occupied.once('error',reject);occupied.listen(0,'127.0.0.1',resolve);});t.after(()=>new Promise(resolve=>occupied.close(resolve)));
  const port=occupied.address().port,cli=join(source,'connect/observer/bin/observer.mjs'),child=spawn(process.execPath,[cli,'--demo','--port',String(port)],{cwd:f.base,env:{...process.env,TMPDIR:f.base}});
  let output='';child.stdout.on('data',data=>output+=data);child.stderr.on('data',data=>output+=data);const [code]=await once(child,'exit');
  assert.equal(code,1);assert.match(output,/端口已被占用/);assert(!output.includes('Local: '));
});

test('Observer access-code rotation takes effect on restart and does not revive the old code',async t=>{
  const f=fixture(t),env=join(f.root,'config/.env'),rotated='synthetic-rotated-browser-code-00000000';
  writeFileSync(env,`BERNARD_OBSERVER_TOKEN=${configured}\n`,{mode:0o600});
  const first=await start(t,f,'observer');assert.equal((await fetch(first.url+'api/status',{headers:{authorization:'Bearer '+configured}})).status,200);await first.stop();
  writeFileSync(env,`BERNARD_OBSERVER_TOKEN=${rotated}\n`,{mode:0o600});
  const second=await start(t,f,'observer');assert.equal((await fetch(second.url+'api/status',{headers:{authorization:'Bearer '+configured}})).status,401);assert.equal((await fetch(second.url+'api/status',{headers:{authorization:'Bearer '+rotated}})).status,200);await second.stop();
});
