import type { ClientCallOptions, RemoteBranchClient } from './client.js';
import type { McpConfig } from './config.js';
import {
  DEFAULT_WAIT_SECONDS,
  MAX_WAIT_SECONDS,
  REMOTE_EXECUTOR_TYPES,
  RemoteRpcError,
  isPlainObject,
} from './protocol.js';

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const REMOTE_BRANCH_TOOL_NAMES = Object.freeze([
  'remote_list_runners',
  'remote_submit',
  'remote_wait',
  'remote_reply_interaction',
  'remote_steer',
  'remote_resume',
  'remote_cancel',
  'remote_fetch_artifact',
] as const);

export type RemoteBranchToolName = (typeof REMOTE_BRANCH_TOOL_NAMES)[number];

export const REMOTE_BRANCH_TOOLS: readonly McpToolDefinition[] = Object.freeze([
  {
    name: 'remote_list_runners',
    description:
      'List configured remote branch runners and probe their live capabilities, available executors, workspaces, and concurrency limits via remote_handshake.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        runner_id: {
          type: 'string',
          description: 'Optional runner ID to probe only a specific configured runner.',
        },
      },
    },
  },
  {
    name: 'remote_submit',
    description:
      'Submit a new remote branch work item to a runner. Optionally pass wait_seconds (0..20) to long-poll immediately after submission. Re-submitting the same task_id is idempotent.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['runner_id', 'executor', 'title', 'instruction'],
      properties: {
        runner_id: {
          type: 'string',
          description: 'Target runner ID from remote_list_runners.',
        },
        executor: {
          type: 'string',
          enum: [...REMOTE_EXECUTOR_TYPES],
          description: 'Executor to run on the remote runner (e.g. codex-cli, antigravity-cli, claude-code).',
        },
        title: {
          type: 'string',
          minLength: 1,
          maxLength: 240,
          description: 'Short human-readable task title.',
        },
        instruction: {
          type: 'string',
          minLength: 1,
          description: 'Full task instruction for the remote executor.',
        },
        workspace: {
          type: 'string',
          description: 'Optional named workspace configured on the runner (merged into native_options.workspace).',
        },
        native_options: {
          type: 'object',
          description: 'Optional executor-specific native options validated by the runner (e.g. sandbox, approvalPolicy, collaborationMode, mode).',
        },
        runtime: {
          type: 'object',
          description: 'Optional runtime model/reasoning overrides accepted by the runner.',
        },
        task_id: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: 'Optional stable caller task ID for idempotent work_id derivation. Generated automatically if omitted.',
        },
        wait_seconds: {
          type: 'number',
          minimum: 0,
          maximum: MAX_WAIT_SECONDS,
          description: `Optional immediate wait window in seconds (0..${MAX_WAIT_SECONDS}, default 0).`,
        },
      },
    },
  },
  {
    name: 'remote_wait',
    description:
      'Wait for new events, pending interactions, or completion of a remote work item via long polling. Automatically reads full work state (result_text, error, artifacts) on terminal status. Set wait_seconds=0 for an immediate non-blocking status snapshot.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['runner_id', 'work_id'],
      properties: {
        runner_id: {
          type: 'string',
          description: 'Target runner ID.',
        },
        work_id: {
          type: 'string',
          description: 'Remote work_id returned by remote_submit.',
        },
        after_seq: {
          type: 'integer',
          minimum: 0,
          description: 'Return events strictly after this sequence number (pass previous latest_seq).',
        },
        wait_seconds: {
          type: 'number',
          minimum: 0,
          maximum: MAX_WAIT_SECONDS,
          default: DEFAULT_WAIT_SECONDS,
          description: `Long-poll wait duration in seconds (0..${MAX_WAIT_SECONDS}, default ${DEFAULT_WAIT_SECONDS}; 0 performs a non-blocking state check).`,
        },
      },
    },
  },
  {
    name: 'remote_reply_interaction',
    description:
      'Respond to a pending native approval, clarification question, elicitation form, or plan confirmation raised by a running remote work item.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['runner_id', 'work_id', 'interaction_id', 'decision'],
      properties: {
        runner_id: {
          type: 'string',
          description: 'Target runner ID.',
        },
        work_id: {
          type: 'string',
          description: 'Remote work_id.',
        },
        interaction_id: {
          type: 'string',
          description: 'Pending interaction_id from pending_interactions.',
        },
        decision: {
          type: 'string',
          description: 'Selected choice ID from the interaction choices list.',
        },
        text: {
          type: 'string',
          description: 'Optional free-form response or note.',
        },
        payload: {
          description: 'Optional structured form payload for input/elicitation interactions.',
        },
      },
    },
  },
  {
    name: 'remote_steer',
    description:
      'Send a mid-run steering message to an active remote work item. If revision is omitted, the client queries the work state to obtain the current parent_revision automatically.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['runner_id', 'work_id', 'text'],
      properties: {
        runner_id: {
          type: 'string',
          description: 'Target runner ID.',
        },
        work_id: {
          type: 'string',
          description: 'Remote work_id.',
        },
        text: {
          type: 'string',
          minLength: 1,
          description: 'Steering instruction or follow-up input for the running executor.',
        },
        revision: {
          type: 'integer',
          minimum: 1,
          description: 'Optional parent_revision. Auto-detected from remote_get_work_state if omitted.',
        },
        delivery_key: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: 'Optional idempotency key for steer delivery.',
        },
      },
    },
  },
  {
    name: 'remote_resume',
    description:
      'Resume a completed or interrupted remote work item in its existing native session and workspace with a new instruction. If revision is omitted, automatically increments the current parent_revision by 1.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['runner_id', 'work_id', 'instruction'],
      properties: {
        runner_id: {
          type: 'string',
          description: 'Target runner ID.',
        },
        work_id: {
          type: 'string',
          description: 'Existing remote work_id to resume.',
        },
        instruction: {
          type: 'string',
          minLength: 1,
          description: 'Follow-up instruction for the resumed revision.',
        },
        title: {
          type: 'string',
          minLength: 1,
          maxLength: 240,
          description: 'Optional updated title for this revision.',
        },
        revision: {
          type: 'integer',
          minimum: 1,
          description: 'Optional explicit parent_revision. Defaults to current parent_revision + 1.',
        },
        native_options: {
          type: 'object',
          description: 'Optional executor-specific native options for the resumed run.',
        },
        runtime: {
          type: 'object',
          description: 'Optional runtime overrides for the resumed run.',
        },
        wait_seconds: {
          type: 'number',
          minimum: 0,
          maximum: MAX_WAIT_SECONDS,
          description: `Optional immediate wait window in seconds (0..${MAX_WAIT_SECONDS}, default 0).`,
        },
      },
    },
  },
  {
    name: 'remote_cancel',
    description: 'Cancel an active remote work item (idempotent if already terminal).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['runner_id', 'work_id'],
      properties: {
        runner_id: {
          type: 'string',
          description: 'Target runner ID.',
        },
        work_id: {
          type: 'string',
          description: 'Remote work_id to cancel.',
        },
        reason: {
          type: 'string',
          maxLength: 1000,
          description: 'Optional cancellation reason.',
        },
      },
    },
  },
  {
    name: 'remote_fetch_artifact',
    description:
      'Download a remote work artifact in verified chunks with mandatory SHA-256 integrity checking. Returns UTF-8 text inline for small artifacts (or a truncated preview with hint for large ones), or writes atomically to save_path.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['runner_id', 'work_id', 'artifact_id'],
      properties: {
        runner_id: {
          type: 'string',
          description: 'Target runner ID.',
        },
        work_id: {
          type: 'string',
          description: 'Remote work_id that produced the artifact.',
        },
        artifact_id: {
          type: 'string',
          description: 'Artifact ID from the artifacts list returned by remote_wait.',
        },
        save_path: {
          type: 'string',
          description:
            'Optional destination file path. Constrained inside --artifact-dir when configured; otherwise must be an absolute path without ".." or symlink escapes.',
        },
      },
    },
  },
]);

