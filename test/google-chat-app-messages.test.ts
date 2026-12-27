import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { generateKeyPairSync } from "crypto";
import { GoogleChatInterface, APP_MESSAGES_SCOPE, SCOPES } from "../src/interfaces/google-chat.ts";
import { PairingManager } from "../src/pairing.ts";
import type { IncomingMessage } from "../src/interfaces/types.ts";

// ---------------------------------------------------------------------------
// Fixtures: app mode hearing every space message
// ---------------------------------------------------------------------------

const SUB = "projects/p/subscriptions/agent-chat";
const TOPIC = "projects/p/topics/agent-chat";
const NOW = Date.parse("2026-12-26T12:00:00Z");
const DAY = 24 * 3600_000;
const APP = { name: "users/500", type: "BOT" };
const OTHER_APP = { name: "users/600", type: "BOT" };
const ALICE = { name: "users/111", type: "HUMAN" };
const BOB = { name: "users/222", type: "HUMAN" };
const ROOM = { name: "spaces/ROOM1", spaceType: "SPACE" };
const NOT_APPROVED = "The administrator must grant the app the required OAuth authorization scope for this action.";
const PRIVATE_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();

let seq = 0;

interface Call { method: string; url: string; body: any; token: string }

function pubsub(data: unknown, ackId: string, attributes?: Record<string, string>) {
  return { ackId, message: { data: Buffer.from(JSON.stringify(data)).toString("base64"), messageId: `ps-${++seq}`, attributes } };
}

/** The message as the Chat API returns it. */
function chatMessage(id: string, sender: any, text: string, mention?: { user: any; argumentText: string }) {
  return {
    name: `${ROOM.name}/messages/${id}`,
    sender,
    text,
    argumentText: mention?.argumentText ?? text,
    createTime: new Date(NOW - 2000).toISOString(),
    thread: { name: `${ROOM.name}/threads/${id}` },
    annotations: mention ? [{ type: "USER_MENTION", userMention: { user: mention.user, type: "MENTION" } }] : [],
  };
}

/** The Chat app event for a message, which Google sends only when the app is mentioned. */
function appEvent(message: any, ackId = "ack-app") {
  return pubsub({ chat: { user: message.sender, eventTime: message.createTime, messagePayload: { space: ROOM, message } } }, ackId);
}

/** The Workspace Events API notification for a message: only its name. */
function workspaceEvent(message: { name: string }, ackId = "ack-ws") {
  return pubsub({ message: { name: message.name } }, ackId, { "ce-type": "google.workspace.chat.message.v1.created" });
}

function subscription(space: string, expiresInMs: number, extra: Record<string, unknown> = {}) {
  return {
    name: `subscriptions/${space}`,
    targetResource: `//chat.googleapis.com/spaces/${space}`,
    state: "ACTIVE",
    expireTime: new Date(NOW + expiresInMs).toISOString(),
    notificationEndpoint: { pubsubTopic: TOPIC },
    ...extra,
  };
}

