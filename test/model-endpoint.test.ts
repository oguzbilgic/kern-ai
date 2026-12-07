import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { streamText, stepCountIs, tool } from "ai";
import { z } from "zod";
import { createModel } from "../src/model.js";
import { configDefaults, type KernConfig } from "../src/config.js";

const GOOGLE = "https://generativelanguage.googleapis.com/v1beta/openai";
const SIGNATURE = "test-thought-signature";

const cfg = (overrides: Partial<KernConfig> = {}): KernConfig => ({
  ...configDefaults,
  provider: "openai-compatible",
  baseURL: GOOGLE,
  apiKeyEnv: "TEST_GOOGLE_KEY",
  model: "gemini-3.8-flash",
  ...overrides,
} as KernConfig);

const sse = (chunks: unknown[]) =>
  new Response(
    chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n",
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );

/** A tool-call delta shaped like Google's: no `index`, signature in extra_content. */
const googleToolCallChunk = {
  id: "1", object: "chat.completion.chunk", created: 1, model: "gemini-3.8-flash",
  choices: [{
    index: 0,
    delta: {
      role: "assistant",
      tool_calls: [{
        extra_content: { google: { thought_signature: SIGNATURE } },
        function: { name: "weather", arguments: '{"city":"Paris"}' },
        id: "call_1",
        type: "function",
      }],
    },
  }],
};

const finish = (reason: string) => ({
  id: "1", object: "chat.completion.chunk", created: 1, model: "gemini-3.8-flash",
  choices: [{ index: 0, delta: {}, finish_reason: reason }],
  usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
});

let savedFetch: typeof globalThis.fetch;
beforeEach(() => {
  savedFetch = globalThis.fetch;
  process.env.TEST_GOOGLE_KEY = "test-key";
});
afterEach(() => {
  globalThis.fetch = savedFetch;
  delete process.env.TEST_GOOGLE_KEY;
});

async function runToolTurn(config: KernConfig) {
  const requests: any[] = [];
  const responses = [
    sse([googleToolCallChunk, finish("tool_calls")]),
    sse([
      { id: "1", object: "chat.completion.chunk", created: 1, model: "gemini-3.8-flash", choices: [{ index: 0, delta: { content: "20C in Paris." } }] },
      finish("stop"),
    ]),
  ];
  globalThis.fetch = (async (_url: any, init: any) => {
    requests.push(JSON.parse(init.body));
    return responses.shift()!;
  }) as typeof globalThis.fetch;
  const called: string[] = [];
  const result = streamText({
    model: createModel(config),
    tools: {
      weather: tool({
        description: "Weather for a city.",
        inputSchema: z.object({ city: z.string() }),
        execute: async ({ city }) => { called.push(city); return `${city}: 20C`; },
      }),
    },
    stopWhen: stepCountIs(3),
    prompt: "weather in Paris?",
  });
  for await (const part of result.fullStream) {
    if (part.type === "error") throw part.error;
  }
  return { requests, called, usage: await result.usage };
}

const signatureSent = (requests: any[]) =>
  requests[1]?.messages.find((m: any) => m.role === "assistant" && m.tool_calls)?.tool_calls[0].extra_content?.google?.thought_signature;

test("google endpoint: an index-less tool call runs and its signature goes back", async () => {
  const { requests, called, usage } = await runToolTurn(cfg());
  assert.deepEqual(called, ["Paris"], "the tool must run despite the missing index");
  assert.equal(requests.length, 2, "the tool result must produce a second request");
  assert.equal(signatureSent(requests), SIGNATURE, "Google rejects the follow-up unless the signature comes back");
  assert.equal(requests[0].stream_options?.include_usage, true, "usage must still be requested");
  assert.equal(usage.totalTokens, 7);
});

test("the same endpoint under provider openai with a baseURL also sends the signature back", async () => {
  const { requests } = await runToolTurn(cfg({ provider: "openai", apiKeyEnv: "TEST_GOOGLE_KEY" } as Partial<KernConfig>));
  assert.equal(signatureSent(requests), SIGNATURE);
});

test("other custom endpoints keep the default compatible client", async () => {
  const { requests, called } = await runToolTurn(cfg({ baseURL: "http://localhost:1234/v1" }));
  assert.deepEqual(called, ["Paris"]);
  assert.equal(signatureSent(requests), undefined, "the google namespace is only used on Google's host");
});
