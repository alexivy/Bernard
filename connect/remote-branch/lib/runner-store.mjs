import { randomUUID } from 'node:crypto';
import { shortId } from './protocol.mjs';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MAX_EVENT_PAYLOAD_BYTES } from './protocol.mjs';

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'interrupted', 'waiting_reply']);
const parse = value => (value ? JSON.parse(String(value)) : undefined);

function boundedPayload(payload) {
  const raw = JSON.stringify(payload ?? {});
  if (Buffer.byteLength(raw, 'utf8') <= MAX_EVENT_PAYLOAD_BYTES) return raw;
  const slim = {
    ...(payload?.kind !== undefined ? { kind: String(payload.kind) } : {}),
    ...(payload?.call_id !== undefined ? { call_id: String(payload.call_id) } : {}),
    ...(payload?.background !== undefined ? { background: String(payload.background).slice(0, 2000) } : {}),
    ...(payload?.phase !== undefined ? { phase: String(payload.phase).slice(0, 120) } : {}),
    ...(payload?.message !== undefined ? { message: String(payload.message).slice(0, 4000) + '\n[事件正文已截断]' } : {}),
    ...(payload?.report !== undefined ? { report: String(payload.report).slice(0, 10000) + '\n[复盘正文已截断]' } : {}),
    ...(payload?.error !== undefined ? { error: String(payload.error).slice(0, 4000) } : {}),
    ...(payload?.review_id !== undefined ? { review_id: String(payload.review_id) } : {}),
    ...(payload?.interaction_id !== undefined ? { interaction_id: String(payload.interaction_id) } : {}),
    ...(payload?.artifact_id !== undefined ? { artifact_id: String(payload.artifact_id) } : {}),
    ...(payload?.artifact !== undefined ? { artifact: payload.artifact } : {}),
    ...(payload?.candidate_meta !== undefined ? { candidate_meta: payload.candidate_meta } : {}),
    ...(payload?.delivery_key !== undefined ? { delivery_key: String(payload.delivery_key) } : {}),
    ...(payload?.receipt !== undefined ? { receipt: payload.receipt } : {}),
    truncated: true,
  };
  return JSON.stringify(slim);
}

/** Persistent SQLite ledger for the standalone remote runner.
 * Owns runs, monotonic events, stateful pending interactions, and artifacts. */
