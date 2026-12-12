export interface BranchBridgeMcpServer {
  name: string;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutSec: number;
}
export const INSTANCE_MCP_BRIDGE_SCRIPT: string;
export function codexNativeMcpNames(scopes?: Record<string, unknown>): Set<string>;
export function claudeNativeMcpNames(root: string, cwd?: string): Set<string>;
export function resolveBranchBridgeMcpServers(
  root: string,
  options?: {
    environment?: Record<string, string | undefined>;
    cwd?: string;
    excludeNames?: Iterable<string>;
  },
): BranchBridgeMcpServer[];
export function codexBridgeMcpConfig(servers?: BranchBridgeMcpServer[]): {
  config: Record<string, unknown>;
  scopes: Record<string, unknown[]>;
};
