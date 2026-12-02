import { adapterFor } from "./providers/index.ts";
import type { SessionStore } from "./storage.ts";
import type {
  ChatMessage,
  CompactionInfo,
  MessagePart,
  ProviderConfig,
  ProviderRequest,
  StoredSession,
  ToolResultPart,
  ToolSpec,
} from "./types.ts";
import { errorMessage } from "./util.ts";

const CHARS_PER_TOKEN = 3.5;
const IMAGE_TOKENS = 1_200;

/**
 * Proactive compaction needs a context window; when the provider does not
 * report one, this generous default avoids compacting healthy long chats.
 * A real overflow error still triggers compaction (see `roundsUp` below).
 */
const DEFAULT_CONTEXT_WINDOW = 128_000;

/** When recovering from an unknown overflow, assume a small window. */
const RECOVERY_CONTEXT_WINDOW = 12_000;

const TRIGGER_RATIO = 0.75;
const KEEP_RATIO = 0.3;
const MIN_KEEP_TOKENS = 512;
const SUMMARY_INPUT_TOKENS = 16_000;
const MIN_SUMMARY_CHARS = 1_200;
const MAX_SUMMARY_CHARS = 6_000;
const MAX_TRANSCRIPT_CHARS = 60_000;
const MAX_MESSAGE_CHARS = 3_000;

function messageHasContent(message: ChatMessage): boolean {
  return message.parts.some((part) => {
    if (part.type === "text") return Boolean(part.text.trim());
    if (part.type === "image") return true;
    if (part.type === "tool_call") return true;
    if (part.type === "tool_result") return true;
    return part.type === "search";
  });
}

/**
 * Keep provider histories valid after an aborted or failed step: only retain
 * tool calls that have a matching tool result, and only retain tool results
 * that belong to a retained call.
 */
export function sanitizeHistory(messages: ChatMessage[]): ChatMessage[] {
  const resultIds = new Set<string>();
  for (const message of messages) {
    if (message.role !== "tool") continue;
    for (const part of message.parts) {
      if (part.type === "tool_result") resultIds.add(part.id);
    }
  }
  const callIds = new Set<string>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.parts) {
      if (part.type === "tool_call" && resultIds.has(part.id)) callIds.add(part.id);
    }
  }
  const cleaned: ChatMessage[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      if (messageHasContent(message)) cleaned.push(message);
      continue;
    }
    if (message.role === "assistant") {
      const parts = message.parts.filter((part) => {
        if (part.type === "tool_call") return callIds.has(part.id);
        if (part.type === "search") return false;
        return true;
      });
      if (parts.length === 0) continue;
      if (parts.every((part) => part.type === "reasoning")) continue;
      cleaned.push({ ...message, parts });
      continue;
    }
    if (message.role === "tool") {
      const parts = message.parts.filter(
        (part): part is ToolResultPart => part.type === "tool_result" && callIds.has(part.id),
      );
      if (parts.length === 0) continue;
      cleaned.push({ ...message, parts });
    }
  }
  return cleaned;
}

function partChars(part: MessagePart): number {
  switch (part.type) {
    case "text":
      return part.text.length;
    case "reasoning":
      return part.redactedData ? 64 : part.text.length;
    case "tool_call":
      return part.name.length + JSON.stringify(part.args ?? {}).length;
    case "tool_result": {
      let chars = part.name.length + part.content.length;
      for (const image of part.images ?? []) chars += image.mediaId.length;
      return chars;
    }
    case "search": {
      let chars = part.query.length;
      for (const result of part.results ?? []) {
        chars += result.title.length + result.url.length + (result.snippet?.length ?? 0);
      }
      return chars;
    }
    default:
      return 0;
  }
}

function messageTokens(message: ChatMessage): number {
  let chars = 0;
  let images = 0;
  for (const part of message.parts) {
    if (part.type === "image") images += 1;
    else if (part.type === "tool_result" && part.images) images += part.images.length;
    chars += partChars(part);
  }
  return Math.ceil(chars / CHARS_PER_TOKEN) + images * IMAGE_TOKENS + 4;
}

/** Rough token estimate for a history plus extra prompt text (system, tools). */
export function estimateHistoryTokens(messages: ChatMessage[], overheadChars = 0): number {
  let tokens = 0;
  for (const message of messages) tokens += messageTokens(message);
  if (overheadChars > 0) tokens += Math.ceil(overheadChars / CHARS_PER_TOKEN);
  return tokens;
}

