/**
 * QQ open-platform bot integration (bot.q.qq.com). Connects Windclaw to the
 * official bot WebSocket gateway so the agent can be driven from QQ group
 * @mentions and private messages.
 *
 * Auth: POST getAppAccessToken with appId+clientSecret → access_token
 * (7200 s; the same token is returned while valid). REST calls use
 * `Authorization: QQBot <token>`; business errors ride HTTP 200 with a `code`
 * field. The gateway speaks ops 0 (dispatch) / 1 (heartbeat) / 2 (identify) /
 * 6 (resume) / 7 (reconnect) / 10 (hello) / 11 (heartbeat ack), and
 * `1 << 25` (GROUP_AND_C2C_EVENT) subscribes group + C2C messages.
 *
 * Every QQ chat maps to one agent session in the normal session store, so the
 * session history provides the context the gateway does not. Group messages
 * that do not @-mention the bot — delivered as GROUP_MESSAGE_CREATE when the
 * bot may read the whole group — are buffered per chat (text, forwarded
 * records, images, files) and handed to the agent as a `[History messages]`
 * block on the next @-message. Sessions keep the default workspace; anything
 * outside it goes through an owner-gated elevation request (/approve, /deny).
 *
 * QQ's own emoji arrive as `<faceType=…,ext="base64">` text; `renderFaces`
 * decodes them to their `[description]` form before the agent sees them.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { formatBytes, randomId, sleep, truncate } from "./util.ts";
import { resolveApiKey, resolveBaseUrl, windclawHome } from "./config.ts";
import { runAgent, type AgentEvent } from "./agent.ts";
import { FileStore, MediaStore, SessionStore, titleFromText } from "./storage.ts";
import { answerAsk } from "./asks.ts";
import {
  cancelElevationsForSession,
  grantRootForPath,
  pendingElevationForSession,
  requestElevation,
  resolveElevation,
} from "./elevations.ts";
import type {
  AppConfig,
  ChatMessage,
  ImagePart,
  MessagePart,
  ProviderConfig,
  StoredSession,
} from "./types.ts";

function tokenUrl(): string {
  return process.env.QQ_TOKEN_URL?.trim() || "https://api.bot.qq.com/app/getAppAccessToken";
}

function apiBase(): string {
  return process.env.QQ_API_BASE?.trim() || "https://api.sgroup.qq.com";
}
const INTENT_GROUP_AND_C2C = 1 << 25;
const MAX_REPLY_CHARS = 450;
const REPLY_SPACING_MS = 400;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_ATTACHMENTS = 6;

/* ---------- pure helpers (exported for tests) ---------- */

/**
 * Strip the *leading* @-mention (the bot's own) from group message content.
 * Mentions further inside the text are left alone: they belong to other
 * members and `renderMentions` turns them into readable labels.
 */
export function stripMention(content: string, botName = ""): string {
  let text = content ?? "";
  // Official payloads may carry "<@!bot>" style markers or a plain "@Name".
  text = text.replace(/^\s*<@!?[^>]{1,64}>\s*/, "");
  if (botName) {
    const escaped = botName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    text = text.replace(new RegExp(`^\\s*@${escaped}\\s*`), "");
  } else {
    text = text.replace(/^\s*@[^\s]{1,40}\s*/, "");
  }
  return text.trim();
}

const FACE_MARKUP = /<faceType=[^>]{0,400}>/g;
const ATTACHMENT_MARKUP = /<attachmentType=[^>]{0,400}>/g;

/** The `[description]` text hidden in a markup's base64 `{"text":…}` blob. */
function markupText(raw: string | undefined): string {
  if (!raw) return "";
  let value = "";
  try {
    const decoded = JSON.parse(Buffer.from(raw, "base64").toString("utf8")) as { text?: unknown };
    if (typeof decoded.text === "string") value = decoded.text;
  } catch {
    // Not the usual base64 JSON; no text.
  }
  return Array.from(value.replace(/[[\]\r\n]+/g, " ").replace(/\s+/g, " ").trim())
    .slice(0, 32)
    .join("");
}

/**
 * Turn QQ's inline markup into its `[description]` form. QQ sends its own
 * emoji (PNG faces, 超级表情) as `<faceType=4,faceId="",ext="base64">` text
 * where `ext` is base64 JSON `{"text":"[诶嘿]"}`; attachments carry a similar
 * `<attachmentType=…,description="base64">`. The raw markup — a base64 blob
 * costing context and reading like garbage — is not something the agent should
 * see: a face becomes `[诶嘿]` / `[捂脸]`, or `[emoji]` (`[emoji #264]`) when
 * it has no text at all, and an attachment description becomes `[图片]`.
 */
export function renderFaces(text: string): string {
  const source = text ?? "";
  if (!source.includes("<faceType=") && !source.includes("<attachmentType=")) return source;
  const rendered = source
    .replace(FACE_MARKUP, (markup) => {
      const faceId = /faceId="?([^",]*)"?/.exec(markup)?.[1] ?? "";
      const name = markupText(/ext="([^"]*)"/.exec(markup)?.[1]);
      if (name) return `[${name}]`;
      return faceId && faceId !== "0" ? `[emoji #${faceId.slice(0, 16)}]` : "[emoji]";
    })
    .replace(ATTACHMENT_MARKUP, (markup) => {
      const name = markupText(/description="([^"]*)"/.exec(markup)?.[1]);
      return name ? `[${name}]` : "";
    });
  return rendered.replace(/[ \t]+\n/g, "\n").trim();
}

/**
 * How many emoji markups the text carries, and whether anything besides markup
 * is in it. QQ sends every emoji twice — the markup plus the rendered picture
 * as an image attachment — so an emoji-only message keeps no image parts: the
 * agent gets the `[description]` and not the picture.
 */
export function faceMarkupInfo(text: string): { faces: number; other: boolean } {
  const source = text ?? "";
  const faces = (source.match(FACE_MARKUP) ?? []).length;
  const rest = source.replace(FACE_MARKUP, "").replace(ATTACHMENT_MARKUP, "").trim();
  return { faces, other: rest.length > 0 };
}

/** One entry of QQ's `mentions` array. */
export interface QqMention {
  openid: string;
  /** QQ nickname of the mentioned member, when the payload carries one. */
  name: string;
  /** True when this is the bot itself. */
  isYou: boolean;
}

/** Read the `mentions` array of a full-mode group payload. */
export function readMentions(d: Record<string, unknown>): QqMention[] {
  const found: QqMention[] = [];
  const walk = (raw: unknown, depth: number): void => {
    if (!Array.isArray(raw) || depth > 2) return;
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      const openid = String(record.member_openid ?? record.user_openid ?? record.id ?? "").trim();
      if (!openid) continue;
      if (found.some((existing) => existing.openid === openid)) continue;
      found.push({
        openid,
        name: String(record.member_nickname ?? record.username ?? record.nickname ?? "").trim(),
        isYou: record.is_you === true,
      });
    }
  };
  walk(d.mentions, 0);
  return found;
}

/**
 * Replace `<@openid>` / `<@!id>` markers with labels the agent can read:
 * the bot becomes `@you`, a known member `@user N (name)`. An openid never
 * reaches the model, and an unknown marker becomes `@someone` rather than
 * leaking one.
 */
export function renderMentions(
  text: string,
  mentions: QqMention[],
  aliasFor: (openid: string) => string = () => "",
): string {
  const source = text ?? "";
  if (!/<@!?[^>]{1,64}>/.test(source)) return source;
  const rendered = source.replace(/<@!?([^>]{1,64})>\s*/g, (_match, rawToken: string) => {
    const token = rawToken.trim();
    const mention = mentions.find((item) => item.openid === token);
    if (!mention) return "@someone ";
    if (mention.isYou) return "@you ";
    const alias = aliasFor(mention.openid);
    const name = Array.from(mention.name.replace(/[[\]\r\n]+/g, " ").replace(/\s+/g, " ").trim())
      .slice(0, 64)
      .join("");
    const label = alias || "someone";
    return name ? `@${label} (${name}) ` : `@${label} `;
  });
  return rendered.replace(/[ \t]+\n/g, "\n").trim();
}

/**
 * Whether a full-mode group message (`GROUP_MESSAGE_CREATE`) @-mentions this
 * bot. Those payloads list mentioned users in `mentions`, flagging the bot
 * with `is_you`; content markers alone are unreliable because a quote also
 * carries the quoted author's `<@openid>` mention. `GROUP_AT_MESSAGE_CREATE`
 * does not need this check: the platform only sends that event for @-messages.
 */
export function botAddressed(d: Record<string, unknown>): boolean {
  if (Array.isArray(d.mentions)) {
    return d.mentions.some(
      (item) => item && typeof item === "object" && (item as Record<string, unknown>).is_you === true,
    );
  }
  // Older payloads without a mentions array: fall back to content markers.
  const raw = String(d.content ?? "");
  return stripMention(raw, "Windclaw") !== raw.trim();
}

/** Split a reply into QQ-sized chunks, preferring paragraph boundaries. */
export function chunkReply(text: string, max = MAX_REPLY_CHARS): string[] {
  const clean = (text ?? "").replace(/\r\n/g, "\n").trim();
  if (!clean) return [];
  if (clean.length <= max) return [clean];
  const chunks: string[] = [];
  let rest = clean;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n\n", max);
    if (cut < max * 0.4) cut = rest.lastIndexOf("\n", max);
    if (cut < max * 0.4) cut = max;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

/**
 * The agent's reply as QQ markdown messages. A blank line starts a new
 * message; the block structure inside one message (lists, quotes, headings)
 * stays intact. A block too long for one message is cut at line boundaries.
 */
export function splitMarkdownReply(text: string, max = MAX_REPLY_CHARS): string[] {
  return (text ?? "")
    .replace(/\r\n/g, "\n")
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean)
    .flatMap((block) => chunkMarkdownBlock(block, max));
}

/** Cut one markdown block that is longer than a single QQ message. */
function chunkMarkdownBlock(block: string, max: number): string[] {
  if (block.length <= max) return [block];
  const pieces: string[] = [];
  let current = "";
  for (const line of block.split("\n")) {
    if (line.length > max) {
      if (current) {
        pieces.push(current);
        current = "";
      }
      for (let index = 0; index < line.length; index += max) pieces.push(line.slice(index, index + max));
      continue;
    }
    if (!current) current = line;
    else if (current.length + 1 + line.length <= max) current += `\n${line}`;
    else {
      pieces.push(current);
      current = line;
    }
  }
  if (current) pieces.push(current);
  return pieces;
}

