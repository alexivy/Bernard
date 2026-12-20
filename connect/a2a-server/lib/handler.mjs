import { randomUUID } from 'node:crypto';
import { A2AError } from '@a2a-js/sdk/server';

const TERMINAL_WORK_STATES = new Set(['completed', 'failed', 'cancelled']);

export function mapWorkStatusToA2AState(status) {
  switch (status) {
    case 'running':
      return 'working';
    case 'waiting_parent':
      return 'input-required';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'canceled';
    case 'paused':
      return 'working';
    default:
      return 'submitted';
  }
}

export function extractInboundMessage(message) {
  if (!message || typeof message !== 'object' || !Array.isArray(message.parts) || message.parts.length === 0) {
    throw A2AError.invalidParams('message.parts must be a non-empty array');
  }
  const textChunks = [];
  const inlineMaterials = [];
  for (let i = 0; i < message.parts.length; i++) {
    const part = message.parts[i];
    if (!part || typeof part !== 'object') {
      throw A2AError.invalidParams(`message.parts[${i}] must be an object`);
    }
    if (part.kind === 'text') {
      if (typeof part.text === 'string' && part.text.trim()) {
        textChunks.push(part.text);
      }
      continue;
    }
    if (part.kind === 'data') {
      if (part.data !== undefined) {
        textChunks.push(`[Attached JSON Data]\n${JSON.stringify(part.data, null, 2)}`);
      }
      continue;
    }
    if (part.kind === 'file') {
      const file = part.file;
      if (!file || typeof file !== 'object') {
        throw A2AError.invalidParams(`message.parts[${i}].file must be an object`);
      }
      if (typeof file.bytes === 'string' && file.bytes.length > 0) {
        inlineMaterials.push({
          name: typeof file.name === 'string' && file.name.trim() ? file.name.trim() : `attachment-${inlineMaterials.length + 1}`,
          mime: typeof file.mimeType === 'string' && file.mimeType.trim() ? file.mimeType.trim() : 'application/octet-stream',
          base64: file.bytes,
        });
      } else if (typeof file.uri === 'string' && file.uri.trim()) {
        throw A2AError.invalidParams('Remote file URIs are not supported in phase 1; send inline file.bytes instead.');
      } else {
        throw A2AError.invalidParams(`message.parts[${i}].file must include base64 bytes`);
      }
      continue;
    }
    throw A2AError.invalidParams(`Unsupported part kind: ${String(part.kind)}`);
  }
  let text = textChunks.join('\n\n').trim();
  if (!text && inlineMaterials.length > 0) {
    text = `已附带 ${inlineMaterials.length} 个文件，请查看并处理。`;
  }
  if (!text) {
    throw A2AError.invalidParams('Message must contain non-empty text, data, or file bytes');
  }
  return { text, inlineMaterials };
}

export function buildAgentMessage(text, taskId, contextId) {
  return {
    kind: 'message',
    messageId: randomUUID(),
    role: 'agent',
    taskId,
    contextId,
    parts: [{ kind: 'text', text: String(text || '') }],
  };
}

export function mapArtifactCandidateToA2AArtifact(artifactRecord) {
  const { artifact_id, revision, candidate } = artifactRecord;
  const parts = [];
  if (candidate?.format === 'html') {
    const entry = String(candidate.entry || 'index.html');
    const entryContent = candidate.files && typeof candidate.files === 'object' ? candidate.files[entry] : '';
    if (typeof entryContent === 'string' && entryContent) {
      parts.push({
        kind: 'file',
        file: {
          name: entry,
          mimeType: 'text/html',
          bytes: Buffer.from(entryContent, 'utf8').toString('base64'),
        },
      });
    }
    if (candidate.summary) {
      parts.push({ kind: 'text', text: String(candidate.summary) });
    }
  } else {
    parts.push({
      kind: 'text',
      text: String(candidate?.content || candidate?.summary || ''),
    });
  }
  return {
    artifactId: `${artifact_id}@v${revision}`,
    name: candidate?.title ? String(candidate.title) : artifact_id,
    description: candidate?.summary ? String(candidate.summary) : undefined,
    parts,
    metadata: {
      artifact_id,
      revision,
      format: candidate?.format || 'markdown',
    },
  };
}

