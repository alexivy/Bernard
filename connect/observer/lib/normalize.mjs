/** Bounded display projections. Raw native messages never cross the HTTP boundary. */
export const PREVIEW_LIMIT = 600;
export const DETAIL_LIMIT = 16000;
export const MAX_ITEMS = 50000;
function projectionLimit() {throw Object.assign(new Error('会话内容条目或单条内容块数量超过本版读取上限。'), {code: 'SESSION_ENTRY_LIMIT', status: 422});}

export function clipped(value, limit = DETAIL_LIMIT) {
  const source = typeof value === 'string' ? value : String(value ?? '');
  // Do not turn inline image/audio payloads into enormous DOM text nodes.
  const text = source.slice(0, limit + 2048).replace(/data:(?:image|audio)\/[^;\s]+;base64,[A-Za-z0-9+/=]+/g, '[内联媒体已省略]');
  return {text: text.slice(0, limit), truncated: source.length > limit || text.length > limit};
}

export function displayJSON(value) {
  let remaining = DETAIL_LIMIT + 1, omitted = false;
  const clean = (item, depth = 0) => {
    if (remaining <= 0) { omitted = true; return '[已截断]'; }
    if (typeof item === 'string') {
      const result = clipped(item, Math.min(remaining, DETAIL_LIMIT)); omitted ||= result.truncated;
      remaining -= result.text.length; return result.text;
    }
    if (item === null || typeof item !== 'object') { remaining -= 16; return item; }
    if (depth >= 6) { omitted = true; return '[深层内容已省略]'; }
    if (Array.isArray(item)) { omitted ||= item.length > 40; return item.slice(0, 40).map(v => clean(v, depth + 1)); }
    const output = {}; omitted ||= Object.keys(item).length > 50;
    for (const [key, nested] of Object.entries(item).slice(0, 50)) {
      if (remaining <= 0) { omitted = true; break; }
      if (/^(?:data|base64|signature|encrypted_content)$/i.test(key)) { output[key] = '[已省略]'; continue; }
      output[key] = clean(nested, depth + 1);
    }
    return output;
  };
  const result = clipped(JSON.stringify(clean(value), null, 2)); return {...result, truncated: omitted || result.truncated};
}

function contentText(content) {
  if (typeof content === 'string') return clipped(content);
  if (!Array.isArray(content)) return {text: '', truncated: false};
  let text = '';
  for (const part of content.slice(0, 128)) {
    const value = typeof part === 'string' ? part : part?.text ?? (['image', 'input_image', 'image_url', 'inputImage', 'imageUrl'].includes(part?.type) ? '[图片]' : '');
    text += (text ? '\n' : '') + String(value || '');
    if (text.length > DETAIL_LIMIT) break;
  }
  const result = clipped(text); return {...result, truncated: result.truncated || content.length > 128};
}

function record(id, kind, title, text, extra = {}) {
  const result = typeof text === 'object' && text !== null && typeof text.text === 'string' ? text : clipped(text);
  return {id, kind, title: clipped(title, 160).text, text: result.text, ...extra, truncated: Boolean(result.truncated || extra.truncated)};
}
function argumentsText(args) { return displayJSON(args ?? {}).text; }
function finishTool(item, output, failed) {
  const value = typeof output === 'string' ? clipped(output) : output;
  const text = clipped(item.text + '\n\n结果：\n' + value.text);
  item.text = text.text; item.truncated ||= text.truncated || value.truncated; item.status = failed ? 'failed' : 'completed';
}

export function normalizePi(entries) {
  const output = [], tools = new Map();
  for (const entry of entries) {
    if (output.length >= MAX_ITEMS) projectionLimit();
    const timestamp = entry.timestamp;
    if (entry.type === 'compaction' || entry.type === 'branch_summary') {
      output.push(record(entry.id, 'system', entry.type === 'compaction' ? '上下文压缩' : '会话分支摘要', entry.summary || '', {timestamp})); continue;
    }
    if (entry.type !== 'message') continue;
    const message = entry.message || {}, blocks = Array.isArray(message.content) ? message.content : [{type: 'text', text: message.content || ''}];
    if (message.role === 'system') continue;
    if (blocks.length > 128) projectionLimit();
    if (message.role === 'toolResult') {
      const call = tools.get(message.toolCallId), text = contentText(message.content);
      if (call) finishTool(call, text, message.isError);
      else output.push(record(entry.id, 'tool', message.toolName || '工具返回', text, {toolName: message.toolName, timestamp, status: message.isError ? 'failed' : 'completed'}));
      continue;
    }
    if (!['user', 'assistant', 'custom'].includes(message.role)) continue;
    for (const [index, block] of blocks.slice(0, 128).entries()) {
      const id = `${entry.id}:${index}`;
      if (block.type === 'toolCall') {
        const item = record(id, 'tool', block.name || '工具调用', '参数：\n' + argumentsText(block.arguments), {toolName: block.name, timestamp, status: 'pending', truncated: displayJSON(block.arguments ?? block.input).truncated});
        output.push(item); tools.set(block.id, item);
      } else if (block.type === 'thinking') output.push(record(id, 'thinking', '思考', block.thinking || '', {timestamp}));
      else if (block.type === 'text' && block.text) output.push(record(id, message.role === 'user' ? 'user' : 'assistant', message.role === 'user' ? '收到要求' : '助手消息', block.text, {timestamp}));
      else if (block.type === 'image') output.push(record(id, message.role === 'user' ? 'user' : 'assistant', '图片', '[图片内容不在过程页加载]', {timestamp}));
    }
  }
  if (output.length > MAX_ITEMS) projectionLimit();
  return output;
}

