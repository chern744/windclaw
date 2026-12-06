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
 * session history provides the context the gateway does not. Sessions keep
 * the default workspace; anything outside it goes through an owner-gated
 * elevation request (/approve, /deny).
 */
import fs from "node:fs";
import path from "node:path";
import { randomId, sleep, truncate } from "./util.ts";
import { windclawHome } from "./config.ts";
import { runAgent, type AgentEvent } from "./agent.ts";
import { MediaStore, SessionStore, titleFromText } from "./storage.ts";
import { answerAsk } from "./asks.ts";
import {
  cancelElevationsForSession,
  grantRootForPath,
  pendingElevationForSession,
  requestElevation,
  resolveElevation,
} from "./elevations.ts";
import type { AppConfig, ChatMessage, ImagePart, MessagePart, StoredSession } from "./types.ts";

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

/* ---------- pure helpers (exported for tests) ---------- */

/** Strip the leading @-mention from group message content. */
export function stripMention(content: string, botName = ""): string {
  let text = content ?? "";
  // Official payloads may carry "<@!bot>" style markers or a plain "@Name".
  text = text.replace(/<@!?[^>]{1,64}>\s*/g, "");
  if (botName) {
    const escaped = botName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    text = text.replace(new RegExp(`^\\s*@${escaped}\\s*`), "");
  } else {
    text = text.replace(/^\s*@[^\s]{1,40}\s*/, "");
  }
  return text.trim();
}

/**
 * Whether a group message actually @-mentions this bot. Full-mode payloads
 * list mentioned users in `mentions`, flagging the bot with `is_you`; content
 * markers alone are unreliable because a quote also carries the quoted
 * author's `<@openid>` mention.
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
      return text ? (JSON.parse(text) as Record<string, unknown>) : {};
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

async function sendReply(
  tokenManager: QqTokenManager,
  target: QqReplyTarget,
  text: string,
  msgId?: string,
  startSeq = 1,
): Promise<void> {
  const chunks = chunkReply(text);
  for (let index = 0; index < chunks.length; index += 1) {
    const body: Record<string, unknown> = {
      content: chunks[index]!,
      msg_type: 0,
      msg_seq: startSeq + index,
    };
    if (msgId) body.msg_id = msgId;
    const url =
      target.kind === "group"
        ? `/v2/groups/${encodeURIComponent(target.id)}/messages`
        : `/v2/users/${encodeURIComponent(target.id)}/messages`;
    try {
      await qqRest(tokenManager, "POST", url, body);
    } catch (error) {
      // The passive-reply window tied to msg_id may have expired; fall back
      // to one active send before giving up.
      if (msgId) {
        await qqRest(tokenManager, "POST", url, {
          content: chunks[index]!,
          msg_type: 0,
          msg_seq: startSeq + index,
        });
      } else {
        throw error;
      }
    }
    await sleep(REPLY_SPACING_MS);
  }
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
}

/** An unmentioned group message kept as context for the next @mention. */
interface HistoryEntry {
  sender: string;
  name: string;
  text: string;
  at: number;
  images: QqAttachment[];
}

const HISTORY_LIMIT = 40;
const HISTORY_MAX_CHARS = 6_000;

