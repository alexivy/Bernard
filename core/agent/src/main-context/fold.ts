import type { AgentBeforeSettleEvent, ContextEditEntryDraft, ExtensionContext, SessionEntry } from '@earendil-works/pi-coding-agent';

export const USER_TURN_TOOL_FOLD_CHARS = 3000;
export const REVIEW_TURN_TOOL_FOLD_CHARS = 1200;
const USER_PREVIEW_CHARS = 300;
const REVIEW_PREVIEW_CHARS = 240;
const REVIEW_HEADER_FOLD_CHARS = 900;
const TEAM_DELIVERY_BLOCK = /\[BERNARD_TEAM_DELIVERY ([^\]]+)\]\n([\s\S]*?)\n\[\/BERNARD_TEAM_DELIVERY \1\]/g;

const ALWAYS_READ_ONLY_TOOLS = new Set(['read', 'bernard_chat_history', 'bernard_config']);
const READ_ONLY_OPS: Record<string, Set<string>> = {
  bernard_artifacts: new Set(['read', 'list', 'get', 'info']),
  bernard_documents: new Set(['read', 'list', 'get', 'info']),
  bernard_mem_memory: new Set(['read', 'search', 'topics', 'revisions', 'receipt']),
  bernard_mem_context: new Set(['status', 'stats']),
  bernard_main_context: new Set(['status']),
  tada_tasks: new Set(['read', 'query', 'policy']),
};

type CallInfo = { name: string; args: Record<string, unknown> };

function extractTextAndHasImage(content: unknown): { text: string; hasImage: boolean } {
  if (typeof content === 'string') return { text: content, hasImage: false };
  if (!Array.isArray(content)) return { text: '', hasImage: false };
  const parts: string[] = [];
  let hasImage = false;
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const item = block as { type?: string; text?: string };
    if (item.type === 'text' && typeof item.text === 'string') parts.push(item.text);
    else if (item.type === 'image') hasImage = true;
  }
  return { text: parts.join('\n'), hasImage };
}

function isReadOnlyToolCall(name: string, args?: Record<string, unknown>): boolean {
  if (ALWAYS_READ_ONLY_TOOLS.has(name)) return true;
  const ops = READ_ONLY_OPS[name];
  if (!ops) return false;
  const op = typeof args?.op === 'string' ? args.op : undefined;
  return op !== undefined && ops.has(op);
}

function compactText(text: string, maxChars: number): string {
  const single = text.replace(/\s+/g, ' ').trim();
  if (single.length <= maxChars) return single;
  return `${single.slice(0, maxChars)}…`;
}

function formatCallSummary(toolName: string, args?: Record<string, unknown>): string {
  if (!args || typeof args !== 'object') return toolName;
  const keys = ['op', 'path', 'id', 'task_id', 'artifact_id', 'document_id', 'query', 'pattern', 'offset', 'limit'];
  const items: string[] = [];
  for (const key of keys) {
    if (!(key in args) || args[key] === undefined || args[key] === null) continue;
    const raw = typeof args[key] === 'string' ? args[key] : JSON.stringify(args[key]);
    const bounded = raw.length > 80 ? `${raw.slice(0, 80)}…` : raw;
    items.push(`${key}=${typeof args[key] === 'string' ? JSON.stringify(bounded) : bounded}`);
  }
  return items.length ? `${toolName}(${items.join(', ')})` : toolName;
}

function buildFoldedToolStub(toolName: string, args: Record<string, unknown> | undefined, rawText: string, previewChars: number): string {
  const header = `[已折叠只读工具返回: ${formatCallSummary(toolName, args)}，共 ${rawText.length} 字；需要完整细节时可按原参数重查]`;
  const preview = compactText(rawText, previewChars);
  return preview ? `${header}\n摘要预览：${preview}` : header;
}

