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
import { stopAllBackgroundJobs } from "./background.ts";
import { stopBrowser } from "./browser.ts";
import { answerAsk, stopAllAsks } from "./asks.ts";
import { grantRootForPath, requestElevation, resolveElevation, stopAllElevations, cancelElevationsForSession } from "./elevations.ts";
import { startQqBot, stopQqBot, stopQqBotTurn } from "./qqbot.ts";
import { visionEnabled } from "./providers/index.ts";
import { runWebSearch } from "./search.ts";
import {
  FileStore,
  imageExtension,
  MediaStore,
  SessionStore,
  normalizeAgentSettings,
  titleFromText,
  toSessionMeta,
} from "./storage.ts";
import { errorMessage, formatBytes, randomId } from "./util.ts";
import type {
  AppConfig,
  ChatMessage,
  ImagePart,
  ProviderConfig,
  ProviderKind,
  QqBotConfig,
  SearchConfig,
  SessionAgentSettings,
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

/**
 * List the subfolders of a filesystem path for the in-web folder picker. An
 * empty path means "start here": the drive list on Windows, the home folder
 * elsewhere. Directory names only — no file contents — and capped so a huge
 * folder cannot flood the response.
 */
const MAX_LISTED_DIRECTORIES = 500;

interface DirectoryListing {
  path: string;
  parent: string | null;
  home: string;
  directories: string[];
  drives?: string[];
  truncated?: boolean;
}

function listWindowsDrives(): string[] {
  const drives: string[] = [];
  for (let letter = 65; letter <= 90; letter += 1) {
    const drive = `${String.fromCharCode(letter)}:\\`;
    try {
      if (fs.existsSync(drive)) drives.push(drive);
    } catch {
      // Unreadable drive letter; skip it.
    }
  }
  return drives;
}

function expandTilde(value: string, home: string): string {
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(home, value.slice(2));
  }
  return value;
}

function listDirectories(rawPath: string): DirectoryListing {
  const home = os.homedir();
  const isWindows = process.platform === "win32";
  const trimmed = rawPath.trim();

  if (!trimmed) {
    if (isWindows) {
      return { path: "", parent: null, home, drives: listWindowsDrives(), directories: [] };
    }
    return listDirectories(home);
  }

  const target = path.resolve(expandTilde(trimmed, home));
  let info: fs.Stats;
  try {
    info = fs.statSync(target);
  } catch {
    throw new HttpError(400, `Folder not found: ${target}`);
  }
  if (!info.isDirectory()) {
    throw new HttpError(400, `Not a folder: ${target}`);
  }

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(target, { withFileTypes: true });
  } catch (error) {
    throw new HttpError(400, `Cannot read ${target}: ${errorMessage(error)}`);
  }

  const directories: string[] = [];
  let truncated = false;
  for (const entry of entries) {
    if (directories.length >= MAX_LISTED_DIRECTORIES) {
      truncated = true;
      break;
    }
    let isDirectory = entry.isDirectory();
    if (!isDirectory && entry.isSymbolicLink()) {
      // Follow symlinks so linked folders are navigable; broken ones drop out.
      try {
        isDirectory = fs.statSync(path.join(target, entry.name)).isDirectory();
      } catch {
        continue;
      }
    }
    if (isDirectory) directories.push(entry.name);
  }
  directories.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));

  const parentPath = path.dirname(target);
  const listing: DirectoryListing = {
    path: target,
    parent: parentPath === target ? null : parentPath,
    home,
    directories,
  };
  if (truncated) listing.truncated = true;
  if (isWindows) listing.drives = listWindowsDrives();
  return listing;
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

/**
 * Merge QQ bot credentials from a settings draft. The app secret is stored in
 * the local config and never leaves the machine; the browser only ever sees a
 * masked hint, so a blank or missing field keeps the saved secret and null
 * clears it.
 */
