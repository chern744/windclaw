import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runAgent, type AgentEvent, type RunAgentResult } from "./agent.ts";
import {
  configPath,
  defaultBaseUrl,
  loadConfig,
  normalizeConfig,
  publicPresets,
  resolveApiKey,
  resolveBaseUrl,
  saveConfig,
  SEARCH_BACKENDS,
  summarizeConfig,
  windclawHome,
} from "./config.ts";
import { fetchModels } from "./models.ts";
import { visionEnabled } from "./providers/index.ts";
import { runWebSearch } from "./search.ts";
import {
  imageExtension,
  MediaStore,
  SessionStore,
  toSessionMeta,
} from "./storage.ts";
import { errorMessage, formatBytes, randomId } from "./util.ts";
import type {
  AppConfig,
  ChatMessage,
  ImagePart,
  ProviderConfig,
  ProviderKind,
  SearchConfig,
  StoredSession,
} from "./types.ts";

const PUBLIC_DIR = fileURLToPath(new URL("../public/", import.meta.url));
const KINDS: ProviderKind[] = ["openai", "anthropic", "google"];
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'self'; img-src 'self' data: blob: https:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'",
};

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
};

class HttpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

export interface ServerOptions {
  workspace: string;
  host?: string;
  port?: number;
  readOnly?: boolean;
}

export interface RunningServer {
  server: http.Server;
  url: string;
  port: number;
  close: () => Promise<void>;
}

function packageVersion(): string {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"),
    ) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "0.1.0";
  } catch {
    return "0.1.0";
  }
}

