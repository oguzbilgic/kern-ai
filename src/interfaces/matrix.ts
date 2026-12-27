import type { Interface, StartOptions, Attachment } from "./types.js";
import type { PairingManager } from "../pairing.js";
import { log } from "../log.js";
import { isNoReply, ansiToHtml, hasAnsi, stripAnsi } from "../util.js";
import { setMatrixClient } from "../plugins/matrix/plugin.js";
import { marked } from "marked";
import { synthesizeSpeech, stripForSpeech, ttsAvailable } from "../tts.js";

const MAX_FILE_SIZE = 50 * 1024 * 1024; // 50MB

export function mimeToType(mime: string): Attachment["type"] {
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  return "document";
}

/**
 * Matrix interface — long-polls /sync, accepts invites, replies via /send.
 *
 * Scope:
 * - Text messages in/out
 * - Typing indicators while the agent is thinking
 * - Inbound media attachments (images, audio, video, files)
 * - Auto-accept invites (any inviter; pairing still gates message handling)
 * - Pairing enforced in every room (DM and group) before messages are processed
 * - No E2E encryption, no reactions
 *
 * Config via env:
 *   MATRIX_HOMESERVER     e.g. http://matrix:8008
 *   MATRIX_USER_ID        e.g. @vega:matrix
 *   MATRIX_ACCESS_TOKEN   from login/register
 */
/**
 * Validate a Matrix user ID (MXID) according to the Matrix specification:
 * `@localpart:server_name` where:
 * - localpart consists of lowercase letters, digits, and `.-_=/+` (historical chars allowed)
 *   not containing whitespace or colons
 * - server_name can be a valid hostname/domain (letters, digits, dots, hyphens),
 *   IPv4 address, or bracketed IPv6 address
 * - optional port between 1 and 65535
 */
export function isMatrixUserId(id: string): boolean {
  if (typeof id !== "string" || id.length === 0 || id.length > 255) {
    return false;
  }
  const match = /^@([a-z0-9._=\-/+]+):(\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+)(?::(\d+))?$/.exec(id);
  if (!match) {
    return false;
  }
  const [, localpart, serverName, portStr] = match;
  if (!localpart || !serverName) {
    return false;
  }
  // Validate server_name (bracketed IPv6 or domain name with valid labels)
  if (serverName.startsWith("[")) {
    if (!serverName.endsWith("]")) {
      return false;
    }
  } else {
    // Domain labels cannot be empty and cannot start or end with a hyphen
    const labels = serverName.split(".");
    for (const label of labels) {
      if (label.length === 0 || label.startsWith("-") || label.endsWith("-")) {
        return false;
      }
    }
  }
  if (portStr !== undefined) {
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return false;
    }
  }
  return true;
}

export class MatrixInterface implements Interface {
  private homeserver: string;
  private userId: string;
  private token: string;
  private pairing: PairingManager | null;
  private nextBatch: string | null = null;
  private running = false;
  private abort: AbortController | null = null;
  private _status: "connected" | "disconnected" | "error" = "disconnected";
  private _statusDetail?: string;
  // Cache of known DM room IDs per user ID to retain mapping in-memory even if account_data persistence fails
  private dmRoomCache = new Map<string, string>();
  // In-flight DM room resolution promises to avoid duplicate createRoom calls concurrently
  private dmResolutions = new Map<string, Promise<string>>();
  // Promise chain per user to serialize room resolution/creation operations per user while preserving exclusions
  private userResolutionLocks = new Map<string, Promise<void>>();
  // Promise chain to serialize m.direct read-modify-write across all users
  private directAccountDataLock: Promise<void> = Promise.resolve();
  // Gate pairing-code messages so we only send once per (user, room) per process.
  // Prevents agent-to-agent loops in shared rooms.
  private sentCodes = new Set<string>();

  constructor(
    homeserver: string,
    userId: string,
    token: string,
    pairing?: PairingManager,
  ) {
    // Strip trailing slash for clean URL joins
    this.homeserver = homeserver.replace(/\/$/, "");
    this.userId = userId;
    this.token = token;
    this.pairing = pairing || null;
  }

