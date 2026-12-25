/**
 * Files API tests: DeepSeek's `/files` upload plus the adapters' `file_id`
 * image references (with the inline base64 fallback when an endpoint rejects
 * them).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { anthropicAdapter } from "../src/providers/anthropic.ts";
import { openAiAdapter } from "../src/providers/openai.ts";
import { ensureFileId, filesApiStyle, resetFilesCache } from "../src/files.ts";
import { MediaStore } from "../src/storage.ts";
import type { ChatMessage, ProviderRequest } from "../src/types.ts";

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve((server.address() as { port: number }).port);
    });
  });
}

async function closeServer(server: http.Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

test("filesApiStyle picks the Files API only where it exists", () => {
  const base = { id: "x", name: "X", baseUrl: "https://api.deepseek.com/anthropic", models: [] };
  assert.equal(filesApiStyle({ ...base, kind: "anthropic" }), "anthropic");
  assert.equal(
    filesApiStyle({ ...base, kind: "openai", baseUrl: "https://api.deepseek.com" }),
    "openai",
  );
  assert.equal(filesApiStyle({ ...base, kind: "openai", baseUrl: "https://example.test" }), null);
  assert.equal(
    filesApiStyle({ ...base, kind: "openai", baseUrl: "https://example.test", filesApi: true }),
    "openai",
  );
  // The Files API is not offered for the Google adapter.
  assert.equal(filesApiStyle({ ...base, kind: "google" }), null);
});

test("ensureFileId uploads once per image and caches the file id", async () => {
  const uploads: Array<{ path: string; headers: http.IncomingHttpHeaders; body: string }> = [];
  const server = http.createServer((req, res) => {
    void readBody(req).then((body) => {
      uploads.push({ path: req.url ?? "", headers: req.headers, body });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "file-api-test-1" }));
    });
  });
  const port = await listen(server);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "windclaw-files-"));
  const previousHome = process.env.WINDCLAW_HOME;
  process.env.WINDCLAW_HOME = home;
  resetFilesCache();
  try {
    const media = new MediaStore(path.join(home, "media"));
    const ref = media.save(PNG, "image/png");
    const provider = {
      id: "deepseek",
      name: "DeepSeek",
      kind: "anthropic" as const,
      baseUrl: `http://127.0.0.1:${port}`,
      apiKey: "k",
      models: [],
      filesApi: true,
    };
    assert.equal(await ensureFileId(provider, ref.mediaId, media), "file-api-test-1");
    assert.equal(await ensureFileId(provider, ref.mediaId, media), "file-api-test-1");
    assert.equal(uploads.length, 1, "the image is uploaded once");
    assert.equal(uploads[0]!.path, "/v1/files");
    assert.equal(uploads[0]!.headers["x-api-key"], "k");
    assert.equal(uploads[0]!.headers["anthropic-beta"], "files-api-2025-04-14");
    assert.match(uploads[0]!.body, /name="purpose"\r\n\r\nuser_data/);
    assert.match(uploads[0]!.body, new RegExp(ref.mediaId));

    // The id survives a restart (it is cached in ~/.windclaw/media-files.json).
    resetFilesCache();
    assert.equal(await ensureFileId(provider, ref.mediaId, media), "file-api-test-1");
    assert.equal(uploads.length, 1);
    const cache = JSON.parse(
      fs.readFileSync(path.join(home, "media-files.json"), "utf8"),
    ) as Record<string, { fileId: string }>;
    assert.ok(Object.values(cache).some((entry) => entry.fileId === "file-api-test-1"));

    // OpenAI-compatible style: POST /files at the API root, bearer auth.
    const openAiProvider = {
      ...provider,
      kind: "openai" as const,
      baseUrl: `http://127.0.0.1:${port}/v1`,
    };
    assert.equal(await ensureFileId(openAiProvider, ref.mediaId, media), "file-api-test-1");
    assert.equal(uploads.length, 2);
    assert.equal(uploads[1]!.path, "/files");
    assert.equal(uploads[1]!.headers.authorization, "Bearer k");

    // An upload failure surfaces as an error (the caller falls back to base64).
    const failing = http.createServer((req, res) => {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "boom" } }));
    });
    const failPort = await listen(failing);
    await assert.rejects(
      () =>
        ensureFileId(
          { ...provider, baseUrl: `http://127.0.0.1:${failPort}` },
          ref.mediaId,
          media,
        ),
      /file upload failed \(HTTP 500\): boom/,
    );
    await closeServer(failing);
  } finally {
    resetFilesCache();
    if (previousHome === undefined) delete process.env.WINDCLAW_HOME;
    else process.env.WINDCLAW_HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
    await closeServer(server);
  }
});

function imageMessage(): ChatMessage {
  return {
    id: "m1",
    role: "user",
    parts: [
      { type: "text", text: "what is this?" },
      { type: "image", mediaId: "abc.png", mime: "image/png" },
    ],
    createdAt: Date.now(),
  };
}

async function collectText(
  generator: AsyncGenerator<import("../src/types.ts").ProviderEvent, unknown, void>,
): Promise<string> {
  let text = "";
  while (true) {
    const next = await generator.next();
    if (next.done) return text;
    if (next.value.type === "text") text += next.value.text;
  }
}

test("anthropic adapter sends file_id image sources, falling back to base64", async () => {
  const requests: Array<{ headers: http.IncomingHttpHeaders; body: Record<string, unknown> }> = [];
  let rejectFiles = true;
  const server = http.createServer((req, res) => {
    void readBody(req).then((raw) => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      requests.push({ headers: req.headers, body });
      if (rejectFiles && JSON.stringify(body.messages).includes('"file_id"')) {
        res.writeHead(422, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            type: "error",
            error: { type: "invalid_request_error", message: "unknown variant `file`" },
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "seen" } })}\n\n`,
      );
      res.write(
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } })}\n\n`,
      );
      res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
      res.end();
    });
  });
  const port = await listen(server);
  try {
    const request: ProviderRequest = {
      provider: {
        id: "deepseek",
        name: "DeepSeek",
        kind: "anthropic",
        baseUrl: `http://127.0.0.1:${port}`,
        apiKey: "k",
        models: [],
      },
      model: "deepseek-flash",
      system: "sys",
      messages: [imageMessage()],
      tools: [],
      nativeSearch: false,
      loadImage: async () => ({ data: "QUJD", mime: "image/png" }),
      loadFileRef: async () => "file-api-xyz",
      signal: new AbortController().signal,
    };

    // The file reference is sent with the beta header; a rejection retries
    // with the image inline and without the header.
    assert.equal(await collectText(anthropicAdapter(request)), "seen");
    assert.equal(requests.length, 2, "a rejected file reference triggers an inline retry");
    assert.equal(requests[0]!.headers["anthropic-beta"], "files-api-2025-04-14");
    assert.match(JSON.stringify(requests[0]!.body.messages), /"source":\{"type":"file","file_id":"file-api-xyz"\}/);
    assert.equal(requests[1]!.headers["anthropic-beta"], undefined);
    assert.match(JSON.stringify(requests[1]!.body.messages), /"type":"base64","media_type":"image\/png","data":"QUJD"/);

    // With the reference accepted, one request carries the id and no base64.
    rejectFiles = false;
    requests.length = 0;
    assert.equal(await collectText(anthropicAdapter(request)), "seen");
    assert.equal(requests.length, 1);
    assert.match(JSON.stringify(requests[0]!.body.messages), /"file_id":"file-api-xyz"/);
    assert.doesNotMatch(JSON.stringify(requests[0]!.body.messages), /base64/);
  } finally {
    await closeServer(server);
  }
});

test("openai adapter sends file_id image parts, falling back to base64", async () => {
  const requests: Array<Record<string, unknown>> = [];
  let rejectFiles = true;
  const server = http.createServer((req, res) => {
    void readBody(req).then((raw) => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      requests.push(body);
      if (rejectFiles && JSON.stringify(body.messages).includes('"file_id"')) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "unknown content part `file`" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" } }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  const port = await listen(server);
  try {
    const request: ProviderRequest = {
      provider: {
        id: "deepseek",
        name: "DeepSeek",
        kind: "openai",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: "k",
        models: [],
      },
      model: "deepseek-flash",
      system: "sys",
      messages: [imageMessage()],
      tools: [],
      nativeSearch: false,
      loadImage: async () => ({ data: "QUJD", mime: "image/png" }),
      loadFileRef: async () => "file-api-xyz",
      signal: new AbortController().signal,
    };

    assert.equal(await collectText(openAiAdapter(request)), "ok");
    assert.equal(requests.length, 2, "a rejected file part triggers an inline retry");
    assert.match(JSON.stringify(requests[0]!.messages), /"type":"file","file_id":"file-api-xyz"/);
    assert.match(JSON.stringify(requests[1]!.messages), /"type":"image_url"/);

    rejectFiles = false;
    requests.length = 0;
    assert.equal(await collectText(openAiAdapter(request)), "ok");
    assert.equal(requests.length, 1);
    assert.match(JSON.stringify(requests[0]!.messages), /"file_id":"file-api-xyz"/);
    assert.doesNotMatch(JSON.stringify(requests[0]!.messages), /image_url/);
  } finally {
    await closeServer(server);
  }
});
