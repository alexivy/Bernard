export class VisibleHistoryClient {
 constructor(options:{root:string;capture:()=>unknown;authorize:(scope:any,signal?:AbortSignal)=>Promise<unknown>});
 request(input:unknown,signal?:AbortSignal):Promise<Record<string,any>>;
 close():Promise<void>;
 reset():Promise<void>;
}
