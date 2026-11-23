/**
 * Small OpenAI-compatible mock used for manual UI testing and local demos.
 *
 *   node tests/fixtures/mock-provider.ts --port 4599
 *
 * It streams a markdown answer and, on the first turn, asks Windclaw to run a
 * tool so the tool-card and streaming paths can be exercised without a key.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";

const portArg = process.argv.indexOf("--port");
const port = Number(portArg >= 0 ? process.argv[portArg + 1] : process.env.MOCK_PORT ?? 4599);

const FINAL_TEXT = `## Workspace check complete

I inspected the workspace with the **list** tool. Here is what matters:

- The project has \`package.json\` and a \`src/\` folder.
- The UI lives in \`public/\`.
- Everything runs locally.

\`\`\`ts
const hello = "world";
console.log(hello);
\`\`\`

Read more at [example.com](https://example.com), or run \`npm test\` to check the suite.`;

const SIMPLE_TEXT = `Hello! This is a **mock response** streamed from the local test provider.

It supports *markdown*, \`inline code\`, lists:

1. First item
2. Second item

And a fenced block:

\`\`\`js
console.log("Windclaw");
\`\`\``;

const IMAGE_TEXT = "I can see the attached image. It looks like a tiny pixel — perfect for testing the vision pipeline.";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function writeData(res: http.ServerResponse, value: unknown): void {
  if (res.destroyed || res.writableEnded) return;
  res.write(`data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`);
}

async function streamText(
  res: http.ServerResponse,
  text: string,
  delayMs = 12,
): Promise<void> {
  const pieces = text.match(/[\s\S]{1,24}/g) ?? [];
  for (const piece of pieces) {
    if (res.destroyed || res.writableEnded) return;
    writeData(res, {
      id: "mock",
      choices: [{ index: 0, delta: { content: piece } }],
    });
    await delay(delayMs);
  }
  if (res.destroyed || res.writableEnded) return;
  writeData(res, {
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 321, completion_tokens: 87 },
  });
  writeData(res, "[DONE]");
  res.end();
}

function streamToolCall(
  res: http.ServerResponse,
  name: string,
  args: Record<string, unknown>,
): void {
  writeData(res, {
    id: "mock",
    choices: [
      {
        index: 0,
        delta: {
          role: "assistant",
          content: "Let me check that for you.\n\n",
          tool_calls: [
            {
              index: 0,
              id: `call_${Date.now()}`,
              type: "function",
              function: { name, arguments: JSON.stringify(args) },
            },
          ],
        },
      },
    ],
  });
  writeData(res, {
    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    usage: { prompt_tokens: 120, completion_tokens: 24 },
  });
  writeData(res, "[DONE]");
  res.end();
}

function userText(messages: Array<{ role?: string; content?: unknown }>): string {
  const last = [...messages].reverse().find((message) => message.role === "user");
  if (!last) return "";
  if (typeof last.content === "string") return last.content;
  if (!Array.isArray(last.content)) return "";
  return last.content
    .filter(
      (part): part is { type: string; text?: string } =>
        Boolean(part) && typeof part === "object" && (part as { type?: string }).type === "text",
    )
    .map((part) => part.text ?? "")
    .join(" ");
}

function hasImage(messages: Array<{ role?: string; content?: unknown }>): boolean {
  const last = [...messages].reverse().find((message) => message.role === "user");
  return Boolean(
    last &&
      Array.isArray(last.content) &&
      last.content.some(
        (part) =>
          part && typeof part === "object" && (part as { type?: string }).type === "image_url",
      ),
  );
}

const server = http.createServer((req, res) => {
  void (async () => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            { id: "mock-chat", name: "Mock Chat", context_length: 128000 },
            { id: "mock-vision", name: "Mock Vision", context_length: 200000 },
            { id: "text-embedding-3-small" },
          ],
        }),
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/search") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          results: [
            {
              title: "Windclaw — local-first AI agent",
              url: "https://example.com/windclaw",
              content: "Windclaw runs on your own machine with your own keys.",
            },
            {
              title: "Getting started",
              url: "https://example.com/docs",
              content: "Install, choose a provider, and start chatting.",
            },
          ],
        }),
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        messages?: Array<{ role?: string; content?: unknown }>;
      };
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const text = userText(messages);
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });

      if (/\bfail\b/i.test(text) && !messages.some((message) => message.role === "tool")) {
        writeData(res, { error: { message: "Mock provider rejected this request on purpose." } });
        res.end();
        return;
      }
      if (hasImage(messages)) {
        await streamText(res, IMAGE_TEXT);
        return;
      }
      if (messages.some((message) => message.role === "tool")) {
        await streamText(res, FINAL_TEXT);
        return;
      }
      if (/\bslow\b/i.test(text)) {
        await streamText(
          res,
          `${"This is a deliberately slow response so the stop button can be tested. ".repeat(40)}`,
          120,
        );
        return;
      }
      if (/\bsearch\b/i.test(text)) {
        streamToolCall(res, "web_search", { query: "windclaw local ai agent", maxResults: 3 });
        return;
      }
      if (/\b(hello|hi|simple|plain|no tools)\b/i.test(text)) {
        await streamText(res, SIMPLE_TEXT);
        return;
      }
      streamToolCall(res, "ls", { path: ".", depth: 1 });
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "not found" } }));
  })().catch((error) => {
    if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: String(error) } }));
  });
});

server.listen(port, "127.0.0.1", () => {
  const address = server.address() as AddressInfo;
  console.log(`Mock provider listening on http://127.0.0.1:${address.port}/v1`);
  console.log("Models: mock-chat, mock-vision · SearXNG endpoint: /search");
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    server.closeAllConnections();
    server.close(() => process.exit(0));
  });
}
