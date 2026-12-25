import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { FileStore, type MediaStore } from "./storage.ts";
import { fetchReadablePage, runWebSearch } from "./search.ts";
import { runShellCommand } from "./shell.ts";
import { answerAsk, cancelAsk, createAsk } from "./asks.ts";
import {
  backgroundState,
  formatElapsed,
  listBackgroundJobs,
  readBackgroundJob,
  startBackgroundShell,
  stopBackgroundJob,
  waitForBackgroundJob,
} from "./background.ts";
import { assertHttpUrl, snapshotMaxChars, withBrowser } from "./browser.ts";
import { errorMessage, formatBytes, formatCount, isProbablyText, randomId, truncate } from "./util.ts";
import type {
  FileDelivery,
  FileDeliveryResult,
  FileRef,
  ImageRef,
  SearchConfig,
  ToolSpec,
} from "./types.ts";

export interface ToolDeps {
  workspace: string;
  allowWrite: boolean;
  allowShell: boolean;
  allowBrowser: boolean;
  browserHeadless: boolean;
  /** Chromium executable chosen in Settings; empty means auto-detect. */
  browserPath?: string;
  shellTimeoutSeconds: number;
  supportsImages: boolean;
  search: SearchConfig;
  media: MediaStore;
  /**
   * Where files the agent sends are kept so the response can show them and
   * the server can serve the download. Defaults to the `files` folder next to
   * the media store.
   */
  files?: FileStore;
  /**
   * Upload a sent file to the chat surface the turn belongs to (QQ). Absent in
   * web sessions, where the download card is the whole delivery.
   */
  deliverFile?: FileDelivery;
  /** Additional directories a session was granted access to (QQ elevation). */
  extraRoots?: string[];
  /**
   * Rename the current conversation. The host applies its own title cleanup
   * and returns the title that was actually stored.
   */
  renameSession?: (title: string) => string;
}

const SHELL_MAX_TIMEOUT_SECONDS = 3600;

export interface ToolRunContext {
  signal: AbortSignal;
  /** The provider's tool-call id; ask_user routes the user's reply with it. */
  callId?: string;
  /**
   * Ask the user to approve access outside the workspace (the QQ owner via
   * /approve//deny, or the local user via the web elevation card). Resolves
   * true on approval, false on denial or cancellation. When absent, outside
   * paths simply fail.
   */
  onElevation?: (request: { path: string; action: string; callId?: string }) => Promise<boolean>;
  /** Optional streaming sink for long-running tools that produce incremental output. */
  onOutput?: (target: "stdout" | "stderr", text: string) => void;
}

export interface ToolOutcome {
  content: string;
  /** Extra content rendered in the tool card but never sent back to the model. */
  display?: string;
  isError?: boolean;
  summary?: string;
  images?: ImageRef[];
  /** Files sent for display (the `send_file` tool), shown as download cards. */
  files?: FileRef[];
}

export interface ToolDef extends ToolSpec {
  /** When true, the tool emits incremental output that the UI can show live. */
  stream?: boolean;
  run(args: Record<string, unknown>, context: ToolRunContext): Promise<ToolOutcome>;
}

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  ".nuxt",
  ".cache",
  ".parcel-cache",
  ".turbo",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
]);
const MAX_READ_BYTES = 5 * 1024 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_TOOL_CHARS = 60_000;
/** Largest file `send_file` will read, keep, and hand to the chat. */
export const MAX_SEND_FILE_BYTES = 50 * 1024 * 1024;

function isSkippedDir(name: string): boolean {
  return SKIP_DIRS.has(process.platform === "win32" ? name.toLowerCase() : name);
}

function spec(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[] = [],
): ToolSpec {
  const parameters: Record<string, unknown> = {
    type: "object",
    properties,
  };
  if (required.length > 0) parameters.required = required;
  return { name, description, parameters };
}

function stringArg(args: Record<string, unknown>, name: string, fallback?: string): string {
  const value = args[name];
  if (typeof value === "string") return value;
  if (fallback !== undefined) return fallback;
  throw new Error(`Missing required string argument: ${name}`);
}

function numberArg(
  args: Record<string, unknown>,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const value = args[name];
  const numeric = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(numeric)));
}

function booleanArg(args: Record<string, unknown>, name: string, fallback = false): boolean {
  const value = args[name];
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  return fallback;
}

function insideRoot(root: string, target: string): boolean {
  const normalize = (value: string) => (process.platform === "win32" ? value.toLowerCase() : value);
  const base = normalize(path.resolve(root));
  const candidate = normalize(path.resolve(target));
  if (base === candidate) return true;
  return candidate.startsWith(`${base}${path.sep}`);
}

function realIfExists(root: string): string {
  try {
    return fs.realpathSync(root);
  } catch {
    return path.resolve(root);
  }
}

function insideAnyRoot(roots: string[], target: string): boolean {
  return roots.some((root) => insideRoot(root, target));
}

function assertWritablePath(target: string, relative: string): void {
  const parts = relative.split(/[\\/]+/).map((part) => part.toLowerCase());
  if (parts.includes(".git")) {
    throw new Error("Refusing to modify files inside .git.");
  }
  if (fs.existsSync(target)) {
    if (fs.statSync(target).isDirectory()) {
      throw new Error(`${relative} is a directory.`);
    }
  }
}

interface ResolvedPath {
  abs: string;
  relative: string;
  /** False when the resolved path lies outside the workspace and granted roots. */
  inside: boolean;
}

function makeResolver(workspace: string, extraRoots: string[] = []) {
  return (input: string): ResolvedPath => {
    if (!input || input.includes("\0")) throw new Error("Invalid path.");
    const root = realIfExists(workspace);
    const abs = path.resolve(root, input);
    const allowedRoots = [root, ...extraRoots.map(realIfExists)];
    let inside = insideAnyRoot(allowedRoots, abs);
    if (inside && fs.existsSync(abs)) {
      // A symlink inside a root that points outside must not pass silently;
      // treat it as outside so the caller (or elevation) decides.
      inside = insideAnyRoot(allowedRoots, fs.realpathSync(abs));
    }
    const relative = inside
      ? path.relative(root, abs).split(path.sep).join("/") || "."
      : input;
    return { abs, relative, inside };
  };
}

/**
 * Gate a resolved path on workspace confinement. Outside paths fail as
 * before unless the session carries an elevation hook, in which case the
 * user is asked and the tool proceeds only on approval.
 */
