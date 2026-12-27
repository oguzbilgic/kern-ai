import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { refuseCommand } from "../src/commands.ts";
import { parseConfig } from "../src/config.ts";
import { PairingManager } from "../src/pairing.ts";
import { DiscordInterface } from "../src/interfaces/discord.ts";
import { GoogleChatInterface } from "../src/interfaces/google-chat.ts";
import { MatrixInterface } from "../src/interfaces/matrix.ts";
import { SlackInterface } from "../src/interfaces/slack.ts";
import { TelegramInterface } from "../src/interfaces/telegram.ts";
import type { IncomingMessage } from "../src/interfaces/types.ts";

async function pairingWith(...users: Array<[userId: string, iface: string]>) {
  const dir = await mkdtemp(join(tmpdir(), "kern-commands-"));
  await mkdir(join(dir, ".kern"));
  const pairing = new PairingManager(dir);
  for (const [userId, iface] of users) await pairing.autoPairFirst(userId, iface, "chat");
  return pairing;
}

// ---------------------------------------------------------------------------
// Who is an operator
// ---------------------------------------------------------------------------

test("without a configured list, only the first paired user is an operator", async () => {
  const pairing = await pairingWith(["U1", "slack"], ["U2", "slack"]);
  assert.equal(pairing.isOperator("U1", "slack"), true);
  assert.equal(pairing.isOperator("U2", "slack"), false, "paired, but not the operator");
  assert.equal(pairing.isOperator("U9", "slack"), false);
  assert.equal(pairing.isOperator("U1", "discord"), false, "the same ID on another network is someone else");
  assert.equal((await pairingWith()).isOperator("U1", "slack"), false, "nobody paired yet");
});

test("a configured list replaces the first paired user", async () => {
  const pairing = await pairingWith(["U1", "slack"], ["U2", "slack"]);
  assert.equal(pairing.isOperator("U2", "slack", ["U2", "@ana:example.com"]), true);
  assert.equal(pairing.isOperator("@ana:example.com", "matrix", ["U2", "@ana:example.com"]), true);
  assert.equal(pairing.isOperator("U1", "slack", ["U2"]), false);
});

test("an unverified IRC nick is never the default operator", async () => {
  const nick = "irc:irc.example.com/~vega";
  assert.equal((await pairingWith([nick, "irc"])).isOperator(nick, "irc"), false);
  const account = "irc:irc.example.com/vega";
  assert.equal((await pairingWith([account, "irc"])).isOperator(account, "irc"), true);
});

test("operators is read from config.json and defaults to empty", () => {
  assert.deepEqual(parseConfig({}).operators, []);
  assert.deepEqual(parseConfig({ operators: ["U1"] }).operators, ["U1"]);
});

// ---------------------------------------------------------------------------
// What they can run
// ---------------------------------------------------------------------------

test("operators run any command, but /restart only in a DM", async () => {
  const pairing = await pairingWith(["U1", "slack"]);
  const op = { userId: "U1", interface: "slack" };
  assert.equal(refuseCommand("/restart", { ...op, isDirect: true }, pairing, []), null);
  assert.equal(refuseCommand("/status", { ...op, isDirect: false }, pairing, []), null);
  assert.match(refuseCommand("/restart", { ...op, isDirect: false }, pairing, []) || "", /only works in a DM/);
  assert.match(refuseCommand("/restart", op, pairing, []) || "", /only works in a DM/, "unknown counts as shared");
});

test("anyone else is refused: silently in a shared room, with a reason in a DM", async () => {
  const pairing = await pairingWith(["U1", "slack"], ["U2", "slack"]);
  for (const userId of ["U2", "U9"]) {
    for (const cmd of ["/restart", "/status", "/help", "/skills"]) {
      assert.equal(refuseCommand(cmd, { userId, interface: "slack", isDirect: false }, pairing, []), "NO_REPLY");
      assert.match(refuseCommand(cmd, { userId, interface: "slack", isDirect: true }, pairing, []) || "", /operator/);
    }
  }
});

test("the web UI, TUI and CLI are not restricted", async () => {
  assert.equal(refuseCommand("/restart", { userId: "tui", interface: "tui", trusted: true }, await pairingWith(), []), null);
});

// ---------------------------------------------------------------------------
// Interfaces say whether a message is a DM (Nostr is DM-only; IRC is in irc.test.ts)
// ---------------------------------------------------------------------------