async function setup(opts: {
  eventsTopic?: string | null;
  messages?: any[];
  /** Pages of spaces.list. */
  spaces?: string[][];
  subscriptions?: any[];
  /** HTTP status and Google error message for calls that need the approved scope. */
  refuse?: (call: Call) => { status: number; message: string } | undefined;
  /** Google refuses the token itself. */
  refuseToken?: boolean;
  reply?: () => Promise<string> | string;
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), "kern-gchat-app-"));
  await mkdir(join(dir, ".kern"), { recursive: true });
  const credentialsPath = join(dir, "sa.json");
  await writeFile(credentialsPath, JSON.stringify({ type: "service_account", client_email: "kern@p.iam.gserviceaccount.com", private_key: PRIVATE_KEY }), { mode: 0o600 });
  const pairing = new PairingManager(dir);
  await pairing.load();
  await pairing.autoPairFirst(ALICE.name, "googlechat", "spaces/DM1");
  const calls: Call[] = [];
  const delivered: IncomingMessage[] = [];

  const fetchImpl = (async (input: any, init: any = {}) => {
    const url = String(input);
    if (url === "https://oauth2.googleapis.com/token") {
      const assertion = new URLSearchParams(init.body).get("assertion")!;
      const scope = JSON.parse(Buffer.from(assertion.split(".")[1], "base64url").toString()).scope;
      if (opts.refuseToken && scope === APP_MESSAGES_SCOPE) return Response.json({ error: "unauthorized_client" }, { status: 401 });
      return Response.json({ access_token: scope, expires_in: 3600 });
    }
    const call: Call = {
      method: init.method || "GET",
      url: decodeURIComponent(url),
      body: init.body ? JSON.parse(init.body) : undefined,
      token: init.headers.Authorization.replace("Bearer ", ""),
    };
    calls.push(call);
    const { method } = call;
    if (url.endsWith(":pull")) {
      return new Promise<Response>((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))));
    }
    if (url.includes("pubsub.googleapis.com")) return Response.json({});
    const refused = call.token === APP_MESSAGES_SCOPE ? opts.refuse?.(call) : undefined;
    if (refused) return Response.json({ error: { code: refused.status, message: refused.message } }, { status: refused.status });
    if (url.includes("workspaceevents.googleapis.com")) {
      if (method !== "GET" || url.includes("/operations/")) return Response.json({ name: "operations/x", done: true });
      const target = call.url.match(/target_resource="([^"]+)"/)?.[1];
      return Response.json({ subscriptions: (opts.subscriptions ?? []).filter((s) => !target || s.targetResource === target) });
    }
    if (url.includes("/v1/spaces?")) {
      const page = Number(new URL(url).searchParams.get("pageToken") ?? 0);
      const pages = opts.spaces ?? [["ROOM1"]];
      return Response.json({
        spaces: pages[page].map((id) => ({ name: `spaces/${id}`, spaceType: "SPACE" })),
        nextPageToken: page + 1 < pages.length ? String(page + 1) : undefined,
      });
    }
    if (method === "GET" && url.includes("/messages/")) {
      const found = opts.messages?.find((m) => url.endsWith(m.name));
      return Response.json(found ?? {}, { status: found ? 200 : 404 });
    }
    if (method === "GET") return Response.json(ROOM);
    return Response.json({ name: "spaces/ROOM1/messages/out", sender: APP });
  }) as typeof fetch;

  const gc = new GoogleChatInterface({
    subscription: SUB,
    credentialsPath,
    eventsTopic: opts.eventsTopic === null ? undefined : opts.eventsTopic ?? TOPIC,
    pairing,
    isCommand: (text) => ["/status", "!status", "/restart", "!restart"].includes(text),
    fetchImpl,
    now: () => NOW,
    sleep: async () => {},
    leaseIntervalMs: 60_000,
    minWriteIntervalMs: 0,
  });
  const onMessage = async (msg: IncomingMessage) => {
    delivered.push(msg);
    return opts.reply ? opts.reply() : "on it";
  };
  assert.equal(await gc.init(onMessage), true);
  const acks = () => calls.filter((c) => c.url.endsWith(":acknowledge")).flatMap((c) => c.body.ackIds);
  const posts = () => calls.filter((c) => c.method === "POST" && /chat\.googleapis\.com\/v1\/spaces\/[^/]+\/messages/.test(c.url));
  const writes = () => calls.filter((c) => c.url.includes("workspaceevents") && c.method !== "GET");
  const created = () => writes().filter((c) => c.url.endsWith("/v1/subscriptions")).map((c) => c.body.targetResource);
  return { gc, calls, delivered, acks, posts, writes, created, onMessage };
}

const spaceAdded = (space: any) => pubsub({ chat: { user: ALICE, eventTime: new Date(NOW).toISOString(), addedToSpacePayload: { space } } }, "ack-added");
const spaceRemoved = (space: any) => pubsub({ type: "REMOVED_FROM_SPACE", eventTime: new Date(NOW).toISOString(), user: ALICE, space }, "ack-removed");

// ---------------------------------------------------------------------------
// Turning it on
// ---------------------------------------------------------------------------

