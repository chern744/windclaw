import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { MediaStore } from "../src/storage.ts";
import { createTools, findTool, summarizeToolInput, type ToolDef } from "../src/tools.ts";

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

test("read-only mode omits write and edit", () => {
  const fix = fixture();
  try {
    const names = toolsFor(fix, { allowWrite: false }).map((item) => item.name);
    assert.deepEqual(names, ["read", "ls", "grep"]);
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
  assert.equal(summarizeToolInput("mystery", null), "mystery");
});
