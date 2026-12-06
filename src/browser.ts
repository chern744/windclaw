/**
 * Browser automation for the agent, spoken over the Chrome DevTools Protocol
 * (CDP) with no runtime dependencies: a Chromium browser already on the
 * machine is launched with a debugging port, and commands travel over Node's
 * built-in WebSocket client.
 *
 * The session is a process-wide singleton, like the background shell registry:
 * every chat shares one browser window, the profile persists in
 * `~/.windclaw/browser` so logins survive restarts, and the process tree is
 * killed when the server shuts down.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { windclawHome } from "./config.ts";
import { killProcessTree } from "./shell.ts";
import { errorMessage, sleep } from "./util.ts";

const LAUNCH_TIMEOUT_MS = 20_000;
const COMMAND_TIMEOUT_MS = 20_000;
const LOAD_TIMEOUT_MS = 15_000;
const MAX_SNAPSHOT_CHARS_DEFAULT = 12_000;
const MAX_SNAPSHOT_CHARS = 60_000;
const MAX_VALUE_CHARS = 2_000;

/** Roles a model can act on; these are the nodes that get numbered refs. */
const ACTIONABLE_ROLES = new Set([
  "button",
  "checkbox",
  "combobox",
  "link",
  "listbox",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "radio",
  "searchbox",
  "slider",
  "spinbutton",
  "switch",
  "tab",
  "textbox",
  "treeitem",
]);

const KEY_CODES: Record<string, { code: string; vk: number; text?: string }> = {
  Enter: { code: "Enter", vk: 13, text: "\r" },
  Escape: { code: "Escape", vk: 27 },
  Tab: { code: "Tab", vk: 9 },
  Backspace: { code: "Backspace", vk: 8 },
  Delete: { code: "Delete", vk: 46 },
  ArrowLeft: { code: "ArrowLeft", vk: 37 },
  ArrowUp: { code: "ArrowUp", vk: 38 },
  ArrowRight: { code: "ArrowRight", vk: 39 },
  ArrowDown: { code: "ArrowDown", vk: 40 },
  Home: { code: "Home", vk: 36 },
  End: { code: "End", vk: 35 },
  PageUp: { code: "PageUp", vk: 33 },
  PageDown: { code: "PageDown", vk: 34 },
  Space: { code: "Space", vk: 32, text: " " },
};

/* ---------- discovery ---------- */

const BROWSER_CANDIDATES: Partial<Record<NodeJS.Platform, string[]>> = {
  win32: [
    process.env["ProgramFiles(x86)"]
      ? path.join(process.env["ProgramFiles(x86)"]!, "Microsoft/Edge/Application/msedge.exe")
      : "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    process.env["ProgramFiles"]
      ? path.join(process.env["ProgramFiles"]!, "Microsoft/Edge/Application/msedge.exe")
      : "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    process.env["ProgramFiles"]
      ? path.join(process.env["ProgramFiles"]!, "Google/Chrome/Application/chrome.exe")
      : "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "Google/Chrome/Application/chrome.exe")
      : "",
    process.env["ProgramFiles"]
      ? path.join(process.env["ProgramFiles"]!, "BraveSoftware/Brave-Browser/Application/brave.exe")
      : "",
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "BraveSoftware/Brave-Browser/Application/brave.exe")
      : "",
    process.env["ProgramFiles"]
      ? path.join(process.env["ProgramFiles"]!, "Vivaldi/Application/vivaldi.exe")
      : "",
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "Chromium/Application/chrome.exe")
      : "",
  ],
  darwin: [
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/Applications/Vivaldi.app/Contents/MacOS/Vivaldi",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ],
  linux: [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/microsoft-edge",
    "/usr/bin/microsoft-edge-stable",
    "/usr/bin/brave-browser",
    "/usr/bin/vivaldi",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
    // Termux (Android): the prefix is not /usr, and Chromium builds live in
    // the tur repository under the app-private prefix.
    "/data/data/com.termux/files/usr/bin/chromium-browser",
    "/data/data/com.termux/files/usr/bin/chromium",
    "/data/data/com.termux/files/usr/bin/google-chrome",
  ],
};

/**
 * Split the WINDCLAW_BROWSER_ARGS value into launch arguments. Whitespace
 * separates arguments; single or double quotes keep spaces together, even
 * mid-token (`--user-data-dir="/tmp/dir with space"`). This is the escape
 * hatch for environments whose Chromium needs extra flags — for example
 * `--no-sandbox --disable-gpu` on Android/Termux or inside proot.
 */
