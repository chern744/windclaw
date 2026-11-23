import { escapeAttr, escapeHtml, renderMarkdown, safeUrl } from "./markdown.js";

const $ = (id) => document.getElementById(id);

const state = {
  boot: null,
  config: null,
  sessions: [],
  presets: [],
  searchBackends: [],
  providerId: null,
  model: "",
  sessionId: null,
  session: null,
  sessionMeta: null,
  busy: false,
  controller: null,
  stopRequested: false,
  live: null,
  attachments: [],
  autoScroll: true,
  settings: null,
  settingsDirty: false,
  settingsTab: "providers",
  modelMenuOpen: false,
  modelMenuQuery: "",
  fatal: false,
  loadToken: 0,
};

const dom = {};

const STORAGE_SELECTION = "windclaw.selection";
const STORAGE_LAST_SESSION = "windclaw.lastSession";
const MAX_IMAGES = 6;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

const ICONS = {
  search:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="M16.5 16.5L21 21" /></svg>',
  refresh:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 5v5h-5M4 19v-5h5" /><path d="M19 10a7 7 0 0 0-12-3L4 10M5 14a7 7 0 0 0 12 3l3-3" /></svg>',
  check: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>',
  globe:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5" /><path d="M3.5 12h17M12 3.5c2.5 2.6 3.7 5.5 3.7 8.5s-1.2 5.9-3.7 8.5c-2.5-2.6-3.7-5.5-3.7-8.5S9.5 6.1 12 3.5z" /></svg>',
  file:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3.5h7l5 5V20a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 20z" /><path d="M13 3.5V9h5" /></svg>',
  pencil:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20l4.5-1L19 8.5a2.1 2.1 0 0 0-3-3L5.5 16z" /><path d="M14.5 6.5l3 3" /></svg>',
  folder:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7.5h6l2 2h9v9a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 18.5z" /></svg>',
  link:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 13.5a3.5 3.5 0 0 0 5 0l3-3a3.5 3.5 0 0 0-5-5l-1.5 1.5" /><path d="M14 10.5a3.5 3.5 0 0 0-5 0l-3 3a3.5 3.5 0 0 0 5 5l1.5-1.5" /></svg>',
  wrench:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.5 6.5a4 4 0 0 0-5 5L4 17l3 3 5.5-5.5a4 4 0 0 0 5-5l-2.5 2.5-2.5-2.5z" /></svg>',
  compass:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5" /><path d="M15.5 8.5l-2 5-5 2 2-5z" /></svg>',
  spark:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5L18 18M18 6l-2.5 2.5M8.5 15.5L6 18" /></svg>',
  bug:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="8" width="10" height="11" rx="4" /><path d="M9 8V6a3 3 0 0 1 6 0v2M4 11h3M17 11h3M4 16h3M17 16h3" /></svg>',
  book:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v16H6.5A2.5 2.5 0 0 0 4 21z" /><path d="M4 18.5A2.5 2.5 0 0 1 6.5 16H20" /></svg>',
};

const SUGGESTIONS = [
  {
    icon: "compass",
    title: "Map this workspace",
    sub: "See how the project fits together.",
    prompt:
      "Explore this workspace. List the important files, explain the architecture, and point out anything I should know before making changes.",
  },
  {
    icon: "bug",
    title: "Debug an issue",
    sub: "Trace a problem and apply a focused fix.",
    prompt:
      "Help me debug an issue in this workspace. Start by inspecting the project structure and identifying likely problem areas. Ask me what is failing if you need more detail.",
  },
  {
    icon: "spark",
    title: "Build a small feature",
    sub: "Turn an idea into working code.",
    prompt:
      "Build a small, self-contained feature in this workspace. First inspect the project conventions, then implement it with a brief summary of the changes.",
  },
  {
    icon: "book",
    title: "Research something",
    sub: "Search the web and summarise sources.",
    prompt:
      "Research the latest developments on a topic I care about. Use web search if available, compare sources, and summarise the key findings with links.",
  },
];

/* ---------- small helpers ---------- */

function el(tag, className) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  return node;
}

function qs(selector, root = document) {
  return root.querySelector(selector);
}

function qsa(selector, root = document) {
  return [...root.querySelectorAll(selector)];
}

function readStorage(key) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key, value) {
  try {
    if (value === null || value === undefined) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // Storage can be unavailable in private windows; preferences are optional.
  }
}

function readSelection() {
  try {
    const raw = readStorage(STORAGE_SELECTION);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    return {
      providerId: typeof parsed.providerId === "string" ? parsed.providerId : "",
      model: typeof parsed.model === "string" ? parsed.model : "",
    };
  } catch {
    return null;
  }
}

function persistSelection() {
  writeStorage(
    STORAGE_SELECTION,
    state.providerId ? JSON.stringify({ providerId: state.providerId, model: state.model }) : null,
  );
}

function currentProvider() {
  if (!state.config || !state.providerId) return null;
  return state.config.providers.find((provider) => provider.id === state.providerId) ?? null;
}

function providerById(id) {
  return state.config?.providers.find((provider) => provider.id === id) ?? null;
}

function providerHasNativeSearch(provider) {
  return Boolean(
    provider &&
      provider.nativeSearch === true &&
      (provider.kind === "anthropic" || provider.kind === "google"),
  );
}

function providerHasVision(provider) {
  return Boolean(provider && provider.vision !== false);
}

function isLocalUrl(value) {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host === "0.0.0.0" ||
      host.endsWith(".local")
    );
  } catch {
    return false;
  }
}

function backendLabel(id) {
  return state.searchBackends.find((backend) => backend.id === id)?.label ?? id;
}

function formatNumber(value) {
  return new Intl.NumberFormat().format(value);
}

function formatClock(timestamp) {
  const date = new Date(timestamp || Date.now());
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function formatUsage(usage) {
  if (!usage) return "";
  const bits = [];
  if (typeof usage.input === "number" && usage.input > 0) bits.push(`${formatNumber(usage.input)} in`);
  if (typeof usage.output === "number" && usage.output > 0) bits.push(`${formatNumber(usage.output)} out`);
  return bits.join(" · ");
}

function formatContext(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return "";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value % 1_000_000 ? 1 : 0)}M ctx`;
  if (value >= 1000) return `${Math.round(value / 1000)}k ctx`;
  return `${value} ctx`;
}

function formatRelative(timestamp) {
  const diff = Date.now() - Number(timestamp || 0);
  if (diff < 60_000) return "now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)}d`;
  return new Date(timestamp).toLocaleDateString([], { month: "short", day: "numeric" });
}

function sessionGroup(timestamp) {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (timestamp >= today) return "Today";
  if (timestamp >= today - 86_400_000) return "Yesterday";
  if (timestamp >= today - 7 * 86_400_000) return "Previous 7 days";
  if (timestamp >= today - 30 * 86_400_000) return "Previous 30 days";
  return "Older";
}

