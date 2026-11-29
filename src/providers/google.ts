import type {
  ChatMessage,
  ProviderAdapter,
  ProviderEvent,
  ReasoningPart,
  SearchPart,
  SearchResult,
  TextPart,
  ToolCallPart,
  Usage,
} from "../types.ts";
import { isAbortError, randomId } from "../util.ts";
import { networkError, readSse, responseError } from "./common.ts";

interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  inlineData?: { mimeType: string; data: string };
  functionCall?: { name?: string; args?: Record<string, unknown> };
  functionResponse?: { name: string; response: Record<string, unknown> };
}

interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

function geminiEndpoint(baseUrl: string, model: string): string {
  const modelId = model.replace(/^models\//, "");
  return `${baseUrl.replace(/\/+$/, "")}/models/${encodeURIComponent(modelId)}:streamGenerateContent?alt=sse`;
}

async function toGeminiContents(
  messages: ChatMessage[],
  loadImage: (mediaId: string) => Promise<{ data: string; mime: string }>,
): Promise<GeminiContent[]> {
  const output: GeminiContent[] = [];
  const push = (role: "user" | "model", parts: GeminiPart[]): void => {
    if (parts.length === 0) return;
    const last = output.at(-1);
    if (last && last.role === role) {
      last.parts.push(...parts);
    } else {
      output.push({ role, parts });
    }
  };

  for (const message of messages) {
    if (message.role === "user") {
      const parts: GeminiPart[] = [];
      for (const part of message.parts) {
        if (part.type === "text" && part.text.trim()) {
          parts.push({ text: part.text });
        } else if (part.type === "image") {
          const image = await loadImage(part.mediaId);
          parts.push({ inlineData: { mimeType: image.mime, data: image.data } });
        }
      }
      push("user", parts);
      continue;
    }
    if (message.role === "assistant") {
      const parts: GeminiPart[] = [];
      for (const part of message.parts) {
        if (part.type === "text" && part.text.trim()) {
          parts.push({ text: part.text });
        } else if (part.type === "tool_call") {
          const call: GeminiPart = {
            functionCall: {
              name: part.name,
              args:
                part.args && typeof part.args === "object"
                  ? (part.args as Record<string, unknown>)
                  : {},
            },
          };
          if (part.thoughtSignature) call.thoughtSignature = part.thoughtSignature;
          parts.push(call);
        }
      }
      push("model", parts);
      continue;
    }
    if (message.role === "tool") {
      const parts: GeminiPart[] = [];
      for (const part of message.parts) {
        if (part.type !== "tool_result") continue;
        parts.push({
          functionResponse: {
            name: part.name,
            response: part.isError
              ? { error: part.content || "Tool failed." }
              : { result: part.content || "(empty result)" },
          },
        });
        if (part.images) {
          for (const imageRef of part.images) {
            const image = await loadImage(imageRef.mediaId);
            parts.push({ inlineData: { mimeType: image.mime, data: image.data } });
          }
        }
      }
      push("user", parts);
    }
  }
  return output;
}

function toGeminiSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== "object") return { type: "OBJECT" };
  const record = schema as Record<string, unknown>;
  const output: Record<string, unknown> = {};
  const rawType = typeof record.type === "string" ? record.type.toLowerCase() : "";
  const typeMap: Record<string, string> = {
    object: "OBJECT",
    string: "STRING",
    number: "NUMBER",
    integer: "INTEGER",
    boolean: "BOOLEAN",
    array: "ARRAY",
  };
  if (typeMap[rawType]) output.type = typeMap[rawType];
  if (typeof record.description === "string") output.description = record.description;
  if (Array.isArray(record.required)) {
    output.required = record.required.filter((value): value is string => typeof value === "string");
  }
  if (Array.isArray(record.enum)) {
    output.enum = record.enum.filter((value) => typeof value === "string" || typeof value === "number");
  }
  if (record.properties && typeof record.properties === "object") {
    const properties: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record.properties as Record<string, unknown>)) {
      properties[key] = toGeminiSchema(value);
    }
    output.properties = properties;
    output.type ??= "OBJECT";
  }
  if (record.items) {
    output.items = toGeminiSchema(record.items);
    output.type ??= "ARRAY";
  }
  if (!output.type) output.type = "OBJECT";
  return output;
}

