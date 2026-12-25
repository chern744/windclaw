import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { clamp } from "./util.ts";
import type {
  AppConfig,
  ModelInfo,
  PermissionMode,
  ProviderConfig,
  ProviderKind,
  QqBotConfig,
  SearchBackend,
  SearchConfig,
} from "./types.ts";

export interface ProviderPreset {
  id: string;
  label: string;
  kind: ProviderKind;
  baseUrl: string;
  keyEnv: string;
  vision: boolean;
  nativeSearch: boolean;
  description: string;
}

export interface SearchBackendInfo {
  id: SearchBackend;
  label: string;
  needsKey: boolean;
  needsUrl: boolean;
  description: string;
}

export interface ProviderSummary {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  hasKey: boolean;
  keyHint?: string;
  keySource: "config" | "env" | "none";
  vision: boolean;
  nativeSearch: boolean;
  maxTokens?: number;
  thinkingBudgetTokens?: number;
  models: ModelInfo[];
}

export interface SearchSummary {
  backend: SearchBackend;
  hasKey: boolean;
  keyHint?: string;
  baseUrl?: string;
  maxResults: number;
}

export interface ConfigSummary {
  providers: ProviderSummary[];
  defaultProvider?: string;
  defaultModel?: string;
  search: SearchSummary;
  allowWrite: boolean;
  allowShell: boolean;
  allowBrowser: boolean;
  browserHeadless: boolean;
  permissionMode: PermissionMode;
  browserPath?: string;
  shellTimeoutSeconds: number;
  systemPromptExtra?: string;
  systemIdentity?: string;
  qqbot?: {
    appId: string;
    hasSecret: boolean;
    secretHint?: string;
    owner?: string;
    enabled: boolean;
    transcribeProvider?: string;
    transcribeModel?: string;
    historyLimit?: number;
  };
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: "openai",
    label: "OpenAI",
    kind: "openai",
    baseUrl: "https://api.openai.com/v1",
    keyEnv: "OPENAI_API_KEY",
    vision: true,
    nativeSearch: false,
    description: "OpenAI and OpenAI-compatible chat completions.",
  },
  {
    id: "anthropic",
    label: "Anthropic",
    kind: "anthropic",
    baseUrl: "https://api.anthropic.com",
    keyEnv: "ANTHROPIC_API_KEY",
    vision: true,
    nativeSearch: true,
    description: "Claude models, with Anthropic's server-side web search.",
  },
  {
    id: "google",
    label: "Google Gemini",
    kind: "google",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    keyEnv: "GEMINI_API_KEY",
    vision: true,
    nativeSearch: true,
    description: "Gemini models, with Google Search grounding.",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    kind: "openai",
    baseUrl: "https://openrouter.ai/api/v1",
    keyEnv: "OPENROUTER_API_KEY",
    vision: true,
    nativeSearch: false,
    description: "One key for many models through an OpenAI-compatible API.",
  },
  {
    id: "groq",
    label: "Groq",
    kind: "openai",
    baseUrl: "https://api.groq.com/openai/v1",
    keyEnv: "GROQ_API_KEY",
    vision: true,
    nativeSearch: false,
    description: "Fast OpenAI-compatible inference.",
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    kind: "openai",
    baseUrl: "https://api.deepseek.com/v1",
    keyEnv: "DEEPSEEK_API_KEY",
    vision: false,
    nativeSearch: false,
    description: "DeepSeek's OpenAI-compatible endpoint.",
  },
  {
    id: "ollama",
    label: "Ollama",
    kind: "openai",
    baseUrl: "http://127.0.0.1:11434/v1",
    keyEnv: "",
    vision: true,
    nativeSearch: false,
    description: "Local models through Ollama. No API key needed.",
  },
  {
    id: "lmstudio",
    label: "LM Studio",
    kind: "openai",
    baseUrl: "http://127.0.0.1:1234/v1",
    keyEnv: "",
    vision: true,
    nativeSearch: false,
    description: "Local models through LM Studio. No API key needed.",
  },
  {
    id: "custom",
    label: "Custom provider",
    kind: "openai",
    baseUrl: "",
    keyEnv: "",
    vision: true,
    nativeSearch: false,
    description: "Any OpenAI-compatible, Anthropic, or Gemini-compatible endpoint.",
  },
];

