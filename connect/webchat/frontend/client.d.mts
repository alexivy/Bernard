import type { ArtifactMetadata as ArtifactSummary } from '../../../core/agent/runtime/artifact-reader.mjs';
export type { ArtifactSummary };
export type HtmlArtifact=ArtifactSummary&{format:'html';entry:string;fileCount:number;preview:'available'|'disabled';localPreview:boolean};
export type Artifact=HtmlArtifact|(ArtifactSummary&{format?:undefined;content:string});
export type PreviewLaunch={id:string;code:string;action:string;expires:number};
export type ReadingContext = { artifactId: string; revision: number; title?: string; workId?: string };
export type ToolStep = {
  id: string; name: string; state: 'running' | 'succeeded' | 'failed' | 'cancelled';
  started_at: string; finished_at?: string; duration_ms?: number; summary?: string; error_code?: string;
};
export type PublicProgress = { text: string; source: 'runtime' | 'public'; updated_at: string };
export type RunActivity = {
  request_id: string; execution_id: string; input_version: number; body_version: number;
  message_id: string; state: string; created_at: string; activity_visible?: boolean; draft?: string;
  tools?: ToolStep[]; progress?: PublicProgress;
};
export type ExecutionRecord = { id: string; runtimeEpoch: string; tools: ToolStep[]; progress?: PublicProgress; state: string };
export type ChatMessage = {
  id: string; role: 'user' | 'assistant'; text: string; createdAt: string;
  preview?: boolean; status?: string; requestId?: string; truncated?: boolean;
  readingContext?: ReadingContext; execution?: ExecutionRecord;
};
export type ChatState = {
  stream: { epoch: string | null; seq: number; current: RunActivity | null };
  auth: 'checking' | 'required' | 'ready'; messages: ChatMessage[]; draft: string;
  cursor: string | null; beforeCursor: string | null; hasMore: boolean;
  loading: boolean; loadingEarlier: boolean; posting: boolean;
  connection: Record<string, unknown> | null;
  network: 'connecting' | 'connected' | 'disconnected' | 'offline'; error: string;
  pending: { id: string; text: string; draft: string; createdAt: string; status: string; readingContext?: ReadingContext }[];
  windowDirection: 'latest' | 'earlier';
  instanceId: string | null; outboxInstanceId: string | null;
  requiresLogin: boolean; restoreBlocked: boolean; storageAvailable: boolean;
  artifacts: ArtifactSummary[]; artifactCursor: string | null; artifactQuery: string; artifactsLoading: boolean;
  artifact: Artifact | null; latestArtifact: ArtifactSummary | null; readerOpen: boolean;
  artifactLoading: boolean; artifactError: string; cancelling: boolean;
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
  eventSource?: ((url: string) => EventSource) | null;
  fetch?: typeof fetch; uuid?: () => string; now?: () => string;
  isVisible?: () => boolean; isOnline?: () => boolean; pollMs?: number; requestTimeoutMs?: number;
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
}): {
  getSnapshot(): ChatState;
  subscribe(listener: () => void): () => void;
  setDraft(draft: string): void;
  start(token?: string): Promise<void>; stop(): void; resume(): Promise<void>; offline(): void;
  sync(options?: {reset?: boolean}): Promise<void>;
  submit(text?: string, context?: ReadingContext | null): Promise<boolean>;
  login(token: string): Promise<boolean>; loadEarlier(): Promise<void>; latest(): Promise<void>;
  discardOtherInstanceOutbox(): void;
  loadArtifacts(options?: {query?: string; more?: boolean}): Promise<void>;
  openArtifact(id: string, revision?: number, refresh?: boolean): Promise<void>;
  refreshArtifact(): Promise<void>; retryArtifact(): Promise<void>; closeArtifact(): void; showArtifacts(): void;
  prepareArtifactPreview(id: string, revision: number, mode: 'embed'|'page'): Promise<PreviewLaunch>;
  artifactPreviewStatus(id: string, revision: number, grant: string): Promise<{
    state:'issued'|'waiting'|'served'|'unsafe'|'expired';expires?:number;
  }>;
  readingSnapshot(): ReadingContext | undefined;
  cancelRun(requestId: string): Promise<boolean>; retry(message: ChatMessage): Promise<boolean>;
};
export type ChatClient = ReturnType<typeof createChatClient>;
