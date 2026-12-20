# Bernard

[中文](README.md) | **English**

A single-entrypoint, long-lived personal assistant built on unmodified upstream Pi and a multi-executor collaboration architecture.

`Bernard` brings long-running conversations, task delegation, cross-tool and cross-device execution, shared long-term memory (`Bernard-mem`), a built-in Webchat, and 13 IM channels under one unified control plane. You talk continuously to a single `main` assistant, which uses long-term memory to understand your goals, dispatches and coordinates background execution branches, and funnels native approvals, clarifying questions, and plan confirmations into one risk-tiered decision gate.

---

## 1. Architecture & Design

### 1.1 Core Principles

- **Single-Entrypoint Long-Lived Conversation**: Webchat and all bound IM channels share one unique `main` hosted by the `broker`, maintaining continuous context and ongoing work across days and weeks without manually shuffling information between separate tool sessions.
- **Human-in-the-Loop Convergence**: Native permission prompts, clarifying questions, MCP forms, and plan confirmations raised by local or remote branches all flow into the instance's `main` (`bernard_native_interaction`). Reversible decisions strictly within existing user authorization and with no significant external side effects can be resolved directly by `main`; irreversible changes, deletions, external writes, privilege escalation, or ambiguous requirements are distilled with clear context and options for you to decide.
- **Deterministic Control Plane & Immutable Snapshots**: `main` explicitly chooses the create/resume target, executor, runtime, and native options. The `broker` synchronously validates policies and permission boundaries and freezes an execution snapshot, preventing silent drift across queuing, restarts, and recovery.
- **Extend Upstream Without Forking Core**: Built strictly on unmodified upstream Pi (`@earendil-works/pi-coding-agent` / `@earendil-works/pi-ai`), upstream `pi-connect`, and official SDKs/CLIs using public extension events, tool registration, SDKs, and RPC—no core patches and no vendored upstream source in this repository.

### 1.2 Architecture Overview

```text
                       +--------------------------------------+
                       |           User Entrypoints           |
                       |  Webchat (built-in, default)         |
                       |  13 IM Channels (upstream pi-connect)|
                       +------------------+-------------------+
                                          |
                              ACP v1 / pi-connect-adapter
                                          v
+---------------------------------------------------------------------------------+
|                         Deterministic Broker (core/agent)                       |
|  - Unique `main` (long-lived session, BRIEF.md compaction, configurable steer)  |
|  - Admission control, frozen ExecutionContext, short IDs (t_/w_/i_), SQLite     |
|  - Unified `team_deliveries` queue with delivery ACK & native interaction gate  |
|  - Artifact store (Markdown / HTML) & transactional publication with replies    |
+-----------------------------------------+---------------------------------------+
                                          |
                        ExecutorRegistry (pluggable branches)
          +-------------------+-----------+-----------+-------------------+
          |                   |                       |                   |
          v                   v                       v                   v
  Local Native Branches   Pi Subagents       Domain Bernard        Remote Branch
  - codex-cli             - pi-subagents-sdk - bernard:<id>        - remote:<id>:<exec>
  - claude-code             (heap & image      (Unix socket,         (LAN HTTP long-poll,
  - antigravity-cli (agy)    budgets)           own main/config,      macOS/Linux/Windows,
  (isolated .bernard/home,                      no local slot cost)   steer/resume/status/
   live runtime context)                                              review/runtime_policy)
          |                   |                       |                   |
          +-------------------+-----------+-----------+-------------------+
                                          |
                      main: Read-Write    |    local/remote branches: Read-Only
                                          v
                       +--------------------------------------+
                       |  Bernard-mem (core/bernard-mem/)     |
                       |  SQLite single source of truth       |
                       |  knowledge / notebook / matter / tool|
                       +--------------------------------------+
```

### 1.3 Core Subsystems

