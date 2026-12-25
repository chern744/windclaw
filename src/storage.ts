import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { normalizePermissionMode } from "./config.ts";
import { randomId } from "./util.ts";
import type {
  ChatMessage,
  FileRef,
  ImageRef,
  SessionAgentSettings,
  SessionMeta,
  StoredSession,
} from "./types.ts";

const IMAGE_EXTENSIONS: Record<string, { ext: string; mime: string }> = {
  "image/png": { ext: "png", mime: "image/png" },
  "image/jpeg": { ext: "jpg", mime: "image/jpeg" },
  "image/jpg": { ext: "jpg", mime: "image/jpeg" },
  "image/webp": { ext: "webp", mime: "image/webp" },
  "image/gif": { ext: "gif", mime: "image/gif" },
};

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

const MEDIA_ID_PATTERN = /^[a-f0-9]{32}\.(png|jpg|webp|gif)$/;
const SESSION_ID_PATTERN = /^[a-f0-9]{16}$/;

export function imageExtension(mime: string): { ext: string; mime: string } | null {
  return IMAGE_EXTENSIONS[mime.toLowerCase().split(";")[0]?.trim() ?? ""] ?? null;
}

export class MediaStore {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  ensure(): void {
    fs.mkdirSync(this.dir, { recursive: true });
  }

  save(buffer: Buffer, mime: string): ImageRef {
    const info = imageExtension(mime);
    if (!info) throw new Error(`Unsupported image type: ${mime}`);
    if (buffer.length === 0) throw new Error("Image is empty.");
    const mediaId = `${randomId(16)}.${info.ext}`;
    this.ensure();
    fs.writeFileSync(this.pathFor(mediaId), buffer);
    return { mediaId, mime: info.mime };
  }

  saveBase64(data: string, mime: string): ImageRef {
    const clean = data.replace(/\s+/g, "");
    if (!/^[a-z0-9+/]+={0,2}$/i.test(clean)) throw new Error("Image data is not valid base64.");
    return this.save(Buffer.from(clean, "base64"), mime);
  }

  exists(mediaId: string): boolean {
    if (!MEDIA_ID_PATTERN.test(mediaId)) return false;
    return fs.existsSync(this.pathFor(mediaId));
  }

  read(mediaId: string): { buffer: Buffer; mime: string } {
    if (!MEDIA_ID_PATTERN.test(mediaId)) throw new Error("Invalid media id.");
    const ext = mediaId.split(".").pop() ?? "";
    const mime = MIME_BY_EXT[ext];
    if (!mime) throw new Error("Invalid media id.");
    return { buffer: fs.readFileSync(this.pathFor(mediaId)), mime };
  }

  base64(mediaId: string): string {
    return this.read(mediaId).buffer.toString("base64");
  }

  mimeFor(mediaId: string): string {
    const ext = mediaId.split(".").pop() ?? "";
    return MIME_BY_EXT[ext] ?? "application/octet-stream";
  }

  pathFor(mediaId: string): string {
    if (!MEDIA_ID_PATTERN.test(mediaId)) throw new Error("Invalid media id.");
    return path.join(this.dir, mediaId);
  }
}

const FILE_ID_PATTERN = /^[a-f0-9]{32}(?:\.[a-z0-9]{1,12})?$/;

const FILE_MIME_BY_EXT: Record<string, string> = {
  pdf: "application/pdf",
  txt: "text/plain",
  log: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  json: "application/json",
  xml: "application/xml",
  yaml: "application/yaml",
  yml: "application/yaml",
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  js: "text/javascript",
  zip: "application/zip",
  gz: "application/gzip",
  tar: "application/x-tar",
  "7z": "application/x-7z-compressed",
  rar: "application/vnd.rar",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  ico: "image/x-icon",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

/** MIME type for a file name; unknown extensions download as plain bytes. */
export function fileMimeFor(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot < 0) return "application/octet-stream";
  const ext = name.slice(dot + 1).toLowerCase();
  return FILE_MIME_BY_EXT[ext] ?? "application/octet-stream";
}

