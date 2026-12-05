import type {Readable} from 'node:stream';
export const ACP_WIRE_LIMIT:number;
export function readAcpLines(stream:Readable,onLine:(line:string)=>void,onInvalid:()=>void):()=>void;
export function acpLine(frame:unknown):string;
