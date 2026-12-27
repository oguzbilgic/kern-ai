import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, chmod } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import {
  GoogleChatInterface,
  ALL_SPACES_TARGET,
} from "../src/interfaces/google-chat.ts";
import { loadGoogleCredentials, RefreshTokenSource } from "../src/interfaces/google-auth.ts";
import { googleChatTool, setGoogleChatClient } from "../src/plugins/googlechat/tools.ts";
import { PairingManager } from "../src/pairing.ts";
import type { IncomingMessage } from "../src/interfaces/types.ts";

// ---------------------------------------------------------------------------
// Fixtures: user mode
// ---------------------------------------------------------------------------

const SUB = "projects/p/subscriptions/agent-events";
const TOPIC = "projects/p/topics/agent-events";
const NOW = Date.parse("2026-12-26T12:00:00Z");
const SELF = "users/500";
const ALICE = { name: "users/111", type: "HUMAN" };
const BOB = { name: "users/222", type: "HUMAN" };

let seq = 0;

interface Call { method: string; url: string; body: any }

/** A Workspace Events API notification as Pub/Sub delivers it (no resource data). */
function wsEvent(type: string, data: unknown, ackId = `ack-${++seq}`) {
  return {
    ackId,
    message: {
      data: Buffer.from(JSON.stringify(data)).toString("base64"),
      messageId: `ps-${seq}`,
      attributes: { "ce-type": type, "ce-subject": "//chat.googleapis.com/spaces/X" },
    },
  };
}

function created(name: string, ackId?: string) {
  return wsEvent("google.workspace.chat.message.v1.created", { message: { name } }, ackId);
}

