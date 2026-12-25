import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { MediaStore } from "../src/storage.ts";
import { answerAsk } from "../src/asks.ts";
import { stopAllBackgroundJobs } from "../src/background.ts";
import {
  createTools,
  findTool,
  MAX_SEND_FILE_BYTES,
  summarizeToolInput,
  type ToolDef,
} from "../src/tools.ts";

interface Fixture {
  root: string;
  workspace: string;
  outside: string;
  media: MediaStore;
  cleanup: () => void;
}

function fixture(): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "windclaw-tools-"));
  const workspace = path.join(root, "workspace");
  const outside = path.join(root, "outside");
  fs.mkdirSync(workspace);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "secret.txt"), "top secret\n");
  return {
    root,
    workspace,
    outside,
    media: new MediaStore(path.join(root, "media")),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function toolsFor(
  fix: Fixture,
  options: Partial<Parameters<typeof createTools>[0]> = {},
): ToolDef[] {
  return createTools({
    workspace: fix.workspace,
    allowWrite: true,
    allowShell: true,
    allowBrowser: false,
    browserHeadless: false,
    shellTimeoutSeconds: 600,
    supportsImages: true,
    search: { backend: "none" },
    media: fix.media,
    ...options,
  });
}

function tool(tools: ToolDef[], name: string): ToolDef {
  const found = findTool(tools, name);
  assert.ok(found, `expected ${name} tool`);
  return found;
}

async function run(
  tools: ToolDef[],
  name: string,
  args: Record<string, unknown>,
): Promise<{ content: string; isError: boolean; summary: string }> {
  const outcome = await tool(tools, name).run(args, { signal: new AbortController().signal });
  return {
    content: outcome.content,
    isError: outcome.isError === true,
    summary: outcome.summary ?? "",
  };
}

const signal = () => ({ signal: new AbortController().signal });

test("read returns file text with a header", async () => {
  const fix = fixture();
  try {
    fs.writeFileSync(path.join(fix.workspace, "hello.txt"), "alpha\nbeta\ngamma\n");
    const outcome = await tool(toolsFor(fix), "read").run({ path: "hello.txt", limit: 2 }, signal());
    assert.match(outcome.content, /<file path="hello.txt" lines="1-2" total="4">/);
    assert.match(outcome.content, /alpha\nbeta/);
    assert.doesNotMatch(outcome.content, /gamma/);
    assert.equal(outcome.summary, "hello.txt · 2 lines");
  } finally {
    fix.cleanup();
  }
});

test("read rejects paths outside the workspace", async () => {
  const fix = fixture();
  try {
    const tools = toolsFor(fix);
    await assert.rejects(
      tool(tools, "read").run({ path: "../outside/secret.txt" }, signal()),
      /outside the workspace/,
    );
    await assert.rejects(
      tool(tools, "read").run({ path: path.join(fix.outside, "secret.txt") }, signal()),
      /outside the workspace/,
    );
    await assert.rejects(
      tool(tools, "read").run({ path: "bad\0name" }, signal()),
      /Invalid path/,
    );
  } finally {
    fix.cleanup();
  }
});

test("read-only mode omits write and edit but can still send files and ask", () => {
  const fix = fixture();
  try {
    const names = toolsFor(fix, { allowWrite: false, allowShell: false }).map((item) => item.name);
    assert.deepEqual(names, ["read", "ls", "grep", "send_file", "ask_user"]);
  } finally {
    fix.cleanup();
  }
});

test("write creates parent directories and refuses .git and outside paths", async () => {
  const fix = fixture();
  try {
    const tools = toolsFor(fix);
    const outcome = await run(tools, "write", {
      path: "nested/deep/note.txt",
      content: "hello\nworld\n",
    });
    assert.equal(outcome.isError, false);
    assert.match(outcome.content, /Created nested\/deep\/note\.txt/);
    assert.equal(
      fs.readFileSync(path.join(fix.workspace, "nested", "deep", "note.txt"), "utf8"),
      "hello\nworld\n",
    );

    await assert.rejects(
      tool(tools, "write").run({ path: ".git/config", content: "x" }, signal()),
      /Refusing to modify files inside \.git/,
    );
    await assert.rejects(
      tool(tools, "write").run({ path: ".GIT/config", content: "x" }, signal()),
      /Refusing to modify files inside \.git/,
    );
    await assert.rejects(
      tool(tools, "write").run({ path: "../escape.txt", content: "x" }, signal()),
      /outside the workspace/,
    );
    await assert.rejects(
      tool(tools, "write").run({ path: "big.txt", content: "x".repeat(2_000_001) }, signal()),
      /larger than 2 MB/,
    );
  } finally {
    fix.cleanup();
  }
});

test("write replaces an existing file", async () => {
  const fix = fixture();
  try {
    fs.writeFileSync(path.join(fix.workspace, "replace.txt"), "old");
    const outcome = await run(toolsFor(fix), "write", { path: "replace.txt", content: "new\n" });
    assert.match(outcome.content, /Rewrote replace\.txt/);
    assert.equal(fs.readFileSync(path.join(fix.workspace, "replace.txt"), "utf8"), "new\n");
  } finally {
    fix.cleanup();
  }
});

test("write keeps its body for display without replaying output", async () => {
  const fix = fixture();
  try {
    const tools = toolsFor(fix);
    const write = tool(tools, "write");
    // The body reaches the UI live, through tool_args previews while the model
    // is still generating it, so the tool itself does not replay it.
    assert.notEqual(write.stream, true);
    const content = `${"line of text\n".repeat(60)}tail`;
    const chunks: string[] = [];
    const outcome = await write.run(
      { path: "streamed.txt", content },
      {
        signal: new AbortController().signal,
        onOutput: (_target, text) => chunks.push(text),
      },
    );
    assert.equal(chunks.length, 0, "write should not emit tool output");
    assert.equal(outcome.display, content, "display body should be kept for the card");
    assert.match(outcome.content, /Created streamed\.txt/);
    // The model-facing content stays a short summary, not the file body.
    assert.ok(!outcome.content.includes("line of text"));
    assert.equal(fs.readFileSync(path.join(fix.workspace, "streamed.txt"), "utf8"), content);

    const edit = tool(tools, "edit");
    assert.notEqual(edit.stream, true);
    fs.writeFileSync(path.join(fix.workspace, "edit-stream.txt"), "alpha beta\n");
    const editChunks: string[] = [];
    const edited = await edit.run(
      { path: "edit-stream.txt", oldString: "alpha", newString: "gamma" },
      {
        signal: new AbortController().signal,
        onOutput: (_target, text) => editChunks.push(text),
      },
    );
    assert.equal(editChunks.length, 0, "edit should not stream");
    assert.equal(edited.display, undefined, "edit should not set a display body");
  } finally {
    fix.cleanup();
  }
});

test("write caps the display body for very large files", async () => {
  const fix = fixture();
  try {
    const content = "x".repeat(70_000);
    const outcome = await tool(toolsFor(fix), "write").run(
      { path: "big.txt", content },
      signal(),
    );
    assert.ok(outcome.display?.startsWith("x".repeat(1_000)));
    assert.ok(outcome.display?.endsWith("\n… [truncated for display]"));
    assert.ok((outcome.display?.length ?? 0) < content.length);
    assert.equal(fs.readFileSync(path.join(fix.workspace, "big.txt"), "utf8").length, content.length);
  } finally {
    fix.cleanup();
  }
});

test("edit requires a unique match unless replaceAll is set", async () => {
  const fix = fixture();
  try {
    fs.writeFileSync(path.join(fix.workspace, "edit.txt"), "one two two three\n");
    const tools = toolsFor(fix);
    await assert.rejects(
      tool(tools, "edit").run(
        { path: "edit.txt", oldString: "two", newString: "2" },
        signal(),
      ),
      /matches 2 places/,
    );

    const outcome = await run(tools, "edit", {
      path: "edit.txt",
      oldString: "two",
      newString: "2",
      replaceAll: true,
    });
    assert.equal(outcome.isError, false);
    assert.match(outcome.content, /Edited edit\.txt \(2 replacements\)/);
    assert.match(outcome.content, /@@ line 1 @@/);
    assert.equal(
      fs.readFileSync(path.join(fix.workspace, "edit.txt"), "utf8"),
      "one 2 2 three\n",
    );
  } finally {
    fix.cleanup();
  }
});

test("edit matches CRLF files with an LF oldString", async () => {
  const fix = fixture();
  try {
    fs.writeFileSync(path.join(fix.workspace, "crlf.txt"), "alpha\r\nbeta\r\n");
    const outcome = await run(toolsFor(fix), "edit", {
      path: "crlf.txt",
      oldString: "alpha\nbeta",
      newString: "alpha\ngamma",
    });
    assert.equal(outcome.isError, false);
    assert.equal(
      fs.readFileSync(path.join(fix.workspace, "crlf.txt"), "utf8"),
      "alpha\r\ngamma\r\n",
    );
  } finally {
    fix.cleanup();
  }
});

test("edit rejects missing files, unchanged text, and empty oldString", async () => {
  const fix = fixture();
  try {
    const tools = toolsFor(fix);
    await assert.rejects(
      tool(tools, "edit").run({ path: "missing.txt", oldString: "a", newString: "b" }, signal()),
      /does not exist/,
    );
    fs.writeFileSync(path.join(fix.workspace, "same.txt"), "same");
    await assert.rejects(
      tool(tools, "edit").run({ path: "same.txt", oldString: "same", newString: "same" }, signal()),
      /identical/,
    );
    await assert.rejects(
      tool(tools, "edit").run({ path: "same.txt", oldString: "", newString: "x" }, signal()),
      /must not be empty/,
    );
  } finally {
    fix.cleanup();
  }
});

test("ls skips heavy directories and reports files", async () => {
  const fix = fixture();
  try {
    fs.mkdirSync(path.join(fix.workspace, "src"));
    fs.writeFileSync(path.join(fix.workspace, "src", "index.ts"), "export {};\n");
    fs.mkdirSync(path.join(fix.workspace, "node_modules"));
    fs.writeFileSync(path.join(fix.workspace, "node_modules", "hidden.js"), "x");
    const outcome = await run(toolsFor(fix), "ls", { path: ".", depth: 2 });
    assert.match(outcome.content, /^\.\/$/m);
    assert.match(outcome.content, /src\//);
    assert.match(outcome.content, /index\.ts/);
    assert.doesNotMatch(outcome.content, /node_modules/);
    assert.match(outcome.content, /1 heavy folder skipped/);
  } finally {
    fix.cleanup();
  }
});

test("grep finds matches with glob filters and literal mode", async () => {
  const fix = fixture();
  try {
    fs.mkdirSync(path.join(fix.workspace, "src"));
    fs.writeFileSync(
      path.join(fix.workspace, "src", "a.ts"),
      "const answer = 42;\n// TODO fix this\n",
    );
    fs.writeFileSync(path.join(fix.workspace, "src", "b.css"), ".answer { color: red; }\n");
    const tools = toolsFor(fix);

    const filtered = await run(tools, "grep", {
      pattern: "answer",
      include: "*.ts",
      ignoreCase: true,
    });
    assert.match(filtered.content, /^src\/a\.ts:1:const answer = 42;$/m);
    assert.doesNotMatch(filtered.content, /b\.css/);
    assert.equal(filtered.summary, "1 match");

    const literal = await run(tools, "grep", { pattern: "TODO fix", literal: true });
    assert.match(literal.content, /src\/a\.ts:2:/);

    await assert.rejects(
      tool(tools, "grep").run({ pattern: "[" }, signal()),
      /Invalid regular expression/,
    );
  } finally {
    fix.cleanup();
  }
});

test("shell runs commands, honors cwd, and reports failures", async () => {
  const fix = fixture();
  try {
    const tools = toolsFor(fix);
    const ok = await run(tools, "shell", {
      command: `"${process.execPath}" -e "console.log('shell-ok')"`,
    });
    assert.equal(ok.isError, false);
    assert.match(ok.content, /shell-ok/);
    assert.match(ok.summary, /^ok · /);

    const unicode = await run(tools, "shell", {
      command: `"${process.execPath}" -e "console.log('你好')"`,
    });
    assert.equal(unicode.isError, false);
    assert.match(unicode.content, /你好/);

    fs.mkdirSync(path.join(fix.workspace, "sub"));
    fs.writeFileSync(path.join(fix.workspace, "sub", "marker.txt"), "x");
    const listed = await run(tools, "shell", {
      command: `"${process.execPath}" -e "console.log(require('fs').readdirSync('.').join(','))"`,
      cwd: "sub",
    });
    assert.equal(listed.isError, false);
    assert.match(listed.content, /marker\.txt/);
    assert.match(listed.content, /# in sub/);

    const failed = await run(tools, "shell", {
      command: `"${process.execPath}" -e "process.exit(3)"`,
    });
    assert.equal(failed.isError, true);
    assert.match(failed.content, /exit 3/);

    await assert.rejects(
      tool(tools, "shell").run({ command: "echo hi", cwd: "../outside" }, signal()),
      /outside the workspace/,
    );
    await assert.rejects(
      tool(tools, "shell").run({ command: "" }, signal()),
      /must not be empty/,
    );
  } finally {
    fix.cleanup();
  }
});

test("shell timeouts terminate the command", async () => {
  const fix = fixture();
  try {
    const outcome = await run(toolsFor(fix), "shell", {
      command: `"${process.execPath}" -e "setTimeout(()=>{}, 5000)"`,
      timeoutSeconds: 1,
    });
    assert.equal(outcome.isError, true);
    assert.match(outcome.content, /Timed out after 1 second/);
    assert.match(outcome.summary, /timeout 1s/);
  } finally {
    fix.cleanup();
  }
});

test("shell uses the configured default timeout", async () => {
  const fix = fixture();
  try {
    const outcome = await run(toolsFor(fix, { shellTimeoutSeconds: 1 }), "shell", {
      command: `"${process.execPath}" -e "setTimeout(()=>{}, 5000)"`,
    });
    assert.equal(outcome.isError, true);
    assert.match(outcome.content, /Timed out after 1 second/);
    assert.match(outcome.summary, /timeout 1s/);
  } finally {
    fix.cleanup();
  }
});

test("background shell jobs report output and exit codes", async () => {
  const fix = fixture();
  try {
    const tools = toolsFor(fix);
    const started = await run(tools, "shell", {
      command: `"${process.execPath}" -e "console.log('bg-out'); console.error('bg-err'); setTimeout(() => process.exit(3), 60)"`,
      background: true,
    });
    assert.equal(started.isError, false);
    assert.match(started.content, /Started background job/);
    const id = /job ([a-f0-9]{16})/.exec(started.content)?.[1];
    assert.ok(id, "the tool should return a job id");

    const status = await run(tools, "shell_status", { id, waitSeconds: 20 });
    assert.match(status.content, /exit 3/);
    assert.match(status.content, /bg-out/);
    assert.match(status.content, /bg-err/);
    assert.ok(status.content.includes(fix.workspace), "status should show the cwd");
    assert.doesNotMatch(status.summary, /running/);

    const again = await run(tools, "shell_status", { id });
    assert.match(again.content, /No new output/);
  } finally {
    stopAllBackgroundJobs();
    fix.cleanup();
  }
});

test("background jobs are workspace-scoped and can be stopped", async () => {
  const fix = fixture();
  try {
    const tools = toolsFor(fix);
    const started = await run(tools, "shell", {
      command: `"${process.execPath}" -e "setTimeout(() => {}, 30000)"`,
      background: true,
    });
    const id = /job ([a-f0-9]{16})/.exec(started.content)?.[1];
    assert.ok(id);

    const list = await run(tools, "shell_status", {});
    assert.match(list.content, new RegExp(id));

    const other = toolsFor(fix, { workspace: fix.outside });
    const denied = await run(other, "shell_status", { id });
    assert.equal(denied.isError, true);
    assert.match(denied.content, /No background job/);
    const deniedStop = await run(other, "shell_stop", { id });
    assert.equal(deniedStop.isError, true);

    const stopped = await run(tools, "shell_stop", { id });
    assert.match(stopped.content, /Stopped background job/);
    const status = await run(tools, "shell_status", { id });
    assert.doesNotMatch(status.content, /: running/);
  } finally {
    stopAllBackgroundJobs();
    fix.cleanup();
  }
});

test("shell is omitted when disabled but available without file writes", () => {
  const fix = fixture();
  try {
    const noShell = toolsFor(fix, { allowShell: false }).map((item) => item.name);
    assert.equal(noShell.includes("shell"), false);
    const readOnlyFiles = toolsFor(fix, { allowWrite: false }).map((item) => item.name);
    assert.equal(readOnlyFiles.includes("shell"), true);
    assert.equal(readOnlyFiles.includes("write"), false);
  } finally {
    fix.cleanup();
  }
});

test("read attaches images as media when vision is supported", async () => {
  const fix = fixture();
  try {
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    fs.writeFileSync(path.join(fix.workspace, "pixel.png"), png);
    const outcome = await tool(toolsFor(fix), "read").run({ path: "pixel.png" }, signal());
    assert.equal(outcome.images?.length, 1);
    assert.equal(outcome.images?.[0]?.mime, "image/png");
    assert.match(outcome.summary ?? "", /pixel\.png · image/);
    assert.equal(fix.media.exists(outcome.images![0]!.mediaId), true);

    const noVision = await tool(toolsFor(fix, { supportsImages: false }), "read").run(
      { path: "pixel.png" },
      signal(),
    );
    assert.equal(noVision.images, undefined);
    assert.match(noVision.content, /without vision support/);
  } finally {
    fix.cleanup();
  }
});

test("summarizeToolInput formats common tool calls", () => {
  assert.equal(summarizeToolInput("read", { path: "src/a.ts" }), "read src/a.ts");
  assert.equal(summarizeToolInput("ls", {}), "ls .");
  assert.equal(summarizeToolInput("grep", { pattern: "foo" }), "grep foo");
  assert.equal(summarizeToolInput("web_search", { query: "news" }), "search “news”");
  assert.equal(summarizeToolInput("fetch_url", { url: "https://x.test" }), "fetch https://x.test");
  assert.equal(summarizeToolInput("shell", { command: "npm test" }), "shell npm test");
  assert.equal(
    summarizeToolInput("shell", { command: "npm run render", background: true }),
    "shell npm run render (background)",
  );
  assert.equal(summarizeToolInput("shell_status", { id: "abc123" }), "shell status abc123");
  assert.equal(summarizeToolInput("shell_status", {}), "background shells");
  assert.equal(summarizeToolInput("shell_stop", { id: "abc123" }), "stop shell abc123");
  assert.equal(summarizeToolInput("ask_user", { question: "Which one?" }), "ask Which one?");
  assert.equal(summarizeToolInput("ask_user", {}), "ask user");
  assert.equal(summarizeToolInput("send_file", { path: "out/report.pdf" }), "send out/report.pdf");
  assert.equal(
    summarizeToolInput("send_file", { path: "notes.txt", name: "Q4 notes.txt" }),
    "send notes.txt as Q4 notes.txt",
  );
  assert.equal(summarizeToolInput("send_file", {}), "send file");
  assert.equal(summarizeToolInput("rename_session", { title: "Fix login" }), "rename “Fix login”");
  assert.equal(summarizeToolInput("rename_session", {}), "rename chat");
  assert.equal(summarizeToolInput("mystery", null), "mystery");
});

test("rename_session is available only with a host callback", async () => {
  const fix = fixture();
  try {
    assert.equal(findTool(toolsFor(fix), "rename_session"), undefined);
    const titles: string[] = [];
    const tools = toolsFor(fix, {
      renameSession: (title) => {
        titles.push(title);
        return title.toUpperCase();
      },
    });
    const outcome = await run(tools, "rename_session", { title: "  fix login flow  " });
    assert.equal(outcome.isError, false);
    assert.equal(outcome.summary, "FIX LOGIN FLOW");
    assert.match(outcome.content, /Conversation renamed to "FIX LOGIN FLOW"/);
    assert.deepEqual(titles, ["fix login flow"]);
    await assert.rejects(
      tool(tools, "rename_session").run({ title: "   " }, signal()),
      /must not be empty/,
    );
  } finally {
    fix.cleanup();
  }
});

test("browser tools follow the allowBrowser gate", () => {
  const fix = fixture();
  try {
    const enabled = toolsFor(fix, { allowBrowser: true, browserHeadless: false });
    const disabled = toolsFor(fix, { allowBrowser: false });
    const names = (tools: ToolDef[]) => tools.map((tool) => tool.name);
    for (const name of [
      "browser_navigate",
      "browser_snapshot",
      "browser_click",
      "browser_type",
      "browser_key",
      "browser_screenshot",
      "browser_evaluate",
    ]) {
      assert.ok(names(enabled).includes(name), `expected ${name} when allowBrowser is on`);
      assert.ok(!names(disabled).includes(name), `expected no ${name} when allowBrowser is off`);
    }
  } finally {
    fix.cleanup();
  }
});

test("summarizeToolInput formats browser tool calls", () => {
  assert.equal(
    summarizeToolInput("browser_navigate", { url: "https://example.test/page" }),
    "open https://example.test/page",
  );
  assert.equal(summarizeToolInput("browser_snapshot", {}), "read page");
  assert.equal(summarizeToolInput("browser_click", { ref: 4 }), "click [4]");
  assert.equal(
    summarizeToolInput("browser_type", { ref: 2, text: "hello world", submit: true }),
    'type "hello world" → [2] + Enter',
  );
  assert.equal(summarizeToolInput("browser_key", { key: "Escape" }), "key Escape");
  assert.equal(summarizeToolInput("browser_screenshot", {}), "screenshot");
  assert.equal(summarizeToolInput("browser_screenshot", { fullPage: true }), "screenshot full page");
  assert.equal(
    summarizeToolInput("browser_evaluate", { expression: "document.title" }),
    "eval document.title",
  );
});

test("ask_user waits for the user's reply and reports it", async () => {
  const fix = fixture();
  try {
    const ask = tool(toolsFor(fix), "ask_user");
    const pending = ask.run(
      { question: "Which flavor?", choices: ["Vanilla", "Chocolate"] },
      { signal: new AbortController().signal, callId: "call_ask1" },
    );
    assert.equal(answerAsk("call_ask1", "Vanilla"), true);
    const outcome = await pending;
    assert.equal(outcome.isError, undefined);
    assert.equal(outcome.content, "Vanilla");
    assert.equal(outcome.display, "Vanilla");
    assert.equal(outcome.summary, "answered");
    assert.equal(answerAsk("call_ask1", "again"), false, "the ask is consumed");
  } finally {
    fix.cleanup();
  }
});

test("ask_user stops when the run is aborted and releases the ask", async () => {
  const fix = fixture();
  try {
    const ask = tool(toolsFor(fix), "ask_user");
    const controller = new AbortController();
    const pending = ask.run(
      { question: "Still there?" },
      { signal: controller.signal, callId: "call_ask2" },
    );
    controller.abort();
    const outcome = await pending;
    assert.equal(outcome.isError, true);
    assert.equal(answerAsk("call_ask2", "late"), false, "cancelled asks are removed");
  } finally {
    fix.cleanup();
  }
});

test("ask_user rejects an empty question", async () => {
  const fix = fixture();
  try {
    await assert.rejects(
      tool(toolsFor(fix), "ask_user").run({ question: "   " }, signal()),
      /must not be empty/,
    );
  } finally {
    fix.cleanup();
  }
});

test("send_file keeps a copy and reports it for display, with or without a chat", async () => {
  const fix = fixture();
  try {
    fs.writeFileSync(path.join(fix.workspace, "report.md"), "# Q4\nrevenue up\n");
    const outcome = await tool(toolsFor(fix), "send_file").run({ path: "report.md" }, signal());
    assert.equal(outcome.isError, undefined);
    assert.match(outcome.content, /Sent report\.md \(16 B\) from report\.md/);
    assert.equal(outcome.summary, "report.md · 16 B");
    assert.equal(outcome.files?.length, 1);
    const file = outcome.files![0]!;
    assert.match(file.id, /^[a-f0-9]{32}\.md$/);
    assert.equal(file.name, "report.md");
    assert.equal(file.size, 16);
    assert.equal(file.mime, "text/markdown");
    // The web turn has no chat to upload to, so nothing claims it was sent.
    assert.doesNotMatch(outcome.content, /uploaded/);
    // The copy lives beside the media store and outlives the workspace file.
    const stored = path.join(fix.root, "files", file.id);
    assert.equal(fs.readFileSync(stored, "utf8"), "# Q4\nrevenue up\n");
    fs.rmSync(path.join(fix.workspace, "report.md"));
    assert.equal(fs.readFileSync(stored, "utf8"), "# Q4\nrevenue up\n");
  } finally {
    fix.cleanup();
  }
});

test("send_file takes a display name and hands the bytes to the chat", async () => {
  const fix = fixture();
  try {
    fs.writeFileSync(path.join(fix.workspace, "notes.txt"), "seven\n");
    const delivered: Array<{ name: string; text: string }> = [];
    const tools = toolsFor(fix, {
      deliverFile: async (file, buffer) => {
        delivered.push({ name: file.name, text: buffer.toString("utf8") });
        return { ok: true };
      },
    });
    const outcome = await tool(tools, "send_file").run(
      { path: "notes.txt", name: "Q4 notes.txt" },
      signal(),
    );
    assert.equal(outcome.isError, undefined);
    const file = outcome.files![0]!;
    assert.equal(file.name, "Q4 notes.txt");
    assert.equal(file.mime, "text/plain");
    assert.match(file.id, /\.txt$/);
    assert.match(outcome.content, /Sent Q4 notes\.txt \(6 B\)/);
    assert.match(outcome.content, /uploaded and sent to the chat/);
    assert.deepEqual(delivered, [{ name: "Q4 notes.txt", text: "seven\n" }]);
  } finally {
    fix.cleanup();
  }
});

test("send_file reports a chat upload failure to the agent", async () => {
  const fix = fixture();
  try {
    fs.writeFileSync(path.join(fix.workspace, "big.bin"), "data");
    for (const deliverFile of [
      async () => ({ ok: false, detail: "the daily upload quota is used up" }),
      async () => {
        throw new Error("network down");
      },
    ]) {
      const outcome = await tool(toolsFor(fix, { deliverFile }), "send_file").run(
        { path: "big.bin" },
        signal(),
      );
      assert.equal(outcome.isError, true);
      assert.match(outcome.content, /could not take the file/);
      assert.match(outcome.content, /daily upload quota|network down/);
      // The card is still shown, so the file reaches the user another way.
      assert.equal(outcome.files?.length, 1);
    }
  } finally {
    fix.cleanup();
  }
});

test("send_file rejects folders, empty files, oversized files, and outside paths", async () => {
  const fix = fixture();
  try {
    const send = tool(toolsFor(fix), "send_file");
    await assert.rejects(send.run({ path: "missing.txt" }, signal()), /ENOENT|no such file/i);
    fs.mkdirSync(path.join(fix.workspace, "folder"));
    await assert.rejects(send.run({ path: "folder" }, signal()), /is not a file/);
    fs.writeFileSync(path.join(fix.workspace, "empty.txt"), "");
    await assert.rejects(send.run({ path: "empty.txt" }, signal()), /is empty/);
    fs.writeFileSync(path.join(fix.workspace, "huge.bin"), "");
    fs.truncateSync(path.join(fix.workspace, "huge.bin"), MAX_SEND_FILE_BYTES + 1);
    await assert.rejects(send.run({ path: "huge.bin" }, signal()), /send limit is 50\.0 MB/);
    await assert.rejects(send.run({ path: "../outside/secret.txt" }, signal()), /outside the workspace/);
  } finally {
    fix.cleanup();
  }
});

test("send_file asks before sending a file outside the workspace", async () => {
  const fix = fixture();
  try {
    const requests: string[] = [];
    const tools = toolsFor(fix);
    const outcome = await tool(tools, "send_file").run(
      { path: path.join(fix.outside, "secret.txt") },
      {
        signal: new AbortController().signal,
        onElevation: async (request) => {
          requests.push(request.action);
          return true;
        },
      },
    );
    assert.equal(outcome.files?.length, 1);
    assert.equal(outcome.files![0]!.name, "secret.txt");
    assert.match(requests[0] ?? "", /send a file outside the workspace/);
  } finally {
    fix.cleanup();
  }
});
