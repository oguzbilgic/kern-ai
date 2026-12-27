# Interfaces

kern supports multiple interfaces simultaneously. Every interface feeds into the same session with consistent metadata.

## Message metadata

All messages include context metadata prepended to the text:

```
[via <interface>, <channel>, user: <id>, time: <iso8601>]
```

Examples from human interfaces:

```
[via telegram, telegram:12345, user: 8105113489, time: 2026-04-06T14:30:00-07:00]
[via slack, #engineering, user: U04ABC, time: 2026-04-06T14:30:00-07:00]
[via matrix, matrix:!abc:example.com, user: @oguz:example.com, time: 2026-04-16T21:00:00-07:00]
[via nostr, nostr:npub1n03…p2sku, user: npub1n03…p2sku, time: 2026-09-06T18:30:00-07:00]
[via irc, irc:irc.example.com/#homelab, user: irc:irc.example.com/oguz, time: 2026-09-07T13:05:00-07:00]
[via googlechat, googlechat:spaces/AAAA/threads/BBBB, user: users/123456789012345678901, time: 2026-12-01T09:15:00-08:00]
[via web, web, user: tui, time: 2026-04-06T14:30:00-07:00]
[via tui, tui, user: tui, time: 2026-04-06T14:30:00-07:00]
```

Example from a system-generated message (heartbeat):

```
[via system, heartbeat, user: system, time: 2026-04-20T14:30:00-07:00]
```

The `time:` field is ISO 8601 in the host's local timezone with UTC offset. Override with the `timezone` config field (see [config](config.md)). Storage (logs, recall, session metadata) stays UTC regardless.

The agent sees who's talking, from which channel, and when — and adapts behavior accordingly via instructions in `KERN.md`.

### Interface reference

| `interface` | Typical `channel` | Source | Origin |
|-------------|-------------------|--------|--------|
| `telegram` | `telegram:<chatId>` | `src/interfaces/telegram.ts` | Telegram user |
| `slack` | `#channel-name` or `slack-dm:<userId>` | `src/interfaces/slack.ts` | Slack user |
| `matrix` | `matrix:<roomId>` | `src/interfaces/matrix.ts` | Matrix user |
| `nostr` | `nostr:<npub>` | `src/interfaces/nostr.ts` | Nostr DM sender |
| `irc` | `irc:<host>/<target>` | `src/interfaces/irc.ts` | IRC user (DM or channel) |
| `googlechat` | `googlechat:<space>` or `googlechat:<space>/threads/<id>` | `src/interfaces/google-chat.ts` | Google Chat user (DM or @mention in a space) |
| `cli` | `cli` | `src/interfaces/cli.ts` | CLI invocation |
| `web` | `web` | HTTP POST to `/message` | Web UI user |
| `tui` | `tui` | HTTP POST to `/message` | TUI client |
| `system` | `heartbeat` | `src/app.ts` runtime timer | Heartbeat injection |

Asynchronous completions that belong to a conversation — background job results from `bash({ background: true })` and sub-agent results from `spawn` — reuse the **origin's** envelope rather than a synthetic one, so the queue treats them as messages from that conversation and the reply goes back to the same chat. The body carries the source, e.g. `[job:job_a1b2c3d4 exited 0, 42s] npm test` or `[subagent:sa_a1b2c3d4 done, 42s]`. See [tools](tools.md#background-jobs) and [sub-agents](subagents.md#announces).

The set is extensible — plugins and future interfaces can introduce new values. The envelope format is the stable contract; specific `interface`/`channel` values depend on what's loaded at runtime.

## Metadata contract

The same metadata flows through three parallel surfaces. Every interface populates them, and every client consumes them.

### Surface 1 — Agent-facing text prefix

