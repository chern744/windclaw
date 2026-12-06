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

// Long enough to watch the body arrive in pieces while the call arguments
// stream; keep it plain text so every fragment renders immediately.
const MOCK_FILE_BODY = `# Mock note

This file was written by Windclaw's mock provider so the live file preview can
be watched without an API key. Each paragraph below arrives progressively while
the model is still generating the tool call.

${Array.from({ length: 12 }, (_, index) => `Paragraph ${index + 1}: the agent writes this file content straight into the tool card.`).join("\n\n")}
`;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function writeData(res: http.ServerResponse, value: unknown): void {
  if (res.destroyed || res.writableEnded) return;
  res.write(`data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`);
}

async function streamReasoning(
  res: http.ServerResponse,
  reasoning: string,
  delayMs = 12,
): Promise<void> {
  if (!reasoning) return;
  const pieces = reasoning.match(/[\s\S]{1,24}/g) ?? [];
  for (const piece of pieces) {
    if (res.destroyed || res.writableEnded) return;
    writeData(res, {
      id: "mock",
      choices: [{ index: 0, delta: { reasoning_content: piece } }],
    });
    await delay(delayMs);
  }
}

async function streamText(
  res: http.ServerResponse,
  text: string,
  delayMs = 12,
  reasoning = "",
): Promise<void> {
  await streamReasoning(res, reasoning, delayMs);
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

async function streamToolCall(
  res: http.ServerResponse,
  name: string,
  args: Record<string, unknown>,
  reasoning = "",
  delayMs = 12,
): Promise<void> {
  await streamReasoning(res, reasoning, delayMs);
  if (res.destroyed || res.writableEnded) return;
  writeData(res, {
    id: "mock",
    choices: [
      {
        index: 0,
        delta: { role: "assistant", content: "Let me check that for you.\n\n" },
      },
    ],
  });
  // Send the arguments the way a real model does, in small fragments, so the
  // UI can show a file body as it is generated (tool_args previews).
  const json = JSON.stringify(args);
  const fragments = json.match(/[\s\S]{1,10}/g) ?? [json];
  const callId = `call_${Date.now()}`;
  for (let index = 0; index < fragments.length; index += 1) {
    if (res.destroyed || res.writableEnded) return;
    writeData(res, {
      id: "mock",
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                ...(index === 0 ? { id: callId, type: "function" } : {}),
                function: {
                  ...(index === 0 ? { name } : {}),
                  arguments: fragments[index],
                },
              },
            ],
          },
        },
      ],
    });
    await delay(delayMs);
  }
  if (res.destroyed || res.writableEnded) return;
  writeData(res, {
    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    usage: { prompt_tokens: 120, completion_tokens: 24 },
  });
  writeData(res, "[DONE]");
  res.end();
}

interface MockMessage {
  role?: string;
  content?: unknown;
  reasoning_content?: unknown;
  tool_calls?: unknown;
}

interface MockChatRequest {
  model?: string;
  messages?: MockMessage[];
}