test("Matrix: a room with one other member is a DM; more members or a failed lookup is not", async () => {
  const seen: IncomingMessage[] = [];
  const matrix = new MatrixInterface("https://matrix.example.com", "@kern:example.com", "token") as any;
  const calls: string[] = [];
  let joined: string[] | null = [];
  matrix.api = async (_method: string, path: string) => {
    calls.push(path);
    if (path.endsWith("/joined_members") && !joined) throw new Error("boom");
    return { joined: Object.fromEntries((joined || []).map((u) => [u, {}])) };
  };
  matrix.setTyping = async () => {};
  matrix.sendMessage = async () => {};
  const send = (text: string) => matrix.handleIncoming("!r:example.com", "@ana:example.com", text, {}, async (m: IncomingMessage) => {
    seen.push(m);
    return "NO_REPLY";
  });

  joined = ["@kern:example.com", "@ana:example.com"];
  await send("!restart");
  joined.push("@bob:example.com");
  await send("!restart");
  joined = null;
  await send("/restart");
  assert.deepEqual(seen.map((m) => m.isDirect), [true, false, false]);

  calls.length = 0;
  await send("just chatting");
  assert.deepEqual(calls, [], "normal messages cost no extra request");
});

test("Discord: DM and server channel", async () => {
  const seen: IncomingMessage[] = [];
  const discord = new DiscordInterface("fake-token", undefined, false) as any;
  let handler: any;
  discord.client.on = (event: string, fn: any) => { if (event === "messageCreate") handler = fn; };
  discord.client.login = async () => {};
  await discord.start({ onMessage: async (m: IncomingMessage) => { seen.push(m); return "NO_REPLY"; } });
  for (const type of [1, 0]) {
    await handler({
      author: { id: "u1", username: "ana" },
      channel: { id: "c1", type, name: "general" },
      guild: null,
      mentions: { users: new Map(), roles: new Map() },
      attachments: new Map(),
      content: "/status",
    });
  }
  await discord.stop();
  assert.deepEqual(seen.map((m) => m.isDirect), [true, false]);
});

test("Slack: DM, channel and group DM", async () => {
  const seen: IncomingMessage[] = [];
  // Not constructed: the Slack client would call slack.com with the token.
  const slack = Object.create(SlackInterface.prototype) as any;
  let handler: any;
  slack.app = {
    message: (fn: any) => { handler = fn; },
    client: { auth: { test: async () => ({ user_id: "BOT" }) } },
    start: async () => {},
    stop: async () => {},
    error: () => {},
  };
  await slack.start({ onMessage: async (m: IncomingMessage) => { seen.push(m); return "NO_REPLY"; } });
  const client = { conversations: { info: async () => { throw new Error("no scope"); } } };
  for (const channel_type of ["im", "channel", "mpim"]) {
    await handler({ message: { user: "U1", text: "!restart", channel: "C1", channel_type }, say: async () => {}, client });
  }
  await slack.stop();
  assert.deepEqual(seen.map((m) => m.isDirect), [true, false, false]);
});

test("Telegram: private chat and group", async () => {
  const seen: IncomingMessage[] = [];
  const telegram = new TelegramInterface("123:fake") as any;
  let handler: any;
  const api = { setMyCommands: async () => {}, sendChatAction: async () => {}, deleteMessage: async () => {}, editMessageText: async () => {} };
  telegram.bot = { api, on: (_event: string, fn: any) => { handler = fn; }, catch: () => {}, start: async () => {}, stop: async () => {} };
  await telegram.start({ onMessage: async (m: IncomingMessage) => { seen.push(m); return "NO_REPLY"; } });
  for (const type of ["private", "supergroup"]) {
    await handler({
      from: { id: 1 },
      chat: { id: 2, type },
      message: { text: "/restart" },
      api,
      reply: async () => ({ message_id: 3 }),
      replyWithChatAction: async () => {},
    });
  }
  await telegram.stop();
  assert.deepEqual(seen.map((m) => m.isDirect), [true, false]);
});

test("Google Chat: DM and space", async () => {
  const seen: IncomingMessage[] = [];
  const gc = new GoogleChatInterface({
    subscription: "projects/p/subscriptions/s",
    credentialsPath: "",
    tokenSource: { getToken: async () => "t" },
    fetchImpl: (async () => Response.json({})) as typeof fetch,
  });
  await gc.init(async (m) => { seen.push(m); return "NO_REPLY"; });
  for (const spaceType of ["DIRECT_MESSAGE", "SPACE"]) {
    const event = {
      type: "MESSAGE",
      user: { name: "users/1", type: "HUMAN" },
      space: { name: `spaces/${spaceType}`, spaceType },
      message: {
        name: `spaces/${spaceType}/messages/m`,
        text: "/status",
        annotations: [{ type: "USER_MENTION", userMention: { user: { name: "users/9", type: "BOT" } } }],
      },
    };
    await gc.handleReceived({ ackId: spaceType, message: { data: Buffer.from(JSON.stringify(event)).toString("base64") } });
  }
  await gc.idle();
  await gc.stop();
  assert.deepEqual(seen.map((m) => m.isDirect), [true, false]);
});