- **Unique `main` & Deterministic `broker`**:
  - `main` is the sole decision-maker for all human-facing output (internal tool receipts and thinking traces stay hidden). It features custom assistant context compaction and tail folding, a compaction-managed resident alignment brief (`Bernard/BRIEF.md`, 2,000-char cap with CAS concurrent-edit protection, directly human-editable, strictly subordinate to current instructions and `SOUL.md`/`USER.md`, granting no new permissions), same-channel rolling follow-up input (`main steer` with configurable `BERNARD_MAIN_STEER_WINDOW`: `off`, `always`, or positive integer seconds), an additional notification outbox, read-only chat history search (`bernard_chat_history`), and read-only config diagnostics (`bernard_config`).
  - `main` dispatches and coordinates explicitly via `tada_tasks` and `bernard_main_actions`. The `broker` synchronously validates policies and persists admission ledgers (`branch_admission_ops` / `branch_admission_batches`), returning side-effect-free rejections (`effect: "none"`) in the same turn for `main` to correct.
  - **Compact Short IDs**: New tasks (`t_xxxxxxxx`), remote works (`w_xxxxxxxx`), and native interactions (`i_xxxxxxxx`) use 8-character Crockford Base32 short IDs to reduce context overhead while maintaining zero-migration compatibility with legacy 36-character UUIDs.
  - Standard branch reports go straight to `main` for review. Cross-domain collaboration (`peer_request`) explicitly names `target_domain` and is forwarded after dual validation by the parent `broker`; direct sibling-to-sibling connections are disallowed.
- **Multi-Executor Branch System (`ExecutorRegistry`)**:
  - `pi-subagents-sdk`: Runs the upstream Subagents SDK in an isolated Node subprocess bounded by `heap_mb` and `image_budget` in `config/pi-branch.json`.
  - `codex-cli`: Runs upstream `codex app-server --stdio` under a strictly isolated instance `CODEX_HOME` (`.bernard/home/.codex`).
  - `claude-code`: Runs the official `@anthropic-ai/claude-agent-sdk` under a strictly isolated instance `CLAUDE_CONFIG_DIR` (`.bernard/home/.claude`).
  - `antigravity-cli` (alias `agy`): Runs upstream `agy acp --disable-telemetry` under a strictly isolated `.bernard/home/.gemini`. Post-completion read-only memory review uses standard ACP `session/fork` (requires `agy >= 1.5.23`) inside a separate read-only review ACP host, inheriting full execution context without mutating the original business session.
  - **Live Runtime Facts & Static Context Injection**: Local and remote branches automatically receive host-probed runtime facts during business runs (executor, task ID/revision, OS/arch/shell/Node, working directory, frozen model/reasoning and permission mode, isolated home), plus optional static executor context files (`context_file`, ≤ 16 KiB) and remote host environment files (`environment_file` ≤ 32 KiB, with `environment_summary` advertised to `main` on handshake). These apply only to business turns, are excluded from isolated reviews, and grant no extra permissions.
  - **Domain Bernard Instances (`bernard:<id>`)**: Connects same-host subordinate Bernard instances via `config/branch-instances.json`, Unix sockets, and `BERNARD_UPSTREAM_TOKEN`. They do not consume parent local concurrency slots (`consumesLocalSlot = false`) and maintain persistent domain `main` sessions under independent models and capability boundaries.
  - **Remote Branch (`remote:<runnerId>:<executor>`)**: Runs a lightweight stateless Runner on another LAN machine (macOS / Linux / Windows) via `connect/remote-branch`, hosting plain `codex-cli` or `antigravity-cli` (remote `.gemini` is always isolated, with optional `allowSharedOsKeyring: true` to reuse host OS login credentials only). Supports mid-run `steer`, cross-revision same-session `resume` (including works terminated before creating a native session), core branch status & waiting-reply (`bernard_branch_status` / `waiting_reply`), isolated post-completion read-only review (`remote_review`, with `agy` using ACP `session/fork`), runner-side model/reasoning defaults and allowlist fallback (`runtime_policy`), SHA-256 artifact upload, native interaction forwarding, and an optional read-only `Bernard-mem` proxy with versioned tool caching. Also ships a zero-runtime-dependency standalone MCP package ([`connect/remote-branch-mcp`](connect/remote-branch-mcp/README.md)) for any MCP client.
