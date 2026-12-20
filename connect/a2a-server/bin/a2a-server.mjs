#!/usr/bin/env node
import { loadA2AConfig } from '../lib/config.mjs';
import { createBrokerClient } from '../lib/broker-client.mjs';
import { createA2AServer } from '../lib/server.mjs';

const configPath = process.argv[2] || process.env.BERNARD_A2A_SERVER_CONFIG || '';
const brokerToken = process.env.BERNARD_A2A_INGRESS_TOKEN || '';
delete process.env.BERNARD_A2A_INGRESS_TOKEN;

if (!configPath) {
  process.stderr.write('Usage: a2a-server.mjs <config-path> (or set BERNARD_A2A_SERVER_CONFIG)\n');
  process.exit(2);
}
if (!brokerToken || brokerToken.length < 16) {
  process.stderr.write('BERNARD_A2A_INGRESS_TOKEN is required\n');
  process.exit(2);
}

const config = loadA2AConfig(configPath, process.env);
const broker = createBrokerClient({ socketPath: config.socket, token: brokerToken });
const app = createA2AServer({ config, broker });

const { host, port } = await app.listen();
process.stdout.write(`Bernard A2A Server listening on http://${host}:${port} (peers=${config.peers.length})\n`);

let closing = false;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  await app.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