test("without GOOGLE_CHAT_EVENTS_TOPIC an app ignores Workspace events and never asks for the approved scope", async () => {
  const m = chatMessage("off", ALICE, "just chatting");
  const mention = chatMessage("off2", BOB, "@kern status?", { user: APP, argumentText: " status?" });
  const t = await setup({ eventsTopic: null, messages: [m] });
  await t.gc.handleReceived(workspaceEvent(m));
  await t.gc.handleReceived(spaceAdded(ROOM));
  await t.gc.handleReceived(appEvent(mention));
  await t.gc.idle();
  assert.deepEqual(t.delivered.map((d) => d.text), ["status?"], "the mention is stripped as before");
  assert.deepEqual(t.acks(), ["ack-ws", "ack-added", "ack-app"]);
  assert.ok(t.calls.every((c) => c.token === SCOPES.join(" ")));
  assert.equal(t.calls.some((c) => c.url.includes("workspaceevents")), false);
});

test("a malformed topic leaves the app on @mentions and says so in the status", async () => {
  const m = chatMessage("bad", BOB, "@kern hi", { user: APP, argumentText: " hi" });
  const t = await setup({ eventsTopic: "my-topic" });
  assert.match(t.gc.statusDetail || "", /only @mentions: GOOGLE_CHAT_EVENTS_TOPIC must look like/);
  await t.gc.handleReceived(appEvent(m));
  await t.gc.idle();
  assert.equal(t.delivered.length, 1);
});

// ---------------------------------------------------------------------------
// Access
// ---------------------------------------------------------------------------

test("a paired sender is heard without an @mention, read with the approved scope and answered with chat.bot", async () => {
  const m = chatMessage("m1", ALICE, "the deploy looks stuck");
  const t = await setup({ messages: [m] });
  await t.gc.handleReceived(workspaceEvent(m));
  await t.gc.idle();
  assert.equal(t.delivered[0].text, "the deploy looks stuck");
  assert.equal(t.delivered[0].chatId, "spaces/ROOM1/threads/m1");
  assert.equal(t.calls.find((c) => c.url.endsWith(m.name))!.token, APP_MESSAGES_SCOPE);
  assert.equal(t.posts()[0].token, SCOPES.join(" "));
  assert.deepEqual(t.acks(), ["ack-ws"]);
});

test("an unpaired sender without an @mention is ignored silently", async () => {
  const m = chatMessage("m2", BOB, "lunch?");
  const t = await setup({ messages: [m] });
  await t.gc.handleReceived(workspaceEvent(m));
  await t.gc.idle();
  assert.equal(t.delivered.length, 0);
  assert.equal(t.posts().length, 0);
  assert.deepEqual(t.acks(), ["ack-ws"]);
});

test("messages from other apps and from the app itself are ignored, even when they mention it", async () => {
  const own = chatMessage("own", APP, "on it");
  const other = chatMessage("other", OTHER_APP, "@kern build failed", { user: APP, argumentText: " build failed" });
  const t = await setup({ messages: [own, other] });
  await t.gc.handleReceived(workspaceEvent(own, "a1"));
  await t.gc.handleReceived(workspaceEvent(other, "a2"));
  await t.gc.idle();
  assert.equal(t.delivered.length, 0);
  assert.deepEqual(t.acks(), ["a1", "a2"]);
});

// ---------------------------------------------------------------------------
// The same @mention as an app event and a Workspace event
// ---------------------------------------------------------------------------

for (const [who, sender] of [["paired", ALICE], ["unpaired", BOB]] as const) {
  for (const first of ["app", "workspace"] as const) {
    for (const overlap of [false, true]) {
      test(`@mention from ${who === "paired" ? "a paired" : "an unpaired"} sender, ${first} event first${overlap ? ", second during the turn" : ""}: one turn, both acked`, async () => {
        const m = chatMessage("dup", sender, "@kern deploy status?", { user: APP, argumentText: " deploy status?" });
        let finish!: () => void;
        const turn = new Promise<string>((resolve) => { finish = () => resolve("done"); });
        const t = await setup({ messages: [m], reply: () => turn });
        const events = [appEvent(m), workspaceEvent(m)];
        if (first === "workspace") events.reverse();
        await t.gc.handleReceived(events[0]);
        if (!overlap) {
          finish();
          await t.gc.idle();
        }
        await t.gc.handleReceived(events[1]);
        finish();
        await t.gc.idle();
        assert.deepEqual(t.delivered.map((d) => d.text), ["@kern deploy status?"]);
        assert.equal(t.posts().length, 1);
        assert.deepEqual(t.acks().sort(), ["ack-app", "ack-ws"]);
      });
    }
  }
}

