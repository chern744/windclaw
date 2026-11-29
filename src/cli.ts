import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  COMPLETION_SHELLS,
  completionScript,
  type CompletionShell,
} from "./completions.ts";
import {
  configPath,
  loadConfig,
  resolveApiKey,
  resolveBaseUrl,
  saveConfig,
  SEARCH_BACKENDS,
  summarizeConfig,
  windclawHome,
} from "./config.ts";
import { fetchModels } from "./models.ts";
import { startServer } from "./server.ts";
import { errorMessage } from "./util.ts";
import type { AppConfig, ModelInfo, ProviderConfig } from "./types.ts";

const DEFAULT_PORT = 4317;
const COMMANDS = new Set([
  "serve",
  "models",
  "providers",
  "config",
  "completions",
  "help",
]);

interface CliArgs {
  command: string;
  positionals: string[];
  help: boolean;
  version: boolean;
  workspace?: string;
  port: number;
  host: string;
  noOpen: boolean;
  readOnly: boolean;
  plain: boolean;
  pathOnly: boolean;
}

function version(): string {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"),
    ) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "0.1.0";
  } catch {
    return "0.1.0";
  }
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    command: "serve",
    positionals: [],
    help: false,
    version: false,
    port: DEFAULT_PORT,
    host: "127.0.0.1",
    noOpen: process.env.WINDCLAW_NO_OPEN === "1",
    readOnly: false,
    plain: false,
    pathOnly: false,
  };
  const positional: string[] = [];
  let index = 0;
  while (index < argv.length) {
    const raw = argv[index]!;
    if (raw === "--") {
      positional.push(...argv.slice(index + 1));
      break;
    }
    if (raw === "-h" || raw === "--help") {
      args.help = true;
      index += 1;
      continue;
    }
    if (raw === "-v" || raw === "--version") {
      args.version = true;
      index += 1;
      continue;
    }
    if (raw.startsWith("-")) {
      const equals = raw.indexOf("=");
      const name = equals > 0 ? raw.slice(0, equals) : raw;
      const inlineValue = equals > 0 ? raw.slice(equals + 1) : undefined;
      const takeValue = (): string => {
        if (inlineValue !== undefined) return inlineValue;
        index += 1;
        const value = argv[index];
        if (value === undefined) throw new Error(`Option ${name} needs a value.`);
        return value;
      };
      switch (name) {
        case "-w":
        case "--workspace":
          args.workspace = takeValue();
          break;
        case "--port": {
          const value = Number(takeValue());
          if (!Number.isInteger(value) || value < 0 || value > 65535) {
            throw new Error("--port must be an integer between 0 and 65535.");
          }
          args.port = value;
          break;
        }
        case "--host":
          args.host = takeValue();
          break;
        case "--no-open":
          args.noOpen = true;
          break;
        case "--read-only":
          args.readOnly = true;
          break;
        case "--plain":
          args.plain = true;
          break;
        case "--path":
          args.pathOnly = true;
          break;
        default:
          throw new Error(`Unknown option: ${name}`);
      }
      index += 1;
      continue;
    }
    positional.push(raw);
    index += 1;
  }
  const command = positional.shift();
  if (command) {
    if (!COMMANDS.has(command)) {
      throw new Error(`Unknown command: ${command}`);
    }
    args.command = command;
  }
  args.positionals = positional;
  return args;
}

