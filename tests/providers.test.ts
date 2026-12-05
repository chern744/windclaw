import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { anthropicAdapter, anthropicEndpoint } from "../src/providers/anthropic.ts";
import {
  parsePartialToolArguments,
  toolArgsPreviewDue,
} from "../src/providers/common.ts";
import { googleAdapter } from "../src/providers/google.ts";
import { openAiAdapter } from "../src/providers/openai.ts";
import type {
  ChatMessage,
  MessagePart,
  ProviderEvent,
  ProviderRequest,
  ProviderResult,
  ReasoningPart,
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

async function startSseServer(
  chunks:
    | unknown[]
    | ((index: number, body: Record<string, unknown>) => unknown[]),
  delayMs = 0,
): Promise<SseServer> {
  const captured: CapturedRequest[] = [];
  const server = http.createServer((req, res) => {
    void (async () => {
      const parts: Buffer[] = [];
      for await (const chunk of req) {
        parts.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const text = Buffer.concat(parts).toString("utf8");
      const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      captured.push({
        method: req.method ?? "GET",
        path: req.url ?? "/",
        body,
      });
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      const output = typeof chunks === "function" ? chunks(captured.length - 1, body) : chunks;
      for (const chunk of output) {
        res.write(`data: ${typeof chunk === "string" ? chunk : JSON.stringify(chunk)}\n\n`);
        // Pacing matters for previews: they are throttled by elapsed time, so
        // instantly-written fragments would only ever produce one preview.
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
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

test("OpenAI adapter keeps DeepSeek reasoning across a tool follow-up", async () => {
  const server = await startSseServer((index) => {
    if (index === 0) {
      return [
        { choices: [{ index: 0, delta: { reasoning_content: "Need to inspect " } }] },
        { choices: [{ index: 0, delta: { reasoning_content: "the folder." } }] },
        {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_ls",
                    function: { name: "ls", arguments: '{"path":"."}' },
                  },
                ],
              },
            },
          ],
        },
        { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
        "[DONE]",
      ];
    }
    return [
      { choices: [{ index: 0, delta: { reasoning_content: "The folder is empty. " } }] },
      { choices: [{ index: 0, delta: { content: "Done." } }] },
      {
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      },
      "[DONE]",
    ];
  });
  const provider = {
    id: "deepseek",
    name: "DeepSeek Mock",
    kind: "openai" as const,
    baseUrl: `${server.url}/v1`,
    apiKey: "sk-test",
  };
  const tools = [
    {
      name: "ls",
      description: "List files",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
      },
    },
  ];
  try {
    const first = await collect(
      openAiAdapter(
        baseRequest({ provider, model: "deepseek-flash", tools }),
      ),
    );
    const streamedReasoning = first.events
      .filter((event) => event.type === "reasoning")
      .map((event) => (event.type === "reasoning" ? event.text : ""))
      .join("");
    assert.equal(streamedReasoning, "Need to inspect the folder.");
    const firstReasoning = first.result.parts.find(
      (part): part is ReasoningPart => part.type === "reasoning",
    );
    assert.equal(firstReasoning?.text, "Need to inspect the folder.");
    const call = first.result.parts.find(
      (part): part is ToolCallPart => part.type === "tool_call",
    );
    assert.equal(call?.name, "ls");
    assert.ok(call?.id);

    const assistant: ChatMessage = {
      id: "assistant-1",
      role: "assistant",
      parts: first.result.parts,
      createdAt: Date.now(),
    };
    const toolResult: ChatMessage = {
      id: "tool-1",
      role: "tool",
      parts: [
        {
          type: "tool_result",
          id: call!.id,
          name: "ls",
          content: "./\n  (empty)",
        },
      ],
      createdAt: Date.now(),
    };
    const second = await collect(
      openAiAdapter(
        baseRequest({
          provider,
          model: "deepseek-flash",
          tools,
          messages: [userMessage("Hello"), assistant, toolResult],
        }),
      ),
    );

    const body = server.captured[1]?.body as {
      messages?: Array<Record<string, unknown>>;
    };
    const echoed = body.messages?.find((message) => message.role === "assistant");
    assert.equal(echoed?.reasoning_content, "Need to inspect the folder.");
    assert.ok(Array.isArray(echoed?.tool_calls));
    const text = second.events
      .filter((event) => event.type === "text")
      .map((event) => (event.type === "text" ? event.text : ""))
      .join("");
    assert.equal(text, "Done.");
    const finalReasoning = second.result.parts.find(
      (part): part is ReasoningPart => part.type === "reasoning",
    );
    assert.equal(finalReasoning?.text, "The folder is empty. ");
  } finally {
    await server.close();
  }
});

test("OpenAI adapter keeps tool replies contiguous when a tool returns images", async () => {
  const server = await startSseServer([
    { choices: [{ index: 0, delta: { content: "ok" } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    "[DONE]",
  ]);
  const provider = {
    id: "deepseek",
    name: "DeepSeek Mock",
    kind: "openai" as const,
    baseUrl: `${server.url}/v1`,
    apiKey: "sk-test",
  };
  const assistant: ChatMessage = {
    id: "assistant-1",
    role: "assistant",
    parts: [
      { type: "tool_call", id: "call_a", name: "screenshot", args: {} },
      { type: "tool_call", id: "call_b", name: "read", args: {} },
    ],
    createdAt: Date.now(),
  };
  const withImage: ChatMessage = {
    id: "tool-1",
    role: "tool",
    parts: [
      {
        type: "tool_result",
        id: "call_a",
        name: "screenshot",
        content: "saved shot.png",
        images: [{ mediaId: "shot", mime: "image/png" }],
      },
    ],
    createdAt: Date.now(),
  };
  const plainResult: ChatMessage = {
    id: "tool-2",
    role: "tool",
    parts: [{ type: "tool_result", id: "call_b", name: "read", content: "file body" }],
    createdAt: Date.now(),
  };
  try {
    await collect(
      openAiAdapter(
        baseRequest({
          provider,
          model: "deepseek-flash",
          messages: [userMessage("Go"), assistant, withImage, plainResult],
        }),
      ),
    );
    const body = server.captured[0]?.body as {
      messages?: Array<Record<string, unknown>>;
    };
    const messages = body.messages ?? [];
    // DeepSeek rejects any non-tool message between the assistant tool_calls
    // and the whole block of matching tool replies.
    assert.deepEqual(
      messages.map((message) => message.role),
      ["system", "user", "assistant", "tool", "tool", "user"],
    );
    assert.ok(Array.isArray(messages[2]?.tool_calls));
    assert.deepEqual(
      messages.slice(3, 5).map((message) => message.tool_call_id),
      ["call_a", "call_b"],
    );
    const imageMessage = messages[5]!;
    const content = imageMessage.content as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(content));
    assert.ok(content.some((part) => part.type === "image_url"));
    assert.ok(content.some((part) => typeof part.text === "string" && part.text.includes("screenshot")));
  } finally {
    await server.close();
  }
});

test("Anthropic endpoint maps DeepSeek's OpenAI root to its Anthropic path", () => {
  // DeepSeek serves the Messages protocol under /anthropic; the base URL users
  // have configured (from the OpenAI-style preset) must still reach it.
  assert.equal(
    anthropicEndpoint("https://api.deepseek.com"),
    "https://api.deepseek.com/anthropic/v1/messages",
  );
  assert.equal(
    anthropicEndpoint("https://api.deepseek.com/"),
    "https://api.deepseek.com/anthropic/v1/messages",
  );
  assert.equal(
    anthropicEndpoint("https://api.deepseek.com/v1"),
    "https://api.deepseek.com/anthropic/v1/messages",
  );
  // An explicit Anthropic base is left alone.
  assert.equal(
    anthropicEndpoint("https://api.deepseek.com/anthropic"),
    "https://api.deepseek.com/anthropic/v1/messages",
  );
  assert.equal(
    anthropicEndpoint("https://api.deepseek.com/anthropic/v1"),
    "https://api.deepseek.com/anthropic/v1/messages",
  );
  // Other providers keep the standard Anthropic rules.
  assert.equal(anthropicEndpoint("https://api.anthropic.com"), "https://api.anthropic.com/v1/messages");
  assert.equal(anthropicEndpoint("https://api.anthropic.com/v1"), "https://api.anthropic.com/v1/messages");
  assert.equal(
    anthropicEndpoint("https://api.anthropic.com/v1/messages"),
    "https://api.anthropic.com/v1/messages",
  );
  assert.equal(anthropicEndpoint("http://127.0.0.1:8080"), "http://127.0.0.1:8080/v1/messages");
  assert.equal(
    anthropicEndpoint("https://proxy.example.com/anthropic"),
    "https://proxy.example.com/anthropic/v1/messages",
  );
  // A lookalike host is not DeepSeek.
  assert.equal(
    anthropicEndpoint("https://api.deepseek.com.evil.test/v1"),
    "https://api.deepseek.com.evil.test/v1/messages",
  );
});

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
      type: "content_block_start",
      index: 4,
      content_block: { type: "thinking", thinking: "" },
    },
    {
      type: "content_block_delta",
      index: 4,
      delta: { type: "thinking_delta", thinking: "Plan the " },
    },
    {
      type: "content_block_delta",
      index: 4,
      delta: { type: "thinking_delta", thinking: "answer." },
    },
    {
      type: "content_block_delta",
      index: 4,
      delta: { type: "signature_delta", signature: "sig-123" },
    },
    { type: "content_block_stop", index: 4 },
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
    // The system prompt is a block array so it can carry a cache breakpoint.
    assert.deepEqual(body?.system, [
      { type: "text", text: "You are a test.", cache_control: { type: "ephemeral" } },
    ]);
    const tools = body?.tools as Array<Record<string, unknown>>;
    const readTool = tools.find((tool) => tool.name === "read");
    assert.ok(readTool);
    // The last client tool ends the cached tools prefix; a server tool added
    // after it must stay unmarked.
    assert.deepEqual(readTool.cache_control, { type: "ephemeral" });
    const searchTool = tools.find((tool) => tool.type === "web_search_20250305");
    assert.ok(searchTool);
    assert.equal(searchTool.cache_control, undefined);
    // The last message ends the cached conversation prefix.
    const sentMessages = body?.messages as Array<{
      role: string;
      content: Array<Record<string, unknown>>;
    }>;
    assert.deepEqual(sentMessages.at(-1)?.content.at(-1)?.cache_control, {
      type: "ephemeral",
    });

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

    const reasoningEvent = events.find((event) => event.type === "reasoning");
    assert.ok(reasoningEvent && reasoningEvent.type === "reasoning");
    assert.equal(reasoningEvent.text, "Plan the ");

    assert.deepEqual(result.usage, { input: 15, output: 5 });
    const reasoningPart = result.parts.find(
      (part): part is ReasoningPart => part.type === "reasoning",
    );
    assert.equal(reasoningPart?.text, "Plan the answer.");
    assert.equal(reasoningPart?.signature, "sig-123");
    assert.equal(result.parts[0]?.type, "reasoning");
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

test("Anthropic adapter retries without cache breakpoints when an endpoint rejects them", async () => {
  const captured: Array<Record<string, unknown>> = [];
  const server = http.createServer((req, res) => {
    void (async () => {
      const parts: Buffer[] = [];
      for await (const chunk of req) {
        parts.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      captured.push(
        parts.length === 0
          ? {}
          : (JSON.parse(Buffer.concat(parts).toString("utf8")) as Record<string, unknown>),
      );
      if (captured.length === 1) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: { message: "cache_control: Extra inputs are not permitted" },
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 3 } } })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Ok." } })}\n\n`,
      );
      res.write(`data: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: "message_stop" })}\n\n`);
      res.end();
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  const port = await listen(server);
  try {
    const { events } = await collect(
      anthropicAdapter(
        baseRequest({
          provider: {
            id: "compat",
            name: "Compat Mock",
            kind: "anthropic",
            baseUrl: `http://127.0.0.1:${port}`,
            apiKey: "sk-test",
          },
          tools: [
            {
              name: "read",
              description: "Read a file",
              parameters: { type: "object", properties: {} },
            },
          ],
        }),
      ),
    );

    assert.equal(captured.length, 2);
    const first = captured[0]!;
    assert.ok(Array.isArray(first.system));
    const firstTools = first.tools as Array<Record<string, unknown>>;
    assert.ok(firstTools.some((tool) => tool.cache_control));

    const retry = captured[1]!;
    assert.equal(retry.system, "You are a test.");
    const retryTools = retry.tools as Array<Record<string, unknown>>;
    assert.ok(retryTools.every((tool) => tool.cache_control === undefined));
    const retryMessages = retry.messages as Array<{
      content: Array<Record<string, unknown>>;
    }>;
    assert.ok(
      retryMessages.every((message) =>
        message.content.every((block) => block.cache_control === undefined),
      ),
    );

    const text = events
      .filter((event) => event.type === "text")
      .map((event) => (event.type === "text" ? event.text : ""))
      .join("");
    assert.equal(text, "Ok.");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Gemini adapter streams text, grounding sources, usage, and function calls", async () => {
  const server = await startSseServer([
    {
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 },
      candidates: [
        {
          content: { parts: [{ text: "Consider ", thought: true }, { text: "Hi " }] },
        },
      ],
    },
    {
      candidates: [
        {
          content: {
            parts: [
              { text: "there" },
              {
                functionCall: { name: "read", args: { path: "src/b.ts" } },
                thoughtSignature: "thought-sig",
              },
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

    const reasoningEvent = events.find((event) => event.type === "reasoning");
    assert.ok(reasoningEvent && reasoningEvent.type === "reasoning");
    assert.equal(reasoningEvent.text, "Consider ");

    const callEvent = events.find((event) => event.type === "tool_call");
    assert.ok(callEvent && callEvent.type === "tool_call");
    assert.equal(callEvent.call.name, "read");
    assert.deepEqual(callEvent.call.args, { path: "src/b.ts" });
    assert.equal(callEvent.call.thoughtSignature, "thought-sig");
    assert.deepEqual(result.usage, { input: 10, output: 2 });
    const types = result.parts.map((part: MessagePart) => part.type);
    assert.deepEqual(types, ["reasoning", "text", "search", "tool_call"]);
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

test("parsePartialToolArguments decodes every complete field of a prefix", () => {
  const full = {
    path: "notes.md",
    content: '# Hi\n\nquote "q" and a backslash \\ plus é',
    replaceAll: true,
    count: 3,
    ratio: 1.5,
    nothing: null,
  };
  assert.deepEqual(parsePartialToolArguments(JSON.stringify(full)), full);

  // A field that has not started yet is absent, not empty.
  assert.deepEqual(parsePartialToolArguments('{"path":"a.md"}'), { path: "a.md" });
  assert.deepEqual(parsePartialToolArguments(""), {});
  assert.deepEqual(parsePartialToolArguments("{\"pa"), {});
  assert.deepEqual(parsePartialToolArguments('{"path":'), {});
  assert.deepEqual(parsePartialToolArguments("[1,2]"), {});
});

test("parsePartialToolArguments decodes a string that is still streaming", () => {
  // Everything decoded so far is a prefix of the finished value.
  const partial = parsePartialToolArguments('{"path":"a.md","content":"# Hel');
  assert.equal(partial.path, "a.md");
  assert.equal(partial.content, "# Hel");

  // Escapes are decoded, not shown raw.
  assert.equal(
    parsePartialToolArguments('{"content":"line\\nnext\\ttab \\"quoted\\"').content,
    'line\nnext\ttab "quoted"',
  );
  assert.equal(parsePartialToolArguments('{"content":"caf\\u00e9 ok').content, "café ok");

  // A lone backslash, an unfinished escape, or a half UTF-16 pair is held back.
  assert.equal(parsePartialToolArguments('{"content":"text\\').content, "text");
  assert.equal(parsePartialToolArguments('{"content":"caf\\u00').content, "caf");
  assert.equal(
    parsePartialToolArguments(`{"content":"${"\ud83d"}`).content,
    "",
  );
});

test("parsePartialToolArguments skips values that are still incomplete", () => {
  assert.deepEqual(
    parsePartialToolArguments('{"path":"a.md","opts":{"a":1'),
    { path: "a.md" },
  );
  assert.deepEqual(
    parsePartialToolArguments('{"path":"a.md","items":[1,{"k":"v}"'),
    { path: "a.md" },
  );
  // A finished nested value is carried whole, including braces in strings.
  const withNested = parsePartialToolArguments(
    '{"items":[1,{"k":"v}"}],"content":"body',
  );
  assert.deepEqual(withNested.items, [1, { k: "v}" }]);
  assert.equal(withNested.content, "body");
});

test("toolArgsPreviewDue throttles by size and never immediately repeats", () => {
  assert.equal(toolArgsPreviewDue(0, 10), true, "the first preview is always due");
  assert.equal(toolArgsPreviewDue(Date.now(), 10), false);
  assert.equal(toolArgsPreviewDue(Date.now() - 300, 1_000_000), true);
});

test("OpenAI adapter previews tool arguments as they stream", async () => {
  const args = JSON.stringify({ path: "notes.md", content: "one two three four" });
  const fragments = args.match(/[\s\S]{1,6}/g) ?? [args];
  const server = await startSseServer(
    [
      ...fragments.map((fragment, index) => ({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  ...(index === 0 ? { id: "call_write", type: "function" } : {}),
                  function: {
                    ...(index === 0 ? { name: "write" } : {}),
                    arguments: fragment,
                  },
                },
              ],
            },
          },
        ],
      })),
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
      "[DONE]",
    ],
    60,
  );
  try {
    const { events, result } = await collect(
      openAiAdapter(
        baseRequest({
          provider: {
            id: "openai-mock",
            name: "Test Provider",
            kind: "openai",
            baseUrl: `${server.url}/v1`,
            apiKey: "sk-test",
          },
        }),
      ),
    );
    const previews = events.filter((event) => event.type === "tool_args");
    assert.ok(previews.length >= 2, `expected several previews, got ${previews.length}`);
    const contents = previews
      .map((event) => event.args.content)
      .filter((value): value is string => typeof value === "string");
    assert.ok(contents.length >= 2);
    assert.ok(new Set(contents).size >= 2, "content grows across previews");
    for (const value of contents) {
      assert.ok(
        "one two three four".startsWith(value),
        "each preview decodes a prefix of the finished value",
      );
    }
    assert.equal(contents[contents.length - 1], "one two three four");
    assert.ok(previews.every((event) => event.id === "call_write"));
    assert.ok(previews.every((event) => event.name === "write"));

    // The call itself still uses the complete arguments.
    const callEvent = events.find((event) => event.type === "tool_call");
    assert.ok(callEvent && callEvent.type === "tool_call");
    assert.deepEqual(callEvent.call.args, { path: "notes.md", content: "one two three four" });
    assert.deepEqual(
      result.parts.filter((part) => part.type === "tool_call").map((part) => part.id),
      ["call_write"],
    );
  } finally {
    await server.close();
  }
});

test("Anthropic adapter previews tool arguments from input_json_delta", async () => {
  const fragments = ['{"path":"a.ts",', '"content":"alpha ', "beta gamma\"}"];
  const server = await startSseServer(
    [
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "tool_1", name: "write", input: {} },
      },
      ...fragments.map((fragment) => ({
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: fragment },
      })),
      { type: "content_block_stop", index: 0 },
    ],
    60,
  );
  try {
    const { events, result } = await collect(
      anthropicAdapter(
        baseRequest({
          provider: {
            id: "claude",
            name: "Claude Mock",
            kind: "anthropic",
            baseUrl: server.url,
            apiKey: "sk",
          },
        }),
      ),
    );
    const previews = events.filter((event) => event.type === "tool_args");
    assert.ok(previews.length >= 2, `expected several previews, got ${previews.length}`);
    const last = previews[previews.length - 1]!;
    assert.equal(last.args.content, "alpha beta gamma");
    assert.equal(last.id, "tool_1");
    const callEvent = events.find((event) => event.type === "tool_call");
    assert.ok(callEvent && callEvent.type === "tool_call");
    assert.deepEqual(callEvent.call.args, { path: "a.ts", content: "alpha beta gamma" });
    assert.equal(result.parts.filter((part) => part.type === "tool_call").length, 1);
  } finally {
    await server.close();
  }
});

test("Gemini adapter previews a function call mid-stream", async () => {
  const server = await startSseServer([
    { candidates: [{ content: { parts: [{ text: "Writing it now." }] } }] },
    {
      candidates: [
        {
          content: {
            parts: [
              { functionCall: { name: "write", args: { path: "g.md", content: "gem" } } },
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
            apiKey: "sk",
          },
          model: "gemini-2.0-flash",
        }),
      ),
    );
    // Gemini sends whole arguments, so there is exactly one complete preview.
    const previews = events.filter((event) => event.type === "tool_args");
    assert.equal(previews.length, 1);
    assert.equal(previews[0]!.name, "write");
    assert.deepEqual(previews[0]!.args, { path: "g.md", content: "gem" });
    // It arrives before the call is finalized at the end of the stream.
    const order = events.map((event) => event.type);
    assert.ok(order.indexOf("tool_args") < order.indexOf("tool_call"));
    assert.equal(result.parts.filter((part) => part.type === "tool_call").length, 1);
  } finally {
    await server.close();
  }
});

test("Anthropic and Google adapters request thinking only when configured", async () => {
  const anthropicChunks = [
    {
      type: "message_start",
      message: { usage: { input_tokens: 10 } },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  const anthropic = await startSseServer(anthropicChunks);
  try {
    const base = {
      provider: {
        id: "claude",
        name: "Claude Mock",
        kind: "anthropic" as const,
        baseUrl: anthropic.url,
        apiKey: "sk-anthropic",
      },
      model: "claude-test",
    };
    await collect(anthropicAdapter(baseRequest({ ...base, thinking: { budgetTokens: 2048 } })));
    const withThinking = anthropic.captured[0]?.body;
    assert.deepEqual(withThinking?.thinking, { type: "enabled", budget_tokens: 2048 });

    await collect(anthropicAdapter(baseRequest(base)));
    const withoutThinking = anthropic.captured[1]?.body;
    assert.equal(withoutThinking?.thinking, undefined);
  } finally {
    await anthropic.close();
  }

  const googleChunks = [
    {
      candidates: [{ content: { parts: [{ text: "Hi" }] }, finishReason: "STOP" }],
    },
  ];
  const google = await startSseServer(googleChunks);
  try {
    const base = {
      provider: {
        id: "gemini",
        name: "Gemini Mock",
        kind: "google" as const,
        baseUrl: `${google.url}/v1beta`,
        apiKey: "sk-google",
      },
      model: "gemini-2.5-flash",
    };
    await collect(googleAdapter(baseRequest({ ...base, thinking: { budgetTokens: 2048 } })));
    const withThinking = google.captured[0]?.body;
    const config1 = withThinking?.generationConfig as Record<string, unknown> | undefined;
    assert.deepEqual(config1?.thinkingConfig, { includeThoughts: true, thinkingBudget: 2048 });

    await collect(googleAdapter(baseRequest(base)));
    const withoutThinking = google.captured[1]?.body;
    const config2 = withoutThinking?.generationConfig as Record<string, unknown> | undefined;
    assert.equal(config2?.thinkingConfig, undefined);
  } finally {
    await google.close();
  }
});
