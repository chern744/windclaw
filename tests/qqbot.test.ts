/**
 * Unit tests for the QQ bot integration: token management against a mock
 * endpoint, pure helpers (mention stripping, reply chunking, path scan), the
 * chat→session mapping file, the gateway frame state machine, and the
 * elevation registry.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { normalizeConfig } from "../src/config.ts";
import { stopAllBackgroundJobs } from "../src/background.ts";
import {
  ChatSessionMap,
  QqGateway,
  QqTokenManager,
  botAddressed,
  chunkReply,
  composeMessageText,
  createQqBotState,
  extractAttachments,
  extractEmbeddedImages,
  extractMessageText,
  extractQuote,
  faceMarkupInfo,
  handleDispatch,
  isVoiceAttachment,
  readMentions,
  renderFaces,
  renderReplyMentions,
  renderMentions,
  safeFileName,
  saveWorkspaceFile,
  senderLabel,
  splitMarkdownReply,
  stripMention,
  uploadQqFile,
} from "../src/qqbot.ts";
import { findOutsideCommandPaths } from "../src/tools.ts";
import { normalizeAgentSettings } from "../src/storage.ts";
import {
  cancelElevationsForSession,
  grantRootForPath,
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

/** The text of a QQ send, whether it went out as markdown or plain text. */
function sentContent(message: { body: { content?: string; markdown?: { content?: string } } }): string {
  return message.body.markdown?.content ?? message.body.content ?? "";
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
    files: [],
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

test("extractMessageText reads forwarded chat records, composeMessageText dedupes", () => {
  // A forwarded chat record (聊天记录, message_type 102): the text lives only in
  // msg_elements, not in `content`.
  const forwarded = {
    message_type: 102,
    content: "",
    msg_elements: [
      {
        message_type: 102,
        msg_elements: [
          { message_type: 0, content: "=== 消息 1 ===\n[消息内容] dinner at eight" },
          { message_type: 0, content: "=== 消息 2 ===\n[消息内容] count me in" },
        ],
      },
    ],
  };
  assert.equal(
    extractMessageText(forwarded),
    "=== 消息 1 ===\n[消息内容] dinner at eight\n=== 消息 2 ===\n[消息内容] count me in",
  );
  assert.equal(composeMessageText("", forwarded), extractMessageText(forwarded));

  // A plain message whose elements merely mirror `content` is not duplicated.
  const mirrored = { content: "hi", msg_elements: [{ message_type: 0, content: "hi" }] };
  assert.equal(composeMessageText("hi", mirrored), "hi");

  // A quote (103) is someone else's text and stays out of the message body.
  const quoting = {
    content: "look",
    msg_elements: [{ message_type: 103, content: "the quoted sentence" }],
  };
  assert.equal(extractMessageText(quoting), "");
  assert.equal(composeMessageText("look", quoting), "look");

  // Own text plus a forwarded record ride together.
  const both = {
    content: "@Windclaw read this",
    msg_elements: [{ message_type: 102, content: "=== 消息 1 ===\n[消息内容] hello" }],
  };
  assert.equal(composeMessageText(stripMention(both.content, "Windclaw"), both), "read this\n=== 消息 1 ===\n[消息内容] hello");
});

test("extractAttachments splits images from files, own and embedded", () => {
  const attachments = extractAttachments({
    attachments: [
      { contentType: "image/png", url: "https://cdn.example/a.png", filename: "a.png" },
      { content_type: "file", url: "https://cdn.example/report.pdf", filename: "report.pdf", size: 2048 },
    ],
    msg_elements: [
      {
        message_type: 102,
        attachments: [
          { content_type: "image/jpeg", url: "https://cdn.example/b.jpg" },
          { content_type: "voice/wav", url: "https://cdn.example/v.wav", filename: "v.wav" },
        ],
      },
    ],
  });
  assert.deepEqual(
    attachments.images.map((image) => image.filename),
    ["a.png", "image"],
  );
  assert.deepEqual(
    attachments.files.map((file) => [file.filename, file.contentType]),
    [
      ["report.pdf", "file"],
      ["v.wav", "voice/wav"],
    ],
  );
  assert.equal(attachments.files[0]!.size, 2048);

  // Voice messages keep QQ's WAV conversion URL and its own ASR text.
  const voice = extractAttachments({
    attachments: [
      {
        content_type: "voice",
        url: "https://cdn.example/v.silk",
        voice_wav_url: "//cdn.example/v.wav",
        asr_refer_text: " 你好呀 ",
        filename: "v.silk",
      },
    ],
  });
  assert.equal(voice.files.length, 1);
  assert.equal(isVoiceAttachment(voice.files[0]!), true);
  assert.equal(isVoiceAttachment({ contentType: "audio/wav" }), true);
  assert.equal(isVoiceAttachment({ contentType: "image/png" }), false);
  assert.equal(voice.files[0]!.voiceWavUrl, "https://cdn.example/v.wav");
  assert.equal(voice.files[0]!.asrText, "你好呀");
});

test("safeFileName strips path parts and device names; saveWorkspaceFile never overwrites", () => {
  assert.equal(safeFileName("booking.pdf"), "booking.pdf");
  assert.equal(safeFileName("../../evil.exe"), "evil.exe");
  assert.equal(safeFileName("a\\b\\c.txt"), "c.txt");
  assert.equal(safeFileName("we:ird*name?.txt"), "we_ird_name_.txt");
  assert.equal(safeFileName("CON"), "_CON");
  assert.equal(safeFileName("..."), "file");
  assert.equal(safeFileName(""), "file");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "windclaw-qq-files-"));
  try {
    assert.equal(saveWorkspaceFile(dir, "report.pdf", Buffer.from("one")), "qq-files/report.pdf");
    assert.equal(saveWorkspaceFile(dir, "report.pdf", Buffer.from("two")), "qq-files/report-1.pdf");
    assert.equal(saveWorkspaceFile(dir, "../../escape.txt", Buffer.from("x")), "qq-files/escape.txt");
    assert.equal(fs.readFileSync(path.join(dir, "qq-files", "report.pdf"), "utf8"), "one");
    assert.equal(fs.readFileSync(path.join(dir, "qq-files", "report-1.pdf"), "utf8"), "two");
    assert.equal(fs.existsSync(path.join(dir, "..", "escape.txt")), false, "nothing escapes the workspace");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("QQ face markup decodes to its [description] form", () => {
  // Real payload shapes: big faces carry their name in ext, tiny ones too.
  const face = (text: string, type = 4, id = "") =>
    `<faceType=${type},faceId="${id}",ext="${Buffer.from(JSON.stringify({ text }), "utf8").toString("base64")}">`;
  assert.equal(renderFaces(face("[诶嘿]")), "[诶嘿]");
  assert.equal(renderFaces(`hello ${face("捂脸", 1, "264")} there`), "hello [捂脸] there");
  // An ext with no text, and a broken ext, still give a short label.
  assert.equal(renderFaces(face("", 6, "0")), "[emoji]");
  assert.equal(renderFaces('<faceType=1,faceId="8",ext="%%%">'), "[emoji #8]");
  assert.equal(renderFaces("plain text"), "plain text");

  // QQ also ships an attachment description markup; it is the `[图片]` label.
  const description = (text: string) =>
    `<attachmentType="image/jpeg",attachmentIndex=0,description="${Buffer.from(JSON.stringify({ text }), "utf8").toString("base64")}">`;
  assert.equal(renderFaces(description("[图片]")), "[图片]");
  assert.equal(renderFaces(`${face("[诶嘿]")} ${description("[图片]")}`), "[诶嘿] [图片]");

  // Emoji-only text (markup, no words) is what marks a message as an emoji.
  assert.deepEqual(faceMarkupInfo(face("[诶嘿]")), { faces: 1, other: false });
  assert.deepEqual(faceMarkupInfo(`${face("[诶嘿]")}${face("[笑]")}`), { faces: 2, other: false });
  assert.deepEqual(faceMarkupInfo(`${face("[诶嘿]")} hi`), { faces: 1, other: true });
  assert.deepEqual(faceMarkupInfo("[图片]"), { faces: 0, other: true });
});

test("the agent's @userN becomes a QQ mention", () => {
  const users = ["openid-a", "openid-b"];
  const names: Record<string, string> = { "openid-a": "Alice", "openid-b": "Bob" };
  const rendered = renderReplyMentions("@user1 hi @user 2 and @user9", users, (id) => names[id] ?? "");
  assert.equal(
    rendered.markdown,
    '<qqbot-at-user id="openid-a" /> hi <qqbot-at-user id="openid-b" /> and @user9',
    "known members become <qqbot-at-user> tags; an unknown number stays as typed",
  );
  assert.equal(rendered.plain, "@Alice hi @Bob and @user9", "plain text names the member");
  assert.deepEqual(renderReplyMentions("no mentions", users, () => "X"), {
    markdown: "no mentions",
    plain: "no mentions",
  });
  // Case-insensitive, and a member with no known name falls back to @userN.
  const nameless = renderReplyMentions("@USER1 there", users);
  assert.equal(nameless.markdown, '<qqbot-at-user id="openid-a" /> there');
  assert.equal(nameless.plain, "@user1 there");
});

test("mentions render as readable labels; only the bot's leading mention is stripped", () => {
  // A leading marker is the bot's own and goes away; markers further inside
  // the text belong to other members and must survive.
  assert.equal(stripMention("<@!bot> hey <@carol> look"), "hey <@carol> look");
  assert.equal(stripMention("hey <@!carol> look"), "hey <@!carol> look");

  const mentions = readMentions({
    mentions: [
      { member_openid: "bot-openid", is_you: true, username: "Windclaw" },
      { member_openid: "carol", username: "Carol", member_nickname: "小红", scope: "single" },
    ],
  });
  assert.deepEqual(mentions, [
    { openid: "bot-openid", name: "Windclaw", isYou: true },
    { openid: "carol", name: "小红", isYou: false },
  ]);

  const aliases: Record<string, string> = { carol: "user 2" };
  const aliasFor = (openid: string) => aliases[openid] ?? "";
  assert.equal(
    renderMentions("<@bot-openid> ask <@carol> about <@ghost>", mentions, aliasFor),
    "@you ask @user 2 (小红) about @someone",
  );
  assert.equal(renderMentions("no markers here", mentions, aliasFor), "no markers here");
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

  // System notices keep their line breaks inside one message.
  assert.deepEqual(chunkReply("first\nsecond"), ["first\nsecond"]);

  // The agent's reply goes out as QQ markdown messages: a blank line starts a
  // new message and a block (list, quote, code) stays together.
  assert.deepEqual(splitMarkdownReply("第一条\n第二条\n\n第三条"), ["第一条\n第二条", "第三条"]);
  assert.deepEqual(splitMarkdownReply("- a\n- b\n\n> quote"), ["- a\n- b", "> quote"]);
  assert.deepEqual(splitMarkdownReply("  spaced  \n \n"), ["spaced"]);
  assert.deepEqual(splitMarkdownReply(""), []);
  assert.deepEqual(splitMarkdownReply("x".repeat(500), 450).map((message) => message.length), [450, 50]);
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

test("findOutsideCommandPaths keeps quoted paths with spaces whole", () => {
  if (process.platform !== "win32") {
    assert.deepEqual(findOutsideCommandPaths("cat '/tmp/my dir/a.txt'", ["/work"]), ["/tmp/my dir/a.txt"]);
    return;
  }
  const roots = ["C:\\work"];
  // A quoted path is one argument. Approving it must ask for the folder the
  // command names — never `C:\Program`, which would be the parent of a
  // truncated token (and `C:\` when `C:\Program` does not exist).
  const quoted = findOutsideCommandPaths('type "C:\\Program Files\\App\\notes.txt"', roots);
  assert.deepEqual(quoted, ["C:\\Program Files\\App\\notes.txt"]);
  assert.equal(grantRootForPath(quoted[0]!), "C:\\Program Files\\App");
  assert.equal(
    grantRootForPath(findOutsideCommandPaths('dir "C:\\Program Files"', roots)[0]!),
    "C:\\Program Files",
  );
  // Single quotes and a whole quoted command string keep the same path.
  assert.deepEqual(
    findOutsideCommandPaths('powershell -Command "Get-ChildItem \'C:\\Program Files\'"', roots),
    ["C:\\Program Files"],
  );
  // Several quoted paths in one command all surface.
  assert.deepEqual(
    findOutsideCommandPaths('copy "C:\\Program Files\\a.txt" "D:\\Other Place\\b.txt"', roots),
    ["C:\\Program Files\\a.txt", "D:\\Other Place\\b.txt"],
  );
  // A quoted path inside the workspace still needs no approval.
  assert.deepEqual(findOutsideCommandPaths('type "C:\\work\\a b.txt"', roots), []);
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
  const sentMessages: Array<{
    url: string;
    body: { content?: string; markdown?: { content?: string }; msg_type?: number; msg_seq?: number };
  }> = [];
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
      // A file attachment download (quoted / attached documents).
      if (req.url === "/booking.pdf" || req.url === "/menu-plain.txt") {
        res.writeHead(200, { "Content-Type": req.url === "/booking.pdf" ? "application/pdf" : "text/plain" });
        res.end(req.url === "/booking.pdf" ? "%PDF-1.4 booking" : "seven o'clock");
        return;
      }
      // A voice message download (QQ's WAV conversion of the clip).
      if (req.url === "/voice.wav") {
        res.writeHead(200, { "Content-Type": "audio/wav" });
        res.end(Buffer.from("RIFF....WAVEfmt "));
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
  const transcribeRequests: string[] = [];
  const providerServer = http.createServer((req, res) => {
    let text = "";
    req.on("data", (chunk) => {
      text += chunk;
    });
    req.on("end", () => {
      // Speech-to-text for QQ voice messages without QQ's own ASR text.
      if ((req.url ?? "").endsWith("/audio/transcriptions")) {
        transcribeRequests.push(text);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ text: "七点见" }));
        return;
      }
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
    // The agent's reply goes out as a QQ markdown message (msg_type 2).
    assert.equal(sends[0]!.body.msg_type, 2);
    assert.equal(sends[0]!.body.markdown?.content, "QQ reply done.");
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
    // GROUP_AT_MESSAGE_CREATE is only ever sent for @-messages, so the event
    // itself counts as addressed even when QQ strips the mention marker.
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

    // --- an unmentioned full-mode message (GROUP_MESSAGE_CREATE) is buffered
    // --- under that event name; the @-message event is answered instead.
    const turnsBeforePlain = providerRequests.length;
    const sendsBeforePlain = groupSend().length;
    await handleDispatch(current, "GROUP_MESSAGE_CREATE", {
      id: "plain-1",
      group_openid: "chat1",
      content: "did anyone book the table?",
      author: { member_openid: "carol", member_nickname: "小红" },
      mentions: [],
    });
    assert.equal(providerRequests.length, turnsBeforePlain, "an unmentioned message starts no turn");
    assert.equal(groupSend().length, sendsBeforePlain, "and sends no reply");
    assert.equal(current.history.get("g:chat1")?.length, 1, "it is buffered as history");

    // A forwarded chat record (聊天记录, message_type 102) carries its text in
    // msg_elements only; it is captured instead of dropped, and its image and
    // file ride along to the next mention.
    await handleDispatch(current, "GROUP_MESSAGE_CREATE", {
      id: "forward-1",
      group_openid: "chat1",
      content: "",
      message_type: 102,
      author: { member_openid: "carol", member_nickname: "小红" },
      mentions: [],
      msg_elements: [
        {
          message_type: 102,
          msg_elements: [
            {
              message_type: 0,
              content: "=== 消息 1 ===\n[消息内容] seven o'clock works",
              attachments: [
                { content_type: "image/png", filename: "menu.png", url: `http://127.0.0.1:${qqPort}/img.png` },
                { content_type: "file", filename: "booking.pdf", url: `http://127.0.0.1:${qqPort}/booking.pdf` },
              ],
            },
          ],
        },
      ],
    });
    assert.equal(current.history.get("g:chat1")?.length, 2, "the forwarded record is buffered with the plain message");

    const mediaBeforeHistory = fs.existsSync(mediaDir) ? fs.readdirSync(mediaDir).length : 0;
    await handleDispatch(current, "GROUP_AT_MESSAGE_CREATE", {
      id: "mention-after-forward",
      group_openid: "chat1",
      content: "@Windclaw what did they say?",
      author: { member_openid: "bob", username: "Bob" },
    });
    const forwardedTurn = current.sessions
      .get(sessionId!)!
      .messages.find((message) => message.qqMessageId === "mention-after-forward");
    assert.ok(forwardedTurn, "the mention after the forwarded record is recorded");
    const forwardedText = forwardedTurn!.parts
      .filter((part) => part.type === "text")
      .map((part) => (part as { text: string }).text)
      .join("\n");
    assert.match(
      forwardedText,
      /\[History messages\]\n\[from QQ user 2 \(小红\)\] did anyone book the table\?\n\[from QQ user 2 \(小红\)\] === 消息 1 ===\n\[消息内容\] seven o'clock works \(image\) \(file: booking\.pdf\)\n\[History messages end\]/,
    );
    // The buffered image is stored and attached to the turn; the file is named.
    const forwardedImages = forwardedTurn!.parts.filter((part) => part.type === "image");
    assert.equal(forwardedImages.length, 1, "the buffered image is attached to the mention's turn");
    assert.ok(fs.readdirSync(mediaDir).length > mediaBeforeHistory, "the buffered image is in the media store");
    // The buffered file is downloaded into the workspace and named by path.
    assert.match(forwardedText, /\(file booking\.pdf \(file\) saved to qq-files\/booking\.pdf\)/);
    const savedBooking = path.join(home, "qq-files", "booking.pdf");
    assert.ok(fs.existsSync(savedBooking), "the file landed in the workspace");
    assert.equal(fs.readFileSync(savedBooking, "utf8"), "%PDF-1.4 booking");
    assert.deepEqual(forwardedTurn!.qqFiles, [{ name: "booking.pdf", path: "qq-files/booking.pdf" }]);
    assert.match(JSON.stringify(providerRequests.at(-1)), /image_url/, "the provider receives the buffered image");
    assert.equal(current.history.get("g:chat1")?.length ?? 0, 0, "the mention consumed the buffer");

    // A later quote of that message points the agent at the file again.
    await handleDispatch(current, "GROUP_AT_MESSAGE_CREATE", {
      id: "quote-saved-file",
      group_openid: "chat1",
      content: "what is in that booking?",
      author: { member_openid: "bob", username: "Bob" },
      message_reference: { message_id: "mention-after-forward" },
    });
    const quoteFileTurn = current.sessions
      .get(sessionId!)!
      .messages.find((message) => message.qqMessageId === "quote-saved-file");
    assert.ok(quoteFileTurn, "the quote of the saved-file message is recorded");
    const quoteFileText = quoteFileTurn!.parts
      .filter((part) => part.type === "text")
      .map((part) => (part as { text: string }).text)
      .join("\n");
    assert.match(quoteFileText, /\(file booking\.pdf from the quoted message is at qq-files\/booking\.pdf\)/);
    // The original file is not downloaded a second time.
    assert.equal(fs.readdirSync(path.join(home, "qq-files")).length, 1, "no duplicate copy of the file");

    // --- a member @-mentioning another member keeps who was addressed: the
    // --- marker becomes a readable `@user N (name)` label in history and in
    // --- the turn, and the openid never reaches the provider.
    await handleDispatch(current, "GROUP_MESSAGE_CREATE", {
      id: "mention-member",
      group_openid: "chat1",
      content: "<@carol> are you coming?",
      author: { member_openid: "bob", username: "Bob" },
      mentions: [{ member_openid: "carol", member_nickname: "小红", is_you: false, scope: "single" }],
    });
    assert.equal(current.history.get("g:chat1")?.length, 1, "the member-mention message is buffered");
    await handleDispatch(current, "GROUP_AT_MESSAGE_CREATE", {
      id: "mention-after-member",
      group_openid: "chat1",
      content: "<@bot-openid> ask <@carol> to bring the menu",
      author: { member_openid: "bob", username: "Bob" },
      mentions: [
        { member_openid: "bot-openid", is_you: true, scope: "single" },
        { member_openid: "carol", member_nickname: "小红", is_you: false, scope: "single" },
      ],
    });
    const memberTurn = current.sessions
      .get(sessionId!)!
      .messages.find((message) => message.qqMessageId === "mention-after-member");
    assert.ok(memberTurn, "the mention after a member-mention is recorded");
    const memberText = memberTurn!.parts
      .filter((part) => part.type === "text")
      .map((part) => (part as { text: string }).text)
      .join("\n");
    assert.match(
      memberText,
      /\[History messages\]\n\[from QQ user 3 \(Bob\)\] @user 2 \(小红\) are you coming\?\n\[History messages end\]/,
    );
    assert.match(
      memberText,
      /\[from QQ user 3 \(Bob\)\] ask @user 2 \(小红\) to bring the menu/,
      "the bot's own leading mention is stripped, carol's is labelled",
    );
    // No openid and no raw marker ever reaches the provider. (Names such as
    // "carol" in the fixtures are display names, not openids.)
    assert.doesNotMatch(
      JSON.stringify(providerRequests),
      /<@|carol-openid|bot-openid/,
      "no openid or raw mention marker reaches the provider",
    );
    // Mention-only members are numbered after the people who spoke.
    assert.deepEqual(current.sessions.get(sessionId!)!.qqUsers, ["someone", "carol", "bob", "carol-openid"]);

    // --- QQ emoji arrive twice: as `<faceType=…,ext="base64">` text and as the
    // --- rendered picture in `attachments`. The agent gets the description,
    // --- not the picture, and never the raw markup.
    const faceMarkup = `<faceType=4,faceId="",ext="${Buffer.from(JSON.stringify({ text: "[CPU烧了]" }), "utf8").toString("base64")}">`;
    const mediaBeforeFace = fs.readdirSync(mediaDir).length;
    await handleDispatch(current, "GROUP_MESSAGE_CREATE", {
      id: "face-1",
      group_openid: "chat1",
      content: faceMarkup,
      author: { member_openid: "carol", member_nickname: "小红" },
      mentions: [],
      attachments: [
        { content_type: "image/png", filename: "emoji.png", url: `http://127.0.0.1:${qqPort}/img.png` },
      ],
    });
    const buffered = current.history.get("g:chat1");
    assert.equal(buffered?.length, 1, "the emoji message is buffered");
    assert.equal(buffered?.[0]?.images.length ?? -1, 0, "the emoji picture is not kept as an image");
    await handleDispatch(current, "GROUP_AT_MESSAGE_CREATE", {
      id: "mention-after-face",
      group_openid: "chat1",
      content: "what did that emoji mean?",
      author: { member_openid: "bob", username: "Bob" },
    });
    const faceTurn = current.sessions
      .get(sessionId!)!
      .messages.find((message) => message.qqMessageId === "mention-after-face");
    assert.ok(faceTurn, "the mention after the emoji is recorded");
    const faceText = faceTurn!.parts
      .filter((part) => part.type === "text")
      .map((part) => (part as { text: string }).text)
      .join("\n");
    assert.match(
      faceText,
      /\[History messages\]\n\[from QQ user 2 \(小红\)\] \[CPU烧了\]\n\[History messages end\]/,
    );
    assert.equal(faceTurn!.parts.filter((part) => part.type === "image").length, 0, "no emoji image is attached");
    assert.equal(fs.readdirSync(mediaDir).length, mediaBeforeFace, "the emoji picture is never downloaded");
    assert.doesNotMatch(JSON.stringify(providerRequests), /faceType=/, "the raw face markup never reaches the provider");

    // A mention that carries an emoji plus a real picture keeps the picture.
    await handleDispatch(current, "GROUP_AT_MESSAGE_CREATE", {
      id: "face-and-photo",
      group_openid: "chat1",
      content: `${faceMarkup} look at this`,
      author: { member_openid: "bob", username: "Bob" },
      attachments: [
        { content_type: "image/png", filename: "photo.png", url: `http://127.0.0.1:${qqPort}/img.png` },
      ],
    });
    const mixedTurn = current.sessions
      .get(sessionId!)!
      .messages.find((message) => message.qqMessageId === "face-and-photo");
    assert.ok(mixedTurn, "the mixed message is recorded");
    const mixedText = mixedTurn!.parts
      .filter((part) => part.type === "text")
      .map((part) => (part as { text: string }).text)
      .join("\n");
    assert.match(mixedText, /\[CPU烧了\] look at this/);
    assert.equal(mixedTurn!.parts.filter((part) => part.type === "image").length, 1, "the real picture is kept");

    // --- a message whose quote carries a file: the file is downloaded into
    // --- the workspace and its path reaches the agent.
    await handleDispatch(current, "GROUP_AT_MESSAGE_CREATE", {
      id: "quote-file",
      group_openid: "chat1",
      content: "read the menu please",
      author: { member_openid: "bob", username: "Bob" },
      msg_elements: [
        {
          message_type: 103,
          content: "here is the menu",
          attachments: [
            {
              content_type: "file",
              filename: "menu-plain.txt",
              url: `http://127.0.0.1:${qqPort}/menu-plain.txt`,
            },
          ],
        },
      ],
    });
    const quoteFileSavedTurn = current.sessions
      .get(sessionId!)!
      .messages.find((message) => message.qqMessageId === "quote-file");
    assert.ok(quoteFileSavedTurn, "the quoting message is recorded");
    const quoteFileSavedText = quoteFileSavedTurn!.parts
      .filter((part) => part.type === "text")
      .map((part) => (part as { text: string }).text)
      .join("\n");
    assert.match(quoteFileSavedText, /\[Quoted message\]\nhere is the menu\n\[Quoted message ends\]/);
    assert.match(quoteFileSavedText, /\(file menu-plain\.txt \(file\) saved to qq-files\/menu-plain\.txt\)/);
    assert.equal(
      fs.readFileSync(path.join(home, "qq-files", "menu-plain.txt"), "utf8"),
      "seven o'clock",
      "the quoted file is in the workspace with its bytes",
    );
    assert.deepEqual(quoteFileSavedTurn!.qqFiles, [{ name: "menu-plain.txt", path: "qq-files/menu-plain.txt" }]);
    assert.match(JSON.stringify(providerRequests.at(-1)), /qq-files\/menu-plain\.txt/);

    // --- voice messages in the chat history are transcribed. QQ sends its own
    // --- ASR text (`asr_refer_text`), so no speech-to-text call is needed.
    await handleDispatch(current, "GROUP_MESSAGE_CREATE", {
      id: "voice-in-history",
      group_openid: "chat1",
      content: "",
      author: { member_openid: "carol", member_nickname: "小红" },
      mentions: [],
      attachments: [
        {
          content_type: "voice",
          url: `http://127.0.0.1:${qqPort}/voice.silk`,
          voice_wav_url: `http://127.0.0.1:${qqPort}/voice.wav`,
          asr_refer_text: "明天八点见",
          filename: "voice.silk",
        },
      ],
    });
    assert.equal(current.history.get("g:chat1")?.length, 1, "the voice message is buffered");
    assert.equal(transcribeRequests.length, 0, "QQ's own ASR text needs no API call");
    await handleDispatch(current, "GROUP_AT_MESSAGE_CREATE", {
      id: "mention-after-voice",
      group_openid: "chat1",
      content: "what did she say?",
      author: { member_openid: "bob", username: "Bob" },
    });
    const voiceTurn = current.sessions
      .get(sessionId!)!
      .messages.find((message) => message.qqMessageId === "mention-after-voice");
    assert.ok(voiceTurn, "the mention after the voice message is recorded");
    const voiceText = voiceTurn!.parts
      .filter((part) => part.type === "text")
      .map((part) => (part as { text: string }).text)
      .join("\n");
    assert.match(voiceText, /\(voice voice\.silk transcribed by QQ: 明天八点见\)/);
    assert.match(JSON.stringify(providerRequests.at(-1)), /transcribed by QQ: 明天八点见/);

    // A voice message without QQ's ASR text falls back to the provider's
    // /audio/transcriptions endpoint (whisper-1 by default).
    await handleDispatch(current, "GROUP_AT_MESSAGE_CREATE", {
      id: "voice-no-asr",
      group_openid: "chat1",
      content: "",
      author: { member_openid: "bob", username: "Bob" },
      attachments: [
        {
          content_type: "voice",
          url: `http://127.0.0.1:${qqPort}/voice.silk`,
          voice_wav_url: `http://127.0.0.1:${qqPort}/voice.wav`,
          filename: "clip.wav",
        },
      ],
    });
    const voiceFallback = current.sessions
      .get(sessionId!)!
      .messages.find((message) => message.qqMessageId === "voice-no-asr");
    assert.ok(voiceFallback, "the voice message without ASR text is answered");
    const voiceFallbackText = voiceFallback!.parts
      .filter((part) => part.type === "text")
      .map((part) => (part as { text: string }).text)
      .join("\n");
    assert.match(voiceFallbackText, /\(voice clip\.wav transcribed: 七点见\)/);
    assert.equal(transcribeRequests.length, 1, "one speech-to-text request was sent");
    assert.match(transcribeRequests[0]!, /name="model"\r\n\r\nwhisper-1/);
    assert.match(transcribeRequests[0]!, /filename="clip\.wav"/);
    assert.equal(fs.existsSync(path.join(home, "qq-files", "clip.wav")), false, "voice clips are transcribed, not saved");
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
  const sentMessages: Array<{
    url: string;
    body: { content?: string; markdown?: { content?: string }; msg_type?: number; msg_seq?: number };
  }> = [];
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
    assert.equal(sentContent(afterInterrupt[0]!), "second reply done.");
    assert.ok(!afterInterrupt.some((m) => /Still working/i.test(sentContent(m))));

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

test("a QQ reply goes out as markdown messages, with a plain text fallback", async () => {
  const sentMessages: Array<{
    url: string;
    body: { content?: string; markdown?: { content?: string }; msg_type?: number; msg_seq?: number };
  }> = [];
  let rejectMarkdown = false;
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
      const body = text ? (JSON.parse(text) as { msg_type?: number }) : {};
      // A bot without markdown permission: QQ answers HTTP 200 with a code.
      if (rejectMarkdown && body.msg_type === 2) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: 304036, message: "markdown is not allowed" }));
        return;
      }
      sentMessages.push({ url: req.url ?? "", body });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  const qqPort = await listen(qqServer);
  process.env.QQ_TOKEN_URL = `http://127.0.0.1:${qqPort}/token`;
  process.env.QQ_API_BASE = `http://127.0.0.1:${qqPort}`;

  // The model answers with markdown, two blocks separated by a blank line.
  const providerServer = http.createServer((req, res) => {
    let text = "";
    req.on("data", (chunk) => {
      text += chunk;
    });
    req.on("end", () => {
      const reply = "## 标题\n- 第一句\n- 第二句\n\n**第三句**";
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ id: "m", choices: [{ index: 0, delta: { content: reply } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  const providerPort = await listen(providerServer);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "windclaw-qq-lines-"));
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
    const current = createQqBotState(config, () => {});
    assert.ok(current);
    const groupSend = () => sentMessages.filter((m) => m.url.includes("/v2/groups/chat1/messages"));

    await handleDispatch(current, "GROUP_AT_MESSAGE_CREATE", {
      id: "m-1",
      group_openid: "chat1",
      content: "@Windclaw say two things",
      author: { member_openid: "someone" },
    });
    const replies = groupSend();
    assert.deepEqual(
      replies.map((m) => m.body.markdown?.content),
      ["## 标题\n- 第一句\n- 第二句", "**第三句**"],
      "each blank-line block is its own markdown message, list kept together",
    );
    assert.deepEqual(replies.map((m) => m.body.msg_type), [2, 2]);
    assert.deepEqual(replies.map((m) => m.body.msg_seq), [1, 2]);
    assert.ok(replies.every((m) => m.body.content === undefined), "no plain content alongside markdown");

    // Without markdown permission the same blocks go out as plain text.
    rejectMarkdown = true;
    sentMessages.length = 0;
    await handleDispatch(current, "GROUP_AT_MESSAGE_CREATE", {
      id: "m-2",
      group_openid: "chat1",
      content: "@Windclaw say it again",
      author: { member_openid: "someone" },
    });
    const fallback = groupSend();
    assert.deepEqual(fallback.map((m) => m.body.msg_type), [0, 0]);
    assert.deepEqual(
      fallback.map((m) => m.body.content),
      ["## 标题\n- 第一句\n- 第二句", "**第三句**"],
      "the plain fallback carries the same text",
    );
    // msg_seq keeps counting per chat across replies (1, 2 then 2, 3).
    assert.deepEqual(fallback.map((m) => m.body.msg_seq), [2, 3]);
  } finally {
    stopAllElevations();
    if (previousHome === undefined) delete process.env.WINDCLAW_HOME;
    else process.env.WINDCLAW_HOME = previousHome;
    delete process.env.QQ_TOKEN_URL;
    delete process.env.QQ_API_BASE;
    fs.rmSync(home, { recursive: true, force: true });
    qqServer.closeAllConnections();
    providerServer.closeAllConnections();
    await new Promise<void>((resolve) => qqServer.close(() => resolve()));
    await new Promise<void>((resolve) => providerServer.close(() => resolve()));
  }
});

test("a group reply @userN becomes a real QQ mention", async () => {
  const sentMessages: Array<{
    url: string;
    body: { content?: string; markdown?: { content?: string }; msg_type?: number };
  }> = [];
  let nextReply = "ok";
  let rejectMarkdown = false;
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
      const body = text ? (JSON.parse(text) as { msg_type?: number }) : {};
      if (rejectMarkdown && body.msg_type === 2) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: 304036, message: "markdown is not allowed" }));
        return;
      }
      sentMessages.push({ url: req.url ?? "", body });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  const qqPort = await listen(qqServer);
  process.env.QQ_TOKEN_URL = `http://127.0.0.1:${qqPort}/token`;
  process.env.QQ_API_BASE = `http://127.0.0.1:${qqPort}`;

  const providerServer = http.createServer((req, res) => {
    let text = "";
    req.on("data", (chunk) => {
      text += chunk;
    });
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ id: "m", choices: [{ index: 0, delta: { content: nextReply } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  const providerPort = await listen(providerServer);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "windclaw-qq-mention-"));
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
    const current = createQqBotState(config, () => {});
    assert.ok(current);
    const groupSend = () => sentMessages.filter((m) => m.url.includes("/v2/groups/chat1/messages"));

    // user 1 is Alice, user 2 is Bob: @user1 / @user 2 reach them by openid.
    nextReply = "@user1 ping";
    await handleDispatch(current, "GROUP_AT_MESSAGE_CREATE", {
      id: "m-1",
      group_openid: "chat1",
      content: "@Windclaw say hi",
      author: { member_openid: "openid-a", username: "Alice" },
    });
    nextReply = "@user 2 got it";
    await handleDispatch(current, "GROUP_AT_MESSAGE_CREATE", {
      id: "m-2",
      group_openid: "chat1",
      content: "@Windclaw and Bob?",
      author: { member_openid: "openid-b", username: "Bob" },
    });
    const mentions = groupSend();
    assert.equal(mentions[0]!.body.msg_type, 2);
    assert.equal(mentions[0]!.body.markdown?.content, '<qqbot-at-user id="openid-a" /> ping');
    assert.equal(mentions[1]!.body.markdown?.content, '<qqbot-at-user id="openid-b" /> got it');

    // The plain text fallback cannot carry a mention tag: it names the member.
    rejectMarkdown = true;
    sentMessages.length = 0;
    nextReply = "@user1 again";
    await handleDispatch(current, "GROUP_AT_MESSAGE_CREATE", {
      id: "m-3",
      group_openid: "chat1",
      content: "@Windclaw once more",
      author: { member_openid: "openid-a", username: "Alice" },
    });
    assert.equal(groupSend()[0]!.body.msg_type, 0);
    assert.equal(groupSend()[0]!.body.content, "@Alice again");
  } finally {
    stopAllElevations();
    if (previousHome === undefined) delete process.env.WINDCLAW_HOME;
    else process.env.WINDCLAW_HOME = previousHome;
    delete process.env.QQ_TOKEN_URL;
    delete process.env.QQ_API_BASE;
    fs.rmSync(home, { recursive: true, force: true });
    qqServer.closeAllConnections();
    providerServer.closeAllConnections();
    await new Promise<void>((resolve) => qqServer.close(() => resolve()));
    await new Promise<void>((resolve) => providerServer.close(() => resolve()));
  }
});

test("the <silent> key, the history limit, and the buffer flush", async () => {
  const sentMessages: Array<{
    url: string;
    body: { content?: string; markdown?: { content?: string }; msg_seq?: number };
  }> = [];
  let nextReply = "ok";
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

  const providerRequests: Array<Record<string, unknown>> = [];
  const providerServer = http.createServer((req, res) => {
    let text = "";
    req.on("data", (chunk) => {
      text += chunk;
    });
    req.on("end", () => {
      providerRequests.push(text ? JSON.parse(text) : {});
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ id: "m", choices: [{ index: 0, delta: { content: nextReply } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  const providerPort = await listen(providerServer);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "windclaw-qq-silent-"));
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
      qqbot: { appId: "app-1", appSecret: "sec", owner: "owner-openid", enabled: true, historyLimit: 2 },
    });
    const current = createQqBotState(config, () => {});
    assert.ok(current);
    const groupSend = () => sentMessages.filter((m) => m.url.includes("/v2/groups/chat1/messages"));
    const lastUserText = () => {
      const body = providerRequests.at(-1) as {
        messages?: Array<{ role: string; content?: unknown }>;
      };
      const users = (body.messages ?? []).filter((m) => m.role === "user");
      const content = users.at(-1)?.content;
      if (Array.isArray(content)) {
        return content.map((part) => String((part as { text?: unknown }).text ?? "")).join("\n");
      }
      return String(content ?? "");
    };

    // Every QQ turn opens with the <silent> reminder, and a <silent> reply
    // ends the turn without sending anything to QQ.
    nextReply = "<silent>";
    await handleDispatch(current, "GROUP_AT_MESSAGE_CREATE", {
      id: "m-1",
      group_openid: "chat1",
      content: "@Windclaw just noting this",
      author: { member_openid: "someone" },
    });
    assert.match(
      lastUserText(),
      /^\(Reply with <silent> alone if you aren't interested in replying\.\)\n/,
      "the silent reminder opens the QQ message",
    );
    assert.equal(groupSend().length, 0, "a <silent> reply sends nothing");
    assert.equal(providerRequests.length, 1, "the turn still ran");

    // Two unmentioned messages fill the buffer (historyLimit: 2) and are
    // pushed to the agent as a turn of their own.
    nextReply = "flushed";
    await handleDispatch(current, "GROUP_MESSAGE_CREATE", {
      id: "u-1",
      group_openid: "chat1",
      content: "first",
      author: { member_openid: "carol", username: "Carol" },
      mentions: [],
    });
    assert.equal(providerRequests.length, 1, "a half-full buffer waits");
    await handleDispatch(current, "GROUP_MESSAGE_CREATE", {
      id: "u-2",
      group_openid: "chat1",
      content: "second",
      author: { member_openid: "carol", username: "Carol" },
      mentions: [],
    });
    assert.equal(providerRequests.length, 2, "the full buffer is pushed to the agent");
    assert.match(
      lastUserText(),
      /\[History messages\]\n\[from QQ user 2 \(Carol\)\] first\n\[from QQ user 2 \(Carol\)\] second\n\[History messages end\]/,
    );
    assert.equal(groupSend().length, 1, "the flush turn's reply goes to the chat");
    assert.equal(sentContent(groupSend()[0]!), "flushed");
    assert.equal(current.history.get("g:chat1")?.length ?? 0, 0, "the flush consumed the buffer");

    // Turning the key off in the chat settings stops the reminder and ignores
    // <silent>.
    const sessionId = current.mapping.get("g:chat1")!;
    const session = current.sessions.get(sessionId)!;
    session.agentSettings = normalizeAgentSettings({ silentTag: false });
    current.sessions.save(session);
    nextReply = "<silent>";
    await handleDispatch(current, "GROUP_AT_MESSAGE_CREATE", {
      id: "m-2",
      group_openid: "chat1",
      content: "@Windclaw are you there?",
      author: { member_openid: "someone" },
    });
    assert.doesNotMatch(lastUserText(), /<silent> alone/, "no reminder when the key is off");
    assert.equal(groupSend().length, 2, "without the key the turn still replies");
    assert.equal(sentContent(groupSend()[1]!), "(no reply)", "the tag itself never reaches QQ");
  } finally {
    stopAllElevations();
    if (previousHome === undefined) delete process.env.WINDCLAW_HOME;
    else process.env.WINDCLAW_HOME = previousHome;
    delete process.env.QQ_TOKEN_URL;
    delete process.env.QQ_API_BASE;
    fs.rmSync(home, { recursive: true, force: true });
    qqServer.closeAllConnections();
    providerServer.closeAllConnections();
    await new Promise<void>((resolve) => qqServer.close(() => resolve()));
    await new Promise<void>((resolve) => providerServer.close(() => resolve()));
  }
});

test("uploadQqFile sends the file in parts and returns its file_info", async () => {
  const calls: Array<{ url: string; auth: string; body: Record<string, unknown> }> = [];
  const puts: Array<{ url: string; auth: string | undefined; bytes: Buffer }> = [];
  let presign = (index: number) => `http://127.0.0.1:1/cos/part${index}`;
  const qqServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      if (req.url === "/token") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ access_token: "tok", expires_in: 7200 }));
        return;
      }
      if (req.method === "PUT") {
        puts.push({ url: req.url ?? "", auth: req.headers.authorization, bytes: raw });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
        return;
      }
      const body = raw.length ? (JSON.parse(raw.toString("utf8")) as Record<string, unknown>) : {};
      calls.push({ url: `${req.method} ${req.url}`, auth: String(req.headers.authorization ?? ""), body });
      res.writeHead(200, { "Content-Type": "application/json" });
      if ((req.url ?? "").endsWith("/upload_prepare")) {
        res.end(
          JSON.stringify({
            upload_id: "up-1",
            block_size: "6",
            parts: [
              { index: 0, presigned_url: presign(0), block_size: "6" },
              { index: 1, presigned_url: presign(1), block_size: "5" },
            ],
          }),
        );
        return;
      }
      if ((req.url ?? "").endsWith("/files")) {
        res.end(JSON.stringify({ file_info: "FILE-INFO-1", file_uuid: "uuid-1", ttl: 300 }));
        return;
      }
      res.end("{}");
    });
  });
  const qqPort = await listen(qqServer);
  presign = (index: number) => `http://127.0.0.1:${qqPort}/cos/part${index}`;
  process.env.QQ_TOKEN_URL = `http://127.0.0.1:${qqPort}/token`;
  process.env.QQ_API_BASE = `http://127.0.0.1:${qqPort}`;
  try {
    const tokenManager = new QqTokenManager("app-1", "sec");
    const bytes = Buffer.from("hello world");
    const fileInfo = await uploadQqFile(tokenManager, { kind: "group", id: "g1" }, "notes.txt", bytes);
    assert.equal(fileInfo, "FILE-INFO-1");

    const prepare = calls.find((call) => call.url === "POST /v2/groups/g1/upload_prepare");
    assert.ok(prepare, "the chunked upload starts with upload_prepare");
    assert.equal(prepare.auth, "QQBot tok");
    assert.equal(prepare.body.file_type, 4);
    assert.equal(prepare.body.file_name, "notes.txt");
    assert.equal(prepare.body.file_size, "11");
    assert.equal(prepare.body.md5, createHash("md5").update(bytes).digest("hex"));
    assert.equal(prepare.body.sha1, createHash("sha1").update(bytes).digest("hex"));
    assert.equal(prepare.body.md5_10m, createHash("md5").update(bytes).digest("hex"));

    // Each part is PUT to its pre-signed object-storage URL, bytes only.
    assert.deepEqual(
      puts.map((put) => put.bytes.toString("utf8")),
      ["hello ", "world"],
    );
    assert.deepEqual(
      puts.map((put) => put.url),
      ["/cos/part0", "/cos/part1"],
    );
    assert.ok(puts.every((put) => put.auth === undefined), "no bot token on the pre-signed PUT");

    const finishes = calls.filter((call) => call.url === "POST /v2/groups/g1/upload_part_finish");
    assert.equal(finishes.length, 2);
    assert.deepEqual(
      finishes.map((call) => call.body.part_index),
      [0, 1],
    );
    assert.deepEqual(
      finishes.map((call) => call.body.block_size),
      ["6", "5"],
    );
    assert.deepEqual(
      finishes.map((call) => call.body.md5),
      [
        createHash("md5").update("hello ").digest("hex"),
        createHash("md5").update("world").digest("hex"),
      ],
    );
    assert.ok(finishes.every((call) => call.body.upload_id === "up-1"));

    const merge = calls.find((call) => call.url === "POST /v2/groups/g1/files");
    assert.ok(merge, "the parts are merged under the file's own name");
    assert.equal(merge.body.file_type, 4);
    assert.equal(merge.body.file_name, "notes.txt");
    assert.equal(merge.body.upload_id, "up-1");
    assert.equal(merge.body.srv_send_msg, false);
  } finally {
    delete process.env.QQ_TOKEN_URL;
    delete process.env.QQ_API_BASE;
    qqServer.closeAllConnections();
    await new Promise<void>((resolve) => qqServer.close(() => resolve()));
  }
});