export function buildTaskFromState(taskId, contextId, state) {
  const a2aState = mapWorkStatusToA2AState(state.status);
  let statusText = '';
  if (a2aState === 'completed') statusText = state.summary || '';
  else if (a2aState === 'failed') statusText = state.error || 'Task failed.';
  else if (a2aState === 'input-required') statusText = state.latest_question_message || 'Additional input is required.';
  else if (a2aState === 'canceled') statusText = 'Task canceled.';
  const artifacts = Array.isArray(state.artifacts) && state.artifacts.length
    ? state.artifacts.map(mapArtifactCandidateToA2AArtifact)
    : undefined;
  return {
    kind: 'task',
    id: taskId,
    contextId: contextId || state.origin_scope || taskId,
    status: {
      state: a2aState,
      timestamp: new Date().toISOString(),
      ...(statusText ? { message: buildAgentMessage(statusText, taskId, contextId || state.origin_scope || taskId) } : {}),
    },
    ...(artifacts ? { artifacts } : {}),
  };
}

function peerFromCallContext(context) {
  const user = context?.user;
  if (!user || !user.isAuthenticated || !user.peer) {
    throw new A2AError(-32000, 'Authentication required');
  }
  return user.peer;
}

function buildContextEnvelope({ peerId, targetInstanceId, contextId, text, taskId }) {
  return {
    version: 1,
    provenance: {
      instance_id: `a2a:${peerId}`,
      origin_scope: contextId,
      original_request: text.slice(0, 4000),
      notification_policy: 'final_only',
      delegation_chain: [],
      max_depth: 2,
      trace_id: `a2a-${taskId}`,
    },
    target: {
      instance_id: targetInstanceId,
      domain: 'bernard',
    },
    path_refs: [],
    materials: [],
    context_refs: [],
  };
}

