import { test } from "node:test";
import assert from "node:assert/strict";
import { chatCompletion, streamChatCompletion } from "../src/llm.js";
import { resolveConfig } from "../src/config.js";

const endpoint = "https://api.openai.com/v1/chat/completions";
const messages = [{ role: "system", content: "Private instructions" }, { role: "user", content: "Find the bug" }];
const llm = (extra = {}) => ({ provider: "openai", url: endpoint, model: "gpt-5.6", apiKey: "private-key", connectTimeoutMs: 0, promptCache: { enabled: true, ttl: "30m" }, ...extra });
const completion = (content, cached = 0) => Response.json({ choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens_details: { cached_tokens: cached } } });

test("native cache keys isolate full request inputs and simulated provider TTL; responses are never replayed", async () => {
  let now = 0;
  let calls = 0;
  const entries = new Map();
  const requests = [];
  const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body);
    requests.push({ url, headers: options.headers, body });
    const prev = entries.get(body.prompt_cache_key);
    const hit = prev !== undefined && now - prev < 30 * 60 * 1000;
    entries.set(body.prompt_cache_key, now);
    calls += 1;
    return completion(`fresh ${calls}`, hit ? 200 : 0);
  };
  const run = (opts = {}) => chatCompletion({ llm: llm(opts.llm), messages: opts.messages ?? messages, tools: opts.tools, temperature: opts.temperature, fetchImpl });
  const first = await run();
  const second = await run();
  assert.equal(first.content, "fresh 1");
  assert.equal(second.content, "fresh 2");
  assert.equal(first.usage.prompt_tokens_details.cached_tokens, 0);
  assert.equal(second.usage.prompt_tokens_details.cached_tokens, 200);
  const key = requests[0].body.prompt_cache_key;
  assert.equal(key, requests[1].body.prompt_cache_key);
  assert.doesNotMatch(key, /Private|private-key|Find the bug/);
  assert.deepEqual(requests[0].body.prompt_cache_options, { ttl: "30m" });
  assert.equal(requests[0].headers["cache-control"], "no-store");
  now += 31 * 60 * 1000;
  assert.equal((await run()).usage.prompt_tokens_details.cached_tokens, 0); // simulated provider expiry, not a guarantee
  assert.equal(requests[2].body.prompt_cache_key, key);
  await run({ messages: [{ role: "user", content: "different" }] });
  await run({ temperature: 0.5 });
  await run({ tools: [{ type: "function", function: { name: "a", parameters: { type: "object" } } }] });
  await run({ llm: { apiKey: "another-key" } });
  await run({ llm: { model: "gpt-5.6-2026-01-01" } });
  await run({ llm: { headers: { "x-tenant": "other" } } });
  assert.equal(new Set(requests.slice(3).map((r) => r.body.prompt_cache_key)).size, 6);
  assert.ok(requests.slice(3).every((r) => r.body.prompt_cache_key !== key));
});

test("unsupported providers, models and disabled caching leave requests unchanged", async () => {
  const requests = [];
  const fetchImpl = async (_, options) => { requests.push({ body: JSON.parse(options.body), headers: options.headers }); return completion("ok"); };
  for (const extra of [
    { provider: "copilot" }, { url: "https://example.com/v1/chat/completions" },
    { url: "http://api.openai.com/v1/chat/completions" }, { model: "gpt-4.1" },
    { promptCache: { enabled: false, ttl: "30m" } },
  ]) {
    await chatCompletion({ llm: llm(extra), messages, fetchImpl });
  }
  for (const request of requests) {
    assert.equal(request.body.prompt_cache_key, undefined);
    assert.equal(request.body.prompt_cache_options, undefined);
    assert.equal(request.headers["cache-control"], undefined);
  }
  const on = [];
  await streamChatCompletion({ llm: llm({ promptCache: { enabled: true, ttl: "provider" }, headers: { "Cache-Control": "private" } }), messages, fetchImpl: async (_, options) => { on.push({ body: JSON.parse(options.body), headers: options.headers }); return completion("stream fallback"); } });
  assert.ok(on[0].body.prompt_cache_key);
  assert.equal(on[0].body.prompt_cache_options, undefined);
  assert.equal(on[0].headers["Cache-Control"], "private");
  assert.equal(on[0].headers["cache-control"], undefined);
});

test("only structured unsupported-parameter errors trigger one uncached fallback, in both modes", async () => {
  for (const run of [chatCompletion, streamChatCompletion]) {
    const requests = [], retries = [];
    const fetchImpl = async (_, options) => {
      requests.push(JSON.parse(options.body));
      if (requests.length === 1) return Response.json({ error: { code: "unsupported_parameter", param: "prompt_cache_options.ttl" } }, { status: 400 });
      return completion("ok");
    };
    assert.equal((await run({ llm: llm(), messages, fetchImpl, onRetry: (r) => retries.push(r) })).content, "ok");
    assert.equal(requests.length, 2);
    assert.ok(requests[0].prompt_cache_key);
    assert.equal(requests[1].prompt_cache_key, undefined);
    assert.equal(requests[1].prompt_cache_options, undefined);
    assert.equal(retries.length, 1);
  }
  for (const [status, error] of [[403, { code: "unsupported_parameter", param: "prompt_cache_options" }], [400, { code: "invalid_request", param: "messages" }]]) {
    let count = 0;
    await assert.rejects(chatCompletion({ llm: llm(), messages, fetchImpl: async () => { count++; return Response.json({ error }, { status }); } }));
    assert.equal(count, 1);
  }
  let count = 0;
  await assert.rejects(chatCompletion({ llm: llm(), messages, fetchImpl: async () => {
    count++;
    return Response.json({ error: { code: "unsupported_parameter", param: "prompt_cache_key" } }, { status: 400 });
  } }));
  assert.equal(count, 2, "compatibility fallback must be bounded to one retry");
});

test("prompt cache configuration is opt-in, validated, and rejects conflicting overrides", async () => {
  const config = (promptCache, extraBody) => resolveConfig({ llm: { url: endpoint, model: "gpt-5.6", ...(promptCache === undefined ? {} : { promptCache }), ...(extraBody ? { extraBody } : {}) } });
  assert.deepEqual((await config()).llm.promptCache, { enabled: false, ttl: "provider" });
  assert.deepEqual((await config({ enabled: true, ttl: "30m" })).llm.promptCache, { enabled: true, ttl: "30m" });
  for (const value of [true, { enabled: "yes" }, { ttl: "5m" }, { unexpected: true }]) await assert.rejects(config(value), /promptCache/);
  await assert.rejects(config({ enabled: true }, { prompt_cache_key: "override" }), /cannot be combined/);
  assert.equal((await config({ enabled: false }, { prompt_cache_key: "manual" })).llm.extraBody.prompt_cache_key, "manual");
});
