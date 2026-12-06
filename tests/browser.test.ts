/**
 * Live end-to-end test for the browser automation tools, driven over CDP with
 * a real Chromium browser in headless mode (no window flashes during tests).
 * Skips when no browser is installed on the machine.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { stopAllBackgroundJobs } from "../src/background.ts";
import {
  assertHttpUrl,
  findBrowserExecutable,
  formatAxSnapshot,
  parseBrowserArgs,
  stopBrowser,
  type AxNodeInput,
} from "../src/browser.ts";
import { createTools, findTool, type ToolDef } from "../src/tools.ts";
import { MediaStore } from "../src/storage.ts";

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve((server.address() as { port: number }).port);
    });
  });
}

const PAGE_HTML = `<!doctype html>
<html>
<head><title>Windclaw browser test</title></head>
<body>
  <h1>Test page</h1>
  <p id="status">idle</p>
  <input id="name" type="text" placeholder="Your name" />
  <button id="go" onclick="document.getElementById('status').textContent = 'Hello, ' + document.getElementById('name').value;">Go</button>
</body>
</html>`;

interface ToolsFixture {
  tools: ToolDef[];
  mediaDir: string;
  root: string;
}

function browserTools(): ToolsFixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "windclaw-browser-"));
  return {
    tools: createTools({
      workspace: root,
      allowWrite: false,
      allowShell: false,
      allowBrowser: true,
      browserHeadless: true,
      shellTimeoutSeconds: 600,
      supportsImages: true,
      search: { backend: "none" },
      media: new MediaStore(path.join(root, "media")),
    }),
    mediaDir: path.join(root, "media"),
    root,
  };
}

async function runTool(
  tools: ToolDef[],
  name: string,
  args: Record<string, unknown>,
): Promise<{ content: string; isError: boolean; summary: string; images?: Array<{ mediaId: string }> }> {
  const found = findTool(tools, name);
  assert.ok(found, `expected ${name} tool`);
  const outcome = await found.run(args, { signal: new AbortController().signal });
  return {
    content: outcome.content,
    isError: outcome.isError === true,
    summary: outcome.summary ?? "",
    images: outcome.images,
  };
}

test("browser tools drive a real page over CDP", async (t) => {
  const executable = findBrowserExecutable();
  if (!executable) {
    t.skip("No Chromium-based browser installed; skipping live browser test.");
    return;
  }

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(PAGE_HTML);
  });
  const port = await listen(server);
  const url = `http://127.0.0.1:${port}/`;
  const fix = browserTools();

  try {
    // Navigate and read the snapshot.
    const nav = await runTool(fix.tools, "browser_navigate", { url });
    assert.equal(nav.isError, false, nav.content);
    assert.match(nav.content, /Test page/);
    assert.match(nav.content, /\[\d+\] textbox/);
    assert.match(nav.content, /\[\d+\] button/);
    assert.equal(nav.summary, "127.0.0.1");

    // Refs from the snapshot: find the textbox and the button.
    const snapshot = await runTool(fix.tools, "browser_snapshot", {});
    const refs: Record<string, number> = {};
    for (const match of snapshot.content.matchAll(/\[(\d+)\] (textbox|button)/g)) {
      const role = match[2] === "textbox" ? "textbox" : "button";
      refs[role] ??= Number(match[1]);
    }
    assert.ok(refs.textbox, "snapshot should expose the input field");
    assert.ok(refs.button, "snapshot should expose the button");

    // Type into the field and click the button.
    const typed = await runTool(fix.tools, "browser_type", {
      ref: refs.textbox,
      text: "Windclaw",
    });
    assert.equal(typed.isError, false, typed.content);
    const clicked = await runTool(fix.tools, "browser_click", { ref: refs.button });
    assert.equal(clicked.isError, false, clicked.content);

    // The click's effect is visible to browser_evaluate.
    const status = await runTool(fix.tools, "browser_evaluate", {
      expression: "document.getElementById('status').textContent",
    });
    assert.equal(status.content.trim(), "Hello, Windclaw");

    // A screenshot is saved through the media store.
    const shot = await runTool(fix.tools, "browser_screenshot", {});
    assert.equal(shot.isError, false, shot.content);
    assert.ok(shot.images?.length === 1, "expected one attached image");
    const saved = fs.readFileSync(path.join(fix.mediaDir, shot.images[0]!.mediaId));
    assert.equal(saved.subarray(1, 4).toString("ascii"), "PNG");

    // Bad URLs are rejected before the browser is touched.
    await assert.rejects(
      runTool(fix.tools, "browser_navigate", { url: "ftp://example.test" }),
      /Only http/,
    );
  } finally {
    stopBrowser();
    stopAllBackgroundJobs();
    fs.rmSync(fix.root, { recursive: true, force: true });
    server.close();
  }
});

test("formatAxSnapshot numbers actionable nodes and keeps text", () => {
  const nodes: AxNodeInput[] = [
    {
      nodeId: "1",
      role: { value: "WebArea" },
      name: { value: "Example" },
      childIds: ["9"],
    },
    // Chromium wraps content in ignored or roleless containers; their
    // subtrees must still be visited.
    { nodeId: "9", ignored: true, childIds: ["2", "10"] },
    { nodeId: "10", role: { value: "none" }, childIds: ["3", "4", "5"] },
    { nodeId: "2", role: { value: "heading" }, name: { value: "Welcome" } },
    {
      nodeId: "3",
      role: { value: "link" },
      name: { value: "Docs" },
      backendDOMNodeId: 41,
    },
    {
      nodeId: "4",
      role: { value: "textbox" },
      name: { value: "Search" },
      value: { value: "windclaw" },
      backendDOMNodeId: 42,
    },
    { nodeId: "5", role: { value: "StaticText" }, name: { value: "Body text" } },
  ];
  const snapshot = formatAxSnapshot(nodes, 5_000);
  assert.match(snapshot.text, /# Welcome/);
  assert.match(snapshot.text, /\[1\] link "Docs"/);
  assert.match(snapshot.text, /\[2\] textbox "Search" value: "windclaw"/);
  assert.match(snapshot.text, /Body text/);
  assert.deepEqual([...snapshot.refs.entries()], [
    [1, 41],
    [2, 42],
  ]);
});

test("assertHttpUrl accepts http and https only", () => {
  assert.equal(assertHttpUrl("https://example.test/x").protocol, "https:");
  assert.equal(assertHttpUrl(" http://localhost:3000/app ").protocol, "http:");
  assert.throws(() => assertHttpUrl("file:///etc/passwd"), /Only http/);
  assert.throws(() => assertHttpUrl("not a url"), /Invalid URL/);
});

test("findBrowserExecutable prefers an explicit browser path", () => {
  // process.execPath stands in for a user-configured Chromium: an explicit
  // path must win over the discovered Edge/Chrome installs.
  assert.equal(findBrowserExecutable(process.execPath), process.execPath);
});

test("parseBrowserArgs splits WINDCLAW_BROWSER_ARGS with quoting", () => {
  assert.deepEqual(parseBrowserArgs(undefined), []);
  assert.deepEqual(parseBrowserArgs(""), []);
  assert.deepEqual(parseBrowserArgs("--no-sandbox --disable-gpu"), [
    "--no-sandbox",
    "--disable-gpu",
  ]);
  assert.deepEqual(parseBrowserArgs('--user-data-dir="/tmp/dir with space"'), [
    "--user-data-dir=/tmp/dir with space",
  ]);
  assert.deepEqual(parseBrowserArgs("  a   'b c'  "), ["a", "b c"]);
});
