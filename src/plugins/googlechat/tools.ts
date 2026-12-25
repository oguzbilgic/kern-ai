import { tool } from "ai";
import { z } from "zod";
import { readFile, stat } from "fs/promises";
import { basename, extname } from "path";
import type { GoogleChatInterface } from "../../interfaces/google-chat.js";

let _client: GoogleChatInterface | null = null;

export function setGoogleChatClient(client: GoogleChatInterface | null) {
  _client = client;
}

export function getGoogleChatClient(): GoogleChatInterface | null {
  return _client;
}

const MAX_UPLOAD = 200 * 1024 * 1024; // Chat's attachment limit
const MIME: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".pdf": "application/pdf", ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv", ".json": "application/json",
  ".zip": "application/zip", ".mp3": "audio/mpeg", ".ogg": "audio/ogg", ".mp4": "video/mp4",
};

const SPACE = /^spaces\/[A-Za-z0-9_-]+$/;
const MESSAGE = /^spaces\/[A-Za-z0-9_-]+\/messages\/[A-Za-z0-9_.-]+$/;
const USER = /^users\/[A-Za-z0-9_.@-]+$/;

function summarize(m: any) {
  return {
    name: m?.name,
    sender: m?.sender?.name,
    senderType: m?.sender?.type,
    createTime: m?.createTime,
    thread: m?.thread?.name,
    text: m?.text,
    attachments: Array.isArray(m?.attachment) ? m.attachment.map((a: any) => a?.contentName).filter(Boolean) : undefined,
  };
}

