import type {Api,AssistantMessageEventStream,Model,SimpleStreamOptions,TranscriptContext} from '@earendil-works/pi-ai';
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';

export function validateLLMProxy(value:string):string;
export function installScopedFetch():void;
export function modelFetch(proxy:string):typeof fetch;
export function modelStream(model:Model<Api>,context:TranscriptContext,options?:SimpleStreamOptions,proxy?:string,fetchOverride?:typeof fetch):AssistantMessageEventStream;
export class ModelWebSocket extends WebSocket {}
export default function installLLMProxy(pi:ExtensionAPI):void;