export function normalizeClaude(messages) {
  const output = [], tools = new Map();
  for (const entry of messages) {
    if (output.length >= MAX_ITEMS) projectionLimit();
    const message = entry.message || {}, timestamp = entry.timestamp || message.timestamp;
    if (entry.type === 'system') {
      const subtype = message.subtype || entry.subtype;
      if (subtype === 'compact_boundary' || message.type === 'compact_boundary') output.push(record(entry.uuid, 'system', '上下文压缩', '原生会话记录了上下文压缩边界。', {timestamp}));
      continue;
    }
    const blocks = typeof message.content === 'string' ? [{type: 'text', text: message.content}] : Array.isArray(message.content) ? message.content : [];
    if (blocks.length > 128) projectionLimit();
    for (const [index, block] of blocks.slice(0, 128).entries()) {
      // SDK assistant frames can share message.id while carrying different blocks.
      const id = `${entry.uuid}:${index}`;
      if (block.type === 'tool_result') {
        const text = contentText(block.content), call = tools.get(block.tool_use_id);
        if (call) finishTool(call, text, block.is_error);
        else output.push(record(id, 'tool', '工具返回', text, {timestamp, status: block.is_error ? 'failed' : 'completed'}));
      } else if (block.type === 'tool_use') {
        const item = record(id, 'tool', block.name || '工具调用', '参数：\n' + argumentsText(block.input), {toolName: block.name, timestamp, status: 'pending', truncated: displayJSON(block.arguments ?? block.input).truncated});
        output.push(item); tools.set(block.id, item);
      } else if (block.type === 'thinking') output.push(record(id, 'thinking', '思考', block.thinking || '', {timestamp}));
      else if (block.type === 'redacted_thinking') output.push(record(id, 'thinking', '思考', '[原生记录未提供此段思考正文]', {timestamp}));
      else if (block.type === 'text' && block.text) output.push(record(id, entry.type === 'user' ? 'user' : 'assistant', entry.type === 'user' ? '收到要求' : '助手消息', block.text, {timestamp}));
      else if (block.type === 'image') output.push(record(id, entry.type === 'user' ? 'user' : 'assistant', '图片', '[图片内容不在过程页加载]', {timestamp}));
    }
  }
  if (output.length > MAX_ITEMS) projectionLimit();
  return output;
}

export function normalizeCodex(entries) {
  return entries.slice(0, 30).flatMap(entry => {
    const item = entry.item || entry, id = `${entry.turnId || ''}/${item.id}`, timestamp = entry.createdAt || item.timestamp;
    switch (item.type) {
      case 'userMessage': return [record(id, 'user', '收到要求', contentText(item.content), {timestamp})];
      case 'agentMessage': return [record(id, 'assistant', item.phase === 'final_answer' ? '最终答复' : '助手消息', item.text || '', {timestamp})];
      case 'reasoning': return [record(id, 'thinking', '思考', [...(item.summary || []), ...(item.content || [])].join('\n'), {timestamp})];
      case 'commandExecution': return [record(id, 'tool', item.command || '命令执行', `命令：\n${item.command || ''}\n\n输出：\n${item.aggregatedOutput || ''}\n\n退出码：${item.exitCode ?? '尚未返回'}`, {toolName: 'command', timestamp, status: item.status})];
      case 'fileChange': return [record(id, 'tool', '文件改动', displayJSON(item.changes || []), {toolName: 'fileChange', timestamp, status: item.status})];
      case 'mcpToolCall': return [record(id, 'tool', `${item.server || 'MCP'} · ${item.tool || ''}`, `参数：\n${argumentsText(item.arguments)}\n\n结果：\n${displayJSON(item.result ?? item.error ?? '[尚未返回]').text}`, {toolName: item.tool, timestamp, status: item.status, truncated: displayJSON(item.arguments).truncated || displayJSON(item.result ?? item.error).truncated})];
      case 'dynamicToolCall': return [record(id, 'tool', item.tool || '工具调用', `参数：\n${argumentsText(item.arguments)}\n\n结果：\n${displayJSON(item.contentItems || []).text}`, {toolName: item.tool, timestamp, status: item.status || (item.success === false ? 'failed' : undefined), truncated: displayJSON(item.arguments).truncated || displayJSON(item.contentItems).truncated})];
      case 'contextCompaction': return [record(id, 'system', '上下文压缩', '原生会话记录了上下文压缩边界。', {timestamp})];
      default: return [record(id, 'system', '其它原生事件', `类型：${String(item.type || 'unknown')}`, {timestamp})];
    }
  });
}

export function summary(item, ref) {
  return {...Object.fromEntries(Object.entries(item).filter(([key]) => key !== 'text')), ref, preview: clipped(item.text, PREVIEW_LIMIT).text};
}