function prettyToolName(name) {
  const labels = {
    read: "Read",
    write: "Write",
    edit: "Edit",
    ls: "List",
    grep: "Grep",
    web_search: "Web search",
    fetch_url: "Fetch URL",
  };
  if (labels[name]) return labels[name];
  const text = String(name || "tool").replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function toolIcon(name) {
  if (name === "read") return ICONS.file;
  if (name === "write" || name === "edit") return ICONS.pencil;
  if (name === "ls") return ICONS.folder;
  if (name === "grep") return ICONS.search;
  if (name === "web_search") return ICONS.globe;
  if (name === "fetch_url") return ICONS.link;
  return ICONS.wrench;
}

function toolTitle(name, args) {
  const record = args && typeof args === "object" ? args : {};
  const filePath = typeof record.path === "string" ? record.path : "";
  if (name === "read" || name === "write" || name === "edit") {
    return filePath ? `${name} ${filePath}` : name;
  }
  if (name === "ls") return `ls ${filePath || "."}`;
  if (name === "grep") return typeof record.pattern === "string" ? `grep ${record.pattern}` : "grep";
  if (name === "web_search") {
    return typeof record.query === "string" ? `search “${record.query}”` : "web search";
  }
  if (name === "fetch_url") return typeof record.url === "string" ? `fetch ${record.url}` : "fetch";
  return name;
}

function truncate(value, max) {
  const text = String(value ?? "");
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function isAbortError(error) {
  return error?.name === "AbortError" || /\baborted\b/i.test(String(error?.message ?? ""));
}

async function apiRequest(path, options = {}) {
  const init = { method: options.method ?? "GET", signal: options.signal, headers: { ...(options.headers ?? {}) } };
  if (options.body !== undefined) {
    init.body = typeof options.body === "string" ? options.body : JSON.stringify(options.body);
    init.headers["Content-Type"] = "application/json";
  }
  let response;
  try {
    response = await fetch(path, init);
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw new Error(`Could not reach the local server: ${error?.message ?? error}`);
  }
  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!response.ok) {
    const message =
      data && typeof data.error === "string"
        ? data.error
        : text.trim() || `Request failed (${response.status}).`;
    throw new Error(message);
  }
  if (data === null) throw new Error("The server returned an invalid response.");
  return data;
}

async function responseFailure(response) {
  const text = await response.text().catch(() => "");
  if (text) {
    try {
      const data = JSON.parse(text);
      if (data && typeof data.error === "string") return data.error;
    } catch {
      // Use the raw response below.
    }
    return truncate(text.replace(/\s+/g, " ").trim(), 500);
  }
  return `Request failed (${response.status}).`;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = el("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  }
}

/* ---------- boot / topbar ---------- */

function cacheDom() {
  dom.scrim = $("scrim");
  dom.sidebar = $("sidebar");
  dom.closeSidebar = $("close-sidebar");
  dom.openSidebar = $("open-sidebar");
  dom.brand = $("brand");
  dom.brandVersion = $("brand-version");
  dom.newChat = $("new-chat");
  dom.sessionList = $("session-list");
  dom.emptySessions = $("empty-sessions");
  dom.settingsBtn = $("settings-btn");
  dom.workspacePath = $("workspace-path");
  dom.workspace = $("workspace");
  dom.modelBtn = $("model-btn");
  dom.modelProvider = $("model-provider");
  dom.modelName = $("model-name");
  dom.modelMenu = $("model-menu");
  dom.readonlyPill = $("readonly-pill");
  dom.searchPill = $("search-pill");
  dom.searchPillText = $("search-pill-text");
  dom.visionPill = $("vision-pill");
  dom.visionPillText = $("vision-pill-text");
  dom.chat = $("chat");
  dom.messages = $("messages");
  dom.emptyState = $("empty-state");
  dom.composer = $("composer");
  dom.input = $("input");
  dom.attachments = $("attachments");
  dom.attachBtn = $("attach-btn");
  dom.fileInput = $("file-input");
  dom.sendBtn = $("send-btn");
  dom.stopBtn = $("stop-btn");
  dom.composerStatus = $("composer-status");
  dom.settingsLayer = $("settings-layer");
  dom.settingsPath = $("settings-path");
  dom.settingsClose = $("settings-close");
  dom.settingsCancel = $("settings-cancel");
  dom.settingsSave = $("settings-save");
  dom.settingsTabs = $("settings-tabs");
  dom.providerCards = $("provider-cards");
  dom.presetSelect = $("preset-select");
  dom.addProvider = $("add-provider");
  dom.searchBackend = $("search-backend");
  dom.searchBackendHint = $("search-backend-hint");
  dom.searchKeyField = $("search-key-field");
  dom.searchKey = $("search-key");
  dom.searchKeyHint = $("search-key-hint");
  dom.clearSearchKey = $("clear-search-key");
  dom.searchUrlField = $("search-url-field");
  dom.searchUrl = $("search-url");
  dom.searchCount = $("search-count");
  dom.searchTestInput = $("search-test-input");
  dom.searchTestBtn = $("search-test-btn");
  dom.searchTestResult = $("search-test-result");
  dom.allowWrite = $("allow-write");
  dom.maxSteps = $("max-steps");
  dom.systemExtra = $("system-extra");
  dom.readonlyNote = $("readonly-note");
  dom.workspaceInput = $("workspace-input");
  dom.workspaceApply = $("workspace-apply");
  dom.workspaceHint = $("workspace-hint");
  dom.saveState = $("save-state");
  dom.lightboxLayer = $("lightbox-layer");
  dom.lightboxImg = $("lightbox-img");
  dom.lightboxClose = $("lightbox-close");
  dom.toasts = $("toasts");
}

function applyBootstrap(data) {
  state.boot = data;
  state.presets = Array.isArray(data.presets) ? data.presets : [];
  state.searchBackends = Array.isArray(data.searchBackends) ? data.searchBackends : [];
  state.sessions = Array.isArray(data.sessions) ? data.sessions : [];
  state.config = {
    providers: Array.isArray(data.providers) ? data.providers : [],
    defaultProvider: data.defaultProvider,
    defaultModel: data.defaultModel,
    search: data.search ?? { backend: "duckduckgo", hasKey: false, maxResults: 5 },
    allowWrite: data.allowWrite !== false,
    maxSteps: typeof data.maxSteps === "number" ? data.maxSteps : 10,
    systemPromptExtra: data.systemPromptExtra,
  };
}

function applyConfigSummary(summary) {
  state.config = {
    providers: Array.isArray(summary.providers) ? summary.providers : [],
    defaultProvider: summary.defaultProvider,
    defaultModel: summary.defaultModel,
    search: summary.search ?? state.config?.search ?? { backend: "duckduckgo", hasKey: false, maxResults: 5 },
    allowWrite: summary.allowWrite !== false,
    maxSteps: typeof summary.maxSteps === "number" ? summary.maxSteps : 10,
    systemPromptExtra: summary.systemPromptExtra,
  };
  if (state.boot) {
    state.boot.defaultProvider = summary.defaultProvider;
    state.boot.defaultModel = summary.defaultModel;
    state.boot.writesEnabled = state.config.allowWrite && !state.boot.readOnly;
  }
}

function restoreSelection() {
  const saved = readSelection();
  const providers = state.config?.providers ?? [];
  let provider = saved?.providerId ? providers.find((item) => item.id === saved.providerId) : null;
  if (!provider && state.config?.defaultProvider) {
    provider = providers.find((item) => item.id === state.config.defaultProvider) ?? null;
  }
  if (!provider) provider = providers[0] ?? null;

  let model = "";
  if (provider) {
    if (saved?.providerId === provider.id && saved.model) model = saved.model;
    if (!model && state.config.defaultProvider === provider.id && state.config.defaultModel) {
      model = state.config.defaultModel;
    }
    if (!model && Array.isArray(provider.models) && provider.models.length > 0) {
      model = provider.models[0].id;
    }
  }
  state.providerId = provider?.id ?? null;
  state.model = model;
  persistSelection();
}

function displayWorkspace() {
  const workspace = state.boot?.workspace ?? "";
  const home = state.boot?.home ?? "";
  if (!workspace || !home) return workspace;
  const windowsPath = /^[a-zA-Z]:[\\/]/.test(workspace) || workspace.includes("\\");
  const strip = (value) => value.replace(/[\\/]+$/, "");
  const normalize = (value) => {
    const trimmed = strip(value);
    return windowsPath ? trimmed.toLowerCase() : trimmed;
  };
  const target = normalize(workspace);
  const base = normalize(home);
  if (target === base) return "~";
  if (target.startsWith(`${base}/`) || target.startsWith(`${base}\\`)) {
    return `~${workspace.slice(strip(home).length)}`;
  }
  return workspace;
}

function updateModelDisplay() {
  const provider = currentProvider();
  dom.modelProvider.textContent = provider ? provider.name : "Windclaw";
  if (!provider) {
    dom.modelName.textContent = state.fatal
      ? "Offline"
      : state.config?.providers?.length
        ? "Choose a provider"
        : "Set up a provider";
  } else if (state.model) {
    dom.modelName.textContent = state.model;
  } else if (Array.isArray(provider.models) && provider.models.length > 0) {
    dom.modelName.textContent = "Choose a model";
  } else {
    dom.modelName.textContent = "No models yet";
  }
  dom.modelBtn.title = provider
    ? `${provider.name}${state.model ? ` — ${state.model}` : ""}`
    : "Choose a provider and model";
  document.title = state.sessionMeta?.title && state.sessionMeta.title !== "New chat"
    ? `${state.sessionMeta.title} · Windclaw`
    : "Windclaw";
}

function updatePills() {
  const provider = currentProvider();
  const writesOff = state.fatal || state.boot?.readOnly || state.config?.allowWrite === false;
  dom.readonlyPill.classList.toggle("hidden", !writesOff);

  let searchText = "Search off";
  let searchTitle = "Web search is disabled.";
  let searchOff = true;
  if (provider) {
    if (providerHasNativeSearch(provider)) {
      searchText = "Native search";
      searchTitle = `Native web search through ${provider.name}.`;
      searchOff = false;
    } else if (state.config.search?.backend && state.config.search.backend !== "none") {
      searchText = backendLabel(state.config.search.backend);
      searchTitle = `Fallback web search: ${backendLabel(state.config.search.backend)}.`;
      searchOff = false;
    }
  }
  dom.searchPill.classList.toggle("off", searchOff);
  dom.searchPill.title = searchTitle;
  dom.searchPillText.textContent = searchText;

  const vision = providerHasVision(provider);
  dom.visionPill.classList.toggle("off", !vision);
  dom.visionPill.title = vision ? "Image input is enabled." : "Image input is disabled for this provider.";
  dom.visionPillText.textContent = vision ? "Images" : "No images";
}

function updateAttachState() {
  const provider = currentProvider();
  const disabled = state.fatal || state.busy || !provider || !providerHasVision(provider);
  dom.attachBtn.disabled = disabled;
  if (state.fatal) dom.attachBtn.title = "The local server is unavailable.";
  else if (state.busy) dom.attachBtn.title = "Wait for the current response to finish.";
  else if (!provider) dom.attachBtn.title = "Choose a provider first.";
  else if (!providerHasVision(provider)) dom.attachBtn.title = "Image input is disabled for this provider.";
  else dom.attachBtn.title = "Attach images";
}

function updateSendState() {
  const hasText = dom.input.value.trim().length > 0;
  const ready = state.attachments.some((item) => item.status === "ready");
  const uploading = state.attachments.some((item) => item.status !== "ready");
  dom.sendBtn.disabled = state.fatal || state.busy || uploading || (!hasText && !ready);
}

function updateComposerStatus() {
  if (state.busy) {
    dom.composerStatus.textContent = state.stopRequested ? "Stopping…" : "Working…";
    return;
  }
  if (state.attachments.some((item) => item.status !== "ready")) {
    dom.composerStatus.textContent = "Uploading image…";
    return;
  }
  dom.composerStatus.textContent = "";
}

function setBusy(value) {
  state.busy = value;
  dom.sendBtn.classList.toggle("hidden", value);
  dom.stopBtn.classList.toggle("hidden", !value);
  updateAttachState();
  updateSendState();
  updateComposerStatus();
  if (state.settings && dom.workspaceApply) dom.workspaceApply.disabled = value;
}

function updateTopbar() {
  updateModelDisplay();
  updatePills();
  updateAttachState();
  updateSendState();
}

function applySelection(providerId, model, options = {}) {
  state.providerId = providerId || null;
  state.model = model || "";
  persistSelection();
  updateTopbar();
  if (options.persist !== false && state.providerId) {
    apiRequest("/api/preferences", {
      method: "POST",
      body: { providerId: state.providerId, model: state.model },
    }).catch(() => {
      // Preference persistence is best-effort.
    });
  }
}

function reconcileSelection() {
  const providers = state.config?.providers ?? [];
  let provider = providers.find((item) => item.id === state.providerId) ?? null;
  if (!provider && state.config?.defaultProvider) {
    provider = providers.find((item) => item.id === state.config.defaultProvider) ?? null;
  }
  if (!provider) provider = providers[0] ?? null;

  let model = provider && provider.id === state.providerId ? state.model : "";
  if (provider) {
    const preferred = state.config.defaultProvider === provider.id ? state.config.defaultModel : "";
    if (!model) model = preferred || "";
    if (!model && Array.isArray(provider.models) && provider.models.length > 0) {
      model = provider.models[0].id;
    }
  }
  applySelection(provider?.id ?? null, model, { persist: false });
}

function showFatal(message) {
  state.fatal = true;
  state.config = { providers: [], search: { backend: "none", hasKey: false, maxResults: 5 }, allowWrite: false, maxSteps: 10 };
  updateTopbar();
  dom.input.disabled = true;
  dom.input.placeholder = "Windclaw could not reach its local server.";
  dom.attachBtn.disabled = true;
  dom.sendBtn.disabled = true;
  dom.settingsBtn.disabled = true;
  dom.emptyState.innerHTML =
    '<div class="empty-inner"><img class="empty-logo" src="/favicon.svg" alt="" />' +
    "<h1>Can’t reach Windclaw</h1>" +
    `<p class="lede">${escapeHtml(message)}</p>` +
    '<div class="setup-card"><h2>Check the server</h2>' +
    "<p>Make sure <code>windclaw serve</code> is still running in your terminal, then try again.</p>" +
    '<button type="button" class="btn primary" id="retry-bootstrap">Retry</button></div></div>';
  dom.emptyState.classList.remove("hidden");
  $("retry-bootstrap")?.addEventListener("click", () => window.location.reload());
}

async function init() {
  cacheDom();
  bindEvents();
  try {
    const data = await apiRequest("/api/bootstrap");
    applyBootstrap(data);
  } catch (error) {
    showFatal(error?.message ?? String(error));
    return;
  }

  dom.brandVersion.textContent = state.boot.version ? `v${state.boot.version}` : "";
  dom.workspacePath.textContent = displayWorkspace();
  dom.workspace.title = state.boot.workspace ? `${state.boot.workspace} — click to change` : "Change workspace";
  dom.settingsPath.textContent = state.boot.configPath || "";
  dom.input.placeholder = "Ask Windclaw to build, debug, or research something…";

  restoreSelection();
  renderSessions();
  renderEmptyState();
  renderAttachments();
  updateTopbar();
  updateComposerStatus();
  resizeInput();
  dom.input.focus();

  const lastSession = readStorage(STORAGE_LAST_SESSION);
  if (lastSession && state.sessions.some((session) => session.id === lastSession)) {
    openSession(lastSession).catch(() => {});
  }
}

/* ---------- sessions ---------- */

function renderSessions() {
  const sessions = [...state.sessions].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  if (sessions.length === 0) {
    dom.sessionList.innerHTML = "";
    dom.emptySessions.classList.remove("hidden");
    return;
  }
  dom.emptySessions.classList.add("hidden");

  const groups = new Map();
  for (const session of sessions) {
    const label = sessionGroup(session.updatedAt ?? 0);
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(session);
  }

  let html = "";
  for (const [label, items] of groups) {
    html += `<div class="session-group"><div class="group-label">${escapeHtml(label)}</div>`;
    for (const session of items) {
      const active = session.id === state.sessionId;
      const title = session.title || "New chat";
      html +=
        `<div class="session-row${active ? " active" : ""}" data-session-id="${escapeAttr(session.id)}">` +
        `<button type="button" class="session-open" data-open="${escapeAttr(session.id)}" title="${escapeAttr(title)}"${active ? ' aria-current="page"' : ""}>` +
        `<span class="session-title">${escapeHtml(title)}</span>` +
        `<span class="session-time">${escapeHtml(formatRelative(session.updatedAt))}</span>` +
        "</button>" +
        `<button type="button" class="session-delete" data-delete="${escapeAttr(session.id)}" title="Delete conversation" aria-label="Delete ${escapeAttr(title)}">` +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M9 7V5h6v2M7 7l1 13h8l1-13M10 11v5M14 11v5" /></svg>' +
        "</button></div>";
    }
    html += "</div>";
  }
  dom.sessionList.innerHTML = html;
}

function upsertSessionMeta(meta) {
  if (!meta || typeof meta.id !== "string") return;
  const index = state.sessions.findIndex((session) => session.id === meta.id);
  let merged;
  if (index >= 0) {
    merged = { ...state.sessions[index], ...meta };
    state.sessions[index] = merged;
  } else {
    merged = { ...meta };
    state.sessions.unshift(merged);
  }
  state.sessions.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  if (state.sessionId === meta.id) state.sessionMeta = merged;
  renderSessions();
  updateModelDisplay();
}

async function openSession(id) {
  if (state.busy) {
    toast("Stop the current response before switching conversations.", "warn");
    return;
  }
  const token = ++state.loadToken;
  let data;
  try {
    data = await apiRequest(`/api/sessions/${encodeURIComponent(id)}`);
  } catch (error) {
    toast(`Could not open the conversation: ${error.message}`, "error");
    return;
  }
  if (token !== state.loadToken) return;
  const session = data.session;
  if (!session || typeof session !== "object") {
    toast("The conversation could not be loaded.", "error");
    return;
  }

  state.session = session;
  state.sessionId = session.id;
  state.sessionMeta =
    state.sessions.find((item) => item.id === session.id) ?? {
      id: session.id,
      title: session.title || "New chat",
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      providerId: session.providerId,
      model: session.model,
      messageCount: Array.isArray(session.messages) ? session.messages.length : 0,
    };
  state.sessionMeta = { ...state.sessionMeta, title: session.title || state.sessionMeta.title };
  writeStorage(STORAGE_LAST_SESSION, session.id);

  if (session.providerId) {
    const provider = providerById(session.providerId);
    if (provider) {
      const model = session.model || (Array.isArray(provider.models) ? provider.models[0]?.id : "") || "";
      applySelection(provider.id, model, { persist: false });
    } else {
      toast("This conversation used a provider that is no longer configured.", "warn");
    }
  }

  upsertSessionMeta(state.sessionMeta);
  renderSessionMessages(session);
  closeSidebar();
  updateTopbar();
  dom.input.focus();
}

async function deleteSession(id) {
  const session = state.sessions.find((item) => item.id === id);
  if (!session) return;
  if (state.busy && state.sessionId === id) {
    toast("Stop the current response before deleting this conversation.", "warn");
    return;
  }
  const title = session.title || "this conversation";
  if (!window.confirm(`Delete “${title}”? This cannot be undone.`)) return;
  try {
    await apiRequest(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
  } catch (error) {
    toast(`Could not delete the conversation: ${error.message}`, "error");
    return;
  }
  state.sessions = state.sessions.filter((item) => item.id !== id);
  if (state.sessionId === id) {
    newChat();
  } else {
    renderSessions();
  }
  toast("Conversation deleted.");
}

function newChat() {
  state.loadToken += 1;
  if (state.busy) {
    try {
      state.controller?.abort();
    } catch {
      // Ignore abort errors.
    }
    state.live = null;
    state.controller = null;
    state.stopRequested = false;
    setBusy(false);
  }
  state.sessionId = null;
  state.session = null;
  state.sessionMeta = null;
  state.autoScroll = true;
  writeStorage(STORAGE_LAST_SESSION, null);
  dom.messages.innerHTML = "";
  dom.input.value = "";
  clearAttachments();
  resizeInput();
  renderSessions();
  renderEmptyState();
  updateTopbar();
  document.title = "Windclaw";
  closeSidebar();
  dom.input.focus();
}

/* ---------- empty state / chat view ---------- */

function updateChatView() {
  if (state.fatal) return;
  const hasMessages = dom.messages.childElementCount > 0;
  dom.emptyState.classList.toggle("hidden", hasMessages);
}

function renderEmptyState() {
  if (state.fatal) return;
  const providers = state.config?.providers ?? [];
  const provider = currentProvider();
  const workspace = displayWorkspace();
  const writesOff = state.boot?.readOnly || state.config?.allowWrite === false;

  if (providers.length === 0) {
    dom.emptyState.innerHTML =
      '<div class="empty-inner"><img class="empty-logo" src="/favicon.svg" alt="" />' +
      "<h1>Meet Windclaw</h1>" +
      '<p class="lede">Your models, your files, your machine. Connect a provider to start working locally.</p>' +
      '<div class="setup-card"><h2>Connect an AI provider</h2>' +
      "<p>Add an OpenAI-compatible, Anthropic, or Gemini provider. Keys are stored only in your local config file.</p>" +
      '<button type="button" class="btn primary" data-open-settings>Open settings</button></div></div>';
    updateChatView();
    return;
  }

  const modelNote = !state.model
    ? " Choose a model from the bar above."
    : provider
      ? ` ${escapeHtml(provider.name)} is ready with <strong>${escapeHtml(state.model)}</strong>.`
      : "";
  const writeNote = writesOff
    ? " Writes are disabled for this run."
    : "";

  let suggestions = "";
  for (let index = 0; index < SUGGESTIONS.length; index += 1) {
    const item = SUGGESTIONS[index];
    suggestions +=
      `<button type="button" class="suggestion" data-suggestion="${index}">` +
      `<span class="s-icon">${ICONS[item.icon] ?? ICONS.spark}</span>` +
      `<span><strong>${escapeHtml(item.title)}</strong><small>${escapeHtml(item.sub)}</small></span></button>`;
  }

  dom.emptyState.innerHTML =
    '<div class="empty-inner"><img class="empty-logo" src="/favicon.svg" alt="" />' +
    "<h1>Where should we start?</h1>" +
    `<p class="lede">Work inside <strong>${escapeHtml(workspace)}</strong>.${modelNote}${writeNote}</p>` +
    `<div class="suggestions">${suggestions}</div></div>`;
  updateChatView();
}

/* ---------- sidebar / lightbox ---------- */

function openSidebar() {
  dom.sidebar.classList.add("open");
  dom.scrim.classList.add("show");
}

function closeSidebar() {
  dom.sidebar.classList.remove("open");
  dom.scrim.classList.remove("show");
}

function openLightbox(src, alt) {
  if (!src) return;
  dom.lightboxImg.src = src;
  dom.lightboxImg.alt = alt || "";
  dom.lightboxLayer.classList.remove("hidden");
  dom.lightboxClose.focus();
}

function closeLightbox() {
  dom.lightboxLayer.classList.add("hidden");
  dom.lightboxImg.removeAttribute("src");
  dom.lightboxImg.alt = "";
}

/* ---------- toasts ---------- */

function toast(message, kind = "info", timeout = 4200) {
  const text = String(message ?? "").trim();
  if (!text) return;
  const node = el("div", `toast${kind === "error" ? " error" : kind === "warn" ? " warn" : ""}`);
  node.textContent = text;
  dom.toasts.append(node);
  while (dom.toasts.childElementCount > 5) dom.toasts.firstElementChild?.remove();
  const remove = () => {
    if (!node.isConnected) return;
    node.classList.add("leaving");
    window.setTimeout(() => node.remove(), 260);
  };
  window.setTimeout(remove, timeout);
}

/* ---------- composer input / attachments ---------- */

function resizeInput() {
  dom.input.style.height = "auto";
  dom.input.style.height = `${Math.min(dom.input.scrollHeight, 210)}px`;
}

function renderAttachments() {
  dom.attachments.innerHTML = state.attachments
    .map((item) => {
      const preview = item.dataUrl
        ? `<img src="${escapeAttr(item.dataUrl)}" alt="${escapeAttr(item.name)}" />`
        : "";
      const spinner = item.status !== "ready" ? '<span class="att-spinner"></span>' : "";
      return (
        `<div class="attachment" data-key="${escapeAttr(item.key)}">` +
        preview +
        `<span class="att-name">${escapeHtml(item.name)}</span>` +
        spinner +
        `<button type="button" class="att-remove" data-remove="${escapeAttr(item.key)}" title="Remove image" aria-label="Remove ${escapeAttr(item.name)}">` +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg></button></div>'
      );
    })
    .join("");
  updateSendState();
  updateComposerStatus();
}

function clearAttachments() {
  state.attachments = [];
  renderAttachments();
}

function removeAttachment(key) {
  state.attachments = state.attachments.filter((item) => item.key !== key);
  renderAttachments();
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error ?? new Error("Could not read the image."));
    reader.readAsDataURL(file);
  });
}

