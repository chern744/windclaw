import os from "node:os";
import { createTools, findTool, summarizeToolInput, toolSpecs } from "./tools.ts";
import {
  buildHistory,
  compactSession,
  contextLimitFromError,
  contextWindowFor,
  isContextOverflowError,
  type CompactOutcome,
  type CompactionStreamEvent,
} from "./compact.ts";
import { adapterFor, nativeSearchEnabled, visionEnabled } from "./providers/index.ts";
import { ensureFileId, filesApiStyle } from "./files.ts";
import {
  errorMessage,
  isAbortError,
  randomId,
} from "./util.ts";
import type { SessionStore, MediaStore, FileStore } from "./storage.ts";
import type {
  AppConfig,
  ChatMessage,
  FileDelivery,
  FileRef,
  ImageRef,
  MessagePart,
  ProviderConfig,
  ProviderResult,
  SearchPart,
  SearchResult,
  StoredSession,
  ToolResultPart,
  Usage,
} from "./types.ts";

export type AgentEvent =
  | { type: "delta"; stepId: string; text: string }
  | { type: "reasoning"; stepId: string; text: string }
  | { type: "search"; stepId: string; query: string; results?: SearchResult[] }
  | { type: "usage"; stepId: string; usage: Usage }
  | { type: "notice"; message: string }
  | {
      type: "compaction";
      phase: "start";
      tokensBefore: number;
      messageCount: number;
    }
  | { type: "compaction"; phase: "delta"; text: string }
  | { type: "compaction"; phase: "end"; status: "compacted" | "skipped" | "failed" }
  | {
      type: "compacted";
      summary: string;
      throughMessageId: string;
      tokensBefore: number;
      tokensAfter: number;
    }
  | { type: "assistant"; message: ChatMessage }
  | { type: "elevation"; id: string; path: string; action: string; callId?: string }
  | {
      type: "tool_args";
      stepId: string;
      callId?: string;
      index: number;
      name?: string;
      args: Record<string, unknown>;
    }
  | { type: "tool_start"; callId: string; name: string; args: unknown; title: string; streaming?: boolean }
  | {
      type: "tool_end";
      callId: string;
      name: string;
      isError: boolean;
      summary?: string;
      content: string;
      display?: string;
      images?: ImageRef[];
      files?: FileRef[];
      streaming?: boolean;
    }
  | { type: "tool_output"; callId: string; name: string; chunk: string }
  | { type: "tool_message"; message: ChatMessage }
  | { type: "user"; message: ChatMessage }
  | { type: "error"; message: string };

export interface RunAgentOptions {
  session: StoredSession;
  config: AppConfig;
  provider: ProviderConfig;
  model: string;
  workspace: string;
  readOnly: boolean;
  sessions: SessionStore;
  media: MediaStore;
  /** Store for files the agent sends for display; defaults beside the media store. */
  files?: FileStore;
  /**
   * Upload a file the agent sent to the chat surface this turn belongs to
   * (QQ). Absent for web turns, where the download card is the delivery.
   */
  deliverFile?: FileDelivery;
  emit: (event: AgentEvent) => void;
  signal: AbortSignal;
  /** Extra directories granted for this session (QQ elevation). */
  extraRoots?: string[];
  /** User approval hook for access outside the workspace (QQ or web). */
  onElevation?: (request: { path: string; action: string; callId?: string }) => Promise<boolean>;
  /** Rename the current conversation; returns the title that was stored. */
  renameSession?: (title: string) => string;
  /**
   * Take user messages typed while this run is active. The agent calls this at
   * step boundaries — never in the middle of a provider request or between an
   * assistant tool call and its result — so the messages join the next
   * request in a valid position. Returns and clears whatever is waiting.
   */
  takeSteering?: () => ChatMessage[];
  /** Compact the history now instead of starting a model turn. */
  compactOnly?: boolean;
}

export interface RunAgentResult {
  usage: Usage;
  stopped: boolean;
  error?: string;
}

function addUsage(total: Usage, usage: Usage | undefined): void {
  if (!usage) return;
  if (typeof usage.input === "number") total.input = (total.input ?? 0) + usage.input;
  if (typeof usage.output === "number") total.output = (total.output ?? 0) + usage.output;
}

