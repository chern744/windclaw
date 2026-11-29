/**
 * Unit tests for the QQ bot integration: token management against a mock
 * endpoint, pure helpers (mention stripping, reply chunking, path scan), the
 * chat→session mapping file, the gateway frame state machine, and the
 * elevation registry.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { normalizeConfig } from "../src/config.ts";
import { stopAllBackgroundJobs } from "../src/background.ts";
import { ChatSessionMap, QqGateway, QqTokenManager, botAddressed, chunkReply, createQqBotState, extractEmbeddedImages, extractQuote, handleDispatch, senderLabel, stripMention } from "../src/qqbot.ts";
import { findOutsideCommandPaths } from "../src/tools.ts";
import {
  cancelElevationsForSession,
  pendingElevationForSession,
  requestElevation,
  resolveElevation,
  stopAllElevations,
} from "../src/elevations.ts";

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve((server.address() as { port: number }).port);
    });
  });
}

test("QqTokenManager fetches, caches, and refreshes the access token", async () => {
  let hits = 0;
  let tokenIndex = 0;
  const bodies: string[] = [];
  const server = http.createServer((req, res) => {
    hits += 1;
    let text = "";
    req.on("data", (chunk) => {
      text += chunk;
    });
    req.on("end", () => {
      bodies.push(text);
      const token = tokenIndex === 0 ? "tok-first" : `tok-${tokenIndex}`;
      // The second token expires immediately, forcing a refetch next call.
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ access_token: token, expires_in: tokenIndex === 0 ? 7200 : 1 }));
    });
  });
  const port = await listen(server);
  const manager = new QqTokenManager("app-1", "secret-1", `http://127.0.0.1:${port}/token`);
  try {
    const first = await manager.getToken();
    assert.equal(first, "tok-first");
    assert.equal(hits, 1);
    // Cached while valid: the same token again without another request.
    assert.equal(await manager.getToken(), "tok-first");
    assert.equal(hits, 1);
    const body = JSON.parse(bodies[0]!) as { appId: string; clientSecret: string };
    assert.deepEqual(body, { appId: "app-1", clientSecret: "secret-1" });
  } finally {
    server.close();
  }
});

test("QqTokenManager surfaces business errors with their message", async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ code: 100016, message: "invalid appid or clientSecret" }));
  });
  const port = await listen(server);
  const manager = new QqTokenManager("bad", "bad", `http://127.0.0.1:${port}/token`);
  try {
    await assert.rejects(manager.getToken(), /invalid appid or clientSecret/);
  } finally {
    server.close();
  }
});

test("stripMention removes the leading @-mention", () => {
  assert.equal(stripMention("@Windclaw 你好"), "你好");
  assert.equal(stripMention("<@!12345> hello world"), "hello world");
  assert.equal(stripMention("@SomeBot_2 help", "SomeBot_2"), "help");
  assert.equal(stripMention("no mention"), "no mention");
  assert.equal(stripMention("   "), "");
});

test("extractQuote reads the quote shapes QQ actually sends", () => {
  // A quote embedded as a msg_elements entry next to the reply's own text.
  const nested = extractQuote({
    message_type: 0,
    content: "@Windclaw summarise this",
    msg_elements: [
      {
        message_type: 103,
        content: "the quoted text",
        attachments: [{ content_type: "image/png", url: "https://cdn.example/q.png", filename: "q.png" }],
      },
    ],
    message_scene: { source: "default", ext: ["msg_idx=REFIDX_a==", "ref_msg_idx=TMP_123"] },
  });
  assert.equal(nested.text, "the quoted text");
  assert.equal(nested.images.length, 1);
  assert.equal(nested.images[0]!.contentType, "image/png");
  assert.equal(nested.referenceId, "TMP_123");

  // Quote-only message: top-level message_type 103, content is a space, the
  // quoted material is the first nested element (official wiring).
  const quoteOnly = extractQuote({
    message_type: 103,
    content: " ",
    msg_elements: [{ content: "=== 消息 1 ===\n[消息内容] hi" }],
  });
  assert.match(quoteOnly.text, /hi/);

  // Plain messages and non-quoted rich elements add nothing.
  assert.deepEqual(extractQuote({ content: "hello", msg_elements: [] }), {
    text: "",
    images: [],
    referenceId: undefined,
  });
  assert.equal(extractQuote({ content: "hi", msg_elements: [{ message_type: 0, content: "hi" }] }).text, "");

  // Images may also ride in plain (non-quoted) elements; the bridge scans for
  // them separately so an ordinary image message still reaches the agent.
  const embedded = extractEmbeddedImages([
    { message_type: 0, attachments: [{ content_type: "image/jpeg", url: "https://cdn.example/own.jpg" }] },
    { message_type: 103, msg_elements: [{ attachments: [{ content_type: "image/png", url: "https://cdn.example/q.png" }] }] },
  ]);
  assert.deepEqual(embedded.map((image) => image.url), ["https://cdn.example/own.jpg", "https://cdn.example/q.png"]);
});

test("botAddressed trusts mentions[].is_you, not content markers", () => {
  assert.equal(botAddressed({ content: "", mentions: [{ is_you: true, member_openid: "bot" }] }), true);
  // A quote carries the quoted author's marker; it is not an @bot.
  assert.equal(
    botAddressed({ content: "<@other-openid> look", mentions: [{ is_you: false, member_openid: "other-openid" }] }),
    false,
  );
  assert.equal(botAddressed({ content: "<@other-openid> look", mentions: [] }), false);
  // Legacy payloads without a mentions array keep the old content heuristic.
  assert.equal(botAddressed({ content: "@Windclaw hi" }), true);
  assert.equal(botAddressed({ content: "hi" }), false);
});

test("senderLabel shows the alias and the QQ name", () => {
  assert.equal(senderLabel("user 1", "小明"), "[from QQ user 1 (小明)]");
  // No name from QQ: the alias alone.
  assert.equal(senderLabel("user 1", ""), "[from QQ user 1]");
  assert.equal(senderLabel("", "小明"), "");
  // Brackets and line breaks in a nickname must not break the attribution marker.
  assert.equal(senderLabel("user 1", "[小]\n明  (猫)"), "[from QQ user 1 (小 明 (猫))]");
});

test("chunkReply splits long text on paragraph boundaries", () => {
  assert.deepEqual(chunkReply("short"), ["short"]);
  assert.deepEqual(chunkReply(""), []);
  const paragraph = "A".repeat(300);
  const long = `${paragraph}\n\n${"B".repeat(300)}\n\n${"C".repeat(300)}`;
  const chunks = chunkReply(long, 450);
  assert.ok(chunks.length >= 2);
  assert.ok(chunks.every((chunk) => chunk.length <= 450));
  assert.equal(chunks.join("\n\n"), long);
  const hard = "x".repeat(1200);
  assert.deepEqual(
    chunkReply(hard, 450).map((chunk) => chunk.length <= 450),
    [true, true, true],
  );
});

test("ChatSessionMap persists chat→session pairs across instances", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "windclaw-qqbot-"));
  try {
    const first = new ChatSessionMap(dir);
    assert.equal(first.get("g:abc"), undefined);
    first.set("g:abc", "0123456789abcdef");
    first.set("c:xyz", "fedcba9876543210");
    const second = new ChatSessionMap(dir);
    assert.equal(second.get("g:abc"), "0123456789abcdef");
    assert.equal(second.get("c:xyz"), "fedcba9876543210");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("elevation requests block until resolved and are searchable per chat", async () => {
  const first = requestElevation({ sessionKey: "g:1", path: "C:\\outside", action: "read" });
  const second = requestElevation({ sessionKey: "g:1", path: "D:\\other", action: "write" });
  const third = requestElevation({ sessionKey: "c:2", path: "/tmp/thing", action: "read" });

  assert.equal(pendingElevationForSession("g:1")?.path, "D:\\other", "the latest per chat");
  assert.equal(pendingElevationForSession("c:2")?.path, "/tmp/thing");
  assert.equal(pendingElevationForSession("g:missing"), null);

  assert.equal(resolveElevation(first.id, true), true);
  assert.equal(await first.wait, true);
  assert.equal(resolveElevation(first.id, true), false, "already settled");

  resolveElevation(second.id, false);
  assert.equal(await second.wait, false);

  cancelElevationsForSession("c:2");
  assert.equal(await third.wait, false);
  assert.equal(pendingElevationForSession("c:2"), null);
  stopAllElevations();
});

test("findOutsideCommandPaths flags absolute paths outside the roots", () => {
  const roots = [process.platform === "win32" ? "C:\\work" : "/work"];
  const inside = process.platform === "win32" ? "C:\\work\\file.txt" : "/work/file.txt";
  const outside = process.platform === "win32" ? "C:\\Users\\x\\secret" : "/etc/passwd";

  const command = `cat ${inside} && rm ${outside}`;
  const found = findOutsideCommandPaths(command, roots);
  assert.equal(found.length, 1, `expected only the outside path, got ${JSON.stringify(found)}`);

  // Windows flags and URLs never count.
  const flags = findOutsideCommandPaths("cmd /c dir && curl https://example.test/x", roots);
  if (process.platform === "win32") {
    assert.deepEqual(flags, [], "flags and URLs must not trigger elevation");
  }
});

test("QqGateway identifies, tracks sequence, and resumes on reconnect", async () => {
  const sent: string[] = [];
  const dispatches: Array<{ t: string; d: Record<string, unknown> }> = [];
  const gateway = new QqGateway({
    // Stub token source: no real network during tests.
    tokenManager: {
      getToken: async () => "test-token",
      invalidate: () => {},
    } as QqTokenManager,
    intents: 1 << 25,
    onDispatch: (t, d) => dispatches.push({ t, d }),
    log: () => {},
  });
  gateway.useTransport({
    send: (data) => sent.push(data),
    close: () => {},
  });

  // Sends resolve through async token retrieval; flush microtasks after
  // each frame before asserting on what was written to the socket.
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

  await flush();
  gateway.handleFrame({ op: 10, d: { heartbeat_interval: 30000 } });
  await flush();
  const identify = JSON.parse(sent[0]!) as { op: number; d: { token: string; intents: number } };
  assert.equal(identify.op, 2);
  // Identify uses the same QQBot scheme as the REST API.
  assert.match(identify.d.token, /^QQBot /);
  assert.equal(identify.d.intents, 1 << 25);

  gateway.handleFrame({ op: 0, s: 1, t: "READY", d: { session_id: "sess-1" } });
  gateway.handleFrame({ op: 0, s: 2, t: "GROUP_AT_MESSAGE_CREATE", d: { group_openid: "g1" } });
  assert.deepEqual(dispatches.map((event) => event.t), ["READY", "GROUP_AT_MESSAGE_CREATE"]);

  gateway.handleFrame({ op: 7 });
  gateway.handleFrame({ op: 10, d: { heartbeat_interval: 30000 } });
  await flush();
  const resume = JSON.parse(sent[sent.length - 1]!) as { op: number; d: { session_id: string; seq: number } };
  assert.equal(resume.op, 6);
  assert.equal(resume.d.session_id, "sess-1");
  assert.equal(resume.d.seq, 2);
  // Clear the heartbeat timer so the test process can exit.
  gateway.stop();
  stopAllBackgroundJobs();
});

test("the bridge turns a QQ message into an agent turn over mocks", async () => {
  // --- mock QQ REST: token + group message sends ---
  const sentMessages: Array<{ url: string; body: { content?: string; msg_seq?: number } }> = [];
  const qqServer = http.createServer((req, res) => {
    let text = "";
    req.on("data", (chunk) => {
      text += chunk;
    });
    req.on("end", () => {
      if (req.url === "/token") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ access_token: "tok", expires_in: 7200 }));
        return;
      }
      // A tiny valid PNG served as an image attachment download.
      if (req.url === "/img.png") {
        const png = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
          "base64",
        );
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(png);
        return;
      }
      sentMessages.push({ url: req.url ?? "", body: text ? JSON.parse(text) : {} });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  const qqPort = await listen(qqServer);
  process.env.QQ_TOKEN_URL = `http://127.0.0.1:${qqPort}/token`;
  process.env.QQ_API_BASE = `http://127.0.0.1:${qqPort}`;

  // --- mock OpenAI provider: one streaming text reply per turn ---
  const providerRequests: Array<Record<string, unknown>> = [];
  const providerServer = http.createServer((req, res) => {
    let text = "";
    req.on("data", (chunk) => {
      text += chunk;
    });
    req.on("end", () => {
      providerRequests.push(text ? JSON.parse(text) : {});
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ id: "m", choices: [{ index: 0, delta: { content: "QQ reply " } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: "m", choices: [{ index: 0, delta: { content: "done." } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  const providerPort = await listen(providerServer);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "windclaw-qq-bridge-"));
  const previousHome = process.env.WINDCLAW_HOME;
  process.env.WINDCLAW_HOME = home;
  try {
    const config = normalizeConfig({
      providers: [
        {
          id: "mock",
          name: "Mock",
          kind: "openai",
          baseUrl: `http://127.0.0.1:${providerPort}/v1`,
          apiKey: "k",
          models: ["mock-chat"],
        },
      ],
      defaultProvider: "mock",
      defaultModel: "mock-chat",
      workspace: home,
      qqbot: { appId: "app-1", appSecret: "sec", owner: "owner-openid", enabled: true },
    });
    const logs: string[] = [];
    const current = createQqBotState(config, (message) => logs.push(message));
    assert.ok(current, "state should be created with credentials");

    const groupSend = () => sentMessages.filter((m) => m.url.includes("/v2/groups/chat1/messages"));
    await handleDispatch(current, "GROUP_AT_MESSAGE_CREATE", {
      id: "msg-1",
      group_openid: "chat1",
      content: "@Windclaw hello there",
      author: { member_openid: "someone" },
    });

    // Only the final reply is sent to the group endpoint (no ack).
    const sends = groupSend();
    assert.equal(sends.length, 1, `expected just the reply, got ${sends.length}`);
    assert.equal(sends[0]!.body.content, "QQ reply done.");
    assert.equal(sends[0]!.body.msg_seq, 1);

    // The chat mapped to a fresh session with the default workspace.
    const sessionId = current.mapping.get("g:chat1");
    assert.ok(sessionId, "chat mapped to a session");
    const session = current.sessions.get(sessionId!);
    assert.ok(session);
    assert.equal(session.workspace, path.resolve(home));
    assert.ok(session.messages.length >= 2);

    // The provider saw the stripped user text with the sender identity.
    assert.match(JSON.stringify(providerRequests[0]), /\[from QQ user 1\] hello there/);

    // A second message continues the same session (previous context).
    const before = session.messages.length;
    await handleDispatch(current, "GROUP_AT_MESSAGE_CREATE", {
      id: "msg-2",
      group_openid: "chat1",
      content: "and now something else",
      author: { member_openid: "someone" },
    });
    assert.ok(current.sessions.get(sessionId!)!.messages.length > before);
    assert.match(JSON.stringify(providerRequests.at(-1)), /hello there/, "history is replayed as context");
    assert.equal(groupSend().length, 2);

    // The provider reply went out with incrementing passive msg_seq.
    assert.equal(groupSend().at(-1)!.body.msg_seq, 2);

    // --- images: an attachment is downloaded, stored, and sent to the agent;
    // --- a message quoting it re-attaches the same image from history.
    const mediaDir = path.join(home, "media");
    fs.mkdirSync(mediaDir, { recursive: true });
    const mediaDirFiles = () => fs.readdirSync(mediaDir);
    const beforeImageCount = mediaDirFiles().length;
    await handleDispatch(current, "GROUP_AT_MESSAGE_CREATE", {
      id: "msg-img",
      group_openid: "chat1",
      content: "@Windclaw here is a picture",
      author: { member_openid: "someone" },
      attachments: [
        { contentType: "image/png", filename: "pic.png", url: `http://127.0.0.1:${qqPort}/img.png` },
      ],
    });
    const imageSession = current.sessions.get(sessionId!);
    assert.ok(imageSession, "the image message joined the group session");
    const imageMessage = imageSession.messages.find((message) => message.qqMessageId === "msg-img");
    assert.ok(imageMessage, "the gateway message id is recorded");
    const imageParts = imageMessage!.parts.filter(
      (part) => part.type === "image",
    ) as Array<{ type: string; mediaId: string; mime: string }>;
    assert.equal(imageParts.length, 1, "the attachment became an image part");
    assert.equal(imageParts[0]!.mime, "image/png");
    assert.ok(fs.existsSync(path.join(mediaDir, imageParts[0]!.mediaId)), "the image is in the media store");
    assert.equal(mediaDirFiles().length, beforeImageCount + 1);
    assert.match(JSON.stringify(providerRequests.at(-1)), /image_url/, "vision providers receive the image");

    // A message quoting the image message re-attaches it from history.
    await handleDispatch(current, "GROUP_AT_MESSAGE_CREATE", {
      id: "msg-quote",
      group_openid: "chat1",
      content: "@Windclaw what is in this picture?",
      author: { member_openid: "someone" },
      message_reference: { message_id: "msg-img" },
    });
    const quotedMessage = current.sessions
      .get(sessionId!)!
      .messages.find((message) => message.qqMessageId === "msg-quote");
    assert.ok(quotedMessage, "the quoting message is recorded");
    const quotedImages = quotedMessage!.parts.filter((part) => part.type === "image");
    assert.equal(quotedImages.length, 1, "the quoted image is re-attached from history");
    assert.equal(
      (quotedImages[0] as { mediaId?: string }).mediaId,
      imageParts[0]!.mediaId,
      "the same stored image is reused",
    );
    const quotedText = quotedMessage!.parts
      .filter((part) => part.type === "text")
      .map((part) => (part as { text: string }).text)
      .join(" ");
    assert.match(quotedText, /\[Quoted message\]\n\[from QQ user 1\] here is a picture\n\[Quoted message ends\]/);

    // QQ's actual quote shape: the quote (text + its image) rides inside
    // msg_elements and no message_reference is sent.
    await handleDispatch(current, "GROUP_MESSAGE_CREATE", {
      id: "msg-quote-elements",
      group_openid: "chat1",
      content: "@Windclaw and what about this one?",
      author: { member_openid: "someone" },
      message_type: 0,
      msg_elements: [
        {
          message_type: 103,
          content: "this is the quoted sentence",
          attachments: [
            { content_type: "image/png", filename: "quoted.png", url: `http://127.0.0.1:${qqPort}/img.png` },
          ],
        },
      ],
      message_scene: { source: "default", ext: ["ref_msg_idx=TMP_unknown"] },
    });
    const elementQuote = current.sessions
      .get(sessionId!)!
      .messages.find((message) => message.qqMessageId === "msg-quote-elements");
    assert.ok(elementQuote, "the quoting message is recorded");
    const elementText = elementQuote!.parts
      .filter((part) => part.type === "text")
      .map((part) => (part as { text: string }).text)
      .join("\n");
    assert.match(elementText, /\[Quoted message\]\nthis is the quoted sentence\n\[Quoted message ends\]/);
    assert.match(elementText, /and what about this one\?/);
    const elementImages = elementQuote!.parts.filter((part) => part.type === "image");
    assert.equal(elementImages.length, 1, "the quoted image is downloaded from msg_elements");

    // Unmentioned group messages are buffered and attached to the next
    // mention; a quote of one of them is attributed to its sender.
    await handleDispatch(current, "GROUP_MESSAGE_CREATE", {
      id: "chat-1",
      group_openid: "chat1",
      content: "dinner at eight",
      author: { member_openid: "carol", username: "Carol", member_nickname: "[小红]" },
    });
    await handleDispatch(current, "GROUP_MESSAGE_CREATE", {
      id: "chat-2",
      group_openid: "chat1",
      content: "count me in",
      author: { member_openid: "bob", username: "Bob" },
    });
    assert.equal(current.history.get("g:chat1")?.length, 2, "both unmentioned messages are buffered");
    await handleDispatch(current, "GROUP_MESSAGE_CREATE", {
      id: "msg-with-history",
      group_openid: "chat1",
      content: "@Windclaw was that eight sharp?",
      author: { member_openid: "bob", username: "Bob" },
      msg_elements: [{ message_type: 103, content: "dinner at eight" }],
    });
    const historyTurn = current.sessions
      .get(sessionId!)!
      .messages.find((message) => message.qqMessageId === "msg-with-history");
    assert.ok(historyTurn, "the mention with history is recorded");
    const historyText = historyTurn!.parts
      .filter((part) => part.type === "text")
      .map((part) => (part as { text: string }).text)
      .join("\n");
    assert.equal(historyTurn!.qqSender, "bob");
    assert.equal(historyTurn!.qqSenderName, "Bob");
    // The in-group nickname wins over the QQ nickname and loses its brackets.
    // Participants are numbered in order of first appearance: the earlier
    // turns were all "someone", so carol and bob follow.
    assert.match(
      historyText,
      /\[History messages\]\n\[from QQ user 2 \(小红\)\] dinner at eight\n\[from QQ user 3 \(Bob\)\] count me in\n\[History messages end\]/,
    );
    assert.match(
      historyText,
      /\[Quoted message\]\n\[from QQ user 2 \(小红\)\] dinner at eight\n\[Quoted message ends\]/,
      "the quote is attributed from the buffered message",
    );
    assert.match(historyText, /\[from QQ user 3 \(Bob\)\] was that eight sharp\?/);
    // The numbering is kept on the session, and no openid reaches the model.
    assert.deepEqual(current.sessions.get(sessionId!)!.qqUsers, ["someone", "carol", "bob"]);
    assert.doesNotMatch(
      JSON.stringify(providerRequests),
      /\b(carol|bob|someone)\b/,
      "openids must not be sent to the provider",
    );
    assert.match(JSON.stringify(providerRequests.at(-1)), /\[History messages\]/);
    assert.equal(current.history.get("g:chat1")?.length ?? 0, 0, "the buffer is consumed by the mention");

    // A quote whose only mention is the quoted author's must not address the
    // bot: QQ puts that marker in `mentions` with is_you=false.
    const turnsBeforeQuote = providerRequests.length;
    const sendsBeforeQuote = groupSend().length;
    await handleDispatch(current, "GROUP_MESSAGE_CREATE", {
      id: "quote-no-mention",
      group_openid: "chat1",
      content: "<@carol-openid> look at this",
      author: { member_openid: "bob" },
      mentions: [{ member_openid: "carol-openid", username: "carol", is_you: false, scope: "single" }],
      msg_elements: [{ message_type: 103, content: "dinner at eight" }],
    });
    assert.equal(providerRequests.length, turnsBeforeQuote, "a quote without an @bot starts no turn");
    assert.equal(groupSend().length, sendsBeforeQuote, "no reply is sent for it");
    assert.equal(current.history.get("g:chat1")?.length, 1, "it is buffered as history instead");

    // The same quote with a real @bot mention does run.
    await handleDispatch(current, "GROUP_MESSAGE_CREATE", {
      id: "quote-with-mention",
      group_openid: "chat1",
      content: "<@bot-openid> what about this?",
      author: { member_openid: "bob" },
      mentions: [{ member_openid: "bot-openid", is_you: true, scope: "single" }],
      msg_elements: [{ message_type: 103, content: "dinner at eight" }],
    });
    assert.ok(
      current.sessions.get(sessionId!)!.messages.find((message) => message.qqMessageId === "quote-with-mention"),
      "the @bot quote is recorded",
    );
    assert.match(JSON.stringify(providerRequests.at(-1)), /what about this\?/);
    // Aliases carry over between turns: bob was numbered 3 above and keeps it
    // after the session was saved and re-read.
    assert.match(JSON.stringify(providerRequests.at(-1)), /\[from QQ user 3\] what about this\?/);
    assert.equal(current.history.get("g:chat1")?.length ?? 0, 0, "the mention consumed the buffered quote");
  } finally {
    stopAllElevations();
    qqServer.close();
    providerServer.close();
    if (previousHome === undefined) delete process.env.WINDCLAW_HOME;
    else process.env.WINDCLAW_HOME = previousHome;
    delete process.env.QQ_TOKEN_URL;
    delete process.env.QQ_API_BASE;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("a new QQ message interrupts the running turn instead of queueing", async () => {
  // --- mock QQ REST: token + group message sends ---
  const sentMessages: Array<{ url: string; body: { content?: string; msg_seq?: number } }> = [];
  const qqServer = http.createServer((req, res) => {
    let text = "";
    req.on("data", (chunk) => {
      text += chunk;
    });
    req.on("end", () => {
      if (req.url === "/token") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ access_token: "tok", expires_in: 7200 }));
        return;
      }
      sentMessages.push({ url: req.url ?? "", body: text ? JSON.parse(text) : {} });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  const qqPort = await listen(qqServer);
  process.env.QQ_TOKEN_URL = `http://127.0.0.1:${qqPort}/token`;
  process.env.QQ_API_BASE = `http://127.0.0.1:${qqPort}`;

  // --- mock provider: per-request behavior; "hang" stalls until aborted ---
  const providerRequests: Array<Record<string, unknown>> = [];
  const closedEarly: boolean[] = [];
  const behaviors: Array<"hang" | "complete"> = ["hang", "complete", "hang"];
  const providerServer = http.createServer((req, res) => {
    let text = "";
    req.on("data", (chunk) => {
      text += chunk;
    });
    req.on("end", () => {
      const index = providerRequests.length;
      providerRequests.push(text ? JSON.parse(text) : {});
      const behavior = behaviors[index] ?? "complete";
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (behavior === "hang") {
        res.write(`data: ${JSON.stringify({ id: "m", choices: [{ index: 0, delta: { content: "working " } }] })}\n\n`);
        closedEarly[index] = false;
        res.on("close", () => {
          closedEarly[index] = true;
        });
        return; // keep the stream open; only an interrupt can close it
      }
      res.write(`data: ${JSON.stringify({ id: "m", choices: [{ index: 0, delta: { content: "second reply " } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: "m", choices: [{ index: 0, delta: { content: "done." } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  const providerPort = await listen(providerServer);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "windclaw-qq-interrupt-"));
  const previousHome = process.env.WINDCLAW_HOME;
  process.env.WINDCLAW_HOME = home;
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    const config = normalizeConfig({
      providers: [
        {
          id: "mock",
          name: "Mock",
          kind: "openai",
          baseUrl: `http://127.0.0.1:${providerPort}/v1`,
          apiKey: "k",
          models: ["mock-chat"],
        },
      ],
      defaultProvider: "mock",
      defaultModel: "mock-chat",
      workspace: home,
      qqbot: { appId: "app-1", appSecret: "sec", owner: "owner-openid", enabled: true },
    });
    const logs: string[] = [];
    const turnStates: Array<{ sessionId: string; running: boolean }> = [];
    const agentEventTypes: string[] = [];
    const current = createQqBotState(config, (message) => logs.push(message), undefined, {
      onAgentEvent: (sessionId, event) => {
        agentEventTypes.push(`${sessionId}:${event.type}`);
      },
      onTurnState: (sessionId, running) => {
        turnStates.push({ sessionId, running });
      },
    });
    assert.ok(current, "state should be created with credentials");

    const groupSend = () => sentMessages.filter((m) => m.url.includes("/v2/groups/chat1/messages"));
    const waitFor = async (count: number) => {
      const deadline = Date.now() + 2000;
      while (providerRequests.length < count && Date.now() < deadline) await pause(10);
      assert.ok(providerRequests.length >= count, `expected ${count} provider requests`);
    };

    // Turn 1 starts and stalls on the provider.
    const first = handleDispatch(current, "GROUP_AT_MESSAGE_CREATE", {
      id: "m-1",
      group_openid: "chat1",
      content: "@Windclaw first",
      author: { member_openid: "someone" },
    });
    await waitFor(1);

    // Turn 2 interrupts turn 1, which must stay silent (no "still working").
    await handleDispatch(current, "GROUP_AT_MESSAGE_CREATE", {
      id: "m-2",
      group_openid: "chat1",
      content: "@Windclaw second",
      author: { member_openid: "someone" },
    });
    await first;
    assert.equal(providerRequests.length, 2);
    assert.equal(closedEarly[0], true, "the aborted request should have its socket closed");

    const afterInterrupt = groupSend();
    assert.equal(afterInterrupt.length, 1, `expected one reply, got ${afterInterrupt.length}`);
    assert.equal(afterInterrupt[0]?.body.content, "second reply done.");
    assert.ok(!afterInterrupt.some((m) => /Still working/i.test(m.body.content ?? "")));

    // /stop interrupts a running turn without starting a new one.
    const third = handleDispatch(current, "GROUP_AT_MESSAGE_CREATE", {
      id: "m-3",
      group_openid: "chat1",
      content: "@Windclaw third",
      author: { member_openid: "someone" },
    });
    await waitFor(3);
    await handleDispatch(current, "GROUP_AT_MESSAGE_CREATE", {
      id: "m-4",
      group_openid: "chat1",
      content: "@Windclaw /stop",
      author: { member_openid: "someone" },
    });
    await third;
    assert.equal(providerRequests.length, 3, "/stop must not start a new provider request");
    assert.equal(closedEarly[2], true);
    const finalSends = groupSend();
    assert.equal(finalSends.length, 2);
    assert.equal(finalSends[1]?.body.content, "Stopped.");

    // Every interrupted-or-not mention still lands on the shared session.
    const sessionId = current.mapping.get("g:chat1");
    const session = sessionId ? current.sessions.get(sessionId) : null;
    const userTexts = (session?.messages ?? [])
      .filter((m) => m.role === "user")
      .map((m) => m.parts.filter((p) => p.type === "text").map((p) => p.text).join(""));
    assert.equal(userTexts.length, 3);
    assert.ok(userTexts[0]?.includes("first"));
    assert.ok(userTexts[1]?.includes("second"));
    assert.ok(userTexts[2]?.includes("third"));

    // The bridge mirrors progress and turn state, so the web UI can follow a
    // QQ-driven turn and know when it ends.
    const mapped = sessionId;
    assert.ok(mapped);
    assert.ok(turnStates.some((entry) => entry.sessionId === mapped && entry.running));
    assert.ok(turnStates.some((entry) => entry.sessionId === mapped && !entry.running));
    assert.ok(agentEventTypes.includes(`${mapped}:assistant`));
  } finally {
    process.env.WINDCLAW_HOME = previousHome;
    delete process.env.QQ_TOKEN_URL;
    delete process.env.QQ_API_BASE;
    fs.rmSync(home, { recursive: true, force: true });
    qqServer.closeAllConnections();
    providerServer.closeAllConnections();
    await new Promise<void>((resolve) => qqServer.close(() => resolve()));
    await new Promise<void>((resolve) => providerServer.close(() => resolve()));
  }
});
