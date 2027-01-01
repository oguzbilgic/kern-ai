import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryDB } from "../src/memory.js";
import { configDefaults, type KernConfig } from "../src/config.js";
import { loadNotesContext, regenerateNotesSummary } from "../src/plugins/notes/notes.js";
import { modelServer } from "./helpers/model-server.js";

async function agent(t: import("node:test").TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "kern-notes-"));
  await mkdir(join(dir, ".kern"));
  await mkdir(join(dir, "notes"));
  await writeFile(join(dir, "notes", "2026-01-01.md"), "first day");
  await writeFile(join(dir, "notes", "2026-01-02.md"), "second day");
  const memory = new MemoryDB(dir, { dimensions: 4, fingerprint: "test" });
  t.after(async () => { memory.close(); await rm(dir, { recursive: true, force: true }); });
  return { dir, memory };
}

function localConfig(baseURL: string, overrides: Partial<KernConfig> = {}): KernConfig {
  return { ...configDefaults, provider: "openai-compatible", baseURL, auth: "none", model: "chat-model", summaryModel: "summary-model", ...overrides } as KernConfig;
}

function emptyReply() {
  return { body: { id: "x", object: "chat.completion", created: 1, model: "summary-model", choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: "length" }], usage: { prompt_tokens: 1, completion_tokens: 1000, total_tokens: 1001 } } };
}

test("notes summary uses the summary model", async t => {
  const { dir, memory } = await agent(t);
  const server = await modelServer(t);
  const result = await regenerateNotesSummary(dir, localConfig(server.baseURL), memory);
  assert.equal(server.requests[0].body.model, "summary-model");
  assert.equal("think" in server.requests[0].body, false);
  assert.equal(result.chars, "local response".length);
  assert.equal(memory.getSummary("daily_notes", "2026-01-02.md"), "local response");
});

test("notes summary disables thinking on ollama", async t => {
  const { dir, memory } = await agent(t);
  const server = await modelServer(t);
  await regenerateNotesSummary(dir, localConfig(server.baseURL, { provider: "ollama" }), memory);
  assert.equal(server.requests[0].body.think, false);
});

test("an empty notes summary is an error and does not replace the cached one", async t => {
  const { dir, memory } = await agent(t);
  const server = await modelServer(t, emptyReply);
  memory.saveSummary("daily_notes", "2026-01-01", "2026-01-01", "2026-01-02.md", "good summary");
  await assert.rejects(regenerateNotesSummary(dir, localConfig(server.baseURL), memory), /empty text \(finish reason: length\)/);
  assert.equal(memory.getSummary("daily_notes", "2026-01-02.md"), "good summary");
});

test("an empty summary saved by an earlier version does not hide the last good one", async t => {
  const { dir, memory } = await agent(t);
  const server = await modelServer(t);
  memory.saveSummary("daily_notes", "2025-12-30", "2025-12-31", "2026-01-01.md", "good summary");
  memory.saveSummary("daily_notes", "2026-01-01", "2026-01-01", "2026-01-02.md", "");
  const context = await loadNotesContext(dir, localConfig(server.baseURL), memory);
  assert.equal(context.summary, "good summary");
  const deadline = Date.now() + 2000;
  while (!memory.getSummary("daily_notes", "2026-01-02.md") && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(memory.getSummary("daily_notes", "2026-01-02.md"), "local response");
});