test("uploadQqFile uses the C2C path, skips parts when QQ has the bytes, and reports errors", async () => {
  const calls: string[] = [];
  let failMerge = true;
  const qqServer = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url === "/token") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ access_token: "tok", expires_in: 7200 }));
        return;
      }
      calls.push(`${req.method} ${req.url}`);
      res.writeHead(200, { "Content-Type": "application/json" });
      if ((req.url ?? "").endsWith("/upload_prepare")) {
        // QQ already holds these bytes: the instant-upload answer has no parts.
        res.end(JSON.stringify({ upload_id: "up-2", block_size: "5", parts: [] }));
        return;
      }
      if ((req.url ?? "").endsWith("/files")) {
        res.end(
          JSON.stringify(
            failMerge
              ? { code: 40093002, message: "超过今天发送文件容量上限" }
              : { file_info: "FILE-INFO-2" },
          ),
        );
        return;
      }
      res.end("{}");
    });
  });
  const qqPort = await listen(qqServer);
  process.env.QQ_TOKEN_URL = `http://127.0.0.1:${qqPort}/token`;
  process.env.QQ_API_BASE = `http://127.0.0.1:${qqPort}`;
  try {
    const tokenManager = new QqTokenManager("app-1", "sec");
    await assert.rejects(
      uploadQqFile(tokenManager, { kind: "c2c", id: "u1" }, "big.zip", Buffer.from("12345")),
      /40093002/,
    );
    assert.deepEqual(calls, ["POST /v2/users/u1/upload_prepare", "POST /v2/users/u1/files"]);

    failMerge = false;
    const fileInfo = await uploadQqFile(
      tokenManager,
      { kind: "c2c", id: "u1" },
      "big.zip",
      Buffer.from("12345"),
    );
    assert.equal(fileInfo, "FILE-INFO-2");

    // An empty file never reaches the network.
    calls.length = 0;
    await assert.rejects(
      uploadQqFile(tokenManager, { kind: "c2c", id: "u1" }, "empty.txt", Buffer.alloc(0)),
      /empty/,
    );
    assert.deepEqual(calls, []);
  } finally {
    delete process.env.QQ_TOKEN_URL;
    delete process.env.QQ_API_BASE;
    qqServer.closeAllConnections();
    await new Promise<void>((resolve) => qqServer.close(() => resolve()));
  }
});

