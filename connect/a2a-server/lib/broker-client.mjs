import { createConnection } from 'node:net';

export const BRANCH_PROTOCOL_VERSION = 1;

export function createBrokerClient({ socketPath, token, timeoutMs = 30000 }) {
  if (!socketPath) throw new Error('broker socketPath is required');
  if (!token || token.length < 16) throw new Error('broker a2a ingress token is required');

  function call(payload, callTimeoutMs = timeoutMs) {
    return new Promise((resolve, reject) => {
      const sock = createConnection(socketPath);
      let settled = false;
      let buffer = '';
      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sock.destroy();
        if (err) reject(err);
        else resolve(value);
      };
      const timer = setTimeout(() => finish(new Error('broker_rpc_timeout')), callTimeoutMs);
      timer.unref?.();
      sock.on('error', err => finish(err));
      sock.on('connect', () => {
        const frame = {
          ...payload,
          version: BRANCH_PROTOCOL_VERSION,
          source_kind: 'a2a',
          token,
        };
        sock.write(JSON.stringify(frame) + '\n');
      });
      sock.on('data', chunk => {
        buffer += chunk.toString('utf8');
        const idx = buffer.indexOf('\n');
        if (idx < 0) return;
        const line = buffer.slice(0, idx).trim();
        try {
          const res = JSON.parse(line);
          if (res.ok === false) finish(new Error(res.error || 'broker_rpc_failed'));
          else finish(null, res.data !== undefined ? res.data : res);
        } catch (err) {
          finish(err);
        }
      });
      sock.on('end', () => {
        if (!settled) finish(new Error('broker_rpc_eof'));
      });
    });
  }

  return {
    handshake() {
      return call({ op: 'branch_handshake' });
    },
    submitWork(input) {
      return call({ op: 'branch_submit_work', ...input });
    },
    updateWork(input) {
      return call({ op: 'branch_update_work', ...input });
    },
    replyQuestion(input) {
      return call({ op: 'branch_reply_question', ...input });
    },
    cancelWork(input) {
      return call({ op: 'branch_cancel_work', ...input });
    },
    getWorkState(input) {
      return call({ op: 'branch_get_work_state', ...input });
    },
    pollEvents(input) {
      const waitMs = Math.min(15000, Math.max(0, Number(input.wait_ms) || 0));
      return call({ op: 'branch_poll_events', ...input, wait_ms: waitMs }, Math.max(timeoutMs, waitMs + 10000));
    },
    fetchArtifact(input) {
      return call({ op: 'branch_fetch_artifact', ...input });
    },
  };
}
