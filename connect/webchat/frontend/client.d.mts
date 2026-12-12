import type { ArtifactMetadata as ArtifactSummary } from '../../../core/agent/runtime/artifact-reader.mjs';
export type { ArtifactSummary };
export type StaticNode=string|{tag:string;children:StaticNode[]};
export type HtmlArtifact=ArtifactSummary&{selectionToken:string;format:'html';entry:string;fileCount:number;staticBody?:{nodes:StaticNode[];limited:boolean};preview:'available'|'disabled';localPreview:boolean};
export type Artifact=HtmlArtifact|(ArtifactSummary&{selectionToken:string;format?:undefined;content:string})|(ArtifactSummary&{selectionToken:string;format:'unknown'});
export type PreviewLaunch={id:string;code:string;action:string;expires:number};
export type ArtifactReadingContext = { kind?:'artifact'; artifactId: string; revision: number; title?: string; workId?: string; viewMode?:'reading' };
export type DocumentReadingContext = { kind:'document'; documentId:string; revision:number; title?:string; viewMode:'reading' };
export type ReadingContext = ArtifactReadingContext|DocumentReadingContext;
export type ReadingSelection={selectionToken:string;editorSessionId:string|null};
export type DraftSnapshotCandidate={editorSessionId:string;draftTitleCandidate:string;bodyMarkdown:string;assetIds:string[]};
export type DocumentCatalogItem={kind:'document'|'artifact';documentId?:string;artifactId?:string;revision:number;selectionToken:string;title:string;bodyFormat:'markdown'|'html';editable:boolean;readonlyReason?:string|null;origin:string;summary?:string;workTitle?:string};
export type DocumentAsset={assetId:string;displayName:string;sourcePath?:string|null;mimeType:string;byteSize:number;width:number;height:number;availableInHead:boolean};
export type DocumentRevision={revision:number;title:string;changeKind:string;createdAt:string};
export type DocumentDetail={kind:'document';documentId:string;revision:number;selectionToken:string;headRevision:number;title:string;bodyMarkdown:string;bodyFormat:'markdown';editable:boolean;origin:string;updatedAt:string;revisions:DocumentRevision[];assets:DocumentAsset[]};
export type InputAttachment = { index: number; name: string; mime: string; size: number };
export type ToolStep = {
  id: string; name: string; state: 'running' | 'succeeded' | 'failed' | 'cancelled';
  started_at: string; finished_at?: string; duration_ms?: number; summary?: string; error_code?: string;
};
export type DisplayActivity={category:'activity';visibility:'current_user';event_id:string;order:number;revision:number;execution_id:string;display_text:string;action:'tool'|'retry'|'compaction'|'writing'|'terminal';tool?:{name:string;state:'running'|'succeeded'|'failed'};created_at:string};
export type RunActivity = {
  request_id: string; execution_id: string; input_version: number; body_version: number;
  message_id: string; state: string; created_at: string; activity_visible: boolean;activity?:DisplayActivity;trace?:{name:string;state:'running'|'succeeded'|'failed';started_at:string;ended_at?:string}[];
};
export type ExecutionRecord = { id: string; runtimeEpoch: string; tools: ToolStep[]; state: string };
export function mainStatus(state: ChatState): { phase: string; cancelId: string | null };
export type ChatMessage = {
  id: string; role: 'user' | 'assistant'; text: string; createdAt: string;
  status?: string; requestId?: string; truncated?: boolean; intermediate?: true;
  readingContext?: ReadingContext; execution?: ExecutionRecord;
  privateInput?: boolean; attachments?: InputAttachment[]; attachmentFailure?: string;
};
export type ChatState = {
  /** Increments for every SSE frame that only concerns the Branch panel. */
  branchTick: number;
  stream: { epoch: string | null; seq: number; current: RunActivity | null;instanceId:string|null };
  auth: 'checking' | 'required' | 'ready'; messages: ChatMessage[]; draft: string; attachmentScope: string | null;
  cursor: string | null; beforeCursor: string | null; hasMore: boolean;
  loading: boolean; loadingEarlier: boolean; posting: boolean;
  connection: Record<string, unknown> | null;
  network: 'connecting' | 'connected' | 'disconnected' | 'offline'; error: string;
  pending: { id: string; text: string; draft: string; createdAt: string; status: string; readingContext?: ReadingContext; readingSelection?:ReadingSelection; draftSnapshotCandidate?:DraftSnapshotCandidate; v10?:boolean;frozen?:boolean;privateInput?: boolean }[];
  windowDirection: 'latest' | 'earlier';
  instanceId: string | null; outboxInstanceId: string | null;
  requiresLogin: boolean; restoreBlocked: boolean; storageAvailable: boolean;
  artifacts: ArtifactSummary[]; artifactCursor: string | null; artifactQuery: string; artifactsLoading: boolean;
  catalogItems:DocumentCatalogItem[];catalogCursor:string|null;catalogQuery:string;catalogLoading:boolean;
  document:DocumentDetail|null;activeSelection:{kind:'document'|'artifact';documentId?:string;artifactId?:string;exactRevision:number;selectionToken:string}|null;editorSession:{editorSessionId:string;baseRevision:number;expiresAt:string}|null;draftSnapshotCandidate:DraftSnapshotCandidate|null;unsettledSend:{requestId:string;receiptStatus:string;dispatchPhase:string;readingContext?:ReadingContext}|null;documentReceipt:{requestId:string;status:string;url?:string;method?:string;payload?:unknown;result?:unknown;error?:unknown}|null;artifact: Artifact | null; latestArtifact: ArtifactSummary | null; readerOpen: boolean;
  readingReferenceEnabled:boolean; instanceName:string;
  artifactLoading: boolean; artifactError: string; cancelling: boolean;
  attachmentFiles: File[]; attachmentsEnabled: boolean; attachmentError: string; attachmentMissing: boolean;
};
export const PAGE_SIZE: number;
export const MAX_MESSAGES: number;
export const MAX_INPUT_LENGTH: number;
export const STORAGE_KEY: string;
export const WEB_INPUT_ACCEPT: string;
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
  isVisible?: () => boolean; isOnline?: () => boolean; pollMs?: number; artifactPollMs?:number; requestTimeoutMs?: number;
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
}): {
  getSnapshot(): ChatState;
  subscribe(listener: () => void): () => void;
  setDraft(draft: string): void;
  start(token?: string): Promise<void>; stop(): void; resume(): Promise<void>; offline(): void;
  sync(options?: {reset?: boolean}): Promise<void>;
  submit(text?: string, context?: ReadingContext|ReadingSelection|null): Promise<boolean>;
  addAttachments(files: File[]): void; removeAttachment(index: number): void;
  submitAttachments(): Promise<boolean>; retryInput(): Promise<boolean>; forgetUnconfirmedInput(): void;
  login(token: string): Promise<boolean>; loadEarlier(): Promise<void>; latest(): Promise<void>;
  discardOtherInstanceOutbox(): void;
  loadArtifacts(options?: {query?: string; more?: boolean}): Promise<void>;
  loadDocumentCatalog(options?:{query?:string;more?:boolean}):Promise<void>;
  openDocument(id:string,revision:number):Promise<void>;openCatalogItem(item:DocumentCatalogItem):Promise<void>;renewReadingSelection():Promise<unknown>;startEditorSession():Promise<unknown>;endEditorSession(reason?:string):Promise<unknown>;armDraftSnapshot(candidate:Omit<DraftSnapshotCandidate,'editorSessionId'>):boolean;disarmDraftSnapshot():boolean;getNavigationState():{documentReceipt:ChatState['documentReceipt'];unsettledSend:ChatState['unsettledSend']};queryDocumentRequest(requestId?:string):Promise<unknown>;retryDocumentRequest():Promise<unknown>;queryMessageRequest(requestId:string,options?:{retry?:boolean}):Promise<unknown>;
  importDocument(files:File[],pathMappings:{imageIndex:number;sourcePath:string}[]):Promise<Record<string,unknown>>;
  createDocumentFromMessages(input:{title:string;startMessageId:string;endMessageId:string;messageIds:string[];copyImageAssetIds:string[]}):Promise<Record<string,unknown>>;
  saveDocument(input:{expectedRevision:number;title:string;bodyMarkdown:string;assetIds:string[]}):Promise<Record<string,unknown>>;
  restoreDocument(sourceRevision:number,expectedRevision:number):Promise<Record<string,unknown>>;
  uploadDocumentAsset(file:File,expectedRevision:number):Promise<Record<string,unknown>>;
  deleteDocumentAsset(assetId:string,expectedRevision:number):Promise<Record<string,unknown>>;
  rebindDocumentAsset(assetId:string,expectedRevision:number):Promise<Record<string,unknown>>;
  saveArtifactAsDocument(artifactId:string,revision:number,title?:string):Promise<Record<string,unknown>>;
  openArtifact(id: string, revision?: number, refresh?: boolean): Promise<void>;
  refreshArtifact(): Promise<void>; retryArtifact(): Promise<void>; closeArtifact(): void; showArtifacts():boolean;
  authorizeArtifactDownload(id:string,revision:number):Promise<boolean>;
  removeReadingSelection():boolean;includeReadingSelection():void;toggleReadingReference():void; hideArtifactData():void;
  prepareArtifactPreview(id: string, revision: number, mode: 'embed'|'page'): Promise<PreviewLaunch>;
  artifactPreviewStatus(id: string, revision: number, grant: string): Promise<{
    state:'issued'|'waiting'|'served'|'unsafe'|'expired';expires?:number;
  }>;
  readingSnapshot(): ReadingSelection | undefined;
  cancelRun(requestId: string): Promise<boolean>; retry(message: ChatMessage): Promise<boolean>;
};
export type ChatClient = ReturnType<typeof createChatClient>;