async function setup(opts: {
  messages?: Record<string, any>;
  spaces?: Record<string, string>;
  subscriptions?: any[];
  operation?: any;
  spaceStatus?: number;
  pairUsers?: string[];
  reply?: (m: IncomingMessage) => string | Promise<string>;
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), "kern-gchat-user-"));
  await mkdir(join(dir, ".kern"), { recursive: true });
  const pairing = new PairingManager(dir);
  await pairing.load();
  for (const u of opts.pairUsers ?? ["users/111"]) await pairing.autoPairFirst(u, "googlechat", "spaces/DM1");
  const calls: Call[] = [];
  const delivered: IncomingMessage[] = [];
  const fetchImpl = (async (input: any, init: any = {}) => {
    const url = String(input);
    const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
    const method = init.method || "GET";
    calls.push({ method, url, body });
    if (url.endsWith(":acknowledge") || url.endsWith(":modifyAckDeadline")) return new Response("{}", { status: 200 });
    if (url.includes("workspaceevents.googleapis.com")) {
      if (url.endsWith("/operations/x")) {
        return Response.json(opts.operation ?? { name: "operations/x", done: true, response: { name: "subscriptions/s1" } });
      }
      if (method === "GET") return new Response(JSON.stringify({ subscriptions: opts.subscriptions ?? [] }), { status: 200 });
      return new Response(JSON.stringify({ name: "operations/x", done: false }), { status: 200 });
    }
    const m = url.match(/chat\.googleapis\.com\/v1\/(spaces\/[^/?]+)(\/messages\/[^/?]+)?(\/messages)?/);
    if (m && method === "GET" && m[2]) {
      const msg = opts.messages?.[`${m[1]}${m[2]}`];
      return msg ? new Response(JSON.stringify(msg), { status: 200 }) : new Response("{}", { status: 404 });
    }
    if (m && method === "GET" && !m[2] && !m[3]) {
      if (opts.spaceStatus) return new Response("{}", { status: opts.spaceStatus });
      return new Response(JSON.stringify({ name: m[1], spaceType: opts.spaces?.[m[1]] ?? "SPACE" }), { status: 200 });
    }
    if (m && method === "POST" && m[3]) {
      return new Response(JSON.stringify({ name: `${m[1]}/messages/out${++seq}`, sender: { name: SELF } }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  }) as typeof fetch;

  const gc = new GoogleChatInterface({
    subscription: SUB,
    credentialsPath: "",
    eventsTopic: TOPIC,
    pairing,
    fetchImpl,
    tokenSource: { getToken: async () => "user-token" },
    userModeSelf: SELF,
    now: () => NOW,
    sleep: async () => {},
    leaseIntervalMs: 60_000,
    minWriteIntervalMs: 0,
  });
  const ok = await gc.init(async (msg) => {
    delivered.push(msg);
    return opts.reply ? opts.reply(msg) : "on it";
  });
  assert.equal(ok, true);
  const acks = () => calls.filter((c) => c.url.endsWith(":acknowledge")).flatMap((c) => c.body.ackIds);
  const posts = () => calls.filter((c) => c.method === "POST" && /chat\.googleapis\.com\/v1\/spaces\/[^/]+\/messages/.test(c.url));
  return { gc, calls, delivered, acks, posts, pairing };
}

function msg(space: string, id: string, sender: any, text: string, thread?: string) {
  return {
    name: `${space}/messages/${id}`,
    sender,
    text,
    createTime: new Date(NOW - 2000).toISOString(),
    thread: { name: thread ?? `${space}/threads/${id}` },
    space: { name: space },
  };
}

test("user mode: a paired sender's command runs in a group chat but not in a named space", async () => {
  const messages = {
    "spaces/ROOM/messages/1": msg("spaces/ROOM", "1", ALICE, "/restart"),
    "spaces/GRP/messages/2": msg("spaces/GRP", "2", ALICE, "/restart"),
  };
  const t = await setup({ messages, spaces: { "spaces/GRP": "GROUP_CHAT" } });
  await t.gc.handleReceived(created("spaces/ROOM/messages/1", "ack-1"));
  await t.gc.idle();
  assert.equal(t.delivered.length, 0);
  assert.equal(t.posts().length, 0);
  assert.deepEqual(t.acks(), ["ack-1"]);
  await t.gc.handleReceived(created("spaces/GRP/messages/2", "ack-2"));
  await t.gc.idle();
  assert.deepEqual(t.delivered.map((d) => [d.text, d.chatId]), [["/restart", "spaces/GRP"]]);
});

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

test("loadGoogleCredentials: authorized_user file selects user credentials; errors never echo contents", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kern-gcred-"));
  const user = join(dir, "user.json");
  await writeFile(user, JSON.stringify({ type: "authorized_user", client_id: "cid", client_secret: "csecret", refresh_token: "rt-SECRET" }));
  await chmod(user, 0o600);
  const creds = await loadGoogleCredentials(user);
  assert.equal(creds.kind, "authorized_user");

  const missing = join(dir, "missing.json");
  await writeFile(missing, JSON.stringify({ type: "authorized_user", client_id: "cid", client_secret: "rt-SECRET" }));
  await assert.rejects(loadGoogleCredentials(missing), (err: any) => {
    assert.match(err.message, /missing refresh_token/);
    assert.doesNotMatch(err.message, /SECRET/);
    return true;
  });
});

test("RefreshTokenSource: refreshes at Google with the refresh token, caches, and errors leak nothing", async () => {
  let calls = 0;
  let sent = "";
  const fetchImpl = (async (url: any, init: any) => {
    calls++;
    sent = String(init.body);
    assert.equal(String(url), "https://oauth2.googleapis.com/token");
    return new Response(JSON.stringify({ access_token: "at-1", expires_in: 3600 }), { status: 200 });
  }) as typeof fetch;
  const src = new RefreshTokenSource({ client_id: "cid", client_secret: "cs", refresh_token: "rt" }, fetchImpl, () => NOW);
  assert.equal(await src.getToken(), "at-1");
  assert.equal(await src.getToken(), "at-1");
  assert.equal(calls, 1);
  assert.match(sent, /grant_type=refresh_token/);

  const bad = new RefreshTokenSource(
    { client_id: "cid", client_secret: "cs", refresh_token: "rt-SECRET" },
    (async () => new Response(JSON.stringify({ error: "invalid_grant", error_description: "rt-SECRET revoked" }), { status: 400 })) as typeof fetch,
    () => NOW,
  );
  await assert.rejects(bad.getToken(), (err: any) => {
    assert.equal(err.message, "token refresh failed: 400 invalid_grant");
    return true;
  });
});

test("user mode without GOOGLE_CHAT_EVENTS_TOPIC refuses to start", async () => {
  const gc = new GoogleChatInterface({
    subscription: SUB,
    credentialsPath: "",
    tokenSource: { getToken: async () => "t" },
    userModeSelf: SELF,
  });
  assert.equal(await gc.init(async () => ""), false);
  assert.match(gc.statusDetail || "", /GOOGLE_CHAT_EVENTS_TOPIC/);
});

// ---------------------------------------------------------------------------
// Receiving
// ---------------------------------------------------------------------------

test("space message from a paired user is delivered without an @mention, reply goes to its thread", async () => {
  const m = msg("spaces/ROOM1", "m1", ALICE, "can you check the deploy?");
  const { gc, delivered, posts, acks } = await setup({ messages: { [m.name]: m } });
  const ev = created(m.name, "ack-a");
  await gc.handleReceived(ev);
  await gc.idle();
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].text, "can you check the deploy?");
  assert.equal(delivered[0].userId, "users/111");
  assert.equal(delivered[0].chatId, "spaces/ROOM1/threads/m1");
  assert.equal(posts().length, 1);
  assert.deepEqual(posts()[0].body.thread, { name: "spaces/ROOM1/threads/m1" });
  assert.deepEqual(acks(), ["ack-a"]);
});