/** chatKey → agent session mapping, persisted across restarts. */
export class ChatSessionMap {
  private file: string;
  private chats: Record<string, { sessionId: string; updatedAt: number }> = {};

  constructor(dir: string) {
    this.file = path.join(dir, "qqbot-sessions.json");
    this.load();
  }

  private load(): void {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8")) as {
        chats?: Record<string, { sessionId: string; updatedAt: number }>;
      };
      if (raw.chats && typeof raw.chats === "object") this.chats = raw.chats;
    } catch {
      // First run or unreadable file; start fresh.
    }
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify({ chats: this.chats }, null, 2), "utf8");
  }

  get(chatKey: string): string | undefined {
    return this.chats[chatKey]?.sessionId;
  }

  set(chatKey: string, sessionId: string): void {
    this.chats[chatKey] = { sessionId, updatedAt: Date.now() };
    this.save();
  }

  /** The chat key currently mapped to an agent session, if any. */
  findKeyBySession(sessionId: string): string | undefined {
    return Object.keys(this.chats).find((key) => this.chats[key]?.sessionId === sessionId);
  }
}

/* ---------- token manager ---------- */

interface TokenResponse {
  access_token?: string;
  expires_in?: number;
  code?: number;
  message?: string;
}

export class QqTokenManager {
  private token = "";
  private expiresAt = 0;
  private inFlight: Promise<string> | null = null;

  private readonly appId: string;
  private readonly clientSecret: string;
  private readonly url: string;

  constructor(appId: string, clientSecret: string, url: string = tokenUrl()) {
    this.appId = appId;
    this.clientSecret = clientSecret;
    this.url = url;
  }

  async getToken(): Promise<string> {
    const now = Date.now();
    if (this.token && now < this.expiresAt - 60_000) return this.token;
    // The official docs note business errors arrive with HTTP 200 + a code
    // field, and that the same token is returned while it is still valid.
    if (!this.inFlight) {
      this.inFlight = (async () => {
        try {
          const response = await fetch(this.url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ appId: this.appId, clientSecret: this.clientSecret }),
            signal: AbortSignal.timeout(15_000),
          });
          const body = (await response.json().catch(() => ({}))) as TokenResponse;
          const token = body.access_token;
          if (!response.ok || !token) {
            const detail = body.message ? `: ${body.message}` : "";
            throw new Error(`QQ access token request failed (HTTP ${response.status})${detail}`);
          }
          this.token = token;
          this.expiresAt = Date.now() + Math.max(60, Number(body.expires_in) || 7200) * 1000;
          return token;
        } finally {
          this.inFlight = null;
        }
      })();
    }
    return this.inFlight;
  }

  invalidate(): void {
    this.token = "";
    this.expiresAt = 0;
  }
}

/* ---------- REST ---------- */