function messageHasContent(message: ChatMessage): boolean {
  return message.parts.some((part) => {
    if (part.type === "text") return Boolean(part.text.trim());
    if (part.type === "image") return true;
    if (part.type === "tool_call") return true;
    if (part.type === "tool_result") return true;
    return part.type === "search";
  });
}

/** Local wall-clock time of the machine running the agent (the user's timezone). */
/**
 * Format a stored timestamp in the server's local timezone. Callers pass the
 * message's own createdAt; never default this to the current clock, because
 * the stamp goes into the provider prefix that caching depends on.
 */
function localTimestamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const abs = Math.abs(offset);
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    ` ${pad(date.getHours())}:${pad(date.getMinutes())}` +
    ` (UTC${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)})`
  );
}

/**
 * Tag every user message with the local time it was sent for the provider
 * payload only. The tag comes from the message's stored `createdAt`, never
 * from the current clock: providers cache prompts by exact prefix, so a
 * moving timestamp would invalidate everything after it on each step and
 * each later turn. The stored messages stay untouched, so the UI keeps
 * showing the text as typed.
 *
 * The synthetic compaction summary is not a user message and is left alone.
 */
function stampUserMessages(history: ChatMessage[]): void {
  for (let index = 0; index < history.length; index += 1) {
    const message = history[index]!;
    if (message.role !== "user" || message.id === "context-summary") continue;
    history[index] = {
      ...message,
      parts: [
        ...message.parts,
        { type: "text", text: `[Sent: ${localTimestamp(new Date(message.createdAt))}]` },
      ],
    };
  }
}

function buildSystemPrompt(options: RunAgentOptions, toolNames: string[], nativeSearch: boolean): string {
  const writeAllowed = options.config.allowWrite && !options.readOnly;
  // The first line is the agent's identity; a custom one replaces the default.
  const identity =
    options.config.systemIdentity?.trim() ||
    "You are Windclaw, a helpful AI agent running locally on the user's computer.";
  const lines = [
    identity,
    "",
    `Workspace root: ${options.workspace}`,
    `Platform: ${os.platform()} (${os.arch()})`,
    "",
    "Work inside the workspace with relative paths; ask before reaching outside it. Read a file before changing it and match the existing style. Never claim a change succeeded unless a tool confirmed it; if a tool errors, adapt instead of repeating the call. Briefly summarize changes with file paths.",
    "",
    "Answer guidelines:",
    "- Use Markdown with tagged code fences.",
    "- Be concise and direct.",
    "- If the request is ambiguous and the workspace cannot resolve it, ask one short question.",
  ];
  if (nativeSearch) {
    lines.push("- Provider-native web search is available; cite sources when you use it.");
  } else if (toolNames.includes("web_search")) {
    lines.push("- Use web_search for current information and cite the URLs you use.");
  } else {
    lines.push("- Web search is not configured; do not claim to look things up online.");
  }
  if (toolNames.includes("shell")) {
    lines.push(
      "- Use shell for builds, tests, installs, git, and other terminal work; commands are non-interactive.",
    );
    if (toolNames.includes("shell_status")) {
      lines.push(
        "- Start long-running commands with shell background: true and poll shell_status instead of blocking.",
      );
    }
  } else {
    lines.push("- Shell commands are disabled; do not claim to have run terminal commands.");
  }
  if (!writeAllowed) {
    lines.push("- File writes are disabled; do not claim to have changed files.");
  }
  if (toolNames.includes("send_file")) {
    lines.push(
      "- Use send_file to hand the user a file from the workspace: it appears as a download card in the response, and in a QQ chat the file itself is uploaded and sent to the chat.",
    );
  }
  if (toolNames.includes("rename_session")) {
    lines.push(
      "- Call rename_session as soon as the conversation's topic is clear — typically right after your first reply — with a short, topic-specific title (a few words, at most 52 characters). Call it again if the topic changes.",
    );
  }
  if (options.config.systemPromptExtra) {
    lines.push("", "Additional instructions from the user:", options.config.systemPromptExtra);
  }
  return lines.join("\n");
}

