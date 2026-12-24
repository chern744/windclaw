import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  PROVIDER_PRESETS,
  envKeyFor,
  loadConfig,
  normalizeConfig,
  publicPresets,
  resolveApiKey,
  resolveBaseUrl,
  saveConfig,
  summarizeConfig,
  windclawHome,
} from "../src/config.ts";

const PRESET_ENV_KEYS = PROVIDER_PRESETS.map((preset) => preset.keyEnv).filter(Boolean);

function withCleanEnv<T>(fn: () => T): T {
  const saved = new Map<string, string | undefined>();
  const names = [...PRESET_ENV_KEYS, "GOOGLE_API_KEY", "WINDCLAW_HOME"];
  for (const name of names) {
    saved.set(name, process.env[name]);
    delete process.env[name];
  }
  try {
    return fn();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test("normalizeConfig repairs providers and clamps settings", () => {
  const config = normalizeConfig({
    providers: [
      {
        id: " My Provider!! ",
        name: "",
        kind: "weird",
        baseUrl: "https://example.test/v1/",
        apiKey: "  sk-abcdef  ",
        models: ["a", "a", { id: "b", name: "B", contextWindow: 128000 }, { id: "" }, 42],
        vision: false,
        nativeSearch: true,
        maxTokens: 1,
        thinkingBudgetTokens: 999_999,
      },
      { id: "my-provider", name: "Duplicate" },
      {
        id: "claude",
        kind: "anthropic",
        baseUrl: "",
      },
      "not a provider",
    ],
    defaultProvider: "missing",
    defaultModel: "  model-x  ",
    search: { backend: "bogus", maxResults: 99, apiKey: " search-key ", baseUrl: " https://s.test/ " },
    allowWrite: false,
    allowShell: false,
    allowBrowser: false,
    permissionMode: "deny",
    browserHeadless: true,
    browserPath: "  custom/chrome.exe  ",
    shellTimeoutSeconds: 99_999,
    systemPromptExtra: "  Be terse.  ",
    workspace: "  relative/project  ",
  });

  assert.equal(config.providers.length, 2);
  const first = config.providers[0]!;
  assert.equal(first.id, "my-provider");
  assert.equal(first.name, "OpenAI"); // preset fallback by kind
  assert.equal(first.kind, "openai");
  assert.equal(first.baseUrl, "https://example.test/v1");
  assert.equal(first.apiKey, "sk-abcdef");
  assert.deepEqual(first.models, [
    { id: "a" },
    { id: "b", name: "B", contextWindow: 128000 },
  ]);
  assert.equal(first.vision, false);
  assert.equal(first.nativeSearch, true);
  assert.equal(first.maxTokens, 256);
  assert.equal(first.thinkingBudgetTokens, 131072);

  const claude = config.providers[1]!;
  assert.equal(claude.id, "claude");
  assert.equal(claude.nativeSearch, true);
  assert.equal(claude.baseUrl, "");

  assert.equal(config.defaultProvider, undefined);
  assert.equal(config.defaultModel, "model-x");
  assert.equal(config.search.backend, "duckduckgo");
  assert.equal(config.search.maxResults, 10);
  assert.equal(config.search.apiKey, "search-key");
  assert.equal(config.search.baseUrl, "https://s.test");
  assert.equal(config.allowWrite, false);
  assert.equal(config.allowShell, false);
  assert.equal(config.allowBrowser, false);
  assert.equal(config.permissionMode, "deny");
  assert.equal(config.browserHeadless, true);
  assert.equal(config.browserPath, path.resolve("custom/chrome.exe"));
  assert.equal(config.shellTimeoutSeconds, 3600);
  assert.equal(config.systemPromptExtra, "Be terse.");
  assert.equal(config.workspace, path.resolve("relative/project"));
});

test("normalizeConfig falls back to safe defaults", () => {
  const config = normalizeConfig(null);
  assert.deepEqual(config, {
    providers: [],
    search: { backend: "duckduckgo", maxResults: 5 },
    allowWrite: true,
    allowShell: true,
    allowBrowser: true,
    browserHeadless: false,
    permissionMode: "ask",
    shellTimeoutSeconds: 600,
  });
});

test("summarizeConfig masks keys and never returns raw secrets", () => {
  const config = normalizeConfig({
    providers: [
      {
        id: "mock",
        name: "Mock",
        kind: "openai",
        baseUrl: "https://example.test/v1",
        apiKey: "sk-super-secret-token",
        models: [{ id: "mock-chat" }],
      },
    ],
    search: { backend: "tavily", apiKey: "tvly-secret-1234", maxResults: 4 },
    shellTimeoutSeconds: 300,
  });
  const summary = summarizeConfig(config);
  const serialized = JSON.stringify(summary);
  assert.doesNotMatch(serialized, /sk-super-secret-token/);
  assert.doesNotMatch(serialized, /tvly-secret-1234/);
  assert.equal(summary.providers[0]?.hasKey, true);
  assert.equal(summary.providers[0]?.keySource, "config");
  assert.equal(summary.providers[0]?.keyHint, "…oken");
  assert.equal(summary.search.hasKey, true);
  assert.equal(summary.search.keyHint, "…1234");
  assert.equal(summary.shellTimeoutSeconds, 300);
});

test("environment keys are detected per provider and by kind", () => {
  withCleanEnv(() => {
    process.env.MYCUSTOM_API_KEY = "env-custom-key";
    const custom = normalizeConfig({
      providers: [{ id: "mycustom", kind: "openai", baseUrl: "https://x.test/v1" }],
    }).providers[0]!;
    const found = envKeyFor(custom);
    assert.equal(found.source, "env");
    assert.equal(found.key, "env-custom-key");
    assert.equal(resolveApiKey(custom), "env-custom-key");

    delete process.env.MYCUSTOM_API_KEY;
    process.env.ANTHROPIC_API_KEY = "env-anthropic";
    const anthropic = normalizeConfig({
      providers: [{ id: "claude", kind: "anthropic" }],
    }).providers[0]!;
    assert.equal(resolveApiKey(anthropic), "env-anthropic");
    const summary = summarizeConfig({ ...normalizeConfig({}), providers: [anthropic] });
    assert.equal(summary.providers[0]?.keySource, "env");
  });
});

test("resolveBaseUrl falls back to the kind default", () => {
  assert.equal(resolveBaseUrl({ id: "x", name: "X", kind: "openai", baseUrl: "" }), "https://api.openai.com/v1");
  assert.equal(
    resolveBaseUrl({ id: "x", name: "X", kind: "anthropic", baseUrl: "https://proxy.test/" }),
    "https://proxy.test",
  );
});

test("publicPresets omits environment variable names", () => {
  const presets = publicPresets();
  assert.ok(presets.length > 0);
  for (const preset of presets) {
    assert.equal("keyEnv" in preset, false);
    assert.equal(typeof preset.id, "string");
  }
});

test("saveConfig and loadConfig round-trip, and env providers fill an empty config", () => {
  withCleanEnv(() => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "windclaw-config-"));
    process.env.WINDCLAW_HOME = home;
    try {
      assert.equal(windclawHome(), path.resolve(home));
      saveConfig(
        normalizeConfig({
          providers: [
            {
              id: "mock",
              name: "Mock",
              kind: "openai",
              baseUrl: "http://127.0.0.1:9999/v1",
              apiKey: "sk-store",
              models: ["mock-chat"],
            },
          ],
          defaultProvider: "mock",
          defaultModel: "mock-chat",
          allowWrite: false,
          allowShell: false,
          allowBrowser: false,
          browserHeadless: true,
          browserPath: path.join(home, "chrome.exe"),
          shellTimeoutSeconds: 1200,
          workspace: home,
        }),
      );
      const raw = JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8")) as Record<string, unknown>;
      assert.equal(JSON.stringify(raw).includes("sk-store"), true);

      const loaded = loadConfig();
      assert.equal(loaded.providers.length, 1);
      assert.equal(loaded.providers[0]?.apiKey, "sk-store");
      assert.equal(loaded.defaultProvider, "mock");
      assert.equal(loaded.allowWrite, false);
      assert.equal(loaded.allowShell, false);
      assert.equal(loaded.allowBrowser, false);
      assert.equal(loaded.browserHeadless, true);
      assert.equal(loaded.browserPath, path.resolve(home, "chrome.exe"));
      assert.equal(loaded.shellTimeoutSeconds, 1200);
      assert.equal(loaded.workspace, path.resolve(home));

      // A non-empty provider list must not be replaced by environment discovery.
      process.env.OPENAI_API_KEY = "env-openai";
      assert.equal(loadConfig().providers.length, 1);

      // An empty config picks up providers from environment variables.
      fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ providers: [] }), "utf8");
      const envLoaded = loadConfig();
      const openai = envLoaded.providers.find((provider) => provider.id === "openai");
      assert.ok(openai);
      assert.equal(resolveApiKey(openai), "env-openai");
      assert.equal(envLoaded.defaultProvider, "openai");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