/**
 * The name a sent file is shown and downloaded under: path parts, control
 * characters and the characters Windows rejects are dropped, and an over-long
 * name is shortened while keeping its extension.
 */
export function cleanFileName(name: string, fallback = "file"): string {
  const base = String(name ?? "").split(/[\\/]/).pop() ?? "";
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[.\s]+|[.\s]+$/g, "");
  if (!cleaned) return fallback;
  if (cleaned.length <= 120) return cleaned;
  const dot = cleaned.lastIndexOf(".");
  const ext = dot > 0 && cleaned.length - dot <= 16 ? cleaned.slice(dot) : "";
  return `${cleaned.slice(0, 120 - ext.length).trim()}${ext}`;
}

/**
 * Files the agent sent with `send_file`. Blobs are content-addressed (the id
 * starts with a hash of the bytes), so sending the same file again reuses the
 * stored copy, and a session's tool card keeps working after the workspace
 * file is moved or deleted.
 */
export class FileStore {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  ensure(): void {
    fs.mkdirSync(this.dir, { recursive: true });
  }

  save(buffer: Buffer, name: string): FileRef {
    if (buffer.length === 0) throw new Error("The file is empty.");
    const clean = cleanFileName(name);
    const dot = clean.lastIndexOf(".");
    const ext = dot > 0 ? clean.slice(dot + 1).toLowerCase() : "";
    const hash = createHash("sha256").update(buffer).digest("hex").slice(0, 32);
    const id = /^[a-z0-9]{1,12}$/.test(ext) ? `${hash}.${ext}` : hash;
    const target = this.pathFor(id);
    if (!fs.existsSync(target)) {
      this.ensure();
      fs.writeFileSync(target, buffer);
    }
    return { id, name: clean, size: buffer.length, mime: fileMimeFor(clean) };
  }

  exists(id: string): boolean {
    if (!FILE_ID_PATTERN.test(id)) return false;
    return fs.existsSync(this.pathFor(id));
  }

  read(id: string): { buffer: Buffer; mime: string } {
    if (!FILE_ID_PATTERN.test(id)) throw new Error("Invalid file id.");
    return { buffer: fs.readFileSync(this.pathFor(id)), mime: fileMimeFor(id) };
  }

  mimeFor(id: string): string {
    return fileMimeFor(id);
  }

  pathFor(id: string): string {
    if (!FILE_ID_PATTERN.test(id)) throw new Error("Invalid file id.");
    return path.join(this.dir, id);
  }
}

function firstUserText(messages: ChatMessage[]): string {
  for (const message of messages) {
    if (message.role !== "user") continue;
    for (const part of message.parts) {
      if (part.type === "text" && part.text.trim()) return part.text.trim();
    }
  }
  return "";
}

