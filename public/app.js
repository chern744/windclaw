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
  pendingWorkspace: "",
  pendingAgentSettings: null,
  lastInputTokens: 0,
  busy: false,
  controller: null,
  stopRequested: false,
  live: null,
  /** The conversation our own chat-stream turn belongs to (null = none). */
  turnSessionId: null,
  /** Sessions with a turn running anywhere (QQ bot or another page). */
  runningSessions: new Set(),
  /**
   * Running sessions whose progress comes only from the broadcast channel:
   * another page, the QQ bot, or our own turn after a refresh. Turns started
   * by this page's chat stream are not listed, so their echoed progress is
   * not painted twice.
   */
  foreignTurns: new Set(),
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
  upload:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15.5V4.5M8 8l4-3.5L16 8" /><path d="M4.5 15v3.5A1.5 1.5 0 0 0 6 20h12a1.5 1.5 0 0 0 1.5-1.5V15" /></svg>',
  pencil:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20l4.5-1L19 8.5a2.1 2.1 0 0 0-3-3L5.5 16z" /><path d="M14.5 6.5l3 3" /></svg>',
  folder:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7.5h6l2 2h9v9a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 18.5z" /></svg>',
  link:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 13.5a3.5 3.5 0 0 0 5 0l3-3a3.5 3.5 0 0 0-5-5l-1.5 1.5" /><path d="M14 10.5a3.5 3.5 0 0 0-5 0l-3 3a3.5 3.5 0 0 0 5 5l1.5-1.5" /></svg>',
  wrench:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.5 6.5a4 4 0 0 0-5 5L4 17l3 3 5.5-5.5a4 4 0 0 0 5-5l-2.5 2.5-2.5-2.5z" /></svg>',
  terminal:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="2.5" /><path d="M7 9.5l3 2.5-3 2.5M12.5 15h4" /></svg>',
  compass:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5" /><path d="M15.5 8.5l-2 5-5 2 2-5z" /></svg>',
  spark:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5L18 18M18 6l-2.5 2.5M8.5 15.5L6 18" /></svg>',
  bug:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="8" width="10" height="11" rx="4" /><path d="M9 8V6a3 3 0 0 1 6 0v2M4 11h3M17 11h3M4 16h3M17 16h3" /></svg>',
  book:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v16H6.5A2.5 2.5 0 0 0 4 21z" /><path d="M4 18.5A2.5 2.5 0 0 1 6.5 16H20" /></svg>',
  revert:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 7L4 12l5 5" /><path d="M4 12h10.5a5.5 5.5 0 0 1 0 11H10" /></svg>',
  ask:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v7a2.5 2.5 0 0 1-2.5 2.5H12l-4.5 4.5V16H6.5A2.5 2.5 0 0 1 4 13.5z" /><path d="M8 8.5h8M8 11.5h5" /></svg>',
  shield:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z" /><path d="M12 8v4M12 15h.01" /></svg>',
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