function helpText(): string {
  return `Windclaw ${version()} — a local-first AI agent

Usage:
  windclaw [serve] [options]          Start the light web chat UI
  windclaw models [provider]          Fetch models and cache them in config
  windclaw providers [--plain]        List configured provider ids
  windclaw config [--path]            Show config location and settings
  windclaw completions [shell]        Print completions (bash, zsh, fish, powershell)
  windclaw help                       Show this help

Options:
  -w, --workspace <dir>   Default folder for new chats
                          (default: the last folder chosen in the web UI, else cwd)
      --port <port>       Web server port (default: ${DEFAULT_PORT})
      --host <host>       Host to bind (default: 127.0.0.1)
      --no-open           Do not open the browser
      --read-only         Disable file write, edit, and shell tools for this run
      --plain             Plain output (providers)
      --path              Print only the config path (config)
  -h, --help              Show help
  -v, --version           Show version

Workspace:
  Each conversation keeps its own folder, so separate chats do not share files.
  New chats start in the default workspace. Change a chat's folder from the
  folder button in the sidebar; change the default in Settings → Agent.
  --workspace overrides the default for one run.

Configuration:
  ${configPath()}
  API keys can be saved in Settings, or supplied through OPENAI_API_KEY,
  ANTHROPIC_API_KEY, GEMINI_API_KEY / GOOGLE_API_KEY, OPENROUTER_API_KEY, and
  similar environment variables.

Shell completions:
  bash        windclaw completions bash > ~/.local/share/bash-completion/completions/windclaw
  zsh         windclaw completions zsh > "\${fpath[1]}/_windclaw"
  fish        windclaw completions fish > ~/.config/fish/completions/windclaw.fish
  powershell  windclaw completions powershell | Out-String | Invoke-Expression

Examples:
  windclaw --workspace ../my-project
  windclaw models openai
  windclaw completions zsh
`;
}

function bold(text: string): string {
  if (!process.stdout.isTTY || process.env.NO_COLOR) return text;
  return `\u001b[1m${text}\u001b[0m`;
}

function dim(text: string): string {
  if (!process.stdout.isTTY || process.env.NO_COLOR) return text;
  return `\u001b[2m${text}\u001b[0m`;
}

function contextLabel(contextWindow: number): string {
  if (contextWindow >= 1_000_000) return `${(contextWindow / 1_000_000).toFixed(1).replace(/\.0$/, "")}M context`;
  if (contextWindow >= 1000) return `${Math.round(contextWindow / 1000)}k context`;
  return `${contextWindow} context`;
}

function describeKey(provider: ProviderConfig): string {
  const summary = summarizeConfig({
    providers: [provider],
    search: { backend: "none" },
    allowWrite: true,
    allowShell: true,
    allowBrowser: true,
    browserHeadless: false,
    shellTimeoutSeconds: 600,
    maxSteps: 1,
  }).providers[0];
  if (!summary?.hasKey) return "no key";
  if (summary.keySource === "env") return "key from environment";
  return `saved key ${summary.keyHint ?? ""}`.trim();
}

function printProviderList(config: AppConfig): void {
  const providers = summarizeConfig(config).providers;
  if (providers.length === 0) {
    console.log("No providers configured yet.");
    console.log("Run `windclaw` and add one in Settings, or set an API key environment variable.");
    return;
  }
  for (const provider of providers) {
    const flags = [
      provider.vision ? "vision" : "no vision",
      provider.nativeSearch ? "native search" : "tool search",
    ];
    console.log(`${bold(provider.name)} ${dim(`(${provider.id} · ${provider.kind})`)}`);
    console.log(`  ${provider.baseUrl}`);
    console.log(
      `  ${describeKey(config.providers.find((item) => item.id === provider.id) ?? config.providers[0]!)} · ${provider.models.length} cached model${provider.models.length === 1 ? "" : "s"} · ${flags.join(" · ")}`,
    );
  }
  const search = SEARCH_BACKENDS.find((backend) => backend.id === config.search.backend);
  console.log("");
  console.log(
    `Search: ${search?.label ?? config.search.backend} · ${config.search.maxResults ?? 5} results`,
  );
}