interface ChatInfo {
  key: string;
  target: QqReplyTarget;
  msgId: string;
  sender: string;
  /** QQ nickname of the sender, when the payload carries one. */
  senderName: string;
  /** Image attachments carried by the message itself. */
  attachments: QqAttachment[];
  /** The message being quoted/replied to, if QQ supplies an id. */
  quotedMessageId?: string;
  /** Quoted content QQ embeds in `msg_elements` (type 102/103). */
  quotedText?: string;
  quotedImages: QqAttachment[];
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

async function sendChatReply(current: QqBotState, chat: ChatInfo, text: string): Promise<void> {
  await sendReply(current.tokenManager, chat.target, text, chat.msgId, nextSeq(current, chat.key));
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
  const stripped = stripMention(rawContent, "Windclaw");
  const addressed = botAddressed(d);
  const quote = extractQuote(d);
  const ownImages = extractImageAttachments(d.attachments);
  for (const embedded of extractEmbeddedImages(d.msg_elements)) {
    if (
      ownImages.length < 6 &&
      !ownImages.some((existing) => existing.url === embedded.url) &&
      !quote.images.some((existing) => existing.url === embedded.url)
    ) {
      ownImages.push(embedded);
    }
  }
  const key = chatKeyFor(isGroup ? "group" : "c2c", chatId);
  // Group bots answer only when addressed. Unmentioned messages are not
  // dropped: they become the history attached to the next @mention.
  if (isGroup && t === "GROUP_MESSAGE_CREATE" && !addressed) {
    const buffered = recordHistory(current, key, {
      sender,
      name: senderName,
      text: stripped,
      at: Date.now(),
      images: ownImages,
    });
    current.log(`history +1 (${buffered} buffered)`);
    return;
  }
  const chat: ChatInfo = {
    key,
    target: { kind: isGroup ? "group" : "c2c", id: chatId },
    msgId: String(d.id ?? ""),
    sender,
    senderName,
    attachments: ownImages,
    quotedMessageId:
      String((d.message_reference as { message_id?: unknown } | undefined)?.message_id ?? "") ||
      quote.referenceId ||
      undefined,
    quotedText: quote.text || undefined,
    quotedImages: quote.images,
  };
  current.log(
    `message ${t}: addressed=${addressed} sender=${chat.senderName || "(no name)"}(${chat.sender}) images=${chat.attachments.length} quoteText=${quote.text.length}ch quoteImages=${quote.images.length} reference=${chat.quotedMessageId ?? "none"}`,
  );
  await handleMessage(current, chat, stripped);
}

/**
 * Extract quoted content. QQ does not send `message_reference`; a quote is a
 * `msg_elements` entry of `message_type` 103 (引用消息) or 102 (聊天记录), or the
 * whole message when its top-level `message_type` is 103. Elements nest, so
 * walk them recursively; any attachments there are quoted images. The quoted
 * message's id, when present, lives in `message_scene.ext` as `ref_msg_idx=…`.
 */
export function extractQuote(d: Record<string, unknown>): {
  text: string;
  images: QqAttachment[];
  referenceId?: string;
} {
  const images: QqAttachment[] = [];
  const blocks: string[] = [];
  const walk = (raw: unknown, inside: boolean, depth: number): void => {
    if (!Array.isArray(raw) || depth > 6) return;
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const element = item as Record<string, unknown>;
      const type = Number(element.message_type ?? 0);
      // Plain top-level elements mirror `content`; only quoted ones add text.
      const quoted = inside || type === 102 || type === 103;
      if (quoted) {
        const text = typeof element.content === "string" ? element.content.trim() : "";
        if (text) blocks.push(text);
        for (const attachment of readImageAttachments(element.attachments)) {
          if (!images.some((existing) => existing.url === attachment.url)) images.push(attachment);
        }
      }
      walk(element.msg_elements, quoted, depth + 1);
    }
  };
  walk(d.msg_elements, Number(d.message_type) === 102 || Number(d.message_type) === 103, 0);

  let referenceId = "";
  const scene = d.message_scene as { ext?: unknown } | undefined;
  const ext = Array.isArray(scene?.ext) ? scene.ext : [];
  for (const line of ext) {
    const match = /^ref_msg_idx=(.+)$/.exec(String(line).trim());
    if (match) referenceId = match[1]!.trim();
  }
  return { text: blocks.join("\n").trim(), images: images.slice(0, 6), referenceId: referenceId || undefined };
}

/** Image attachments on a QQ message (capped like the web UI's six). */
function extractImageAttachments(raw: unknown): QqAttachment[] {
  return readImageAttachments(raw).slice(0, 6);
}

/** Images embedded anywhere in `msg_elements` (plain rich messages included). */
export function extractEmbeddedImages(raw: unknown): QqAttachment[] {
  const found: QqAttachment[] = [];
  const walk = (list: unknown, depth: number): void => {
    if (!Array.isArray(list) || depth > 6) return;
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const element = item as Record<string, unknown>;
      for (const attachment of readImageAttachments(element.attachments)) {
        if (found.length < 6 && !found.some((existing) => existing.url === attachment.url)) {
          found.push(attachment);
        }
      }
      walk(element.msg_elements, depth + 1);
    }
  };
  walk(raw, 0);
  return found;
}

function readImageAttachments(raw: unknown): QqAttachment[] {
  if (!Array.isArray(raw)) return [];
  const found: QqAttachment[] = [];
  for (const item of raw) {
    if (found.length >= 6) break;
    const record = item && typeof item === "object" ? (item as Record<string, unknown>) : null;
    if (!record) continue;
    // Top-level attachments use `contentType`; msg_elements use `content_type`.
    const contentType = String(record.content_type ?? record.contentType ?? "").toLowerCase();
    const url = typeof record.url === "string" ? record.url.trim() : "";
    if (!url || !contentType.startsWith("image/")) continue;
    found.push({
      contentType,
      url,
      filename: typeof record.filename === "string" ? record.filename.slice(0, 120) : "image",
    });
  }
  return found;
}