async function handleFiles(files) {
  const list = [...files];
  if (list.length === 0) return;
  if (state.fatal) return;
  const provider = currentProvider();
  if (!provider) {
    toast("Choose a provider before attaching images.", "warn");
    return;
  }
  if (!providerHasVision(provider)) {
    toast("Image input is disabled for this provider. Enable it in Settings.", "warn");
    return;
  }
  if (state.busy) {
    toast("Wait for the current response to finish before attaching images.", "warn");
    return;
  }
  for (const file of list) {
    if (state.attachments.length >= MAX_IMAGES) {
      toast(`You can attach up to ${MAX_IMAGES} images per message.`, "warn");
      break;
    }
    if (!ALLOWED_IMAGE_TYPES.has(file.type)) {
      toast(`${file.name || "That file"} is not a PNG, JPEG, WebP, or GIF image.`, "warn");
      continue;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      toast(`${file.name || "That image"} is larger than 8 MB.`, "warn");
      continue;
    }
    await uploadImage(file);
  }
  updateSendState();
}

async function uploadImage(file) {
  const key =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const item = {
    key,
    name: file.name || "image",
    dataUrl: "",
    mediaId: null,
    status: "reading",
  };
  state.attachments.push(item);
  renderAttachments();

  try {
    const dataUrl = await readFileAsDataUrl(file);
    if (!state.attachments.includes(item)) return;
    if (!/^data:image\//i.test(dataUrl)) throw new Error("That file is not a supported image.");
    item.dataUrl = dataUrl;
    item.status = "uploading";
    renderAttachments();

    const result = await apiRequest("/api/media", { method: "POST", body: { dataUrl } });
    if (!state.attachments.includes(item)) return;
    item.mediaId = result.mediaId;
    item.mime = result.mime;
    item.status = "ready";
    renderAttachments();
  } catch (error) {
    state.attachments = state.attachments.filter((entry) => entry !== item);
    renderAttachments();
    toast(`Could not attach the image: ${error.message}`, "error");
  }
}

/* ---------- model picker ---------- */

function openModelMenu() {
  if (state.fatal) return;
  state.modelMenuOpen = true;
  state.modelMenuQuery = "";
  dom.modelMenu.classList.remove("hidden");
  dom.modelBtn.setAttribute("aria-expanded", "true");
  renderModelMenu();
  window.requestAnimationFrame(() => {
    const input = qs("#model-search", dom.modelMenu);
    input?.focus({ preventScroll: true });
    const selected = qs(".model-option.selected", dom.modelMenu);
    selected?.scrollIntoView({ block: "nearest" });
  });
}

function closeModelMenu() {
  if (!state.modelMenuOpen) return;
  state.modelMenuOpen = false;
  state.modelMenuQuery = "";
  dom.modelMenu.classList.add("hidden");
  dom.modelBtn.setAttribute("aria-expanded", "false");
}

function toggleModelMenu() {
  if (state.modelMenuOpen) closeModelMenu();
  else openModelMenu();
}

function buildModelGroups() {
  const providers = state.config?.providers ?? [];
  if (providers.length === 0) {
    return '<div class="menu-empty">No AI provider is configured yet. Add one in Settings to choose a model.</div>';
  }
  const query = state.modelMenuQuery.trim().toLowerCase();
  let html = "";
  let total = 0;
  let shownProviders = 0;

  for (const provider of providers) {
    const models = Array.isArray(provider.models) ? provider.models : [];
    const nameMatch = query.length > 0 && provider.name.toLowerCase().includes(query);
    const filtered =
      !query || nameMatch
        ? models
        : models.filter(
            (model) =>
              model.id.toLowerCase().includes(query) ||
              (typeof model.name === "string" && model.name.toLowerCase().includes(query)),
          );
    if (query && !nameMatch && filtered.length === 0) continue;

    shownProviders += 1;
    total += filtered.length;
    const selectedGroup = provider.id === state.providerId;
    const local = isLocalUrl(provider.baseUrl);
    html += `<div class="menu-group" data-provider-group="${escapeAttr(provider.id)}">`;
    html += '<div class="menu-group-head">';
    html += `<span class="menu-group-name">${escapeHtml(provider.name)}</span>`;
    if (!provider.hasKey && !local) html += '<span class="menu-key-warn">no key</span>';
    html +=
      `<button type="button" class="menu-refresh" data-refresh="${escapeAttr(provider.id)}" title="Fetch the model list from ${escapeAttr(provider.name)}">` +
      `${ICONS.refresh}<span>Refresh</span></button>`;
    html += "</div>";

    if (filtered.length === 0) {
      html +=
        '<div class="menu-empty">No models cached yet. ' +
        `<button type="button" class="menu-fetch" data-refresh="${escapeAttr(provider.id)}">Fetch available models</button></div>`;
    } else {
      for (const model of filtered) {
        const selected = selectedGroup && model.id === state.model;
        const context = formatContext(model.contextWindow);
        const label = typeof model.name === "string" && model.name && model.name !== model.id
          ? `${model.id} — ${model.name}`
          : model.id;
        html +=
          `<button type="button" class="model-option${selected ? " selected" : ""}" data-provider="${escapeAttr(provider.id)}" data-model="${escapeAttr(model.id)}" title="${escapeAttr(label)}">` +
          `<span class="m-id">${escapeHtml(model.id)}</span>` +
          (context ? `<span class="m-ctx">${escapeHtml(context)}</span>` : "") +
          (selected ? `<span class="m-check">${ICONS.check}</span>` : "") +
          "</button>";
      }
    }

    if (!query && (selectedGroup || models.length === 0)) {
      html +=
        `<div class="menu-custom"><input type="text" data-custom-input="${escapeAttr(provider.id)}" placeholder="Custom model id for ${escapeAttr(provider.name)}" aria-label="Custom model id for ${escapeAttr(provider.name)}" spellcheck="false" />` +
        `<button type="button" data-custom-apply="${escapeAttr(provider.id)}">Use</button></div>`;
    }
    html += "</div>";
  }

  if (total === 0 && !query) {
    html += '<div class="menu-empty">No models are available yet. Refresh a provider to fetch its list.</div>';
  } else if (total === 0 && query) {
    html += `<div class="menu-empty">No models match “${escapeHtml(state.modelMenuQuery.trim())}”. Try another search.</div>`;
  }
  return { html, total, shownProviders };
}

function renderModelMenu() {
  const built = buildModelGroups();
  const groups = typeof built === "string" ? built : built.html;
  dom.modelMenu.innerHTML =
    '<div class="menu-search">' +
    ICONS.search +
    `<input id="model-search" type="text" placeholder="Search models…" value="${escapeAttr(state.modelMenuQuery)}" aria-label="Search models" autocomplete="off" spellcheck="false" />` +
    "</div>" +
    `<div class="menu-list">${groups}</div>` +
    '<div class="menu-foot"><span data-menu-count></span>' +
    '<button type="button" data-action="open-settings">Manage providers</button></div>';
  updateModelMenuCount();
}

function updateModelMenuCount() {
  const count = qs("[data-menu-count]", dom.modelMenu);
  if (!count) return;
  const providers = state.config?.providers ?? [];
  const models = providers.reduce(
    (total, provider) => total + (Array.isArray(provider.models) ? provider.models.length : 0),
    0,
  );
  count.textContent = `${formatNumber(models)} model${models === 1 ? "" : "s"} · ${providers.length} provider${providers.length === 1 ? "" : "s"}`;
}

function updateModelMenuList() {
  const list = qs(".menu-list", dom.modelMenu);
  if (!list) return;
  const built = buildModelGroups();
  list.innerHTML = typeof built === "string" ? built : built.html;
  updateModelMenuCount();
}

async function refreshProviderModels(providerId, button) {
  const provider = providerById(providerId);
  if (!provider) return;
  if (button) {
    button.disabled = true;
    button.classList.add("spinning");
  }
  try {
    const data = await apiRequest(`/api/providers/${encodeURIComponent(providerId)}/refresh-models`, {
      method: "POST",
    });
    const updated = data.provider;
    const index = state.config.providers.findIndex((item) => item.id === providerId);
    if (index >= 0 && updated) {
      state.config.providers[index] = { ...state.config.providers[index], ...updated };
    } else if (index >= 0) {
      state.config.providers[index].models = Array.isArray(data.models) ? data.models : [];
    }
    const models = Array.isArray(data.models) ? data.models : [];
    if (state.providerId === providerId && !state.model && models[0]) {
      applySelection(providerId, models[0].id);
    }
    if (state.modelMenuOpen) updateModelMenuList();
    updatePills();
    toast(`Fetched ${formatNumber(models.length)} model${models.length === 1 ? "" : "s"} for ${provider.name}.`);
  } catch (error) {
    toast(`Could not fetch models for ${provider.name}: ${error.message}`, "error");
    if (button) {
      button.disabled = false;
      button.classList.remove("spinning");
    }
  }
}

function chooseModel(providerId, model) {
  const value = String(model ?? "").trim();
  if (!providerId || !value) return;
  applySelection(providerId, value);
  closeModelMenu();
  const provider = providerById(providerId);
  if (provider && !provider.hasKey && !isLocalUrl(provider.baseUrl)) {
    toast(`No API key saved for ${provider.name}. Add one in Settings before sending.`, "warn");
  }
  dom.input.focus();
}

function handleModelMenuClick(event) {
  const refresh = event.target.closest("[data-refresh]");
  if (refresh) {
    event.preventDefault();
    refreshProviderModels(refresh.dataset.refresh, refresh).catch(() => {});
    return;
  }
  const option = event.target.closest(".model-option[data-model]");
  if (option) {
    event.preventDefault();
    chooseModel(option.dataset.provider, option.dataset.model);
    return;
  }
  const custom = event.target.closest("[data-custom-apply]");
  if (custom) {
    event.preventDefault();
    const providerId = custom.dataset.customApply;
    const input = qs(`[data-custom-input="${CSS.escape(providerId)}"]`, dom.modelMenu);
    const value = input?.value.trim();
    if (!value) {
      toast("Enter a model id first.", "warn");
      input?.focus();
      return;
    }
    chooseModel(providerId, value);
    return;
  }
  if (event.target.closest('[data-action="open-settings"]')) {
    event.preventDefault();
    closeModelMenu();
    openSettings();
  }
}

function handleModelMenuKeydown(event) {
  if (event.key === "Escape") {
    event.preventDefault();
    closeModelMenu();
    dom.modelBtn.focus();
    return;
  }
  if (event.key !== "Enter") return;
  const input = event.target;
  if (!(input instanceof HTMLInputElement)) return;
  if (input.id === "model-search") {
    const query = input.value.trim();
    if (!query) return;
    event.preventDefault();
    const providers = state.config?.providers ?? [];
    const current = currentProvider();
    const ordered = current ? [current, ...providers.filter((item) => item.id !== current.id)] : providers;
    for (const provider of ordered) {
      const found = (provider.models ?? []).find(
        (model) => model.id.toLowerCase() === query.toLowerCase(),
      );
      if (found) {
        chooseModel(provider.id, found.id);
        return;
      }
    }
    if (current) chooseModel(current.id, query);
    return;
  }
  if (input.dataset.customInput) {
    event.preventDefault();
    const value = input.value.trim();
    if (value) chooseModel(input.dataset.customInput, value);
  }
}

/* ---------- settings: open and render ---------- */

function buildSettingsDraft() {
  const config = state.config;
  return {
    providers: (config?.providers ?? []).map((provider) => ({
      id: provider.id,
      name: provider.name,
      kind: provider.kind,
      baseUrl: provider.baseUrl || "",
      models: Array.isArray(provider.models) ? provider.models.map((model) => ({ ...model })) : [],
      vision: provider.vision !== false,
      nativeSearch: provider.nativeSearch === true,
      maxTokens: typeof provider.maxTokens === "number" ? provider.maxTokens : undefined,
      hasKey: provider.hasKey === true,
      keyHint: provider.keyHint,
      keySource: provider.keySource || "none",
      apiKey: "",
      _clearKey: false,
      _fetchNote: "",
    })),
    search: {
      backend: config?.search?.backend || "duckduckgo",
      apiKey: "",
      hasKey: config?.search?.hasKey === true,
      keyHint: config?.search?.keyHint,
      baseUrl: config?.search?.baseUrl || "",
      maxResults: config?.search?.maxResults || 5,
      _clearKey: false,
    },
    allowWrite: config?.allowWrite !== false,
    maxSteps: config?.maxSteps || 10,
    systemPromptExtra: config?.systemPromptExtra || "",
  };
}

function openSettings(tab) {
  if (state.fatal || !state.config) return;
  closeModelMenu();
  closeSidebar();
  state.settings = buildSettingsDraft();
  state.settingsDirty = false;
  state.settingsTab = tab || state.settingsTab || "providers";
  dom.settingsLayer.classList.remove("hidden");
  dom.settingsPath.textContent = state.boot?.configPath || "";
  setSaveState("", false);
  renderSettings();
  window.requestAnimationFrame(() => dom.settingsClose.focus());
}

function closeSettings() {
  dom.settingsLayer.classList.add("hidden");
  state.settings = null;
  state.settingsDirty = false;
  setSaveState("", false);
  dom.settingsBtn.focus();
}

function tryCloseSettings() {
  if (state.settingsDirty && !window.confirm("Discard unsaved settings?")) return;
  closeSettings();
}

function renderSettings() {
  if (!state.settings) return;
  renderProviderCards();
  renderPresetOptions();
  renderSearchSettings();
  renderAgentSettings();
  activateSettingsTab(state.settingsTab);
}

function activateSettingsTab(tab) {
  const valid = ["providers", "search", "agent"].includes(tab) ? tab : "providers";
  state.settingsTab = valid;
  for (const button of qsa("button[data-tab]", dom.settingsTabs)) {
    button.classList.toggle("active", button.dataset.tab === valid);
  }
  for (const panel of qsa(".tab-panel", dom.settingsLayer)) {
    panel.classList.toggle("active", panel.dataset.panel === valid);
  }
}

function defaultBaseForKind(kind) {
  return state.presets.find((preset) => preset.kind === kind && preset.baseUrl)?.baseUrl ?? "https://";
}

function providerCardHtml(draft) {
  const local = isLocalUrl(draft.baseUrl);
  const dotClass = draft.hasKey || local ? "ok" : "warn";
  const badge = draft.hasKey
    ? draft.keySource === "env"
      ? "env key"
      : "key saved"
    : local
      ? "local"
      : "no key";
  const badgeClass = draft.hasKey || local ? "" : " warn";
  const nativeKind = draft.kind === "anthropic" || draft.kind === "google";

  let keyHint = "No key saved. Add one to use this provider.";
  if (draft._clearKey) keyHint = "The saved key will be removed when you save.";
  else if (draft.hasKey && draft.keySource === "env") {
    keyHint = "Using an environment variable. Clear it in your shell to remove it.";
  } else if (draft.hasKey) {
    keyHint = `Saved key ${draft.keyHint ?? ""}. Leave blank to keep it.`.replace(/\s+/g, " ").trim();
  } else if (local) {
    keyHint = "Optional for local endpoints.";
  }

  const keyLink =
    draft.hasKey && draft.keySource === "config"
      ? `<button type="button" class="link danger" data-action="clear-key">${draft._clearKey ? "Keep saved key" : "Remove saved key"}</button>`
      : "";

  const keyPlaceholder = draft.hasKey
    ? draft.keySource === "env"
      ? "Using an environment variable"
      : "Saved key — leave blank to keep"
    : "API key (optional for local endpoints)";

  const chips = draft.models.length
    ? '<div class="model-chips">' +
      draft.models
        .slice(0, 14)
        .map((model) => `<span class="model-chip" title="${escapeAttr(model.id)}">${escapeHtml(model.id)}</span>`)
        .join("") +
      (draft.models.length > 14
        ? `<span class="model-chip more">+${draft.models.length - 14} more</span>`
        : "") +
      "</div>"
    : '<p class="hint">No models cached yet. Fetch the list, or choose a custom model from the top bar.</p>';

  const status = draft._fetchNote
    ? `<span class="fetch-status" data-status>${escapeHtml(draft._fetchNote)}</span>`
    : '<span class="fetch-status" data-status></span>';

  return (
    `<details class="provider-card" data-provider="${escapeAttr(draft.id)}">` +
    '<summary><span class="provider-dot ' +
    dotClass +
    '"></span>' +
    `<span class="provider-title">${escapeHtml(draft.name)}</span>` +
    `<span class="provider-sub">${escapeHtml(draft.baseUrl || "default endpoint")}</span>` +
    `<span class="provider-badge${badgeClass}">${escapeHtml(badge)}</span></summary>` +
    '<div class="provider-body">' +
    '<div class="provider-grid">' +
    `<div class="field"><label>Name</label><input data-field="name" aria-label="Provider name" value="${escapeAttr(draft.name)}" autocomplete="off" /></div>` +
    '<div class="field"><label>API style</label><select data-field="kind" aria-label="API style">' +
    `<option value="openai"${draft.kind === "openai" ? " selected" : ""}>OpenAI-compatible</option>` +
    `<option value="anthropic"${draft.kind === "anthropic" ? " selected" : ""}>Anthropic Messages</option>` +
    `<option value="google"${draft.kind === "google" ? " selected" : ""}>Google Gemini</option>` +
    "</select></div></div>" +
    '<div class="provider-grid">' +
    `<div class="field"><label>Base URL</label><input data-field="baseUrl" aria-label="Base URL" value="${escapeAttr(draft.baseUrl)}" placeholder="${escapeAttr(defaultBaseForKind(draft.kind))}" spellcheck="false" /></div>` +
    `<div class="field"><label>Max output tokens</label><input data-field="maxTokens" aria-label="Max output tokens" type="number" min="256" max="131072" step="1" value="${draft.maxTokens ?? ""}" placeholder="Default" /></div>` +
    "</div>" +
    '<div class="provider-full"><div class="field"><label>API key</label>' +
    `<input data-field="apiKey" aria-label="API key" type="password" value="" placeholder="${escapeAttr(keyPlaceholder)}" autocomplete="off" spellcheck="false" />` +
    `<div class="field-row"><p class="hint">${escapeHtml(keyHint)}</p>${keyLink}</div></div></div>` +
    '<div class="provider-toggles">' +
    `<label class="check-row"><input type="checkbox" data-field="vision"${draft.vision ? " checked" : ""} /> Images <span class="sub">vision</span></label>` +
    `<label class="check-row"><input type="checkbox" data-field="nativeSearch"${draft.nativeSearch && nativeKind ? " checked" : ""}${nativeKind ? "" : " disabled"} /> Native web search <span class="sub">Anthropic / Gemini</span></label>` +
    "</div>" +
    `<div class="fetch-models"><button type="button" class="btn ghost small" data-action="fetch">Fetch models</button>${status}</div>` +
    chips +
    '<div class="provider-actions"><span class="hint">Changes are saved to your local config.</span>' +
    '<button type="button" class="link danger" data-action="remove">Remove provider</button></div>' +
    "</div></details>"
  );
}

function renderProviderCards() {
  if (!state.settings) return;
  const openIds = new Set(
    qsa("details.provider-card[open]", dom.providerCards).map((card) => card.dataset.provider),
  );
  if (state.settings.providers.length === 0) {
    dom.providerCards.innerHTML =
      '<div class="provider-empty">No provider configured yet. Choose a preset below and add it to get started.</div>';
    return;
  }
  dom.providerCards.innerHTML = state.settings.providers
    .map((draft) => providerCardHtml(draft))
    .join("");
  for (const card of qsa("details.provider-card", dom.providerCards)) {
    if (openIds.has(card.dataset.provider)) card.open = true;
  }
}

function renderPresetOptions() {
  const current = dom.presetSelect.value;
  dom.presetSelect.innerHTML = state.presets
    .map(
      (preset) =>
        `<option value="${escapeAttr(preset.id)}" title="${escapeAttr(preset.description)}">${escapeHtml(preset.label)}</option>`,
    )
    .join("");
  if (state.presets.some((preset) => preset.id === current)) dom.presetSelect.value = current;
  dom.presetSelect.disabled = state.presets.length === 0;
  dom.addProvider.disabled = state.presets.length === 0;
}

function renderSearchSettings() {
  const draft = state.settings;
  if (!draft) return;
  dom.searchBackend.innerHTML = state.searchBackends
    .map(
      (backend) =>
        `<option value="${escapeAttr(backend.id)}" title="${escapeAttr(backend.description)}">${escapeHtml(backend.label)}</option>`,
    )
    .join("");
  dom.searchBackend.value = draft.search.backend;
  dom.searchKey.value = "";
  dom.searchUrl.value = draft.search.baseUrl;
  dom.searchCount.value = String(draft.search.maxResults);
  dom.searchTestResult.textContent = "";
  dom.searchTestResult.classList.remove("error");
  updateSearchFields();
}

function updateSearchFields() {
  const draft = state.settings;
  if (!draft) return;
  const info =
    state.searchBackends.find((backend) => backend.id === draft.search.backend) ??
    state.searchBackends[0];
  const needsKey = Boolean(info?.needsKey);
  const needsUrl = Boolean(info?.needsUrl);
  dom.searchBackendHint.textContent = info?.description ?? "";
  dom.searchKeyField.classList.toggle("hidden", !needsKey);
  dom.searchUrlField.classList.toggle("hidden", !needsUrl);

  let hint = "Not required for this backend.";
  if (draft.search._clearKey) hint = "The saved key will be removed when you save.";
  else if (draft.search.hasKey) {
    hint = `Saved key ${draft.search.keyHint ?? ""}. Leave blank to keep it.`.replace(/\s+/g, " ").trim();
  } else if (needsKey) hint = "Required for this backend.";
  dom.searchKeyHint.textContent = hint;
  dom.searchKey.placeholder = draft.search._clearKey
    ? "Saved key will be removed"
    : draft.search.hasKey
      ? `Saved key ${draft.search.keyHint ?? ""}`.trim()
      : needsKey
        ? "API key"
        : "Not required";
  dom.clearSearchKey.classList.toggle("hidden", !(draft.search.hasKey && needsKey));
  dom.clearSearchKey.textContent = draft.search._clearKey ? "Keep saved key" : "Remove saved key";
}

function updateReadonlyNote() {
  if (!state.settings) return;
  const draft = state.settings;
  let text;
  if (state.boot?.readOnly) {
    text = "This server was started read-only. File changes are disabled for the whole run.";
  } else if (!draft.allowWrite) {
    text = "File changes are off. The agent can only read, list, and search the workspace.";
  } else {
    text = "File writes are enabled inside the workspace. Files inside .git are always protected.";
  }
  dom.readonlyNote.textContent = text;
}

function renderAgentSettings() {
  const draft = state.settings;
  if (!draft) return;
  dom.allowWrite.checked = draft.allowWrite;
  dom.allowWrite.disabled = Boolean(state.boot?.readOnly);
  dom.maxSteps.value = String(draft.maxSteps);
  dom.systemExtra.value = draft.systemPromptExtra;
  dom.workspaceInput.value = state.boot?.workspace ?? "";
  dom.workspaceHint.textContent =
    "The agent can only access files inside this folder. Changes apply to new messages and are remembered for future runs. Use ~ for your home folder.";
  dom.workspaceApply.disabled = state.busy;
  updateReadonlyNote();
}

async function applyWorkspace() {
  if (state.busy) {
    toast("Stop the current response before changing the workspace.", "warn");
    return;
  }
  if (state.fatal) return;
  const value = dom.workspaceInput.value.trim();
  if (!value) {
    toast("Enter a folder path first.", "warn");
    dom.workspaceInput.focus();
    return;
  }
  dom.workspaceApply.disabled = true;
  dom.workspaceApply.textContent = "Changing…";
  try {
    const data = await apiRequest("/api/workspace", {
      method: "POST",
      body: { path: value },
    });
    const nextWorkspace = typeof data.workspace === "string" ? data.workspace : value;
    const previous = state.boot?.workspace ?? "";
    state.boot.workspace = nextWorkspace;
    if (typeof data.home === "string") state.boot.home = data.home;
    dom.workspaceInput.value = nextWorkspace;
    dom.workspacePath.textContent = displayWorkspace();
    dom.workspace.title = `${nextWorkspace} — click to change`;
    dom.workspaceHint.textContent =
      "The agent can only access files inside this folder. Changes apply to new messages and are remembered for future runs. Use ~ for your home folder.";
    renderEmptyState();
    if (nextWorkspace === previous) {
      toast("Workspace is already set to this folder.");
    } else {
      toast("Workspace changed. New messages will use this folder.");
    }
  } catch (error) {
    toast(`Could not change the workspace: ${error.message}`, "error", 7000);
  } finally {
    dom.workspaceApply.disabled = false;
    dom.workspaceApply.textContent = "Use folder";
  }
}

function setSaveState(text, dirty) {
  dom.saveState.textContent = text;
  dom.saveState.classList.toggle("dirty", Boolean(dirty));
}

function markSettingsDirty() {
  if (!state.settings) return;
  state.settingsDirty = true;
  setSaveState("Unsaved changes", true);
}

function addProviderFromPreset(presetId) {
  if (!state.settings) return;
  const preset = state.presets.find((item) => item.id === presetId);
  if (!preset) return;
  if (preset.id !== "custom") {
    const existing = state.settings.providers.find((provider) => provider.id === preset.id);
    if (existing) {
      renderProviderCards();
      const card = qs(`details.provider-card[data-provider="${CSS.escape(existing.id)}"]`, dom.providerCards);
      if (card) {
        card.open = true;
        card.scrollIntoView({ block: "nearest" });
      }
      toast(`${preset.label} is already configured.`);
      return;
    }
  }

  let id = preset.id;
  let counter = 2;
  if (preset.id === "custom" || state.settings.providers.some((provider) => provider.id === id)) {
    id = `${preset.id}-${counter}`;
    while (state.settings.providers.some((provider) => provider.id === id)) {
      counter += 1;
      id = `${preset.id}-${counter}`;
    }
  }
  const draft = {
    id,
    name: preset.id === "custom" && counter > 2 ? `${preset.label} ${counter}` : preset.label,
    kind: preset.kind,
    baseUrl: preset.baseUrl || "",
    models: [],
    vision: preset.vision !== false,
    nativeSearch: preset.nativeSearch === true,
    maxTokens: undefined,
    hasKey: false,
    keyHint: undefined,
    keySource: "none",
    apiKey: "",
    _clearKey: false,
    _fetchNote: "",
  };
  state.settings.providers.push(draft);
  renderProviderCards();
  markSettingsDirty();
  const card = qs(`details.provider-card[data-provider="${CSS.escape(id)}"]`, dom.providerCards);
  if (card) {
    card.open = true;
    card.scrollIntoView({ block: "nearest" });
    qs("[data-field='name']", card)?.focus({ preventScroll: true });
  }
}

/* ---------- settings: interactions and saving ---------- */

function handleProviderCardClick(event) {
  const action = event.target.closest("button[data-action]");
  if (!action || !state.settings) return;
  const card = action.closest("details.provider-card");
  if (!card) return;
  const draft = state.settings.providers.find((provider) => provider.id === card.dataset.provider);
  if (!draft) return;

  if (action.dataset.action === "remove") {
    event.preventDefault();
    if (!window.confirm(`Remove the ${draft.name} provider?`)) return;
    state.settings.providers = state.settings.providers.filter((provider) => provider !== draft);
    renderProviderCards();
    markSettingsDirty();
    return;
  }
  if (action.dataset.action === "clear-key") {
    event.preventDefault();
    draft._clearKey = !draft._clearKey;
    draft.apiKey = "";
    renderProviderCards();
    markSettingsDirty();
    return;
  }
  if (action.dataset.action === "fetch") {
    event.preventDefault();
    fetchDraftModels(draft.id).catch(() => {});
  }
}

function handleSettingsInput(event) {
  const target = event.target;
  if (!state.settings || !(target instanceof HTMLElement)) return;
  if (target.id === "search-test-input") return;

  const card = target.closest("details.provider-card");
  const field = target.dataset?.field;
  if (card && field) {
    const draft = state.settings.providers.find((provider) => provider.id === card.dataset.provider);
    if (!draft) return;
    if (field === "name") draft.name = target.value;
    else if (field === "baseUrl") draft.baseUrl = target.value;
    else if (field === "apiKey") {
      draft.apiKey = target.value;
      if (draft.apiKey.trim()) draft._clearKey = false;
    } else if (field === "kind") {
      draft.kind = target.value;
      const native = draft.kind === "anthropic" || draft.kind === "google";
      if (!native) draft.nativeSearch = false;
      const checkbox = qs('[data-field="nativeSearch"]', card);
      if (checkbox) {
        checkbox.disabled = !native;
        checkbox.checked = native && draft.nativeSearch;
      }
    } else if (field === "maxTokens") {
      const value = Number(target.value);
      draft.maxTokens = target.value.trim() && Number.isFinite(value) ? Math.round(value) : undefined;
    } else if (field === "vision") {
      draft.vision = target.checked;
    } else if (field === "nativeSearch") {
      draft.nativeSearch = target.checked;
    }
    markSettingsDirty();
    return;
  }

  const draft = state.settings;
  if (target.id === "search-backend") {
    draft.search.backend = target.value;
    updateSearchFields();
    markSettingsDirty();
  } else if (target.id === "search-key") {
    draft.search.apiKey = target.value;
    if (draft.search.apiKey.trim()) draft.search._clearKey = false;
    updateSearchFields();
    markSettingsDirty();
  } else if (target.id === "search-url") {
    draft.search.baseUrl = target.value;
    markSettingsDirty();
  } else if (target.id === "search-count") {
    const value = Number(target.value);
    draft.search.maxResults = Number.isFinite(value) ? Math.min(10, Math.max(1, Math.round(value))) : 5;
    markSettingsDirty();
  } else if (target.id === "allow-write") {
    draft.allowWrite = target.checked;
    updateReadonlyNote();
    markSettingsDirty();
  } else if (target.id === "max-steps") {
    const value = Number(target.value);
    draft.maxSteps = Number.isFinite(value) ? Math.min(40, Math.max(1, Math.round(value))) : 10;
    markSettingsDirty();
  } else if (target.id === "system-extra") {
    draft.systemPromptExtra = target.value;
    markSettingsDirty();
  }
}

async function fetchDraftModels(id) {
  if (!state.settings) return;
  const draft = state.settings.providers.find((provider) => provider.id === id);
  if (!draft) return;
  if (draft.baseUrl.trim() && !/^https?:\/\//i.test(draft.baseUrl.trim())) {
    toast("Base URL must start with http:// or https://.", "warn");
    return;
  }
  const card = qs(`details.provider-card[data-provider="${CSS.escape(id)}"]`, dom.providerCards);
  const button = card ? qs('[data-action="fetch"]', card) : null;
  const status = card ? qs("[data-status]", card) : null;
  if (button) {
    button.disabled = true;
    button.textContent = "Fetching…";
  }
  if (status) {
    status.textContent = "";
    status.classList.remove("error");
  }
  try {
    const data = await apiRequest("/api/models", {
      method: "POST",
      body: {
        providerId: draft.id,
        kind: draft.kind,
        baseUrl: draft.baseUrl.trim(),
        apiKey: draft.apiKey.trim(),
      },
    });
    draft.models = Array.isArray(data.models) ? data.models : [];
    draft._fetchNote = `${formatNumber(draft.models.length)} models loaded`;
    renderProviderCards();
    markSettingsDirty();
    toast(`Fetched ${formatNumber(draft.models.length)} model${draft.models.length === 1 ? "" : "s"} for ${draft.name}.`);
  } catch (error) {
    if (status) {
      status.textContent = error.message;
      status.classList.add("error");
    }
    if (button) {
      button.disabled = false;
      button.textContent = "Fetch models";
    }
    toast(`Could not fetch models: ${error.message}`, "error");
  }
}

function handleClearSearchKey() {
  if (!state.settings) return;
  const draft = state.settings.search;
  draft._clearKey = !draft._clearKey;
  draft.apiKey = "";
  dom.searchKey.value = "";
  updateSearchFields();
  markSettingsDirty();
}

async function testSearch() {
  if (!state.settings) return;
  const draft = state.settings;
  const query = dom.searchTestInput.value.trim();
  const info = state.searchBackends.find((backend) => backend.id === draft.search.backend);
  if (!query) {
    toast("Enter a search query to test.", "warn");
    dom.searchTestInput.focus();
    return;
  }
  if (draft.search.backend === "none") {
    toast("Web search is disabled. Choose a backend first.", "warn");
    return;
  }
  if (info?.needsKey && draft.search._clearKey) {
    toast("This backend needs an API key.", "warn");
    return;
  }
  if (info?.needsKey && !draft.search.hasKey && !draft.search.apiKey.trim()) {
    toast("This backend needs an API key.", "warn");
    return;
  }
  if (info?.needsUrl && !draft.search.baseUrl.trim()) {
    toast("Enter the SearXNG URL.", "warn");
    return;
  }

  const search = {
    backend: draft.search.backend,
    maxResults: draft.search.maxResults,
    baseUrl: draft.search.baseUrl.trim(),
  };
  if (draft.search._clearKey) search.apiKey = null;
  else if (draft.search.apiKey.trim()) search.apiKey = draft.search.apiKey.trim();

  dom.searchTestBtn.disabled = true;
  dom.searchTestBtn.textContent = "Testing…";
  dom.searchTestResult.classList.remove("error");
  dom.searchTestResult.textContent = "Searching…";
  try {
    const data = await apiRequest("/api/search/test", { method: "POST", body: { query, search } });
    const results = Array.isArray(data.results) ? data.results : [];
    if (results.length === 0) {
      dom.searchTestResult.textContent = "No results returned.";
      return;
    }
    dom.searchTestResult.innerHTML =
      "<ol>" +
      results
        .map((result) => {
          const href = safeUrl(result.url, false);
          const title = escapeHtml(result.title || result.url || "Result");
          const link = href
            ? `<a href="${escapeAttr(href)}" target="_blank" rel="noopener noreferrer">${title}</a>`
            : title;
          const detail = result.snippet
            ? `<div class="hint">${escapeHtml(truncate(result.snippet, 220))}</div>`
            : href
              ? `<div class="hint">${escapeHtml(hostOf(href))}</div>`
              : "";
          return `<li>${link}${detail}</li>`;
        })
        .join("") +
      "</ol>";
  } catch (error) {
    dom.searchTestResult.textContent = error.message;
    dom.searchTestResult.classList.add("error");
  } finally {
    dom.searchTestBtn.disabled = false;
    dom.searchTestBtn.textContent = "Test search";
  }
}

async function saveSettings() {
  if (!state.settings) return;
  const draft = state.settings;

  for (const provider of draft.providers) {
    if (provider.baseUrl.trim() && !/^https?:\/\//i.test(provider.baseUrl.trim())) {
      toast("Every base URL must start with http:// or https://.", "warn");
      const card = qs(`details.provider-card[data-provider="${CSS.escape(provider.id)}"]`, dom.providerCards);
      if (card) {
        card.open = true;
        qs("[data-field='baseUrl']", card)?.focus();
      }
      return;
    }
  }

  const providers = draft.providers.map((provider) => {
    const item = {
      id: provider.id,
      name: provider.name.trim(),
      kind: provider.kind,
      baseUrl: provider.baseUrl.trim(),
      vision: provider.vision === true,
      nativeSearch: provider.nativeSearch === true,
      models: provider.models.map((model) => {
        const entry = { id: model.id };
        if (model.name) entry.name = model.name;
        if (typeof model.contextWindow === "number") entry.contextWindow = model.contextWindow;
        return entry;
      }),
    };
    if (typeof provider.maxTokens === "number") item.maxTokens = provider.maxTokens;
    if (provider._clearKey) item.apiKey = null;
    else if (provider.apiKey.trim()) item.apiKey = provider.apiKey.trim();
    return item;
  });

  const chosen = providers.find((provider) => provider.id === state.providerId) ?? providers[0];
  let defaultModel = chosen && chosen.id === state.providerId ? state.model : "";
  if (!defaultModel && chosen) defaultModel = chosen.models[0]?.id ?? "";
  const defaultProvider = chosen?.id ?? "";

  const search = {
    backend: draft.search.backend,
    maxResults: Math.min(10, Math.max(1, Math.round(Number(draft.search.maxResults) || 5))),
    baseUrl: draft.search.baseUrl.trim(),
  };
  if (draft.search._clearKey) search.apiKey = null;
  else if (draft.search.apiKey.trim()) search.apiKey = draft.search.apiKey.trim();

  dom.settingsSave.disabled = true;
  setSaveState("Saving…", false);
  try {
    const data = await apiRequest("/api/settings", {
      method: "POST",
      body: {
        providers,
        search,
        allowWrite: draft.allowWrite,
        maxSteps: Math.min(40, Math.max(1, Math.round(Number(draft.maxSteps) || 10))),
        systemPromptExtra: draft.systemPromptExtra,
        defaultProvider,
        defaultModel,
      },
    });
    if (data.config) applyConfigSummary(data.config);
    state.settingsDirty = false;
    closeSettings();
    reconcileSelection();
    renderEmptyState();
    updateTopbar();
    toast("Settings saved.");
  } catch (error) {
    setSaveState("Not saved", true);
    toast(`Could not save settings: ${error.message}`, "error");
  } finally {
    dom.settingsSave.disabled = false;
  }
}

/* ---------- message rendering ---------- */

function maybeScroll(force = false) {
  if (!force && !state.autoScroll) return;
  dom.chat.scrollTop = dom.chat.scrollHeight;
}

function addErrorNote(container, message) {
  const note = el("div", "error-note");
  note.textContent = String(message ?? "");
  container.append(note);
}

function buildMessageMeta(message, options = {}) {
  const meta = el("div", "msg-meta");
  const time = el("span");
  time.textContent = formatClock(message?.createdAt || Date.now());
  meta.append(time);
  const usageText = formatUsage(options.usage ?? message?.usage);
  if (usageText) {
    const sep = el("span", "meta-sep");
    sep.textContent = "·";
    meta.append(sep);
    const usage = el("span");
    usage.textContent = usageText;
    meta.append(usage);
  }
  if (message?.stopped || options.stopped) {
    const sep = el("span", "meta-sep");
    sep.textContent = "·";
    meta.append(sep);
    const stopped = el("span", "stopped");
    stopped.textContent = "Stopped";
    meta.append(stopped);
  }
  if (message?.error) {
    const sep = el("span", "meta-sep");
    sep.textContent = "·";
    meta.append(sep);
    const failed = el("span", "failed");
    failed.textContent = "Failed";
    meta.append(failed);
  } else if (options.error) {
    const sep = el("span", "meta-sep");
    sep.textContent = "·";
    meta.append(sep);
    const failed = el("span", "failed");
    failed.textContent = "Failed";
    meta.append(failed);
  }
  return meta;
}

function buildUserMessage(text, images = []) {
  const message = el("div", "msg user");
  const bubble = el("div", "bubble");
  if (text && text.trim()) {
    const md = el("div", "md");
    md.innerHTML = renderMarkdown(text);
    bubble.append(md);
  }
  if (images.length > 0) {
    const row = el("div", "assistant-images");
    for (const image of images) {
      const src = image.dataUrl
        ? image.dataUrl
        : image.mediaId
          ? `/api/media/${encodeURIComponent(image.mediaId)}`
          : "";
      if (!src) continue;
      const img = el("img");
      img.src = src;
      img.alt = image.name || "Attached image";
      img.dataset.zoom = "1";
      row.append(img);
    }
    if (row.childElementCount > 0) bubble.append(row);
  }
  message.append(bubble);
  return message;
}

function buildSearchCard(query, results) {
  const wrap = el("div", "web-search");
  const head = el("div", "web-search-head");
  head.innerHTML = ICONS.globe;
  const label = el("span");
  label.textContent = "Web search";
  head.append(label);
  if (query) {
    const q = el("span", "web-search-query");
    q.textContent = `“${query}”`;
    head.append(q);
  }
  wrap.append(head);

  const seen = new Set();
  const items = [];
  for (const result of Array.isArray(results) ? results : []) {
    if (!result || typeof result !== "object") continue;
    const url = safeUrl(result.url, false);
    const key = url || result.title;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    items.push({ ...result, url });
  }

  if (items.length === 0) {
    const empty = el("div", "web-search-empty");
    empty.textContent = "No results returned.";
    wrap.append(empty);
    return wrap;
  }

  const list = el("ul", "web-results");
  for (const result of items) {
    const li = el("li");
    const title = result.title || result.url || "Result";
    if (result.url) {
      const link = el("a");
      link.href = result.url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = title;
      if (result.snippet) link.title = result.snippet;
      li.append(link);
      const url = el("span", "result-url");
      url.textContent = hostOf(result.url);
      li.append(url);
    } else {
      const text = el("span", "web-search-query");
      text.textContent = title;
      li.append(text);
    }
    list.append(li);
  }
  wrap.append(list);
  return wrap;
}

function toolBodyHtml(result) {
  if (!result) return '<p class="tool-pending-note">Running…</p>';
  const content = typeof result.content === "string" ? result.content : "";
  let html = "";
  if (content) {
    const lines = content.split("\n");
    const isDiff =
      /^Edited .*\n\n/i.test(content) || lines.some((line) => line.startsWith("@@"));
    if (isDiff) {
      const painted = lines.map((line) => {
        let cls = "";
        if (line.startsWith("@@")) cls = "diff-hunk";
        else if (line.startsWith("+") && !line.startsWith("+++")) cls = "diff-add";
        else if (line.startsWith("-") && !line.startsWith("---")) cls = "diff-del";
        return cls ? `<span class="${cls}">${escapeHtml(line)}</span>` : escapeHtml(line);
      });
      html += `<pre>${painted.join("\n")}</pre>`;
    } else {
      html += `<pre>${escapeHtml(content)}</pre>`;
    }
  } else {
    html += '<p class="hint">No output.</p>';
  }
  if (Array.isArray(result.images) && result.images.length > 0) {
    html += '<div class="tool-images">';
    for (const image of result.images) {
      if (!image?.mediaId) continue;
      html += `<img src="/api/media/${encodeURIComponent(image.mediaId)}" alt="Tool image" data-zoom="1" loading="lazy" />`;
    }
    html += "</div>";
  }
  return html;
}

function buildToolCard(options) {
  const { callId, name, args, title, result, open } = options;
  const card = el("div", "tool-card");
  if (callId) card.dataset.callId = callId;
  if (!result) card.classList.add("pending");
  if (result?.isError) card.classList.add("error");

  const head = el("button", "tool-head");
  head.type = "button";
  head.setAttribute("aria-expanded", "false");
  head.innerHTML =
    `<span class="tool-icon">${toolIcon(name)}</span>` +
    '<span class="tool-label">' +
    `<span class="tool-name">${escapeHtml(prettyToolName(name))}</span>` +
    `<span class="tool-target">${escapeHtml(truncate(title || toolTitle(name, args), 90))}</span>` +
    "</span>";
  const summary = el("span", "tool-summary");
  summary.textContent = result ? result.summary || (result.isError ? "Failed" : "Done") : "Running…";
  head.append(summary);
  const chev = el("span", "tool-chev");
  chev.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10l5 5 5-5" /></svg>';
  head.append(chev);
  card.append(head);

  const body = el("div", "tool-body hidden");
  body.innerHTML = toolBodyHtml(result);
  card.append(body);

  const shouldOpen = open === true || (open !== false && result?.isError === true);
  if (shouldOpen) {
    card.classList.add("open");
    body.classList.remove("hidden");
    head.setAttribute("aria-expanded", "true");
  }
  return card;
}

function updateToolCard(card, result) {
  card.classList.remove("pending");
  card.classList.toggle("error", result?.isError === true);
  const summary = qs(".tool-summary", card);
  if (summary) summary.textContent = result?.summary || (result?.isError ? "Failed" : "Done");
  const body = qs(".tool-body", card);
  if (body) body.innerHTML = toolBodyHtml(result);
  if (result?.isError) openToolCard(card);
}

function openToolCard(card) {
  card.classList.add("open");
  const head = qs(".tool-head", card);
  const body = qs(".tool-body", card);
  head?.setAttribute("aria-expanded", "true");
  body?.classList.remove("hidden");
}

function toggleToolCard(card) {
  const open = !card.classList.contains("open");
  card.classList.toggle("open", open);
  const head = qs(".tool-head", card);
  const body = qs(".tool-body", card);
  head?.setAttribute("aria-expanded", String(open));
  body?.classList.toggle("hidden", !open);
}

function settlePendingTool(card, label) {
  if (!card) return;
  card.classList.remove("pending");
  card.classList.add("error");
  const summary = qs(".tool-summary", card);
  if (summary) summary.textContent = label;
  const body = qs(".tool-body", card);
  if (body) {
    body.innerHTML = `<p class="tool-pending-note">${escapeHtml(label)}</p>`;
    body.classList.remove("hidden");
  }
  openToolCard(card);
}

function buildAssistantMessage(message, toolResults) {
  const wrapper = el("div", "msg assistant");
  const avatar = el("div", "avatar");
  const avatarImg = el("img");
  avatarImg.src = "/favicon.svg";
  avatarImg.alt = "";
  avatar.append(avatarImg);
  const content = el("div", "content");
  wrapper.append(avatar, content);

  let visible = false;
  for (const part of Array.isArray(message.parts) ? message.parts : []) {
    if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
      const md = el("div", "md");
      md.innerHTML = renderMarkdown(part.text);
      content.append(md);
      visible = true;
    } else if (part.type === "search") {
      if (!part.query && !(part.results?.length > 0)) continue;
      content.append(buildSearchCard(part.query, part.results));
      visible = true;
    } else if (part.type === "tool_call") {
      const result = toolResults.get(part.id) ?? null;
      content.append(
        buildToolCard({
          callId: part.id,
          name: part.name,
          args: part.args,
          title: toolTitle(part.name, part.args),
          result,
        }),
      );
      visible = true;
    }
  }

  if (message.error) {
    addErrorNote(content, message.error);
    visible = true;
  }
  if (!visible) return null;

  content.append(buildMessageMeta(message));
  return wrapper;
}

