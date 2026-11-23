import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { anthropicAdapter } from "../src/providers/anthropic.ts";
import { googleAdapter } from "../src/providers/google.ts";
import type {
  ChatMessage,
  MessagePart,
  ProviderEvent,
  ProviderRequest,
  ProviderResult,
  SearchPart,
  ToolCallPart,
} from "../src/types.ts";

interface CapturedRequest {
  method: string;
  path: string;
  body: Record<string, unknown>;
}

interface SseServer {
  url: string;
  captured: CapturedRequest[];
  close: () => Promise<void>;
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

async function startSseServer(chunks: unknown[]): Promise<SseServer> {
  const captured: CapturedRequest[] = [];
  const server = http.createServer((req, res) => {
    void (async () => {
      const parts: Buffer[] = [];
      for await (const chunk of req) {
        parts.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const text = Buffer.concat(parts).toString("utf8");
      captured.push({
        method: req.method ?? "GET",
        path: req.url ?? "/",
        body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
      });
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      for (const chunk of chunks) {
        res.write(`data: ${typeof chunk === "string" ? chunk : JSON.stringify(chunk)}\n\n`);
      }
      res.end();
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  const port = await listen(server);
  return {
    url: `http://127.0.0.1:${port}`,
    captured,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function userMessage(text: string): ChatMessage {
  return { id: "m1", role: "user", parts: [{ type: "text", text }], createdAt: Date.now() };
}

async function collect(
  generator: AsyncGenerator<ProviderEvent, ProviderResult, void>,
): Promise<{ events: ProviderEvent[]; result: ProviderResult }> {
  const events: ProviderEvent[] = [];
  while (true) {
    const next = await generator.next();
    if (next.done) return { events, result: next.value };
    events.push(next.value);
  }
}

function baseRequest(overrides: Partial<ProviderRequest>): ProviderRequest {
  return {
    provider: {
      id: "test",
      name: "Test Provider",
      kind: "openai",
      baseUrl: "http://127.0.0.1:1",
      apiKey: "sk-test",
    },
    model: "test-model",
    system: "You are a test.",
    messages: [userMessage("Hello")],
    tools: [],
    nativeSearch: false,
    loadImage: async () => ({ data: "aGVsbG8=", mime: "image/png" }),
    signal: new AbortController().signal,
    ...overrides,
  };
}

test("Anthropic adapter streams text, native search, usage, and tool calls", async () => {
  const server = await startSseServer([
    {
      type: "message_start",
      message: {
        usage: {
          input_tokens: 10,
          cache_creation_input_tokens: 2,
          cache_read_input_tokens: 3,
        },
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "server_tool_use", id: "srv_1", name: "web_search", input: {} },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: '{"query":"windclaw news"}' },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "content_block_start",
      index: 1,
      content_block: {
        type: "web_search_tool_result",
        tool_use_id: "srv_1",
        content: [
          {
            type: "web_search_result",
            title: "Windclaw release",
            url: "https://example.test/windclaw",
            page_age: "2 days",
          },
        ],
      },
    },
    {
      type: "content_block_start",
      index: 2,
      content_block: { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 2,
      delta: { type: "text_delta", text: "Hello " },
    },
    {
      type: "content_block_delta",
      index: 2,
      delta: { type: "text_delta", text: "world" },
    },
    { type: "content_block_stop", index: 2 },
    {
      type: "content_block_start",
      index: 3,
      content_block: { type: "tool_use", id: "tool_1", name: "read", input: {} },
    },
    {
      type: "content_block_delta",
      index: 3,
      delta: { type: "input_json_delta", partial_json: '{"path":"src/a.ts"}' },
    },
    { type: "content_block_stop", index: 3 },
    {
      type: "message_delta",
      delta: { stop_reason: "tool_use" },
      usage: { output_tokens: 5 },
    },
    { type: "message_stop" },
  ]);
  try {
    const { events, result } = await collect(
      anthropicAdapter(
        baseRequest({
          provider: {
            id: "claude",
            name: "Claude Mock",
            kind: "anthropic",
            baseUrl: server.url,
            apiKey: "sk-anthropic",
          },
          model: "claude-test",
          tools: [
            {
              name: "read",
              description: "Read a file",
              parameters: {
                type: "object",
                properties: { path: { type: "string" } },
                required: ["path"],
              },
            },
          ],
          nativeSearch: true,
        }),
      ),
    );

    const body = server.captured[0]?.body;
    assert.equal(server.captured[0]?.path, "/v1/messages");
    assert.equal(body?.model, "claude-test");
    assert.equal(body?.system, "You are a test.");
    const tools = body?.tools as Array<Record<string, unknown>>;
    assert.ok(tools.some((tool) => tool.name === "read"));
    assert.ok(
      tools.some(
        (tool) => tool.type === "web_search_20250305" && tool.name === "web_search",
      ),
    );

    const searchEvent = events.find((event) => event.type === "search");
    assert.ok(searchEvent && searchEvent.type === "search");
    assert.equal(searchEvent.query, "windclaw news");
    assert.equal(searchEvent.results?.[0]?.url, "https://example.test/windclaw");
    assert.equal(searchEvent.results?.[0]?.title, "Windclaw release");
    assert.equal(searchEvent.results?.[0]?.snippet, "Indexed 2 days");

    const text = events
      .filter((event) => event.type === "text")
      .map((event) => (event.type === "text" ? event.text : ""))
      .join("");
    assert.equal(text, "Hello world");

    const callEvent = events.find((event) => event.type === "tool_call");
    assert.ok(callEvent && callEvent.type === "tool_call");
    assert.equal(callEvent.call.name, "read");
    assert.deepEqual(callEvent.call.args, { path: "src/a.ts" });

    assert.deepEqual(result.usage, { input: 15, output: 5 });
    const searchPart = result.parts.find((part): part is SearchPart => part.type === "search");
    assert.equal(searchPart?.query, "windclaw news");
    const toolPart = result.parts.find(
      (part): part is ToolCallPart => part.type === "tool_call",
    );
    assert.equal(toolPart?.name, "read");
  } finally {
    await server.close();
  }
});

test("Gemini adapter streams text, grounding sources, usage, and function calls", async () => {
  const server = await startSseServer([
    {
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 },
      candidates: [
        {
          content: { parts: [{ text: "Hi " }] },
        },
      ],
    },
    {
      candidates: [
        {
          content: {
            parts: [
              { text: "there" },
              { functionCall: { name: "read", args: { path: "src/b.ts" } } },
            ],
          },
          groundingMetadata: {
            webSearchQueries: ["windclaw docs"],
            groundingChunks: [
              { web: { uri: "https://example.test/docs", title: "Windclaw docs" } },
              { web: { uri: "https://example.test/docs", title: "Duplicate" } },
            ],
          },
          finishReason: "STOP",
        },
      ],
    },
  ]);
  try {
    const { events, result } = await collect(
      googleAdapter(
        baseRequest({
          provider: {
            id: "gemini",
            name: "Gemini Mock",
            kind: "google",
            baseUrl: `${server.url}/v1beta`,
            apiKey: "sk-google",
          },
          model: "gemini-2.0-flash",
          tools: [
            {
              name: "read",
              description: "Read a file",
              parameters: {
                type: "object",
                properties: { path: { type: "string", description: "Path" } },
                required: ["path"],
              },
            },
          ],
          nativeSearch: true,
        }),
      ),
    );

    const body = server.captured[0]?.body;
    assert.match(server.captured[0]?.path ?? "", /\/v1beta\/models\/gemini-2\.0-flash:streamGenerateContent/);
    const contents = body?.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    assert.equal(contents[0]?.role, "user");
    assert.equal(contents[0]?.parts[0]?.text, "Hello");
    const tools = body?.tools as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(tools[0]?.functionDeclarations));
    assert.ok(tools.some((tool) => "googleSearch" in tool));
    const declarations = tools[0]?.functionDeclarations as Array<Record<string, unknown>>;
    const parameters = declarations[0]?.parameters as Record<string, unknown>;
    assert.equal(parameters.type, "OBJECT");
    assert.equal((parameters.properties as Record<string, unknown>).path instanceof Object, true);

    const text = events
      .filter((event) => event.type === "text")
      .map((event) => (event.type === "text" ? event.text : ""))
      .join("");
    assert.equal(text, "Hi there");

    const searchEvent = events.find((event) => event.type === "search");
    assert.ok(searchEvent && searchEvent.type === "search");
    assert.equal(searchEvent.query, "windclaw docs");
    assert.equal(searchEvent.results?.length, 1);
    assert.equal(searchEvent.results?.[0]?.url, "https://example.test/docs");

    const callEvent = events.find((event) => event.type === "tool_call");
    assert.ok(callEvent && callEvent.type === "tool_call");
    assert.equal(callEvent.call.name, "read");
    assert.deepEqual(callEvent.call.args, { path: "src/b.ts" });
    assert.deepEqual(result.usage, { input: 10, output: 2 });
    const types = result.parts.map((part: MessagePart) => part.type);
    assert.deepEqual(types, ["text", "search", "tool_call"]);
  } finally {
    await server.close();
  }
});

test("adapters surface provider errors instead of returning empty output", async () => {
  const server = await startSseServer([
    { error: { message: "upstream exploded" } },
  ]);
  try {
    await assert.rejects(
      collect(
        googleAdapter(
          baseRequest({
            provider: {
              id: "gemini",
              name: "Gemini Mock",
              kind: "google",
              baseUrl: `${server.url}/v1beta`,
              apiKey: "sk",
            },
            model: "gemini-2.0-flash",
          }),
        ),
      ),
      /Gemini Mock: upstream exploded/,
    );
  } finally {
    await server.close();
  }

  const anthropicServer = await startSseServer([
    { type: "error", error: { message: "bad key" } },
  ]);
  try {
    await assert.rejects(
      collect(
        anthropicAdapter(
          baseRequest({
            provider: {
              id: "claude",
              name: "Claude Mock",
              kind: "anthropic",
              baseUrl: anthropicServer.url,
              apiKey: "sk",
            },
          }),
        ),
      ),
      /Claude Mock: bad key/,
    );
  } finally {
    await anthropicServer.close();
  }
});