test("send_file in a QQ turn uploads the file and sends it to the chat", async () => {
  const report = "quarter four numbers\n";
  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  const partBytes: Buffer[] = [];
  let qqPort = 0;
  const qqServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      if (req.url === "/token") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ access_token: "tok", expires_in: 7200 }));
        return;
      }
      if (req.method === "PUT") {
        partBytes.push(raw);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
        return;
      }
      const url = req.url ?? "";
      const body = raw.length ? (JSON.parse(raw.toString("utf8")) as Record<string, unknown>) : {};
      res.writeHead(200, { "Content-Type": "application/json" });
      if (url.endsWith("/upload_prepare")) {
        res.end(
          JSON.stringify({
            upload_id: "up-7",
            block_size: String(Buffer.byteLength(report)),
            parts: [
              {
                index: 0,
                presigned_url: `http://127.0.0.1:${qqPort}/cos/part0`,
                block_size: String(Buffer.byteLength(report)),
              },
            ],
          }),
        );
        return;
      }
      if (url.endsWith("/files")) {
        res.end(JSON.stringify({ file_info: "FILE-INFO-7" }));
        return;
      }
      sent.push({ url, body });
      res.end("{}");
    });
  });
  qqPort = await listen(qqServer);
  process.env.QQ_TOKEN_URL = `http://127.0.0.1:${qqPort}/token`;
  process.env.QQ_API_BASE = `http://127.0.0.1:${qqPort}`;

  // The model asks for send_file on the first step, then answers in words.
  const providerRequests: Array<Record<string, unknown>> = [];
  const providerServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        messages?: Array<{ role?: string }>;
      };
      providerRequests.push(body);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const answered = (body.messages ?? []).some((message) => message.role === "tool");
      if (!answered) {
        res.write(
          `data: ${JSON.stringify({
            id: "m",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_send_1",
                      type: "function",
                      function: { name: "send_file", arguments: JSON.stringify({ path: "report.txt" }) },
                    },
                  ],
                },
              },
            ],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.write(
        `data: ${JSON.stringify({ id: "m", choices: [{ index: 0, delta: { content: "Here is the report." } }] })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  const providerPort = await listen(providerServer);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "windclaw-qq-files-"));
  const previousHome = process.env.WINDCLAW_HOME;
  process.env.WINDCLAW_HOME = home;
  try {
    fs.writeFileSync(path.join(home, "report.txt"), report);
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
    assert.ok(current);
    const chatSend = () => sent.filter((m) => m.url.includes("/v2/groups/chat1/messages"));

    await handleDispatch(current, "GROUP_AT_MESSAGE_CREATE", {
      id: "m-file",
      group_openid: "chat1",
      content: "@Windclaw send me the report",
      author: { member_openid: "someone" },
    });

    // The tool uploaded the file's bytes and posted it as a QQ file message.
    assert.deepEqual(
      partBytes.map((bytes) => bytes.toString("utf8")),
      [report],
    );
    const media = chatSend().filter((m) => m.body.msg_type === 7);
    assert.equal(media.length, 1, `expected one file message, got ${media.length}`);
    assert.deepEqual(media[0]!.body.media, { file_info: "FILE-INFO-7" });
    assert.equal(media[0]!.body.msg_id, "m-file");
    assert.equal(media[0]!.body.msg_seq, 1, "the file message is the first reply");

    // The agent's words follow as the next message.
    const texts = chatSend().filter((m) => m.body.msg_type === 2);
    assert.equal(texts.length, 1);
    const markdown = texts[0]!.body.markdown as { content?: string };
    assert.equal(markdown.content, "Here is the report.");
    assert.equal(texts[0]!.body.msg_seq, 2, "the text reply takes the next msg_seq");

    // The session keeps the tool result with its file card, and the stored
    // copy is what the web sidebar shows for this QQ conversation.
    const sessionId = current.mapping.get("g:chat1")!;
    const session = current.sessions.get(sessionId)!;
    const toolMessage = session.messages.find((message) => message.role === "tool");
    const part = toolMessage?.parts.find((item) => item.type === "tool_result") as
      | { content: string; files?: Array<{ id: string; name: string }> }
      | undefined;
    assert.ok(part, "the turn recorded the tool result");
    assert.match(part.content, /uploaded and sent to the chat/);
    assert.equal(part.files?.length, 1);
    assert.equal(part.files![0]!.name, "report.txt");
    assert.equal(fs.readFileSync(path.join(home, "files", part.files![0]!.id), "utf8"), report);

    // The agent was told the upload worked before it wrote its reply.
    const followUp = JSON.stringify(providerRequests.at(-1));
    assert.match(followUp, /uploaded and sent to the chat/);
  } finally {
    stopAllElevations();
    if (previousHome === undefined) delete process.env.WINDCLAW_HOME;
    else process.env.WINDCLAW_HOME = previousHome;
    delete process.env.QQ_TOKEN_URL;
    delete process.env.QQ_API_BASE;
    fs.rmSync(home, { recursive: true, force: true });
    qqServer.closeAllConnections();
    providerServer.closeAllConnections();
    await new Promise<void>((resolve) => qqServer.close(() => resolve()));
    await new Promise<void>((resolve) => providerServer.close(() => resolve()));
  }
});