function renderSessionMessages(session) {
  dom.messages.innerHTML = "";
  const toolResults = new Map();
  for (const message of Array.isArray(session.messages) ? session.messages : []) {
    if (message.role !== "tool") continue;
    for (const part of Array.isArray(message.parts) ? message.parts : []) {
      if (part.type === "tool_result") toolResults.set(part.id, part);
    }
  }

  let rendered = 0;
  for (const message of Array.isArray(session.messages) ? session.messages : []) {
    if (message.role === "user") {
      const text = (Array.isArray(message.parts) ? message.parts : [])
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n\n");
      const images = (Array.isArray(message.parts) ? message.parts : []).filter(
        (part) => part.type === "image",
      );
      dom.messages.append(buildUserMessage(text, images));
      rendered += 1;
    } else if (message.role === "assistant") {
      const node = buildAssistantMessage(message, toolResults);
      if (node) {
        dom.messages.append(node);
        rendered += 1;
      }
    }
  }
  updateChatView();
  if (rendered === 0) {
    state.autoScroll = true;
    renderEmptyState();
  }
  maybeScroll(true);
}

/* ---------- live streaming ---------- */

function renderUserLive(text, images) {
  dom.messages.append(buildUserMessage(text, images));
  updateChatView();
  state.autoScroll = true;
  maybeScroll(true);
}

