# Claude Code branch adapter

`lib/claude-executor.mjs` registers as `claude-code` through Bernard's generic
executor registry. It uses the fixed official `@anthropic-ai/claude-agent-sdk`
dependency with the unmodified native executable selected by the launcher. It does not replace native
system templates, patch installed packages, or use a simulated native conversation.

The launcher creates `<instance>/.bernard/home/.claude/`. The adapter gives its
SDK host that `CLAUDE_CONFIG_DIR` and an instance-owned `HOME`. Model selection,
authentication, effort and service routing come from native Claude Code settings,
not `BERNARD_BRANCH_*`. Configure the native `settings.json` or log in through an
instance-scoped CLI invocation. `BERNARD_CLAUDE_EXECUTABLE`, when supplied by the
launcher, selects the same absolute native executable through the SDK's public
`pathToClaudeCodeExecutable` option; an invalid explicit path fails without a
PATH fallback. Users may explicitly set `BERNARD_CLAUDE_EXECUTABLE` in the private
instance `.bernard/home/.claude/executor.env` (mode 0600). This supplemental file
accepts only that bootstrap variable; Claude authentication, model, URL and other
native environment settings remain in `.claude/settings.json` under this private
HOME. The launcher and SDK branch both use this selection; `config/.env` no longer
selects the executable. An invalid explicit selection never falls back.
When omitted, the launcher selects the SDK's matching bundled CLI first, then
resolves the original `claude` on PATH if that runtime is unavailable. The managed branch and `--native claude` use the
same resolved executable. Native proxies belong in the private `settings.json`
`env`; shared `config/.env` proxy entries and inherited host proxies are not used.
Direct SDK-host use without the canonical environment
value retains the SDK bundled default. Normal project configuration and managed policies
can still apply. Native files cannot be links to a daily global configuration.

Select `claude-code` through `config/execution-policy.json`. Existing tasks retain
their saved executor and `claude-native://<UUID>` session. The SDK host runs in a
separate process because official session-reading helpers use process environment;
the broker never temporarily changes its own global `HOME`.

Business inputs use the official streaming-input API. Completion is correlated
with the result's input UUIDs and queued-turn count. Native user-message replay
and successful writes are not durable ACKs. The adapter reads persisted messages
through public `getSessionMessages`, paginates them and verifies the native
session, UUID and complete frozen delivery envelope. Unknown attempted inputs
remain blocked rather than being submitted again. New task requirements retain
their broker-authenticated original source even if native transcript writes lag;
newer internal inputs cannot inherit that fallback.

A result with `is_error: true` remains a failure even when its subtype is
`success`. Diagnostics use nonempty string entries in `errors`, then the
result's error text, then an explicit fallback. Available HTTP status is
retained; credentials and URL credentials/query values are redacted and the
message is bounded. A normal success requires a nonempty string result; tool
events do not supply a fallback final answer. Host JSON parsing, write failure,
request timeout and disconnect are identified separately, with host exit code
and signal when available. These diagnostics do not prove the native CLI exit
status or repair an upstream API failure.

Terminal notification provenance is persisted in `claude_runs`, bound to the
exact task revision, native session and run ID. Completed and failed outcomes
retain their verified source after worker disposal and adapter restart without
rerunning the business task or querying a model. On broker restart, pending
notifications load the optional adapter locally to read this snapshot without
starting a native client. A failed adapter load leaves that notification pending
for a later scan. A newly admitted run may use its verified admission source for
startup failures before any native input; a newer internal input invalidates that
source until its native receipt is verified.
Unknown or conflicting evidence stays isolated, and cold running/interrupted
records or mismatched bindings do not fall back to an older task route. Snapshots
contain source metadata and message references, not conversation bodies.

Business sessions retain native tools, Skills, installed plugins, MCP discovery,
and project/user settings. The adapter appends Bernard instructions and an internal
MCP server; it does not rebuild these capabilities from the Pi branch catalog.
Native Agent/team collaboration is allowed. Hooks block direct Web/IM delivery
and recursive Bernard task dispatch; repeated calls use warning/block/stop
thresholds 3/5/3, with separate counters for native subagents.

Install and update plugins with the native CLI against this same private root,
for example through `start.sh --native claude -- plugin ...`. Plugin-provided
Skills follow their plugin version. Loose Skills and rules remain files managed
by their source. The adapter does not implement a plugin catalog, download engine,
or a second update registry, and does not promise an automatic plugin update at
every SDK query start. Updating the daily PATH CLI does not update the SDK's
bundled binary; the launcher selection determines which version executes.

Optional native execution settings in `config/native-executors.json` are frozen
per task revision by the broker.
The adapter accepts native `permissionMode` values and the explicit
`allowDangerouslySkipPermissions` host capability. A per-task override can request
`plan` or `bypassPermissions`, but cannot supply the capability flag. Bypass needs
`allowDangerouslySkipPermissions: true` in the instance's host configuration before
admission; the authorized capability and selected mode are frozen with the task
revision. The SDK host also checks the startup capability before mode changes.
This is not an implicit approval of
Bernard task recursion or external delivery. Active streaming sessions also expose the public `setPermissionMode`
control. These options do not alter the filesystem sandbox or grant Web/IM output
authority. Native init/status/result events report the actual mode and capabilities.

Native approvals, `AskUserQuestion`, MCP form/URL elicitation, and plan confirmation await authenticated
front replies through the broker while the SDK process stays alive. Main can
present these requests but cannot approve them as the user. Reports and final
business output still enter the broker, whose unique main decides external
delivery. The adapter never sends to Web or IM itself. An unsupported native
hook-deferred tool result is reported explicitly rather than treated as completion.
`plan` uses the native `EnterPlanMode`/`ExitPlanMode` flow and presents the native
plan body for user approval. A plan confirmation is a pending native interaction,
not a completed business task. Answering continues the same live native session.
MCP forms use strict JSON Schema validation without coercion or remote reference
fetching. Unknown formats fail closed. URL elicitation forwards the user's
explicit completion/refusal; the adapter does not fabricate verification proof.

After a successful business result, the public SDK forks a separate native
session for memory review. That session exposes only Bernard review tools, disables
filesystem/plugin hooks and native Skills, and keeps the instance user settings
available for native model/authentication. Its tool handler independently rejects non-review
operations and memory restore; it does not rely on a permission Hook alone. Its
failure does not replace the original business result. Cancellation stops both
business and review processes. Metadata stores native identifiers and source
fingerprints; conversation bodies remain in Claude Code's native session store.

Validation:

```sh
node --experimental-strip-types --test connect/claude-code/tests/claude-executor.test.mjs
node --experimental-strip-types --test connect/claude-code/tests/claude-host.test.mjs
node --experimental-strip-types --test connect/claude-code/tests/claude-origin.test.mjs
BERNARD_TEST_CLAUDE_PROTOCOL=1 node --experimental-strip-types --test connect/claude-code/tests/*.integration.mjs
```

The integration tests use isolated temporary profiles and a local synthetic
Anthropic service. They do not log in, call a real model or modify daily clients.

Public interfaces: [streaming input](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode),
[SDK and session APIs](https://code.claude.com/docs/en/agent-sdk/typescript),
[native environment](https://code.claude.com/docs/en/env-vars),
[authentication](https://code.claude.com/docs/en/authentication).