async function ensureAccess(
  resolved: ResolvedPath,
  context: ToolRunContext,
  action: string,
): Promise<void> {
  if (resolved.inside) return;
  if (!context.onElevation) {
    throw new Error(`Path is outside the workspace: ${resolved.relative}`);
  }
  // The run can be stopped while the request is pending; never hang on it.
  const approved = await Promise.race([
    context.onElevation({ path: resolved.abs, action, callId: context.callId }),
    new Promise<false>((resolve) => {
      if (context.signal.aborted) resolve(false);
      else context.signal.addEventListener("abort", () => resolve(false), { once: true });
    }),
  ]);
  if (!approved) {
    throw new Error(
      context.signal.aborted ? "Stopped by user." : `Access to ${resolved.relative} was denied.`,
    );
  }
}

/**
 * Whether a token can be an absolute path: a drive or UNC path on Windows,
 * anything starting with `/` elsewhere.
 */
function isAbsolutePathToken(token: string, isWindows: boolean): boolean {
  return isWindows ? /^(?:[A-Za-z]:[\\/]|\\\\)/.test(token) : token.startsWith("/");
}

/**
 * Pull path candidates out of a command. Quoted runs — `"C:\Program Files\…"`
 * or `'C:\Program Files\…'` — are a single argument, so they are taken whole;
 * a quoted run that is not itself a path (a whole nested command, say
 * `cmd /c "dir 'C:\Program Files'"`) is scanned again. Unquoted runs are split
 * on shell delimiters.
 */
function collectPathTokens(command: string, isWindows: boolean, depth: number): string[] {
  if (depth > 3) return [];
  const tokens: string[] = [];
  const unquoted = command.replace(/"[^"]*"|'[^']*'/g, (match) => {
    const inner = match.slice(1, -1).trim();
    if (inner) {
      if (isAbsolutePathToken(inner, isWindows)) tokens.push(inner);
      else tokens.push(...collectPathTokens(inner, isWindows, depth + 1));
    }
    return " ";
  });
  const pattern = isWindows
    ? /(?:[A-Za-z]:\\|\\\\)[^\s"'`|<>&;()]{1,200}/g
    : /(?:^|[\s("'`=])(\/[^\s"'`|<>&;()]{1,200})/g;
  for (const match of unquoted.matchAll(pattern)) {
    const token = (isWindows ? match[0] : match[1] ?? "").trim();
    if (token) tokens.push(token);
  }
  return tokens;
}

/**
 * Heuristic scan of a shell command for absolute paths that reach outside the
 * granted roots. Windows candidates need a drive letter or UNC prefix (so
 * flags like `cmd /c` never match); POSIX candidates are `/…` tokens after a
 * boundary. Quoted arguments are kept whole, so `"C:\Program Files\App\x"` asks
 * for that exact path instead of `C:\Program` — cutting at the space would
 * approve the wrong folder (or the whole drive, when `C:\Program` does not
 * exist and the parent is granted). This is best-effort — a command can still
 * touch other files without naming them — and is only applied to QQ-driven
 * sessions.
 */
export function findOutsideCommandPaths(command: string, roots: string[]): string[] {
  const withoutUrls = command.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, " ");
  const isWindows = process.platform === "win32";
  const tokens = collectPathTokens(withoutUrls, isWindows, 0);
  const outside: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    try {
      const abs = path.resolve(token);
      if (!insideAnyRoot(roots, abs) && !seen.has(abs)) {
        seen.add(abs);
        outside.push(abs);
      }
    } catch {
      // Not a usable path; ignore the token.
    }
  }
  return outside;
}

function detectImage(abs: string, buffer: Buffer): string | null {
  const ext = path.extname(abs).toLowerCase();
  const byExt: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
  };
  if (byExt[ext]) return byExt[ext];
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  if (buffer.length >= 6 && buffer.subarray(0, 4).toString("ascii") === "GIF8") {
    return "image/gif";
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

function diffSnippet(fileText: string, oldString: string, newString: string, matched: string): string {
  const index = fileText.indexOf(matched);
  if (index < 0) return "";
  const before = fileText.slice(0, index);
  const startLine = before.split("\n").length;
  const contextBefore = before.split("\n").slice(-3, -1);
  const removed = matched.split("\n");
  const added = newString.replace(/\r\n/g, "\n").split("\n");
  const afterStart = index + matched.length;
  const contextAfter = fileText
    .slice(afterStart)
    .replace(/^\r?\n/, "")
    .split("\n")
    .slice(0, 3);
  const lines: string[] = [`@@ line ${startLine} @@`];
  for (const line of contextBefore) lines.push(`  ${line}`);
  const removedShown = removed.slice(0, 80);
  for (const line of removedShown) lines.push(`- ${line}`);
  if (removed.length > removedShown.length) lines.push(`- … (${removed.length - removedShown.length} more lines removed)`);
  const addedShown = added.slice(0, 120);
  for (const line of addedShown) lines.push(`+ ${line}`);
  if (added.length > addedShown.length) lines.push(`+ … (${added.length - addedShown.length} more lines added)`);
  for (const line of contextAfter) lines.push(`  ${line}`);
  return lines.join("\n");
}

function normalizeForMatch(raw: string, search: string): string {
  if (raw.includes("\r\n") && !search.includes("\r\n")) {
    return search.replace(/\n/g, "\r\n");
  }
  if (!raw.includes("\r\n") && search.includes("\r\n")) {
    return search.replace(/\r\n/g, "\n");
  }
  return search;
}

/**
 * Work out the dominant line ending of a file so a replacement keeps it.
 * Mixed files fall back to whichever ending appears more often.
 */
function fileEol(text: string): "\r\n" | "\n" {
  let crlf = 0;
  let lf = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) !== 10) continue;
    if (index > 0 && text.charCodeAt(index - 1) === 13) crlf += 1;
    else lf += 1;
  }
  return crlf > lf ? "\r\n" : "\n";
}

function adaptNewline(value: string, eol: "\r\n" | "\n"): string {
  if (eol === "\n" || value.includes("\r\n")) return value;
  return value.replace(/\n/g, "\r\n");
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let index = 0;
  while (true) {
    const found = haystack.indexOf(needle, index);
    if (found === -1) break;
    count += 1;
    index = found + needle.length;
  }
  return count;
}

function globToRegExp(glob: string): RegExp {
  let pattern = glob.trim().replace(/\\/g, "/");
  if (!pattern) pattern = "*";
  const anyDepth = !pattern.includes("/");
  let regex = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i];
    if (char === "*") {
      if (pattern[i + 1] === "*") {
        regex += ".*";
        i += 1;
        if (pattern[i + 1] === "/") i += 1;
      } else {
        regex += "[^/]*";
      }
    } else if (char === "?") {
      regex += "[^/]";
    } else if ("\\^$+.()|{}[]".includes(char)) {
      regex += `\\${char}`;
    } else {
      regex += char;
    }
  }
  return new RegExp(`^${anyDepth ? "(?:.*/)?" : ""}${regex}$`, process.platform === "win32" ? "i" : "");
}