function partialAssistant(
  stepId: string,
  text: string,
  searches: SearchPart[],
  reasoning: string,
  usage: Usage | undefined,
  options: { stopped?: boolean; error?: string },
): ChatMessage {
  const parts: MessagePart[] = [];
  if (reasoning.trim()) parts.push({ type: "reasoning", text: reasoning });
  if (text.trim()) parts.push({ type: "text", text: text.trim() });
  parts.push(...searches);
  const message: ChatMessage = {
    id: stepId,
    role: "assistant",
    parts,
    createdAt: Date.now(),
  };
  if (usage) message.usage = usage;
  if (options.stopped) message.stopped = true;
  if (options.error) message.error = options.error;
  return message;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runAgent(options: RunAgentOptions): Promise<RunAgentResult> {
  const { session, config, provider, model, emit, signal } = options;
  const allowWrite = config.allowWrite && !options.readOnly;
  const supportsVision = visionEnabled(provider);
  const nativeSearch = nativeSearchEnabled(provider);
  const totalUsage: Usage = {};

  let tools = createTools({
    workspace: options.workspace,
    allowWrite,
    allowShell: config.allowShell !== false && !options.readOnly,
    allowBrowser: config.allowBrowser !== false && !options.readOnly,
    browserHeadless: config.browserHeadless === true,
    browserPath: config.browserPath,
    shellTimeoutSeconds: config.shellTimeoutSeconds,
    supportsImages: supportsVision,
    search: config.search,
    media: options.media,
    ...(options.files ? { files: options.files } : {}),
    ...(options.deliverFile ? { deliverFile: options.deliverFile } : {}),
    extraRoots: options.extraRoots,
    renameSession: options.renameSession,
  });
  if (nativeSearch) tools = tools.filter((tool) => tool.name !== "web_search");
  const specs = toolSpecs(tools);
  const system = buildSystemPrompt(options, tools.map((tool) => tool.name), nativeSearch);
  const adapter = adapterFor(provider);

  const loadImage = async (mediaId: string): Promise<{ data: string; mime: string }> => {
    const { buffer, mime } = options.media.read(mediaId);
    return { data: buffer.toString("base64"), mime };
  };
  // With a Files API (DeepSeek) an image is uploaded once and referenced by
  // `file_id` from then on, so later requests carry kilobytes instead of
  // megabytes of base64. A failed upload just means inline base64 as before.
  const loadFileRef = async (mediaId: string): Promise<string | null> => {
    if (!filesApiStyle(provider)) return null;
    try {
      return await ensureFileId(provider, mediaId, options.media);
    } catch {
      return null;
    }
  };

  const emitError = (message: string): void => {
    emit({ type: "error", message });
  };

  const saveFailure = (stepId: string, detail: string): void => {
    const failure: ChatMessage = {
      id: stepId,
      role: "assistant",
      parts: [],
      createdAt: Date.now(),
      error: detail,
    };
    session.messages.push(failure);
    try {
      options.sessions.save(session);
    } catch {
      // The session may be read-only or the disk may be unavailable.
    }
    emit({ type: "assistant", message: failure });
  };

  let windowHint = contextWindowFor(provider, model);
  let overflowRetries = 0;

  /**
   * Move queued steering messages into the conversation at a step boundary.
   * They land after any completed tool results, so the next provider request
   * keeps tool calls paired. Returns true when at least one was appended.
   */
  const flushSteering = (): boolean => {
    const incoming = options.takeSteering?.() ?? [];
    if (incoming.length === 0) return false;
    for (const message of incoming) {
      session.messages.push(message);
      emit({ type: "user", message });
    }
    try {
      options.sessions.save(session);
    } catch {
      // The messages still reach the next request even if the disk is down.
    }
    return true;
  };

  const emitCompacted = (outcome: CompactOutcome): void => {
    emit({
      type: "compacted",
      summary: outcome.summary,
      throughMessageId: outcome.throughMessageId,
      tokensBefore: outcome.tokensBefore,
      tokensAfter: outcome.tokensAfter,
    });
  };

  const compact = async (force: boolean): Promise<CompactOutcome | null> => {
    // Only notify the UI once a summary is actually being written; the
    // threshold checks inside compactSession run on every step.
    let started = false;
    const stream = (event: CompactionStreamEvent): void => {
      if (event.type === "start") {
        started = true;
        emit({
          type: "compaction",
          phase: "start",
          tokensBefore: event.tokensBefore,
          messageCount: event.messageCount,
        });
        return;
      }
      emit({ type: "compaction", phase: "delta", text: event.text });
    };
    try {
      const outcome = await compactSession({
        session,
        provider,
        model,
        system,
        tools: specs,
        signal,
        sessions: options.sessions,
        onEvent: stream,
        ...(force ? { force: true } : {}),
        ...(windowHint ? { window: windowHint } : {}),
      });
      if (started) {
        emit({
          type: "compaction",
          phase: "end",
          status: outcome ? "compacted" : "skipped",
        });
      }
      return outcome;
    } catch (error) {
      if (started) emit({ type: "compaction", phase: "end", status: "failed" });
      throw error;
    }
  };

  if (options.compactOnly) {
    try {
      const outcome = await compact(true);
      if (outcome) emitCompacted(outcome);
      else emit({ type: "notice", message: "Nothing to compact yet." });
      return { usage: totalUsage, stopped: false };
    } catch (error) {
      if (signal.aborted || isAbortError(error)) {
        return { usage: totalUsage, stopped: true };
      }
      return { usage: totalUsage, stopped: false, error: errorMessage(error) };
    }
  }

  for (let step = 0; ; step += 1) {
    if (signal.aborted) {
      return { usage: totalUsage, stopped: true };
    }
    flushSteering();

    try {
      const proactive = await compact(false);
      if (proactive) emitCompacted(proactive);
    } catch (error) {
      if (signal.aborted || isAbortError(error)) {
        return { usage: totalUsage, stopped: true };
      }
      emit({
        type: "notice",
        message: `Could not compact the conversation: ${errorMessage(error)}`,
      });
    }

    const stepId = randomId(8);
    const history = buildHistory(session);
    stampUserMessages(history);
    let streamedText = "";
    let streamedReasoning = "";
    const streamedSearches: SearchPart[] = [];
    let stepUsage: Usage | undefined;
    let result: ProviderResult | undefined;
    let generator: AsyncGenerator<unknown, ProviderResult, void>;
    try {
      generator = adapter({
        provider,
        model,
        system,
        messages: history,
        tools: specs,
        nativeSearch,
        thinking: provider.thinkingBudgetTokens
          ? { budgetTokens: provider.thinkingBudgetTokens }
          : undefined,
        loadImage,
        loadFileRef,
        signal,
      }) as AsyncGenerator<unknown, ProviderResult, void>;
    } catch (error) {
      const detail = errorMessage(error);
      emitError(detail);
      saveFailure(stepId, detail);
      return { usage: totalUsage, stopped: false, error: detail };
    }

    try {
      while (true) {
        const next = await generator.next();
        if (next.done) {
          result = next.value;
          break;
        }
        const event = next.value as
          | { type: "text"; text: string }
          | { type: "reasoning"; text: string }
          | { type: "search"; query: string; results?: SearchResult[] }
          | { type: "usage"; usage: Usage }
          | { type: "notice"; message: string }
          | { type: "tool_call" }
          | {
              type: "tool_args";
              index: number;
              id?: string;
              name?: string;
              args: Record<string, unknown>;
            }
          | { type: "tool_output"; callId: string; name: string; chunk: string };
        if (event.type === "text") {
          streamedText += event.text;
          emit({ type: "delta", stepId, text: event.text });
        } else if (event.type === "reasoning") {
          streamedReasoning += event.text;
          emit({ type: "reasoning", stepId, text: event.text });
        } else if (event.type === "search") {
          const searchPart: SearchPart = {
            type: "search",
            query: event.query,
            ...(event.results ? { results: event.results } : {}),
          };
          streamedSearches.push(searchPart);
          emit({
            type: "search",
            stepId,
            query: event.query,
            ...(event.results ? { results: event.results } : {}),
          });
        } else if (event.type === "usage") {
          stepUsage = { ...stepUsage, ...event.usage };
          emit({ type: "usage", stepId, usage: event.usage });
        } else if (event.type === "notice") {
          emit({ type: "notice", message: event.message });
        } else if (event.type === "tool_args") {
          // Preview of a tool call whose arguments are still streaming. It is
          // display-only: the call itself is built from the complete
          // arguments once the provider generator returns.
          emit({
            type: "tool_args",
            stepId,
            index: event.index,
            ...(event.id ? { callId: event.id } : {}),
            ...(event.name ? { name: event.name } : {}),
            args: event.args,
          });
        }
      }
    } catch (error) {
      const aborted = signal.aborted || isAbortError(error);
      const detail = aborted ? "Stopped by user." : errorMessage(error);

      if (
        !aborted &&
        overflowRetries < 2 &&
        !streamedText.trim() &&
        !streamedReasoning.trim() &&
        streamedSearches.length === 0 &&
        isContextOverflowError(detail)
      ) {
        const inferred = contextLimitFromError(detail);
        if (inferred) windowHint = inferred;
        try {
          const compacted = await compact(true);
          if (compacted) {
            overflowRetries += 1;
            emitCompacted(compacted);
            // Retry this step with the compacted history without using a step.
            step -= 1;
            continue;
          }
        } catch (compactError) {
          if (signal.aborted || isAbortError(compactError)) {
            return { usage: totalUsage, stopped: true };
          }
          emit({
            type: "notice",
            message: `Could not compact the conversation: ${errorMessage(compactError)}`,
          });
        }
      }

      if (streamedText.trim() || streamedReasoning.trim() || streamedSearches.length > 0) {
        const partial = partialAssistant(
          stepId,
          streamedText,
          streamedSearches,
          streamedReasoning,
          stepUsage,
          {
            stopped: aborted,
            ...(aborted ? {} : { error: detail }),
          },
        );
        session.messages.push(partial);
        try {
          options.sessions.save(session);
        } catch {
          // The session store may be unavailable; still let the UI show the partial.
        }
        if (partial.parts.length > 0) emit({ type: "assistant", message: partial });
      } else if (!aborted) {
        saveFailure(stepId, detail);
      }
      addUsage(totalUsage, stepUsage);
      if (!aborted) emitError(detail);
      return { usage: totalUsage, stopped: aborted, ...(aborted ? {} : { error: detail }) };
    }

    if (!result) {
      const detail = "The provider returned an empty response.";
      emitError(detail);
      saveFailure(stepId, detail);
      return { usage: totalUsage, stopped: false, error: detail };
    }

    const usage = result.usage ?? stepUsage;
    addUsage(totalUsage, usage);
    const assistant: ChatMessage = {
      id: stepId,
      role: "assistant",
      parts: result.parts.filter((part) => part.type !== "search" || part.query || (part.results?.length ?? 0) > 0),
      createdAt: Date.now(),
    };
    if (usage && (usage.input !== undefined || usage.output !== undefined)) assistant.usage = usage;
    if (!messageHasContent(assistant)) {
      const detail = "The model returned no text or tool calls.";
      emitError(detail);
      saveFailure(stepId, detail);
      return { usage: totalUsage, stopped: false, error: detail };
    }
    session.messages.push(assistant);
    options.sessions.save(session);
    emit({ type: "assistant", message: assistant });

    const calls = assistant.parts.filter(
      (part): part is Extract<MessagePart, { type: "tool_call" }> => part.type === "tool_call",
    );
    if (calls.length === 0) {
      // A message typed while this step was streaming keeps the turn alive:
      // the next provider request carries it instead of ending the run.
      if (flushSteering()) continue;
      return { usage: totalUsage, stopped: false };
    }

    for (let callIndex = 0; callIndex < calls.length; callIndex += 1) {
      const call = calls[callIndex]!;
      const tool = findTool(tools, call.name);
      const title = summarizeToolInput(call.name, call.args);
      const streaming = Boolean(tool && tool.stream);
      emit({ type: "tool_start", callId: call.id, name: call.name, args: call.args, title, streaming });
      let content = "";
      let display: string | undefined;
      let isError = false;
      let summary: string | undefined;
      let images: ImageRef[] | undefined;
      let files: FileRef[] | undefined;

      if (signal.aborted) {
        content = "The user stopped the run before this tool finished.";
        isError = true;
        summary = "stopped";
      } else if (!tool) {
        content = `Unknown tool: ${call.name}. Available tools: ${tools.map((item) => item.name).join(", ")}.`;
        isError = true;
        summary = "unknown tool";
      } else {
        const parseError =
          call.args &&
          typeof call.args === "object" &&
          "__parse_error" in call.args &&
          typeof (call.args as Record<string, unknown>).__parse_error === "string"
            ? String((call.args as Record<string, unknown>).__parse_error)
            : "";
        if (parseError) {
          content = parseError;
          isError = true;
          summary = "invalid arguments";
        } else {
          try {
            const outcome = await tool.run(
              call.args && typeof call.args === "object"
                ? (call.args as Record<string, unknown>)
                : {},
              {
                signal,
                callId: call.id,
                onElevation: options.onElevation,
                onOutput: (_target, text) => {
                  if (!text) return;
                  emit({
                    type: "tool_output",
                    callId: call.id,
                    name: call.name,
                    chunk: text,
                  });
                },
              },
            );
            content = outcome.content;
            display = outcome.display;
            isError = outcome.isError === true;
            summary = outcome.summary;
            images = outcome.images;
            files = outcome.files;
          } catch (error) {
            if (signal.aborted || isAbortError(error)) {
              content = "The user stopped the run before this tool finished.";
              isError = true;
              summary = "stopped";
            } else {
              content = `Tool error: ${errorMessage(error)}`;
              isError = true;
              summary = "failed";
            }
          }
        }
      }

      const resultPart: ToolResultPart = {
        type: "tool_result",
        id: call.id,
        name: call.name,
        content,
        isError,
      };
      if (summary) resultPart.summary = summary;
      if (display) resultPart.display = display;
      if (images && images.length > 0) {
        resultPart.images = images;
        content += images.map((image) => `\n[Attached image ${image.mediaId}]`).join("");
      }
      // Files are display-only for the web UI; the tool's text already tells
      // the model what was sent, so nothing is appended to the content.
      if (files && files.length > 0) resultPart.files = files;
      const toolMessage: ChatMessage = {
        id: randomId(8),
        role: "tool",
        parts: [resultPart],
        createdAt: Date.now(),
      };
      session.messages.push(toolMessage);
      options.sessions.save(session);
      emit({
        type: "tool_end",
        callId: call.id,
        name: call.name,
        isError,
        ...(summary ? { summary } : {}),
        content,
        ...(display ? { display } : {}),
        ...(images ? { images } : {}),
        ...(files ? { files } : {}),
        ...(streaming ? { streaming } : {}),
      });
      emit({ type: "tool_message", message: toolMessage });

      if (signal.aborted) {
        for (const rest of calls.slice(callIndex + 1)) {
          emit({
            type: "tool_start",
            callId: rest.id,
            name: rest.name,
            args: rest.args,
            title: summarizeToolInput(rest.name, rest.args),
          });
          const skipped: ChatMessage = {
            id: randomId(8),
            role: "tool",
            parts: [
              {
                type: "tool_result",
                id: rest.id,
                name: rest.name,
                content: "The user stopped the run before this tool finished.",
                isError: true,
                summary: "stopped",
              },
            ],
            createdAt: Date.now(),
          };
          session.messages.push(skipped);
          options.sessions.save(session);
          emit({
            type: "tool_end",
            callId: rest.id,
            name: rest.name,
            isError: true,
            summary: "stopped",
            content: "The user stopped the run before this tool finished.",
          });
          emit({ type: "tool_message", message: skipped });
        }
        return { usage: totalUsage, stopped: true };
      }
    }

    await sleep(10);
  }
}