export const googleChatTool = tool({
  description:
    "Inspect and act in Google Chat: list spaces, read message history, get a message, add or remove a reaction, list members, create a space, add a member, upload a file, or call any Chat API v1 endpoint (raw). In user mode the agent acts as its own Workspace user; in app mode some actions (history, reactions) are refused by Google.",
  inputSchema: z.object({
    action: z
      .enum(["spaces", "history", "get", "react", "unreact", "members", "createSpace", "addMember", "upload", "raw"])
      .describe(
        "spaces: list spaces this account is in. history: recent messages in a space. get: one message. react/unreact: add or remove an emoji reaction. members: list members of a space. createSpace: create a named space, optionally with members. addMember: add a user to a space. upload: post a local file to a space. raw: any Chat API v1 request.",
      ),
    space: z.string().optional().describe("Space name, e.g. 'spaces/AAAA…' (history, members, addMember, upload)"),
    message: z.string().optional().describe("Message name, e.g. 'spaces/AAAA…/messages/BBB…' (get, react, unreact)"),
    emoji: z.string().optional().describe("Unicode emoji for react/unreact, e.g. '👀'"),
    limit: z.number().optional().describe("Max items for spaces/history/members (default 25, max 100)"),
    since: z.string().optional().describe("ISO time: only messages created after it (history)"),
    pageToken: z.string().optional().describe("Page token from a previous spaces/history/members result"),
    displayName: z.string().optional().describe("Name for createSpace"),
    users: z.array(z.string()).optional().describe("users/<id> or users/<email> for createSpace or addMember"),
    path: z.string().optional().describe("Local file path for upload"),
    text: z.string().optional().describe("Message text to send with an upload"),
    thread: z.string().optional().describe("Thread name to post an upload into"),
    method: z.enum(["GET", "POST", "PATCH", "DELETE"]).optional().describe("HTTP method for raw (default GET)"),
    apiPath: z.string().optional().describe("Path under https://chat.googleapis.com/v1/ for raw, e.g. 'spaces/X/messages?pageSize=5'"),
    body: z.record(z.any()).optional().describe("JSON body for raw"),
  }),
  execute: async (input) => {
    const client = _client;
    if (!client) return { error: "Google Chat interface is not running or not configured on this agent." };
    const limit = Math.min(Math.max(1, input.limit ?? 25), 100);
    const page = input.pageToken ? `&pageToken=${encodeURIComponent(input.pageToken)}` : "";
    try {
      switch (input.action) {
        case "spaces": {
          const res = await client.chatApi("GET", `spaces?pageSize=${limit}${page}`);
          return {
            mode: client.mode,
            spaces: (res.spaces || []).map((s: any) => ({
              name: s.name, type: s.spaceType, displayName: s.displayName, lastActiveTime: s.lastActiveTime,
            })),
            nextPageToken: res.nextPageToken,
          };
        }
        case "history": {
          if (!input.space || !SPACE.test(input.space)) return { error: "space (spaces/<id>) is required for history" };
          let q = `pageSize=${limit}&orderBy=${encodeURIComponent("createTime desc")}${page}`;
          if (input.since) {
            const t = new Date(input.since);
            if (isNaN(t.getTime())) return { error: "since must be an ISO time" };
            q += `&filter=${encodeURIComponent(`createTime > "${t.toISOString()}"`)}`;
          }
          const res = await client.chatApi("GET", `${input.space}/messages?${q}`);
          return { space: input.space, messages: (res.messages || []).map(summarize), nextPageToken: res.nextPageToken };
        }
        case "get": {
          if (!input.message || !MESSAGE.test(input.message)) return { error: "message (spaces/<id>/messages/<id>) is required for get" };
          return summarize(await client.chatApi("GET", input.message));
        }
        case "react": {
          if (!input.message || !MESSAGE.test(input.message)) return { error: "message is required for react" };
          if (!input.emoji) return { error: "emoji is required for react" };
          const res = await client.chatApi("POST", `${input.message}/reactions`, { emoji: { unicode: input.emoji } });
          return { success: true, reaction: res.name };
        }
        case "unreact": {
          if (!input.message || !MESSAGE.test(input.message)) return { error: "message is required for unreact" };
          if (!input.emoji) return { error: "emoji is required for unreact" };
          if (!client.self) return { error: "unreact requires user mode" };
          const escapedEmoji = input.emoji.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
          const filter = encodeURIComponent(`emoji.unicode = "${escapedEmoji}" AND user.name = "${client.self}"`);
          const res = await client.chatApi("GET", `${input.message}/reactions?filter=${filter}`);
          const mine = (res.reactions || []).filter((r: any) => typeof r?.name === "string");
          for (const r of mine) await client.chatApi("DELETE", r.name);
          return { success: true, removed: mine.length };
        }
        case "members": {
          if (!input.space || !SPACE.test(input.space)) return { error: "space is required for members" };
          const res = await client.chatApi("GET", `${input.space}/members?pageSize=${limit}${page}`);
          return {
            space: input.space,
            members: (res.memberships || []).map((m: any) => ({
              user: m?.member?.name, type: m?.member?.type, role: m?.role, state: m?.state,
            })),
            nextPageToken: res.nextPageToken,
          };
        }
        case "createSpace": {
          if (!input.displayName) return { error: "displayName is required for createSpace" };
          const users = input.users ?? [];
          if (users.some((u) => !USER.test(u))) return { error: "users must look like users/<id> or users/<email>" };
          const res = await client.chatApi("POST", "spaces:setup", {
            space: { spaceType: "SPACE", displayName: input.displayName },
            memberships: users.map((u) => ({ member: { name: u, type: "HUMAN" } })),
          });
          return { name: res.name, displayName: res.displayName, url: res.spaceUri };
        }
        case "addMember": {
          if (!input.space || !SPACE.test(input.space)) return { error: "space is required for addMember" };
          const user = input.users?.[0];
          if (!user || !USER.test(user)) return { error: "users: [users/<id> or users/<email>] is required for addMember" };
          const res = await client.chatApi("POST", `${input.space}/members`, { member: { name: user, type: "HUMAN" } });
          return { success: true, membership: res.name, state: res.state };
        }
        case "upload": {
          if (!input.space || !SPACE.test(input.space)) return { error: "space is required for upload" };
          if (!input.path) return { error: "path is required for upload" };
          const info = await stat(input.path);
          if (!info.isFile()) return { error: "path is not a file" };
          if (info.size > MAX_UPLOAD) return { error: "file is larger than Chat's 200 MB limit" };
          const data = await readFile(input.path);
          const contentType = MIME[extname(input.path).toLowerCase()] || "application/octet-stream";
          const res = await client.uploadFile(input.space, basename(input.path), data, contentType, input.text, input.thread);
          return { success: true, message: res.name };
        }
        case "raw": {
          if (!input.apiPath) return { error: "apiPath is required for raw" };
          return await client.chatApi(input.method ?? "GET", input.apiPath.replace(/^\/+/, "").replace(/^v1\//, ""), input.body);
        }
      }
    } catch (err: any) {
      return { error: String(err?.message || err) };
    }
  },
});
