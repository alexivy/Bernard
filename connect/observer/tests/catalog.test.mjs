import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCatalog } from '../lib/catalog.mjs';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'bernard-observer-catalog-'));
  const directory = join(root, '.bernard/agent'); mkdirSync(directory, { recursive: true });
  const filename = join(directory, 'tasks.sqlite'), db = new DatabaseSync(filename);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE tasks(id TEXT PRIMARY KEY,title TEXT,cwd TEXT,status TEXT,revision INTEGER,session_file TEXT,created INTEGER,updated INTEGER,result TEXT,origin TEXT);
    CREATE TABLE task_executors(task_id TEXT PRIMARY KEY,executor TEXT);
  `);
  const add = (id, { title = id, executor = 'pi-subagents-sdk', status = 'running', updated = 10, result = '', session = '/synthetic/session.jsonl' } = {}) => {
    db.prepare('INSERT INTO tasks VALUES(?,?,?,?,?,?,?,?,?,?)').run(id, title, '/synthetic/work', status, 1, session, 1, updated, result, 'SYNTHETIC_PRIVATE_ORIGIN');
    if (executor) db.prepare('INSERT INTO task_executors VALUES(?,?)').run(id, executor);
  };
  return { root, db, filename, directory, add };
}

test('catalog is a bounded read-only projection while the live WAL writer remains active', () => {
  const f = fixture(); let catalog;
  try {
    f.add('pi-one'); f.add('codex-one', { executor: 'codex-cli' }); f.add('claude-one', { executor: 'claude-code' });
    f.add('unknown', { executor: 'future-executor' }); f.add('unbound', { executor: null });
    const schema = f.db.prepare("SELECT name,sql FROM sqlite_master ORDER BY name").all();
    const before = readFileSync(f.filename);
    catalog = createCatalog(f.root);
    assert.deepEqual(catalog.listTasks().tasks.map(row => row.id), ['claude-one', 'codex-one', 'pi-one']);
    const task = catalog.getTask('codex-one'); assert.equal(task.session_file, '/synthetic/session.jsonl');
    assert.equal(task.has_session, true);
    for (const row of catalog.listTasks().tasks) for (const forbidden of ['origin', 'result', 'session_file']) assert.equal(forbidden in row, false);
    assert.equal(catalog.getTask('unknown'), null); assert.equal(catalog.getTask('unbound'), null);
    assert.deepEqual(f.db.prepare("SELECT name,sql FROM sqlite_master ORDER BY name").all(), schema);
    assert.deepEqual(readFileSync(f.filename), before);
    f.db.prepare('UPDATE tasks SET status=?,updated=? WHERE id=?').run('completed', 30, 'pi-one');
    assert.equal(catalog.listTasks().tasks[0].id, 'pi-one'); assert.equal(catalog.getTask('pi-one').status, 'completed');
  } finally { catalog?.close(); f.db.close(); }
});

test('keyset pagination advances ties and keeps filters bound to their cursor', () => {
  const f = fixture(); let catalog;
  try {
    for (let index = 0; index < 43; index++) f.add('task-' + String(index).padStart(2, '0'), { updated: index < 25 ? 50 : 20 });
    catalog = createCatalog(f.root);
    const first = catalog.listTasks(), second = catalog.listTasks({ cursor: first.next_cursor }), third = catalog.listTasks({ cursor: second.next_cursor });
    assert.equal(first.tasks.length, 20); assert.equal(second.tasks.length, 20); assert.equal(third.tasks.length, 3); assert.equal(third.next_cursor, null);
    assert.equal(new Set([...first.tasks, ...second.tasks, ...third.tasks].map(row => row.id)).size, 43);
    assert.throws(() => catalog.listTasks({ cursor: first.next_cursor, query: 'task-0' }), { code: 'OBSERVER_INVALID_CURSOR' });
    assert.throws(() => catalog.listTasks({ cursor: 'not-json' }), { code: 'OBSERVER_INVALID_CURSOR' });
    for (const input of [{ limit: 21 }, { limit: 0 }, { query: 'a'.repeat(121) }, { executor: 'unknown' }, { status: 'unknown' }])
      assert.throws(() => catalog.listTasks(input), { code: 'OBSERVER_INVALID_QUERY' });
  } finally { catalog?.close(); f.db.close(); }
});

test('filters use bound literal search and long result bodies never enter responses', () => {
  const f = fixture(); let catalog;
  try {
    f.add('pi-one', { title: 'find_100% exact', result: 'SYNTHETIC_HUGE_BODY'.repeat(100000) });
    f.add('codex-one', { title: 'findX100Y exact', executor: 'codex-cli', status: 'completed' });
    catalog = createCatalog(f.root);
    assert.deepEqual(catalog.listTasks({ query: '_100%' }).tasks.map(row => row.id), ['pi-one']);
    assert.deepEqual(catalog.listTasks({ executor: 'codex-cli', status: 'completed' }).tasks.map(row => row.id), ['codex-one']);
    assert.equal(catalog.listTasks({ query: "' OR 1=1 --" }).tasks.length, 0);
    assert(JSON.stringify(catalog.listTasks()).length < 1500);
    assert.throws(() => catalog.getTask('../tasks.sqlite'), { code: 'OBSERVER_INVALID_TASK' });
    assert.throws(() => catalog.getTask('x'.repeat(129)), { code: 'OBSERVER_INVALID_TASK' });
    assert.equal(catalog.getTask('missing'), null);
  } finally { catalog?.close(); f.db.close(); }
});

test('missing and incompatible sources are not created or migrated', () => {
  const root = mkdtempSync(join(tmpdir(), 'bernard-observer-empty-'));
  assert.throws(() => createCatalog(root), { code: 'OBSERVER_NOT_CONNECTED' }); assert.deepEqual(readdirSync(root), []);
  const f = fixture();
  try {
    f.db.exec('DROP TABLE task_executors');
    const before = f.db.prepare("SELECT name,sql FROM sqlite_master ORDER BY name").all();
    assert.throws(() => createCatalog(f.root), { code: 'OBSERVER_INCOMPATIBLE_SOURCE' });
    assert.deepEqual(f.db.prepare("SELECT name,sql FROM sqlite_master ORDER BY name").all(), before);
  } finally { f.db.close(); }
});

test('symlinked state directories, databases and WAL sidecars are rejected', () => {
  const target = fixture();
  try {
    const root = mkdtempSync(join(tmpdir(), 'bernard-observer-link-'));
    symlinkSync(join(target.root, '.bernard'), join(root, '.bernard'));
    assert.throws(() => createCatalog(root), { code: 'OBSERVER_UNSAFE_SOURCE' });
    const other = mkdtempSync(join(tmpdir(), 'bernard-observer-db-link-'));
    mkdirSync(join(other, '.bernard/agent'), { recursive: true });
    symlinkSync(target.filename, join(other, '.bernard/agent/tasks.sqlite'));
    assert.throws(() => createCatalog(other), { code: 'OBSERVER_UNSAFE_SOURCE' });
    const wal = fixture(); wal.db.close();
    symlinkSync(target.filename, wal.filename + '-wal');
    assert.throws(() => createCatalog(wal.root), { code: 'OBSERVER_UNSAFE_SOURCE' });
  } finally { target.db.close(); }
});

test('pending native placeholders and a closed catalog are explicit', () => {
  const f = fixture(); let catalog;
  try {
    f.add('pi-pending', { session: '/synthetic/pending-pi-pending.jsonl' });
    f.add('codex-pending', { executor: 'codex-cli', session: 'codex-native://pending/codex-pending' });
    catalog = createCatalog(f.root);
    assert(catalog.listTasks().tasks.every(row => row.has_session === false));
    catalog.close(); catalog.close();
    assert.throws(() => catalog.listTasks(), { code: 'OBSERVER_CLOSED' });
  } finally { catalog?.close(); f.db.close(); }
});
