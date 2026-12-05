import type {DatabaseSync} from 'node:sqlite';
import type {MessageRangeSnapshot} from './documents.ts';
export function visibleWebchatRange(db:DatabaseSync,root:string,input:{route:string;subject?:string;startMessageId:string;endMessageId:string;messageIds:string[]}):MessageRangeSnapshot|null;
