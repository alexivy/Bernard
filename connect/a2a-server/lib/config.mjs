import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { timingSafeEqual } from 'node:crypto';

export const DEFAULT_A2A_HOST = '127.0.0.1';
export const DEFAULT_A2A_PORT = 9845;
export const DEFAULT_SYNC_WAIT_MS = 30000;
export const MAX_SYNC_WAIT_MS = 300000;
export const MAX_REQUEST_BODY_BYTES = 26 * 1024 * 1024;

export function verifyBearerToken(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !provided || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function normalizePeer(raw, index, env = process.env) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`a2a-server.json peers[${index}] must be an object`);
  }
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id || !/^[a-zA-Z0-9._-]{1,64}$/.test(id)) {
    throw new Error(`a2a-server.json peers[${index}].id must match /^[a-zA-Z0-9._-]{1,64}$/`);
  }
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 120) : id;
  let token = '';
  if (typeof raw.token === 'string' && raw.token.trim()) {
    token = raw.token.trim();
  } else if (typeof raw.token_env === 'string' && raw.token_env.trim()) {
    const envName = raw.token_env.trim();
    token = typeof env[envName] === 'string' ? env[envName].trim() : '';
    if (!token) {
      throw new Error(`a2a-server.json peers[${index}] missing token in env ${envName}`);
    }
  } else {
    throw new Error(`a2a-server.json peers[${index}] requires token or token_env`);
  }
  if (token.length < 16) {
    throw new Error(`a2a-server.json peers[${index}] token must be at least 16 characters`);
  }
  return { id, name, token };
}

export function loadA2AConfig(configPath, env = process.env) {
  if (!configPath || !existsSync(configPath)) {
    throw new Error(`A2A server config not found: ${configPath || '(empty)'}`);
  }
  const raw = JSON.parse(readFileSync(configPath, 'utf8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('A2A server config must be a JSON object');
  }
  const host = typeof raw.host === 'string' && raw.host.trim() ? raw.host.trim() : DEFAULT_A2A_HOST;
  const port = Number.isInteger(raw.port) && raw.port >= 0 && raw.port <= 65535 ? raw.port : DEFAULT_A2A_PORT;
  const syncWaitMs = Number.isInteger(raw.sync_wait_ms) && raw.sync_wait_ms >= 0 && raw.sync_wait_ms <= MAX_SYNC_WAIT_MS
    ? raw.sync_wait_ms
    : DEFAULT_SYNC_WAIT_MS;
  const socket = typeof raw.socket === 'string' && raw.socket.trim()
    ? raw.socket.trim()
    : (env.BERNARD_BROKER_SOCKET || join(raw.root || process.cwd(), '.bernard/agent/broker.sock'));
  const instanceName = typeof raw.instance_name === 'string' && raw.instance_name.trim()
    ? raw.instance_name.trim()
    : (env.BERNARD_INSTANCE_NAME || 'Bernard');
  const rawPeers = Array.isArray(raw.peers) ? raw.peers : [];
  if (raw.enabled !== false && rawPeers.length === 0) {
    throw new Error('a2a-server.json requires at least one peer when enabled');
  }
  const seenIds = new Set();
  const peers = rawPeers.map((entry, i) => {
    const peer = normalizePeer(entry, i, env);
    if (seenIds.has(peer.id)) throw new Error(`a2a-server.json duplicate peer id: ${peer.id}`);
    seenIds.add(peer.id);
    return peer;
  });
  const cardOverrides = raw.agent_card && typeof raw.agent_card === 'object' && !Array.isArray(raw.agent_card)
    ? raw.agent_card
    : {};
  return {
    enabled: raw.enabled !== false,
    host,
    port,
    syncWaitMs,
    socket,
    instanceName,
    peers,
    agentCardOverrides: cardOverrides,
  };
}

export function buildAgentCard(config, boundPort) {
  const overrides = config.agentCardOverrides || {};
  const port = boundPort ?? config.port;
  const displayHost = config.host === '0.0.0.0' ? '127.0.0.1' : config.host;
  const url = typeof overrides.url === 'string' && overrides.url.trim()
    ? overrides.url.trim()
    : `http://${displayHost}:${port}/`;
  const defaultSkills = [
    {
      id: 'bernard-general',
      name: 'Bernard Main Assistant',
      description: 'Delegates questions, research, and execution tasks to Bernard main and its configured local/remote branch executors.',
      tags: ['assistant', 'orchestration', 'bernard'],
      inputModes: ['text/plain', 'image/png', 'image/jpeg', 'image/webp', 'application/octet-stream'],
      outputModes: ['text/plain', 'text/markdown', 'text/html'],
    },
  ];
  return {
    protocolVersion: '0.3.0',
    name: typeof overrides.name === 'string' && overrides.name.trim() ? overrides.name.trim() : `${config.instanceName} (Bernard)`,
    description: typeof overrides.description === 'string' && overrides.description.trim()
      ? overrides.description.trim()
      : 'Bernard personal super-agent A2A gateway backed by broker main and branch executors.',
    url,
    preferredTransport: 'JSONRPC',
    version: '0.1.0',
    capabilities: {
      streaming: true,
      pushNotifications: false,
      stateTransitionHistory: false,
    },
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
      },
    },
    security: [{ bearerAuth: [] }],
    defaultInputModes: ['text/plain', 'image/png', 'image/jpeg', 'image/webp', 'application/octet-stream'],
    defaultOutputModes: ['text/plain', 'text/markdown', 'text/html'],
    skills: Array.isArray(overrides.skills) && overrides.skills.length ? overrides.skills : defaultSkills,
  };
}