function createAssistantStep(placeholder) {
  const wrapper = el("div", "msg assistant");
  const avatar = el("div", "avatar");
  const avatarImg = el("img");
  avatarImg.src = "/favicon.svg";
  avatarImg.alt = "";
  avatar.append(avatarImg);
  const content = el("div", "content");
  wrapper.append(avatar, content);
  dom.messages.append(wrapper);

  let thinking = null;
  if (placeholder) {
    thinking = el("span", "thinking");
    thinking.innerHTML = "<span></span><span></span><span></span>";
    content.append(thinking);
  }
  maybeScroll();
  return {
    id: null,
    msg: wrapper,
    content,
    thinking,
    md: null,
    text: "",
    streaming: false,
    assistantMessage: null,
    metaEl: null,
    searches: new Set(),
    raf: 0,
    hadContent: false,
    error: null,
  };
}

function startLive() {
  state.live = {
    placeholder: createAssistantStep(true),
    steps: new Map(),
    lastStep: null,
    toolCards: new Map(),
    usageByStep: new Map(),
    errorTexts: new Set(),
    doneSeen: false,
    stopped: false,
    hadContent: false,
  };
}

function ensureStep(stepId) {
  const live = state.live;
  if (!live) return null;
  let step = live.steps.get(stepId);
  if (step) return step;
  if (live.placeholder) {
    step = live.placeholder;
    live.placeholder = null;
  } else {
    step = createAssistantStep(false);
  }
  step.id = stepId;
  step.streaming = true;
  if (step.thinking) {
    step.thinking.remove();
    step.thinking = null;
  }
  if (live.lastStep && live.lastStep !== step) finalizeStep(live.lastStep, live);
  live.steps.set(stepId, step);
  live.lastStep = step;
  return step;
}

