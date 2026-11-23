import os from "node:os";
import { createTools, findTool, summarizeToolInput, toolSpecs } from "./tools.ts";
import { adapterFor, nativeSearchEnabled, visionEnabled } from "./providers/index.ts";
import {
  errorMessage,
  isAbortError,
  randomId,
} from "./util.ts";
import type { SessionStore, MediaStore } from "./storage.ts";
import type {
  AppConfig,
  ChatMessage,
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
  | { type: "search"; stepId: string; query: string; results?: SearchResult[] }
  | { type: "usage"; stepId: string; usage: Usage }
  | { type: "notice"; message: string }
  | { type: "assistant"; message: ChatMessage }
  | { type: "tool_start"; callId: string; name: string; args: unknown; title: string }
  | {
      type: "tool_end";
      callId: string;
      name: string;
      isError: boolean;
      summary?: string;
      content: string;
      images?: ImageRef[];
    }
  | { type: "tool_message"; message: ChatMessage }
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
  emit: (event: AgentEvent) => void;
  signal: AbortSignal;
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

function buildSystemPrompt(options: RunAgentOptions, toolNames: string[], nativeSearch: boolean): string {
  const date = new Date().toISOString().slice(0, 10);
  const writeAllowed = options.config.allowWrite && !options.readOnly;
  const lines = [
    "You are Windclaw, a helpful AI agent running locally on the user's computer.",
    "",
    `Workspace root: ${options.workspace}`,
    `Platform: ${os.platform()} (${os.arch()})`,
    `Date: ${date}`,
    "",
    "You can use tools to inspect the workspace, edit files, and search the web.",
    "",
    "Tool guidelines:",
    "- Use paths relative to the workspace root. Never try to access files outside it.",
    "- Read a file before editing it. Use edit for surgical changes and write for new files or full rewrites.",
    "- Match the existing style, imports, and structure of the code you change.",
    "- Do not invent file contents or claim an edit succeeded unless a tool confirmed it.",
    "- When a tool returns an error, explain it or try a different approach instead of repeating the same call.",
    "- After making changes, briefly summarize what changed. Include file paths.",
    "",
    "Answer guidelines:",
    "- Use Markdown. Put code in fenced blocks with a language tag.",
    "- Be concise and direct. Do not pad answers with restatements.",
    "- If the request is ambiguous and you cannot resolve it from the workspace, ask a short clarifying question.",
  ];
  if (nativeSearch) {
    lines.push(
      "- You have the provider's native web search available. Use it for current information and cite sources when it returns links.",
    );
  } else if (toolNames.includes("web_search")) {
    lines.push(
      "- Use web_search for current information and fetch_url to read a source. Cite URLs when you use web results.",
    );
  } else {
    lines.push(
      "- Web search is not configured, so do not assume you can look things up online. Say so if current information is needed.",
    );
  }
  if (!writeAllowed) {
    lines.push(
      "- File writes are disabled for this run. You can read and search, but do not claim to have changed files.",
    );
  }
  if (toolNames.length > 0) {
    lines.push("", `Available tools: ${toolNames.join(", ")}.`);
  }
  if (options.model) lines.push(`Current model: ${options.model}.`);
  if (options.config.systemPromptExtra) {
    lines.push("", "Additional instructions from the user:", options.config.systemPromptExtra);
  }
  return lines.join("\n");
}

function partialAssistant(
  stepId: string,
  text: string,
  searches: SearchPart[],
  usage: Usage | undefined,
  options: { stopped?: boolean; error?: string },
): ChatMessage {
  const parts: MessagePart[] = [];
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
    supportsImages: supportsVision,
    search: config.search,
    media: options.media,
  });
  if (nativeSearch) tools = tools.filter((tool) => tool.name !== "web_search");
  const specs = toolSpecs(tools);
  const system = buildSystemPrompt(options, tools.map((tool) => tool.name), nativeSearch);
  const adapter = adapterFor(provider);
  const maxSteps = config.maxSteps;

  const loadImage = async (mediaId: string): Promise<{ data: string; mime: string }> => {
    const { buffer, mime } = options.media.read(mediaId);
    return { data: buffer.toString("base64"), mime };
  };

  const emitError = (message: string): void => {
    emit({ type: "error", message });
  };

  for (let step = 0; step < maxSteps; step += 1) {
    if (signal.aborted) {
      return { usage: totalUsage, stopped: true };
    }
    const stepId = randomId(8);
    const history = sanitizeHistory(session.messages);
    let streamedText = "";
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
        loadImage,
        signal,
      }) as AsyncGenerator<unknown, ProviderResult, void>;
    } catch (error) {
      emitError(errorMessage(error));
      return { usage: totalUsage, stopped: false, error: errorMessage(error) };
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
          | { type: "search"; query: string; results?: SearchResult[] }
          | { type: "usage"; usage: Usage }
          | { type: "notice"; message: string }
          | { type: "tool_call" };
        if (event.type === "text") {
          streamedText += event.text;
          emit({ type: "delta", stepId, text: event.text });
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
        }
      }
    } catch (error) {
      const aborted = signal.aborted || isAbortError(error);
      const detail = aborted ? "Stopped by user." : errorMessage(error);
      if (streamedText.trim() || streamedSearches.length > 0) {
        const partial = partialAssistant(stepId, streamedText, streamedSearches, stepUsage, {
          stopped: aborted,
          ...(aborted ? {} : { error: detail }),
        });
        session.messages.push(partial);
        try {
          options.sessions.save(session);
        } catch {
          // The session store may be unavailable; still let the UI show the partial.
        }
        if (partial.parts.length > 0) emit({ type: "assistant", message: partial });
      }
      addUsage(totalUsage, stepUsage);
      if (!aborted) emitError(detail);
      return { usage: totalUsage, stopped: aborted, ...(aborted ? {} : { error: detail }) };
    }

    if (!result) {
      const detail = "The provider returned an empty response.";
      emitError(detail);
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
      return { usage: totalUsage, stopped: false, error: detail };
    }
    session.messages.push(assistant);
    options.sessions.save(session);
    emit({ type: "assistant", message: assistant });

    const calls = assistant.parts.filter(
      (part): part is Extract<MessagePart, { type: "tool_call" }> => part.type === "tool_call",
    );
    if (calls.length === 0) {
      return { usage: totalUsage, stopped: false };
    }

    const stepLimitReached = step + 1 >= maxSteps;
    for (let callIndex = 0; callIndex < calls.length; callIndex += 1) {
      const call = calls[callIndex]!;
      const tool = findTool(tools, call.name);
      const title = summarizeToolInput(call.name, call.args);
      emit({ type: "tool_start", callId: call.id, name: call.name, args: call.args, title });
      let content = "";
      let isError = false;
      let summary: string | undefined;
      let images: ImageRef[] | undefined;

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
              { signal },
            );
            content = outcome.content;
            isError = outcome.isError === true;
            summary = outcome.summary;
            images = outcome.images;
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
      if (images && images.length > 0) {
        resultPart.images = images;
        content += images.map((image) => `\n[Attached image ${image.mediaId}]`).join("");
      }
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
        ...(images ? { images } : {}),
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

    if (stepLimitReached) {
      emit({
        type: "notice",
        message: `Reached the step limit (${maxSteps}). Ask Windclaw to continue if you need more.`,
      });
      return { usage: totalUsage, stopped: false };
    }

    await sleep(10);
  }

  return { usage: totalUsage, stopped: false };
}
