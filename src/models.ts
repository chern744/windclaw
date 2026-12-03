import { joinUrl, truncate } from "./util.ts";
import type { ModelInfo, ProviderKind } from "./types.ts";

export interface FetchModelsOptions {
  kind: ProviderKind;
  baseUrl: string;
  apiKey?: string;
  signal?: AbortSignal;
}

function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function errorDetail(response: Response): Promise<string> {
  const body = await response.text().catch(() => "");
  if (!body) return "";
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    const error = parsed.error;
    if (error && typeof error === "object" && "message" in error) {
      const message = (error as { message?: unknown }).message;
      if (typeof message === "string") return message;
    }
    if (typeof parsed.message === "string") return parsed.message;
  } catch {
    // Fall through to the raw body.
  }
  return truncate(body.replace(/\s+/g, " ").trim(), 300);
}

function friendlyStatus(status: number, label: string, detail: string): Error {
  let hint = "";
  if (status === 401 || status === 403) hint = " Check the API key.";
  else if (status === 404) hint = " Check the base URL.";
  else if (status === 429) hint = " Rate limited; try again shortly.";
  const suffix = detail ? `: ${detail}` : "";
  return new Error(`${label} returned HTTP ${status}${suffix}.${hint}`);
}

function sortModels(models: ModelInfo[]): ModelInfo[] {
  return models.sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
}

/**
 * The OpenAI-compatible base for DeepSeek hosts, or null for anything else.
 * DeepSeek's Anthropic-compatible endpoint has no /models route, so model
 * discovery has to go through the OpenAI-compatible endpoint instead.
 */
export function deepSeekModelBase(baseUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return null;
  }
  if (!/(^|\.)deepseek\.com$/i.test(url.hostname)) return null;
  return `${url.protocol}//${url.host}/v1`;
}

function looksLikeChatModel(id: string): boolean {
  return !/(embed|embedding|whisper|transcri|tts|text-to-speech|speech|dall-e|moderation|rerank|guard|sora|image-generation)/i.test(
    id,
  );
}

function toModelInfo(
  id: string,
  name?: string,
  contextWindow?: number,
): ModelInfo | null {
  const clean = id.trim();
  if (!clean) return null;
  const model: ModelInfo = { id: clean };
  if (name && name.trim() && name.trim() !== clean) model.name = name.trim();
  if (contextWindow && Number.isFinite(contextWindow) && contextWindow > 0) {
    model.contextWindow = Math.round(contextWindow);
  }
  return model;
}

async function fetchOpenAiModels(
  options: FetchModelsOptions,
  signal: AbortSignal,
): Promise<ModelInfo[]> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (options.apiKey) headers.Authorization = `Bearer ${options.apiKey}`;
  const response = await fetch(joinUrl(options.baseUrl, "models"), {
    headers,
    signal,
  });
  if (!response.ok) {
    throw friendlyStatus(response.status, "Models API", await errorDetail(response));
  }
  const data = (await response.json()) as {
    data?: Array<{
      id?: unknown;
      name?: unknown;
      context_length?: unknown;
      context_window?: unknown;
      meta?: { name?: unknown };
    }>;
  };
  const models: ModelInfo[] = [];
  for (const entry of data.data ?? []) {
    if (typeof entry.id !== "string" || !looksLikeChatModel(entry.id)) continue;
    const context =
      typeof entry.context_length === "number"
        ? entry.context_length
        : typeof entry.context_window === "number"
          ? entry.context_window
          : undefined;
    const name =
      typeof entry.name === "string"
        ? entry.name
        : typeof entry.meta?.name === "string"
          ? entry.meta.name
          : undefined;
    const model = toModelInfo(entry.id, name, context);
    if (model) models.push(model);
  }
  return sortModels(models);
}