function parseReviewUserMessage(rawText: string): {
  isReview: boolean;
  deliveryIds: string[];
  facts?: Record<string, unknown>;
} {
  const deliveryIds: string[] = [];
  const deliveryMessages: string[] = [];
  let deliveryBackground: string | undefined;
  const remaining = rawText.replace(TEAM_DELIVERY_BLOCK, (_match, id: string, body: string) => {
    deliveryIds.push(id);
    try {
      const parsed = JSON.parse(body.trim());
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (typeof parsed.message === 'string' && parsed.message.trim()) deliveryMessages.push(parsed.message);
        if (!deliveryBackground && typeof parsed.background === 'string' && parsed.background.trim()) deliveryBackground = parsed.background;
      }
    } catch { /* ignore malformed delivery payload */ }
    return '';
  }).trim();
  const eventIndex = remaining.startsWith('[BERNARD_MAIN_EVENT]')
    ? 0
    : remaining.indexOf('\n[BERNARD_MAIN_EVENT]');
  if (eventIndex < 0) return { isReview: false, deliveryIds };
  const eventBlock = remaining.slice(eventIndex).trim();
  const lastNewline = eventBlock.lastIndexOf('\n');
  const lastLine = lastNewline >= 0 ? eventBlock.slice(lastNewline + 1).trim() : '';
  if (lastLine.startsWith('{') && lastLine.endsWith('}')) {
    try {
      const parsed = JSON.parse(lastLine);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const facts = { ...(parsed as Record<string, unknown>) };
        if (typeof facts.message !== 'string' && deliveryMessages.length) {
          facts.message = deliveryMessages.join('\n\n');
        }
        if (typeof facts.background !== 'string' && deliveryBackground) {
          facts.background = deliveryBackground;
        }
        return { isReview: true, deliveryIds, facts };
      }
    } catch { /* keep facts undefined */ }
  }
  return { isReview: true, deliveryIds };
}

function buildSilentReviewStub(deliveryIds: string[], facts?: Record<string, unknown>): string {
  const bits: string[] = [];
  if (facts) {
    if (typeof facts.kind === 'string') bits.push(`kind=${facts.kind}`);
    if (typeof facts.task_id === 'string') bits.push(`task_id=${facts.task_id}`);
    if (typeof facts.upstream_work_id === 'string') bits.push(`upstream_work_id=${facts.upstream_work_id}`);
    if (typeof facts.message_id === 'string') bits.push(`message_id=${facts.message_id}`);
    if (typeof facts.message === 'string' && facts.message.trim()) {
      bits.push(`摘要=${compactText(facts.message, 140)}`);
    }
  }
  if (deliveryIds.length) bits.push(`deliveries=${deliveryIds.join(',')}`);
  return bits.length ? `[后台审阅已静默] ${bits.join(' | ')}` : '[后台审阅已静默]';
}

function buildCompactReviewHeader(rawText: string, deliveryIds: string[], facts?: Record<string, unknown>): string | undefined {
  if (!facts) return undefined;
  if (rawText.length <= REVIEW_HEADER_FOLD_CHARS && !rawText.includes('这是内部执行资料')) return undefined;

  const compactFacts: Record<string, unknown> = {};
  for (const key of ['kind', 'task_id', 'upstream_work_id', 'message_id', 'external_delivery_allowed', 'routing_reason', 'returned_unrouted', 'event_ids', 'attachments']) {
    if (key in facts && facts[key] !== undefined) compactFacts[key] = facts[key];
  }
  if (typeof facts.background === 'string' && facts.background.trim()) {
    compactFacts.background = compactText(facts.background, 240);
  }
  if (typeof facts.message === 'string' && facts.message.trim()) {
    compactFacts.message = compactText(facts.message, 600);
  }
  const prefix = deliveryIds.length ? `[内部团队投递已折叠: ${deliveryIds.join(',')}]\n` : '';
  return `${prefix}[BERNARD_MAIN_EVENT]\n${JSON.stringify(compactFacts)}`;
}

/** Tail-only context_edit folding for the single turn that just completed.
 * Only edits entries created inside the latest turn so prior prompt-cache
 * prefixes stay bit-for-bit intact and raw JSONL history remains untouched. */