export function parseBrowserArgs(raw: string | undefined): string[] {
  if (!raw) return [];
  // A token is one or more runs of unquoted characters alternating with
  // quoted segments, so quotes can appear anywhere inside an argument.
  const tokens = raw.match(/(?:[^"'\s]+|"[^"]*"|'[^']*')+/g) ?? [];
  return tokens
    .map((token) =>
      token
        .replace(/"([^"]*)"/g, "$1")
        .replace(/'([^']*)'/g, "$1"),
    )
    .filter((token) => token.length > 0);
}

/**
 * Find a usable Chromium-based browser. An explicit path wins (the
 * WINDCLAW_BROWSER_PATH environment variable), otherwise the standard install
 * locations are checked in order — including the Termux prefix on Android.
 * Returns null when nothing was found.
 */
export function findBrowserExecutable(explicit?: string): string | null {
  const candidates: string[] = [];
  const envPath = explicit?.trim() || process.env.WINDCLAW_BROWSER_PATH?.trim() || "";
  if (envPath) candidates.push(envPath);
  for (const candidate of BROWSER_CANDIDATES[process.platform] ?? []) {
    if (candidate) candidates.push(candidate);
  }
  for (const candidate of candidates) {
    try {
      if (candidate && fs.existsSync(candidate)) return candidate;
    } catch {
      // Unreadable path; try the next candidate.
    }
  }
  return null;
}

/**
 * Only http:// and https:// URLs may be navigated to, matching the fetch_url
 * tool. Local addresses are allowed on purpose: the agent may drive apps it
 * is developing, exactly as it may reach them with shell commands.
 */
export function assertHttpUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid URL: ${rawUrl.trim().slice(0, 200)}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only http:// and https:// URLs can be opened in the browser.");
  }
  return url;
}

/* ---------- accessibility snapshot ---------- */

export interface AxNodeInput {
  nodeId: string;
  backendDOMNodeId?: number;
  ignored?: boolean;
  childIds?: string[];
  role?: { value?: string };
  name?: { value?: string };
  value?: { value?: string };
}

export interface AxSnapshot {
  text: string;
  truncated: boolean;
  refs: Map<number, number>;
}

/**
 * Turn a CDP accessibility tree into the compact numbered text the model
 * reads. Actionable nodes receive `[n]` refs that later click/type calls
 * resolve back to DOM nodes. Pure function so tests can feed it trees
 * directly.
 */
export function formatAxSnapshot(
  nodes: AxNodeInput[],
  maxChars = MAX_SNAPSHOT_CHARS_DEFAULT,
): AxSnapshot {
  const byId = new Map<string, AxNodeInput>();
  for (const node of nodes) byId.set(node.nodeId, node);
  const isChild = new Set<string>();
  for (const node of nodes) for (const childId of node.childIds ?? []) isChild.add(childId);
  const roots = nodes.filter((node) => !isChild.has(node.nodeId));

  const refs = new Map<number, number>();
  let nextRef = 0;
  let truncated = false;
  const lines: string[] = [];
  let used = 0;

  const clean = (value: string | undefined, max = 160): string =>
    (value ?? "").replace(/\s+/g, " ").trim().slice(0, max);

  const walk = (node: AxNodeInput, depth: number): void => {
    if (truncated || lines.length > 600) {
      truncated = true;
      return;
    }
    const role = clean(node.role?.value, 40);
    // Wrapper nodes the renderer marks ignored (or gives no role) are
    // transparent: their children carry the real content, so descend into
    // them at the same depth instead of dropping the subtree.
    if (node.ignored || !role || role === "none") {
      for (const childId of node.childIds ?? []) {
        const child = byId.get(childId);
        if (child) walk(child, depth);
      }
      return;
    }
    if (role === "InlineTextBox" || role === "LineBreak") return;
    const name = clean(node.name?.value, 200);
    const value = clean(node.value?.value, MAX_VALUE_CHARS);

    let line: string;
    let ref = 0;
    if (ACTIONABLE_ROLES.has(role) && node.backendDOMNodeId) {
      ref = ++nextRef;
      refs.set(ref, node.backendDOMNodeId);
      const parts = [`[${ref}] ${role}`];
      if (name) parts.push(JSON.stringify(name));
      if (value && value !== name) parts.push(`value: ${JSON.stringify(value)}`);
      line = parts.join(" ");
    } else if (role === "StaticText" || role === "heading" || role === "text") {
      if (!name) return;
      line = role === "StaticText" || role === "text" ? name : `# ${name}`;
    } else if (role === "generic" || role === "group" || role === "section") {
      // Plain containers only render when they carry accessible text.
      if (!name) {
        for (const childId of node.childIds ?? []) {
          const child = byId.get(childId);
          if (child) walk(child, depth);
        }
        return;
      }
      line = name;
    } else {
      line = name ? `${role} ${JSON.stringify(name)}` : role;
    }

    const indent = "  ".repeat(Math.min(depth, 6));
    const text = `${indent}${line}`;
    if (used + text.length + 1 > maxChars) {
      truncated = true;
      return;
    }
    lines.push(text);
    used += text.length + 1;
    for (const childId of node.childIds ?? []) {
      const child = byId.get(childId);
      if (child) walk(child, depth + 1);
    }
  };

  for (const root of roots) walk(root, 0);
  let text = lines.join("\n");
  if (truncated) text = `${text}\n… [snapshot truncated — use maxChars or browser_evaluate for more]`;
  return { text, truncated, refs };
}