test("a Workspace event that can't be read doesn't use up the @mention's app event", async () => {
  const m = chatMessage("unread", ALICE, "@kern hi", { user: APP, argumentText: " hi" });
  for (const status of [403, 404]) {
    const t = await setup({ messages: [m], refuse: () => ({ status, message: "no" }) });
    await t.gc.handleReceived(workspaceEvent(m));
    assert.deepEqual(t.acks(), ["ack-ws"]);
    await t.gc.handleReceived(appEvent(m));
    await t.gc.idle();
    assert.equal(t.delivered.length, 1);
  }
});

test("an unpaired sender's slash command still runs when its Workspace event is dropped first", async () => {
  const m = { ...chatMessage("slash", BOB, "/deploy api"), annotations: [{ type: "SLASH_COMMAND" }] };
  const t = await setup({ messages: [m] });
  await t.gc.handleReceived(workspaceEvent(m));
  await t.gc.handleReceived(appEvent(m));
  await t.gc.idle();
  assert.deepEqual(t.delivered.map((d) => d.text), ["/deploy api"]);
});

test("a transient failure reading the message leaves it unacked for redelivery", async () => {
  const m = chatMessage("busy", ALICE, "hello");
  const t = await setup({ messages: [m], refuse: () => ({ status: 503, message: "busy" }) });
  await t.gc.handleReceived(workspaceEvent(m));
  assert.deepEqual(t.acks(), []);
});

// ---------------------------------------------------------------------------
// Which app is mentioned
// ---------------------------------------------------------------------------

test("a mention of another app isn't a mention of this one", async () => {
  const fromBob = chatMessage("o1", BOB, "@other deploy", { user: OTHER_APP, argumentText: " deploy" });
  const restart = chatMessage("o2", ALICE, "@other /restart", { user: OTHER_APP, argumentText: " /restart" });
  const bare = chatMessage("o3", ALICE, "@other", { user: OTHER_APP, argumentText: "" });
  const t = await setup({ messages: [fromBob, restart, bare] });
  assert.equal(await t.gc.sendToUser(ROOM.name, "hello"), true); // its own post tells the app its ID
  for (const m of [fromBob, restart, bare]) await t.gc.handleReceived(workspaceEvent(m));
  await t.gc.idle();
  assert.deepEqual(t.delivered.map((d) => d.text), ["@other /restart", "@other"], "text kept whole, so the command can't run here");
});

test("text that starts with / or a bare mention sent to this app is stripped", async () => {
  const command = chatMessage("c1", ALICE, "@kern /deploy", { user: APP, argumentText: " /deploy" });
  const bare = chatMessage("c2", ALICE, "@kern", { user: APP, argumentText: "" });
  const t = await setup({ messages: [command, bare] });
  await t.gc.handleReceived(appEvent(command));
  await t.gc.handleReceived(appEvent(bare));
  await t.gc.idle();
  assert.deepEqual(t.delivered.map((d) => d.text), ["/deploy", "(mentioned with no message)"]);
});

test("an @mentioned /restart can't run again from its Workspace event after the process restarts", async () => {
  const m = chatMessage("r1", ALICE, "@kern /restart", { user: APP, argumentText: " /restart" });
  const restarted = await setup({ messages: [m] });
  await restarted.gc.handleReceived(workspaceEvent(m));
  await restarted.gc.idle();
  assert.equal(restarted.delivered.length, 0);
  assert.deepEqual(restarted.acks(), ["ack-ws"]);
});

