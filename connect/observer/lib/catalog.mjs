import { DatabaseSync } from 'node:sqlite';
import { lstatSync, realpathSync } from 'node:fs';
import { resolve, join, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { createConnection } from 'node:net';

export const SUPPORTED_EXECUTORS = ['pi-subagents-sdk', 'codex-cli', 'claude-code'];
const statuses = new Set(['queued', 'running', 'paused', 'cancelled', 'completed', 'failed']);
const taskId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const fields = `t.id, substr(t.title, 1, 240) AS title, e.executor, t.status, t.revision,
  substr(t.cwd, 1, 4096) AS cwd, t.created, t.updated, t.session_file`;
const supported = 'e.executor IN (?, ?, ?)';

function failure(code, message, status = 503) {
  return Object.assign(new Error(message), { code, status });
}

function checkStateDirectories(root) {
  for (const part of ['.bernard', '.bernard/agent']) {
    const filename = join(root, part), stat = lstatSync(filename);
    if (!stat.isDirectory() || realpathSync(filename) !== filename)
      throw failure('OBSERVER_UNSAFE_SOURCE', '实例状态目录必须是实例内的普通目录。');
  }
}

function checkPaths(root) {
  try {
    checkStateDirectories(root);
    const filename = join(root, '.bernard/agent/tasks.sqlite'), stat = lstatSync(filename);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || realpathSync(filename) !== filename)
      throw failure('OBSERVER_UNSAFE_SOURCE', '任务账本必须是实例内的普通文件。');
    for (const suffix of ['-wal', '-shm']) {
      try {
        const sidecar = lstatSync(filename + suffix);
        if (sidecar.isSymbolicLink() || !sidecar.isFile() || sidecar.nlink !== 1)
          throw failure('OBSERVER_UNSAFE_SOURCE', '任务账本的辅助文件不安全。');
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    return stat;
  } catch (error) {
    if (error.code?.startsWith('OBSERVER_')) throw error;
    throw failure('OBSERVER_NOT_CONNECTED', '未找到可读取的 Bernard 任务账本；请指定已有实例运行根。');
  }
}

function brokerSocket(root, filename) {
  checkStateDirectories(root);
  const stat = lstatSync(filename);
  if (!stat.isSocket() || stat.nlink !== 1 || realpathSync(filename) !== filename) throw Error('unsafe broker socket');
  return stat;
}

async function brokerHealth(root) {
  const unavailable = { routing: 'unavailable', manager: null };
  const filename = join(root, '.bernard/agent/broker.sock');
  let initial, socket;
  try {
    initial = brokerSocket(root, filename);
    socket = createConnection(filename).setEncoding('utf8');
  } catch { return unavailable; }

  return new Promise(resolve => {
    let buffer = '', done = false;
    const deadline = setTimeout(() => finish(unavailable), 300);
    function finish(status) {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      socket.destroy();
      resolve(status);
    }
    socket.once('connect', () => {
      try {
        const current = brokerSocket(root, filename);
        if (current.dev !== initial.dev || current.ino !== initial.ino) return finish(unavailable);
        socket.write('{"op":"health"}\n');
      } catch { finish(unavailable); }
    });
    socket.on('data', chunk => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > 4096) return finish(unavailable);
      const end = buffer.indexOf('\n');
      if (end === -1) return;
      try {
        const response = JSON.parse(buffer.slice(0, end));
        if (response?.ok !== true || response.data?.ready !== true) return finish(unavailable);
        const { dynamic_routing, ihub_root_manager } = response.data;
        if (dynamic_routing !== undefined && typeof dynamic_routing !== 'boolean') return finish(unavailable);
        finish({ routing: dynamic_routing ? 'enabled' : 'disabled', manager: typeof ihub_root_manager === 'boolean' ? ihub_root_manager : null });
      } catch { finish(unavailable); }
    });
    socket.once('error', () => finish(unavailable));
    socket.once('end', () => finish(unavailable));
    socket.once('close', () => finish(unavailable));
  });
}