function mergeQqbotSecrets(
  raw: unknown,
  existing: QqBotConfig | undefined,
): QqBotConfig | undefined {
  if (!existing && !asRecord(raw)) return undefined;
  const record = asRecord(raw);
  if (!record) return existing;
  const merged: QqBotConfig = {
    appId: typeof record.appId === "string" ? record.appId.trim().slice(0, 64) : existing?.appId ?? "",
  };
  const owner = typeof record.owner === "string" ? record.owner.trim().slice(0, 128) : existing?.owner;
  if (owner) merged.owner = owner;
  const transcribeProvider =
    typeof record.transcribeProvider === "string"
      ? record.transcribeProvider.trim().slice(0, 64)
      : existing?.transcribeProvider;
  if (transcribeProvider) merged.transcribeProvider = transcribeProvider;
  const transcribeModel =
    typeof record.transcribeModel === "string"
      ? record.transcribeModel.trim().slice(0, 128)
      : existing?.transcribeModel;
  if (transcribeModel) merged.transcribeModel = transcribeModel;
  const historyLimitRaw =
    typeof record.historyLimit === "number" && Number.isFinite(record.historyLimit)
      ? record.historyLimit
      : typeof record.historyLimit === "string" && record.historyLimit.trim()
        ? Number(record.historyLimit)
        : existing?.historyLimit;
  if (typeof historyLimitRaw === "number" && Number.isFinite(historyLimitRaw) && historyLimitRaw > 0) {
    merged.historyLimit = Math.round(Math.min(500, Math.max(1, historyLimitRaw)));
  }
  if (record.appSecret === null) {
    // Clear the saved secret.
  } else if (typeof record.appSecret === "string" && record.appSecret.trim()) {
    merged.appSecret = record.appSecret.trim().slice(0, 128);
  } else if (existing?.appSecret) {
    merged.appSecret = existing.appSecret;
  }
  merged.enabled = typeof record.enabled === "boolean" ? record.enabled : existing?.enabled;
  return merged;
}

function mergeSearchKeys(rawSearch: unknown, existing: SearchConfig): SearchConfig {  const record = asRecord(rawSearch);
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
  // Send each event immediately instead of letting TCP coalesce small writes.
  res.socket?.setNoDelay(true);
  res.flushHeaders();
  res.write(": connected\n\n");
}