async function commandModels(config: AppConfig, filter: string | undefined): Promise<number> {
  let targets = config.providers;
  if (filter) {
    targets = config.providers.filter((provider) => provider.id === filter);
    if (targets.length === 0) {
      const known = config.providers.map((provider) => provider.id).join(", ") || "none";
      console.error(`Unknown provider: ${filter}. Configured providers: ${known}.`);
      return 1;
    }
  }
  if (targets.length === 0) {
    console.error("No providers configured. Start `windclaw` and add one in Settings.");
    return 1;
  }

  const failures: string[] = [];
  let successes = 0;
  let changed = false;
  for (const provider of targets) {
    console.log(`${bold(provider.name)} ${dim(`(${provider.id})`)}`);
    try {
      const models = await fetchModels({
        kind: provider.kind,
        baseUrl: resolveBaseUrl(provider),
        apiKey: resolveApiKey(provider),
      });
      provider.models = models;
      changed = true;
      successes += 1;
      console.log(`  ${models.length} model${models.length === 1 ? "" : "s"}`);
      for (const model of models) {
        console.log(
          `    ${model.id}${model.contextWindow ? dim(`  · ${contextLabel(model.contextWindow)}`) : ""}`,
        );
      }
    } catch (error) {
      failures.push(provider.id);
      console.error(`  error: ${errorMessage(error)}`);
    }
    console.log("");
  }
  if (changed) {
    try {
      saveConfig(config);
      console.log(dim(`Cached model lists in ${configPath()}`));
    } catch (error) {
      console.error(`Could not save the model cache: ${errorMessage(error)}`);
    }
  }
  return successes > 0 ? 0 : 1;
}

function commandConfig(config: AppConfig): void {
  const summary = summarizeConfig(config);
  console.log(`Config      ${configPath()}`);
  console.log(`Home        ${windclawHome()}`);
  console.log(`Workspace   ${config.workspace ?? "(not set; serve uses the current directory)"} (default for new chats)`);
  console.log(`Providers   ${summary.providers.length} configured`);
  for (const provider of summary.providers) {
    const key =
      provider.keySource === "env"
        ? "environment"
        : provider.keySource === "config"
          ? "saved"
          : "missing";
    console.log(
      `  ${provider.id.padEnd(12)} ${provider.name} · ${provider.models.length} cached models · key: ${key}`,
    );
  }
  const search = SEARCH_BACKENDS.find((backend) => backend.id === config.search.backend);
  console.log(
    `Search      ${search?.label ?? config.search.backend} · ${config.search.maxResults ?? 5} results${summary.search.hasKey ? " · key saved" : ""}`,
  );
  console.log(`Writes      ${config.allowWrite ? "enabled" : "disabled"}`);
  console.log(`Shell       ${config.allowShell ? "enabled" : "disabled"}`);
  console.log(`Shell time  ${config.shellTimeoutSeconds ?? 600}s default`);
  if (!fs.existsSync(configPath())) {
    console.log("");
    console.log(dim("The config file does not exist yet; it is written when you save settings."));
  }
}

function detectShell(): CompletionShell {
  const shell = path.basename(process.env.SHELL ?? "").toLowerCase().replace(/\.exe$/, "");
  if (shell.includes("zsh")) return "zsh";
  if (shell.includes("fish")) return "fish";
  if (shell.includes("bash")) return "bash";
  if (shell.includes("pwsh") || shell.includes("powershell")) return "powershell";
  if (process.platform === "win32") return "powershell";
  return "bash";
}

