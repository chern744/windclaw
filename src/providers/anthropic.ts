import type {
  ChatMessage,
  ProviderAdapter,
  ProviderRequest,
  ReasoningPart,
  SearchPart,
  SearchResult,
  TextPart,
  ToolCallPart,
  Usage,
} from "../types.ts";
import { isAbortError } from "../util.ts";
import {
  networkError,
  parsePartialToolArguments,
  parseToolArguments,
  readSse,
  responseError,
  toolArgsPreviewDue,
} from "./common.ts";

interface CacheControl {
  type: "ephemeral";
}

type AnthropicBlock = (
  | { type: "text"; text: string }
  | {
      type: "image";
      source:
        | { type: "base64"; media_type: string; data: string }
        | { type: "file"; file_id: string };
    }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "thinking"; thinking: string; signature?: string }
  | { type: "redacted_thinking"; data: string }
  | {
      type: "tool_result";
      tool_use_id: string;
      content: string | AnthropicBlock[];
      is_error?: boolean;
    }
) & { cache_control?: CacheControl };

interface AnthropicMessage {
  role: "user" | "assistant";
  content: AnthropicBlock[];
}

const CACHE_CONTROL: CacheControl = { type: "ephemeral" };

/**
 * Move the message cache breakpoint to the last block that can carry one.
 * Anthropic caches the exact prefix up to a breakpoint, so marking the end of
 * the request lets the next agent step read everything already sent instead of
 * processing it again. Thinking blocks are replayed for their signatures and
 * are not cache breakpoints, so they are skipped.
 */
function markLastMessage(messages: AnthropicMessage[]): void {
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
    const blocks = messages[messageIndex]!.content;
    for (let blockIndex = blocks.length - 1; blockIndex >= 0; blockIndex -= 1) {
      const block = blocks[blockIndex]!;
      if (block.type === "thinking" || block.type === "redacted_thinking") continue;
      blocks[blockIndex] = { ...block, cache_control: CACHE_CONTROL };
      return;
    }
  }
}

// DeepSeek serves the Anthropic Messages protocol under /anthropic, but the
// URL its docs and dashboard show is the OpenAI-style root
// (https://api.deepseek.com). Map either form onto the Anthropic path so a
// DeepSeek provider still works after its API style is switched to Anthropic.
const DEEPSEEK_ORIGIN = /^https?:\/\/api\.deepseek\.com(?::\d+)?(?=\/|$)/i;

export function anthropicEndpoint(baseUrl: string): string {
  let base = baseUrl.replace(/\/+$/, "");
  if (base.endsWith("/messages")) return base;
  const origin = DEEPSEEK_ORIGIN.exec(base)?.[0];
  if (origin && !/\/anthropic(?:\/|$)/i.test(base.slice(origin.length))) {
    const rest = base.slice(origin.length);
    if (rest === "" || rest === "/v1") base = `${origin}/anthropic`;
  }
  if (base.endsWith("/v1")) return `${base}/messages`;
  return `${base}/v1/messages`;
}

