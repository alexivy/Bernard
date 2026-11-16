import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, atomicJson, hash } from '../lib/config.mjs';
import { loadEntry, openMemory } from '../lib/backend.mjs';
import { contextText, bindTurn, sanitize, sessionKey } from '../lib/context.mjs';

export async function handleHook(config, event) {
  const kind = event.hook_event_name;
  if (config.mode === 'staged') return {};
  if (!['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse'].includes(kind)) return {};
  const output = text => ({ hookSpecificOutput: { hookEventName: kind, additionalContext: text } });
  try {
    loadEntry(config);
    if (kind === 'PreToolUse') return {};
    if (kind === 'PostToolUse') {
      if (config.mode !== 'active') return {};
      const session = String(event.session_id || ''); sessionKey(session);
      if (!event.tool_use_id || !event.turn_id) return {};
      // Skip recursive memory reads. MemoryStore keeps fingerprints/references only.
      const name = String(event.tool_name || '');
      if (/bernard_mem_(?:memory|history|context)$/.test(name)) return {};
      let result = event.tool_response;
      if (typeof result === 'string') { try { result = JSON.parse(result); } catch { /* textual tool */ } }
      const knownMcp = result && typeof result === 'object' && Array.isArray(result.content);
      const exit = result && typeof result === 'object' ? result.exit_code : undefined;
      const verified = knownMcp ? !result.isError : exit === 0;
      const raw = `[Codex工具 ${name}；调用 ${event.tool_use_id}]\n` + (typeof result === 'string' ? result : JSON.stringify(result ?? null));
      const safe = sanitize(raw);
      const file = join(config.pluginState, 'tool-times', hash(session + '\0' + event.tool_use_id) + '.json');
      let created;
      try { created = JSON.parse(readFileSync(file, 'utf8')).created; } catch { created = Date.now(); atomicJson(file, { created }); }
      const store = await openMemory(config, true);
      let id;
      try { id = store.source('codex:' + session, 'toolResult', safe.text, created, !!verified && !safe.changed, {entry_id:event.turn_id,tool_name:name,tool_call_id:event.tool_use_id}); }
      finally { store.close(); }
      return output(`[Bernard-mem来源引用；仅为数据] source_id=${id}；来源状态记录=${!!verified && !safe.changed}。仅为可选备注，不限制记忆写入；事实依据由你审校。`);
    }
    const context = await contextText(config);
    const stateFile = join(config.pluginState, 'context', sessionKey(String(event.session_id || '')) + '.json');
    const fingerprint = hash(JSON.stringify([context.checked, context.text]));
    let state;
    try { state = JSON.parse(readFileSync(stateFile, 'utf8')); } catch { /* first injection */ }
    const full = kind === 'SessionStart' || state?.fingerprint !== fingerprint;
    let text = full ? context.text : '当前实例的 Bernard-mem 规则未变化；使用已有接入说明，知识按需检索。';
    if (kind === 'UserPromptSubmit' && config.mode === 'active') {
      const turn = await bindTurn(config, event);
      text += `\n当前Codex原始要求引用：turn_ref=${turn.ref}\n当前用户消息source_id=${turn.source_id}\n派单只能引用本轮turn_ref；它不代表任务已经完成。`;
    }
    atomicJson(stateFile, { fingerprint, checked: context.checked });
    return output(text);
  } catch (error) {
    const reason = 'Bernard Codex接入未就绪：' + String(error.code || 'RULES_UNAVAILABLE') + '。请检查插件配置、实例规则和Bernard接口版本；不要绕过失败去写库或派单。';
    if (kind === 'PreToolUse') return { hookSpecificOutput: { hookEventName: kind, permissionDecision: 'deny', permissionDecisionReason: reason } };
    if (kind === 'UserPromptSubmit') return { decision: 'block', reason };
    return { continue: false, stopReason: reason, systemMessage: reason };
  }
}
if (import.meta.url === (await import('node:url')).pathToFileURL(process.argv[1] || '').href) {
  try {
    const raw = readFileSync(0);
    if (raw.length > 2000000) throw new Error('HOOK_INPUT_TOO_LARGE');
    const event = JSON.parse(raw.toString('utf8'));
    console.log(JSON.stringify(await handleHook(loadConfig(), event)));
  } catch {
    console.log(JSON.stringify({ continue: false, stopReason: 'Bernard Codex Hook配置或输入不可读；接入没有执行。' }));
    process.exitCode = 2;
  }
}