function userText(messages: MockMessage[]): string {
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

function hasImage(messages: MockMessage[]): boolean {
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
    if (req.method === "GET" && url.pathname === "/test-page") {
      // A page for the browser automation route to navigate to.
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
<head><title>Windclaw mock test page</title></head>
<body>
  <h1>Mock test page</h1>
  <p>This page exists so the browser tools can be exercised without the internet.</p>
  <label>Name <input id="name" type="text" placeholder="Type here" /></label>
  <button id="greet">Greet</button>
  <p id="output"></p>
  <script>
    document.getElementById("greet").addEventListener("click", () => {
      document.getElementById("output").textContent =
        "Hello, " + (document.getElementById("name").value || "stranger") + "!";
    });
  </script>
</body>
</html>`);
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            { id: "mock-chat", name: "Mock Chat", context_length: 128000 },
            { id: "mock-vision", name: "Mock Vision", context_length: 200000 },
            { id: "deepseek-flash", name: "DeepSeek Mock", context_length: 128000 },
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
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as MockChatRequest;
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const text = userText(messages);
      const reasoningModel = /deepseek/i.test(String(body.model ?? ""));
      const thinking = (value: string): string => (reasoningModel ? value : "");

      if (reasoningModel) {
        const toolTurn = messages.find(
          (message) => message.role === "assistant" && Array.isArray(message.tool_calls),
        );
        if (toolTurn && typeof toolTurn.reasoning_content !== "string") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                message:
                  "reasoning_content must be passed back when the API responds with reasoning_content.",
              },
            }),
          );
          return;
        }
      }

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
        await streamText(
          res,
          IMAGE_TEXT,
          12,
          thinking("There is an image attached. I should inspect it carefully. "),
        );
        return;
      }
      if (text.includes("steer-ui")) {
        await streamText(
          res,
          "Steered! I picked up the message you sent while I was working.",
          12,
          thinking("A message arrived mid-turn; the user wants me to follow it. "),
        );
        return;
      }
      if (messages.some((message) => message.role === "tool")) {
        await streamText(
          res,
          FINAL_TEXT,
          12,
          thinking("The workspace listing is ready, so I can summarize it now. "),
        );
        return;
      }
      if (/\bslow\b/i.test(text)) {
        await streamText(
          res,
          `${"This is a deliberately slow response so the stop button can be tested. ".repeat(40)}`,
          120,
          thinking("The user wants a slow response so they can test stopping it. "),
        );
        return;
      }
      if (/\bsleep\b/i.test(text)) {
        // A slow-but-streaming tool call: the card should show the command
        // while the process is still running.
        await streamToolCall(
          res,
          "shell",
          {
            command: `"${process.execPath}" -e "setTimeout(() => console.log('slept'), 4000)"`,
            timeoutSeconds: 20,
          },
          thinking("I should run a command that takes a few seconds. "),
          40,
        );
        return;
      }
      if (/\brename\b/i.test(text)) {
        await streamToolCall(
          res,
          "rename_session",
          { title: "Mock renamed chat" },
          thinking("The user wants this conversation renamed. "),
          40,
        );
        return;
      }
      if (/\bshell\b/i.test(text)) {
        await streamToolCall(
          res,
          "shell",
          {
            command: `"${process.execPath}" -e "console.log('shell-ok from the workspace')"`,
            timeoutSeconds: 20,
          },
          thinking("I should run a small command to verify the shell tool. "),
        );
        return;
      }
      if (/\bwrite\b/i.test(text)) {
        await streamToolCall(
          res,
          "write",
          {
            path: "mock-note.md",
            content: MOCK_FILE_BODY,
          },
          thinking("I should write the file the user asked for. "),
          40,
        );
        return;
      }
      if (/\bbrowser\b/i.test(text)) {
        await streamToolCall(
          res,
          "browser_navigate",
          { url: `http://127.0.0.1:${port}/test-page` },
          thinking("I should open the mock test page in the browser. "),
          40,
        );
        return;
      }
      if (/\bask\b/i.test(text)) {
        await streamToolCall(
          res,
          "ask_user",
          {
            question: "Which flavor should the demo use?",
            choices: ["Vanilla", "Chocolate", "Strawberry"],
          },
          thinking("I need the user to pick a flavor before I can continue. "),
          40,
        );
        return;
      }
      if (/\bsearch\b/i.test(text)) {
        await streamToolCall(
          res,
          "web_search",
          { query: "windclaw local ai agent", maxResults: 3 },
          thinking("I need current search results before answering. "),
        );
        return;
      }
      if (/\b(hello|hi|simple|plain|no tools)\b/i.test(text)) {
        await streamText(
          res,
          SIMPLE_TEXT,
          12,
          thinking("This is a simple greeting, so I can answer directly. "),
        );
        return;
      }
      await streamToolCall(
        res,
        "ls",
        { path: ".", depth: 1 },
        thinking("I should inspect the workspace before answering. "),
      );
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
  console.log("Models: mock-chat, mock-vision, deepseek-flash · SearXNG endpoint: /search");
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    server.closeAllConnections();
    server.close(() => process.exit(0));
  });
}