async function fetchAnthropicModels(
  options: FetchModelsOptions,
  signal: AbortSignal,
): Promise<ModelInfo[]> {
  if (!options.apiKey) throw new Error("Anthropic requires an API key to list models.");
  // DeepSeek's Anthropic-compatible endpoint does not implement /models yet,
  // but its OpenAI-compatible endpoint lists the same models.
  const deepseekBase = deepSeekModelBase(options.baseUrl);
  if (deepseekBase) {
    return fetchOpenAiModels({ ...options, baseUrl: deepseekBase }, signal);
  }
  const base = options.baseUrl.replace(/\/+$/, "");
  const endpoint = base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
  const response = await fetch(`${endpoint}?limit=1000`, {
    headers: {
      "x-api-key": options.apiKey,
      "anthropic-version": "2023-06-01",
      Accept: "application/json",
    },
    signal,
  });
  if (!response.ok) {
    throw friendlyStatus(response.status, "Anthropic models API", await errorDetail(response));
  }
  const data = (await response.json()) as {
    data?: Array<{ id?: unknown; display_name?: unknown }>;
  };
  const models: ModelInfo[] = [];
  for (const entry of data.data ?? []) {
    if (typeof entry.id !== "string") continue;
    const model = toModelInfo(
      entry.id,
      typeof entry.display_name === "string" ? entry.display_name : undefined,
    );
    if (model) models.push(model);
  }
  return sortModels(models);
}

async function fetchGoogleModels(
  options: FetchModelsOptions,
  signal: AbortSignal,
): Promise<ModelInfo[]> {
  if (!options.apiKey) throw new Error("Gemini requires an API key to list models.");
  const base = options.baseUrl.replace(/\/+$/, "");
  const models: ModelInfo[] = [];
  let pageToken = "";
  for (let page = 0; page < 5; page += 1) {
    const url = new URL(`${base}/models`);
    url.searchParams.set("pageSize", "1000");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const response = await fetch(url, {
      headers: { "x-goog-api-key": options.apiKey, Accept: "application/json" },
      signal,
    });
    if (!response.ok) {
      throw friendlyStatus(response.status, "Gemini models API", await errorDetail(response));
    }
    const data = (await response.json()) as {
      models?: Array<{
        name?: unknown;
        displayName?: unknown;
        inputTokenLimit?: unknown;
        supportedGenerationMethods?: unknown;
      }>;
      nextPageToken?: unknown;
    };
    for (const entry of data.models ?? []) {
      if (typeof entry.name !== "string") continue;
      const methods = Array.isArray(entry.supportedGenerationMethods)
        ? entry.supportedGenerationMethods.filter((value): value is string => typeof value === "string")
        : [];
      if (methods.length > 0 && !methods.includes("generateContent")) continue;
      const id = entry.name.replace(/^models\//, "");
      const model = toModelInfo(
        id,
        typeof entry.displayName === "string" ? entry.displayName : undefined,
        typeof entry.inputTokenLimit === "number" ? entry.inputTokenLimit : undefined,
      );
      if (model) models.push(model);
    }
    if (typeof data.nextPageToken !== "string" || !data.nextPageToken) break;
    pageToken = data.nextPageToken;
  }
  return sortModels(models);
}

export async function fetchModels(options: FetchModelsOptions): Promise<ModelInfo[]> {
  const baseUrl = options.baseUrl.trim();
  if (!/^https?:\/\//i.test(baseUrl)) {
    throw new Error("Base URL must start with http:// or https://.");
  }
  const signal = withTimeout(options.signal, 25_000);
  let models: ModelInfo[];
  if (options.kind === "anthropic") {
    models = await fetchAnthropicModels(options, signal);
  } else if (options.kind === "google") {
    models = await fetchGoogleModels(options, signal);
  } else {
    models = await fetchOpenAiModels(options, signal);
  }
  if (models.length === 0) {
    throw new Error(
      "The provider returned no chat models. Check the base URL and API key, or enter a model id manually.",
    );
  }
  return models;
}
