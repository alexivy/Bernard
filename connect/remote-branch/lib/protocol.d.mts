export const REMOTE_BRANCH_PROTOCOL_VERSION: 1;
export const PHASE1_SUPPORTED_EXECUTORS: readonly string[];
export type RemoteRunnerEntry = {
  id: string;
  enabled: boolean;
  description: string;
  url: string;
  auth_token?: string;
  auth_token_env?: string;
  auth_token_file?: string;
  executors: string[];
  workspaces: string[];
  max_inflight: number;
};
export function workIdFor(parentInstanceId: string, taskId: string): string;
export function formatRemoteExecutorId(runnerId: string, executor: string): string;
export function parseRemoteExecutorId(value: string): { runnerId: string; executor: string } | null;
export function loadRemoteRunnersConfig(root: string, state?: string): RemoteRunnerEntry[];
export function resolveRunnerAuthToken(entry: RemoteRunnerEntry, env?: NodeJS.ProcessEnv): string;
