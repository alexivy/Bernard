import upstream from 'pi-death-loop-guard/extensions/loop-guard.ts';
import {loopGuardPath,LOOP_GUARD_ENV} from '../dependencies/loop-guard.ts';
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';

/** Loaded through Pi's public TypeScript resource loader in every role. */
export default function loopGuard(pi:ExtensionAPI){
 loopGuardPath();Object.assign(process.env,LOOP_GUARD_ENV);upstream(pi as any);
}
