import { createHash, randomUUID } from "crypto";
import type { Attachment, Interface, StartOptions } from "./types.js";
import type { PairingManager } from "../pairing.js";
import { loadGoogleCredentials, RefreshTokenSource, ServiceAccountTokenSource, type TokenSource } from "./google-auth.js";
import { setGoogleChatClient } from "../plugins/googlechat/tools.js";
import { log } from "../log.js";
import { isNoReply, stripAnsi } from "../util.js";

/**
 * Google Chat interface: receives Chat app events from a Cloud Pub/Sub pull
 * subscription and replies through the Chat REST API as the app (chat.bot).
 * Outbound HTTPS only, so it works on hosts with no inbound network access.
 *
 * Access uses kern's standard PairingManager: DMs auto-pair the first user
 * overall or issue a KERN-XXXX pairing code; spaces stay open on @mention.
 *
 * User mode: when the credentials file is an `authorized_user` refresh token
 * instead of a service-account key, the agent is a real Workspace user. Events
 * then come from a Google Workspace Events API subscription to every space the
 * user is in (`//chat.googleapis.com/spaces/-`), published to the same Pub/Sub
 * pull subscription. The agent hears every message in its spaces (no @mention
 * gate), its own messages are dropped, and space senders must be paired.
 *
 * App mode can hear every space message too: with GOOGLE_CHAT_EVENTS_TOPIC set
 * and an administrator's one-time approval of `chat.app.messages.readonly`,
 * kern keeps one Events API subscription per space the app is in. Unmentioned
 * messages must come from paired senders; @mentions still work for anyone.
 *
 * Chat commands such as /restart run only for paired senders, in a DM or a
 * group chat, never in a named space.
 *
 * Config via env:
 *   GOOGLE_CHAT_SUBSCRIPTION    projects/<project>/subscriptions/<sub>
 *   GOOGLE_CHAT_CREDENTIALS     key file path (falls back to GOOGLE_APPLICATION_CREDENTIALS)
 *   GOOGLE_CHAT_EVENTS_TOPIC    projects/<project>/topics/<topic> the Events API publishes to (required in
 *                               user mode; in app mode, turns on hearing every space message)
 *   GOOGLE_CHAT_MAX_EVENT_AGE   optional seconds, default 900
 */

export const SCOPES = [
  "https://www.googleapis.com/auth/pubsub",
  "https://www.googleapis.com/auth/chat.bot",
];
/** App mode, every space message. Needs a Workspace administrator's approval, so it gets its own token. */
export const APP_MESSAGES_SCOPE = "https://www.googleapis.com/auth/chat.app.messages.readonly";
const PUBSUB_API = "https://pubsub.googleapis.com/v1";
const CHAT_API = "https://chat.googleapis.com/v1";
const CHAT_UPLOAD_API = "https://chat.googleapis.com/upload/v1";
const EVENTS_API = "https://workspaceevents.googleapis.com/v1";
const USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo";

/** User mode: one Events API subscription covers every space the user is a member of. */
export const ALL_SPACES_TARGET = "//chat.googleapis.com/spaces/-";
export const USER_EVENT_TYPES = ["google.workspace.chat.message.v1.created"];
const BATCH_CREATED = "google.workspace.chat.message.v1.batchCreated";
/** Events about a subscription itself: suspended, expirationReminder, expired. */
const SUBSCRIPTION_EVENT = "google.workspace.events.subscription.v1.";
/** Renew when less than this is left. Subscriptions without resource data last up to 7 days. */
const RENEW_BEFORE_MS = 2 * 24 * 3600_000;
const RENEW_CHECK_MS = 12 * 3600_000;
const RENEW_RETRY_MS = 5 * 60_000;
const SPACE_CACHE_MAX = 1000;

/** Chat caps a whole message at 32,000 bytes. 4,000 chars is at most 16,000 bytes of UTF-8. */
export const CHUNK_LIMIT = 4000;
export const MAX_FILE_SIZE = 50 * 1024 * 1024; // 50MB, same as Slack and Matrix
const DEFAULT_MAX_EVENT_AGE_SEC = 900;
const ACK_DEADLINE_SEC = 60;
const DONE_KEYS_KEPT = 2000;
const PULL_TIMEOUT_MS = 120_000;
const API_TIMEOUT_MS = 30_000;
const MEDIA_TIMEOUT_MS = 120_000;
const AUTH_ERROR_RETRY_MS = 5 * 60_000;
const REPLY_RETRIES = 9; // 151 s of backoff (1+2+4+8+16+30x4), all under the lease

export const SPACE_ERROR_TEXT = "Something went wrong while handling that message.";
export const COMMAND_REFUSED_TEXT = "Commands only work for people paired with me, in a DM or a group chat.";

