import { openMemory, taskContract } from './backend.mjs';
import { toolCatalog, readonlyToolCatalog, READ_ONLY_MEMORY_OPS, dispatch, validate as validateMemory } from '@bernard/mem';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { requestSocket } from './socket.mjs';
import { loadTurn, contextText } from './context.mjs';
import { AdapterError, checkFields, requireAccess } from './config.mjs';
import { randomUUID } from 'node:crypto';

// The stdio server owns one connection per process. JSON-RPC ids are not
// durable native call ids: never reuse this namespace after a reconnect.
const transportSession = 'codex-mcp-connection:' + randomUUID();

const str = { type: 'string' }, offset = { type: 'integer', minimum: 0 };
const schema = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false });
export const TOOLS = [
  { name: 'tada_tasks', description: '现有事项入口。policy读取约束；query搜索；read分页读取；submit直接向broker提交完整明确事项并同步校验准入（续办已有事项填task_id，可选expected_revision）。submit需要Hook返回的当前turn_ref。受理不等于完成。',
    inputSchema: schema({ op: { enum: ['query','read','submit','policy'] }, query: str, read_task: str, message: str, title:str, task_id:str, expected_revision:{type:'integer',minimum:1}, executor:str,native_options:{type:'object',additionalProperties:true},cwd:str,operation:{enum:['start','update','pause','resume','cancel']},offset, turn_ref: str }, ['op']),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false } },
  ...toolCatalog,
];
function validate(def, value) {
  checkFields(value, Object.keys(def.properties), def.required);
  for (const [key, v] of Object.entries(value)) {
    const p = def.properties[key];
    if (p.enum && !p.enum.includes(v) || p.type === 'string' && (typeof v !== 'string' || v.length > 80000) ||
        p.type === 'object' && (!v || typeof v !== 'object' || Array.isArray(v)) ||
        p.type === 'integer' && (!Number.isSafeInteger(v) || v < (p.minimum ?? 0)) ||
        p.type === 'array' && (!Array.isArray(v) || v.length > p.maxItems || v.length < (p.minItems ?? 0) || v.some(x => typeof x !== 'string')))
      throw new AdapterError('INVALID_ARGUMENTS', key + '类型或取值不正确。');
  }
}
export async function callTool(config, name, p, callId, signal, access = {}) {
  const tool = TOOLS.find(t => t.name === name);
  if (!tool) throw new AdapterError('UNKNOWN_TOOL', '未知插件工具。');
  if (name !== 'tada_tasks') {
    // Staged diagnostics are host metadata, not a memory operation. Do not
    // initialize/open the store or require an available broker for this status.
    if (name === 'bernard_mem_context' && p?.op === 'status' && config.mode === 'staged') {
      validateMemory(tool.inputSchema, Object.fromEntries(Object.entries(p).filter(([, value]) => value !== null)));
      return { mode: config.mode, executor: config.executor, context_manager: 'codex-native', integration_enabled: false,
        pi_checkpoint_prepare_supported: false, automatic_im_delivery: false, broker_autostart: false };
    }
    const readOnly = access.mode === 'read-only' || config.mode === 'read-only';
    const strictReadOnly = access.mode === 'read-only';
    const writing = name === 'bernard_mem_memory' && !READ_ONLY_MEMORY_OPS.includes(p?.op) && p?.op !== 'receipt';
    requireAccess(config, writing);
    if (strictReadOnly && name === 'bernard_mem_context') {
      throw new AdapterError('MEMORY_READ_ONLY', '当前只读模式不开放上下文观测工具。', { effect: 'none' });
    }
    if (readOnly && name === 'bernard_mem_memory' && !READ_ONLY_MEMORY_OPS.includes(p?.op)) {
      throw new AdapterError('MEMORY_READ_ONLY', '当前记忆接入只读。', { effect: 'none' });
    }
    const session = access.session || transportSession;
    const requestId = access.requestId || (callId === undefined ? undefined : JSON.stringify([session, String(callId)]));
    if (!requestId && !p?.request_id)
      throw new AdapterError('MISSING_CALL_ID', '记忆调用需要宿主调用标识或显式request_id。', { effect: 'none' });
    if (readOnly && !existsSync(join(config.memoryRoot, 'memory.sqlite'))) {
      if (p?.op === 'topics') return { topics: [], observation: { recorded: false, reason: 'not_initialized' } };
      if (p?.op === 'search') return { total: 0, documents: [], next_offset: null, observation: { recorded: false, reason: 'not_initialized' } };
    }
    const store = await openMemory(readOnly ? { ...config, mode: 'read-only' } : config);
    try {
      const value = await dispatch(store, name, p, { actor: 'ai', client: access.client || 'codex', session,
        ...(strictReadOnly ? { mode: 'read-only' } : {}), turn: access.turn, requestId, signal });
      if (name !== 'bernard_mem_context' || p.op !== 'status') return value;
      const identityScope = access.requestIdentityScope || (access.session ? 'native-session' : 'transport-connection');
      return { ...value, host: { mode: config.mode, executor: config.executor, context_manager: access.contextManager || 'codex-native',
        integration_enabled: config.mode === 'active', automatic_im_delivery: false, broker_autostart: false,
        request_identity_scope: identityScope,
        cross_reconnect_retry_requires_request_id: identityScope !== 'native-session' } };
    } finally { store.close(); }
  }
  if (p && typeof p === 'object' && !Array.isArray(p)) p = Object.fromEntries(Object.entries(p).filter(([, v]) => v !== null));
  validate(tool.inputSchema, p);
  requireAccess(config, p.op === 'submit');
  if (name === 'tada_tasks') {
    const { parseTaskInput, readRequest, submissionId } = await taskContract(config);
    const { turn_ref, ...input } = p;
    const task = parseTaskInput(input);
    if (task.op === 'submit') {
      requireAccess(config, true);
      const turn = loadTurn(config, turn_ref);
      const health = await requestSocket(config.brokerSocket, { op: 'health' }, signal);
      if (health.executor !== config.executor) throw new AdapterError('EXECUTOR_MISMATCH', '当前分支执行端与接入配置不一致，拒绝派单。');
      const origin = { channel: 'codex:' + turn.session_id, project: '', role: 'a2a',original_request:turn.prompt,notification_policy: 'all' };
      const work={...task.work,executor:task.work.executor||config.executor};
      if(work.executor!==config.executor)throw new AdapterError('EXECUTOR_MISMATCH','当前上级接入配置限定了不同执行器。');
      const message=work.instruction;
      const id = 'codex-' + submissionId(turn.session_id, turn.turn_id, work);
      let value;
      try { value = await requestSocket(config.brokerSocket, { op: 'submit', id, message,work,context: '', origin }, signal); }
      catch (error) {
        error.context = { ...(error.context || {}), tool: name, op: 'submit', effect: 'unknown', retryable: false, read_task: 'route:' + id,
          recovery: '先用tada_tasks读取原回执：' + JSON.stringify({ op: 'read', read_task: 'route:' + id }) + '；不要修改message重新派单。' };
        throw error;
      }
      return { ...value, read_task: 'route:' + id, business_completed: false, executor: config.executor,
        note: '已交原框架受理；用read读取实际结果。此返回不是任务完成。' };
    }
    if (turn_ref !== undefined) throw new AdapterError('INVALID_ARGUMENTS', 'query/read不需要turn_ref。');
    if(task.op==='policy')return requestSocket(config.brokerSocket,{op:'dispatch_policy'},signal);
    const origin = { channel: 'codex:read-only', project: '', role: 'a2a' };
    return requestSocket(config.brokerSocket, task.op === 'query' ? { op: 'list', query: task.query, offset: task.offset, origin } :
      { ...readRequest(task), origin }, signal);
  }
}
export async function instructions(config) {
  return config.mode === 'staged' ? 'Bernard接入处于staged；不允许派单或写记忆，执行端保持Pi。' : (await contextText(config)).text;
}
