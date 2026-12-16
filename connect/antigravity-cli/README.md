# Antigravity CLI (`agy`) branch adapter

`lib/agy-executor.mjs` registers as `antigravity-cli` (alias `agy`) through
Bernard's generic executor registry. It communicates with the unmodified
official `agy` binary via its built-in **Agent Client Protocol (`agy acp`)**
JSON-RPC stdio server. It does not patch upstream binaries, replace native
system templates, or fabricate native conversations.

## Platform Support (including Termux / Android ARM64)

Official `agy` publishes native Bionic ARM64 builds (`android_arm64`) alongside
macOS, Linux, and Windows builds via `https://antigravity.google/cli/install.sh`,
so both desktop and Android Termux instances use the exact same local adapter.

## Instance Isolation & Credential Boundary

- The launcher creates `<instance>/.bernard/home/.gemini/antigravity-cli/` and
  `<instance>/.bernard/home/.gemini/config/`.
- `acp-host.mjs` runs inside a dedicated POSIX process group with `HOME` pinned
  to `<instance>/.bernard/home`, isolating `.gemini/antigravity-cli/settings.json`,
  `.gemini/config/hooks.json`, `.gemini/config/mcp_config.json`, and local
  transcripts. `AGY_CLI_DISABLE_AUTO_UPDATE=true` is always enforced.
- `BERNARD_AGY_EXECUTABLE` (in the private `0600` file
  `.bernard/home/.gemini/executor.env`, or resolved by the launcher) pins the
  absolute binary path; an invalid explicit path fails closed without PATH
  fallback.
- **Custom Gemini Gateway / API Key (recommended for headless & Termux)**:
  - Set `{"modelProvider": "gemini"}` in
    `.bernard/home/.gemini/antigravity-cli/settings.json`.
  - Put `GEMINI_API_KEY` and optional `GOOGLE_GEMINI_BASE_URL` in the `0600`
    file `.bernard/home/.gemini/executor.env`.
- **Google Account OAuth**:
  - Run `./start.sh --native agy -- acp --login` inside the instance root.
  - Sharing the machine OS keyring is disabled by default and requires explicit
    opt-in via `config/native-executors.json`:
    `"antigravity-cli": { "allowSharedOsKeyring": true }`.
  - On macOS, when `allowSharedOsKeyring: true` is enabled, `antigravity-cli`
    and `start.sh --native agy` run with a dedicated `HOME`
    (`<instance>/.bernard/agy-keyring-home`) that symlinks only `.gemini` to
    `<instance>/.bernard/home/.gemini` and `Library/Keychains` to the OS user's
    `~/Library/Keychains`. Local `~/.gemini` plugins/skills/MCP/hooks/settings
    remain isolated, and sibling `codex-cli` / `claude-code` executors never see
    the host `Library/Keychains`. Disabling the flag removes the managed
    `Library/Keychains` symlink.
- Proxy configuration lives exclusively in `config/native-executors.json` under
  `antigravity-cli.proxy` (file mode `0600`) and automatically preserves
  `127.0.0.1,localhost,::1` in `NO_PROXY`/`no_proxy`.

## Guardrails, Permissions & Review

- Business sessions retain native `agy` tools, Skills, plugins, and user MCP
  servers, while injecting Bernard's `bernard_branch` MCP server via ACP
  `session/new` / `session/resume` and appending branch instructions through
  `_meta.antigravity.systemPrompt.append`.
- `hooks/pre-tool-guard.mjs` (registered as `bernard-agy-guard` in instance
  `.gemini/config/hooks.json`, isolated per session via private state files)
  and host-side ACP permission interception jointly enforce direct Web/IM
  delivery blocking, recursive `tada_tasks` blocking, post-settlement freeze,
  and 3/5/3 repeat loop protection.
- Even when `mode: "bypass"` is authorized by host
  `allowDangerouslySkipPermissions: true`, Bernard never passes
  `--dangerously-skip-permissions` to `agy`; `acp-host.mjs` evaluates
  `branchToolGuard` first and still routes plan confirmations and user
  questions through `NativeInteractions`.
- Post-handoff memory review (`review(signal)`) closes the business host first
  and forks the completed session via standard ACP `session/fork` (requires
  `agy >= 1.5.23`) in an isolated read-only review ACP host exposing only
  Bernard review MCP tools (`bernard_mem_memory` read-only and workspace-scoped
  `bernard_review_read`). The forked review session inherits the full execution
  context without mutating the original business session.

## Validation

```sh
npm run test:agy-branch
npm run test:agy-native
```