function renderStepText(step) {
  if (!step) return;
  if (!step.text) {
    if (step.md) {
      step.md.remove();
      step.md = null;
    }
    return;
  }
  if (!step.md) {
    step.md = el("div", "md");
    step.content.append(step.md);
  }
  step.md.innerHTML =
    renderMarkdown(step.text) + (step.streaming ? '<span class="inline-cursor"></span>' : "");
}

function scheduleStepRender(step) {
  if (!step || step.raf) return;
  step.raf = window.requestAnimationFrame(() => {
    step.raf = 0;
    renderStepText(step);
    maybeScroll();
  });
}

function handleDelta(stepId, text) {
  if (!state.live || typeof text !== "string") return;
  const step = ensureStep(stepId);
  if (!step) return;
  step.text += text;
  step.streaming = true;
  step.hadContent = true;
  state.live.hadContent = true;
  scheduleStepRender(step);
}

function handleSearchEvent(stepId, query, results) {
  if (!state.live) return;
  const step = ensureStep(stepId);
  if (!step) return;
  const signature = `${query ?? ""}\u0000${(Array.isArray(results) ? results : [])
    .map((item) => `${item?.url ?? ""}|${item?.title ?? ""}`)
    .join("\u0000")}`;
  if (step.searches.has(signature)) return;
  step.searches.add(signature);
  step.content.append(buildSearchCard(query || "", Array.isArray(results) ? results : []));
  step.hadContent = true;
  state.live.hadContent = true;
  maybeScroll();
}

