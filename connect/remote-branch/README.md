# Remote Branch (Phase 1: `codex-cli`)

Allows a Bernard instance (**A**) to dispatch tasks over trusted-LAN HTTP long-polling to a lightweight standalone runner (**B**) hosting bare executors (`codex-cli` in Phase 1) without running `main`, memory, or IM channels on **B**.

## Architecture

- **A side (`lib/remote-branch-executor.mjs`)**: Registers `remote:<runnerId>:codex-cli` via `ExecutorRegistry` (`consumesLocalSlot: false`, no `specialist` so Observer stays clean), configured via optional `config/remote-runners.json` (projected to `.bernard/agent/remote-runners.json`).
- **B side (`bin/remote-runner.mjs` + `lib/runner-server.mjs` + `lib/codex-driver.mjs` + `lib/runner-store.mjs`)**: Standalone Node HTTP server with `timingSafeEqual` token auth, SQLite ledger (`runs`, `events`, `interactions`, `artifacts`), per-workspace concurrency lock, 3/5/3 loop/outbound guard hooks, native approval/input/elicitation/plan forwarding, and chunked SHA-256 Markdown/HTML artifact transfer.

## Quick Start

1. Generate a shared token on **B**:
   ```sh
   node connect/remote-branch/bin/remote-runner.mjs --generate-token
   ```
2. Create a `0600` runner config on **B** (explicit listen host, never default `0.0.0.0`):
   ```json
   {
     "runner_id": "dev-mac",
     "description": "局域网开发机 Codex runner",
     "listen": { "host": "192.168.1.20", "port": 9870 },
     "auth_token_env": "REMOTE_RUNNER_TOKEN",
     "state_dir": "/path/to/runner-state",
     "allowed_executors": ["codex-cli"],
     "workspace_roots": ["/path/to/workspaces"],
     "workspaces": { "my-repo": "/path/to/workspaces/my-repo" },
     "max_concurrent": 2,
     "codex": {
       "native_options": { "sandbox": "workspace-write", "approvalPolicy": "on-request" }
     }
   }
   ```
3. Start the runner on **B**:
   ```sh
   REMOTE_RUNNER_TOKEN="<token>" node --experimental-strip-types connect/remote-branch/bin/remote-runner.mjs --config /path/to/runner.json
   ```
4. Configure `config/remote-runners.json` and put `BERNARD_REMOTE_DEV_MAC_TOKEN="<token>"` in `config/.env` on **A**, then run `./start.sh --check`.

## Validation

```sh
npm run test:remote-branch
```
