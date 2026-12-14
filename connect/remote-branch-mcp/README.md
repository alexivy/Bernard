# `@bernard/remote-branch-mcp`

Standalone, zero-runtime-dependency MCP (Model Context Protocol) stdio server for dispatching and controlling tasks on Bernard Remote Runners over HTTP JSON-RPC (`POST /rpc`, protocol v1).

This package is completely self-contained (Node.js `>= 22.19.0` built-ins only at runtime, no external repository imports) and can be copied out of the Bernard repository and built/tested independently.

## Standalone Build & Test

```sh
npm install
npm run build
npm run check
npm test
```

## Configuration

The server supports two configuration modes:

### 1. Multi-runner JSON config (`--config` or `REMOTE_BRANCH_MCP_CONFIG`)

Compatible with Bernard's `config/remote-runners.json` format (optional top-level `caller_id` and `artifact_dir` are also accepted):

```json
{
  "runners": [
    {
      "id": "dev-mac",
      "enabled": true,
      "description": "LAN macOS Codex runner",
      "url": "http://192.168.1.20:9870",
      "auth_token_env": "BERNARD_REMOTE_DEV_MAC_TOKEN",
      "executors": ["codex-cli"],
      "workspaces": ["my-repo"],
      "max_inflight": 4
    },
    {
      "id": "win-pc",
      "enabled": true,
      "description": "LAN Windows Antigravity runner",
      "url": "http://192.168.1.30:9871",
      "auth_token_env": "BERNARD_REMOTE_WIN_PC_TOKEN",
      "executors": ["antigravity-cli"],
      "workspaces": ["win-repo"],
      "max_inflight": 2
    }
  ]
}
```

Each runner entry specifies exactly one of `auth_token`, `auth_token_env`, or `auth_token_file` (on POSIX, token files must be `0600` regular files; Windows skips the POSIX mode bit check).

### 2. Single-runner environment variables

Used automatically when neither `--config` nor `REMOTE_BRANCH_MCP_CONFIG` is set:

| Variable | Required | Description |
| --- | --- | --- |
| `REMOTE_RUNNER_URL` | Yes | Runner HTTP(S) base URL (e.g. `http://192.168.1.20:9870`) |
| `REMOTE_RUNNER_TOKEN` | Yes* | Shared runner token (`>= 16` chars). *Or use `REMOTE_RUNNER_TOKEN_FILE` |
| `REMOTE_RUNNER_ID` | No | Local runner alias (default: `default`) |
| `REMOTE_RUNNER_EXECUTORS` | No | Comma-separated executor allowlist (e.g. `codex-cli,antigravity-cli`) |
| `REMOTE_RUNNER_WORKSPACES` | No | Comma-separated workspace allowlist |
| `REMOTE_RUNNER_MAX_INFLIGHT` | No | Max inflight requests (`1..64`, default `8`) |
| `REMOTE_BRANCH_MCP_CALLER_ID` | No | Stable caller/instance ID for deterministic `work_id` derivation (default: `mcp-<hostname>`) |
| `REMOTE_BRANCH_MCP_ARTIFACT_DIR` | No | Absolute directory constraining `remote_fetch_artifact` `save_path` writes |

### CLI Options

```sh
node bin/remote-branch-mcp.mjs \
  --config /absolute/path/to/remote-runners.json \
  --caller-id my-laptop \
  --artifact-dir /absolute/path/to/artifacts
```

Run `node bin/remote-branch-mcp.mjs --help` for full CLI usage.

## Exposed MCP Tools

| Tool | Purpose |
| --- | --- |
| `remote_list_runners` | Probe configured runners via `remote_handshake` (live executors, workspaces, capabilities, reachability) |
| `remote_submit` | Submit work (`runner_id`, `executor`, `title`, `instruction`, optional `workspace`, `native_options`, `runtime`, `task_id`, `wait_seconds` `0..20`) |
| `remote_wait` | Long-poll events (`wait_seconds` `0..20`, default `15`; `0` = non-blocking status snapshot) with automatic terminal state read-through |
| `remote_reply_interaction` | Respond to pending native approvals, clarification questions, elicitation forms, or plan confirmations |
| `remote_steer` | Send mid-run steering text (`revision` auto-resolved from work state if omitted) |
| `remote_resume` | Resume finished/interrupted work in its existing native session (`revision` auto-incremented by `+1` if omitted) |
| `remote_cancel` | Cancel an active work item (idempotent on terminal work) |
| `remote_fetch_artifact` | Chunked artifact download with mandatory SHA-256 verification; inline UTF-8 return (with truncation hint for large files) or safe atomic `save_path` write |

## MCP Client Configuration Examples

### Claude Code (`~/.claude.json` or `.mcp.json`)

```json
{
  "mcpServers": {
    "remote-branch": {
      "command": "node",
      "args": [
        "/ABS/PATH/TO/remote-branch-mcp/bin/remote-branch-mcp.mjs",
        "--config",
        "/ABS/PATH/TO/remote-runners.json",
        "--artifact-dir",
        "/ABS/PATH/TO/artifacts"
      ],
      "env": {
        "BERNARD_REMOTE_DEV_MAC_TOKEN": "<runner-token>"
      }
    }
  }
}
```

### Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.remote-branch]
command = "node"
args = [
  "/ABS/PATH/TO/remote-branch-mcp/bin/remote-branch-mcp.mjs",
  "--caller-id",
  "codex-workstation",
  "--artifact-dir",
  "/ABS/PATH/TO/artifacts"
]

[mcp_servers.remote-branch.env]
REMOTE_RUNNER_URL = "http://192.168.1.20:9870"
REMOTE_RUNNER_TOKEN = "<runner-token>"
REMOTE_RUNNER_ID = "dev-mac"
```

### Antigravity (`mcp_config.json`)

```json
{
  "mcpServers": {
    "remote-branch": {
      "command": "node",
      "args": [
        "/ABS/PATH/TO/remote-branch-mcp/bin/remote-branch-mcp.mjs",
        "--config",
        "/ABS/PATH/TO/remote-runners.json"
      ],
      "env": {
        "BERNARD_REMOTE_DEV_MAC_TOKEN": "<runner-token>",
        "REMOTE_BRANCH_MCP_CALLER_ID": "antigravity-host"
      }
    }
  }
}
```

### Cursor (`.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "remote-branch": {
      "command": "node",
      "args": [
        "/ABS/PATH/TO/remote-branch-mcp/bin/remote-branch-mcp.mjs"
      ],
      "env": {
        "REMOTE_RUNNER_URL": "http://192.168.1.20:9870",
        "REMOTE_RUNNER_TOKEN": "<runner-token>",
        "REMOTE_RUNNER_ID": "dev-mac",
        "REMOTE_RUNNER_EXECUTORS": "codex-cli",
        "REMOTE_RUNNER_WORKSPACES": "my-repo"
      }
    }
  }
}
```