export function createBernardA2ARequestHandler({ broker, getAgentCard, syncWaitMs = 30000 }) {
  let cachedInstanceId = '';

  async function ensureInstanceId() {
    if (cachedInstanceId) return cachedInstanceId;
    const hs = await broker.handshake();
    cachedInstanceId = String(hs.instance_id || 'bernard');
    return cachedInstanceId;
  }

  async function submitToBroker(params, peer) {
    const message = params?.message;
    const { text, inlineMaterials } = extractInboundMessage(message);
    const taskId = typeof message.taskId === 'string' && message.taskId.trim() ? message.taskId.trim() : randomUUID();
    const contextId = typeof message.contextId === 'string' && message.contextId.trim() ? message.contextId.trim() : randomUUID();
    const parentInstanceId = `a2a:${peer.id}`;
    const targetInstanceId = await ensureInstanceId();
    const existing = await broker.getWorkState({
      parent_instance_id: parentInstanceId,
      parent_task_id: taskId,
    });
    const deliveryId = typeof message.messageId === 'string' && message.messageId.trim()
      ? message.messageId.trim()
      : randomUUID();
    const effectiveContextId = existing.exists && existing.origin_scope ? existing.origin_scope : contextId;
    const contextEnvelope = buildContextEnvelope({
      peerId: peer.id,
      targetInstanceId,
      contextId: effectiveContextId,
      text,
      taskId,
    });
    const afterSeq = existing.exists ? Number(existing.latest_event_seq || 0) : 0;

    if (!existing.exists) {
      const title = text.split('\n')[0].trim().slice(0, 120) || 'A2A Request';
      await broker.submitWork({
        parent_instance_id: parentInstanceId,
        parent_task_id: taskId,
        parent_revision: 1,
        delivery_id: deliveryId,
        peer_name: peer.name,
        work: { operation: 'start', title, instruction: text },
        context_envelope: contextEnvelope,
        inline_materials: inlineMaterials,
      });
    } else if (existing.status === 'waiting_parent' && existing.latest_question_id) {
      await broker.replyQuestion({
        parent_instance_id: parentInstanceId,
        parent_task_id: taskId,
        parent_revision: Number(existing.parent_revision || 1),
        delivery_id: deliveryId,
        peer_name: peer.name,
        question_id: existing.latest_question_id,
        message: text,
        context_envelope: contextEnvelope,
        inline_materials: inlineMaterials,
      });
    } else {
      const nextRevision = Number(existing.parent_revision || 1) + 1;
      await broker.updateWork({
        parent_instance_id: parentInstanceId,
        parent_task_id: taskId,
        parent_revision: nextRevision,
        delivery_id: deliveryId,
        peer_name: peer.name,
        instruction: text,
        context_envelope: contextEnvelope,
        inline_materials: inlineMaterials,
      });
    }

    return { parentInstanceId, taskId, contextId: effectiveContextId, afterSeq };
  }

  return {
    async getAgentCard() {
      return getAgentCard();
    },

    async getAuthenticatedExtendedAgentCard() {
      throw A2AError.authenticatedExtendedCardNotConfigured();
    },

    async sendMessage(params, callContext) {
      const peer = peerFromCallContext(callContext);
      const { parentInstanceId, taskId, contextId, afterSeq } = await submitToBroker(params, peer);
      const blocking = params?.configuration?.blocking !== false;
      if (!blocking || syncWaitMs <= 0) {
        const state = await broker.getWorkState({ parent_instance_id: parentInstanceId, parent_task_id: taskId });
        return buildTaskFromState(taskId, contextId, state);
      }

      const deadline = Date.now() + syncWaitMs;
      let cursor = afterSeq;
      while (true) {
        const state = await broker.getWorkState({ parent_instance_id: parentInstanceId, parent_task_id: taskId });
        if (TERMINAL_WORK_STATES.has(state.status) || state.status === 'waiting_parent') {
          return buildTaskFromState(taskId, contextId, state);
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          return buildTaskFromState(taskId, contextId, state);
        }
        const polled = await broker.pollEvents({
          parent_instance_id: parentInstanceId,
          parent_task_id: taskId,
          after_seq: cursor,
          wait_ms: Math.min(remaining, 15000),
          limit: 50,
        });
        if (polled.latest_seq > cursor) cursor = polled.latest_seq;
      }
    },

    async *sendMessageStream(params, callContext) {
      const peer = peerFromCallContext(callContext);
      const { parentInstanceId, taskId, contextId, afterSeq } = await submitToBroker(params, peer);
      yield {
        kind: 'task',
        id: taskId,
        contextId,
        status: {
          state: 'working',
          timestamp: new Date().toISOString(),
        },
      };
      yield* streamBrokerEvents({ broker, parentInstanceId, taskId, contextId, afterSeq });
    },

    async getTask(params, callContext) {
      const peer = peerFromCallContext(callContext);
      const taskId = typeof params?.id === 'string' ? params.id.trim() : '';
      if (!taskId) throw A2AError.invalidParams('Task id is required');
      const state = await broker.getWorkState({
        parent_instance_id: `a2a:${peer.id}`,
        parent_task_id: taskId,
      });
      if (!state.exists) throw A2AError.taskNotFound(taskId);
      return buildTaskFromState(taskId, state.origin_scope || taskId, state);
    },

    async cancelTask(params, callContext) {
      const peer = peerFromCallContext(callContext);
      const taskId = typeof params?.id === 'string' ? params.id.trim() : '';
      if (!taskId) throw A2AError.invalidParams('Task id is required');
      const parentInstanceId = `a2a:${peer.id}`;
      const existing = await broker.getWorkState({ parent_instance_id: parentInstanceId, parent_task_id: taskId });
      if (!existing.exists) throw A2AError.taskNotFound(taskId);
      if (TERMINAL_WORK_STATES.has(existing.status)) {
        throw A2AError.taskNotCancelable(taskId);
      }
      await broker.cancelWork({
        parent_instance_id: parentInstanceId,
        parent_task_id: taskId,
        reason: 'Canceled via A2A tasks/cancel.',
      });
      const updated = await broker.getWorkState({ parent_instance_id: parentInstanceId, parent_task_id: taskId });
      return buildTaskFromState(taskId, updated.origin_scope || taskId, updated);
    },

    async *resubscribe(params, callContext) {
      const peer = peerFromCallContext(callContext);
      const taskId = typeof params?.id === 'string' ? params.id.trim() : '';
      if (!taskId) throw A2AError.invalidParams('Task id is required');
      const parentInstanceId = `a2a:${peer.id}`;
      const state = await broker.getWorkState({ parent_instance_id: parentInstanceId, parent_task_id: taskId });
      if (!state.exists) throw A2AError.taskNotFound(taskId);
      const contextId = state.origin_scope || taskId;
      yield buildTaskFromState(taskId, contextId, state);
      if (TERMINAL_WORK_STATES.has(state.status) || state.status === 'waiting_parent') return;
      yield* streamBrokerEvents({
        broker,
        parentInstanceId,
        taskId,
        contextId,
        afterSeq: Number(state.latest_event_seq || 0),
      });
    },

    async setTaskPushNotificationConfig() {
      throw A2AError.pushNotificationNotSupported();
    },
    async getTaskPushNotificationConfig() {
      throw A2AError.pushNotificationNotSupported();
    },
    async listTaskPushNotificationConfigs() {
      throw A2AError.pushNotificationNotSupported();
    },
    async deleteTaskPushNotificationConfig() {
      throw A2AError.pushNotificationNotSupported();
    },
  };
}

