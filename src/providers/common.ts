import { errorMessage, truncate } from "../util.ts";
import type { ProviderConfig } from "../types.ts";

export interface SseMessage {
  event?: string;
  data: string;
}

export async function* readSse(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<SseMessage, void, void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      while (true) {
        const match = /\r?\n\r?\n/.exec(buffer);
        if (!match || match.index === undefined) break;
        const raw = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const message = parseSseBlock(raw);
        if (message) yield message;
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      const message = parseSseBlock(buffer);
      if (message) yield message;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // The stream may already be closed.
    }
    reader.releaseLock();
  }
}

function parseSseBlock(raw: string): SseMessage | null {
  const data: string[] = [];
  let event: string | undefined;
  for (const line of raw.split(/\r?\n/)) {
    if (!line || line.startsWith(":")) continue;
    if (line.startsWith("event:")) {
      event = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      data.push(line.slice(5).replace(/^ /, ""));
    }
  }
  if (data.length === 0) return null;
  const message: SseMessage = { data: data.join("\n") };
  if (event) message.event = event;
  return message;
}

export async function responseError(response: Response, label: string): Promise<Error> {
  const body = await response.text().catch(() => "");
  let detail = "";
  if (body) {
    try {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      const error = parsed.error;
      if (error && typeof error === "object") {
        const message = (error as { message?: unknown }).message;
        if (typeof message === "string") detail = message;
      } else if (typeof error === "string") {
        detail = error;
      }
      if (!detail && typeof parsed.message === "string") detail = parsed.message;
    } catch {
      detail = truncate(body.replace(/\s+/g, " ").trim(), 500);
    }
  }
  let hint = "";
  if (response.status === 401 || response.status === 403) {
    hint = " Check the API key and provider settings.";
  } else if (response.status === 404) {
    hint = " Check the base URL and model id.";
  } else if (response.status === 429) {
    hint = " The provider is rate limiting or out of quota.";
  } else if (response.status >= 500) {
    hint = " The provider had a server error; try again.";
  }
  return new Error(
    `${label} request failed (HTTP ${response.status} ${response.statusText})${detail ? `: ${detail}` : "."}${hint}`,
  );
}

export function networkError(error: unknown, provider: ProviderConfig): Error {
  if (error instanceof Error && error.name === "TimeoutError") {
    return new Error(`The request to ${provider.name} timed out.`);
  }
  return new Error(`Could not reach ${provider.name}: ${errorMessage(error)}`);
}

export function parseToolArguments(raw: string): { args: Record<string, unknown>; error?: string } {
  const text = raw.trim();
  if (!text) return { args: {} };
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { args: parsed as Record<string, unknown> };
    }
    return { args: {}, error: "Tool arguments must be a JSON object." };
  } catch (error) {
    return { args: { __raw: text }, error: `Invalid JSON arguments: ${errorMessage(error)}` };
  }
}
