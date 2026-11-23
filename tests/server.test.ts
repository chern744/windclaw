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
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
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
          const args = JSON.stringify({ path: "hello.txt", content: "hello from mock\n" });
          writeSse(res, [
            {
              id: "mock",
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_mock_1",
                        type: "function",
                        function: { name: "write", arguments: args },
                      },
                    ],
                  },
                },
              ],
            },
            {
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            },
            "[DONE]",
          ]);
          return;
        }

        writeSse(res, [
          { id: "mock", choices: [{ index: 0, delta: { content: "All " } }] },
          { id: "mock", choices: [{ index: 0, delta: { content: "done." } }] },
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
          maxSteps: number;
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
          maxSteps: 6,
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
      assert.equal(result.body.config.maxSteps, 6);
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

      const ends = eventsOf(result.events, "tool_end");
      assert.equal(ends.length, 1);
      assert.equal(ends[0]?.isError, false);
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
            maxSteps: 6,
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

    await t.test("workspace can be changed, persisted, and is protected during a run", async () => {
      const second = path.join(root, "workspace-two");
      fs.mkdirSync(second);
      const relative = path.relative(workspace, second);
      assert.notEqual(relative, "");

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

      const conflict = await api<{ error: string }>(base, "/api/workspace", {
        method: "POST",
        body: { path: second },
      });
      assert.equal(conflict.status, 409);
      assert.match(conflict.body.error, /Stop the current response/);
      const finished = await pending;
      assert.equal(finished.status, 200);

      const changed = await api<{ ok: boolean; workspace: string; home: string }>(
        base,
        "/api/workspace",
        { method: "POST", body: { path: relative } },
      );
      assert.equal(changed.status, 200);
      assert.equal(changed.body.ok, true);
      assert.equal(changed.body.workspace, second);
      assert.equal(changed.body.home, home);

      let boot = await api<{ workspace: string }>(base, "/api/bootstrap");
      assert.equal(boot.body.workspace, second);
      const stored = JSON.parse(
        fs.readFileSync(path.join(home, "config.json"), "utf8"),
      ) as Record<string, unknown>;
      assert.equal(stored.workspace, second);

      // Saving unrelated settings must not forget the workspace.
      const saved = await api<{ ok: boolean }>(base, "/api/settings", {
        method: "POST",
        body: { allowWrite: true },
      });
      assert.equal(saved.status, 200);
      boot = await api<{ workspace: string }>(base, "/api/bootstrap");
      assert.equal(boot.body.workspace, second);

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

      const result = await chat(base, {
        text: "Create hello in the new workspace",
        providerId: "mock",
        model: "mock-chat",
      });
      assert.equal(result.status, 200);
      assert.equal(fs.readFileSync(path.join(second, "hello.txt"), "utf8"), "hello from mock\n");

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
