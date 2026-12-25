import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PROVIDER_PRESETS } from "../src/config.ts";
import { startServer, type RunningServer } from "../src/server.ts";

const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

interface ChatRequest {
  model?: string;
  system?: string;
  messages?: Array<{ role?: string; content?: unknown }>;
  tools?: Array<{ function?: { name?: string } }>;
  stream?: boolean;
}

interface MockState {
  chatRequests: ChatRequest[];
  searchQueries: string[];
}

interface MockProvider {
  url: string;
  state: MockState;
  close: () => Promise<void>;
}

function listen(server: http.Server, host = "127.0.0.1"): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      server.off("error", reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function writeSse(res: http.ServerResponse, chunks: unknown[]): void {
  for (const chunk of chunks) {
    res.write(`data: ${typeof chunk === "string" ? chunk : JSON.stringify(chunk)}\n\n`);
  }
  res.end();
}

async function startMockProvider(): Promise<MockProvider> {
  const state: MockState = { chatRequests: [], searchQueries: [] };
  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/v1/models") {
        const body = JSON.stringify({
          data: [
            { id: "mock-vision", name: "Mock Vision", context_length: 200000 },
            { id: "mock-chat", name: "Mock Chat", context_length: 128000 },
            { id: "text-embedding-3-small" },
          ],
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(body);
        return;
      }

      if (req.method === "GET" && url.pathname === "/search") {
        state.searchQueries.push(url.searchParams.get("q") ?? "");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            results: [
              { title: "Windclaw docs", url: "https://example.test/windclaw", content: "Local-first agent." },
              { title: "Second result", url: "https://example.test/second", content: "More detail." },
              { title: "Third result", url: "https://example.test/third" },
            ],
          }),
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as ChatRequest;
        state.chatRequests.push(body);
        const messages = Array.isArray(body.messages) ? body.messages : [];
        const lastUser = [...messages].reverse().find((message) => message.role === "user");
        const lastUserText = typeof lastUser?.content === "string" ? lastUser.content : "";
        if (/\bblock\b/i.test(lastUserText)) {
          await new Promise<void>((resolve) => setTimeout(resolve, 400));
        }
        const last = messages[messages.length - 1];
        const hasImage =
          Array.isArray(last?.content) &&
          last.content.some(
            (part) =>
              part &&
              typeof part === "object" &&
              (part as { type?: string }).type === "image_url",
          );
        const usedTools = messages.some((message) => message.role === "tool");
        const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
        const summaryRequest = !hasTools;
        const summaryPresent = messages.some(
          (message) =>
            typeof message.content === "string" &&
            message.content.includes("Summary of the earlier conversation"),
        );

        if (hasTools && /\boverflow\b/i.test(lastUserText) && !summaryPresent) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                message:
                  "This model's maximum context length is 8000 tokens. Please reduce the length of the messages.",
              },
            }),
          );
          return;
        }

        if (hasTools && /\bpayload\b/i.test(lastUserText) && !summaryPresent) {
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                message:
                  "Failed to buffer the request body: length limit exceeded",
              },
            }),
          );
          return;
        }

        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });

        if (summaryRequest) {
          writeSse(res, [
            {
              id: "mock",
              choices: [
                {
                  index: 0,
                  delta: {
                    content:
                      "Summary: the user greeted the assistant; the assistant replied with mock markdown.",
                  },
                },
              ],
            },
            {
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: { prompt_tokens: 40, completion_tokens: 14 },
            },
            "[DONE]",
          ]);
          return;
        }

        if (hasImage) {
          writeSse(res, [
            {
              id: "mock",
              choices: [{ index: 0, delta: { content: "I can see the attached image." } }],
            },
            {
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: { prompt_tokens: 20, completion_tokens: 7 },
            },
            "[DONE]",
          ]);
          return;
        }

        if (!usedTools) {
          const wantsAsk = /\bask\b/i.test(lastUserText);
          const wantsOutside = /\boutside\b/i.test(lastUserText);
          const wantsRename = /\brename\b/i.test(lastUserText);
          const wantsDeliver = /\bdeliver\b/i.test(lastUserText);
          const args = wantsAsk
            ? JSON.stringify({
                question: "Which flavor should the demo use?",
                choices: ["Vanilla", "Chocolate"],
              })
            : wantsRename
              ? JSON.stringify({ title: "Renamed by mock" })
              : wantsDeliver
                ? JSON.stringify({ path: "report.txt", name: "Q4 report.txt" })
                : wantsOutside
                  ? JSON.stringify({ path: "../outside-elev/x.txt", content: "granted write\n" })
                  : JSON.stringify({ path: "hello.txt", content: "hello from mock\n" });
          const toolName = wantsAsk
            ? "ask_user"
            : wantsRename
              ? "rename_session"
              : wantsDeliver
                ? "send_file"
                : "write";
          const callId = wantsAsk
            ? "call_mock_ask"
            : wantsRename
              ? "call_mock_rename"
              : wantsDeliver
                ? "call_mock_send"
                : "call_mock_1";
          const fragments = args.match(/[\s\S]{1,8}/g) ?? [args];
          for (let index = 0; index < fragments.length; index += 1) {
            res.write(
              `data: ${JSON.stringify({
                id: "mock",
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: "assistant",
                      tool_calls: [
                        {
                          index: 0,
                          ...(index === 0 ? { id: callId, type: "function" } : {}),
                          function: {
                            ...(index === 0 ? { name: toolName } : {}),
                            arguments: fragments[index],
                          },
                        },
                      ],
                    },
                  },
                ],
              })}\n\n`,
            );
            // Space the fragments out so the time-throttled argument previews
            // actually fire more than once.
            await new Promise((resolve) => setTimeout(resolve, 60));
          }
          writeSse(res, [
            {
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            },
            "[DONE]",
          ]);
          return;
        }

        // The first follow-up step of a steering turn waits briefly so the
        // test can slip a message in while the agent is mid-turn.
        const steered = messages.some(
          (message) =>
            message.role === "user" &&
            typeof message.content === "string" &&
            message.content.includes("steer add"),
        );
        if (/\bsteer\b/i.test(lastUserText) && !steered) {
          await new Promise<void>((resolve) => setTimeout(resolve, 500));
        }
        writeSse(res, [
          { id: "mock", choices: [{ index: 0, delta: { content: steered ? "Steered." : "All " } }] },
          {
            id: "mock",
            choices: [{ index: 0, delta: { content: steered ? "" : "done." } }],
          },
          {
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 12, completion_tokens: 3 },
          },
          "[DONE]",
        ]);
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "not found" } }));
    })().catch((error) => {
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: String(error) } }));
    });
  });
  const port = await listen(server);
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface ApiResult<T> {
  status: number;
  body: T;
}

async function api<T = Record<string, unknown>>(
  base: string,
  route: string,
  init: { method?: string; body?: unknown } = {},
): Promise<ApiResult<T>> {
  const headers: Record<string, string> = {};
  let payload: string | undefined;
  if (init.body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(init.body);
  }
  const response = await fetch(`${base}${route}`, {
    method: init.method ?? "GET",
    headers,
    body: payload,
  });
  const text = await response.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return { status: response.status, body: body as T };
}

interface ParsedEvent {
  event: string;
  data: Record<string, unknown>;
}

function parseSse(raw: string): ParsedEvent[] {
  const events: ParsedEvent[] = [];
  for (const block of raw.replace(/\r\n/g, "\n").split("\n\n")) {
    let event = "message";
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    if (data.length === 0) continue;
    events.push({ event, data: JSON.parse(data.join("\n")) as Record<string, unknown> });
  }
  return events;
}

async function chat(
  base: string,
  body: Record<string, unknown>,
): Promise<{ status: number; events: ParsedEvent[]; raw: string }> {
  const response = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const raw = await response.text();
  return { status: response.status, events: response.ok ? parseSse(raw) : [], raw };
}

function eventsOf(events: ParsedEvent[], name: string): Record<string, unknown>[] {
  return events.filter((event) => event.event === name).map((event) => event.data);
}

/**
 * A provider caches the exact request prefix, so a later payload must repeat
 * the earlier one byte for byte (JSON string form here) and only append.
 */
function assertExactPrefix(
  actual: ChatRequest["messages"],
  prefix: ChatRequest["messages"],
): void {
  assert.ok(actual && prefix);
  assert.ok(actual.length >= prefix.length, "the new payload only appends messages");
  assert.equal(JSON.stringify(actual.slice(0, prefix.length)), JSON.stringify(prefix));
}