/* ---------- CDP WebSocket ---------- */

/** Shape of a CDP command reply, covering the domains this module uses. */
type CdpResult = {
  result?: { value?: unknown; description?: string; type?: string };
  object?: { type?: string; objectId?: string };
  exceptionDetails?: { exception?: { description?: string; type?: string }; text?: string };
} & Record<string, unknown>;

interface CdpResponse {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { message?: string };
}

class CdpSocket {
  private ws: WebSocket;
  private nextId = 0;
  private pending = new Map<number, { resolve: (value: CdpResult) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private handlers = new Map<string, (params: Record<string, unknown>) => void>();
  closed = false;

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.addEventListener("message", (event) => {
      let parsed: CdpResponse;
      try {
        parsed = JSON.parse(String(event.data)) as CdpResponse;
      } catch {
        return;
      }
      if (parsed.id !== undefined) {
        const entry = this.pending.get(parsed.id);
        if (!entry) return;
        this.pending.delete(parsed.id);
        clearTimeout(entry.timer);
        if (parsed.error?.message) {
          entry.reject(new Error(`Browser command failed: ${parsed.error.message}`));
        } else {
          entry.resolve(parsed.result ?? {});
        }
        return;
      }
      if (parsed.method) {
        this.handlers.get(parsed.method)?.(parsed.params ?? {});
      }
    });
    this.ws.addEventListener("close", (event) => {
      this.closed = true;
      const code = (event as CloseEvent).code;
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`The browser connection closed (code ${code}).`));
      }
      this.pending.clear();
    });
    this.ws.addEventListener("error", () => {
      // The close event rejects pending commands; nothing else to do here.
    });
  }

  ready(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.ws.readyState === WebSocket.OPEN) {
        resolve();
        return;
      }
      if (this.ws.readyState === WebSocket.CLOSED) {
        reject(new Error("Could not connect to the browser debugging socket."));
        return;
      }
      const timer = setTimeout(() => reject(new Error("Timed out connecting to the browser.")), LAUNCH_TIMEOUT_MS);
      this.ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });
      this.ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("Could not connect to the browser debugging socket."));
      });
    });
  }

  on(method: string, handler: (params: Record<string, unknown>) => void): void {
    this.handlers.set(method, handler);
  }

  send(method: string, params: Record<string, unknown> = {}, timeoutMs = COMMAND_TIMEOUT_MS): Promise<CdpResult> {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("The browser is not connected."));
    }
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Browser command ${method} timed out.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(`Browser command ${method} failed: ${errorMessage(error)}`));
      }
    });
  }

  close(): void {
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      // The socket may already be gone.
    }
  }
}

/* ---------- page handle ---------- */

interface TabEntry {
  targetId: string;
  socket: CdpSocket;
  refs: Map<number, number>;
}

export interface PageOverview {
  url: string;
  title: string;
}

class BrowserNotRunningError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BrowserNotRunningError";
  }
}

class BrowserSession {
  private process: ChildProcess | null = null;
  private port = 0;
  private profileDir: string;
  private headless: boolean;
  /** Browser executable chosen in Settings; empty means auto-detect. */
  private executable?: string;
  private tabs = new Map<string, TabEntry>();
  private active: TabEntry | null = null;
  private running = false;
  private browserPid: number | null = null;
  private generation = 0;

  constructor(options: { profileDir: string; headless: boolean; executable?: string }) {
    this.profileDir = options.profileDir;
    this.headless = options.headless;
    this.executable = options.executable?.trim() || undefined;
    this.generation = nextGeneration();
  }

