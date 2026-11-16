/** Role-scoped loading through Pi's public factories; no upstream changes.
 * The launcher disables the default global/project MCP builtin for its CLI.
 */
import {roleCapabilitiesExtension} from '../agent/src/capabilities-extension.ts';
export default roleCapabilitiesExtension();
