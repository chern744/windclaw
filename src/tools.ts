import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { MediaStore } from "./storage.ts";
import { fetchReadablePage, runWebSearch } from "./search.ts";
import { formatBytes, formatCount, isProbablyText, truncate } from "./util.ts";
import type { ImageRef, SearchConfig, ToolSpec } from "./types.ts";

export interface ToolDeps {
  workspace: string;
  allowWrite: boolean;
  supportsImages: boolean;
  search: SearchConfig;
  media: MediaStore;
}

export interface ToolRunContext {
  signal: AbortSignal;
}

export interface ToolOutcome {
  content: string;
  isError?: boolean;
  summary?: string;
  images?: ImageRef[];
}

export interface ToolDef extends ToolSpec {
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

function isSkippedDir(name: string): boolean {
  return SKIP_DIRS.has(process.platform === "win32" ? name.toLowerCase() : name);
}

function spec(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[] = [],
): ToolSpec {
  return {
    name,
    description,
    parameters: {
      type: "object",
      properties,
      required,
    },
  };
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

function realRoot(workspace: string): string {
  return fs.realpathSync(workspace);
}

function assertExistingInside(root: string, target: string): void {
  if (!fs.existsSync(target)) return;
  const real = fs.realpathSync(target);
  if (!insideRoot(root, real)) {
    throw new Error("Path resolves outside the workspace through a symbolic link.");
  }
}

function assertWritablePath(root: string, target: string, relative: string): void {
  const parts = relative.split(/[\\/]+/).map((part) => part.toLowerCase());
  if (parts.includes(".git")) {
    throw new Error("Refusing to modify files inside .git.");
  }
  if (fs.existsSync(target)) {
    assertExistingInside(root, target);
    return;
  }
  let parent = path.dirname(target);
  while (!fs.existsSync(parent) && parent !== path.dirname(parent)) {
    parent = path.dirname(parent);
  }
  assertExistingInside(root, parent);
}

interface ResolvedPath {
  abs: string;
  relative: string;
}

function makeResolver(workspace: string) {
  const root = realRoot(workspace);
  return (input: string): ResolvedPath => {
    if (!input || input.includes("\0")) throw new Error("Invalid path.");
    const abs = path.resolve(root, input);
    if (!insideRoot(root, abs)) {
      throw new Error(`Path is outside the workspace: ${input}`);
    }
    assertExistingInside(root, abs);
    const relative = path.relative(root, abs).split(path.sep).join("/") || ".";
    return { abs, relative };
  };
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
  const resolvePath = makeResolver(deps.workspace);
  const tools: ToolDef[] = [];

  tools.push({
    ...spec(
      "read",
      "Read a text or image file from the workspace. Text is returned with a header and no line numbers. Use offset and limit for large files. Images are attached for you when the model supports vision.",
      {
        path: { type: "string", description: "File path relative to the workspace root." },
        offset: { type: "integer", minimum: 1, description: "First line to return (1-based). Default 1." },
        limit: { type: "integer", minimum: 1, maximum: 5000, description: "Maximum number of lines. Default 2000." },
      },
      ["path"],
    ),
    async run(args) {
      const { abs, relative } = resolvePath(stringArg(args, "path"));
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
        "Create a new file or completely replace an existing text file in the workspace. Parent directories are created. Prefer edit for small changes to existing files.",
        {
          path: { type: "string", description: "File path relative to the workspace root." },
          content: { type: "string", description: "The complete file content to write." },
        },
        ["path", "content"],
      ),
      async run(args) {
        const { abs, relative } = resolvePath(stringArg(args, "path"));
        const content = stringArg(args, "content");
        if (content.length > 2_000_000) throw new Error("Content is larger than 2 MB.");
        assertWritablePath(deps.workspace, abs, relative);
        const existed = fs.existsSync(abs);
        if (existed) {
          const stat = await fsp.stat(abs);
          if (stat.isDirectory()) throw new Error(`${relative} is a directory.`);
        }
        await fsp.mkdir(path.dirname(abs), { recursive: true });
        await fsp.writeFile(abs, content, "utf8");
        const lines = content === "" ? 0 : content.split("\n").length;
        return {
          content: `${existed ? "Rewrote" : "Created"} ${relative} (${formatCount(lines)} lines, ${formatBytes(Buffer.byteLength(content))}).`,
          summary: `${relative} · ${existed ? "rewritten" : "created"}`,
        };
      },
    });

    tools.push({
      ...spec(
        "edit",
        "Make an exact string replacement in a text file. oldString must match the file exactly and must be unique unless replaceAll is true. Read the file first. Include enough surrounding context to make the match unique.",
        {
          path: { type: "string", description: "File path relative to the workspace root." },
          oldString: { type: "string", description: "Exact text to replace, including indentation." },
          newString: { type: "string", description: "Replacement text. Use an empty string to delete." },
          replaceAll: { type: "boolean", description: "Replace every occurrence instead of requiring a unique match." },
        },
        ["path", "oldString", "newString"],
      ),
      async run(args) {
        const { abs, relative } = resolvePath(stringArg(args, "path"));
        const oldString = stringArg(args, "oldString");
        const newString = stringArg(args, "newString");
        if (!oldString) throw new Error("oldString must not be empty.");
        if (oldString === newString) throw new Error("oldString and newString are identical.");
        assertWritablePath(deps.workspace, abs, relative);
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
      "List files and directories in the workspace. Directories are shown with a trailing slash. Heavy folders such as node_modules and .git are skipped.",
      {
        path: { type: "string", description: "Directory path relative to the workspace root. Default '.'." },
        depth: { type: "integer", minimum: 1, maximum: 4, description: "How many levels to show. Default 1." },
      },
    ),
    async run(args) {
      const { abs, relative } = resolvePath(stringArg(args, "path", "."));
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
      "Search text files in the workspace with a regular expression and return matching lines as path:line:text. Use this to locate code before reading it.",
      {
        pattern: { type: "string", description: "Regular expression to search for." },
        path: { type: "string", description: "File or directory relative to the workspace. Default '.'." },
        include: { type: "string", description: "Optional glob filter such as *.ts or src/*.css." },
        ignoreCase: { type: "boolean", description: "Case-insensitive search. Default false." },
        literal: { type: "boolean", description: "Treat pattern as literal text instead of a regex." },
        maxResults: { type: "integer", minimum: 1, maximum: 200, description: "Maximum matching lines. Default 50." },
      },
      ["pattern"],
    ),
    async run(args) {
      const patternText = stringArg(args, "pattern");
      if (!patternText) throw new Error("Pattern must not be empty.");
      const { abs } = resolvePath(stringArg(args, "path", "."));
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
      const root = realRoot(deps.workspace);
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

  if (deps.search.backend !== "none") {
    tools.push({
      ...spec(
        "web_search",
        "Search the public web. Use this when you need current information, documentation, or facts you are not confident about. Returns titles, URLs, and snippets. Follow up with fetch_url to read a source.",
        {
          query: { type: "string", description: "Search query." },
          maxResults: { type: "integer", minimum: 1, maximum: 10, description: "Number of results. Default 5." },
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
        "Fetch a public web page and return its readable text. Use after web_search to read a promising source, or when the user gives you a URL.",
        {
          url: { type: "string", description: "HTTP or HTTPS URL." },
          maxChars: { type: "integer", minimum: 1000, maximum: 50000, description: "Maximum characters to return. Default 20000." },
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
    case "ls":
      return `ls ${filePath ?? "."}`;
    case "grep":
      return typeof record.pattern === "string" ? `grep ${record.pattern}` : "grep";
    case "web_search":
      return typeof record.query === "string" ? `search “${record.query}”` : "web search";
    case "fetch_url":
      return typeof record.url === "string" ? `fetch ${record.url}` : "fetch";
    default:
      return name;
  }
}

