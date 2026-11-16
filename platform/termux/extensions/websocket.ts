/** Independent Pi Guard and Termux WebSocket setup.
 * Toolkit's unmodified extension is loaded separately by Pi.
 */
import installLLMProxy from '../../../core/dependencies/llm-proxy.mjs';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export default function bernardResponsesWebSocket(pi: ExtensionAPI): void {
  // Node's browser-style WebSocket does not accept the Authorization headers
  // required by the toolkit. Use Bernard's request-scoped ws transport.
  installLLMProxy(pi);
}
