import type { Readable, Writable } from 'node:stream';
import { RemoteBranchClient, type RemoteBranchClientOptions } from './client.js';
import type { McpConfig } from './config.js';
import { RemoteRpcError, isPlainObject } from './protocol.js';
import { REMOTE_BRANCH_TOOLS, buildServerInstructions, dispatchTool, isKnownToolName } from './tools.js';

export const SUPPORTED_MCP_PROTOCOLS = Object.freeze([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
] as const);

export const MCP_SERVER_NAME = '@bernard/remote-branch-mcp';
export const MCP_SERVER_VERSION = '0.1.0';
export const MAX_INPUT_BYTES = 4 * 1024 * 1024;
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
export const MAX_CONCURRENT_REQUESTS = 16;

type JsonRpcId = string | number | null;

export interface StartMcpServerOptions {
  config?: McpConfig;
  client?: RemoteBranchClient;
  clientOptions?: RemoteBranchClientOptions;
  input?: Readable;
  output?: Writable;
  maxConcurrent?: number;
  maxInputBytes?: number;
  maxResponseBytes?: number;
}

export interface NormalizedToolError {
  code: string;
  message: string;
  retryable: boolean;
  status?: number;
  details?: unknown;
}

function isValidId(value: unknown): value is JsonRpcId {
  return (
    value === null
    || (typeof value === 'string' && value.length <= 256)
    || (typeof value === 'number' && Number.isFinite(value))
  );
}

export function normalizeToolError(error: unknown): NormalizedToolError {
  if (error instanceof RemoteRpcError) {
    return {
      code: error.code,
      message: error.message.slice(0, 1800),
      retryable: error.retryable,
      ...(error.status ? { status: error.status } : {}),
      ...(error.details !== undefined ? { details: error.details } : {}),
    };
  }
  const errObj = error as { code?: unknown; message?: unknown } | null;
  return {
    code: typeof errObj?.code === 'string' ? errObj.code : 'remote_mcp_error',
    message: typeof errObj?.message === 'string' ? errObj.message.slice(0, 1800) : String(error || 'Remote MCP error.'),
    retryable: false,
  };
}

function emitJsonLine(stream: Writable, line: string): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const onError = (err: Error) => {
      stream.off('error', onError);
      rejectPromise(err);
    };
    stream.once('error', onError);
    stream.write(`${line}\n`, (err) => {
      if (err) {
        rejectPromise(err);
      } else {
        stream.off('error', onError);
        resolvePromise();
      }
    });
  });
}