export async function startServer(options: ServerOptions): Promise<RunningServer> {
  let defaultWorkspace = path.resolve(options.workspace);
  const stat = fs.statSync(defaultWorkspace);
  if (!stat.isDirectory()) throw new Error(`Workspace is not a directory: ${defaultWorkspace}`);
  const host = options.host ?? "127.0.0.1";
  const readOnly = options.readOnly === true;
  const home = windclawHome();
  const media = new MediaStore(path.join(home, "media"));
  const files = new FileStore(path.join(home, "files"));
  const sessions = new SessionStore(path.join(home, "sessions"));
  media.ensure();
  files.ensure();
  sessions.ensure();
  let config = loadConfig();
  const version = packageVersion();
  const controllers = new Set<AbortController>();
  // The chat stream's controller, keyed by session, so any page (or the QQ
  // bot's stop path) can interrupt a turn that outlived its original stream.
  const sessionControllers = new Map<string, AbortController>();
  // Web clients watching for session changes made outside their own stream
  // (QQ bot turns run in the background).
  const sessionWatchers = new Set<http.ServerResponse>();
  const broadcastEvent = (event: string, data: unknown): void => {
    for (const watcher of sessionWatchers) {
      try {
        watcher.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      } catch {
        // A dead watcher is cleaned up by its close handler.
      }
    }
  };
  const broadcastSession = (session: StoredSession): void => {
    broadcastEvent("session", toSessionMeta(session));
  };
  const broadcastAgentEvent = (sessionId: string, event: AgentEvent): void => {
    broadcastEvent("agent", { sessionId, event });
  };
  const broadcastTurn = (sessionId: string, running: boolean): void => {
    broadcastEvent("turn", { sessionId, running });
  };
  const activeSessionIds = new Set<string>();
  // Steering: a message sent while its conversation is responding waits here
  // until the agent reaches a step boundary, then joins the next request.
  const steerQueues = new Map<string, ChatMessage[]>();
  const takeSteering = (sessionId: string): ChatMessage[] => {
    const queued = steerQueues.get(sessionId);
    if (!queued || queued.length === 0) return [];
    steerQueues.delete(sessionId);
    return queued;
  };
  // A QQ turn has no chat stream of its own: mirror its progress and running
  // state to every connected page, and treat it like a web turn for the
  // guards that keep two turns off one session.
  const qqHooks = {
    onAgentEvent: (sessionId: string, event: AgentEvent): void => {
      broadcastAgentEvent(sessionId, event);
    },
    onTurnState: (sessionId: string, running: boolean): void => {
      if (running) activeSessionIds.add(sessionId);
      else activeSessionIds.delete(sessionId);
      broadcastTurn(sessionId, running);
    },
    takeSteering: (sessionId: string): ChatMessage[] => takeSteering(sessionId),
  };
  startQqBot(config, undefined, broadcastSession, qqHooks);

  const bootstrap = (): Record<string, unknown> => ({
    version,
    configPath: configPath(),
    home,
    workspace: defaultWorkspace,
    readOnly,
    writesEnabled: config.allowWrite && !readOnly,
    configExists: fs.existsSync(configPath()),
    ...summarizeConfig(config),
    presets: publicPresets(),
    searchBackends: SEARCH_BACKENDS,
    sessions: sessions.list(),
    // A page that opens mid-turn can attach to the running turn's progress.
    running: [...activeSessionIds],
  });

  const handleSettings = async (body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const nextRaw: Record<string, unknown> = {
      providers: Array.isArray(body.providers)
        ? mergeProviderKeys(body.providers, config.providers)
        : config.providers,
      search: mergeSearchKeys(body.search, config.search),
      allowWrite:
        typeof body.allowWrite === "boolean" ? body.allowWrite : config.allowWrite,
      allowShell:
        typeof body.allowShell === "boolean" ? body.allowShell : config.allowShell,
      allowBrowser:
        typeof body.allowBrowser === "boolean" ? body.allowBrowser : config.allowBrowser,
      browserHeadless:
        typeof body.browserHeadless === "boolean" ? body.browserHeadless : config.browserHeadless,
      permissionMode:
        typeof body.permissionMode === "string" ? body.permissionMode : config.permissionMode,
      browserPath:
        typeof body.browserPath === "string" ? body.browserPath : config.browserPath,
      shellTimeoutSeconds:
        typeof body.shellTimeoutSeconds === "number"
          ? body.shellTimeoutSeconds
          : config.shellTimeoutSeconds,
      systemPromptExtra:
        typeof body.systemPromptExtra === "string"
          ? body.systemPromptExtra
          : config.systemPromptExtra,
      systemIdentity:
        typeof body.systemIdentity === "string"
          ? body.systemIdentity
          : config.systemIdentity,
      qqbot: mergeQqbotSecrets(body.qqbot, config.qqbot),
      defaultProvider:
        typeof body.defaultProvider === "string" ? body.defaultProvider : config.defaultProvider,
      defaultModel:
        typeof body.defaultModel === "string" ? body.defaultModel : config.defaultModel,
      workspace: config.workspace,
    };
    const next = normalizeConfig(nextRaw);
    saveConfig(next);
    config = next;
    startQqBot(config, undefined, broadcastSession, qqHooks);
    return { ok: true, config: summarizeConfig(config) };
  };

  const expandHome = (value: string): string => {
    if (value === "~") return os.homedir();
    if (value.startsWith("~/") || value.startsWith("~\\")) {
      return path.join(os.homedir(), value.slice(2));
    }
    return value;
  };

  const resolveWorkspacePath = (input: string, base: string): string => {
    const value = input.trim();
    if (!value) throw new HttpError(400, "Enter a workspace folder.");
    const target = path.resolve(base, expandHome(value));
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
    return target;
  };

  const handleWorkspace = async (body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const input = stringField(body, "path", { max: 4096 });
    const target = resolveWorkspacePath(input, defaultWorkspace);
    const next: AppConfig = { ...config, workspace: target };
    try {
      saveConfig(next);
    } catch (error) {
      throw new HttpError(500, `Could not save the workspace: ${errorMessage(error)}`);
    }
    config = next;
    defaultWorkspace = target;
    return { ok: true, workspace: defaultWorkspace, home: windclawHome() };
  };

  const handleWorkspaceValidate = async (
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const input = stringField(body, "path", { max: 4096 });
    const base = stringField(body, "base", { max: 4096 }) || defaultWorkspace;
    const target = resolveWorkspacePath(input, base);
    return { ok: true, workspace: target };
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
    // A compact request reuses this endpoint's provider/session setup but
    // starts no model turn and stores no user message.
    const compactOnly = body.compact === true;
    const text = stringField(body, "text", { max: 100_000 });
    const requestedProviderId = stringField(body, "providerId") || undefined;
    const requestedModel = stringField(body, "model", { max: 200 });
    const requestedSessionId = stringField(body, "sessionId");
    const requestedWorkspace = stringField(body, "workspace", { max: 4096 });
    const requestedMessageId = stringField(body, "messageId", { max: 64 });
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
    if (!compactOnly && !text && images.length === 0) {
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
      if (compactOnly) {
        throw new HttpError(400, "Open a conversation before compacting it.");
      }
      const initialWorkspace = requestedWorkspace
        ? resolveWorkspacePath(requestedWorkspace, defaultWorkspace)
        : defaultWorkspace;
      session = sessions.create(provider.id, model, initialWorkspace);
      // A new chat can carry its own agent-behavior settings from the chat
      // settings dialog; existing sessions are edited through PATCH instead.
      if (asRecord(body.agentSettings)) {
        session.agentSettings = normalizeAgentSettings(body.agentSettings as Record<string, unknown>);
      }
    }

    const parts: ChatMessage["parts"] = [];
    if (text) parts.push({ type: "text", text });
    parts.push(...images);
    const clientMessageId =
      /^[a-f0-9]{16}$/.test(requestedMessageId) &&
      !session.messages.some((message) => message.id === requestedMessageId)
        ? requestedMessageId
        : randomId(8);
    const userMessage: ChatMessage = {
      id: clientMessageId,
      role: "user",
      parts,
      createdAt: Date.now(),
    };

    if (activeSessionIds.has(session.id)) {
      if (compactOnly) {
        throw new HttpError(409, "Stop the current response before compacting.");
      }
      // The conversation is mid-turn: hold the message for the running agent,
      // which appends it before its next provider request. Nothing is written
      // to the session here — the agent owns that file until its turn ends.
      const queued = steerQueues.get(session.id) ?? [];
      if (!queued.some((message) => message.id === userMessage.id)) {
        queued.push(userMessage);
        steerQueues.set(session.id, queued);
      }
      sendJson(res, 202, { ok: true, queued: true, sessionId: session.id, message: userMessage });
      return;
    }
    // Per-session agent settings override the global defaults for this turn.
    const agentSettings = session.agentSettings;
    const effectiveConfig = agentSettings
      ? {
          ...config,
          allowWrite: agentSettings.allowWrite,
          allowShell: agentSettings.allowShell,
          allowBrowser: agentSettings.allowBrowser,
          permissionMode: agentSettings.permissionMode,
          shellTimeoutSeconds: agentSettings.shellTimeoutSeconds,
          systemIdentity: agentSettings.systemIdentity ?? config.systemIdentity,
          systemPromptExtra: agentSettings.systemPromptExtra ?? config.systemPromptExtra,
        }
      : config;
    const runWorkspace = resolveWorkspacePath(
      session.workspace || defaultWorkspace,
      defaultWorkspace,
    );

    if (!compactOnly) {
      session.providerId = provider.id;
      session.model = model;
      session.workspace = runWorkspace;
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
    }

    openSse(res);
    let finished = false;
    let clientGone = false;
    const controller = new AbortController();
    controllers.add(controller);
    sessionControllers.set(session.id, controller);
    activeSessionIds.add(session.id);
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
      // A refresh drops the stream but not the turn; progress keeps going out
      // to the session watchers, and stopping is an explicit request.
      clientGone = true;
    };
    res.on("close", onClose);

    send("session", toSessionMeta(session));
    broadcastTurn(session.id, true);

    const emit = (event: AgentEvent): void => {
      // Mirror progress to every page watching the session: another tab, or
      // this one after a refresh.
      broadcastAgentEvent(session.id, event);
      switch (event.type) {
        case "delta":
          send("delta", { stepId: event.stepId, text: event.text });
          break;
        case "reasoning":
          send("reasoning", { stepId: event.stepId, text: event.text });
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
        case "compaction":
          send(
            "compaction",
            event.phase === "start"
              ? {
                  phase: event.phase,
                  tokensBefore: event.tokensBefore,
                  messageCount: event.messageCount,
                }
              : event.phase === "delta"
                ? { phase: event.phase, text: event.text }
                : { phase: event.phase, status: event.status },
          );
          break;
        case "compacted":
          send("compacted", {
            summary: event.summary,
            throughMessageId: event.throughMessageId,
            tokensBefore: event.tokensBefore,
            tokensAfter: event.tokensAfter,
          });
          break;
        case "assistant":
          send("assistant", { message: event.message });
          break;
        case "user":
          send("user", { message: event.message });
          break;
        case "elevation":
          send("elevation", {
            id: event.id,
            path: event.path,
            action: event.action,
            callId: event.callId,
          });
          break;
        case "tool_args":
          send("tool_args", {
            stepId: event.stepId,
            callId: event.callId,
            index: event.index,
            name: event.name,
            args: event.args,
          });
          break;
        case "tool_start":
          send("tool_start", {
            callId: event.callId,
            name: event.name,
            args: event.args,
            title: event.title,
            streaming: event.streaming,
          });
          break;
        case "tool_output":
          send("tool_output", {
            callId: event.callId,
            name: event.name,
            chunk: event.chunk,
          });
          break;
        case "tool_end":
          send("tool_end", {
            callId: event.callId,
            name: event.name,
            isError: event.isError,
            summary: event.summary,
            content: event.content,
            display: event.display,
            images: event.images,
            files: event.files,
            streaming: event.streaming,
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

    // When a web-session turn needs access outside its workspace, surface an
    // inline approval card in the chat. Approving grants the closest
    // directory for the rest of the session (persisted in grantedRoots).
    const onElevation = async (request: {
      path: string;
      action: string;
      callId?: string;
    }): Promise<boolean> => {
      // The permission mode decides without a card when the policy is fixed.
      if (effectiveConfig.permissionMode === "deny") return false;
      if (effectiveConfig.permissionMode === "allow") return true;
      const sessionKey = `web:${session.id}`;
      const { id, wait } = requestElevation({
        sessionKey,
        path: request.path,
        action: request.action,
      });
      emit({
        type: "elevation",
        id,
        path: request.path,
        action: request.action,
        callId: request.callId,
      });
      const approved = await wait;
      if (approved) {
        // A shell request can name several paths; an approval covers all of
        // them (as it already does in QQ).
        session.grantedRoots ??= [];
        let added = false;
        for (const line of request.path.split("\n")) {
          if (!line.trim()) continue;
          const root = grantRootForPath(line.trim());
          if (!session.grantedRoots.some((existing) => existing.toLowerCase() === root.toLowerCase())) {
            session.grantedRoots.push(root);
            added = true;
          }
        }
        if (added) sessions.save(session);
      }
      return approved;
    };

    let result: RunAgentResult | undefined;
    try {
      for (;;) {
        const turn = await runAgent({
          session,
          config: effectiveConfig,
          provider: effectiveProvider,
          model,
          workspace: runWorkspace,
          readOnly,
          sessions,
          media,
          files,
          emit,
          signal: controller.signal,
          onElevation,
          // Only the first pass compacts; a message steered in during it is
          // answered by the follow-up run.
          compactOnly: compactOnly && result === undefined,
          takeSteering: () => takeSteering(session.id),
          renameSession: (title) => {
            session.title = titleFromText(title);
            sessions.save(session);
            broadcastSession(session);
            send("session", toSessionMeta(session));
            return session.title;
          },
        });
        if (result) {
          const input = result.usage.input;
          const output = result.usage.output;
          if (turn.usage.input !== undefined) result.usage.input = (input ?? 0) + turn.usage.input;
          if (turn.usage.output !== undefined) result.usage.output = (output ?? 0) + turn.usage.output;
          result.stopped = result.stopped || turn.stopped;
          result.error ??= turn.error;
        } else {
          result = turn;
        }
        // Close the narrow gap between the agent's last steering check and its
        // return: anything queued there still belongs to this turn. When the
        // turn is still healthy, run once more so the message gets an answer.
        const leftover = takeSteering(session.id);
        if (leftover.length === 0) break;
        for (const message of leftover) {
          session.messages.push(message);
          emit({ type: "user", message });
        }
        try {
          sessions.save(session);
        } catch {
          // Keep going; the next run still sees the messages in memory.
        }
        if (turn.stopped || turn.error) break;
      }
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
      sessionControllers.delete(session.id);
      activeSessionIds.delete(session.id);
      cancelElevationsForSession(`web:${session.id}`);
      broadcastTurn(session.id, false);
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
    if (pathname === "/api/session-events" && method === "GET") {
      // A broadcast channel for sessions changed outside this client's own
      // chat stream (QQ bot turns). Each connected tab receives `session`
      // events with the same meta shape the chat stream sends.
      openSse(res);
      sessionWatchers.add(res);
      // A page that connects mid-turn (a refresh) missed the `turn` frame
      // that announced it. Replay the running state so its live progress
      // paints immediately instead of waiting for the next turn.
      for (const sessionId of activeSessionIds) {
        try {
          res.write(`event: turn\ndata: ${JSON.stringify({ sessionId, running: true })}\n\n`);
        } catch {
          // The close handler cleans up.
        }
      }
      const ping = setInterval(() => {
        try {
          res.write(": ping\n\n");
        } catch {
          // The close handler cleans up.
        }
      }, 25_000);
      res.on("close", () => {
        clearInterval(ping);
        sessionWatchers.delete(res);
      });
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
    if (pathname === "/api/workspace/validate" && method === "POST") {
      const body = await readJson(req, 64 * 1024);
      sendJson(res, 200, await handleWorkspaceValidate(body));
      return;
    }
    if (pathname === "/api/fs/list" && method === "POST") {
      const body = await readJson(req, 64 * 1024);
      sendJson(res, 200, listDirectories(stringField(body, "path", { max: 1024 })));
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
    const askMatch = /^\/api\/asks\/([a-zA-Z0-9_.-]+)\/answer$/.exec(pathname);
    if (askMatch && method === "POST") {
      const body = await readJson(req, 64 * 1024);
      const answer = stringField(body, "answer", { max: 20_000, trim: false }).trim();
      if (!answer) throw new HttpError(400, "An answer is required.");
      if (!answerAsk(askMatch[1]!, answer)) {
        throw new HttpError(404, "There is no pending question with that id.");
      }
      sendJson(res, 200, { ok: true });
      return;
    }
    const elevationMatch = /^\/api\/elevations\/([a-zA-Z0-9_.-]+)\/resolve$/.exec(pathname);
    if (elevationMatch && method === "POST") {
      const body = await readJson(req, 8 * 1024);
      const approved = body.approved === true;
      if (!resolveElevation(elevationMatch[1]!, approved)) {
        throw new HttpError(404, "There is no pending access request with that id.");
      }
      sendJson(res, 200, { ok: true, approved });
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

    // Files the agent sent with `send_file`. They go out as downloads under a
    // plain byte type: an HTML or SVG artifact rendered inline from this
    // origin would run script with the app's privileges. The card's
    // `download="name"` supplies the browser's file name.
    const fileMatch = /^\/api\/files\/([a-z0-9]{32}(?:\.[a-z0-9]{1,12})?)$/.exec(pathname);
    if (fileMatch && method === "GET") {
      try {
        const { buffer } = files.read(fileMatch[1]!);
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          "Content-Type": "application/octet-stream",
          "Content-Length": buffer.length,
          "Content-Disposition": "attachment",
          "Cache-Control": "private, max-age=31536000, immutable",
        });
        res.end(buffer);
      } catch {
        sendJson(res, 404, { error: "File not found." });
      }
      return;
    }

    const refreshMatch = /^\/api\/providers\/([a-z0-9_-]+)\/refresh-models$/.exec(pathname);
    if (refreshMatch && method === "POST") {
      sendJson(res, 200, await handleRefreshModels(refreshMatch[1] ?? ""));
      return;
    }

    const revertMatch = /^\/api\/sessions\/([a-f0-9]{16})\/revert$/.exec(pathname);
    if (revertMatch && method === "POST") {
      const id = sessionIdFromMatch(revertMatch);
      const body = await readJson(req, 32 * 1024);
      if (activeSessionIds.has(id)) {
        throw new HttpError(409, "Stop the current response before reverting this conversation.");
      }
      const session = sessions.get(id);
      if (!session) throw new HttpError(404, "Session not found.");
      const messageId = stringField(body, "messageId", { max: 64 });
      if (!messageId) throw new HttpError(400, "A message id is required.");
      const index = session.messages.findIndex((message) => message.id === messageId);
      if (index === -1) throw new HttpError(404, "That message is no longer in this conversation.");
      const removed = session.messages[index]!;
      if (removed.role !== "user") {
        throw new HttpError(400, "Conversations can only be reverted to a user message.");
      }
      // Keep only the messages before the chosen turn; the chosen turn is returned
      // to the client so it can be edited and sent again.
      session.messages = session.messages.slice(0, index);
      if (session.compaction) {
        const kept = new Set(session.messages.map((message) => message.id));
        if (!kept.has(session.compaction.throughMessageId)) delete session.compaction;
      }
      if (session.messages.length === 0) session.title = "New chat";
      sessions.save(session);
      sendJson(res, 200, {
        session,
        meta: toSessionMeta(session),
        removed,
      });
      return;
    }

    // Stop a running turn from any page (or after a refresh, when the page
    // that started it no longer has a stream to close).
    const stopMatch = /^\/api\/sessions\/([a-f0-9]{16})\/stop$/.exec(pathname);
    if (stopMatch && method === "POST") {
      const id = sessionIdFromMatch(stopMatch);
      if (!sessions.get(id)) throw new HttpError(404, "Session not found.");
      const controller = sessionControllers.get(id);
      if (controller) controller.abort();
      const stoppedQq = stopQqBotTurn(id);
      sendJson(res, 200, { ok: true, stopped: Boolean(controller) || stoppedQq });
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
        if (activeSessionIds.has(id)) {
          throw new HttpError(409, "Stop the current response before deleting this conversation.");
        }
        const removed = sessions.delete(id);
        if (!removed) throw new HttpError(404, "Session not found.");
        sendJson(res, 200, { ok: true });
        return;
      }
      if (method === "PATCH") {
        const body = await readJson(req, 32 * 1024);
        const session = sessions.get(id);
        if (!session) throw new HttpError(404, "Session not found.");
        if (activeSessionIds.has(id)) {
          throw new HttpError(409, "Stop the current response before changing this conversation.");
        }
        let changed = false;
        if (Object.prototype.hasOwnProperty.call(body, "title")) {
          const title = stringField(body, "title", { max: 100 });
          if (!title) throw new HttpError(400, "A title is required.");
          session.title = titleFromText(title) || "New chat";
          changed = true;
        }
        if (Object.prototype.hasOwnProperty.call(body, "workspace")) {
          const raw = body.workspace;
          if (raw === null || raw === "") {
            session.workspace = defaultWorkspace;
          } else if (typeof raw === "string") {
            session.workspace = resolveWorkspacePath(
              raw,
              session.workspace || defaultWorkspace,
            );
          } else {
            throw new HttpError(400, "Workspace must be a folder path or null.");
          }
          changed = true;
        }
        if (
          Object.prototype.hasOwnProperty.call(body, "model") ||
          Object.prototype.hasOwnProperty.call(body, "providerId")
        ) {
          const providerId = stringField(body, "providerId", { max: 200 });
          if (providerId && !config.providers.some((item) => item.id === providerId)) {
            throw new HttpError(400, "Choose a configured provider first.");
          }
          const model = stringField(body, "model", { max: 200 });
          if (!model) throw new HttpError(400, "A model is required.");
          if (providerId) session.providerId = providerId;
          session.model = model;
          changed = true;
        }
        if (Object.prototype.hasOwnProperty.call(body, "agentSettings")) {
          if (body.agentSettings === null) {
            // Clear overrides: the session follows the global settings again.
            delete session.agentSettings;
            changed = true;
          } else if (asRecord(body.agentSettings)) {
            session.agentSettings = normalizeAgentSettings(
              body.agentSettings as Record<string, unknown>,
            );
            changed = true;
          } else {
            throw new HttpError(400, "Agent settings must be an object or null.");
          }
        }
        if (!changed) {
          throw new HttpError(400, "Provide a title, workspace, model, or agent settings.");
        }
        sessions.save(session);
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
      for (const controller of sessionControllers.values()) controller.abort();
      sessionControllers.clear();
      stopAllBackgroundJobs();
      stopAllAsks();
      stopAllElevations();
      stopQqBot();
      await stopBrowser();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
