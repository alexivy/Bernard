/** Legacy Termux WebSocket extension stub.
 * Node >= 22.19 built-in WebSocket natively supports custom headers and
 * NODE_USE_ENV_PROXY=1; toolkit's unmodified extension is loaded separately by Pi.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export default function bernardResponsesWebSocket(_pi: ExtensionAPI): void {
  // No-op: handled natively by Node's built-in WebSocket and env proxy.
}
