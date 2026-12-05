export type WebInputPart={name:string;mime:string;size:number;sha:string;width?:number;height?:number};
export const WEB_INPUT_LIMITS:Readonly<Record<'count'|'image'|'document'|'total'|'dimension'|'pixels'|'excerpt'|'slots',number>>;
export const WEB_INPUT_SHA:RegExp;
export const WEB_INPUT_BATCH:RegExp;
export function webInputText(bytes:Buffer):string;
export function projectWebInputForMain(message:string,items:{part:WebInputPart;bytes:Buffer}[]):{
 message:string;
 images:{type:'image';data:string;mimeType:string}[];
};
export function createWebInputStore(root:string):{
 stage(files:{name:string;bytes:Buffer}[]):Promise<{batch:string;parts:WebInputPart[]}>;
 release(batch:string):void;
 releaseUncommitted(batch:string):void;
 inspect(batch:string,expected:unknown):WebInputPart[];
 bind(batch:string):void;
 readBound(batch:string,parts:unknown):{part:WebInputPart;bytes:Buffer}[];
 checkBound(batch:string,parts:unknown,index:number):void;
 read(batch:string,parts:unknown,index:number):{part:WebInputPart;bytes:Buffer};
};