const TOOL_MAP = new Map<string, McpToolDefinition>(REMOTE_BRANCH_TOOLS.map((t) => [t.name, t]));

export function isKnownToolName(name: string): name is RemoteBranchToolName {
  return TOOL_MAP.has(name);
}

function assertAllowedKeys(args: Record<string, unknown>, allowed: readonly string[]): void {
  const set = new Set(allowed);
  for (const key of Object.keys(args)) {
    if (!set.has(key)) {
      throw new RemoteRpcError('invalid_arguments', `Unknown argument "${key}".`, { details: { field: key } });
    }
  }
}

function reqString(args: Record<string, unknown>, key: string): string {
  const val = args[key];
  if (typeof val !== 'string' || !val.trim()) {
    throw new RemoteRpcError('invalid_arguments', `Argument "${key}" must be a non-empty string.`, {
      details: { field: key },
    });
  }
  return val;
}

function optString(args: Record<string, unknown>, key: string): string | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (typeof val !== 'string') {
    throw new RemoteRpcError('invalid_arguments', `Argument "${key}" must be a string.`, { details: { field: key } });
  }
  return val;
}

function optNumber(args: Record<string, unknown>, key: string): number | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new RemoteRpcError('invalid_arguments', `Argument "${key}" must be a finite number.`, {
      details: { field: key },
    });
  }
  return val;
}

