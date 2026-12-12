import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';
import installPiGuard from '../pi-guard/pi-guard.mjs';

/** Public Pi hooks only; no modifications to Pi or Toolkit. */
export default function guard(pi:ExtensionAPI){
  installPiGuard(pi);
}
