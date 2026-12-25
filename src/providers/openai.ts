import type {
  ChatMessage,
  ProviderAdapter,
  ProviderConfig,
  ReasoningPart,
  SearchPart,
  TextPart,
  ToolCallPart,
} from "../types.ts";
import { isAbortError, joinUrl } from "../util.ts";
import {
  networkError,
  parsePartialToolArguments,
  parseToolArguments,
  readSse,
  responseError,
  toolArgsPreviewDue,
} from "./common.ts";

interface OpenAiTextPart {
  type: "text";
  text: string;
}

interface OpenAiImagePart {
  type: "image_url";
  image_url: { url: string };
}

/** A provider-side file reference (DeepSeek Files API) instead of inline base64. */
interface OpenAiFilePart {
  type: "file";
  file_id: string;
}

interface OpenAiToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

interface OpenAiMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null | Array<OpenAiTextPart | OpenAiImagePart | OpenAiFilePart>;
  tool_calls?: OpenAiToolCall[];
  tool_call_id?: string;
  reasoning_content?: string;
}

/**
 * DeepSeek's thinking mode requires reasoning_content to be sent back with
 * assistant turns, especially when a tool call follows.
 */
function replaysReasoning(provider: ProviderConfig, model: string): boolean {
  const id = provider.id.toLowerCase();
  const baseUrl = provider.baseUrl.toLowerCase();
  const modelId = model.toLowerCase();
  return (
    id.includes("deepseek") ||
    baseUrl.includes("deepseek") ||
    modelId.includes("deepseek")
  );
}

async function toOpenAiMessages(
  system: string,
  messages: ChatMessage[],
  loadImage: (mediaId: string) => Promise<{ data: string; mime: string }>,
  includeReasoning: boolean,
  loadFileRef?: (mediaId: string) => Promise<string | null>,
): Promise<OpenAiMessage[]> {
  const output: OpenAiMessage[] = [{ role: "system", content: system }];
  // A `file_id` reference (DeepSeek Files API) keeps the image out of the
  // body; inline base64 is the fallback.
  const imagePart = async (mediaId: string): Promise<OpenAiImagePart | OpenAiFilePart> => {
    const fileId = loadFileRef ? await loadFileRef(mediaId) : null;
    if (fileId) return { type: "file", file_id: fileId };
    const image = await loadImage(mediaId);
    return {
      type: "image_url",
      image_url: { url: `data:${image.mime};base64,${image.data}` },
    };
  };
  // Images returned by tools ride in a synthetic user message, but they must
  // not split the run of `tool` replies that has to directly follow the
  // assistant `tool_calls` message. Hold them until that run ends.
  let deferredImages: OpenAiMessage[] = [];
  for (const message of messages) {
    if (message.role !== "tool" && deferredImages.length > 0) {
      output.push(...deferredImages);
      deferredImages = [];
    }
    if (message.role === "user") {
      const texts: string[] = [];
      const images: Array<OpenAiImagePart | OpenAiFilePart> = [];
      for (const part of message.parts) {
        if (part.type === "text") {
          texts.push(part.text);
        } else if (part.type === "image") {
          images.push(await imagePart(part.mediaId));
        }
      }
      const text = texts.join("\n\n").trim();
      if (images.length > 0) {
        const content: Array<OpenAiTextPart | OpenAiImagePart | OpenAiFilePart> = [];
        if (text) content.push({ type: "text", text });
        content.push(...images);
        output.push({ role: "user", content });
      } else if (text) {
        output.push({ role: "user", content: text });
      }
      continue;
    }
    if (message.role === "assistant") {
      const texts: string[] = [];
      const reasoning: string[] = [];
      const toolCalls: OpenAiToolCall[] = [];
      for (const part of message.parts) {
        if (part.type === "text") texts.push(part.text);
        if (part.type === "reasoning") reasoning.push(part.text);
        if (part.type === "tool_call") {
          toolCalls.push({
            id: part.id,
            type: "function",
            function: {
              name: part.name,
              arguments: JSON.stringify(part.args ?? {}),
            },
          });
        }
      }
      if (texts.length === 0 && toolCalls.length === 0) continue;
      const entry: OpenAiMessage = {
        role: "assistant",
        content: texts.join("\n\n").trim() || null,
      };
      if (includeReasoning && reasoning.length > 0) {
        entry.reasoning_content = reasoning.join("");
      }
      if (toolCalls.length > 0) entry.tool_calls = toolCalls;
      output.push(entry);
      continue;
    }
    if (message.role === "tool") {
      const imageParts: Array<OpenAiImagePart | OpenAiFilePart> = [];
      const imageLabels: string[] = [];
      for (const part of message.parts) {
        if (part.type !== "tool_result") continue;
        output.push({
          role: "tool",
          tool_call_id: part.id,
          content: part.content || (part.isError ? "Tool failed." : "(empty result)"),
        });
        if (part.images) {
          for (const image of part.images) {
            imageParts.push(await imagePart(image.mediaId));
            imageLabels.push(`${part.name} (${part.summary ?? "image"})`);
          }
        }
      }
      if (imageParts.length > 0) {
        deferredImages.push({
          role: "user",
          content: [
            {
              type: "text",
              text: `Image content returned by tool${imageLabels.length === 1 ? "" : "s"}: ${imageLabels.join(", ")}.`,
            },
            ...imageParts,
          ],
        });
      }
    }
  }
  output.push(...deferredImages);
  return output;
}