async function readTextFile(abs: string): Promise<{ text: string; buffer: Buffer }> {
  const stat = await fsp.stat(abs);
  if (!stat.isFile()) throw new Error("Path is not a file.");
  if (stat.size > MAX_READ_BYTES) {
    throw new Error(`File is ${formatBytes(stat.size)}; the read limit is ${formatBytes(MAX_READ_BYTES)}.`);
  }
  const buffer = await fsp.readFile(abs);
  if (!isProbablyText(buffer)) {
    throw new Error("File appears to be binary. This tool only edits text files.");
  }
  return { text: buffer.toString("utf8"), buffer };
}

export function createTools(deps: ToolDeps): ToolDef[] {
  const resolvePath = makeResolver(deps.workspace, deps.extraRoots ?? []);
  // Sending keeps a copy under the file store; callers that do not configure
  // one (tests, embeddings) get the `files` folder beside the media store.
  const fileStore = deps.files ?? new FileStore(path.resolve(deps.media.dir, "..", "files"));
  const tools: ToolDef[] = [];

  tools.push({
    ...spec(
      "read",
      "Read a text or image file from the workspace. Use offset and limit for large files; images are attached when vision is enabled.",
      {
        path: { type: "string", description: "Path relative to the workspace root." },
        offset: { type: "integer", minimum: 1, description: "First line to return (1-based). Default 1." },
        limit: { type: "integer", minimum: 1, maximum: 5000, description: "Maximum lines. Default 2000." },
      },
      ["path"],
    ),
    async run(args, context) {
      const resolved = resolvePath(stringArg(args, "path"));
      await ensureAccess(resolved, context, "read a file outside the workspace");
      const { abs, relative } = resolved;
      const stat = await fsp.stat(abs);
      if (!stat.isFile()) throw new Error(`${relative} is not a file. Use ls for directories.`);
      if (stat.size > MAX_IMAGE_BYTES) {
        throw new Error(
          `File is too large to read (${formatBytes(stat.size)}); the limit is ${formatBytes(MAX_IMAGE_BYTES)}.`,
        );
      }
      const offset = numberArg(args, "offset", 1, 1, 10_000_000);
      const limit = numberArg(args, "limit", 2000, 1, 5000);
      const buffer = await fsp.readFile(abs);
      const imageMime = detectImage(abs, buffer);
      if (imageMime) {
        if (buffer.length > MAX_IMAGE_BYTES) {
          throw new Error(`Image is ${formatBytes(buffer.length)}; the image limit is ${formatBytes(MAX_IMAGE_BYTES)}.`);
        }
        if (!deps.supportsImages) {
          return {
            content: `Image file: ${relative} (${imageMime}, ${formatBytes(buffer.length)}).\nThe selected model is configured without vision support, so the image was not attached. You can still tell the user the file exists, or ask them to enable vision in Settings.`,
            summary: `${relative} · image (not attached)`,
          };
        }
        const ref = deps.media.save(buffer, imageMime);
        return {
          content: `Image file: ${relative} (${imageMime}, ${formatBytes(buffer.length)}).\nThe image is attached below. Inspect it and describe or use it as needed.`,
          summary: `${relative} · image`,
          images: [ref],
        };
      }
      if (!isProbablyText(buffer)) {
        throw new Error(`Binary file (${formatBytes(buffer.length)}). Windclaw can read text and PNG/JPEG/WebP/GIF images.`);
      }
      const text = buffer.toString("utf8").replace(/\r\n/g, "\n");
      const allLines = text.split("\n");
      const total = allLines.length;
      if (offset > total) {
        return {
          content: `<file path="${relative}" total="${total}">\n(offset ${offset} is beyond the end of the file)\n</file>`,
          summary: `${relative} · empty range`,
        };
      }
      const slice = allLines.slice(offset - 1, offset - 1 + limit);
      const body = truncate(slice.join("\n"), MAX_TOOL_CHARS);
      const end = offset + slice.length - 1;
      return {
        content: `<file path="${relative}" lines="${offset}-${end}" total="${total}">\n${body}\n</file>`,
        summary: `${relative} · ${formatCount(slice.length)} line${slice.length === 1 ? "" : "s"}`,
      };
    },
  });

  if (deps.allowWrite) {
    tools.push({
      ...spec(
        "write",
        "Create a file or replace its full contents; parent directories are created. Prefer edit for small changes.",
        {
          path: { type: "string", description: "Path relative to the workspace root." },
          content: { type: "string", description: "Complete file content." },
        },
        ["path", "content"],
      ),
      async run(args, context) {
        const resolved = resolvePath(stringArg(args, "path"));
        await ensureAccess(resolved, context, "write a file outside the workspace");
        const { abs, relative } = resolved;
        const content = stringArg(args, "content");
        if (content.length > 2_000_000) throw new Error("Content is larger than 2 MB.");
        assertWritablePath(abs, relative);
        const existed = fs.existsSync(abs);
        if (existed) {
          const stat = await fsp.stat(abs);
          if (stat.isDirectory()) throw new Error(`${relative} is a directory.`);
        }
        await fsp.mkdir(path.dirname(abs), { recursive: true });
        await fsp.writeFile(abs, content, "utf8");
        // Keep the file body visible in the tool card afterwards. It arrived
        // in the UI live through tool_args snapshots while the model wrote it.
        // This copy is display-only and never sent back to the model, so it
        // does not grow the context.
        const shown = content.slice(0, MAX_TOOL_CHARS);
        const truncated = content.length > MAX_TOOL_CHARS;
        const lines = content === "" ? 0 : content.split("\n").length;
        const display = shown
          ? `${shown}${truncated ? "\n… [truncated for display]" : ""}`
          : "";
        return {
          content: `${existed ? "Rewrote" : "Created"} ${relative} (${formatCount(lines)} lines, ${formatBytes(Buffer.byteLength(content))}).`,
          ...(display ? { display } : {}),
          summary: `${relative} · ${existed ? "rewritten" : "created"}`,
        };
      },
    });

    tools.push({
      ...spec(
        "edit",
        "Replace an exact, unique string in a text file. Read the file first; add surrounding context to disambiguate, or set replaceAll.",
        {
          path: { type: "string", description: "Path relative to the workspace root." },
          oldString: { type: "string", description: "Exact text to replace, including indentation." },
          newString: { type: "string", description: "Replacement text; empty deletes." },
          replaceAll: { type: "boolean", description: "Replace every occurrence. Default false." },
        },
        ["path", "oldString", "newString"],
      ),
      async run(args, context) {
        const resolved = resolvePath(stringArg(args, "path"));
        await ensureAccess(resolved, context, "edit a file outside the workspace");
        const { abs, relative } = resolved;
        const oldString = stringArg(args, "oldString");
        const newString = stringArg(args, "newString");
        if (!oldString) throw new Error("oldString must not be empty.");
        if (oldString === newString) throw new Error("oldString and newString are identical.");
        assertWritablePath(abs, relative);
        if (!fs.existsSync(abs)) throw new Error(`${relative} does not exist. Use write to create it.`);
        const { text } = await readTextFile(abs);
        const replaceAll = booleanArg(args, "replaceAll", false);
        const matched = text.includes(oldString) ? oldString : normalizeForMatch(text, oldString);
        const count = countOccurrences(text, matched);
        if (count === 0) {
          throw new Error(
            `oldString was not found in ${relative}. Read the file again and copy the exact text, including indentation and line endings.`,
          );
        }
        if (count > 1 && !replaceAll) {
          throw new Error(
            `oldString matches ${count} places in ${relative}. Add more context to make it unique, or set replaceAll to true.`,
          );
        }
        const inserted = adaptNewline(newString, fileEol(text));
        const nextText = replaceAll
          ? text.split(matched).join(inserted)
          : text.replace(matched, () => inserted);
        await fsp.writeFile(abs, nextText, "utf8");
        const diff = diffSnippet(text, oldString, inserted, matched);
        return {
          content: `Edited ${relative} (${replaceAll ? count : 1} replacement${!replaceAll || count === 1 ? "" : "s"}).\n\n${diff}`,
          summary: `${relative} · ${replaceAll ? count : 1} replacement${!replaceAll || count === 1 ? "" : "s"}`,
        };
      },
    });
  }

  tools.push({
    ...spec(
      "ls",
      "List files and directories; directories end with a slash. Heavy folders such as node_modules and .git are skipped.",
      {
        path: { type: "string", description: "Directory relative to the workspace. Default '.'." },
        depth: { type: "integer", minimum: 1, maximum: 4, description: "Levels to show. Default 1." },
      },
    ),
    async run(args, context) {
      const resolved = resolvePath(stringArg(args, "path", "."));
      await ensureAccess(resolved, context, "list a folder outside the workspace");
      const { abs, relative } = resolved;
      const depth = numberArg(args, "depth", 1, 1, 4);
      const stat = await fsp.stat(abs);
      if (!stat.isDirectory()) {
        return {
          content: `${relative} is a file (${formatBytes(stat.size)}). Use read to view it.`,
          summary: `${relative} · file`,
        };
      }
      const lines: string[] = [`${relative === "." ? "./" : `${relative}/`}`];
      let entries = 0;
      let skipped = 0;
      const limit = 400;
      const walk = async (dir: string, prefix: string, level: number): Promise<void> => {
        if (entries >= limit) return;
        let names: string[];
        try {
          names = await fsp.readdir(dir);
        } catch {
          return;
        }
        names.sort((a, b) => {
          const aDir = fs.statSync(path.join(dir, a), { throwIfNoEntry: false })?.isDirectory() ? 0 : 1;
          const bDir = fs.statSync(path.join(dir, b), { throwIfNoEntry: false })?.isDirectory() ? 0 : 1;
          return aDir - bDir || a.localeCompare(b);
        });
        for (const name of names) {
          if (entries >= limit) return;
          if (isSkippedDir(name)) {
            skipped += 1;
            continue;
          }
          const child = path.join(dir, name);
          let childStat: fs.Stats;
          try {
            childStat = await fsp.stat(child);
          } catch {
            continue;
          }
          entries += 1;
          if (childStat.isDirectory()) {
            lines.push(`${prefix}${name}/`);
            if (level < depth) await walk(child, `${prefix}${name}/`, level + 1);
          } else {
            lines.push(`${prefix}${name}  ${formatBytes(childStat.size)}`);
          }
        }
      };
      await walk(abs, "  ", 1);
      if (entries >= limit) lines.push(`… [listing capped at ${limit} entries]`);
      if (skipped > 0) lines.push(`(${skipped} heavy folder${skipped === 1 ? "" : "s"} skipped)`);
      if (entries === 0) lines.push("  (empty)");
      return {
        content: lines.join("\n"),
        summary: `${formatCount(entries)} entr${entries === 1 ? "y" : "ies"}`,
      };
    },
  });

  tools.push({
    ...spec(
      "grep",
      "Search text files with a regular expression; returns path:line:text. Locate code before reading it.",
      {
        pattern: { type: "string", description: "Regular expression to search for." },
        path: { type: "string", description: "File or directory relative to the workspace. Default '.'." },
        include: { type: "string", description: "Glob filter such as *.ts." },
        ignoreCase: { type: "boolean", description: "Case-insensitive search. Default false." },
        literal: { type: "boolean", description: "Treat pattern as literal text instead of a regex." },
        maxResults: { type: "integer", minimum: 1, maximum: 200, description: "Maximum matching lines. Default 50." },
      },
      ["pattern"],
    ),
    async run(args, context) {
      const patternText = stringArg(args, "pattern");
      if (!patternText) throw new Error("Pattern must not be empty.");
      const resolved = resolvePath(stringArg(args, "path", "."));
      await ensureAccess(resolved, context, "search outside the workspace");
      const { abs } = resolved;
      const include = stringArg(args, "include", "").trim();
      const ignoreCase = booleanArg(args, "ignoreCase", false);
      const literal = booleanArg(args, "literal", false);
      const maxResults = numberArg(args, "maxResults", 50, 1, 200);
      const source = literal
        ? patternText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        : patternText;
      let regex: RegExp;
      try {
        regex = new RegExp(source, ignoreCase ? "i" : "");
      } catch (error) {
        throw new Error(`Invalid regular expression: ${(error as Error).message}`);
      }
      const includeRegex = include ? globToRegExp(include) : null;
      const root = realIfExists(deps.workspace);
      const results: string[] = [];
      let scanned = 0;
      let capped = false;
      const visit = async (target: string): Promise<void> => {
        if (results.length >= maxResults || scanned > 4000) {
          capped = true;
          return;
        }
        let stat: fs.Stats;
        try {
          stat = await fsp.stat(target);
        } catch {
          return;
        }
        if (stat.isDirectory()) {
          let names: string[];
          try {
            names = await fsp.readdir(target);
          } catch {
            return;
          }
          for (const name of names.sort()) {
            if (isSkippedDir(name)) continue;
            await visit(path.join(target, name));
            if (results.length >= maxResults || scanned > 4000) {
              capped = true;
              return;
            }
          }
          return;
        }
        if (!stat.isFile() || stat.size > 1024 * 1024) return;
        const relativePath = path.relative(root, target).split(path.sep).join("/");
        if (includeRegex && !includeRegex.test(relativePath)) return;
        scanned += 1;
        let buffer: Buffer;
        try {
          buffer = await fsp.readFile(target);
        } catch {
          return;
        }
        if (!isProbablyText(buffer)) return;
        const lines = buffer.toString("utf8").split(/\r?\n/);
        for (let index = 0; index < lines.length; index += 1) {
          const line = lines[index] ?? "";
          regex.lastIndex = 0;
          if (!regex.test(line)) continue;
          results.push(`${relativePath}:${index + 1}:${truncate(line.trim(), 240)}`);
          if (results.length >= maxResults) {
            capped = true;
            return;
          }
        }
      };
      await visit(abs);
      if (results.length === 0) {
        return {
          content: `No matches for ${JSON.stringify(patternText)}${include ? ` in ${include}` : ""}.`,
          summary: "no matches",
        };
      }
      return {
        content: `${results.join("\n")}${capped ? `\n… [stopped after ${maxResults} matches]` : ""}`,
        summary: `${formatCount(results.length)} match${results.length === 1 ? "" : "es"}`,
      };
    },
  });

  tools.push({
    ...spec(
      "send_file",
      "Send a file from the workspace to the user: it is shown as a downloadable file card in the response, and in a QQ chat the file itself is uploaded and sent to the chat. Use it to deliver reports, archives, images, or any other file you have produced or found.",
      {
        path: { type: "string", description: "Path relative to the workspace root." },
        name: {
          type: "string",
          description: "File name shown to the user and used for the download. Defaults to the file's own name.",
        },
      },
      ["path"],
    ),
    async run(args, context) {
      const resolved = resolvePath(stringArg(args, "path"));
      await ensureAccess(resolved, context, "send a file outside the workspace");
      const { abs, relative } = resolved;
      const stat = await fsp.stat(abs);
      if (!stat.isFile()) {
        throw new Error(`${relative} is not a file. Use ls to find the file you mean.`);
      }
      if (stat.size === 0) throw new Error(`${relative} is empty; there is nothing to send.`);
      if (stat.size > MAX_SEND_FILE_BYTES) {
        throw new Error(
          `File is ${formatBytes(stat.size)}; the send limit is ${formatBytes(MAX_SEND_FILE_BYTES)}.`,
        );
      }
      const buffer = await fsp.readFile(abs);
      const requestedName = stringArg(args, "name", "").trim();
      const file = fileStore.save(buffer, requestedName || path.basename(abs));
      const label = `${file.name} (${formatBytes(file.size)})`;
      // The file itself rides along in `files`; the text tells the model what
      // happened, including whether a QQ chat accepted the upload.
      const lines = [`Sent ${label} from ${relative}.`];
      let isError = false;
      if (deps.deliverFile) {
        let delivery: FileDeliveryResult;
        try {
          delivery = await deps.deliverFile(file, buffer);
        } catch (error) {
          delivery = { ok: false, detail: errorMessage(error) };
        }
        if (delivery.ok) {
          lines.push("The file was uploaded and sent to the chat as a file message.");
        } else {
          isError = true;
          lines.push(
            `The chat could not take the file: ${delivery.detail || "the upload failed"}. The file card is still in the conversation; tell the user what happened.`,
          );
        }
      }
      return {
        content: lines.join("\n"),
        files: [file],
        ...(isError ? { isError: true } : {}),
        summary: `${file.name} · ${formatBytes(file.size)}`,
      };
    },
  });

  if (deps.allowShell) {
    tools.push({
      ...spec(
        "shell",
        "Run a non-interactive command and return its output. Has a timeout and cannot read stdin. Use background: true for long commands such as servers or renders; they keep running between turns. Runs in cmd.exe on Windows and the user's shell elsewhere.",
        {
          command: {
            type: "string",
            description: "Command to run; use non-interactive flags.",
          },
          cwd: {
            type: "string",
            description: "Working directory relative to the workspace. Default '.'.",
          },
          timeoutSeconds: {
            type: "integer",
            minimum: 1,
            maximum: SHELL_MAX_TIMEOUT_SECONDS,
            description: `Timeout in seconds up to ${SHELL_MAX_TIMEOUT_SECONDS}. Default ${deps.shellTimeoutSeconds}; ignored in background.`,
          },
          background: {
            type: "boolean",
            description: "Run in the background and return a job id.",
          },
        },
        ["command"],
      ),
      stream: true,
      async run(args, context) {
        const command = stringArg(args, "command").trim();
        if (!command) throw new Error("Command must not be empty.");
        if (command.length > 8_000) throw new Error("Command is longer than 8,000 characters.");
        const background = booleanArg(args, "background", false);
        const timeoutSeconds = numberArg(
          args,
          "timeoutSeconds",
          deps.shellTimeoutSeconds,
          1,
          SHELL_MAX_TIMEOUT_SECONDS,
        );
        const cwdResolved = resolvePath(stringArg(args, "cwd", "."));
        await ensureAccess(cwdResolved, context, "run a shell command with a working directory outside the workspace");
        const { abs: cwd, relative } = cwdResolved;
        const info = await fsp.stat(cwd);
        if (!info.isDirectory()) {
          throw new Error(`${relative} is not a directory. Shell commands must run inside a folder.`);
        }

        const header = relative === "." ? `$ ${command}` : `$ ${command}\n# in ${relative}`;

        // QQ sessions confine shell commands that name paths outside the
        // granted roots behind an owner approval. The scan is heuristic.
        const outsidePaths = findOutsideCommandPaths(command, [
          deps.workspace,
          ...(deps.extraRoots ?? []),
        ]);
        if (outsidePaths.length > 0 && context.onElevation) {
          const approved = await Promise.race([
            context.onElevation({
              path: outsidePaths.join("\n"),
              action: "run a shell command that reaches outside the workspace",
              callId: context.callId,
            }),
            new Promise<false>((resolve) => {
              if (context.signal.aborted) resolve(false);
              else context.signal.addEventListener("abort", () => resolve(false), { once: true });
            }),
          ]);
          if (!approved) {
            const reason = context.signal.aborted
              ? "Stopped by user."
              : "Access outside the workspace was denied.";
            return {
              content: `${header}\n\n${reason}`,
              isError: true,
              summary: context.signal.aborted ? "stopped" : "denied",
            };
          }
        }

        if (background) {
          const job = startBackgroundShell({ command, cwd, workspace: deps.workspace });
          const where = relative === "." ? "the workspace" : relative;
          return {
            content: [
              header,
              `Started background job ${job.id} (pid ${job.pid ?? "unknown"}) in ${where}.`,
              `Read progress with shell_status (id "${job.id}") and stop it with shell_stop.`,
            ].join("\n\n"),
            summary: `background ${job.id}`,
          };
        }

        const result = await runShellCommand(command, {
          cwd,
          timeoutMs: timeoutSeconds * 1000,
          signal: context.signal,
          maxOutput: MAX_TOOL_CHARS - 2_000,
          onOutput: context.onOutput,
        });

        const stdoutText = result.stdout.replace(/\r\n/g, "\n").trimEnd();
        const stderrText = result.stderr.replace(/\r\n/g, "\n").trimEnd();
        const seconds = (result.durationMs / 1000).toFixed(result.durationMs < 10_000 ? 1 : 0);
        const sections = [header];

        if (result.aborted) {
          sections.push("Stopped by user.");
          return { content: sections.join("\n\n"), isError: true, summary: "stopped" };
        }
        if (result.timedOut) {
          sections.push(`Timed out after ${timeoutSeconds} second${timeoutSeconds === 1 ? "" : "s"}.`);
        }
        if (result.error) sections.push(`Error: ${result.error}`);
        if (stdoutText) sections.push(stdoutText);
        if (stderrText) sections.push(`[stderr]\n${stderrText}`);
        if (result.truncated) sections.push("[output truncated]");
        const exitLabel =
          result.code !== null
            ? `exit ${result.code}`
            : result.signal
              ? `signal ${result.signal}`
              : "no exit code";
        sections.push(`${exitLabel} · ${seconds}s`);

        const isError = result.timedOut || result.code !== 0 || Boolean(result.error);
        const summary = result.timedOut
          ? `timeout ${timeoutSeconds}s`
          : isError
            ? exitLabel
            : `ok · ${seconds}s`;
        return {
          content: sections.join("\n\n"),
          isError,
          summary,
        };
      },
    });

    tools.push({
      ...spec(
        "shell_status",
        "Check a background shell job: running state, exit code, and new output since the last check. waitSeconds waits for it to finish; omit id to list jobs.",
        {
          id: { type: "string", description: "Job id returned by shell." },
          waitSeconds: {
            type: "integer",
            minimum: 0,
            maximum: 120,
            description: "Seconds to wait for the job to finish. Default 0.",
          },
        },
        [],
      ),
      async run(args, context) {
        const id = stringArg(args, "id", "").trim();
        if (!id) {
          const list = listBackgroundJobs(deps.workspace);
          if (list.length === 0) {
            return {
              content: "No background shell jobs in this workspace.",
              summary: "0 jobs",
            };
          }
          const lines = list.map((job) => {
            const elapsed = formatElapsed((job.endedAt ?? Date.now()) - job.startedAt);
            return `${job.id} · ${backgroundState(job)} · ${elapsed} · $ ${truncate(job.command.replace(/\s+/g, " "), 90)}`;
          });
          return {
            content: `Background jobs in this workspace:\n${lines.join("\n")}`,
            summary: `${list.length} job${list.length === 1 ? "" : "s"}`,
          };
        }

        const waitSeconds = numberArg(args, "waitSeconds", 0, 0, 120);
        if (waitSeconds > 0) {
          await waitForBackgroundJob(id, deps.workspace, waitSeconds * 1000, context.signal);
        }
        const snapshot = readBackgroundJob(id, deps.workspace);
        if (!snapshot) {
          return {
            content: `No background job with id ${id} in this workspace.`,
            isError: true,
            summary: "unknown job",
          };
        }

        const info = snapshot.info;
        const elapsed = formatElapsed((info.endedAt ?? Date.now()) - info.startedAt);
        const header = [
          `Background job ${info.id}: ${backgroundState(info)} · ${elapsed} · $ ${info.command}`,
          `cwd: ${info.cwd}`,
        ];
        if (info.error) header.push(`Error: ${info.error}`);
        const output = snapshot.output.replace(/\r\n/g, "\n").trimEnd();
        let content = header.join("\n");
        if (output) {
          const budget = Math.max(1_000, MAX_TOOL_CHARS - content.length - 40);
          const text =
            output.length > budget
              ? `… [earlier output truncated]\n${output.slice(output.length - budget)}`
              : output;
          content += `\n\n${text}`;
        } else {
          content += `\n\n${info.running ? "No new output yet." : "No new output."}`;
        }
        if (info.truncated) content += "\n\n[background output buffer is capped]";
        return {
          content,
          isError: Boolean(info.error),
          summary: info.running ? `running · ${elapsed}` : backgroundState(info),
        };
      },
    });

    tools.push({
      ...spec(
        "shell_stop",
        "Stop a background shell job and its child processes.",
        {
          id: { type: "string", description: "Job id returned by the shell tool." },
        },
        ["id"],
      ),
      async run(args, context) {
        const id = stringArg(args, "id").trim();
        if (!id) throw new Error("Job id must not be empty.");
        const outcome = stopBackgroundJob(id, deps.workspace);
        if (outcome === null) {
          return {
            content: `No background job with id ${id} in this workspace.`,
            isError: true,
            summary: "unknown job",
          };
        }
        if (outcome === "finished") {
          const snapshot = readBackgroundJob(id, deps.workspace);
          const info = snapshot?.info;
          const suffix =
            info && info.code !== null ? ` (exit ${info.code})` : "";
          return {
            content: `Background job ${id} had already finished${suffix}.`,
            summary: "already finished",
          };
        }
        await waitForBackgroundJob(id, deps.workspace, 3_000, context.signal);
        const snapshot = readBackgroundJob(id, deps.workspace);
        const info = snapshot?.info;
        const state = info ? backgroundState(info) : "stopped";
        const output = snapshot?.output.replace(/\r\n/g, "\n").trimEnd() ?? "";
        const content = [`Stopped background job ${id} (${state}).`];
        if (output) content.push(output);
        return {
          content: truncate(content.join("\n\n"), MAX_TOOL_CHARS),
          summary: "stopped",
        };
      },
    });
  }

  if (deps.allowBrowser) {
    const pageHeader = (overview: { url: string; title: string }): string =>
      ["URL: " + (overview.url || "(blank page)"), overview.title ? `Title: ${overview.title}` : ""]
        .filter(Boolean)
        .join("\n");

    const browserNote = deps.supportsImages
      ? ""
      : "\n\nNote: this model cannot see images, so screenshots are attached for you (the user) only. Use browser_snapshot to inspect the page yourself.";

    tools.push({
      ...spec(
        "browser_navigate",
        "Open a URL and return the page text with numbered element refs. The shared profile keeps logins between runs.",
        {
          url: { type: "string", description: "HTTP or HTTPS URL." },
          newTab: {
            type: "boolean",
            description: "Open a new tab instead of the current one.",
          },
        },
        ["url"],
      ),
      async run(args, context) {
        const href = assertHttpUrl(stringArg(args, "url")).href;
        const newTab = booleanArg(args, "newTab", false);
        const { overview, snapshot, loadError } = await withBrowser(deps.browserHeadless, deps.browserPath, (browser) =>
          browser.navigate(href, context.signal, newTab),
        );
        const sections = [
          newTab ? "Opened a new tab." : "Opened the page.",
          pageHeader(overview),
          loadError,
          "Elements: use the [n] refs with browser_click / browser_type. Text in quotes is clickable or readable content.",
          snapshot.text,
        ].filter(Boolean);
        return {
          content: truncate(sections.join("\n\n"), MAX_TOOL_CHARS),
          summary: (() => {
            try {
              return new URL(overview.url).hostname || "new tab";
            } catch {
              return "new tab";
            }
          })(),
        };
      },
    });

    tools.push({
      ...spec(
        "browser_snapshot",
        "Read the current page as text: numbered refs for links, buttons, and fields, plus headings and text. Take a fresh snapshot after the page changes.",
        {
          maxChars: {
            type: "integer",
            minimum: 1000,
            maximum: 60000,
            description: "Maximum characters. Default 12000.",
          },
        },
        [],
      ),
      async run(args) {
        const snapshot = await withBrowser(deps.browserHeadless, deps.browserPath, (browser) =>
          browser.snapshot(snapshotMaxChars(numberArg(args, "maxChars", 12_000, 1_000, 60_000))),
        );
        return {
          content: truncate(snapshot.text, MAX_TOOL_CHARS),
          summary: snapshot.truncated ? "page snapshot (truncated)" : "page snapshot",
        };
      },
    });

    tools.push({
      ...spec(
        "browser_click",
        "Click a numbered element from the latest browser snapshot.",
        {
          ref: { type: "integer", description: "The [n] ref from browser_snapshot." },
        },
        ["ref"],
      ),
      async run(args) {
        const ref = numberArg(args, "ref", 0, 1, 1_000_000);
        if (!ref) throw new Error("Provide the [n] ref of an element from browser_snapshot.");
        const message = await withBrowser(deps.browserHeadless, deps.browserPath, (browser) => browser.click(ref));
        return { content: message, summary: `clicked [${ref}]` };
      },
    });

    tools.push({
      ...spec(
        "browser_type",
        "Type into a numbered field from the latest snapshot. Set submit: true to press Enter afterwards.",
        {
          ref: { type: "integer", description: "The [n] ref of the field." },
          text: { type: "string", description: "Text to type." },
          submit: { type: "boolean", description: "Press Enter after typing. Default false." },
        },
        ["ref", "text"],
      ),
      async run(args) {
        const ref = numberArg(args, "ref", 0, 1, 1_000_000);
        if (!ref) throw new Error("Provide the [n] ref of a field from browser_snapshot.");
        const text = stringArg(args, "text");
        if (text.length > 20_000) throw new Error("Text is longer than 20,000 characters.");
        const submit = booleanArg(args, "submit", false);
        const message = await withBrowser(deps.browserHeadless, deps.browserPath, (browser) =>
          browser.type(ref, text, submit),
        );
        return { content: message, summary: `typed into [${ref}]${submit ? " + Enter" : ""}` };
      },
    });

    tools.push({
      ...spec(
        "browser_key",
        "Press a browser key: Enter, Escape, Tab, Backspace, Delete, ArrowLeft, ArrowUp, ArrowRight, ArrowDown, Home, End, PageUp, PageDown, Space.",
        {
          key: { type: "string", description: "One of the supported key names." },
        },
        ["key"],
      ),
      async run(args) {
        const key = stringArg(args, "key");
        const message = await withBrowser(deps.browserHeadless, deps.browserPath, (browser) => browser.key(key));
        return { content: message, summary: `key ${key}` };
      },
    });

    tools.push({
      ...spec(
        "browser_screenshot",
        "Screenshot the page as an attached image. Use fullPage: true for the whole scrollable page.",
        {
          fullPage: { type: "boolean", description: "Capture the full scrollable page. Default false." },
        },
        [],
      ),
      async run(args) {
        const fullPage = booleanArg(args, "fullPage", false);
        const { buffer, mime } = await withBrowser(deps.browserHeadless, deps.browserPath, (browser) =>
          browser.screenshot(fullPage),
        );
        if (buffer.length > MAX_IMAGE_BYTES) {
          throw new Error(
            `Screenshot is ${formatBytes(buffer.length)}; too large to attach. Try viewport-only (fullPage: false) or browser_evaluate.`,
          );
        }
        const image = deps.media.save(buffer, mime);
        return {
          content: `${fullPage ? "Full-page" : "Viewport"} screenshot captured. The image is attached to this result and shown on the tool card.${browserNote}`,
          images: [image],
          summary: `screenshot ${formatBytes(buffer.length)}`,
        };
      },
    });

    tools.push({
      ...spec(
        "browser_evaluate",
        "Run JavaScript in the page and return the result as text. Use it for data the snapshot cannot show; it can change the page.",
        {
          expression: {
            type: "string",
            description: "JavaScript expression; return a value.",
          },
        },
        ["expression"],
      ),
      async run(args) {
        const expression = stringArg(args, "expression");
        if (expression.length > 20_000) throw new Error("Expression is longer than 20,000 characters.");
        const result = await withBrowser(deps.browserHeadless, deps.browserPath, (browser) => browser.evaluate(expression));
        return {
          content: truncate(result || "(no output)", MAX_TOOL_CHARS),
          summary: "evaluated in page",
        };
      },
    });
  }

  if (deps.search.backend !== "none") {
    tools.push({
      ...spec(
        "web_search",
        "Search the public web for current information; returns titles, URLs, and snippets. Use fetch_url to read a source.",
        {
          query: { type: "string", description: "Search query." },
          maxResults: { type: "integer", minimum: 1, maximum: 10, description: "Results to return. Default 5." },
        },
        ["query"],
      ),
      async run(args, context) {
        const query = stringArg(args, "query").trim();
        const maxResults = numberArg(args, "maxResults", deps.search.maxResults ?? 5, 1, 10);
        const results = await runWebSearch(
          { ...deps.search, maxResults },
          query,
          context.signal,
        );
        const body = results
          .map((result, index) => {
            const snippet = result.snippet ? `\n   ${result.snippet}` : "";
            return `${index + 1}. ${result.title}\n   ${result.url}${snippet}`;
          })
          .join("\n\n");
        return {
          content: `Web results for ${JSON.stringify(query)}:\n\n${body}`,
          summary: `${results.length} result${results.length === 1 ? "" : "s"} for “${query}”`,
        };
      },
    });

    tools.push({
      ...spec(
        "fetch_url",
        "Fetch a public web page and return its readable text. Use after web_search or when the user gives a URL.",
        {
          url: { type: "string", description: "HTTP or HTTPS URL." },
          maxChars: { type: "integer", minimum: 1000, maximum: 50000, description: "Maximum characters. Default 20000." },
        },
        ["url"],
      ),
      async run(args, context) {
        const url = stringArg(args, "url").trim();
        const maxChars = numberArg(args, "maxChars", 20_000, 1000, 50_000);
        const page = await fetchReadablePage(url, maxChars, context.signal);
        const header = [
          `URL: ${page.url}`,
          page.title ? `Title: ${page.title}` : "",
          page.truncated ? `Note: content was truncated to ${formatCount(maxChars)} characters.` : "",
        ]
          .filter(Boolean)
          .join("\n");
        const hostname = (() => {
          try {
            return new URL(page.url).hostname;
          } catch {
            return page.url;
          }
        })();
        return {
          content: `${header}\n\n${page.text}`,
          summary: hostname,
        };
      },
    });
  }

    tools.push({
      ...spec(
        "ask_user",
        "Ask the user a clarifying question and wait for the reply. Use it for a decision, missing value, or confirmation — not for information you can find yourself. Offer short choices when they fit.",
        {
          question: { type: "string", description: "Question to show the user; be specific." },
          choices: {
            type: "array",
            items: { type: "string" },
            maxItems: 6,
            description: "Optional short options to pick from.",
          },
        },
        ["question"],
      ),
      async run(args, context) {
        const question = stringArg(args, "question").trim();
        if (!question) throw new Error("The question must not be empty.");
        if (question.length > 4_000) throw new Error("The question is longer than 4,000 characters.");
        const choices = Array.isArray(args.choices)
          ? args.choices
              .filter((choice): choice is string => typeof choice === "string" && choice.trim().length > 0)
              .map((choice) => choice.trim().slice(0, 200))
              .slice(0, 6)
          : [];
        const stopped = (): ToolOutcome => ({
          content: "The user did not answer; the request was stopped.",
          isError: true,
          summary: "stopped",
        });
        if (context.signal.aborted) return stopped();
        const askId = context.callId || randomId(8);
        const reply = createAsk(askId);
        const aborted = new Promise<"aborted">((resolve) => {
          context.signal.addEventListener("abort", () => resolve("aborted"), { once: true });
        });
        const settled = await Promise.race([reply, aborted]);
        if (settled === "aborted" || settled.cancelled) {
          cancelAsk(askId);
          return stopped();
        }
        const answer = truncate(settled.answer.trim(), MAX_TOOL_CHARS);
        return {
          content: answer || "(the user sent an empty reply)",
          display: answer,
          summary: "answered",
        };
      },
    });

  const renameSession = deps.renameSession;
  if (renameSession) {
    tools.push({
      ...spec(
        "rename_session",
        "Rename this conversation to a short, topic-specific title (a few words, at most 52 characters).",
        {
          title: {
            type: "string",
            description: "New title, at most 52 characters.",
          },
        },
        ["title"],
      ),
      async run(args) {
        const title = stringArg(args, "title").trim();
        if (!title) throw new Error("The title must not be empty.");
        const applied = renameSession(title);
        if (!applied) throw new Error("This conversation could not be renamed.");
        return {
          content: `Conversation renamed to "${applied}".`,
          summary: applied,
        };
      },
    });
  }

  return tools;
}