/* ---------- group history + quote attribution ---------- */

/** Keep the last unmentioned messages, bounded by count and total length. */
function recordHistory(current: QqBotState, key: string, entry: HistoryEntry): number {
  const list = current.history.get(key) ?? [];
  if (!entry.text && entry.images.length === 0) return list.length;
  list.push(entry);
  while (list.length > HISTORY_LIMIT) list.shift();
  let chars = list.reduce((total, item) => total + item.text.length, 0);
  while (list.length > 1 && chars > HISTORY_MAX_CHARS) chars -= list.shift()!.text.length;
  current.history.set(key, list);
  return list.length;
}

function historyLine(entry: HistoryEntry, alias: string): string {
  const sender = senderLabel(alias, entry.name);
  const body = entry.text || (entry.images.length > 0 ? "(image)" : "");
  return `${sender ? `${sender} ` : ""}${truncate(body, 800)}`;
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
  for (let i = 0; i < 3; i += 1) {
    const next = value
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
 * Download an image attachment. The gateway hands out signed CDN links that
 * work bare; retry once with the bot token in case the link requires it.
 */
async function downloadQqImage(
  tokenManager: QqTokenManager,
  url: string,
): Promise<{ buffer: Buffer; mime: string }> {
  const fetchOnce = async (withAuth: boolean) => {
    const headers: Record<string, string> = {};
    if (withAuth) headers.Authorization = `QQBot ${await tokenManager.getToken()}`;
    return fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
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

  // A mention may carry only a quote or an image; those still deserve a turn.
  if (!text && !chat.quotedText && chat.quotedImages.length === 0 && chat.attachments.length === 0) return;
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

  // Inbound images: the message's own attachments plus any images QQ embedded
  // in the quoted elements.
  const imageParts: ImagePart[] = [];
  const notes: string[] = [];
  const attachmentsToLoad = [...chat.attachments, ...chat.quotedImages];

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
    current.log(`quote resolved from session history: ${chat.quotedMessageId ?? "(text match)"}`);
  }

  for (const attachment of attachmentsToLoad) {
    try {
      const { buffer, mime } = await downloadQqImage(current.tokenManager, attachment.url);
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

  const quoteBody = quotedText ? truncate(quotedText, 4_000) : "";
  const quotedFrom = senderLabel(userAlias(session, quotedSender), quotedSenderName);
  const quotedBlock = quoteBody
    ? `[Quoted message]\n${quotedFrom ? `${quotedFrom} ` : ""}${quoteBody}\n[Quoted message ends]\n`
    : "";
  const historyBlock =
    historyEntries.length > 0
      ? `[History messages]\n${historyEntries
          .map((entry) => historyLine(entry, userAlias(session, entry.sender)))
          .join("\n")}\n[History messages end]\n`
      : "";
  current.log(
    `turn context: history=${historyEntries.length} quote=${quoteBody ? (quotedSender ? "attributed" : "unattributed") : "none"}`,
  );

  // Record the QQ message as the user turn, mirroring the web server, so the
  // session history carries the full conversation for later requests. The
  // sender's alias and QQ name ride along so the agent knows who it is
  // talking to; the openid itself stays in the message metadata.
  const senderTag = senderLabel(userAlias(session, chat.sender), chat.senderName);
  const textWithNotes = `${historyBlock}${quotedBlock}${senderTag ? `${senderTag} ` : ""}${text}${notes.length > 0 ? `\n${notes.join("\n")}` : ""}`;
  session.messages.push({
    id: randomId(8),
    role: "user",
    qqMessageId: chat.msgId || undefined,
    qqSender: chat.sender || undefined,
    qqSenderName: chat.senderName || undefined,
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
        shellTimeoutSeconds: a.shellTimeoutSeconds,
        systemIdentity: a.systemIdentity ?? config.systemIdentity,
        systemPromptExtra: a.systemPromptExtra ?? config.systemPromptExtra,
      }
    : config;
  try {
    await runAgent({
      session,
      config: effectiveConfig,
      provider,
      model,
      workspace: session.workspace || config.workspace || process.cwd(),
      readOnly: false,
      sessions: current.sessions,
      media: current.media,
      emit,
      signal: controller.signal,
      extraRoots: grantedRoots,
      takeSteering: () => current.hooks?.takeSteering?.(session.id) ?? [],
      renameSession: (title) => {
        session.title = titleFromText(title);
        current.sessions.save(session);
        current.notify?.(session);
        return session.title;
      },
      onElevation: async (request) => {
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
  await sendChatReply(current, chat, finalText || "(no reply)");
}