async function toAnthropicMessages(
  messages: ChatMessage[],
  loadImage: (mediaId: string) => Promise<{ data: string; mime: string }>,
  loadFileRef?: (mediaId: string) => Promise<string | null>,
): Promise<{ messages: AnthropicMessage[]; usedFiles: boolean }> {
  const output: AnthropicMessage[] = [];
  const state = { usedFiles: false };
  // A `file_id` reference keeps the image out of the request body; inline
  // base64 stays the default when the provider has no Files API entry.
  const imageBlock = async (mediaId: string): Promise<AnthropicBlock> => {
    const fileId = loadFileRef ? await loadFileRef(mediaId) : null;
    if (fileId) {
      state.usedFiles = true;
      return { type: "image", source: { type: "file", file_id: fileId } };
    }
    const image = await loadImage(mediaId);
    return {
      type: "image",
      source: { type: "base64", media_type: image.mime, data: image.data },
    };
  };
  const push = (role: "user" | "assistant", blocks: AnthropicBlock[]): void => {
    if (blocks.length === 0) return;
    const last = output.at(-1);
    if (last && last.role === role) {
      last.content.push(...blocks);
    } else {
      output.push({ role, content: blocks });
    }
  };

  for (const message of messages) {
    if (message.role === "user") {
      const blocks: AnthropicBlock[] = [];
      for (const part of message.parts) {
        if (part.type === "text" && part.text.trim()) {
          blocks.push({ type: "text", text: part.text });
        } else if (part.type === "image") {
          blocks.push(await imageBlock(part.mediaId));
        }
      }
      push("user", blocks);
      continue;
    }
    if (message.role === "assistant") {
      const reasoningBlocks: AnthropicBlock[] = [];
      const blocks: AnthropicBlock[] = [];
      for (const part of message.parts) {
        if (part.type === "reasoning") {
          if (part.redactedData) {
            reasoningBlocks.push({ type: "redacted_thinking", data: part.redactedData });
          } else if (part.signature && part.text) {
            reasoningBlocks.push({
              type: "thinking",
              thinking: part.text,
              signature: part.signature,
            });
          }
        } else if (part.type === "text" && part.text.trim()) {
          blocks.push({ type: "text", text: part.text });
        } else if (part.type === "tool_call") {
          blocks.push({
            type: "tool_use",
            id: part.id,
            name: part.name,
            input:
              part.args && typeof part.args === "object"
                ? (part.args as Record<string, unknown>)
                : {},
          });
        }
      }
      push("assistant", [...reasoningBlocks, ...blocks]);
      continue;
    }
    if (message.role === "tool") {
      const blocks: AnthropicBlock[] = [];
      for (const part of message.parts) {
        if (part.type !== "tool_result") continue;
        if (part.images && part.images.length > 0) {
          const content: AnthropicBlock[] = [];
          if (part.content) content.push({ type: "text", text: part.content });
          for (const imageRef of part.images) {
            content.push(await imageBlock(imageRef.mediaId));
          }
          blocks.push({
            type: "tool_result",
            tool_use_id: part.id,
            content,
            is_error: part.isError === true,
          });
        } else {
          blocks.push({
            type: "tool_result",
            tool_use_id: part.id,
            content: part.content || (part.isError ? "Tool failed." : "(empty result)"),
            is_error: part.isError === true,
          });
        }
      }
      push("user", blocks);
    }
  }
  return { messages: output, usedFiles: state.usedFiles };
}

function searchResultsFromBlock(content: unknown): SearchResult[] {
  if (!Array.isArray(content)) return [];
  const results: SearchResult[] = [];
  for (const entry of content) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (record.type !== "web_search_result") continue;
    if (typeof record.url !== "string") continue;
    const result: SearchResult = {
      title: typeof record.title === "string" ? record.title : record.url,
      url: record.url,
    };
    if (typeof record.page_age === "string") result.snippet = `Indexed ${record.page_age}`;
    results.push(result);
  }
  return results;
}

/**
 * Build the Messages request body. With `cache` set, the request carries up to
 * three ephemeral cache breakpoints — after the tools, after the system
 * prompt, and at the end of the messages — so each agent step reads the prefix
 * the previous step already wrote. Anthropic allows at most four breakpoints.
 */