export function toolSpecs(tools: ToolDef[]): ToolSpec[] {
  return tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
}

export function findTool(tools: ToolDef[], name: string): ToolDef | undefined {
  return tools.find((tool) => tool.name === name);
}

export function summarizeToolInput(name: string, args: unknown): string {
  if (!args || typeof args !== "object") return name;
  const record = args as Record<string, unknown>;
  const filePath = typeof record.path === "string" ? record.path : undefined;
  switch (name) {
    case "read":
    case "write":
    case "edit":
      return filePath ? `${name} ${filePath}` : name;
    case "send_file": {
      const asName = typeof record.name === "string" ? record.name.trim() : "";
      if (!filePath) return "send file";
      return asName && asName !== path.basename(filePath) ? `send ${filePath} as ${asName}` : `send ${filePath}`;
    }
    case "ls":
      return `ls ${filePath ?? "."}`;
    case "grep":
      return typeof record.pattern === "string" ? `grep ${record.pattern}` : "grep";
    case "web_search":
      return typeof record.query === "string" ? `search “${record.query}”` : "web search";
    case "fetch_url":
      return typeof record.url === "string" ? `fetch ${record.url}` : "fetch";
    case "shell": {
      const command = typeof record.command === "string" ? record.command.replace(/\s+/g, " ").trim() : "";
      const background = record.background === true ? " (background)" : "";
      return command
        ? `shell ${command.length > 80 ? `${command.slice(0, 79)}…` : command}${background}`
        : `shell${background}`;
    }
    case "shell_status": {
      const jobId = typeof record.id === "string" ? record.id.trim() : "";
      return jobId ? `shell status ${jobId}` : "background shells";
    }
    case "shell_stop": {
      const jobId = typeof record.id === "string" ? record.id.trim() : "";
      return jobId ? `stop shell ${jobId}` : "stop shell";
    }
    case "browser_navigate": {
      const url = typeof record.url === "string" ? record.url : "";
      const newTab = record.newTab === true ? " (new tab)" : "";
      return url ? `open ${url.length > 80 ? `${url.slice(0, 79)}…` : url}${newTab}` : "open page";
    }
    case "browser_snapshot":
      return "read page";
    case "browser_click": {
      const ref = typeof record.ref === "number" ? Math.round(record.ref) : 0;
      return ref ? `click [${ref}]` : "click";
    }
    case "browser_type": {
      const ref = typeof record.ref === "number" ? Math.round(record.ref) : 0;
      const text = typeof record.text === "string" ? record.text : "";
      const submit = record.submit === true ? " + Enter" : "";
      const shown = text.length > 40 ? `${text.slice(0, 39)}…` : text;
      return ref ? `type ${JSON.stringify(shown)} → [${ref}]${submit}` : "type";
    }
    case "browser_key":
      return typeof record.key === "string" ? `key ${record.key}` : "key";
    case "browser_screenshot":
      return record.fullPage === true ? "screenshot full page" : "screenshot";
    case "browser_evaluate": {
      const expression = typeof record.expression === "string" ? record.expression : "";
      const shown = expression.replace(/\s+/g, " ").trim();
      return shown ? `eval ${shown.length > 80 ? `${shown.slice(0, 79)}…` : shown}` : "eval";
    }
    case "ask_user": {
      const question = typeof record.question === "string" ? record.question.replace(/\s+/g, " ").trim() : "";
      return question ? `ask ${question.length > 80 ? `${question.slice(0, 79)}…` : question}` : "ask user";
    }
    case "rename_session": {
      const title = typeof record.title === "string" ? record.title.replace(/\s+/g, " ").trim() : "";
      return title ? `rename “${title}”` : "rename chat";
    }
    default:
      return name;
  }
}

