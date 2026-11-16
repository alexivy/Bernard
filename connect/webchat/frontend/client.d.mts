export type ChatMessage = {
  id: string; role: 'user' | 'assistant'; text: string; createdAt: string;
  preview?: boolean; status?: string; requestId?: string; truncated?: boolean;
};
export type ChatState = {
  stream: {epoch:string|null;seq:number;current: null | {request_id:string;execution_id:string;input_version:number;body_version:number;message_id:string;state:string;created_at:string;activity_visible?:boolean;draft?:string}};
  auth: 'checking' | 'required' | 'ready'; messages: ChatMessage[]; draft: string;
  cursor: string | null; beforeCursor: string | null; hasMore: boolean;
  loading: boolean; loadingEarlier: boolean; posting: boolean;
  connection: Record<string, unknown> | null;
  network: 'connecting' | 'connected' | 'disconnected' | 'offline'; error: string;
  pending: { id: string; text: string; draft: string; createdAt: string; status: string }[];
  windowDirection: 'latest' | 'earlier';
  instanceId: string | null; outboxInstanceId: string | null;
  requiresLogin: boolean; restoreBlocked: boolean; storageAvailable: boolean;
};
export const PAGE_SIZE: number;
export const MAX_MESSAGES: number;
export const MAX_INPUT_LENGTH: number;
export const STORAGE_KEY: string;
export function consumeStartupToken(location: Pick<Location, 'hash' | 'pathname' | 'search'>,
  history: Pick<History, 'replaceState' | 'state'>): string | undefined;
export class ChatApiError extends Error { status: number; constructor(message: string, status?: number); }
export function shouldSubmitOnEnter(event: {
  key: string; shiftKey?: boolean; ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean;
  isComposing?: boolean; keyCode?: number;
}): boolean;
export function mergeMessages(current: ChatMessage[], incoming: ChatMessage[], prepend?: boolean): ChatMessage[];
export function createChatClient(options?: {
  eventSource?: ((url:string)=>EventSource)|null;
  fetch?: typeof fetch; uuid?: () => string; now?: () => string;
  isVisible?: () => boolean; isOnline?: () => boolean; pollMs?: number; requestTimeoutMs?: number;
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
}): {
  getSnapshot(): ChatState;
  subscribe(listener: () => void): () => void;
  setDraft(draft: string): void;
  start(token?: string): Promise<void>; stop(): void; resume(): Promise<void>; offline(): void;
  sync(options?: {reset?: boolean}): Promise<void>; submit(text?: string): Promise<boolean>;
  login(token: string): Promise<boolean>; loadEarlier(): Promise<void>; latest(): Promise<void>;
  discardOtherInstanceOutbox(): void;
};
