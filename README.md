# Windclaw

Windclaw is a local-first AI agent with a light web chat interface, bring-your-own-key provider support, file tools, image input, web search, and shell completions.

It runs on your machine with no runtime dependencies beyond Node.js. Provider keys, conversations, and uploaded images stay in your local Windclaw folder.

- **Providers:** OpenAI-compatible chat completions, Anthropic Messages, and Google Gemini.
- **Models:** fetch model lists from a provider or enter any custom model id.
- **Tools:** read, write, edit, list, grep, web search, and URL fetch — confined to a workspace.
- **Images:** attach images to a message, or let the `read` tool pass images from the workspace to a vision model.
- **Search:** Anthropic native web search, Gemini Google Search grounding, or a configurable fallback backend (DuckDuckGo, Tavily, Brave, SearXNG).
- **Local UI:** streaming responses, markdown, tool cards, session history, settings, and a light theme.

## Requirements

- Node.js **22.18 or newer** (Windclaw runs TypeScript directly using Node's type stripping).
- An API key for at least one provider, or a local OpenAI-compatible endpoint such as Ollama or LM Studio.

## Quick start

```bash
npm install
npm start
```

Windclaw starts at **http://127.0.0.1:4317** and opens your browser. It uses your last chosen workspace, or the current directory on first run.

To run `windclaw` from **any directory**, link the package once:

```bash
npm link
```

Then `windclaw` works like a normal global command. See [Run from any directory](#run-from-any-directory).

1. Open **Settings → Providers**.
2. Pick a preset (OpenAI, Anthropic, Gemini, OpenRouter, Groq, DeepSeek, Ollama, LM Studio, or Custom) and choose **Add provider**.
3. Enter an API key if the provider needs one, then **Fetch models**.
4. Choose a model in the top bar and start chatting.

You can also supply keys through environment variables instead of saving them:

```bash
OPENAI_API_KEY=...        ANTHROPIC_API_KEY=...
GEMINI_API_KEY=...        GOOGLE_API_KEY=...
OPENROUTER_API_KEY=...    GROQ_API_KEY=...
DEEPSEEK_API_KEY=...
```

If no providers are configured and one of these variables is set, Windclaw adds the matching provider automatically. A provider-specific variable such as `MYPROVIDER_API_KEY` is also checked for a provider whose id is `myprovider`.

## CLI

```bash
windclaw [serve] [options]       Start the local web chat UI
windclaw models [provider]       Fetch and cache models for one or all providers
windclaw providers [--plain]     List configured providers
windclaw config [--path]         Show the config location and a summary
windclaw completions [shell]     Print a completion script
windclaw help                    Show help
```

Options:

```text
-w, --workspace <dir>   Workspace the agent may read and edit
                        (default: last chosen in the web UI, else the current directory)
    --port <port>       Web server port (default: 4317)
    --host <host>       Address to bind (default: 127.0.0.1)
    --no-open           Do not open the browser
    --read-only         Disable write and edit tools for this run
    --plain             Plain output (providers)
    --path              Print only the config path (config)
-h, --help              Show help
-v, --version           Show version
```

Examples:

```bash
windclaw --workspace ../my-project
windclaw serve --port 4400 --no-open
windclaw models openai
windclaw config --path
```

When installed globally (`npm install -g .`) or linked (`npm link`), the `windclaw` command is available on your `PATH`. You can also run it through `node bin/windclaw.js`.

## Run from any directory

`npm link` creates a global command that points at this checkout, so code changes are picked up immediately:

```bash
cd /path/to/windclaw
npm link

cd /some/other/project
windclaw
```

Alternatively, install it globally:

```bash
npm install -g /path/to/windclaw
```

If no `--workspace` is passed, Windclaw remembers the last workspace chosen in the web UI. That means you can start `windclaw` from any folder and continue in the project you were last using. `--workspace <dir>` overrides the saved folder for that run only.

## Choosing a workspace

The workspace is the only folder the agent's file tools can read or edit.

- Click the folder path at the bottom of the sidebar, or open **Settings → Agent**.
- Enter an absolute path, a `~/...` path, or a path relative to the current workspace.
- Choosing **Use folder** applies the change immediately to new messages and saves it to `config.json`.
- The server refuses to switch while a response is streaming. Stop the response first.
- Invalid paths, files, and unreadable folders are rejected without changing the current workspace.

Because the workspace is saved, starting `windclaw` from another directory reopens your last project. Use `--workspace` when you want a different folder for a single run.

## Providers and models

| Kind | Endpoint style | Native web search | Vision |
| --- | --- | --- | --- |
| OpenAI-compatible | `/chat/completions` | No | Yes, configurable |
| Anthropic | `/v1/messages` | Yes (`web_search_20250305`) | Yes, configurable |
| Google Gemini | `streamGenerateContent` | Yes (Google Search grounding) | Yes, configurable |

- **Fetch models** uses the provider's model-list endpoint and filters out obvious non-chat models (embeddings, speech, image generation, and so on).
- **Custom model ids** can be entered from the model menu or the provider picker even when a list cannot be fetched.
- **Vision** can be switched off per provider. When off, the image attachment button is disabled and images returned by tools are not sent to the model.
- **Native search** is enabled per provider and only applies to Anthropic and Gemini. When native search is on, the fallback `web_search` tool is hidden for that provider.

Provider configuration is saved in `config.json`. Keys are never included in API responses sent to the browser; the UI only receives `hasKey`, `keySource`, and a short `keyHint`. Keys saved to the config file are written with permissions restricted to the current user where the platform supports it.

## Web search

Anthropic and Gemini can use their provider-native search. Other models use the fallback backend configured under **Settings → Web search**:

| Backend | Key | Notes |
| --- | --- | --- |
| DuckDuckGo | No | Best-effort HTML search. Can be rate-limited. |
| Tavily | Yes | AI-focused search API. |
| Brave Search | Yes | Requires a Brave Search subscription token. |
| SearXNG | No | Your instance's JSON search endpoint; set its URL. |
| Disabled | — | No fallback search tool. Native provider search still works. |

The fallback `web_search` tool returns titles, URLs, and snippets. `fetch_url` can then read a page as plain text. The **Test search** button in settings performs a real query with the current draft settings before you save.

## Tools and workspace safety

The agent has these tools:

- `read` — read text or images from the workspace
- `write` — create or replace a text file
- `edit` — exact string replacement, with uniqueness checks and a diff summary
- `ls` — list files and folders, skipping heavy directories
- `grep` — regex search with glob filters
- `web_search` — fallback search when configured
- `fetch_url` — fetch a public page as readable text

Safety boundaries:

- All tool paths are resolved inside the workspace. `..` traversal, absolute paths outside it, and symlink escapes are rejected.
- Files under `.git` cannot be written or edited.
- `write` and `edit` are removed entirely when file changes are disabled (`--read-only` or **Allow file changes** off).
- The server binds to `127.0.0.1` by default. Binding to `0.0.0.0` prints a warning — the server has no authentication, so only expose it on networks you trust.
- Responses include a restrictive Content Security Policy and JSON content-type checks on API writes.

Windclaw is an agent, not a sandbox. Review changes it makes to your workspace before committing them.

## Images

Attach up to six PNG, JPEG, WebP, or GIF images per message, up to 8 MB each. Images are stored under `~/.windclaw/media` and referenced in sessions by id. When a vision-capable model reads a workspace image with the `read` tool, the image is attached inline for that model.

## Local data

Windclaw uses `~/.windclaw` by default:

```text
~/.windclaw/config.json    Providers, search settings, agent preferences, last workspace
~/.windclaw/sessions/      One JSON file per conversation
~/.windclaw/media/         Uploaded and tool-attached images
```

Set `WINDCLAW_HOME` to use a different folder:

```bash
WINDCLAW_HOME=/path/to/windclaw windclaw
```

On Windows PowerShell:

```powershell
$env:WINDCLAW_HOME = "$HOME\windclaw-data"
windclaw
```

## Shell completions

Generate a completion script with `windclaw completions <shell>`.

**bash**

```bash
windclaw completions bash > ~/.local/share/bash-completion/completions/windclaw
```

**zsh**

```bash
windclaw completions zsh > "${fpath[1]}/_windclaw"
```

**fish**

```bash
windclaw completions fish > ~/.config/fish/completions/windclaw.fish
```

**PowerShell**

Add this to your `$PROFILE`:

```powershell
windclaw completions powershell | Out-String | Invoke-Expression
```

The generated completions cover commands, options, completion shells, and configured provider ids.

## Development

```bash
npm install
npm run typecheck     # tsc --noEmit
npm test              # run the test suite
npm run dev           # node --watch src/cli.ts serve --no-open
npm start             # node src/cli.ts
```

The UI is plain HTML, CSS, and ES modules in `public/`; there is no bundler. The backend is TypeScript in `src/` and runs directly under Node.

For manual UI testing without an API key, run the mock provider and point a provider at it:

```bash
node tests/fixtures/mock-provider.ts --port 4599
```

Then configure a Custom OpenAI-compatible provider with base URL `http://127.0.0.1:4599/v1`, any key, and models `mock-chat` or `mock-vision`. Prompts containing `hello` return markdown without tools; `search` exercises the fallback search tool; `slow` streams a long response for testing Stop.

## Limitations

- Node.js 22.18+ is required for native TypeScript execution.
- Provider APIs change; if a provider rejects a request, check its error message in the chat and verify the base URL and model id.
- DuckDuckGo fallback search is best-effort and may be blocked by rate limits.
- Windclaw does not include a code sandbox, approval prompts, or a diff pane. Writes are immediate inside the workspace.
- The server is designed for one local user. There is no multi-user auth or remote access hardening.

## License

MIT. See [LICENSE](LICENSE).