test("own user ID unknown: a message that mentions an app is left to the app event, which teaches the ID", async () => {
  const mine = chatMessage("u1", ALICE, "@kern hi", { user: APP, argumentText: " hi" });
  const other = chatMessage("u2", ALICE, "@other hi", { user: OTHER_APP, argumentText: " hi" });
  const later = chatMessage("u3", ALICE, "@other again", { user: OTHER_APP, argumentText: " again" });
  const t = await setup({ messages: [mine, other, later] });
  await t.gc.handleReceived(workspaceEvent(mine));
  await t.gc.handleReceived(workspaceEvent(other));
  await t.gc.idle();
  assert.equal(t.delivered.length, 0);
  assert.deepEqual(t.acks(), ["ack-ws", "ack-ws"]);
  await t.gc.handleReceived(appEvent(mine));
  await t.gc.handleReceived(workspaceEvent(later));
  await t.gc.idle();
  assert.deepEqual(t.delivered.map((d) => d.text), ["@kern hi", "@other again"]);
});

test("an app event that mentions two apps, or comes from a DM, doesn't teach the app's ID", async () => {
  const both = chatMessage("w1", ALICE, "@other @kern hi", { user: OTHER_APP, argumentText: " hi" });
  both.annotations.push({ type: "USER_MENTION", userMention: { user: APP, type: "MENTION" } });
  const dm = chatMessage("w2", ALICE, "ask @other", { user: OTHER_APP, argumentText: "ask" });
  const mine = chatMessage("w3", ALICE, "@kern hi", { user: APP, argumentText: " hi" });
  const t = await setup({ messages: [mine], reply: () => "NO_REPLY" });
  await t.gc.handleReceived(appEvent(both));
  await t.gc.handleReceived(pubsub({ chat: { user: ALICE, eventTime: dm.createTime, messagePayload: { space: { name: "spaces/DM1", spaceType: "DIRECT_MESSAGE" }, message: { ...dm, name: "spaces/DM1/messages/w2" } } } }, "ack-dm"));
  await t.gc.idle();
  const before = t.delivered.length;
  await t.gc.handleReceived(workspaceEvent(mine));
  await t.gc.idle();
  assert.equal(t.delivered.length, before, "still left to the app event");
});

test("a file on an unmentioned message is named but not requested, because Google refuses it", async () => {
  const attachment = [{ contentName: "report.pdf", contentType: "application/pdf", attachmentDataRef: { resourceName: "abc" } }];
  const m = { ...chatMessage("f1", ALICE, "see this"), attachment };
  const t = await setup({ messages: [m] });
  await t.gc.handleReceived(workspaceEvent(m));
  await t.gc.idle();
  assert.match(t.delivered[0].text, /^see this\n\[attachment: report\.pdf \(not downloaded: .*@mention you\)\]$/);
  assert.equal(t.calls.filter((c) => c.url.includes("/media/")).length, 0);
});

// ---------------------------------------------------------------------------
// One subscription per space
// ---------------------------------------------------------------------------

test("each listed space gets its own subscription, across list pages, and DMs are left out", async () => {
  const t = await setup({ spaces: [["ROOM1", "ROOM2"], ["GROUP1"]], subscriptions: [subscription("ROOM2", 6 * DAY)] });
  assert.equal(await t.gc.ensureSpaceSubscriptions(), true);
  assert.deepEqual(t.created(), ["//chat.googleapis.com/spaces/ROOM1", "//chat.googleapis.com/spaces/GROUP1"]);
  assert.deepEqual(t.writes()[0].body, {
    targetResource: "//chat.googleapis.com/spaces/ROOM1",
    eventTypes: ["google.workspace.chat.message.v1.created"],
    notificationEndpoint: { pubsubTopic: TOPIC },
    payloadOptions: { includeResource: false },
  });
  assert.ok(t.writes().every((c) => c.token === APP_MESSAGES_SCOPE));
  const lists = t.calls.filter((c) => c.method === "GET");
  assert.ok(lists.every((c) => c.token === SCOPES.join(" ")), "listing only takes chat.bot");
  assert.match(lists[0].url, /filter=spaceType = "SPACE" OR spaceType = "GROUP_CHAT"/);
  assert.equal(t.gc.statusDetail, undefined);
});