function handleAssistantEvent(message) {
  if (!state.live || !message || typeof message !== "object") return;
  const step = ensureStep(message.id || `assistant-${Date.now()}`);
  if (!step) return;
  const text = (Array.isArray(message.parts) ? message.parts : [])
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n\n");
  step.streaming = false;
  if (step.raf) {
    window.cancelAnimationFrame(step.raf);
    step.raf = 0;
  }
  if (text.trim()) {
    step.text = text;
    renderStepText(step);
  } else if (step.text) {
    renderStepText(step);
  }

  for (const part of Array.isArray(message.parts) ? message.parts : []) {
    if (part.type !== "search") continue;
    if (!part.query && !(part.results?.length > 0)) continue;
    const signature = `${part.query ?? ""}\u0000${(Array.isArray(part.results) ? part.results : [])
      .map((item) => `${item?.url ?? ""}|${item?.title ?? ""}`)
      .join("\u0000")}`;
    if (step.searches.has(signature)) continue;
    step.searches.add(signature);
    step.content.append(buildSearchCard(part.query || "", part.results ?? []));
    step.hadContent = true;
  }

  step.assistantMessage = message;
  step.hadContent = true;
  state.live.hadContent = true;
  if (message.error) noteError(message.error, { toastIt: false, step });
  if (message.stopped) state.live.stopped = true;
  maybeScroll();
}

function handleUsageEvent(stepId, usage) {
  if (!state.live || !usage || typeof usage !== "object") return;
  const current = state.live.usageByStep.get(stepId) ?? {};
  state.live.usageByStep.set(stepId, { ...current, ...usage });
}

function handleToolStartEvent(callId, name, args, title) {
  if (!state.live) return;
  if (state.live.toolCards.has(callId)) return;
  const step = state.live.lastStep ?? ensureStep(`tools-${callId}`);
  if (!step) return;
  const card = buildToolCard({
    callId,
    name,
    args,
    title,
    result: null,
  });
  step.content.append(card);
  step.hadContent = true;
  state.live.hadContent = true;
  state.live.toolCards.set(callId, { card, step });
  maybeScroll();
}

function handleToolEndEvent(data) {
  if (!state.live) return;
  const entry = state.live.toolCards.get(data.callId);
  const result = {
    content: typeof data.content === "string" ? data.content : "",
    isError: data.isError === true,
    summary: data.summary,
    images: Array.isArray(data.images) ? data.images : [],
  };
  if (entry) {
    updateToolCard(entry.card, result);
    state.live.toolCards.delete(data.callId);
  } else {
    const step = state.live.lastStep ?? ensureStep(`tools-${data.callId}`);
    if (step) {
      step.content.append(
        buildToolCard({
          callId: data.callId,
          name: data.name,
          args: {},
          title: data.name,
          result,
        }),
      );
      step.hadContent = true;
    }
  }
  state.live.hadContent = true;
  maybeScroll();
}

function noteError(message, options = {}) {
  const text = String(message ?? "").trim();
  if (!text) return;
  const live = state.live;
  if (!live) {
    if (options.toastIt !== false) toast(text, "error", 7000);
    return;
  }
  if (live.errorTexts.has(text)) return;
  live.errorTexts.add(text);
  let step = options.step ?? live.lastStep;
  if (!step) step = ensureStep(`error-${live.errorTexts.size}`);
  if (step) {
    addErrorNote(step.content, text);
    step.hadContent = true;
    step.error = step.error || text;
  }
  live.hadContent = true;
  if (options.toastIt !== false) toast(text, "error", 7000);
}

function finalizeStep(step, live) {
  if (!step) return;
  if (step.raf) {
    window.cancelAnimationFrame(step.raf);
    step.raf = 0;
  }
  if (step.streaming) {
    step.streaming = false;
    renderStepText(step);
  }
  if (step.thinking) {
    step.thinking.remove();
    step.thinking = null;
  }
  const hasText = Boolean(step.text) || Boolean(step.assistantMessage) || step.searches.size > 0;
  const stoppedHere = Boolean(live?.stopped && live.lastStep === step);
  if (!step.metaEl && (step.assistantMessage || ((stoppedHere || step.error) && hasText))) {
    const usage = step.assistantMessage?.usage ?? live?.usageByStep.get(step.id);
    step.metaEl = buildMessageMeta(step.assistantMessage, {
      usage,
      stopped: stoppedHere,
      error: step.error ?? undefined,
    });
    step.content.append(step.metaEl);
  }
  if (step.content.childElementCount === 0) step.msg.remove();
}

function finalizeLive() {
  const live = state.live;
  if (!live) return;

  for (const entry of live.toolCards.values()) {
    settlePendingTool(entry.card, live.stopped ? "Stopped" : "Not completed");
    entry.step.hadContent = true;
  }
  live.toolCards.clear();

  if (live.placeholder) {
    if (live.placeholder.thinking) live.placeholder.thinking.remove();
    if (live.placeholder.content.childElementCount === 0) {
      if (!live.hadContent && live.errorTexts.size === 0) {
        const message = live.stopped
          ? "Stopped before a response arrived."
          : "The model returned no output.";
        addErrorNote(live.placeholder.content, message);
        live.hadContent = true;
      } else {
        live.placeholder.msg.remove();
      }
    }
    finalizeStep(live.placeholder, live);
    live.placeholder = null;
  }

  for (const step of live.steps.values()) finalizeStep(step, live);

  if (!live.doneSeen && !live.stopped && live.errorTexts.size === 0) {
    toast("The connection ended before the final status arrived.", "warn");
  }
  state.live = null;
  updateChatView();
  maybeScroll(true);
}

function handleDoneEvent(data) {
  if (!state.live) return;
  state.live.doneSeen = true;
  if (data.stopped === true) state.live.stopped = true;
  if (data.session) {
    state.sessionId = data.session.id;
    state.sessionMeta = data.session;
    upsertSessionMeta(data.session);
    writeStorage(STORAGE_LAST_SESSION, data.session.id);
  }
  if (typeof data.error === "string") noteError(data.error, { toastIt: true });
  updateComposerStatus();
}