/** Generate a 16-character hex id, matching the server's randomId(8) format. */
function newMessageId() {
  const bytes = new Uint8Array(8);
  if (window.crypto && typeof window.crypto.getRandomValues === "function") {
    window.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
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
    send_file: "Send file",
    ls: "List",
    grep: "Grep",
    web_search: "Web search",
    fetch_url: "Fetch URL",
    shell: "Shell",
    browser_navigate: "Open page",
    browser_snapshot: "Read page",
    browser_click: "Click",
    browser_type: "Type",
    browser_key: "Press key",
    browser_screenshot: "Screenshot",
    browser_evaluate: "Evaluate",
    ask_user: "Ask user",
    rename_session: "Rename chat",
  };
  if (labels[name]) return labels[name];
  const text = String(name || "tool").replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function toolIcon(name) {
  if (name === "read") return ICONS.file;
  if (name === "send_file") return ICONS.upload;
  if (name === "write" || name === "edit") return ICONS.pencil;
  if (name === "ls") return ICONS.folder;
  if (name === "grep") return ICONS.search;
  if (name === "web_search") return ICONS.globe;
  if (name === "fetch_url") return ICONS.link;
  if (name === "shell") return ICONS.terminal;
  if (name.startsWith("browser_")) return ICONS.compass;
  if (name === "ask_user") return ICONS.ask;
  if (name === "rename_session") return ICONS.pencil;
  return ICONS.wrench;
}

function toolTitle(name, args) {
  const record = args && typeof args === "object" ? args : {};
  const filePath = typeof record.path === "string" ? record.path : "";
  if (name === "read" || name === "write" || name === "edit") {
    return filePath ? `${name} ${filePath}` : name;
  }
  if (name === "send_file") {
    if (!filePath) return "send file";
    const asName = typeof record.name === "string" ? record.name.trim() : "";
    return asName && asName !== filePath.split(/[\\/]/).pop()
      ? `send ${filePath} as ${asName}`
      : `send ${filePath}`;
  }
  if (name.startsWith("browser_")) {
    return browserToolTitle(name, record);
  }
  if (name === "ask_user") {
    const question = typeof record.question === "string" ? record.question.replace(/\s+/g, " ").trim() : "";
    return question ? `ask ${truncate(question, 80)}` : "ask user";
  }
  if (name === "rename_session") {
    const title = typeof record.title === "string" ? record.title.replace(/\s+/g, " ").trim() : "";
    return title ? `rename “${truncate(title, 80)}”` : "rename chat";
  }
  if (name === "ls") return `ls ${filePath || "."}`;
  if (name === "grep") return typeof record.pattern === "string" ? `grep ${record.pattern}` : "grep";
  if (name === "web_search") {
    return typeof record.query === "string" ? `search “${record.query}”` : "web search";
  }
  if (name === "fetch_url") return typeof record.url === "string" ? `fetch ${record.url}` : "fetch";
  if (name === "shell") {
    const background = record.background === true ? " (background)" : "";
    return typeof record.command === "string"
      ? `shell ${truncate(record.command, 80)}${background}`
      : `shell${background}`;
  }
  if (name === "shell_status") {
    const id = typeof record.id === "string" ? record.id.trim() : "";
    return id ? `shell status ${id}` : "background shells";
  }
  if (name === "shell_stop") {
    const id = typeof record.id === "string" ? record.id.trim() : "";
    return id ? `stop shell ${id}` : "stop shell";
  }
  if (name.startsWith("browser_")) return browserToolTitle(name, record);
  return name;
}

function browserToolTitle(name, record) {
  if (name === "browser_navigate") {
    const url = typeof record.url === "string" ? record.url : "";
    const newTab = record.newTab === true ? " (new tab)" : "";
    return url ? `open ${truncate(url, 80)}${newTab}` : "open page";
  }
  if (name === "browser_snapshot") return "read page";
  if (name === "browser_click") {
    const ref = typeof record.ref === "number" ? Math.round(record.ref) : 0;
    return ref ? `click [${ref}]` : "click";
  }
  if (name === "browser_type") {
    const ref = typeof record.ref === "number" ? Math.round(record.ref) : 0;
    const text = typeof record.text === "string" ? record.text : "";
    const submit = record.submit === true ? " + Enter" : "";
    const shown = text.length > 40 ? `${text.slice(0, 39)}…` : text;
    return ref ? `type ${JSON.stringify(shown)} → [${ref}]${submit}` : "type";
  }
  if (name === "browser_key") {
    return typeof record.key === "string" ? `key ${record.key}` : "key";
  }
  if (name === "browser_screenshot") {
    return record.fullPage === true ? "screenshot full page" : "screenshot";
  }
  if (name === "browser_evaluate") {
    const expression = typeof record.expression === "string" ? record.expression : "";
    const shown = expression.replace(/\s+/g, " ").trim();
    return shown ? `eval ${truncate(shown, 80)}` : "eval";
  }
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
  dom.pageTitle = $("page-title");
  dom.readonlyPill = $("readonly-pill");
  dom.searchPill = $("search-pill");
  dom.searchPillText = $("search-pill-text");
  dom.visionPill = $("vision-pill");
  dom.visionPillText = $("vision-pill-text");
  dom.chat = $("chat");
  dom.messages = $("messages");
  dom.emptyState = $("empty-state");
  dom.requests = $("requests");
  dom.requestsList = $("requests-list");
  dom.requestsEmpty = $("requests-empty");
  dom.requestsToggle = $("requests-toggle");
  dom.requestsClose = $("close-requests");
  dom.composer = $("composer");
  dom.input = $("input");
  dom.attachments = $("attachments");
  dom.attachBtn = $("attach-btn");
  dom.fileInput = $("file-input");
  dom.sendBtn = $("send-btn");
  dom.stopBtn = $("stop-btn");
  dom.composerStatus = $("composer-status");
  dom.contextUsage = $("context-usage");
  dom.compactBtn = $("compact-btn");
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
  dom.allowShell = $("allow-shell");
  dom.allowBrowser = $("allow-browser");
  dom.permissionMode = $("permission-mode");
  dom.browserHeadless = $("browser-headless");
  dom.browserPath = $("browser-path");
  dom.qqbotEnabled = $("qqbot-enabled");
  dom.qqbotAppId = $("qqbot-app-id");
  dom.qqbotAppSecret = $("qqbot-app-secret");
  dom.qqbotSecretHint = $("qqbot-secret-hint");
  dom.qqbotClearSecret = $("qqbot-clear-secret");
  dom.qqbotOwner = $("qqbot-owner");
  dom.qqbotTranscribeProvider = $("qqbot-transcribe-provider");
  dom.qqbotTranscribeModel = $("qqbot-transcribe-model");
  dom.qqbotHistoryLimit = $("qqbot-history-limit");
  dom.shellTimeout = $("shell-timeout");
  dom.systemIdentity = $("system-identity");
  dom.systemExtra = $("system-extra");
  dom.readonlyNote = $("readonly-note");
  dom.workspaceInput = $("workspace-input");
  dom.workspaceApply = $("workspace-apply");
  dom.workspaceHint = $("workspace-hint");
  dom.workspaceLayer = $("workspace-layer");
  dom.workspaceModalTitle = $("workspace-modal-title");
  dom.workspaceModalSubtitle = $("workspace-modal-subtitle");
  dom.workspaceModalClose = $("workspace-modal-close");
  dom.chatAllowWrite = $("chat-allow-write");
  dom.chatAllowShell = $("chat-allow-shell");
  dom.chatAllowBrowser = $("chat-allow-browser");
  dom.chatPermissionMode = $("chat-permission-mode");
  dom.chatSilentTag = $("chat-silent-tag");
  dom.chatShellTimeout = $("chat-shell-timeout");
  dom.chatSystemIdentity = $("chat-system-identity");
  dom.chatSystemExtra = $("chat-system-extra");
  dom.chatWorkspaceInput = $("chat-workspace-input");
  dom.chatWorkspaceBrowse = $("chat-workspace-browse");
  dom.folderPicker = $("folder-picker");
  dom.folderUp = $("folder-up");
  dom.folderHome = $("folder-home");
  dom.folderDrives = $("folder-drives");
  dom.folderPickerPath = $("folder-picker-path");
  dom.folderPickerList = $("folder-picker-list");
  dom.chatWorkspaceHint = $("chat-workspace-hint");
  dom.chatWorkspaceError = $("chat-workspace-error");
  dom.chatWorkspaceDefault = $("chat-workspace-default");
  dom.chatWorkspaceCancel = $("chat-workspace-cancel");
  dom.chatWorkspaceApply = $("chat-workspace-apply");
  dom.saveState = $("save-state");
  dom.lightboxLayer = $("lightbox-layer");
  dom.lightboxImg = $("lightbox-img");
  dom.lightboxClose = $("lightbox-close");
  dom.toasts = $("toasts");
}

function normalizePermissionMode(value) {
  return value === "allow" || value === "deny" ? value : "ask";
}

function applyBootstrap(data) {
  state.boot = data;
  state.presets = Array.isArray(data.presets) ? data.presets : [];
  state.searchBackends = Array.isArray(data.searchBackends) ? data.searchBackends : [];
  state.sessions = Array.isArray(data.sessions) ? data.sessions : [];
  state.runningSessions = new Set(Array.isArray(data.running) ? data.running : []);
  state.config = {
    providers: Array.isArray(data.providers) ? data.providers : [],
    defaultProvider: data.defaultProvider,
    defaultModel: data.defaultModel,
    search: data.search ?? { backend: "duckduckgo", hasKey: false, maxResults: 5 },
    allowWrite: data.allowWrite !== false,
    allowShell: data.allowShell !== false,
    allowBrowser: data.allowBrowser !== false,
    browserHeadless: data.browserHeadless === true,
    permissionMode: normalizePermissionMode(data.permissionMode),
    browserPath: typeof data.browserPath === "string" ? data.browserPath : "",
    qqbot: data.qqbot ?? null,
    shellTimeoutSeconds: typeof data.shellTimeoutSeconds === "number" ? data.shellTimeoutSeconds : 600,
    systemPromptExtra: data.systemPromptExtra,
    systemIdentity: data.systemIdentity,
  };
  state.pendingWorkspace = typeof data.workspace === "string" ? data.workspace : "";
}

function applyConfigSummary(summary) {
  state.config = {
    providers: Array.isArray(summary.providers) ? summary.providers : [],
    defaultProvider: summary.defaultProvider,
    defaultModel: summary.defaultModel,
    search: summary.search ?? state.config?.search ?? { backend: "duckduckgo", hasKey: false, maxResults: 5 },
    allowWrite: summary.allowWrite !== false,
    allowShell: summary.allowShell !== false,
    allowBrowser: summary.allowBrowser !== false,
    browserHeadless: summary.browserHeadless === true,
    permissionMode: normalizePermissionMode(summary.permissionMode),
    browserPath: typeof summary.browserPath === "string" ? summary.browserPath : "",
    qqbot: summary.qqbot ?? null,
    shellTimeoutSeconds:
      typeof summary.shellTimeoutSeconds === "number" ? summary.shellTimeoutSeconds : 600,
    systemPromptExtra: summary.systemPromptExtra,
    systemIdentity: summary.systemIdentity,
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

function currentWorkspace() {
  if (state.sessionMeta?.workspace) return state.sessionMeta.workspace;
  if (state.session?.workspace) return state.session.workspace;
  if (state.sessionId) return state.boot?.workspace ?? "";
  return state.pendingWorkspace || state.boot?.workspace || "";
}

function displayWorkspace(value = currentWorkspace()) {
  const workspace = value ?? "";
  const home = state.boot?.home ?? "";
  if (!workspace || !home) return workspace;
  const windowsPath = /^[a-zA-Z]:[\\/]/.test(workspace) || workspace.includes("\\");
  const strip = (input) => input.replace(/[\\/]+$/, "");
  const normalize = (input) => {
    const trimmed = strip(input);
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

function renderWorkspace() {
  const workspace = currentWorkspace();
  const isSession = Boolean(state.sessionId);
  dom.workspacePath.textContent = displayWorkspace(workspace);
  dom.workspace.title = workspace
    ? `${workspace} — ${isSession ? "this chat's workspace" : "default for new chats"}; click to change`
    : "Change workspace";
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
  if (!dom.pageTitle) dom.pageTitle = $("#page-title");
  dom.pageTitle.textContent = state.sessionMeta?.title || "Windclaw";
  updateContextUsage();
}

function compactTokenCount(value) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (value >= 1_000) {
    const digits = value >= 10_000 ? 0 : 1;
    return `${(value / 1_000).toFixed(digits).replace(/\.0$/, "")}k`;
  }
  return String(Math.round(value));
}

function lastInputUsage(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const input = messages[index]?.usage?.input;
    if (typeof input === "number" && input > 0) return input;
  }
  return 0;
}

function updateContextUsage() {
  const el = dom.contextUsage;
  if (!el) return;
  const fill = qs(".context-bar-fill", el);
  const label = qs(".context-label", el);
  const used = state.lastInputTokens ?? 0;
  const provider = currentProvider();
  const info = Array.isArray(provider?.models)
    ? provider.models.find((item) => item.id === state.model)
    : null;
  const reported =
    info && typeof info.contextWindow === "number" && info.contextWindow > 0
      ? info.contextWindow
      : 0;
  // Match the backend, which assumes 128k when a provider does not report a window.
  const window = reported || 128_000;

  if (!used) {
    el.classList.remove("visible", "danger");
    if (fill) fill.style.width = "0%";
    if (label) label.textContent = "";
    el.title = "";
    el.setAttribute("aria-label", "Context usage");
    return;
  }

  const ratio = used / window;
  const percent = Math.round(ratio * 100);
  const danger = ratio > 0.9;
  el.classList.add("visible");
  el.classList.toggle("danger", danger);
  if (fill) {
    fill.style.width = `${Math.min(100, Math.max(0, ratio * 100))}%`;
  }
  if (label) {
    label.textContent = `ctx ${compactTokenCount(used)} / ${compactTokenCount(window)}`;
  }
  const summary =
    `Last request used ${formatNumber(used)} prompt tokens` +
    ` of ${formatNumber(window)} (${percent}%)` +
    (reported ? "" : " — the model does not report a context window, so 128k is assumed") +
    ". Older messages are summarized automatically when the context fills.";
  el.title = summary;
  el.setAttribute("aria-label", summary);
}

function updatePills() {
  const provider = currentProvider();
  const writesOff =
    state.fatal ||
    state.boot?.readOnly ||
    state.config?.allowWrite === false ||
    effectiveAgentSettings().allowWrite === false;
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
  // Sending stays available while a turn runs: the message is handed to the
  // agent as steering for its next request. Stop remains its own button.
  dom.sendBtn.disabled = state.fatal || uploading || (!hasText && !ready);
  // Compacting is a user action on an idle conversation, so it shares the
  // same turn guard as sending.
  if (dom.compactBtn) {
    dom.compactBtn.classList.toggle("hidden", !state.sessionId);
    dom.compactBtn.disabled = !state.sessionId || state.busy || state.fatal;
    dom.compactBtn.title = state.busy
      ? "Wait for the current response to finish."
      : "Summarize older messages now";
  }
}

function updateComposerStatus() {
  if (state.busy) {
    dom.composerStatus.textContent = state.stopRequested
      ? "Stopping…"
      : "Working… (send again to steer)";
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
  // Keep the send button visible while busy: it steers the running turn.
  dom.stopBtn.classList.toggle("hidden", !value);
  updateAttachState();
  updateSendState();
  updateComposerStatus();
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
    if (state.sessionId && state.model) {
      // The open conversation keeps the pick too: without a sent message its
      // stored model would otherwise win again when it is reopened.
      if (state.session) {
        state.session.providerId = state.providerId;
        state.session.model = state.model;
      }
      if (state.sessionMeta) {
        state.sessionMeta.providerId = state.providerId;
        state.sessionMeta.model = state.model;
        upsertSessionMeta(state.sessionMeta);
      }
      apiRequest(`/api/sessions/${encodeURIComponent(state.sessionId)}`, {
        method: "PATCH",
        body: { providerId: state.providerId, model: state.model },
      }).catch(() => {
        // Refused while a response is running; the next message saves it.
      });
    }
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
  state.config = {
    providers: [],
    search: { backend: "none", hasKey: false, maxResults: 5 },
    allowWrite: false,
    allowShell: false,
    shellTimeoutSeconds: 600,
  };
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
  // Restore the requests panel preference (open by default on first visit).
  if (readStorage(STORAGE_REQUESTS_OPEN) !== "0") openRequests();
  else closeRequests();
  // Sessions changed outside this tab's own chat stream (QQ bot turns) arrive
  // on a broadcast channel and merge into the sidebar.
  const sessionEvents = new EventSource("/api/session-events");
  sessionEvents.addEventListener("session", (event) => {
    try {
      const meta = JSON.parse(event.data);
      if (meta && typeof meta.id === "string") upsertSessionMeta(meta);
    } catch {
      // Malformed broadcast; the next bootstrap refreshes anyway.
    }
  });
  // Live progress from a turn this page did not start: a QQ bot message, or
  // the same conversation after a refresh.
  sessionEvents.addEventListener("agent", (event) => {
    try {
      handleRemoteAgentEvent(JSON.parse(event.data));
    } catch {
      // Malformed progress frame; the next session load catches up.
    }
  });
  sessionEvents.addEventListener("turn", (event) => {
    try {
      handleRemoteTurn(JSON.parse(event.data));
    } catch {
      // Malformed turn frame.
    }
  });
  try {
    const data = await apiRequest("/api/bootstrap");
    applyBootstrap(data);
  } catch (error) {
    showFatal(error?.message ?? String(error));
    return;
  }

  dom.brandVersion.textContent = state.boot.version ? `v${state.boot.version}` : "";
  renderWorkspace();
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
  // Switching mid-turn is allowed: the running turn detaches and keeps going
  // in its own conversation, progress continuing on the session broadcast.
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
  state.lastInputTokens = lastInputUsage(
    Array.isArray(session.messages) ? session.messages : [],
  );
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
  renderWorkspace();
  renderSessionMessages(session);
  closeSidebar();
  updateTopbar();
  // Reopened while its turn is still running elsewhere: show progress and a
  // working stop button instead of a quiet conversation.
  if (state.runningSessions.has(session.id)) {
    startLive();
    setBusy(true);
  } else {
    // Busy follows the viewed conversation; a detached turn elsewhere does
    // not block this one.
    setBusy(false);
  }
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

async function revertToMessage(messageId) {
  if (!state.sessionId) return;
  if (state.busy) {
    toast("Stop the current response before reverting this conversation.", "warn");
    return;
  }
  let data;
  try {
    data = await apiRequest(
      `/api/sessions/${encodeURIComponent(state.sessionId)}/revert`,
      { method: "POST", body: { messageId } },
    );
  } catch (error) {
    toast(`Could not revert the conversation: ${error.message}`, "error");
    return;
  }
  const session = data.session;
  if (!session || typeof session !== "object") {
    toast("The conversation could not be reverted.", "error");
    return;
  }

  state.session = session;
  state.sessionId = session.id;
  state.lastInputTokens = lastInputUsage(
    Array.isArray(session.messages) ? session.messages : [],
  );
  if (data.meta && typeof data.meta === "object") upsertSessionMeta(data.meta);
  renderSessionMessages(session);

  // Put the removed turn back in the composer so it can be edited and resent.
  const removed = data.removed;
  const parts = removed && Array.isArray(removed.parts) ? removed.parts : [];
  const text = parts
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n\n");
  const images = parts.filter((part) => part.type === "image" && part.mediaId);
  dom.input.value = text;
  state.attachments = images.map((image) => ({
    key:
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    name: image.name || "image",
    dataUrl: `/api/media/${encodeURIComponent(image.mediaId)}`,
    mediaId: image.mediaId,
    mime: image.mime,
    status: "ready",
  }));
  renderAttachments();
  resizeInput();
  updateSendState();
  updateTopbar();
  dom.input.focus();
  dom.input.setSelectionRange(text.length, text.length);
  toast("Reverted. Edit the message and send it again.", "warn", 4200);
}

function newChat() {
  state.loadToken += 1;
  // A running turn keeps going in its own conversation; this view detaches
  // from it and its progress continues on the session broadcast.
  state.stopRequested = false;
  setBusy(false);
  state.sessionId = null;
  state.session = null;
  state.sessionMeta = null;
  state.pendingWorkspace = state.boot?.workspace ?? "";
  state.pendingAgentSettings = null;
  state.lastInputTokens = 0;
  state.autoScroll = true;
  writeStorage(STORAGE_LAST_SESSION, null);
  dom.messages.innerHTML = "";
  dom.input.value = "";
  clearAttachments();
  resizeInput();
  renderSessions();
  renderWorkspace();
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
    ? " Choose a model in the message box below."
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
      thinkingBudgetTokens:
        typeof provider.thinkingBudgetTokens === "number" ? provider.thinkingBudgetTokens : undefined,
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
    allowShell: config?.allowShell !== false,
    allowBrowser: config?.allowBrowser !== false,
    permissionMode: normalizePermissionMode(config?.permissionMode),
    browserHeadless: config?.browserHeadless === true,
    browserPath: config?.browserPath || "",
    shellTimeoutSeconds: config?.shellTimeoutSeconds || 600,
    systemPromptExtra: config?.systemPromptExtra || "",
    systemIdentity: config?.systemIdentity || "",
    qqbot: {
      appId: config?.qqbot?.appId ?? "",
      appSecret: "",
      hasSecret: config?.qqbot?.hasSecret === true,
      secretHint: config?.qqbot?.secretHint,
      owner: config?.qqbot?.owner ?? "",
      enabled: config?.qqbot?.enabled === true,
      transcribeProvider: config?.qqbot?.transcribeProvider ?? "",
      transcribeModel: config?.qqbot?.transcribeModel ?? "",
      historyLimit:
        typeof config?.qqbot?.historyLimit === "number" ? String(config.qqbot.historyLimit) : "",
      _clearSecret: false,
    },
  };
}

function openSettings(tab) {
  if (state.fatal || !state.config) return;
  closeModelMenu();
  closeSidebar();
  closeWorkspaceDialog();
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
  const valid = ["providers", "search", "agent", "qqbot"].includes(tab) ? tab : "providers";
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
    : '<p class="hint">No models cached yet. Fetch the list, or choose a custom model from the model menu in the message box.</p>';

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
    `<div class="field"><label>Thinking budget (tokens)</label><input data-field="thinkingBudgetTokens" aria-label="Thinking budget tokens" type="number" min="0" max="131072" step="1" value="${draft.thinkingBudgetTokens ?? ""}" placeholder="Off" /></div>` +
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

function renderQqbotSecretHint() {
  const draft = state.settings;
  if (!draft) return;
  const hint = draft.qqbot._clearSecret
    ? "The saved secret will be removed when you save."
    : draft.qqbot.hasSecret
      ? `Saved secret ${draft.qqbot.secretHint ?? ""}. Leave blank to keep it.`.replace(/\s+/g, " ").trim()
      : "Required to connect.";
  dom.qqbotSecretHint.textContent = hint;
  dom.qqbotClearSecret.classList.toggle("hidden", !(draft.qqbot.hasSecret && !draft.qqbot._clearSecret));
  dom.qqbotClearSecret.textContent = draft.qqbot._clearSecret ? "Keep saved secret" : "Remove saved secret";
}

function updateReadonlyNote() {
  if (!state.settings) return;
  const draft = state.settings;
  let text;
  if (state.boot?.readOnly) {
    text = "This server was started read-only. File changes, shell commands, and browser automation are disabled for the whole run.";
  } else if (!draft.allowWrite && !draft.allowShell) {
    text = "File changes and shell commands are off. The agent can only read, list, and search.";
  } else if (!draft.allowWrite) {
    text = "File changes are off, but shell commands are enabled and can still modify files.";
  } else if (!draft.allowShell) {
    text = "Shell commands are off. The agent can read and edit files but cannot run terminal commands.";
  } else {
    text = "File changes and shell commands are enabled inside the workspace. Files inside .git are always protected.";
  }
  dom.readonlyNote.textContent = text;
}

function renderAgentSettings() {
  const draft = state.settings;
  if (!draft) return;
  dom.allowWrite.checked = draft.allowWrite;
  dom.allowWrite.disabled = Boolean(state.boot?.readOnly);
  dom.allowShell.checked = draft.allowShell;
  dom.allowShell.disabled = Boolean(state.boot?.readOnly);
  dom.allowBrowser.checked = draft.allowBrowser;
  dom.allowBrowser.disabled = Boolean(state.boot?.readOnly);
  dom.permissionMode.value = draft.permissionMode;
  dom.browserHeadless.checked = draft.browserHeadless;
  dom.browserPath.value = draft.browserPath;
  dom.qqbotEnabled.checked = draft.qqbot.enabled;
  dom.qqbotAppId.value = draft.qqbot.appId;
  dom.qqbotAppSecret.value = draft.qqbot.appSecret;
  dom.qqbotOwner.value = draft.qqbot.owner;
  dom.qqbotTranscribeProvider.value = draft.qqbot.transcribeProvider;
  dom.qqbotTranscribeModel.value = draft.qqbot.transcribeModel;
  dom.qqbotHistoryLimit.value = draft.qqbot.historyLimit;
  renderQqbotSecretHint();
  dom.shellTimeout.value = String(draft.shellTimeoutSeconds);
  dom.systemIdentity.value = draft.systemIdentity;
  dom.systemExtra.value = draft.systemPromptExtra;
  dom.workspaceInput.value = state.boot?.workspace ?? "";
  dom.workspaceHint.textContent =
    "New chats start in this folder. Each conversation keeps its own workspace, which you can change from the folder button in the sidebar. Use ~ for your home folder.";
  dom.workspaceApply.disabled = false;
  updateReadonlyNote();
}

async function applyWorkspace() {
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
    if (!state.sessionId) state.pendingWorkspace = nextWorkspace;
    if (typeof data.home === "string") state.boot.home = data.home;
    dom.workspaceInput.value = nextWorkspace;
    renderWorkspace();
    renderEmptyState();
    if (nextWorkspace === previous) {
      toast("This is already the default workspace.");
    } else if (state.sessionId) {
      toast("Default workspace updated. This chat keeps its current folder.");
    } else {
      toast("Default workspace updated. New chats will use this folder.");
    }
  } catch (error) {
    toast(`Could not change the workspace: ${error.message}`, "error", 7000);
  } finally {
    dom.workspaceApply.disabled = false;
    dom.workspaceApply.textContent = "Use folder";
  }
}

function isWorkspaceOpen() {
  return !dom.workspaceLayer.classList.contains("hidden");
}

function closeWorkspaceDialog() {
  dom.workspaceLayer.classList.add("hidden");
  dom.chatWorkspaceError.textContent = "";
  dom.chatWorkspaceApply.disabled = false;
  dom.chatWorkspaceApply.textContent = "Save";
  toggleFolderPicker(false);
}

function openWorkspaceDialog() {
  if (state.fatal) return;
  if (state.busy) {
    toast("Stop the current response before changing this chat's settings.", "warn");
    return;
  }
  const isSession = Boolean(state.sessionId);
  dom.workspaceModalTitle.textContent = isSession ? "Chat settings" : "New chat settings";
  dom.workspaceModalSubtitle.textContent = isSession
    ? state.sessionMeta?.title || "This conversation"
    : "Workspace and agent behavior for this chat.";
  dom.chatWorkspaceInput.value = currentWorkspace();
  dom.chatWorkspaceHint.textContent = isSession
    ? "This folder is saved with this conversation. Other chats keep their own folders."
    : "This folder is saved when the first message is sent. Other chats keep their own folders.";
  dom.chatWorkspaceError.textContent = "";
  dom.chatWorkspaceDefault.classList.toggle("hidden", !state.boot?.workspace);
  // Prefill the agent section with the session's effective settings: stored
  // overrides when present, otherwise the global defaults.
  const effective = effectiveAgentSettings();
  dom.chatAllowWrite.checked = effective.allowWrite;
  dom.chatAllowShell.checked = effective.allowShell;
  dom.chatAllowBrowser.checked = effective.allowBrowser;
  dom.chatPermissionMode.value = effective.permissionMode;
  dom.chatSilentTag.checked = effective.silentTag;
  dom.chatShellTimeout.value = String(effective.shellTimeoutSeconds);
  dom.chatSystemIdentity.value = effective.systemIdentity;
  dom.chatSystemExtra.value = effective.systemPromptExtra;
  dom.chatWorkspaceApply.textContent = "Save";
  dom.chatWorkspaceApply.disabled = false;
  dom.workspaceLayer.classList.remove("hidden");
  window.requestAnimationFrame(() => {
    dom.chatWorkspaceInput.focus();
    dom.chatWorkspaceInput.select();
  });
}

// The agent-behavior settings in effect for the current context: stored
// per-session overrides when present, otherwise the global defaults.
function effectiveAgentSettings() {
  const config = state.config ?? {};
  const stored = state.sessionId ? state.sessionMeta?.agentSettings : state.pendingAgentSettings;
  return {
    allowWrite: stored ? stored.allowWrite !== false : config.allowWrite !== false,
    allowShell: stored ? stored.allowShell !== false : config.allowShell !== false,
    allowBrowser: stored ? stored.allowBrowser !== false : config.allowBrowser !== false,
    permissionMode: normalizePermissionMode(
      stored ? stored.permissionMode : config.permissionMode,
    ),
    shellTimeoutSeconds: stored?.shellTimeoutSeconds ?? config.shellTimeoutSeconds ?? 600,
    systemIdentity: stored?.systemIdentity ?? config.systemIdentity ?? "",
    systemPromptExtra: stored?.systemPromptExtra ?? config.systemPromptExtra ?? "",
    silentTag: stored ? stored.silentTag !== false : true,
  };
}

function collectChatAgentSettings() {
  return {
    allowWrite: dom.chatAllowWrite.checked,
    allowShell: dom.chatAllowShell.checked,
    allowBrowser: dom.chatAllowBrowser.checked,
    permissionMode: normalizePermissionMode(dom.chatPermissionMode.value),
    silentTag: dom.chatSilentTag.checked,
    shellTimeoutSeconds: Math.min(
      3600,
      Math.max(10, Math.round(Number(dom.chatShellTimeout.value) || 600)),
    ),
    systemIdentity: dom.chatSystemIdentity.value.trim(),
    systemPromptExtra: dom.chatSystemExtra.value.trim(),
  };
}

// In-web folder picker for the workspace modal. Replaces the native OS
// dialog: the server lists directory names, the user navigates, and the
// input tracks the current path for "Use folder".
const folderPickerState = {
  open: false,
  path: "",
  parent: null,
  home: "",
  drives: [],
  names: [],
  truncated: false,
};

function toggleFolderPicker(force) {
  if (!dom.folderPicker) return;
  const next = typeof force === "boolean" ? force : !folderPickerState.open;
  folderPickerState.open = next;
  dom.folderPicker.classList.toggle("hidden", !next);
  if (next) openFolderListing(dom.chatWorkspaceInput.value.trim());
}

async function openFolderListing(rawPath) {
  const list = dom.folderPickerList;
  if (!list) return;
  list.innerHTML = '<p class="folder-picker-note">Loading…</p>';
  dom.chatWorkspaceError.textContent = "";
  try {
    const data = await apiRequest("/api/fs/list", { method: "POST", body: { path: rawPath } });
    folderPickerState.path = typeof data.path === "string" ? data.path : "";
    folderPickerState.parent = typeof data.parent === "string" ? data.parent : null;
    folderPickerState.home = typeof data.home === "string" ? data.home : "";
    folderPickerState.drives = Array.isArray(data.drives) ? data.drives : [];
    folderPickerState.names = Array.isArray(data.directories) ? data.directories : [];
    folderPickerState.truncated = data.truncated === true;
    if (folderPickerState.path) dom.chatWorkspaceInput.value = folderPickerState.path;
    renderFolderListing();
  } catch (error) {
    list.innerHTML = "";
    dom.chatWorkspaceError.textContent = error.message;
  }
}

function renderFolderListing() {
  const { path, parent, drives, names, truncated } = folderPickerState;
  const isDriveView = !path;
  dom.folderPickerPath.textContent = path || "This PC";
  dom.folderUp.disabled = !parent;
  dom.folderHome.disabled = isDriveView || !folderPickerState.home;
  dom.folderDrives.classList.toggle("hidden", drives.length === 0);
  const list = dom.folderPickerList;
  list.innerHTML = "";
  if (truncated) {
    const note = el("p", "folder-picker-note");
    note.textContent = `Showing the first ${names.length} folders — type a deeper path in the field above.`;
    list.append(note);
  }
  const entries = isDriveView
    ? drives.map((drive) => ({ name: drive, drive: true }))
    : names.map((name) => ({ name, drive: false }));
  if (entries.length === 0 && !truncated) {
    const empty = el("p", "folder-picker-note");
    empty.textContent = isDriveView ? "No drives found." : "No subfolders here — this is the folder to use.";
    list.append(empty);
    return;
  }
  for (const entry of entries) {
    const item = el("button", "folder-item");
    item.type = "button";
    item.innerHTML =
      `<span class="folder-item-icon">${ICONS.folder}</span>` +
      `<span class="folder-item-name">${escapeHtml(entry.name)}</span>`;
    item.addEventListener("click", () => {
      openFolderListing(entry.drive ? entry.name : joinPickerPath(path, entry.name));
    });
    list.append(item);
  }
}

function joinPickerPath(base, name) {
  const endsWithSeparator = /\\$|\/$/.test(base);
  const separator = endsWithSeparator ? "" : base.includes("\\") ? "\\" : "/";
  return `${base}${separator}${name}`;
}

function applySessionWorkspaceMeta(meta) {
  if (!meta || typeof meta.id !== "string") return;
  if (state.sessionId !== meta.id) return;
  state.sessionMeta = { ...state.sessionMeta, ...meta };
  if (state.session && state.session.id === meta.id) {
    state.session = { ...state.session, workspace: meta.workspace };
  }
  upsertSessionMeta(state.sessionMeta);
  renderWorkspace();
}

async function setSessionSettings(workspace, agentSettings) {
  const data = await apiRequest(`/api/sessions/${encodeURIComponent(state.sessionId)}`, {
    method: "PATCH",
    body: { workspace, agentSettings },
  });
  applySessionWorkspaceMeta(data.session);
  return data.session;
}

async function applyChatWorkspace() {
  if (state.fatal) return;
  const value = dom.chatWorkspaceInput.value.trim();
  if (!value) {
    dom.chatWorkspaceError.textContent = "Enter a folder path first.";
    dom.chatWorkspaceInput.focus();
    return;
  }
  dom.chatWorkspaceError.textContent = "";
  dom.chatWorkspaceApply.disabled = true;
  dom.chatWorkspaceApply.textContent = "Saving…";
  const agentSettings = collectChatAgentSettings();
  try {
    if (state.sessionId) {
      await setSessionSettings(value, agentSettings);
      toast("Settings updated for this chat.");
    } else {
      const data = await apiRequest("/api/workspace/validate", {
        method: "POST",
        body: { path: value },
      });
      state.pendingWorkspace = typeof data.workspace === "string" ? data.workspace : value;
      state.pendingAgentSettings = agentSettings;
      renderWorkspace();
      renderEmptyState();
      toast("Settings saved for this new chat.");
    }
    closeWorkspaceDialog();
  } catch (error) {
    dom.chatWorkspaceError.textContent = error.message;
    dom.chatWorkspaceApply.disabled = false;
    dom.chatWorkspaceApply.textContent = "Use folder";
  }
}

async function useDefaultChatWorkspace() {
  if (state.fatal || !state.boot?.workspace) return;
  if (!state.sessionId) {
    state.pendingWorkspace = state.boot.workspace;
    renderWorkspace();
    renderEmptyState();
    closeWorkspaceDialog();
    toast("This new chat will use the default folder.");
    return;
  }
  dom.chatWorkspaceError.textContent = "";
  dom.chatWorkspaceApply.disabled = true;
  dom.chatWorkspaceApply.textContent = "Changing…";
  try {
    await setSessionWorkspace(null);
    toast("This chat now uses the default folder.");
    closeWorkspaceDialog();
  } catch (error) {
    dom.chatWorkspaceError.textContent = error.message;
    dom.chatWorkspaceApply.disabled = false;
    dom.chatWorkspaceApply.textContent = "Use folder";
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
    thinkingBudgetTokens: undefined,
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
    } else if (field === "thinkingBudgetTokens") {
      const value = Number(target.value);
      draft.thinkingBudgetTokens =
        target.value.trim() && Number.isFinite(value) ? Math.round(value) : undefined;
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
  } else if (target.id === "allow-shell") {
    draft.allowShell = target.checked;
    updateReadonlyNote();
    markSettingsDirty();
  } else if (target.id === "allow-browser") {
    draft.allowBrowser = target.checked;
    updateReadonlyNote();
    markSettingsDirty();
  } else if (target.id === "browser-headless") {
    draft.browserHeadless = target.checked;
    markSettingsDirty();
  } else if (target.id === "permission-mode") {
    draft.permissionMode = normalizePermissionMode(target.value);
    markSettingsDirty();
  } else if (target.id === "browser-path") {
    draft.browserPath = target.value;
    markSettingsDirty();
  } else if (target.id === "qqbot-enabled") {
    draft.qqbot.enabled = target.checked;
    markSettingsDirty();
  } else if (target.id === "qqbot-app-id") {
    draft.qqbot.appId = target.value;
    markSettingsDirty();
  } else if (target.id === "qqbot-app-secret") {
    draft.qqbot.appSecret = target.value;
    draft.qqbot._clearSecret = false;
    renderQqbotSecretHint();
    markSettingsDirty();
  } else if (target.id === "qqbot-owner") {
    draft.qqbot.owner = target.value;
    markSettingsDirty();
  } else if (target.id === "qqbot-transcribe-provider") {
    draft.qqbot.transcribeProvider = target.value;
    markSettingsDirty();
  } else if (target.id === "qqbot-transcribe-model") {
    draft.qqbot.transcribeModel = target.value;
    markSettingsDirty();
  } else if (target.id === "qqbot-history-limit") {
    draft.qqbot.historyLimit = target.value;
    markSettingsDirty();
  } else if (target.id === "qqbot-clear-secret") {
    draft.qqbot._clearSecret = true;
    dom.qqbotAppSecret.value = "";
    renderQqbotSecretHint();
    markSettingsDirty();
  } else if (target.id === "shell-timeout") {
    const value = Number(target.value);
    draft.shellTimeoutSeconds = Number.isFinite(value)
      ? Math.min(3600, Math.max(10, Math.round(value)))
      : 600;
    markSettingsDirty();
  } else if (target.id === "system-identity") {
    draft.systemIdentity = target.value;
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
    if (typeof provider.thinkingBudgetTokens === "number") {
      item.thinkingBudgetTokens = provider.thinkingBudgetTokens;
    }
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
        allowShell: draft.allowShell,
        allowBrowser: draft.allowBrowser,
        permissionMode: draft.permissionMode,
        browserHeadless: draft.browserHeadless,
        browserPath: draft.browserPath.trim(),
        qqbot: {
          appId: draft.qqbot.appId.trim(),
          enabled: draft.qqbot.enabled,
          owner: draft.qqbot.owner.trim(),
          transcribeProvider: draft.qqbot.transcribeProvider.trim(),
          transcribeModel: draft.qqbot.transcribeModel.trim(),
          historyLimit: draft.qqbot.historyLimit.trim()
            ? Math.min(500, Math.max(1, Math.round(Number(draft.qqbot.historyLimit) || 40)))
            : undefined,
          appSecret: draft.qqbot._clearSecret
            ? null
            : draft.qqbot.appSecret.trim() || undefined,
        },
        shellTimeoutSeconds: Math.min(
          3600,
          Math.max(10, Math.round(Number(draft.shellTimeoutSeconds) || 600)),
        ),
        systemPromptExtra: draft.systemPromptExtra,
        systemIdentity: draft.systemIdentity,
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

function buildUserMessage(text, images = [], options = {}) {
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
  if (options.messageId) {
    message.dataset.messageId = options.messageId;
    message.dataset.requestLabel = requestsText(text);
    const actions = el("div", "msg-actions");
    const button = el("button", "msg-revert");
    button.type = "button";
    button.dataset.revert = options.messageId;
    button.title = "Revert to this message";
    button.setAttribute("aria-label", "Revert the conversation to this message");
    button.innerHTML = ICONS.revert;
    actions.append(button);
    message.append(actions);
  }
  return message;
}

function toggleReasoningCard(card) {
  const open = !card.classList.contains("open");
  card.classList.toggle("open", open);
  const head = qs(".reasoning-head", card);
  const body = qs(".reasoning-body", card);
  const hint = qs(".reasoning-hint", card);
  head?.setAttribute("aria-expanded", String(open));
  body?.classList.toggle("hidden", !open);
  if (hint) hint.textContent = open ? "click to hide" : "click to show";
}

function createReasoningView(text, options = {}) {
  const card = el("div", "reasoning-card");
  if (options.redacted) card.classList.add("redacted");
  if (options.streaming) card.classList.add("streaming");
  const head = el("button", "reasoning-head");
  head.type = "button";
  head.setAttribute("aria-expanded", "false");
  head.innerHTML =
    `<span class="reasoning-icon">${ICONS.spark}</span>` +
    `<span class="reasoning-label">${options.streaming ? "Thinking…" : "Thought process"}</span>` +
    '<span class="reasoning-hint">click to show</span>' +
    '<span class="reasoning-chev"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10l5 5 5-5" /></svg></span>';
  const body = el("div", "reasoning-body hidden");
  const content = el("div", "reasoning-text");
  content.textContent = options.redacted
    ? "This provider returned encrypted reasoning that cannot be displayed."
    : text;
  body.append(content);
  card.append(head, body);
  return { card, head, body, content, text: text || "", redacted: options.redacted === true };
}

function setReasoningText(view, text) {
  if (!view) return;
  view.text = text;
  view.content.textContent = view.redacted
    ? "This provider returned encrypted reasoning that cannot be displayed."
    : text;
}

function setReasoningStreaming(view, streaming) {
  if (!view) return;
  view.card.classList.toggle("streaming", streaming);
  const label = qs(".reasoning-label", view.card);
  if (label) label.textContent = streaming ? "Thinking…" : "Thought process";
}

function reasoningViewForParts(parts) {
  const text = parts
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .filter((value) => value.trim())
    .join("\n\n");
  const redacted = !text && parts.some((part) => Boolean(part.redactedData));
  return createReasoningView(text, { redacted, streaming: false });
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

// The input the agent sent for a tool call, in the same shape the tool card
// shows once the call finishes. Rendering it as soon as the call is previewed
// means the dropdown already contains the shell command (or file path, search
// query, …) while the tool is still running.
function toolInputText(name, args) {
  const record = args && typeof args === "object" ? args : {};
  if (name === "shell") {
    const command = typeof record.command === "string" ? record.command : "";
    if (!command) return "";
    const lines = [`$ ${command}`];
    const cwd = typeof record.cwd === "string" ? record.cwd.trim() : "";
    if (cwd && cwd !== ".") lines.push(`# in ${cwd}`);
    if (record.background === true) lines.push("# background job");
    return lines.join("\n");
  }
  if (name === "write") {
    const content = typeof record.content === "string" ? record.content : "";
    if (content) return content;
    const file = typeof record.path === "string" ? record.path.trim() : "";
    return file ? `# ${file}` : "";
  }
  if (name === "send_file") {
    const file = typeof record.path === "string" ? record.path.trim() : "";
    if (!file) return "";
    const asName = typeof record.name === "string" ? record.name.trim() : "";
    return asName ? `# send ${file} as ${asName}` : `# send ${file}`;
  }
  if (name === "edit") {
    const file = typeof record.path === "string" ? record.path.trim() : "";
    const oldText = typeof record.oldString === "string" ? record.oldString : "";
    const newText = typeof record.newString === "string" ? record.newString : "";
    const lines = file ? [`# ${file}`] : [];
    const preview = (text, prefix) => {
      const rows = text.split("\n");
      for (const line of rows.slice(0, 12)) lines.push(`${prefix} ${line}`);
      if (rows.length > 12) lines.push(`${prefix} …`);
    };
    if (oldText) preview(oldText, "-");
    if (newText) preview(newText, "+");
    return lines.join("\n");
  }
  // Other tools: show their structured arguments as sent.
  if (Object.keys(record).length === 0) return "";
  try {
    return JSON.stringify(record, null, 2);
  } catch {
    return "";
  }
}

function toolInputHtml(name, args) {
  const text = toolInputText(name, args);
  return text ? `<pre class="tool-input">${escapeHtml(text)}</pre>` : "";
}

function toolBodyHtml(name, args, result) {
  if (!result) {
    return toolInputHtml(name, args) || '<p class="tool-pending-note">Running…</p>';
  }
  return toolResultHtml(result);
}

function formatFileSize(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return "";
  if (value < 1024) return `${Math.round(value)} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  return `${(value / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function toolResultHasFiles(result) {
  return Array.isArray(result?.files) && result.files.some((file) => file && typeof file.id === "string" && file.id);
}

// Files the agent sent with send_file: a download card each, served from the
// file store. The download name comes from the `download` attribute so the
// server can serve every file as a plain attachment.
function toolFilesHtml(files) {
  const list = (Array.isArray(files) ? files : []).filter(
    (file) => file && typeof file.id === "string" && file.id,
  );
  if (list.length === 0) return "";
  let html = '<div class="tool-files">';
  for (const file of list) {
    const name = typeof file.name === "string" && file.name ? file.name : file.id;
    const size = formatFileSize(file.size);
    html +=
      `<a class="tool-file" href="/api/files/${escapeAttr(file.id)}" download="${escapeAttr(name)}" title="${escapeAttr(name)}">` +
      `<span class="tool-file-icon">${ICONS.file}</span>` +
      '<span class="tool-file-meta">' +
      `<span class="tool-file-name">${escapeHtml(name)}</span>` +
      (size ? `<span class="tool-file-size">${escapeHtml(size)}</span>` : "") +
      "</span>" +
      '<span class="tool-file-action">Download</span>' +
      "</a>";
  }
  html += "</div>";
  return html;
}

function toolResultHtml(result) {
  const display = typeof result.display === "string" ? result.display : "";
  const content = display || (typeof result.content === "string" ? result.content : "");
  let html = "";
  if (content) {
    const lines = content.split("\n");
    const isDiff =
      !display &&
      (/^Edited .*\n\n/i.test(content) || lines.some((line) => line.startsWith("@@")));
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
  html += toolFilesHtml(result.files);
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
  body.innerHTML = toolBodyHtml(name, args, result);
  card.append(body);

  // A sent file is the point of the card, so it opens on its own; so does a
  // failure, which the user needs to see.
  const shouldOpen =
    open === true ||
    (open !== false && (result?.isError === true || toolResultHasFiles(result)));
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
  if (body) body.innerHTML = toolResultHtml(result);
  if (result?.isError || toolResultHasFiles(result)) openToolCard(card);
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
  const reasoningParts = (Array.isArray(message.parts) ? message.parts : []).filter(
    (part) =>
      part &&
      part.type === "reasoning" &&
      ((typeof part.text === "string" && part.text.trim()) || part.redactedData),
  );
  if (reasoningParts.length > 0) {
    content.append(reasoningViewForParts(reasoningParts).card);
    visible = true;
  }
  for (const part of Array.isArray(message.parts) ? message.parts : []) {
    if (part.type === "reasoning") continue;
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

function buildCompactionDivider(summary) {
  const details = el("details", "compaction-divider");
  const label = el("summary");
  label.textContent = "Earlier messages were summarized to fit the context window";
  const body = el("div", "compaction-body md");
  body.innerHTML = renderMarkdown(typeof summary === "string" ? summary : "");
  details.append(label, body);
  return details;
}

function buildCompactionLive() {
  const card = el("div", "compaction-live streaming");
  const head = el("div", "compaction-live-head");
  const icon = el("span", "reasoning-icon");
  icon.innerHTML = ICONS.spark;
  const label = el("span", "compaction-live-label");
  label.textContent = "Compacting context…";
  const hint = el("span", "compaction-live-hint");
  head.append(icon, label, hint);
  const body = el("div", "compaction-live-body md");
  card.append(head, body);
  return { card, label, hint, body, text: "", raf: 0 };
}

// Compaction runs before the next assistant step, so put its card where that
// step will land: above the placeholder while the turn has not streamed yet,
// otherwise at the end of the conversation.
function insertCompactionNode(node) {
  const placeholder = state.live?.placeholder?.msg ?? null;
  const anchor = placeholder && placeholder.parentNode === dom.messages ? placeholder : null;
  dom.messages.insertBefore(node, anchor);
}

function compactionHint(data) {
  const parts = [];
  if (typeof data.messageCount === "number" && data.messageCount > 0) {
    parts.push(`${data.messageCount} message${data.messageCount === 1 ? "" : "s"}`);
  }
  if (typeof data.tokensBefore === "number" && data.tokensBefore > 0) {
    parts.push(`~${compactTokenCount(data.tokensBefore)} tokens`);
  }
  return parts.join(" · ");
}

function renderCompactionText(view, streaming) {
  if (!view) return;
  view.body.innerHTML =
    renderMarkdown(view.text) + (streaming ? '<span class="inline-cursor"></span>' : "");
}

function handleCompactionEvent(data) {
  const live = state.live;
  if (!live) return;
  if (data.phase === "start") {
    if (!live.compaction) {
      live.compaction = buildCompactionLive();
      insertCompactionNode(live.compaction.card);
    }
    const view = live.compaction;
    view.text = "";
    view.card.classList.add("streaming");
    view.label.textContent = "Compacting context…";
    view.hint.textContent = compactionHint(data);
    view.body.innerHTML = "";
    live.hadContent = true;
    updateChatView();
    maybeScroll();
    return;
  }
  if (data.phase === "delta") {
    if (typeof data.text !== "string" || !data.text) return;
    if (!live.compaction) {
      // Attached mid-compaction (refresh or another tab): pick up from here.
      live.compaction = buildCompactionLive();
      insertCompactionNode(live.compaction.card);
      live.hadContent = true;
      updateChatView();
    }
    const view = live.compaction;
    view.text += data.text;
    // Summary tokens arrive as fast as any other stream; batch the markdown
    // render to one paint per frame so the page stays responsive.
    if (!view.raf) {
      view.raf = window.requestAnimationFrame(() => {
        view.raf = 0;
        renderCompactionText(view, view.card.classList.contains("streaming"));
        maybeScroll();
      });
    }
    return;
  }
  if (data.phase === "end") {
    const view = live.compaction;
    if (!view) return;
    if (view.raf) {
      window.cancelAnimationFrame(view.raf);
      view.raf = 0;
    }
    view.card.classList.remove("streaming");
    if (data.status === "skipped") {
      // Nothing was stored, so show no trace of the attempt.
      view.card.remove();
      live.compaction = null;
      updateChatView();
      return;
    }
    view.label.textContent =
      data.status === "failed" ? "Context compaction failed" : "Context compacted";
    renderCompactionText(view, false);
    maybeScroll();
  }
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

  const compaction =
    session.compaction && typeof session.compaction === "object" ? session.compaction : null;
  const throughId =
    compaction && typeof compaction.throughMessageId === "string"
      ? compaction.throughMessageId
      : "";
  const summaryText =
    compaction && typeof compaction.summary === "string" ? compaction.summary : "";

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
      dom.messages.append(
        buildUserMessage(text, images, { messageId: message.id }),
      );
      rendered += 1;
    } else if (message.role === "assistant") {
      const node = buildAssistantMessage(message, toolResults);
      if (node) {
        dom.messages.append(node);
        rendered += 1;
      }
    }
    if (throughId && message.id === throughId) {
      dom.messages.append(buildCompactionDivider(summaryText));
    }
  }
  updateChatView();
  if (rendered === 0) {
    state.autoScroll = true;
    renderEmptyState();
  }
  syncRequestEntries();
  maybeScroll(true);
}

/* ---------- live streaming ---------- */

function renderUserLive(text, images, messageId) {
  // A steered message is rendered optimistically and then echoed back when the
  // running turn picks it up; keep a single bubble for the same id.
  if (messageId && hasUserMessage(messageId)) return;
  const node = buildUserMessage(text, images, { messageId });
  dom.messages.append(node);
  if (messageId) syncRequestEntry(messageId, text, images.length);
  updateChatView();
  state.autoScroll = true;
  maybeScroll(true);
}

/* ---------- requests panel (jump back through this conversation) ---------- */

const STORAGE_REQUESTS_OPEN = "windclaw.requestsOpen";

function requestsText(text) {
  const trimmed = String(text ?? "").replace(/\s+/g, " ").trim();
  return trimmed;
}

function openRequests() {
  dom.requests.classList.add("open");
  dom.requests.classList.remove("closed");
  writeStorage(STORAGE_REQUESTS_OPEN, "1");
  syncRequestEntries();
}

function closeRequests() {
  dom.requests.classList.remove("open");
  dom.requests.classList.add("closed");
  writeStorage(STORAGE_REQUESTS_OPEN, "0");
}

function toggleRequests() {
  if (dom.requests.classList.contains("open")) closeRequests();
  else openRequests();
}

function scrollToMessage(messageId) {
  if (!messageId) return;
  const escaped =
    typeof CSS !== "undefined" && CSS.escape ? CSS.escape(messageId) : messageId;
  const target = dom.messages.querySelector(`[data-message-id="${escaped}"]`);
  if (!target) {
    toast("That message is not on screen.", "warn", 2000);
    return;
  }
  state.autoScroll = false;
  target.scrollIntoView({ behavior: "smooth", block: "start" });
  target.classList.remove("jump-flash");
  void target.offsetWidth; // restart the flash animation if it is still running
  target.classList.add("jump-flash");
}

function syncRequestEntries() {
  // The panel mirrors the user bubbles already painted in the chat, so it can
  // simply be rebuilt from them whenever a turn settles.
  if (state.live) return;
  dom.requestsList.innerHTML = "";
  const userMessages = qsa(".msg.user", dom.messages);
  dom.requestsEmpty.classList.toggle("hidden", userMessages.length > 0);
  userMessages.forEach((message, index) => {
    const messageId = message.dataset.messageId || "";
    const label =
      requestsText(message.dataset.requestLabel || "") ||
      requestsText(message.querySelector(".bubble")?.textContent) ||
      "(empty request)";
    const button = el("button", "request-item");
    button.type = "button";
    if (messageId) button.dataset.jump = messageId;
    const indexEl = el("span", "request-index");
    indexEl.textContent = String(index + 1);
    const textEl = el("span", "request-text");
    textEl.textContent = label;
    button.append(indexEl, textEl);
    dom.requestsList.append(button);
  });
}

function syncRequestEntry(messageId, text, imageCount = 0) {
  const label = requestsText(text);
  if (!label && imageCount === 0) return;
  const existing = dom.requestsList.querySelector(`[data-jump="${CSS.escape(messageId)}"]`);
  if (existing) {
    const textEl = existing.querySelector(".request-text");
    if (textEl) textEl.textContent = label;
    return;
  }
  const button = el("button", "request-item");
  button.type = "button";
  button.dataset.jump = messageId;
  const indexEl = el("span", "request-index");
  indexEl.textContent = String(dom.requestsList.childElementCount + 1);
  const textEl = el("span", "request-text");
  textEl.textContent = label;
  button.append(indexEl, textEl);
  dom.requestsList.append(button);
  dom.requestsEmpty.classList.add("hidden");
}

function hasUserMessage(messageId) {
  if (!messageId) return false;
  const escaped =
    typeof CSS !== "undefined" && CSS.escape ? CSS.escape(messageId) : messageId;
  return Boolean(dom.messages.querySelector(`[data-message-id="${escaped}"]`));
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
    reasoning: null,
    reasoningText: "",
    streaming: false,
    assistantMessage: null,
    metaEl: null,
    searches: new Set(),
    raf: 0,
    reasoningRaf: 0,
    hadContent: false,
    error: null,
  };
}

function startLive() {
  state.live = {
    sessionId: state.sessionId,
    placeholder: createAssistantStep(true),
    steps: new Map(),
    lastStep: null,
    toolCards: new Map(),
    argCards: new Map(),
    usageByStep: new Map(),
    errorTexts: new Set(),
    compaction: null,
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

function handleReasoningEvent(stepId, text) {
  if (!state.live || typeof text !== "string" || !text) return;
  const step = ensureStep(stepId);
  if (!step) return;
  if (!step.reasoning) {
    step.reasoning = createReasoningView("", { streaming: true });
    step.content.prepend(step.reasoning.card);
  }
  step.reasoningText += text;
  step.hadContent = true;
  state.live.hadContent = true;
  // Thought streams arrive token by token. Writing the whole reasoning text
  // and reading the scroll position on every chunk forces a layout per token
  // and stalls the page; batch to one paint per frame like the answer text.
  if (!step.reasoningRaf) {
    step.reasoningRaf = window.requestAnimationFrame(() => {
      step.reasoningRaf = 0;
      if (!step.reasoning) return;
      setReasoningText(step.reasoning, step.reasoningText);
      setReasoningStreaming(step.reasoning, true);
      maybeScroll();
    });
  }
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
  const parts = Array.isArray(message.parts) ? message.parts : [];
  if (step.reasoningRaf) {
    window.cancelAnimationFrame(step.reasoningRaf);
    step.reasoningRaf = 0;
    if (step.reasoning) setReasoningText(step.reasoning, step.reasoningText);
  }
  const reasoningParts = parts.filter(
    (part) =>
      part &&
      part.type === "reasoning" &&
      ((typeof part.text === "string" && part.text.trim()) || part.redactedData),
  );
  if (reasoningParts.length > 0) {
    const combined = reasoningParts
      .map((part) => (typeof part.text === "string" ? part.text : ""))
      .filter((value) => value.trim())
      .join("\n\n");
    const redacted = !combined && reasoningParts.some((part) => part.redactedData);
    if (!step.reasoning) {
      step.reasoning = createReasoningView(combined, { redacted, streaming: false });
      step.content.prepend(step.reasoning.card);
    } else {
      if (combined) setReasoningText(step.reasoning, combined);
      if (redacted) {
        step.reasoning.redacted = true;
        step.reasoning.card.classList.add("redacted");
        setReasoningText(step.reasoning, combined);
      }
      setReasoningStreaming(step.reasoning, false);
    }
    step.reasoningText = combined || step.reasoningText;
    step.hadContent = true;
    state.live.hadContent = true;
  }
  const text = parts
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

// A user message delivered mid-turn (typed while the agent was working). The
// sender already painted its bubble optimistically; other viewers get it here.
function handleUserEvent(message) {
  if (!message || typeof message !== "object" || !state.live) return;
  const id = typeof message.id === "string" ? message.id : "";
  if (id && hasUserMessage(id)) return;
  const parts = Array.isArray(message.parts) ? message.parts : [];
  const text = parts
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n\n");
  const images = parts
    .filter((part) => part.type === "image" && typeof part.mediaId === "string")
    .map((part) => ({ mediaId: part.mediaId, name: part.name }));
  if (!text.trim() && images.length === 0) return;
  const node = buildUserMessage(text, images, { messageId: id });
  dom.messages.append(node);
  syncRequestEntry(id, text, images.length);
  updateChatView();
  state.autoScroll = true;
  maybeScroll(true);
}

function handleUsageEvent(stepId, usage) {
  if (!state.live || !usage || typeof usage !== "object") return;
  const current = state.live.usageByStep.get(stepId) ?? {};
  state.live.usageByStep.set(stepId, { ...current, ...usage });
  if (typeof usage.input === "number" && usage.input > 0) {
    state.lastInputTokens = usage.input;
    updateContextUsage();
  }
}

function toolArgsKey(data) {
  if (typeof data.callId === "string" && data.callId) return data.callId;
  return `idx-${data.index}`;
}

// Preview a tool call whose arguments are still streaming. The call is
// display-only until tool_start arrives with the complete arguments; write
// shows the file body as it is generated.
function handleToolArgsEvent(data) {
  if (!state.live) return;
  const live = state.live;
  const args = data.args && typeof data.args === "object" ? data.args : {};
  const name = typeof data.name === "string" ? data.name : "";
  const key = toolArgsKey(data);
  const step = ensureStep(String(data.stepId ?? "tool-args"));
  if (!step) return;

  let entry = live.argCards.get(key);
  if (!entry && key !== `idx-${data.index}`) {
    // The call id only became known after the first preview; adopt the
    // placeholder entry instead of adding a second card for the same call.
    const indexed = live.argCards.get(`idx-${data.index}`);
    if (indexed) {
      live.argCards.delete(`idx-${data.index}`);
      indexed.card.dataset.callId = key;
      live.argCards.set(key, indexed);
      entry = indexed;
    }
  }
  if (!entry) {
    const card = buildToolCard({
      callId: typeof data.callId === "string" ? data.callId : "",
      name: name || "tool",
      args,
      title: toolTitle(name, args),
      result: null,
    });
    step.content.append(card);
    step.hadContent = true;
    live.hadContent = true;
    entry = { card, step, name, args };
    live.argCards.set(key, entry);
  }
  if (!entry.name && name) entry.name = name;
  entry.args = args;

  const target = qs(".tool-target", entry.card);
  if (target) target.textContent = truncate(toolTitle(entry.name, args), 90);

  const body = qs(".tool-body", entry.card);
  if (body) {
    const content = typeof args.content === "string" ? args.content : "";
    if (entry.name === "write" && content) {
      let pre = qs("pre.tool-stream", body);
      if (!pre) {
        // The preview may already show the file path; reuse that block so the
        // card does not flash a second body when content starts arriving.
        const inputPre = qs("pre.tool-input", body);
        if (inputPre) {
          inputPre.className = "tool-stream";
          pre = inputPre;
        } else {
          body.innerHTML = "";
          pre = el("pre", "tool-stream");
          body.append(pre);
        }
        openToolCard(entry.card);
        const summary = qs(".tool-summary", entry.card);
        if (summary) summary.textContent = "Writing…";
      }
      if (pre.textContent !== content) pre.textContent = content;
    } else {
      body.innerHTML = toolBodyHtml(entry.name, args, null);
    }
    maybeScroll();
  }
}

// Remove and return the preview card for a finished call. A preview that never
// learned its call id is adopted only when it is the sole leftover.
function takeArgCard(callId) {
  const live = state.live;
  if (!live) return null;
  const direct = live.argCards.get(callId);
  if (direct) {
    live.argCards.delete(callId);
    return direct.card;
  }
  let leftoverKey = null;
  for (const key of live.argCards.keys()) {
    if (!key.startsWith("idx-")) continue;
    if (leftoverKey) return null;
    leftoverKey = key;
  }
  if (!leftoverKey) return null;
  const entry = live.argCards.get(leftoverKey);
  live.argCards.delete(leftoverKey);
  return entry.card;
}

function handleToolStartEvent(callId, name, args, title) {
  if (!state.live) return;
  if (state.live.toolCards.has(callId)) return;
  const step = state.live.lastStep ?? ensureStep(`tools-${callId}`);
  if (!step) return;
  // A card may already exist from streaming arguments; keep it and its body.
  const card = takeArgCard(callId) ?? buildToolCard({ callId, name, args, title, result: null });
  const target = qs(".tool-target", card);
  if (target) target.textContent = truncate(title || toolTitle(name, args), 90);
  const summary = qs(".tool-summary", card);
  if (summary) summary.textContent = "Running…";
  // Replace streamed preview arguments with the final ones. write keeps the
  // file body it streamed, and ask_user renders its own prompt below.
  if (name !== "write" && name !== "ask_user") {
    const body = qs(".tool-body", card);
    if (body) body.innerHTML = toolBodyHtml(name, args, null);
  }
  if (card.parentElement !== step.content) step.content.append(card);
  if (name === "ask_user") renderAskPrompt(card, callId, args);
  step.hadContent = true;
  state.live.hadContent = true;
  state.live.toolCards.set(callId, { card, step, name, args });
  maybeScroll();
}

// ask_user: show the question inline with choices and an answer box, and post
// the reply to the server so the blocked tool call resolves.
function renderAskPrompt(card, callId, args) {
  if (!callId) return;
  const body = qs(".tool-body", card);
  if (!body) return;
  body.innerHTML = "";
  const question = typeof args?.question === "string" ? args.question : "";
  if (question) {
    const q = el("p", "ask-question");
    q.textContent = question;
    body.append(q);
  }
  const choices = Array.isArray(args?.choices)
    ? args.choices.filter((choice) => typeof choice === "string" && choice.trim()).slice(0, 6)
    : [];
  if (choices.length > 0) {
    const row = el("div", "ask-choices");
    for (const choice of choices) {
      const button = el("button", "btn small ask-choice");
      button.type = "button";
      button.textContent = choice.trim();
      button.addEventListener("click", () => submitAskAnswer(card, callId, choice.trim()));
      row.append(button);
    }
    body.append(row);
  }
  const row = el("div", "ask-row");
  const input = el("input");
  input.type = "text";
  input.placeholder = "Type your answer…";
  input.maxLength = 20000;
  const send = el("button", "btn primary ask-send");
  send.type = "button";
  send.textContent = "Answer";
  const submit = () => {
    const value = input.value.trim();
    if (!value) {
      input.focus();
      return;
    }
    submitAskAnswer(card, callId, value);
  };
  send.addEventListener("click", submit);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      submit();
    }
  });
  row.append(input, send);
  body.append(row);
  openToolCard(card);
  const summary = qs(".tool-summary", card);
  if (summary) summary.textContent = "Waiting for you…";
  maybeScroll();
}

function setAskUiDisabled(card, disabled) {
  const input = qs(".ask-row input", card);
  const send = qs(".ask-send", card);
  for (const button of qsa(".ask-choice", card)) button.disabled = disabled;
  if (input) input.disabled = disabled;
  if (send) send.disabled = disabled;
}

async function submitAskAnswer(card, callId, answer) {
  setAskUiDisabled(card, true);
  try {
    await apiRequest(`/api/asks/${encodeURIComponent(callId)}/answer`, {
      method: "POST",
      body: { answer },
    });
    const summary = qs(".tool-summary", card);
    if (summary) summary.textContent = "Answered";
  } catch (error) {
    toast(`Could not send the answer: ${error.message}`, "error");
    setAskUiDisabled(card, false);
  }
}

// Elevation: the agent needs access outside its workspace. An inline card
// with Approve/Deny resolves the blocked tool call; approving grants the
// closest directory for the rest of the session.
function renderElevationCard(data) {
  if (!state.live) return;
  if (!data || typeof data.id !== "string" || !data.id) return;
  const step = state.live.lastStep ?? ensureStep(`elevation-${data.id}`);
  if (!step) return;
  const card = el("div", "elevation-card");
  card.dataset.elevationId = data.id;

  const head = el("div", "elevation-head");
  head.innerHTML = `<span class="elevation-icon">${ICONS.shield}</span><span>Workspace access request</span>`;
  card.append(head);

  const body = el("div", "elevation-body");
  const pathLine = el("p", "elevation-path");
  pathLine.textContent = typeof data.path === "string" ? data.path : "";
  body.append(pathLine);
  if (typeof data.action === "string" && data.action.trim()) {
    const actionLine = el("p", "elevation-action");
    actionLine.textContent = data.action;
    body.append(actionLine);
  }

  const row = el("div", "elevation-actions");
  const decide = async (approved) => {
    for (const button of qsa("button", row)) button.disabled = true;
    try {
      await apiRequest(`/api/elevations/${encodeURIComponent(data.id)}/resolve`, {
        method: "POST",
        body: { approved },
      });
      card.classList.toggle("approved", approved);
      card.classList.toggle("denied", !approved);
      const label = el("p", "elevation-result");
      label.textContent = approved ? "Approved — the agent can continue." : "Denied.";
      row.replaceWith(label);
    } catch (error) {
      toast(`Could not record the decision: ${error.message}`, "error");
      for (const button of qsa("button", row)) button.disabled = false;
    }
  };
  const approve = el("button", "btn primary small");
  approve.type = "button";
  approve.textContent = "Approve";
  approve.addEventListener("click", () => decide(true));
  const deny = el("button", "btn small");
  deny.type = "button";
  deny.textContent = "Deny";
  deny.addEventListener("click", () => decide(false));
  row.append(approve, deny);
  body.append(row);
  card.append(body);

  step.content.append(card);
  step.hadContent = true;
  state.live.hadContent = true;
  maybeScroll();
}

// Terminal output arrives in many small chunks; buffering per element and
// appending once per frame keeps chatty commands from stalling the page.
const pendingToolOutput = new WeakMap();
const toolOutputRafs = new WeakMap();

function handleToolOutputEvent(data) {
  if (!state.live) return;
  const entry = state.live.toolCards.get(data.callId);
  let card = entry ? entry.card : null;
  if (!card) {
    // Fall back to the rendered card in case the live map was cleared early.
    card = qs(
      `.tool-card[data-call-id="${typeof CSS !== "undefined" && CSS.escape ? CSS.escape(data.callId) : data.callId}"]`,
      dom.messages,
    );
  }
  if (!card) return;
  const body = qs(".tool-body", card);
  if (!body) return;
  let pre = qs("pre.tool-stream", body);
  if (!pre) {
    // Keep the tool input (the shell command, …) visible above the live output.
    const inputPre = qs("pre.tool-input", body);
    const inputText = inputPre
      ? ""
      : entry
        ? toolInputText(entry.name, entry.args)
        : "";
    body.innerHTML = "";
    if (inputPre) {
      body.append(inputPre);
    } else if (inputText) {
      const input = el("pre", "tool-input");
      input.textContent = inputText;
      body.append(input);
    }
    pre = el("pre", "tool-stream");
    body.append(pre);
    // Reveal the card so the user can watch output arrive in real time.
    openToolCard(card);
    const summary = qs(".tool-summary", card);
    if (summary) summary.textContent = "Streaming…";
  }
  const chunk = String(data.chunk ?? "").replace(/\r\n?/g, "\n");
  if (!chunk) return;
  pendingToolOutput.set(pre, (pendingToolOutput.get(pre) ?? "") + chunk);
  if (!toolOutputRafs.has(pre)) {
    const raf = window.requestAnimationFrame(() => {
      toolOutputRafs.delete(pre);
      const pending = pendingToolOutput.get(pre);
      pendingToolOutput.delete(pre);
      if (!pending || !pre.isConnected) return;
      pre.textContent += pending;
      maybeScroll();
    });
    toolOutputRafs.set(pre, raf);
  }
}

function handleToolEndEvent(data) {
  if (!state.live) return;
  const entry = state.live.toolCards.get(data.callId);
  const result = {
    content: typeof data.content === "string" ? data.content : "",
    display: typeof data.display === "string" ? data.display : "",
    isError: data.isError === true,
    summary: data.summary,
    images: Array.isArray(data.images) ? data.images : [],
    files: Array.isArray(data.files) ? data.files : [],
  };
  if (entry) {
    // The final card replaces the streamed body; drop any buffered output.
    const pre = qs("pre.tool-stream", entry.card);
    if (pre) {
      const raf = toolOutputRafs.get(pre);
      if (raf) window.cancelAnimationFrame(raf);
      toolOutputRafs.delete(pre);
      pendingToolOutput.delete(pre);
    }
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
  if (step.reasoningRaf) {
    window.cancelAnimationFrame(step.reasoningRaf);
    step.reasoningRaf = 0;
  }
  if (step.reasoning) {
    setReasoningText(step.reasoning, step.reasoningText);
    setReasoningStreaming(step.reasoning, false);
  }
  const hasText =
    Boolean(step.text) ||
    Boolean(step.reasoningText) ||
    Boolean(step.assistantMessage) ||
    step.searches.size > 0;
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

  // Previews whose call never started keep the content streamed so far.
  for (const entry of live.argCards.values()) {
    entry.card.classList.remove("pending");
    entry.card.classList.add("error");
    const summary = qs(".tool-summary", entry.card);
    if (summary) summary.textContent = live.stopped ? "Stopped" : "Not completed";
    openToolCard(entry.card);
    entry.step.hadContent = true;
  }
  live.argCards.clear();

  for (const entry of live.toolCards.values()) {
    settlePendingTool(entry.card, live.stopped ? "Stopped" : "Not completed");
    entry.step.hadContent = true;
  }
  live.toolCards.clear();

  if (live.compaction) {
    const view = live.compaction;
    if (view.raf) window.cancelAnimationFrame(view.raf);
    view.card.classList.remove("streaming");
    if (!view.text.trim()) {
      view.card.remove();
    } else {
      view.label.textContent = "Context compaction";
      renderCompactionText(view, false);
    }
    live.compaction = null;
  }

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
  syncRequestEntries();
  maybeScroll(true);
}

function handleDoneEvent(data) {
  const detached = state.turnSessionId !== state.sessionId;
  if (detached) {
    // This stream belongs to a conversation we stopped viewing. The live
    // rendering on screen belongs to another turn, so leave it untouched.
    if (data.session) {
      state.runningSessions.delete(data.session.id);
      upsertSessionMeta(data.session);
      toast(`Response finished in “${data.session.title || "the conversation"}”.`);
    }
    if (typeof data.error === "string") toast(data.error, "error", 7000);
    updateComposerStatus();
    return;
  }
  if (!state.live) return;
  state.live.doneSeen = true;
  if (data.stopped === true) state.live.stopped = true;
  if (data.session) {
    state.sessionId = data.session.id;
    state.sessionMeta = data.session;
    if (state.session && state.session.id === data.session.id) {
      state.session = { ...state.session, workspace: data.session.workspace };
    }
    upsertSessionMeta(data.session);
    renderWorkspace();
    writeStorage(STORAGE_LAST_SESSION, data.session.id);
  }
  if (typeof data.error === "string") noteError(data.error, { toastIt: true });
  updateComposerStatus();
}

function handleSseEvent(event, rawData, remote = false) {
  let data;
  try {
    data = JSON.parse(rawData);
  } catch {
    return;
  }
  if (event === "session") {
    if (data && typeof data.id === "string") {
      if (state.sessionId === null) {
        // First turn of a new conversation: adopt the server-created session.
        state.pendingAgentSettings = null;
        state.sessionId = data.id;
        state.turnSessionId = data.id;
        // The live view was created before the id existed; now that it is
        // known, the watcher path can recognize the live as this session.
        if (state.live && state.live.sessionId === null) state.live.sessionId = data.id;
        state.sessionMeta = data;
        if (state.session && state.session.id === data.id) {
          state.session = { ...state.session, workspace: data.workspace };
        }
        upsertSessionMeta(data);
        renderWorkspace();
        writeStorage(STORAGE_LAST_SESSION, data.id);
      } else if (data.id === state.sessionId) {
        state.sessionMeta = data;
        if (state.session && state.session.id === data.id) {
          state.session = { ...state.session, workspace: data.workspace };
        }
        upsertSessionMeta(data);
        renderWorkspace();
      } else {
        // Detached: the turn belongs to a conversation we are not viewing.
        upsertSessionMeta(data);
      }
    }
    return;
  }
  if (event === "done") {
    handleDoneEvent(data);
    return;
  }
  // A detached turn of our own (we switched conversations mid-run) keeps
  // streaming, but it must not paint into the conversation we are now viewing.
  // Watcher replays are already filtered by session id, so this guard must not
  // swallow them: after a refresh there is no own turn to compare against.
  if (!remote && state.turnSessionId !== state.sessionId) return;
  if (!state.live) return;
  if (event === "delta") {
    handleDelta(data.stepId, data.text);
  } else if (event === "reasoning") {
    handleReasoningEvent(data.stepId, data.text);
  } else if (event === "search") {
    handleSearchEvent(data.stepId, data.query, data.results);
  } else if (event === "usage") {
    handleUsageEvent(data.stepId, data.usage);
  } else if (event === "notice") {
    if (typeof data.message === "string") toast(data.message, "warn", 6200);
  } else if (event === "compaction") {
    handleCompactionEvent(data);
  } else if (event === "compacted") {
    if (typeof data.summary === "string") {
      const divider = buildCompactionDivider(data.summary);
      const view = state.live?.compaction ?? null;
      if (view) {
        if (view.raf) window.cancelAnimationFrame(view.raf);
        if (view.card.isConnected) view.card.replaceWith(divider);
        else dom.messages.append(divider);
        state.live.compaction = null;
      } else {
        insertCompactionNode(divider);
      }
      updateChatView();
      maybeScroll(true);
      toast("Compacted earlier messages to fit the model's context window.", "warn", 5200);
    }
  } else if (event === "assistant") {
    handleAssistantEvent(data.message);
  } else if (event === "user") {
    handleUserEvent(data.message);
  } else if (event === "tool_args") {
    handleToolArgsEvent(data);
  } else if (event === "elevation") {
    renderElevationCard(data);
  } else if (event === "tool_start") {
    handleToolStartEvent(data.callId, data.name, data.args, data.title);
  } else if (event === "tool_output") {
    handleToolOutputEvent(data);
  } else if (event === "tool_end") {
    handleToolEndEvent(data);
  } else if (event === "error") {
    noteError(data.message, { toastIt: true });
  } else if (event === "done") {
    handleDoneEvent(data);
  }
}

/** Live agent progress from another tab or the QQ bot (not our own stream). */
function handleRemoteAgentEvent(data) {
  if (!data || typeof data.sessionId !== "string") return;
  if (data.sessionId !== state.sessionId) return;
  // The chat stream renders its own turn; the broadcast echo of the same turn
  // must never paint a second copy. It can arrive after the stream ended (the
  // controller is gone by then), so compare the turn's session, not the
  // controller: a new turn in this session is announced by a `turn` frame
  // first, which marks it as foreign below.
  if (state.turnSessionId === data.sessionId && !state.foreignTurns.has(data.sessionId)) {
    return;
  }
  if (!state.live || state.live.sessionId !== state.sessionId) {
    startLive();
    setBusy(true);
  }
  const event = data.event;
  if (event && typeof event.type === "string") {
    handleSseEvent(event.type, JSON.stringify(event), true);
  }
}

/** A turn started or finished outside this page (QQ bot or another tab). */
function handleRemoteTurn(data) {
  if (!data || typeof data.sessionId !== "string") return;
  // A brand-new chat has no session id yet while its first request is in
  // flight; `turnSessionId` is null then, but the turn is still ours.
  const own =
    Boolean(state.controller) &&
    (state.turnSessionId === null || state.turnSessionId === data.sessionId);
  if (data.running === true) {
    state.runningSessions.add(data.sessionId);
    if (!own) state.foreignTurns.add(data.sessionId);
  } else {
    state.runningSessions.delete(data.sessionId);
    state.foreignTurns.delete(data.sessionId);
    // The chat stream's own finally owns that turn's live view.
    if (own) return;
  }
  if (data.sessionId !== state.sessionId) return;
  if (own) return;
  if (data.running === true) {
    if (!state.live || state.live.sessionId !== state.sessionId) startLive();
    setBusy(true);
    maybeScroll(true);
    return;
  }
  if (state.live) {
    // Remote turns have no `done` event of their own; this is the end signal.
    state.live.doneSeen = true;
    finalizeLive();
  }
  state.stopRequested = false;
  setBusy(false);
  updateComposerStatus();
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
  if (!state.busy) return;
  state.stopRequested = true;
  updateComposerStatus();
  const sessionId = state.sessionId;
  try {
    // Only abort our own stream when it belongs to the viewed conversation;
    // a detached turn is stopped server-side via the endpoint below.
    if (state.turnSessionId === sessionId) state.controller?.abort();
  } catch {
    // Ignore.
  }
  // Abort server-side too: the turn may belong to a QQ message or to a page
  // that has since been refreshed.
  if (sessionId) {
    apiRequest(`/api/sessions/${encodeURIComponent(sessionId)}/stop`, { method: "POST" }).catch(() => {
      // The turn may already have finished.
    });
  }
}

function clearComposerAfterSend() {
  dom.input.value = "";
  state.attachments = [];
  renderAttachments();
  resizeInput();
  updateSendState();
  updateComposerStatus();
}

// A message sent while the conversation is responding. The server hands it to
// the running agent, which appends it before its next provider request. The
// bubble shows here immediately; the agent's `user` echo is deduplicated.
async function steerRunningTurn(body, text, sentImages, messageId) {
  if (!state.sessionId) {
    toast("The response is still starting; try again in a moment.", "warn");
    return;
  }
  let response;
  try {
    response = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(await responseFailure(response));
  } catch (error) {
    toast(`Could not send the message: ${error.message}`, "error", 7000);
    return;
  }
  const type = response.headers.get("content-type") || "";
  if (!type.includes("application/json")) {
    // The turn ended between this page seeing "busy" and the server handling
    // the request, so it became a normal turn. Paint the bubble and let the
    // session broadcast carry the progress; this stream is redundant.
    renderUserLive(text, sentImages, messageId);
    clearComposerAfterSend();
    try {
      await response.body?.cancel();
    } catch {
      // Body already closed.
    }
    return;
  }
  const ack = await response.json().catch(() => null);
  if (!ack?.queued) {
    toast("Could not add the message to the running response.", "error", 7000);
    return;
  }
  renderUserLive(text, sentImages, messageId);
  clearComposerAfterSend();
  maybeScroll(true);
  dom.input.focus();
}

async function sendMessage() {
  if (state.fatal) return;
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
    toast("Choose a model in the message box first.", "warn");
    openModelMenu();
    return;
  }
  if (ready.length > 0 && !providerHasVision(provider)) {
    toast("Image input is disabled for this provider.", "warn");
    return;
  }

  const sentImages = ready.map((item) => ({ dataUrl: item.dataUrl, name: item.name }));
  const clientMessageId = newMessageId();
  const body = {
    text,
    providerId: provider.id,
    model: state.model,
    messageId: clientMessageId,
    images: ready.map((item) => ({ mediaId: item.mediaId, name: item.name })),
  };
  if (state.sessionId) body.sessionId = state.sessionId;
  else {
    body.workspace = state.pendingWorkspace || state.boot?.workspace || "";
    if (state.pendingAgentSettings) body.agentSettings = state.pendingAgentSettings;
  }

  if (state.busy) {
    await steerRunningTurn(body, text, sentImages, clientMessageId);
    return;
  }

  const controller = new AbortController();
  state.controller = controller;
  state.turnSessionId = state.sessionId;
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

  renderUserLive(text, sentImages, clientMessageId);
  dom.input.value = "";
  state.attachments = [];
  renderAttachments();
  resizeInput();
  updateSendState();
  startLive();

  try {
    for await (const message of readSseBody(response)) {
      handleSseEvent(message.event, message.data);
    }
  } catch (error) {
    const message = error?.message ?? String(error);
    if (state.turnSessionId !== state.sessionId) {
      // Detached: report it without painting into the conversation on screen.
      if (!isAbortError(error)) toast(message, "error", 7000);
    } else if (state.live) {
      if (state.stopRequested || isAbortError(error)) state.live.stopped = true;
      else noteError(message, { toastIt: true });
    }
  } finally {
    // A detached turn keeps running in its own conversation; finalizing the
    // view here would tear down whatever conversation is now on screen.
    if (state.live && state.turnSessionId === state.sessionId) {
      if (state.stopRequested) state.live.stopped = true;
      finalizeLive();
    }
    state.controller = null;
    state.stopRequested = false;
    if (state.turnSessionId) state.runningSessions.delete(state.turnSessionId);
    // Busy follows the viewed conversation: it may still hold a remote turn.
    setBusy(state.runningSessions.has(state.sessionId || "\u0000"));
    updateComposerStatus();
    maybeScroll(true);
    dom.input.focus();
  }
}

// Summarize the older messages on demand, while no turn is running. The
// server streams the same compaction events a turn uses, so the card and its
// final divider render exactly like an automatic compaction.
async function compactSessionNow() {
  if (state.busy || state.fatal) return;
  if (!state.sessionId) {
    toast("Send a message before compacting the conversation.", "warn");
    return;
  }
  const provider = currentProvider();
  if (!provider) {
    toast("Choose a provider in Settings first.", "warn");
    openSettings();
    return;
  }
  if (!state.model) {
    toast("Choose a model in the message box first.", "warn");
    openModelMenu();
    return;
  }

  const controller = new AbortController();
  state.controller = controller;
  state.turnSessionId = state.sessionId;
  state.stopRequested = false;
  state.live = null;
  setBusy(true);

  let response;
  try {
    response = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        compact: true,
        sessionId: state.sessionId,
        providerId: provider.id,
        model: state.model,
      }),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(await responseFailure(response));
  } catch (error) {
    state.controller = null;
    setBusy(false);
    if (state.stopRequested || isAbortError(error)) {
      toast("Compaction stopped.", "warn", 2500);
    } else {
      toast(`Could not compact the conversation: ${error.message}`, "error", 7000);
    }
    state.stopRequested = false;
    updateComposerStatus();
    return;
  }

  startLive();
  try {
    for await (const message of readSseBody(response)) {
      handleSseEvent(message.event, message.data);
    }
  } catch (error) {
    const message = error?.message ?? String(error);
    if (state.live && state.turnSessionId === state.sessionId) {
      if (state.stopRequested || isAbortError(error)) state.live.stopped = true;
      else noteError(message, { toastIt: true });
    }
  } finally {
    if (state.live && state.turnSessionId === state.sessionId) {
      if (state.stopRequested) state.live.stopped = true;
      finalizeLive();
    }
    state.controller = null;
    state.stopRequested = false;
    setBusy(state.runningSessions.has(state.sessionId || "\u0000"));
    updateComposerStatus();
    maybeScroll(true);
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

  const jumpButton = target.closest("[data-jump]");
  if (jumpButton) {
    event.preventDefault();
    scrollToMessage(jumpButton.dataset.jump);
    return;
  }

  const revertButton = target.closest("[data-revert]");
  if (revertButton) {
    event.preventDefault();
    const messageId = revertButton.dataset.revert;
    if (messageId) {
      revertToMessage(messageId).catch((error) =>
        toast(`Could not revert the conversation: ${error.message}`, "error"),
      );
    }
    return;
  }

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

  const reasoningHead = target.closest(".reasoning-head");
  if (reasoningHead) {
    const card = reasoningHead.closest(".reasoning-card");
    if (card) toggleReasoningCard(card);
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
  if (!dom.sendBtn.disabled) {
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
    if (isWorkspaceOpen()) {
      event.preventDefault();
      closeWorkspaceDialog();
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
    return;
  }
  if (event.shiftKey && (event.key === "R" || event.key === "r")) {
    event.preventDefault();
    toggleRequests();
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
  dom.compactBtn.addEventListener("click", () => {
    compactSessionNow().catch((error) =>
      toast(`Could not compact the conversation: ${error.message}`, "error", 7000),
    );
  });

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
  dom.workspace.addEventListener("click", openWorkspaceDialog);
  dom.workspaceModalClose.addEventListener("click", closeWorkspaceDialog);
  dom.chatWorkspaceCancel.addEventListener("click", closeWorkspaceDialog);
  dom.chatWorkspaceApply.addEventListener("click", () => {
    applyChatWorkspace().catch(() => {});
  });
  dom.chatWorkspaceBrowse.addEventListener("click", () => toggleFolderPicker());
  dom.folderUp.addEventListener("click", () => openFolderListing(folderPickerState.parent ?? ""));
  dom.folderHome.addEventListener("click", () => openFolderListing(folderPickerState.home));
  dom.folderDrives.addEventListener("click", () => openFolderListing(""));
  dom.chatWorkspaceDefault.addEventListener("click", () => {
    useDefaultChatWorkspace().catch(() => {});
  });
  dom.chatWorkspaceInput.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    applyChatWorkspace().catch(() => {});
  });
  dom.workspaceLayer.addEventListener("pointerdown", (event) => {
    if (event.target === dom.workspaceLayer) closeWorkspaceDialog();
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

  dom.requestsClose.addEventListener("click", closeRequests);
  dom.requestsToggle.addEventListener("click", toggleRequests);
  dom.requestsList.addEventListener("click", handleChatClick);

  document.addEventListener("keydown", handleGlobalKeydown);
  window.addEventListener("resize", resizeInput);
}

init();