  matches(options: { headless: boolean; executable?: string }): boolean {
    return (
      this.running &&
      this.headless === options.headless &&
      this.executable === (options.executable?.trim() || undefined)
    );
  }

  /** Launch the browser — or adopt one already running on this profile. */
  async launch(): Promise<void> {
    fs.mkdirSync(this.profileDir, { recursive: true });

    // A browser from an earlier run may still be serving this profile (a
    // crashed server, or Windows handing the launch off to an existing
    // instance). Adopt a healthy one; clear out a stale one so two
    // instances never share the profile directory.
    const existing = await this.scanBrowserPids(this.profileDir);
    if (existing.length > 0) {
      const stalePort = readDevToolsPort(this.profileDir);
      if (stalePort && (await endpointAlive(stalePort))) {
        this.port = stalePort;
        this.browserPid = existing[0]!;
        this.running = true;
        return;
      }
      for (const pid of existing) await this.killTree(pid);
      await sleep(300);
    }

    const configured = this.executable || process.env.WINDCLAW_BROWSER_PATH?.trim() || "";
    if (configured && !fs.existsSync(configured)) {
      throw new Error(
        `The configured browser executable was not found: ${configured}. Update the browser path in Settings or WINDCLAW_BROWSER_PATH.`,
      );
    }
    const executable = findBrowserExecutable(configured);
    if (!executable) {
      throw new Error(
        "No Chromium-based browser found for automation. Install Microsoft Edge or Google Chrome, set the browser executable in Settings, or set WINDCLAW_BROWSER_PATH to a browser executable.",
      );
    }
    const args = [
      `--remote-debugging-port=0`,
      `--user-data-dir=${this.profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--hide-crash-restore-bubble",
      "--new-window",
      "--window-size=1440,900",
      ...(this.headless ? ["--headless=new"] : []),
      ...parseBrowserArgs(process.env.WINDCLAW_BROWSER_ARGS),
      "about:blank",
    ];
    let launcherExited = false;
    try {
      this.process = spawn(executable, args, { stdio: "ignore", windowsHide: false });
    } catch (error) {
      throw new Error(`Could not start the browser: ${errorMessage(error)}`);
    }
    this.process.once("exit", () => {
      // A launcher that exits here is normal on Windows: Edge relaunches
      // itself detached and keeps serving the same profile directory.
      launcherExited = true;
      this.disposeTabs();
    });

    const deadline = Date.now() + LAUNCH_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const port = readDevToolsPort(this.profileDir);
      if (port && (await endpointAlive(port))) {
        this.port = port;
        this.browserPid =
          launcherExited || !this.process.pid
            ? (await this.scanBrowserPids(this.profileDir))[0] ?? null
            : this.process.pid;
        if (this.browserPid) {
          this.running = true;
          return;
        }
      }
      await sleep(150);
    }
    await this.stop();
    throw new Error(
      "The browser did not expose a debugging port in time. Check the browser path in Settings (or WINDCLAW_BROWSER_PATH) and that the browser starts on its own.",
    );
  }

  /**
   * Root browser processes whose command line mentions this profile, found
   * via PowerShell so the discovery works even though the spawned launcher
   * process may have exited on Windows.
   */
  private async scanBrowserPids(profileDir: string): Promise<number[]> {
    if (process.platform !== "win32") {
      return this.process?.pid ? [this.process.pid] : [];
    }
    const script =
      `Get-CimInstance Win32_Process | ` +
      `Where-Object { $_.CommandLine -like '*${profileDir.replace(/'/g, "''")}*' ` +
      `-and $_.CommandLine -notlike '*--type=*' } | ` +
      `Select-Object -ExpandProperty ProcessId`;
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const output = await new Promise<string>((resolve) => {
      let stdout = "";
      try {
        const child = spawn("powershell", ["-NoProfile", "-EncodedCommand", encoded], {
          windowsHide: true,
          stdio: ["ignore", "pipe", "ignore"],
        });
        child.stdout?.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
        });
        child.once("close", () => resolve(stdout));
        child.once("error", () => resolve(""));
      } catch {
        resolve("");
      }
    });
    const pids: number[] = [];
    for (const line of output.split(/\r?\n/)) {
      const pid = Number.parseInt(line.trim(), 10);
      if (Number.isInteger(pid) && pid > 0) pids.push(pid);
    }
    return pids;
  }

  /** Kill a browser process and its children by pid. */
  private async killTree(pid: number): Promise<void> {
    if (process.platform === "win32") {
      await new Promise<void>((resolve) => {
        try {
          const killer = spawn("taskkill", ["/pid", String(pid), "/t", "/f"], {
            windowsHide: true,
            stdio: "ignore",
          });
          killer.once("close", () => resolve());
          killer.once("error", () => resolve());
        } catch {
          resolve();
        }
      });
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
      return;
    }
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Not a process group; fall through to the direct kill.
    }
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }

  private disposeTabs(): void {
    for (const tab of this.tabs.values()) tab.socket.close();
    this.tabs.clear();
    this.active = null;
  }

  private async httpJson<T>(pathname: string, method = "GET"): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`http://127.0.0.1:${this.port}${pathname}`, { method });
    } catch {
      // The endpoint is gone: the user closed the window or the process died.
      this.running = false;
      throw new BrowserNotRunningError("The browser is not running.");
    }
    if (!response.ok) {
      throw new Error(`Browser endpoint returned HTTP ${response.status} for ${pathname}.`);
    }
    return (await response.json()) as T;
  }

  private async connectTab(targetId?: string): Promise<TabEntry> {
    if (!this.running) throw new BrowserNotRunningError("The browser is not running.");
    if (this.active && (!targetId || this.active.targetId === targetId) && !this.active.socket.closed) {
      return this.active;
    }
    if (targetId && this.active?.socket.closed) this.active = null;

    let entry = targetId ? this.tabs.get(targetId) : undefined;
    if (entry && entry.socket.closed) {
      this.tabs.delete(targetId!);
      entry = undefined;
    }
    if (!entry) {
      const targets = await this.httpJson<Array<{ id?: string; type?: string; webSocketDebuggerUrl?: string }>>("/json/list");
      const pages = targets.filter((target) => target.type === "page" && target.webSocketDebuggerUrl);
      if (pages.length === 0) throw new Error("The browser has no open page to connect to.");
      const target = targetId ? pages.find((page) => page.id === targetId) : pages[pages.length - 1];
      if (!target?.webSocketDebuggerUrl) throw new Error("The requested browser tab no longer exists.");
      const socket = new CdpSocket(target.webSocketDebuggerUrl);
      await socket.ready();
      await socket.send("Page.enable").catch(() => {});
      // Without this the renderer computes its accessibility tree lazily and
      // getFullAXTree can return just the root node.
      await socket.send("Accessibility.enable").catch(() => {});
      entry = { targetId: target.id!, socket, refs: new Map() };
      this.tabs.set(entry.targetId, entry);
    }
    this.active = entry;
    return entry;
  }

  private async overview(entry: TabEntry): Promise<PageOverview> {
    const result = await entry.socket.send("Runtime.evaluate", {
      expression: "({ url: location.href, title: document.title })",
      returnByValue: true,
    });
    const value = result.result?.value as { url?: unknown; title?: unknown } | undefined;
    return {
      url: typeof value?.url === "string" ? value.url : "",
      title: typeof value?.title === "string" ? value.title : "",
    };
  }

  private async axTree(entry: TabEntry): Promise<AxNodeInput[]> {
    const result = await entry.socket.send("Accessibility.getFullAXTree");
    return (result.nodes as AxNodeInput[] | undefined) ?? [];
  }

  async navigate(url: string, signal: AbortSignal | undefined, newTab: boolean): Promise<{ overview: PageOverview; snapshot: AxSnapshot; loadError: string }> {
    if (newTab) {
      await this.httpJson<unknown>(`/json/new?${encodeURIComponent("about:blank")}`, "PUT");
      this.active = null;
    }
    const entry = await this.connectTab();
    await entry.socket.send("Page.navigate", { url });
    const loadError = await this.waitForLoad(entry, signal);
    const overview = await this.overview(entry);
    const snapshot = await this.snapshotOf(entry, MAX_SNAPSHOT_CHARS_DEFAULT);
    return { overview, snapshot, loadError };
  }

  async snapshot(maxChars: number): Promise<AxSnapshot> {
    const entry = await this.connectTab();
    return await this.snapshotOf(entry, maxChars);
  }

  async click(ref: number): Promise<string> {
    const entry = await this.connectTab();
    return await this.clickOn(entry, ref);
  }

  async type(ref: number, text: string, submit: boolean): Promise<string> {
    const entry = await this.connectTab();
    return await this.typeOn(entry, ref, text, submit);
  }

  async key(key: string): Promise<string> {
    const entry = await this.connectTab();
    return await this.keyOn(entry, key);
  }

  async screenshot(fullPage: boolean): Promise<{ buffer: Buffer; mime: string }> {
    const entry = await this.connectTab();
    return await this.screenshotOn(entry, fullPage);
  }

  async evaluate(expression: string): Promise<string> {
    const entry = await this.connectTab();
    return await this.evaluateOn(entry, expression);
  }

  private async snapshotOf(entry: TabEntry, maxChars: number): Promise<AxSnapshot> {
    // The accessibility tree is computed asynchronously after navigation. An
    // early query returns just the root WebArea plus empty placeholder
    // containers, so poll until the tree carries nodes that render.
    const hasContent = (nodes: AxNodeInput[]): boolean =>
      nodes.some((node) => {
        if (node.ignored) return false;
        const role = node.role?.value;
        if (
          !role ||
          role === "RootWebArea" ||
          role === "none" ||
          role === "InlineTextBox" ||
          role === "LineBreak"
        ) {
          return false;
        }
        const name = (node.name?.value ?? "").trim();
        if (role === "generic" || role === "group" || role === "section") return Boolean(name);
        if (role === "StaticText" || role === "text" || role === "heading") return Boolean(name);
        return true;
      });
    const deadline = Date.now() + 5_000;
    let nodes = await this.axTree(entry);
    while (!hasContent(nodes) && Date.now() < deadline) {
      await sleep(200);
      nodes = await this.axTree(entry);
    }
    const snapshot = formatAxSnapshot(nodes, maxChars);
    entry.refs = snapshot.refs;
    return snapshot;
  }

  private async waitForLoad(entry: TabEntry, signal?: AbortSignal): Promise<string> {
    const deadline = Date.now() + LOAD_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (signal?.aborted) return "Stopped by user.";
      try {
        const state = await entry.socket.send("Runtime.evaluate", {
          expression: "document.readyState",
          returnByValue: true,
        }, 2_000);
        if (state.result?.value === "complete") return "";
      } catch {
        // Navigation tears the execution context down; retry until the new
        // document is ready.
      }
      await sleep(200);
    }
    return `Note: the page was still loading after ${Math.round(LOAD_TIMEOUT_MS / 1000)} seconds.`;
  }

  private async resolveObject(entry: TabEntry, backendNodeId: number): Promise<string | null> {
    const resolved = await entry.socket.send("DOM.resolveNode", { backendNodeId }).catch(() => null);
    const object = resolved?.object as { type?: string; objectId?: string } | undefined;
    return object && object.type === "object" && object.objectId ? object.objectId : null;
  }

  private async callOnNode<T>(
    entry: TabEntry,
    objectId: string,
    declaration: string,
  ): Promise<T | undefined> {
    const result = await entry.socket
      .send("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: declaration,
        returnByValue: true,
        awaitPromise: true,
      })
      .catch(() => null);
    return result?.result?.value as T | undefined;
  }

  private async centerOf(entry: TabEntry, backendNodeId: number): Promise<{ x: number; y: number } | null> {
    const objectId = await this.resolveObject(entry, backendNodeId);
    if (!objectId) return null;
    await this.callOnNode<void>(
      entry,
      objectId,
      "function() { if (this instanceof Element) this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); }",
    );
    await sleep(120);
    const box = await entry.socket.send("DOM.getBoxModel", { backendNodeId }).catch(() => null);
    const content = (box?.model as { content?: number[] } | undefined)?.content;
    if (!content || content.length < 8) return null;
    const xs = content.filter((_, index) => index % 2 === 0);
    const ys = content.filter((_, index) => index % 2 === 1);
    const pageX = (Math.min(...xs) + Math.max(...xs)) / 2;
    const pageY = (Math.min(...ys) + Math.max(...ys)) / 2;
    // Box-model quads are document coordinates; input events are viewport
    // coordinates, so subtract the current scroll offset.
    const scroll = await entry.socket
      .send("Runtime.evaluate", {
        expression: "({ x: window.scrollX, y: window.scrollY })",
        returnByValue: true,
      })
      .catch(() => null);
    const value = scroll?.result?.value as { x?: unknown; y?: unknown } | undefined;
    const scrollX = typeof value?.x === "number" ? value.x : 0;
    const scrollY = typeof value?.y === "number" ? value.y : 0;
    return { x: pageX - scrollX, y: pageY - scrollY };
  }

  private async dispatchClick(entry: TabEntry, point: { x: number; y: number }): Promise<boolean> {
    const viewport = await entry.socket.send("Runtime.evaluate", {
      expression: "({ w: window.innerWidth, h: window.innerHeight })",
      returnByValue: true,
    });
    const size = viewport.result?.value as { w?: unknown; h?: unknown } | undefined;
    const width = typeof size?.w === "number" ? size.w : 0;
    const height = typeof size?.h === "number" ? size.h : 0;
    if (point.x < 0 || point.y < 0 || point.x > width || point.y > height) return false;
    for (const type of ["mousePressed", "mouseReleased"] as const) {
      await entry.socket.send("Input.dispatchMouseEvent", {
        type,
        x: point.x,
        y: point.y,
        button: "left",
        clickCount: 1,
      });
    }
    return true;
  }

  private async clickOn(entry: TabEntry, ref: number): Promise<string> {
    const backendNodeId = entry.refs.get(ref);
    if (!backendNodeId) {
      throw new Error(`Unknown ref ${ref}. Run browser_snapshot to get current refs.`);
    }
    const point = await this.centerOf(entry, backendNodeId);
    let how = "";
    if (point && (await this.dispatchClick(entry, point))) {
      how = "trusted mouse event";
    } else {
      const objectId = await this.resolveObject(entry, backendNodeId);
      if (!objectId) throw new Error(`Element for ref ${ref} is gone. Run browser_snapshot.`);
      await this.callOnNode<void>(entry, objectId, "function() { this.click(); }");
      how = "scripted click";
    }
    await sleep(250);
    const overview = await this.overview(entry);
    return `Clicked ref ${ref} (${how}). Page is now ${overview.title || overview.url || "loading"}.`;
  }

  private async typeOn(entry: TabEntry, ref: number, text: string, submit: boolean): Promise<string> {
    const backendNodeId = entry.refs.get(ref);
    if (!backendNodeId) {
      throw new Error(`Unknown ref ${ref}. Run browser_snapshot to get current refs.`);
    }
    const objectId = await this.resolveObject(entry, backendNodeId);
    if (!objectId) throw new Error(`Element for ref ${ref} is gone. Run browser_snapshot.`);
    // Declarations passed to Runtime.callFunctionOn must be regular functions:
    // CDP binds the element as `this`, which an arrow function would discard.
    await this.callOnNode<void>(
      entry,
      objectId,
      "function() { if (typeof this.focus === 'function') this.focus(); }",
    );
    await entry.socket.send("Input.insertText", { text });
    const actual = await this.callOnNode<string>(
      entry,
      objectId,
      "function() { return String(this.value ?? this.textContent ?? ''); }",
    );
    if (typeof actual === "string" && actual !== text) {
      // Some fields ignore synthetic insertion; set the value directly and
      // fire the events frameworks listen for.
      await entry.socket
        .send("Runtime.callFunctionOn", {
          objectId,
          functionDeclaration:
            "function(value) { const proto = this instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set; setter?.call(this, value); this.dispatchEvent(new Event('input', { bubbles: true })); this.dispatchEvent(new Event('change', { bubbles: true })); }",
          arguments: [{ value: text }],
          returnByValue: true,
        })
        .catch(() => {});
    }
    if (submit) await this.pressKey(entry, "Enter");
    await sleep(200);
    const overview = await this.overview(entry);
    const suffix = submit ? " and pressed Enter" : "";
    return `Typed ${text.length} character${text.length === 1 ? "" : "s"} into ref ${ref}${suffix}. Page is now ${overview.title || overview.url || "loading"}.`;
  }

  private async pressKey(entry: TabEntry, key: string): Promise<void> {
    const name = KEY_CODES[key] ? key : KEY_CODES[key.trim()] ? key.trim() : null;
    if (!name) {
      throw new Error(
        `Unsupported key ${JSON.stringify(key)}. Supported: ${Object.keys(KEY_CODES).join(", ")}.`,
      );
    }
    const spec = KEY_CODES[name]!;
    const base = { key: name, code: spec.code, windowsVirtualKeyCode: spec.vk, nativeVirtualKeyCode: spec.vk };
    await entry.socket.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
    if (spec.text) {
      await entry.socket.send("Input.dispatchKeyEvent", { type: "char", ...base, text: spec.text });
    }
    await entry.socket.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  }

  private async keyOn(entry: TabEntry, key: string): Promise<string> {
    await this.pressKey(entry, key);
    await sleep(150);
    const overview = await this.overview(entry);
    return `Pressed ${key}. Page is now ${overview.title || overview.url || "loading"}.`;
  }

  private async screenshotOn(entry: TabEntry, fullPage: boolean): Promise<{ buffer: Buffer; mime: string }> {
    const params: Record<string, unknown> = fullPage
      ? { format: "jpeg", quality: 80, captureBeyondViewport: true }
      : { format: "png" };
    const result = await entry.socket.send("Page.captureScreenshot", params, 30_000);
    const data = result.data;
    if (typeof data !== "string") throw new Error("The browser returned no screenshot data.");
    return { buffer: Buffer.from(data, "base64"), mime: fullPage ? "image/jpeg" : "image/png" };
  }

  private async evaluateOn(entry: TabEntry, expression: string): Promise<string> {
    const result = await entry.socket.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails as {
        exception?: { description?: string; type?: string };
        text?: string;
      };
      throw new Error(
        `Page evaluation failed: ${detail.exception?.description || detail.text || "unknown error"}`,
      );
    }
    const value = result.result?.value;
    if (value === undefined) {
      const remote = result.result as { type?: string; description?: string } | undefined;
      return remote?.description ?? "undefined";
    }
    if (typeof value === "string") return value;
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return String(value);
    }
  }

  async stop(): Promise<void> {
    this.disposeTabs();
    this.running = false;
    const pid = this.browserPid;
    const launcher = this.process;
    this.browserPid = null;
    this.process = null;
    if (pid) await this.killTree(pid);
    if (launcher) killProcessTree(launcher);
    // Sweep any process still using the profile — but only if no newer
    // session launched in the meantime, or we would kill its browser.
    const generation = this.generation;
    if (pid) {
      await sleep(400);
      if (generation === currentGeneration()) {
        for (const straggler of await this.scanBrowserPids(this.profileDir)) {
          await this.killTree(straggler);
        }
      }
    }
  }
}

