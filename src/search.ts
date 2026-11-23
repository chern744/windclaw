import {
  decodeEntities,
  errorMessage,
  htmlToText,
  truncate,
} from "./util.ts";
import type { SearchBackend, SearchConfig, SearchResult } from "./types.ts";

const USER_AGENT =
  "Mozilla/5.0 (compatible; Windclaw/0.1; +https://github.com/windclaw) AppleWebKit/537.36";

function combineSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function cleanText(value: string): string {
  return decodeEntities(value.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

function normalizeResults(
  results: Array<{ title?: unknown; url?: unknown; snippet?: unknown; content?: unknown; description?: unknown }>,
  maxResults: number,
): SearchResult[] {
  const output: SearchResult[] = [];
  const seen = new Set<string>();
  for (const entry of results) {
    const url = typeof entry.url === "string" ? entry.url : "";
    const title = typeof entry.title === "string" ? entry.title : "";
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const body =
      (typeof entry.snippet === "string" && entry.snippet) ||
      (typeof entry.content === "string" && entry.content) ||
      (typeof entry.description === "string" && entry.description) ||
      "";
    const result: SearchResult = {
      title: cleanText(title) || url,
      url,
    };
    const snippet = cleanText(body);
    if (snippet) result.snippet = snippet.length > 400 ? `${snippet.slice(0, 400)}…` : snippet;
    output.push(result);
    if (output.length >= maxResults) break;
  }
  return output;
}

async function searchDuckDuckGo(
  query: string,
  maxResults: number,
  signal: AbortSignal,
): Promise<SearchResult[]> {
  const response = await fetch("https://html.duckduckgo.com/html/", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": USER_AGENT,
      Accept: "text/html,application/xhtml+xml",
    },
    body: new URLSearchParams({ q: query }).toString(),
    signal: combineSignal(signal, 20_000),
  });
  if (!response.ok) {
    throw new Error(`DuckDuckGo returned HTTP ${response.status}. Try again or configure another search backend.`);
  }
  const html = await response.text();
  const links = [
    ...html.matchAll(
      /<a[^>]+class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi,
    ),
  ];
  const snippets = [
    ...html.matchAll(
      /<(?:a|div)[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div)>/gi,
    ),
  ];
  const raw = links.map((match, index) => {
    let url = decodeEntities(match[1] ?? "");
    if (url.startsWith("//")) url = `https:${url}`;
    if (url.includes("duckduckgo.com/l/")) {
      try {
        const parsed = new URL(url);
        const target = parsed.searchParams.get("uddg");
        if (target) url = target;
      } catch {
        // Keep the original URL.
      }
    }
    return {
      title: cleanText(match[2] ?? ""),
      url,
      snippet: cleanText(snippets[index]?.[1] ?? ""),
    };
  });
  const results = normalizeResults(raw, maxResults);
  if (results.length === 0) {
    throw new Error(
      "DuckDuckGo returned no parsable results. It may be rate-limiting this IP; configure Tavily, Brave, or SearXNG in Settings → Search.",
    );
  }
  return results;
}

async function searchTavily(
  config: SearchConfig,
  query: string,
  maxResults: number,
  signal: AbortSignal,
): Promise<SearchResult[]> {
  const apiKey = config.apiKey?.trim();
  if (!apiKey) throw new Error("Tavily search requires an API key in Settings → Search.");
  const response = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      api_key: apiKey,
      query,
      max_results: maxResults,
      search_depth: "basic",
      include_answer: false,
      include_raw_content: false,
    }),
    signal: combineSignal(signal, 25_000),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`Tavily returned HTTP ${response.status}${body ? `: ${truncate(body, 300)}` : ""}`);
  }
  const data = (await response.json()) as { results?: Array<Record<string, unknown>> };
  return normalizeResults(data.results ?? [], maxResults);
}