export const SEARCH_BACKENDS: SearchBackendInfo[] = [
  {
    id: "duckduckgo",
    label: "DuckDuckGo",
    needsKey: false,
    needsUrl: false,
    description: "No API key required. Best-effort HTML search.",
  },
  {
    id: "tavily",
    label: "Tavily",
    needsKey: true,
    needsUrl: false,
    description: "AI-focused search API with clean results.",
  },
  {
    id: "brave",
    label: "Brave Search",
    needsKey: true,
    needsUrl: false,
    description: "Independent web index. Requires a subscription token.",
  },
  {
    id: "searxng",
    label: "SearXNG",
    needsKey: false,
    needsUrl: true,
    description: "Your own SearXNG instance's JSON search endpoint.",
  },
  {
    id: "none",
    label: "Disabled",
    needsKey: false,
    needsUrl: false,
    description: "No web search tool. Native provider search still applies.",
  },
];

const KIND_ENV_KEYS: Record<ProviderKind, string[]> = {
  openai: ["OPENAI_API_KEY"],
  anthropic: ["ANTHROPIC_API_KEY"],
  google: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
};

const KINDS: ProviderKind[] = ["openai", "anthropic", "google"];
const SEARCH_IDS = new Set<SearchBackend>([
  "duckduckgo",
  "tavily",
  "brave",
  "searxng",
  "none",
]);

export function windclawHome(): string {
  const configured = process.env.WINDCLAW_HOME?.trim();
  if (configured) return path.resolve(configured);
  return path.join(os.homedir(), ".windclaw");
}

export function configPath(): string {
  return path.join(windclawHome(), "config.json");
}

export function presetFor(provider: Pick<ProviderConfig, "id" | "kind">): ProviderPreset | undefined {
  return (
    PROVIDER_PRESETS.find((preset) => preset.id === provider.id) ??
    PROVIDER_PRESETS.find((preset) => preset.kind === provider.kind && preset.baseUrl)
  );
}

export function defaultBaseUrl(kind: ProviderKind): string {
  return PROVIDER_PRESETS.find((preset) => preset.kind === kind && preset.baseUrl)?.baseUrl ?? "";
}

export function envKeyFor(provider: ProviderConfig): { key?: string; source: "env" | "none" } {
  const names: string[] = [];
  if (provider.apiKeyEnv) names.push(provider.apiKeyEnv);
  names.push(`${provider.id.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`);
  names.push(...KIND_ENV_KEYS[provider.kind]);
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return { key: value, source: "env" };
  }
  return { source: "none" };
}

export function resolveApiKey(provider: ProviderConfig): string {
  const stored = provider.apiKey?.trim();
  if (stored) return stored;
  return envKeyFor(provider).key ?? "";
}

export function resolveBaseUrl(provider: ProviderConfig, kind: ProviderKind = provider.kind): string {
  return (provider.baseUrl || defaultBaseUrl(kind)).replace(/\/+$/, "");
}

