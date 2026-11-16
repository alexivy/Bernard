import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';
import installPiGuard from '../pi-guard/pi-guard.mjs';
import installLLMProxy from '../dependencies/llm-proxy.mjs';

/** Public Pi hooks only; no modifications to Pi or Toolkit. */
export default function guard(pi:ExtensionAPI){
  installLLMProxy(pi);
  installPiGuard(pi);
}