function buildBody(
  request: ProviderRequest,
  messages: AnthropicMessage[],
  cache: boolean,
): Record<string, unknown> {
  let payloadMessages = messages;
  if (cache) {
    // Copy the blocks so a fallback retry can send the same messages unmarked.
    payloadMessages = messages.map((message) => ({
      role: message.role,
      content: message.content.map((block) => ({ ...block })),
    }));
    markLastMessage(payloadMessages);
  }
  const body: Record<string, unknown> = {
    model: request.model,
    max_tokens: request.provider.maxTokens ?? 8192,
    // A system array is what allows a cache breakpoint on the system prompt;
    // the text itself is unchanged.
    system:
      cache && request.system
        ? [{ type: "text", text: request.system, cache_control: CACHE_CONTROL }]
        : request.system,
    messages: payloadMessages,
    stream: true,
  };
  const tools: Array<Record<string, unknown>> = request.tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.parameters,
  }));
  if (cache && tools.length > 0) {
    tools[tools.length - 1] = { ...tools[tools.length - 1]!, cache_control: CACHE_CONTROL };
  }
  if (request.nativeSearch) {
    tools.push({
      type: "web_search_20250305",
      name: "web_search",
      max_uses: 5,
    });
  }
  if (tools.length > 0) body.tools = tools;

  // Extended thinking must be requested explicitly; the API also requires
  // max_tokens above the budget and temperature 1 (we never send one).
  const thinkingBudget = request.thinking?.budgetTokens ?? 0;
  if (thinkingBudget >= 1024) {
    body.thinking = { type: "enabled", budget_tokens: thinkingBudget };
    if ((request.provider.maxTokens ?? 8192) <= thinkingBudget) {
      body.max_tokens = thinkingBudget + 1024;
    }
  }
  return body;
}

