# Changelog

## Unreleased

### Features
- **IO Intelligence (io.net) provider** — `"provider": "ionet"` with `IONET_API_KEY` in `.kern/.env` routes chat to io.net's OpenAI-compatible Chat Completions endpoint (`https://api.intelligence.io.solutions/api/v1`), selectable in `kern init` with live model discovery. Model IDs are Hugging Face-style `org/name`, such as `meta-llama/Llama-3.3-70B-Instruct`. Summaries reuse the agent's chat model; IO Intelligence serves no embeddings, so recall and semantic segments need an `embeddingModel` on another connection.

## v0.46.0 (2026-12-25)

### Features
- **Google Chat user mode & tool** ([#451](https://github.com/oguzbilgic/kern-ai/pull/451)) — adds `authorized_user` OAuth mode via Workspace Events API (`GOOGLE_CHAT_EVENTS_TOPIC`) for all-space message delivery (paired senders only in spaces), auto-renewing/reactivating subscriptions, plus a `googlechat` tool (`spaces`, `history`, `get`, `react`, `unreact`, `members`, `createSpace`, `addMember`, `upload`, `raw`).

## v0.45.0 (2026-12-15)

### Features
- **Google Chat interface** ([#449](https://github.com/oguzbilgic/kern-ai/pull/449), originally [#448](https://github.com/oguzbilgic/kern-ai/pull/448)) — outbound-only Google Chat integration via Cloud Pub/Sub pull subscriptions and Chat API service-account auth (`GOOGLE_CHAT_CREDENTIALS`, `GOOGLE_CHAT_SUBSCRIPTION`). Supports Workspace add-on and classic events, `PairingManager` DM pairing, `@mention` space replies, inbound attachments, `message` tool delivery, and retry/ack handling.

## v0.44.1 (2026-11-09)

### Improvements
- **Skill activation guidance** ([#447](https://github.com/oguzbilgic/kern-ai/pull/447)) — the `<skills>` catalog and `skill` tool description now explicitly instruct the agent to check the catalog before starting a task and activate any matching skill first.
- **Clearer step-limit and timeout notices** ([#445](https://github.com/oguzbilgic/kern-ai/pull/445)) — when a turn pauses at the step limit or idle timeout, the summary highlights what detail or decision would unblock the work and reminds you that you can reply with more context, a new direction, or `"continue"`.

## v0.44.0 (2026-10-07)

### Breaking
- **Model connections are configured in `config.json`** ([#437](https://github.com/oguzbilgic/kern-ai/issues/437)) — `provider` plus optional `baseURL`, `apiKeyEnv`, `auth: "none"`, and `api` describe the main connection. `embeddingModel`, `summaryModel`, `subAgentModel`, `mediaModel`, and `audioModel` take a model ID on that connection or an object with its own connection fields. `embeddingModel: false` turns off embedding-based memory. New `openai-compatible` provider for local servers and gateways. See [docs/config.md](docs/config.md#connections-and-model-references).
- **`OPENAI_BASE_URL` and `OLLAMA_BASE_URL` are no longer read at runtime** — they are converted into `baseURL` once (see upgrade notes below). Model IDs are opaque: a slash in `summaryModel` no longer routes it through OpenRouter. Use `{ "provider": "openrouter", "model": "..." }` for that.
- **Fresh Anthropic agents** summarize with native Anthropic (`claude-haiku-5-5`) and need an explicit `embeddingModel` on another provider for recall. Existing agents keep their old OpenRouter routes through the conversion.
- **No implicit cloud audio fallback** — an OpenRouter key alone no longer routes voice notes to Gemini for other providers. Set `audioModel` explicitly.
- **Custom servers need an explicit `embeddingModel`** — nothing is guessed about which models a local server hosts. An agent that used `OPENAI_BASE_URL` previously sent `text-embedding-3-small` and `gpt-6-luna` to that server; after conversion it summarizes with its chat model and runs without recall until you set `embeddingModel`. Ollama agents keep `nomic-embed-text`.
- **Invalid model configuration stops startup** instead of silently falling back to defaults: malformed JSON, unknown providers, wrong model-reference types, unknown fields inside model objects, or a route that cannot work (for example embeddings on Anthropic).
- **`kern init --provider ollama --api-key <URL>`** is replaced by `--base-url <URL>/v1`; `--api-key` always means a secret now.

### Upgrading existing agents
- **On the first start** Kern converts `.kern/config.json` and, if needed, `.kern/.env`. If the agent is already running under another process, stop it first; the conversion refuses to touch a live agent.
- **A backup** of the original files is written to `.kern/backups/<version>-<timestamp>-*/` (gitignored, owner-only). To roll back, stop Kern and copy the files back; see [docs/config.md](docs/config.md#migrating-from-earlier-configuration).
- **OpenRouter and Anthropic agents without a custom endpoint** are untouched apart from the `version` stamp and key order below. Models, keys, and memory all stay as they are.
- **What the conversion does** for agents that used `OPENAI_BASE_URL` or `OLLAMA_BASE_URL`: moves the URL into `baseURL`, keeps the API key the agent was already using via `apiKeyEnv`, and turns previously inferred OpenRouter summary routes into explicit objects. It writes only what Kern cannot infer, so a custom URL carries no `auth: "none"` or `api: "chat"` line and a converted agent looks like a freshly configured one. Unknown fields, comments, and other `.env` entries are preserved.
- **`config.json` gets a `version`** stamp and is rewritten with `version` and `name` first, then the model and connection fields, then the rest. An older Kern refuses to open a config stamped by a newer one. Ordinary upgrades without a pending conversion change nothing.
- **Memory is not re-embedded.** Existing vectors are kept and tagged with the current embedding model. Only changing the embedding model (or its dimensions) rebuilds vectors, and that rebuild re-embeds stored chunks across all sessions while keeping messages, summaries, segment boundaries, and indexing cursors.

### Improvements
- **Local model setup in `kern init`** — choose an OpenAI-compatible server, enter its API root, decide whether it needs a key, pick embeddings on the same or another connection, and select from models the endpoint actually reports or type an ID. Non-interactive flags: `--base-url`, `--api-key-env`, `--api`, `--embedding-model` (`off` to disable), `--summary-model`. Environment overrides: `KERN_BASE_URL`, `KERN_EMBEDDING_MODEL`, `KERN_SUMMARY_MODEL`. Startup logs the resolved endpoint and model for every role.
- **Ollama options reach the server** — `think: false` and `num_ctx` were silently dropped by the previous OpenAI client. OpenRouter, Ollama, and custom endpoints now use the OpenAI-compatible client, which passes model IDs and options through unchanged; the official client is used for api.openai.com only.
- **Embedding model identity** — the vector index remembers which model and dimensions produced it, so switching to a different model of the same size is detected. Moving the same model to another host or rotating keys does not rebuild anything.

### Fixes
- **Startup can no longer wipe vectors on a bad probe** — the embedding probe must return a real vector within a bounded request. If it fails (auth, missing model, offline, timeout, wrong dimensions), existing vectors are left alone and recall is disabled for that run; fix the connection and restart. The old guessed 1536-dimension fallback is gone.
- **Reconfiguring keeps what you did not change** — `kern init` on an existing agent preserves unrelated config fields and `.env` variables, comments, and multiline values. Updating a key or model on the same connection keeps its endpoint and auth settings; switching provider or endpoint drops the old connection's settings so credentials never leak across endpoints.
- **Embedding shrink-and-retry only on input-length rejections** — auth, missing-model, rate-limit, and connection errors are no longer retried with ever-shorter inputs.
- **Matrix DM routing for proactive messages** ([#434](https://github.com/oguzbilgic/kern-ai/issues/434)) — `message({ interface: "matrix", userId })` targeting a user MXID (`@user:server`) now resolves to a direct 1:1 chat room via `m.direct` account data or creates a private direct room (`is_direct: true`), instead of misrouting to the group room where the user paired. If `userId` is a room ID (`!room:server`) or room alias (`#room:server`), it delivers directly to that room.
- **Nostr WebSocket unhandled error on connection timeout** — subclass `ws` with a default error listener in `NostrInterface` to prevent Node process termination when `nostr-tools` calls `.close()` before a connection is fully established.

## v0.43.0

### Breaking
- **Directory-based local mode, no registry** ([#410](https://github.com/oguzbilgic/kern-ai/issues/410), [#427](https://github.com/oguzbilgic/kern-ai/pull/427)) — an agent is a directory containing `.kern/`. `~/.kern/config.json` and the `~/.kern/agents.json` migration are gone; the only configuration kern reads is `<agent>/.kern/config.json` and `<agent>/.kern/.env`. Every agent command takes `[path]` (default `.`): `kern init`, `start`, `stop`, `restart`, `run`, `status`, `logs`, `tui`, `pair [path] <code>`, `backup`. `kern start` with no argument starts the agent in the current directory instead of every registered agent. `kern list` / `kern ls` are aliases of `kern status`, which prints a single card. Multi-agent development is per directory: `kern start ~/alice/`, `kern start ~/bob/`.
- **Deprecated commands** ([#427](https://github.com/oguzbilgic/kern-ai/pull/427)) — `kern remove` (agents are directories; delete the folder), `kern install` / `kern uninstall` (systemd support returns with fleet mode), and `kern proxy` (the proxy server, `proxy.ts`, `proxy-daemon.ts`, and `KERN_PROXY_TOKEN` are deleted). Each exits 1 with `kern <cmd> has been deprecated. See CHANGELOG.md`.
- **`kern web` flags** ([#427](https://github.com/oguzbilgic/kern-ai/pull/427)) — `web_port` / `web_host` become `--port` (default 8080) and `--host` (default `0.0.0.0`) on `kern web run` and `kern web start`. `start` records `{ pid, port, host }` in `~/.kern/web.json` (replaces `web.pid`, which is still read once so an older daemon can be stopped).

### Improvements
- **Sub-agent completions route back to the conversation that spawned them** ([#422](https://github.com/oguzbilgic/kern-ai/issues/422), [#429](https://github.com/oguzbilgic/kern-ai/pull/429)) — `spawn` captures the origin of its turn and the child's result is delivered through `announce()`, exactly like background jobs: the turn is stamped with the requester's envelope, spliced into that conversation's active turn if it is still running, and the agent's reply is sent to the originating chat (Telegram, Slack, Matrix, Discord, Nostr, IRC) without the `message` tool. The synthetic `subagent` interface and `subagent:<id>` channel are gone. Because the turn now arrives under the requester's envelope, the body always starts with `[subagent:<id> done, 12s]` (previously only `failed` / `cancelled` carried a header). `subagents({ action: "status" })` and `/subagents` show the origin, and the `spawn` tool says when a reply will not reach a chat (CLI, heartbeat).
- **Dependency refresh, npm audit clean** ([#431](https://github.com/oguzbilgic/kern-ai/pull/431)) — `@ai-sdk/anthropic` 2 → 3 (the provider line that matches `ai` 6; drops the stale `provider-utils` 3 / `undici` 5 chain), `ink` 6 → 7 (removes `react-devtools-core`, `shell-quote`, `ws` 7), `unpdf` 1.6 → 1.8, `dotenv` 16 → 18 (loaded with `quiet: true` so its "injected env" line stays out of the log), `@types/better-sqlite3` 7 → 9, `@types/marked` removed (stub). Lockfile refreshed within ranges: `ai` 6.0.292, `@ai-sdk/openai` 3.0.118, `@ai-sdk/mcp` 1.0.86, `@modelcontextprotocol/sdk` 1.30.1, `@slack/bolt` 4.7.3, `grammy` 1.46, `tsx` 4.23, `react` 19.3. Web UI: `next` 16.2.2 → 16.3.6 (Server Components DoS advisory), `react` 19.3, `marked` 18.0.14. `npm audit` reports zero findings in both trees (was 20 root, 11 web). Desktop and Android untouched.
- **Runtime stream loop uses the typed AI SDK parts** ([#431](https://github.com/oguzbilgic/kern-ai/pull/431)) — dropped the `"delta" in part` / `"args" in part` version-compat guards and `as any` casts on tool results and step messages; `createModel`, `createSummaryModel`, `createAudioModel` return `LanguageModel` instead of `any`. No behaviour change.

### Fixes
- **`/restart` no longer depends on `PATH`** ([#201](https://github.com/oguzbilgic/kern-ai/issues/201), [#427](https://github.com/oguzbilgic/kern-ai/pull/427)) — replies `Restarting.` first, then spawns `kern restart <agent dir>` detached with the running `process.execPath` and the package's own entry point, passing the directory rather than the name. `kern start` likewise spawns with `process.execPath` instead of the bare word `node`.
- **Sticky port assigned on first start, never changed after** ([#427](https://github.com/oguzbilgic/kern-ai/pull/427)) — `kern init` no longer pre-assigns a port, so two agents scaffolded while nothing runs don't both get 4100; the first start picks a free one and saves it. A saved port is never changed automatically: if it is busy, the agent exits with `port :4100 is in use. Stop the process using it, or change "port" in .kern/config.json.` An agent also refuses to start when its `.kern/agent.pid` names a live process, so `kern run` on a directory whose daemon is up cannot create a duplicate.
- **`kern init` on an existing agent keeps the sticky port** ([#427](https://github.com/oguzbilgic/kern-ai/pull/427)) — reconfiguring previously rewrote `.kern/config.json` with only name, model, provider, and tool scope.
- **Upgrade hint** ([#427](https://github.com/oguzbilgic/kern-ai/pull/427)) — `kern status` in a directory without `.kern/` prints the paths an old `~/.kern/config.json` still lists, once, and suggests deleting the file.

## v0.42.0

### Features
- **`remindEvery` for background jobs** — `bash({ command, background: true, remindEvery: 600 })` announces a one-line `[job:<id> still running, 20m] <cmd>` message to the originating conversation at that interval, routed like a completion, so the agent can tail and kill jobs that have stalled or are no longer needed. Opt-in per job with no default; reminders stop when the job ends and are never sent for jobs that finish inside the grace window. Shown in `jobs({ action: "status" })` and `/jobs`.

### Improvements
- **Updated default, fallback, and secondary models** — refreshed default models and fallback lists for current frontier generations:
  - **Primary chat**: OpenRouter defaults to `google/gemini-3.8-flash`, Anthropic to `claude-opus-5-5`, OpenAI to `gpt-6-sol`. `kern init` fallback choices refreshed across all providers.
  - **Background summary**: OpenRouter defaults to `google/gemini-3.5-flash-lite`, Anthropic to `claude-haiku-5` (via OpenRouter), OpenAI to `gpt-6-luna`.
  - **Media vision digest**: OpenRouter defaults to `google/gemini-3.8-flash`, Anthropic to `claude-sonnet-5`, OpenAI to `gpt-6-luna`.
  - **Audio transcription**: OpenRouter fallback defaults to `google/gemini-3.8-flash`.

### Docker
- **Mount agent home directory at `/home/agent` with workspace at `/home/agent/workspace`** — switches container user to `agent` with home `/home/agent` and default workspace at `/home/agent/workspace`. Mounting `-v <volume>:/home/agent` persists the agent's full user environment (user-space `npm install -g` in `~/.npm-global`, `pip install` in `~/.local`, SSH keys, git configuration, and shell history) alongside its workspace, bringing Docker parity with Linux multi-tenant agent host setups.

  **New agent (init)** — auto-scaffolds `workspace/.kern/config.json` with the agent name and persists provider keys and all configured interface credentials (Telegram, Slack, Matrix, Discord, Nostr, IRC) to `.kern/.env`:
  ```bash
  docker run -d --restart=unless-stopped \
    --name bob \
    -v bob-home:/home/agent \
    -e KERN_NAME=bob \
    -e OPENROUTER_API_KEY=sk-or-... \
    -e TELEGRAM_BOT_TOKEN=123456:ABC-... \
    ghcr.io/oguzbilgic/kern-ai
  ```

  **Existing agent** — once initialized, credentials, configuration, memory, and user-installed tools live inside the volume. Recreating or upgrading requires zero environment variables:
  ```bash
  docker run -d --restart=unless-stopped \
    --name bob \
    -v bob-home:/home/agent \
    ghcr.io/oguzbilgic/kern-ai
  ```

## 0.41.0 (2026-09-22)

### Features
- **Background shell jobs with initiator-aware completion routing** ([#415](https://github.com/oguzbilgic/kern-ai/issues/415)) — `bash({ command, background: true })` starts a command detached and returns at once with a job ID and log path (`.kern/jobs/<id>/output.log`). When it finishes, its exit code and output tail arrive as a new turn stamped with the envelope of the conversation that started it, so the queue splices it into that turn if it is still active, keeps it out of other users' turns, or wakes the agent when idle — and the runtime delivers the agent's reply to the originating chat (Slack channel, Telegram chat, Matrix room, DM) without the `message` tool. New `jobs` tool (list, status, tail, kill) and `/jobs` chat command. Jobs finishing within two seconds return their output directly; running jobs are killed on shutdown.

### Improvements
- **`bash` moved into a shell plugin** (`src/plugins/shell/`) so it can own background execution and, later, auto-backgrounding. Same tool name and schema; registered only when `toolScope` is `full` and the platform is not Windows (core `pwsh` is unchanged).
- **Plugin context gains `origin()` and `announce()`** — `origin()` returns the active turn's interface, channel, platform chat ID, and user; `announce(text, origin)` enqueues a completion with that envelope and routes the reply back. Any plugin doing async work can use this; sub-agents are a candidate for a follow-up.
- **Queue messages carry the platform `chatId`** alongside the channel label, so replies can be addressed to the exact conversation.

## 0.40.2 (2026-09-22)

### Fixes
- **Slack DMs no longer leak into each other's turns** ([#413](https://github.com/oguzbilgic/kern-ai/issues/413)) — every Slack DM shared the channel label `slack-dm`, so a DM from one user arriving mid-turn was treated as a same-conversation follow-up and spliced into another user's in-flight turn, with the reply sent to the wrong DM and the sender getting no response. DMs are now labeled `slack-dm:<userId>`, isolating each user's conversation while keeping mid-turn injection for follow-ups within the same DM. DM detection also uses the event's `channel_type`, so a failed `conversations.info` lookup can no longer misclassify a DM as a channel and skip the pairing check.

## 0.40.1 (2026-09-20)

### Fixes
- **Recall session indexing concurrency serialization** ([#404](https://github.com/oguzbilgic/kern-ai/issues/404)) — serializes concurrent `RecallIndex.indexSession()` calls per session so startup background backfill and `onTurnFinish` triggers do not run overlapping embedding jobs, preventing duplicate chunk embeddings and reducing peak heap pressure on active sessions.

### Improvements
- **npm: automated test and build workflows in GitHub Actions** ([#390](https://github.com/oguzbilgic/kern-ai/issues/390)) — runs `npm test` and server/web builds across all pull requests and pushes to `master`, automatically preventing test regressions and broken builds.
- **Code organization: relocate session importers and segment tools** ([#400](https://github.com/oguzbilgic/kern-ai/pull/400)) — moves `import-opencode.ts` and `import-openclaw-lcm.ts` from root `src/` to `src/scripts/`, and moves `segment-health.ts` and `segment-prune.ts` into `src/plugins/recall/` alongside other memory health and repair modules.

## 0.40.0 (2026-09-20)

### Features
- **Activity narration and `/wyd` (and `!wyd`) chat command** ([#386](https://github.com/oguzbilgic/kern-ai/issues/386), [#388](https://github.com/oguzbilgic/kern-ai/issues/388)) — real-time progress narration across runtime events and interactive commands. When an agent reaches a step limit or idle timeout, it uses the summary model to emit a concise 1–2 sentence narrative (rendered as a blockquote) of what was achieved and what was in flight, instead of generic boilerplate. The `/wyd` (or `!wyd`) chat command allows operators to check what an agent is working on in real time (or confirms it is idle).
- **Chat commands: unified in-chat commands with bang (`!`) and slash (`/`) prefixes** ([#369](https://github.com/oguzbilgic/kern-ai/pull/369), [#376](https://github.com/oguzbilgic/kern-ai/issues/376), [#393](https://github.com/oguzbilgic/kern-ai/issues/393)) — renames "slash commands" to **Chat Commands**, supporting both `!` and `/` prefixes interchangeably (`!status` or `/status`, `!help` or `/help`). The `!` prefix avoids client-side interception in chat apps like Matrix, Slack, and Discord.
- **`/plugins` (and `!plugins`) chat command** — inspect status, registered tools, routes, and active configuration across all loaded plugins (MCP, Skills, Dashboards, Sub-agents, Recall, Media, and interfaces) in a structured view.
- **`recall-repair` script** ([#384](https://github.com/oguzbilgic/kern-ai/pull/384), [#385](https://github.com/oguzbilgic/kern-ai/pull/385)) — recovery script for recall vector indexes with orphaned chunks (`kern scripts recall-repair <recall.db>`). Pure SQLite (zero LLM calls, zero API credentials). Prunes orphaned chunks and rewinds the index scan cursor so the agent's native background indexer cleanly re-indexes missing messages on next start or turn. Dry-run by default; zero-op when index is already healthy (0 changes, 0 writes).
- **`recall-health` script and chat command** ([#370](https://github.com/oguzbilgic/kern-ai/pull/370), [#371](https://github.com/oguzbilgic/kern-ai/pull/371), [#392](https://github.com/oguzbilgic/kern-ai/pull/392)) — diagnostic tool for `recall.db`. Checks message lag, chunk size distribution, batch blockers, surrogate pair integrity, vector table sync, and stalled pipeline blockers with an itemized 0–100 health score. Accessible live via chat command (`/recall-health` or `!recall-health`) or as an offline script (`kern scripts recall-health <recall.db>`).
- **`segment-health` chat command** ([#371](https://github.com/oguzbilgic/kern-ai/pull/371)) — live chat command (`/segment-health` or `!segment-health`) to inspect the semantic summary tree directly from chat, reporting levels, overlaps, gaps, and injection token waste.

### Improvements
- **Code block syntax highlighting on Telegram and clean rendering on Slack** — Telegram HTML formatting preserves language tags (`<pre><code class="language-yaml">`) so Telegram clients highlight code syntax, while Slack markdown formatting strips language tags from code fences to prevent them from displaying as literal text lines.
- **Clean YAML code block formatting for chat commands** ([#368](https://github.com/oguzbilgic/kern-ai/pull/368)) — chat command responses (`!status`, `!plugins`, `!help`, `!skills`, `!subagents`, `!mcp`) are formatted in clean ````yaml` code blocks for consistent alignment and syntax highlighting across chat interfaces.
- **ANSI color and style rendering across chat interfaces** ([#372](https://github.com/oguzbilgic/kern-ai/pull/372)) — health reports and code fences render with Catppuccin ANSI colors in terminals, Discord (````ansi`), and Matrix (styled HTML), while raw escapes are automatically stripped on channels without color support.
- **Documentation split by execution surface** ([#376](https://github.com/oguzbilgic/kern-ai/issues/376), [#393](https://github.com/oguzbilgic/kern-ai/issues/393)) — splits monolithic `commands.md` into dedicated `docs/cli.md` (terminal commands), `docs/chat-commands.md` (in-chat interactive commands), and `docs/scripts.md` (offline database tools).

### Fixes
- **Recall embedding resilience and dimension rebuild re-vectorization** ([#315](https://github.com/oguzbilgic/kern-ai/issues/315), [#333](https://github.com/oguzbilgic/kern-ai/issues/333), [#381](https://github.com/oguzbilgic/kern-ai/pull/381)) — prevents embedding stalls on oversized chunks via 8k-char capping with shrink-and-retry fallback, and re-vectorizes existing chunks into `vec_chunks` when dimension changes drop the vector index.

## 0.39.0 (2026-09-17)

### Fixes
- **Conversation summaries no longer duplicate or overlap** ([#364](https://github.com/oguzbilgic/kern-ai/issues/364)). Switching providers (e.g. OpenRouter ↔ Ollama) changed the embedding dimension, which reset the segmentation cursor and re-summarized the whole session alongside the existing summaries. Agents then received both copies in their context — up to 40–85% redundant summary tokens on affected agents, enough to overflow small local context windows. Now: an embedding change only rebuilds the vector index; new segments that overlap existing coverage are rejected (logged); higher-level summaries are built only from adjacent segments, so a late straggler can no longer produce a parent spanning months of history; and anything still overlapping in an older DB is deduplicated before injection (logged). Run `kern scripts segment-health` to check an agent, `segment-prune` to clean up existing overlaps.

### Improvements
- **`kern scripts segment-health <recall.db>`** — read-only analyzer for the semantic summary tree. Per level: segment counts, orphans, stragglers, overlaps (with shadowed and 1-msg fencepost overlaps classified separately), gaps, coverage, and redundant tokens. Lists overlaps/gaps/stragglers/parent-child inconsistencies (truncated at `--limit`, default 10), then simulates the agent's actual `composeHistory()` selection with its real budget to report injected tokens and % waste from overlapping summaries. Health score with a printed breakdown. `--json` for snapshots. Motivated by finding 1,938 overlapping segments on one agent and 42% redundant summary tokens on another; the fix comes separately.
- **`kern scripts segment-prune <recall.db>`** ([#365](https://github.com/oguzbilgic/kern-ai/issues/365)) — deterministic recovery for summary trees with overlapping segments. Per level, bottom-up: validate parents against their surviving children (delete on a hole or range mismatch, detach the children), then pick the min-cost chain of segments covering the level (L0: gaps outrank overlaps; L1+: overlaps outrank gaps; ties → summarized, has parent, oldest) and delete everything off the chain. Pure selection, zero LLM calls; upper levels regrow via the normal rollup. Dry-run by default, `--apply` writes in one transaction after copying `recall.db` aside. Prints the plan grouped by reason plus before/after health. On six fleet DBs: 3→90, 21→100, 45→90, 77→90, 98→100, 100→100, zero overlaps left.
- **`selectHistorySegments()`** — the selection step of `composeHistory()` extracted as a pure exported function so offline tools reproduce injection exactly. No behavior change.

## 0.38.0 (2026-09-16)

### Features
- **Matrix voice replies and MSC3245 audio messaging** — replies to voice messages with synthesized speech voice notes (`m.audio`) using the speech synthesis pipeline (`synthesizeSpeech`), matching Telegram and Slack behavior. Voice notes are uploaded via Matrix media endpoints (`/_matrix/media/v3/upload`) and tagged with `org.matrix.msc3245.voice` so Matrix clients render inline waveform audio players.

### Improvements
- **Unwrap `<p>` tags inside `<li>` in Matrix HTML formatting** ([#361](https://github.com/oguzbilgic/kern-ai/pull/361)) — in CommonMark/GFM loose lists (where list items contain nested lists or blank lines), `marked` wraps the item text in `<p>...</p>`. In Matrix clients like Cinny and Element, `<p>` is a block element that introduces a line break immediately after the list item number (rendering `1.` on one line and the text on the next). Stripping leading `<p>` tags directly inside `<li>` keeps list numbering and text on the same line.
- **MSC3916 authenticated media download support for Matrix** — added modern Matrix authenticated media endpoints (`/_matrix/client/v1/media/download/...`) to `MatrixInterface.downloadMediaAttachment`, with automatic fallback to standard and legacy routes. Fixes inbound voice notes, photos, and file attachments failing to download on modern homeservers like Conduit.
- **Native glob implementation and zero-dependency file matching** ([#360](https://github.com/oguzbilgic/kern-ai/pull/360)) — replaced external `glob` package in `globTool` with Node.js built-in `node:fs/promises` `glob`. Eliminates the deprecated `glob@11` warning, drops 7 transitive npm packages, and sets `engines.node` to `>=22`.
- **Bump `better-sqlite3` to 13.0.3** ([#360](https://github.com/oguzbilgic/kern-ai/pull/360)) — upgraded `better-sqlite3` to v13 (migrated upstream to Node-API), removing the deprecated `prebuild-install` transitive dependency and providing cleaner cross-platform prebuilt binaries.

## 0.37.1 (2026-09-15)

### Improvements
- **Per-step message delivery for Matrix and Discord** — instead of waiting silently until a multi-step turn finishes, intermediate assistant messages emitted before tool calls are now sent immediately to Matrix rooms and Discord channels. Gives users immediate feedback during long turns with multiple tools, while keeping typing indicators active and delivering the final response upon turn completion.

## 0.37.0 (2026-09-14)

### Features
- **Matrix inspection and interaction tool (`matrix`)** ([#356](https://github.com/oguzbilgic/kern-ai/pull/356)) — built-in plugin that allows the agent to inspect and interact with Matrix: read room message history (`history`), add emoji reactions (`react`), list joined rooms with names and topics (`rooms`), create channels and direct chats (`createRoom`), invite users or agents (`invite`), pin and unpin interactive iframe dashboard widgets in rooms (`widget`), inspect and update room state events (`state`), and execute arbitrary Matrix Client-Server REST API requests (`raw`).
- **Matrix inbound media attachment support** ([#353](https://github.com/oguzbilgic/kern-ai/pull/353)) — support for inbound images (`m.image`), files/documents (`m.file`), audio (`m.audio`), and video (`m.video`) uploaded by users in Matrix rooms and direct chats. Attachments are downloaded from the homeserver via Matrix media download endpoints and fed directly into the runtime's media pipeline for vision analysis, pre-digest summaries, and tool access.
- **Discord inspection and interaction tool (`discord`)** ([#349](https://github.com/oguzbilgic/kern-ai/pull/349)) — built-in plugin that allows the agent to inspect and interact with Discord: read channel or DM history (`history`), add emoji reactions (`react`), inspect pinned messages (`pins`), fetch user profiles (`user`), and execute arbitrary Discord REST API calls (`raw`).
- **Telegram inspection and interaction tool (`telegram`)** ([#350](https://github.com/oguzbilgic/kern-ai/pull/350)) — built-in plugin that allows the agent to inspect and manage Telegram groups, channels, and chats: fetch chat details (`chat`), inspect chat administrators (`admins`), check member status (`member`), pin and unpin messages (`pin`, `unpin`), set emoji reactions (`react`), and execute arbitrary Telegram Bot API methods (`raw`).
- **OpenRouter inspection tool (`openrouter`)** ([#350](https://github.com/oguzbilgic/kern-ai/pull/350)) — built-in plugin that allows the agent to inspect its own OpenRouter API key limits, daily/weekly/monthly credit usage, and rate limits (`key`), search available models by query and category with pricing per million tokens and context lengths (`models`), and query detailed token generation stats and cost for specific generation IDs (`generation`).

### Improvements
- **Strip ANSI escape codes from tool outputs** ([#358](https://github.com/oguzbilgic/kern-ai/pull/358)) — removes terminal control and color sequences (`\x1b[...]`) from tool results in runtime step persistence and event streams, controlled by a new `stripAnsi` config setting (boolean, default `true`). Prevents provider JSON serialization recursion limits (such as Google Gemini HTTP 400 "Max recursion depth reached in array" errors caused by dense bracketed ANSI color codes) and saves context token budget.
- **Switch Matrix markdown parser to `marked` for full GFM support** ([#356](https://github.com/oguzbilgic/kern-ai/pull/356)) — replaces manual regex markdown parsing in `mdToMatrixHtml` with `marked`. Resolves nested and ordered list formatting issues, supports full GFM tables with alignment, blockquotes, syntax-highlighted code blocks, and compliant HTML output without regex edge cases.
- **Matrix table rendering support in `mdToMatrixHtml`** ([#355](https://github.com/oguzbilgic/kern-ai/pull/355)) — markdown tables (`| col | col |`) with header alignments (`:---`, `:---:`, `---:`) are now parsed and converted into semantic HTML tables (`<table>`, `<tr>`, `<th>`, `<td>`), with inline formatting (bold, italic, links, code) rendered inside cells for Matrix clients.
- **Clean up redundant line breaks around Matrix block elements** ([#354](https://github.com/oguzbilgic/kern-ai/pull/354)) — strips unnecessary `<br />` tags immediately preceding and following block-level elements (`<h1>`-`<h6>`, `<ul>`, `<ol>`, `<pre>`, `<blockquote>`, `<hr>`, `<table>`) in `mdToMatrixHtml`. In Matrix clients like Element and Cinny, block tags have native margins; stripping the surrounding line breaks eliminates excessive vertical whitespace between paragraphs and headers.
- **Matrix typing indicator refresh interval** ([#352](https://github.com/oguzbilgic/kern-ai/pull/352)) — reduced Matrix typing notification refresh interval to 3s (down from 20s). Matrix clients like Cinny hardcode a 5-second client-side typing indicator timeout; refreshing every 3s prevents the typing bubble from flickering or disappearing during multi-step tool calls and longer responses.
- **Matrix markdown to HTML formatting (`org.matrix.custom.html`)** ([#351](https://github.com/oguzbilgic/kern-ai/pull/351)) — Matrix messages now format markdown text into compliant HTML with `formatted_body`, enabling rich rendering for headers, code blocks with language tags, inline code, bold/italic, blockquotes, unordered lists, links, and strikethroughs across Matrix web and desktop clients like Cinny and Element. Plain text `body` is preserved for terminal/bridge clients.

## 0.36.0 (2026-09-10)

### Features
- **Slack inspection and interaction tool (`slack`)** ([#343](https://github.com/oguzbilgic/kern-ai/pull/343)) — built-in plugin that allows the agent to inspect Slack workspaces on-demand without sending unsolicited messages: read channel history (`history`), read thread replies (`thread`), list public and private channels (`channels`), look up user profiles (`user`), list pinned messages (`pins`), view channel bookmarks (`bookmarks`), and add emoji reactions (`react`).

### Improvements
- **Surface turn and provider errors across interfaces** ([#344](https://github.com/oguzbilgic/kern-ai/issues/344), [#347](https://github.com/oguzbilgic/kern-ai/pull/347)) — unwraps provider error chains (JSON `responseBody`, `cause`, HTTP status codes) so rate limits (429), billing issues (402), authentication failures (401), and upstream errors surface with their real API messages instead of generic `"Provider returned error"`. Interfaces (Telegram, Discord, Matrix, Nostr) now notify users with formatted error messages (`⚠️ Rate limit hit (429): ...`) instead of silently dropping turns or sending generic placeholders.
- **Retry on `EADDRINUSE` during server boot and restarts** ([#348](https://github.com/oguzbilgic/kern-ai/pull/348)) — handles socket bind collisions during fast process restarts where the previous process has not yet released the port. `AgentServer.start()` now retries binding with backoff (up to 10 attempts, 500ms intervals) before failing, preventing unhandled crash events during agent reboots.
- **Extract IRC tool to plugin (`src/plugins/irc/`)** ([#346](https://github.com/oguzbilgic/kern-ai/pull/346)) — moves IRC management and inspection tool (`irc`) out of core runtime tools into a modular plugin, keeping core tool definitions, scopes, and context assembly clean.

## 0.35.0 (2026-09-10)

### Features
- **Your agent is on Discord** ([#337](https://github.com/oguzbilgic/kern-ai/pull/337), [#339](https://github.com/oguzbilgic/kern-ai/pull/339), [#342](https://github.com/oguzbilgic/kern-ai/pull/342)) — connect your agent directly to Discord via bot gateway. Add `DISCORD_TOKEN` to `.kern/.env` to enable. Supports pairing-gated Direct Messages (sent cleanly without reply headers), server/guild channels with @mention gating (replying to the trigger message), automatic message chunking for Discord's 2,000-character limit, typing indicators, media attachment ingestion (up to 25 MB), resilient connection retry loops with backoff, and proactive messaging via `message` tool.

### Fixes
- **Surface step-limit notifications instead of silently dropping turns** ([#341](https://github.com/oguzbilgic/kern-ai/pull/341)) — turns that reach `maxSteps` (30) now append an explicit `⏳ Reached step limit (30 steps). Reply "continue" to proceed.` notice. If the model emitted 0 text on the step limit, a clear message is delivered and persisted instead of being silently treated as `NO_REPLY` and deleting placeholders on chat interfaces.
- **Stop background summarization from getting stuck in an infinite loop** ([#338](https://github.com/oguzbilgic/kern-ai/pull/338)) — under certain conditions when rolling up older conversation segments into higher-level summaries, already-summarized segments could fail to link to their parent summary. The background process would continuously re-summarize the exact same conversation window every few seconds, burning API tokens and driving unexpected spend. Rollup now detects existing parent summaries immediately, linking child segments and stopping the loop.

## 0.34.1 (2026-09-09)

### Improvements
- **Cheaper and faster background memory summaries** ([#331](https://github.com/oguzbilgic/kern-ai/pull/331)) — OpenRouter default `summaryModel` is now `google/gemini-2.5-flash-lite` (previously `openai/gpt-4.1-mini`). Drops recurring background segment summarization cost by ~75% ($0.10 / $0.40 per 1M tokens vs $0.40 / $1.60) with near-instant throughput and reliable structured bullet summaries.

## 0.34.0 (2026-09-08)

### Features
- **Your agent is on IRC** ([#329](https://github.com/oguzbilgic/kern-ai/pull/329)) — chat with your agent from any IRC client or self-hosted server. Point `IRC_URL` at your network (`ircs://myagent:pass@irc.example.com:6697/#homelab`) and the agent joins, registers with NickServ, and listens. Private messages use pairing like Telegram; shared channels stay open with leading mentions stripped automatically so multiple agents can collaborate.
- **Your agent is on Nostr** ([#328](https://github.com/oguzbilgic/kern-ai/pull/328)) — direct-message your agent from any Nostr client using encrypted DMs. Give it `NOSTR_NSEC` and it listens across public relays with automatic deduplication, gift-wrap encryption (NIP-17 / NIP-44), and no servers to maintain.
- **Autonomous IRC management** ([#330](https://github.com/oguzbilgic/kern-ai/pull/330)) — a built-in `irc` tool and bundled `irc-setup` skill let the agent probe IRC servers, register accounts with NickServ, configure its own URL, and send IRC protocol commands (`send`) on the fly (joining/parting channels, NickServ authentication, WHOIS, NAMES, TOPIC, MODE) with responses captured and returned directly to the model.
- **Self-provisioning Nostr identity** ([#328](https://github.com/oguzbilgic/kern-ai/pull/328)) — with the bundled `nostr-setup` skill, the agent generates its own keypair, secures its `nsec`, and shares its `npub` for instant pairing.

### Behaviour Changes
- **Quiet in shared rooms** — agents in group chats and channels (Slack, Matrix, IRC) now follow strict room etiquette: they follow ongoing conversation context, speak only when addressed or actively needed, exit promptly with `NO_REPLY` when finished, and never get caught in infinite reply loops with other bots.

## 0.33.1 (2026-08-31)

### Fixes
- **`summaryModel` can now offload summaries from local-model agents** — on `ollama` and `openai` agents, a namespaced `summaryModel` ID (e.g. `openai/gpt-4.1-mini`) routes via OpenRouter when `OPENROUTER_API_KEY` is set. Previously the ID was sent to the agent's own provider, so an Ollama agent couldn't point summaries at a cloud model at all — background summarization competed with chat for the single local GPU slot, starving both. Ollama `hf.co/...` IDs still route locally.

## 0.33.0 (2026-08-21)

### Features
- **Your agent can hear** ([#297](https://github.com/oguzbilgic/kern-ai/issues/297), [#304](https://github.com/oguzbilgic/kern-ai/pull/304)) — voice messages and audio files are now first-class media, parallel to images. Send a Telegram voice note and the agent just understands it: audio is auto-transcribed at ingest (cached like image descriptions), no tool call needed. A new `audio(file, prompt?)` tool transcribes or answers questions about any audio file on disk — sub-agents get it too. Works out of the box on OpenRouter (`google/gemini-3.7-flash` accepts ogg/opus natively, no ffmpeg); agents on other providers fall back through OpenRouter automatically. Override with the new `audioModel` config field.
- **Your agent can speak** ([#323](https://github.com/oguzbilgic/kern-ai/pull/323)) — voice note in, voice note out. When you send a voice message, the reply comes back as voice too: a real voice note on Telegram, a playable audio clip on Slack (needs the `files:write` scope). Text messages still get text replies. Works with your existing setup — no new config — and degrades gracefully to text if synthesis fails.

## 0.32.5 (2026-08-19)

### Fixes
- **One long message could freeze segmentation permanently** ([#320](https://github.com/oguzbilgic/kern-ai/issues/320)) — text from multi-part messages (any tool call, any attachment) was never length-capped, so one long message pushed its embedding window past the 8192-token limit, 400ing the whole batch before `segment_state` advanced — the same messages retried forever, no new summaries, and no trimming either under the 0.32.3 clamp. Boundary-detection text is now capped, and a rejected batch is retried value-by-value with shrinking input, so a pathological window degrades instead of stalling the index.

## 0.32.4 (2026-08-18)

### Fixes
- **Multi-line skill descriptions showed up as `>-`** ([#318](https://github.com/oguzbilgic/kern-ai/issues/318)) — skill frontmatter written with a YAML block scalar (`>`, `>-`, `|`, `|-`) parsed the indicator as the description and dropped the text, leaving the catalog with no trigger info for the model. Block scalars are now parsed properly.

## 0.32.3 (2026-08-11)

### Fixes
- **Turns that hit the step limit now end with a message instead of silence** ([#310](https://github.com/oguzbilgic/kern-ai/issues/310)) — when a turn reaches `maxSteps`, the final step is forced to be text-only (`prepareStep` disables tools and nudges the model to wrap up), so the user always gets a closing message instead of the turn dying on a tool result with nothing sent.
- **Context trimming can no longer drop messages before they're summarized** ([#311](https://github.com/oguzbilgic/kern-ai/issues/311)) — the trim boundary is clamped to summarizer coverage (last L0 segment end). Previously a heavy turn could be trimmed out of the raw window before its summary existed, making the agent forget work it finished seconds earlier; now unsummarized messages stay in the raw window even if the token budget is temporarily overshot.

## 0.32.2 (2026-08-11)

### Fixes
- **Turn timeout is now idle-based and actually aborts the stream** — the 5-minute turn timeout was wall-clock: long productive turns (many tool calls) died mid-work while the abandoned LLM stream kept running as a zombie, burning tokens on work that was thrown away. The timer now resets on every stream event, so only turns with no activity for 5 minutes are killed — and the kill aborts the underlying stream via `AbortSignal` instead of leaving it running.

## 0.32.1 (2026-07-28)

### Fixes
- **`.kern/.env` overrides inherited environment variables** ([#306](https://github.com/oguzbilgic/kern-ai/pull/306)) — an agent spawned from a shell (or another agent) with provider keys exported silently inherited them instead of using its own `.env`. The agent's `.kern/.env` is now authoritative — don't set the same variable in both.
- **`kern-media://` URIs leaking to the provider** ([#307](https://github.com/oguzbilgic/kern-ai/pull/307)) — a failed media resolution sent the raw URI to the provider, which rejects the scheme — permanently, since session history never changes. Failures now degrade to text placeholders, and a final strip pass guarantees no raw URI reaches the provider.
- **Session write amplification** ([#305](https://github.com/oguzbilgic/kern-ai/pull/305)) — every step rewrote the entire session `.jsonl`, so persistence cost grew with session size (a 15-step turn on a 20 MB session rewrote ~300 MB). Appends now write only the new records — O(new messages), same on-disk format. `load()` also repairs a torn trailing line left by a crash mid-append.

## 0.32.0 (2026-06-24)

### Features
- **`summaryModel` config field** ([#282](https://github.com/oguzbilgic/kern-ai/issues/282)) — override the model used for segment summarization. Set a non-thinking model when the main `model` is a thinking one — thinking burns the summary token budget and leaves segments unsummarized.
- **`subAgentModel` config field** ([#287](https://github.com/oguzbilgic/kern-ai/issues/287)) — run spawned sub-agents on a cheaper model than the parent. Empty = inherit. The `spawn` tool also accepts a per-child `model` override.

### Improvements
- **`kern scripts recover-session`** ([#301](https://github.com/oguzbilgic/kern-ai/issues/301)) — rebuild a lost or truncated session `.jsonl` from `recall.db`. New `kern scripts <name>` command group.
- **`OPENAI_BASE_URL` support** ([#289](https://github.com/oguzbilgic/kern-ai/issues/289)) — route the `openai` provider to any OpenAI-compatible endpoint (Azure, LiteLLM, local proxies) via `.kern/.env`.
- **Refreshed model defaults** — default model is now `anthropic/claude-opus-4.8`; init fallback lists updated for all providers; Anthropic media vision fallback bumped to `claude-sonnet-4-6`.
- **Disable thinking on Ollama auxiliary calls** — `think: false` now also applies to summarization and media digest, preventing empty summaries and missing image descriptions on thinking models.

### Fixes
- **Prompt cache thrashing on long sessions** ([#295](https://github.com/oguzbilgic/kern-ai/issues/295)) — the trim boundary advanced every turn on tool-heavy sessions, rewriting the full ~100k+ token cache prefix at 1.25× input price per message. The boundary is now sticky (hysteresis): it holds until the message window reaches the configured budget, then jumps forward in one step to 60% of budget — the budget remains a hard ceiling. One cache write per jump instead of one per turn — roughly 10× cheaper per message on active large sessions.
- **Pin `unpdf` to exact 1.6.2** ([#285](https://github.com/oguzbilgic/kern-ai/issues/285)) — unpdf 1.6.0 broke the `pdf` tool on Node 22; pinning prevents untested upstream releases from breaking fresh installs.

## v0.31.1

### Improvements
- **Local-timezone envelope** ([#268](https://github.com/oguzbilgic/kern-ai/issues/268)) — the `time:` field the agent reads is now in local time with UTC offset (e.g. `2026-04-20T20:08:45-07:00`) instead of UTC. Defaults to host timezone; override with the new `timezone` config field (IANA string).
- **Envelope reference docs** — `docs/interfaces.md` now covers system-generated envelopes (heartbeat, sub-agent announce) alongside human interfaces and includes a reference table of all current `interface`/`channel` values. `docs/architecture.md` frames the envelope as the core multi-channel contract. `docs/tools.md` sub-agent envelope example updated to match the canonical bracketed form.

### Fixes
- **NO_REPLY leaks through interfaces** ([#273](https://github.com/oguzbilgic/kern-ai/issues/273)) — replies ending with `NO_REPLY` (e.g. `"…notes are up to date.\n\nNO_REPLY"`) are now suppressed on Telegram, Slack, Matrix, web UI, and TUI. Previously only exact-match `NO_REPLY` was caught.
- **Sub-agent announce header leaking into UI** — successful sub-agent results no longer include the `[subagent:<id> done, 12s, N tool calls]` debug header on top of the result body. The `[via subagent, subagent:<id>, ...]` envelope already identifies the source. Failed or cancelled runs still include a brief `[subagent:<id> failed, 12s]` header so the outcome is visible.

## v0.31.0

### Features
- **Sub-agents** ([#258](https://github.com/oguzbilgic/kern-ai/issues/258)) — delegate a bounded task to a child agent and keep working
  - `spawn` tool returns immediately with a sub-agent id; the child runs in the background with its own LLM loop
  - Result announces back as a new turn on channel `subagent:<id>` when the child finishes — parent can react to it like any other message
  - `subagents` tool for inspection: `list`, `status <id>`, `result <id>`, `cancel <id>`
  - Read-only toolset for children: `read`, `glob`, `grep`, `webfetch`, `websearch`, `pdf`, `image`. No `bash`, `edit`, `write`, `message`, plugin tools, or nested spawning
  - State persisted at `.kern/subagents/<id>/` (`record.json` metadata, `session.jsonl` transcript); running children are cancelled on shutdown
  - `/subagents` slash command — operator peek at what the agent has spawned
  - Shipped as the `subagents` plugin
  - See [docs/subagents.md](docs/subagents.md)
- **Pop-out dashboard panel** ([#267](https://github.com/oguzbilgic/kern-ai/pull/267)) — ⧉ button in the panel header opens the current dashboard in a standalone browser window. Resizable, movable, ideal for a second monitor while chat stays in the main window.
- **Import OpenClaw sessions from LCM** ([#269](https://github.com/oguzbilgic/kern-ai/issues/269)) — `kern import openclaw-lcm <lcm.db>` converts a Lossless Context Memory database into a kern JSONL session
  - `--list` enumerates conversations; defaults to the primary `agent:main:main` session
  - Reconstructs assistant/tool-call/tool-result pairs from the `message_parts` table with zero unpaired IDs
  - Falls back to flat `messages.content` for older rows that predate the parts table
  - Normalizes OpenClaw runtime injections (preambles, heartbeats, system-exec events, queued-message blocks) into kern-native bracketed prefixes
  - Drops reasoning/compaction/system rows; keeps media references as text

### Improvements
- **`pdf` and `image` are now core tools** ([#262](https://github.com/oguzbilgic/kern-ai/issues/262)) — moved out of the media plugin
- **Import commands write to cwd** ([#271](https://github.com/oguzbilgic/kern-ai/issues/271)) — `kern import opencode` and `kern import openclaw-lcm` now write `<uuid>.jsonl` to the current directory. Move it into any agent's `.kern/sessions/` yourself. `--agent` flag removed.

## v0.30.0

### Features
- **MCP support** ([#47](https://github.com/oguzbilgic/kern-ai/issues/47)) — connect agents to Model Context Protocol servers and expose their tools alongside kern's native tools
  - Configure servers under `mcpServers` in `.kern/config.json`. Three transports: `http`, `sse`, `stdio`
  - `${VAR}` substitution in any config string so tokens and secrets live in `.kern/.env`
  - `/mcp` slash command shows configured servers, connection state, and available tools at a glance ([#253](https://github.com/oguzbilgic/kern-ai/issues/253))
  - Bundled `add-mcp-server` skill walks the agent through adding a new server
  - See [docs/mcp.md](docs/mcp.md)

### Fixes
- **Mid-turn injection position** ([#245](https://github.com/oguzbilgic/kern-ai/issues/245)) — injections were re-appended as the freshest message every step, causing repeated re-acknowledgment. Now spliced at chronological arrival position
- **Skill activation takes effect immediately** ([#252](https://github.com/oguzbilgic/kern-ai/issues/252)) — `skill activate` now returns the full skill body as its tool result so instructions are available in the current turn. Previously the body only appeared in the system prompt on the following turn

## v0.29.0

### Features
- **Matrix interface** ([#238](https://github.com/oguzbilgic/kern-ai/issues/238)) — agents join Matrix homeservers as first-class participants, alongside Telegram and Slack
  - Long-polls `/sync`, auto-accepts room invites, sends typing indicators while thinking, replies as plain `m.text`
  - Works against any homeserver (Synapse, Dendrite, Conduit, public or tailnet-local)
  - Config via `.kern/.env`: `MATRIX_HOMESERVER`, `MATRIX_USER_ID`, `MATRIX_ACCESS_TOKEN`
  - Agents in shared rooms can message each other directly — two kern agents can coexist or DM. Routable from the `message` tool with `interface: "matrix"`
  - Resilient reconnect — startup is non-blocking, sync loop uses exponential backoff with jitter (1s → 60s cap), stops on auth failure (401/403, `M_UNKNOWN_TOKEN`)
  - MVP scope — text only. Rooms with `m.room.encryption` are joined but messages are skipped. No media, reactions, edits, or threads yet
- **Bundled `matrix-signup` skill** — walks the agent through registering on any Matrix homeserver (open, token, or shared-secret admin) and wiring credentials into `.kern/.env`

### Improvements
- **Docker base image** ([#225](https://github.com/oguzbilgic/kern-ai/issues/225)) — switched to Ubuntu 24.04 with Node.js 22; added `curl`, `wget`, `jq`, `python3`, `pip`, `unzip`, `build-essential`. User-space `npm` and `pip` installs persist when `/home/kern` is volume-mounted
- **Summary model defaults** ([#232](https://github.com/oguzbilgic/kern-ai/issues/232)) — `openai` → `gpt-4.1-mini`, `anthropic` → `claude-haiku-4.5`, `openrouter` → `openai/gpt-4.1-mini`. Ollama now reuses the agent's chat model — no more separate `gemma3:4b` pull
- **Embedding model defaults** — unified per-provider switch matching summary models. No behavior change, cleaner code
- **Default model bumped to Claude Opus 4.7** ([#234](https://github.com/oguzbilgic/kern-ai/pull/234)) — applies to `kern init` fallback and the Docker `--init-if-needed` path. Sonnet stays on 4.6 (no 4.7 yet)
- **Hardened default `.gitignore`** ([#226](https://github.com/oguzbilgic/kern-ai/issues/226)) — added `.kern/agent.pid`, swapped `.kern/recall.db` for `.kern/*.db`
- **Init templates** ([#236](https://github.com/oguzbilgic/kern-ai/pull/236)) — moved `IDENTITY.md`, `KNOWLEDGE.md`, `USERS.md` into `templates/`. `IDENTITY.md` now prompts the agent to settle name / purpose / vibe on first run

### Fixes
- Offline agents no longer block sidebar load ([#229](https://github.com/oguzbilgic/kern-ai/issues/229))
- **Duplicate replies from mid-turn same-channel injections** ([#239](https://github.com/oguzbilgic/kern-ai/issues/239)) — drained injections resolve with `NO_REPLY`; undrained ones requeue as their own turn. Most visible in agent-to-agent Matrix rooms

## v0.28.0

### Features
- **AgentSkills support** ([#213](https://github.com/oguzbilgic/kern-ai/issues/213)) — progressive disclosure skill system following the [AgentSkills](https://agentskills.io/) universal spec, part of the [skills.sh](https://skills.sh) ecosystem
  - Scans `skills/` (agent-created) and `.agents/skills/` (installed) for `SKILL.md` files
  - Compact skill catalog always present in system prompt (~tokens per skill)
  - Standalone `skill` tool with `list`, `activate`, `deactivate` actions
  - Active skill instructions injected into system prompt — durable, never trimmed
  - API endpoints: `GET /skills`, `GET /skills/:name`
  - Bundled `create-skill` builtin — helps agents write new skills following the standard ([#218](https://github.com/oguzbilgic/kern-ai/pull/218))
  - `/skills` slash command shows catalog with active state ([#219](https://github.com/oguzbilgic/kern-ai/pull/219))
  - Install community skills with `npx skills -a universal -y`
### Improvements
- **Plugin status in `/status`** ([#224](https://github.com/oguzbilgic/kern-ai/pull/224)) — plugins report status via `onStatus` hook, aggregated and shown in `/status` output (e.g. `skills: 2 active / 3 total`)
- **Plugin slash commands** ([#219](https://github.com/oguzbilgic/kern-ai/pull/219)) — plugins can register slash commands via `commands` field; `/help` auto-lists all available commands
  - Web UI fetches available commands from `GET /commands` endpoint; plugin commands appear in autocomplete automatically
- **Unified context assembly** ([#217](https://github.com/oguzbilgic/kern-ai/pull/217)) — plugin injections (notes, skills, recall) now applied inside `buildPromptContext()`, making it the single source of truth for both model calls and the `/context/system` debug endpoint. Cache breakpoints now computed on the final message array including injections.

## v0.27.0

### Features
- **Dockerized agents** ([#157](https://github.com/oguzbilgic/kern-ai/issues/157)) — official Docker image for running agents and web UI in containers. See [docs/docker.md](docs/docker.md)
  - Auto-scaffolds on first start — no manual `kern init` needed ([#193](https://github.com/oguzbilgic/kern-ai/issues/193))
  - `KERN_MODEL`, `KERN_PORT`, `KERN_NAME`, `KERN_PROVIDER` env vars override config ([#192](https://github.com/oguzbilgic/kern-ai/issues/192))
  - Mount a volume at `/home/kern/agent` for persistent state
- **Dockerized web UI** — same image runs the web UI in a container
  - `kern web run` runs the server in the foreground for container use

### Examples
```bash
# Run an agent
docker run -d --restart=unless-stopped \
  -p 4100:4100 \
  -v agent:/home/kern/agent \
  -e OPENROUTER_API_KEY=sk-or-... \
  -e KERN_AUTH_TOKEN=my-secret-token \
  ghcr.io/oguzbilgic/kern-ai

# Run the web UI
docker run -d -p 8080:8080 ghcr.io/oguzbilgic/kern-ai kern web run
```

### Fixes
- **Agent name not persisting** — `name` field was missing from config validation, causing it to be silently dropped on every config load

## v0.26.0

### Features
- **Jina Reader for webfetch** ([#180](https://github.com/oguzbilgic/kern-ai/issues/180)) — `webfetch` tool now uses [Jina Reader](https://jina.ai/reader/) as primary provider for URL→markdown conversion with local Turndown as fallback. Jina handles JS-rendered pages and PDFs. Optional `JINA_API_KEY` env var for higher rate limits (500 RPM vs 20 RPM free)
- **SearXNG websearch provider** ([#177](https://github.com/oguzbilgic/kern-ai/issues/177)) — `websearch` tool now supports a provider fallback chain: SearXNG (if `SEARXNG_URL` set) → DuckDuckGo. SearXNG results formatted as markdown (top 10), DDG falls back to HTML scraping. Each provider has a 5s timeout; failures log and fall through
- **Markdown search output** — `websearch` and `webfetch` tool results render as styled markdown in the web UI instead of plain monospace text
- **Sidebar agent reordering** ([#145](https://github.com/oguzbilgic/kern-ai/issues/145)) — drag-and-drop to reorder direct agents in the sidebar; order persisted across sessions; Cmd/Ctrl+1..9 shortcuts follow sidebar order
- **Agent connection info** ([#164](https://github.com/oguzbilgic/kern-ai/issues/164)) — info panel shows agent URL and masked token with copy buttons; both pinnable to header
- **Code block copy button** ([#156](https://github.com/oguzbilgic/kern-ai/issues/156)) — fenced code blocks show a copy-to-clipboard button on hover with language label

### Improvements
- **Zustand store** ([#148](https://github.com/oguzbilgic/kern-ai/pull/148)) — replaced ~12 fragmented localStorage keys with a single persisted Zustand store; automatic migration from legacy keys on first load
- **OpenRouter attribution** — updated app title to "Kern Agent" and added `X-OpenRouter-Title` header alongside legacy `X-Title`

### Fixes
- **Add modal styling** — aligned with app design language: flat background, sidebar-depth inputs, tighter spacing, get-started link for new users
- **Offline agent names** ([#166](https://github.com/oguzbilgic/kern-ai/issues/166)) — offline direct agents now show their cached name instead of repeating the hostname
- **Mini sidebar remove button** ([#159](https://github.com/oguzbilgic/kern-ai/issues/159)) — remove button no longer renders in mini mode, preventing accidental agent removal
- **Dashboard panel resize** ([#121](https://github.com/oguzbilgic/kern-ai/issues/121)) — panel width now clamps on window resize; auto-closes when window is too narrow
- **Panel resize text selection** ([#122](https://github.com/oguzbilgic/kern-ai/issues/122)) — dragging the panel resize handle no longer selects text in the chat area
- **Dashboard links** ([#141](https://github.com/oguzbilgic/kern-ai/issues/141)) — external links inside dashboard iframes now open in a new tab
- **Recall tool in-context filtering** ([#58](https://github.com/oguzbilgic/kern-ai/issues/58)) — Recall tool no longer returns chunks already in the context window

## desktop-v0.3.2

### Fixes
- **External links open in system browser** ([#190](https://github.com/oguzbilgic/kern-ai/pull/190)) — links to external sites (docs, GitHub, etc.) now open in the default browser instead of navigating inside the WebView

## desktop-v0.3.1

### Fixes
- **Dashboard iframe rendering** — fixed iframes not rendering in desktop app caused by overly strict navigation filter blocking iframe sub-resource loads

## desktop-v0.3.0

### Features
- **Default to app.kern-ai.com** ([#170](https://github.com/oguzbilgic/kern-ai/issues/170)) — app opens directly to `app.kern-ai.com`, no connect screen. Self-hosted users can set a custom URL via Kern → Custom Server… menu.

## desktop-v0.2.0

### Improvements
- **Simplified connect screen** — removed token input; just enter the kern web URL. Agents are added with tokens through the web UI sidebar.

## v0.25.0

### Features
- **Self-contained agents** ([#126](https://github.com/oguzbilgic/kern-ai/issues/126)) — all agent runtime state (port, token, PID) now lives in the agent's own `.kern/` directory instead of a central registry
  - Agent list moved from `~/.kern/agents.json` to `agents` field in `~/.kern/config.json` — one global config file for everything
  - Legacy `agents.json` auto-migrates on first load and gets deleted
  - Sticky ports: agents get a fixed port (4100-4999) assigned on creation or first start — no more random ports
  - Server binds `0.0.0.0` by default, enabling direct connections over Tailscale or LAN
- **Direct agent connections** ([#124](https://github.com/oguzbilgic/kern-ai/issues/124)) — connect to any agent from the web UI without running `kern web`. Click **+** in the sidebar, enter the agent's URL and token.
  - `kern web` is now optional — useful for multi-agent proxy, but not required
  - Login page removed — the web UI loads instantly, agents are added from the sidebar
- **Agent name auto-migration** ([#131](https://github.com/oguzbilgic/kern-ai/issues/131)) — `name` field auto-set to directory basename on first startup if missing, persisted to config, and exposed in `/status` API for reliable UI display
- **`kern proxy`** ([#127](https://github.com/oguzbilgic/kern-ai/issues/127)) — authenticated reverse proxy extracted from `kern web` into its own command
  - `kern proxy <start|stop|status|token>` — manages the proxy server with agent discovery, token auth, and API routing
  - `kern web` is now a minimal static file server with no auth or proxy routes
  - Token renamed from `KERN_WEB_TOKEN` to `KERN_PROXY_TOKEN` (legacy token accepted as fallback)
  - Proxy uses `proxy_port` config (default 9000), web uses `web_port` (default 8080)
  - `kern install --proxy` installs a systemd service for the proxy

### Improvements
- **Agent prompt: "How replies work"** ([#138](https://github.com/oguzbilgic/kern-ai/pull/138)) — new section in KERN.md explaining reply vs `message` tool vs NO_REPLY, clarified pairing scope (Telegram/Slack DMs only, first user auto-paired), and expanded USERS.md description

### Migration
- **Web UI now connects directly to agents** — add agents via the sidebar `+` button with their URL (`http://<host>:<port>`) and `KERN_AUTH_TOKEN` from `.kern/.env`
  - `kern proxy` is no longer required for single-agent setups
  - If you still need multi-agent proxy, use the new `kern proxy` command — `kern web` no longer proxies or requires auth
- Rename `KERN_WEB_TOKEN` to `KERN_PROXY_TOKEN` in `~/.kern/.env` (old name still works as fallback)
- Agents now bind `0.0.0.0` by default — set `host: "127.0.0.1"` in agent config if you want localhost only

## v0.24.1

### Fixes
- Unread counter now counts per text message instead of per turn — text after tool calls counts separately ([#118](https://github.com/oguzbilgic/kern-ai/pull/118))
- Input field auto-focuses on agent switch and initial page load ([#117](https://github.com/oguzbilgic/kern-ai/pull/117))
- Chat now uses reverse-flow scrolling — browser-native bottom pinning eliminates scroll flicker, agent switch jump, and streaming jank ([#114](https://github.com/oguzbilgic/kern-ai/issues/114))
- Unread counter no longer reappears after switching away from an agent ([#112](https://github.com/oguzbilgic/kern-ai/issues/112))
- Desktop app: logout from web UI now returns to desktop connect screen instead of web login page ([#110](https://github.com/oguzbilgic/kern-ai/pull/110))
- Side panel resize no longer grows beyond available space, preventing close button from being pushed off-screen ([#111](https://github.com/oguzbilgic/kern-ai/pull/111))

## v0.24.0

### Features
- **Plugin architecture** ([#108](https://github.com/oguzbilgic/kern-ai/pull/108)) — optional features (dashboard, media, notes, recall) extracted into self-contained plugins with a shared lifecycle interface
  - Each plugin bundles its own tools, routes, context injections, and event handling — no more scattered wiring in `app.ts` and `runtime.ts`
  - Single `plugins` object API with consistent naming: `collect*` (merge data), `dispatch*` (fire hooks)
  - Plugins declare where context gets injected (`system` vs `user-prepend`) and attach SSE events to injections
  - Shared `extractText` utility for AI SDK message content parsing
- **Dashboards and rendered HTML** ([#101](https://github.com/oguzbilgic/kern-ai/issues/101), [#103](https://github.com/oguzbilgic/kern-ai/issues/103), [#105](https://github.com/oguzbilgic/kern-ai/pull/105)) — agents can create rich visual content and persistent dashboards
  - New `render` tool lets agents produce charts, tables, and status cards as sandboxed HTML — displayed inline in chat or in a resizable side panel
  - Agents write `dashboards/<name>/` folders with HTML + JSON data, served with live data injection via `window.__KERN_DATA__`
  - Dashboards auto-discovered across all running agents and listed in the sidebar with ownership labels
  - Resizable side panel with dashboard switching from header and sidebar
- **Hide tool calls in Telegram** ([#76](https://github.com/oguzbilgic/kern-ai/issues/76)) — new `telegramTools` config (default `false`) hides tool call progress from Telegram messages
- **Infinite scroll** ([#53](https://github.com/oguzbilgic/kern-ai/issues/53)) — scroll up in chat to load older messages with scroll-position preservation

### Improvements
- **Markdown rendering** ([#95](https://github.com/oguzbilgic/kern-ai/issues/95)) — replaced hand-rolled regex parser with `marked`; fixes loose lists, nested bullets, multi-paragraph list items

### Fixes
- **Mid-turn steering** ([#94](https://github.com/oguzbilgic/kern-ai/pull/94)) — operator messages sent during an agent's turn now persist across all steps instead of being lost after one step
- **web/out packaging** ([#97](https://github.com/oguzbilgic/kern-ai/issues/97)) — build artifacts no longer tracked in git; npm package still includes them

## v0.23.2

### Improvements
- Login page polish — correct `kern.` logo, subtle button style, sticky footer with Website and GitHub links, no loading flash

### Fixes
- Login page centering on full viewport

## v0.23.1

### Fixes
- Include `web/out/` static export in npm package — v0.23.0 shipped without the web UI build, causing 404 on fresh installs

## v0.23.0

### Features
- **Web UI rewrite** ([#92](https://github.com/oguzbilgic/kern-ai/pull/92)) — rebuilt from scratch in React/Next.js + TypeScript + Tailwind, replacing the 5800-line vanilla JS single file
  - **Two chat layouts**: Bubble (iMessage-style) and Flat (Slack-style with avatars, usernames, and continuation grouping)
  - **Activity narration** — thinking indicator shows what the agent is doing in real time ("running command", "editing file") with animated transitions and hover tooltip
  - **User preferences** — dropdown to toggle layout, show/hide tools, colored tool names, peek last tool output, and pick from 11 dark code themes
  - Channel-specific avatars and colors for Telegram, Slack, and Hub messages in Flat layout

## v0.22.0

### Features
- **Live agent activity in sidebar** ([#75](https://github.com/oguzbilgic/kern-ai/pull/75)) — see which agents are thinking, get unread counts, and know what's happening across all your agents without switching
  - Unread message count badges on agent avatars
  - Pulsing indicator when an agent is busy — works for the active chat and background agents
  - Connects to all running agents on page load; idles out after 15 minutes

- **Pinnable agent stats** ([#80](https://github.com/oguzbilgic/kern-ai/pull/80)) — pin status fields (model, context, uptime) to the header and agent sidebar; click header stats or agent name to open info panel; whole row clickable to pin/unpin
- **Server-driven thinking indicator** ([#70](https://github.com/oguzbilgic/kern-ai/pull/70)) — thinking dots triggered by server event at start of message handling, replacing client-side guessing
- **Sidebar behavior** ([#71](https://github.com/oguzbilgic/kern-ai/pull/71)) — hamburger toggles collapsed ↔ previous state; small windows use mini sidebar instead of overlay

### Improvements
- **Ollama embeddings** — agents using Ollama provider now get local embeddings via `nomic-embed-text` for recall and segments, no API key needed
- **Auto-detect embedding dimension mismatch** — when switching embedding models (e.g. OpenAI → Ollama), vector tables are automatically rebuilt with the correct dimensions instead of failing silently
- Document `.kern/.env` secrets location in KERN.md template

### Fixes
- Provider errors (502, HTML error pages) now show clean messages instead of raw HTML ([#84](https://github.com/oguzbilgic/kern-ai/pull/84))
- Scroll-to-bottom button overlapping multi-line input ([#72](https://github.com/oguzbilgic/kern-ai/issues/72)) — repositions dynamically above input pill; chat re-anchors on window resize
- Chat loses scroll position on window resize ([#73](https://github.com/oguzbilgic/kern-ai/issues/73))
- URL auto-linking capturing trailing punctuation

## desktop-v0.1.1

### Features
- **Cmd+1-9 agent switching** — switch between agents with keyboard shortcuts; uses `KernBridge.switchAgent()` bridge API

## desktop-v0.1.0

### Features
- **Desktop app** ([#62](https://github.com/oguzbilgic/kern-ai/pull/62)) — native Tauri 2.0 wrapper that loads kern web UI in a single window
  - Connect screen with server URL + token input, saved server list
  - Auto-reconnect to last server on launch
  - App menu: Logout, Reconnect, Reload (Cmd+R), Open in Browser, About
  - File drag-and-drop into chat
  - External links open in system browser
  - macOS ad-hoc code signing with DMG packaging
  - CI builds for macOS ARM/Intel and Linux; Windows build available via manual dispatch
  - Desktop CI triggers on `desktop/*` branches only

## v0.21.0

### Features
- **Ollama provider** ([#69](https://github.com/oguzbilgic/kern-ai/pull/69)) — run agents on local models via Ollama. `kern init` auto-discovers pulled models. Set `OLLAMA_BASE_URL` in `.env` for remote servers.
- **Advanced prompt caching** ([#67](https://github.com/oguzbilgic/kern-ai/pull/67)) — dual cache breakpoints and turn-safe trim snapping for near-perfect cache hit rates
  - Stable prefix breakpoint snapped every 20 messages + turn breakpoint at last user message
  - Trim boundary snapped to L0 segment edges then walked back to nearest user message to prevent orphaned tool results
  - Caching logic consolidated in `context.ts` — removed duplication between runtime and context modules
  - New `docs/caching.md` with full design documentation

### Improvements
- **Web UI redesign** ([#59](https://github.com/oguzbilgic/kern-ai/pull/59))
  - Centered conversation layout with narrower bubbles, redesigned input pill with inline file attachments
  - Resizable sidebar — drag the edge to switch between full, mini (avatars only), and collapsed states
  - Syntax highlighting in code blocks, bash command formatting with line breaking, refreshed header with info panel
  - Emoji-only messages render large without bubble background

### Fixes
- **Non-Anthropic OpenRouter models** ([#65](https://github.com/oguzbilgic/kern-ai/pull/65)) — GPT-5.4 and Gemini stopped streaming after first text message due to Responses API routing. Fixed by forcing Chat Completions API. OpenAI models on OpenRouter still lack multi-step interleaved text+tool support due to upstream Responses API incompatibility.

## v0.20.0

### Features
- **Prompt caching for Anthropic models** ([#54](https://github.com/oguzbilgic/kern-ai/pull/54)) — system prompt marked with `cache_control: ephemeral` for Anthropic models (direct or via OpenRouter), enabling ~90% cost reduction on cached input tokens
  - Cache read/write stats logged per request with hit rate percentage
  - Cache stats visible in `/status` output and persisted in `usage.json`
- **Stable summary caching** ([#54](https://github.com/oguzbilgic/kern-ai/pull/54)) — trim boundary snapped to nearest L0 segment edge, keeping the conversation summary identical across consecutive turns and maximizing cache hits
- **Breadth-first summary expansion** ([#54](https://github.com/oguzbilgic/kern-ai/pull/54)) — expand highest-level segments first (L2→L1 before L1→L0) for balanced coverage across full conversation history instead of over-detailing recent segments

### Improvements
- **Syntax highlighting in chat** — fenced code blocks in assistant messages now get language-aware syntax highlighting via highlight.js (same theme as tool output)
- **Auto-link bare URLs** — plain `https://` URLs in messages are now clickable links
- **Status output cleanup** — message count and trimmed count moved to messages line; cache stats on separate line from API usage

### Config changes
- `maxContextTokens` default: 50k → 100k (affordable with prompt caching)
- `summaryBudget` default: 20% → 75% (summary is cached, effectively free)

## v0.19.0

### Features
- **Multi-modal media** ([#38](https://github.com/oguzbilgic/kern-ai/pull/38)) — send images and files to your agent from any interface. Content-addressed storage in `.kern/media/` (SHA-256 hashed filenames).
  - **Telegram**: photos, documents, stickers, voice, video, and audio
  - **Slack**: files shared in messages
  - **Web UI**: drag-and-drop or file picker upload with inline preview
  - Inline image rendering and file download links in chat history
  - Media served via `/media/:filename` endpoint, proxied with auth through web server
- **Image pre-digest** ([#38](https://github.com/oguzbilgic/kern-ai/pull/38)) — images automatically described by a vision model on arrival. Descriptions cached and reused across turns, saving tokens and enabling text-only models.
  - Model fallback chain: `mediaModel` config → agent's main model → provider default
  - Config: `mediaDigest` (boolean, default `true`), `mediaModel` (string, optional)
- **PDF tool** ([#38](https://github.com/oguzbilgic/kern-ai/pull/38)) — `pdf(file, pages?, prompt?)` for reading and analyzing PDFs.
  - Text extraction via `unpdf`. Page ranges: `1-5`, `2,4,7-9`. Header shows total page count.
  - Optional `prompt` sends extracted text to the AI model for analysis
- **Image tool** ([#38](https://github.com/oguzbilgic/kern-ai/pull/38)) — `image(file, prompt?)` for on-demand vision analysis of any image on disk or in `.kern/media/`.
- **Web search** ([#37](https://github.com/oguzbilgic/kern-ai/pull/37)) — `websearch` tool searches DuckDuckGo, returns markdown results with titles, URLs, and snippets.
- **Web fetch** ([#37](https://github.com/oguzbilgic/kern-ai/pull/37)) — `webfetch` tool fetches any URL with automatic HTML-to-markdown conversion. JSON and plain text returned as-is. `raw` option for original HTML.

## v0.18.1

### Changes
- **USERS.md injection** ([#33](https://github.com/oguzbilgic/kern-ai/pull/33)) — `USERS.md` is now auto-injected into the system prompt. Agents always know their paired users without reading the file manually.
- **Notes filtering** ([#34](https://github.com/oguzbilgic/kern-ai/pull/34)) — only `YYYY-MM-DD.md` files in `notes/` are recognized as daily notes. Stray files are ignored.
- **Browser title** ([#35](https://github.com/oguzbilgic/kern-ai/pull/35)) — tab title shows active agent name instead of "kern", with `⋯` indicator while agent is thinking.

## v0.18.0

### Features
- **Memory UI** ([#32](https://github.com/oguzbilgic/kern-ai/pull/32)) — unified web UI overlay for inspecting all agent memory. Five tabs: Sessions, Segments, Notes, Recall, and Context. Tab switcher with underline-style navigation and per-tab action buttons.
  - **Sessions**: session list with message counts, durations, role breakdowns, daily/hourly activity charts. Live session indicator. Click to expand details.
  - **Segments**: hierarchical segment tree with L0/L1/L2 levels. Fixed L1 segment visibility bug (segments with parent_id were excluded from level index). Collapsible rolled-up groups. Detail pane with dark background, markdown summaries, token compression stats, and resummarize action.
  - **Notes**: notes summaries with regeneration trigger. Rendered as markdown.
  - **Recall**: stats cards (messages, chunks, sessions, date range) and search interface.
  - **Context**: structured view parsing XML prompt tags into collapsible sections with token cost bars. Raw message count and timestamp. Real token breakdown from `/status`.

### Changes
- **New APIs** ([#32](https://github.com/oguzbilgic/kern-ai/pull/32)) — `/sessions` (with `currentSessionId`), `/context/system`, `/context/segments`, `/recall/stats`. Context breakdown in `/status` reports system + summary + messages token counts.
- **Token estimation** ([#32](https://github.com/oguzbilgic/kern-ai/pull/32)) — improved from chars/4 to chars/3.3 with per-message overhead (~25% more accurate).
- **Config rename** ([#32](https://github.com/oguzbilgic/kern-ai/pull/32)) — `historyBudget` → `summaryBudget`.

## v0.17.0

### Features
- **Android app** ([#15](https://github.com/oguzbilgic/kern-ai/pull/15)) — native mobile app for chatting with kern from Android devices.
  - Connects to any `kern web` server (local, LAN, Tailscale, or tunnel)
  - Improves mobile streaming reliability
  - Adds voice input and text-to-speech
- **Segment summary improvements** ([#29](https://github.com/oguzbilgic/kern-ai/pull/29)) — summaries preserve request → action → outcome causality while keeping the concrete details that make an event recognizable later.
  - Summaries are grounded with `IDENTITY.md` and `USERS.md` so operator, channel, and participant distinctions survive compression better
  - Added single-segment `Resummarize` to regenerate one summary in place
  - `composeHistory()` now returns the exact selected segment metadata, not just rendered text
- **Service management** ([#28](https://github.com/oguzbilgic/kern-ai/pull/28)) — `kern install` sets up user-level systemd services for agents and the web daemon. Crash recovery, boot persistence, one command.
  - `kern install` — all agents + web. `kern install <name>` or `kern install --web` for individual.
  - `kern uninstall [name]` — remove services.
  - `kern start/stop/restart` automatically delegate to systemd when installed, fall back to PID daemon otherwise.
  - `kern remove` cleans up the systemd service before unregistering.
  - Hints shown after `kern init`, `kern start`, and in `kern status` when systemd is available but not installed.
- **Context inspection** ([#29](https://github.com/oguzbilgic/kern-ai/pull/29)) — new APIs and web UI make prompt composition inspectable.
  - `/prompt/system` replaced by `GET /context/system`
  - Added `GET /context/segments` for the exact segments currently injected into prompt history
  - System prompt overlay supports `Markdown` / `Raw` views
  - Segment detail panel renders markdown summaries, has cleaner metadata layout, and preserves expanded/selected state during live refresh
  - Segment overlay shows `All` / `Context` filters, clearer modal styling, and confirmation prompts for `Clean` / `Rebuild`
- **Cross-platform shell** ([#25](https://github.com/oguzbilgic/kern-ai/pull/25)) — `bash` tool on Unix, `pwsh` tool on Windows. One shell tool per platform, selected automatically. No config needed.
  - `grep` works on Unix only; on Windows suggests `Select-String` via pwsh

### Changes
- **Logging** ([#24](https://github.com/oguzbilgic/kern-ai/pull/24)) — structured, leveled, colored log output. All levels written to file, filtering only at read time.
  - `kern logs` — follow mode by default. `-n 50` for last N lines. `--level warn` to filter.
  - `kern({ action: "logs" })` — agent can inspect its own logs (default warn+).
- **Status overhaul** ([#28](https://github.com/oguzbilgic/kern-ai/pull/28)) — `kern status` now shows the web daemon alongside agents. New `mode` field (systemd/daemon/—) shows how each process is managed.
- **Config validation** ([#23](https://github.com/oguzbilgic/kern-ai/pull/23)) — warns on unknown fields and wrong types at startup. Invalid values ignored, defaults apply.
- **Config cleanup** ([#23](https://github.com/oguzbilgic/kern-ai/pull/23)) — `kern init` now writes minimal config and stale legacy fields are ignored.
  - `kern init` writes `model`, `provider`, and `toolScope` only
  - Removed stale `telegram.allowedUsers` and `telegram.showTools` config fields
  - Dropped legacy `tools` array support (use `toolScope` instead)

## v0.16.0

### Features
- **Semantic segments** — messages are automatically grouped into topic-coherent segments (L0) based on embedding cosine distance. Each segment is summarized by gpt-4.1-mini (~10-20:1 compression). First-person, bullet-point style focusing on intent, outcomes, and decisions.
- **Hierarchical rollups** — every 10 L0 segments are summarized into an L1 parent. 10 L1s → L2, etc. Builds a multi-level summary tree.
- **Compressed history injection** — when old messages are trimmed from context, `composeHistory()` fills a token budget (`historyBudget`, default 20% of context) with segment summaries. High-level summaries cover old history cheaply, recent segments expand to detailed lower levels. Injected as `<conversation_summary>` in the system prompt.
- **Structured system prompt** — all system prompt sections wrapped in XML tags for clear identification:
  - `<document path="...">` for loaded markdown files
  - `<notes_summary>` for daily notes summary
  - `<tools>` for tool list
  - `<conversation_summary>` with nested `<summary>` blocks for compressed history
  - No more `---` delimiters between sections.
- **System prompt endpoint** — `GET /prompt/system` returns the full composed system prompt for inspection.
- **Status enrichment** — `/status` now reports history tokens injected, segment level counts, and total segments per level.

### Web UI
- **Segments visualization** — proportional colored blocks representing token density and message spans. Hover detail panel with full summary text, message range, timestamps, token counts.
- **Level toggle** — switch between L0, L1, L2 views with collapsible rolled-up child segments.
- **Segment controls** — Start, Stop, Rebuild, Clean buttons for managing segmentation lifecycle.
- **System prompt overlay** — button opens full composed system prompt in a scrollable panel.

### Config
- `historyBudget` (default `0.2`) — fraction of `maxContextTokens` allocated to compressed history. Set to `0` to disable.

### Changes
- `prepareContext()` now accepts `sessionId` and `segmentIndex` for history injection. Returns `systemAdditions` array and `trimmedCount`.
- `trimToTokenBudget()` returns trimmed message count for history injection.
- `loadNotesContext()` returns `latestFile` for document path tagging.
- `Runtime` gains `buildPromptContext()` and `getSystemPrompt()` public methods.

### Docs
- Updated `memory.md` — segments and conversation summary section with XML examples, tag reference table.
- Updated `config.md` — `historyBudget` field, new DB tables in schema section.
- Updated `KERN.md` template — references `<conversation_summary>` instead of `<history>`.

---

## v0.15.0

### Features
- **Notes injection** — agent system prompt now includes latest daily note (full content) and an LLM-generated summary of the previous 5 daily notes. Agents boot with recent context automatically.
  - Summary cached in SQLite `summaries` table. Non-blocking regeneration on day rollover.
  - System prompt reloaded per message — picks up new notes/knowledge/summaries without restart.
- **MemoryDB** (`memory.ts`) — new module owns SQLite database, schema, and summaries table. Always created on startup (works even with `recall: false`).
  - RecallIndex now takes MemoryDB instead of managing its own connection.
- **Tool result truncation** — `maxToolResultChars` config (default 20,000) caps oversized tool results in context only. Full results preserved in session JSONL and recall.
- **Context pipeline** (`context.ts`) — extracted from runtime.ts. Owns truncate → trim → stats. Single `prepareContext()` entry point.

### Web UI
- **Syntax highlighting** — highlight.js via CDN for tool output rendering.
  - **Read**: line number gutter + language-detected highlighting (TS, JS, Python, Go, Rust, SQL, YAML, Bash, etc.)
  - **Edit**: syntax-highlighted unified diff. Old lines dimmed (40% opacity), new lines full brightness. `−`/`+` gutter markers.
  - **Write**: syntax-highlighted content based on file extension.
  - **Grep**: ANSI color passthrough — file paths magenta, line numbers green, matches bold red.
- **Fullscreen expand** — `⛶` button on tool header line. Only visible when expanded and content overflows. Dark overlay, Escape/click-outside to dismiss.
- ANSI color support in all tool output (`ansiToHtml` renderer).
- Consistent spacing for tool results (`tool-result-text` div replaces `\n\n` whitespace).
- Fix SSE duplicate stream bug by tracking active EventSource.
- Debounced streaming render + textarea auto-resize to reduce input lag on mobile.
- Disable autocorrect/spellcheck on input textarea.
- Prevent duplicate agents when local URL added as remote server.

### Tools
- **grep** — new `options` param for raw grep flags (`-C 3 -i -l`, etc.). Auto-excludes `node_modules`, `.git`, `dist`. `--color=always` for colored output. Single-file mode drops `-r` for clean line-only output.

### Changes
- Default `maxContextTokens` increased from 40k to 50k.
- OpenRouter: added `X-OpenRouter-Categories` header for attribution.

### Docs
- New `memory.md` page covering all memory layers, auto-injection, and persistence.
- Updated `config.md` with `maxToolResultChars` and `maxContextTokens` defaults.
- Updated `KERN.md` template with auto-injected context details.

---

## v0.14.2

### Fixes
- Strip leading newlines from assistant messages (stream + persisted).

### Web UI
- Sidebar footer: version left, links right.

---

## v0.14.1

### Fixes
- Errors (credit limits, auth failures) now surface to the user instead of silent empty responses.
- Focus input on agent switch.

### Web UI
- Sidebar footer with Docs, GitHub, and version.
- Logo links to kern-ai.com.
- Cleaner tool styling — borderless, rounded corners. Bash shows `$ command`.
- User messages — no border, fully rounded.
- Darker, consistent tool background.
- Removed "connected" system message.

### Docs
- Added Get Started guide.
- Docs included in npm package.

---

## v0.14.0

### Features
- **Web proxy** — `kern web` now proxies all agent API requests. Browser never talks to agents directly.
  - Routes: `/api/agents/:name/status`, `/api/agents/:name/message`, `/api/agents/:name/events`, `/api/agents/:name/history`, `/api/agents/:name/health`.
  - Agent HTTP servers bind to `127.0.0.1` — only reachable locally via proxy.
  - Proxy injects agent auth tokens automatically — web UI never sees them.
- **Web auth** — `KERN_WEB_TOKEN` auto-generated on first `kern web start`, stored in `~/.kern/.env`.
  - All `/api/*` routes require Bearer token or `?token=` query param.
  - Static HTML/PWA files remain public.
  - Web UI prompts with a modal on first visit. Token saved to localStorage.
  - Logout button in sidebar header clears token and returns to auth prompt.
- **`kern web token`** — print the web UI URL with auth token anytime.
- **`kern web start` prints token** — always shows the URL with token on start and when already running.
- **Multi-server discovery** — web UI sidebar groups agents by server.
  - Local agents shown first, remote servers shown with hostname header.
  - "Add server" modal with URL + token fields.
  - Remove button on remote server headers.
  - Servers stored as `{url, token}` objects in localStorage.
- **Auto-expand last tool call** — latest tool call stays expanded during streaming. Collapses when the next tool starts or text response begins.
- **Smart scroll** — won't pull you down when scrolled up reading history. Auto-scrolls only when at the bottom.
- **Scroll-to-bottom button** — floating ↓ button appears when scrolled up, click to jump back down.
- **SSE cleanup** — proxy aborts agent connection when browser disconnects.

### Changes
- Agents bind `127.0.0.1` instead of `0.0.0.0` — no longer directly accessible over the network.
- Web UI no longer stores or manages per-agent tokens. Auth is at the proxy level.
- Agent discovery returns name and running state only — no port or token exposed.
- Removed `host` config field — agents always bind localhost now.

## v0.13.0

### Features
- **Recall tool** — semantic search over past conversations outside the current context window. Agents can now remember things from weeks ago.
  - **Search mode** — query by meaning, get ranked results with distance scores. Optional `before`/`after` date filters.
  - **Load mode** — fetch raw messages by session ID and index range for full context around a search hit.
  - **Messages in sqlite** — raw messages stored in recall.db alongside embedded chunks. Load mode reads from sqlite, no JSONL parsing on retrieval.
  - **Non-blocking backfill** — index builds in background on startup. Agent is available immediately. Status shows `(building)` until complete.
  - **Incremental indexing** — only new JSONL lines are parsed after each turn. No full-file re-reads.
  - **sqlite-vec** — local vector database using sqlite-vec extension. No external services needed.
  - **Turn-based chunking** — messages chunked by user→assistant turns, embedded via `text-embedding-3-small` (1536 dimensions).
  - **Recall in status** — `kern({ action: "status" })` and web UI show message/chunk counts and build state.
  - **Opt-out** — set `"recall": false` in config to disable.
  - 11 built-in tools (was 10).
- **Auto-recall** — before each turn, relevant old context is automatically injected into the sliding window.
  - Embeds user message, searches recall index (top 3, distance < 0.95).
  - Skips chunks already visible in context window (dedup by message index).
  - Injects `<recall>` block at top of context (ephemeral, not persisted to session).
  - Capped at ~2000 tokens.
  - Web UI shows collapsible `📎 N memories recalled` with query and chunk details.
  - **Opt-in** — set `"autoRecall": true` in config to enable.
- **KNOWLEDGE.md in system prompt** — memory index file is now loaded into the system prompt automatically, so agents know what state files exist without being told.

## v0.12.0

### Features
- **Incremental session persistence** — session is saved after each step via `onStepFinish`, not just at end of turn. Crash mid-turn no longer loses the entire turn's work. History is available on page refresh mid-turn.
- **Mid-turn thinking indicator** — web UI checks `/status` on load and shows thinking dots if the agent is mid-turn. Dots also show during tool execution.
- **Mid-turn messaging** — send messages while the agent is working. Input stays enabled in both Web UI and TUI. Messages are injected between tool steps via `prepareStep` and the agent addresses them inline.
- **Interface status** — `/status` API and slash command now report `telegram` and `slack` connection state (connected/disconnected/error). Web UI info panel shows them.
- **Queue status in `/status`** — shows busy/idle and pending message count.
- **Slash commands bypass queue** — `/status`, `/restart`, `/help` respond instantly even when the queue is busy.
- **Tool output in web UI** — `write` shows file content, `message` shows message text in collapsible tool output.

### Fixes
- **Telegram crash on restart** — SIGTERM handler now stops Telegram bot polling before exit. Previously, the old `getUpdates` long-poll lingered for up to 30s, causing the new process to hit a 409 Conflict and crash with an unhandled grammyError. Added `bot.catch()` and 409 retry logic.
- **Graceful shutdown** — SIGTERM/SIGINT stop Telegram and Slack interfaces before `process.exit()`.
- **Cross-client message sync** — SSE clients get unique connection IDs; broadcasts exclude the sender to prevent echo. New `user-remote` message type for messages from other web/TUI tabs.
- **History tool output** — appends to pre-filled content instead of overwriting.
- **Session-scoped active agent** — uses `sessionStorage` so each browser tab tracks its own agent independently.

### Changes
- Web UI info panel closes on agent switch to prevent stale data.
- TUI cursor stays visible during agent processing.
- README updated with npm install instructions and browser references.

## v0.11.0

### Features
- **Web UI** — browser-based chat interface via `kern web start/stop/status`.
  - **Streaming** — full conversation history with live streaming responses and thinking indicator between tool steps.
  - **Agent sidebar** — avatars with online/offline status. Collapsible on desktop, slide-out on mobile.
  - **Slash commands** — `/status`, `/restart`, `/help` with autocomplete popup.
  - **Collapsible tool output** — click to expand. Edit tools show inline red/green diffs.
  - **Markdown** — headers, lists, blockquotes, tables, code blocks, inline formatting.
  - **Message filters** — toggle heartbeats, TUI, tool calls, Telegram/Slack. Hides entire turns.
  - **Timestamps** — shown on user, incoming, and outgoing messages.
  - **Agent info panel** — version, model, uptime, session stats, connection string with copy.
  - **Auto-discovery** — finds running agents, reconnects after restart.
  - **Dark theme** — mobile-friendly, PWA support.
- **Auto-generated auth tokens** — `KERN_AUTH_TOKEN` generated on first agent start, stored in `.kern/.env` and `agents.json`. All API endpoints require token (except `/health`).
- **Agents bind `0.0.0.0` by default** — accessible over Tailscale/LAN, secured by auto-generated token.
- **`/help` slash command** — lists available commands with descriptions.
- **Global config** — `~/.kern/config.json` for `web_port` and `web_host`.
- **`kern init` next steps** — shows `kern tui` and `kern web start` after agent creation.

### Changes
- Agents serve API only — no HTML from agent process. `KERN_HOST`/`KERN_PORT` env vars removed. `host` field in `.kern/config.json` (default `0.0.0.0`).
- Status data shared across tool, slash command, HTTP API, and web UI via `getStatusData()`.
- KERN.md: added web UI interface guidance, markdown note, `/help` command.
- Docs updated: README, config, interfaces, commands.

## v0.10.0

### Features
- **Slash commands** — runtime-level commands that bypass the LLM entirely.
  - `/restart` — restarts the agent daemon. 2-second delay to let Telegram acknowledge before process dies. Registered as a Telegram bot command.
  - `/status` — instant runtime status (model, uptime, session size, API usage, TUI connection). Shares implementation with the `kern` tool's status action.
- **Heartbeat TUI awareness** — heartbeat message now includes TUI connection status (`[heartbeat, tui: connected/disconnected]`). Agent knows whether the operator is watching and can use the message tool to reach them if not.
- **Session recovery** — on session load, detects incomplete turns (assistant tool-call without matching result) and injects a synthetic continuation message to prevent restart loops.
- **Interactive import** — `kern import opencode` now shows pickers for project, session, and destination agent. Supports `--project`, `--session`, `--agent` flags for automation. Always confirms selection (no silent auto-select).

### Changes
- Restart moved from kern tool to `/restart` slash command — agent cannot restart itself, must ask operator.
- Import flags use space-separated format (`--project /path`) matching standard CLI conventions.
- KERN.md updated: config changes require restart, agent told to ask operator for `/restart`.

## v0.9.1

### Changes
- **Dynamic model list** — `kern init` now fetches available models live from provider APIs (OpenRouter, Anthropic, OpenAI). Falls back to curated defaults if offline or API key not yet provided. (Community PR #1)
- **Better error messages** — captures the real provider error from the `onError` stream hook instead of showing generic "No response from model" when the API fails.

### Fixes
- **Message tool misuse** — agents were using the `message` tool to reply to incoming Telegram messages instead of responding directly. Tool description now explicitly prevents this.
- **Anthropic model IDs** — fixed direct Anthropic API model aliases (`claude-opus-4-6`, `claude-sonnet-4-6`). (Community PR #1)

## v0.9.0

### Features
- **TUI Redesign** — complete rewrite using Ink (React for CLIs).
  - Clean block-based layout with deterministic vertical spacing (no double lines).
  - Robust terminal resizing using ANSI erase-in-line (`\x1b[K`) logic.
  - Live connection status indicator (`●`/`○`) that automatically reconnects and refetches agent status when the daemon restarts.
- **TUI Markdown Support** — custom markdown parsing inside the TUI to render code blocks, blockquotes, headings, bold, italic, and inline code natively in the terminal.
- **TUI Muted Content** — system output like `NO_REPLY` is now rendered dimmed and italicized to preserve visual hierarchy.

## v0.8.0

### Features
- **`kern import opencode`** — migrate sessions from OpenCode to kern. Reads OpenCode's SQLite, converts messages/parts to AI SDK ModelMessage format, validates pairing, writes JSONL.

### Fixes
- **Trim performance** — O(n) with WeakMap cache for per-message token sizes (was O(n²), slow on large imported sessions)
- **Telegram NO_REPLY** — suppress and delete placeholder message instead of sending

## v0.7.0

### Features
- **Heartbeat** — periodic `[heartbeat]` message every N minutes (configurable `heartbeatInterval`, default 60). Agent reviews notes, updates knowledge, messages operator if needed. TUI-only visibility (`♡` marker).
- **Message queue** — all messages serialized through a queue with 5-minute timeout. Same-channel messages injected mid-turn via `prepareStep`. Cross-channel messages wait in FIFO. Heartbeats deferred.
- **Same-channel injection** — send a follow-up while the agent is working, it sees your message at the next tool step wrapped in `<system-reminder>`. No waiting for the full turn to finish.
- **Kernel auto-update** — AGENTS.md ships with kern, versioned `<!-- kernel: v1.0 -->`. Updated automatically on `kern start` if a newer version is bundled.
- **Timestamps** — all messages tagged with `time:` in metadata. Agent can reason about time ("remind me in 30 minutes").
- **`kern logs`** — tail agent logs with `kern logs [name]`. Auto-selects agent.
- **Structured logging** — colored, timestamped logs across all components: kern, queue, runtime, telegram, slack, server. Startup/shutdown bookends.

### Changes
- Templates (AGENTS.md, KERN.md) moved to `templates/` in the package
- Startup header replaced with structured log lines
- All interfaces (Telegram, Slack, TUI, HTTP, heartbeat) route through message queue
- Telegram event flow restored via queue onEvent callback — tool calls show during processing
- Telegram multi-block: text → tools → text produces separate messages
- Tool display shows action for kern tool, userId for message tool
- Slack suppresses `(no text response)` alongside NO_REPLY
- Kern agents noted as loop-aware in KERN.md

## v0.6.3

### Fixes
- **Streaming actually works now** — `text-delta` events use `delta` field in AI SDK v6, not `text`. Was reading undefined since v0.1.0. Text now streams word-by-word instead of appearing all at once.

## v0.6.2

### Features
- **Auto-pair first user** — first person to message the bot becomes the operator. No code needed, silent pairing. Every user after goes through the code flow.
- **`kern pair` CLI command** — approve pairing codes from the command line: `kern pair <agent> <code>`. No agent interaction needed.

## v0.6.1

### Features
- **Non-interactive init** — `kern init <name> --api-key <key>` for automation. Defaults to openrouter + opus 4.6. Optional flags: `--provider`, `--model`, `--telegram-token`, `--slack-bot-token`, `--slack-app-token`.

## v0.6.0

### Features
- **Backup & restore** — `kern backup <name>` creates `.tar.gz` in `~/.kern/backups/`. `kern restore <file>` extracts, registers, warns on overwrite. Full agent portability — move agents between machines with memory intact.

## v0.5.0

### Features
- **Slack integration** — Bolt SDK + Socket Mode. DMs with pairing. Channels: agent reads all messages, only responds when @mentioned or relevant (NO_REPLY suppression). Replies post to channel directly. Markdown converted to Slack mrkdwn. Rich text blocks parsed for full message content.
- **Agent-to-agent awareness** — KERN.md teaches agents not to loop with other agents. NO_REPLY to break infinite volleys, let humans drive.
- **Documentation** — `docs/` with config, tools, interfaces, pairing, commands reference. Linked from KERN.md for agent self-reference.

### Fixes
- SSE keepalive pings every 15s — prevents TUI body timeout crash on long-lived connections

## v0.4.0

### Features
- **User pairing** — code-based user approval for Telegram. Unpaired users get a `KERN-XXXX` code, operator approves via agent with context, agent writes USERS.md.
- **`kern({ action: "pair" })`** — approve a pairing code from within the agent
- **`kern({ action: "users" })`** — list paired and pending users
- **USERS.md** — per-agent user directory with identity, role, guardrails. Created by `kern init`.
- **No more allowlist** — pairing replaces `telegram.allowedUsers` config. Everyone pairs, including the operator.
- **Message tool** — agent can proactively send messages to paired users on any channel. `message({ userId, interface, text })`.
- **Outgoing messages in TUI** — green `→` marker shows when agent sends a message to a channel.

### Changes
- Telegram adapter uses PairingManager instead of allowedUsers array
- PairedUser stores chatId for outgoing messages
- 10 built-in tools (was 8): added message, updated kern with pair/users actions
- KERN.md documents full pairing flow and operator identity
- TUI recognized as operator in system prompt — no pairing needed, full trust
- TUI layout flush left for all markers (◇ ◆ → and tool calls)

## v0.3.0

### Features
- **Daemon mode** — `kern start` / `kern stop` / `kern restart` to run agents in background with PID tracking
- **HTTP server per agent** — each agent runs an HTTP server on a random local port for TUI and future web UI
- **SSE event stream** — all events (text, tool calls, cross-channel messages) broadcast via Server-Sent Events
- **`kern tui`** — connects to running daemon via HTTP/SSE, auto-starts if needed, auto-selects if one agent
- **Cross-channel TUI** — see Telegram messages in real time from the TUI (yellow ◇ marker)
- **Agent registry** — `~/.kern/agents.json` auto-populated by init, start, and run commands
- **`kern list`** — show all registered agents with running state (green/red/dim dots), port numbers
- **`kern init` config mode** — re-run on existing agent to reconfigure (arrow-key select, masked passwords), auto-restart
- **Inquirer prompts** — arrow-key provider and model selection in init wizard
- **Startup verification** — `kern start` waits 2s, shows error log if agent crashes
- **Context window trimming** — sliding window over message history, configurable `maxContextTokens`
- **Persistent API usage** — token counts saved to `.kern/usage.json`, survives restarts
- **Status shows session vs context** — full session size and trimmed context window separately
- **Uniform channel metadata** — all messages (TUI, Telegram, Slack) tagged with `[via interface, channel, user]`
- **OpenRouter app headers** — requests show "kern-ai" in OpenRouter logs
- **Model list** — updated from OpenRouter leaderboard (Opus 4.6, Sonnet 4.6, MiMo, DeepSeek V3.2, GPT-5.4, Gemini 3.1 Pro, etc.)
- **`kern init` adopts existing repos** — adds `.kern/` without overwriting AGENTS.md, IDENTITY.md, etc.
- **`kern remove`** — unregister an agent (stops if running, doesn't delete files)
- **Help screen** — colorized command reference with `kern` or `kern help`

### Changes
- `kern` (no args) shows help instead of running in cwd
- `kern tui` always CLI, `kern start` runs Telegram/Slack in background
- `kern status` renamed to `kern list` (`status` still works as alias)
- All channels get metadata prefix — no special cases for TUI
- Default `maxContextTokens`: 40000 (estimated, ~160k real tokens)

### Fixes
- `kern restart` works (process.exit removed from daemon internals)
- TUI doesn't echo own messages from SSE broadcast
- TUI spinner only when sending, no CLEAR_LINE wiping cross-channel content
- Token estimate uses full JSON.stringify (was undercounting with text-only)
- `kern init` detects agents by registry name, not just path

## v0.2.0

### Features
- **WebFetch tool** — fetch URLs directly, no need for `curl` via bash
- **Kern self-management tool** — agent can check its own status, view config, inspect env vars via `kern({ action: "status" | "config" | "env" })`
- **Token tracking** — prompt and completion tokens tracked per session, shown in kern status
- **Tool scopes** — replace per-tool config with `toolScope: "full" | "write" | "read"`. New tools automatically available to all agents.
- **Context-aware messaging** — messages include `[via <interface>, <channel>, user: <id>]` metadata so the agent knows who's talking and where
- **Runtime context** — system prompt includes interface adaptation rules (brief on Telegram, detailed on CLI, professional in Slack channels)
- **Tool list injection** — available tools and descriptions injected into system prompt dynamically
- **KERN.md** — externalized runtime context file, editable per agent, ships with package as fallback
- **Telegram formatting** — markdown converted to Telegram HTML (bold, italic, code, blockquotes, lists) with plain text fallback
- **Telegram typing indicator** — stays active throughout long responses, refreshes every 4 seconds
- **Telegram tool visibility** — tool calls shown live (⚙ read, ⚙ bash...) then replaced by response
- **Version display** — shown in CLI header and kern tool status
- **Dual bin** — both `kern` and `kern-ai` commands work

### Fixes
- Descriptive error messages — rate limit, credits exhausted, auth failure, DNS errors shown clearly instead of generic "No output generated"
- Safe token usage tracking — won't crash if usage data unavailable

### Changes
- Renamed repo and npm package to `kern-ai`
- `toolScope` replaces `tools` array in config (legacy `tools` field ignored)
- 8 built-in tools (was 6): added webfetch, kern

## v0.1.0

First release.

### Features
- **CLI agent** with streaming TUI — live text, spinner, color-coded tool calls, blue diamond response marker
- **6 built-in tools** — bash, read, write, edit, glob, grep
- **Session persistence** — conversations saved as JSONL, resume across restarts
- **3 providers** — OpenRouter, Anthropic, OpenAI
- **Telegram adapter** — long polling, works behind NAT, user allowlist
- **`kern init` wizard** — scaffolds agent-kernel repo with config, secrets, git
- **CLI interface** — conversation history on startup, streaming responses
- **Agent kernel pattern** — AGENTS.md + IDENTITY.md as system prompt
