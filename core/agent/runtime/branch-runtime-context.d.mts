export const MAX_EXECUTOR_CONTEXT_FILE_BYTES: number;
export function readNativeExecutorContext(root: string, executor: string): string;
export function buildLocalBranchContext(input: {
  root?: string;
  executor: string;
  taskId?: string;
  revision?: number;
  cwd?: string;
  nativeOptions?: Record<string, unknown>;
  runtimeSnapshot?: { resolved_model?: string; resolved_native_reasoning?: unknown } | undefined;
  isolatedHome?: string;
  env?: NodeJS.ProcessEnv;
}): string;