export function foldSettledTurn(event: AgentBeforeSettleEvent, ctx: ExtensionContext): ContextEditEntryDraft[] {
  if (event.outcome !== 'completed') return [];
  const branch = ctx.sessionManager.getBranch();
  let userIndex = -1;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type === 'message' && entry.message.role === 'user') {
      userIndex = i;
      break;
    }
  }
  if (userIndex < 0) return [];
  const turnEntries = branch.slice(userIndex);
  if (turnEntries.some(entry => entry.type === 'compaction' || entry.type === 'context_edit')) return [];

  const userEntry = turnEntries[0];
  if (userEntry.type !== 'message' || userEntry.message.role !== 'user') return [];

  let lastAssistantEntry: SessionEntry | undefined;
  let hasVisibleAssistantText = false;
  let hasStatefulToolCall = false;
  let hasCustomMessage = false;
  const callsById = new Map<string, CallInfo>();

  for (let i = 1; i < turnEntries.length; i++) {
    const entry = turnEntries[i];
    if (entry.type === 'custom_message') {
      hasCustomMessage = true;
      continue;
    }
    if (entry.type !== 'message') continue;
    const msg = entry.message;
    if (msg.role === 'assistant') {
      lastAssistantEntry = entry;
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      for (const block of blocks) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          hasVisibleAssistantText = true;
        } else if (block.type === 'toolCall' && typeof block.name === 'string') {
          const args = block.arguments && typeof block.arguments === 'object' && !Array.isArray(block.arguments)
            ? block.arguments as Record<string, unknown>
            : {};
          if (typeof block.id === 'string') callsById.set(block.id, { name: block.name, args });
          if (!isReadOnlyToolCall(block.name, args)) hasStatefulToolCall = true;
        }
      }
    }
  }

  if (!lastAssistantEntry || lastAssistantEntry.type !== 'message' || lastAssistantEntry.message.role !== 'assistant') {
    return [];
  }
  if (lastAssistantEntry.message.stopReason !== 'stop') return [];
  const finalBlocks = Array.isArray(lastAssistantEntry.message.content) ? lastAssistantEntry.message.content : [];
  if (finalBlocks.some(block => block && typeof block === 'object' && block.type === 'toolCall')) return [];

  const userContent = extractTextAndHasImage(userEntry.message.content);
  const review = parseReviewUserMessage(userContent.text);
  const edits: ContextEditEntryDraft[] = [];

  // Direction B1: pure silent review turn (no visible text, no stateful actions, no steer custom message).
  if (review.isReview && !hasVisibleAssistantText && !hasStatefulToolCall && !hasCustomMessage) {
    edits.push({
      type: 'context_edit',
      targetId: userEntry.id,
      replacement: { content: buildSilentReviewStub(review.deliveryIds, review.facts) },
    });
    for (let i = 1; i < turnEntries.length; i++) {
      const entry = turnEntries[i];
      if (entry.id === lastAssistantEntry.id) continue;
      if (entry.type === 'message' && (entry.message.role === 'assistant' || entry.message.role === 'toolResult')) {
        edits.push({ type: 'context_edit', targetId: entry.id, replacement: null });
      }
    }
    edits.push({
      type: 'context_edit',
      targetId: lastAssistantEntry.id,
      replacement: { content: [{ type: 'text', text: '（已静默处理）' }] },
    });
    return edits;
  }

  // Direction B2: active review turn (visible reply or stateful coordination) -> compact event header if verbose.
  if (review.isReview) {
    const compactHeader = buildCompactReviewHeader(userContent.text, review.deliveryIds, review.facts);
    if (compactHeader && compactHeader.length < userContent.text.length) {
      edits.push({ type: 'context_edit', targetId: userEntry.id, replacement: { content: compactHeader } });
    }
  }

  // Direction A & B2: fold large successful read-only tool results from this turn while preserving pairing.
  const threshold = review.isReview ? REVIEW_TURN_TOOL_FOLD_CHARS : USER_TURN_TOOL_FOLD_CHARS;
  const previewChars = review.isReview ? REVIEW_PREVIEW_CHARS : USER_PREVIEW_CHARS;
  for (let i = 1; i < turnEntries.length; i++) {
    const entry = turnEntries[i];
    if (entry.type !== 'message' || entry.message.role !== 'toolResult') continue;
    const msg = entry.message;
    if (msg.isError) continue;
    const call = typeof msg.toolCallId === 'string' ? callsById.get(msg.toolCallId) : undefined;
    const toolName = call?.name || msg.toolName || '';
    if (!isReadOnlyToolCall(toolName, call?.args)) continue;
    const { text, hasImage } = extractTextAndHasImage(msg.content);
    if (hasImage || text.length <= threshold) continue;
    edits.push({
      type: 'context_edit',
      targetId: entry.id,
      replacement: { content: [{ type: 'text', text: buildFoldedToolStub(toolName, call?.args, text, previewChars) }] },
    });
  }

  return edits;
}
