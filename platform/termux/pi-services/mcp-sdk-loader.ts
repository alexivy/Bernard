/** Load Pi's official MCP and discovery factories in CLI SDK sessions.
 * CLI's replaceable builtins yield to these identical tool/command registrations.
 * No upstream Pi files are modified.
 */
import {
  createMcpExtension,
  createToolSearchExtension,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

export default function mcpSdkLoader(pi: ExtensionAPI) {
  createToolSearchExtension()(pi);
  createMcpExtension()(pi);
}