/* ---------- process-wide session ---------- */

let session: BrowserSession | null = null;
let launching: Promise<BrowserSession> | null = null;
let generationCounter = 0;

function nextGeneration(): number {
  return ++generationCounter;
}

function currentGeneration(): number {
  return generationCounter;
}

function readDevToolsPort(profileDir: string): number | null {
  try {
    const content = fs.readFileSync(path.join(profileDir, "DevToolsActivePort"), "utf8");
    const port = Number.parseInt(content.split("\n")[0]?.trim() ?? "", 10);
    return Number.isInteger(port) && port > 0 ? port : null;
  } catch {
    return null;
  }
}

async function endpointAlive(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(1_000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export function browserProfileDir(): string {
  return path.join(windclawHome(), "browser");
}

async function getBrowserSession(options: {
  profileDir: string;
  headless: boolean;
  executable?: string;
}): Promise<BrowserSession> {
  const wanted = { headless: options.headless, executable: options.executable };
  for (;;) {
    if (session?.matches(wanted)) return session;
    if (launching) {
      // Another caller is mid-launch; share its outcome. If the launch options
      // changed while it launched, stop it and try again.
      const started = await launching;
      if (started.matches(wanted)) return started;
      await stopBrowser();
      continue;
    }
    await stopBrowser();
    const next = new BrowserSession(options);
    launching = next
      .launch()
      .then(() => {
        session = next;
        return next;
      })
      .finally(() => {
        launching = null;
      });
    return launching;
  }
}

/**
 * Run a command against the shared browser, launching it on first use and
 * relaunching once if the window was closed or crashed.
 */
export async function withBrowser<T>(
  headless: boolean,
  executable: string | undefined,
  action: (session: BrowserSession) => Promise<T>,
): Promise<T> {
  const run = async (): Promise<T> => {
    const current = await getBrowserSession({
      profileDir: browserProfileDir(),
      headless,
      executable,
    });
    return await action(current);
  };
  try {
    return await run();
  } catch (error) {
    if (error instanceof BrowserNotRunningError) {
      return await run();
    }
    throw error;
  }
}

/** Kill the shared browser and forget the session. Safe to call twice. */
export async function stopBrowser(): Promise<void> {
  const inFlight = launching;
  launching = null;
  if (inFlight) {
    // A launch is still in flight; stop the browser it produces once it lands.
    try {
      const started = await inFlight;
      await started.stop();
    } catch {
      // The launch failed; nothing to stop.
    }
  }
  const current = session;
  session = null;
  if (current) await current.stop();
}

export function snapshotMaxChars(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return MAX_SNAPSHOT_CHARS_DEFAULT;
  return Math.min(MAX_SNAPSHOT_CHARS, Math.max(1_000, Math.round(value)));
}
