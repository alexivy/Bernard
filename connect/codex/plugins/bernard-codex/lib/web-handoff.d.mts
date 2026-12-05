import type {WebHandoffDestination,WebHandoffMaterial} from '../../../../../core/agent/runtime/webchat-handoff.ts';

export function approvedHandoffDestinations(raw?:string):Partial<Record<'branch',WebHandoffDestination>>;
export function runCodexWebHandoff(options:{destination?:WebHandoffDestination;signal:AbortSignal;authorize:()=>void;
 prepare:()=>WebHandoffMaterial[];image:boolean;prompt:string;root:string;cwd:string;command?:string}):Promise<string>;