test("the agent's own messages are dropped and acked (no echo loop)", async () => {
  const m = msg("spaces/ROOM1", "self1", { name: SELF, type: "HUMAN" }, "my own reply");
  // SELF is paired too, so only the self check can stop the echo.
  const { gc, delivered, posts, acks } = await setup({ messages: { [m.name]: m }, pairUsers: ["users/111", SELF] });
  await gc.handleReceived(created(m.name, "ack-self"));
  await gc.idle();
  assert.equal(delivered.length, 0);
  assert.equal(posts().length, 0);
  assert.deepEqual(acks(), ["ack-self"]);
});

test("unpaired sender in a space is ignored silently: no pairing code posted in shared spaces", async () => {
  const m = msg("spaces/ROOM1", "b1", BOB, "hey everyone");
  const { gc, delivered, posts, acks } = await setup({ messages: { [m.name]: m } });
  await gc.handleReceived(created(m.name, "ack-b"));
  await gc.idle();
  assert.equal(delivered.length, 0);
  assert.equal(posts().length, 0);
  assert.deepEqual(acks(), ["ack-b"]);
});

test("unpaired DM sender still gets a pairing code", async () => {
  const m = msg("spaces/DM2", "d1", BOB, "hi");
  const { gc, delivered, posts } = await setup({ messages: { [m.name]: m }, spaces: { "spaces/DM2": "DIRECT_MESSAGE" } });
  await gc.handleReceived(created(m.name));
  await gc.idle();
  assert.equal(delivered.length, 0);
  assert.equal(posts().length, 1);
  assert.match(posts()[0].body.text, /KERN-/);
});

test("a deleted message (404 on fetch) is acked and nothing is delivered", async () => {
  const { gc, delivered, acks } = await setup({ messages: {} });
  await gc.handleReceived(created("spaces/ROOM1/messages/gone", "ack-gone"));
  await gc.idle();
  assert.equal(delivered.length, 0);
  assert.deepEqual(acks(), ["ack-gone"]);
});

test("batchCreated delivers each message once", async () => {
  const m1 = msg("spaces/ROOM1", "x1", ALICE, "one", "spaces/ROOM1/threads/t");
  const m2 = msg("spaces/ROOM1", "x2", ALICE, "two", "spaces/ROOM1/threads/t");
  const { gc, delivered } = await setup({ messages: { [m1.name]: m1, [m2.name]: m2 } });
  await gc.handleReceived(wsEvent("google.workspace.chat.message.v1.batchCreated", {
    messages: [{ message: { name: m1.name } }, { message: { name: m2.name } }],
  }));
  await gc.idle();
  assert.deepEqual(delivered.map((d) => d.text), ["one", "two"]);
});