function optInt(args: Record<string, unknown>, key: string, min: number): number | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < min) {
    throw new RemoteRpcError('invalid_arguments', `Argument "${key}" must be an integer >= ${min}.`, {
      details: { field: key },
    });
  }
  return val;
}

function optObject(args: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (!isPlainObject(val)) {
    throw new RemoteRpcError('invalid_arguments', `Argument "${key}" must be a JSON object.`, {
      details: { field: key },
    });
  }
  return val;
}

export async function dispatchTool(
  client: RemoteBranchClient,
  name: string,
  rawArgs: Record<string, unknown>,
  options: ClientCallOptions = {},
): Promise<unknown> {
  if (!isPlainObject(rawArgs)) {
    throw new RemoteRpcError('invalid_arguments', 'Tool arguments must be a JSON object.');
  }

  switch (name) {
    case 'remote_list_runners': {
      assertAllowedKeys(rawArgs, ['runner_id']);
      return client.listRunners({ runner_id: optString(rawArgs, 'runner_id') }, options);
    }

    case 'remote_submit': {
      assertAllowedKeys(rawArgs, [
        'runner_id',
        'executor',
        'title',
        'instruction',
        'workspace',
        'native_options',
        'runtime',
        'task_id',
        'wait_seconds',
      ]);
      return client.submit(
        {
          runner_id: reqString(rawArgs, 'runner_id'),
          executor: reqString(rawArgs, 'executor'),
          title: reqString(rawArgs, 'title'),
          instruction: reqString(rawArgs, 'instruction'),
          workspace: optString(rawArgs, 'workspace'),
          native_options: optObject(rawArgs, 'native_options'),
          runtime: optObject(rawArgs, 'runtime'),
          task_id: optString(rawArgs, 'task_id'),
          wait_seconds: optNumber(rawArgs, 'wait_seconds'),
        },
        options,
      );
    }

    case 'remote_wait': {
      assertAllowedKeys(rawArgs, ['runner_id', 'work_id', 'after_seq', 'wait_seconds']);
      return client.wait(
        {
          runner_id: reqString(rawArgs, 'runner_id'),
          work_id: reqString(rawArgs, 'work_id'),
          after_seq: optInt(rawArgs, 'after_seq', 0),
          wait_seconds: optNumber(rawArgs, 'wait_seconds'),
        },
        options,
      );
    }

    case 'remote_reply_interaction': {
      assertAllowedKeys(rawArgs, ['runner_id', 'work_id', 'interaction_id', 'decision', 'text', 'payload']);
      return client.replyInteraction(
        {
          runner_id: reqString(rawArgs, 'runner_id'),
          work_id: reqString(rawArgs, 'work_id'),
          interaction_id: reqString(rawArgs, 'interaction_id'),
          decision: reqString(rawArgs, 'decision'),
          text: optString(rawArgs, 'text'),
          payload: rawArgs.payload,
        },
        options,
      );
    }

    case 'remote_steer': {
      assertAllowedKeys(rawArgs, ['runner_id', 'work_id', 'text', 'revision', 'delivery_key']);
      return client.steer(
        {
          runner_id: reqString(rawArgs, 'runner_id'),
          work_id: reqString(rawArgs, 'work_id'),
          text: reqString(rawArgs, 'text'),
          revision: optInt(rawArgs, 'revision', 1),
          delivery_key: optString(rawArgs, 'delivery_key'),
        },
        options,
      );
    }

    case 'remote_resume': {
      assertAllowedKeys(rawArgs, [
        'runner_id',
        'work_id',
        'instruction',
        'title',
        'revision',
        'native_options',
        'runtime',
        'wait_seconds',
      ]);
      return client.resume(
        {
          runner_id: reqString(rawArgs, 'runner_id'),
          work_id: reqString(rawArgs, 'work_id'),
          instruction: reqString(rawArgs, 'instruction'),
          title: optString(rawArgs, 'title'),
          revision: optInt(rawArgs, 'revision', 1),
          native_options: optObject(rawArgs, 'native_options'),
          runtime: optObject(rawArgs, 'runtime'),
          wait_seconds: optNumber(rawArgs, 'wait_seconds'),
        },
        options,
      );
    }

    case 'remote_cancel': {
      assertAllowedKeys(rawArgs, ['runner_id', 'work_id', 'reason']);
      return client.cancel(
        {
          runner_id: reqString(rawArgs, 'runner_id'),
          work_id: reqString(rawArgs, 'work_id'),
          reason: optString(rawArgs, 'reason'),
        },
        options,
      );
    }

    case 'remote_fetch_artifact': {
      assertAllowedKeys(rawArgs, ['runner_id', 'work_id', 'artifact_id', 'save_path']);
      return client.fetchArtifact(
        {
          runner_id: reqString(rawArgs, 'runner_id'),
          work_id: reqString(rawArgs, 'work_id'),
          artifact_id: reqString(rawArgs, 'artifact_id'),
          save_path: optString(rawArgs, 'save_path'),
        },
        options,
      );
    }

    default:
      throw new RemoteRpcError('unknown_tool', `Unknown tool: ${name}`);
  }
}