async function buildBody(
  request: Parameters<ProviderAdapter>[0],
  includeUsage: boolean,
  includeReasoning: boolean,
  files: boolean,
): Promise<Record<string, unknown>> {
  const body: Record<string, unknown> = {
    model: request.model,
    messages: await toOpenAiMessages(
      request.system,
      request.messages,
      request.loadImage,
      includeReasoning,
      files ? request.loadFileRef : undefined,
    ),
    stream: true,
  };
  if (request.tools.length > 0) {
    body.tools = request.tools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }));
    body.tool_choice = "auto";
  }
  if (includeUsage) body.stream_options = { include_usage: true };
  return body;
}

export const openAiAdapter: ProviderAdapter = async function* openAiAdapter(request) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "text/event-stream",
  };
  if (request.provider.apiKey) headers.Authorization = `Bearer ${request.provider.apiKey}`;
  if (/openrouter\.ai/i.test(request.provider.baseUrl)) {
    headers["HTTP-Referer"] = "https://github.com/windclaw/windclaw";
    headers["X-Title"] = "Windclaw";
  }
  const endpoint = joinUrl(request.provider.baseUrl, "chat/completions");
  const includeReasoning = replaysReasoning(request.provider, request.model);
  const signal = request.signal;
  const send = async (includeUsage: boolean, files: boolean): Promise<Response> => {
    try {
      return await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(await buildBody(request, includeUsage, includeReasoning, files)),
        signal,
      });
    } catch (error) {
      if (isAbortError(error)) throw error;
      throw networkError(error, request.provider);
    }
  };

  let response = await send(true, true);
  if (response.status === 400) {
    const bodyText = await response.clone().text().catch(() => "");
    if (/stream_options|include_usage|unknown (field|parameter)/i.test(bodyText)) {
      response = await send(false, true);
    } else if (/\bfile(_id)?\b|unknown variant/i.test(bodyText)) {
      // This endpoint does not take `file_id` image parts; inline the images.
      response = await send(true, false);
    }
  }
  if (!response.ok) throw await responseError(response, request.provider.name);
  if (!response.body) throw new Error(`${request.provider.name} returned an empty stream.`);

  const textParts: string[] = [];
  let reasoningText = "";
  const toolCalls = new Map<
    number,
    { id: string; name: string; args: string; previewAt: number }
  >();
  let usage: { input?: number; output?: number } | undefined;
  let finishReason = "";
  let gotData = false;

  try {
    for await (const message of readSse(response.body)) {
      if (!message.data) continue;
      if (message.data === "[DONE]") break;
      let chunk: Record<string, unknown>;
      try {
        chunk = JSON.parse(message.data) as Record<string, unknown>;
      } catch {
        continue;
      }
      const error = chunk.error;
      if (error) {
        const detail =
          typeof error === "object" && error !== null && "message" in error
            ? String((error as { message?: unknown }).message)
            : String(error);
        throw new Error(`${request.provider.name}: ${detail}`);
      }
      gotData = true;
      const rawUsage = chunk.usage as
        | { prompt_tokens?: number; completion_tokens?: number }
        | undefined;
      if (rawUsage) {
        usage = {};
        if (typeof rawUsage.prompt_tokens === "number") usage.input = rawUsage.prompt_tokens;
        if (typeof rawUsage.completion_tokens === "number") usage.output = rawUsage.completion_tokens;
        yield { type: "usage", usage };
      }
      const choices = chunk.choices as
        | Array<{
            delta?: {
              content?: unknown;
              reasoning_content?: unknown;
              reasoning?: unknown;
              tool_calls?: Array<{
                index?: number;
                id?: string;
                function?: { name?: string; arguments?: string };
              }>;
            };
            finish_reason?: string | null;
          }>
        | undefined;
      const choice = choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finishReason = choice.finish_reason;
      const delta = choice.delta;
      if (!delta) continue;
      const reasoningChunk =
        typeof delta.reasoning_content === "string" && delta.reasoning_content
          ? delta.reasoning_content
          : typeof delta.reasoning === "string" && delta.reasoning
            ? delta.reasoning
            : "";
      if (reasoningChunk) {
        reasoningText += reasoningChunk;
        yield { type: "reasoning", text: reasoningChunk };
      }
      if (typeof delta.content === "string" && delta.content) {
        textParts.push(delta.content);
        yield { type: "text", text: delta.content };
      } else if (Array.isArray(delta.content)) {
        for (const piece of delta.content) {
          if (
            piece &&
            typeof piece === "object" &&
            (piece as { type?: string }).type === "text" &&
            typeof (piece as { text?: unknown }).text === "string"
          ) {
            const text = (piece as { text: string }).text;
            textParts.push(text);
            yield { type: "text", text };
          }
        }
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const call of delta.tool_calls) {
          const index = typeof call.index === "number" ? call.index : 0;
          const existing = toolCalls.get(index) ?? { id: "", name: "", args: "", previewAt: 0 };
          if (typeof call.id === "string" && call.id) existing.id = call.id;
          if (typeof call.function?.name === "string" && call.function.name) {
            existing.name += call.function.name;
          }
          if (typeof call.function?.arguments === "string") {
            existing.args += call.function.arguments;
          }
          toolCalls.set(index, existing);
          // Preview the arguments while the model is still generating them so
          // the UI can show what is being written as it arrives. The call
          // itself is still built from the complete arguments below.
          if (
            existing.name &&
            existing.args &&
            toolArgsPreviewDue(existing.previewAt, existing.args.length)
          ) {
            existing.previewAt = Date.now();
            yield {
              type: "tool_args",
              index,
              ...(existing.id ? { id: existing.id } : {}),
              name: existing.name,
              args: parsePartialToolArguments(existing.args),
            };
          }
        }
      }
    }
  } catch (error) {
    if (isAbortError(error)) throw error;
    if (error instanceof Error && error.message.startsWith(request.provider.name)) throw error;
    throw networkError(error, request.provider);
  }

  if (!gotData) {
    throw new Error(`${request.provider.name} returned an empty response.`);
  }

  const parts: Array<ReasoningPart | TextPart | ToolCallPart | SearchPart> = [];
  if (reasoningText.trim()) parts.push({ type: "reasoning", text: reasoningText });
  const text = textParts.join("").trim();
  if (text) parts.push({ type: "text", text });

  for (const [index, call] of [...toolCalls.entries()].sort((a, b) => a[0] - b[0])) {
    if (!call.name) continue;
    const parsed = parseToolArguments(call.args);
    if (parsed.error) parsed.args.__parse_error = parsed.error;
    const callPart: ToolCallPart = {
      type: "tool_call",
      id: call.id || `call_${Date.now()}_${index}`,
      name: call.name,
      args: parsed.args,
    };
    parts.push(callPart);
    yield { type: "tool_call", call: callPart };
  }

  if (finishReason === "length") {
    yield {
      type: "notice",
      message: "The model stopped because it reached its output limit.",
    };
  }
  if (parts.length === 0) {
    yield { type: "notice", message: "The model returned no text or tool calls." };
  }
  return { parts, usage };
};
