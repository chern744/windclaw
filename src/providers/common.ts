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

// Longest string value carried by a tool-argument preview. It matches the cap
// the write tool puts on the body it keeps on a finished tool card
// (MAX_TOOL_CHARS in tools.ts), so a preview never shows more than the result.
const PREVIEW_MAX_STRING = 60_000;
const UNICODE_ESCAPE = /^[0-9a-fA-F]{4}$/;
const STRING_ESCAPES = new Map<string, string>([
  ['"', '"'],
  ["\\", "\\"],
  ["/", "/"],
  ["b", "\b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
]);

/**
 * Whether a preview of streaming tool arguments is due. A preview carries the
 * whole argument prefix, so previews are sent often while the arguments are
 * small and less often as they grow, which keeps the bytes per second bounded.
 */
export function toolArgsPreviewDue(lastAt: number, length: number): boolean {
  if (!lastAt) return true;
  const interval = Math.min(250, Math.max(40, length / 500));
  return Date.now() - lastAt >= interval;
}

/**
 * Best-effort decode of a possibly truncated tool-arguments JSON object so a
 * call can be previewed while the model is still generating it. Finished
 * fields carry their full values. A string field that is still being
 * generated carries the text decoded so far, which is always a prefix of the
 * finished value. Fields whose object, array, or literal value is still
 * incomplete are left out. Returns {} for anything that is not yet
 * recognizable as the start of a JSON object, and never throws.
 */
export function parsePartialToolArguments(raw: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const text = raw.trimStart();
  const length = text.length;
  if (!text.startsWith("{")) return result;

  const skipWhitespace = (pos: number): number => {
    while (pos < length) {
      const ch = text[pos]!;
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") pos += 1;
      else break;
    }
    return pos;
  };

  // Decode the JSON string that opens just before `start`. It ends at the
  // closing quote or, when the buffer runs out first, at the last character
  // known to be complete. A quote inside a JSON string is always escaped, so
  // an unescaped quote is always the end of the string.
  const readString = (start: number): { value: string; next: number; complete: boolean } => {
    let value = "";
    let index = start;
    while (index < length) {
      const quote = text.indexOf('"', index);
      const backslash = text.indexOf("\\", index);
      if (quote !== -1 && (backslash === -1 || quote < backslash)) {
        return { value: value + text.slice(index, quote), next: quote + 1, complete: true };
      }
      if (backslash === -1) {
        // No closing quote before the end of the buffer: the string is still
        // streaming, and everything left belongs to it.
        return { value: value + text.slice(index), next: length, complete: false };
      }
      value += text.slice(index, backslash);
      const escape = text[backslash + 1];
      if (escape === "u") {
        const hex = text.slice(backslash + 2, backslash + 6);
        if (!UNICODE_ESCAPE.test(hex)) break;
        value += String.fromCharCode(parseInt(hex, 16));
        index = backslash + 6;
      } else {
        const decoded = escape === undefined ? undefined : STRING_ESCAPES.get(escape);
        if (decoded === undefined) break;
        value += decoded;
        index = backslash + 2;
      }
    }
    return { value, next: index, complete: false };
  };

  const decodeString = (start: number): { value: string; next: number; complete: boolean } => {
    const { value, next, complete } = readString(start);
    let shown = value;
    if (!complete) {
      // A trailing high surrogate is waiting for its low half. Hold it back
      // so a preview never shows half a character.
      const last = shown.charCodeAt(shown.length - 1);
      if (last >= 0xd800 && last <= 0xdbff) shown = shown.slice(0, -1);
    }
    if (shown.length > PREVIEW_MAX_STRING) shown = shown.slice(0, PREVIEW_MAX_STRING);
    return { value: shown, next, complete };
  };

  // Advance past a non-string value (number, literal, or nested structure).
  // Incomplete nested structures are reported as not complete so the caller
  // can leave the field out rather than expose a half-built object.
  const skipValue = (start: number): { next: number; complete: boolean } => {
    let index = start;
    let depth = 0;
    let inString = false;
    let escaped = false;
    while (index < length) {
      const ch = text[index]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') {
        inString = true;
      } else if (ch === "{" || ch === "[") {
        depth += 1;
      } else if (ch === "}" || ch === "]") {
        if (depth === 0) return { next: index, complete: true };
        depth -= 1;
      } else if (ch === "," && depth === 0) {
        return { next: index, complete: true };
      }
      index += 1;
    }
    return { next: index, complete: depth === 0 && !inString && !escaped };
  };

  let pos = skipWhitespace(1);
  while (pos < length) {
    if (text[pos] !== '"') break;
    const key = decodeString(pos + 1);
    if (!key.complete) break;
    pos = skipWhitespace(key.next);
    if (pos >= length || text[pos] !== ":") break;
    pos = skipWhitespace(pos + 1);
    if (pos >= length) break;
    if (text[pos] === '"') {
      const value = decodeString(pos + 1);
      result[key.value] = value.value;
      if (!value.complete) break;
      pos = skipWhitespace(value.next);
    } else {
      const value = skipValue(pos);
      if (!value.complete) break;
      try {
        result[key.value] = JSON.parse(text.slice(pos, value.next)) as unknown;
      } catch {
        // A value that scans as a complete prefix but is not valid JSON is skipped.
      }
      pos = skipWhitespace(value.next);
    }
    if (pos < length && text[pos] === ",") {
      pos = skipWhitespace(pos + 1);
      continue;
    }
    break;
  }
  return result;
}
