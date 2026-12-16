import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readlinkSync, realpathSync, symlinkSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { AgyClient } from '../../antigravity-cli/lib/agy-client.mjs';
import {
  validateAgyNativeOptions,
  validateAgyTaskNativeOptions,
  resolveNativeOptions,
} from '../../antigravity-cli/lib/native-options.mjs';
import { nativeInteraction } from '../../antigravity-cli/lib/native-interaction.mjs';
import { createToolBridge } from '../../codex/plugins/bernard-codex/lib/tool-bridge.mjs';
import { sanitize } from '../../codex/plugins/bernard-codex/lib/context.mjs';
import { readonlyToolCatalog, READ_ONLY_MEMORY_OPS } from '@bernard/mem';
import { collectMarkdownHtmlArtifacts } from './artifacts.mjs';
import {
  BRANCH_STATUS_TOOL_DEF,
  REVIEW_READ_TOOL_DEF,
  executeReviewRead,
  materializeBranchArtifactCandidate,
  validateBranchStatusArgs,
} from './branch-status-tools.mjs';
import { buildRemoteBranchContext, resolveRunnerRuntime } from './protocol.mjs';

const FOREIGN_ENV_RE = /^(?:OPENAI_|ANTHROPIC_|CLAUDE_|CODEX_|AGY_|ANTIGRAVITY_|TADA_|AWS_|AZURE_|BEDROCK_|VERTEX_|GOOGLE_|GEMINI_|GCLOUD_|CLOUD_ML_|CLOUDSDK_|PI_CODING_AGENT_DIR$|NODE_OPTIONS$|LD_PRELOAD$|DYLD_INSERT_LIBRARIES$|BERNARD_|PI_|(?:HTTP|HTTPS|ALL|NO)_PROXY$)/i;
const PROXY_KEYS = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']);
const PROXY_KEY_RE = /^(?:HTTP|HTTPS|ALL|NO)_PROXY$/i;
const ACTIVE_PROXY_RE = /^(?:HTTP|HTTPS|ALL)_PROXY$/i;
const LOOPBACK_NO_PROXY = ['127.0.0.1', 'localhost', '::1'];

function mergeNoProxyValues(rawValues = []) {
  const items = [];
  for (const raw of rawValues) {
    for (const part of String(raw || '').split(',')) {
      const trimmed = part.trim();
      if (trimmed) items.push(trimmed);
    }
  }
  return [...new Set([...items, ...LOOPBACK_NO_PROXY])].join(',');
}

