export const BRANCH_POLL_OPEN_MS:number;
export const BRANCH_POLL_CLOSED_MS:number;
export function formatElapsed(ms:number):string;
export function createBranchSync<T>(options:{load:(open:boolean)=>Promise<T>;onData:(data:T)=>void;onError?:(error:unknown)=>void;isVisible?:()=>boolean;isOnline?:()=>boolean;
 schedule?:(run:()=>void,ms:number)=>unknown;cancel?:(handle:unknown)=>void}):{signal:()=>Promise<void>;setLive:(live:boolean)=>void;setOpen:(open:boolean)=>void;visibility:()=>void;stop:()=>void;readonly inflight:boolean};