// Names from the event end up in request paths and logs, so only the shapes
// Google actually uses are accepted.
const SPACE_NAME = /^spaces\/[A-Za-z0-9_-]+$/;
const THREAD_NAME = /^spaces\/[A-Za-z0-9_-]+\/threads\/[A-Za-z0-9_-]+$/;
const USER_NAME = /^users\/[A-Za-z0-9_-]+$/;
const MESSAGE_NAME = /^spaces\/[A-Za-z0-9_-]+\/messages\/[A-Za-z0-9_.-]+$/;
const SUBSCRIPTION_NAME = /^subscriptions\/[A-Za-z0-9_-]+$/;
const TOPIC_NAME = /^projects\/[^/]+\/topics\/[^/]+$/;
const EMAIL = /^[^\s@<>()\[\],;:"\\]+@[A-Za-z0-9.-]+$/;

export function isSafeResourceName(name: string): boolean {
  return /^[A-Za-z0-9_\-=+/.]+$/.test(name) && !name.split("/").some((seg) => seg === "" || seg === "." || seg === "..");
}

/** Text from the event that goes into the agent's message: one line, no brackets, capped. */
export function cleanLabel(value: string, max = 200): string {
  return value.replace(/[\u0000-\u001f\u007f\[\]]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

// ---------------------------------------------------------------------------
// Event normalising: Workspace add-on format and the classic Chat format
// ---------------------------------------------------------------------------

export interface ChatUser {
  name: string;
  email?: string;
  displayName?: string;
  type?: string;
}

export interface ChatSpace {
  name: string;
  spaceType?: string;
  type?: string;
  singleUserBotDm?: boolean;
}

export interface ChatAttachmentRef {
  contentName?: string;
  contentType?: string;
  resourceName?: string;
  isDrive: boolean;
}

export interface ChatEvent {
  kind: "message" | "added" | "removed" | "other";
  eventTime?: string;
  user?: ChatUser;
  space?: ChatSpace;
  message?: {
    name?: string;
    text: string;
    argumentText?: string;
    threadName?: string;
    mentionsBot: boolean;
    isSlashCommand: boolean;
    attachments: ChatAttachmentRef[];
  };
}

function pickUser(u: any): ChatUser | undefined {
  if (!u || typeof u.name !== "string" || !USER_NAME.test(u.name)) return undefined;
  return {
    name: u.name,
    email: typeof u.email === "string" && EMAIL.test(u.email) ? u.email : undefined,
    displayName: typeof u.displayName === "string" ? u.displayName : undefined,
    type: typeof u.type === "string" ? u.type : undefined,
  };
}

function pickSpace(s: any): ChatSpace | undefined {
  if (!s || typeof s.name !== "string" || !SPACE_NAME.test(s.name)) return undefined;
  return {
    name: s.name,
    spaceType: typeof s.spaceType === "string" ? s.spaceType : undefined,
    type: typeof s.type === "string" ? s.type : undefined,
    singleUserBotDm: s.singleUserBotDm === true,
  };
}

/** The Chat apps a message @mentions, each once. */
function mentionedApps(m: any): any[] {
  const annotations: any[] = Array.isArray(m?.annotations) ? m.annotations : [];
  const apps = annotations.map((a) => (a?.type === "USER_MENTION" ? a.userMention?.user : undefined)).filter((u) => u?.type === "BOT");
  return [...new Map(apps.map((u) => [u.name, u])).values()];
}

/** Whether a message @mentions a Chat app: any app, or only `app` (users/<id>) when given. */
function mentionsApp(m: any, app?: string): boolean {
  return mentionedApps(m).some((u) => !app || u.name === app);
}

function pickMessage(m: any): ChatEvent["message"] | undefined {
  if (!m || typeof m !== "object") return undefined;
  const annotations: any[] = Array.isArray(m.annotations) ? m.annotations : [];
  const mentionsBot = mentionsApp(m);
  const isSlashCommand = Boolean(m.slashCommand) || annotations.some((a) => a?.type === "SLASH_COMMAND");
  const rawAttachments: any[] = Array.isArray(m.attachment) ? m.attachment : [];
  const attachments: ChatAttachmentRef[] = rawAttachments.map((a) => ({
    contentName: typeof a?.contentName === "string" ? cleanLabel(a.contentName) || undefined : undefined,
    contentType: typeof a?.contentType === "string" && /^[\w.+-]+\/[\w.+-]+$/.test(a.contentType) ? a.contentType : undefined,
    resourceName: typeof a?.attachmentDataRef?.resourceName === "string" && isSafeResourceName(a.attachmentDataRef.resourceName)
      ? a.attachmentDataRef.resourceName
      : undefined,
    isDrive: Boolean(a?.driveDataRef) || a?.source === "DRIVE_FILE",
  }));
  return {
    name: typeof m.name === "string" && MESSAGE_NAME.test(m.name) ? m.name : undefined,
    text: typeof m.text === "string" ? m.text : "",
    argumentText: typeof m.argumentText === "string" ? m.argumentText : undefined,
    threadName: typeof m.thread?.name === "string" && THREAD_NAME.test(m.thread.name) ? m.thread.name : undefined,
    mentionsBot,
    isSlashCommand,
    attachments,
  };
}

/** Normalise a decoded Pub/Sub payload from either Chat app type into one shape. */
export function normalizeEvent(raw: any): ChatEvent {
  if (!raw || typeof raw !== "object") return { kind: "other" };

  // Workspace add-on format: { commonEventObject, chat: { user, space, eventTime, <one payload> } }
  if (raw.chat && typeof raw.chat === "object") {
    const chat = raw.chat;
    const base = { eventTime: chat.eventTime, user: pickUser(chat.user) };
    if (chat.messagePayload) {
      const message = pickMessage(chat.messagePayload.message);
      const space = pickSpace(chat.messagePayload.space) || pickSpace(chat.space) || pickSpace(chat.messagePayload.message?.space);
      return { kind: "message", ...base, space, message };
    }
    if (chat.addedToSpacePayload) {
      return { kind: "added", ...base, space: pickSpace(chat.addedToSpacePayload.space) || pickSpace(chat.space) };
    }
    if (chat.removedFromSpacePayload) {
      return { kind: "removed", ...base, space: pickSpace(chat.removedFromSpacePayload.space) || pickSpace(chat.space) };
    }
    return { kind: "other", ...base, space: pickSpace(chat.space) };
  }

  // Classic format: { type, eventTime, user, space, message }
  const base = { eventTime: raw.eventTime, user: pickUser(raw.user), space: pickSpace(raw.space) || pickSpace(raw.message?.space) };
  switch (raw.type) {
    case "MESSAGE": return { kind: "message", ...base, message: pickMessage(raw.message) };
    case "ADDED_TO_SPACE": return { kind: "added", ...base };
    case "REMOVED_FROM_SPACE": return { kind: "removed", ...base };
    default: return { kind: "other", ...base };
  }
}

export function isDirectMessage(space: ChatSpace): boolean {
  return space.spaceType === "DIRECT_MESSAGE" || space.type === "DM" || space.singleUserBotDm === true;
}

/** Named spaces (not DMs, not group chats) are where replies go into the thread. */
export function isNamedSpace(space: ChatSpace): boolean {
  if (isDirectMessage(space)) return false;
  if (space.spaceType) return space.spaceType === "SPACE";
  return space.type === "ROOM";
}

/** The identity the agent sees in the envelope: users/<id> (stable across email renames). Never displayName. */
export function senderId(user: ChatUser): string {
  return user.name;
}

// ---------------------------------------------------------------------------
// Formatting and splitting
// ---------------------------------------------------------------------------

/**
 * Transform only the prose parts of markdown, leaving fenced code blocks and
 * inline code untouched.
 */
function mapOutsideCode(text: string, fn: (prose: string) => string): string {
  const parts = text.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  return parts.map((part, i) => (i % 2 === 1 ? part : fn(part))).join("");
}

/** Markdown mode: Chat renders markdown itself; only strip ANSI and fence language tags. */
export function formatForGoogleChat(text: string): string {
  let s = stripAnsi(text);
  s = s.replace(/```[a-zA-Z0-9_+-]+\n/g, "```\n");
  return s;
}

/**
 * Fallback for apps whose Markdown mode is unavailable: convert to Chat's
 * classic syntax (*bold*, _italic_, ~strike~, <url|text>).
 */
export function mdToGoogleChat(text: string): string {
  const s = formatForGoogleChat(text);
  return mapOutsideCode(s, (prose) => {
    let p = prose;
    // Headings become bold lines.
    p = p.replace(/^#{1,6}\s+(.+)$/gm, "\u0000$1\u0000");
    // Bold: **x** or __x__ → placeholder, so the italic pass can't touch it.
    p = p.replace(/\*\*(.+?)\*\*/g, "\u0000$1\u0000");
    p = p.replace(/__(.+?)__/g, "\u0000$1\u0000");
    // Italic: *x* → _x_ (not list bullets: requires a non-space right after the star).
    p = p.replace(/(^|[^*\w])\*(?!\s)([^*\n]+?)\*(?!\w)/g, "$1_$2_");
    p = p.replace(/\u0000(.+?)\u0000/g, "*$1*");
    // Strikethrough.
    p = p.replace(/~~(.+?)~~/g, "~$1~");
    // Links.
    p = p.replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, "<$2|$1>");
    return p;
  });
}

/**
 * Split a reply into chunks of at most `limit` characters: on a newline, then
 * a space, then a hard cut. A code fence left open by a cut is closed at the
 * end of the chunk and reopened at the start of the next one.
 */
export function chunkForGoogleChat(text: string, limit = CHUNK_LIMIT): string[] {
  const FENCE_RESERVE = 8; // room for "\n```" closing and "```\n" reopening
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > 0) {
    if (remaining.length <= limit) {
      chunks.push(remaining.trimEnd());
      break;
    }
    const budget = limit - FENCE_RESERVE;
    let idx = remaining.lastIndexOf("\n", budget);
    if (idx <= 0 || idx < budget * 0.5) idx = remaining.lastIndexOf(" ", budget);
    if (idx <= 0 || idx < budget * 0.5) idx = budget;
    // Never split a UTF-16 surrogate pair: if the code unit before the cut is a
    // high surrogate, its low surrogate belongs to it, so back the boundary up
    // by one unit and keep the whole code point in the next chunk.
    if (idx > 0 && idx < remaining.length) {
      const prev = remaining.charCodeAt(idx - 1);
      if (prev >= 0xd800 && prev <= 0xdbff) idx--;
    }
    let chunk = remaining.slice(0, idx).trimEnd();
    // Remove only the single newline separating the chunks so leading indentation
    // on the next line (e.g. Python/YAML inside a code block) is preserved.
    remaining = remaining.slice(idx).replace(/^\n/, "");
    const fences = (chunk.match(/```/g) || []).length;
    if (fences % 2 === 1) {
      chunk += "\n```";
      remaining = "```\n" + remaining;
    }
    chunks.push(chunk);
  }
  return chunks.filter((c) => c.trim().length > 0);
}

// ---------------------------------------------------------------------------
// Interface
// ---------------------------------------------------------------------------

export interface GoogleChatOptions {
  subscription: string;
  credentialsPath: string;
  /** The Pub/Sub topic Events API subscriptions publish to. Required in user mode; in app mode it turns on hearing every space message. */
  eventsTopic?: string;
  pairing?: PairingManager | null;
  maxEventAgeSec?: number;
  /** Whether text is a chat command. Without it, anything that starts with / or ! counts as one. */
  isCommand?: (text: string) => boolean;
  /** Test seams. */
  fetchImpl?: typeof fetch;
  tokenSource?: TokenSource;
  /** With tokenSource: run in user mode as this users/<id>. */
  userModeSelf?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  leaseIntervalMs?: number;
  minWriteIntervalMs?: number;
  maxFileSize?: number;
}

interface ReceivedMessage {
  ackId: string;
  message?: { data?: string; messageId?: string; attributes?: Record<string, string> };
}

interface InflightEntry {
  ackIds: string[];
  acked: boolean;
  lease?: ReturnType<typeof setInterval>;
}

interface Target {
  space: string;
  thread?: string;
}

/** 429, 5xx, network errors and timeouts. A retried post is safe: it reuses its requestId. */
function isTransient(err: any): boolean {
  if (typeof err?.status === "number") return err.status === 429 || err.status >= 500;
  return true;
}

class HttpError extends Error {
  constructor(message: string, public status: number, public body: string) { super(message); }
}

/** List URL for the message subscriptions these credentials can see, optionally on one target. */
function subscriptionsUrl(target?: string): string {
  const filter = `event_types:"${USER_EVENT_TYPES[0]}"${target ? ` AND target_resource="${target}"` : ""}`;
  return `${EVENTS_API}/subscriptions?filter=${encodeURIComponent(filter)}`;
}

/** Google's own message says what is missing, e.g. the administrator approval, so it goes next to the status code. */
function describeEventsError(err: any): string {
  const reason = err instanceof HttpError ? err.body.match(/"message":\s*"([^"]+)"/)?.[1] : undefined;
  const hint = [400, 401, 403].includes(err?.status) ? `; check that an administrator approved ${APP_MESSAGES_SCOPE}` : "";
  return `${err?.message || err}${reason ? ` (${reason})` : ""}${hint}`;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class GoogleChatInterface implements Interface {
  private opts: GoogleChatOptions;
  private fetchImpl: typeof fetch;
  private tokens: TokenSource | null;
  private pairing: PairingManager | null;
  private now: () => number;
  private sleep: (ms: number) => Promise<void>;
  private maxEventAgeMs: number;
  private leaseIntervalMs: number;
  private minWriteIntervalMs: number;
  private maxFileSize: number;
  private handoffChain = new Map<string, Promise<void>>();
  private done = new Set<string>();
  private doneOrder: string[] = [];
  private dmSpaces = new Map<string, string>();
  private onMessage: StartOptions["onMessage"] | null = null;

  private running = false;
  private abort: AbortController | null = null;
  private inflight = new Map<string, InflightEntry>();
  private ackPending = new Map<string, number>();
  private turns = new Set<Promise<void>>();
  private spaceWrite = new Map<string, Promise<void>>();
  private lastWrite = new Map<string, number>();
  private useMarkdown = true;
  // Per-channel in-flight reply delivery. When a message is folded into an
  // earlier turn (the queue resolves it with NO_REPLY), the reply that answers
  // it is posted by that earlier turn. Folded messages wait on this promise
  // before marking themselves done/acked, so a crash mid-delivery redelivers
  // them instead of losing their content.
  private pendingDelivery = new Map<string, Promise<void>>();

  private _status: "connected" | "disconnected" | "error" = "disconnected";
  private _statusDetail?: string;

  // User mode (authorized_user credentials).
  private userMode = false;
  private selfId: string | null = null;
  private spaceTypes = new Map<string, string>();
  private renewTimer: ReturnType<typeof setTimeout> | null = null;
  private eventsError = false;

  // App mode hearing every space message: set when that is turned on.
  private messageTokens: TokenSource | null = null;
  private appId: string | null = null;
  private spacesProblem?: string;
  /** Per space, the last message Google refused to let the app read. */
  private refusedReads = new Map<string, string>();
  private spacesWork: Promise<unknown> = Promise.resolve();

  constructor(opts: GoogleChatOptions) {
    this.opts = opts;
    this.fetchImpl = opts.fetchImpl || fetch;
    this.tokens = opts.tokenSource || null;
    this.pairing = opts.pairing ?? null;
    this.now = opts.now || Date.now;
    this.sleep = opts.sleep || defaultSleep;
    this.maxEventAgeMs = (opts.maxEventAgeSec ?? DEFAULT_MAX_EVENT_AGE_SEC) * 1000;
    this.leaseIntervalMs = opts.leaseIntervalMs ?? 30_000;
    this.minWriteIntervalMs = opts.minWriteIntervalMs ?? 1100;
    this.maxFileSize = opts.maxFileSize ?? MAX_FILE_SIZE;
  }

  get status() { return this._status; }
  get statusDetail() { return this._statusDetail ?? this.spacesProblem; }
  /** "user" when acting as a real Workspace user, "app" when acting as a Chat app. */
  get mode(): "user" | "app" { return this.userMode ? "user" : "app"; }
  get self(): string | null { return this.selfId; }

  async start({ onMessage }: StartOptions): Promise<void> {
    if (!(await this.init(onMessage))) return;
    this.running = true;
    setGoogleChatClient(this);
    if (this.userMode) this.scheduleEventsCheck(await this.ensureEventsSubscription());
    // Not awaited: DMs and @mentions work without these subscriptions.
    else if (this.messageTokens) void this.ensureSpaceSubscriptions().then((ok) => this.scheduleEventsCheck(ok));
    this.pullLoop().catch((err) => {
      log.error("googlechat", `pull loop crashed: ${err?.message || err}`);
      this._status = "error";
      this._statusDetail = String(err?.message || err);
    });
  }

  async stop(): Promise<void> {
    this.running = false;
    this.abort?.abort();
    if (this.renewTimer) clearTimeout(this.renewTimer);
    this.renewTimer = null;
    setGoogleChatClient(null);
    for (const entry of this.inflight.values()) if (entry.lease) clearInterval(entry.lease);
    this._status = "disconnected";
  }

  /** Validate config and load credentials. Returns false (status error) on a config problem. */
  async init(onMessage: StartOptions["onMessage"]): Promise<boolean> {
    this.onMessage = onMessage;
    const fail = (detail: string) => {
      this._status = "error";
      this._statusDetail = detail;
      log.error("googlechat", `not starting: ${detail}`);
      return false;
    };
    if (!/^projects\/[^/]+\/subscriptions\/[^/]+$/.test(this.opts.subscription)) {
      return fail("GOOGLE_CHAT_SUBSCRIPTION must look like projects/<project>/subscriptions/<subscription>");
    }
    if (this.tokens) {
      if (this.opts.userModeSelf) {
        this.userMode = true;
        this.selfId = this.opts.userModeSelf;
      }
    } else {
      try {
        const creds = await loadGoogleCredentials(this.opts.credentialsPath);
        if (creds.permissionWarning) log.warn("googlechat", creds.permissionWarning);
        if (creds.kind === "authorized_user") {
          this.tokens = new RefreshTokenSource(creds.user, this.fetchImpl, this.now);
          this.userMode = true;
        } else {
          this.tokens = new ServiceAccountTokenSource(creds.key, SCOPES, this.fetchImpl, this.now);
          if (this.opts.eventsTopic && TOPIC_NAME.test(this.opts.eventsTopic)) {
            this.messageTokens = new ServiceAccountTokenSource(creds.key, [APP_MESSAGES_SCOPE], this.fetchImpl, this.now);
          } else if (this.opts.eventsTopic) {
            this.setSpacesProblem("GOOGLE_CHAT_EVENTS_TOPIC must look like projects/<project>/topics/<topic>");
          }
        }
      } catch (err: any) {
        return fail(err?.message || "could not load credentials");
      }
    }
    if (this.userMode) {
      if (!this.opts.eventsTopic || !TOPIC_NAME.test(this.opts.eventsTopic)) {
        return fail("user credentials need GOOGLE_CHAT_EVENTS_TOPIC=projects/<project>/topics/<topic>");
      }
      if (!this.selfId) {
        try {
          const info = await this.api("GET", USERINFO_URL);
          if (typeof info?.sub !== "string" || !/^[0-9]+$/.test(info.sub)) throw new Error("no subject");
          this.selfId = `users/${info.sub}`;
        } catch (err: any) {
          return fail(`cannot identify the signed-in user (grant the openid or userinfo.email scope): ${err?.message || err}`);
        }
      }
      log("googlechat", `user mode as ${this.selfId}`);
    }
    return true;
  }

  private markDone(key: string): void {
    if (this.done.has(key)) return;
    this.done.add(key);
    this.doneOrder.push(key);
    if (this.doneOrder.length > DONE_KEYS_KEPT) {
      for (const old of this.doneOrder.splice(0, this.doneOrder.length - DONE_KEYS_KEPT)) {
        this.done.delete(old);
      }
    }
  }

  private forgetSpace(space: string): void {
    for (const [sender, s] of this.dmSpaces) {
      if (s === space) this.dmSpaces.delete(sender);
    }
  }

  /** Resolves once every turn started so far has finished. For tests and shutdown. */
  async idle(): Promise<void> {
    while (this.turns.size > 0) await Promise.allSettled([...this.turns]);
  }

  // --- HTTP helpers --------------------------------------------------------

  private async api(method: string, url: string, body?: unknown, signal?: AbortSignal, timeoutMs = API_TIMEOUT_MS, tokens = this.tokens!): Promise<any> {
    const token = await tokens.getToken();
    const timeout = AbortSignal.timeout(timeoutMs);
    const res = await this.fetchImpl(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new HttpError(`${method} ${url.replace(/\?.*$/, "")} ${res.status}`, res.status, text.slice(0, 300));
    }
    return text ? JSON.parse(text) : {};
  }

  /** api() with credentials that can read any message in a space: the user's, or the app's administrator-approved scope. */
  private messagesApi(method: string, url: string, body?: unknown): Promise<any> {
    return this.api(method, url, body, undefined, API_TIMEOUT_MS, this.messageTokens ?? this.tokens!);
  }

  /** Every item of a paged list. `url` must already have a query string. */
  private async listAll(url: string, field: string): Promise<any[]> {
    const items: any[] = [];
    let page = "";
    do {
      const res = await this.api("GET", url + page);
      if (Array.isArray(res?.[field])) items.push(...res[field]);
      page = res?.nextPageToken ? `&pageToken=${encodeURIComponent(res.nextPageToken)}` : "";
    } while (page);
    return items;
  }

  private pubsub(method: "pull" | "acknowledge" | "modifyAckDeadline", body: unknown, signal?: AbortSignal) {
    const timeoutMs = method === "pull" ? PULL_TIMEOUT_MS : API_TIMEOUT_MS;
    return this.api("POST", `${PUBSUB_API}/${this.opts.subscription}:${method}`, body, signal, timeoutMs);
  }

  private async ack(ackIds: string[]): Promise<boolean> {
    const ready = ackIds.filter((id) => {
      const pending = this.ackPending.get(id);
      if (!pending) return true;
      if (pending > 1) {
        this.ackPending.set(id, pending - 1);
        return false;
      }
      this.ackPending.delete(id);
      return true;
    });
    return this.sendAck(ready);
  }

  private async sendAck(ackIds: string[]): Promise<boolean> {
    if (ackIds.length === 0) return true;
    try {
      await this.pubsub("acknowledge", { ackIds });
      return true;
    } catch (err: any) {
      if (ackIds.length > 1) return this.sendAck(ackIds.slice(-1));
      log.warn("googlechat", `ack failed: ${err?.message || err}`);
      return false;
    }
  }

  // --- Pull loop -----------------------------------------------------------

  private async pullLoop(): Promise<void> {
    let backoff = 1000;
    const maxBackoff = 60_000;
    while (this.running) {
      this.abort = new AbortController();
      try {
        const res = await this.pubsub("pull", { maxMessages: 10 }, this.abort.signal);
        if (!this.eventsError) {
          if (this._status !== "connected") log("googlechat", `connected to ${this.opts.subscription}`);
          this._status = "connected";
          this._statusDetail = undefined;
        }
        backoff = 1000;
        const received: ReceivedMessage[] = Array.isArray(res.receivedMessages) ? res.receivedMessages : [];
        for (const rm of received) {
          await this.handleReceived(rm).catch((err) => {
            log.error("googlechat", `handling event failed: ${err?.message || err}`);
          });
        }
        if (received.length === 0) await this.sleep(500);
      } catch (err: any) {
        if (!this.running) break;
        this._status = "error";
        this._statusDetail = err?.message || String(err);
        if (err?.status === 401 || err?.status === 403 || err?.status === 404) {
          log.error("googlechat", `pull failed, retrying in 5 minutes (check the subscription name and that the credentials' account has Pub/Sub Subscriber on it): ${this._statusDetail}`);
          await this.sleep(AUTH_ERROR_RETRY_MS);
          continue;
        }
        const wait = Math.min(backoff * (0.75 + Math.random() * 0.5), maxBackoff);
        log.warn("googlechat", `pull error, retrying in ${Math.round(wait)}ms: ${this._statusDetail}`);
        await this.sleep(wait);
        backoff = Math.min(backoff * 2, maxBackoff);
      }
    }
  }

  /**
   * Handle one Pub/Sub message. Never awaits the agent's turn: deliverable
   * messages start a detached turn so the pull loop keeps going (which is what
   * lets follow-ups be injected into a running turn).
   */
  async handleReceived(rm: ReceivedMessage): Promise<void> {
    const ackId = rm.ackId;
    if (this.ackPending.has(ackId)) return;
    const ceType = rm.message?.attributes?.["ce-type"];
    if (ceType) return this.handleWorkspaceEvent(rm, ceType);
    let raw: any;
    try {
      raw = JSON.parse(Buffer.from(rm.message?.data || "", "base64").toString("utf-8"));
    } catch {
      log.warn("googlechat", `ignoring undecodable Pub/Sub message ${rm.message?.messageId || "?"}`);
      await this.ack([ackId]);
      return;
    }
    const ev = normalizeEvent(raw);
    if (ev.kind === "message" && ev.space && !isDirectMessage(ev.space) && !ev.message?.isSlashCommand) {
      // In a space this event means the app was @mentioned, so a lone app mention is its own.
      const apps = mentionedApps(raw.chat?.messagePayload?.message ?? raw.message);
      if (apps.length === 1) this.learnAppId(apps[0]);
    }
    const key = ev.message?.name || `pubsub:${rm.message?.messageId || ackId}`;
    return this.processEvent(ev, key, ackId);
  }

  /**
   * A Workspace Events API notification (user mode, or app mode hearing every
   * space message). The payload carries only the message name (no resource
   * data, so the subscription can last 7 days), so the message and its space
   * are fetched.
   */
  private async handleWorkspaceEvent(rm: ReceivedMessage, ceType: string): Promise<void> {
    const ackId = rm.ackId;
    if (this.messageTokens && ceType.startsWith(SUBSCRIPTION_EVENT)) this.scheduleEventsCheck(false);
    if ((!this.userMode && !this.messageTokens) || (!USER_EVENT_TYPES.includes(ceType) && ceType !== BATCH_CREATED)) {
      log.debug("googlechat", `ignoring workspace event ${ceType}`);
      await this.ack([ackId]);
      return;
    }
    let data: any;
    try {
      data = JSON.parse(Buffer.from(rm.message?.data || "", "base64").toString("utf-8"));
    } catch {
      log.warn("googlechat", `ignoring undecodable workspace event ${rm.message?.messageId || "?"}`);
      await this.ack([ackId]);
      return;
    }
    const items: any[] = ceType === BATCH_CREATED ? (Array.isArray(data?.messages) ? data.messages : []) : [data];
    const names = items
      .map((it) => it?.message?.name)
      .filter((n): n is string => typeof n === "string" && MESSAGE_NAME.test(n));
    if (names.length === 0) {
      await this.ack([ackId]);
      return;
    }
    const events: Array<{ key: string; ev: ChatEvent }> = [];
    const liveEntries: InflightEntry[] = [];
    for (const name of new Set(names)) {
      if (this.done.has(name)) continue;
      const live = this.inflight.get(name);
      if (live) {
        if (!live.acked) liveEntries.push(live);
        continue;
      }
      const spaceName = name.slice(0, name.indexOf("/messages/"));
      let message: any;
      try {
        message = await this.messagesApi("GET", `${CHAT_API}/${name}`);
        this.refusedReads.delete(spaceName);
      } catch (err: any) {
        if (this.messageTokens && !isTransient(err)) {
          // Not marked done: if it mentions the app, the app event still has to run.
          log.warn("googlechat", `cannot read ${name}: ${err?.message || err}`);
          if (err?.status === 401 || err?.status === 403) this.readRefused(spaceName, name, err);
          continue;
        }
        if (err?.status === 404 || err?.status === 403) {
          // Deleted before we got to it, or no longer visible to this user.
          this.markDone(name);
          continue;
        }
        // Transient: leave unacked so Pub/Sub redelivers the batch.
        log.warn("googlechat", `fetching ${name} failed, will retry on redelivery: ${err?.message || err}`);
        return;
      }
      if (this.messageTokens && mentionsApp(message)) {
        // An @mention of this app also comes as an app event. Running it only from
        // there keeps it to one turn even across a /restart. Until the app's own ID
        // is known, any app mention is treated as possibly this one.
        if (!this.appId || mentionsApp(message, this.appId)) continue;
      }
      const spaceType = await this.spaceType(spaceName);
      const ev = normalizeEvent({
        type: "MESSAGE",
        eventTime: message?.createTime,
        user: message?.sender,
        space: { name: spaceName, spaceType },
        message,
      });
      events.push({ key: name, ev });
    }
    // A live turn may have finished while we fetched the rest of the batch.
    const pending = liveEntries.filter((live) => !live.acked);
    const count = pending.length + events.length;
    if (count === 0) {
      await this.ack([ackId]);
      return;
    }
    if (this.ackPending.has(ackId)) return;
    if (count > 1) this.ackPending.set(ackId, count);
    for (const live of pending) {
      if (!live.ackIds.includes(ackId)) live.ackIds.push(ackId);
    }
    if (pending.length) {
      this.pubsub("modifyAckDeadline", { ackIds: [ackId], ackDeadlineSeconds: ACK_DEADLINE_SEC }).catch(() => {});
    }
    // Only dispatch after every fetch succeeds and the shared ack is registered.
    try {
      for (const item of events) {
        await this.processEvent(item.ev, item.key, ackId, true);
      }
    } catch (err) {
      for (const entry of this.inflight.values()) {
        entry.ackIds = entry.ackIds.filter((id) => id !== ackId);
      }
      this.ackPending.delete(ackId);
      throw err;
    }
  }

  /** spaceType for a space (DIRECT_MESSAGE, GROUP_CHAT, SPACE), cached. */
  private async spaceType(space: string): Promise<string | undefined> {
    const cached = this.spaceTypes.get(space);
    if (cached) return cached;
    try {
      const res = await this.api("GET", `${CHAT_API}/${space}`);
      if (typeof res?.spaceType === "string") {
        if (this.spaceTypes.size >= SPACE_CACHE_MAX) this.spaceTypes.clear();
        this.spaceTypes.set(space, res.spaceType);
        return res.spaceType;
      }
    } catch (err: any) {
      if (isTransient(err)) throw err;
      log.warn("googlechat", `cannot read ${space}: ${err?.message || err}`);
    }
    return undefined;
  }

  /**
   * Remember this app's users/<id>. Google has no lookup an app may call for it, so it
   * comes from the sender of the app's own posts, or from an @mention sent to it.
   */
  private learnAppId(user: any): void {
    if (this.userMode || this.appId || user?.type !== "BOT") return;
    if (typeof user.name === "string" && USER_NAME.test(user.name) && user.name !== "users/app") this.appId = user.name;
  }

  /** `overheard`: came from the Events API, so in app mode nobody @mentioned the app. */
  private async processEvent(ev: ChatEvent, key: string, ackId: string, overheard = false): Promise<void> {

    // 1. Dedupe. An in-flight duplicate is not acked: its newer ackId joins
    //    the lease and the final ack, so the original stays unacked until the
    //    reply is posted.
    const live = this.inflight.get(key);
    if (live) {
      if (live.acked) await this.ack([ackId]);
      else if (!live.ackIds.includes(ackId)) {
        live.ackIds.push(ackId);
        this.pubsub("modifyAckDeadline", { ackIds: [ackId], ackDeadlineSeconds: ACK_DEADLINE_SEC }).catch(() => {});
      }
      log.debug("googlechat", `duplicate delivery of in-flight ${key}`);
      return;
    }
    if (this.done.has(key)) {
      log.debug("googlechat", `duplicate delivery of handled ${key}`);
      await this.ack([ackId]);
      return;
    }

    if (ev.kind === "added") {
      const who = ev.user ? senderId(ev.user) : "unknown";
      log("googlechat", `added to ${ev.space?.name || "?"} by ${who}`);
      await this.ack([ackId]);
      if (this.messageTokens && ev.space && !isDirectMessage(ev.space)) this.detach(this.subscribeSpace(ev.space.name));
      return;
    }
    if (ev.kind === "removed") {
      log("googlechat", `removed from ${ev.space?.name || "?"}`);
      if (ev.space) this.forgetSpace(ev.space.name);
      await this.ack([ackId]);
      if (this.messageTokens && ev.space && !isDirectMessage(ev.space)) this.detach(this.unsubscribeSpace(ev.space.name));
      return;
    }
    if (ev.kind !== "message" || !ev.message || !ev.space || !ev.user) {
      await this.ack([ackId]);
      return;
    }

    const space = ev.space;
    const user = ev.user;
    const dm = isDirectMessage(space);
    const sender = senderId(user);

    // 2. Stale events (backlog after downtime).
    const eventMs = ev.eventTime ? Date.parse(ev.eventTime) : NaN;
    if (this.maxEventAgeMs > 0 && Number.isFinite(eventMs) && this.now() - eventMs > this.maxEventAgeMs) {
      log("googlechat", `dropped stale event sender=${sender} space=${space.name} age=${Math.round((this.now() - eventMs) / 1000)}s`);
      this.markDone(key);
      await this.ack([ackId]);
      return;
    }

    // 3. Other apps never instruct the agent (also prevents bot loops), and
    //    in user mode the agent's own messages come back as events too.
    if (user.type === "BOT" || (this.userMode && sender === this.selfId)) {
      this.markDone(key);
      await this.ack([ackId]);
      return;
    }

    // 4. App events in spaces are always @mentions (Chat enforces this; checked
    //    defensively). Events API messages and user mode have no @mention gate.
    if (!this.userMode && !overheard && !dm && !ev.message.mentionsBot && !ev.message.isSlashCommand) {
      await this.ack([ackId]);
      return;
    }

    const target = this.replyTarget(space, ev.message.threadName);

    // 5. Without that gate, a space delivers only paired senders. No pairing code
    //    is posted there, so a busy space is never spammed with codes. App mode
    //    doesn't mark it done: an app event for the same message must still run.
    if ((this.userMode || overheard) && !dm && this.pairing && !this.pairing.isPaired(sender)) {
      if (this.userMode) this.markDone(key);
      await this.ack([ackId]);
      return;
    }

    // 6. Pairing for DMs (app-mode spaces stay open on @mention, matching Telegram/Slack/Discord).
    if (dm && this.pairing && !this.pairing.isPaired(sender)) {
      if (!this.pairing.hasAnyPairedUsers()) {
        await this.pairing.autoPairFirst(sender, "googlechat", space.name);
      } else {
        const code = await this.pairing.getOrCreateCode(sender, "googlechat", `googlechat:${space.name}`);
        log("googlechat", `pairing code issued for sender=${sender} space=${space.name}`);
        this.detach(this.post(
          target,
          `You're not paired with this agent.\n\nYour pairing code: **${code}**\n\nShare this code with the agent's operator to get access.`,
          `pairing:${key}`,
        ).catch((err) => {
          log.warn("googlechat", `pairing notice failed: ${err?.message || err}`);
        }));
        await this.ack([ackId]);
        return;
      }
    }

    let text = (ev.message.argumentText ?? ev.message.text).trim();
    // argumentText drops every app's @mention. An agent that hears everything needs them to
    // tell what is meant for it, and "@other-app /restart" must not run here. A command or a
    // bare mention sent to this app is still stripped.
    if (this.messageTokens && !dm && (overheard || !/^([/!]|$)/.test(text))) text = ev.message.text.trim();

    // 7. Commands act on the whole agent, so they need a paired sender and a DM or
    //    group chat. The reason is posted only if the app was @mentioned: a bare
    //    /restart in a space could be meant for any agent there.
    const paired = !this.pairing || this.pairing.isPaired(sender);
    if (this.isCommand(text) && !(paired && (dm || space.spaceType === "GROUP_CHAT"))) {
      log("googlechat", `refused command from ${sender} in ${space.name}`);
      if (this.userMode || !overheard) this.markDone(key);
      if (!overheard) {
        this.detach(this.post(target, COMMAND_REFUSED_TEXT, key).catch((err) => {
          log.warn("googlechat", `command notice failed: ${err?.message || err}`);
        }));
      }
      await this.ack([ackId]);
      return;
    }

    const placeholders: string[] = [];
    // Google refuses an app the files of a message that doesn't @mention it, even with the approved scope.
    const filesRefused = overheard && !this.userMode;
    const downloadable = filesRefused ? [] : ev.message.attachments.filter((a) => !a.isDrive && a.resourceName);
    for (const a of ev.message.attachments) {
      if (filesRefused && !a.isDrive) placeholders.push(`[attachment: ${a.contentName || "file"} (not downloaded: Google Chat only gives you files from messages that @mention you)]`);
      else if (a.isDrive || !a.resourceName) placeholders.push(`[attachment: ${a.contentName || "file"} (Drive file, not downloaded)]`);
    }
    if (!text && downloadable.length === 0 && placeholders.length === 0) {
      if (!dm && !this.userMode && !overheard) text = "(mentioned with no message)";
      else {
        await this.ack([ackId]);
        return;
      }
    }

    // Register synchronously, before any await, so a redelivery in the same
    // batch is recognised as in flight.
    const entry: InflightEntry = { ackIds: [ackId], acked: false };
    this.inflight.set(key, entry);
    this.detach(this.runTurn({ key, entry, ev, space, user, sender, dm, target, text, placeholders, downloadable }));
  }

  private isCommand(text: string): boolean {
    return /^[/!]/.test(text) && (this.opts.isCommand?.(text) ?? true);
  }

  /** Track background work so idle() can wait for it. */
  private detach(work: Promise<void>): void {
    const tracked = work
      .catch((err) => log.error("googlechat", `background task failed: ${err?.message || err}`))
      .finally(() => { this.turns.delete(tracked); });
    this.turns.add(tracked);
  }

  private startLease(key: string, entry: InflightEntry): void {
    const extend = () => {
      if (entry.acked || entry.ackIds.length === 0) return;
      this.pubsub("modifyAckDeadline", { ackIds: entry.ackIds.slice(-1), ackDeadlineSeconds: ACK_DEADLINE_SEC }).catch((err) => {
        log.warn("googlechat", `lease extension failed for ${key}: ${err?.message || err}`);
      });
    };
    extend();
    entry.lease = setInterval(extend, this.leaseIntervalMs);
    entry.lease.unref?.();
  }

  private async runTurn(t: {
    key: string;
    entry: InflightEntry;
    ev: ChatEvent;
    space: ChatSpace;
    user: ChatUser;
    sender: string;
    dm: boolean;
    target: Target;
    text: string;
    placeholders: string[];
    downloadable: ChatAttachmentRef[];
  }): Promise<void> {
    const { key, entry } = t;
    const channel = `googlechat:${t.target.thread || t.target.space}`;
    // Hold the lease from now until the turn settles, including time spent
    // queued behind other turns. Only the newest ackId is valid after a
    // redelivery, so that's the one extended.
    this.startLease(key, entry);

    // Messages in one conversation reach the queue in arrival order, even
    // when an earlier one is still downloading an attachment.
    const previousHandoff = this.handoffChain.get(channel) ?? Promise.resolve();
    let releaseHandoff!: () => void;
    const handoff = previousHandoff.then(() => new Promise<void>((r) => { releaseHandoff = r; }));
    this.handoffChain.set(channel, handoff);
    handoff.then(() => {
      if (this.handoffChain.get(channel) === handoff) this.handoffChain.delete(channel);
    });
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      await previousHandoff;
      releaseHandoff();
    };

    try {
      if (t.dm) this.dmSpaces.set(t.sender, t.space.name);

      const attachments: Attachment[] = [];
      const notes = [...t.placeholders];
      for (const ref of t.downloadable) {
        const att = await this.downloadAttachment(ref).catch((err) => {
          log.warn("googlechat", `attachment download failed: ${err?.message || err}`);
          return null;
        });
        if (att) attachments.push(att);
        else notes.push(`[attachment: ${ref.contentName || "file"} (not downloaded)]`);
      }
      const text = [t.text, ...notes].filter(Boolean).join("\n");

      // /restart runs outside the queue and kills the process; ack first so a
      // redelivery can never repeat it. Other text keeps ack-after-reply.
      // Match the assembled text (after attachment placeholders) so the ack is
      // consistent with what onMessage receives — "/restart" carrying an
      // attachment is not a clean restart command and must not be acked as one.
      if (/^[/!]restart$/.test(text.trim())) {
        const acknowledge = async () => {
          if (entry.ackIds.length === 0 || entry.ackIds.some((id) => (this.ackPending.get(id) ?? 0) > 1)) return false;
          return this.sendAck(entry.ackIds);
        };
        let acked = await acknowledge();
        for (let attempt = 0; !acked && attempt < 3; attempt++) {
          await this.sleep(Math.min(1000 * 2 ** attempt, 5000));
          acked = await acknowledge();
        }
        if (!acked) {
          log.warn("googlechat", "skipping /restart because Pub/Sub acknowledge failed");
          await this.post(t.target, "⚠️ Could not acknowledge `/restart` in Pub/Sub; please retry.", key, REPLY_RETRIES)
            .catch((err) => log.warn("googlechat", `restart failure notice lost: ${err?.message || err}`));
          return;
        }
        for (const id of entry.ackIds) this.ackPending.delete(id);
        entry.acked = true;
      }

      log("googlechat", `message from ${t.sender} in ${t.space.name}${attachments.length ? ` +${attachments.length} file(s)` : ""}`);

      await previousHandoff;
      let reply: string;
      try {
        // onMessage enqueues synchronously, so releasing right after the call
        // keeps the next message in this conversation behind this one.
        const pending = this.onMessage!(
          {
            text,
            userId: t.sender,
            chatId: t.target.thread || t.target.space,
            interface: "googlechat",
            channel,
            attachments: attachments.length ? attachments : undefined,
          },
          () => {},
        );
        await release();
        reply = await pending;
      } catch (err: any) {
        const reason = String(err?.message || err || "Error processing message.");
        log.error("googlechat", `turn failed in ${t.space.name}: ${reason}`);
        const notice = t.dm ? `⚠️ ${reason.slice(0, 300)}` : SPACE_ERROR_TEXT;
        await this.post(t.target, notice, key, REPLY_RETRIES).catch(() => {});
        return;
      }
      if (!isNoReply(reply)) {
        // Track the delivery so folded follow-ups in this channel can stay
        // in flight until this reply settles (see the else branch below).
        const delivery = this.post(t.target, reply, key, REPLY_RETRIES).catch((err) => {
          log.error("googlechat", `reply lost in ${t.space.name} after retries: ${err?.message || err}`);
        });
        this.pendingDelivery.set(channel, delivery);
        await delivery;
        if (this.pendingDelivery.get(channel) === delivery) this.pendingDelivery.delete(channel);
      } else {
        // Folded into an earlier turn in this channel: the queue resolved this
        // message with NO_REPLY because its content was merged into the reply
        // posted above. Stay in flight until that reply settles so a crash
        // during delivery redelivers this message instead of losing it.
        const delivery = this.pendingDelivery.get(channel);
        if (delivery) await delivery.catch(() => {});
      }
    } finally {
      await release();
      if (entry.lease) clearInterval(entry.lease);
      this.markDone(key);
      if (!entry.acked) {
        entry.acked = true;
        await this.ack(entry.ackIds);
      }
      this.inflight.delete(key);
    }
  }

  // --- Events API subscriptions --------------------------------------------

  private async waitForOperation(op: any): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      if (op?.error) throw new Error(op.error.message || "Events operation failed");
      if (op?.done === true) return;
      if (typeof op?.name !== "string" || !/^operations\/[A-Za-z0-9_-]+$/.test(op.name)) {
        throw new Error("invalid Events operation");
      }
      if (attempt === 5) throw new Error(`Events operation ${op.name} did not finish`);
      await this.sleep(1000);
      op = await this.api("GET", `${EVENTS_API}/${op.name}`);
    }
  }

  private scheduleEventsCheck(ok: boolean): void {
    if (!this.running) return;
    if (this.renewTimer) clearTimeout(this.renewTimer);
    this.renewTimer = setTimeout(async () => {
      const nextOk = await (this.userMode ? this.ensureEventsSubscription() : this.ensureSpaceSubscriptions());
      this.scheduleEventsCheck(nextOk);
    }, ok ? RENEW_CHECK_MS : RENEW_RETRY_MS);
    this.renewTimer.unref?.();
  }

  /**
   * Leave one active subscription for `target`, given the ones that exist:
   * create it if missing, reactivate it if suspended, extend it when it is
   * close to expiring.
   */
  private async upkeepSubscription(target: string, subs: any[]): Promise<void> {
    const sub = subs.find((s) => s?.state === "ACTIVE") || subs[0];
    if (!sub) {
      const op = await this.messagesApi("POST", `${EVENTS_API}/subscriptions`, {
        targetResource: target,
        eventTypes: USER_EVENT_TYPES,
        notificationEndpoint: { pubsubTopic: this.opts.eventsTopic },
        payloadOptions: { includeResource: false },
      });
      await this.waitForOperation(op);
      log("googlechat", `created Events subscription for ${target === ALL_SPACES_TARGET ? "all spaces" : target} → ${this.opts.eventsTopic}`);
      return;
    }
    const topic = sub.notificationEndpoint?.pubsubTopic;
    if (topic !== this.opts.eventsTopic) {
      throw new Error(`${sub.name} publishes to ${topic}; set GOOGLE_CHAT_EVENTS_TOPIC to that topic or delete the old subscription`);
    }
    if (sub.payloadOptions?.includeResource) {
      throw new Error(`${sub.name} has includeResource enabled (4h max TTL); delete the old subscription so kern can recreate it`);
    }
    if (typeof sub.name !== "string" || !SUBSCRIPTION_NAME.test(sub.name)) {
      throw new Error("invalid Events subscription name");
    }
    const expires = Date.parse(sub.expireTime || "");
    if (sub.state === "SUSPENDED") {
      const op = await this.messagesApi("POST", `${EVENTS_API}/${sub.name}:reactivate`, {});
      await this.waitForOperation(op);
      log.warn("googlechat", `reactivated suspended Events subscription ${sub.name} (${sub.suspensionReason || "no reason given"})`);
    }
    if (!Number.isFinite(expires) || expires - this.now() < RENEW_BEFORE_MS) {
      // ttl 0 = the longest the API allows.
      const op = await this.messagesApi("PATCH", `${EVENTS_API}/${sub.name}?updateMask=ttl`, { ttl: "0s" });
      await this.waitForOperation(op);
      log("googlechat", `renewed Events subscription ${sub.name}`);
    }
  }

  /**
   * User mode: make sure one active Events API subscription delivers new
   * messages from every space the user is in to `eventsTopic`.
   * Returns true on success so the caller can pick the next check delay.
   */
  async ensureEventsSubscription(): Promise<boolean> {
    if (!this.userMode || !this.opts.eventsTopic) return true;
    try {
      const list = await this.api("GET", subscriptionsUrl(ALL_SPACES_TARGET));
      await this.upkeepSubscription(ALL_SPACES_TARGET, Array.isArray(list?.subscriptions) ? list.subscriptions : []);
      this.eventsError = false;
      return true;
    } catch (err: any) {
      log.error("googlechat", `Events subscription check failed (retrying in 5 minutes): ${err?.message || err}`);
      this.eventsError = true;
      this._status = "error";
      this._statusDetail = `Events subscription: ${err?.message || err}`;
      return false;
    }
  }

  /**
   * App mode: the same for every named space and group chat the app is in, one
   * subscription each (`spaces/-` only takes user credentials). DMs are left
   * out: the app already gets every message there. Returns false if any space
   * failed, so the caller retries sooner.
   */
  ensureSpaceSubscriptions(): Promise<boolean> {
    return this.queueSpacesWork(async () => {
      try {
        const filter = encodeURIComponent('spaceType = "SPACE" OR spaceType = "GROUP_CHAT"');
        const spaces = (await this.listAll(`${CHAT_API}/spaces?pageSize=1000&filter=${filter}`, "spaces"))
          .map((s) => s?.name)
          .filter((n): n is string => typeof n === "string" && SPACE_NAME.test(n));
        const subs = await this.listAll(`${subscriptionsUrl()}&pageSize=100`, "subscriptions");
        const errors: any[] = [];
        for (const space of spaces) {
          const target = `//chat.googleapis.com/${space}`;
          try {
            await this.upkeepSubscription(target, subs.filter((s) => s?.targetResource === target));
            await this.retryRefusedRead(space);
          } catch (err) {
            errors.push(err);
          }
        }
        for (const space of this.refusedReads.keys()) if (!spaces.includes(space)) this.refusedReads.delete(space);
        if (errors.length) this.setSpacesProblem(`${errors.length} of ${spaces.length} spaces failed, first error: ${describeEventsError(errors[0])}`);
        // A read refused while this ran has already set the problem.
        else if (this.refusedReads.size === 0) this.setSpacesProblem(undefined);
        return errors.length === 0 && this.refusedReads.size === 0;
      } catch (err) {
        this.setSpacesProblem(describeEventsError(err));
        return false;
      }
    });
  }

  /** Google can refuse to let the app read messages while the space's subscription stays active. */
  private readRefused(space: string, message: string, err: any): void {
    this.setSpacesProblem(`cannot read messages in ${space}: ${describeEventsError(err)}`);
    // Only the first one brings the check forward, or a busy space would keep postponing it.
    if (!this.refusedReads.has(space)) this.scheduleEventsCheck(false);
    this.refusedReads.set(space, message);
  }

  /** Listing subscriptions doesn't use the approved scope, so read the refused message again. */
  private async retryRefusedRead(space: string): Promise<void> {
    const message = this.refusedReads.get(space);
    if (!message) return;
    try {
      await this.messagesApi("GET", `${CHAT_API}/${message}`);
    } catch (err: any) {
      if (err?.status !== 404) throw err; // 404: deleted since
    }
    if (this.refusedReads.get(space) === message) this.refusedReads.delete(space);
  }

  private subscribeSpace(space: string): Promise<void> {
    return this.queueSpacesWork(async () => {
      const target = `//chat.googleapis.com/${space}`;
      try {
        await this.upkeepSubscription(target, await this.listAll(subscriptionsUrl(target), "subscriptions"));
      } catch (err) {
        this.setSpacesProblem(`${space} failed: ${describeEventsError(err)}`);
        this.scheduleEventsCheck(false);
      }
    });
  }

  private unsubscribeSpace(space: string): Promise<void> {
    return this.queueSpacesWork(async () => {
      try {
        for (const sub of await this.listAll(subscriptionsUrl(`//chat.googleapis.com/${space}`), "subscriptions")) {
          if (SUBSCRIPTION_NAME.test(sub?.name)) await this.api("DELETE", `${EVENTS_API}/${sub.name}`);
        }
      } catch (err: any) {
        log.warn("googlechat", `could not delete the Events subscription for ${space}, it will expire by itself: ${err?.message || err}`);
      }
    });
  }

  /** One at a time, so a check and an added space can't both create the same subscription. */
  private queueSpacesWork<T>(work: () => Promise<T>): Promise<T> {
    const run = this.spacesWork.then(work);
    this.spacesWork = run.catch(() => {});
    return run;
  }

  /** App mode keeps working on @mentions and DMs, so this shows next to the status instead of being an error. */
  private setSpacesProblem(problem: string | undefined): void {
    const detail = problem && `not hearing every space message, only @mentions: ${problem}`;
    if (detail && detail !== this.spacesProblem) log.error("googlechat", detail);
    this.spacesProblem = detail;
  }

  // --- API access for the googlechat tool ------------------------------------

  /** Call the Chat REST API with this interface's credentials. `path` is relative to /v1, e.g. "spaces/X/messages". */
  async chatApi(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<any> {
    if (!this.tokens) throw new Error("Google Chat is not connected");
    if (!/^(spaces|users|media)[/:A-Za-z0-9_.?=&%-]*$/.test(path) || path.includes("..")) {
      throw new Error("path must be a Chat API v1 path such as spaces/X/messages");
    }
    try {
      return await this.api(method, `${CHAT_API}/${path}`, body);
    } catch (err: any) {
      if (err instanceof HttpError) throw new Error(`${err.message}: ${err.body}`);
      throw err;
    }
  }

  /** Upload a file to a space and post it as a message (optionally with text). */
  async uploadFile(space: string, filename: string, data: Buffer, contentType: string, text?: string, thread?: string): Promise<any> {
    if (!SPACE_NAME.test(space)) throw new Error("space must look like spaces/<id>");
    if (!this.tokens) throw new Error("Google Chat is not connected");
    const token = await this.tokens.getToken();
    const boundary = randomUUID();
    const mime = /^[\w.+-]+\/[\w.+-]+$/.test(contentType) ? contentType : "application/octet-stream";
    const media = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ filename })}\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Type: ${mime}\r\n\r\n`),
      data,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const res = await this.fetchImpl(`${CHAT_UPLOAD_API}/${space}/attachments:upload?uploadType=multipart`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": `multipart/related; boundary=${boundary}` },
      body: media,
      signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS),
    });
    const out = await res.text();
    if (!res.ok) throw new Error(`upload ${res.status}: ${out.slice(0, 300)}`);
    const ref = JSON.parse(out)?.attachmentDataRef;
    if (!ref) throw new Error("upload returned no attachmentDataRef");
    const body: Record<string, unknown> = { attachment: [{ attachmentDataRef: ref }] };
    if (text) body.text = text;
    let url = `${CHAT_API}/${space}/messages`;
    if (thread) {
      if (!THREAD_NAME.test(thread) || !thread.startsWith(`${space}/threads/`)) throw new Error("thread must belong to the space");
      body.thread = { name: thread };
      url += "?messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD";
    }
    return this.api("POST", url, body);
  }

  // --- Targets -------------------------------------------------------------

  /** Threads are used only in named spaces; DMs and group chats reply to the space. */
  private replyTarget(space: ChatSpace, threadName?: string): Target {
    if (isNamedSpace(space) && threadName && threadName.startsWith(`${space.name}/threads/`)) {
      return { space: space.name, thread: threadName };
    }
    return { space: space.name };
  }

  // --- Sending -------------------------------------------------------------

  /**
   * Post text to a space or thread, split into chunks, at most one write per
   * space per `minWriteIntervalMs` (Chat allows 1 write/second per space).
   */
  private post(target: Target, text: string, requestKey: string = randomUUID(), retries = 3): Promise<void> {
    const prev = this.spaceWrite.get(target.space) || Promise.resolve();
    const run = prev.catch(() => {}).then(() => this.postChunks(target, text, requestKey, retries));
    const settled = run.catch(() => {});
    this.spaceWrite.set(target.space, settled);
    settled.then(() => {
      if (this.spaceWrite.get(target.space) === settled) this.spaceWrite.delete(target.space);
      if (this.lastWrite.size > 500) {
        for (const [space, at] of this.lastWrite) if (this.now() - at > 60_000) this.lastWrite.delete(space);
      }
    });
    return run;
  }

  private async postChunks(target: Target, text: string, requestKey: string, retries: number): Promise<void> {
    const chunks = chunkForGoogleChat(formatForGoogleChat(text));
    for (let i = 0; i < chunks.length; i++) {
      const last = this.lastWrite.get(target.space) || 0;
      const wait = last + this.minWriteIntervalMs - this.now();
      if (wait > 0) await this.sleep(wait);
      // Same requestId on a retry, so Chat returns the first message instead of posting twice.
      const requestId = createHash("sha256").update(`${requestKey}#${i}`).digest("hex").slice(0, 32);
      await this.createMessage(target, chunks[i], requestId, retries);
      this.lastWrite.set(target.space, this.now());
    }
  }

  private async createMessage(target: Target, chunk: string, requestId: string, retries: number): Promise<void> {
    const params = new URLSearchParams();
    if (target.thread) params.set("messageReplyOption", "REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD");
    params.set("requestId", requestId);
    const query = params.toString();
    const url = `${CHAT_API}/${target.space}/messages${query ? `?${query}` : ""}`;
    let attempt = 0;
    for (;;) {
      const body: Record<string, unknown> = this.useMarkdown
        ? { text: chunk, markupSyntax: "MARKUP_SYNTAX_MARKDOWN" }
        : { text: mdToGoogleChat(chunk) };
      if (target.thread) body.thread = { name: target.thread };
      try {
        this.learnAppId((await this.api("POST", url, body))?.sender);
        return;
      } catch (err: any) {
        if (err instanceof HttpError && err.status === 400 && this.useMarkdown && /markup/i.test(err.body)) {
          log.warn("googlechat", "Markdown markup rejected; falling back to Chat text formatting");
          this.useMarkdown = false;
          continue;
        }
        if (!isTransient(err) || attempt >= retries) throw err;
        await this.sleep(Math.min(1000 * 2 ** attempt, 30_000));
        attempt++;
      }
    }
  }

  /**
   * Outbound send used by announce() and the message tool. `target` may be a
   * thread (`spaces/X/threads/Y`), a space (`spaces/X`), or a `users/<id>`
   * (resolved from pairing/DM cache or `spaces:findDirectMessage`).
   */
  async sendToUser(target: string, text: string): Promise<boolean> {
    try {
      const resolved = await this.resolveTarget(target);
      if (!resolved) {
        log.warn("googlechat", `cannot resolve send target ${target}`);
        return false;
      }
      await this.post(resolved, text);
      return true;
    } catch (err: any) {
      log.warn("googlechat", `send failed: ${err?.message || err}`);
      return false;
    }
  }

  private async resolveTarget(target: string): Promise<Target | null> {
    const thread = THREAD_NAME.test(target);
    const space = thread ? target.slice(0, target.indexOf("/threads/")) : SPACE_NAME.test(target) ? target : null;
    if (target.startsWith("spaces/") && !space) {
      log.warn("googlechat", "not sending to a malformed space or thread name");
      return null;
    }
    if (space) {
      return thread ? { space, thread: target } : { space };
    }
    const known = this.dmSpaces.get(target);
    if (known) return { space: known };
    if (USER_NAME.test(target)) {
      try {
        const dm = await this.api("GET", `${CHAT_API}/spaces:findDirectMessage?name=${encodeURIComponent(target)}`);
        if (typeof dm?.name === "string" && SPACE_NAME.test(dm.name)) {
          this.dmSpaces.set(target, dm.name);
          return { space: dm.name };
        }
      } catch (err: any) {
        log.warn("googlechat", `findDirectMessage failed for ${target}: ${err?.message || err}`);
      }
    }
    return null;
  }

  // --- Attachments ---------------------------------------------------------

  /** Download an uploaded attachment, enforcing the size cap while streaming. */
  private async downloadAttachment(ref: ChatAttachmentRef): Promise<Attachment | null> {
    const token = await this.tokens!.getToken();
    const path = ref.resourceName!.split("/").map(encodeURIComponent).join("/");
    const res = await this.fetchImpl(`${CHAT_API}/media/${path}?alt=media`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`media download ${res.status}`);
    const declared = Number(res.headers.get("content-length") || 0);
    if (declared > this.maxFileSize) {
      log.warn("googlechat", `file too large (${(declared / 1024 / 1024).toFixed(1)}MB), skipping: ${ref.contentName || "file"}`);
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const parts: Buffer[] = [];
    let size = 0;
    if (res.body) {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > this.maxFileSize) {
          await reader.cancel().catch(() => {});
          log.warn("googlechat", `file too large (over ${Math.round(this.maxFileSize / 1024 / 1024)}MB), skipping: ${ref.contentName || "file"}`);
          return null;
        }
        parts.push(Buffer.from(value));
      }
    }
    const data = Buffer.concat(parts);
    const mime = ref.contentType || res.headers.get("content-type") || "application/octet-stream";
    return {
      type: mimeToType(mime),
      data,
      mimeType: mime,
      filename: ref.contentName,
      size: data.length,
    };
  }
}

function mimeToType(mime: string): Attachment["type"] {
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  return "document";
}

/** Parse GOOGLE_CHAT_MAX_EVENT_AGE; invalid or missing → default. 0 disables the cutoff. */
export function parseMaxEventAge(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return DEFAULT_MAX_EVENT_AGE_SEC;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_MAX_EVENT_AGE_SEC;
}

/** Key file path: GOOGLE_CHAT_CREDENTIALS, else GOOGLE_APPLICATION_CREDENTIALS. */
export function resolveCredentialsPath(env: Record<string, string | undefined>): string {
  return env.GOOGLE_CHAT_CREDENTIALS || env.GOOGLE_APPLICATION_CREDENTIALS || "";
}