test("a subscription is renewed before it expires and reactivated when suspended; a fresh one is left alone", async () => {
  const t = await setup({
    spaces: [["SOON", "HELD", "FRESH"]],
    subscriptions: [subscription("SOON", DAY), subscription("HELD", 6 * DAY, { state: "SUSPENDED" }), subscription("FRESH", 6 * DAY)],
  });
  assert.equal(await t.gc.ensureSpaceSubscriptions(), true);
  assert.deepEqual(t.writes().map((c) => [c.method, c.url.split("/v1/")[1], c.token]), [
    ["PATCH", "subscriptions/SOON?updateMask=ttl", APP_MESSAGES_SCOPE],
    ["POST", "subscriptions/HELD:reactivate", APP_MESSAGES_SCOPE],
  ]);
});

test("one failing space doesn't stop the others", async () => {
  const t = await setup({
    spaces: [["ROOM1", "ROOM2", "ROOM3"]],
    subscriptions: [subscription("ROOM1", 6 * DAY, { notificationEndpoint: { pubsubTopic: "projects/p/topics/old" } })],
    refuse: (c) => c.body?.targetResource?.endsWith("ROOM2") ? { status: 500, message: "backend error" } : undefined,
  });
  assert.equal(await t.gc.ensureSpaceSubscriptions(), false);
  assert.ok(t.created().includes("//chat.googleapis.com/spaces/ROOM3"));
  assert.match(t.gc.statusDetail || "", /2 of 3 spaces failed.*publishes to projects\/p\/topics\/old/);
});

test("added to a space subscribes to it, removed deletes the subscription, and a DM does neither", async () => {
  const subscriptions: any[] = [];
  const t = await setup({ subscriptions });
  await t.gc.handleReceived(spaceAdded({ name: "spaces/NEW", spaceType: "SPACE" }));
  await t.gc.idle();
  assert.deepEqual(t.created(), ["//chat.googleapis.com/spaces/NEW"]);

  subscriptions.push(subscription("NEW", 7 * DAY), subscription("ROOM1", 7 * DAY));
  await t.gc.handleReceived(spaceRemoved({ name: "spaces/NEW", type: "ROOM" }));
  await t.gc.idle();
  assert.deepEqual(t.writes().filter((c) => c.method === "DELETE").map((c) => c.url.split("/v1/")[1]), ["subscriptions/NEW"]);

  const before = t.writes().length;
  await t.gc.handleReceived(spaceAdded({ name: "spaces/DM2", spaceType: "DIRECT_MESSAGE" }));
  await t.gc.handleReceived(spaceRemoved({ name: "spaces/DM2", type: "DM" }));
  await t.gc.idle();
  assert.equal(t.writes().length, before);
  assert.deepEqual(t.acks(), ["ack-added", "ack-removed", "ack-added", "ack-removed"]);
});

test("a command with no @mention doesn't run in a space, and nothing is posted", async () => {
  const messages = [chatMessage("x1", ALICE, "/restart"), chatMessage("x2", ALICE, "!status")];
  const t = await setup({ messages });
  for (const m of messages) await t.gc.handleReceived(workspaceEvent(m, `ack-${m.name.slice(-2)}`));
  await t.gc.idle();
  assert.equal(t.delivered.length, 0);
  assert.equal(t.posts().length, 0);
  assert.deepEqual(t.acks(), ["ack-x1", "ack-x2"]);
});

// ---------------------------------------------------------------------------
// Administrator approval
// ---------------------------------------------------------------------------

test("approval missing: DMs and @mentions still work and the status says what is wrong", async () => {
  for (const missing of [{ refuse: () => ({ status: 403, message: NOT_APPROVED }) }, { refuseToken: true }]) {
    const t = await setup(missing);
    assert.equal(await t.gc.ensureSpaceSubscriptions(), false);
    assert.notEqual(t.gc.status, "error");
    assert.match(t.gc.statusDetail || "", missing.refuseToken ? /401 unauthorized_client/ : /administrator must grant the app/);
    assert.match(t.gc.statusDetail || "", /only @mentions.*check that an administrator approved .*chat\.app\.messages\.readonly/);

    const m = chatMessage("na", BOB, "@kern hi", { user: APP, argumentText: " hi" });
    await t.gc.handleReceived(workspaceEvent(m));
    await t.gc.handleReceived(appEvent(m));
    await t.gc.idle();
    assert.equal(t.delivered.length, 1);
    assert.equal(t.posts().length, 1);
  }
});

