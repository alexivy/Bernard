import type {MainIngress} from '../runtime/main-ingress.ts';
import type {ExecutionBinding} from '../runtime/execution-context.ts';

/** For synthetic runners without Pi hooks only. Exercise the production RPC state machine. */
export function mockMainPublication(main:MainIngress,binding:ExecutionBinding,body:string|null,entry='synthetic-entry'){
 const text=body??'';
 main.publishPreview(binding,{action:'seal_final',input_version:binding.authority_version??1,entry,text});
 return text;
}
