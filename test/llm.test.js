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
    (e) => e instanceof LlmError && /timed out after 100ms/.test(e.message),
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