test("missing or revoked approval is retried every 5 minutes, and the status clears once it is back", async (ctx) => {
  ctx.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = async () => { for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r)); };
  let approved = false;
  const subscriptions: any[] = [];
  const t = await setup({ subscriptions, refuse: () => approved ? undefined : { status: 403, message: NOT_APPROVED } });
  await t.gc.start({ onMessage: t.onMessage });
  await settle();
  assert.match(t.gc.statusDetail || "", /administrator/);

  approved = true;
  ctx.mock.timers.tick(5 * 60_000);
  await settle();
  assert.equal(t.gc.statusDetail, undefined);
  assert.equal(t.created().length, 2, "refused, then created");

  // Google suspends the subscription and says so; the next check is then 5 minutes away, not 12 hours.
  approved = false;
  subscriptions.push(subscription("ROOM1", 6 * DAY, { state: "SUSPENDED", suspensionReason: "APP_SCOPE_REVOKED" }));
  await t.gc.handleReceived(pubsub({ subscription: { name: "subscriptions/ROOM1" } }, "ack-life", { "ce-type": "google.workspace.events.subscription.v1.suspended" }));
  assert.deepEqual(t.acks(), ["ack-life"]);
  ctx.mock.timers.tick(5 * 60_000);
  await settle();
  assert.match(t.gc.statusDetail || "", /administrator/);
  await t.gc.stop();
});

test("a refused read with an active subscription shows in the status and is retried with the approved scope", async (ctx) => {
  ctx.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = async () => { for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r)); };
  for (const status of [401, 403]) {
    let refused = true;
    const messages = [chatMessage("rr1", ALICE, "one"), chatMessage("rr2", ALICE, "two")];
    const t = await setup({ messages, subscriptions: [subscription("ROOM1", 6 * DAY)], refuse: () => refused ? { status, message: NOT_APPROVED } : undefined });
    const reads = () => t.calls.filter((c) => c.url.includes("/messages/rr") && c.token === APP_MESSAGES_SCOPE).length;
    await t.gc.start({ onMessage: t.onMessage });
    await settle();
    assert.equal(t.gc.statusDetail, undefined, "the subscription check alone finds nothing wrong");

    await t.gc.handleReceived(workspaceEvent(messages[0]));
    assert.deepEqual(t.acks(), ["ack-ws"]);
    assert.match(t.gc.statusDetail || "", /only @mentions: cannot read messages in spaces\/ROOM1: .*administrator must grant the app/);

    // A second refusal doesn't push the check back.
    ctx.mock.timers.tick(4 * 60_000);
    await t.gc.handleReceived(workspaceEvent(messages[1]));
    assert.equal(reads(), 2);
    ctx.mock.timers.tick(60_000);
    await settle();
    assert.equal(reads(), 3);
    assert.match(t.gc.statusDetail || "", /1 of 1 spaces failed.*administrator must grant the app/);

    refused = false;
    ctx.mock.timers.tick(5 * 60_000);
    await settle();
    assert.equal(reads(), 4);
    assert.equal(t.gc.statusDetail, undefined);
    ctx.mock.timers.tick(5 * 60_000);
    await settle();
    assert.equal(reads(), 4, "back to the 12-hour check");
    assert.equal(t.writes().length, 0);
    await t.gc.stop();
  }
});

test("a deleted message, or a refused read in a space the app has left, leaves the status clean", async () => {
  const m = chatMessage("gone", ALICE, "hi");
  const deleted = await setup({ subscriptions: [subscription("ROOM1", 6 * DAY)] });
  await deleted.gc.handleReceived(workspaceEvent(m));
  assert.equal(deleted.gc.statusDetail, undefined);

  const left = await setup({ messages: [m], spaces: [[]], refuse: () => ({ status: 403, message: "not a member" }) });
  await left.gc.handleReceived(workspaceEvent(m));
  assert.match(left.gc.statusDetail || "", /cannot read messages in spaces\/ROOM1/);
  assert.equal(await left.gc.ensureSpaceSubscriptions(), true);
  assert.equal(left.gc.statusDetail, undefined);
});