function sendJson(res: http.ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

async function readJson(req: http.IncomingMessage, limit: number): Promise<Record<string, unknown>> {
  const type = String(req.headers["content-type"] ?? "").toLowerCase();
  if (!type.includes("application/json")) {
    throw new HttpError(415, "Expected a JSON request body.");
  }
  const declared = Number(req.headers["content-length"] ?? 0);
  if (Number.isFinite(declared) && declared > limit) {
    throw new HttpError(413, `Request body is larger than ${formatBytes(limit)}.`);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > limit) throw new HttpError(413, `Request body is larger than ${formatBytes(limit)}.`);
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, "Request body is not valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "Request body must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringField(
  record: Record<string, unknown>,
  name: string,
  options: { max?: number; trim?: boolean } = {},
): string {
  const value = record[name];
  if (typeof value !== "string") return "";
  const trimmed = options.trim === false ? value : value.trim();
  return options.max ? trimmed.slice(0, options.max) : trimmed;
}

function providerFor(config: AppConfig, id: string | undefined): ProviderConfig | undefined {
  if (id) return config.providers.find((provider) => provider.id === id);
  return (
    config.providers.find((provider) => provider.id === config.defaultProvider) ??
    config.providers[0]
  );
}

function mergeProviderKeys(rawProviders: unknown, existing: ProviderConfig[]): unknown[] {
  if (!Array.isArray(rawProviders)) return [];
  const byId = new Map(existing.map((provider) => [provider.id, provider]));
  const result: unknown[] = [];
  for (const raw of rawProviders) {
    const record = asRecord(raw);
    if (!record) continue;
    const copy: Record<string, unknown> = { ...record };
    const old = typeof record.id === "string" ? byId.get(record.id) : undefined;
    if (old?.apiKeyEnv) copy.apiKeyEnv = old.apiKeyEnv;
    else delete copy.apiKeyEnv;
    if (record.apiKey === null) {
      delete copy.apiKey;
    } else if (typeof record.apiKey === "string" && record.apiKey.trim()) {
      copy.apiKey = record.apiKey.trim();
    } else if (old?.apiKey) {
      copy.apiKey = old.apiKey;
    } else {
      delete copy.apiKey;
    }
    result.push(copy);
  }
  return result;
}

function mergeSearchKeys(rawSearch: unknown, existing: SearchConfig): SearchConfig {
  const record = asRecord(rawSearch);
  if (!record) return existing;
  const copy: Record<string, unknown> = { ...record };
  if (record.apiKey === null) {
    delete copy.apiKey;
  } else if (typeof record.apiKey === "string" && record.apiKey.trim()) {
    copy.apiKey = record.apiKey.trim();
  } else if (existing.apiKey) {
    copy.apiKey = existing.apiKey;
  } else {
    delete copy.apiKey;
  }
  return normalizeConfig({ search: copy }).search;
}

function searchDraft(base: SearchConfig, raw: unknown): SearchConfig {
  const record = asRecord(raw);
  if (!record) return base;
  const merged = mergeSearchKeys(record, base);
  return merged;
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): void {
  let relative: string;
  try {
    relative = decodeURIComponent(pathname === "/" ? "index.html" : pathname.replace(/^\/+/, ""));
  } catch {
    sendJson(res, 400, { error: "Invalid URL." });
    return;
  }
  if (!relative || relative.endsWith("/")) relative += "index.html";
  const filePath = path.resolve(PUBLIC_DIR, relative);
  if (!isInside(PUBLIC_DIR, filePath)) {
    sendJson(res, 404, { error: "Not found." });
    return;
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    sendJson(res, 404, { error: "Not found." });
    return;
  }
  if (!stat.isFile()) {
    sendJson(res, 404, { error: "Not found." });
    return;
  }
  const type = MIME_TYPES[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
  const headers: Record<string, string | number> = {
    ...SECURITY_HEADERS,
    "Content-Type": type,
    "Content-Length": stat.size,
    "Cache-Control": "no-cache",
  };
  res.writeHead(200, headers);
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  const stream = fs.createReadStream(filePath);
  stream.on("error", () => {
    if (!res.writableEnded) res.end();
  });
  stream.pipe(res);
}

function sessionIdFromMatch(match: RegExpExecArray | null): string {
  return match?.[1] ?? "";
}

function openSse(res: http.ServerResponse): void {
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    "Content-Encoding": "identity",
  });
  res.write(": connected\n\n");
}

export async function startServer(options: ServerOptions): Promise<RunningServer> {
  let workspace = path.resolve(options.workspace);
  const stat = fs.statSync(workspace);
  if (!stat.isDirectory()) throw new Error(`Workspace is not a directory: ${workspace}`);
  const host = options.host ?? "127.0.0.1";
  const readOnly = options.readOnly === true;
  const home = windclawHome();
  const media = new MediaStore(path.join(home, "media"));
  const sessions = new SessionStore(path.join(home, "sessions"));
  media.ensure();
  sessions.ensure();
  let config = loadConfig();
  const version = packageVersion();
  const controllers = new Set<AbortController>();

  const bootstrap = (): Record<string, unknown> => ({
    version,
    configPath: configPath(),
    home,
    workspace,
    readOnly,
    writesEnabled: config.allowWrite && !readOnly,
    configExists: fs.existsSync(configPath()),
    ...summarizeConfig(config),
    presets: publicPresets(),
    searchBackends: SEARCH_BACKENDS,
    sessions: sessions.list(),
  });

  const handleSettings = async (body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const nextRaw: Record<string, unknown> = {
      providers: Array.isArray(body.providers)
        ? mergeProviderKeys(body.providers, config.providers)
        : config.providers,
      search: mergeSearchKeys(body.search, config.search),
      allowWrite:
        typeof body.allowWrite === "boolean" ? body.allowWrite : config.allowWrite,
      maxSteps: typeof body.maxSteps === "number" ? body.maxSteps : config.maxSteps,
      systemPromptExtra:
        typeof body.systemPromptExtra === "string"
          ? body.systemPromptExtra
          : config.systemPromptExtra,
      defaultProvider:
        typeof body.defaultProvider === "string" ? body.defaultProvider : config.defaultProvider,
      defaultModel:
        typeof body.defaultModel === "string" ? body.defaultModel : config.defaultModel,
      workspace: config.workspace,
    };
    const next = normalizeConfig(nextRaw);
    saveConfig(next);
    config = next;
    return { ok: true, config: summarizeConfig(config) };
  };

  const expandHome = (value: string): string => {
    if (value === "~") return os.homedir();
    if (value.startsWith("~/") || value.startsWith("~\\")) {
      return path.join(os.homedir(), value.slice(2));
    }
    return value;
  };

  const handleWorkspace = async (body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    if (controllers.size > 0) {
      throw new HttpError(409, "Stop the current response before changing the workspace.");
    }
    const input = stringField(body, "path", { max: 4096 });
    if (!input) throw new HttpError(400, "Enter a workspace folder.");
    const target = path.resolve(workspace, expandHome(input));
    let info: fs.Stats;
    try {
      info = fs.statSync(target);
    } catch {
      throw new HttpError(400, `Folder not found: ${target}`);
    }
    if (!info.isDirectory()) throw new HttpError(400, `Not a folder: ${target}`);
    try {
      fs.accessSync(target, fs.constants.R_OK);
    } catch {
      throw new HttpError(400, `Cannot read folder: ${target}`);
    }
    const next: AppConfig = { ...config, workspace: target };
    try {
      saveConfig(next);
    } catch (error) {
      throw new HttpError(500, `Could not save the workspace: ${errorMessage(error)}`);
    }
    config = next;
    workspace = target;
    return { ok: true, workspace, home: windclawHome() };
  };

  const handleModels = async (body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const providerId = stringField(body, "providerId");
    const existing = providerId
      ? config.providers.find((provider) => provider.id === providerId)
      : undefined;
    const kindValue = stringField(body, "kind");
    const kind: ProviderKind = KINDS.includes(kindValue as ProviderKind)
      ? (kindValue as ProviderKind)
      : existing?.kind ?? "openai";
    const baseUrl =
      stringField(body, "baseUrl").replace(/\/+$/, "") ||
      (existing ? resolveBaseUrl(existing, kind) : defaultBaseUrl(kind));
    if (!baseUrl) throw new HttpError(400, "A base URL is required to fetch models.");
    const typedKey = stringField(body, "apiKey");
    const apiKey = typedKey || (existing ? resolveApiKey(existing) : "");
    const models = await fetchModels({ kind, baseUrl, apiKey });
    return { models, kind, baseUrl };
  };

  const handleRefreshModels = async (providerId: string): Promise<Record<string, unknown>> => {
    const provider = config.providers.find((item) => item.id === providerId);
    if (!provider) throw new HttpError(404, "Provider not found.");
    const models = await fetchModels({
      kind: provider.kind,
      baseUrl: resolveBaseUrl(provider),
      apiKey: resolveApiKey(provider),
    });
    provider.models = models;
    if (!config.defaultProvider) config.defaultProvider = provider.id;
    if (!config.defaultModel && models[0]) config.defaultModel = models[0].id;
    saveConfig(config);
    return {
      models,
      provider: summarizeConfig(config).providers.find((item) => item.id === provider.id),
    };
  };

  const handlePreferences = async (body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const providerId = stringField(body, "providerId");
    const model = stringField(body, "model", { max: 200 });
    const provider = config.providers.find((item) => item.id === providerId);
    if (!provider) throw new HttpError(400, "Choose a configured provider first.");
    config.defaultProvider = provider.id;
    if (model) config.defaultModel = model;
    saveConfig(config);
    return { defaultProvider: config.defaultProvider, defaultModel: config.defaultModel };
  };

  const handleSearchTest = async (body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const query = stringField(body, "query", { max: 500 });
    if (!query) throw new HttpError(400, "Enter a search query to test.");
    const draft = searchDraft(config.search, body.search);
    if (draft.backend === "none") throw new HttpError(400, "Web search is disabled.");
    const controller = new AbortController();
    try {
      const results = await runWebSearch(draft, query, controller.signal);
      return { results };
    } finally {
      controller.abort();
    }
  };

  const handleUpload = async (body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    let mime = stringField(body, "mime");
    let base64 = stringField(body, "data", { trim: false });
    const dataUrl = stringField(body, "dataUrl", { trim: false });
    if (dataUrl) {
      const match = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(dataUrl);
      if (!match) throw new HttpError(400, "Expected a base64 image data URL.");
      mime = (match[1] ?? "").toLowerCase();
      base64 = (match[2] ?? "").replace(/\s+/g, "");
    }
    const info = imageExtension(mime);
    if (!info) {
      throw new HttpError(400, "Images must be PNG, JPEG, WebP, or GIF.");
    }
    if (!base64) throw new HttpError(400, "Image data is missing.");
    if (base64.length > Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 8) {
      throw new HttpError(413, `Images must be smaller than ${formatBytes(MAX_IMAGE_BYTES)}.`);
    }
    const buffer = Buffer.from(base64.replace(/\s+/g, ""), "base64");
    if (buffer.length === 0) throw new HttpError(400, "Image is empty.");
    if (buffer.length > MAX_IMAGE_BYTES) {
      throw new HttpError(413, `Images must be smaller than ${formatBytes(MAX_IMAGE_BYTES)}.`);
    }
    const ref = media.save(buffer, info.mime);
    return { ...ref, size: buffer.length };
  };

  const handleChat = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> => {
    const body = await readJson(req, 2 * 1024 * 1024);
    const text = stringField(body, "text", { max: 100_000 });
    const requestedProviderId = stringField(body, "providerId") || undefined;
    const requestedModel = stringField(body, "model", { max: 200 });
    const requestedSessionId = stringField(body, "sessionId");
    const provider = providerFor(config, requestedProviderId);
    if (!provider) {
      throw new HttpError(
        400,
        requestedProviderId
          ? "The selected provider is no longer configured. Choose another in Settings."
          : "No AI provider is configured. Add one in Settings.",
      );
    }
    const effectiveProvider: ProviderConfig = {
      ...provider,
      baseUrl: resolveBaseUrl(provider),
      apiKey: resolveApiKey(provider),
    };
    const model = requestedModel || config.defaultModel || "";
    if (!model) {
      throw new HttpError(400, "Choose a model before sending a message.");
    }

    const rawImages = Array.isArray(body.images) ? body.images : [];
    if (rawImages.length > 6) throw new HttpError(400, "Attach at most 6 images per message.");
    const images: ImagePart[] = [];
    for (const raw of rawImages) {
      const record = asRecord(raw);
      const mediaId = record ? stringField(record, "mediaId") : "";
      if (!mediaId || !media.exists(mediaId)) {
        throw new HttpError(400, "One of the attached images is missing or expired.");
      }
      const image: ImagePart = {
        type: "image",
        mediaId,
        mime: media.mimeFor(mediaId),
      };
      if (record) {
        const name = stringField(record, "name", { max: 120 });
        if (name) image.name = name;
      }
      images.push(image);
    }
    if (!text && images.length === 0) {
      throw new HttpError(400, "Write a message or attach an image.");
    }
    if (images.length > 0 && !visionEnabled(provider)) {
      throw new HttpError(
        400,
        `${provider.name} is configured without vision. Enable images in provider settings or remove the attachment.`,
      );
    }
    if (images.length > 0 && !media.exists(images[0]!.mediaId)) {
      throw new HttpError(400, "One of the attached images is missing.");
    }

    let session: StoredSession;
    if (requestedSessionId) {
      const found = sessions.get(requestedSessionId);
      if (!found) throw new HttpError(404, "Session not found.");
      session = found;
    } else {
      session = sessions.create(provider.id, model);
    }
    session.providerId = provider.id;
    session.model = model;

    const parts: ChatMessage["parts"] = [];
    if (text) parts.push({ type: "text", text });
    parts.push(...images);
    const userMessage: ChatMessage = {
      id: randomId(8),
      role: "user",
      parts,
      createdAt: Date.now(),
    };
    session.messages.push(userMessage);
    sessions.save(session, provider.id, model);

    if (config.defaultProvider !== provider.id || config.defaultModel !== model) {
      config.defaultProvider = provider.id;
      config.defaultModel = model;
      try {
        saveConfig(config);
      } catch {
        // Preference persistence is best-effort.
      }
    }

    openSse(res);
    let finished = false;
    let clientGone = false;
    const controller = new AbortController();
    controllers.add(controller);
    const heartbeat = setInterval(() => {
      if (!finished && !clientGone) {
        try {
          res.write(": ping\n\n");
        } catch {
          clientGone = true;
        }
      }
    }, 15_000);

    const send = (event: string, data: unknown): void => {
      if (finished || clientGone || res.writableEnded) return;
      try {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      } catch {
        clientGone = true;
      }
    };

    const onClose = (): void => {
      if (finished) return;
      clientGone = true;
      controller.abort();
    };
    res.on("close", onClose);

    send("session", toSessionMeta(session));

    const emit = (event: AgentEvent): void => {
      switch (event.type) {
        case "delta":
          send("delta", { stepId: event.stepId, text: event.text });
          break;
        case "search":
          send("search", {
            stepId: event.stepId,
            query: event.query,
            ...(event.results ? { results: event.results } : {}),
          });
          break;
        case "usage":
          send("usage", { stepId: event.stepId, usage: event.usage });
          break;
        case "notice":
          send("notice", { message: event.message });
          break;
        case "assistant":
          send("assistant", { message: event.message });
          break;
        case "tool_start":
          send("tool_start", {
            callId: event.callId,
            name: event.name,
            args: event.args,
            title: event.title,
          });
          break;
        case "tool_end":
          send("tool_end", {
            callId: event.callId,
            name: event.name,
            isError: event.isError,
            summary: event.summary,
            content: event.content,
            images: event.images,
          });
          break;
        case "tool_message":
          send("tool_message", { message: event.message });
          break;
        case "error":
          send("error", { message: event.message });
          break;
      }
    };

    let result: RunAgentResult | undefined;
    try {
      result = await runAgent({
        session,
        config,
        provider: effectiveProvider,
        model,
        workspace,
        readOnly,
        sessions,
        media,
        emit,
        signal: controller.signal,
      });
    } catch (error) {
      if (!clientGone) {
        send("error", { message: `Unexpected error: ${errorMessage(error)}` });
      }
      result = {
        usage: {},
        stopped: false,
        error: errorMessage(error),
      };
    } finally {
      clearInterval(heartbeat);
      controllers.delete(controller);
    }

    if (!clientGone && !res.writableEnded) {
      const meta = toSessionMeta(session);
      send("done", {
        session: meta,
        usage: result?.usage ?? {},
        stopped: result?.stopped ?? false,
        ...(result?.error ? { error: result.error } : {}),
      });
    }
    finished = true;
    res.off("close", onClose);
    if (!res.writableEnded) res.end();
  };

  const handleApi = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
  ): Promise<void> => {
    const method = req.method ?? "GET";
    const pathname = url.pathname.replace(/\/+$/, "") || "/";

    if (pathname === "/api/health" && method === "GET") {
      sendJson(res, 200, { ok: true, version });
      return;
    }
    if ((pathname === "/api/bootstrap" || pathname === "/api/state") && method === "GET") {
      sendJson(res, 200, bootstrap());
      return;
    }
    if (pathname === "/api/settings" && method === "POST") {
      const body = await readJson(req, 4 * 1024 * 1024);
      sendJson(res, 200, await handleSettings(body));
      return;
    }
    if (pathname === "/api/workspace" && method === "POST") {
      const body = await readJson(req, 64 * 1024);
      sendJson(res, 200, await handleWorkspace(body));
      return;
    }
    if (pathname === "/api/preferences" && method === "POST") {
      const body = await readJson(req, 64 * 1024);
      sendJson(res, 200, await handlePreferences(body));
      return;
    }
    if (pathname === "/api/models" && method === "POST") {
      const body = await readJson(req, 256 * 1024);
      sendJson(res, 200, await handleModels(body));
      return;
    }
    if (pathname === "/api/search/test" && method === "POST") {
      const body = await readJson(req, 128 * 1024);
      sendJson(res, 200, await handleSearchTest(body));
      return;
    }
    if (pathname === "/api/media" && method === "POST") {
      const body = await readJson(req, 12 * 1024 * 1024);
      sendJson(res, 201, await handleUpload(body));
      return;
    }
    if (pathname === "/api/chat" && method === "POST") {
      await handleChat(req, res);
      return;
    }
    if (pathname === "/api/sessions" && method === "GET") {
      sendJson(res, 200, { sessions: sessions.list() });
      return;
    }

    const mediaMatch = /^\/api\/media\/([a-zA-Z0-9.]+)$/.exec(pathname);
    if (mediaMatch && method === "GET") {
      const mediaId = sessionIdFromMatch(mediaMatch);
      try {
        const { buffer, mime } = media.read(mediaId);
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          "Content-Type": mime,
          "Content-Length": buffer.length,
          "Cache-Control": "private, max-age=31536000, immutable",
        });
        res.end(buffer);
      } catch {
        sendJson(res, 404, { error: "Image not found." });
      }
      return;
    }

    const refreshMatch = /^\/api\/providers\/([a-z0-9_-]+)\/refresh-models$/.exec(pathname);
    if (refreshMatch && method === "POST") {
      sendJson(res, 200, await handleRefreshModels(refreshMatch[1] ?? ""));
      return;
    }

    const sessionMatch = /^\/api\/sessions\/([a-f0-9]{16})$/.exec(pathname);
    if (sessionMatch) {
      const id = sessionIdFromMatch(sessionMatch);
      if (method === "GET") {
        const session = sessions.get(id);
        if (!session) throw new HttpError(404, "Session not found.");
        sendJson(res, 200, { session });
        return;
      }
      if (method === "DELETE") {
        const removed = sessions.delete(id);
        if (!removed) throw new HttpError(404, "Session not found.");
        sendJson(res, 200, { ok: true });
        return;
      }
      if (method === "PATCH") {
        const body = await readJson(req, 32 * 1024);
        const title = stringField(body, "title", { max: 100 });
        if (!title) throw new HttpError(400, "A title is required.");
        const session = sessions.rename(id, title);
        if (!session) throw new HttpError(404, "Session not found.");
        sendJson(res, 200, { session: toSessionMeta(session) });
        return;
      }
      res.writeHead(405, { ...SECURITY_HEADERS, Allow: "GET, DELETE, PATCH" });
      res.end();
      return;
    }

    throw new HttpError(404, "Not found.");
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    void handleRequest(req, res, url);
  });

  const handleRequest = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
  ): Promise<void> => {
    try {
      if (url.pathname.startsWith("/api/")) {
        await handleApi(req, res, url);
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendJson(res, 405, { error: "Method not allowed." });
        return;
      }
      serveStatic(req, res, url.pathname);
    } catch (error) {
      if (res.headersSent) {
        if (!res.writableEnded) {
          try {
            res.write(
              `event: error\ndata: ${JSON.stringify({ message: errorMessage(error) })}\n\n`,
            );
          } catch {
            // The client has already disconnected.
          }
          res.end();
        }
        return;
      }
      const status = error instanceof HttpError ? error.status : 500;
      if (status >= 500) {
        console.error(error);
      }
      sendJson(res, status, { error: errorMessage(error) });
    }
  };

  await new Promise<void>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException): void => {
      if (error.code === "EADDRINUSE") {
        reject(new Error(`Port ${options.port ?? 4317} is already in use. Try --port with another value.`));
      } else {
        reject(error);
      }
    };
    server.once("error", onError);
    server.listen(options.port ?? 4317, host, () => {
      server.off("error", onError);
      resolve();
    });
  });

  const port = (server.address() as { port: number }).port;
  const displayHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  const url = `http://${displayHost.includes(":") ? `[${displayHost}]` : displayHost}:${port}`;

  return {
    server,
    url,
    port,
    close: async () => {
      for (const controller of controllers) controller.abort();
      controllers.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
