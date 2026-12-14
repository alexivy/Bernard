import type { BranchExecutor } from '../../../core/agent/runtime/executors.ts';
import type { TaskStore } from '../../../core/agent/src/store.ts';
import type { Config } from '../../../core/agent/src/config.ts';
import type { BranchReportHost } from '../../../core/agent/runtime/branch-reports.ts';
import type { NativeInteractions } from '../../../core/agent/runtime/native-interactions.ts';
import type { RemoteRunnerEntry } from './protocol.d.mts';

export function createRemoteBranchExecutor(options: {
  entry: RemoteRunnerEntry;
  targetExecutor?: string;
  store: TaskStore;
  config: Config;
  reportHost: BranchReportHost;
  interactions?: NativeInteractions;
  parentInstanceId: string;
  memoryRoot?: string;
  env?: NodeJS.ProcessEnv;
  rpc?: (...args: any[]) => Promise<any>;
  pollWaitMs?: number;
  offlineNoticeMs?: number;
  offlineFailMs?: number;
  backoffScheduleMs?: number[];
}): BranchExecutor;