async function* streamBrokerEvents({ broker, parentInstanceId, taskId, contextId, afterSeq }) {
  let cursor = afterSeq;
  while (true) {
    const polled = await broker.pollEvents({
      parent_instance_id: parentInstanceId,
      parent_task_id: taskId,
      after_seq: cursor,
      wait_ms: 15000,
      limit: 50,
    });
    for (const ev of polled.events || []) {
      cursor = Math.max(cursor, Number(ev.seq || 0));
      if (ev.kind === 'progress') {
        yield {
          kind: 'status-update',
          taskId,
          contextId,
          final: false,
          status: {
            state: 'working',
            timestamp: new Date(ev.created || Date.now()).toISOString(),
            message: buildAgentMessage(ev.payload?.message || '', taskId, contextId),
          },
        };
        continue;
      }
      if (ev.kind === 'artifact') {
        let artifactRecord = {
          artifact_id: ev.payload?.artifact_id || 'artifact',
          revision: Number(ev.payload?.revision || 1),
          candidate: { title: ev.payload?.title, summary: ev.payload?.summary, format: ev.payload?.format || 'markdown', content: ev.payload?.message || '' },
        };
        try {
          const fetched = await broker.fetchArtifact({
            parent_instance_id: parentInstanceId,
            parent_task_id: taskId,
            artifact_id: artifactRecord.artifact_id,
            revision: artifactRecord.revision,
          });
          if (fetched?.candidate) artifactRecord = fetched;
        } catch {
          // Fall back to summary payload when full candidate cannot be fetched.
        }
        yield {
          kind: 'artifact-update',
          taskId,
          contextId,
          artifact: mapArtifactCandidateToA2AArtifact(artifactRecord),
        };
        continue;
      }
      if (ev.kind === 'question') {
        yield {
          kind: 'status-update',
          taskId,
          contextId,
          final: true,
          status: {
            state: 'input-required',
            timestamp: new Date(ev.created || Date.now()).toISOString(),
            message: buildAgentMessage(ev.payload?.message || 'Input required.', taskId, contextId),
          },
        };
        return;
      }
      if (ev.kind === 'completed') {
        yield {
          kind: 'status-update',
          taskId,
          contextId,
          final: true,
          status: {
            state: 'completed',
            timestamp: new Date(ev.created || Date.now()).toISOString(),
            message: buildAgentMessage(ev.payload?.message || '', taskId, contextId),
          },
        };
        return;
      }
      if (ev.kind === 'failed') {
        yield {
          kind: 'status-update',
          taskId,
          contextId,
          final: true,
          status: {
            state: 'failed',
            timestamp: new Date(ev.created || Date.now()).toISOString(),
            message: buildAgentMessage(ev.payload?.error || 'Task failed.', taskId, contextId),
          },
        };
        return;
      }
      if (ev.kind === 'cancelled') {
        yield {
          kind: 'status-update',
          taskId,
          contextId,
          final: true,
          status: {
            state: 'canceled',
            timestamp: new Date(ev.created || Date.now()).toISOString(),
            message: buildAgentMessage(ev.payload?.message || 'Task canceled.', taskId, contextId),
          },
        };
        return;
      }
    }
    const state = await broker.getWorkState({ parent_instance_id: parentInstanceId, parent_task_id: taskId });
    if (TERMINAL_WORK_STATES.has(state.status) || state.status === 'waiting_parent') {
      const a2aState = mapWorkStatusToA2AState(state.status);
      const msg = a2aState === 'completed'
        ? state.summary
        : a2aState === 'failed'
          ? state.error
          : a2aState === 'input-required'
            ? state.latest_question_message
            : 'Task canceled.';
      yield {
        kind: 'status-update',
        taskId,
        contextId,
        final: true,
        status: {
          state: a2aState,
          timestamp: new Date().toISOString(),
          ...(msg ? { message: buildAgentMessage(msg, taskId, contextId) } : {}),
        },
      };
      return;
    }
  }
}
