import { test } from "node:test";
import assert from "node:assert/strict";

import { chatCompletion, parseChatCompletion, normalizeAssistantMessage } from "../src/llm.js";
import { LlmError } from "../src/errors.js";
import { startMockLlm, textResponse, toolCallsResponse } from "../test-support/mock-llm.js";

function llmFor(url, extra = {}) {
  return { url, model: "mock-model", timeoutMs: 5_000, maxRetries: 0, ...extra };
}

test("chatCompletion sends model, messages, tools, and auth header", async (t) => {
  const server = await startMockLlm(() => textResponse("hello back"));
  t.after(() => server.close());

  const messages = [{ role: "user", content: "hi" }];
  const tools = [{ type: "function", function: { name: "read_file", description: "d", parameters: { type: "object" } } }];
  const result = await chatCompletion({
    llm: llmFor(server.url, { apiKey: "sk-test", headers: { "x-custom": "yes" } }),
    messages,
    tools,
    temperature: 0.2,
  });

  assert.equal(result.content, "hello back");
  assert.deepEqual(result.toolCalls, []);
  assert.equal(server.requests.length, 1);
  const request = server.requests[0];
  assert.equal(request.method, "POST");
  assert.equal(request.url, "/v1/chat/completions");
  assert.equal(request.headers.authorization, "Bearer sk-test");
  assert.equal(request.headers["x-custom"], "yes");
  assert.match(request.headers["content-type"], /application\/json/);
  assert.equal(request.body.model, "mock-model");
  assert.deepEqual(request.body.messages, messages);
  assert.deepEqual(request.body.tools, tools);
  assert.equal(request.body.tool_choice, "auto");
  assert.equal(request.body.stream, false);
  assert.equal(request.body.temperature, 0.2);
});

test("chatCompletion omits tools and model when not configured", async (t) => {
  const server = await startMockLlm(() => textResponse("ok"));
  t.after(() => server.close());

  await chatCompletion({ llm: { url: server.url, timeoutMs: 5000 }, messages: [{ role: "user", content: "x" }] });
  const body = server.requests[0].body;
  assert.equal(Object.hasOwn(body, "model"), false);
  assert.equal(Object.hasOwn(body, "tools"), false);
  assert.equal(Object.hasOwn(body, "tool_choice"), false);
  assert.equal(server.requests[0].headers.authorization, undefined);
});

