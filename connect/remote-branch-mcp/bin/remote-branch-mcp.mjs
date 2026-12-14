#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';

const HELP_TEXT = `@bernard/remote-branch-mcp — Standalone MCP stdio server for Bernard Remote Runners (Node >=22.19)

Usage:
  remote-branch-mcp [options]

Options:
  --config <path>        Path to remote-runners.json config file (or REMOTE_BRANCH_MCP_CONFIG)
  --caller-id <id>       Stable caller/instance ID for deterministic work_id derivation
                         (or REMOTE_BRANCH_MCP_CALLER_ID; defaults to mcp-<hostname>)
  --artifact-dir <dir>   Absolute directory constraining remote_fetch_artifact save_path writes
                         (or REMOTE_BRANCH_MCP_ARTIFACT_DIR)
  --help, -h             Show this help message and exit

Single-runner environment mode (when --config / REMOTE_BRANCH_MCP_CONFIG is not set):
  REMOTE_RUNNER_URL              Runner HTTP(S) base URL (e.g. http://192.168.1.20:9870)
  REMOTE_RUNNER_TOKEN            Shared auth token (min 16 chars) or REMOTE_RUNNER_TOKEN_FILE
  REMOTE_RUNNER_ID               Optional runner ID (default: "default")
  REMOTE_RUNNER_EXECUTORS        Optional comma-separated executor whitelist
  REMOTE_RUNNER_WORKSPACES       Optional comma-separated workspace whitelist
  REMOTE_RUNNER_MAX_INFLIGHT     Optional max inflight requests (1..64)

MCP tools exposed:
  remote_list_runners, remote_submit, remote_wait, remote_reply_interaction,
  remote_steer, remote_resume, remote_cancel, remote_fetch_artifact
`;

export function parseCliArgs(argv) {
  const flags = {
    help: false,
    configPath: undefined,
    callerId: undefined,
    artifactDir: undefined,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      flags.help = true;
      continue;
    }
    if (!arg.startsWith('--')) {
      throw Object.assign(new Error(`Unexpected positional argument: ${arg}`), { code: 'invalid_cli_argument' });
    }
    const eq = arg.indexOf('=');
    const name = arg.slice(2, eq < 0 ? undefined : eq);
    const takeValue = () => {
      if (eq >= 0) {
        const val = arg.slice(eq + 1);
        if (!val) throw Object.assign(new Error(`Missing value for --${name}`), { code: 'invalid_cli_argument' });
        return val;
      }
      const next = argv[++i];
      if (!next || next.startsWith('--')) {
        throw Object.assign(new Error(`Missing value for --${name}`), { code: 'invalid_cli_argument' });
      }
      return next;
    };

    if (name === 'config') {
      if (flags.configPath !== undefined) throw Object.assign(new Error('Duplicate --config option'), { code: 'invalid_cli_argument' });
      flags.configPath = takeValue();
    } else if (name === 'caller-id') {
      if (flags.callerId !== undefined) throw Object.assign(new Error('Duplicate --caller-id option'), { code: 'invalid_cli_argument' });
      flags.callerId = takeValue();
    } else if (name === 'artifact-dir') {
      if (flags.artifactDir !== undefined) throw Object.assign(new Error('Duplicate --artifact-dir option'), { code: 'invalid_cli_argument' });
      flags.artifactDir = takeValue();
    } else {
      throw Object.assign(new Error(`Unknown option: --${name}`), { code: 'invalid_cli_argument' });
    }
  }

  return flags;
}

export async function runCli(argv = process.argv.slice(2), env = process.env) {
  const flags = parseCliArgs(argv);
  if (flags.help) {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  let mod;
  try {
    mod = await import('../dist/index.js');
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND') {
      throw Object.assign(
        new Error('Compiled package not found at dist/index.js. Run "npm run build" in @bernard/remote-branch-mcp first.'),
        { code: 'package_not_built' },
      );
    }
    throw err;
  }

  const config = mod.loadMcpConfig({
    configPath: flags.configPath,
    callerId: flags.callerId,
    artifactDir: flags.artifactDir,
    env,
  });

  await mod.startMcpServer({ config });
  return 0;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href;
  } catch {
    return import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
  }
}

if (isMainModule()) {
  runCli().then(
    (code) => {
      if (code) process.exit(code);
    },
    (err) => {
      const payload = {
        error: {
          code: typeof err?.code === 'string' ? err.code : 'remote_mcp_startup_failed',
          message: String(err?.message || err),
        },
      };
      process.stderr.write(`${JSON.stringify(payload)}\n`);
      process.exit(err?.code === 'invalid_cli_argument' ? 2 : 1);
    },
  );
}