/** Zero-dependency newline-delimited JSON-RPC 2.0 MCP stdio server. */
export async function startMcpServer(options: StartMcpServerOptions): Promise<void> {
  const client = options.client ?? (options.config ? new RemoteBranchClient(options.config, options.clientOptions) : undefined);
  if (!client) {
    throw new RemoteRpcError('remote_mcp_config_missing', 'startMcpServer requires either options.client or options.config.');
  }

  const input: Readable = options.input ?? process.stdin;
  const output: Writable = options.output ?? process.stdout;
  const maxConcurrent = Math.max(1, options.maxConcurrent ?? MAX_CONCURRENT_REQUESTS);
  const maxInputBytes = Math.max(1024, options.maxInputBytes ?? MAX_INPUT_BYTES);
  const maxResponseBytes = Math.max(1024, options.maxResponseBytes ?? MAX_RESPONSE_BYTES);

  const pending = new Map<JsonRpcId, AbortController>();
  const running = new Set<Promise<void>>();
  let state: 'new' | 'initializing' | 'ready' = 'new';
  let closed = false;
  let outputFailed: Error | undefined;
  let writeQueue: Promise<void> = Promise.resolve();

  const send = (value: Record<string, unknown>): Promise<void> => {
    if (outputFailed) return Promise.reject(outputFailed);
    let serialized = JSON.stringify(value);
    if (Buffer.byteLength(serialized, 'utf8') > maxResponseBytes) {
      serialized = JSON.stringify({
        jsonrpc: '2.0',
        id: (value.id as JsonRpcId) ?? null,
        error: {
          code: -32001,
          message: 'Response exceeds maximum allowed byte size; narrow the query or save large artifacts to disk via save_path.',
        },
      });
    }

    const writeTask = writeQueue.then(async () => {
      if (outputFailed) throw outputFailed;
      // Release the request slot before emitting bytes so sequential clients
      // that immediately pipeline the next request never race with finally().
      if (Object.hasOwn(value, 'id') && value.id !== undefined) {
        pending.delete(value.id as JsonRpcId);
      }
      try {
        await emitJsonLine(output, serialized);
      } catch (err) {
        outputFailed = err as Error;
        for (const controller of pending.values()) controller.abort();
        input.destroy?.();
        throw err;
      }
    });
    writeQueue = writeTask.catch(() => {});
    return writeTask;
  };

  const fail = (id: JsonRpcId, code: number, message: string, data?: unknown): Promise<void> =>
    send({
      jsonrpc: '2.0',
      id,
      error: {
        code,
        message,
        ...(data !== undefined ? { data } : {}),
      },
    });

  const result = (id: JsonRpcId, value: unknown): Promise<void> =>
    send({ jsonrpc: '2.0', id, result: value });

  const close = () => {
    if (closed) return;
    closed = true;
    for (const controller of pending.values()) controller.abort();
    pending.clear();
  };

  async function route(message: Record<string, unknown>, controller: AbortController): Promise<void> {
    const id = message.id as JsonRpcId;
    const method = message.method as string;
    const params = isPlainObject(message.params) ? message.params : {};

    if (method === 'initialize') {
      if (state !== 'new') {
        await fail(id, -32600, 'Already initialized or initialization in progress');
        return;
      }
      const clientInfo = params.clientInfo;
      if (
        typeof params.protocolVersion !== 'string'
        || !isPlainObject(params.capabilities)
        || !isPlainObject(clientInfo)
        || typeof clientInfo.name !== 'string'
        || typeof clientInfo.version !== 'string'
      ) {
        await fail(id, -32602, 'Invalid initialize parameters');
        return;
      }
      state = 'initializing';
      try {
        const negotiated = (SUPPORTED_MCP_PROTOCOLS as readonly string[]).includes(params.protocolVersion)
          ? params.protocolVersion
          : SUPPORTED_MCP_PROTOCOLS[0];
        const initResult = {
          protocolVersion: negotiated,
          capabilities: { tools: {} },
          serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
          instructions: buildServerInstructions(client!.config),
        };
        state = 'ready';
        await result(id, initResult);
      } catch (err) {
        state = 'new';
        throw err;
      }
      return;
    }

    if (method === 'ping') {
      await result(id, {});
      return;
    }

    if (state !== 'ready') {
      await fail(id, -32002, 'Server not initialized');
      return;
    }

    if (method === 'tools/list') {
      await result(id, { tools: REMOTE_BRANCH_TOOLS });
      return;
    }

    if (method !== 'tools/call') {
      await fail(id, -32601, 'Method not found');
      return;
    }

    const toolName = params.name;
    const toolArgs = params.arguments;
    if (
      typeof toolName !== 'string'
      || !isKnownToolName(toolName)
      || (toolArgs !== undefined && !isPlainObject(toolArgs))
    ) {
      await fail(id, -32602, 'Unknown tool or invalid arguments');
      return;
    }

    try {
      const value = await dispatchTool(client!, toolName, (toolArgs as Record<string, unknown>) ?? {}, {
        signal: controller.signal,
      });
      await result(id, {
        content: [{ type: 'text', text: JSON.stringify(value) }],
        structuredContent: value,
        isError: false,
      });
    } catch (err) {
      const normalized = normalizeToolError(err);
      await result(id, {
        content: [{ type: 'text', text: JSON.stringify({ error: normalized }) }],
        isError: true,
      });
    }
  }

  async function handle(message: unknown): Promise<void> {
    if (
      !isPlainObject(message)
      || message.jsonrpc !== '2.0'
      || typeof message.method !== 'string'
      || (Object.hasOwn(message, 'id') && !isValidId(message.id))
      || (message.params !== undefined && !isPlainObject(message.params))
    ) {
      await fail(null, -32600, 'Invalid Request');
      return;
    }

    const hasId = Object.hasOwn(message, 'id');
    if (!hasId) {
      if (message.method === 'notifications/cancelled') {
        const reqId = isPlainObject(message.params) ? (message.params.requestId as JsonRpcId | undefined) : undefined;
        if (reqId !== undefined) {
          pending.get(reqId)?.abort();
        }
      }
      // Notifications (including notifications/initialized) produce no response.
      return;
    }

    const id = message.id as JsonRpcId;
    if (pending.has(id) || pending.size >= maxConcurrent) {
      await fail(id, -32000, 'Too many or duplicate pending requests');
      return;
    }

    const controller = new AbortController();
    pending.set(id, controller);
    try {
      await route(message, controller);
    } catch (err) {
      if (!outputFailed) {
        await fail(id, -32603, 'Request failed', { error: normalizeToolError(err) });
      }
    } finally {
      pending.delete(id);
    }
  }

  const launch = (line: Buffer): void => {
    let message: unknown;
    try {
      message = JSON.parse(line.toString('utf8'));
    } catch {
      const task = fail(null, -32700, 'Parse error');
      running.add(task);
      task.finally(() => running.delete(task)).catch(() => {});
      return;
    }
    const task = handle(message);
    running.add(task);
    task.finally(() => running.delete(task)).catch(() => {});
  };

  let buffer: Buffer = Buffer.alloc(0);
  try {
    for await (const chunk of input) {
      if (outputFailed) throw outputFailed;
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
      buffer = Buffer.concat([buffer, bytes]);

      let nlIndex: number;
      while ((nlIndex = buffer.indexOf(10)) >= 0) {
        if (nlIndex > maxInputBytes) {
          throw new RemoteRpcError('input_too_large', `Single MCP input line exceeds ${maxInputBytes} bytes.`);
        }
        const line = buffer.subarray(0, nlIndex);
        buffer = buffer.subarray(nlIndex + 1);
        if (line.toString('utf8').trim()) {
          launch(line);
        }
        await Promise.resolve();
      }
      if (buffer.length > maxInputBytes) {
        throw new RemoteRpcError('input_too_large', `Single MCP input line exceeds ${maxInputBytes} bytes.`);
      }
    }

    if (buffer.toString('utf8').trim()) {
      await fail(null, -32700, 'Incomplete message: missing newline');
    }
    await Promise.allSettled([...running]);
    await writeQueue;
    if (outputFailed) throw outputFailed;
  } catch (err) {
    if (!outputFailed) {
      await fail(null, -32000, 'Stdio transport failed', { error: normalizeToolError(err) }).catch(() => {});
    }
    throw err;
  } finally {
    close();
  }
}

export default startMcpServer;
