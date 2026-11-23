import type {
  ChatMessage,
  ProviderAdapter,
  SearchPart,
  SearchResult,
  TextPart,
  ToolCallPart,
  Usage,
} from "../types.ts";
import { isAbortError } from "../util.ts";
import { networkError, parseToolArguments, readSse, responseError } from "./common.ts";

type AnthropicBlock =
  | { type: "text"; text: string }
  | {
      type: "image";
      source: { type: "base64"; media_type: string; data: string };
    }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | {
      type: "tool_result";
      tool_use_id: string;
      content: string | AnthropicBlock[];
      is_error?: boolean;
    };

interface AnthropicMessage {
  role: "user" | "assistant";
  content: AnthropicBlock[];
}

function anthropicEndpoint(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  if (base.endsWith("/messages")) return base;
  if (base.endsWith("/v1")) return `${base}/messages`;
  return `${base}/v1/messages`;
}

async function toAnthropicMessages(
  messages: ChatMessage[],
  loadImage: (mediaId: string) => Promise<{ data: string; mime: string }>,
): Promise<AnthropicMessage[]> {
  const output: AnthropicMessage[] = [];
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
          const image = await loadImage(part.mediaId);
          blocks.push({
            type: "image",
            source: { type: "base64", media_type: image.mime, data: image.data },
          });
        }
      }
      push("user", blocks);
      continue;
    }
    if (message.role === "assistant") {
      const blocks: AnthropicBlock[] = [];
      for (const part of message.parts) {
        if (part.type === "text" && part.text.trim()) {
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
      push("assistant", blocks);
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
            const image = await loadImage(imageRef.mediaId);
            content.push({
              type: "image",
              source: { type: "base64", media_type: image.mime, data: image.data },
            });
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
  return output;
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

export const anthropicAdapter: ProviderAdapter = async function* anthropicAdapter(request) {
  const messages = await toAnthropicMessages(request.messages, request.loadImage);
  if (messages.length === 0) {
    throw new Error("There is no message to send to Anthropic.");
  }
  const body: Record<string, unknown> = {
    model: request.model,
    max_tokens: request.provider.maxTokens ?? 8192,
    system: request.system,
    messages,
    stream: true,
  };
  const tools: Array<Record<string, unknown>> = request.tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.parameters,
  }));
  if (request.nativeSearch) {
    tools.push({
      type: "web_search_20250305",
      name: "web_search",
      max_uses: 5,
    });
  }
  if (tools.length > 0) body.tools = tools;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    "anthropic-version": "2023-06-01",
  };
  if (request.provider.apiKey) headers["x-api-key"] = request.provider.apiKey;

  let response: Response;
  try {
    response = await fetch(anthropicEndpoint(request.provider.baseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(5 * 60_000)]),
    });
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw networkError(error, request.provider);
  }
  if (!response.ok) throw await responseError(response, request.provider.name);
  if (!response.body) throw new Error(`${request.provider.name} returned an empty stream.`);

  let text = "";
  let usage: Usage | undefined;
  let stopReason = "";
  const searchParts: SearchPart[] = [];
  const toolParts: ToolCallPart[] = [];
  const pendingTools = new Map<
    number,
    { id: string; name: string; input: Record<string, unknown>; json: string }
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
        if (block.type === "text" && typeof block.text === "string" && block.text) {
          text += block.text;
          yield { type: "text", text: block.text };
        } else if (block.type === "tool_use") {
          const id = typeof block.id === "string" ? block.id : `tool_${index}`;
          const name = typeof block.name === "string" ? block.name : "";
          const input =
            block.input && typeof block.input === "object"
              ? (block.input as Record<string, unknown>)
              : {};
          pendingTools.set(index, { id, name, input, json: "" });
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
        if (delta.type === "text_delta" && typeof delta.text === "string") {
          text += delta.text;
          yield { type: "text", text: delta.text };
        } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
          const pending = pendingTools.get(index) ?? pendingServerTools.get(index);
          if (pending) pending.json += delta.partial_json;
        }
        continue;
      }
      if (eventType === "content_block_stop") {
        const index = typeof event.index === "number" ? event.index : 0;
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

  const parts: Array<TextPart | ToolCallPart | SearchPart> = [];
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