export class RunnerStore {
  constructor(filename) {
    mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
    this.filename = filename;
    this.db = new DatabaseSync(filename);
    this.waiters = new Map();
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS runs (
        work_id TEXT PRIMARY KEY,
        parent_instance_id TEXT NOT NULL,
        parent_task_id TEXT NOT NULL,
        parent_revision INTEGER NOT NULL,
        executor TEXT NOT NULL,
        title TEXT NOT NULL,
        workspace_key TEXT NOT NULL,
        workspace_dir TEXT NOT NULL,
        output_dir TEXT NOT NULL,
        status TEXT NOT NULL,
        pid_group INTEGER,
        session_id TEXT,
        prior_option_keys TEXT NOT NULL DEFAULT '[]',
        last_resume_key TEXT,
        result_text TEXT,
        error TEXT,
        created INTEGER NOT NULL,
        updated INTEGER NOT NULL,
        ended INTEGER
      );
      CREATE INDEX IF NOT EXISTS runs_by_status ON runs(status, updated);
      CREATE INDEX IF NOT EXISTS runs_by_workspace ON runs(workspace_dir, status);
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        work_id TEXT NOT NULL,
        parent_revision INTEGER NOT NULL,
        kind TEXT NOT NULL,
        payload TEXT NOT NULL,
        created INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_by_work ON events(work_id, seq);
      CREATE TABLE IF NOT EXISTS interactions (
        interaction_id TEXT PRIMARY KEY,
        work_id TEXT NOT NULL,
        parent_revision INTEGER NOT NULL,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL,
        choices TEXT NOT NULL,
        payload TEXT,
        status TEXT NOT NULL,
        response TEXT,
        expires_at INTEGER NOT NULL,
        created INTEGER NOT NULL,
        updated INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS interactions_by_work ON interactions(work_id, status, created);
      CREATE TABLE IF NOT EXISTS artifacts (
        artifact_id TEXT PRIMARY KEY,
        work_id TEXT NOT NULL,
        parent_revision INTEGER NOT NULL,
        name TEXT NOT NULL,
        format TEXT NOT NULL,
        path TEXT NOT NULL,
        size INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        created INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS artifacts_by_work ON artifacts(work_id, created);
      CREATE TABLE IF NOT EXISTS deliveries (
        delivery_key TEXT PRIMARY KEY,
        work_id TEXT NOT NULL,
        parent_revision INTEGER NOT NULL,
        text TEXT NOT NULL,
        status TEXT NOT NULL,
        receipt TEXT,
        created INTEGER NOT NULL,
        updated INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS deliveries_by_work ON deliveries(work_id, created);
    `);
    const runCols = new Set(this.db.prepare('PRAGMA table_info(runs)').all().map(r => String(r.name)));
    if (!runCols.has('prior_option_keys')) {
      this.db.exec("ALTER TABLE runs ADD COLUMN prior_option_keys TEXT NOT NULL DEFAULT '[]'");
    }
    if (!runCols.has('last_resume_key')) {
      this.db.exec('ALTER TABLE runs ADD COLUMN last_resume_key TEXT');
    }
  }

  getRun(workId) {
    const row = this.db.prepare('SELECT * FROM runs WHERE work_id=?').get(workId);
    if (!row) return undefined;
    let priorOptionKeys = [];
    try {
      const parsed = JSON.parse(String(row.prior_option_keys || '[]'));
      if (Array.isArray(parsed)) priorOptionKeys = parsed.map(String);
    } catch {}
    return { ...row, prior_option_keys: priorOptionKeys };
  }

  activeRunCount() {
    return Number(this.db.prepare("SELECT COUNT(*) AS n FROM runs WHERE status='running'").get().n);
  }

  hasActiveWorkspace(workspaceDir, excludeWorkId = '') {
    return !!this.db.prepare("SELECT 1 FROM runs WHERE workspace_dir=? AND status='running' AND work_id!=? LIMIT 1")
      .get(workspaceDir, excludeWorkId);
  }

  createRun(entry) {
    const now = Date.now();
    const priorKeys = JSON.stringify([...new Set((entry.prior_option_keys || []).map(String))].sort());
    this.db.prepare(`
      INSERT INTO runs(work_id,parent_instance_id,parent_task_id,parent_revision,executor,title,workspace_key,workspace_dir,output_dir,status,pid_group,session_id,prior_option_keys,result_text,error,created,updated,ended)
      VALUES(?,?,?,?,?,?,?,?,?,'running',NULL,NULL,?,NULL,NULL,?,?,NULL)
    `).run(
      entry.work_id, entry.parent_instance_id, entry.parent_task_id, entry.parent_revision,
      entry.executor, entry.title, entry.workspace_key, entry.workspace_dir, entry.output_dir,
      priorKeys, now, now,
    );
    return this.getRun(entry.work_id);
  }

  resumeRun(entry) {
    const workId = entry.work_id ?? entry.workId;
    const parentRevision = Number(entry.parent_revision ?? entry.parentRevision);
    const title = entry.title;
    const outputDir = entry.output_dir ?? entry.outputDir;
    const priorKeys = JSON.stringify([...new Set((entry.prior_option_keys ?? entry.priorOptionKeys ?? []).map(String))].sort());
    const resumeKey = entry.resume_key ?? entry.resumeKey ?? null;
    const now = Date.now();
    const res = this.db.prepare(`
      UPDATE runs
      SET parent_revision=?, title=?, output_dir=?, prior_option_keys=?, last_resume_key=?,
          status='running', pid_group=NULL, result_text=NULL, error=NULL, updated=?, ended=NULL
      WHERE work_id=? AND status IN ('completed','failed','cancelled','interrupted','waiting_reply')
    `).run(parentRevision, title, outputDir, priorKeys, resumeKey, now, workId);
    if (res.changes === 0) return undefined;
    this.notify(workId);
    return this.getRun(workId);
  }

  setPidGroup(workId, pidGroup) {
    this.db.prepare('UPDATE runs SET pid_group=?,updated=? WHERE work_id=?').run(pidGroup ?? null, Date.now(), workId);
  }

  setSessionId(workId, sessionId) {
    this.db.prepare('UPDATE runs SET session_id=?,updated=? WHERE work_id=?').run(sessionId ?? null, Date.now(), workId);
  }

  finishRun(workId, status, { resultText = null, error = null } = {}) {
    if (!TERMINAL_STATUSES.has(status)) throw Error('runner_invalid_terminal_status');
    const now = Date.now();
    const res = this.db.prepare(`
      UPDATE runs SET status=?,result_text=COALESCE(?,result_text),error=COALESCE(?,error),pid_group=NULL,updated=?,ended=?
      WHERE work_id=? AND status='running'
    `).run(status, resultText, error, now, now, workId);
    if (res.changes > 0) this.notify(workId);
    return res.changes > 0;
  }

  appendEvent(workId, parentRevision, kind, payload = {}, eventId = randomUUID()) {
    const now = Date.now();
    const serialized = boundedPayload(payload);
    const info = this.db.prepare(`
      INSERT INTO events(event_id,work_id,parent_revision,kind,payload,created) VALUES(?,?,?,?,?,?)
    `).run(eventId, workId, parentRevision, kind, serialized, now);
    this.notify(workId);
    return {
      seq: Number(info.lastInsertRowid),
      event_id: eventId,
      work_id: workId,
      parent_revision: parentRevision,
      kind,
      payload: JSON.parse(serialized),
      created: now,
    };
  }

  pollEvents(workId, afterSeq = 0, limit = 50) {
    const boundedLimit = Math.max(1, Math.min(200, Number(limit) || 50));
    const rows = this.db.prepare(`
      SELECT seq,event_id,work_id,parent_revision,kind,payload,created
      FROM events WHERE work_id=? AND seq>? ORDER BY seq ASC LIMIT ?
    `).all(workId, Number(afterSeq) || 0, boundedLimit);
    return rows.map(row => ({
      seq: Number(row.seq),
      event_id: String(row.event_id),
      work_id: String(row.work_id),
      parent_revision: Number(row.parent_revision),
      kind: String(row.kind),
      payload: JSON.parse(String(row.payload)),
      created: Number(row.created),
    }));
  }

  latestSeq(workId) {
    const row = this.db.prepare('SELECT MAX(seq) AS seq FROM events WHERE work_id=?').get(workId);
    return Number(row?.seq || 0);
  }

  createInteraction({ interactionId, workId, parentRevision, kind, summary, choices, payload, ttlMs }) {
    if (!interactionId) {
      interactionId = shortId('i');
      while (this.getInteraction(interactionId)) interactionId = shortId('i');
    }
    const now = Date.now(), expiresAt = now + ttlMs;
    this.db.prepare(`
      INSERT INTO interactions(interaction_id,work_id,parent_revision,kind,summary,choices,payload,status,response,expires_at,created,updated)
      VALUES(?,?,?,?,?,?,?,'pending',NULL,?,?,?)
    `).run(
      interactionId, workId, parentRevision, kind, String(summary || ''),
      JSON.stringify(choices || []), payload === undefined ? null : JSON.stringify(payload),
      expiresAt, now, now,
    );
    this.appendEvent(workId, parentRevision, 'question', {
      interaction_id: interactionId,
      kind,
      summary: String(summary || '').slice(0, 8000),
      choices,
      expires_at: expiresAt,
    });
    return this.getInteraction(interactionId);
  }

  getInteraction(interactionId) {
    const row = this.db.prepare('SELECT * FROM interactions WHERE interaction_id=?').get(interactionId);
    if (!row) return undefined;
    return {
      interaction_id: String(row.interaction_id),
      work_id: String(row.work_id),
      parent_revision: Number(row.parent_revision),
      kind: String(row.kind),
      summary: String(row.summary),
      choices: JSON.parse(String(row.choices)),
      payload: parse(row.payload),
      status: String(row.status),
      response: parse(row.response),
      expires_at: Number(row.expires_at),
      created: Number(row.created),
      updated: Number(row.updated),
    };
  }

  expireStaleInteractions(workId) {
    const now = Date.now();
    const expired = workId
      ? this.db.prepare("SELECT interaction_id,work_id,parent_revision FROM interactions WHERE work_id=? AND status='pending' AND expires_at<=?").all(workId, now)
      : this.db.prepare("SELECT interaction_id,work_id,parent_revision FROM interactions WHERE status='pending' AND expires_at<=?").all(now);
    for (const row of expired) {
      const changed = this.db.prepare("UPDATE interactions SET status='expired',updated=? WHERE interaction_id=? AND status='pending'").run(now, row.interaction_id).changes;
      if (changed > 0) {
        this.appendEvent(String(row.work_id), Number(row.parent_revision), 'interaction_closed', {
          interaction_id: String(row.interaction_id),
          reason: 'expired',
        });
      }
    }
    return expired.map(row => String(row.interaction_id));
  }

  pendingInteractions(workId) {
    this.expireStaleInteractions(workId);
    const rows = this.db.prepare("SELECT * FROM interactions WHERE work_id=? AND status='pending' ORDER BY created ASC").all(workId);
    return rows.map(row => ({
      interaction_id: String(row.interaction_id),
      work_id: String(row.work_id),
      parent_revision: Number(row.parent_revision),
      kind: String(row.kind),
      summary: String(row.summary),
      choices: JSON.parse(String(row.choices)),
      payload: parse(row.payload),
      expires_at: Number(row.expires_at),
      created: Number(row.created),
    }));
  }

  respondInteraction(interactionId, response) {
    const now = Date.now();
    const row = this.getInteraction(interactionId);
    if (!row) return { accepted: false, reason: 'interaction_not_found' };
    if (row.status !== 'pending' || row.expires_at <= now) {
      if (row.status === 'pending' && row.expires_at <= now) this.expireStaleInteractions(row.work_id);
      return { accepted: false, reason: 'question_stale' };
    }
    const changed = this.db.prepare("UPDATE interactions SET status='responded',response=?,updated=? WHERE interaction_id=? AND status='pending'")
      .run(JSON.stringify(response), now, interactionId).changes;
    if (!changed) return { accepted: false, reason: 'question_stale' };
    this.appendEvent(row.work_id, row.parent_revision, 'interaction_closed', {
      interaction_id: interactionId,
      reason: 'responded',
    });
    return { accepted: true, interaction: this.getInteraction(interactionId) };
  }

  closeInteraction(interactionId, reason = 'cancelled') {
    const now = Date.now();
    const row = this.getInteraction(interactionId);
    if (!row || row.status !== 'pending') return false;
    const status = reason === 'expired' ? 'expired' : 'cancelled';
    const changed = this.db.prepare("UPDATE interactions SET status=?,updated=? WHERE interaction_id=? AND status='pending'")
      .run(status, now, interactionId).changes;
    if (changed > 0) {
      this.appendEvent(row.work_id, row.parent_revision, 'interaction_closed', {
        interaction_id: interactionId,
        reason,
      });
    }
    return changed > 0;
  }

  cancelWorkInteractions(workId, reason = 'work_ended') {
    const rows = this.db.prepare("SELECT interaction_id FROM interactions WHERE work_id=? AND status='pending'").all(workId);
    for (const row of rows) this.closeInteraction(String(row.interaction_id), reason);
  }

  recordArtifact({ artifactId = randomUUID(), workId, parentRevision, name, format, path, size, sha256, emitEvent = true }) {
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO artifacts(artifact_id,work_id,parent_revision,name,format,path,size,sha256,created)
      VALUES(?,?,?,?,?,?,?,?,?)
    `).run(artifactId, workId, parentRevision, name, format, path, size, sha256, now);
    if (emitEvent) {
      this.appendEvent(workId, parentRevision, 'artifact', {
        artifact_id: artifactId,
        name,
        format,
        size,
        sha256,
      });
    }
    return this.getArtifact(artifactId);
  }

  getArtifact(artifactId) {
    const row = this.db.prepare('SELECT * FROM artifacts WHERE artifact_id=?').get(artifactId);
    if (!row) return undefined;
    return {
      artifact_id: String(row.artifact_id),
      work_id: String(row.work_id),
      parent_revision: Number(row.parent_revision),
      name: String(row.name),
      format: String(row.format),
      path: String(row.path),
      size: Number(row.size),
      sha256: String(row.sha256),
      created: Number(row.created),
    };
  }

  listArtifacts(workId) {
    return this.db.prepare('SELECT artifact_id,name,format,size,sha256,created FROM artifacts WHERE work_id=? ORDER BY created ASC')
      .all(workId)
      .map(row => ({
        artifact_id: String(row.artifact_id),
        name: String(row.name),
        format: String(row.format),
        size: Number(row.size),
        sha256: String(row.sha256),
        created: Number(row.created),
      }));
  }

  getDelivery(deliveryKey) {
    const row = this.db.prepare('SELECT * FROM deliveries WHERE delivery_key=?').get(deliveryKey);
    if (!row) return undefined;
    return {
      delivery_key: String(row.delivery_key),
      work_id: String(row.work_id),
      parent_revision: Number(row.parent_revision),
      text: String(row.text),
      status: String(row.status),
      receipt: parse(row.receipt) ?? null,
      created: Number(row.created),
      updated: Number(row.updated),
    };
  }

  recordDeliveryAccepted(entry) {
    const deliveryKey = String(entry.delivery_key ?? entry.deliveryKey);
    const workId = String(entry.work_id ?? entry.workId);
    const parentRevision = Number(entry.parent_revision ?? entry.parentRevision);
    const text = String(entry.text ?? '');
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO deliveries(delivery_key,work_id,parent_revision,text,status,receipt,created,updated)
      VALUES(?,?,?,?,'accepted',NULL,?,?)
    `).run(deliveryKey, workId, parentRevision, text, now, now);
    return this.getDelivery(deliveryKey);
  }

  markDeliveryDelivered(deliveryKey, receipt) {
    const now = Date.now();
    const res = this.db.prepare(`
      UPDATE deliveries SET status='delivered',receipt=?,updated=? WHERE delivery_key=?
    `).run(JSON.stringify(receipt), now, deliveryKey);
    if (res.changes > 0) {
      const row = this.getDelivery(deliveryKey);
      if (row) this.notify(row.work_id);
      return row;
    }
    return undefined;
  }

  deleteDelivery(deliveryKey) {
    const res = this.db.prepare('DELETE FROM deliveries WHERE delivery_key=?').run(deliveryKey);
    return res.changes > 0;
  }

  listDeliveries(workId) {
    return this.db.prepare('SELECT * FROM deliveries WHERE work_id=? ORDER BY created ASC')
      .all(workId)
      .map(row => ({
        delivery_key: String(row.delivery_key),
        work_id: String(row.work_id),
        parent_revision: Number(row.parent_revision),
        text: String(row.text),
        status: String(row.status),
        receipt: parse(row.receipt) ?? null,
        created: Number(row.created),
        updated: Number(row.updated),
      }));
  }

  /** Clean up orphaned process groups and mark in-flight runs interrupted after a runner crash/restart. */
  recoverOnStartup(killGroup = pid => {
    if (process.platform !== 'win32' && Number.isInteger(pid) && pid > 1 && pid !== process.pid) {
      try { process.kill(-pid, 'SIGTERM'); } catch {}
    }
  }) {
    const running = this.db.prepare("SELECT * FROM runs WHERE status='running'").all();
    const recovered = [];
    for (const row of running) {
      const workId = String(row.work_id);
      const revision = Number(row.parent_revision);
      if (row.pid_group) {
        try { killGroup(Number(row.pid_group)); } catch {}
      }
      this.cancelWorkInteractions(workId, 'runner_restarted');
      this.finishRun(workId, 'interrupted', { error: '远端 runner 重启，在途任务已中断。' });
      this.appendEvent(workId, revision, 'interrupted', {
        error: '远端 runner 重启，在途任务已中断。',
      });
      recovered.push(workId);
    }
    return recovered;
  }

  waitForChange(workId, waitMs, signal) {
    if (waitMs <= 0 || signal?.aborted) return Promise.resolve();
    return new Promise(resolve => {
      let set = this.waiters.get(workId);
      if (!set) { set = new Set(); this.waiters.set(workId, set); }
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        set.delete(done);
        if (!set.size) this.waiters.delete(workId);
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      timer.unref();
      set.add(done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  notify(workId) {
    const set = this.waiters.get(workId);
    if (!set) return;
    for (const wake of [...set]) wake();
  }

  close() {
    for (const set of this.waiters.values()) {
      for (const wake of [...set]) wake();
    }
    this.waiters.clear();
    this.db.close();
  }
}
