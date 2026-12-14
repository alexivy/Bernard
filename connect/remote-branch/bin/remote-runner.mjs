#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { loadRunnerConfig } from '../lib/protocol.mjs';
import { createRemoteRunnerServer } from '../lib/runner-server.mjs';

if (process.platform !== 'win32') process.umask(0o077);

const args = process.argv.slice(2);
if (args.includes('--generate-token')) {
  process.stdout.write(randomBytes(32).toString('hex') + '\n');
  process.exit(0);
}

const idx = args.indexOf('--config');
const configPath = idx >= 0 ? args[idx + 1] : process.env.BERNARD_REMOTE_RUNNER_CONFIG;
if (!configPath) {
  process.stderr.write('Usage: remote-runner.mjs --config <absolute-0600-config.json> | --generate-token\n');
  process.exit(2);
}

const config = loadRunnerConfig(resolve(configPath));
const runner = createRemoteRunnerServer({ config });
const bound = await runner.listen();
process.stdout.write(`[remote-runner] id=${config.runner_id} listening=${bound.url} executors=${config.allowed_executors.join(',')} recovered=${runner.recovered.length}\n`);

let shuttingDown = false;
const shutdown = async sig => {
  if (shuttingDown) return;
  shuttingDown = true;
  process.stdout.write(`[remote-runner] received ${sig}, shutting down...\n`);
  await runner.close();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