test("chatCompletion parses tool calls, including invalid argument JSON", async (t) => {
  const server = await startMockLlm(() => ({
    body: {
      choices: [
        {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "c1", type: "function", function: { name: "search", arguments: '{"pattern":"x"}' } },
              { id: "c2", type: "function", function: { name: "read_file", arguments: "{not-json" } },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    },
  }));
  t.after(() => server.close());

  const result = await chatCompletion({ llm: llmFor(server.url), messages: [{ role: "user", content: "x" }] });
  assert.equal(result.content, null);
  assert.equal(result.toolCalls.length, 2);
  assert.deepEqual(result.toolCalls[0], {
    id: "c1",
    name: "search",
    arguments: { pattern: "x" },
    rawArguments: '{"pattern":"x"}',
  });
  assert.equal(result.toolCalls[1].name, "read_file");
  assert.match(result.toolCalls[1].arguments.__parseError, /Invalid JSON in tool arguments/);
  assert.equal(result.finishReason, "tool_calls");
});

test("chatCompletion reports HTTP errors, invalid JSON, and connection failures", async (t) => {
  const errorServer = await startMockLlm(() => ({ status: 401, body: { error: { message: "bad key" } } }));
  t.after(() => errorServer.close());
  await assert.rejects(
    () => chatCompletion({ llm: llmFor(errorServer.url), messages: [] }),
    (e) => e instanceof LlmError && e.status === 401 && /HTTP 401/.test(e.message) && /bad key/.test(e.message),
  );

  const jsonServer = await startMockLlm(() => ({ raw: "<html>not json</html>" }));
  t.after(() => jsonServer.close());
  await assert.rejects(
    () => chatCompletion({ llm: llmFor(jsonServer.url), messages: [] }),
    (e) => e instanceof LlmError && /returned invalid JSON/.test(e.message),
  );

  const emptyServer = await startMockLlm(() => ({ body: { choices: [] } }));
  t.after(() => emptyServer.close());
  await assert.rejects(
    () => chatCompletion({ llm: llmFor(emptyServer.url), messages: [] }),
    (e) => e instanceof LlmError && /did not contain any choices/.test(e.message),
  );

  await assert.rejects(
    () => chatCompletion({ llm: llmFor("http://127.0.0.1:1/v1/chat/completions", { timeoutMs: 2000 }), messages: [] }),
    (e) => e instanceof LlmError && /Could not reach LLM endpoint/.test(e.message),
  );
});

test("chatCompletion retries retryable statuses and succeeds", async (t) => {
  const server = await startMockLlm((body, index) => {
    if (index === 0) return { status: 503, body: { error: "overloaded" } };
    return textResponse("recovered");
  });
  t.after(() => server.close());

  const retries = [];
  const result = await chatCompletion({
    llm: llmFor(server.url, { maxRetries: 2 }),
    messages: [{ role: "user", content: "x" }],
    onRetry: (info) => retries.push(info),
  });
  assert.equal(result.content, "recovered");
  assert.equal(server.requests.length, 2);
  assert.equal(retries.length, 1);
  assert.equal(retries[0].attempt, 1);
});

test("chatCompletion does not retry non-retryable statuses", async (t) => {
  const server = await startMockLlm(() => ({ status: 400, body: { error: "bad request" } }));
  t.after(() => server.close());
  await assert.rejects(
    () => chatCompletion({ llm: llmFor(server.url, { maxRetries: 3 }), messages: [] }),
    (e) => e instanceof LlmError && e.status === 400,
  );
  assert.equal(server.requests.length, 1);
});

test("chatCompletion enforces timeout", async (t) => {
  const server = await startMockLlm(async () => {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    return textResponse("late");
  });
  t.after(() => server.close());
  await assert.rejects(
    () => chatCompletion({ llm: llmFor(server.url, { timeoutMs: 100 }), messages: [] }),
    (e) => e instanceof LlmError && /no response within 100ms \(llm\.timeoutMs\)/.test(e.message),
  );
});

test("normalizeAssistantMessage handles legacy function_call and content arrays", () => {
  const legacy = normalizeAssistantMessage({
    content: null,
    function_call: { name: "search", arguments: '{"pattern":"abc"}' },
  });
  assert.equal(legacy.toolCalls.length, 1);
  assert.equal(legacy.toolCalls[0].name, "search");
  assert.deepEqual(legacy.toolCalls[0].arguments, { pattern: "abc" });

  const parts = normalizeAssistantMessage({ content: [{ type: "text", text: "a" }, "b", { type: "image" }] });
  assert.equal(parts.content, "ab");
  assert.deepEqual(parts.toolCalls, []);

  const numericArgs = normalizeAssistantMessage({
    content: "",
    tool_calls: [{ id: "x", function: { name: "execute_command", arguments: { command: "ls" } } }],
  });
  assert.deepEqual(numericArgs.toolCalls[0].arguments, { command: "ls" });

  assert.throws(() => normalizeAssistantMessage(null), LlmError);
  assert.throws(() => normalizeAssistantMessage({ tool_calls: [{ id: "a", function: {} }] }), /without a function name/);
});

test("parseChatCompletion rejects unusable payloads", () => {
  assert.throws(() => parseChatCompletion("nope"), /non-object/);
  assert.throws(() => parseChatCompletion({}), /did not contain any choices/);
  assert.throws(() => parseChatCompletion({ error: { message: "boom" } }), /boom/);
  // Supports choice.delta as a fallback.
  const parsed = parseChatCompletion({ choices: [{ delta: { content: "hi" } }] });
  assert.equal(parsed.content, "hi");
});

// ---------------------------------------------------------------------------
// Streaming (SSE)
// ---------------------------------------------------------------------------

import { streamChatCompletion } from "../src/llm.js";
import { sseTextEvents, sseToolCallEvents } from "../test-support/mock-llm.js";

test("streamChatCompletion requests stream:true and emits deltas in order", async (t) => {
  const server = await startMockLlm(() => ({ sse: sseTextEvents("Hello streaming world", 4) }));
  t.after(() => server.close());

  const deltas = [];
  const result = await streamChatCompletion({
    llm: llmFor(server.url),
    messages: [{ role: "user", content: "hi" }],
    onDelta: (text) => deltas.push(text),
  });

  assert.equal(server.requests[0].body.stream, true);
  assert.equal(result.content, "Hello streaming world");
  assert.deepEqual(result.toolCalls, []);
  assert.equal(result.finishReason, "stop");
  assert.equal(deltas.join(""), "Hello streaming world");
  assert.ok(deltas.length > 1, "content arrived in multiple deltas");
  assert.match(server.requests[0].headers.accept, /text\/event-stream/);
});

test("streamChatCompletion reassembles streamed tool call fragments", async (t) => {
  const server = await startMockLlm(() => ({
    sse: sseToolCallEvents(
      [
        { id: "c1", name: "search", arguments: { pattern: "abc", caseSensitive: true } },
        { id: "c2", name: "read_file", arguments: { path: "x.txt" } },
      ],
      "thinking...",
    ),
  }));
  t.after(() => server.close());

  const deltas = [];
  const result = await streamChatCompletion({
    llm: llmFor(server.url),
    messages: [{ role: "user", content: "go" }],
    onDelta: (text) => deltas.push(text),
  });
  assert.equal(result.content, "thinking...");
  assert.equal(deltas.join(""), "thinking...");
  assert.equal(result.toolCalls.length, 2);
  assert.equal(result.toolCalls[0].id, "c1");
  assert.equal(result.toolCalls[0].name, "search");
  assert.deepEqual(result.toolCalls[0].arguments, { pattern: "abc", caseSensitive: true });
  assert.equal(result.toolCalls[1].id, "c2");
  assert.equal(result.toolCalls[1].name, "read_file");
  assert.deepEqual(result.toolCalls[1].arguments, { path: "x.txt" });
  assert.equal(result.finishReason, "tool_calls");
});

test("streamChatCompletion handles chunked multi-byte UTF-8 and comments/multi-line data", async (t) => {
  const server = await startMockLlm(() => ({
    sseRaw: [
      ": keep-alive\n\n",
      `data: {"choices":[{"delta":{"content":"héllo 😀"},"finish_reason":null}]}\n\n`,
      "event: message\n",
      "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
      "data: [DONE]\n\n",
    ].join(""),
  }));
  t.after(() => server.close());

  const deltas = [];
  const result = await streamChatCompletion({
    llm: llmFor(server.url),
    messages: [{ role: "user", content: "x" }],
    onDelta: (text) => deltas.push(text),
  });
  assert.equal(result.content, "héllo 😀");
  assert.equal(deltas.join(""), "héllo 😀");
});

test("streamChatCompletion falls back to JSON when the endpoint ignores stream:true", async (t) => {
  const server = await startMockLlm(() => textResponse("plain json answer"));
  t.after(() => server.close());

  const deltas = [];
  const result = await streamChatCompletion({
    llm: llmFor(server.url),
    messages: [{ role: "user", content: "x" }],
    onDelta: (text) => deltas.push(text),
  });
  assert.equal(result.content, "plain json answer");
  assert.deepEqual(deltas, ["plain json answer"]);
  assert.equal(server.requests[0].body.stream, true);
});

test("streamChatCompletion retries before any delta and reports errors", async (t) => {
  const server = await startMockLlm((body, index) => {
    if (index === 0) return { status: 503, body: { error: "overloaded" } };
    return { sse: sseTextEvents("recovered stream", 5) };
  });
  t.after(() => server.close());

  const retries = [];
  const deltas = [];
  const result = await streamChatCompletion({
    llm: llmFor(server.url, { maxRetries: 2 }),
    messages: [{ role: "user", content: "x" }],
    onDelta: (text) => deltas.push(text),
    onRetry: (info) => retries.push(info),
  });
  assert.equal(result.content, "recovered stream");
  assert.equal(retries.length, 1);
  assert.equal(server.requests.length, 2);
  assert.equal(deltas.join(""), "recovered stream");

  const bad = await startMockLlm(() => ({ raw: "<html>oops</html>" }));
  t.after(() => bad.close());
  await assert.rejects(
    () => streamChatCompletion({ llm: llmFor(bad.url), messages: [] }),
    (e) => e instanceof LlmError && /returned invalid JSON/.test(e.message),
  );

  const empty = await startMockLlm(() => ({ sse: [] }));
  t.after(() => empty.close());
  await assert.rejects(
    () => streamChatCompletion({ llm: llmFor(empty.url), messages: [] }),
    (e) => e instanceof LlmError && /empty event stream/.test(e.message),
  );

  const errStream = await startMockLlm(() => ({
    sse: [{ error: { message: "model overloaded mid-stream" } }, "[DONE]"],
  }));
  t.after(() => errStream.close());
  await assert.rejects(
    () => streamChatCompletion({ llm: llmFor(errStream.url), messages: [] }),
    (e) => e instanceof LlmError && /model overloaded mid-stream/.test(e.message),
  );

  const badJson = await startMockLlm(() => ({ sseRaw: "data: {not json}\n\n" }));
  t.after(() => badJson.close());
  await assert.rejects(
    () => streamChatCompletion({ llm: llmFor(badJson.url), messages: [] }),
    (e) => e instanceof LlmError && /invalid JSON in its SSE stream/.test(e.message),
  );
});

test("streamChatCompletion aborts via AbortSignal", async (t) => {
  const server = await startMockLlm(async () => {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    return { sse: sseTextEvents("late", 4) };
  });
  t.after(() => server.close());

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(
    () =>
      streamChatCompletion({
        llm: llmFor(server.url),
        messages: [],
        signal: controller.signal,
      }),
    (e) => e instanceof LlmError && /aborted/.test(e.message),
  );
});

test("streamChatCompletion does not retry after deltas were already emitted", async (t) => {
  const server = await startMockLlm(() => ({ sseRaw: 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n' }));
  t.after(() => server.close());

  const deltas = [];
  // The stream ends without any finish chunk and without [DONE]; it still parses.
  const result = await streamChatCompletion({
    llm: llmFor(server.url, { maxRetries: 3 }),
    messages: [],
    onDelta: (text) => deltas.push(text),
  });
  assert.equal(result.content, "partial");
  assert.equal(server.requests.length, 1);
});

// ---------------------------------------------------------------------------
// Thinking / reasoning
// ---------------------------------------------------------------------------

import { createThinkTagSplitter, splitThinkTags } from "../src/llm.js";

test("createThinkTagSplitter separates <think> blocks even when tags are split across chunks", () => {
  const splitter = createThinkTagSplitter();
  const pieces = [];
  for (const chunk of ["<thi", "nk>I sho", "uld plan</th", "ink>\n\nAnswer <b> 1 < 2 ", "<think>more</think>!", " tail <"]) {
    pieces.push(...splitter.push(chunk));
  }
  pieces.push(...splitter.flush());
  const joined = (kind) => pieces.filter((p) => p.kind === kind).map((p) => p.text).join("");
  assert.equal(joined("reasoning"), "I should planmore");
  assert.equal(joined("content"), "\n\nAnswer <b> 1 < 2 ! tail <");
  // Content pieces are never emitted before the tag is resolved.
  assert.ok(pieces.every((p) => !p.text.includes("<think>") && !p.text.includes("</think>")));

  assert.deepEqual(splitThinkTags("<think>hmm</think>\nhello"), { content: "\nhello", reasoning: "hmm" });
  assert.deepEqual(splitThinkTags("plain"), { content: "plain", reasoning: "" });
  // An unterminated block is treated as reasoning (the model was cut off).
  assert.deepEqual(splitThinkTags("<think>still going"), { content: "", reasoning: "still going" });
});

test("normalizeAssistantMessage returns reasoning from reasoning/reasoning_content/thinking fields and inline tags", () => {
  assert.equal(normalizeAssistantMessage({ content: "a", reasoning: "r1" }).reasoning, "r1");
  assert.equal(normalizeAssistantMessage({ content: "a", reasoning_content: "r2" }).reasoning, "r2");
  assert.equal(normalizeAssistantMessage({ content: "a", thinking: "r3" }).reasoning, "r3");
  const inline = normalizeAssistantMessage({ content: "<think>why</think>\n\nbecause" });
  assert.equal(inline.reasoning, "why");
  assert.equal(inline.content, "\n\nbecause");
  // Both at once: field first, then inline.
  const both = normalizeAssistantMessage({ content: "<think>b</think>x", reasoning: "a" });
  assert.equal(both.reasoning, "ab");
  assert.equal(both.content, "x");
  assert.equal(normalizeAssistantMessage({ content: "plain" }).reasoning, "");
  // Reasoning with tool calls only.
  const tools = normalizeAssistantMessage({
    content: null,
    reasoning: "plan",
    tool_calls: [{ id: "1", function: { name: "search", arguments: "{}" } }],
  });
  assert.equal(tools.reasoning, "plan");
  assert.equal(tools.toolCalls[0].name, "search");
});

test("chatCompletion and streamChatCompletion surface reasoning and send llm.extraBody", async (t) => {
  const event = (delta, finish = null) => ({ choices: [{ index: 0, delta, finish_reason: finish }] });
  const server = await startMockLlm((body) => {
    if (!body.stream) {
      return {
        status: 200,
        body: { choices: [{ index: 0, message: { role: "assistant", content: "<think>inline</think>\nAnswer", reasoning: "field" }, finish_reason: "stop" }] },
      };
    }
    return {
      sse: [
        event({ reasoning: "step one. " }),
        event({ reasoning_content: "step two." }),
        event({ content: "<thi" }),
        event({ content: "nk>inline</think>\n\nAns" }),
        event({ content: "wer" }),
        event({}, "stop"),
      ],
    };
  });
  t.after(() => server.close());
  const llm = { ...llmFor(server.url), extraBody: { think: true, reasoning_effort: "low", stream: "ignored" } };

  const plain = await chatCompletion({ llm, messages: [{ role: "user", content: "hi" }] });
  assert.equal(plain.reasoning, "fieldinline");
  assert.equal(plain.content, "\nAnswer");
  assert.equal(server.requests[0].body.think, true);
  assert.equal(server.requests[0].body.reasoning_effort, "low");
  assert.equal(server.requests[0].body.stream, false, "extraBody cannot override core fields");

  const reasoning = [];
  const content = [];
  const streamed = await streamChatCompletion({
    llm,
    messages: [{ role: "user", content: "hi" }],
    onDelta: (text) => content.push(text),
    onReasoning: (text) => reasoning.push(text),
  });
  assert.equal(streamed.reasoning, "step one. step two.inline");
  assert.equal(streamed.content, "\n\nAnswer");
  assert.equal(reasoning.join(""), "step one. step two.inline");
  assert.equal(content.join(""), "\n\nAnswer");
  assert.equal(server.requests[1].body.think, true);
  assert.equal(server.requests[1].body.stream, true);
});

// ---------------------------------------------------------------------------
// Unavailable servers and timeouts
// ---------------------------------------------------------------------------

import net from "node:net";
import { assertReachable, describeFetchFailure, DEFAULT_CONNECT_TIMEOUT_MS } from "../src/llm.js";

test("connection failures are reported with their real cause instead of 'fetch failed'", async () => {
  // Closed port: refused immediately, named as such, with a hint.
  await assert.rejects(
    () => chatCompletion({ llm: llmFor("http://127.0.0.1:1/v1/chat/completions"), messages: [] }),
    (e) =>
      e instanceof LlmError &&
      /Could not reach LLM endpoint http:\/\/127\.0\.0\.1:1\/v1\/chat\/completions: connection refused/.test(e.message) &&
      /Is the LLM server running and llm\.url correct\?/.test(e.message),
  );
  await assert.rejects(
    () => streamChatCompletion({ llm: llmFor("http://127.0.0.1:1/v1/chat/completions"), messages: [] }),
    (e) => e instanceof LlmError && /connection refused/.test(e.message),
  );
  // Unknown host.
  await assert.rejects(
    () => chatCompletion({ llm: llmFor("http://no-such-host.invalid/v1/chat/completions", { connectTimeoutMs: 3000 }), messages: [] }),
    (e) => e instanceof LlmError && /host not found/.test(e.message),
  );

  // describeFetchFailure maps nested causes the way Node's fetch nests them.
  const refused = Object.assign(new Error("fetch failed"), {
    cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:11434"), { code: "ECONNREFUSED" }),
  });
  assert.match(describeFetchFailure(refused), /^connection refused \(connect ECONNREFUSED 127\.0\.0\.1:11434\)\. Is the LLM server running/);
  const connectTimeout = Object.assign(new Error("fetch failed"), {
    cause: Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT" }),
  });
  assert.match(describeFetchFailure(connectTimeout, { connectTimeoutMs: 10_000 }), /^connection timed out after 10000ms \(llm\.connectTimeoutMs\)/);
  assert.match(describeFetchFailure(new Error("fetch failed"), { timeoutMs: 5000, timedOut: true }), /^no response within 5000ms \(llm\.timeoutMs\)/);
  assert.match(describeFetchFailure(Object.assign(new Error("boom"), { code: "EWEIRD" })), /^boom \(EWEIRD\)\. Is the LLM server running/);
});

test("llm.connectTimeoutMs fails fast when the server does not accept connections, independent of llm.timeoutMs", async () => {
  assert.equal(DEFAULT_CONNECT_TIMEOUT_MS, 10_000);
  // 10.255.255.1 is a non-routable address: the TCP handshake never completes.
  const started = Date.now();
  const outcome = await assertReachable("http://10.255.255.1:11434/v1/chat/completions", 300).then(
    () => "connected",
    (error) => error,
  );
  if (outcome !== "connected") {
    // The probe times out on its own short clock…
    assert.equal(outcome.code, "UND_ERR_CONNECT_TIMEOUT");
    assert.ok(Date.now() - started < 2000, "probe timed out on its own short clock");
    // …and the client reports it clearly even though llm.timeoutMs is long.
    await assert.rejects(
      () =>
        chatCompletion({
          llm: llmFor("http://10.255.255.1:11434/v1/chat/completions", { timeoutMs: 60_000, connectTimeoutMs: 300 }),
          messages: [],
        }),
      (e) => e instanceof LlmError && /connection timed out after 300ms \(llm\.connectTimeoutMs\)/.test(e.message),
    );
  }
  // A listening server passes the probe; connectTimeoutMs 0 disables it; bad URLs are left to fetch.
  const listener = net.createServer(() => {});
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  try {
    await assertReachable(`http://127.0.0.1:${listener.address().port}/x`, 1000);
  } finally {
    listener.close();
  }
  await assertReachable("http://127.0.0.1:1/x", 0);
  await assertReachable("not a url", 1000);
});

test("a server that accepts the connection but never answers is reported after llm.timeoutMs with guidance", async (t) => {
  const silent = net.createServer(() => {});
  await new Promise((resolve) => silent.listen(0, "127.0.0.1", resolve));
  t.after(() => silent.close());
  const url = `http://127.0.0.1:${silent.address().port}/v1/chat/completions`;
  for (const call of [chatCompletion, streamChatCompletion]) {
    const started = Date.now();
    await assert.rejects(
      () => call({ llm: llmFor(url, { timeoutMs: 400 }), messages: [] }),
      (e) =>
        e instanceof LlmError &&
        /no response within 400ms \(llm\.timeoutMs\)/.test(e.message) &&
        /still be loading the model/.test(e.message),
    );
    assert.ok(Date.now() - started < 3000);
  }
});

test("llm.timeoutMs is not capped by Node's built-in 300 s headers/body timeout (slow first byte, long silence while streaming)", async (t) => {
  const { getLongRequestDispatcher, resetLongRequestDispatcher, describeFetchFailure } = await import("../src/llm.js");
  const http = await import("node:http");
  // Headers arrive late, then (for streaming) a long pause before the next chunk.
  const server = http.createServer((req, res) => {
    const stream = req.url.includes("stream");
    setTimeout(() => {
      if (!stream) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "late but fine" } }] }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "slow " } }] })}\n\n`);
      setTimeout(() => {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "stream" } }] })}\n\n`);
        res.end("data: [DONE]\n\n");
      }, 2_500);
    }, 2_500);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  // Stand in for Node's defaults (300 s) with a 500 ms limit on the global
  // dispatcher (undici's timers have ~1 s granularity, hence the 2.5 s delays).
  const dispatcher = await getLongRequestDispatcher();
  assert.ok(dispatcher, "the long-request dispatcher is available on this Node.js");
  const key = Symbol.for("undici.globalDispatcher.1");
  const original = globalThis[key];
  const Agent = original.constructor;
  globalThis[key] = new Agent({ headersTimeout: 500, bodyTimeout: 500 });
  t.after(() => {
    globalThis[key] = original;
    resetLongRequestDispatcher();
  });
  resetLongRequestDispatcher();

  // Plain fetch hits the limit (this is what the agent used to do)...
  await assert.rejects(
    () => fetch(`${base}/plain`),
    (error) => error.cause?.code === "UND_ERR_HEADERS_TIMEOUT",
  );
  // ...and that failure is explained in the agent's words.
  const headersError = await fetch(`${base}/plain`).catch((error) => error);
  assert.match(
    describeFetchFailure(headersError, { url: base, timeoutMs: 900_000 }),
    /stopped waiting for the response headers \(Headers Timeout Error\) before llm\.timeoutMs \(900000ms\) expired\. Node's fetch waits at most 300 s/,
  );
  assert.match(
    describeFetchFailure({ message: "fetch failed", cause: { code: "UND_ERR_BODY_TIMEOUT", message: "Body Timeout Error" } }, { url: base, timeoutMs: 1 }),
    /stopped waiting for response data \(Body Timeout Error\)/,
  );

  // The agent's requests are governed by llm.timeoutMs only.
  const result = await chatCompletion({ llm: llmFor(`${base}/v1/chat/completions`, { timeoutMs: 15_000 }), messages: [{ role: "user", content: "hi" }] });
  assert.equal(result.content, "late but fine");
  const deltas = [];
  const streamed = await streamChatCompletion({
    llm: llmFor(`${base}/stream`, { timeoutMs: 15_000 }),
    messages: [{ role: "user", content: "hi" }],
    onDelta: (delta) => deltas.push(delta),
  });
  assert.equal(streamed.content, "slow stream");
  assert.deepEqual(deltas, ["slow ", "stream"]);

  // llm.timeoutMs itself still applies to a slow first byte.
  await assert.rejects(
    () => chatCompletion({ llm: llmFor(`${base}/v1/chat/completions`, { timeoutMs: 200 }), messages: [] }),
    (e) => e instanceof LlmError && /no response within 200ms \(llm\.timeoutMs\)/.test(e.message),
  );

  // A custom fetchImpl is left alone (no dispatcher injected).
  assert.equal(await getLongRequestDispatcher(async () => new Response("{}")), undefined);
});
