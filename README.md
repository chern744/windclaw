# Windclaw

Windclaw is a local-first AI agent with a light web chat interface, bring-your-own-key provider support, file tools, image input, web search, and shell completions.

It runs on your machine with no runtime dependencies beyond Node.js. Provider keys, conversations, and uploaded images stay in your local Windclaw folder.

- **Providers:** OpenAI-compatible chat completions, Anthropic Messages, and Google Gemini.
- **Models:** fetch model lists from a provider or enter any custom model id.
- **Tools:** read, write, edit, list, grep, shell commands, web search, URL fetch, and browser automation — file tools confined to a workspace.
- **Images:** attach images to a message, or let the `read` tool pass images from the workspace to a vision model.
- **Search:** Anthropic native web search, Gemini Google Search grounding, or a configurable fallback backend (DuckDuckGo, Tavily, Brave, SearXNG).
- **Local UI:** streaming responses, markdown, tool cards, session history, settings, and a light theme. Hover any of your messages and click the revert arrow to rewind the conversation to that point, then edit and resend.

## Requirements

- Node.js **22.18 or newer** (Windclaw runs TypeScript directly using Node's type stripping).
- An API key for at least one provider, or a local OpenAI-compatible endpoint such as Ollama or LM Studio.

## Quick start

```bash
npm install
npm start
```

Windclaw starts at **http://127.0.0.1:4317**. It does not open a browser unless you pass `--open`. New chats start in your last chosen default workspace, or the current directory on first run. Each conversation then keeps its own folder, which you can change independently.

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
-w, --workspace <dir>   Default folder for new chats
                        (default: last chosen in the web UI, else the current directory)
    --port <port>       Web server port (default: 4317)
    --host <host>       Address to bind (default: 127.0.0.1)
    --open              Open the browser after the server starts
    --read-only         Disable file write, edit, and shell tools for this run
    --plain             Plain output (providers)
    --path              Print only the config path (config)
-h, --help              Show help
-v, --version           Show version
```

Examples:

```bash
windclaw --workspace ../my-project
windclaw serve --port 4400 --open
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

If no `--workspace` is passed, Windclaw remembers the last default workspace chosen in the web UI. That means you can start `windclaw` from any folder and continue in the project you were last using. `--workspace <dir>` overrides the saved default for that run only.

## Choosing a workspace

The workspace is the only folder the agent's file tools can read or edit. Each conversation stores its own workspace, so two chats can work in different folders without affecting each other.

- Click the folder path at the bottom of the sidebar to change the **current chat's** folder.
- The same dialog also holds **per-chat agent settings**: file changes, shell, browser automation, shell timeout, agent identity, and extra instructions. Values set there apply to that conversation only; **Settings → Agent** keeps the defaults for new chats.
- For a new chat, click the folder path before sending the first message to choose where that chat will work.
- Open **Settings → Agent** to change the **default workspace** used by future chats.
- Enter an absolute path, a `~/...` path, or a path relative to the current workspace.
- Invalid paths, files, and unreadable folders are rejected without changing the folder.
- The chat's folder is saved in its session file. Changing the default does not move existing chats, including a chat that is currently streaming.

Because the default workspace is saved, starting `windclaw` from another directory reopens your last project for new chats. Use `--workspace` when you want a different default for a single run.

## Steering and conversation titles

The message box stays active while the agent is responding. Sending a message then **steers** the running turn instead of starting a second one: the text is appended to the conversation at the next safe step boundary and included in the agent's next model request, so it can adjust course without being stopped and restarted. The message appears in the chat immediately.

The tool card dropdown shows each tool's input as soon as the call is generated — the shell command, file path, search query, or the tool's arguments — and keeps updating while the arguments stream, instead of staying empty until the tool finishes.

The agent can rename the conversation with the `rename_session` tool when it understands the topic. The new title appears in the sidebar and page title right away. You can still rename a chat manually from the conversation list.

When no response is running, the **Compact** key next to the context meter summarizes the older messages immediately instead of waiting for the automatic threshold. The compaction streams into the chat and the full history stays on disk.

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
- **DeepSeek via the Anthropic API** works with either `https://api.deepseek.com`, `https://api.deepseek.com/v1`, or `https://api.deepseek.com/anthropic` as the base URL; Windclaw routes Messages requests to `/anthropic/v1/messages` and lists models from DeepSeek's OpenAI-compatible endpoint.

### Reasoning and thought chains

When a provider returns reasoning or thinking content, Windclaw shows it in a collapsed **Thought process** panel above the answer. Click the panel to show or hide the reasoning.

Reasoning is preserved across tool calls where the provider requires it:

- DeepSeek thinking-mode turns replay `reasoning_content` on follow-up requests. This is required for multi-step tool use and is what prevents a turn from stopping after the first tool call.
- Anthropic thinking signatures and Gemini thought signatures are preserved when present so follow-up turns remain valid.

Reasoning is stored in the session file along with the conversation. Conversations started before this handling was added do not have the earlier reasoning state stored; start a new chat if a DeepSeek tool-call conversation stops on its second request.

## Long conversations and context compaction

The full conversation stays in the session file, but only what fits the model's context window is sent with each request.

The model picker sits under the message box, next to a `ctx used / window` readout based on the last request's prompt tokens. It turns amber near the limit and red when the context is nearly full.

- **Proactive:** when the model's context window is known (from a fetched model list, for example), older messages are summarized before the request gets close to the limit.
- **Recovery:** if a provider rejects a request because the prompt is too long, Windclaw reads the limit from the error, summarizes older messages, and retries the same step once. This works even when the model does not report its context window.
- The newest user turn and the recent tool calls stay verbatim, so the agent keeps working on the current task. Older turns are replaced with a dense summary that preserves goals, decisions, file paths, commands, errors, and unfinished work.
- Summaries carry forward: each later compaction folds the previous summary into the new one.
- The UI keeps the complete history. A **Context compacted** divider marks where the summary starts; click it to read the summary.

Compaction uses the same provider and model as the conversation, in the background. Stop still cancels it.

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
- `send_file` — hand the user a file from the workspace: it shows up as a download card in the response (and in a QQ chat the file itself is uploaded and sent to the chat)
- `ask_user` — ask a clarifying question mid-turn; the answer appears inline in the chat and the agent continues with it
- `ls` — list files and folders, skipping heavy directories
- `grep` — regex search with glob filters
- `shell` — run a non-interactive terminal command in the workspace; set `background: true` for long jobs
- `shell_status` — read status, new output, and the exit code of a background job
- `shell_stop` — stop a background job and its child processes
- `browser_navigate` — open a URL in the agent's browser and read what is on the page
- `browser_snapshot` — the current page as numbered element refs plus text
- `browser_click` / `browser_type` / `browser_key` — operate the page by ref
- `browser_screenshot` — capture the page as an image
- `browser_evaluate` — run JavaScript in the page
- `web_search` — fallback search when configured
- `fetch_url` — fetch a public page as readable text

Safety boundaries:

- All file-tool paths are resolved inside the workspace. `..` traversal, absolute paths outside it, and symlink escapes are rejected.
- Files under `.git` cannot be written or edited.
- `write` and `edit` are removed entirely when file changes are disabled (`--read-only` or **Allow file changes** off).
- `send_file` only reads: it stays available in read-only chats. It copies the file (up to 50 MB) into `~/.windclaw/files` under a content hash, so the download card in a conversation keeps working even if the workspace file moves or is deleted later; sending the same file again reuses that copy. The file is served from `/api/files/…` as a plain `attachment`, never rendered inline — an HTML or SVG artifact cannot run script on the app's origin. Asking for a file outside the workspace goes through the same approval gate as the other file tools.
- `shell` is removed when shell commands are disabled or the server is running with `--read-only`. Commands are non-interactive, ignore stdin, cap output, and have their process tree terminated when stopped. On Windows commands run in `cmd.exe`; macOS and Linux use the user's shell.
- The shell timeout defaults to **600 seconds (10 minutes)** and can be set from 10 seconds to 3600 seconds in **Settings → Agent**. The agent may set a per-command timeout up to 3600 seconds.
- Background commands (`background: true`) have **no timeout** and keep running between turns, which is the right choice for renders, large builds, and servers. `shell_status` returns new output, status, and exit code; use `waitSeconds` (up to 120) to wait for completion. `shell_stop` terminates the process tree. Jobs are scoped to the chat's workspace, live in memory until the server exits, and are stopped when Windclaw shuts down.
- Shell commands are **not** path-confined like the file tools. A command can access anything your user account can access, including paths outside the workspace. Only enable shell for workspaces and prompts you trust.
- **Workspace elevation** works in both surfaces: when the agent needs a folder outside its workspace (a file path, or a shell command naming one) it asks instead of failing — inline Approve/Deny cards in the web chat, `/approve`//`/deny` from the QQ owner. Approval grants the closest directory for the rest of that session; denying fails the operation. The web card shows the exact path before you decide, and the shell scan is heuristic.
- **Permission modes** control that gate without a card. **Ask me** (the default) shows the approval prompt; **Always allow** approves outside-workspace access silently; **Always deny** refuses it silently (in QQ it also closes folders approved earlier in the session). Set a default in **Settings → Agent**; each chat can override it in its chat settings.
- Browser tools are removed when **Allow browser automation** is off or the server runs with `--read-only`. They drive a Chromium browser found on the machine (Edge by default on Windows) over its DevTools Protocol — no runtime dependency. The window is visible by default (**Settings → Agent** can run it headless), all chats share it, and its profile lives in the Windclaw folder so sign-ins persist between runs. The agent can use any site you are signed in to and submit forms with trusted input events, so treat browser tools with the same trust as shell. **Settings → Agent → Browser executable** points the agent at a specific Chrome, Edge, Brave, or Chromium binary without changing your system default browser; `WINDCLAW_BROWSER_PATH` is the environment-variable equivalent when no path is saved. `WINDCLAW_BROWSER_ARGS` appends launch flags — for example `--no-sandbox --disable-gpu` where Chromium's sandbox cannot run.
- **Android / Termux:** the core app runs natively under Termux's Node (`pkg install nodejs`; keep the workspace in Termux home, not on shared storage). For the browser tools, install a Chromium build such as `chromium` from the tur repository, turn on **Run browser headless**, and start Windclaw with `WINDCLAW_BROWSER_ARGS="--no-sandbox --disable-gpu"` — Android kernels do not provide the namespaces Chromium's sandbox needs, so headless alone is not enough. Firefox does not work (the tools speak Chromium's DevTools Protocol). This combination is expected to work but is not part of the test matrix; inside a `proot-distro` the same variables apply to a Debian chromium.
- The server binds to `127.0.0.1` by default. Binding to `0.0.0.0` prints a warning — the server has no authentication, so only expose it on networks you trust.
- Responses include a restrictive Content Security Policy and JSON content-type checks on API writes.

Windclaw is an agent, not a sandbox. Shell commands and file edits can affect your machine. Review commands and changes before relying on them.

## QQ bot

Windclaw can connect to a bot on the QQ open platform (q.qq.com) so the agent can be driven from QQ itself. Set it up under **Settings → QQ bot**:

1. Paste your bot's **App ID** and **App Secret** and turn on **Connect the bot**. Windclaw fetches access tokens and connects to the official WebSocket gateway while it runs.
2. Paste your **owner openid** — the only user allowed to decide access requests. Until it is set, every sender's openid is printed in the server console (and the bot hints at it once in private chat), so you can copy it into the field.
3. Message the bot: an **@mention in a group** or a **private message** starts a turn on the default provider/model. Each QQ chat maps to its own agent session (persisted across restarts), and that session's history is the context QQ's gateway does not provide. Sessions show up in the web sidebar too. The agent's reply goes out as a QQ **Markdown** message (`msg_type: 2`, supported for group and C2C chats: headings, bold/italic/strikethrough, lists, quotes, links, public-URL images — no tables or HTML), and a **blank line starts a new QQ message**; the agent is told this, so it can send several messages in a row and keep lists or quotes together in one block. Blocks longer than one QQ message are split at line boundaries. If QQ rejects markdown (no permission, old client — a business `code` on HTTP 200), the same text is sent as plain text (`msg_type: 0`); system notices (approval prompts, `ask_user`) are always plain text in one message. In a group the agent can **@mention a member** by writing `@user1`, `@user2` … (the numbers from the `[from QQ user N]` labels): that is sent as QQ's real mention tag `<qqbot-at-user id="{member_openid}" />` in the markdown message, and the plain-text fallback says `@Name` instead. Every QQ turn opens with a one-line reminder of the **`<silent>` key**: answering `<silent>` alone ends the turn without sending anything to QQ. The key is on by default and each chat can turn it off in its **Chat settings** (unticking "Let the agent stay silent with `<silent>`"). The agent can also **send a file**: when it calls `send_file`, the file is uploaded to QQ (its chunked `upload_prepare` → part `PUT` → `upload_part_finish` → `/files` flow, `file_type: 4`) and posted to the chat as a QQ file message (`msg_type: 7`) with its own `msg_seq`, before the agent's text reply. If QQ refuses the upload (size, daily file quota, no permission) the tool result says so and the agent can explain instead; the download card stays in the conversation in the web sidebar. Files are capped at 50 MB by the tool; QQ's own hard limit is 200 MB per file and a daily per-bot quota applies.
4. Group messages without an @mention are kept as context: the next @mention receives a `[History messages]` block covering everything said since the previous mention. `GROUP_AT_MESSAGE_CREATE` is only delivered for @-messages, so it always starts a turn even when QQ strips the mention marker; ordinary chatter arrives as `GROUP_MESSAGE_CREATE` (the bot needs the platform's full group-message permission for it) and is buffered instead of starting turns. Without that permission QQ delivers no unmentioned messages at all, so there is nothing to buffer. The buffer holds **Buffered history messages** per chat (Settings → QQ bot, 40 by default); once it is full the buffered messages are pushed to the agent as a turn of their own instead of waiting for a mention — the agent decides whether to answer or stay `<silent>`, and a turn already running defers the push to the next message. Buffered messages keep their images and files: images from the buffered messages are attached to the next mention's turn (up to six, newest first), forwarded chat records (聊天记录) are captured from `msg_elements` rather than dropped, and files (documents, voice, video) on the message, in its quote, or in buffered history are downloaded into `<workspace>/qq-files/` so the agent can read them — the turn notes carry the workspace-relative path as `(file name (type) saved to qq-files/name)`, up to six files of 20 MB per turn, never overwriting an existing file. Quoting a message saved earlier points the agent back at its file path. Voice messages are transcribed rather than saved: QQ usually ships its own ASR result (`asr_refer_text`), which is used as-is, and when it does not the clip (QQ's WAV conversion) goes to the provider set under **Settings → QQ bot → Voice transcription provider / model** — an OpenAI-compatible `/audio/transcriptions` endpoint with `whisper-1` by default, or Google Gemini. The agent sees `(voice clip.wav transcribed: …)` / `(voice voice.silk transcribed by QQ: …)`; Anthropic providers cannot transcribe audio and produce a note saying so. Every sender is labelled `[from QQ user 1 (name)]`: participants are numbered per conversation in order of first appearance and shown with their QQ nickname (the in-group name in groups), so the model never sees an openid. Only the bot's own leading @-mention is stripped: a member @-mentioning another member stays in the text as `@user 2 (name)` (the bot itself becomes `@you`), so the agent can tell who was addressed; an unknown marker becomes `@someone` instead of leaking an openid. A quoted message arrives as a `[Quoted message]` block with the original sender's label when the quote can be matched to a stored or buffered message; its images are re-attached. QQ's own emoji arrive twice — as `<faceType=…,ext="base64">` text and as the rendered picture in `attachments` — so an emoji-only message reaches the agent as its `[description]` form such as `[CPU烧了]` (or `[emoji]` when QQ sent no text), never as the raw markup and never as an image part; QQ's `<attachmentType=…,description="base64">` markup becomes its label (usually `[图片]`). A message that mixes an emoji with other text or a real picture keeps its images.

Access beyond the workspace is owner-gated:

- QQ sessions work in the default workspace. When the agent needs a folder outside it — a file path, or a shell command naming one — it asks in the chat, and the **owner** replies `/approve` or `/deny`. Approval grants that directory for the rest of that QQ session (stored in the session file).
- A shell command that names an outside path is blocked until approved; the scan is heuristic (quoted paths are kept whole, so `"C:\Program Files\App"` is approved as that folder rather than `C:\Program`), so treat the QQ-connected machine as you would any exposed agent.
- If the agent asks a clarifying question (`ask_user`), the question appears in QQ and your next message in that chat becomes the answer.

Caveats: QQ renders only its own Markdown subset (tables and HTML are not supported, and markdown messages are not streamed); replies are chunked to platform message limits; passive replies are tied to the triggering message and platform windows/quotas apply; the gateway requires an internet connection and the bot needs group-message permissions on the platform.

## Images

Attach up to six PNG, JPEG, WebP, or GIF images per message, up to 8 MB each. Images are stored under `~/.windclaw/media` and referenced in sessions by id. When a vision-capable model reads a workspace image with the `read` tool, the image is attached inline for that model.

With a provider that has a **Files API** (DeepSeek hosts, `api.deepseek.com`, are detected automatically; set `"filesApi": true` on a provider to force it for a compatible proxy), each image is uploaded once (`POST /files`, `purpose: user_data`) and every later request sends only its `file_id` — on the OpenAI-compatible API as a `{"type":"file","file_id":…}` content part, on the Anthropic-compatible one as `{"type":"image","source":{"type":"file","file_id":…}}` with the `anthropic-beta: files-api-2025-04-14` header. The ids are cached per image in `~/.windclaw/media-files.json`, so a long QQ session with dozens of pictures no longer uploads tens of megabytes per request. If an endpoint rejects a file reference, the adapter retries once with the image inline as base64; an upload failure falls back to base64 silently.

## Sent files

The `send_file` tool lets the agent deliver a file itself rather than pasting its contents into the chat. The response shows an open tool card with a download card for the file — its name and size, linked to `/api/files/<id>` — and the same cards come back when the conversation is reloaded or reopened in the web sidebar, because the tool result keeps the file reference. The bytes are read from the workspace, copied into `~/.windclaw/files` under a content hash (50 MB cap, one copy per distinct content), and served as a plain download.

In a QQ chat the file is not just displayed: the bridge uploads the copy to QQ's rich-media store and posts it to the chat as a file message before the agent's text reply, and passes QQ's answer back to the tool, so a refused upload (size, daily quota, missing permission) becomes a tool result the agent can react to. Files a QQ user sends to the bot are unrelated to this — those land in `<workspace>/qq-files/` as described under **QQ bot**.

## Local data

Windclaw uses `~/.windclaw` by default:

```text
~/.windclaw/config.json    Providers, search settings, agent preferences, default workspace
~/.windclaw/sessions/      One JSON file per conversation
~/.windclaw/media/         Uploaded and tool-attached images
~/.windclaw/files/         Files the agent sent with send_file, named by content hash
~/.windclaw/media-files.json  Provider file ids for images uploaded to a Files API
~/.windclaw/browser/       Chromium profile for the browser automation tools (logins persist here)
```

`media-files.json` maps each image to the file id its provider returned. Deleting it just means the next use of an image uploads it again.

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
npm run dev           # node --watch src/cli.ts serve
npm start             # node src/cli.ts
```

The UI is plain HTML, CSS, and ES modules in `public/`; there is no bundler. The backend is TypeScript in `src/` and runs directly under Node.

For manual UI testing without an API key, run the mock provider and point a provider at it:

```bash
node tests/fixtures/mock-provider.ts --port 4599
```

Then configure a Custom OpenAI-compatible provider with base URL `http://127.0.0.1:4599/v1`, any key, and models `mock-chat`, `mock-vision`, or `deepseek-flash`. Prompts containing `hello` return markdown without tools; `write` streams a file's content into the tool card as it is generated; `browser` makes the agent open a local test page with the browser tools; `ask` makes the agent ask you a clarifying question mid-turn; `search` exercises the fallback search tool; `shell` runs a sample terminal command; `sleep` runs a shell command that takes a few seconds; `rename` asks the agent to rename the conversation; `slow` streams a long response for testing Stop. Sending a message containing `steer-ui` while a turn is running exercises steering. The `deepseek-flash` model also emits reasoning and rejects follow-up tool requests that do not replay it, so it can test both thought panels and multi-step tool loops.

## Limitations

- Node.js 22.18+ is required for native TypeScript execution.
- Provider APIs change; if a provider rejects a request, check its error message in the chat and verify the base URL and model id.
- DuckDuckGo fallback search is best-effort and may be blocked by rate limits.
- Windclaw does not include a code sandbox, approval prompts, or a diff pane. Writes and shell commands are immediate inside the workspace, and shell commands can reach outside it.
- The server is designed for one local user. There is no multi-user auth or remote access hardening.

## License

MIT. See [LICENSE](LICENSE).