export function contextWindowFor(
  provider: ProviderConfig,
  model: string,
): number | undefined {
  const target = model.replace(/^models\//, "").toLowerCase();
  for (const entry of provider.models ?? []) {
    if (entry.id.replace(/^models\//, "").toLowerCase() !== target) continue;
    if (entry.contextWindow && entry.contextWindow > 0) return entry.contextWindow;
  }
  return undefined;
}

export function summaryMessageText(summary: string): string {
  return [
    "Summary of the earlier conversation (compacted because of the context window):",
    "",
    summary.trim(),
    "",
    "Continue from the most recent messages below.",
  ].join("\n");
}

function validCompaction(session: StoredSession): CompactionInfo | null {
  const compaction = session.compaction;
  if (!compaction || typeof compaction !== "object") return null;
  if (typeof compaction.summary !== "string" || !compaction.summary.trim()) return null;
  if (typeof compaction.throughMessageId !== "string") return null;
  return compaction;
}

/**
 * Build the provider history: the rolling summary (when present) followed by
 * the messages after the last compacted one.
 */
export function buildHistory(session: StoredSession): ChatMessage[] {
  const compaction = validCompaction(session);
  if (!compaction) return sanitizeHistory(session.messages);
  const index = session.messages.findIndex(
    (message) => message.id === compaction.throughMessageId,
  );
  if (index < 0) return sanitizeHistory(session.messages);
  const summary: ChatMessage = {
    id: "context-summary",
    role: "user",
    parts: [{ type: "text", text: summaryMessageText(compaction.summary) }],
    createdAt: compaction.createdAt,
  };
  return sanitizeHistory([summary, ...session.messages.slice(index + 1)]);
}

export interface CompactionPlan {
  /** Index of the first message that stays verbatim. */
  cutoff: number;
  /** Messages folded into the summary. */
  older: ChatMessage[];
  throughMessageId: string;
}

/**
 * Pick a cutoff at a user message so the kept tail starts cleanly and tool
 * calls stay paired with their results. Always keeps the newest user message.
 */
export function planCompaction(
  messages: ChatMessage[],
  keepTokens: number,
  afterIndex = -1,
): CompactionPlan | null {
  const candidates: number[] = [];
  for (let index = afterIndex + 1; index < messages.length; index += 1) {
    if (messages[index]!.role === "user") candidates.push(index);
  }
  if (candidates.length === 0) return null;

  const suffix: number[] = new Array(messages.length + 1).fill(0);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    suffix[index] = suffix[index + 1]! + messageTokens(messages[index]!);
  }

  let cutoff = candidates[candidates.length - 1]!;
  for (let cursor = candidates.length - 2; cursor >= 0; cursor -= 1) {
    const index = candidates[cursor]!;
    if (suffix[index]! <= keepTokens) cutoff = index;
    else break;
  }
  if (cutoff <= afterIndex + 1) return null;
  return {
    cutoff,
    older: messages.slice(afterIndex + 1, cutoff),
    throughMessageId: messages[cutoff - 1]!.id,
  };
}

const OVERFLOW_PATTERNS: RegExp[] = [
  /context (?:length|window|size)/i,
  /context is full/i,
  /maximum context/i,
  /prompt is too long/i,
  /input (?:length|is too long)/i,
  /too many tokens/i,
  /exceed(?:s|ed)? (?:the )?(?:maximum|available) (?:number of )?tokens/i,
  /exceeds? (?:the )?available context/i,
  /reduce (?:the )?(?:length|number of tokens|context)/i,
  // A gateway may reject an oversized prompt by body size before any token
  // accounting happens (DeepSeek: HTTP 413 "Failed to buffer the request
  // body: length limit exceeded"). Compacting the history is the remedy.
  /payload too large/i,
  /request (?:body|entity) too large/i,
  /failed to buffer (?:the )?request body/i,
  /request body[^.]*length limit exceeded/i,
  /http 413\b/i,
];

/** Does this provider error mean the prompt no longer fits the window? */
export function isContextOverflowError(message: string): boolean {
  return OVERFLOW_PATTERNS.some((pattern) => pattern.test(message));
}

/** Pull a token limit out of common overflow error messages. */
export function contextLimitFromError(message: string): number | undefined {
  const patterns: RegExp[] = [
    /maximum context (?:length|window|size)(?:\s+(?:of|is))?\s*[:=]?\s*([\d,]+)/i,
    /context (?:length|window|size)(?:\s+(?:of|is))?\s*[:=]?\s*([\d,]+)/i,
    /tokens?\s*>\s*([\d,]+)/i,
    /maximum number of tokens(?:\s+allowed)?\s*[:(]?\s*([\d,]+)/i,
    /num_ctx\s*[:=]\s*([\d,]+)/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(message);
    if (!match) continue;
    const value = Number(match[1]!.replace(/,/g, ""));
    if (Number.isFinite(value) && value >= 512 && value <= 10_000_000) {
      return Math.round(value);
    }
  }
  return undefined;
}

function lastUserIndex(messages: ChatMessage[], from: number): number | undefined {
  for (let index = messages.length - 1; index >= from; index -= 1) {
    if (messages[index]!.role === "user") return index;
  }
  return undefined;
}

function roleLabel(role: ChatMessage["role"]): string {
  return role === "assistant" ? "Assistant" : role === "user" ? "User" : "Tool";
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function formatMessage(message: ChatMessage): string {
  const bits: string[] = [];
  for (const part of message.parts) {
    if (part.type === "text") {
      const text = part.text.trim();
      if (text) bits.push(text);
    } else if (part.type === "reasoning") {
      const text = part.text.trim();
      if (text) bits.push(`(reasoning) ${text}`);
    } else if (part.type === "tool_call") {
      bits.push(`(called ${part.name} with ${truncate(JSON.stringify(part.args ?? {}), 400)})`);
    } else if (part.type === "tool_result") {
      const label = part.isError ? "error" : "result";
      bits.push(`(${part.name} ${label}) ${part.content.trim() || "(empty)"}`);
    } else if (part.type === "search") {
      const results =
        part.results?.map((result) => `${result.title} ${result.url}`).join("; ") ?? "";
      bits.push(`(searched ${part.query}${results ? `: ${results}` : ""})`);
    } else if (part.type === "image") {
      bits.push("(image attached)");
    }
  }
  const text = bits.filter(Boolean).join("\n");
  if (!text) return "";
  return `${roleLabel(message.role)}:\n${truncate(text, MAX_MESSAGE_CHARS)}`;
}

/** Build a bounded transcript, preferring the most recent older messages. */
function buildTranscript(messages: ChatMessage[], budgetChars: number): string {
  const blocks: string[] = [];
  let used = 0;
  let omitted = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const block = formatMessage(messages[index]!);
    if (!block) continue;
    if (used + block.length > budgetChars) {
      omitted = index + 1;
      break;
    }
    blocks.unshift(block);
    used += block.length + 2;
  }
  if (blocks.length === 0) return "";
  const prefix = omitted > 0 ? `(${omitted} earlier messages omitted)\n\n` : "";
  return prefix + blocks.join("\n\n");
}

const SUMMARY_SYSTEM =
  "You compress conversations between a user and a local coding agent so the agent can keep working with limited context. Write only the summary, with no preamble.";

const SUMMARY_INSTRUCTIONS = [
  "Summarize the transcript below so the agent can continue the conversation.",
  "Preserve:",
  "- the user's goals, preferences, and constraints",
  "- decisions made and alternatives rejected",
  "- files, folders, commands, and error messages mentioned",
  "- code changes and their verified results",
  "- unfinished tasks and the next step",
  "Keep exact names, paths, numbers, and error text. Do not add advice or commentary. Use terse bullets and short sections. Aim for under 600 words.",
].join("\n");

/** Progress while the compacted summary is being written. */
export type CompactionStreamEvent =
  /** A summary attempt starts; `start` restarts the text after a retry. */
  | { type: "start"; tokensBefore: number; messageCount: number }
  | { type: "delta"; text: string };

async function summarize(
  prompt: string,
  provider: ProviderConfig,
  model: string,
  signal: AbortSignal,
  onEvent?: (event: CompactionStreamEvent) => void,
): Promise<string> {
  const message: ChatMessage = {
    id: "compaction-request",
    role: "user",
    parts: [{ type: "text", text: prompt }],
    createdAt: Date.now(),
  };
  const request: ProviderRequest = {
    provider,
    model,
    system: SUMMARY_SYSTEM,
    messages: [message],
    tools: [],
    nativeSearch: false,
    loadImage: async () => {
      throw new Error("Images cannot be loaded while compacting.");
    },
    signal,
  };
  let text = "";
  for await (const event of adapterFor(provider)(request)) {
    if (event.type !== "text") continue;
    text += event.text;
    onEvent?.({ type: "delta", text: event.text });
    if (text.length >= MAX_SUMMARY_CHARS + 2_000) break;
  }
  return text.trim();
}

export interface CompactOptions {
  session: StoredSession;
  provider: ProviderConfig;
  model: string;
  system: string;
  tools: ToolSpec[];
  signal: AbortSignal;
  sessions: SessionStore;
  /** Compact even when the estimate is under the trigger threshold. */
  force?: boolean;
  /** Context window in tokens, when it was inferred from an error. */
  window?: number;
  /** Stream the summary as the provider writes it. */
  onEvent?: (event: CompactionStreamEvent) => void;
}

export interface CompactOutcome {
  summary: string;
  throughMessageId: string;
  tokensBefore: number;
  tokensAfter: number;
}

/**
 * Summarize older messages when the conversation approaches the model's
 * context window (or when `force` is set after a provider overflow error).
 * The full message history is kept for the UI; only the provider payload uses
 * the summary.
 */
export async function compactSession(
  options: CompactOptions,
): Promise<CompactOutcome | null> {
  const { session, provider, model, system, tools, signal } = options;
  const history = buildHistory(session);
  const overheadChars =
    system.length + (tools.length > 0 ? JSON.stringify(tools).length : 0);
  const tokensBefore = estimateHistoryTokens(history, overheadChars);

  const knownWindow = options.window ?? contextWindowFor(provider, model);
  const window =
    knownWindow ?? (options.force ? RECOVERY_CONTEXT_WINDOW : DEFAULT_CONTEXT_WINDOW);
  if (!options.force && tokensBefore <= Math.floor(window * TRIGGER_RATIO)) return null;

  const compaction = validCompaction(session);
  let afterIndex = -1;
  let previousSummary = "";
  if (compaction) {
    const index = session.messages.findIndex(
      (message) => message.id === compaction.throughMessageId,
    );
    if (index >= 0) {
      afterIndex = index;
      previousSummary = compaction.summary;
    }
  }

  const previousTokens = previousSummary
    ? Math.ceil(previousSummary.length / CHARS_PER_TOKEN)
    : 0;
  const keepTokens = Math.max(
    MIN_KEEP_TOKENS,
    Math.floor(window * KEEP_RATIO) - previousTokens,
  );
  let plan = planCompaction(session.messages, keepTokens, afterIndex);
  if (options.force) {
    // The provider already rejected the request, so summarize everything
    // before the newest user turn even if the estimate says it would fit.
    const lastUser = lastUserIndex(session.messages, afterIndex + 1);
    if (lastUser !== undefined && lastUser > afterIndex + 1) {
      plan = {
        cutoff: lastUser,
        older: session.messages.slice(afterIndex + 1, lastUser),
        throughMessageId: session.messages[lastUser - 1]!.id,
      };
    }
  }
  if (!plan) return null;

  const inputTokens = Math.min(
    SUMMARY_INPUT_TOKENS,
    Math.max(2_000, Math.floor(window * 0.4)),
  );
  let budgetChars = Math.min(
    MAX_TRANSCRIPT_CHARS,
    Math.max(4_000, Math.floor(inputTokens * CHARS_PER_TOKEN)),
  );

  let summary = "";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const transcript = buildTranscript(plan.older, budgetChars);
    if (!transcript.trim()) return null;
    const promptParts = [SUMMARY_INSTRUCTIONS];
    if (previousSummary) {
      promptParts.push(
        "",
        "Summary so far (carry it forward and keep it accurate):",
        previousSummary,
      );
    }
    promptParts.push("", "New transcript to merge into the summary:", transcript);
    // A retry starts from scratch, so `start` also tells a live view to
    // discard the partial text from the failed attempt.
    options.onEvent?.({
      type: "start",
      tokensBefore,
      messageCount: plan.older.length,
    });
    try {
      summary = await summarize(
        promptParts.join("\n"),
        provider,
        model,
        signal,
        options.onEvent,
      );
      break;
    } catch (error) {
      const overflow = isContextOverflowError(errorMessage(error));
      if (attempt === 0 && overflow && budgetChars > 4_000) {
        budgetChars = Math.floor(budgetChars / 2);
        continue;
      }
      throw error;
    }
  }

  if (!summary.trim()) return null;
  const summaryCap = Math.min(
    MAX_SUMMARY_CHARS,
    Math.max(MIN_SUMMARY_CHARS, Math.floor(window * 0.2 * CHARS_PER_TOKEN)),
  );
  summary = truncate(summary, summaryCap).trim();

  const createdAt = Date.now();
  const summaryMessage: ChatMessage = {
    id: "context-summary",
    role: "user",
    parts: [{ type: "text", text: summaryMessageText(summary) }],
    createdAt,
  };
  const tail = sanitizeHistory(session.messages.slice(plan.cutoff));
  const tokensAfter = estimateHistoryTokens([summaryMessage, ...tail], overheadChars);
  if (tokensAfter >= tokensBefore) return null;

  const info: CompactionInfo = {
    summary,
    throughMessageId: plan.throughMessageId,
    createdAt,
    tokensBefore,
    tokensAfter,
  };
  session.compaction = info;
  try {
    options.sessions.save(session);
  } catch {
    // Keep the in-memory compaction even if the session cannot be written.
  }
  return {
    summary,
    throughMessageId: info.throughMessageId,
    tokensBefore,
    tokensAfter,
  };
}
