import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CodexAppServer } from '../../codex/plugins/bernard-codex/lib/app-server.mjs';
import { CodexSession } from '../../codex/plugins/bernard-codex/lib/codex-session.mjs';
import { validateCodexNativeOptions, validateCodexTaskNativeOptions, resolveNativeOptions, codexThreadOptions, codexTurnOptions } from '../../codex/plugins/bernard-codex/lib/native-options.mjs';
import { answerNativeRequest } from '../../codex/plugins/bernard-codex/lib/native-interactions.mjs';
import { branchHookArgs, hookSessionState } from '../../codex/plugins/bernard-codex/lib/branch-hooks.mjs';
import { nativeCodexConfigArgs } from '../../codex/plugins/bernard-codex/lib/native-model.mjs';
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
const textInput = text => ({ type: 'text', text, text_elements: [] });

function mergeLoopbackNoProxy(proxy = {}) {
  const clean = {};
  for (const [k, v] of Object.entries(proxy || {})) {
    if (!PROXY_KEYS.has(k) || typeof v !== 'string' || /[\0\r\n]/.test(v)) throw Error('runner_codex_proxy_invalid');
    clean[k] = v;
  }
  const hasProxy = Object.keys(clean).some(k => /^(?:HTTP|HTTPS|ALL)_PROXY$/i.test(k) && clean[k].trim());
  if (!hasProxy) return clean;
  const existing = String(clean.NO_PROXY || clean.no_proxy || '').split(',').map(s => s.trim()).filter(Boolean);
  const merged = [...new Set([...existing, '127.0.0.1', 'localhost', '::1'])].join(',');
  return { ...clean, NO_PROXY: merged, no_proxy: merged };
}

function buildCodexEnv(config, baseEnv = process.env, { hookDescriptorPath } = {}) {
  const codexHome = config.codex?.codex_home || join(config.state_dir, 'codex-home');
  const runnerHome = join(config.state_dir, 'runner-home');
  const tmpDir = join(config.state_dir, 'tmp');
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  mkdirSync(runnerHome, { recursive: true, mode: 0o700 });
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const env = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined || FOREIGN_ENV_RE.test(k)) continue;
    env[k] = v;
  }
  for (const [k, v] of Object.entries(config.codex?.env || {})) {
    if (typeof v !== 'string' || /[\0\r\n]/.test(v) || /^(?:HOME|PATH|CODEX_HOME|USERPROFILE|BERNARD_)/i.test(k)) continue;
    env[k] = v;
  }
  Object.assign(env, mergeLoopbackNoProxy(config.codex?.proxy || {}));
  Object.assign(env, {
    HOME: runnerHome,
    USERPROFILE: runnerHome,
    CODEX_HOME: codexHome,
    XDG_CONFIG_HOME: join(runnerHome, '.config'),
    XDG_CACHE_HOME: join(runnerHome, '.cache'),
    XDG_DATA_HOME: join(runnerHome, '.local/share'),
    XDG_STATE_HOME: join(runnerHome, '.local/state'),
    TMPDIR: tmpDir,
    TMP: tmpDir,
    TEMP: tmpDir,
    ...(hookDescriptorPath ? { BERNARD_CODEX_BRANCH_HOOK: hookDescriptorPath } : {}),
  });
  return { env, codexHome };
}

function assertPrivateCodexConfig(codexHome) {
  const resolved = resolve(codexHome);
  const info = lstatSync(resolved);
  if (info.isSymbolicLink() || !info.isDirectory()) throw Error('runner_codex_home_unsafe');
  const filePath = join(realpathSync(resolved), 'config.toml');
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) throw Error('runner_codex_config_unsafe');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  return filePath;
}

async function ensureRunnerHookTrust(client, { codexHome, cwd, signal }) {
  signal?.throwIfAborted();
  const filePath = assertPrivateCodexConfig(codexHome);
  const catalog = await client.request('hooks/list', { cwds: [cwd] }, { signal });
  const hooks = Array.isArray(catalog?.data) && catalog.data[0]?.hooks
    ? catalog.data[0].hooks.filter(h => h.source === 'sessionFlags' && /^sha256:[a-f0-9]{64}$/.test(String(h.currentHash || '')))
    : [];
  if (!hooks.length) return { trusted: 0, updated: false };
  const changes = hooks.filter(h => h.trustStatus !== 'trusted');
  if (!changes.length) return { trusted: hooks.length, updated: false };
  await client.request('config/batchWrite', {
    filePath,
    reloadUserConfig: true,
    edits: changes.map(h => ({
      keyPath: 'hooks.state.' + JSON.stringify(h.key) + '.trusted_hash',
      mergeStrategy: 'replace',
      value: h.currentHash,
    })),
  }, { signal });
  return { trusted: hooks.length, updated: true };
}

