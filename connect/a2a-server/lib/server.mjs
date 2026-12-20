import { createServer } from 'node:http';
import { JsonRpcTransportHandler, ServerCallContext, A2AError } from '@a2a-js/sdk/server';
import { buildAgentCard, verifyBearerToken, MAX_REQUEST_BODY_BYTES } from './config.mjs';
import { createBernardA2ARequestHandler } from './handler.mjs';

function readJsonBody(req, maxBytes = MAX_REQUEST_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('payload_too_large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', reject);
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) {
        reject(Object.assign(new Error('empty_body'), { statusCode: 400 }));
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(Object.assign(new Error('invalid_json'), { statusCode: 400 }));
      }
    });
  });
}

function authenticatePeer(req, peers) {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return null;
  const token = match[1].trim();
  for (const peer of peers) {
    if (verifyBearerToken(token, peer.token)) return peer;
  }
  return null;
}

function writeJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

export function createA2AServer({ config, broker }) {
  let boundPort = config.port;
  const requestHandler = createBernardA2ARequestHandler({
    broker,
    getAgentCard: () => buildAgentCard(config, boundPort),
    syncWaitMs: config.syncWaitMs,
  });
  const transport = new JsonRpcTransportHandler(requestHandler);

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const pathname = url.pathname;

      if (req.method === 'GET' && (pathname === '/health' || pathname === '/healthz')) {
        writeJson(res, 200, { ok: true, service: 'bernard-a2a-server', peers: config.peers.length });
        return;
      }

      if (req.method === 'GET' && (pathname === '/.well-known/agent-card.json' || pathname === '/.well-known/agent.json')) {
        writeJson(res, 200, buildAgentCard(config, boundPort));
        return;
      }

      if (req.method === 'POST' && (pathname === '/' || pathname === '/a2a' || pathname === '/rpc')) {
        const peer = authenticatePeer(req, config.peers);
        if (!peer) {
          res.writeHead(401, {
            'content-type': 'application/json; charset=utf-8',
            'www-authenticate': 'Bearer realm="bernard-a2a"',
          });
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32000, message: 'Unauthorized: valid Bearer token required' },
          }));
          return;
        }

        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          if (err?.statusCode === 413) {
            writeJson(res, 413, {
              jsonrpc: '2.0',
              id: null,
              error: { code: -32600, message: 'Request body too large' },
            });
            return;
          }
          writeJson(res, 400, {
            jsonrpc: '2.0',
            id: null,
            error: A2AError.parseError('Invalid JSON payload').toJSONRPCError(),
          });
          return;
        }

        const callContext = new ServerCallContext(undefined, {
          userName: peer.id,
          isAuthenticated: true,
          peer,
        });

        const result = await transport.handle(body, callContext);

        if (result && typeof result[Symbol.asyncIterator] === 'function') {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
          });
          res.flushHeaders?.();
          let closed = false;
          req.on('close', () => { closed = true; });
          try {
            for await (const frame of result) {
              if (closed || res.writableEnded) break;
              res.write(`data: ${JSON.stringify(frame)}\n\n`);
            }
          } catch (err) {
            if (!closed && !res.writableEnded) {
              const a2aErr = err instanceof A2AError ? err : A2AError.internalError(err?.message || 'Stream error');
              res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: body?.id ?? null, error: a2aErr.toJSONRPCError() })}\n\n`);
            }
          } finally {
            if (!res.writableEnded) res.end();
          }
          return;
        }

        writeJson(res, 200, result);
        return;
      }

      writeJson(res, 404, { error: 'not_found' });
    } catch (err) {
      if (!res.headersSent) {
        const a2aErr = err instanceof A2AError ? err : A2AError.internalError(err?.message || 'Internal error');
        writeJson(res, 500, {
          jsonrpc: '2.0',
          id: null,
          error: a2aErr.toJSONRPCError(),
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  return {
    server,
    async listen() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.host, () => {
          server.off('error', reject);
          const addr = server.address();
          if (addr && typeof addr === 'object') boundPort = addr.port;
          resolve();
        });
      });
      return { host: config.host, port: boundPort };
    },
    async close() {
      await new Promise(resolve => server.close(() => resolve()));
    },
  };
}
