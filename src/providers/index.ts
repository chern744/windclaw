import type { ProviderAdapter, ProviderConfig } from "../types.ts";
import { anthropicAdapter } from "./anthropic.ts";
import { googleAdapter } from "./google.ts";
import { openAiAdapter } from "./openai.ts";

export function adapterFor(provider: ProviderConfig): ProviderAdapter {
  switch (provider.kind) {
    case "anthropic":
      return anthropicAdapter;
    case "google":
      return googleAdapter;
    default:
      return openAiAdapter;
  }
}

/**
 * OpenAI's chat-completions API has no server-side search, so it always uses
 * Windclaw's web_search tool. Anthropic and Gemini can search natively.
 */
export function nativeSearchEnabled(provider: ProviderConfig): boolean {
  if (provider.nativeSearch !== true) return false;
  return provider.kind === "anthropic" || provider.kind === "google";
}

export function visionEnabled(provider: ProviderConfig): boolean {
  return provider.vision !== false;
}

export type { ProviderConfig };