function openBrowser(url: string): void {
  try {
    let command = "xdg-open";
    const args = [url];
    if (process.platform === "win32") {
      command = "cmd";
      args.unshift("/c", "start", "");
    } else if (process.platform === "darwin") {
      command = "open";
    }
    const child = spawn(command, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    // Opening the browser is a convenience; the URL is printed anyway.
  }
}

async function commandServe(args: CliArgs): Promise<number> {
  const config = loadConfig();
  const fallback = process.cwd();
  let workspace = path.resolve(args.workspace ?? config.workspace ?? fallback);
  const inspect = (dir: string): fs.Stats | null => {
    try {
      return fs.statSync(dir);
    } catch {
      return null;
    }
  };
  let stat = inspect(workspace);
  if ((!stat || !stat.isDirectory()) && !args.workspace) {
    const stored = workspace;
    workspace = fallback;
    stat = inspect(workspace);
    if (stored !== fallback) {
      console.warn(`The saved workspace is unavailable: ${stored}`);
      console.warn(`Falling back to the current directory: ${workspace}`);
    }
  }
  if (!stat) {
    console.error(`Workspace does not exist: ${workspace}`);
    return 1;
  }
  if (!stat.isDirectory()) {
    console.error(`Workspace is not a directory: ${workspace}`);
    return 1;
  }
  const running = await startServer({
    workspace,
    host: args.host,
    port: args.port,
    readOnly: args.readOnly,
  });
  const summary = summarizeConfig(config);

  console.log("");
  console.log(`  ${bold("Windclaw")} ${dim(version())}`);
  console.log(`  Web chat   ${bold(running.url)}`);
  console.log(`  Workspace  ${workspace} (default for new chats)`);
  console.log(`  Config     ${configPath()}`);
  if (summary.providers.length === 0) {
    console.log("  Providers  none yet — add one in Settings in the web UI");
  } else {
    console.log(
      `  Providers  ${summary.providers
        .map((provider) => `${provider.name}${provider.hasKey ? "" : " (no key)"}`)
        .join(", ")}`,
    );
  }
  const enabledTools = args.readOnly
    ? "read, ls, grep (writes and shell disabled)"
    : [
        config.allowWrite ? "read, write, edit" : "read",
        "ls",
        "grep",
        config.allowShell ? "shell" : "",
        config.search.backend !== "none" ? "web search" : "",
      ]
        .filter(Boolean)
        .join(", ");
  console.log(`  Tools      ${enabledTools}`);
  if (args.host === "0.0.0.0" || args.host === "::") {
    console.log("");
    console.log("  Warning: listening on all interfaces. Anyone who can reach this port can use the agent.");
  }
  console.log("");
  console.log(dim("  Press Ctrl+C to stop."));

  if (!args.noOpen) openBrowser(running.url);

  let closing = false;
  const shutdown = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    console.log("");
    console.log("Stopping Windclaw…");
    try {
      await running.close();
    } catch {
      // Ignore shutdown errors.
    }
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
  return new Promise<number>(() => {
    running.server.on("close", () => process.exit(0));
  });
}

async function main(): Promise<number> {
  let args: CliArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(errorMessage(error));
    console.error("Run `windclaw --help` for usage.");
    return 1;
  }
  if (args.version) {
    console.log(version());
    return 0;
  }
  if (args.help || args.command === "help") {
    console.log(helpText());
    return 0;
  }

  switch (args.command) {
    case "serve":
      if (args.positionals.length > 0) {
        console.error(`Unexpected argument: ${args.positionals[0]}`);
        return 1;
      }
      return commandServe(args);
    case "models": {
      if (args.positionals.length > 1) {
        console.error("Usage: windclaw models [provider]");
        return 1;
      }
      return commandModels(loadConfig(), args.positionals[0]);
    }
    case "providers": {
      const config = loadConfig();
      if (args.plain) {
        for (const provider of config.providers) console.log(provider.id);
        return 0;
      }
      printProviderList(config);
      return config.providers.length > 0 ? 0 : 1;
    }
    case "config":
      if (args.pathOnly) {
        console.log(configPath());
        return 0;
      }
      commandConfig(loadConfig());
      return 0;
    case "completions": {
      if (args.positionals.length > 1) {
        console.error("Usage: windclaw completions [bash|zsh|fish|powershell]");
        return 1;
      }
      if (args.plain) {
        for (const shell of COMPLETION_SHELLS) console.log(shell);
        return 0;
      }
      const requested = args.positionals[0]?.toLowerCase();
      if (requested && !COMPLETION_SHELLS.includes(requested as CompletionShell)) {
        console.error(
          `Unsupported shell: ${requested}. Choose one of: ${COMPLETION_SHELLS.join(", ")}.`,
        );
        return 1;
      }
      const shell = (requested as CompletionShell | undefined) ?? detectShell();
      process.stdout.write(completionScript(shell));
      return 0;
    }
    default:
      console.error(helpText());
      return 1;
  }
}

main()
  .then((code) => {
    if (code !== 0) process.exitCode = code;
  })
  .catch((error) => {
    console.error(errorMessage(error));
    process.exitCode = 1;
  });
