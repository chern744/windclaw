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
}

export type SearchBackend = "duckduckgo" | "tavily" | "brave" | "searxng" | "none";

export interface SearchConfig {
  backend: SearchBackend;
  apiKey?: string;
  baseUrl?: string;
  maxResults?: number;
}

export interface AppConfig {
  providers: ProviderConfig[];
  defaultProvider?: string;
  defaultModel?: string;
  search: SearchConfig;
  allowWrite: boolean;
  maxSteps: number;
  systemPromptExtra?: string;
  workspace?: string;
}

export interface ImageRef {
  mediaId: string;
  mime: string;
}

export interface TextPart {
  type: "text";
  text: string;
}

export interface ImagePart extends ImageRef {
  type: "image";
  name?: string;
}

export interface ToolCallPart {
  type: "tool_call";
  id: string;
  name: string;
  args: unknown;
}

export interface ToolResultPart {
  type: "tool_result";
  id: string;
  name: string;
  content: string;
  isError?: boolean;
  summary?: string;
  images?: ImageRef[];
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
}

export interface StoredSession {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  providerId?: string;
  model?: string;
  messages: ChatMessage[];
}

export interface SessionMeta {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  providerId?: string;
  model?: string;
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

export interface ProviderEventToolCall {
  type: "tool_call";
  call: ToolCallPart;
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

export type ProviderEvent =
  | ProviderEventText
  | ProviderEventToolCall
  | ProviderEventSearch
  | ProviderEventUsage
  | ProviderEventNotice;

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
  loadImage: (mediaId: string) => Promise<LoadedImage>;
  signal: AbortSignal;
}

export interface ProviderResult {
  parts: MessagePart[];
  usage?: Usage;
}

export type ProviderAdapter = (
  request: ProviderRequest,
) => AsyncGenerator<ProviderEvent, ProviderResult, void>;