function handleSseEvent(event, rawData) {
  let data;
  try {
    data = JSON.parse(rawData);
  } catch {
    return;
  }
  if (event === "session") {
    if (data && typeof data.id === "string") {
      state.sessionId = data.id;
      state.sessionMeta = data;
      upsertSessionMeta(data);
      writeStorage(STORAGE_LAST_SESSION, data.id);
    }
    return;
  }
  if (!state.live) return;
  if (event === "delta") {
    handleDelta(data.stepId, data.text);
  } else if (event === "search") {
    handleSearchEvent(data.stepId, data.query, data.results);
  } else if (event === "usage") {
    handleUsageEvent(data.stepId, data.usage);
  } else if (event === "notice") {
    if (typeof data.message === "string") toast(data.message, "warn", 6200);
  } else if (event === "assistant") {
    handleAssistantEvent(data.message);
  } else if (event === "tool_start") {
    handleToolStartEvent(data.callId, data.name, data.args, data.title);
  } else if (event === "tool_end") {
    handleToolEndEvent(data);
  } else if (event === "error") {
    noteError(data.message, { toastIt: true });
  } else if (event === "done") {
    handleDoneEvent(data);
  }
}

function parseSseBlock(block) {
  let event = "message";
  const data = [];
  for (const line of block.split("\n")) {
    if (!line || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
  }
  return data.length ? { event, data: data.join("\n") } : null;
}

async function* readSseBody(response) {
  if (!response.body) throw new Error("The server returned no response stream.");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      buffer = buffer.replace(/\r\n/g, "\n");
      let split;
      while ((split = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, split);
        buffer = buffer.slice(split + 2);
        const parsed = parseSseBlock(block);
        if (parsed) yield parsed;
      }
    }
    buffer += decoder.decode();
    buffer = buffer.replace(/\r\n/g, "\n");
    if (buffer.trim()) {
      const parsed = parseSseBlock(buffer);
      if (parsed) yield parsed;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The reader may already be released after an abort.
    }
  }
}

function stopStream() {
  if (!state.busy || !state.controller) return;
  state.stopRequested = true;
  updateComposerStatus();
  try {
    state.controller.abort();
  } catch {
    // Ignore.
  }
}

async function sendMessage() {
  if (state.busy || state.fatal) return;
  const text = dom.input.value.trim();
  const ready = state.attachments.filter((item) => item.status === "ready" && item.mediaId);
  if (state.attachments.some((item) => item.status !== "ready")) {
    toast("Wait for images to finish uploading.", "warn");
    return;
  }
  if (!text && ready.length === 0) {
    dom.input.focus();
    return;
  }
  if (!state.config || state.config.providers.length === 0) {
    toast("Add an AI provider in Settings first.", "warn");
    openSettings();
    return;
  }
  const provider = currentProvider();
  if (!provider) {
    toast("Choose a provider in Settings.", "warn");
    openSettings();
    return;
  }
  if (!state.model) {
    toast("Choose a model from the top bar first.", "warn");
    openModelMenu();
    return;
  }
  if (ready.length > 0 && !providerHasVision(provider)) {
    toast("Image input is disabled for this provider.", "warn");
    return;
  }

  const sentImages = ready.map((item) => ({ dataUrl: item.dataUrl, name: item.name }));
  const body = {
    text,
    providerId: provider.id,
    model: state.model,
    images: ready.map((item) => ({ mediaId: item.mediaId, name: item.name })),
  };
  if (state.sessionId) body.sessionId = state.sessionId;

  const controller = new AbortController();
  state.controller = controller;
  state.stopRequested = false;
  state.live = null;
  setBusy(true);

  let response;
  try {
    response = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(await responseFailure(response));
  } catch (error) {
    state.controller = null;
    setBusy(false);
    if (state.stopRequested || isAbortError(error)) {
      toast("Stopped.", "warn", 2500);
    } else {
      toast(`Could not send the message: ${error.message}`, "error", 7000);
    }
    state.stopRequested = false;
    updateComposerStatus();
    dom.input.focus();
    return;
  }

  renderUserLive(text, sentImages);
  dom.input.value = "";
  state.attachments = [];
  renderAttachments();
  resizeInput();
  updateSendState();
  startLive();

  try {
    for await (const message of readSseBody(response)) {
      if (!state.live) break;
      handleSseEvent(message.event, message.data);
    }
  } catch (error) {
    if (state.live) {
      if (state.stopRequested || isAbortError(error)) state.live.stopped = true;
      else noteError(error?.message ?? String(error), { toastIt: true });
    }
  } finally {
    if (state.live) {
      if (state.stopRequested) state.live.stopped = true;
      finalizeLive();
    }
    state.controller = null;
    state.stopRequested = false;
    setBusy(false);
    updateComposerStatus();
    maybeScroll(true);
    dom.input.focus();
  }
}

/* ---------- events ---------- */

function isSettingsOpen() {
  return !dom.settingsLayer.classList.contains("hidden");
}

function isLightboxOpen() {
  return !dom.lightboxLayer.classList.contains("hidden");
}

function handleChatClick(event) {
  const target = event.target;
  if (!(target instanceof Element)) return;

  const copyButton = target.closest(".copy-code");
  if (copyButton) {
    event.preventDefault();
    const block = copyButton.closest(".code-block");
    const code = block ? qs("code", block) : null;
    const text = code?.textContent ?? "";
    if (!text) return;
    copyText(text).then((ok) => {
      if (!ok) {
        toast("Could not copy the code block.", "warn");
        return;
      }
      const previous = copyButton.textContent;
      copyButton.textContent = "copied";
      copyButton.classList.add("copied");
      window.setTimeout(() => {
        copyButton.textContent = previous || "copy";
        copyButton.classList.remove("copied");
      }, 1400);
    });
    return;
  }

  const toolHead = target.closest(".tool-head");
  if (toolHead) {
    const card = toolHead.closest(".tool-card");
    if (card) toggleToolCard(card);
    return;
  }

  const zoom = target.closest("img[data-zoom]");
  if (zoom) {
    event.preventDefault();
    openLightbox(zoom.currentSrc || zoom.src, zoom.alt);
  }
}

function handleEmptyStateClick(event) {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const suggestion = target.closest("[data-suggestion]");
  if (suggestion) {
    const index = Number(suggestion.dataset.suggestion);
    const item = SUGGESTIONS[index];
    if (!item || state.busy || state.fatal) return;
    dom.input.value = item.prompt;
    resizeInput();
    updateSendState();
    dom.input.focus();
    dom.input.setSelectionRange(dom.input.value.length, dom.input.value.length);
    return;
  }
  if (target.closest("[data-open-settings]")) {
    event.preventDefault();
    openSettings("providers");
  }
}

function handleSessionListClick(event) {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const remove = target.closest("[data-delete]");
  if (remove) {
    event.preventDefault();
    event.stopPropagation();
    deleteSession(remove.dataset.delete).catch(() => {});
    return;
  }
  const open = target.closest("[data-open]");
  if (open) {
    event.preventDefault();
    openSession(open.dataset.open).catch((error) => {
      toast(`Could not open the conversation: ${error.message}`, "error");
    });
  }
}

function handleComposerKeydown(event) {
  if (event.key !== "Enter" || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) {
    return;
  }
  if (event.isComposing) return;
  event.preventDefault();
  if (!dom.sendBtn.disabled && !state.busy) {
    sendMessage().catch((error) => toast(`Could not send the message: ${error.message}`, "error"));
  }
}

function handleSettingsKeydown(event) {
  if (event.key !== "Enter") return;
  if (event.target !== dom.searchTestInput) return;
  event.preventDefault();
  testSearch().catch(() => {});
}

function handleGlobalKeydown(event) {
  if (event.key === "Escape") {
    if (isLightboxOpen()) {
      event.preventDefault();
      closeLightbox();
      return;
    }
    if (isSettingsOpen()) {
      event.preventDefault();
      tryCloseSettings();
      return;
    }
    if (state.modelMenuOpen) {
      event.preventDefault();
      closeModelMenu();
      dom.modelBtn.focus();
      return;
    }
    if (state.busy) {
      event.preventDefault();
      stopStream();
      return;
    }
    return;
  }

  const mod = event.ctrlKey || event.metaKey;
  if (!mod) return;
  if (event.shiftKey && (event.key === "O" || event.key === "o")) {
    event.preventDefault();
    newChat();
    return;
  }
  if (!event.shiftKey && event.key === ",") {
    event.preventDefault();
    openSettings();
  }
}

function bindEvents() {
  dom.composer.addEventListener("submit", (event) => {
    event.preventDefault();
    sendMessage().catch((error) => toast(`Could not send the message: ${error.message}`, "error"));
  });

  dom.input.addEventListener("input", () => {
    resizeInput();
    updateSendState();
  });
  dom.input.addEventListener("keydown", handleComposerKeydown);
  dom.attachBtn.addEventListener("click", () => dom.fileInput.click());
  dom.fileInput.addEventListener("change", () => {
    const files = dom.fileInput.files ? [...dom.fileInput.files] : [];
    dom.fileInput.value = "";
    if (files.length > 0) handleFiles(files).catch(() => {});
  });
  dom.attachments.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const remove = target.closest("[data-remove]");
    if (remove) {
      event.preventDefault();
      removeAttachment(remove.dataset.remove);
    }
  });
  dom.stopBtn.addEventListener("click", stopStream);

  dom.brand.addEventListener("click", (event) => {
    event.preventDefault();
    newChat();
  });
  dom.newChat.addEventListener("click", newChat);
  dom.sessionList.addEventListener("click", handleSessionListClick);
  dom.emptyState.addEventListener("click", handleEmptyStateClick);

  dom.openSidebar.addEventListener("click", openSidebar);
  dom.closeSidebar.addEventListener("click", closeSidebar);
  dom.scrim.addEventListener("click", closeSidebar);

  dom.modelBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    toggleModelMenu();
  });
  dom.modelMenu.addEventListener("click", handleModelMenuClick);
  dom.modelMenu.addEventListener("keydown", handleModelMenuKeydown);
  dom.modelMenu.addEventListener("input", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement) || target.id !== "model-search") return;
    state.modelMenuQuery = target.value;
    const caret = target.selectionStart ?? target.value.length;
    updateModelMenuList();
    const input = qs("#model-search", dom.modelMenu);
    if (input) {
      input.focus({ preventScroll: true });
      const position = Math.min(caret, input.value.length);
      input.setSelectionRange(position, position);
    }
  });

  document.addEventListener("pointerdown", (event) => {
    if (!state.modelMenuOpen) return;
    const target = event.target;
    if (!(target instanceof Node)) return;
    if (dom.modelMenu.contains(target) || dom.modelBtn.contains(target)) return;
    closeModelMenu();
  });

  dom.messages.addEventListener("click", handleChatClick);
  dom.chat.addEventListener("scroll", () => {
    const remaining = dom.chat.scrollHeight - dom.chat.scrollTop - dom.chat.clientHeight;
    state.autoScroll = remaining < 80;
  });

  dom.settingsBtn.addEventListener("click", () => openSettings());
  dom.workspace.addEventListener("click", () => {
    if (state.fatal) return;
    openSettings("agent");
    window.requestAnimationFrame(() => {
      dom.workspaceInput.focus();
      dom.workspaceInput.select();
    });
  });
  dom.settingsClose.addEventListener("click", tryCloseSettings);
  dom.settingsCancel.addEventListener("click", tryCloseSettings);
  dom.workspaceApply.addEventListener("click", () => {
    applyWorkspace().catch(() => {});
  });
  dom.workspaceInput.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    applyWorkspace().catch(() => {});
  });
  dom.settingsSave.addEventListener("click", () => {
    saveSettings().catch((error) => toast(`Could not save settings: ${error.message}`, "error"));
  });
  dom.settingsLayer.addEventListener("pointerdown", (event) => {
    if (event.target === dom.settingsLayer) tryCloseSettings();
  });
  dom.settingsTabs.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const button = target.closest("button[data-tab]");
    if (!button) return;
    activateSettingsTab(button.dataset.tab);
  });
  dom.settingsLayer.addEventListener("input", handleSettingsInput);
  dom.settingsLayer.addEventListener("change", handleSettingsInput);
  dom.providerCards.addEventListener("click", handleProviderCardClick);
  dom.addProvider.addEventListener("click", () => addProviderFromPreset(dom.presetSelect.value));
  dom.clearSearchKey.addEventListener("click", handleClearSearchKey);
  dom.searchTestBtn.addEventListener("click", () => testSearch().catch(() => {}));
  dom.settingsLayer.addEventListener("keydown", handleSettingsKeydown);

  dom.lightboxClose.addEventListener("click", closeLightbox);
  dom.lightboxLayer.addEventListener("click", (event) => {
    if (event.target === dom.lightboxLayer) closeLightbox();
  });

  document.addEventListener("keydown", handleGlobalKeydown);
  window.addEventListener("resize", resizeInput);
}

init();