export function titleFromText(text: string): string {
  const line = text
    .replace(/[#>*_`~[\]]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!line) return "New chat";
  if (line.length <= 52) return line;
  const cut = line.slice(0, 52);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), 30)).trim()}…`;
}

function previewOf(message: ChatMessage | undefined): string | undefined {
  if (!message) return undefined;
  const text = message.parts
    .filter((part): part is Extract<ChatMessage["parts"][number], { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return undefined;
  return text.length > 110 ? `${text.slice(0, 110)}…` : text;
}

export function toSessionMeta(session: StoredSession): SessionMeta {
  const last = [...session.messages].reverse().find((message) => message.role !== "tool");
  const meta: SessionMeta = {
    id: session.id,
    title: session.title,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    messageCount: session.messages.length,
  };
  if (session.providerId) meta.providerId = session.providerId;
  if (session.model) meta.model = session.model;
  if (session.workspace) meta.workspace = session.workspace;
  if (session.agentSettings) meta.agentSettings = normalizeAgentSettings(session.agentSettings);
  const preview = previewOf(last);
  if (preview) meta.preview = preview;
  return meta;
}

/** Clamp a session's agent settings into a well-formed, complete object. */
export function normalizeAgentSettings(raw: {
  allowWrite?: unknown;
  allowShell?: unknown;
  allowBrowser?: unknown;
  permissionMode?: unknown;
  shellTimeoutSeconds?: unknown;
  systemIdentity?: unknown;
  systemPromptExtra?: unknown;
  silentTag?: unknown;
}): SessionAgentSettings {
  const timeout =
    typeof raw.shellTimeoutSeconds === "number" && Number.isFinite(raw.shellTimeoutSeconds)
      ? Math.round(Math.min(3600, Math.max(10, raw.shellTimeoutSeconds)))
      : 600;
  const settings: SessionAgentSettings = {
    allowWrite: raw.allowWrite !== false,
    allowShell: raw.allowShell !== false,
    allowBrowser: raw.allowBrowser !== false,
    permissionMode: normalizePermissionMode(raw.permissionMode),
    shellTimeoutSeconds: timeout,
    silentTag: raw.silentTag !== false,
  };
  const identity = typeof raw.systemIdentity === "string" ? raw.systemIdentity.trim() : "";
  if (identity) settings.systemIdentity = identity.slice(0, 2_000);
  const extra = typeof raw.systemPromptExtra === "string" ? raw.systemPromptExtra.trim() : "";
  if (extra) settings.systemPromptExtra = extra.slice(0, 8_000);
  return settings;
}

function isStoredSession(value: unknown): value is StoredSession {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === "string" &&
    typeof record.title === "string" &&
    Array.isArray(record.messages)
  );
}

export class SessionStore {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  ensure(): void {
    fs.mkdirSync(this.dir, { recursive: true });
  }

  create(providerId?: string, model?: string, workspace?: string): StoredSession {
    const now = Date.now();
    const session: StoredSession = {
      id: randomId(8),
      title: "New chat",
      createdAt: now,
      updatedAt: now,
      messages: [],
    };
    if (providerId) session.providerId = providerId;
    if (model) session.model = model;
    if (workspace) session.workspace = workspace;
    return session;
  }

  save(session: StoredSession, providerId?: string, model?: string): void {
    this.ensure();
    if (providerId) session.providerId = providerId;
    if (model) session.model = model;
    if (session.title === "New chat" && session.messages.length > 0) {
      const text = firstUserText(session.messages);
      if (text) session.title = titleFromText(text);
    }
    session.updatedAt = Date.now();
    const target = this.pathFor(session.id);
    const temp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(session, null, 2), "utf8");
    fs.renameSync(temp, target);
  }

  get(id: string): StoredSession | null {
    if (!SESSION_ID_PATTERN.test(id)) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(this.pathFor(id), "utf8")) as unknown;
      if (!isStoredSession(raw)) return null;
      const session = raw;
      if (!Array.isArray(session.messages)) session.messages = [];
      // Fill in fields added after the session was written (such as a
      // permission mode) so the turn logic always sees complete settings.
      if (session.agentSettings) {
        session.agentSettings = normalizeAgentSettings(session.agentSettings);
      }
      return session;
    } catch {
      return null;
    }
  }

  list(): SessionMeta[] {
    this.ensure();
    const metas: SessionMeta[] = [];
    for (const entry of fs.readdirSync(this.dir)) {
      if (!entry.endsWith(".json")) continue;
      const id = entry.slice(0, -5);
      if (!SESSION_ID_PATTERN.test(id)) continue;
      try {
        const session = JSON.parse(fs.readFileSync(path.join(this.dir, entry), "utf8")) as StoredSession;
        if (isStoredSession(session)) metas.push(toSessionMeta(session));
      } catch {
        // Ignore a corrupt session file instead of breaking the whole list.
      }
    }
    return metas.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  delete(id: string): boolean {
    if (!SESSION_ID_PATTERN.test(id)) return false;
    const target = this.pathFor(id);
    if (!fs.existsSync(target)) return false;
    fs.unlinkSync(target);
    return true;
  }

  rename(id: string, title: string): StoredSession | null {
    const session = this.get(id);
    if (!session) return null;
    session.title = titleFromText(title) || "New chat";
    this.save(session);
    return session;
  }

  pathFor(id: string): string {
    if (!SESSION_ID_PATTERN.test(id)) throw new Error("Invalid session id.");
    return path.join(this.dir, `${id}.json`);
  }
}