test("batchCreated waits for the slow sibling before acking, including an in-flight redelivery", async () => {
  const slow = msg("spaces/ROOM1", "slow", ALICE, "wait");
  const ignored = msg("spaces/ROOM1", "ignored", BOB, "ignore");
  let finish!: () => void;
  const wait = new Promise<string>((resolve) => { finish = () => resolve("done"); });
  const { gc, delivered, acks } = await setup({
    messages: { [slow.name]: slow, [ignored.name]: ignored },
    reply: () => wait,
  });
  const data = { messages: [{ message: { name: slow.name } }, { message: { name: ignored.name } }] };
  const batch = wsEvent("google.workspace.chat.message.v1.batchCreated", data, "ack-batch");
  await gc.handleReceived(batch);
  await gc.handleReceived(batch);
  await gc.handleReceived(wsEvent("google.workspace.chat.message.v1.batchCreated", data, "ack-new"));
  assert.deepEqual(acks(), []);
  finish();
  await gc.idle();
  assert.equal(delivered.length, 1);
  assert.deepEqual(acks().sort(), ["ack-batch", "ack-new"]);
});

test("transient space lookup failures leave the delivery unacked", async () => {
  const m = msg("spaces/DM1", "retry", ALICE, "hello");
  for (const spaceStatus of [429, 503]) {
    const { gc, delivered, acks } = await setup({ messages: { [m.name]: m }, spaceStatus });
    await assert.rejects(gc.handleReceived(created(m.name)), new RegExp(String(spaceStatus)));
    await gc.idle();
    assert.equal(delivered.length, 0);
    assert.deepEqual(acks(), []);
  }
});

test("the same message delivered twice runs once", async () => {
  const m = msg("spaces/ROOM1", "dup", ALICE, "once please");
  const { gc, delivered } = await setup({ messages: { [m.name]: m } });
  await gc.handleReceived(created(m.name));
  await gc.idle();
  await gc.handleReceived(created(m.name));
  await gc.idle();
  assert.equal(delivered.length, 1);
});

test("other workspace event types (membership, reactions, deletes) are acked and ignored", async () => {
  const { gc, delivered, acks } = await setup();
  await gc.handleReceived(wsEvent("google.workspace.chat.membership.v1.created", { membership: { name: "spaces/X/members/1" } }, "ack-m"));
  assert.equal(delivered.length, 0);
  assert.deepEqual(acks(), ["ack-m"]);
});

test("app-format events are still handled in user mode (no @mention gate)", async () => {
  const { gc, delivered } = await setup();
  const raw = { type: "MESSAGE", eventTime: new Date(NOW - 1000).toISOString(), user: ALICE, space: { name: "spaces/ROOM1", spaceType: "SPACE" },
    message: { name: "spaces/ROOM1/messages/app1", text: "no mention", thread: { name: "spaces/ROOM1/threads/app1" } } };
  await gc.handleReceived({ ackId: "a", message: { data: Buffer.from(JSON.stringify(raw)).toString("base64"), messageId: "p" } });
  await gc.idle();
  assert.equal(delivered.length, 1);
});

// ---------------------------------------------------------------------------
// Events subscription upkeep
// ---------------------------------------------------------------------------

test("ensureEventsSubscription creates one all-spaces subscription without resource data", async () => {
  const { gc, calls } = await setup({ subscriptions: [] });
  assert.equal(await gc.ensureEventsSubscription(), true);
  const create = calls.find((c) => c.method === "POST" && c.url.endsWith("workspaceevents.googleapis.com/v1/subscriptions"));
  assert.ok(create);
  assert.equal(create!.body.targetResource, ALL_SPACES_TARGET);
  assert.deepEqual(create!.body.eventTypes, ["google.workspace.chat.message.v1.created"]);
  assert.ok(calls.some((c) => c.method === "GET" && c.url.endsWith("/v1/operations/x")));
  assert.equal(create!.body.notificationEndpoint.pubsubTopic, TOPIC);
  assert.equal(create!.body.payloadOptions.includeResource, false);
});