function normalizeOptions(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw failure('OBSERVER_INVALID_QUERY', '查询参数无效。', 400);
  const { query = '', executor = '', status = '', cursor = null, limit = 20 } = input;
  if (typeof query !== 'string' || query.length > 120 || typeof executor !== 'string' ||
      executor && !SUPPORTED_EXECUTORS.includes(executor) || typeof status !== 'string' ||
      status && !statuses.has(status) || !Number.isSafeInteger(limit) || limit < 1 || limit > 20)
    throw failure('OBSERVER_INVALID_QUERY', '查询需使用有效筛选，每页最多 20 项，关键词最多 120 字符。', 400);
  const trimmed = query.trim();
  const filter = createHash('sha256').update(JSON.stringify([trimmed, executor, status])).digest('hex').slice(0, 24);
  let after;
  if (cursor !== null) {
    try {
      if (typeof cursor !== 'string' || cursor.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw Error();
      after = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
      if (!after || Object.keys(after).sort().join(',') !== 'filter,id,updated,v' || after.v !== 1 ||
          after.filter !== filter || typeof after.id !== 'string' || !taskId.test(after.id) ||
          !Number.isSafeInteger(after.updated) || after.updated < 0) throw Error();
    } catch { throw failure('OBSERVER_INVALID_CURSOR', '分页位置无效或筛选已改变，请重新加载列表。', 400); }
  }
  return { query: trimmed, executor, status, limit, filter, after };
}

function present(row, includeSession = false) {
  const ref = row.session_file;
  const pending = typeof ref === 'string' && (ref.startsWith('codex-native://pending/') ||
    row.executor === 'pi-subagents-sdk' && /^pending-.*\.jsonl$/.test(basename(ref)));
  const result = {
    id: row.id, title: row.title, executor: row.executor, status: row.status, revision: row.revision,
    cwd: row.cwd, created: row.created, updated: row.updated, has_session: Boolean(ref) && !pending,
  };
  if (includeSession) result.session_file = ref;
  return result;
}

/** A standalone read-only projection. Never opens the broker's mutating stores. */
export function createCatalog(instanceRoot) {
  let root;
  try {
    if (typeof instanceRoot !== 'string' || !instanceRoot) throw Error();
    root = realpathSync(resolve(instanceRoot));
  } catch { throw failure('OBSERVER_NOT_CONNECTED', '实例运行根不存在或不可读取。'); }
  const initial = checkPaths(root);
  let db, closed = false;
  try {
    db = new DatabaseSync(join(root, '.bernard/agent/tasks.sqlite'), { readOnly: true });
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=100;');
    // Compile against the current schema only. Missing fields are never migrated.
    db.prepare(`SELECT ${fields} FROM tasks t JOIN task_executors e ON e.task_id=t.id LIMIT 0`).all();
  } catch {
    db?.close();
    throw failure('OBSERVER_INCOMPATIBLE_SOURCE', '任务账本结构不可读取；观察台不会初始化或迁移它。');
  }
  function read(operation) {
    if (closed) throw failure('OBSERVER_CLOSED', '观察台的账本连接已关闭。');
    const current = checkPaths(root);
    if (current.dev !== initial.dev || current.ino !== initial.ino)
      throw failure('OBSERVER_SOURCE_CHANGED', '任务账本已被替换，请重启观察台连接。');
    try { return operation(); }
    catch (error) {
      if (error.code?.startsWith('OBSERVER_')) throw error;
      if (/busy|locked/i.test(error.message || ''))
        throw failure('OBSERVER_SOURCE_BUSY', '任务账本暂时忙，请稍后刷新。');
      throw failure('OBSERVER_READ_FAILED', '暂时无法读取任务账本。');
    }
  }
  return {
    root,
    listTasks(input) {
      const options = normalizeOptions(input);
      return read(() => {
        const clauses = [supported], params = [...SUPPORTED_EXECUTORS];
        if (options.query) {
          const literal = options.query.replace(/[\\%_]/g, character => '\\' + character);
          clauses.push("(t.id LIKE ? ESCAPE '\\' OR t.title LIKE ? ESCAPE '\\')");
          params.push('%' + literal + '%', '%' + literal + '%');
        }
        if (options.executor) { clauses.push('e.executor=?'); params.push(options.executor); }
        if (options.status) { clauses.push('t.status=?'); params.push(options.status); }
        if (options.after) {
          clauses.push('(t.updated < ? OR (t.updated = ? AND t.id > ?))');
          params.push(options.after.updated, options.after.updated, options.after.id);
        }
        const rows = db.prepare(`SELECT ${fields} FROM tasks t JOIN task_executors e ON e.task_id=t.id
          WHERE ${clauses.join(' AND ')} ORDER BY t.updated DESC, t.id ASC LIMIT ?`).all(...params, options.limit + 1);
        const more = rows.length > options.limit, page = rows.slice(0, options.limit), last = page.at(-1);
        return {
          tasks: page.map(row => present(row)),
          next_cursor: more ? Buffer.from(JSON.stringify({ v: 1, updated: last.updated, id: last.id, filter: options.filter })).toString('base64url') : null,
        };
      });
    },
    getTask(id) {
      if (typeof id !== 'string' || !taskId.test(id))
        throw failure('OBSERVER_INVALID_TASK', '任务编号格式无效。', 400);
      return read(() => {
        const row = db.prepare(`SELECT ${fields} FROM tasks t JOIN task_executors e ON e.task_id=t.id
          WHERE ${supported} AND t.id=?`).get(...SUPPORTED_EXECUTORS, id);
        return row ? present(row, true) : null;
      });
    },
    async getRouterTopology() {
      const snapshot = read(() => {
        const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ihub_topology_versions'").get();
        if (!table) return { revision: null, nodes: [] };
        const latest = db.prepare(`SELECT revision, length(CAST(nodes AS BLOB)) AS size
          FROM ihub_topology_versions ORDER BY revision DESC LIMIT 1`).get();
        if (!latest) return { revision: 0, nodes: [] };
        if (!Number.isSafeInteger(latest.revision) || latest.revision < 1 || latest.size > 4 * 1024 * 1024)
          throw failure('OBSERVER_INCOMPATIBLE_SOURCE', 'iHub 拓扑快照无效。');

        // Extract public fields in SQLite so prompts never enter the projection.
        const rows = db.prepare(`SELECT json_extract(node.value,'$.id') AS id,
          json_extract(node.value,'$.parent_id') AS parent_id,
          json_extract(node.value,'$.responsibility') AS responsibility
          FROM ihub_topology_versions AS snapshot, json_each(snapshot.nodes) AS node
          WHERE snapshot.revision=? AND node.type='object' ORDER BY node.key LIMIT 65`).all(latest.revision);
        if (rows.length > 64 || rows.some(row => typeof row.id !== 'string' || row.id.length > 64 ||
          row.parent_id !== null && (typeof row.parent_id !== 'string' || row.parent_id.length > 64) ||
          typeof row.responsibility !== 'string' || row.responsibility.length > 1024))
          throw failure('OBSERVER_INCOMPATIBLE_SOURCE', 'iHub 拓扑节点无效。');
        return { revision: latest.revision, nodes: rows.map(({id, parent_id, responsibility}) =>
          ({ id, ...(parent_id === null ? {} : { parent_id }), responsibility })) };
      });
      return { ...snapshot, ...await brokerHealth(root) };
    },
    close() { if (!closed) { closed = true; db.close(); } },
  };
}