function readEnvInsensitive(env, name) {
  if (env[name] !== undefined) return env[name];
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

function normalizeProxyConfig(proxy = {}, platform = process.platform) {
  const clean = {};
  for (const [k, v] of Object.entries(proxy || {})) {
    if (!PROXY_KEYS.has(k) || typeof v !== 'string' || /[\0\r\n]/.test(v)) {
      throw Error('runner_antigravity_proxy_invalid');
    }
    clean[k] = v;
  }
  const hasProxy = Object.entries(clean).some(([k, v]) => ACTIVE_PROXY_RE.test(k) && v.trim());
  if (!hasProxy) return clean;
  const merged = mergeNoProxyValues([clean.NO_PROXY, clean.no_proxy]);
  if (platform === 'win32') {
    delete clean.no_proxy;
    return { ...clean, NO_PROXY: merged };
  }
  return { ...clean, NO_PROXY: merged, no_proxy: merged };
}

function ensureHostLoopbackNoProxy(env, platform = process.platform) {
  const hasProxy = Object.entries(env).some(([k, v]) => ACTIVE_PROXY_RE.test(k) && typeof v === 'string' && v.trim());
  if (!hasProxy) return;
  const existingNoProxy = [];
  let hadLowerNoProxy = false;
  for (const [k, v] of Object.entries(env)) {
    if (/^NO_PROXY$/i.test(k)) {
      existingNoProxy.push(v);
      if (k === 'no_proxy') hadLowerNoProxy = true;
      delete env[k];
    }
  }
  const merged = mergeNoProxyValues(existingNoProxy);
  env.NO_PROXY = merged;
  if (platform !== 'win32' || hadLowerNoProxy) env.no_proxy = merged;
}

function ensurePrivateDir(dirPath) {
  try {
    const info = lstatSync(dirPath);
    if (info.isSymbolicLink() || !info.isDirectory()) throw Error('agy_keyring_home_unsafe');
    return;
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
}

function ensureManagedSymlink(linkPath, targetPath) {
  try {
    const info = lstatSync(linkPath);
    if (!info.isSymbolicLink()) throw Error('agy_keyring_home_unsafe');
    if (readlinkSync(linkPath) === targetPath) return;
    unlinkSync(linkPath);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  symlinkSync(targetPath, linkPath);
}

function removeManagedSymlink(linkPath) {
  try {
    const info = lstatSync(linkPath);
    if (info.isSymbolicLink()) unlinkSync(linkPath);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
}

function isInsidePath(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function syncMacOsSharedKeychains(agyHome, { enable, baseEnv, stateDir }) {
  const libraryDir = join(agyHome, 'Library');
  const linkPath = join(libraryDir, 'Keychains');
  if (!enable) {
    removeManagedSymlink(linkPath);
    return false;
  }
  const rawHostHome = readEnvInsensitive(baseEnv, 'HOME') || homedir();
  if (!rawHostHome || !isAbsolute(rawHostHome)) {
    throw Error('agy_shared_os_keyring_unavailable');
  }
  const hostKeychains = join(resolve(rawHostHome), 'Library', 'Keychains');
  let info;
  try {
    info = lstatSync(hostKeychains);
  } catch {
    throw Error('agy_shared_os_keyring_unavailable');
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw Error('agy_shared_os_keyring_unavailable');
  }
  const realKeychains = realpathSync(hostKeychains);
  const realAgyHome = realpathSync(agyHome);
  const realStateDir = stateDir ? realpathSync(stateDir) : undefined;
  if (isInsidePath(realAgyHome, realKeychains) || (realStateDir && isInsidePath(realStateDir, realKeychains))) {
    throw Error('agy_shared_os_keyring_unavailable');
  }
  ensurePrivateDir(libraryDir);
  ensureManagedSymlink(linkPath, realKeychains);
  return true;
}

/** Build isolated environment for remote Antigravity CLI ACP host.
 * Always isolates HOME/USERPROFILE/.gemini under agyHome so host plugins, hooks,
 * MCP servers, and skills are never loaded; when allowSharedOsKeyring (or legacy
 * use_host_profile) is enabled, only the host OS login keyring is reused. */
export function buildAgyEnv(config, baseEnv = process.env, { platform = process.platform } = {}) {
  const agyCfg = config.antigravity || {};
  const legacyHostProfile = agyCfg.use_host_profile === true;
  const shareHostLogin = agyCfg.native_options?.allowSharedOsKeyring === true || legacyHostProfile;
  const env = {};

  const agyHome = agyCfg.agy_home || join(config.state_dir, 'agy-home');
  const tmpDir = join(config.state_dir, 'tmp');
  mkdirSync(agyHome, { recursive: true, mode: 0o700 });
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });

  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined || FOREIGN_ENV_RE.test(k)) continue;
    env[k] = v;
  }
  for (const [k, v] of Object.entries(agyCfg.env || {})) {
    if (typeof v !== 'string' || /[\0\r\n]/.test(v) || /^(?:HOME|PATH|USERPROFILE|BERNARD_)/i.test(k)) continue;
    env[k] = v;
  }
  if (agyCfg.proxy && Object.keys(agyCfg.proxy).length > 0) {
    Object.assign(env, normalizeProxyConfig(agyCfg.proxy, platform));
  } else if (legacyHostProfile) {
    for (const [k, v] of Object.entries(baseEnv)) {
      if (typeof v === 'string' && PROXY_KEY_RE.test(k)) env[k] = v;
    }
    ensureHostLoopbackNoProxy(env, platform);
  }
  Object.assign(env, {
    HOME: agyHome,
    USERPROFILE: agyHome,
    XDG_CONFIG_HOME: join(agyHome, '.config'),
    XDG_CACHE_HOME: join(agyHome, '.cache'),
    XDG_DATA_HOME: join(agyHome, '.local', 'share'),
    XDG_STATE_HOME: join(agyHome, '.local', 'state'),
    TMPDIR: tmpDir,
    TMP: tmpDir,
    TEMP: tmpDir,
    ...(agyCfg.command ? { BERNARD_AGY_EXECUTABLE: agyCfg.command.trim() } : {}),
  });
  if (platform === 'darwin') {
    syncMacOsSharedKeychains(agyHome, { enable: shareHostLogin, baseEnv, stateDir: config.state_dir });
  }
  return { env, agyHome, shareHostLogin, useHostProfile: false };
}

function summarizeAgyToolEvent(event) {
  if (event?.type !== 'tool') return '';
  const u = event.update && typeof event.update === 'object' ? event.update : {};
  const label = String(u.title || u.toolName || u.name || u.kind || '').trim();
  const status = String(u.status || '').trim().toLowerCase();
  if (u.sessionUpdate === 'tool_call') {
    return label ? `正在调用工具：${label.slice(0, 120)}` : '正在调用原生工具';
  }
  if (u.sessionUpdate === 'tool_call_update') {
    if (status === 'completed' || status === 'done') {
      return label ? `工具执行完成：${label.slice(0, 120)}` : '工具执行完成';
    }
    if (status === 'failed' || status === 'error') {
      return label ? `工具执行失败：${label.slice(0, 120)}` : '工具执行失败';
    }
    if (status === 'in_progress' || status === 'running') {
      return label ? `正在执行工具：${label.slice(0, 120)}` : '';
    }
  }
  return '';
}

export function createRemoteAgyDriver({
  config,
  baseEnv = process.env,
  clientFactory = opts => new AgyClient(opts),
  progressMinIntervalMs = 2000,
} = {}) {
  const hostNativeOptions = validateAgyNativeOptions(config.antigravity?.native_options || {});

  function extractAgyTaskOptions(rawTaskOptions = {}) {
    if (!rawTaskOptions || typeof rawTaskOptions !== 'object' || Array.isArray(rawTaskOptions)) {
      throw Error('agy_task_native_options_invalid');
    }
    const { workspace: _ws, ...rest } = rawTaskOptions;
    return validateAgyTaskNativeOptions(rest);
  }

  function validateSubmit({ native_options = {}, runtime } = {}) {
    const taskOptions = extractAgyTaskOptions(native_options);
    const resolved = resolveNativeOptions(hostNativeOptions, taskOptions);
    const selectedOptionKeys = ['mode', 'sandbox'].filter(k => Object.hasOwn(taskOptions, k));
    const { runtime: normalizedRuntime, fallbacks } = resolveRunnerRuntime(
      runtime,
      config.antigravity?.runtime_policy,
      'antigravity-cli',
    );
    return {
      resolvedNativeOptions: resolved,
      runtime: normalizedRuntime,
      selectedOptionKeys,
      runtimeFallbacks: fallbacks,
    };
  }

  async function inspectDelivery({ deliveryKey, text, sessionId, workspaceDir } = {}) {
    if (!sessionId || !workspaceDir || !deliveryKey || !text) return null;
    const { env } = buildAgyEnv(config, baseEnv);
    const client = clientFactory({ cwd: workspaceDir, environment: env });
    try {
      await client.start();
      const res = await client.request('lookup', {
        sessionId,
        cwd: workspaceDir,
        inputs: [deliveryKey],
        targets: [{ id: 1, uuid: deliveryKey, text }],
      });
      const hit = Array.isArray(res?.found) ? res.found.find(item => item?.id === 1 && item?.entry_id) : undefined;
      return hit ? { entryId: String(hit.entry_id), sessionId } : null;
    } finally {
      await client.close().catch(() => {});
    }
  }

  return {
    executor: 'antigravity-cli',
    validateSubmit,
    inspectDelivery,
    async run({
      workId,
      parentRevision,
      title,
      instruction,
      workspaceDir,
      outputDir,
      nativeOptions,
      runtime,
      resumeSessionId,
      priorOptionKeys = [],
      onHandle,
      signal,
      onPidGroup,
      onSessionId,
      onProgress,
      requestInteraction,
      onArtifacts,
      branchStatusEnabled = false,
      onBranchStatus,
      memoryRead,
      queryMemory,
    }) {
      mkdirSync(outputDir, { recursive: true, mode: 0o700 });
      const artifactsDir = join(outputDir, 'artifacts');
      mkdirSync(artifactsDir, { recursive: true, mode: 0o700 });

      const { resolvedNativeOptions, runtime: normalizedRuntime } = validateSubmit({
        native_options: nativeOptions,
        runtime,
        hasSession: Boolean(resumeSessionId),
        priorOptionKeys,
      });
      const branchInstructions = [
        ...(memoryRead?.enabled && memoryRead.prompt ? [memoryRead.prompt] : []),
        '你是受 Bernard 远程调度的独立 Antigravity CLI 执行分支。',
        '所有对外 IM/Web 输出由上级 Bernard 唯一 main 审阅发送；禁止直接外发消息或递归创建 Bernard 任务。',
        '原生权限和计划确认交宿主等待真实用户回复；不要自行批准或替用户作答。',
        ...(branchStatusEnabled ? [
          '动手前先核对前提与现状：若发现关键前提冲突、高代价歧义或不可逆方案选择，不得静默脑补跑完实现，立即调用 bernard_branch_status(kind="question") 说明已核实事实与选项并等待确认。',
          '有值得告知的新进展时可调用 bernard_branch_status(kind="progress") 并继续工作；需要实时交付正式 Markdown/HTML 候选产物时可调用 bernard_branch_status(kind="artifact", candidate=...)。',
        ] : []),
        ...(memoryRead?.enabled ? ['当前分支已接入上级 main 共享记忆的只读代理（bernard_mem_memory，仅支持 topics/search/read/revisions，不写入）；如有值得沉淀的新知识或工具候选，请在最终答复末尾列出。'] : []),
        `如需交付可持续阅读的正式 Markdown 或 HTML 报告/静态页产物，也可将最终文件写入专属产物目录：${artifactsDir}（仅 .md 与 .html 会被回传，单文件 ≤ 8MiB）。`,
        '直接将业务结论作为最终答复返回；不要在答复中倾倒原始日志或密钥。',
      ].join('\n');

      const branchContext = buildRemoteBranchContext({
        runnerConfig: config,
        executor: 'antigravity-cli',
        workId,
        parentRevision,
        workspaceDir,
        nativeOptions: resolvedNativeOptions,
        runtime: normalizedRuntime,
        branchStatusEnabled,
        memoryReadEnabled: Boolean(memoryRead?.enabled),
        artifactsDir,
      });
      const fullBranchInstructions = [branchInstructions, branchContext].filter(Boolean).join('\n\n');

      const { env, shareHostLogin } = buildAgyEnv(config, baseEnv);
      const effectiveNativeOptions = shareHostLogin
        ? { ...resolvedNativeOptions, allowSharedOsKeyring: true }
        : resolvedNativeOptions;
      const secretValues = Object.entries(env)
        .filter(([k, v]) => /TOKEN|KEY|SECRET/i.test(k) && typeof v === 'string' && v.length >= 8)
        .map(([, v]) => v);

      let diagnostic = '';
      let sessionId;
      let planOnlyText = '';
      let questionState = null;
      let lastProgressAt = 0;
      const interactionAborts = new Map();
      let interruptPromise = null;
      let client;
      const sendInterrupt = () => {
        if (!interruptPromise && client) interruptPromise = client.request('interrupt').catch(() => {});
        return interruptPromise || Promise.resolve();
      };

      const wantMem = memoryRead?.enabled && typeof queryMemory === 'function';
      const wantStatus = branchStatusEnabled && typeof onBranchStatus === 'function';
      const bridgeDefs = [
        ...(wantMem ? readonlyToolCatalog : []),
        ...(wantStatus ? [BRANCH_STATUS_TOOL_DEF] : []),
      ];
      const approvedTools = bridgeDefs.map(t => t.name);
      let memBridge;
      if (bridgeDefs.length) {
        memBridge = await createToolBridge({
          cwd: workspaceDir,
          environment: env,
          definitions: () => bridgeDefs,
          approvedTools,
          execute: async (req, toolSignal) => {
            const toolName = req.tool || req.name;
            if (toolName === 'bernard_mem_memory') {
              if (!wantMem || !READ_ONLY_MEMORY_OPS.includes(req.arguments?.op)) {
                return { success: false, contentItems: [{ type: 'inputText', text: JSON.stringify({ error: { code: 'MEMORY_READ_ONLY', message: '远端记忆代理仅支持只读操作（topics/search/read/revisions）。' } }) }] };
              }
              try {
                const combined = AbortSignal.any([signal, toolSignal]);
                const value = await queryMemory({ tool: 'bernard_mem_memory', arguments: req.arguments, signal: combined });
                return { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify(value) }] };
              } catch (err) {
                return { success: false, contentItems: [{ type: 'inputText', text: JSON.stringify({ error: { code: err?.code || 'REMOTE_MEM_QUERY_FAILED', message: sanitize(String(err?.message || err), 600).text } }) }] };
              }
            }
            if (toolName === 'bernard_branch_status') {
              if (!wantStatus) {
                return { success: false, contentItems: [{ type: 'inputText', text: JSON.stringify({ error: { code: 'BRANCH_STATUS_UNAVAILABLE', message: '当前远端执行未开启 bernard_branch_status。' } }) }] };
              }
              try {
                const parsed = validateBranchStatusArgs(req.arguments);
                const callId = String(req.callId || randomUUID());
                let artifact = null;
                if (parsed.kind === 'artifact') {
                  artifact = materializeBranchArtifactCandidate(parsed.candidate, {
                    workspaceDir,
                    artifactsDir: join(outputDir, 'status-artifacts'),
                    extraSourceRoots: [artifactsDir],
                  });
                }
                const saved = await onBranchStatus({
                  ...parsed,
                  callId,
                  ...(artifact ? { artifact } : {}),
                });
                if (parsed.kind === 'question') {
                  if (!questionState) {
                    questionState = { callId, background: parsed.background, message: parsed.message, phase: parsed.phase };
                  }
                  setTimeout(() => { void sendInterrupt(); }, 0).unref();
                  return { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify({ accepted: true, paused: true, waiting_reply: true, ...(saved || {}) }) }] };
                }
                return { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify({ accepted: true, ...(saved || {}) }) }] };
              } catch (err) {
                return { success: false, contentItems: [{ type: 'inputText', text: JSON.stringify({ error: { code: 'BRANCH_STATUS_INVALID', message: sanitize(String(err?.message || err), 600).text } }) }] };
              }
            }
            return { success: false, contentItems: [{ type: 'inputText', text: JSON.stringify({ error: { code: 'BRANCH_TOOL_FORBIDDEN', message: '当前执行模式不提供此工具。' } }) }] };
          },
        });
      }
      const mcpServer = memBridge?.config?.['mcp_servers.bernard_branch'];

      let resolveResult, rejectResult, resultSettled = false;
      const resultPromise = new Promise((resolve, reject) => {
        resolveResult = resolve;
        rejectResult = reject;
      });
      void resultPromise.catch(() => {});

      const settleResult = (err, value) => {
        if (resultSettled) return;
        resultSettled = true;
        err ? rejectResult(err) : resolveResult(value);
      };

      const cancelLocalInteractions = () => {
        for (const ctrl of interactionAborts.values()) ctrl.abort();
        interactionAborts.clear();
      };

      const untilAborted = promise => {
        if (signal.aborted) {
          const e = Error('远端 Antigravity CLI 执行已取消。');
          e.code = 'REMOTE_CANCELLED';
          return Promise.reject(e);
        }
        let onAbort;
        const aborted = new Promise((_, reject) => {
          onAbort = () => {
            const e = Error('远端 Antigravity CLI 执行已取消。');
            e.code = 'REMOTE_CANCELLED';
            reject(e);
          };
          signal.addEventListener('abort', onAbort, { once: true });
        });
        return Promise.race([promise, aborted]).finally(() => signal.removeEventListener('abort', onAbort));
      };

      const bridgedInteractions = {
        async request(_job, req) {
          return await requestInteraction({
            kind: req.kind,
            summary: req.summary,
            choices: req.choices,
            payload: req.payload,
            signal: req.signal,
          });
        },
      };

      client = clientFactory({
        cwd: workspaceDir,
        environment: env,
        onStderr: chunk => {
          let text = String(chunk);
          for (const secret of secretValues) text = text.split(secret).join('[已省略]');
          if (diagnostic.length < 3000) diagnostic += sanitize(text, 3000 - diagnostic.length).text;
        },
        onEvent: message => {
          if (resultSettled || signal.aborted) return;
          if (message.interactionClosed) {
            const closedId = message.interactionClosed.requestId;
            interactionAborts.get(closedId)?.abort();
            interactionAborts.delete(closedId);
            return;
          }
          if (message.interaction) {
            const req = message.interaction;
            const ctrl = new AbortController();
            interactionAborts.set(req.requestId, ctrl);
            const combinedSignal = AbortSignal.any([signal, ctrl.signal]);
            void nativeInteraction({
              interactions: bridgedInteractions,
              job: { id: workId, revision: parentRevision },
              sessionRef: sessionId ? `agy-native://${sessionId}` : `agy-native://pending/${workId}`,
              request: req,
              signal: combinedSignal,
              onPlanStop: text => { planOnlyText = text; },
            })
              .catch(() => ({ outcome: { outcome: 'cancelled' } }))
              .then(async response => {
                if (!combinedSignal.aborted) {
                  await client.request('interactionResponse', { requestId: req.requestId, result: response });
                }
              })
              .catch(err => {
                if (!combinedSignal.aborted) {
                  settleResult(Error('agy_interaction_response_failed: ' + sanitize(String(err?.message || err), 1000).text));
                  void sendInterrupt();
                }
              })
              .finally(() => interactionAborts.delete(req.requestId));
            return;
          }
          if (questionState && (message.failure || message.ended)) {
            settleResult(undefined, { type: 'result', subtype: 'waiting_reply', is_error: false, waitingReply: questionState });
            return;
          }
          if (planOnlyText && (message.failure || message.ended)) {
            settleResult(undefined, { type: 'result', subtype: 'success', is_error: false, result: planOnlyText, planOnly: true });
            return;
          }
          if (message.failure || message.ended) {
            settleResult(Error(message.failure || 'agy_session_ended_without_result'));
            return;
          }
          const event = message.event;
          if (!event) return;
          if (event.type === 'tool') {
            const summary = summarizeAgyToolEvent(event);
            const now = Date.now();
            if (summary && now - lastProgressAt >= progressMinIntervalMs) {
              lastProgressAt = now;
              try { onProgress?.(summary); } catch {}
            }
            return;
          }
          if (event.type === 'result') {
            if (questionState) {
              settleResult(undefined, { ...event, subtype: 'waiting_reply', is_error: false, waitingReply: questionState });
              return;
            }
            if (planOnlyText) {
              settleResult(undefined, { ...event, subtype: 'success', is_error: false, result: planOnlyText, planOnly: true });
              return;
            }
            if (event.is_error) {
              settleResult(Error(`Antigravity CLI原生轮次失败（stop_reason=${event.stop_reason || 'error'}）`));
              return;
            }
            settleResult(undefined, event);
          }
        },
      });

      const onSignalAbort = () => {
        cancelLocalInteractions();
        void sendInterrupt();
      };
      signal.addEventListener('abort', onSignalAbort, { once: true });

      try {
        await untilAborted(Promise.race([client.start(), resultPromise]));
        if (client.child?.pid) onPidGroup?.(client.child.pid);
        signal.throwIfAborted();

        const started = await untilAborted(Promise.race([
          client.request('start', {
            cwd: workspaceDir,
            ...(resumeSessionId ? { resume: resumeSessionId } : {}),
            mode: 'branch',
            nativeOptions: effectiveNativeOptions,
            instructions: fullBranchInstructions,
            ...(mcpServer ? { mcpServer, approvedTools } : {}),
            ...(normalizedRuntime && Object.keys(normalizedRuntime).length ? { runtime: normalizedRuntime } : {}),
            skipGuardHookInstall: false,
            useHostProfile: false,
          }),
          resultPromise,
        ]));
        sessionId = started?.sessionId || resumeSessionId;
        if (!sessionId || typeof sessionId !== 'string') throw Error('agy_session_id_missing');
        onSessionId?.(sessionId);

        const prompt = `[Bernard远程执行分支；工作 ${workId}；版本 ${parentRevision}]\n事项：${title}\n工作目录：${workspaceDir}\n${branchInstructions}\n\n要求：\n${instruction}`;
        await untilAborted(Promise.race([
          client.request('send', { uuid: randomUUID(), sessionId, text: prompt }),
          resultPromise,
        ]));

        onHandle?.({
          async steer({ deliveryKey, text }) {
            if (!sessionId || resultSettled || signal.aborted) {
              const e = Error('agy_session_not_started');
              e.effect = 'none';
              e.code = 'REMOTE_STEER_NO_EFFECT';
              throw e;
            }
            try {
              const res = await client.request('send', { uuid: deliveryKey, sessionId, text });
              return { entryId: String(res?.uuid || deliveryKey), sessionId: String(res?.sessionId || sessionId) };
            } catch (err) {
              if (/agy_session_not_started|agy_acp_not_running/.test(String(err?.message || ''))) {
                err.effect = 'none';
                err.code = 'REMOTE_STEER_NO_EFFECT';
              }
              throw err;
            }
          },
          async inspectDelivery({ deliveryKey, text }) {
            if (!sessionId || !deliveryKey || !text) return null;
            const res = await client.request('lookup', {
              sessionId,
              cwd: workspaceDir,
              inputs: [deliveryKey],
              targets: [{ id: 1, uuid: deliveryKey, text }],
            });
            const hit = Array.isArray(res?.found) ? res.found.find(item => item?.id === 1 && item?.entry_id) : undefined;
            return hit ? { entryId: String(hit.entry_id), sessionId } : null;
          },
        });

        const completed = await untilAborted(resultPromise);
        onHandle?.(null);
        try { await client.request('setBusinessActive', { active: false }); } catch {}
        cancelLocalInteractions();
        signal.throwIfAborted();

        if (questionState || completed?.waitingReply) {
          return { waitingReply: questionState || completed.waitingReply, sessionId };
        }
        if (!completed.planOnly && (completed.is_error || completed.subtype !== 'success')) {
          throw Error(`Antigravity CLI原生轮次未正常完成（subtype=${completed.subtype || 'unknown'}）`);
        }
        const finalText = completed.planOnly
          ? '计划阶段结果；未进行实施。\n\n' + completed.result
          : String(completed.result || '').trim();
        if (!finalText) throw Error('Antigravity CLI最终答复为空。');

        const artifacts = collectMarkdownHtmlArtifacts(artifactsDir);
        if (artifacts.length) onArtifacts?.(artifacts);
        return { text: finalText, planOnly: !!completed.planOnly, sessionId };
      } catch (err) {
        if (questionState && !signal.aborted) {
          return { waitingReply: questionState, sessionId };
        }
        if (signal.aborted || err?.code === 'REMOTE_CANCELLED') {
          const e = Error('远端 Antigravity CLI 执行已取消。');
          e.code = 'REMOTE_CANCELLED';
          throw e;
        }
        const msg = sanitize(String(err?.message || err || '远端 Antigravity CLI 执行失败'), 1800).text;
        throw Error(diagnostic ? `${msg}\n${diagnostic.slice(-1200)}` : msg);
      } finally {
        try { onHandle?.(null); } catch {}
        signal.removeEventListener('abort', onSignalAbort);
        cancelLocalInteractions();
        try { await sendInterrupt(); } catch {}
        await client.close().catch(() => {});
        await memBridge?.close().catch(() => {});
      }
    },

    async review({
      sessionId,
      workspaceDir,
      prompt,
      runtime,
      memoryRead,
      queryMemory,
      signal,
    }) {
      if (!sessionId) throw Error('agy_review_session_missing');
      const { env, shareHostLogin } = buildAgyEnv(config, baseEnv);
      const { runtime: normalizedRuntime } = resolveRunnerRuntime(
        runtime,
        config.antigravity?.runtime_policy,
        'antigravity-cli',
      );
      const wantMem = memoryRead?.enabled && typeof queryMemory === 'function';
      const reviewDefs = [
        ...(wantMem ? readonlyToolCatalog : []),
        REVIEW_READ_TOOL_DEF,
      ];
      const reviewApproved = reviewDefs.map(t => t.name);
      const reviewBridge = await createToolBridge({
        cwd: workspaceDir,
        environment: env,
        definitions: () => reviewDefs,
        approvedTools: reviewApproved,
        execute: async (req, toolSignal) => {
          const toolName = req.tool || req.name;
          if (toolName === 'bernard_mem_memory') {
            if (!wantMem || !READ_ONLY_MEMORY_OPS.includes(req.arguments?.op)) {
              return { success: false, contentItems: [{ type: 'inputText', text: JSON.stringify({ error: { code: 'MEMORY_READ_ONLY', message: '复盘仅支持只读记忆操作。' } }) }] };
            }
            try {
              const combined = AbortSignal.any([signal, toolSignal]);
              const value = await queryMemory({ tool: 'bernard_mem_memory', arguments: req.arguments, signal: combined });
              return { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify(value) }] };
            } catch (err) {
              return { success: false, contentItems: [{ type: 'inputText', text: JSON.stringify({ error: { code: err?.code || 'REMOTE_MEM_QUERY_FAILED', message: sanitize(String(err?.message || err), 600).text } }) }] };
            }
          }
          if (toolName === 'bernard_review_read') {
            try {
              const value = executeReviewRead(req.arguments, { workspaceDir });
              return { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify(value) }] };
            } catch (err) {
              return { success: false, contentItems: [{ type: 'inputText', text: JSON.stringify({ error: { code: 'REVIEW_READ_FAILED', message: sanitize(String(err?.message || err), 600).text } }) }] };
            }
          }
          return { success: false, contentItems: [{ type: 'inputText', text: JSON.stringify({ error: { code: 'REVIEW_TOOL_FORBIDDEN', message: '复盘模式不提供此工具。' } }) }] };
        },
      });
      const mcpServer = reviewBridge?.config?.['mcp_servers.bernard_branch'];

      let resolveReview, rejectReview, settled = false;
      const reviewPromise = new Promise((resolve, reject) => {
        resolveReview = resolve;
        rejectReview = reject;
      });
      void reviewPromise.catch(() => {});
      const settle = (err, value) => {
        if (settled) return;
        settled = true;
        err ? rejectReview(err) : resolveReview(value);
      };
      const untilAborted = p => {
        if (signal.aborted) return Promise.reject(Object.assign(Error('remote_review_aborted'), { code: 'REMOTE_CANCELLED' }));
        let onAbort;
        const aborted = new Promise((_, reject) => {
          onAbort = () => reject(Object.assign(Error('remote_review_aborted'), { code: 'REMOTE_CANCELLED' }));
          signal.addEventListener('abort', onAbort, { once: true });
        });
        return Promise.race([p, aborted]).finally(() => signal.removeEventListener('abort', onAbort));
      };

      const reviewClient = clientFactory({
        cwd: workspaceDir,
        environment: env,
        onEvent: message => {
          if (settled || signal.aborted) return;
          if (message.failure || message.ended) {
            settle(Error(message.failure || 'agy_review_ended'));
            return;
          }
          const event = message.event;
          if (event?.type === 'result') {
            if (event.is_error || event.subtype !== 'success') {
              settle(Error(`Antigravity CLI复盘未正常完成（subtype=${event.subtype || 'unknown'}）`));
              return;
            }
            settle(undefined, event);
          }
        },
      });

      const onAbort = () => { void reviewClient.request('interrupt').catch(() => {}); };
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        await untilAborted(Promise.race([reviewClient.start(), reviewPromise]));
        const reviewInstructions = [
          ...(memoryRead?.enabled && memoryRead.prompt ? [memoryRead.prompt] : []),
          '你正在执行 Bernard 隔离只读复盘。你位于原业务会话的只读分叉上，已继承完整执行上下文；仅允许使用 bernard_branch 提供的只读共享记忆检索与工作区只读文件抽检接口，不修改原会话、不写入记忆库或磁盘，最终输出面向 main 的复盘/总结/记忆候选报告（无可沉淀候选时仅回复 NO_REVIEW_CANDIDATES）。',
        ].join('\n');
        const reviewNativeOptions = shareHostLogin ? { allowSharedOsKeyring: true } : {};
        const started = await untilAborted(Promise.race([
          reviewClient.request('start', {
            cwd: workspaceDir,
            fork: sessionId,
            mode: 'review',
            nativeOptions: reviewNativeOptions,
            instructions: reviewInstructions,
            ...(mcpServer ? { mcpServer, approvedTools: reviewApproved } : {}),
            ...(normalizedRuntime && Object.keys(normalizedRuntime).length ? { runtime: normalizedRuntime } : {}),
            skipGuardHookInstall: false,
            useHostProfile: false,
          }),
          reviewPromise,
        ]));
        const reviewSessionId = started?.sessionId;
        if (!reviewSessionId || typeof reviewSessionId !== 'string' || reviewSessionId === sessionId) {
          throw Error('agy_review_session_id_invalid');
        }
        await untilAborted(Promise.race([
          reviewClient.request('send', { uuid: randomUUID(), sessionId: reviewSessionId, text: prompt }),
          reviewPromise,
        ]));
        const completed = await untilAborted(reviewPromise);
        return { report: typeof completed?.result === 'string' ? completed.result.trim() : '' };
      } finally {
        signal.removeEventListener('abort', onAbort);
        await reviewClient.close().catch(() => {});
        await reviewBridge.close().catch(() => {});
      }
    },
  };
}