test("ensureEventsSubscription renews one close to expiry, reactivates a suspended one, leaves a fresh one alone", async () => {
  const soon = { name: "subscriptions/s1", state: "ACTIVE", expireTime: new Date(NOW + 3600_000).toISOString(), notificationEndpoint: { pubsubTopic: TOPIC } };
  let t = await setup({ subscriptions: [soon] });
  await t.gc.ensureEventsSubscription();
  const patch = t.calls.find((c) => c.method === "PATCH");
  assert.ok(patch && patch.url.includes("subscriptions/s1?updateMask=ttl"));

  const suspended = { ...soon, state: "SUSPENDED", suspensionReason: "USER_AUTHORIZATION_FAILURE" };
  t = await setup({ subscriptions: [suspended] });
  await t.gc.ensureEventsSubscription();
  assert.ok(t.calls.find((c) => c.method === "POST" && c.url.endsWith("subscriptions/s1:reactivate")));
  assert.ok(t.calls.find((c) => c.method === "PATCH" && c.url.includes("subscriptions/s1?updateMask=ttl")));

  const fresh = { ...soon, expireTime: new Date(NOW + 6 * 24 * 3600_000).toISOString() };
  t = await setup({ subscriptions: [fresh] });
  await t.gc.ensureEventsSubscription();
  assert.equal(t.calls.filter((c) => c.url.includes("workspaceevents") && c.method !== "GET").length, 0);
});

test("a subscription to a different topic reports the conflict without creating a duplicate", async () => {
  const other = { name: "subscriptions/s9", state: "ACTIVE", expireTime: new Date(NOW + 6 * 86400_000).toISOString(), notificationEndpoint: { pubsubTopic: "projects/p/topics/other" } };
  const { gc, calls } = await setup({ subscriptions: [other] });
  assert.equal(await gc.ensureEventsSubscription(), false);
  assert.match(gc.statusDetail || "", /projects\/p\/topics\/other.*GOOGLE_CHAT_EVENTS_TOPIC/);
  assert.equal(calls.some((c) => c.method === "POST"), false);
});

test("ensureEventsSubscription reports failed or unfinished operations", async () => {
  const failed = await setup({ operation: { name: "operations/x", done: true, error: { code: 7, message: "permission denied" } } });
  assert.equal(await failed.gc.ensureEventsSubscription(), false);
  assert.match(failed.gc.statusDetail || "", /permission denied/);

  const pending = await setup({ operation: { name: "operations/x", done: false } });
  assert.equal(await pending.gc.ensureEventsSubscription(), false);
  assert.match(pending.gc.statusDetail || "", /did not finish/);
  assert.equal(pending.calls.filter((c) => c.url.endsWith("/operations/x")).length, 5);
});

test("ensureEventsSubscription returns false on error so caller retries sooner", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kern-gchat-suberr-"));
  await mkdir(join(dir, ".kern"), { recursive: true });
  const gc = new GoogleChatInterface({
    subscription: SUB,
    credentialsPath: "",
    eventsTopic: TOPIC,
    fetchImpl: (async () => new Response("nope", { status: 503 })) as typeof fetch,
    tokenSource: { getToken: async () => "user-token" },
    userModeSelf: SELF,
    now: () => NOW,
    sleep: async () => {},
  });
  assert.equal(await gc.init(async () => ""), true);
  assert.equal(await gc.ensureEventsSubscription(), false);
  assert.equal(gc.status, "error");
});

// ---------------------------------------------------------------------------
// googlechat tool
// ---------------------------------------------------------------------------

const run = (input: any) => (googleChatTool.execute as any)(input, {});

test("googlechat tool: error when the interface is not running", async () => {
  setGoogleChatClient(null);
  const r: any = await run({ action: "spaces" });
  assert.match(r.error, /not running/);
});

