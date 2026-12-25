export type ProviderKind = "openai" | "anthropic" | "google";

export interface ModelInfo {
  id: string;
  name?: string;
  contextWindow?: number;
}

export interface ProviderConfig {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  apiKey?: string;
  apiKeyEnv?: string;
  models?: ModelInfo[];
  vision?: boolean;
  nativeSearch?: boolean;
  maxTokens?: number;
  /** Extended-thinking budget in tokens; unset/0 keeps thinking off. */
  thinkingBudgetTokens?: number;
  /**
   * Upload images to the provider's Files API and reference them by `file_id`
   * instead of inlining base64. Detected automatically for DeepSeek hosts;
   * set this to force it on for a compatible proxy.
   */
  filesApi?: boolean;
}

export type SearchBackend = "duckduckgo" | "tavily" | "brave" | "searxng" | "none";

export interface SearchConfig {
  backend: SearchBackend;
  apiKey?: string;
  baseUrl?: string;
  maxResults?: number;
}

export interface QqBotConfig {
  appId: string;
  appSecret?: string;
  /** The only openid allowed to /approve or /deny elevation requests. */
  owner?: string;
  enabled?: boolean;
  /** Provider id that transcribes QQ voice messages (defaults to the default provider). */
  transcribeProvider?: string;
  /** Transcription model id (defaults to `whisper-1` for OpenAI-compatible providers). */
  transcribeModel?: string;
  /**
   * Unmentioned group messages kept per chat before the buffer is pushed to
   * the agent as a turn. Defaults to 40.
   */
  historyLimit?: number;
}

/**
 * How requests for access outside the workspace are handled: deny them,
 * approve them without asking, or ask the user (web card or QQ owner).
 */
export type PermissionMode = "ask" | "allow" | "deny";

export interface AppConfig {
  providers: ProviderConfig[];
  defaultProvider?: string;
  defaultModel?: string;
  search: SearchConfig;
  allowWrite: boolean;
  allowShell: boolean;
  allowBrowser: boolean;
  browserHeadless: boolean;
  /** Outside-workspace access policy. Defaults to "ask". */
  permissionMode: PermissionMode;
  /** Chromium executable the browser tools should drive; empty means auto-detect. */
  browserPath?: string;
  shellTimeoutSeconds: number;
  systemPromptExtra?: string;
  /** Replaces the default "You are Windclaw…" identity line when set. */
  systemIdentity?: string;
  workspace?: string;
  qqbot?: QqBotConfig;
}

export interface ImageRef {
  mediaId: string;
  mime: string;
}

/**
 * A workspace file the agent sent for display (`send_file`). Bytes live in the
 * file store under `id`; the name and size are what the response shows.
 */
export interface FileRef {
  /** Blob id in the file store: 32 hex characters plus the file extension. */
  id: string;
  /** File name shown to the user and used for the download. */
  name: string;
  /** Size in bytes. */
  size: number;
  /** MIME type derived from the file name. */
  mime: string;
}

/** Outcome of handing a sent file to the chat surface (QQ uploads it). */
export interface FileDeliveryResult {
  ok: boolean;
  /** Why the delivery failed; shown to the agent instead of the success note. */
  detail?: string;
}

/**
 * Deliver a sent file to the chat the turn belongs to. The web UI reads the
 * stored copy itself, so only QQ passes one (to upload and send the file).
 */
export type FileDelivery = (file: FileRef, buffer: Buffer) => Promise<FileDeliveryResult>;

export interface TextPart {
  type: "text";
  text: string;
}

export interface ImagePart extends ImageRef {
  type: "image";
  name?: string;
}

export interface ReasoningPart {
  type: "reasoning";
  text: string;
  /** Anthropic thinking-block signature, required when replaying the block. */
  signature?: string;
  /** Anthropic encrypted thinking payload, replayed instead of text. */
  redactedData?: string;
}

export interface ToolCallPart {
  type: "tool_call";
  id: string;
  name: string;
  args: unknown;
  /** Gemini thought signature attached to a function call. */
  thoughtSignature?: string;
}

export interface ToolResultPart {
  type: "tool_result";
  id: string;
  name: string;
  content: string;
  /** Extra content shown in the UI but not sent to the model (e.g. a written file). */
  display?: string;
  isError?: boolean;
  summary?: string;
  images?: ImageRef[];
  /** Files the agent sent with `send_file`, shown as download cards. */
  files?: FileRef[];
}

export interface SearchResult {
  title: string;
  url: string;
  snippet?: string;
}

export interface SearchPart {
  type: "search";
  query: string;
  results?: SearchResult[];
}