export const googleAdapter: ProviderAdapter = async function* googleAdapter(request) {
  const modelId = request.model.replace(/^models\//, "");
  if (request.nativeSearch && /^gemini-1\.0/i.test(modelId)) {
    throw new Error(
      `${modelId} does not support Google Search grounding. Disable native web search in provider settings or choose a newer Gemini model.`,
    );
  }
  const contents = await toGeminiContents(request.messages, request.loadImage);
  if (contents.length === 0) throw new Error("There is no message to send to Gemini.");
  const generationConfig: Record<string, unknown> = {
    maxOutputTokens: request.provider.maxTokens ?? 8192,
  };
  // Thought summaries only arrive when requested via thinkingConfig; Gemini
  // 1.5 predates the field and rejects it.
  const thinkingBudget = request.thinking?.budgetTokens ?? 0;
  if (thinkingBudget > 0 && !/^gemini-1\.5/i.test(modelId)) {
    generationConfig.thinkingConfig = { includeThoughts: true, thinkingBudget };
  }
  const tools: Array<Record<string, unknown>> = [];
  if (request.tools.length > 0) {
    tools.push({
      functionDeclarations: request.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: toGeminiSchema(tool.parameters),
      })),
    });
  }
  if (request.nativeSearch) {
    if (/^gemini-1\.5/i.test(modelId)) {
      tools.push({ googleSearchRetrieval: {} });
    } else {
      tools.push({ googleSearch: {} });
    }
  }
  const body: Record<string, unknown> = {
    contents,
    systemInstruction: { parts: [{ text: request.system }] },
    generationConfig,
  };
  if (tools.length > 0) body.tools = tools;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "text/event-stream",
  };
  if (request.provider.apiKey) headers["x-goog-api-key"] = request.provider.apiKey;

  let response: Response;
  try {
    response = await fetch(geminiEndpoint(request.provider.baseUrl, modelId), {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: request.signal,
    });
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw networkError(error, request.provider);
  }
  if (!response.ok) throw await responseError(response, request.provider.name);
  if (!response.body) throw new Error(`${request.provider.name} returned an empty stream.`);

  let text = "";
  let reasoningText = "";
  let usage: Usage | undefined;
  let finishReason = "";
  let blockReason = "";
  const toolCalls: ToolCallPart[] = [];
  const queries: string[] = [];
  const sources = new Map<string, SearchResult>();
  let callCounter = 0;

  const consumeChunk = function* (chunk: Record<string, unknown>): Generator<ProviderEvent, void, void> {
    const rawUsage = chunk.usageMetadata as
      | {
          promptTokenCount?: number;
          candidatesTokenCount?: number;
          totalTokenCount?: number;
        }
      | undefined;
    if (rawUsage) {
      usage = {};
      if (typeof rawUsage.promptTokenCount === "number") usage.input = rawUsage.promptTokenCount;
      if (typeof rawUsage.candidatesTokenCount === "number") usage.output = rawUsage.candidatesTokenCount;
      yield { type: "usage", usage };
    }
    const feedback = chunk.promptFeedback as { blockReason?: string } | undefined;
    if (feedback?.blockReason) blockReason = feedback.blockReason;
    const candidates = chunk.candidates as
      | Array<{
          content?: { parts?: GeminiPart[] };
          finishReason?: string;
          groundingMetadata?: {
            webSearchQueries?: unknown;
            groundingChunks?: Array<{ web?: { uri?: unknown; title?: unknown } }>;
          };
        }>
      | undefined;
    const candidate = candidates?.[0];
    if (!candidate) return;
    if (candidate.finishReason) finishReason = candidate.finishReason;
    for (const part of candidate.content?.parts ?? []) {
      if (part.thought === true) {
        if (typeof part.text === "string" && part.text) {
          reasoningText += part.text;
          yield { type: "reasoning", text: part.text };
        }
      } else if (typeof part.text === "string" && part.text) {
        text += part.text;
        yield { type: "text", text: part.text };
      }
      if (part.functionCall && typeof part.functionCall.name === "string") {
        callCounter += 1;
        const callArgs: Record<string, unknown> =
          part.functionCall.args && typeof part.functionCall.args === "object"
            ? part.functionCall.args
            : {};
        const call: ToolCallPart = {
          type: "tool_call",
          id: `gemini_${Date.now()}_${callCounter}_${randomId(2)}`,
          name: part.functionCall.name,
          args: callArgs,
        };
        if (typeof part.thoughtSignature === "string" && part.thoughtSignature) {
          call.thoughtSignature = part.thoughtSignature;
        }
        toolCalls.push(call);
        // Gemini delivers call arguments whole rather than as JSON deltas;
        // emit one snapshot so the UI can preview the call mid-stream.
        yield { type: "tool_args", index: callCounter, id: call.id, name: call.name, args: callArgs };
      }
    }
    const grounding = candidate.groundingMetadata;
    if (grounding) {
      if (Array.isArray(grounding.webSearchQueries)) {
        for (const query of grounding.webSearchQueries) {
          if (typeof query === "string" && query.trim() && !queries.includes(query.trim())) {
            queries.push(query.trim());
          }
        }
      }
      for (const item of grounding.groundingChunks ?? []) {
        const uri = item.web?.uri;
        const title = item.web?.title;
        if (typeof uri !== "string" || sources.has(uri)) continue;
        sources.set(uri, {
          title: typeof title === "string" && title ? title : uri,
          url: uri,
        });
      }
    }
  };

  try {
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("text/event-stream")) {
      for await (const message of readSse(response.body)) {
        if (!message.data) continue;
        let chunk: Record<string, unknown>;
        try {
          chunk = JSON.parse(message.data) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (chunk.error) {
          const rawError = chunk.error;
          const detail =
            typeof rawError === "object" && rawError !== null && "message" in rawError
              ? String((rawError as { message?: unknown }).message)
              : String(rawError);
          throw new Error(`${request.provider.name}: ${detail}`);
        }
        yield* consumeChunk(chunk);
      }
    } else {
      const raw = await response.text();
      let data: unknown;
      try {
        data = JSON.parse(raw);
      } catch {
        throw new Error(`${request.provider.name} returned a response that was not JSON or SSE.`);
      }
      const chunks = Array.isArray(data) ? data : [data];
      for (const chunk of chunks) {
        if (chunk && typeof chunk === "object") {
          yield* consumeChunk(chunk as Record<string, unknown>);
        }
      }
    }
  } catch (error) {
    if (isAbortError(error)) throw error;
    if (error instanceof Error && error.message.startsWith(request.provider.name)) throw error;
    throw networkError(error, request.provider);
  }

  if (blockReason) {
    throw new Error(`Gemini blocked the response (${blockReason}). Try rephrasing the request.`);
  }

  const parts: Array<ReasoningPart | TextPart | SearchPart | ToolCallPart> = [];
  if (reasoningText.trim()) parts.push({ type: "reasoning", text: reasoningText });
  if (text.trim()) parts.push({ type: "text", text: text.trim() });
  if (queries.length > 0 || sources.size > 0) {
    const searchPart: SearchPart = {
      type: "search",
      query: queries[0] ?? "",
      results: [...sources.values()],
    };
    parts.push(searchPart);
    yield { type: "search", query: searchPart.query, results: searchPart.results };
  }
  for (const call of toolCalls) {
    parts.push(call);
    yield { type: "tool_call", call };
  }
  if (finishReason === "MAX_TOKENS") {
    yield {
      type: "notice",
      message: "Gemini stopped at its output limit; increase Max output tokens in provider settings.",
    };
  } else if (finishReason === "SAFETY" || finishReason === "RECITATION") {
    yield { type: "notice", message: `Gemini stopped early (${finishReason}).` };
  }
  if (parts.length === 0) {
    yield { type: "notice", message: "Gemini returned no text or tool calls." };
  }
  return { parts, usage };
};