test("googlechat tool: history, react and createSpace call the Chat API with validated names", async () => {
  const seen: Array<[string, string, any]> = [];
  setGoogleChatClient({
    mode: "user",
    self: SELF,
    chatApi: async (method: string, path: string, body?: any) => {
      seen.push([method, path, body]);
      if (path.startsWith("spaces/R/messages?")) return { messages: [msg("spaces/R", "1", ALICE, "hello")] };
      if (path === "spaces:setup") return { name: "spaces/NEW", displayName: body.space.displayName, spaceUri: "https://chat.google.com/room/NEW" };
      return { name: "spaces/R/messages/1/reactions/r1" };
    },
  } as any);
  const h: any = await run({ action: "history", space: "spaces/R", limit: 5, since: "2026-12-26T00:00:00Z" });
  assert.equal(h.messages[0].text, "hello");
  assert.match(seen[0][1], /pageSize=5/);
  assert.match(decodeURIComponent(seen[0][1]), /createTime > "2026-12-26T00:00:00.000Z"/);

  const r: any = await run({ action: "react", message: "spaces/R/messages/1", emoji: "👀" });
  assert.equal(r.success, true);
  assert.deepEqual(seen[1], ["POST", "spaces/R/messages/1/reactions", { emoji: { unicode: "👀" } }]);

  const c: any = await run({ action: "createSpace", displayName: "Ops", users: ["users/alice@example.com"] });
  assert.equal(c.name, "spaces/NEW");

  const bad: any = await run({ action: "history", space: "../../etc" });
  assert.match(bad.error, /space/);
  setGoogleChatClient(null);
});

test("uploadFile sends multipart/related metadata and binary media", async () => {
  const data = Buffer.from([0, 255, 13, 10]);
  const ref = { attachmentUploadToken: "token" };
  const gc = new GoogleChatInterface({
    subscription: SUB,
    credentialsPath: "",
    tokenSource: { getToken: async () => "user-token" },
    fetchImpl: (async (input: any, init: any) => {
      if (String(input).includes("attachments:upload?uploadType=multipart")) {
        const type = new Headers(init.headers).get("Content-Type") || "";
        assert.match(type, /^multipart\/related; boundary=[\w-]+$/);
        const boundary = type.split("boundary=")[1];
        assert.deepEqual(init.body, Buffer.concat([
          Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{"filename":"test.bin"}\r\n`),
          Buffer.from(`--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`),
          data,
          Buffer.from(`\r\n--${boundary}--\r\n`),
        ]));
        return Response.json({ attachmentDataRef: ref });
      }
      assert.deepEqual(JSON.parse(init.body).attachment, [{ attachmentDataRef: ref }]);
      return Response.json({ name: "spaces/R/messages/out" });
    }) as typeof fetch,
  });
  const result = await gc.uploadFile("spaces/R", "test.bin", data, "application/octet-stream");
  assert.equal(result.name, "spaces/R/messages/out");
});

test("chatApi refuses paths outside the Chat API", async () => {
  const { gc } = await setup();
  await assert.rejects(gc.chatApi("GET", "https://evil.example/x"), /Chat API v1 path/);
  await assert.rejects(gc.chatApi("GET", "spaces/../../oauth"), /Chat API v1 path/);
});

test("googlechat tool: unreact requires user mode and escapes filter characters", async () => {
  setGoogleChatClient({ mode: "app", self: null, chatApi: async () => ({}) } as any);
  const appRes: any = await run({ action: "unreact", message: "spaces/R/messages/1", emoji: "👀" });
  assert.match(appRes.error, /user mode/);

  let seenPath = "";
  setGoogleChatClient({
    mode: "user",
    self: SELF,
    chatApi: async (method: string, path: string) => {
      if (method === "GET") {
        seenPath = path;
        return { reactions: [] };
      }
      return {};
    },
  } as any);
  const okRes: any = await run({ action: "unreact", message: "spaces/R/messages/1", emoji: 'a\\"b' });
  assert.equal(okRes.success, true);
  assert.match(decodeURIComponent(seenPath), /emoji\.unicode = "a\\\\\\"b" AND user\.name = "users\/500"/);
  setGoogleChatClient(null);
});