The text prefix described above (`[via <interface>, <channel>, user: <id>, time: <iso8601>]`) is prepended to every message before the model sees it. Built in `src/app.ts` from the internal message object fields. See the [Message metadata](#message-metadata) section for examples.

### Surface 2 — Internal message object

Messages enter the runtime via two paths:

**Adapter interfaces** (`src/interfaces/telegram.ts`, `slack.ts`, `matrix.ts`, `cli.ts`) construct an `IncomingMessage` (defined in `src/interfaces/types.ts`) and pass it to their `onMessage` callback:

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `text` | `string` | yes | Message body |
| `userId` | `string` | yes | Sender identifier (platform-specific) |
| `chatId` | `string` | yes | Conversation/room identifier (platform-specific) |
| `interface` | `string` | yes | Interface name — for example `telegram`, `slack`, `matrix`, `cli` |
| `channel` | `string` | no | Human-readable channel label used in the text prefix and SSE events |
| `attachments` | `Attachment[]` | no | Media files attached to the message |

**HTTP clients** (web UI, TUI) POST to the agent's `/message` endpoint with a flat JSON payload. The server maps fields directly into the runtime; there is no `chatId` on this path.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `text` | `string` | yes (unless `attachments`) | Message body |
| `userId` | `string` | no (defaults to `"tui"`) | Sender identifier |
| `interface` | `string` | no (defaults to `"tui"`) | Interface name, typically `"web"` or `"tui"` |
| `channel` | `string` | no (defaults to `"tui"`) | Channel label |
| `attachments` | `Attachment[]` | no | Base64-encoded attachments |
| `connectionId` | `string` | no | SSE connection ID to exclude from the echo broadcast |

The runtime itself also synthesizes messages for internal injections: `interface: "system"` for heartbeats (in `src/app.ts`). Background job and sub-agent completions are not synthetic — they reuse the envelope of the turn that started them (see the interface reference above).

### Surface 3 — SSE broadcast events

When a message arrives, the server broadcasts an SSE event to all connected clients (web UI, TUI, other tabs). Two event types carry metadata:

**`incoming`** — a message received from any interface:

| Field | Type | Description |
|-------|------|-------------|
| `type` | `"incoming"` | Event discriminator |
| `text` | `string` | Message body |
| `fromInterface` | `string?` | Source interface name (for example `telegram`, `slack`, `matrix`, `web`, `tui`, `cli`) |
| `fromUserId` | `string?` | Sender identifier |
| `fromChannel` | `string?` | Channel label |
| `media` | `MediaItem[]?` | Attached media (images/files as data URLs) |

**`outgoing`** — a message sent by the agent to an external interface via the `message` tool:

| Field | Type | Description |
|-------|------|-------------|
| `type` | `"outgoing"` | Event discriminator |
| `text` | `string` | Message body |
| `fromInterface` | `string?` | Target interface the message was sent to |
| `fromUserId` | `string?` | Target/recipient user identifier. Despite the `from*` name, this is the message's destination, not its origin. |

On the client side, the `StreamEvent` discriminated union in `web/lib/types.ts` models these SSE payloads. On the server side, `src/server.ts` defines `ServerEvent` (extends `StreamEvent` from `src/runtime.ts`).

### Per-interface population

How each interface populates the internal message fields and SSE events:

| Interface | `userId` | `chatId` | `channel` | `fromInterface` (SSE) |
|-----------|----------|----------|-----------|----------------------|
| telegram | `msg.from.id` (stringified) | `msg.chat.id` (stringified) | `telegram:<chatId>` | `telegram` |
| slack | `message.user` | `message.channel` | `#<name>` (channel) or `slack-dm:<userId>` (DM) | `slack` |
| matrix | `event.sender` (mxid) | `roomId` | `matrix:<roomId>` | `matrix` |
| nostr | sender `npub` | sender `npub` | `nostr:<npub>` | `nostr` |
| irc | `irc:<host>/<account>` or `irc:<host>/~<nick>` | `<host>/<nick-or-channel>` | `irc:<host>/<nick-or-channel>` | `irc` |
| googlechat | `users/<id>` | `spaces/<id>`, or `spaces/<id>/threads/<id>` in named spaces | `googlechat:<chatId>` | `googlechat` |
| cli | `"cli"` | `"cli"` | `"terminal"` | `cli` |
| tui | `"tui"` | — | `"tui"` | `tui` |
| web | `"tui"` | — | `"web"` | `web` |

Notes:
- Slack channel names are resolved via `conversations.info` — DMs use `slack-dm:<userId>` (unique per user, so one user's DM is never injected mid-turn into another's), channels use `#<channel-name>`.
- Matrix room IDs are opaque (`!abc:example.com`); the channel label prefixes them with `matrix:`.
- Nostr DMs have no room concept — a conversation *is* the counterparty, so `userId` and `chatId` are both the sender's `npub`.
- IRC nicks are not identities — anyone can claim one. The `userId` is keyed on the server-verified account from the IRCv3 `account-tag`; an unauthenticated sender gets `~<nick>` instead and is never auto-paired. Both are namespaced by server host so multiple IRC networks can't collide.
- TUI and web submit messages over HTTP without a `chatId` — they always represent the operator.
- Google Chat channels are per thread in named spaces, so a message in one thread is never folded into a turn for another. DMs and group chats use the space. The display name is never used as an identity: anyone can set it.

## TUI

Interactive terminal chat. Connects to a running agent via HTTP/SSE.

```bash
kern tui [path]
```

- Interface: `tui`, channel: `tui`, user: `tui`
- Always the operator (no pairing required)
- Auto-starts agent if not running
- Auto-selects agent if only one registered

## Web UI

Browser-based chat via the `kern web` static file server.

```bash
kern web start
```

- Interface: `web`, channel: `web`, user: `tui`
- Always the operator (no pairing required)
- Connect to agents directly from the sidebar by entering their URL and token

### Setup

```bash
kern web run      # run in foreground (for Docker)
kern web start    # start as background daemon
kern web stop     # stop daemon
kern web status   # check if running
```

### Architecture

- `kern web` serves only static files — no proxy, no auth
- Agents bind to `0.0.0.0` on sticky ports with their own auth tokens
- Connect to agents directly from the sidebar by entering their URL and token

### Authentication

`kern web` does not provide a separate authentication layer. It only serves the static Web UI.

Access control happens at the agent:

1. **Agent auth** — each agent has its own `KERN_AUTH_TOKEN` in `.kern/.env`, auto-generated on first agent start.

2. **Direct browser connection** — when connecting from the Web UI, users enter the agent URL and token in the sidebar. The browser connects to the agent directly.

### Adding agents

Agents are added in the sidebar ("Add server" with URL + token). There is no automatic discovery.

### Port and host

`kern web start --port 8080 --host 0.0.0.0` (both optional; these are the defaults). The same flags apply to `kern web run`.

## Telegram

Long polling bot. Works behind NAT, no public URL needed.

- Interface: `telegram`, channel: `telegram:<chatId>`, user: `<telegramUserId>`

### Setup

1. Message @BotFather on Telegram, create a bot, get the token
2. Add `TELEGRAM_BOT_TOKEN=...` to `.kern/.env`
3. Restart the agent

### Behavior

- Unpaired users get a pairing code
- Paired users can chat normally
- Responses stream with typing indicator
- Tool calls shown live (⚙), replaced by response
- Markdown converted to Telegram HTML
- Graceful shutdown: polling stops cleanly on SIGTERM
- 409 conflicts auto-retry after 5 seconds
- **Telegram Tool**: Agents with Telegram active have access to the `telegram` tool to view chat details (`chat`), list chat administrators (`admins`), check member status (`member`), pin or unpin messages (`pin`, `unpin`), add emoji reactions (`react`), or execute arbitrary Telegram Bot API methods (`raw`).

## Slack

Socket Mode connection. No public URL needed.

- Interface: `slack`, channel: `#channel-name` or `slack-dm:<userId>`, user: `<slackUserId>`

### Setup

1. Create a Slack app at https://api.slack.com/apps
2. Enable **Socket Mode** — generates an app-level token (`xapp-...`)
3. Add bot token scopes:
   - `chat:write`, `channels:read`, `channels:history`
   - `groups:read`, `groups:history`
   - `im:read`, `im:write`, `im:history`
   - Optional for full `slack` tool capabilities: `users:read`, `reactions:write`, `reactions:read`, `pins:read`, `bookmarks:read`
4. Install the app to your workspace — get bot token (`xoxb-...`)
5. Subscribe to bot events:
   - `message.channels`, `message.groups`, `message.im`
6. Add tokens to `.kern/.env`:
   ```
   SLACK_BOT_TOKEN=xoxb-...
   SLACK_APP_TOKEN=xapp-...
   ```
7. Invite the bot to channels
8. Restart the agent

### Behavior

- **DMs**: pairing required. Unpaired users get a code.
- **Channels**: reads ALL messages, only responds when @mentioned or directly relevant. Returns `NO_REPLY` to suppress.
- **Replies**: post directly to channel or DM (no threading).
- **Tool**: built-in `slack` tool allows inspecting channels, reading message history & threads, looking up users, viewing pins/bookmarks, and adding emoji reactions without posting unprovoked messages.
- Graceful shutdown: Socket Mode closes cleanly on SIGTERM.

## Matrix

Long-polled `/sync` against a Matrix homeserver (Synapse, Dendrite, Conduit, etc.). Works against public servers or a tailnet-local homeserver.

- Interface: `matrix`, channel: `matrix:<roomId>`, user: `<mxid>` (e.g. `@alice:example.com`)

### Setup

1. Create a user on your Matrix homeserver for the agent (admin `create-account`, shared-secret registration, or normal signup if open).
2. Log in once to grab an access token:
   ```bash
   curl -X POST https://matrix.example.com/_matrix/client/v3/login \
     -d '{"type":"m.login.password","identifier":{"type":"m.id.user","user":"myagent"},"password":"..."}'
   ```
3. Add to `.kern/.env`:
   ```
   MATRIX_HOMESERVER=https://matrix.example.com
   MATRIX_USER_ID=@myagent:example.com
   MATRIX_ACCESS_TOKEN=syt_...
   ```
4. Restart the agent. Invite it to a room from any Matrix client.

### Behavior

- Auto-accepts invites to rooms it's invited to
- Sends typing indicators while thinking
- Replies as formatted HTML (`org.matrix.custom.html`) with GFM tables, lists, and code blocks
- Inbound media attachments (images, audio, video, files) pass directly into the media digest pipeline
- **Pairing required everywhere.** Unpaired users (in DMs or group rooms) get a pairing code (same flow as Telegram/Slack). The code is sent once per `(user, room)` pair to avoid spam. This differs from Slack channels, which accept messages from any workspace member — Matrix rooms can span homeservers and federations, so kern treats every unknown sender as untrusted.
- **Group room behavior.** Once paired, responses follow the `KERN.md` group-room rules (mirrors Slack channel behavior). `NO_REPLY` to stay quiet.
- **Agents in shared rooms**: first-class — two kern agents can DM each other or coexist in a group room. Pairing codes auto-issue; operator approves via CLI.
- **Matrix Tool**: Agents with Matrix active have access to the `matrix` tool to inspect room history (`history`), send reactions (`react`), list joined rooms (`rooms`), create rooms/channels (`createRoom`), invite users (`invite`), pin/unpin dashboard widgets (`widget`), manage room state (`state`), or execute arbitrary REST requests (`raw`).
- **Outbound Messaging**: Send to Matrix users or rooms via the `message` tool with `interface: "matrix"`. Targeting an `@user:server` MXID resolves to an existing direct room via `m.direct` or creates a private 1:1 room; targeting a room ID (`!room:server`) or room alias (`#room:server`) delivers directly to that room.

### Limitations (MVP)

- **No E2E encryption.** Rooms with `m.room.encryption` state are joined but messages are skipped. Create unencrypted rooms for agents (Element: turn off encryption in room create advanced options).
- **Outbound media.** File and image sending from agent to Matrix is not yet supported (text/HTML only).

## Nostr

Encrypted direct messages over [Nostr](https://nostr.com) relays. No server to run, no account to create — the agent's identity is a keypair, and any Nostr client (Damus, Amethyst, Primal, Coracle, …) can DM it.

- Interface: `nostr`, channel: `nostr:<npub>`, user: `<npub>`

### Setup

1. Generate a keypair for the agent. Any Nostr client can do this, or:
   ```bash
   node -e 'const t=require("nostr-tools");const sk=t.generateSecretKey();console.log(t.nip19.nsecEncode(sk));console.log(t.nip19.npubEncode(t.getPublicKey(sk)))'
   ```
2. Add the secret key to `.kern/.env`:
   ```
   NOSTR_NSEC=nsec1...
   ```
3. Optionally pick relays in `.kern/config.json` (defaults to a few large public relays):
   ```json
   "nostrRelays": ["wss://relay.damus.io", "wss://nos.lol"]
   ```
   `NOSTR_RELAYS=wss://a,wss://b` in `.env` overrides the config list (useful for Docker).
4. Restart the agent. From your Nostr client, DM the agent's `npub`. The first sender is auto-paired as operator; everyone else gets a pairing code.

The agent's `npub` is logged at startup (`[nostr] identity npub1…`).

### Behavior

- **Both DM formats** in and out: modern NIP-17 gift-wrapped DMs (kind 1059, NIP-44 encryption, sender and recipient hidden from relays) and legacy NIP-04 (kind 4, every client supports it). Replies go back in whichever format the sender used.
- **Multi-relay.** Subscribes to every configured relay, dedupes by event id, publishes replies to all connected relays. One reachable relay is enough.
- **Reconnects** with backoff. Missed DMs are replayed on resubscribe (`since` cursor), so a relay blip doesn't lose messages.
- **Pairing** works like Telegram/Slack DMs — gated per sender `npub`. The `message` tool can DM any paired `npub` proactively.
- **Private deployments.** Point `nostrRelays` at a single self-hosted relay on your tailnet (e.g. [khatru](https://github.com/fiatjaf/khatru), [nostr-rs-relay](https://github.com/scsibug/nostr-rs-relay)) and nothing ever touches a public server. Relays don't federate — traffic goes only where you point it.

### Limitations (MVP)

- **No group channels** (NIP-28 kind 42 / NIP-29). DMs only.
- **NIP-04 leaks metadata.** Kind 4 exposes sender and recipient to relays (not content). Clients that only speak NIP-04 get that tradeoff; NIP-17 senders don't.
- **No media, reactions, or typing indicators.** Plain text turns only.
- **Relay size limits.** Public relays cap events around 64–100 KB; very long replies may be rejected by some relays (publish succeeds if any relay accepts).

## Discord

Direct integration via Discord Bot API gateway.

### Setup

1. Create a Discord application at the [Discord Developer Portal](https://discord.com/developers/applications).
2. Create a Bot under the Application settings.
3. Under **Privileged Gateway Intents**, enable **Message Content Intent**.
4. In `.kern/.env`:
   ```bash
   DISCORD_TOKEN=your-discord-bot-token
   ```
5. Invite the bot to your server with permissions to View Channels, Send Messages, and Read Message History.
6. Restart the agent.

### Behavior

- **Direct Messages (DMs)**: Gated by pairing (same flow as Telegram/Slack). Unpaired users receive a pairing code.
- **Guild / Server Channels**: Responds when @mentioned (either direct user mention or via bot role). Set `"discordMentionOnly": false` in config or `DISCORD_MENTION_ONLY=false` in `.env` to receive all channel messages.
- **Message Chunking**: Discord's 2,000-character limit is automatically split across clean message boundaries (newlines/spaces).
- **Attachments**: Supports images, audio, video, and document uploads up to 25 MB.
- **Outbound Messaging**: Send to Discord users or channels via the `message` tool with `interface: "discord"`.
- **Discord Tool**: Agents with Discord active have access to the `discord` tool to read channel or DM history (`history`), add reactions (`react`), inspect pinned messages (`pins`), fetch user info (`user`), or execute arbitrary REST requests (`raw`).

## IRC

Plain IRC — any network, or your own server on the tailnet. No dependencies beyond Node's `net`/`tls`: raw protocol with IRCv3 capability negotiation.

- Interface: `irc`, channel: `irc:<host>/<target>`, user: `irc:<host>/<account>`

### Setup

1. Set a connection URL in `.kern/config.json`:
   ```json
   "irc": "ircs://myagent@irc.example.com:6697/#homelab"
   ```
   `IRC_URL=...` in `.env` overrides it (useful for Docker).
2. Restart the agent. It connects, joins the listed channels, and DMs work immediately. The first *authenticated* sender is auto-paired as operator; everyone else gets a pairing code.

URL anatomy:

```
ircs://nick:password@host:6697/#chan1,#chan2
│      │    │        │    │     └── channels, comma-separated (# optional)
│      │    │        │    └──────── port (default 6667 plain, 6697 TLS)
│      │    │        └───────────── server host
│      │    └────────────────────── server password, sent as PASS (optional)
│      └─────────────────────────── nick (default "kern")
└────────────────────────────────── irc:// plain, ircs:// TLS
```

Multiple networks: whitespace-separate whole URLs (commas already separate channels).

```json
"irc": "ircs://myagent@irc.libera.chat:6697/#kern ircs://myagent@irc.internal:6697/#ops"
```

### Behavior

- **DMs are gated by pairing**, like Telegram/Slack/Nostr. Channels are open.
- **Channels deliver all messages.** Just like Slack and Matrix rooms, the agent receives every message in configured channels so it maintains context. The agent prompt instructs it to only respond when addressed, mentioned, or when it has something useful to say, and use `NO_REPLY` otherwise. A leading `nick:` address is stripped before the message reaches the model.
- **Identity is the account, not the nick.** See below.
- **Markdown is converted** to IRC control codes — bold, italic, monospace. Headers become bold, tables lose their separator rows, code fences are unwrapped, links render as `label <url>`.
- **Lines are wrapped** to stay under the 512-byte protocol limit (splitting on word boundaries, never mid-codepoint) and sent about 4/sec so the server doesn't flood-kick. Very long replies are truncated with a notice.
- **Reconnects** with jittered exponential backoff, up to a minute. Nick collisions retry with underscore suffixes.
- **`/me` actions** arrive as `* nick does something`. Other CTCP is ignored.
- **`message` tool** can address any `<host>/<target>` — a paired nick or a channel the agent is in.

### Identity and spoofing

IRC nicks are not identities. Anyone can `/nick oguz` the moment you disconnect. So the sender is keyed on the server-verified account from the IRCv3 `account-tag`, never on the nick:

| Sender | userId | Auto-pairs? |
|---|---|---|
| Logged in to a server account | `irc:<host>/<account>` | Yes, if first user |
| Not logged in | `irc:<host>/~<nick>` | Never |

Unauthenticated senders always go through a pairing code, and the tilde is visible to the agent so it knows the name is unverified. Both forms are namespaced by server host, so the same account name on two networks stays two different users.

This depends on the server supporting `account-tag` (Ergo, Solanum/Libera, InspIRCd, UnrealIRCd all do) and the user actually being logged in. On a server without it, every sender is unauthenticated and nothing auto-pairs.

### Limitations

- **No SASL.** The agent authenticates with a server `PASS` if given one; it can't log in to a NickServ account. This affects the agent's own identity, not its ability to verify senders.
- **No media.** Text only.
- **No history replay.** Messages sent while the agent is disconnected are lost — IRC has no store-and-forward (barring server-side history extensions, which aren't used).
- **No streaming.** Replies arrive as complete messages, not token by token.

## Google Chat

A Google Chat app that receives events from a Cloud Pub/Sub **pull** subscription and replies through the Chat API. Every connection is outbound HTTPS, so it works on a host with no inbound network access: no webhook, no public URL.

- Interface: `googlechat`, channel: `googlechat:spaces/<id>` (DMs, group chats) or `googlechat:spaces/<id>/threads/<id>` (named spaces), user: `users/<id>`

### Setup

You need a Google Cloud project in the same Google Workspace organization as the people who will talk to the agent. The names below (`my-project`, `kern-chat`, `kern-chat-sub`) are placeholders.

1. **Enable APIs.** In the Google Cloud console, enable the **Google Chat API** and the **Cloud Pub/Sub API**.
2. **Create a topic.** Pub/Sub → Topics → Create topic, e.g. `kern-chat`. Use one topic per Chat app.
3. **Create a pull subscription.** Pub/Sub → Subscriptions → Create: topic `kern-chat`, delivery type **Pull**, acknowledgement deadline **60 seconds**, and turn on **exactly-once delivery** (recommended). Note the full name: `projects/my-project/subscriptions/kern-chat-sub`.
4. **Create a service account for kern.** IAM → Service accounts → Create, e.g. `kern-chat`. Give it **no project roles**. Then, on the *subscription's* Permissions (not the topic, not the project), grant it **Pub/Sub Subscriber** (`roles/pubsub.subscriber`).
5. **Create a key.** On the service account, Keys → Add key → JSON. Store the file on the agent's host only, readable by the agent alone (`chmod 600`). Never commit it or paste it into `.env`.
6. **Configure the Chat app.** APIs & Services → Google Chat API → Configuration:
   - "Build this Chat app as a Google Workspace add-on" is on by default and can't be changed after the first save. kern understands both event formats, but the choice decides which account publishes to the topic (next step).
   - App name, avatar URL, description.
   - Functionality: turn on **Join spaces and group conversations** (leave it off for DMs only).
   - Connection settings: **Cloud Pub/Sub**, topic `projects/my-project/topics/kern-chat`.
   - Markup syntax: **Markdown** (kern falls back to Chat's classic syntax automatically if Markdown is unavailable).
   - Visibility: **Make this Chat app available to specific people and groups** and list only the people who should use it.
7. **Let Chat publish to the topic.** On the topic's Permissions, grant **Pub/Sub Publisher** to the account Chat publishes as:
   - Add-on apps (the default): the project's Workspace add-ons service agent, `service-<project-number>@gcp-sa-gsuiteaddons.iam.gserviceaccount.com`. It appears on the Configuration page after you save the app.
   - Classic Chat apps: `chat-api-push@system.gserviceaccount.com`. You can grant this one before saving the app.

   If Chat shows "<app> not responding" and kern logs nothing, this grant is the first thing to check. Grant Publisher to nobody else: anyone who can publish to this topic can forge Chat events, including the sender's identity.
8. **Admin console** (a Google Workspace admin): Apps → Google Workspace → Google Chat → **Chat apps**, set **Allow users to install Chat apps** to On for the organizational unit the users are in. If your domain restricts Marketplace apps to an allowlist, also add the app under Apps → Google Workspace Marketplace apps → Apps list → Allowlist.
9. **Configure kern** in `.kern/.env` (or the container environment):
   ```
   GOOGLE_CHAT_SUBSCRIPTION=projects/my-project/subscriptions/kern-chat-sub
   GOOGLE_CHAT_CREDENTIALS=/run/secrets/kern-chat-sa.json
   ```
10. Restart the agent, then DM the app from Google Chat (search for it by name under Apps).

Permissions, in short: Chat (as the account from step 7) publishes to the topic; kern's service account subscribes to the subscription and calls the Chat API as the app with the `chat.bot` scope, which needs no IAM role and no admin approval. Only [hearing every space message](#hearing-every-space-message-as-an-app) needs an administrator.

### Environment

| Variable | Required | Meaning |
|---|---|---|
| `GOOGLE_CHAT_SUBSCRIPTION` | yes | Full subscription name, `projects/<project>/subscriptions/<sub>`. Setting it turns the channel on. |
| `GOOGLE_CHAT_CREDENTIALS` | no | Path to the service account key file. Falls back to `GOOGLE_APPLICATION_CREDENTIALS`. |
| `GOOGLE_CHAT_EVENTS_TOPIC` | user mode only | `projects/<project>/topics/<topic>`. In app mode it turns on [hearing every space message](#hearing-every-space-message-as-an-app). |
| `GOOGLE_CHAT_MAX_EVENT_AGE` | no | Seconds. Older events are dropped (default `900`; `0` processes any age). |

The key is read from the file at startup and never logged. kern warns if the file is readable by group or others. In Docker, mount it read-only and owned by the image's `agent` user, or the agent can't read a `chmod 600` file (`docker run --rm --entrypoint id <image>` shows the uid, 1001 in the current image):

```bash
docker run -v /srv/kern/kern-chat-sa.json:/run/secrets/kern-chat-sa.json:ro \
  -e GOOGLE_CHAT_CREDENTIALS=/run/secrets/kern-chat-sa.json ...
```

### Access

- **Standard pairing for DMs.** The first user to message a fresh agent in a DM is auto-paired into `.kern/pairing.json`. Any subsequent unpaired DM sender receives a `KERN-XXXX` pairing code and is not delivered to the agent until approved with `kern({ action: "pair", code: "KERN-XXXX" })`.
- **Spaces stay open on @mention.** Just like Telegram, Slack, Discord, and IRC group rooms, spaces do not require per-user pairing; anyone who `@mention`s the app in a space can talk to it. Use Chat app visibility settings (step 6) to restrict who can install or message the app in your Workspace.
- **Stable user IDs.** Senders are identified by `users/<id>` (not email or display name), matching `.kern/pairing.json` and `USERS.md`.
- **Other apps** (sender type `BOT`) are ignored.
- **Spaces are visible to everyone in them.** When someone mentions the agent in a space, the reply is visible to every member, external guests included. The agent has one session across all chats and channels, so a space reply can draw on something said in a DM. Leave **Join spaces and group conversations** off (step 6) for a DM-only app.

### Behavior

- **[Chat commands](chat-commands.md)** such as `/restart` run only for paired senders, in a DM or a group chat. In a named space they never run: an @mentioned app replies with the reason, and a command with no @mention is ignored. This applies in user mode too.
- **DMs** deliver every message. **Spaces and group chats** deliver only messages that @mention the app: Google Chat doesn't send apps the rest unless you turn on [every space message](#hearing-every-space-message-as-an-app). This differs from Slack, Matrix and IRC (which see every message) and matches Discord's default. The mention itself is stripped from the text.
- **Replies** go to the same DM, or the same thread in a named space. Only the final reply is posted (no streamed intermediate text); Chat apps have no typing indicator.
- **Formatting**: replies are sent as Markdown (`markupSyntax: MARKUP_SYNTAX_MARKDOWN`). If the API rejects that, kern converts to Chat's classic syntax (`*bold*`, `_italic_`, `<url|text>`) for the rest of the run.
- **Long replies** are split at 4,000 characters on line or word boundaries (code fences are closed and reopened across a split) and posted about one per second, which is Chat's write limit per space. `429` and `5xx` responses are retried with backoff.
- **Attachments**: files uploaded in Chat are downloaded (up to 50 MB) and passed to the media pipeline. Files shared from Google Drive can't be fetched with app credentials; the agent sees `[attachment: <name> (Drive file, not downloaded)]`.
- **Added to or removed from a space** is logged; nothing is posted.
- **Delivery**: each Pub/Sub message is acknowledged only after the reply is posted, and its lease is extended while it waits in the queue and while the turn runs. In-process duplicates (redeliveries, or the same Chat message published twice) are dropped using the Chat message name (last 2,000 kept in memory). `/restart` is acknowledged before it runs, so a redelivery can't repeat it. If posting a reply fails with a network error, a timeout, `429` or `5xx`, kern retries for about two and a half minutes (holding the lease) before giving up, logging it and acknowledging the message.
- **Backlog**: events older than `GOOGLE_CHAT_MAX_EVENT_AGE` (15 minutes by default) are dropped, so an agent that was down for a day doesn't answer old messages.
- **`message` tool**: `interface: "googlechat"` with a paired `users/<id>` (resolved via pairing `chatId`, DM cache, or `spaces:findDirectMessage`), a `spaces/<id>`, or a `spaces/<id>/threads/<id>`.
- **Errors**: if a turn fails, a DM gets the error text and a space gets only "Something went wrong while handling that message." (a space can include people outside the DM). A `401`, `403` or `404` on pull is retried every 5 minutes and `kern status` shows the error; check the subscription name and the Subscriber role. Other errors retry with backoff, and every request has a timeout.

### Hearing every space message as an app

A Chat app can also hear space messages that don't @mention it, without signing in as a user. A Workspace administrator approves the `https://www.googleapis.com/auth/chat.app.messages.readonly` scope once, and kern then keeps one [Google Workspace Events API](https://developers.google.com/workspace/events/guides/events-chat) subscription per named space and group chat the app is in.

Setup, on top of the steps above:

1. In the app's Google Cloud project, enable the **Google Workspace Events API** and the **Google Workspace Marketplace SDK**.
2. On kern's service account, Advanced settings → **Create Google Workspace Marketplace-compatible OAuth client**.
3. In the Marketplace SDK's App Configuration, set visibility to **Private**, installation to **Individual + admin install** and the integration to **Chat app**, and add the scope above. Then complete the Store Listing page and publish. A private app is published within your organization without a Google review.
4. An administrator installs the app and approves the scope ([Google's steps](https://developers.google.com/workspace/chat/authenticate-authorize-chat-app#admin-approval)). Trusting the OAuth client under App access control isn't enough. Leave the app on for the whole organization: limited to some organizational units, the Admin console still shows the scope as granted but Google refuses it. The app only hears spaces it has been added to.
5. On the topic from step 2 of the setup, also grant **Pub/Sub Publisher** to `chat-api-push@system.gserviceaccount.com`, which publishes the space messages. Add-on apps have only the add-ons service agent there so far.
6. Point kern at that topic, the one its Pub/Sub subscription reads, and restart:
   ```
   GOOGLE_CHAT_EVENTS_TOPIC=projects/my-project/topics/kern-chat
   ```

What changes:

- **Paired senders are heard without an @mention.** Unpaired senders are ignored silently unless they @mention the app, which still works for anyone in the space. Group-room rules and `NO_REPLY` apply, and each message heard is a turn.
- **@mentions stay in the text** of space messages, so the agent can tell what was meant for it or for another app. Text that starts with `/` or `!`, or a bare mention, is still stripped. After a restart, a message that mentions only another app is skipped until kern has posted or been @mentioned once: that is how it learns its own user ID.
- **Files need an @mention.** Google doesn't let an app download files from messages that don't mention it. The agent sees the file's name and can ask for it to be sent again with a mention.
- **Subscriptions follow the app.** kern creates the missing ones at startup and when the app is added to a space, deletes a space's when the app is removed, and checks every 12 hours to renew any with less than 2 days left (they last up to 7). DMs need none.
- **If approval is missing or revoked**, or Google refuses to let the app read a message, DMs and @mentions keep working. The log and `kern status` show what Google refused, and kern tries again every 5 minutes. Messages sent in the meantime aren't delivered later.

### User mode (the agent as a real Workspace user)

Instead of a Chat app, the agent can sign in as its own Google Workspace user (for example `agent@example.com`), the same way it would for Gmail or Drive. It then hears every message in the spaces it belongs to, not just @mentions, and can react, read history, create spaces and upload files. Its messages appear as that user, with no "App" badge.

kern switches to user mode when `GOOGLE_CHAT_CREDENTIALS` points at an `authorized_user` file (an OAuth client ID, client secret and refresh token) instead of a service account key:

```json
{ "type": "authorized_user", "client_id": "...", "client_secret": "...", "refresh_token": "..." }
```

Events still arrive over Pub/Sub, outbound only, but they come from a [Google Workspace Events API](https://developers.google.com/workspace/events/guides/events-chat) subscription rather than from a Chat app. On start, kern makes sure one subscription delivers new messages from **every space the user is in** (`//chat.googleapis.com/spaces/-`) to `GOOGLE_CHAT_EVENTS_TOPIC`, creating it if missing, reactivating it if suspended, and renewing it before it expires (they last up to 7 days without resource data). Each notification carries only the message name; kern fetches the message with the user's token.

Setup:

1. In a billing-enabled Google Cloud project, enable the **Google Chat API** (configuring its App name, Avatar URL and Description), **Google Workspace Events API** and **Cloud Pub/Sub API**, and create an OAuth client (type Desktop). Use an **Internal** consent screen if you can; an External app in Testing status gets refresh tokens that expire after 7 days.
2. In the same Google Cloud project as the OAuth client, create a Pub/Sub topic and a pull subscription for this agent alone. Grant `chat-api-push@system.gserviceaccount.com` **Pub/Sub Publisher** (`roles/pubsub.publisher`) on the topic, and the agent's user **Pub/Sub Subscriber** on the subscription. Use one topic per agent: it carries every message the user can see.
3. Sign the user in once and keep the refresh token. Scopes: `chat.messages`, `chat.spaces`, `chat.memberships`, `chat.messages.reactions`, `pubsub`, and `openid` (kern reads the user's ID from it).
4. Configure kern:
   ```
   GOOGLE_CHAT_CREDENTIALS=/run/secrets/agent-google-user.json
   GOOGLE_CHAT_SUBSCRIPTION=projects/my-project/subscriptions/agent-events
   GOOGLE_CHAT_EVENTS_TOPIC=projects/my-project/topics/agent-events
   ```

Behaviour differences from app mode:

- **Every message** in the user's spaces is delivered, with no @mention gate. The agent's own messages and other apps' messages are dropped. Group-room rules and `NO_REPLY` apply, as in Slack and Matrix.
- **Spaces deliver paired senders only.** Unpaired senders in a space are ignored silently; no pairing code is posted there, so busy spaces aren't spammed. DMs pair as before.
- **Cards** can't be sent with user credentials unless the project's Chat app is also a member of the space. Markdown (including tables) and file attachments work.

### Agent tool

When the interface is running, the agent has a `googlechat` tool: `spaces`, `history`, `get`, `react`, `unreact`, `members`, `createSpace`, `addMember`, `upload` (a local file, posted as an attachment) and `raw` (any Chat API v1 request). In app mode, Google refuses actions that need user credentials, such as history and reactions; the tool returns Google's error.

### Limitations

- In app mode, kern sends text replies only. User mode can upload files with the `googlechat` tool.
- No dialogs, cards or slash-command registration (Pub/Sub apps are asynchronous).
- App mode doesn't see space messages that don't mention it unless an administrator [approves that](#hearing-every-space-message-as-an-app). User mode does (see above).
- Display names aren't shown to the agent; it sees `users/<id>`. Record who people are in `USERS.md`.
App mode doesn't see space messages that don't mention it. User mode does (see above).
- Display names aren't shown to the agent; it sees `users/<id>`. Record who people are in `USERS.md`.