test("server integration", async (t) => {
  const savedEnv = new Map<string, string | undefined>();
  const envNames = [
    ...PROVIDER_PRESETS.map((preset) => preset.keyEnv),
    "GOOGLE_API_KEY",
    "WINDCLAW_HOME",
  ].filter(Boolean);
  for (const name of envNames) {
    savedEnv.set(name, process.env[name]);
    delete process.env[name];
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "windclaw-server-"));
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(home);
  fs.mkdirSync(workspace);
  process.env.WINDCLAW_HOME = home;

  const mock = await startMockProvider();
  let running: RunningServer | undefined;
  try {
    running = await startServer({ workspace, port: 0, host: "127.0.0.1" });
    const base = running.url;

    await t.test("bootstrap starts empty and exposes presets and backends", async () => {
      const result = await api<{
        version: string;
        workspace: string;
        readOnly: boolean;
        providers: unknown[];
        presets: unknown[];
        searchBackends: Array<{ id: string; needsKey?: boolean }>;
        sessions: unknown[];
      }>(base, "/api/bootstrap");
      assert.equal(result.status, 200);
      assert.equal(result.body.workspace, workspace);
      assert.equal(result.body.readOnly, false);
      assert.deepEqual(result.body.providers, []);
      assert.ok(result.body.presets.length >= 5);
      assert.ok(result.body.searchBackends.some((backend) => backend.id === "duckduckgo"));
      assert.deepEqual(result.body.sessions, []);
    });

    await t.test("settings save validates, masks keys, and updates the bootstrap", async () => {
      const result = await api<{
        ok: boolean;
        config: {
          providers: Array<Record<string, unknown>>;
          search: { backend: string; hasKey: boolean; keyHint?: string };
          allowWrite: boolean;
          allowShell: boolean;
          allowBrowser: boolean;
          browserHeadless: boolean;
          browserPath?: string;
          shellTimeoutSeconds: number;
          defaultProvider?: string;
          defaultModel?: string;
        };
      }>(base, "/api/settings", {
        method: "POST",
        body: {
          providers: [
            {
              id: "mock",
              name: "Mock Provider",
              kind: "openai",
              baseUrl: `${mock.url}/v1`,
              apiKey: "sk-mock-key-1234",
              vision: true,
              nativeSearch: false,
              models: [{ id: "mock-chat", name: "Mock Chat", contextWindow: 128000 }],
            },
          ],
          search: { backend: "tavily", apiKey: "tvly-test-9876", maxResults: 4 },
          allowWrite: true,
          allowShell: true,
          allowBrowser: false,
          browserHeadless: true,
          browserPath: "  custom/chrome.exe  ",
          shellTimeoutSeconds: 900,
          systemPromptExtra: "Be brief.",
          defaultProvider: "mock",
          defaultModel: "mock-chat",
        },
      });
      assert.equal(result.status, 200);
      assert.equal(result.body.ok, true);
      const provider = result.body.config.providers[0]!;
      assert.equal(provider.id, "mock");
      assert.equal(provider.hasKey, true);
      assert.equal(provider.keySource, "config");
      assert.equal(provider.keyHint, "…1234");
      assert.equal(JSON.stringify(result.body).includes("sk-mock-key-1234"), false);
      assert.equal(result.body.config.search.hasKey, true);
      assert.equal(result.body.config.search.keyHint, "…9876");
      assert.equal(JSON.stringify(result.body).includes("tvly-test-9876"), false);
      assert.equal(result.body.config.allowShell, true);
      assert.equal(result.body.config.allowBrowser, false);
      assert.equal(result.body.config.browserHeadless, true);
      assert.equal(result.body.config.browserPath, path.resolve("custom/chrome.exe"));
      assert.equal(result.body.config.shellTimeoutSeconds, 900);
      assert.equal(result.body.config.defaultProvider, "mock");
      assert.equal(result.body.config.defaultModel, "mock-chat");

      const file = fs.readFileSync(path.join(home, "config.json"), "utf8");
      assert.match(file, /sk-mock-key-1234/);
      assert.match(file, /Be brief\./);

      const bootstrap = await api<{ defaultProvider: string; providers: Array<Record<string, unknown>> }>(
        base,
        "/api/bootstrap",
      );
      assert.equal(bootstrap.body.defaultProvider, "mock");
      assert.equal(JSON.stringify(bootstrap.body).includes("sk-mock-key-1234"), false);
    });

    await t.test("model fetching filters non-chat models and sorts results", async () => {
      const result = await api<{ models: Array<{ id: string; name?: string; contextWindow?: number }> }>(
        base,
        "/api/models",
        {
          method: "POST",
          body: {
            providerId: "mock",
            kind: "openai",
            baseUrl: `${mock.url}/v1`,
            apiKey: "sk-mock-key-1234",
          },
        },
      );
      assert.equal(result.status, 200);
      assert.deepEqual(
        result.body.models.map((model) => model.id),
        ["mock-chat", "mock-vision"],
      );
      assert.equal(result.body.models[0]?.name, "Mock Chat");
      assert.equal(result.body.models[0]?.contextWindow, 128000);
    });

    await t.test("refresh-models caches the list for a provider", async () => {
      const result = await api<{
        models: Array<{ id: string }>;
        provider: { models: Array<{ id: string }> };
      }>(base, "/api/providers/mock/refresh-models", { method: "POST" });
      assert.equal(result.status, 200);
      assert.equal(result.body.models.length, 2);
      assert.deepEqual(
        result.body.provider.models.map((model) => model.id),
        ["mock-chat", "mock-vision"],
      );
    });

    await t.test("preferences validate the provider", async () => {
      const ok = await api<{ defaultModel: string }>(base, "/api/preferences", {
        method: "POST",
        body: { providerId: "mock", model: "mock-vision" },
      });
      assert.equal(ok.status, 200);
      assert.equal(ok.body.defaultModel, "mock-vision");

      const bad = await api<{ error: string }>(base, "/api/preferences", {
        method: "POST",
        body: { providerId: "missing", model: "x" },
      });
      assert.equal(bad.status, 400);
      assert.match(bad.body.error, /configured provider/);

      // Restore the preferred model for the chat tests.
      await api(base, "/api/preferences", {
        method: "POST",
        body: { providerId: "mock", model: "mock-chat" },
      });
    });

    await t.test("media uploads are validated and served", async () => {
      const upload = await api<{ mediaId: string; mime: string; size: number }>(base, "/api/media", {
        method: "POST",
        body: { dataUrl: `data:image/png;base64,${PNG_1X1}` },
      });
      assert.equal(upload.status, 201);
      assert.match(upload.body.mediaId, /^[a-f0-9]{32}\.png$/);
      assert.equal(upload.body.mime, "image/png");
      assert.ok(upload.body.size > 0);

      const response = await fetch(`${base}/api/media/${upload.body.mediaId}`);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "image/png");
      assert.equal(Buffer.from(await response.arrayBuffer()).length, upload.body.size);

      const bad = await api<{ error: string }>(base, "/api/media", {
        method: "POST",
        body: { dataUrl: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" },
      });
      assert.equal(bad.status, 400);
      assert.match(bad.body.error, /PNG, JPEG, WebP, or GIF/);

      const missing = await fetch(`${base}/api/media/00000000000000000000000000000000.png`);
      assert.equal(missing.status, 404);
    });

    let sessionId = "";
    await t.test("chat streams a tool call, runs the write tool, and finishes", async () => {
      const result = await chat(base, {
        text: "Please create hello",
        providerId: "mock",
        model: "mock-chat",
        images: [],
      });
      assert.equal(result.status, 200);
      const names = result.events.map((event) => event.event);
      assert.ok(names.includes("session"));
      assert.ok(names.includes("tool_start"));
      assert.ok(names.includes("tool_end"));
      assert.ok(names.includes("usage"));
      assert.ok(names.includes("done"));

      const sessions = eventsOf(result.events, "session");
      sessionId = String(sessions[0]?.id ?? "");
      assert.match(sessionId, /^[a-f0-9]{16}$/);

      const starts = eventsOf(result.events, "tool_start");
      assert.equal(starts.length, 1);
      assert.equal(starts[0]?.name, "write");
      assert.equal(starts[0]?.callId, "call_mock_1");
      // write no longer replays its body after writing; the content reached
      // the UI live through tool_args previews instead.
      assert.notEqual(starts[0]?.streaming, true);

      // Argument previews arrive while the model is still generating the call,
      // carry the call id and step, and decode a growing prefix of the content.
      const previews = eventsOf(result.events, "tool_args");
      assert.ok(previews.length >= 2, `expected growing previews, got ${previews.length}`);
      assert.ok(previews.every((event) => event.callId === "call_mock_1"));
      assert.ok(previews.every((event) => event.name === "write"));
      assert.ok(previews.every((event) => typeof event.stepId === "string"));
      const stepIds = new Set(previews.map((event) => event.stepId));
      assert.equal(stepIds.size, 1, "previews belong to one step");
      const previewContents = previews
        .map((event) => (event.args as { content?: string } | undefined)?.content)
        .filter((value): value is string => typeof value === "string");
      assert.ok(previewContents.length >= 2);
      // A preview can fire before the content field itself grows (while the
      // path is still streaming), so require prefixes and visible growth
      // rather than a strict increase on every event.
      assert.ok(new Set(previewContents).size >= 2, "content grows across previews");
      for (const value of previewContents) {
        assert.ok(
          "hello from mock\n".startsWith(value),
          "each preview is a prefix of the finished content",
        );
      }
      assert.equal(previewContents[previewContents.length - 1], "hello from mock\n");
      // Ordering: the card is previewed before its call starts.
      const order = result.events.map((event) => event.event);
      assert.ok(order.indexOf("tool_args") < order.indexOf("tool_start"));

      const outputs = eventsOf(result.events, "tool_output");
      assert.equal(outputs.length, 0, "write should not emit tool_output");

      const ends = eventsOf(result.events, "tool_end");
      assert.equal(ends.length, 1);
      assert.equal(ends[0]?.isError, false);
      assert.notEqual(ends[0]?.streaming, true);
      assert.equal(ends[0]?.display, "hello from mock\n");
      assert.match(String(ends[0]?.content), /Created hello\.txt/);
      assert.match(String(ends[0]?.summary), /created/);

      const assistants = eventsOf(result.events, "assistant");
      assert.ok(assistants.length >= 2);
      const final = assistants[assistants.length - 1] as {
        message: { parts: Array<{ type: string; text?: string }>; usage?: { input?: number; output?: number } };
      };
      const finalText = final.message.parts
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("");
      assert.equal(finalText, "All done.");
      assert.deepEqual(final.message.usage, { input: 12, output: 3 });

      const usage = eventsOf(result.events, "usage");
      assert.ok(usage.some((event) => (event.usage as { input?: number })?.input === 12));

      const done = eventsOf(result.events, "done");
      assert.equal(done.length, 1);
      const meta = done[0]?.session as { id: string; title: string; messageCount: number };
      assert.equal(meta.id, sessionId);
      assert.equal(meta.title, "Please create hello");
      assert.equal(done[0]?.stopped, false);
      assert.deepEqual(done[0]?.usage, { input: 12, output: 3 });

      assert.equal(
        fs.readFileSync(path.join(workspace, "hello.txt"), "utf8"),
        "hello from mock\n",
      );

      assert.ok(mock.state.chatRequests.length >= 2);
      const second = mock.state.chatRequests[1]!;
      assert.ok(second.messages?.some((message) => message.role === "tool"));
      const toolNames = (second.tools ?? []).map((item) => item.function?.name);
      assert.ok(toolNames.includes("write"));
      assert.ok(toolNames.includes("read"));
    });

    await t.test("later steps and turns repeat the previous payload as a prefix", async () => {
      // The first turn (the test above) made two provider requests: the tool
      // call step, then the follow-up step. Both are still captured.
      const turnOne = mock.state.chatRequests.slice(0, 2);
      assert.equal(turnOne.length, 2);
      const firstUserContent = (messages: ChatRequest["messages"]): string =>
        JSON.stringify(messages?.find((message) => message.role === "user")?.content);
      const firstContent = firstUserContent(turnOne[0]?.messages);
      assert.match(firstContent, /\[Sent: /, "user messages carry their send time");
      // The follow-up step starts with everything the tool-call step sent.
      assertExactPrefix(turnOne[1]?.messages, turnOne[0]?.messages);

      // Use a separate conversation so the session the later persistence test
      // inspects stays as the first turn left it.
      const requestsBefore = mock.state.chatRequests.length;
      const first = await chat(base, {
        text: "Create the file",
        providerId: "mock",
        model: "mock-chat",
      });
      assert.equal(first.status, 200);
      const prefixSession = String(eventsOf(first.events, "session")[0]?.id ?? "");
      const second = await chat(base, {
        text: "Now summarise",
        providerId: "mock",
        model: "mock-chat",
        sessionId: prefixSession,
      });
      assert.equal(second.status, 200);
      const captured = mock.state.chatRequests.slice(requestsBefore);
      // Two requests for the first turn (tool call + reply); the second turn
      // already has a tool result in its history, so it answers in one.
      assert.equal(captured.length, 3);

      // A later step of the same turn appends to the earlier payload.
      assertExactPrefix(captured[1]?.messages, captured[0]?.messages);
      // The next turn starts with the previous turn's final request, so the
      // whole earlier conversation is a cache hit instead of a re-read.
      assertExactPrefix(captured[2]?.messages, captured[1]?.messages);
      assert.equal(
        JSON.stringify(captured[2]?.system),
        JSON.stringify(captured[1]?.system),
        "the system prompt is unchanged between turns",
      );
      assert.equal(
        JSON.stringify(captured[2]?.tools),
        JSON.stringify(captured[1]?.tools),
        "the tool definitions are unchanged between turns",
      );
      // The earlier user message keeps the timestamp it was sent with rather
      // than being restamped with the current clock.
      assert.equal(
        firstUserContent(captured[2]?.messages),
        firstUserContent(captured[0]?.messages),
        "the first user message is byte-identical on a later turn",
      );
      await api(base, `/api/sessions/${prefixSession}`, { method: "DELETE" });
    });

    await t.test("the model can rename the conversation", async () => {
      const result = await chat(base, {
        text: "rename this conversation",
        providerId: "mock",
        model: "mock-chat",
      });
      assert.equal(result.status, 200);
      const sessionEvents = eventsOf(result.events, "session");
      const renamedSessionId = String(sessionEvents[0]?.id ?? "");
      assert.ok(renamedSessionId);
      assert.ok(
        sessionEvents.some((event) => event.title === "Renamed by mock"),
        "the rename is announced on the turn stream",
      );
      const done = eventsOf(result.events, "done")[0] as
        | { session?: { title?: string } }
        | undefined;
      assert.equal(done?.session?.title, "Renamed by mock");
      const listed = await api<{ sessions: Array<{ id: string; title: string }> }>(
        base,
        "/api/bootstrap",
      );
      assert.equal(
        listed.body.sessions.find((item) => item.id === renamedSessionId)?.title,
        "Renamed by mock",
      );
      assert.ok(
        (mock.state.chatRequests.at(-2)?.tools ?? []).some(
          (item) => item.function?.name === "rename_session",
        ),
        "the rename tool is offered to the model",
      );
      await api(base, `/api/sessions/${renamedSessionId}`, { method: "DELETE" });
    });

    await t.test("a message sent while the agent works joins the next request", async () => {
      const requestsBefore = mock.state.chatRequests.length;
      const response = await fetch(`${base}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: "steer start",
          providerId: "mock",
          model: "mock-chat",
        }),
        signal: AbortSignal.timeout(60_000),
      });
      assert.equal(response.status, 200);

      const events: ParsedEvent[] = [];
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let steerSessionId = "";
      let steerResult: ApiResult<{ ok?: boolean; queued?: boolean }> | undefined;
      let sawDone = false;
      while (!sawDone) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index: number;
        while ((index = buffer.indexOf("\n\n")) !== -1) {
          const block = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          let event = "message";
          const dataLines: string[] = [];
          for (const line of block.replace(/\r\n/g, "\n").split("\n")) {
            if (!line || line.startsWith(":")) continue;
            if (line.startsWith("event:")) event = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
          }
          if (dataLines.length === 0) continue;
          const data = JSON.parse(dataLines.join("\n")) as Record<string, unknown>;
          events.push({ event, data });
          if (event === "session") steerSessionId = String(data.id ?? "");
          if (event === "tool_end" && !steerResult) {
            // The agent is between steps now: the second provider request is
            // in flight (the mock holds it briefly), so this arrives mid-turn.
            steerResult = await api(base, "/api/chat", {
              method: "POST",
              body: {
                text: "steer add",
                providerId: "mock",
                model: "mock-chat",
                sessionId: steerSessionId,
                messageId: "0123456789abcdef",
              },
            });
          }
          if (event === "done") sawDone = true;
        }
      }
      assert.ok(sawDone);
      assert.ok(steerResult, "the steer was sent while the tool call ran");
      assert.equal(steerResult.status, 202);
      assert.equal(steerResult.body.queued, true);

      // The message reached the running turn and was announced once.
      const users = eventsOf(events, "user");
      assert.equal(users.length, 1);
      assert.match(JSON.stringify(users[0]?.message), /steer add/);

      const captured = mock.state.chatRequests.slice(requestsBefore);
      // Depending on how fast the message arrives, it lands either at the next
      // step boundary (two requests in the turn) or just after it started
      // (one extra step). Either way the final request must carry it.
      assert.ok(captured.length >= 2);
      const steerMessages = (request: ChatRequest) =>
        (request.messages ?? []).filter(
          (message) =>
            message.role === "user" &&
            typeof message.content === "string" &&
            message.content.includes("steer add"),
        );
      const steeredRequest = captured.findLast((request) => steerMessages(request).length > 0);
      assert.ok(steeredRequest, "a provider request carried the steer");
      assert.equal(steeredRequest, captured.at(-1), "the steer reached the last request");
      const steeredMessages = steeredRequest.messages ?? [];
      const lastUserIndex = steeredMessages.findLastIndex(
        (message) => message.role === "user",
      );
      const lastUser = steeredMessages[lastUserIndex];
      const lastUserContent = typeof lastUser?.content === "string" ? lastUser.content : "";
      assert.match(lastUserContent, /steer add/);
      assert.match(lastUserContent, /\[Sent: /);
      // The steer lands after the tool result, keeping calls paired.
      const toolIndex = steeredMessages.findLastIndex((message) => message.role === "tool");
      assert.ok(toolIndex >= 0 && lastUserIndex > toolIndex);

      const assistants = eventsOf(events, "assistant");
      const final = assistants[assistants.length - 1] as
        | { message: { parts: Array<{ type: string; text?: string }> } }
        | undefined;
      const finalText = (final?.message.parts ?? [])
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("");
      assert.equal(finalText, "Steered.");
      await api(base, `/api/sessions/${steerSessionId}`, { method: "DELETE" });
    });

    await t.test("the agent asks the user mid-turn and continues with the reply", async () => {
      // Unlike chat(), this reads the stream incrementally: the turn blocks on
      // ask_user until the answer is posted from this side.
      const response = await fetch(`${base}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: "ask me a question",
          providerId: "mock",
          model: "mock-chat",
          images: [],
        }),
        signal: AbortSignal.timeout(60_000),
      });
      assert.equal(response.status, 200);

      const events: ParsedEvent[] = [];
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let answered = false;
      let sawDone = false;
      while (!sawDone) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index: number;
        while ((index = buffer.indexOf("\n\n")) !== -1) {
          const block = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          let event = "message";
          const dataLines: string[] = [];
          for (const line of block.replace(/\r\n/g, "\n").split("\n")) {
            if (!line || line.startsWith(":")) continue;
            if (line.startsWith("event:")) event = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
          }
          if (dataLines.length === 0) continue;
          const data = JSON.parse(dataLines.join("\n")) as Record<string, unknown>;
          events.push({ event, data });
          if (event === "tool_start" && data.name === "ask_user" && !answered) {
            answered = true;
            const askId = String(data.callId ?? "");
            assert.ok(askId, "ask_user tool_start carries a call id");
            const answer = await api<{ ok: boolean }>(
              base,
              `/api/asks/${encodeURIComponent(askId)}/answer`,
              { method: "POST", body: { answer: "vanilla" } },
            );
            assert.equal(answer.status, 200);
            assert.equal(answer.body.ok, true);
          }
          if (event === "done") sawDone = true;
        }
      }
      assert.ok(answered, "the mock asked the user a question");
      assert.ok(sawDone, "the turn finished after the answer");

      const ends = events.filter(
        (event) => event.event === "tool_end" && event.data.name === "ask_user",
      );
      assert.equal(ends.length, 1);
      assert.equal(ends[0]!.data.isError, false);
      assert.equal(ends[0]!.data.display, "vanilla");
      assert.match(String(ends[0]!.data.content), /vanilla/);
      assert.ok(ends[0]!.data.summary === "answered");

      // The second provider request carries the user's reply as a tool result.
      assert.ok(mock.state.chatRequests.length >= 2);
      // Requests accumulate across subtests; the ask flow's follow-up is the
      // most recent one.
      const followUp = JSON.stringify(mock.state.chatRequests.at(-1));
      assert.match(followUp, /vanilla/);

      // Unknown or already-consumed ask ids are rejected.
      const repeat = await api(base, `/api/asks/${encodeURIComponent("call_missing")}/answer`, {
        method: "POST",
        body: { answer: "x" },
      });
      assert.equal(repeat.status, 404);
    });

    await t.test("qqbot settings mask the secret and update the bootstrap", async () => {
      const save = await api<{
        ok: boolean;
        config: {
          qqbot: { appId: string; hasSecret: boolean; secretHint?: string; owner?: string; enabled: boolean };
        };
      }>(base, "/api/settings", {
        method: "POST",
        body: {
          qqbot: { appId: "123456789", appSecret: "qq-secret-abcdef", owner: "owner-openid", enabled: false },
        },
      });
      assert.equal(save.status, 200);
      assert.equal(save.body.config.qqbot.appId, "123456789");
      assert.equal(save.body.config.qqbot.hasSecret, true);
      assert.equal(save.body.config.qqbot.secretHint, "…cdef");
      assert.equal(save.body.config.qqbot.owner, "owner-openid");
      // Disabled so the server never touches the real gateway from tests.
      assert.equal(save.body.config.qqbot.enabled, false);
      assert.equal(JSON.stringify(save.body).includes("qq-secret-abcdef"), false);

      // A blank secret keeps the saved one; null clears it.
      const keep = await api<{ config: { qqbot: { hasSecret: boolean } } }>(base, "/api/settings", {
        method: "POST",
        body: { qqbot: { appId: "123456789", owner: "owner-openid", enabled: false } },
      });
      assert.equal(keep.status, 200);
      assert.equal(keep.body.config.qqbot.hasSecret, true);
      const cleared = await api<{ config: { qqbot: { hasSecret: boolean; enabled: boolean } } }>(base, "/api/settings", {
        method: "POST",
        body: { qqbot: { appId: "123456789", appSecret: null, owner: "owner-openid", enabled: false } },
      });
      assert.equal(cleared.status, 200);
      assert.equal(cleared.body.config.qqbot.hasSecret, false);
      assert.equal(cleared.body.config.qqbot.enabled, false);

      // Voice transcription provider/model round-trip and survive a save that
      // omits them.
      const transcribe = await api<{
        config: { qqbot: { transcribeProvider?: string; transcribeModel?: string } };
      }>(base, "/api/settings", {
        method: "POST",
        body: {
          qqbot: {
            appId: "123456789",
            owner: "owner-openid",
            enabled: false,
            transcribeProvider: " openrouter ",
            transcribeModel: " openai/whisper-large-v3 ",
          },
        },
      });
      assert.equal(transcribe.status, 200);
      assert.equal(transcribe.body.config.qqbot.transcribeProvider, "openrouter");
      assert.equal(transcribe.body.config.qqbot.transcribeModel, "openai/whisper-large-v3");
      const keepTranscribe = await api<{
        config: { qqbot: { transcribeProvider?: string; transcribeModel?: string; hasSecret: boolean } };
      }>(base, "/api/settings", {
        method: "POST",
        body: { qqbot: { appId: "123456789", owner: "owner-openid", enabled: false } },
      });
      assert.equal(keepTranscribe.status, 200);
      assert.equal(keepTranscribe.body.config.qqbot.transcribeProvider, "openrouter");
      assert.equal(keepTranscribe.body.config.qqbot.transcribeModel, "openai/whisper-large-v3");
      assert.equal(keepTranscribe.body.config.qqbot.hasSecret, false);

      // The buffered-history limit round-trips, clamps, and survives a save
      // that omits it.
      const limited = await api<{ config: { qqbot: { historyLimit?: number } } }>(base, "/api/settings", {
        method: "POST",
        body: { qqbot: { appId: "123456789", owner: "owner-openid", enabled: false, historyLimit: 12 } },
      });
      assert.equal(limited.status, 200);
      assert.equal(limited.body.config.qqbot.historyLimit, 12);
      const keepLimit = await api<{ config: { qqbot: { historyLimit?: number } } }>(base, "/api/settings", {
        method: "POST",
        body: { qqbot: { appId: "123456789", owner: "owner-openid", enabled: false } },
      });
      assert.equal(keepLimit.body.config.qqbot.historyLimit, 12);
      const clampedLimit = await api<{ config: { qqbot: { historyLimit?: number } } }>(base, "/api/settings", {
        method: "POST",
        body: { qqbot: { appId: "123456789", owner: "owner-openid", enabled: false, historyLimit: 9999 } },
      });
      assert.equal(clampedLimit.body.config.qqbot.historyLimit, 500);
    });

    await t.test("fs list serves the in-web folder picker", async () => {
      const dir = path.join(workspace, "picker-test");
      fs.mkdirSync(path.join(dir, "nested"), { recursive: true });
      fs.writeFileSync(path.join(dir, "file.txt"), "x");

      const listed = await api<{
        path: string;
        parent: string;
        home: string;
        directories: string[];
        truncated?: boolean;
      }>(base, "/api/fs/list", { method: "POST", body: { path: dir } });
      assert.equal(listed.status, 200);
      assert.equal(listed.body.path, dir);
      assert.equal(listed.body.parent, workspace);
      assert.ok(listed.body.directories.includes("nested"));
      assert.ok(!listed.body.directories.some((name) => name.includes("file.txt")));
      assert.ok(listed.body.home);

      const missing = await api(base, "/api/fs/list", {
        method: "POST",
        body: { path: path.join(workspace, "does-not-exist") },
      });
      assert.equal(missing.status, 400);

      // An empty path starts the picker: drives on Windows, home elsewhere.
      const start = await api<{ path: string; drives?: string[] }>(base, "/api/fs/list", {
        method: "POST",
        body: { path: "" },
      });
      assert.equal(start.status, 200);
      if (process.platform === "win32") {
        assert.equal(start.body.path, "");
        assert.ok((start.body.drives ?? []).some((drive) => drive.startsWith("C:\\")));
      } else {
        assert.equal(start.body.path, os.homedir());
      }

      // The tilde form works for the input's "~" values.
      const tilde = await api<{ path: string }>(base, "/api/fs/list", {
        method: "POST",
        body: { path: "~" },
      });
      assert.equal(tilde.status, 200);
      assert.equal(tilde.body.path, os.homedir());
    });

    await t.test("a web turn can request and receive elevation mid-turn", async () => {
      const response = await fetch(`${base}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: "write outside the workspace",
          providerId: "mock",
          model: "mock-chat",
          images: [],
        }),
        signal: AbortSignal.timeout(60_000),
      });
      assert.equal(response.status, 200);

      const events: ParsedEvent[] = [];
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let elevationId = "";
      let sawDone = false;
      while (!sawDone) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index: number;
        while ((index = buffer.indexOf("\n\n")) !== -1) {
          const block = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          let event = "message";
          const dataLines: string[] = [];
          for (const line of block.replace(/\r\n/g, "\n").split("\n")) {
            if (!line || line.startsWith(":")) continue;
            if (line.startsWith("event:")) event = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
          }
          if (dataLines.length === 0) continue;
          const data = JSON.parse(dataLines.join("\n")) as Record<string, unknown>;
          events.push({ event, data });
          if (event === "elevation" && !elevationId) {
            elevationId = String(data.id ?? "");
            assert.match(String(data.path ?? ""), /outside-elev/);
            const resolution = await api<{ ok: boolean; approved: boolean }>(
              base,
              `/api/elevations/${encodeURIComponent(elevationId)}/resolve`,
              { method: "POST", body: { approved: true } },
            );
            assert.equal(resolution.status, 200);
            assert.equal(resolution.body.approved, true);
          }
          if (event === "done") sawDone = true;
        }
      }
      assert.ok(elevationId, "the turn surfaced an elevation request");
      assert.ok(sawDone, "the turn finished after approval");

      // This turn ran in its own session — capture its id from the stream.
      const sessionEvent = events.find((event) => event.event === "session");
      const elevationSessionId = String(sessionEvent?.data.id ?? "");
      assert.match(elevationSessionId, /^[a-f0-9]{16}$/);

      const ends = events.filter((event) => event.event === "tool_end");
      assert.equal(ends.length, 1);
      assert.equal(ends[0]!.data.isError, false);
      assert.match(String(ends[0]!.data.content), /outside-elev/);

      // The approved write landed outside the workspace…
      const grantedFile = path.resolve(workspace, "..", "outside-elev", "x.txt");
      assert.equal(fs.readFileSync(grantedFile, "utf8"), "granted write\n");
      // …and the granted root is persisted on the session.
      const sessionJson = JSON.parse(
        fs.readFileSync(path.join(home, "sessions", `${elevationSessionId}.json`), "utf8"),
      ) as { grantedRoots?: string[] };
      assert.ok(
        (sessionJson.grantedRoots ?? []).some((root) => root.includes("outside-elev")),
        `expected the granted root on the session, got ${JSON.stringify(sessionJson.grantedRoots)}`,
      );

      // Unknown elevation ids are rejected.
      const repeat = await api(base, `/api/elevations/${encodeURIComponent("nope")}/resolve`, {
        method: "POST",
        body: { approved: true },
      });
      assert.equal(repeat.status, 404);
    });

    await t.test("permission modes decide outside-workspace access without a card", async () => {
      const target = path.resolve(workspace, "..", "outside-elev", "x.txt");

      // Always deny: the tool fails before running and no card is shown.
      const deniedMode = await api<{ ok: boolean }>(base, "/api/settings", {
        method: "POST",
        body: { permissionMode: "deny" },
      });
      assert.equal(deniedMode.status, 200);
      fs.rmSync(target, { force: true });
      const denied = await chat(base, {
        text: "write outside the workspace",
        providerId: "mock",
        model: "mock-chat",
      });
      assert.equal(denied.status, 200);
      assert.equal(eventsOf(denied.events, "elevation").length, 0);
      const deniedEnd = eventsOf(denied.events, "tool_end")[0] as { isError?: boolean; content?: string };
      assert.equal(deniedEnd?.isError, true);
      assert.match(String(deniedEnd?.content), /denied/i);
      assert.equal(fs.existsSync(target), false);

      // Always allow: the tool proceeds without asking.
      await api(base, "/api/settings", { method: "POST", body: { permissionMode: "allow" } });
      const allowed = await chat(base, {
        text: "write outside the workspace",
        providerId: "mock",
        model: "mock-chat",
      });
      assert.equal(allowed.status, 200);
      assert.equal(eventsOf(allowed.events, "elevation").length, 0);
      const allowedEnd = eventsOf(allowed.events, "tool_end")[0] as { isError?: boolean };
      assert.equal(allowedEnd?.isError, false);
      assert.equal(fs.readFileSync(target, "utf8"), "granted write\n");

      // A per-chat override wins over the global mode.
      fs.rmSync(target, { force: true });
      const overridden = await chat(base, {
        text: "write outside the workspace",
        providerId: "mock",
        model: "mock-chat",
        agentSettings: { permissionMode: "deny" },
      });
      assert.equal(overridden.status, 200);
      const overriddenMeta = eventsOf(overridden.events, "session")[0] as {
        agentSettings?: { permissionMode?: string };
      };
      assert.equal(overriddenMeta.agentSettings?.permissionMode, "deny");
      assert.equal(eventsOf(overridden.events, "elevation").length, 0);
      const overriddenEnd = eventsOf(overridden.events, "tool_end")[0] as { isError?: boolean };
      assert.equal(overriddenEnd?.isError, true);
      assert.equal(fs.existsSync(target), false);

      // Restore the default so later tests keep the interactive behavior.
      await api(base, "/api/settings", { method: "POST", body: { permissionMode: "ask" } });
    });

    await t.test("a custom agent identity replaces the system prompt's first line", async () => {
      const saved = await api<{ ok: boolean }>(base, "/api/settings", {
        method: "POST",
        body: { systemIdentity: "You are TestBot, a terse pirate." },
      });
      assert.equal(saved.status, 200);
      const result = await chat(base, {
        text: "hello",
        providerId: "mock",
        model: "mock-chat",
        images: [],
      });
      assert.equal(result.status, 200);
      const lastRequest = mock.state.chatRequests.at(-1)!;
      const systemMessage = (lastRequest.messages ?? []).find(
        (message) => message.role === "system",
      );
      assert.match(String(systemMessage?.content ?? ""), /^You are TestBot, a terse pirate\./);
      assert.doesNotMatch(String(systemMessage?.content ?? ""), /You are Windclaw/);
      // Restore the default for later subtests.
      await api(base, "/api/settings", { method: "POST", body: { systemIdentity: "" } });
    });

    await t.test("sessions carry per-session agent settings", async () => {
      // A new chat whose settings disable shell: the provider never sees the tool.
      const result = await chat(base, {
        text: "hello",
        providerId: "mock",
        model: "mock-chat",
        images: [],
        agentSettings: { allowShell: false, shellTimeoutSeconds: 999_999 },
      });
      assert.equal(result.status, 200);
      const last = mock.state.chatRequests.at(-1)!;
      const toolNames = (last.tools ?? []).map((item) => item.function?.name);
      assert.ok(!toolNames.includes("shell"), "shell omitted for the restricted session");
      assert.ok(toolNames.includes("write"), "write stays available");
      const chatSessionId = String(eventsOf(result.events, "session")[0]?.id ?? "");
      assert.match(chatSessionId, /^[a-f0-9]{16}$/);
      const stored = JSON.parse(
        fs.readFileSync(path.join(home, "sessions", `${chatSessionId}.json`), "utf8"),
      ) as { agentSettings?: { allowShell: boolean; shellTimeoutSeconds: number; silentTag?: boolean } };
      assert.equal(stored.agentSettings?.allowShell, false);
      assert.equal(stored.agentSettings?.shellTimeoutSeconds, 3600, "timeout clamped");
      assert.equal(stored.agentSettings?.silentTag, true, "the <silent> key is on by default");

      // PATCH the same session: overrides apply and clamp, and the <silent>
      // key can be turned off per chat.
      const patched = await api<{
        session: {
          agentSettings: { allowWrite: boolean; shellTimeoutSeconds: number; silentTag?: boolean } | null;
        };
      }>(base, `/api/sessions/${encodeURIComponent(chatSessionId)}`, {
        method: "PATCH",
        body: { agentSettings: { allowWrite: false, shellTimeoutSeconds: 5, silentTag: false } },
      });
      assert.equal(patched.status, 200);
      assert.equal(patched.body.session.agentSettings?.allowWrite, false);
      assert.equal(patched.body.session.agentSettings?.shellTimeoutSeconds, 10);
      assert.equal(patched.body.session.agentSettings?.silentTag, false);

      // null clears the overrides: the session follows the globals again.
      const cleared = await api<{ session: { agentSettings?: unknown } }>(
        base,
        `/api/sessions/${encodeURIComponent(chatSessionId)}`,
        { method: "PATCH", body: { agentSettings: null } },
      );
      assert.equal(cleared.status, 200);
      assert.equal(cleared.body.session.agentSettings ?? null, null);
      const bad = await api(base, `/api/sessions/${encodeURIComponent(chatSessionId)}`, {
        method: "PATCH",
        body: { agentSettings: "nope" },
      });
      assert.equal(bad.status, 400);
    });

    await t.test("sessions persist, list, load, and delete", async () => {
      const listed = await api<{ sessions: Array<{ id: string; title: string }> }>(base, "/api/sessions");
      assert.equal(listed.status, 200);
      assert.ok(listed.body.sessions.some((session) => session.id === sessionId));

      const loaded = await api<{
        session: {
          id: string;
          messages: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
        };
      }>(base, `/api/sessions/${sessionId}`);
      assert.equal(loaded.status, 200);
      assert.deepEqual(
        loaded.body.session.messages.map((message) => message.role),
        ["user", "assistant", "tool", "assistant"],
      );
      const toolMessage = loaded.body.session.messages[2]!;
      assert.equal(toolMessage.parts[0]?.type, "tool_result");
      assert.equal(toolMessage.parts[0]?.name, "write");

      const renamed = await api<{ session: { title: string } }>(base, `/api/sessions/${sessionId}`, {
        method: "PATCH",
        body: { title: "Renamed conversation" },
      });
      assert.equal(renamed.status, 200);
      assert.equal(renamed.body.session.title, "Renamed conversation");

      // Picking a model saves it on the conversation right away, so it
      // survives a refresh without a message being sent.
      const remodelled = await api<{
        session: { providerId?: string; model?: string };
      }>(base, `/api/sessions/${sessionId}`, {
        method: "PATCH",
        body: { providerId: "mock", model: "mock-vision" },
      });
      assert.equal(remodelled.status, 200);
      assert.equal(remodelled.body.session.providerId, "mock");
      assert.equal(remodelled.body.session.model, "mock-vision");
      const reloaded = await api<{ session: { model?: string } }>(
        base,
        `/api/sessions/${sessionId}`,
      );
      assert.equal(reloaded.status, 200);
      assert.equal(reloaded.body.session.model, "mock-vision");

      const unknownProvider = await api<{ error: string }>(base, `/api/sessions/${sessionId}`, {
        method: "PATCH",
        body: { providerId: "nope", model: "mock-vision" },
      });
      assert.equal(unknownProvider.status, 400);
      const missingModel = await api<{ error: string }>(base, `/api/sessions/${sessionId}`, {
        method: "PATCH",
        body: { providerId: "mock" },
      });
      assert.equal(missingModel.status, 400);

      // Stopping is an explicit request now: a dropped stream (page refresh)
      // must not kill the turn.
      const idleStop = await api<{ ok: boolean; stopped: boolean }>(
        base,
        `/api/sessions/${sessionId}/stop`,
        { method: "POST" },
      );
      assert.equal(idleStop.status, 200);
      assert.equal(idleStop.body.stopped, false);
      const unknownStop = await api<{ error: string }>(
        base,
        "/api/sessions/0000000000000000/stop",
        { method: "POST" },
      );
      assert.equal(unknownStop.status, 404);

      const removed = await api<{ ok: boolean }>(base, `/api/sessions/${sessionId}`, { method: "DELETE" });
      assert.equal(removed.status, 200);
      assert.equal(removed.body.ok, true);
      const missing = await api<{ error: string }>(base, `/api/sessions/${sessionId}`);
      assert.equal(missing.status, 404);
    });

    await t.test("a second turn with no tool call returns text only", async () => {
      // The previous session was deleted, so start a fresh one and answer
      // this turn directly by first seeding a tool result via the mock.
      const first = await chat(base, {
        text: "Create the file",
        providerId: "mock",
        model: "mock-chat",
      });
      assert.equal(first.status, 200);
      const firstSession = String(eventsOf(first.events, "session")[0]?.id ?? "");
      const second = await chat(base, {
        text: "Now summarise",
        providerId: "mock",
        model: "mock-chat",
        sessionId: firstSession,
      });
      assert.equal(second.status, 200);
      const assistant = eventsOf(second.events, "assistant").at(-1) as {
        message: { parts: Array<{ type: string; text?: string }> };
      };
      assert.equal(
        assistant.message.parts
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join(""),
        "All done.",
      );
      const done = eventsOf(second.events, "done")[0] as { session: { id: string; messageCount: number } };
      assert.equal(done.session.id, firstSession);
      assert.ok(done.session.messageCount >= 5);

      await api(base, `/api/sessions/${firstSession}`, { method: "DELETE" });
    });

    await t.test("conversations revert to a user message", async () => {
      const firstId = "aaaaaaaabbbbbbbb";
      const secondId = "ccccccccdddddddd";
      const first = await chat(base, {
        text: "Create the file",
        providerId: "mock",
        model: "mock-chat",
        messageId: firstId,
      });
      assert.equal(first.status, 200);
      const sessionId = String(eventsOf(first.events, "session")[0]?.id ?? "");

      const second = await chat(base, {
        text: "Now summarise",
        providerId: "mock",
        model: "mock-chat",
        sessionId,
        messageId: secondId,
      });
      assert.equal(second.status, 200);

      const before = await api<{
        session: { messages: Array<{ id: string; role: string }> };
      }>(base, `/api/sessions/${sessionId}`);
      assert.deepEqual(
        before.body.session.messages.map((message) => message.role),
        ["user", "assistant", "tool", "assistant", "user", "assistant"],
      );
      assert.equal(before.body.session.messages[4]?.id, secondId);

      // Revert to the second user message: it and the reply after it are removed,
      // and the chosen turn is returned so the client can edit and resend.
      const reverted = await api<{
        session: { messages: Array<{ id: string; role: string }>; title: string };
        removed: { id: string; role: string };
      }>(base, `/api/sessions/${sessionId}/revert`, {
        method: "POST",
        body: { messageId: secondId },
      });
      assert.equal(reverted.status, 200);
      assert.equal(reverted.body.removed.id, secondId);
      assert.equal(reverted.body.removed.role, "user");
      assert.deepEqual(
        reverted.body.session.messages.map((message) => message.role),
        ["user", "assistant", "tool", "assistant"],
      );

      const persisted = await api<{
        session: { messages: Array<{ id: string }> };
      }>(base, `/api/sessions/${sessionId}`);
      assert.equal(persisted.body.session.messages.length, 4);

      // Non-user and unknown messages are rejected.
      const assistantId = persisted.body.session.messages[1]!.id;
      const notUser = await api<{ error: string }>(base, `/api/sessions/${sessionId}/revert`, {
        method: "POST",
        body: { messageId: assistantId },
      });
      assert.equal(notUser.status, 400);
      const unknown = await api<{ error: string }>(base, `/api/sessions/${sessionId}/revert`, {
        method: "POST",
        body: { messageId: "ffffffffffffffff" },
      });
      assert.equal(unknown.status, 404);

      // Reverting the first turn empties the conversation and resets its title.
      const emptied = await api<{
        session: { messages: unknown[]; title: string };
        removed: { id: string };
      }>(base, `/api/sessions/${sessionId}/revert`, {
        method: "POST",
        body: { messageId: firstId },
      });
      assert.equal(emptied.status, 200);
      assert.equal(emptied.body.removed.id, firstId);
      assert.equal(emptied.body.session.messages.length, 0);
      assert.equal(emptied.body.session.title, "New chat");

      await api(base, `/api/sessions/${sessionId}`, { method: "DELETE" });
    });

    await t.test("chat sends uploaded images to vision-capable providers", async () => {
      const upload = await api<{ mediaId: string }>(base, "/api/media", {
        method: "POST",
        body: { dataUrl: `data:image/png;base64,${PNG_1X1}` },
      });
      const result = await chat(base, {
        text: "What is in this image?",
        providerId: "mock",
        model: "mock-vision",
        images: [{ mediaId: upload.body.mediaId, name: "pixel.png" }],
      });
      assert.equal(result.status, 200);
      const assistants = eventsOf(result.events, "assistant");
      const last = assistants.at(-1) as { message: { parts: Array<{ type: string; text?: string }> } };
      assert.match(
        last.message.parts
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join(""),
        /attached image/,
      );
      const request = mock.state.chatRequests.at(-1)!;
      const user = request.messages?.at(-1);
      assert.ok(Array.isArray(user?.content));
      const imagePart = (user.content as Array<Record<string, unknown>>).find(
        (part) => part.type === "image_url",
      );
      assert.ok(imagePart);
      assert.match(
        String((imagePart.image_url as { url?: string })?.url),
        /^data:image\/png;base64,/,
      );
      await api(base, `/api/sessions/${String(eventsOf(result.events, "session")[0]?.id)}`, {
        method: "DELETE",
      });
    });

    await t.test("vision can be disabled per provider", async () => {
      const saved = await api<{ config: { providers: Array<Record<string, unknown>> } }>(
        base,
        "/api/settings",
        {
          method: "POST",
          body: {
            providers: [
              {
                id: "mock",
                name: "Mock Provider",
                kind: "openai",
                baseUrl: `${mock.url}/v1`,
                apiKey: null,
                vision: false,
                nativeSearch: false,
                models: [],
              },
            ],
            search: { backend: "tavily", apiKey: null, maxResults: 4 },
            allowWrite: true,
            defaultProvider: "mock",
            defaultModel: "mock-chat",
          },
        },
      );
      assert.equal(saved.status, 200);
      assert.equal(saved.body.config.providers[0]?.hasKey, false);
      assert.equal(
        JSON.stringify(saved.body).includes("sk-mock-key-1234"),
        false,
      );

      const upload = await api<{ mediaId: string }>(base, "/api/media", {
        method: "POST",
        body: { dataUrl: `data:image/png;base64,${PNG_1X1}` },
      });
      const result = await api<{ error: string }>(base, "/api/chat", {
        method: "POST",
        body: {
          text: "Look",
          providerId: "mock",
          model: "mock-chat",
          images: [{ mediaId: upload.body.mediaId }],
        },
      });
      assert.equal(result.status, 400);
      assert.match(result.body.error, /without vision/);

      const config = fs.readFileSync(path.join(home, "config.json"), "utf8");
      assert.doesNotMatch(config, /sk-mock-key-1234/);
      assert.doesNotMatch(config, /tvly-test-9876/);
    });

    await t.test("search test uses the configured backend override", async () => {
      const result = await api<{ results: Array<{ title: string; url: string; snippet?: string }> }>(
        base,
        "/api/search/test",
        {
          method: "POST",
          body: {
            query: "windclaw docs",
            search: { backend: "searxng", baseUrl: mock.url, maxResults: 2 },
          },
        },
      );
      assert.equal(result.status, 200);
      assert.equal(result.body.results.length, 2);
      assert.equal(result.body.results[0]?.title, "Windclaw docs");
      assert.equal(result.body.results[0]?.url, "https://example.test/windclaw");
      assert.deepEqual(mock.state.searchQueries, ["windclaw docs"]);

      const disabled = await api<{ error: string }>(base, "/api/search/test", {
        method: "POST",
        body: { query: "anything", search: { backend: "none" } },
      });
      assert.equal(disabled.status, 400);
      assert.match(disabled.body.error, /disabled/);
    });

    await t.test("an overflowing request compacts the history and retries", async () => {
      const first = await chat(base, {
        text: `hello ${"context ".repeat(600)}`,
        providerId: "mock",
        model: "mock-chat",
      });
      assert.equal(first.status, 200);
      const sessionId = (eventsOf(first.events, "session")[0] as { id: string }).id;

      const requestsBefore = mock.state.chatRequests.length;
      const result = await chat(base, {
        text: "overflow now",
        providerId: "mock",
        model: "mock-chat",
        sessionId,
      });
      assert.equal(result.status, 200);
      const compacted = eventsOf(result.events, "compacted");
      assert.equal(compacted.length, 1);
      assert.match(String(compacted[0]?.summary), /greeted the assistant/i);
      assert.equal(eventsOf(result.events, "error").length, 0);
      const done = eventsOf(result.events, "done")[0] as { error?: string } | undefined;
      assert.equal(done?.error, undefined);

      // The summary streams while it is written, before the divider event.
      const compactionEvents = eventsOf(result.events, "compaction");
      assert.ok(compactionEvents.length >= 3, "compaction progress should stream");
      assert.equal(compactionEvents[0]?.phase, "start");
      assert.ok(Number(compactionEvents[0]?.messageCount) > 0);
      assert.ok(Number(compactionEvents[0]?.tokensBefore) > 0);
      const deltas = compactionEvents.filter((event) => event.phase === "delta");
      assert.ok(deltas.length > 0, "the summary should arrive as deltas");
      assert.match(
        deltas.map((event) => String(event.text ?? "")).join(""),
        /greeted the assistant/i,
      );
      const end = compactionEvents.at(-1);
      assert.equal(end?.phase, "end");
      assert.equal(end?.status, "compacted");
      const compactionIndex = result.events.findIndex((event) => event.event === "compaction");
      const dividerIndex = result.events.findIndex((event) => event.event === "compacted");
      assert.ok(compactionIndex < dividerIndex, "the stream finishes before the divider");

      const newRequests = mock.state.chatRequests.slice(requestsBefore);
      assert.ok(newRequests.length >= 3, "overflow, summary, then retry");
      assert.ok(
        newRequests.some((request) =>
          (request.messages ?? []).some(
            (message) =>
              typeof message.content === "string" &&
              message.content.includes("Summary of the earlier conversation"),
          ),
        ),
        "the retried request should carry the summary",
      );

      const stored = await api<{
        session: {
          id: string;
          messages: Array<{ id: string; role: string }>;
          compaction?: {
            summary: string;
            throughMessageId: string;
            tokensBefore?: number;
            tokensAfter?: number;
          };
        };
      }>(base, `/api/sessions/${sessionId}`);
      assert.equal(stored.status, 200);
      const compaction = stored.body.session.compaction;
      assert.ok(compaction);
      assert.match(compaction.summary, /greeted the assistant/i);
      assert.ok(compaction.throughMessageId);
      assert.ok(compaction.tokensBefore! > compaction.tokensAfter!);
      assert.ok(
        stored.body.session.messages.some(
          (message) => message.role === "user" && message.id !== "context-summary",
        ),
        "the full history stays on disk",
      );

      const followUp = await chat(base, {
        text: "plain follow-up",
        providerId: "mock",
        model: "mock-chat",
        sessionId,
      });
      assert.equal(followUp.status, 200);
      const lastRequest = mock.state.chatRequests.at(-1);
      assert.ok(
        (lastRequest?.messages ?? []).some(
          (message) =>
            typeof message.content === "string" &&
            message.content.includes("Summary of the earlier conversation"),
        ),
        "later turns reuse the stored summary",
      );
    });

    await t.test("a body-too-large rejection compacts the history and retries", async () => {
      const first = await chat(base, {
        text: `hello ${"padding ".repeat(600)}`,
        providerId: "mock",
        model: "mock-chat",
      });
      assert.equal(first.status, 200);
      const sessionId = (eventsOf(first.events, "session")[0] as { id: string }).id;

      const requestsBefore = mock.state.chatRequests.length;
      const result = await chat(base, {
        text: "payload wall now",
        providerId: "mock",
        model: "mock-chat",
        sessionId,
      });
      assert.equal(result.status, 200);
      const compacted = eventsOf(result.events, "compacted");
      assert.equal(compacted.length, 1);
      assert.equal(eventsOf(result.events, "error").length, 0);
      const done = eventsOf(result.events, "done")[0] as { error?: string } | undefined;
      assert.equal(done?.error, undefined);

      const newRequests = mock.state.chatRequests.slice(requestsBefore);
      assert.ok(newRequests.length >= 3, "413, summary, then retry");
      assert.ok(
        newRequests.some((request) =>
          (request.messages ?? []).some(
            (message) =>
              typeof message.content === "string" &&
              message.content.includes("Summary of the earlier conversation"),
          ),
        ),
        "the retried request should carry the summary",
      );
    });

    await t.test("an idle conversation can be compacted on demand", async () => {
      const first = await chat(base, {
        text: `hello ${"context ".repeat(400)}`,
        providerId: "mock",
        model: "mock-chat",
      });
      assert.equal(first.status, 200);
      const sessionId = (eventsOf(first.events, "session")[0] as { id: string }).id;
      const second = await chat(base, {
        text: "plain follow-up before compacting",
        providerId: "mock",
        model: "mock-chat",
        sessionId,
      });
      assert.equal(second.status, 200);

      const before = await api<{
        session: { messages: Array<{ id: string }>; compaction?: unknown };
      }>(base, `/api/sessions/${sessionId}`);
      assert.equal(before.status, 200);
      assert.equal(before.body.session.compaction, undefined);

      const requestsBefore = mock.state.chatRequests.length;
      const result = await chat(base, {
        compact: true,
        providerId: "mock",
        model: "mock-chat",
        sessionId,
      });
      assert.equal(result.status, 200);
      const compacted = eventsOf(result.events, "compacted");
      assert.equal(compacted.length, 1);
      assert.match(String(compacted[0]?.summary), /greeted the assistant/i);
      assert.equal(eventsOf(result.events, "assistant").length, 0, "no model turn starts");
      assert.equal(eventsOf(result.events, "user").length, 0, "no user message is stored");

      // Compacting only asks the provider for the summary; it sends no tools.
      const requests = mock.state.chatRequests.slice(requestsBefore);
      assert.equal(requests.length, 1);
      assert.equal(requests[0]?.tools?.length ?? 0, 0);

      const stored = await api<{
        session: { messages: Array<{ id: string }>; compaction?: { summary: string } };
      }>(base, `/api/sessions/${sessionId}`);
      assert.equal(stored.status, 200);
      assert.ok(stored.body.session.compaction);
      assert.equal(
        stored.body.session.messages.length,
        before.body.session.messages.length,
        "the history keeps its messages",
      );

      const next = await chat(base, {
        text: "plain follow-up after compacting",
        providerId: "mock",
        model: "mock-chat",
        sessionId,
      });
      assert.equal(next.status, 200);
      assert.ok(
        (mock.state.chatRequests.at(-1)?.messages ?? []).some(
          (message) =>
            typeof message.content === "string" &&
            message.content.includes("Summary of the earlier conversation"),
        ),
        "the next turn reuses the stored summary",
      );
    });

    await t.test("compacting is refused while a turn is running", async () => {
      const first = await chat(base, {
        text: "hello, then warm up",
        providerId: "mock",
        model: "mock-chat",
      });
      assert.equal(first.status, 200);
      const sessionId = (eventsOf(first.events, "session")[0] as { id: string }).id;

      const requestCount = mock.state.chatRequests.length;
      const pending = chat(base, {
        text: "block this turn for a moment",
        providerId: "mock",
        model: "mock-chat",
        sessionId,
      });
      let started = false;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (mock.state.chatRequests.length > requestCount) {
          started = true;
          break;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(started, true, "the blocking turn should reach the provider");

      const refused = await chat(base, {
        compact: true,
        providerId: "mock",
        model: "mock-chat",
        sessionId,
      });
      assert.equal(refused.status, 409);
      assert.match(String(JSON.parse(refused.raw).error), /Stop the current response/);

      const finished = await pending;
      assert.equal(finished.status, 200);
    });

    await t.test("each chat keeps an isolated, changeable workspace", async () => {
      const second = path.join(root, "workspace-two");
      const third = path.join(root, "workspace-three");
      fs.mkdirSync(second);
      fs.mkdirSync(third);

      const defaultChat = await chat(base, {
        text: "Create hello in the default workspace",
        providerId: "mock",
        model: "mock-chat",
      });
      assert.equal(defaultChat.status, 200);
      const defaultMeta = eventsOf(defaultChat.events, "session")[0] as {
        id: string;
        workspace?: string;
      };
      assert.equal(defaultMeta.workspace, workspace);
      assert.equal(fs.readFileSync(path.join(workspace, "hello.txt"), "utf8"), "hello from mock\n");

      const isolated = await chat(base, {
        text: "Create hello in an isolated workspace",
        providerId: "mock",
        model: "mock-chat",
        workspace: second,
      });
      assert.equal(isolated.status, 200);
      const isolatedMeta = eventsOf(isolated.events, "session")[0] as {
        id: string;
        workspace?: string;
      };
      assert.equal(isolatedMeta.workspace, second);
      assert.equal(fs.readFileSync(path.join(second, "hello.txt"), "utf8"), "hello from mock\n");

      const patched = await api<{ session: { id: string; workspace?: string } }>(
        base,
        `/api/sessions/${isolatedMeta.id}`,
        { method: "PATCH", body: { workspace: third } },
      );
      assert.equal(patched.status, 200);
      assert.equal(patched.body.session.workspace, third);
      const loaded = await api<{ session: { workspace?: string } }>(
        base,
        `/api/sessions/${isolatedMeta.id}`,
      );
      assert.equal(loaded.body.session.workspace, third);

      const reset = await api<{ session: { workspace?: string } }>(
        base,
        `/api/sessions/${isolatedMeta.id}`,
        { method: "PATCH", body: { workspace: null } },
      );
      assert.equal(reset.status, 200);
      assert.equal(reset.body.session.workspace, workspace);

      const missingPatch = await api<{ error: string }>(base, `/api/sessions/${isolatedMeta.id}`, {
        method: "PATCH",
        body: { workspace: path.join(root, "does-not-exist") },
      });
      assert.equal(missingPatch.status, 400);
      assert.match(missingPatch.body.error, /Folder not found/);

      const notFolderPatch = await api<{ error: string }>(base, `/api/sessions/${isolatedMeta.id}`, {
        method: "PATCH",
        body: { workspace: path.join(workspace, "hello.txt") },
      });
      assert.equal(notFolderPatch.status, 400);
      assert.match(notFolderPatch.body.error, /Not a folder/);

      const emptyPatch = await api<{ error: string }>(base, `/api/sessions/${isolatedMeta.id}`, {
        method: "PATCH",
        body: {},
      });
      assert.equal(emptyPatch.status, 400);
      assert.match(emptyPatch.body.error, /title, workspace, model, or agent settings/);

      const validated = await api<{ workspace: string }>(base, "/api/workspace/validate", {
        method: "POST",
        body: { path: path.relative(workspace, third) },
      });
      assert.equal(validated.status, 200);
      assert.equal(validated.body.workspace, third);

      const relative = path.relative(workspace, second);
      assert.notEqual(relative, "");
      assert.equal(fs.existsSync(path.join(workspace, "hello.txt")), true);
      fs.rmSync(path.join(workspace, "hello.txt"));

      // Changing the default while a response runs must not move that chat.
      const requestCount = mock.state.chatRequests.length;
      const pending = chat(base, {
        text: "block the workspace for a moment",
        providerId: "mock",
        model: "mock-chat",
      });
      let started = false;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (mock.state.chatRequests.length > requestCount) {
          started = true;
          break;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(started, true, "the mock provider should receive the blocking chat");

      const changed = await api<{ ok: boolean; workspace: string; home: string }>(
        base,
        "/api/workspace",
        { method: "POST", body: { path: relative } },
      );
      assert.equal(changed.status, 200);
      assert.equal(changed.body.ok, true);
      assert.equal(changed.body.workspace, second);
      assert.equal(changed.body.home, home);

      const finished = await pending;
      assert.equal(finished.status, 200);
      const runningMeta = eventsOf(finished.events, "session")[0] as { workspace?: string };
      assert.equal(runningMeta.workspace, workspace);
      assert.equal(fs.readFileSync(path.join(workspace, "hello.txt"), "utf8"), "hello from mock\n");

      let boot = await api<{ workspace: string; shellTimeoutSeconds: number }>(base, "/api/bootstrap");
      assert.equal(boot.body.workspace, second);
      assert.equal(boot.body.shellTimeoutSeconds, 900);
      const stored = JSON.parse(
        fs.readFileSync(path.join(home, "config.json"), "utf8"),
      ) as Record<string, unknown>;
      assert.equal(stored.workspace, second);

      // Saving unrelated settings must not forget the workspace or shell timeout.
      const saved = await api<{ ok: boolean }>(base, "/api/settings", {
        method: "POST",
        body: { allowWrite: true },
      });
      assert.equal(saved.status, 200);
      boot = await api<{ workspace: string; shellTimeoutSeconds: number }>(base, "/api/bootstrap");
      assert.equal(boot.body.workspace, second);
      assert.equal(boot.body.shellTimeoutSeconds, 900);

      fs.rmSync(path.join(second, "hello.txt"), { force: true });
      const nextDefault = await chat(base, {
        text: "Create hello in the new default workspace",
        providerId: "mock",
        model: "mock-chat",
      });
      assert.equal(nextDefault.status, 200);
      const nextMeta = eventsOf(nextDefault.events, "session")[0] as { workspace?: string };
      assert.equal(nextMeta.workspace, second);
      assert.equal(fs.readFileSync(path.join(second, "hello.txt"), "utf8"), "hello from mock\n");

      const missing = await api<{ error: string }>(base, "/api/workspace", {
        method: "POST",
        body: { path: path.join(root, "does-not-exist") },
      });
      assert.equal(missing.status, 400);
      assert.match(missing.body.error, /Folder not found/);

      const notDirectory = await api<{ error: string }>(base, "/api/workspace", {
        method: "POST",
        body: { path: path.join(workspace, "hello.txt") },
      });
      assert.equal(notDirectory.status, 400);
      assert.match(notDirectory.body.error, /Not a folder/);

      const empty = await api<{ error: string }>(base, "/api/workspace", {
        method: "POST",
        body: {},
      });
      assert.equal(empty.status, 400);
      assert.match(empty.body.error, /Enter a workspace folder/);

      const restored = await api<{ workspace: string }>(base, "/api/workspace", {
        method: "POST",
        body: { path: workspace },
      });
      assert.equal(restored.status, 200);
      assert.equal(restored.body.workspace, workspace);
    });

    await t.test("unknown API routes and bad JSON are rejected", async () => {
      const notFound = await api<{ error: string }>(base, "/api/nope");
      assert.equal(notFound.status, 404);

      const response = await fetch(`${base}/api/settings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{",
      });
      assert.equal(response.status, 400);
      assert.match(String((await response.json() as { error?: string }).error), /not valid JSON/);

      const wrongType = await fetch(`${base}/api/settings`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: "{}",
      });
      assert.equal(wrongType.status, 415);
    });

    await t.test("send_file shows a download card and serves the stored copy", async () => {
      const reportPath = path.join(workspace, "report.txt");
      fs.writeFileSync(reportPath, "quarter four numbers\n");
      try {
        const result = await chat(base, {
          text: "Please deliver the report",
          providerId: "mock",
          model: "mock-chat",
        });
        assert.equal(result.status, 200);
        const ends = eventsOf(result.events, "tool_end");
        assert.equal(ends.length, 1);
        assert.equal(ends[0]?.isError, false);
        assert.equal(ends[0]?.name, "send_file");
        const files = ends[0]?.files as Array<{
          id: string;
          name: string;
          size: number;
          mime: string;
        }>;
        assert.ok(Array.isArray(files) && files.length === 1, "the event carries the sent file");
        assert.match(files[0]!.id, /^[a-f0-9]{32}\.txt$/);
        assert.equal(files[0]!.name, "Q4 report.txt");
        assert.equal(files[0]!.size, Buffer.byteLength("quarter four numbers\n"));
        assert.equal(files[0]!.mime, "text/plain");
        assert.match(String(ends[0]?.content), /Sent Q4 report\.txt/);
        assert.match(String(ends[0]?.summary), /Q4 report\.txt/);

        const download = await fetch(`${base}/api/files/${files[0]!.id}`);
        assert.equal(download.status, 200);
        // Served as a plain attachment so an HTML or SVG artifact cannot run
        // script on the app's origin.
        assert.equal(download.headers.get("content-type"), "application/octet-stream");
        assert.match(String(download.headers.get("content-disposition")), /^attachment/);
        assert.equal(download.headers.get("x-content-type-options"), "nosniff");
        assert.equal(await download.text(), "quarter four numbers\n");

        // The card keeps working after the workspace file is gone, and the
        // stored copy is what the session replay renders from.
        fs.rmSync(reportPath);
        const again = await fetch(`${base}/api/files/${files[0]!.id}`);
        assert.equal(again.status, 200);
        assert.equal(await again.text(), "quarter four numbers\n");
        assert.equal(
          (await fetch(`${base}/api/files/00000000000000000000000000000000.txt`)).status,
          404,
        );
        assert.equal((await fetch(`${base}/api/files/not-a-file`)).status, 404);

        const sessionId = String(eventsOf(result.events, "session")[0]?.id ?? "");
        const stored = await api<{
          session: {
            messages: Array<{ role: string; parts: Array<{ type: string; files?: unknown[] }> }>;
          };
        }>(base, `/api/sessions/${sessionId}`);
        assert.equal(stored.status, 200);
        const toolPart = stored.body.session.messages
          .filter((message) => message.role === "tool")
          .flatMap((message) => message.parts)
          .find((part) => part.type === "tool_result");
        assert.equal(toolPart?.files?.length, 1, "the tool result keeps the file for replays");
      } finally {
        fs.rmSync(reportPath, { force: true });
      }
    });

    await t.test("the UI files are served with security headers", async () => {
      const index = await fetch(`${base}/`);
      assert.equal(index.status, 200);
      assert.match(String(index.headers.get("content-type")), /text\/html/);
      assert.equal(index.headers.get("x-frame-options"), "DENY");
      assert.match(String(index.headers.get("content-security-policy")), /default-src 'self'/);
      assert.match(await index.text(), /Windclaw/);

      const traversal = await fetch(`${base}/..%2Fpackage.json`);
      assert.equal(traversal.status, 404);
    });
  } finally {
    await running?.close();
    await mock.close();
    fs.rmSync(root, { recursive: true, force: true });
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