  get status() { return this._status; }
  get statusDetail() { return this._statusDetail; }
  getUserId(): string { return this.userId; }

  async callApi<T = any>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.api<T>(method, path, body, signal);
  }

  async start({ onMessage }: StartOptions): Promise<void> {
    // Expose client to matrix plugin
    setMatrixClient(this);
    // Don't block startup on homeserver availability. The sync loop will
    // prime nextBatch on its first successful poll and recover from any
    // initial outage on its own.
    this.running = true;
    this.syncLoop(onMessage).catch((err) => {
      log.error("matrix", `sync loop crashed: ${err.message || err}`);
      this._status = "error";
      this._statusDetail = err.message || String(err);
    });
  }

  async stop(): Promise<void> {
    setMatrixClient(null);
    this.running = false;
    this.abort?.abort();
    this._status = "disconnected";
  }

  async sendToUser(target: string, text: string): Promise<boolean> {
    try {
      let roomId = target;
      const isMxid = isMatrixUserId(target);
      // If target is a Matrix user ID (@user:server), resolve or create a DM room
      if (isMxid) {
        roomId = await this.getOrCreateDmRoom(target);
      }
      try {
        await this.sendMessage(roomId, text);
        return true;
      } catch (sendErr: any) {
        // If send fails with 403/404 on a resolved DM room, invalidate cache, exclude failed room, and retry once with fresh resolution
        if (
          isMxid &&
          (sendErr.status === 403 ||
            sendErr.status === 404 ||
            String(sendErr.message || sendErr).includes(" 403") ||
            String(sendErr.message || sendErr).includes(" 404"))
        ) {
          log.warn("matrix", `cached DM room ${roomId} unusable for ${target}, invalidating cache and re-resolving`);
          if (this.dmRoomCache.get(target) === roomId) {
            this.dmRoomCache.delete(target);
          }
          // Also remove unusable roomId from m.direct account data under serialized lock so it isn't picked again
          this.removeRoomFromDirectData(target, roomId).catch((err) => {
            log.warn("matrix", `failed to remove unusable room ${roomId} from m.direct for ${target}: ${err.message || err}`);
          });
          const freshRoomId = await this.getOrCreateDmRoom(target, roomId);
          await this.sendMessage(freshRoomId, text);
          return true;
        }
        throw sendErr;
      }
    } catch (err: any) {
      log.warn("matrix", `sendToUser failed: ${err.message || err}`);
      return false;
    }
  }

  private async getOrCreateDmRoom(userId: string, excludeRoomId?: string): Promise<string> {
    // If there is an existing resolution in-flight for this exact resolution request, reuse it
    const inflight = this.dmResolutions.get(userId);
    if (inflight && !excludeRoomId) {
      return inflight;
    }

    // Serialize resolution/creation operations per user so retries (with excludeRoomId)
    // and subsequent concurrent sends do not race m.direct reads or duplicate createRoom
    const prior = this.userResolutionLocks.get(userId) || Promise.resolve();
    const resolutionPromise = prior
      .catch(() => {})
      .then(() => this.resolveOrCreateDmRoom(userId, excludeRoomId));

    if (!excludeRoomId) {
      this.dmResolutions.set(userId, resolutionPromise);
    }

    const lockPromise = resolutionPromise
      .then(() => {})
      .catch(() => {})
      .finally(() => {
        if (!excludeRoomId && this.dmResolutions.get(userId) === resolutionPromise) {
          this.dmResolutions.delete(userId);
        }
        if (this.userResolutionLocks.get(userId) === lockPromise) {
          this.userResolutionLocks.delete(userId);
        }
      });

    this.userResolutionLocks.set(userId, lockPromise);
    return resolutionPromise;
  }

  /**
   * Whether only the agent and one other user are in the room. Matrix events
   * don't say, so this asks the server, and only for messages that look like a
   * chat command. If the server can't answer, it counts as a shared room.
   */
  private async isDirectRoom(roomId: string, text: string): Promise<boolean> {
    if (!/^\s*[/!]/.test(text)) return false;
    try {
      const res = await this.api<{ joined?: Record<string, unknown> }>(
        "GET",
        `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/joined_members`,
      );
      return Object.keys(res.joined || {}).length === 2;
    } catch (err: any) {
      log.warn("matrix", `cannot check members of ${roomId}: ${err.message || err}`);
      return false;
    }
  }

  private async isRoomUsableForUser(roomId: string, userId: string): Promise<boolean> {
    try {
      // 1. Verify recipient membership
      const targetMember = await this.api<{ membership?: string }>(
        "GET",
        `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.member/${encodeURIComponent(userId)}`,
      );
      if (targetMember?.membership !== "join" && targetMember?.membership !== "invite") {
        return false;
      }
      // 2. Reject encrypted rooms since kern does not support E2EE and sending plaintext would violate room expectations
      try {
        const encryption = await this.api<{ algorithm?: string }>(
          "GET",
          `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.encryption`,
        );
        if (encryption && encryption.algorithm) {
          log.warn("matrix", `skipping DM room ${roomId} because it has E2EE enabled (not supported)`);
          return false;
        }
      } catch (encErr: any) {
        // 403 or 404 means either no encryption state event exists or cannot read it
        if (
          encErr.status !== 403 &&
          encErr.status !== 404 &&
          !String(encErr.message || encErr).includes(" 403") &&
          !String(encErr.message || encErr).includes(" 404")
        ) {
          throw encErr;
        }
      }
      return true;
    } catch (err: any) {
      if (
        err.status === 403 ||
        err.status === 404 ||
        String(err.message || err).includes(" 403") ||
        String(err.message || err).includes(" 404")
      ) {
        return false;
      }
      throw err;
    }
  }

  private async resolveOrCreateDmRoom(userId: string, excludeRoomId?: string): Promise<string> {
    // 1. Check in-memory cache first (validate recipient membership and exclude failed room)
    const cached = this.dmRoomCache.get(userId);
    if (cached) {
      if (cached !== excludeRoomId && (await this.isRoomUsableForUser(cached, userId))) {
        return cached;
      }
      if (this.dmRoomCache.get(userId) === cached) {
        this.dmRoomCache.delete(userId);
      }
    }

    // 2. Check m.direct account data
    const staleRoomsToRemove: string[] = [];
    try {
      const directData = await this.api<Record<string, string[]>>(
        "GET",
        `/_matrix/client/v3/user/${encodeURIComponent(this.userId)}/account_data/m.direct`,
      );
      const existingRooms = directData?.[userId];
      if (Array.isArray(existingRooms) && existingRooms.length > 0) {
        // Iterate mapped rooms and verify whether one is usable (skipping excluded room)
        for (const candidateRoom of existingRooms) {
          if (candidateRoom !== excludeRoomId && (await this.isRoomUsableForUser(candidateRoom, userId))) {
            this.dmRoomCache.set(userId, candidateRoom);
            return candidateRoom;
          } else {
            staleRoomsToRemove.push(candidateRoom);
          }
        }
      }
    } catch (err: any) {
      // 404 is normal if no DMs tracked yet; rethrow other errors (e.g. 500, network failure)
      if (err.status !== 404 && !String(err.message || err).includes(" 404")) {
        throw err;
      }
    }

    // 3. Create a new direct chat room
    const createRes = await this.api<{ room_id: string }>(
      "POST",
      "/_matrix/client/v3/createRoom",
      {
        is_direct: true,
        invite: [userId],
        preset: "trusted_private_chat",
      },
    );
    const roomId = createRes.room_id;
    this.dmRoomCache.set(userId, roomId);

    // 4. Update m.direct account data (serialized across all users, removing stale candidates and adding new room)
    const updatePromise = this.directAccountDataLock.then(async () => {
      let directData: Record<string, string[]> = {};
      try {
        directData = await this.api<Record<string, string[]>>(
          "GET",
          `/_matrix/client/v3/user/${encodeURIComponent(this.userId)}/account_data/m.direct`,
        );
      } catch (err: any) {
        if (err.status !== 404 && !String(err.message || err).includes(" 404")) {
          throw err;
        }
      }

      const rooms = directData[userId] || [];
      const filtered = rooms.filter((r) => !staleRoomsToRemove.includes(r) && r !== roomId);
      filtered.push(roomId);
      directData[userId] = filtered;
      await this.api(
        "PUT",
        `/_matrix/client/v3/user/${encodeURIComponent(this.userId)}/account_data/m.direct`,
        directData,
      );
    });

    // Ensure the lock recovers from rejections so future resolutions can still proceed
    this.directAccountDataLock = updatePromise.catch(() => {});
    try {
      await updatePromise;
    } catch (err: any) {
      log.warn("matrix", `failed to persist m.direct for ${userId}: ${err.message || err}`);
    }

    return roomId;
  }

  private async removeRoomFromDirectData(userId: string, roomId: string): Promise<void> {
    const removePromise = this.directAccountDataLock.then(async () => {
      let directData: Record<string, string[]> = {};
      try {
        directData = await this.api<Record<string, string[]>>(
          "GET",
          `/_matrix/client/v3/user/${encodeURIComponent(this.userId)}/account_data/m.direct`,
        );
      } catch (err: any) {
        if (err.status !== 404 && !String(err.message || err).includes(" 404")) {
          throw err;
        }
        return;
      }

      const rooms = directData[userId];
      if (Array.isArray(rooms) && rooms.includes(roomId)) {
        const filtered = rooms.filter((r) => r !== roomId);
        if (filtered.length === 0) {
          delete directData[userId];
        } else {
          directData[userId] = filtered;
        }
        await this.api(
          "PUT",
          `/_matrix/client/v3/user/${encodeURIComponent(this.userId)}/account_data/m.direct`,
          directData,
        );
      }
    });

    this.directAccountDataLock = removePromise.catch(() => {});
    await removePromise;
  }

  private async syncLoop(
    onMessage: StartOptions["onMessage"],
  ): Promise<void> {
    let backoff = 1000;
    const maxBackoff = 60000;

    while (this.running) {
      this.abort = new AbortController();
      try {
        // If we don't have a cursor yet (first connect or recovered after
        // total outage), prime with timeout=0 and SKIP processing events —
        // the initial sync returns recent room history which would replay
        // as incoming messages. Only events arriving after the cursor is
        // established should be delivered.
        const cursor = this.nextBatch;
        const priming = cursor == null;
        const path = priming
          ? `/_matrix/client/v3/sync?timeout=0`
          : `/_matrix/client/v3/sync?since=${encodeURIComponent(cursor!)}&timeout=30000`;

        const sync = await this.api<MatrixSync>("GET", path, undefined, this.abort.signal);
        const wasDown = this._status !== "connected";
        this.nextBatch = sync.next_batch;
        this._status = "connected";
        this._statusDetail = undefined;
        if (wasDown) {
          log("matrix", `connected as ${this.userId}`);
        }
        backoff = 1000;

        // Accept invites — always, even during priming. Sync only reports
        // invites in the delta, so if we skipped them on first connect, any
        // invites that arrived while offline would be missed until the inviter
        // retries.
        const invites = sync.rooms?.invite || {};
        for (const roomId of Object.keys(invites)) {
          try {
            await this.api("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/join`);
            log("matrix", `joined ${roomId}`);
          } catch (err: any) {
            log.warn("matrix", `failed to join ${roomId}: ${err.message || err}`);
          }
        }

        // Skip timeline processing on the priming sync — it would replay
        // recent room history as incoming messages. Only events arriving
        // after the cursor is established should be delivered.
        if (priming) continue;

        // Process new messages in joined rooms
        const joins = sync.rooms?.join || {};
        for (const [roomId, room] of Object.entries(joins)) {
          const events = room.timeline?.events || [];
          for (const ev of events) {
            if (ev.type !== "m.room.message") continue;
            if (ev.sender === this.userId) continue; // our own sends
            const content = ev.content || {};
            const msgtype = typeof content.msgtype === "string" ? content.msgtype : "";
            const supportedMsgTypes = ["m.text", "m.image", "m.file", "m.audio", "m.video"];
            if (!supportedMsgTypes.includes(msgtype)) continue;

            const body = content.body || "";
            // Fire and forget — don't block the sync loop on a long turn
            this.handleIncoming(roomId, ev.sender, body, content, onMessage).catch((err) => {
              log.error("matrix", `handle incoming failed: ${err.message || err}`);
            });
          }
        }
      } catch (err: any) {
        if (err.name === "AbortError" || !this.running) break;
        this._status = "error";
        this._statusDetail = err.message || String(err);

        // Fatal auth errors — token revoked, wrong homeserver, etc. No point retrying.
        const msg = this._statusDetail || "";
        if (/\b(401|403)\b/.test(msg) || /M_UNKNOWN_TOKEN|M_MISSING_TOKEN|M_FORBIDDEN/.test(msg)) {
          log.error("matrix", `auth failed, stopping sync loop: ${msg}`);
          this.running = false;
          break;
        }

        // Exponential backoff with jitter. Resets to 1s after any successful sync.
        const jitter = 0.75 + Math.random() * 0.5; // ±25%
        const wait = Math.min(backoff * jitter, maxBackoff);
        log.warn("matrix", `sync error, retrying in ${Math.round(wait)}ms: ${msg}`);
        await sleep(wait);
        backoff = Math.min(backoff * 2, maxBackoff);
      }
    }
  }

  private async handleIncoming(
    roomId: string,
    sender: string,
    text: string,
    content: Record<string, any>,
    onMessage: StartOptions["onMessage"],
  ): Promise<void> {
    const attachments: Attachment[] = [];

    // If message is a media event with an MXC URL, download the attachment
    if (content.url && typeof content.url === "string") {
      const att = await this.downloadMediaAttachment(content);
      if (att) attachments.push(att);
    }

    const hasText = Boolean(text.trim());
    if (!hasText && attachments.length === 0) return;

    log(
      "matrix",
      `message from ${sender} in ${roomId}: ${(text || "[media]").slice(0, 80)}${attachments.length ? ` +${attachments.length} file(s)` : ""}`,
    );

    // Pairing: auto-pair first user, gate others
    if (this.pairing && !this.pairing.isPaired(sender)) {
      if (!this.pairing.hasAnyPairedUsers()) {
        await this.pairing.autoPairFirst(sender, "matrix", roomId);
      } else {
        // Both Matrix user IDs and room IDs contain colons, so use a
        // structured key to avoid delimiter collisions.
        const key = JSON.stringify([sender, roomId]);
        if (this.sentCodes.has(key)) return;
        this.sentCodes.add(key);
        const code = await this.pairing.getOrCreateCode(sender, "matrix", `matrix:${roomId}`);
        await this.sendMessage(
          roomId,
          `${sender} is not paired with this agent.\n\nPairing code: ${code}\n\nShare this code with the agent's operator to approve access.`,
        );
        return;
      }
    }

    // Keep typing indicator alive while the turn runs. Matrix clients like Cinny
    // expire typing state after 5 seconds, so refresh every 3 seconds.
    const typingInterval = setInterval(() => {
      this.setTyping(roomId, true).catch(() => {});
    }, 3000);
    await this.setTyping(roomId, true).catch(() => {});

    let currentText = "";
    let hasToolCalls = false;
    let sendQueue = Promise.resolve();

    const queueSend = (content: string) => {
      sendQueue = sendQueue
        .then(() => this.sendMessage(roomId, content))
        .catch((err) => {
          log.error("matrix", `failed to send message in ${roomId}: ${err?.message || err}`);
        });
      return sendQueue;
    };

    try {
      const response = await onMessage(
        {
          text,
          userId: sender,
          chatId: roomId,
          interface: "matrix",
          isDirect: await this.isDirectRoom(roomId, text),
          channel: `matrix:${roomId}`,
          attachments: attachments.length > 0 ? attachments : undefined,
        },
        async (event) => {
          if (event.type === "text-delta") {
            currentText += event.text || "";
          } else if (event.type === "tool-call") {
            hasToolCalls = true;
            const intermediate = currentText.trim();
            currentText = "";
            if (intermediate && !isNoReply(intermediate)) {
              queueSend(intermediate);
              this.setTyping(roomId, true).catch(() => {});
            }
          }
        },
      );

      clearInterval(typingInterval);
      await this.setTyping(roomId, false).catch(() => {});

      // Send any remaining or final response text
      const remaining = currentText.trim() || (!hasToolCalls ? (response || "").trim() : "");
      if (remaining && !isNoReply(remaining)) {
        const voiceIn = attachments.some((a) => a.type === "audio");
        if (voiceIn && ttsAvailable()) {
          sendQueue = sendQueue.then(async () => {
            try {
              await this.sendVoiceReply(roomId, remaining);
            } catch (err: any) {
              log.warn("matrix", `voice reply failed, falling back to text: ${err?.message || err}`);
              await this.sendMessage(roomId, remaining);
            }
          });
        } else {
          queueSend(remaining);
        }
      }
      await sendQueue;
    } catch (err: any) {
      clearInterval(typingInterval);
      await this.setTyping(roomId, false).catch(() => {});
      const reason = String(err?.message || err || "Error processing message.");
      log.error("matrix", `turn failed in ${roomId}: ${reason}`);
      await this.sendMessage(roomId, `⚠️ ${reason.slice(0, 300)}`).catch(() => {});
    }
  }

  private async downloadMediaAttachment(content: Record<string, any>): Promise<Attachment | null> {
    const mxc = content.url;
    const match = typeof mxc === "string" ? mxc.match(/^mxc:\/\/([^/]+)\/(.+)$/) : null;
    if (!match) return null;

    const [, serverName, mediaId] = match;
    const info = content.info || {};
    const size = typeof info.size === "number" ? info.size : 0;
    if (size > MAX_FILE_SIZE) {
      log.warn("matrix", `attachment ${content.body || mediaId} exceeds max file size (${size} bytes)`);
      return null;
    }

    const mimeType = info.mimetype || "application/octet-stream";
    const filename = content.body || mediaId;

    try {
      // Modern MSC3916 authenticated media endpoint, standard v3, and legacy endpoints
      const paths = [
        `/_matrix/client/v1/media/download/${encodeURIComponent(serverName)}/${encodeURIComponent(mediaId)}`,
        `/_matrix/media/v3/download/${encodeURIComponent(serverName)}/${encodeURIComponent(mediaId)}`,
        `/_matrix/client/v3/media/download/${encodeURIComponent(serverName)}/${encodeURIComponent(mediaId)}`,
      ];

      for (const path of paths) {
        try {
          const res = await fetch(`${this.homeserver}${path}`, {
            headers: {
              Authorization: `Bearer ${this.token}`,
            },
          });
          if (res.ok) {
            const buf = Buffer.from(await res.arrayBuffer());
            if (buf.length > MAX_FILE_SIZE) return null;
            return {
              type: mimeToType(mimeType),
              data: buf,
              mimeType,
              filename,
              size: buf.length,
            };
          }
        } catch {
          // try next path
        }
      }
      log.warn("matrix", `failed to download media from ${mxc}`);
      return null;
    } catch (err: any) {
      log.warn("matrix", `download error for ${mxc}: ${err.message || err}`);
      return null;
    }
  }

  private async sendMessage(roomId: string, body: string): Promise<void> {
    const txnId = `kern-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const formatted = mdToMatrixHtml(body);
    const plainBody = hasAnsi(body) ? stripAnsi(body) : body;
    const payload: Record<string, unknown> = {
      msgtype: "m.text",
      body: plainBody,
    };
    if (formatted) {
      payload.format = "org.matrix.custom.html";
      payload.formatted_body = formatted;
    }

    await this.api(
      "PUT",
      `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${txnId}`,
      payload,
    );
  }

  private async uploadMedia(data: Buffer, filename: string, mimeType: string): Promise<string> {
    const endpoints = [
      `/_matrix/media/v3/upload?filename=${encodeURIComponent(filename)}`,
      `/_matrix/client/v1/media/upload?filename=${encodeURIComponent(filename)}`,
    ];

    let lastError: any = null;
    for (const ep of endpoints) {
      try {
        const res = await fetch(`${this.homeserver}${ep}`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.token}`,
            "Content-Type": mimeType,
          },
          body: new Uint8Array(data),
        });
        if (res.ok) {
          const json = await res.json() as { content_uri?: string };
          if (json.content_uri) return json.content_uri;
        } else {
          lastError = new Error(`upload to ${ep} status ${res.status}`);
        }
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError || new Error("matrix media upload failed");
  }

  private async sendVoiceReply(roomId: string, text: string): Promise<void> {
    const audio = await synthesizeSpeech(stripForSpeech(text));
    if (!audio) throw new Error("speech synthesis unavailable");

    const contentUri = await this.uploadMedia(audio.data, audio.filename, audio.mimeType);
    const txnId = `kern-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const payload: Record<string, unknown> = {
      msgtype: "m.audio",
      body: audio.filename || "voice-message.ogg",
      url: contentUri,
      info: {
        mimetype: audio.mimeType,
        size: audio.data.length,
      },
      "org.matrix.msc3245.voice": {},
    };

    await this.api(
      "PUT",
      `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${txnId}`,
      payload,
    );
  }

  private async setTyping(roomId: string, typing: boolean): Promise<void> {
    await this.api(
      "PUT",
      `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/typing/${encodeURIComponent(this.userId)}`,
      typing ? { typing: true, timeout: 30000 } : { typing: false },
    );
  }

  private async api<T = any>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const res = await fetch(`${this.homeserver}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const error: any = new Error(`matrix ${method} ${path} ${res.status}: ${text.slice(0, 200)}`);
      error.status = res.status;
      throw error;
    }
    return res.json() as Promise<T>;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Convert markdown to Matrix-compliant HTML (`org.matrix.custom.html`).
 * Returns undefined if no markdown constructs are detected.
 */