async function qqRest(
  tokenManager: QqTokenManager,
  method: string,
  urlPath: string,
  body?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  // One retry after a rejected token; everything else fails immediately.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = await tokenManager.getToken();
    const response = await fetch(`${apiBase()}${urlPath}`, {
      method,
      headers: { Authorization: `QQBot ${token}`, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    if (response.ok) {
      const text = await response.text();
      const result = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      // Business errors ride HTTP 200 with a `code` field; treat them as
      // failures so callers (markdown fallback, passive-reply retry) react.
      const code = Number(result.code ?? 0);
      if (Number.isFinite(code) && code !== 0) {
        const detail = typeof result.message === "string" ? `: ${result.message}` : "";
        throw new Error(`QQ API ${method} ${urlPath} → code ${code}${detail}`);
      }
      return result;
    }
    if (response.status === 401 && attempt === 0) {
      tokenManager.invalidate();
      continue;
    }
    throw new Error(`QQ API ${method} ${urlPath} → HTTP ${response.status}`);
  }
  throw new Error(`QQ API ${method} ${urlPath} failed after a token retry.`);
}

export interface QqReplyTarget {
  kind: "group" | "c2c";
  id: string;
}

/** One message on its way to QQ. */
export interface OutgoingQqMessage {
  /** Markdown body (or the plain text when `markdown` is not set). */
  content: string;
  /** Plain-text fallback body when it differs from `content`. */
  plain?: string;
  /** Send as a markdown message (`msg_type: 2`), falling back to plain text. */
  markdown?: boolean;
  /**
   * A file uploaded through QQ's rich-media API (`file_info`): the message
   * goes out as a file message (`msg_type: 7`) and carries no text.
   */
  fileInfo?: string;
}

async function sendReply(
  tokenManager: QqTokenManager,
  target: QqReplyTarget,
  text: string,
  msgId?: string,
  startSeq = 1,
  messages: OutgoingQqMessage[] = chunkReply(text).map((content) => ({ content })),
): Promise<void> {
  for (let index = 0; index < messages.length; index += 1) {
    await postMessage(tokenManager, target, messages[index]!, msgId, startSeq + index);
    await sleep(REPLY_SPACING_MS);
  }
}

/** `/v2/groups/{openid}` or `/v2/users/{openid}` for a chat. */
function chatPath(target: QqReplyTarget): string {
  return target.kind === "group"
    ? `/v2/groups/${encodeURIComponent(target.id)}`
    : `/v2/users/${encodeURIComponent(target.id)}`;
}

/**
 * Send one QQ message. The candidate bodies cover the fallbacks in order: a
 * markdown message (`msg_type: 2`) that QQ rejects — the bot lacks markdown
 * permission, or the client is old — goes out as plain text, and a passive
 * reply whose `msg_id` window expired is retried once without it.
 */
async function postMessage(
  tokenManager: QqTokenManager,
  target: QqReplyTarget,
  message: OutgoingQqMessage,
  msgId: string | undefined,
  msgSeq: number,
): Promise<void> {
  const url = `${chatPath(target)}/messages`;
  const plain = (id?: string): Record<string, unknown> => ({
    msg_type: 0,
    content: message.plain ?? message.content,
    msg_seq: msgSeq,
    ...(id ? { msg_id: id } : {}),
  });
  const markdown = (id?: string): Record<string, unknown> => ({
    msg_type: 2,
    markdown: { content: message.content },
    msg_seq: msgSeq,
    ...(id ? { msg_id: id } : {}),
  });
  const media = (id?: string): Record<string, unknown> => ({
    msg_type: 7,
    media: { file_info: message.fileInfo },
    msg_seq: msgSeq,
    ...(id ? { msg_id: id } : {}),
  });
  const bodies: Record<string, unknown>[] = [];
  if (message.fileInfo) bodies.push(media(msgId));
  else if (message.markdown) bodies.push(markdown(msgId), plain(msgId));
  else bodies.push(plain(msgId));
  if (msgId) bodies.push(message.fileInfo ? media() : plain());
  let lastError: unknown;
  for (const body of bodies) {
    try {
      await qqRest(tokenManager, "POST", url, body);
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("QQ message send failed");
}

/* ---------- rich media: sending files ---------- */

/** QQ's `file_type` for a plain document (1 image, 2 video, 3 voice, 4 file). */
const QQ_FILE_TYPE_FILE = 4;
/** QQ's hard per-file limit on the rich-media upload endpoints. */
const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;
/** Bytes QQ hashes for the instant-upload check (`md5_10m`). */
const UPLOAD_MD5_10M_BYTES = 10_024_832;

interface QqUploadPart {
  index: number;
  presigned_url: string;
  block_size?: string | number;
}

function md5Hex(data: Buffer): string {
  return createHash("md5").update(data).digest("hex");
}

/**
 * Upload a file to QQ's rich-media store and return the `file_info` a file
 * message carries. Local files take QQ's recommended chunked path: prepare the
 * task (with the checksums QQ asks for), PUT every part to its pre-signed
 * object-storage URL, confirm each part, then merge the upload under the
 * file's own name. The upload itself is not the message — a file message
 * (`msg_type: 7`) with the returned `file_info` delivers it.
 */
export async function uploadQqFile(
  tokenManager: QqTokenManager,
  target: QqReplyTarget,
  name: string,
  buffer: Buffer,
): Promise<string> {
  if (buffer.length === 0) throw new Error("the file is empty");
  if (buffer.length > MAX_UPLOAD_BYTES) {
    throw new Error(`the file is ${formatBytes(buffer.length)}; QQ accepts up to ${formatBytes(MAX_UPLOAD_BYTES)}`);
  }
  const base = chatPath(target);
  const prepared = await qqRest(tokenManager, "POST", `${base}/upload_prepare`, {
    file_type: QQ_FILE_TYPE_FILE,
    file_name: name,
    file_size: String(buffer.length),
    md5: md5Hex(buffer),
    sha1: createHash("sha1").update(buffer).digest("hex"),
    md5_10m: md5Hex(buffer.subarray(0, UPLOAD_MD5_10M_BYTES)),
  });
  const uploadId = typeof prepared.upload_id === "string" ? prepared.upload_id : "";
  if (!uploadId) throw new Error("QQ returned no upload id.");
  // QQ already holding these bytes (instant upload) sends no parts.
  const parts = Array.isArray(prepared.parts) ? (prepared.parts as QqUploadPart[]) : [];
  const fallbackSize = Number(prepared.block_size) > 0 ? Number(prepared.block_size) : buffer.length;
  let offset = 0;
  for (const part of parts) {
    const size = Number(part.block_size) > 0 ? Number(part.block_size) : fallbackSize;
    const chunk = buffer.subarray(offset, offset + size);
    if (chunk.length === 0) break;
    offset += chunk.length;
    const url = typeof part.presigned_url === "string" ? part.presigned_url : "";
    if (!url) throw new Error(`QQ returned upload part ${part.index} without a URL.`);
    // The pre-signed URL belongs to object storage, not the QQ API: the PUT
    // carries the bytes only — no bot authorization header.
    const response = await fetch(url, {
      method: "PUT",
      body: new Uint8Array(chunk),
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) {
      throw new Error(`QQ upload part ${part.index} failed (HTTP ${response.status})`);
    }
    await qqRest(tokenManager, "POST", `${base}/upload_part_finish`, {
      upload_id: uploadId,
      part_index: part.index,
      block_size: String(chunk.length),
      md5: md5Hex(chunk),
    });
  }
  if (parts.length > 0 && offset < buffer.length) {
    throw new Error("QQ's upload parts did not cover the whole file.");
  }
  const merged = await qqRest(tokenManager, "POST", `${base}/files`, {
    file_type: QQ_FILE_TYPE_FILE,
    file_name: name,
    upload_id: uploadId,
    srv_send_msg: false,
  });
  const fileInfo = typeof merged.file_info === "string" ? merged.file_info : "";
  if (!fileInfo) throw new Error("QQ returned no file_info for the upload.");
  return fileInfo;
}

/* ---------- gateway ---------- */

export const GATEWAY_OPS = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  RESUME: 6,
  RECONNECT: 7,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
} as const;

interface GatewayFrame {
  op: number;
  s?: number;
  t?: string;
  d?: Record<string, unknown>;
}

export interface GatewayTransport {
  send(data: string): void;
  close(): void;
  /** Resolves when the socket closes; omitted by test stubs. */
  closed?: Promise<void>;
}

function defaultConnect(
  url: string,
  onFrame: (frame: GatewayFrame) => void,
  onClose: (code: number, reason: string) => void,
): Promise<GatewayTransport> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const handle: GatewayTransport = {
      send: (data: string) => {
        try {
          ws.send(data);
        } catch {
          // The socket may be closing; the run loop reconnects.
        }
      },
      close: () => {
        try {
          ws.close();
        } catch {
          // Already closed.
        }
      },
      closed: new Promise<void>((resolveClose) => {
        ws.addEventListener("close", (event) => {
          onClose((event as CloseEvent).code, (event as CloseEvent).reason);
          resolveClose();
        });
        ws.addEventListener("error", () => resolveClose());
      }),
    };
    // Feed every gateway frame into the state machine.
    ws.addEventListener("message", (event) => {
      try {
        onFrame(JSON.parse(String(event.data)));
      } catch {
        // Malformed frame; ignore it.
      }
    });
    ws.addEventListener("open", () => resolve(handle));
    ws.addEventListener("error", () => reject(new Error("Could not connect to the QQ gateway.")));
  });
}

export class QqGateway {
  private transport: GatewayTransport | null = null;
  private sessionId = "";
  private lastSeq: number | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private reconnecting = false;
  private runPromise: Promise<void> | null = null;
  private connectImpl: (url: string) => Promise<GatewayTransport> = (url) =>
    defaultConnect(
      url,
      (frame) => this.handleFrame(frame),
      (code, reason) => this.options.log(`socket closed (code ${code}${reason ? `, reason: ${reason}` : ""})`),
    );
  private readonly options: {
    tokenManager: QqTokenManager;
    intents: number;
    onDispatch: (t: string, d: Record<string, unknown>) => void;
    log: (message: string) => void;
  };

  constructor(options: {
    tokenManager: QqTokenManager;
    intents: number;
    onDispatch: (t: string, d: Record<string, unknown>) => void;
    log: (message: string) => void;
  }) {
    this.options = options;
  }

  /** Test seam: override socket creation and drive frames by hand. */
  useTransport(transport: GatewayTransport): void {
    this.transport = transport;
    this.connectImpl = async () => transport;
  }

  async run(): Promise<void> {
    this.stopped = false;
    this.runPromise = (async () => {
      let backoff = 1_000;
      while (!this.stopped) {
        let closed: Promise<void> | null = null;
        try {
          const token = await this.options.tokenManager.getToken();
          const response = (await qqRestJson(token, "GET", "/gateway")) as { url?: string };
          if (!response.url) throw new Error("The QQ gateway endpoint returned no url.");
          const handle = await this.connectImpl(response.url);
          this.transport = handle;
          closed = handle.closed ?? new Promise(() => {});
          backoff = 1_000;
          this.options.log("gateway connected");
          await closed;
          this.options.log("gateway connection closed");
        } catch (error) {
          this.options.log(`gateway error: ${error instanceof Error ? error.message : String(error)}`);
        }
        this.teardownHeartbeat();
        this.transport = null;
        if (this.stopped) break;
        await sleep(backoff);
        backoff = Math.min(30_000, backoff * 2);
      }
    })();
    await this.runPromise;
  }

  stop(): void {
    this.stopped = true;
    this.teardownHeartbeat();
    this.transport?.close();
    this.transport = null;
  }

  private teardownHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private async sendIdentify(): Promise<void> {
    const token = await this.options.tokenManager.getToken();
    this.transport?.send(
      JSON.stringify({
        op: GATEWAY_OPS.IDENTIFY,
        d: { token: `QQBot ${token}`, intents: this.options.intents, shard: [0, 1] },
      }),
    );
  }

  private sendResume(): void {
    void (async () => {
      try {
        const token = await this.options.tokenManager.getToken();
        this.transport?.send(
          JSON.stringify({
            op: GATEWAY_OPS.RESUME,
            d: { token: `QQBot ${token}`, session_id: this.sessionId, seq: this.lastSeq ?? 0 },
          }),
        );
      } catch (error) {
        this.options.log(`resume failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    })();
  }

  private startHeartbeat(intervalMs: number): void {
    this.teardownHeartbeat();
    const interval = Math.max(1_000, Math.min(60_000, Number(intervalMs) || 30_000));
    this.heartbeatTimer = setInterval(() => {
      this.transport?.send(JSON.stringify({ op: GATEWAY_OPS.HEARTBEAT, d: this.lastSeq }));
    }, interval);
  }

  /** Process one gateway frame. Public so tests can drive the state machine. */
  handleFrame(frame: GatewayFrame): void {
    switch (frame.op) {
      case GATEWAY_OPS.HELLO: {
        this.startHeartbeat(Number((frame.d as { heartbeat_interval?: number } | undefined)?.heartbeat_interval) || 30_000);
        if (this.reconnecting && this.sessionId) {
          this.sendResume();
        } else {
          this.sendIdentify().catch((error) => {
            this.options.log(`identify failed: ${error instanceof Error ? error.message : String(error)}`);
          });
        }
        return;
      }
      case GATEWAY_OPS.HEARTBEAT_ACK:
        return;
      case GATEWAY_OPS.DISPATCH: {
        if (typeof frame.s === "number") this.lastSeq = frame.s;
        const t = frame.t ?? "";
        if (t === "READY") {
          this.sessionId = String((frame.d as { session_id?: string } | undefined)?.session_id ?? "");
          this.reconnecting = false;
          this.options.log("gateway ready");
        }
        if (t === "RESUMED") {
          this.reconnecting = false;
          this.options.log("gateway resumed");
        }
        if (t) this.options.onDispatch(t, frame.d ?? {});
        return;
      }
      case GATEWAY_OPS.RECONNECT: {
        this.reconnecting = this.sessionId !== "";
        this.transport?.close();
        return;
      }
      default:
        return;
    }
  }
}

async function qqRestJson(
  token: string,
  method: string,
  urlPath: string,
): Promise<Record<string, unknown>> {
  const response = await fetch(`${apiBase()}${urlPath}`, {
    method,
    headers: { Authorization: `QQBot ${token}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`QQ API ${method} ${urlPath} → HTTP ${response.status}`);
  }
  return (await response.json()) as Record<string, unknown>;
}

/* ---------- agent bridge ---------- */

interface QqAttachment {
  contentType: string;
  url: string;
  filename: string;
  /** Size in bytes, when QQ reports one. */
  size?: number;
  /** Voice messages: QQ's own WAV conversion of the clip. */
  voiceWavUrl?: string;
  /** Voice messages: QQ's built-in speech-to-text result, when it has one. */
  asrText?: string;
}

/** An unmentioned group message kept as context for the next @mention. */
interface HistoryEntry {
  sender: string;
  name: string;
  /** Raw text: `<@openid>` markers are rendered when the history is sent. */
  text: string;
  at: number;
  images: QqAttachment[];
  /** Non-image attachments (files, voice, video) riding on the message. */
  files: QqAttachment[];
  /** Members this message @-mentioned. */
  mentions: QqMention[];
}

const HISTORY_LIMIT = 40;
const HISTORY_MAX_CHARS = 6_000;
/** Cap on buffered history images loaded into one turn. */
const MAX_HISTORY_IMAGES = 4;
/** Folder inside the workspace that downloaded QQ files land in. */
const QQ_FILE_DIR = "qq-files";
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_FILES_PER_TURN = 6;
/** Cap on the transcript quoted into a turn note. */
const MAX_TRANSCRIPT_CHARS = 4_000;
/** Told to the agent so it can choose where its QQ messages break. */
const QQ_REPLY_GUIDANCE =
  "This is a QQ chat: your reply is rendered as QQ Markdown (headings, **bold**, _italic_, ~~strike~~, lists, > quotes, links, images from public URLs; no tables or HTML). A blank line starts a new QQ message — use it to send several messages in a row, and keep a list, quote or code block together in one block. To @mention a member, write @user1, @user2 … using the user numbers shown in the conversation (e.g. [from QQ user 2 (小红)]); it is sent as a real QQ mention. To deliver a file, call send_file: it is uploaded and sent to the chat as a QQ file message, and the tool result says whether the upload worked.";
/** The `<silent>` reply key, and the per-turn reminder of it. */
const SILENT_TAG = /<silent\s*\/?>/gi;
const SILENT_TAG_TEST = /<silent\s*\/?>/i;
const QQ_SILENT_HINT = "(Reply with <silent> alone if you aren't interested in replying.)";
/** Removes the `<silent>` reminder so quote matching sees the sender's words. */
const SILENT_HINT_BLOCK = /^\(Reply with <silent>[^\n]*\)\s*\n/;
/** How the agent mentions a member in its reply: `@user1`, `@user 1`. */
const REPLY_MENTION = /@user\s*(\d{1,3})\b/gi;

/**
 * Turn the agent's `@userN` into a real QQ mention. Group markdown messages
 * take `<qqbot-at-user id="{member_openid}" />`; plain text cannot carry a
 * mention, so that fallback says `@name` (or `@userN` when no name is known).
 * A number that is not in `users` is left as typed.
 */
export function renderReplyMentions(
  text: string,
  users: string[],
  nameFor: (openid: string) => string = () => "",
): { markdown: string; plain: string } {
  const source = text ?? "";
  const resolve = (digits: string): { openid: string; index: number } | null => {
    const index = Number(digits);
    const openid = users[index - 1];
    return openid ? { openid, index } : null;
  };
  const markdown = source.replace(REPLY_MENTION, (match, digits: string) => {
    const found = resolve(digits);
    return found ? `<qqbot-at-user id="${found.openid}" />` : match;
  });
  const plain = source.replace(REPLY_MENTION, (match, digits: string) => {
    const found = resolve(digits);
    if (!found) return match;
    const name = nameFor(found.openid);
    return name ? `@${name}` : `@user${found.index}`;
  });
  return { markdown, plain };
}
/** Whisper model used when the transcription provider is OpenAI-compatible. */
const TRANSCRIBE_DEFAULT_MODEL = "whisper-1";

interface ChatInfo {
  key: string;
  target: QqReplyTarget;
  msgId: string;
  sender: string;
  /** QQ nickname of the sender, when the payload carries one. */
  senderName: string;
  /** Image attachments carried by the message itself. */
  attachments: QqAttachment[];
  /** Non-image attachments (files, voice, video) on the message itself. */
  files: QqAttachment[];
  /** Members this message @-mentioned (the bot included). */
  mentions: QqMention[];
  /** The message being quoted/replied to, if QQ supplies an id. */
  quotedMessageId?: string;
  /** Quoted content QQ embeds in `msg_elements` (type 102/103). */
  quotedText?: string;
  quotedImages: QqAttachment[];
  /** Non-image attachments inside the quoted elements. */
  quotedFiles: QqAttachment[];
  /** A buffer flush: buffered history is pushed without a new user message. */
  flush?: boolean;
}

interface QqBotHooks {
  /** Live agent progress, so the web UI can follow a QQ-driven turn. */
  onAgentEvent?: (sessionId: string, event: AgentEvent) => void;
  /** Fires when a QQ turn starts and when it has fully unwound. */
  onTurnState?: (sessionId: string, running: boolean) => void;
  /** Messages typed in the web UI while this QQ turn runs. */
  takeSteering?: (sessionId: string) => ChatMessage[];
}

interface QqBotState {
  config: AppConfig;
  tokenManager: QqTokenManager;
  sessions: SessionStore;
  media: MediaStore;
  /** Files the agent sent with `send_file`, kept for the session's tool cards. */
  files: FileStore;
  mapping: ChatSessionMap;
  busy: Set<string>;
  pendingAsk: Map<string, string>;
  /** Unmentioned group messages since the last @mention, per chat key. */
  history: Map<string, HistoryEntry[]>;
  seq: Map<string, number>;
  turns: Map<string, AbortController>;
  turnSessions: Map<string, StoredSession>;
  /** Settles when the chat's running turn has fully unwound. */
  turnRuns: Map<string, Promise<void>>;
  hooks?: QqBotHooks;
  notify?: (session: StoredSession) => void;
  hinted: Set<string>;
  gateway: QqGateway | null;
  log: (message: string) => void;
}

let state: QqBotState | null = null;

function nextSeq(current: QqBotState, chatKey: string): number {
  const next = (current.seq.get(chatKey) ?? 0) + 1;
  current.seq.set(chatKey, next);
  return next;
}

async function sendChatReply(
  current: QqBotState,
  chat: ChatInfo,
  text: string,
  messages?: OutgoingQqMessage[],
): Promise<void> {
  await sendReply(current.tokenManager, chat.target, text, chat.msgId, nextSeq(current, chat.key), messages);
}

/**
 * Upload a file the agent sent (`send_file`) and post it to the chat as a QQ
 * file message. Each file is its own message, so it takes a fresh `msg_seq`.
 */
async function sendChatFile(
  current: QqBotState,
  chat: ChatInfo,
  name: string,
  buffer: Buffer,
): Promise<void> {
  const fileInfo = await uploadQqFile(current.tokenManager, chat.target, name, buffer);
  await postMessage(
    current.tokenManager,
    chat.target,
    { content: "", fileInfo },
    chat.msgId,
    nextSeq(current, chat.key),
  );
  await sleep(REPLY_SPACING_MS);
}

function chatKeyFor(kind: "group" | "c2c", id: string): string {
  return kind === "group" ? `g:${id}` : `c:${id}`;
}

export function createQqBotState(
  config: AppConfig,
  log: (message: string) => void,
  notify?: (session: StoredSession) => void,
  hooks?: QqBotHooks,
): QqBotState | null {
  const qqbot = config.qqbot;
  if (!qqbot?.appId || !qqbot.appSecret || qqbot.enabled === false) return null;
  return {
    config,
    tokenManager: new QqTokenManager(qqbot.appId, qqbot.appSecret),
    sessions: new SessionStore(path.join(windclawHome(), "sessions")),
    media: new MediaStore(path.join(windclawHome(), "media")),
    files: new FileStore(path.join(windclawHome(), "files")),
    mapping: new ChatSessionMap(windclawHome()),
    busy: new Set(),
    pendingAsk: new Map(),
    history: new Map(),
    seq: new Map(),
    turns: new Map(),
    turnSessions: new Map(),
    turnRuns: new Map(),
    hooks,
    notify,
    hinted: new Set(),
    gateway: null,
    log,
  };
}

export function startQqBot(
  config: AppConfig,
  log: (message: string) => void = (message) => console.error(`[qqbot] ${message}`),
  notify?: (session: StoredSession) => void,
  hooks?: QqBotHooks,
): void {
  stopQqBot();
  const newState = createQqBotState(config, log, notify, hooks);
  if (!newState) return;
  state = newState;

  const gateway = new QqGateway({
    tokenManager: newState.tokenManager,
    intents: INTENT_GROUP_AND_C2C,
    onDispatch: (t, d) => {
      void handleDispatch(newState, t, d).catch((error) => {
        log(`dispatch failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    },
    log,
  });
  newState.gateway = gateway;
  void gateway.run().catch((error) => {
    log(`gateway stopped: ${error instanceof Error ? error.message : String(error)}`);
  });
  log(`connecting as app ${config.qqbot?.appId ?? ""}`);
}

export function stopQqBot(): void {
  const current = state;
  state = null;
  if (!current) return;
  for (const [, controller] of current.turns) controller.abort();
  current.turns.clear();
  current.gateway?.stop();
  for (const chatKey of current.busy) cancelElevationsForSession(chatKey);
  current.log("stopped");
}

export function qqbotRunning(): boolean {
  return state !== null;
}

/** Abort the turn running in the QQ chat mapped to an agent session. */
export function stopQqBotTurn(sessionId: string): boolean {
  const current = state;
  if (!current || !sessionId) return false;
  const key = current.mapping.findKeyBySession(sessionId);
  if (!key) return false;
  const controller = current.turns.get(key);
  if (!controller) return false;
  controller.abort();
  return true;
}

export async function handleDispatch(current: QqBotState, t: string, d: Record<string, unknown>): Promise<void> {
  // Group messages arrive under two names depending on the bot's platform
  // capabilities: GROUP_AT_MESSAGE_CREATE (mentions only) and the newer
  // GROUP_MESSAGE_CREATE. Private messages are C2C_MESSAGE_CREATE.
  if (t !== "GROUP_AT_MESSAGE_CREATE" && t !== "GROUP_MESSAGE_CREATE" && t !== "C2C_MESSAGE_CREATE") {
    current.log(`dispatch: ${t || "(unnamed frame)"}`);
    return;
  }
  const isGroup = t !== "C2C_MESSAGE_CREATE";
  const author = (d.author as {
    member_openid?: string;
    user_openid?: string;
    group_openid?: string;
    username?: string;
    member_nickname?: string;
  } | undefined) ?? {};
  // Some payload shapes nest the openids under `author`, others put them at
  // the top level; accept both.
  const chatId = String(
    (isGroup ? d.group_openid ?? author.group_openid : author.user_openid ?? d.user_openid) ?? "",
  );
  const sender = String((isGroup ? author.member_openid : author.user_openid) ?? "");
  // In a group the in-group nickname is what members see; else the QQ nickname.
  const senderName = isGroup
    ? String(author.member_nickname || author.username || "")
    : String(author.username || "");
  if (!chatId) {
    // An unexpected payload shape: dump it once so integration problems are
    // visible instead of silently dropping the message.
    current.log(`dispatch ${t} has no chat id; payload: ${JSON.stringify(d).slice(0, 600)}`);
    return;
  }
  const rawContent = String(d.content ?? "");
  // GROUP_AT_MESSAGE_CREATE exists only for group messages that @-mention the
  // bot, so the event itself is the mention signal — real payloads frequently
  // omit `mentions` and ship `content` without the marker. GROUP_MESSAGE_CREATE
  // (full-message mode) carries every group message, so the mention has to be
  // read from `mentions[].is_you` or a content marker.
  const mentions = readMentions(d);
  const addressed = t === "GROUP_AT_MESSAGE_CREATE" ? true : botAddressed(d);
  const quote = extractQuote(d);
  // Only the bot's own leading mention is stripped. A mention of another
  // member stays in the text and is rendered to `@user N (name)` when the turn
  // is built, so the agent can tell who is being addressed.
  const stripped = addressed ? stripMention(rawContent, "Windclaw") : rawContent.trim();
  // Forwarded chat records (聊天记录) and rich messages keep their text in
  // `msg_elements`, not `content`; fold it in so the agent can read it.
  const text = composeMessageText(stripped, d);
  const own = extractAttachments(d);
  const quotedUrls = new Set([...quote.images, ...quote.files].map((item) => item.url));
  const ownImages = stripEmojiImages(
    text,
    own.images.filter((image) => !quotedUrls.has(image.url)),
  );
  const quotedImages = stripEmojiImages(quote.text, quote.images);
  const ownFiles = own.files.filter((file) => !quotedUrls.has(file.url));
  const key = chatKeyFor(isGroup ? "group" : "c2c", chatId);
  // Group bots answer only when addressed. Unmentioned messages are never
  // dropped: they become the history attached to the next @mention — or a
  // flush turn of their own once the buffer has filled up.
  if (isGroup && !addressed) {
    const buffered = recordHistory(current, key, {
      sender,
      name: senderName,
      text,
      at: Date.now(),
      images: ownImages,
      files: ownFiles,
      mentions,
    });
    const limit = historyLimit(current);
    current.log(
      `history +1 (${buffered}/${limit} buffered) sender=${senderName || "(no name)"} text=${text.length}ch mentions=${mentions.length} images=${ownImages.length} files=${ownFiles.length}`,
    );
    if (buffered < limit) return;
    if (current.busy.has(key)) {
      current.log(`history flush deferred: ${key} is busy`);
      return;
    }
    // The buffer is full: push it to the agent now instead of waiting for the
    // next @mention. The agent decides whether to answer (or stay <silent>).
    current.log(`history limit reached (${buffered}); pushing the buffered messages to the agent`);
    await handleMessage(
      current,
      {
        key,
        target: { kind: "group", id: chatId },
        msgId: String(d.id ?? ""),
        sender: "",
        senderName: "",
        attachments: [],
        files: [],
        mentions: [],
        quotedImages: [],
        quotedFiles: [],
        flush: true,
      },
      "",
    );
    return;
  }
  const chat: ChatInfo = {
    key,
    target: { kind: isGroup ? "group" : "c2c", id: chatId },
    msgId: String(d.id ?? ""),
    sender,
    senderName,
    attachments: ownImages,
    files: ownFiles,
    mentions,
    quotedMessageId:
      String((d.message_reference as { message_id?: unknown } | undefined)?.message_id ?? "") ||
      quote.referenceId ||
      undefined,
    quotedText: quote.text || undefined,
    quotedImages,
    quotedFiles: quote.files,
  };
  current.log(
    `message ${t}: addressed=${addressed} mentions=${mentions.length} sender=${chat.senderName || "(no name)"}(${chat.sender}) text=${text.length}ch images=${chat.attachments.length} files=${chat.files.length} quoteText=${quote.text.length}ch quoteImages=${quotedImages.length} reference=${chat.quotedMessageId ?? "none"}`,
  );
  await handleMessage(current, chat, text);
}

/**
 * Extract quoted content. QQ does not send `message_reference`; a quote is a
 * `msg_elements` entry of `message_type` 103 (引用消息), or the whole message
 * when its top-level `message_type` is 103. Elements nest, so walk them
 * recursively (a forwarded chat record inside the quote comes along);
 * attachments there are quoted images or files. A 102 element that is not
 * inside a quote is a forwarded record the sender sent, so it belongs to the
 * message body — `extractMessageText` reads it. The quoted message's id, when
 * present, lives in `message_scene.ext` as `ref_msg_idx=…`.
 */
export function extractQuote(d: Record<string, unknown>): {
  text: string;
  images: QqAttachment[];
  files: QqAttachment[];
  referenceId?: string;
} {
  const images: QqAttachment[] = [];
  const files: QqAttachment[] = [];
  const blocks: string[] = [];
  const collect = (attachments: QqAttachment[]): void => {
    for (const attachment of attachments) {
      const bucket = isImage(attachment) ? images : files;
      if (bucket.length < MAX_ATTACHMENTS && !bucket.some((existing) => existing.url === attachment.url)) {
        bucket.push(attachment);
      }
    }
  };
  const walk = (raw: unknown, inside: boolean, depth: number): void => {
    if (!Array.isArray(raw) || depth > 6) return;
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const element = item as Record<string, unknown>;
      const type = Number(element.message_type ?? 0);
      // Plain top-level elements mirror `content`; only quoted ones add text.
      const quoted = inside || type === 103;
      if (quoted) {
        const text = typeof element.content === "string" ? element.content.trim() : "";
        if (text) blocks.push(text);
        collect(readAttachments(element.attachments));
      }
      walk(element.msg_elements, quoted, depth + 1);
    }
  };
  walk(d.msg_elements, Number(d.message_type) === 103, 0);

  let referenceId = "";
  const scene = d.message_scene as { ext?: unknown } | undefined;
  const ext = Array.isArray(scene?.ext) ? scene.ext : [];
  for (const line of ext) {
    const match = /^ref_msg_idx=(.+)$/.exec(String(line).trim());
    if (match) referenceId = match[1]!.trim();
  }
  return {
    text: blocks.join("\n").trim(),
    images: images.slice(0, MAX_ATTACHMENTS),
    files: files.slice(0, MAX_ATTACHMENTS),
    referenceId: referenceId || undefined,
  };
}

/**
 * The message's own text for messages that carry it in `msg_elements`
 * instead of `content`: forwarded chat records (聊天记录, message_type 102) and
 * rich elements. A quoted element (103) is someone else's message, so it is
 * left to the quote path rather than mixed into this text.
 */
export function extractMessageText(d: Record<string, unknown>): string {
  const parts: string[] = [];
  const add = (value: unknown): void => {
    const text = typeof value === "string" ? value.trim() : "";
    if (text && !parts.includes(text)) parts.push(text);
  };
  const walk = (raw: unknown, quoted: boolean, depth: number): void => {
    if (!Array.isArray(raw) || depth > 6) return;
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const element = item as Record<string, unknown>;
      const isQuote = quoted || Number(element.message_type ?? 0) === 103;
      if (!isQuote) add(element.content);
      walk(element.msg_elements, isQuote, depth + 1);
    }
  };
  walk(d.msg_elements, Number(d.message_type) === 103, 0);
  return parts.join("\n").trim();
}

/** `content` plus whatever text hides in the rich elements, without repeats. */
export function composeMessageText(content: string, d: Record<string, unknown>): string {
  const own = content.trim();
  const embedded = extractMessageText(d);
  if (!embedded) return own;
  if (!own) return embedded;
  if (embedded.includes(own)) return embedded;
  if (own.includes(embedded)) return own;
  return `${own}\n${embedded}`;
}

/** Attachments on one QQ message, split into images and everything else. */
interface QqAttachments {
  images: QqAttachment[];
  files: QqAttachment[];
}

/** Every attachment on a message: its own list plus those in `msg_elements`. */
export function extractAttachments(d: Record<string, unknown>): QqAttachments {
  const result: QqAttachments = { images: [], files: [] };
  const push = (attachments: QqAttachment[]): void => {
    for (const attachment of attachments) {
      const bucket = isImage(attachment) ? result.images : result.files;
      if (bucket.length >= MAX_ATTACHMENTS) continue;
      if (!bucket.some((existing) => existing.url === attachment.url)) bucket.push(attachment);
    }
  };
  push(readAttachments(d.attachments));
  const walk = (raw: unknown, depth: number): void => {
    if (!Array.isArray(raw) || depth > 6) return;
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const element = item as Record<string, unknown>;
      push(readAttachments(element.attachments));
      walk(element.msg_elements, depth + 1);
    }
  };
  walk(d.msg_elements, 0);
  return result;
}

/** Images embedded anywhere in `msg_elements` (plain rich messages included). */
export function extractEmbeddedImages(raw: unknown): QqAttachment[] {
  const found: QqAttachment[] = [];
  const walk = (list: unknown, depth: number): void => {
    if (!Array.isArray(list) || depth > 6) return;
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const element = item as Record<string, unknown>;
      for (const attachment of readAttachments(element.attachments)) {
        if (!isImage(attachment)) continue;
        if (found.length < MAX_ATTACHMENTS && !found.some((existing) => existing.url === attachment.url)) {
          found.push(attachment);
        }
      }
      walk(element.msg_elements, depth + 1);
    }
  };
  walk(raw, 0);
  return found;
}

function isImage(attachment: QqAttachment): boolean {
  return attachment.contentType.startsWith("image/");
}

/** Whether an attachment is a voice message (QQ labels them `voice`). */
export function isVoiceAttachment(attachment: { contentType: string }): boolean {
  const type = attachment.contentType.toLowerCase();
  return type === "voice" || type.startsWith("voice/") || type.startsWith("audio/");
}

/** Read a QQ attachment list of any kind (images, files, voice, video). */
function readAttachments(raw: unknown): QqAttachment[] {
  if (!Array.isArray(raw)) return [];
  const found: QqAttachment[] = [];
  for (const item of raw) {
    if (found.length >= MAX_ATTACHMENTS) break;
    const record = item && typeof item === "object" ? (item as Record<string, unknown>) : null;
    if (!record) continue;
    // Top-level attachments use `contentType`; msg_elements use `content_type`.
    const contentType = String(record.content_type ?? record.contentType ?? "").toLowerCase().trim();
    const url = typeof record.url === "string" ? record.url.trim() : "";
    if (!url || !contentType) continue;
    const name = typeof record.filename === "string" ? record.filename.trim().slice(0, 120) : "";
    const attachment: QqAttachment = {
      contentType,
      url,
      filename: name || (contentType.startsWith("image/") ? "image" : "file"),
    };
    const size = Number(record.size);
    if (Number.isFinite(size) && size > 0) attachment.size = Math.round(size);
    // Voice messages: QQ converts the silky clip to WAV and may already carry
    // Tencent's own ASR text (`asr_refer_text`), so no API call is needed.
    const wav = typeof record.voice_wav_url === "string" ? record.voice_wav_url.trim() : "";
    if (wav) attachment.voiceWavUrl = wav.startsWith("//") ? `https:${wav}` : wav;
    const asr = typeof record.asr_refer_text === "string" ? record.asr_refer_text.trim() : "";
    if (asr) attachment.asrText = asr.slice(0, MAX_TRANSCRIPT_CHARS);
    found.push(attachment);
  }
  return found;
}

/* ---------- group history + quote attribution ---------- */

/**
 * QQ delivers an emoji's rendered picture as an attachment next to its markup.
 * A message that is nothing but emoji therefore keeps no image parts: the
 * decoded `[description]` is what the agent should see. A mixed message (other
 * text or a real picture alongside) is left untouched so no genuine image is
 * dropped by mistake.
 */
function stripEmojiImages(text: string, images: QqAttachment[]): QqAttachment[] {
  if (images.length === 0) return images;
  const info = faceMarkupInfo(text);
  if (info.faces === 0 || info.other) return images;
  if (images.length > info.faces) return images;
  return [];
}

/** Buffered unmentioned messages per chat: configurable, 40 by default. */
function historyLimit(current: QqBotState): number {
  return current.config.qqbot?.historyLimit ?? HISTORY_LIMIT;
}

/** Keep the last unmentioned messages, bounded by count and total length. */
function recordHistory(current: QqBotState, key: string, entry: HistoryEntry): number {
  const list = current.history.get(key) ?? [];
  if (!entry.text && entry.images.length === 0 && entry.files.length === 0) return list.length;
  list.push(entry);
  const limit = historyLimit(current);
  while (list.length > limit) list.shift();
  let chars = list.reduce((total, item) => total + item.text.length, 0);
  while (list.length > 1 && chars > HISTORY_MAX_CHARS) chars -= list.shift()!.text.length;
  current.history.set(key, list);
  return list.length;
}

function historyLine(
  entry: HistoryEntry,
  alias: string,
  render: (text: string, mentions: QqMention[]) => string,
): string {
  const sender = senderLabel(alias, entry.name);
  const markers = [
    ...entry.images.map(() => "(image)"),
    ...entry.files.map((file) => `(file: ${file.filename})`),
  ];
  const body = [truncate(render(entry.text, entry.mentions), 800), ...markers].filter(Boolean).join(" ");
  return `${sender ? `${sender} ` : ""}${body}`;
}

/**
 * `[from QQ user 1 (name)]`, or the alias alone when QQ sent no name. The
 * openid is never shown to the agent: it is a long opaque string that only
 * costs context. Brackets and line breaks are stripped from the name so it
 * cannot break the marker our history/quote parsing relies on.
 */
export function senderLabel(alias: string, name = ""): string {
  if (!alias) return "";
  const clean = Array.from(
    name.replace(/[[\]\r\n]+/g, " ").replace(/\s+/g, " ").trim(),
  )
    .slice(0, 64)
    .join("");
  return clean ? `[from QQ ${alias} (${clean})]` : `[from QQ ${alias}]`;
}

/**
 * The agent-facing alias for a QQ sender: `user 1`, `user 2`, … Participants
 * are numbered per conversation in order of first appearance — earlier
 * messages first, so the numbering follows who spoke when — and the order is
 * kept on the session, so an alias stays the same across turns and restarts.
 */
function userAlias(session: StoredSession, openid: string): string {
  if (!openid) return "";
  const users = (session.qqUsers ??= []);
  for (const message of session.messages) {
    if (message.qqSender && !users.includes(message.qqSender)) users.push(message.qqSender);
  }
  if (!users.includes(openid)) users.push(openid);
  return `user ${users.indexOf(openid) + 1}`;
}

const HISTORY_BLOCK = /^\[History messages\][\s\S]*?\[History messages end\]\s*/;
const QUOTE_BLOCK = /^\[Quoted message\][\s\S]*?\[Quoted message ends?\]\s*/;
const ATTRIBUTION = /^\[from QQ ([^\]]+)\]/;

function messageText(message: ChatMessage): string {
  return message.parts
    .filter((part): part is Extract<MessagePart, { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

/** The sender's own words: our attribution, history, and quote blocks removed. */
function plainText(text: string): string {
  let value = text.trim();
  for (let i = 0; i < 5; i += 1) {
    const next = value
      .replace(SILENT_HINT_BLOCK, "")
      .replace(HISTORY_BLOCK, "")
      .replace(QUOTE_BLOCK, "")
      .replace(ATTRIBUTION, "")
      .trim();
    if (next === value) break;
    value = next;
  }
  return value;
}

/**
 * The openid inside an attribution marker: parenthesised when a name precedes
 * it. Only messages stored before senders were recorded need this; later ones
 * carry the openid in `qqSender` and show the agent an alias instead.
 */
function senderFromText(text: string): string {
  const stripped = text.replace(HISTORY_BLOCK, "").replace(QUOTE_BLOCK, "").trim();
  const match = ATTRIBUTION.exec(stripped);
  if (!match) return "";
  const inner = match[1]!.trim();
  const parenthesised = /\(([^()\s]+)\)$/.exec(inner);
  return (parenthesised ? parenthesised[1] : inner).trim();
}

/** Compare quoted text against stored/buffered text, ignoring our wrappers. */
function matchKey(text: string): string {
  return stripMention(plainText(text), "Windclaw").replace(/\s+/g, " ").trim();
}


/**
 * Download a QQ attachment (image or file). The gateway hands out signed CDN
 * links that work bare; retry once with the bot token in case the link
 * requires it.
 */
async function downloadQqAttachment(
  tokenManager: QqTokenManager,
  url: string,
): Promise<{ buffer: Buffer; mime: string }> {
  const fetchOnce = async (withAuth: boolean) => {
    const headers: Record<string, string> = {};
    if (withAuth) headers.Authorization = `QQBot ${await tokenManager.getToken()}`;
    return fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
  };
  let response = await fetchOnce(false);
  if (response.status === 401 || response.status === 403) {
    response = await fetchOnce(true);
  }
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  const mime = (response.headers.get("content-type") ?? "image/png").split(";")[0]!.trim();
  return { buffer: Buffer.from(await response.arrayBuffer()), mime };
}

/**
 * A QQ file name reduced to one safe base name: no directory parts, no path
 * characters, no Windows device names. The agent reads these files back, so a
 * hostile `../../x` or `CON` must not escape or break the workspace.
 */
export function safeFileName(name: string, fallback = "file"): string {
  const base = (name ?? "").split(/[\\/]/).pop() ?? "";
  const cleaned = base
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "")
    .trim();
  const usable = cleaned.slice(0, 80) || fallback;
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(usable) ? `_${usable}` : usable;
}

/**
 * Save a downloaded QQ file under `<workspace>/qq-files/`, never overwriting:
 * a name clash gets `-1`, `-2`, … Returns the workspace-relative path the
 * agent can hand to its file tools.
 */
export function saveWorkspaceFile(workspace: string, name: string, buffer: Buffer): string {
  const dir = path.join(workspace, QQ_FILE_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const safe = safeFileName(name);
  const ext = path.extname(safe);
  const stem = safe.slice(0, safe.length - ext.length);
  let target = path.join(dir, safe);
  for (let index = 1; fs.existsSync(target) && index < 1_000; index += 1) {
    target = path.join(dir, `${stem}-${index}${ext}`);
  }
  fs.writeFileSync(target, buffer);
  return path.relative(workspace, target).replace(/\\/g, "/");
}

/* ---------- voice transcription ---------- */

interface TranscriptionTarget {
  provider: ProviderConfig;
  model: string;
}

/** Provider/model that transcribes voice; QQ's own ASR text is tried first. */
function transcriptionTarget(current: QqBotState): TranscriptionTarget {
  const config = current.config;
  const wanted = config.qqbot?.transcribeProvider?.trim() ?? "";
  const provider =
    (wanted ? config.providers.find((item) => item.id === wanted) : undefined) ??
    config.providers.find((item) => item.id === config.defaultProvider) ??
    config.providers[0];
  if (!provider) throw new Error("no AI provider is configured");
  if (provider.kind === "anthropic") {
    throw new Error(
      `provider ${provider.id} cannot transcribe audio — pick an OpenAI-compatible or Google provider in Settings → QQ bot`,
    );
  }
  const model =
    config.qqbot?.transcribeModel?.trim() || (provider.kind === "openai" ? TRANSCRIBE_DEFAULT_MODEL : "");
  if (!model) throw new Error("no transcription model is set (Settings → QQ bot)");
  return { provider, model };
}

/**
 * Speech-to-text through the configured provider: an OpenAI-compatible
 * `/audio/transcriptions` upload (`whisper-1` by default) or Google's
 * inline-audio `generateContent`. QQ's own `asr_refer_text` is preferred when
 * the payload carries one, so this only runs as the fallback.
 */
async function transcribeAudio(
  current: QqBotState,
  buffer: Buffer,
  mime: string,
  filename: string,
): Promise<string> {
  const { provider, model } = transcriptionTarget(current);
  const baseUrl = resolveBaseUrl(provider);
  const apiKey = resolveApiKey(provider);
  let text = "";
  if (provider.kind === "google") {
    const response = await fetch(`${baseUrl}/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(apiKey ? { "x-goog-api-key": apiKey } : {}),
      },
      body: JSON.stringify({
        contents: [
          {
            role: "user",
            parts: [
              { text: "Transcribe this voice message verbatim. Reply with the transcript only." },
              { inline_data: { mime_type: mime || "audio/wav", data: buffer.toString("base64") } },
            ],
          },
        ],
      }),
      signal: AbortSignal.timeout(60_000),
    });
    const body = (await response.json().catch(() => ({}))) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: unknown }> } }>;
      error?: { message?: unknown };
    };
    if (!response.ok) {
      const detail = typeof body.error?.message === "string" ? `: ${body.error.message}` : "";
      throw new Error(`HTTP ${response.status}${detail}`);
    }
    text = (body.candidates?.[0]?.content?.parts ?? [])
      .map((part) => (typeof part.text === "string" ? part.text : ""))
      .join(" ")
      .trim();
  } else {
    const form = new FormData();
    form.append("model", model);
    form.append("file", new Blob([new Uint8Array(buffer)], { type: mime || "audio/wav" }), filename || "voice.wav");
    const response = await fetch(`${baseUrl}/audio/transcriptions`, {
      method: "POST",
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      body: form,
      signal: AbortSignal.timeout(60_000),
    });
    const body = (await response.json().catch(() => ({}))) as {
      text?: unknown;
      error?: { message?: unknown };
    };
    if (!response.ok) {
      const detail = typeof body.error?.message === "string" ? `: ${body.error.message}` : "";
      throw new Error(`HTTP ${response.status}${detail}`);
    }
    text = typeof body.text === "string" ? body.text.trim() : "";
  }
  if (!text) throw new Error("the transcription came back empty");
  return text;
}

/** A voice message's transcript: QQ's built-in ASR text, else our own STT. */
async function transcribeVoice(
  current: QqBotState,
  file: QqAttachment,
): Promise<{ text: string; by: "qq" | "stt" }> {
  if (file.asrText) return { text: file.asrText, by: "qq" };
  const { buffer, mime } = await downloadQqAttachment(current.tokenManager, file.voiceWavUrl ?? file.url);
  const text = await transcribeAudio(
    current,
    buffer,
    mime.startsWith("audio/") || mime.startsWith("voice/") ? mime : "audio/wav",
    file.filename,
  );
  return { text, by: "stt" };
}

async function handleMessage(current: QqBotState, chat: ChatInfo, content: string): Promise<void> {
  const owner = current.config.qqbot?.owner;
  const text = content.trim();

  // Elevation decisions come from the owner only.
  const command = /^\/(approve|deny)\b/i.exec(text);
  if (command) {
    const approved = command[1]!.toLowerCase() === "approve";
    if (!owner) {
      await sendChatReply(current, chat, "No owner is configured yet — paste your openid in Settings → QQ bot first.");
      return;
    }
    if (chat.sender !== owner) {
      await sendChatReply(current, chat, "Only the owner can approve or deny access requests.");
      return;
    }
    const pending = pendingElevationForSession(chat.key);
    if (!pending) {
      await sendChatReply(current, chat, "There is no pending access request in this chat.");
      return;
    }
    resolveElevation(pending.id, approved);
    if (approved) {
      // Persist the granted directories on the chat's agent session so they
      // stay accessible for the rest of the session (and the web UI shows
      // them too).
      // The live session object the blocked tool references — a fresh disk
      // read would not share its grantedRoots array.
      const session =
        current.turnSessions.get(chat.key) ??
        (current.mapping.get(chat.key) ? current.sessions.get(current.mapping.get(chat.key)!) : null);
      if (session) {
        session.grantedRoots ??= [];
        for (const line of pending.path.split("\n")) {
          if (!line.trim()) continue;
          const root = grantRootForPath(line.trim());
          if (!session.grantedRoots.some((existing) => existing.toLowerCase() === root.toLowerCase())) {
            session.grantedRoots.push(root);
          }
        }
        current.sessions.save(session);
        current.notify?.(session);
      }
    }
    await sendChatReply(
      current, chat,
      approved
        ? `Approved. The agent may now use:\n${truncate(pending.path, 700)}`
        : "Denied. The agent will not use that path.",
    );
    return;
  }

  // /stop interrupts a running turn outright — also the only way out of a
  // pending ask_user without answering it.
  if (/^\/stop\b/i.test(text)) {
    if (current.busy.has(chat.key)) {
      current.turns.get(chat.key)?.abort();
      const running = current.turnRuns.get(chat.key);
      if (running) await running.catch(() => {});
      await sendChatReply(current, chat, "Stopped.");
    } else {
      await sendChatReply(current, chat, "Nothing is running.");
    }
    return;
  }

  // A pending ask_user waits for this chat's next message.
  const pendingCallId = current.pendingAsk.get(chat.key);
  if (pendingCallId && current.busy.has(chat.key)) {
    current.pendingAsk.delete(chat.key);
    answerAsk(pendingCallId, text || "(empty reply)");
    return;
  }

  // Discoverability for the owner openid: log every sender; hint once in
  // private chat until the owner is configured.
  if (!owner) {
    current.log(`sender openid: ${chat.sender || "(unknown)"} in ${chat.key}`);
    if (!chat.target.kind.includes("group") && !current.hinted.has(chat.key)) {
      current.hinted.add(chat.key);
      await sendChatReply(
        current, chat,
        `Owner not configured yet. Your openid is:\n${chat.sender || "(unknown)"}\nPaste it in Settings → QQ bot, then only you can approve access requests.`,
      );
    }
  }

  // A mention may carry only a quote, an image, or a file; those still deserve
  // a turn. A buffer flush carries no message of its own.
  if (
    !chat.flush &&
    !text &&
    !chat.quotedText &&
    chat.quotedImages.length === 0 &&
    chat.quotedFiles.length === 0 &&
    chat.attachments.length === 0 &&
    chat.files.length === 0
  ) {
    return;
  }
  if (current.busy.has(chat.key)) {
    // Interrupt: stop the running turn's LLM requests and tools, wait for it
    // to unwind, then let this message start a fresh turn. The interrupted
    // turn stays silent — this message's reply takes over.
    current.turns.get(chat.key)?.abort();
    const running = current.turnRuns.get(chat.key);
    if (running) await running.catch(() => {});
  }
  current.busy.add(chat.key);
  try {
    const run = runTurn(current, chat, text);
    current.turnRuns.set(chat.key, run);
    await run;
  } finally {
    current.busy.delete(chat.key);
    current.pendingAsk.delete(chat.key);
    cancelElevationsForSession(chat.key);
    current.turnRuns.delete(chat.key);
    current.turns.delete(chat.key);
    current.turnSessions.delete(chat.key);
  }
}

function ensureSession(current: QqBotState, chat: ChatInfo): StoredSession {
  const existingId = current.mapping.get(chat.key);
  const existing = existingId ? current.sessions.get(existingId) : null;
  if (existing) return existing;
  const defaultWorkspace = current.config.workspace || process.cwd();
  const session = current.sessions.create(undefined, undefined, defaultWorkspace);
  current.sessions.save(session);
  current.mapping.set(chat.key, session.id);
  current.notify?.(session);
  return session;
}

async function runTurn(current: QqBotState, chat: ChatInfo, text: string): Promise<void> {
  const config = current.config;
  const provider = config.providers.find((item) => item.id === config.defaultProvider) ?? config.providers[0];
  if (!provider) {
    await sendChatReply(current, chat, "No AI provider is configured yet — add one in the Windclaw settings first.");
    return;
  }
  const model = config.defaultModel || (Array.isArray(provider.models) ? provider.models[0]?.id : "") || "";
  if (!model) {
    await sendChatReply(current, chat, "No model is configured yet — pick one in the Windclaw settings first.");
    return;
  }

  const session = ensureSession(current, chat);
  const workspace = session.workspace || config.workspace || process.cwd();
  const grantedRoots = (session.grantedRoots ??= []);
  // Registered before any awaited work so interrupts, /stop, and /approve can
  // reach the live turn from the moment it starts.
  const controller = new AbortController();
  current.turns.set(chat.key, controller);
  current.turnSessions.set(chat.key, session);
  current.hooks?.onTurnState?.(session.id, true);

  // Unmentioned group messages are kept as context: when the bot is mentioned,
  // everything said since the previous mention is attached to the turn.
  const historyEntries = current.history.get(chat.key) ?? [];
  current.history.delete(chat.key);
  // Number the people in that history first, so aliases follow who spoke first.
  for (const entry of historyEntries) userAlias(session, entry.sender);

  // Inbound images: the message's own attachments, any images QQ embedded in
  // the quoted elements, and the images buffered with the history messages.
  const imageParts: ImagePart[] = [];
  const notes: string[] = [];
  const attachmentsToLoad: QqAttachment[] = [...chat.attachments, ...chat.quotedImages];
  // Files (documents, voice, video) cannot ride the image store, so they are
  // downloaded into the workspace and named by path. Own files first, then
  // quoted ones, then those buffered with the history messages.
  const filesSeen: QqAttachment[] = [];
  for (const file of [...chat.files, ...chat.quotedFiles, ...historyEntries.flatMap((entry) => entry.files)]) {
    if (filesSeen.some((existing) => existing.url === file.url)) continue;
    filesSeen.push(file);
  }

  // QQ embeds quoted content in the message itself (msg_elements). The inline
  // copy carries no sender, so find the original in this session's history or
  // in the messages buffered since the last mention.
  let quotedText = chat.quotedText ?? "";
  let quotedSender = "";
  let quotedSenderName = "";
  let quotedMessage: ChatMessage | undefined;
  if (chat.quotedMessageId) {
    quotedMessage = session.messages.find((message) => message.qqMessageId === chat.quotedMessageId);
  }
  if (!quotedMessage && quotedText) {
    const wanted = matchKey(quotedText);
    if (wanted) {
      quotedMessage = [...session.messages]
        .reverse()
        .find((message) => message.role === "user" && matchKey(messageText(message)) === wanted);
      if (!quotedMessage) {
        const entry = [...historyEntries].reverse().find((item) => matchKey(item.text) === wanted);
        if (entry) {
          quotedSender = entry.sender;
          quotedSenderName = entry.name;
          for (const image of entry.images) {
            if (!attachmentsToLoad.some((existing) => existing.url === image.url)) attachmentsToLoad.push(image);
          }
          current.log(`quote sender resolved from group history: ${entry.sender}`);
        }
      }
    }
  }
  if (quotedMessage) {
    if (!quotedText) quotedText = plainText(messageText(quotedMessage));
    quotedSender = quotedMessage.qqSender || senderFromText(messageText(quotedMessage));
    quotedSenderName = quotedMessage.qqSenderName ?? "";
    for (const part of quotedMessage.parts) {
      if (part.type === "image" && !imageParts.some((existing) => existing.mediaId === part.mediaId)) {
        imageParts.push(part);
      }
    }
    // Files of that earlier message are already in the workspace.
    for (const file of quotedMessage.qqFiles ?? []) {
      notes.push(`(file ${file.name} from the quoted message is at ${file.path})`);
    }
    current.log(`quote resolved from session history: ${chat.quotedMessageId ?? "(text match)"}`);
  }

  // Buffered history images stay visible to the agent: attach the most recent
  // ones (newest history first, then chronological), up to the per-turn cap.
  const historyImages: QqAttachment[] = [];
  for (const entry of [...historyEntries].reverse()) {
    for (const image of [...entry.images].reverse()) {
      if (historyImages.length >= MAX_HISTORY_IMAGES) break;
      if (historyImages.some((existing) => existing.url === image.url)) continue;
      if (attachmentsToLoad.some((existing) => existing.url === image.url)) continue;
      historyImages.push(image);
    }
    if (historyImages.length >= MAX_HISTORY_IMAGES) break;
  }
  attachmentsToLoad.push(...historyImages.reverse());

  const loadedUrls = new Set<string>();
  for (const attachment of attachmentsToLoad) {
    if (loadedUrls.has(attachment.url)) continue;
    loadedUrls.add(attachment.url);
    try {
      const { buffer, mime } = await downloadQqAttachment(current.tokenManager, attachment.url);
      if (buffer.length > MAX_IMAGE_BYTES) {
        notes.push(`(image ${attachment.filename} skipped: larger than 8 MB)`);
        continue;
      }
      const image = current.media.save(buffer, mime);
      if (!imageParts.some((existing) => existing.mediaId === image.mediaId)) {
        imageParts.push({ type: "image", ...image, name: attachment.filename });
      }
    } catch (error) {
      notes.push(
        `(image ${attachment.filename} could not be loaded: ${error instanceof Error ? error.message : String(error)})`,
      );
    }
  }

  // Voice messages are transcribed rather than saved: QQ usually ships its own
  // ASR text (`asr_refer_text`), and the configured provider covers the rest.
  const savedFiles: Array<{ name: string; path: string }> = [];
  let filesSaved = 0;
  for (const file of filesSeen) {
    if (isVoiceAttachment(file)) {
      try {
        const { text: transcript, by } = await transcribeVoice(current, file);
        notes.push(
          `(voice ${file.filename} transcribed${by === "qq" ? " by QQ" : ""}: ${truncate(transcript, MAX_TRANSCRIPT_CHARS)})`,
        );
      } catch (error) {
        notes.push(
          `(voice ${file.filename} could not be transcribed: ${error instanceof Error ? error.message : String(error)})`,
        );
      }
      continue;
    }
    if (filesSaved >= MAX_FILES_PER_TURN) {
      notes.push(`(file ${file.filename} not downloaded: more than ${MAX_FILES_PER_TURN} files in one turn)`);
      continue;
    }
    try {
      const { buffer } = await downloadQqAttachment(current.tokenManager, file.url);
      if (buffer.length === 0) {
        notes.push(`(file ${file.filename} was empty)`);
        continue;
      }
      if (buffer.length > MAX_FILE_BYTES) {
        notes.push(`(file ${file.filename} skipped: larger than 20 MB)`);
        continue;
      }
      const saved = saveWorkspaceFile(workspace, file.filename, buffer);
      savedFiles.push({ name: file.filename, path: saved });
      filesSaved += 1;
      notes.push(`(file ${file.filename} (${file.contentType}) saved to ${saved})`);
    } catch (error) {
      notes.push(
        `(file ${file.filename} could not be downloaded: ${error instanceof Error ? error.message : String(error)})`,
      );
    }
  }

  // Number the speakers before the people they merely mentioned, so aliases
  // follow who spoke first; mentioned members come after them.
  const quotedFrom = senderLabel(userAlias(session, quotedSender), quotedSenderName);
  const senderTag = senderLabel(userAlias(session, chat.sender), chat.senderName);
  // `<@openid>` markers become `@you` / `@user N (name)`: the agent can tell
  // who is being addressed, and no openid is ever sent to the model. QQ face
  // markup becomes its `[description]` form instead of a base64 blob.
  const render = (value: string, mentions: QqMention[]): string =>
    renderFaces(renderMentions(value, mentions, (openid) => userAlias(session, openid)));

  const quoteBody = quotedText ? render(truncate(quotedText, 4_000), chat.mentions) : "";
  const quotedBlock = quoteBody
    ? `[Quoted message]\n${quotedFrom ? `${quotedFrom} ` : ""}${quoteBody}\n[Quoted message ends]\n`
    : "";
  const historyBlock =
    historyEntries.length > 0
      ? `[History messages]\n${historyEntries
          .map((entry) => historyLine(entry, userAlias(session, entry.sender), render))
          .join("\n")}\n[History messages end]\n`
      : "";
  current.log(
    `turn context: history=${historyEntries.length} historyImages=${historyImages.length} files=${savedFiles.length} quote=${quoteBody ? (quotedSender ? "attributed" : "unattributed") : "none"}`,
  );

  // Record the QQ message as the user turn, mirroring the web server, so the
  // session history carries the full conversation for later requests. The
  // sender's alias and QQ name ride along so the agent knows who it is
  // talking to; the openid itself stays in the message metadata. When the
  // <silent> key is enabled, the turn opens with a one-line reminder of it.
  const silentEnabled = session.agentSettings?.silentTag !== false;
  const silentHint = silentEnabled ? `${QQ_SILENT_HINT}\n` : "";
  const messageBody = render(text, chat.mentions);
  const textWithNotes = `${silentHint}${historyBlock}${quotedBlock}${senderTag ? `${senderTag} ` : ""}${messageBody}${notes.length > 0 ? `\n${notes.join("\n")}` : ""}`;
  session.messages.push({
    id: randomId(8),
    role: "user",
    qqMessageId: chat.msgId || undefined,
    qqSender: chat.sender || undefined,
    qqSenderName: chat.senderName || undefined,
    qqFiles: savedFiles.length > 0 ? savedFiles : undefined,
    parts: [{ type: "text", text: textWithNotes }, ...imageParts],
    createdAt: Date.now(),
  });
  current.sessions.save(session, provider.id, model);

  let finalText = "";
  const emit = (event: AgentEvent) => {
    current.hooks?.onAgentEvent?.(session.id, event);
    if (event.type === "tool_start" && event.name === "ask_user") {
      const args = event.args as { question?: string; choices?: string[] } | undefined;
      const question = typeof args?.question === "string" ? args.question : "";
      const choices = Array.isArray(args?.choices) ? args.choices.filter((c) => typeof c === "string") : [];
      current.pendingAsk.set(chat.key, event.callId);
      void sendChatReply(current,
        chat,
        `The agent asks: ${question}${choices.length > 0 ? `\nChoices: ${choices.join(" · ")}` : ""}\n(Reply here to answer.)`,
      ).catch(() => {});
    }
    if (event.type === "assistant" && Array.isArray(event.message.parts)) {
      const text = event.message.parts
        .filter((part): part is Extract<MessagePart, { type: "text" }> => part.type === "text")
        .map((part) => part.text)
        .join("\n")
        .trim();
      if (text) finalText = text;
    }
    if (event.type === "error") {
      finalText = `${finalText}\n[error] ${event.message}`.trim();
    }
  };

  // Per-session agent settings override the global defaults.
  const a = session.agentSettings;
  const effectiveConfig = a
    ? {
        ...config,
        allowWrite: a.allowWrite,
        allowShell: a.allowShell,
        allowBrowser: a.allowBrowser,
        permissionMode: a.permissionMode,
        shellTimeoutSeconds: a.shellTimeoutSeconds,
        systemIdentity: a.systemIdentity ?? config.systemIdentity,
        systemPromptExtra: a.systemPromptExtra ?? config.systemPromptExtra,
      }
    : config;
  // Tell the agent how its reply reaches QQ: one line, one message.
  const qqConfig: AppConfig = {
    ...effectiveConfig,
    systemPromptExtra: [effectiveConfig.systemPromptExtra?.trim(), QQ_REPLY_GUIDANCE]
      .filter(Boolean)
      .join("\n\n"),
  };
  try {
    await runAgent({
      session,
      config: qqConfig,
      provider,
      model,
      workspace,
      readOnly: false,
      sessions: current.sessions,
      media: current.media,
      files: current.files,
      // A file the agent sends with `send_file` is uploaded to QQ and posted
      // to the chat; the tool reports the outcome back to the agent.
      deliverFile: async (file, buffer) => {
        try {
          await sendChatFile(current, chat, file.name, buffer);
          return { ok: true };
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          current.log(`file send failed: ${detail}`);
          return { ok: false, detail };
        }
      },
      emit,
      signal: controller.signal,
      // "Always deny" also closes roots approved earlier in the session.
      extraRoots: effectiveConfig.permissionMode === "deny" ? [] : grantedRoots,
      takeSteering: () => current.hooks?.takeSteering?.(session.id) ?? [],
      renameSession: (title) => {
        session.title = titleFromText(title);
        current.sessions.save(session);
        current.notify?.(session);
        return session.title;
      },
      onElevation: async (request) => {
        if (effectiveConfig.permissionMode === "deny") return false;
        if (effectiveConfig.permissionMode === "allow") return true;
        const { wait } = requestElevation({
          sessionKey: chat.key,
          path: request.path,
          action: request.action,
        });
        await sendChatReply(
          current, chat,
          `🔐 The agent needs access outside the workspace:\n${truncate(request.path, 700)}\n(${request.action})\nReply /approve or /deny — only the owner can decide.`,
        );
        return await wait;
      },
    });
  } catch (error) {
    finalText = `The turn failed: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    current.turns.delete(chat.key);
    current.turnSessions.delete(chat.key);
    current.hooks?.onTurnState?.(session.id, false);
  }
  // A web message may land just after the agent's last steering check. Keep it
  // in the conversation so it survives this turn and reaches the next one.
  for (const message of current.hooks?.takeSteering?.(session.id) ?? []) {
    session.messages.push(message);
  }
  // Persist the conversation so the session survives restarts and shows up in
  // the web sidebar. Plain-text turns are otherwise only in memory.
  current.sessions.save(session);
  current.notify?.(session);
  // An interrupted turn stays silent: the message that interrupted it starts
  // its own turn and replies instead.
  if (controller.signal.aborted) {
    current.log("turn aborted; skipping reply");
    return;
  }
  // `<silent>` as the whole reply ends the turn without sending anything, when
  // the chat has the key enabled. The tag itself never reaches QQ.
  const wantsSilent = SILENT_TAG_TEST.test(finalText);
  const replyBody = finalText.replace(SILENT_TAG, "").trim();
  if (wantsSilent && silentEnabled && !replyBody) {
    current.log("turn ended with <silent>; no reply sent");
    return;
  }
  // QQ renders markdown for group and C2C chats, so the reply goes out as
  // `msg_type: 2` markdown messages (blank line = new message), with a plain
  // text fallback inside `postMessage` if the bot or client rejects markdown.
  // In a group, the agent's `@userN` becomes a real QQ mention; the plain
  // fallback says the member's name instead.
  const replyText = replyBody || "(no reply)";
  const names = new Map<string, string>();
  for (const message of session.messages) {
    if (message.qqSender && message.qqSenderName) names.set(message.qqSender, message.qqSenderName);
  }
  const users = session.qqUsers ?? [];
  const messages = splitMarkdownReply(replyText).map((content) => {
    if (chat.target.kind !== "group") return { content, markdown: true };
    const { markdown, plain } = renderReplyMentions(content, users, (openid) => names.get(openid) ?? "");
    return { content: markdown, plain, markdown: true };
  });
  await sendChatReply(current, chat, replyText, messages);
}
