/**
 * Server-side image files (DeepSeek Files API). Uploading an image once and
 * referencing it by `file_id` keeps multi-megabyte base64 out of every later
 * request body — the request only carries the file ids. Files belong to the
 * account (shared by every API key and usable from both the OpenAI-compatible
 * and Anthropic-compatible endpoints), so the ids are cached per media image
 * in `~/.windclaw/media-files.json`.
 */
import fs from "node:fs";
import path from "node:path";
import { resolveApiKey, resolveBaseUrl, windclawHome } from "./config.ts";
import type { MediaStore } from "./storage.ts";
import type { ProviderConfig } from "./types.ts";

export type FilesApiStyle = "anthropic" | "openai";

/**
 * How a provider takes file references: DeepSeek's Anthropic-compatible
 * endpoint wants the `anthropic-beta: files-api-2025-04-14` header, its
 * OpenAI-compatible one a `file_id` part. Any other host is only used when
 * `provider.filesApi` is set explicitly.
 */
export function filesApiStyle(provider: ProviderConfig): FilesApiStyle | null {
  if (provider.kind !== "anthropic" && provider.kind !== "openai") return null;
  let host = "";
  try {
    host = new URL(resolveBaseUrl(provider)).hostname.toLowerCase();
  } catch {
    return null;
  }
  const deepseek = host === "deepseek.com" || host.endsWith(".deepseek.com");
  if (!deepseek && provider.filesApi !== true) return null;
  return provider.kind;
}

interface FileCacheEntry {
  fileId: string;
  at: number;
}
type FileCache = Record<string, FileCacheEntry>;

let cache: FileCache | null = null;
const inFlight = new Map<string, Promise<string>>();

function cachePath(): string {
  return path.join(windclawHome(), "media-files.json");
}

function readCache(): FileCache {
  if (cache) return cache;
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath(), "utf8")) as FileCache;
    cache = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch {
    cache = {};
  }
  return cache;
}

function writeCache(): void {
  if (!cache) return;
  try {
    fs.mkdirSync(path.dirname(cachePath()), { recursive: true });
    fs.writeFileSync(cachePath(), JSON.stringify(cache, null, 2), "utf8");
  } catch {
    // The cache is an optimization; a failed write only costs a re-upload.
  }
}

/** Test seam: drop the in-memory copy so the next lookup re-reads the file. */
export function resetFilesCache(): void {
  cache = null;
}

function uploadUrl(provider: ProviderConfig, style: FilesApiStyle): string {
  const base = resolveBaseUrl(provider);
  if (style === "anthropic") return `${base}/v1/files`;
  return `${base.replace(/\/v1$/, "")}/files`;
}

async function upload(
  provider: ProviderConfig,
  style: FilesApiStyle,
  mediaId: string,
  media: MediaStore,
): Promise<string> {
  const { buffer, mime } = media.read(mediaId);
  const key = resolveApiKey(provider);
  const form = new FormData();
  form.append("purpose", "user_data");
  form.append("file", new Blob([new Uint8Array(buffer)], { type: mime }), mediaId);
  const headers: Record<string, string> =
    style === "anthropic"
      ? {
          "x-api-key": key,
          "anthropic-version": "2023-06-01",
          "anthropic-beta": "files-api-2025-04-14",
        }
      : { authorization: `Bearer ${key}` };
  const response = await fetch(uploadUrl(provider, style), {
    method: "POST",
    headers,
    body: form,
    signal: AbortSignal.timeout(120_000),
  });
  const body = (await response.json().catch(() => ({}))) as {
    id?: unknown;
    error?: { message?: unknown };
  };
  if (!response.ok || typeof body.id !== "string" || !body.id) {
    const detail = typeof body.error?.message === "string" ? `: ${body.error.message}` : "";
    throw new Error(`file upload failed (HTTP ${response.status})${detail}`);
  }
  return body.id;
}

/** The `file_id` for a media image, uploading it the first time it is asked for. */
export async function ensureFileId(
  provider: ProviderConfig,
  mediaId: string,
  media: MediaStore,
): Promise<string | null> {
  const style = filesApiStyle(provider);
  if (!style) return null;
  const cacheKey = `${style}|${resolveBaseUrl(provider)}|${mediaId}`;
  const cached = readCache()[cacheKey];
  if (cached?.fileId) return cached.fileId;
  const running = inFlight.get(cacheKey);
  if (running) return running;
  const task = (async () => {
    const fileId = await upload(provider, style, mediaId, media);
    const entries = readCache();
    entries[cacheKey] = { fileId, at: Date.now() };
    writeCache();
    return fileId;
  })().finally(() => inFlight.delete(cacheKey));
  inFlight.set(cacheKey, task);
  return task;
}