export function mdToMatrixHtml(text: string): string | undefined {
  const containsAnsi = hasAnsi(text);
  if (!containsAnsi && !/[*_`~#\[\]>|\\-]/.test(text)) {
    return undefined;
  }

  // If text contains a code fence with ANSI escape codes (e.g. ```text\n\x1b[...m\n``` or ```ansi\n...\n```)
  // or bare ANSI escapes, convert the ANSI escape codes inside code blocks to styled HTML tags.
  let markdownText = text;
  if (containsAnsi) {
    markdownText = text.replace(/```(?:[a-zA-Z0-9_-]+)?\n([\s\S]*?)\n```/g, (_match, code) => {
      // If code contains ANSI, replace code block with pre/code with ansiToHtml rendered
      if (hasAnsi(code)) {
        return `<pre><code>${ansiToHtml(code)}</code></pre>`;
      }
      return _match;
    });
  }

  // Parse markdown with marked (GFM tables, tasklists, autolinks, nested lists)
  let html = marked.parse(markdownText, { gfm: true, breaks: false }) as string;

  // Unwrap <p> directly inside <li> so list markers and text remain inline
  // (CommonMark loose lists wrap <li> text in <p>, which introduces line breaks in Matrix clients)
  html = html
    .replace(/<li>(\s*)<p>([\s\S]*?)<\/p>/gi, "<li>$1$2")
    .replace(/<li>(\s*)<p>/gi, "<li>$1");

  return html.trim() || undefined;
}

// Minimal typings for the parts of /sync we care about
interface MatrixSync {
  next_batch: string;
  rooms?: {
    invite?: Record<string, unknown>;
    join?: Record<string, {
      timeline?: { events?: MatrixEvent[] };
    }>;
  };
}

interface MatrixEvent {
  type: string;
  sender: string;
  content?: {
    msgtype?: string;
    body?: string;
  };
}