export const anthropicAdapter: ProviderAdapter = async function* anthropicAdapter(request) {
  const build = (files: boolean) =>
    toAnthropicMessages(
      request.messages,
      request.loadImage,
      files ? request.loadFileRef : undefined,
    );
  let built = await build(true);
  if (built.messages.length === 0) {
    throw new Error("There is no message to send to Anthropic.");
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    "anthropic-version": "2023-06-01",
  };
  if (request.provider.apiKey) headers["x-api-key"] = request.provider.apiKey;
  // `file_id` image sources need this beta on the Anthropic-compatible API.
  if (built.usedFiles) headers["anthropic-beta"] = "files-api-2025-04-14";

  const send = async (cache: boolean, messages: AnthropicMessage[]): Promise<Response> => {
    try {
      return await fetch(anthropicEndpoint(request.provider.baseUrl), {
        method: "POST",
        headers,
        body: JSON.stringify(buildBody(request, messages, cache)),
        signal: request.signal,
      });
    } catch (error) {
      if (isAbortError(error)) throw error;
      throw networkError(error, request.provider);
    }
  };

  let response = await send(true, built.messages);
  if ((response.status === 400 || response.status === 422) && built.usedFiles) {
    const bodyText = await response.clone().text().catch(() => "");
    if (/file|unknown variant|source/i.test(bodyText) && !/cache_control/i.test(bodyText)) {
      // This endpoint does not take `file_id` image sources; inline the
      // images again and drop the beta header.
      built = await build(false);
      delete headers["anthropic-beta"];
      response = await send(true, built.messages);
    }
  }
  if (response.status === 400) {
    const bodyText = await response.clone().text().catch(() => "");
    if (
      /cache_control|cache control|unknown (field|parameter|property)|extra (inputs|fields|properties)|additional propert|system/i.test(
        bodyText,
      )
    ) {
      // Anthropic-compatible endpoints may reject the breakpoints or the
      // system block array. Caching is an optimization, not a requirement, so
      // retry once without them.
      response = await send(false, built.messages);
    }
  }
  if (!response.ok) throw await responseError(response, request.provider.name);
  if (!response.body) throw new Error(`${request.provider.name} returned an empty stream.`);

  let text = "";
  let usage: Usage | undefined;
  let stopReason = "";
  const reasoningParts: ReasoningPart[] = [];
  const thinkingBlocks = new Map<
    number,
    { text: string; signature: string; redactedData?: string }
  >();
  const searchParts: SearchPart[] = [];
  const toolParts: ToolCallPart[] = [];
  const pendingTools = new Map<
    number,
    {
      id: string;
      name: string;
      input: Record<string, unknown>;
      json: string;
      previewAt: number;
    }
  >();
  const pendingServerTools = new Map<
    number,
    { id: string; name: string; input: Record<string, unknown>; json: string }
  >();
  const serverToolQueries = new Map<string, string>();

  try {
    for await (const message of readSse(response.body)) {
      if (!message.data || message.data === "[DONE]") continue;
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(message.data) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (message.event === "error" || event.type === "error") {
        const rawError = event.error;
        const detail =
          rawError && typeof rawError === "object" && "message" in rawError
            ? String((rawError as { message?: unknown }).message)
            : String(rawError ?? "Unknown Anthropic error");
        throw new Error(`${request.provider.name}: ${detail}`);
      }
      const eventType = typeof event.type === "string" ? event.type : message.event;
      if (eventType === "message_start") {
        const start = event.message as { usage?: Record<string, unknown> } | undefined;
        const raw = start?.usage;
        if (raw) {
          const input =
            (typeof raw.input_tokens === "number" ? raw.input_tokens : 0) +
            (typeof raw.cache_creation_input_tokens === "number" ? raw.cache_creation_input_tokens : 0) +
            (typeof raw.cache_read_input_tokens === "number" ? raw.cache_read_input_tokens : 0);
          usage = { input };
          yield { type: "usage", usage };
        }
        continue;
      }
      if (eventType === "content_block_start") {
        const index = typeof event.index === "number" ? event.index : 0;
        const block = event.content_block as Record<string, unknown> | undefined;
        if (!block) continue;
        if (block.type === "thinking") {
          const thinking = typeof block.thinking === "string" ? block.thinking : "";
          const signature = typeof block.signature === "string" ? block.signature : "";
          thinkingBlocks.set(index, { text: thinking, signature });
          if (thinking) yield { type: "reasoning", text: thinking };
        } else if (block.type === "redacted_thinking") {
          thinkingBlocks.set(index, {
            text: "",
            signature: "",
            redactedData: typeof block.data === "string" ? block.data : "",
          });
        } else if (block.type === "text" && typeof block.text === "string" && block.text) {
          text += block.text;
          yield { type: "text", text: block.text };
        } else if (block.type === "tool_use") {
          const id = typeof block.id === "string" ? block.id : `tool_${index}`;
          const name = typeof block.name === "string" ? block.name : "";
          const input =
            block.input && typeof block.input === "object"
              ? (block.input as Record<string, unknown>)
              : {};
          pendingTools.set(index, { id, name, input, json: "", previewAt: 0 });
        } else if (block.type === "server_tool_use") {
          const id = typeof block.id === "string" ? block.id : `server_${index}`;
          const name = typeof block.name === "string" ? block.name : "web_search";
          const input =
            block.input && typeof block.input === "object"
              ? (block.input as Record<string, unknown>)
              : {};
          pendingServerTools.set(index, { id, name, input, json: "" });
        } else if (block.type === "web_search_tool_result") {
          const content = block.content;
          const toolId = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
          const results = searchResultsFromBlock(content);
          const query = serverToolQueries.get(toolId) ?? "";
          if (toolId) serverToolQueries.delete(toolId);
          const searchPart: SearchPart = {
            type: "search",
            query,
            results,
          };
          searchParts.push(searchPart);
          yield { type: "search", query, results };
          if (results.length === 0) {
            const errorBlock =
              content && typeof content === "object" && !Array.isArray(content)
                ? (content as Record<string, unknown>)
                : null;
            const errorCode =
              errorBlock && typeof errorBlock.error_code === "string"
                ? errorBlock.error_code
                : "no results";
            yield {
              type: "notice",
              message: `Anthropic web search returned ${errorCode}.`,
            };
          }
        }
        continue;
      }
      if (eventType === "content_block_delta") {
        const index = typeof event.index === "number" ? event.index : 0;
        const delta = event.delta as Record<string, unknown> | undefined;
        if (!delta) continue;
        if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
          const pendingThinking = thinkingBlocks.get(index);
          if (pendingThinking) {
            pendingThinking.text += delta.thinking;
            yield { type: "reasoning", text: delta.thinking };
          }
        } else if (delta.type === "signature_delta" && typeof delta.signature === "string") {
          const pendingThinking = thinkingBlocks.get(index);
          if (pendingThinking) pendingThinking.signature += delta.signature;
        } else if (delta.type === "text_delta" && typeof delta.text === "string") {
          text += delta.text;
          yield { type: "text", text: delta.text };
        } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
          const pending = pendingTools.get(index);
          if (pending) {
            pending.json += delta.partial_json;
            // Preview the arguments while the block is still streaming so the
            // UI can show what is being written as it arrives. The call itself
            // is still built from the complete arguments when the block stops.
            if (toolArgsPreviewDue(pending.previewAt, pending.json.length)) {
              pending.previewAt = Date.now();
              yield {
                type: "tool_args",
                index,
                id: pending.id,
                name: pending.name,
                args: parsePartialToolArguments(pending.json),
              };
            }
          } else {
            // Server tools are not previewed; their results arrive through
            // the search event instead.
            const serverPending = pendingServerTools.get(index);
            if (serverPending) serverPending.json += delta.partial_json;
          }
        }
        continue;
      }
      if (eventType === "content_block_stop") {
        const index = typeof event.index === "number" ? event.index : 0;
        const thinking = thinkingBlocks.get(index);
        if (thinking) {
          thinkingBlocks.delete(index);
          if (thinking.redactedData) {
            reasoningParts.push({
              type: "reasoning",
              text: "",
              redactedData: thinking.redactedData,
            });
          } else if (thinking.text || thinking.signature) {
            const part: ReasoningPart = { type: "reasoning", text: thinking.text };
            if (thinking.signature) part.signature = thinking.signature;
            reasoningParts.push(part);
          }
          continue;
        }
        const serverPending = pendingServerTools.get(index);
        if (serverPending) {
          pendingServerTools.delete(index);
          const parsed = serverPending.json.trim()
            ? parseToolArguments(serverPending.json)
            : { args: serverPending.input };
          const query =
            typeof parsed.args.query === "string" ? parsed.args.query.trim() : "";
          serverToolQueries.set(serverPending.id, query);
          continue;
        }
        const pending = pendingTools.get(index);
        if (!pending) continue;
        pendingTools.delete(index);
        if (!pending.name) continue;
        const parsed = pending.json.trim()
          ? parseToolArguments(pending.json)
          : { args: pending.input };
        if (parsed.error) {
          (parsed.args as Record<string, unknown>).__parse_error = parsed.error;
        }
        const call: ToolCallPart = {
          type: "tool_call",
          id: pending.id,
          name: pending.name,
          args: parsed.args,
        };
        toolParts.push(call);
        yield { type: "tool_call", call };
        continue;
      }
      if (eventType === "message_delta") {
        const delta = event.delta as { stop_reason?: string } | undefined;
        if (delta?.stop_reason) stopReason = delta.stop_reason;
        const rawUsage = event.usage as Record<string, unknown> | undefined;
        if (rawUsage && typeof rawUsage.output_tokens === "number") {
          usage = { ...usage, output: rawUsage.output_tokens };
          yield { type: "usage", usage };
        }
        continue;
      }
      if (eventType === "message_stop") break;
    }
  } catch (error) {
    if (isAbortError(error)) throw error;
    if (error instanceof Error && error.message.startsWith(request.provider.name)) throw error;
    throw networkError(error, request.provider);
  }

  const parts: Array<ReasoningPart | TextPart | ToolCallPart | SearchPart> = [];
  parts.push(...reasoningParts);
  if (text.trim()) parts.push({ type: "text", text: text.trim() });
  parts.push(...searchParts, ...toolParts);
  if (stopReason === "max_tokens") {
    yield {
      type: "notice",
      message: "Anthropic stopped at max_tokens; increase Max output tokens in provider settings.",
    };
  }
  return { parts, usage };
};
