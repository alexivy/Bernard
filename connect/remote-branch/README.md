# Remote Branch (Phase 1 + Phase 2: `codex-cli` & `antigravity-cli`)

Allows a Bernard instance (**A**) — or any compatible MCP client — to dispatch tasks over trusted-LAN HTTP long-polling to a lightweight standalone runner (**B**, macOS/Linux/Windows) hosting bare executors (`codex-cli` and `antigravity-cli`) without running `main`, memory, or IM channels on **B**.

## Architecture

- **A side (`lib/remote-branch-executor.mjs`)**: Registers `remote:<runnerId>:<executor>` via `ExecutorRegistry` (`consumesLocalSlot: false`, no `specialist` so Observer stays clean), configured via optional `config/remote-runners.json` (projected to `.bernard/agent/remote-runners.json`). Supports Phase 2 running `steer` (`acceptDelivery` / `inspectDelivery` / `ackDelivery` with `team_deliveries` receipts) and cross-revision same-session `resume` with permission continuity validation.
- **B side (`bin/remote-runner.mjs` + `lib/runner-server.mjs` + `lib/codex-driver.mjs` + `lib/agy-driver.mjs` + `lib/artifacts.mjs` + `lib/runner-store.mjs`)**: Standalone Node HTTP server with `timingSafeEqual` token auth, SQLite ledger (`runs`, `events`, `interactions`, `artifacts`, `deliveries`), per-workspace concurrency lock, 3/5/3 loop & outbound guardrails, native approval/input/elicitation/plan forwarding, chunked SHA-256 Markdown/HTML artifact transfer, running `remote_steer` + `remote_inspect_delivery` deterministic delivery ACK, and cross-revision same-session `remote_resume` (reusing original `session_id` and `workspace_dir` with permission continuity enforcement).

## Phase 2 Protocol Capabilities

`remote_handshake` advertises `capabilities: { signed_requests: false, tls: false, long_poll: true, artifacts: ["markdown", "html"], steer: true, resume: true, delivery_ack: true, memory_read: true, branch_status: true, review: true }`:

- **Core branch status & waiting-reply protocol (`branch_status: true`)**: Exposes `bernard_branch_status` (`progress` / `question` / `artifact`) to remote `codex-cli` / `antigravity-cli` runs via the tool bridge. `question` cleanly interrupts the turn into `waiting_reply` (preserving `session_id`), surfaces `WAITING_FOR_USER` on **A**, and resumes on the same revision & native session once `main` answers via `bernard_answer_question`.
- **Isolated post-completion read-only review (`remote_review` / `remote_cancel_review`)**: Enabled by default when `memory_read: true` on **A** (or overridden via optional `review: true/false` in `config/remote-runners.json`). After business completion, **A**'s `Controller.reviewCompleted` triggers a separate read-only review session on **B** (with `bernard_review_read` and read-only `bernard_mem_memory` over the same long-poll channel) and forwards memory candidates to `main`.
- **Optional remote read-only Bernard-mem proxy + versioned tool cache (`memory_read: true` in A's `config/remote-runners.json`, default `false`)**: Reuses the single-direction A↔B long-poll channel (`remote_poll_events` -> `pending_mem_queries` -> `remote_reply_mem_query`) so plain remote `codex-cli` / `antigravity-cli` runners can read A's `knowledge`/`notebook`/`matter`/`tool` assets via `bernard_mem_memory` (`topics`/`search`/`read`/`revisions` only, never exposing A's host paths or write operations). Tool assets are cached on B under `<state_dir>/mem-tool-cache/` by `(parent_instance_id, tool_id, revision)` with lightweight `not_modified` revalidation and automatic old-revision pruning.

- **Running `remote_steer` + deterministic delivery ACK**: Delivers mid-run follow-up instructions to active `codex-cli` (`turn/steer`) and `antigravity-cli` (`send`) turns with idempotent `delivery_key` deduplication, persisted `deliveries` ledger, `delivery_acked` event, safe `409 work_not_running` (`details.effect === "none"`) rollback when no turn is active, and `502 steer_uncertain` -> `remote_inspect_delivery` verification (no blind resend).
- **Cross-revision same-session `remote_resume`**: Resumes terminal works (`completed` / `failed` / `cancelled` / `interrupted` / `waiting_reply`) strictly inside the original `workspace_dir` (reusing persisted native `session_id` via `codex` `thread/resume` or `agy` `session/resume`, or starting a fresh session in the original workspace if the prior revision ended before establishing a `session_id`). Enforces permission continuity on both A and B (`sandbox`/`approvalPolicy` for Codex, `mode`/`sandbox` for Antigravity): any permission dimension explicitly selected in prior revisions must be re-selected on resume.
- **`remote_get_work_state`**: Reports `parent_revision`, `session_id`, and `resumable` alongside status, active children, pending interactions, and artifacts.

## Quick Start (macOS / Linux)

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

## Windows Runner Setup (`antigravity-cli` / Google Login)

### 1. Pre-flight Self-Check (PowerShell on Windows **B**)

Ensure Node.js `>= 22.19.0` and Antigravity CLI (`agy`) are installed and logged in:

```powershell
node -v
where.exe agy
agy --version
```

If you reuse the host OS user's existing Google login (`native_options.allowSharedOsKeyring: true`, or legacy `use_host_profile: true`), confirm `agy` is already authenticated in your normal terminal before starting the runner.

### 2. Runner Config Template (`C:\BernardRunner\runner.json`)

- **Always-isolated `.gemini` profile**: `HOME`/`USERPROFILE`/`XDG_*` are always isolated under `antigravity.agy_home` (or `<state_dir>/agy-home`). Host `~/.gemini` plugins, hooks, MCP servers, and skills are **never** loaded, and host `~/.gemini/config/hooks.json` is never modified; Bernard installs `bernard-agy-guard` into the isolated `.gemini/config/hooks.json` alongside ACP `branchToolGuard`.
- **Reusing host OS login only (`native_options.allowSharedOsKeyring: true`)**: Reuses the OS keyring/Keychain login without sharing host `.gemini` customizations (on macOS, symlinks only `<agy_home>/Library/Keychains` to the host `~/Library/Keychains`; on Windows/Linux, uses the OS credential store). Legacy `use_host_profile: true` is kept as a login-only alias that also inherits host proxy env vars when `antigravity.proxy` is omitted (still keeping `.gemini` fully isolated).
- **Private instance credentials (`allowSharedOsKeyring: false` or omitted)**: Enforces private credentials (`GEMINI_API_KEY` / `GOOGLE_APPLICATION_CREDENTIALS` / `AGY_ADC_AUTH` / private OAuth file inside `agy_home`).

Example (reusing host OS login with isolated `.gemini`):

```json
{
  "runner_id": "win-pc",
  "description": "局域网 Windows 开发机 Antigravity CLI runner",
  "listen": { "host": "192.168.1.30", "port": 9871 },
  "auth_token_env": "REMOTE_RUNNER_TOKEN",
  "state_dir": "C:\\BernardRunner\\state",
  "allowed_executors": ["antigravity-cli"],
  "workspace_roots": ["C:\\Workspaces"],
  "workspaces": {
    "win-repo": "C:\\Workspaces\\win-repo"
  },
  "max_concurrent": 2,
  "antigravity": {
    "native_options": {
      "mode": "default",
      "allowSharedOsKeyring": true,
      "allowDangerouslySkipPermissions": false,
      "allowTaskPermissionOverrides": false
    }
  }
}
```

Optional fields under `antigravity` (and `runtime_policy` is also supported under `codex`):
- `command`: Absolute path to `agy.exe` or `agy.cmd` (omit to resolve from `PATH`/`PATHEXT`).
- `runtime_policy`: Runner-side default & allowlist policy for model and reasoning level (`default_model`, `allowed_models`, `default_reasoning_level`, `allowed_reasoning_levels`). When an allowlist is set, the matching `default_*` field is required and must be inside the allowlist. If `main` omits a field or sends a value outside the allowlist, the runner automatically falls back to its `default_*` value; caller values inside the allowlist take effect. Advertised via `remote_handshake` so **A**'s `main` sees the policy. Example:
  ```json
  "runtime_policy": {
    "default_model": "<agy-model-id>",
    "allowed_models": ["<agy-model-id>"],
    "default_reasoning_level": "medium",
    "allowed_reasoning_levels": ["medium", "high"]
  }
  ```
- `proxy`: Explicit proxy override (e.g. `{ "HTTPS_PROXY": "http://127.0.0.1:7890" }`); loopback `127.0.0.1,localhost,::1` is always merged into `NO_PROXY`. Omit in `use_host_profile: true` mode to inherit host proxy settings.
- `env`: Extra non-protected environment variables for the ACP host.
- `context_file`: Optional absolute path to a non-symlink regular text/Markdown file (≤ 16 KiB) with executor-specific branch context injected into business turns (excluded from isolated review).

Optional top-level runner context fields in `runner.json`:
- `environment_file`: Optional absolute path to a non-symlink regular text/Markdown file (≤ 32 KiB) describing the remote host environment, toolchains, and workspace conventions. Injected alongside live auto-probed host facts (OS/arch/shell/frozen mode) into every remote branch business run.
- `environment_summary`: Optional short string (≤ 1000 chars) advertised via `remote_handshake` to A's `main` alongside auto-probed host facts (defaults to host facts plus a compact excerpt of `environment_file` when configured).

### 3. Generate Token & Start Runner (PowerShell)

```powershell
# Generate a 64-hex shared token
node connect\remote-branch\bin\remote-runner.mjs --generate-token

# Start runner (bind to your LAN IP, not 0.0.0.0)
$env:REMOTE_RUNNER_TOKEN = "<paste-token-here>"
node --experimental-strip-types connect\remote-branch\bin\remote-runner.mjs --config C:\BernardRunner\runner.json
```

Quick local health check on **B**:

```powershell
Invoke-RestMethod http://192.168.1.30:9871/health
```

### 4. Windows Defender Firewall Hint

Allow inbound TCP on the runner port **only from your trusted LAN subnet (or A's IP)** in an elevated PowerShell:

```powershell
New-NetFirewallRule -DisplayName "Bernard Remote Runner 9871" `
  -Direction Inbound -Protocol TCP -LocalPort 9871 `
  -RemoteAddress 192.168.1.0/24 -Action Allow -Profile Private
```

### 5. Configure **A** (macOS / Linux Bernard)

Add the runner in `config/remote-runners.json` (see `core/config/remote-runners.example.json`), place `BERNARD_REMOTE_WIN_PC_TOKEN="<token>"` in `config/.env`, and verify with `./start.sh --check`. **A** will register `remote:win-pc:antigravity-cli`.

## Validation

```sh
npm run test:remote-branch
npm run test:agy-branch
```