export function buildServerInstructions(config: McpConfig): string {
  const runnerIds = config.runners.map((r) => r.id).join(', ') || '(none)';
  const artifactRule = config.artifactDir
    ? `Artifact save_path is restricted to ${config.artifactDir}.`
    : 'Artifact save_path requires an absolute path without ".." or symlink escapes.';

  return [
    'Remote Branch MCP exposes Bernard Remote Runner executors over HTTP JSON-RPC.',
    `Caller ID: ${config.callerId}. Enabled runners: ${runnerIds}.`,
    'Recommended workflow:',
    '1. Call remote_list_runners to inspect reachable runners, executors, workspaces, and capabilities.',
    '2. Call remote_submit to launch work (optionally with wait_seconds up to 20).',
    '3. Poll progress with remote_wait (passing latest_seq as after_seq; wait_seconds=0 for non-blocking status).',
    '4. If pending_interactions is non-empty, inspect choices carefully: only approve directly when clearly safe, reversible, and within user authorization; escalate irreversible, destructive, permission-expanding, or ambiguous decisions to the human before calling remote_reply_interaction.',
    '5. Use remote_steer to send mid-run guidance, remote_resume to continue a finished/interrupted work item, remote_cancel to abort, and remote_fetch_artifact to retrieve SHA-256 verified artifacts.',
    artifactRule,
  ].join('\n');
}