- **Shared Long-Term Memory (`Bernard-mem`)**:
  - Standalone Git submodule `core/bernard-mem/` (`@bernard/mem`) using a single `memory.sqlite` database as the source of truth for `knowledge` / `notebook`, `matter`, and `tool` assets, shareable across multiple AI clients via an absolute `BERNARD_MEM_MEMORY_ROOT`.
  - **Read/Write Separation**: Only `main` (and domain Bernard `main`) holds memory write and consolidation rights. Local and remote execution branches operate in first-class **read-only mode** to query memory on demand and submit verified knowledge/tool candidates at handoff for `main` to review and persist.
- **Security & Permission Boundaries**:
  - **Strict Instance Isolation**: Every native executor runs under an instance-private HOME and never falls back to or mutates your daily global user configuration.
  - **Decoupled Runtime & Permissions**: `config/model-profiles.json` (read-only Runtime Profiles) selects models, connections, and reasoning settings only—never file, command, network, or bypass permissions. Permission overrides or bypass modes (`allowTaskPermissionOverrides`, `allowDangerouslySkipPermissions`) must be pre-authorized explicitly by a trusted host in `config/native-executors.json`.
  - **Loop & Outbound Protection**: `main` and Pi branches load unmodified `pi-death-loop-guard` (3/5/3 policy), while native and remote executors enforce equivalent 3/5/3 loop protection in their adapters. Branches cannot bypass `main` to send external messages directly.
- **Built-in Webchat & Artifact Workspace**:
  - [`connect/webchat/`](connect/webchat/README.md) listens on `127.0.0.1:9840` by default and connects to unique `main` via the broker's restricted ACP v1 interface, supporting image/file attachments, version-pinned Markdown/HTML artifact viewing and download, targeted cancellation, `request_id` idempotent catch-up, and a live activity sidebar.
  - When no IM channel is enabled, Bernard starts in **Webchat-only mode** by default—no IM setup or `pi-connect` required.

### 1.4 Repository Layout

- `core/`: Core runtime and templates
  - `core/agent/`: `broker`, unique `main` host, scheduling and SQLite ledger, Pi extensions, and `pi-connect-adapter`
  - `core/bernard-mem/`: Standalone shared memory library Git submodule (`@bernard/mem`)
  - `core/launcher/`: Unified installer, config validator, preparer, and foreground supervisor
  - `core/config/`: Instance config templates, pinned `pi-connect.json` commit manifest, and schemas
  - `core/extensions/`, `core/dependencies/`, `core/pi-guard/`: First-party Pi extensions (`semantic_batch`, `loop-guard`), dependency wrappers, and guards
- `connect/`: Entrypoints and executor adapters
  - `connect/webchat/`: Built-in local chat UI and artifact reading pane
  - `connect/codex/`, `connect/claude-code/`, `connect/antigravity-cli/`: Native executor adapters
  - `connect/remote-branch/`: Cross-device LAN Remote Runner and executor adapter
  - `connect/remote-branch-mcp/`: Independently distributable zero-dependency Remote Branch MCP server package
- `platform/termux/`: Android / Termux adaptations and optional host-activity keepalive
- `docs/`: Architecture, deployment, component, plugin, and licensing documentation
- `.env.template`, `install.sh`, `start.sh`, `VERSIONS.json`, `PUBLIC_REVIEW.md`

---

## 2. Deployment & Usage

### 2.1 Prerequisites

- **Node.js**: `>= 22.19.0`
- **Python**: `>= 3.9` (`>= 3.11` required for launcher unit tests)
- **Go**: `>= 1.25` (for building upstream `pi-connect`)
- **pnpm**: for building the upstream `pi-connect` web frontend

### 2.2 Clone & Build

Clone with submodules so `core/bernard-mem/` is fully materialized:

```sh
git clone --recurse-submodules <your-bernard-repo-url> Bernard
cd Bernard
```