async function searchBrave(
  config: SearchConfig,
  query: string,
  maxResults: number,
  signal: AbortSignal,
): Promise<SearchResult[]> {
  const apiKey = config.apiKey?.trim();
  if (!apiKey) throw new Error("Brave Search requires an API key in Settings → Search.");
  const url = new URL("https://api.search.brave.com/res/v1/web/search");
  url.searchParams.set("q", query);
  url.searchParams.set("count", String(maxResults));
  const response = await fetch(url, {
    headers: {
      Accept: "application/json",
      "X-Subscription-Token": apiKey,
    },
    signal: combineSignal(signal, 25_000),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`Brave Search returned HTTP ${response.status}${body ? `: ${truncate(body, 300)}` : ""}`);
  }
  const data = (await response.json()) as {
    web?: { results?: Array<Record<string, unknown>> };
  };
  return normalizeResults(data.web?.results ?? [], maxResults);
}

async function searchSearxng(
  config: SearchConfig,
  query: string,
  maxResults: number,
  signal: AbortSignal,
): Promise<SearchResult[]> {
  const base = config.baseUrl?.trim().replace(/\/+$/, "");
  if (!base) throw new Error("SearXNG requires an instance URL in Settings → Search.");
  const url = new URL(`${base}/search`);
  url.searchParams.set("q", query);
  url.searchParams.set("format", "json");
  const response = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": USER_AGENT },
    signal: combineSignal(signal, 25_000),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`SearXNG returned HTTP ${response.status}${body ? `: ${truncate(body, 300)}` : ""}`);
  }
  const data = (await response.json()) as { results?: Array<Record<string, unknown>> };
  return normalizeResults(data.results ?? [], maxResults);
}

export async function runWebSearch(
  config: SearchConfig,
  query: string,
  signal?: AbortSignal,
): Promise<SearchResult[]> {
  const trimmed = query.trim();
  if (!trimmed) throw new Error("Search query is empty.");
  const maxResults = Math.min(Math.max(config.maxResults ?? 5, 1), 10);
  const backend: SearchBackend = config.backend;
  switch (backend) {
    case "duckduckgo":
      return searchDuckDuckGo(trimmed, maxResults, signal ?? new AbortController().signal);
    case "tavily":
      return searchTavily(config, trimmed, maxResults, signal ?? new AbortController().signal);
    case "brave":
      return searchBrave(config, trimmed, maxResults, signal ?? new AbortController().signal);
    case "searxng":
      return searchSearxng(config, trimmed, maxResults, signal ?? new AbortController().signal);
    case "none":
      throw new Error("Web search is disabled in Settings → Search.");
    default:
      throw new Error(`Unknown search backend: ${String(backend)}`);
  }
}

async function readLimited(response: Response, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) {
    return { text: await response.text(), truncated: false };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        chunks.push(value.subarray(0, Math.max(0, maxBytes - total)));
        truncated = true;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return {
    text: Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8"),
    truncated,
  };
}

export interface FetchedPage {
  url: string;
  title?: string;
  text: string;
  truncated: boolean;
}

export async function fetchReadablePage(
  rawUrl: string,
  maxChars: number,
  signal?: AbortSignal,
): Promise<FetchedPage> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("Invalid URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only http:// and https:// URLs can be fetched.");
  }
  let response: Response;
  try {
    response = await fetch(url, {
      redirect: "follow",
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "text/html,application/xhtml+xml,text/plain,application/json;q=0.8,*/*;q=0.5",
      },
      signal: combineSignal(signal, 25_000),
    });
  } catch (error) {
    throw new Error(`Could not fetch ${url.hostname}: ${errorMessage(error)}`);
  }
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText} for ${url.href}`);
  }
  const contentType = response.headers.get("content-type") ?? "";
  const { text: raw, truncated: transportTruncated } = await readLimited(response, 2_000_000);
  let title: string | undefined;
  let text: string;
  if (contentType.includes("html") || /^\s*</.test(raw)) {
    const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (titleMatch) title = cleanText(titleMatch[1] ?? "");
    text = htmlToText(raw);
  } else if (
    contentType.includes("text/") ||
    contentType.includes("json") ||
    contentType.includes("xml") ||
    contentType === ""
  ) {
    text = raw;
  } else {
    throw new Error(`Unsupported content type (${contentType || "unknown"}). This tool reads HTML and text.`);
  }
  const clipped = text.length > maxChars;
  const page: FetchedPage = {
    url: response.url || url.href,
    text: truncate(text, maxChars),
    truncated: clipped || transportTruncated,
  };
  if (title) page.title = title;
  return page;
}