export type MessagePart =
  | TextPart
  | ImagePart
  | ReasoningPart
  | ToolCallPart
  | ToolResultPart
  | SearchPart;

export type Role = "user" | "assistant" | "tool";

export interface Usage {
  input?: number;
  output?: number;
}

export interface ChatMessage {
  id: string;
  role: Role;
  parts: MessagePart[];
  createdAt: number;
  usage?: Usage;
  stopped?: boolean;
  error?: string;
  /** QQ gateway message id, for quote/reply lookups (QQ sessions only). */
  qqMessageId?: string;
  /** QQ openid of the sender (QQ sessions only). */
  qqSender?: string;
  /** QQ nickname of the sender (QQ sessions only). */
  qqSenderName?: string;
  /**
   * QQ files (documents, voice, video) that were saved into the workspace for
   * this message, so a later quote of it can point the agent at them again.
   */
  qqFiles?: Array<{ name: string; path: string }>;
}

export interface CompactionInfo {
  /** Dense summary of the messages through `throughMessageId`. */
  summary: string;
  /** Id of the last message folded into the summary. */
  throughMessageId: string;
  createdAt: number;
  /** Estimated prompt tokens before and after compacting. */
  tokensBefore?: number;
  tokensAfter?: number;
}

export interface SessionAgentSettings {
  allowWrite: boolean;
  allowShell: boolean;
  allowBrowser: boolean;
  permissionMode: PermissionMode;
  shellTimeoutSeconds: number;
  systemIdentity?: string;
  systemPromptExtra?: string;
  /**
   * Let the agent end a QQ turn with `<silent>` instead of replying. On by
   * default; each chat can turn it off.
   */
  silentTag: boolean;
}

export interface StoredSession {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  providerId?: string;
  model?: string;
  /** Working directory for this conversation. Falls back to the default workspace. */
  workspace?: string;
  /** Directories the owner approved for this session beyond its workspace. */
  grantedRoots?: string[];
  /**
   * Per-session overrides of the Agent settings. When absent, the session
   * follows the global configuration.
   */
  agentSettings?: SessionAgentSettings;
  /** Rolling summary used to fit long conversations into the model's context window. */
  compaction?: CompactionInfo;
  /**
   * QQ senders in order of first appearance; the index gives the `user N`
   * alias the agent sees in place of the openid.
   */
  qqUsers?: string[];
  messages: ChatMessage[];
}

export interface SessionMeta {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  providerId?: string;
  model?: string;
  workspace?: string;
  agentSettings?: SessionAgentSettings;
  messageCount: number;
  preview?: string;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ProviderEventText {
  type: "text";
  text: string;
}

export interface ProviderEventReasoning {
  type: "reasoning";
  text: string;
}

export interface ProviderEventToolCall {
  type: "tool_call";
  call: ToolCallPart;
}

export interface ProviderEventToolArgs {
  type: "tool_args";
  index: number;
  id?: string;
  name?: string;
  args: Record<string, unknown>;
}

export interface ProviderEventSearch {
  type: "search";
  query: string;
  results?: SearchResult[];
}

export interface ProviderEventUsage {
  type: "usage";
  usage: Usage;
}

export interface ProviderEventNotice {
  type: "notice";
  message: string;
}

export interface ToolOutputEvent {
  type: "tool_output";
  callId: string;
  name: string;
  chunk: string;
}

export type ProviderEvent =
  | ProviderEventText
  | ProviderEventReasoning
  | ProviderEventToolCall
  | ProviderEventToolArgs
  | ProviderEventSearch
  | ProviderEventUsage
  | ProviderEventNotice
  | ToolOutputEvent;

export interface LoadedImage {
  data: string;
  mime: string;
}

export interface ProviderRequest {
  provider: ProviderConfig;
  model: string;
  system: string;
  messages: ChatMessage[];
  tools: ToolSpec[];
  nativeSearch: boolean;
  /** Requested extended-thinking budget; each adapter translates it per API. */
  thinking?: { budgetTokens: number };
  loadImage: (mediaId: string) => Promise<LoadedImage>;
  /**
   * A provider-side `file_id` for a media image (DeepSeek Files API), when the
   * provider supports it. Adapters reference the file instead of inlining
   * base64; `null` means "no file, send the image inline".
   */
  loadFileRef?: (mediaId: string) => Promise<string | null>;
  signal: AbortSignal;
}

export interface ProviderResult {
  parts: MessagePart[];
  usage?: Usage;
}

export type ProviderAdapter = (
  request: ProviderRequest,
) => AsyncGenerator<ProviderEvent, ProviderResult, void>;