Run the unified installer inside the source directory (all dependencies and build outputs live in `node_modules/`, `.build/`, and `core/bernard-mem/dist/`—**completely decoupled from run directories and reusable across multiple instances**):

```sh
./install.sh                # Verify submodule, build @bernard/mem, install deps, build webchat & upstream pi-connect
./install.sh --clean        # Clean source-side deps/artifacts and rebuild (keeps run data and lockfiles)
./install.sh --clean-only   # Clean source-side deps/artifacts only (does not require Node/Go/pnpm)

# Pass a Go proxy mirror via environment variable without altering global config
GOPROXY=https://goproxy.cn ./install.sh
```

> Stop any running instance using this source tree before cleaning. After pulling source updates, stop the instance, re-run `./install.sh` in the source directory, and start again from your existing run directory—no re-init or config overwrite needed.

### 2.3 Initialize a Run Directory & Quick Start (Webchat-Only Mode)

`start.sh` always treats your **current working directory** as the instance run root (never store runtime data inside the source tree):

```sh
mkdir -p /absolute/run-directory
cd /absolute/run-directory

# 1. Initialize config templates and identity docs (never overwrites existing files; does not start services)
/absolute/path/to/Bernard/start.sh --init

# 2. Edit config/.env with model settings, and customize Bernard/SOUL.md & Bernard/USER.md as desired
# 3. Read-only validation of config and pinned dependencies
/absolute/path/to/Bernard/start.sh --check

# 4. Start the instance (defaults to Webchat-only mode: broker + local Webchat when no IM is enabled)
/absolute/path/to/Bernard/start.sh
```

#### Minimal Required Config (`config/.env`)

Edit `config/.env` in your run directory and provide at least the common model connection:

- `BERNARD_BASE_URL`, `BERNARD_API_KEY`, `BERNARD_MODEL`
- `BERNARD_API`: supports `openai-responses`, `openai-completions`, `anthropic-messages`, `google-generative-ai`, and `google-interactions`
- Built-in Pi OAuth provider is also supported: set `BERNARD_PROVIDER=google-ai-ultra` (or `BERNARD_MAIN_PROVIDER=google-ai-ultra`) and sign in via `start.sh --native pi -- auth login google-ai-ultra` (can also be renewed mid-session by sending `/login-google` in an authenticated chat)
- Empty `BERNARD_MAIN_*` fields inherit from common settings; Pi branch model connection, heap limit, and image budget are maintained independently in `config/pi-branch.json` after initial preparation
- `BERNARD_MAIN_STEER_WINDOW`: optional; controls the rolling window for mid-run same-channel follow-up input (`steer`) on `main`—`off` (disabled), `always` (unlimited while the current run is unsealed), or positive integer seconds (default `20`)
- `BERNARD_LLM_PROXY`: optional; routes Pi LLM/OAuth traffic through an external HTTP/HTTPS proxy via Node's native `NODE_USE_ENV_PROXY=1`; leave empty for direct connections
- `BERNARD_MEM_MEMORY_ROOT`: optional; absolute directory path for cross-client shared memory (defaults to the instance's `Bernard/` directory)
- `BERNARD_INSTANCE_NAME`: optional display name (default `Hybrid Super Agent`) shown in startup summaries, Webchat titles, and `main` instance facts without altering brand or routing identity

When started in an interactive terminal, Bernard prints the local Webchat URL (default `http://127.0.0.1:9840` with a one-time `#token=` fragment). Open it in your browser to start chatting. Press `Ctrl+C` to stop; diagnostic logs are written under `.bernard/logs/`.

### 2.4 Connect IM Channels (Optional, 13 Channels Supported)

Run the setup wizard to bind one or more IM channels:

```sh
cd /absolute/run-directory
/absolute/path/to/Bernard/start.sh --setup-im          # Interactive channel menu
/absolute/path/to/Bernard/start.sh --setup-im feishu   # Configure a specific channel directly
```

Supports all 13 channels provided by upstream `pi-connect`: **Feishu, Lark, WeChat, Telegram, Discord, Slack, DingTalk, WeCom, QQ/OneBot, QQ Official Bot, LINE, Weibo, and MAX**. Channels with upstream QR login (such as Feishu/Lark and WeChat) reuse the native QR flow; others prompt for bot credentials. Sending the terminal's one-time binding code via DM to your bot binds your exact route and atomically writes the IM section at the end of `config/.env`.

Once at least one IM channel is enabled:
- `start.sh` launches `broker` + upstream `pi-connect` (upstream Web UI defaults to `http://127.0.0.1:9820` using `BERNARD_WEB_TOKEN`; note that upstream Web/bridge binds all interfaces—configure firewall or access controls before deploying on a public host).
- `start.sh --with-ui` starts the built-in **Webchat** (`127.0.0.1:9840`) alongside IM services.
- `start.sh --with-ui --local-html-preview` enables self-contained single-page HTML artifact preview in Webchat for this launch only (disabled by default; see [Webchat docs](connect/webchat/README.md#本机阅读区自包含单页)).

### 2.5 Instance Directory & Core Config Reference

| Path | Purpose |
| --- | --- |
| `config/.env` | Common model, `MAIN` overrides, steer window, proxy, memory root, ports/tokens, instance display name, and trailing IM config |
| `config/pi-branch.json` | Standalone Pi branch model connection, heap limit (`heap_mb`), and image budget (`image_budget`) |
| `config/agents.json` & `config/mcp.json` | Skills directories (default `config/skills/`) and MCP server assignments for Pi `main` / `branch` |
| `config/execution-policy.json` | Persistent branch executor policy: `default_executor` and `allowed_branch_executors` |
| `config/native-executors.json` | Native options, permission pre-approvals, Codex/agy proxies, and optional static executor context (`context_file`) for `codex-cli`, `claude-code`, and `antigravity-cli` |
| `config/model-profiles.json` | Inheritance-free, credential-free read-only Runtime Profile catalog (`version` / `defaults` / `profiles`) |
| `config/branch-instances.json` | Same-host subordinate domain Bernard instances (`bernard:<id>`) Unix socket, auth env var, and responsibility summary |
| `config/remote-runners.json` | LAN Remote Branch Runner (`remote:<id>:<exec>`) connection config and optional `memory_read` / `review` switches |
| `config/profiles/<name>/` | Optional config preset directories used with `start.sh --profile` and in-chat `/profile` switching |
| `Bernard/SOUL.md`, `USER.md`, `ENVIRONMENT.md`, `BRIEF.md` | Freeform Markdown assistant persona/style, user preferences (applied on next `main` turn), auto-detected environment summary, and compaction-managed / human-editable resident alignment brief (`BRIEF.md`) |
| `Bernard/memory.sqlite` | Default shared memory database (when `BERNARD_MEM_MEMORY_ROOT` is unset) |
| `.bernard/` | Auto-generated projected configs, isolated native HOME (`.bernard/home/`), sessions, task ledger, and logs |
| `branch/yyyyMMdd/<short-task-id>/` | Default working directory for new tasks (e.g. `t_xxxxxxxx`; explicit project paths and existing/resumed tasks are never relocated) |

### 2.6 Native Executors, Multi-Instance & Remote Branch

- **Native CLI Login & Plugin Management** (runs inside the instance's isolated HOME without touching global config):
  ```sh
  /absolute/path/to/Bernard/start.sh --native codex -- login
  /absolute/path/to/Bernard/start.sh --native claude -- auth login
  /absolute/path/to/Bernard/start.sh --native agy -- --version
  /absolute/path/to/Bernard/start.sh --native pi -- auth login google-ai-ultra
  ```
  Add `codex-cli`, `claude-code`, or `antigravity-cli` to `allowed_branch_executors` in `config/execution-policy.json` and restart to enable them.
- **Config Profile Switching**:
  ```sh
  /absolute/path/to/Bernard/start.sh --profile-list
  /absolute/path/to/Bernard/start.sh --profile <NAME>
  ```
  You can also send `/profile [list | <name> [--force]]` in an authenticated chat to switch and reload profiles safely.
- **Same-Host Domain Bernard Instances (Bernard-as-a-Branch)**:
  - Launch the subordinate instance with `start.sh --branch-only` (runs core `broker` only; requires `BERNARD_UPSTREAM_TOKEN`).
  - Declare it in the parent's `config/branch-instances.json`; entries with `autostart: true` are automatically reused or started on parent launch (pass `--no-branches` to skip).
- **Cross-Device Remote Branch**:
  - Run the lightweight Runner on a target LAN host (macOS / Linux / Windows) and register it in `config/remote-runners.json`. Runner config supports `runtime_policy` (model/reasoning defaults and allowlist fallback), `environment_file` / `environment_summary` (exposing host environment to branches and `main`), `context_file`, and `allowSharedOsKeyring` (reusing OS login only while keeping `.gemini` isolated). See [Remote Branch Guide](connect/remote-branch/README.md).
  - To drive a Remote Runner directly from other MCP clients (Claude Code / Codex / Antigravity / Cursor), see [`@bernard/remote-branch-mcp`](connect/remote-branch-mcp/README.md).

### 2.7 Command Reference

| Command | Description |
| --- | --- |
| `./install.sh [--clean \| --clean-only]` | Install, rebuild, or clean source-side dependencies and build artifacts |
| `start.sh --init` | Initialize config templates and identity docs in the current run directory |
| `start.sh --check [--profile NAME]` | Read-only validation of config, schemas, and pinned dependencies |
| `start.sh --prepare [--profile NAME]` | Validate and atomically refresh `.bernard/` projected configs and runtime manual |
| `start.sh --setup-im [PLATFORM]` | Interactive wizard to bind or manage 13 IM channels |
| `start.sh [--with-ui] [--local-html-preview] [--no-branches]` | Start the current instance in the foreground (defaults to Webchat-only when no IM is enabled) |
| `start.sh --branch-only` | Start core `broker` only as a same-host subordinate domain instance |
| `start.sh --native codex\|claude\|agy\|pi -- <args>` | Run an upstream CLI inside the instance's isolated environment |
| `npm run webchat -- --root /abs/run-dir [--demo]` | Launch Webchat standalone (or preview with synthetic data via `--demo`) |
| `node core/bernard-mem/bin/bernard-mem.mjs --help` | Run `Bernard-mem` standalone CLI for memory management, export, and client setup |

### 2.8 Verification & Further Reading

Common isolated local verification commands (run from the source root):

```sh
npm run check
npm run test:memory
npm run test:launcher
npm run test:webchat
npm run test:remote-branch
npm run test:remote-branch-mcp
```

> Isolated local tests use mocked models and synthetic fixtures; they do not substitute for end-to-end verification against live models, IM platforms, or mobile devices.

Further reading (some deeper reference docs are currently written in Chinese):

- [Deployment & Configuration Guide](docs/DEPLOYMENT.md) — Full environment variables, role Skills/MCP, native isolation, and platform details
- [Self-Operations & Control Plane Manual](docs/BERNARD.md) — Path ownership, Runtime Profiles, activation boundaries, and recovery
- [Webchat & Artifact Preview Guide](connect/webchat/README.md) — Attachment limits, document reading, local and standalone HTTPS HTML preview
- [Remote Branch Guide](connect/remote-branch/README.md) & [Remote Branch MCP Package](connect/remote-branch-mcp/README.md)
- [Bernard-mem Shared Memory Submodule](core/bernard-mem/) — Standalone setup, cross-client integration, and CLI maintenance
- [Component Responsibilities](docs/COMPONENTS.md) & [Pinned Plugins & Extension Boundaries](docs/PLUGINS.md)
- [Public Candidate Boundaries](PUBLIC_REVIEW.md), [Licensing & Release Checklist](docs/LICENSING.md), [Versions Manifest](VERSIONS.json), and [Local Review Log](docs/REVIEW.md)