function summarizeProgressEvent(event) {
  const p = event.params || {};
  const item = p.item || {};
  if (event.method === 'item/started') {
    if (item.type === 'commandExecution') return `正在执行命令：${String(item.command || '').slice(0, 120)}`;
    if (item.type === 'fileChange') return '正在修改工作区文件';
    if (item.type === 'mcpToolCall') return `正在调用工具：${String(item.tool || item.name || 'mcp').slice(0, 80)}`;
    if (item.type === 'plan') return '正在生成实施计划';
  }
  if (event.method === 'item/completed') {
    if (item.type === 'commandExecution') {
      const exit = item.exitCode !== undefined ? `（exit=${item.exitCode}）` : '';
      return `命令执行结束${exit}`;
    }
    if (item.type === 'fileChange') return '文件变更已应用';
  }
  return '';
}

export function createRemoteCodexDriver({
  config,
  baseEnv = process.env,
  appServerFactory = opts => new CodexAppServer(opts),
  sessionFactory = client => new CodexSession(client),
  skipHookTrust = false,
  progressMinIntervalMs = 2000,
} = {}) {
  const hostNativeOptions = validateCodexNativeOptions(config.codex?.native_options || {});
  const command = config.codex?.command || 'codex';

  function extractCodexTaskOptions(rawTaskOptions = {}) {
    if (!rawTaskOptions || typeof rawTaskOptions !== 'object' || Array.isArray(rawTaskOptions)) {
      throw Error('invalid_codex_native_options');
    }
    const { workspace: _ws, ...rest } = rawTaskOptions;
    return validateCodexTaskNativeOptions(rest);
  }

  function validateSubmit({ native_options = {}, runtime } = {}) {
    const taskOptions = extractCodexTaskOptions(native_options);
    const resolved = resolveNativeOptions(hostNativeOptions, taskOptions);
    const selectedOptionKeys = ['sandbox', 'approvalPolicy', 'collaborationMode'].filter(k => Object.hasOwn(taskOptions, k));
    const { runtime: normalizedRuntime, fallbacks } = resolveRunnerRuntime(
      runtime,
      config.codex?.runtime_policy,
      'codex-cli',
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
    const { env } = buildCodexEnv(config, baseEnv);
    const client = appServerFactory({
      command,
      args: nativeCodexConfigArgs(),
      cwd: workspaceDir,
      env,
    });
    const session = sessionFactory(client);
    try {
      await client.start();
      const found = await session.lookupReceipts({
        threadId: sessionId,
        deliveries: [{ id: 1, clientId: deliveryKey, text }],
      });
      const rec = found?.get(1);
      return rec?.entry_id ? { entryId: String(rec.entry_id), sessionId } : null;
    } finally {
      try { session.dispose(); } catch {}
      await client.close().catch(() => {});
    }
  }

  return {
    executor: 'codex-cli',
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
        '你是受 Bernard 远程调度的独立 Codex 执行分支。',
        '所有对外 IM/Web 输出由上级 Bernard 唯一 main 审阅发送；禁止直接外发消息或递归创建 Bernard 任务。',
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
        executor: 'codex-cli',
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

      const hookDescriptorPath = join(outputDir, 'hook.json');
      const hookDescriptor = {
        state: outputDir,
        instructions: fullBranchInstructions,
        review: '',
        mode: 'branch',
        nativeSubagents: false,
        businessActive: true,
        nativeThreads: [],
      };
      writeFileSync(hookDescriptorPath, JSON.stringify(hookDescriptor), { mode: 0o600 });

      const { env, codexHome } = buildCodexEnv(config, baseEnv, { hookDescriptorPath });
      let diagnostic = '';
      let threadId;
      let activeTurnId;
      let guardFailure;
      let questionState = null;
      let lastProgressAt = 0;
      const pendingFileChanges = new Map();
      const businessAbort = new AbortController();
      const runSignal = AbortSignal.any([signal, businessAbort.signal]);
      let session;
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
                const combined = AbortSignal.any([runSignal, toolSignal]);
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
                  setTimeout(() => {
                    businessAbort.abort();
                    if (session && threadId) void session.interrupt({ threadId }).catch(() => {});
                  }, 0).unref();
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

      const client = appServerFactory({
        command,
        args: [...branchHookArgs(), ...nativeCodexConfigArgs()],
        cwd: workspaceDir,
        env,
        onStderr: chunk => {
          if (diagnostic.length < 3000) diagnostic += sanitize(chunk, 3000 - diagnostic.length).text;
        },
        onRequest: async (method, params, reqSignal, reqMeta) => {
          const combined = AbortSignal.any([reqSignal, runSignal]);
          return await answerNativeRequest({
            method,
            params,
            requestId: reqMeta?.id,
            signal: combined,
            interactions: bridgedInteractions,
            job: { id: workId, revision: parentRevision },
            sessionRef: threadId ? `codex-native://${threadId}` : `codex-native://pending/${workId}`,
            threadId,
            active: !businessAbort.signal.aborted && (params?.turnId == null || !activeTurnId || activeTurnId === params.turnId),
            item: pendingFileChanges.get(params?.threadId + ':' + params?.itemId),
          });
        },
        onEvent: event => {
          const p = event.params || {};
          if (p.turnId && p.threadId === threadId) activeTurnId = p.turnId;
          if (p.item?.type === 'fileChange') {
            if (event.method === 'item/completed') pendingFileChanges.delete(p.threadId + ':' + p.item.id);
            else pendingFileChanges.set(p.threadId + ':' + p.item.id, p.item);
          }
          if (event.method === 'item/completed' && p.threadId === threadId) {
            try {
              const st = JSON.parse(readFileSync(hookSessionState(outputDir, p.threadId), 'utf8'));
              if (st?.aborted) {
                guardFailure = '重复工具调用触发循环保护。';
                businessAbort.abort();
              }
            } catch {}
          }
          const summary = summarizeProgressEvent(event);
          const now = Date.now();
          if (summary && now - lastProgressAt >= progressMinIntervalMs) {
            lastProgressAt = now;
            try { onProgress?.(summary); } catch {}
          }
        },
      });

      session = sessionFactory(client);
      try {
        await client.start();
        if (client.child?.pid) onPidGroup?.(client.child.pid);
        runSignal.throwIfAborted();
        if (!skipHookTrust) {
          await ensureRunnerHookTrust(client, { codexHome, cwd: workspaceDir, signal: runSignal });
        }
        runSignal.throwIfAborted();

        const threadConfig = {
          ...(normalizedRuntime?.reasoningEffort ? { model_reasoning_effort: normalizedRuntime.reasoningEffort } : {}),
          ...(memBridge?.config || {}),
        };
        const threadParams = {
          cwd: workspaceDir,
          ...codexThreadOptions(resolvedNativeOptions),
          ...(normalizedRuntime?.model ? { model: normalizedRuntime.model } : {}),
          ...(Object.keys(threadConfig).length ? { config: threadConfig } : {}),
        };
        const started = resumeSessionId
          ? await session.resumeThread({ threadId: resumeSessionId, ...threadParams })
          : await session.startThread(threadParams);
        threadId = started?.thread?.id || resumeSessionId;
        if (!threadId) throw Error('codex_thread_id_missing');
        onSessionId?.(threadId);

        onHandle?.({
          async steer({ deliveryKey, text }) {
            const expectedTurnId = session.activeTurnId(threadId);
            if (!expectedTurnId || runSignal.aborted) {
              const e = Error('codex_no_active_turn');
              e.effect = 'none';
              e.code = 'REMOTE_STEER_NO_EFFECT';
              throw e;
            }
            let res;
            try {
              res = await session.steer({
                threadId,
                expectedTurnId,
                input: [textInput(text)],
                clientUserMessageId: deliveryKey,
              });
            } catch (err) {
              if (
                err?.code === 'CODEX_NO_ACTIVE_TURN'
                || err?.effect === 'none'
                || /no active turn|expected active turn|NO_ACTIVE_TURN/i.test(`${err?.message || ''} ${err?.code || ''}`)
              ) {
                err.effect = 'none';
                err.code = 'REMOTE_STEER_NO_EFFECT';
              }
              throw err;
            }
            let entryId = (typeof res?.entryId === 'string' && res.entryId)
              || (typeof res?.itemId === 'string' && res.itemId ? `${res.turnId || expectedTurnId}/${res.itemId}` : '');
            if (!entryId) {
              try {
                const found = await session.lookupReceipts({
                  threadId,
                  deliveries: [{ id: 1, clientId: deliveryKey, text }],
                  signal: runSignal,
                });
                const rec = found?.get(1);
                if (rec?.entry_id) entryId = String(rec.entry_id);
              } catch {}
            }
            if (!entryId) entryId = `${res?.turnId || expectedTurnId}/${deliveryKey}`;
            return { entryId, sessionId: threadId };
          },
          async inspectDelivery({ deliveryKey, text }) {
            if (!threadId || !deliveryKey || !text) return null;
            const found = await session.lookupReceipts({
              threadId,
              deliveries: [{ id: 1, clientId: deliveryKey, text }],
              signal: runSignal,
            });
            const rec = found?.get(1);
            return rec?.entry_id ? { entryId: String(rec.entry_id), sessionId: threadId } : null;
          },
        });

        const turnNative = {
          model: normalizedRuntime?.model || started?.model,
          reasoningEffort: normalizedRuntime?.reasoningEffort ?? started?.reasoningEffort,
        };
        const prompt = `[Bernard远程执行分支；工作 ${workId}；版本 ${parentRevision}]\n事项：${title}\n工作目录：${workspaceDir}\n${fullBranchInstructions}\n\n要求：\n${instruction}`;
        const clientId = 'bernard-remote:' + randomUUID();
        let result = await session.runTurn({
          threadId,
          input: [textInput(prompt)],
          clientUserMessageId: clientId,
          ...codexTurnOptions(resolvedNativeOptions, turnNative),
          signal: runSignal,
        });

        while (result.status === 'completed' && result.plan) {
          hookDescriptor.businessActive = false;
          writeFileSync(hookDescriptorPath, JSON.stringify(hookDescriptor), { mode: 0o600 });
          const answer = await requestInteraction({
            kind: 'plan',
            summary: result.plan.text,
            choices: [
              { id: 'implement', label: '确认实施此计划' },
              { id: 'stop', label: '仅保留计划，不实施' },
            ],
            payload: { threadId, turnId: result.turnId, itemId: result.plan.itemId },
            signal: runSignal,
          });
          if (answer.decision === 'stop') {
            result = { ...result, planOnly: true, text: '计划阶段结果；未进行实施。\n\n' + result.plan.text };
            break;
          }
          if (answer.decision !== 'implement') throw Error('native_plan_answer_invalid');
          hookDescriptor.businessActive = true;
          writeFileSync(hookDescriptorPath, JSON.stringify(hookDescriptor), { mode: 0o600 });
          const confirmText = '用户已明确确认实施上一轮原生计划。' + (answer.text ? '\n用户补充：' + answer.text : '');
          result = await session.runTurn({
            threadId,
            input: [textInput(confirmText)],
            clientUserMessageId: 'bernard-remote-plan:' + randomUUID(),
            ...codexTurnOptions({ collaborationMode: 'default' }, turnNative),
            signal: runSignal,
          });
        }

        onHandle?.(null);
        hookDescriptor.businessActive = false;
        writeFileSync(hookDescriptorPath, JSON.stringify(hookDescriptor), { mode: 0o600 });
        businessAbort.abort();

        if (questionState && !signal.aborted) {
          return { waitingReply: questionState, sessionId: threadId };
        }
        if (guardFailure) throw Error(guardFailure);
        signal.throwIfAborted();
        if (result.status !== 'completed') {
          throw Error('Codex原生轮次未正常完成：' + sanitize(result.error?.message || result.status, 1000).text);
        }
        const finalText = String(result.text || '').trim();
        if (!finalText) throw Error('Codex最终答复为空。');

        const artifacts = collectMarkdownHtmlArtifacts(artifactsDir);
        if (artifacts.length) onArtifacts?.(artifacts);
        return { text: finalText, planOnly: !!result.planOnly, sessionId: threadId };
      } catch (err) {
        if (questionState && !signal.aborted) {
          return { waitingReply: questionState, sessionId: threadId };
        }
        if (guardFailure) throw Error(guardFailure);
        if (signal.aborted) {
          const e = Error('远端 Codex 执行已取消。');
          e.code = 'REMOTE_CANCELLED';
          throw e;
        }
        const msg = sanitize(String(err?.message || err || '远端 Codex 执行失败'), 1800).text;
        throw Error(diagnostic ? `${msg}\n${diagnostic.slice(-1200)}` : msg);
      } finally {
        try { onHandle?.(null); } catch {}
        hookDescriptor.businessActive = false;
        try { writeFileSync(hookDescriptorPath, JSON.stringify(hookDescriptor), { mode: 0o600 }); } catch {}
        businessAbort.abort();
        try { await session.interrupt({ threadId }); } catch {}
        try { session.dispose(); } catch {}
        await client.close().catch(() => {});
        await memBridge?.close().catch(() => {});
      }
    },

    async review({
      outputDir,
      sessionId,
      workspaceDir,
      prompt,
      runtime,
      memoryRead,
      queryMemory,
      signal,
    }) {
      if (!sessionId) throw Error('codex_review_session_required');
      mkdirSync(outputDir, { recursive: true, mode: 0o700 });
      const { runtime: normalizedRuntime } = resolveRunnerRuntime(
        runtime,
        config.codex?.runtime_policy,
        'codex-cli',
      );
      const hookDescriptorPath = join(outputDir, 'review-hook.json');
      const hookDescriptor = {
        state: outputDir,
        instructions: memoryRead?.enabled && memoryRead.prompt ? memoryRead.prompt : '',
        review: prompt,
        mode: 'review',
        nativeSubagents: false,
        businessActive: false,
        nativeThreads: [],
      };
      writeFileSync(hookDescriptorPath, JSON.stringify(hookDescriptor), { mode: 0o600 });

      const { env, codexHome } = buildCodexEnv(config, baseEnv, { hookDescriptorPath });
      const wantMem = memoryRead?.enabled && typeof queryMemory === 'function';
      const reviewDefs = [
        ...(wantMem ? readonlyToolCatalog : []),
        REVIEW_READ_TOOL_DEF,
      ];
      const reviewBridge = await createToolBridge({
        cwd: workspaceDir,
        environment: env,
        definitions: () => reviewDefs,
        approvedTools: reviewDefs.map(t => t.name),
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

      const client = appServerFactory({
        command,
        args: [...branchHookArgs(), ...nativeCodexConfigArgs()],
        cwd: workspaceDir,
        env,
      });
      const reviewSession = sessionFactory(client);
      let reviewThreadId;
      try {
        await client.start();
        signal.throwIfAborted();
        if (!skipHookTrust) {
          await ensureRunnerHookTrust(client, { codexHome, cwd: workspaceDir, signal });
        }
        signal.throwIfAborted();
        const fork = await reviewSession.forkThread({
          threadId: sessionId,
          sandbox: 'read-only',
          approvalPolicy: 'never',
          ...(normalizedRuntime?.model ? { model: normalizedRuntime.model } : {}),
          config: {
            'features.shell_tool': false,
            web_search: 'disabled',
            ...(normalizedRuntime?.reasoningEffort ? { model_reasoning_effort: normalizedRuntime.reasoningEffort } : {}),
            ...(reviewBridge?.config || {}),
          },
        });
        reviewThreadId = fork?.thread?.id;
        if (!reviewThreadId) throw Error('codex_review_thread_missing');
        const turnNative = {
          model: normalizedRuntime?.model || fork?.model,
          reasoningEffort: normalizedRuntime?.reasoningEffort ?? fork?.reasoningEffort,
        };
        const reviewed = await reviewSession.runTurn({
          threadId: reviewThreadId,
          input: [textInput(prompt)],
          ...codexTurnOptions({ collaborationMode: 'default' }, turnNative),
          signal,
        });
        signal.throwIfAborted();
        if (reviewed?.status !== 'completed') {
          throw Error('Codex远端复盘未正常完成：' + sanitize(reviewed?.error?.message || reviewed?.status || 'unknown', 1000).text);
        }
        return { report: typeof reviewed.text === 'string' ? reviewed.text.trim() : '' };
      } finally {
        if (reviewThreadId) {
          try { await reviewSession.interrupt({ threadId: reviewThreadId }); } catch {}
        }
        try { reviewSession.dispose(); } catch {}
        await client.close().catch(() => {});
        await reviewBridge.close().catch(() => {});
      }
    },
  };
}