export function defaultConfig(): AppConfig {
  return {
    providers: [],
    search: { backend: "duckduckgo", maxResults: 5 },
    allowWrite: true,
    allowShell: true,
    allowBrowser: true,
    browserHeadless: false,
    permissionMode: "ask",
    shellTimeoutSeconds: 600,
  };
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function normalizePermissionMode(value: unknown): PermissionMode {
  return value === "allow" || value === "deny" ? value : "ask";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function normalizeModels(value: unknown): ModelInfo[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const models: ModelInfo[] = [];
  for (const entry of value) {
    if (typeof entry === "string") {
      const id = entry.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      models.push({ id });
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const raw = entry as Record<string, unknown>;
    const id = asString(raw.id).trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const model: ModelInfo = { id };
    const name = asString(raw.name).trim();
    if (name) model.name = name;
    if (typeof raw.contextWindow === "number" && Number.isFinite(raw.contextWindow)) {
      model.contextWindow = raw.contextWindow;
    }
    models.push(model);
  }
  return models.slice(0, 800);
}

export function normalizeProvider(raw: unknown, index: number): ProviderConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const kind = KINDS.includes(record.kind as ProviderKind)
    ? (record.kind as ProviderKind)
    : "openai";
  const fallbackPreset = PROVIDER_PRESETS.find(
    (preset) => preset.id === record.id || preset.kind === kind,
  );
  const rawId = asString(record.id).trim().toLowerCase();
  const id = rawId.replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) ||
    `provider-${index + 1}`;
  const name = asString(record.name).trim() || fallbackPreset?.label || id;
  const baseUrl = asString(record.baseUrl).trim().replace(/\/+$/, "");
  const apiKey = asString(record.apiKey).trim();
  const apiKeyEnv = asString(record.apiKeyEnv).trim();
  const provider: ProviderConfig = {
    id,
    name,
    kind,
    baseUrl,
    models: normalizeModels(record.models),
    vision: typeof record.vision === "boolean" ? record.vision : true,
    nativeSearch:
      typeof record.nativeSearch === "boolean"
        ? record.nativeSearch
        : kind === "anthropic" || kind === "google",
  };
  if (apiKey) provider.apiKey = apiKey;
  if (apiKeyEnv) provider.apiKeyEnv = apiKeyEnv;
  if (record.filesApi === true) provider.filesApi = true;
  if (typeof record.maxTokens === "number" && Number.isFinite(record.maxTokens)) {
    provider.maxTokens = Math.round(clamp(record.maxTokens, 256, 131_072));
  }
  if (
    typeof record.thinkingBudgetTokens === "number" &&
    Number.isFinite(record.thinkingBudgetTokens)
  ) {
    provider.thinkingBudgetTokens = Math.round(clamp(record.thinkingBudgetTokens, 0, 131_072));
  }
  return provider;
}

function normalizeSearch(raw: unknown): SearchConfig {
  const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const backend = SEARCH_IDS.has(record.backend as SearchBackend)
    ? (record.backend as SearchBackend)
    : "duckduckgo";
  const search: SearchConfig = {
    backend,
    maxResults:
      typeof record.maxResults === "number" && Number.isFinite(record.maxResults)
        ? Math.round(clamp(record.maxResults, 1, 10))
        : 5,
  };
  const apiKey = asString(record.apiKey).trim();
  const baseUrl = asString(record.baseUrl).trim().replace(/\/+$/, "");
  if (apiKey) search.apiKey = apiKey;
  if (baseUrl) search.baseUrl = baseUrl;
  return search;
}

export function normalizeConfig(raw: unknown): AppConfig {
  const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const providers: ProviderConfig[] = [];
  const ids = new Set<string>();
  if (Array.isArray(record.providers)) {
    for (const entry of record.providers) {
      const provider = normalizeProvider(entry, providers.length);
      if (!provider || ids.has(provider.id)) continue;
      ids.add(provider.id);
      providers.push(provider);
    }
  }
  const config: AppConfig = {
    providers,
    search: normalizeSearch(record.search),
    allowWrite: typeof record.allowWrite === "boolean" ? record.allowWrite : true,
    allowShell: typeof record.allowShell === "boolean" ? record.allowShell : true,
    allowBrowser: typeof record.allowBrowser === "boolean" ? record.allowBrowser : true,
    browserHeadless: record.browserHeadless === true,
    permissionMode: normalizePermissionMode(record.permissionMode),
    shellTimeoutSeconds:
      typeof record.shellTimeoutSeconds === "number" && Number.isFinite(record.shellTimeoutSeconds)
        ? Math.round(clamp(record.shellTimeoutSeconds, 10, 3600))
        : 600,
  };
  const defaultProvider = asString(record.defaultProvider).trim();
  const defaultModel = asString(record.defaultModel).trim();
  if (defaultProvider && providers.some((provider) => provider.id === defaultProvider)) {
    config.defaultProvider = defaultProvider;
  }
  if (defaultModel) config.defaultModel = defaultModel;
  const systemPromptExtra = asString(record.systemPromptExtra).trim();
  if (systemPromptExtra) config.systemPromptExtra = systemPromptExtra;
  const systemIdentity = asString(record.systemIdentity).trim();
  if (systemIdentity) config.systemIdentity = systemIdentity.slice(0, 2_000);
  const workspace = asString(record.workspace).trim();
  if (workspace) config.workspace = path.resolve(workspace);
  const browserPath = asString(record.browserPath).trim();
  if (browserPath) {
    const expanded =
      browserPath === "~"
        ? os.homedir()
        : browserPath.startsWith("~/") || browserPath.startsWith("~\\")
          ? path.join(os.homedir(), browserPath.slice(2))
          : browserPath;
    config.browserPath = path.resolve(expanded);
  }

  const qqbotRecord = asRecord(record.qqbot);
  if (qqbotRecord) {
    const appId = asString(qqbotRecord.appId).trim().slice(0, 64);
    const appSecret = asString(qqbotRecord.appSecret).trim().slice(0, 128);
    const owner = asString(qqbotRecord.owner).trim().slice(0, 128);
    const transcribeProvider = asString(qqbotRecord.transcribeProvider).trim().slice(0, 64);
    const transcribeModel = asString(qqbotRecord.transcribeModel).trim().slice(0, 128);
    const historyLimitRaw = Number(qqbotRecord.historyLimit);
    const historyLimit =
      Number.isFinite(historyLimitRaw) && historyLimitRaw > 0
        ? Math.round(clamp(historyLimitRaw, 1, 500))
        : 0;
    const qqbot: QqBotConfig = { appId };
    if (appSecret) qqbot.appSecret = appSecret;
    if (owner) qqbot.owner = owner;
    if (transcribeProvider) qqbot.transcribeProvider = transcribeProvider;
    if (transcribeModel) qqbot.transcribeModel = transcribeModel;
    if (historyLimit) qqbot.historyLimit = historyLimit;
    qqbot.enabled =
      typeof qqbotRecord.enabled === "boolean"
        ? qqbotRecord.enabled
        : Boolean(appId && appSecret);
    if (appId || appSecret || owner || transcribeProvider || transcribeModel || historyLimit) {
      config.qqbot = qqbot;
    }
  }
  return config;
}

function providersFromEnvironment(config: AppConfig): ProviderConfig[] {
  if (config.providers.length > 0) return [];
  const result: ProviderConfig[] = [];
  for (const preset of PROVIDER_PRESETS) {
    if (preset.id === "custom" || !preset.keyEnv) continue;
    const key = process.env[preset.keyEnv]?.trim();
    const googleFallback =
      preset.kind === "google" ? process.env.GOOGLE_API_KEY?.trim() : "";
    if (!key && !googleFallback) continue;
    result.push({
      id: preset.id,
      name: preset.label,
      kind: preset.kind,
      baseUrl: preset.baseUrl,
      apiKeyEnv: preset.keyEnv,
      models: [],
      vision: preset.vision,
      nativeSearch: preset.nativeSearch,
    });
  }
  return result;
}

export function loadConfig(): AppConfig {
  let raw: unknown = {};
  try {
    raw = JSON.parse(fs.readFileSync(configPath(), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`Could not read ${configPath()}: ${(error as Error).message}`);
    }
  }
  const config = normalizeConfig(raw);
  const envProviders = providersFromEnvironment(config);
  if (envProviders.length > 0) {
    config.providers.push(...envProviders);
    config.defaultProvider ??= envProviders[0]?.id;
  }
  return config;
}

export function saveConfig(config: AppConfig): void {
  const normalized = normalizeConfig(config);
  fs.mkdirSync(windclawHome(), { recursive: true });
  const target = configPath();
  const temp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(normalized, null, 2)}\n`, "utf8");
  try {
    fs.chmodSync(temp, 0o600);
  } catch {
    // Windows does not implement POSIX permissions.
  }
  fs.renameSync(temp, target);
}

function keySummary(provider: ProviderConfig): {
  hasKey: boolean;
  keyHint?: string;
  keySource: "config" | "env" | "none";
} {
  const stored = provider.apiKey?.trim();
  if (stored) {
    return {
      hasKey: true,
      keyHint: stored.length <= 8 ? "saved" : `…${stored.slice(-4)}`,
      keySource: "config",
    };
  }
  const env = envKeyFor(provider);
  if (env.key) {
    return {
      hasKey: true,
      keyHint: env.key.length <= 8 ? "env" : `…${env.key.slice(-4)}`,
      keySource: "env",
    };
  }
  return { hasKey: false, keySource: "none" };
}

export function summarizeConfig(config: AppConfig): ConfigSummary {
  const searchKey = config.search.apiKey?.trim();
  const summary: ConfigSummary = {
    providers: config.providers.map((provider) => {
      const key = keySummary(provider);
      const item: ProviderSummary = {
        id: provider.id,
        name: provider.name,
        kind: provider.kind,
        baseUrl: resolveBaseUrl(provider),
        hasKey: key.hasKey,
        keySource: key.keySource,
        vision: provider.vision !== false,
        nativeSearch: provider.nativeSearch === true,
        models: provider.models ?? [],
      };
      if (key.keyHint) item.keyHint = key.keyHint;
      if (provider.maxTokens) item.maxTokens = provider.maxTokens;
      if (provider.thinkingBudgetTokens) item.thinkingBudgetTokens = provider.thinkingBudgetTokens;
      return item;
    }),
    search: {
      backend: config.search.backend,
      hasKey: Boolean(searchKey),
      maxResults: config.search.maxResults ?? 5,
    },
    allowWrite: config.allowWrite,
    allowShell: config.allowShell !== false,
    allowBrowser: config.allowBrowser !== false,
    browserHeadless: config.browserHeadless === true,
    permissionMode: normalizePermissionMode(config.permissionMode),
    shellTimeoutSeconds: config.shellTimeoutSeconds ?? 600,
  };
  if (config.browserPath) summary.browserPath = config.browserPath;
  if (config.defaultProvider) summary.defaultProvider = config.defaultProvider;
  if (config.defaultModel) summary.defaultModel = config.defaultModel;
  if (config.search.baseUrl) summary.search.baseUrl = config.search.baseUrl;
  if (searchKey) summary.search.keyHint = `…${searchKey.slice(-4)}`;
  if (config.systemPromptExtra) summary.systemPromptExtra = config.systemPromptExtra;
  if (config.systemIdentity) summary.systemIdentity = config.systemIdentity;
  if (config.qqbot?.appId) {
    const secret = config.qqbot.appSecret?.trim() ?? "";
    summary.qqbot = {
      appId: config.qqbot.appId,
      hasSecret: secret.length > 0,
      owner: config.qqbot.owner,
      enabled: config.qqbot.enabled === true,
    };
    if (config.qqbot.transcribeProvider) summary.qqbot.transcribeProvider = config.qqbot.transcribeProvider;
    if (config.qqbot.transcribeModel) summary.qqbot.transcribeModel = config.qqbot.transcribeModel;
    if (config.qqbot.historyLimit) summary.qqbot.historyLimit = config.qqbot.historyLimit;
    if (secret) summary.qqbot.secretHint = secret.length <= 8 ? "saved" : `…${secret.slice(-4)}`;
  }
  return summary;
}

export function publicPresets(): Array<Omit<ProviderPreset, "keyEnv">> {
  return PROVIDER_PRESETS.map(({ keyEnv: _keyEnv, ...preset }) => preset);
}
