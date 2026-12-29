import { test } from "node:test";
import assert from "node:assert/strict";

import {
  estimateTokens,
  estimateMessageTokens,
  estimateMessagesTokens,
  estimateRequestBudget,
  trimMessages,
  truncateUtf8,
  CHARS_PER_TOKEN,
} from "../src/context.js";

test("estimateTokens uses ceil(bytes / 4) with UTF-8", () => {
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens("abcd"), 1);
  assert.equal(estimateTokens("abcde"), 2);
  assert.equal(estimateTokens("é"), 1); // 2 bytes
  assert.equal(estimateTokens("😀"), 1); // 4 bytes
  assert.equal(CHARS_PER_TOKEN, 4);
  assert.equal(estimateTokens({ a: "b" }), Math.ceil(JSON.stringify({ a: "b" }).length / 4));
});

test("estimateMessageTokens includes overhead and tool call payload", () => {
  const plain = estimateMessageTokens({ role: "user", content: "hello world" });
  assert.equal(plain, 4 + Math.ceil(11 / 4));
  const withCalls = estimateMessageTokens({
    role: "assistant",
    content: "",
    tool_calls: [{ id: "c1", type: "function", function: { name: "search", arguments: "{}" } }],
  });
  assert.ok(withCalls > plain);
  assert.equal(estimateMessagesTokens([]), 0);
});

test("trimMessages keeps short conversations untouched", () => {
  const messages = [
    { role: "system", content: "sys" },
    { role: "user", content: "hi" },
  ];
  const result = trimMessages(messages, { maxTokens: 1000 });
  assert.deepEqual(result, { messages, dropped: 0, truncated: false, tokens: estimateMessagesTokens(messages) });
  assert.notEqual(result.messages, messages, "returns shallow copies");
});

test("trimMessages never drops or truncates conversation or tool results", () => {
  const messages = [
    { role: "system", content: "rules" },
    { role: "user", content: "task" },
    { role: "assistant", content: "", tool_calls: [{ id: "c", type: "function", function: { name: "search", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c", name: "search", content: "😀".repeat(500) },
    { role: "user", content: "correction" },
  ];
  const copy = structuredClone(messages);
  assert.throws(() => trimMessages(messages, { maxTokens: 60 }), (error) => error.code === "ERR_CONTEXT_INSTRUCTIONS");
  assert.throws(() => trimMessages(messages, { maxTokens: 60, preserveUserMessages: true }), (error) => error.code === "ERR_CONTEXT_INSTRUCTIONS");
  assert.deepEqual(messages, copy);
  assert.deepEqual(trimMessages(messages, { maxTokens: 1000 }).messages, messages);
});

test("trimMessages throws on invalid input", () => {
  assert.throws(() => trimMessages("nope", { maxTokens: 10 }), TypeError);
  assert.throws(() => trimMessages([], { maxTokens: 0 }), TypeError);
  assert.throws(() => trimMessages([], { maxTokens: 1.5 }), TypeError);
  assert.throws(() => trimMessages([], {}), TypeError);
  assert.deepEqual(trimMessages([], { maxTokens: 10 }), { messages: [], dropped: 0, truncated: false, tokens: 0 });
});

test("truncateUtf8 cuts on a character boundary", () => {
  assert.equal(truncateUtf8("abcdef", 10), "abcdef");
  assert.equal(truncateUtf8("abcdef", 3), "abc");
  assert.equal(truncateUtf8("😀😀", 4), "😀");
  assert.equal(truncateUtf8("😀😀", 3), "");
  assert.equal(truncateUtf8("éé", 3), "é");
  assert.equal(truncateUtf8("abc", 0), "");
});

test("instruction-preserving trim refuses to truncate instructions or lose the newest tool group", () => {
  const messages = [
    { role: "user", content: "important ".repeat(100) },
    { role: "assistant", content: "", tool_calls: [{ id: "c", type: "function", function: { name: "search", arguments: "{}" } }] },
    { role: "tool", name: "search", tool_call_id: "c", content: "result" },
  ];
  assert.throws(() => trimMessages(messages, { maxTokens: 30, preserveUserMessages: true }), (e) => e.code === "ERR_CONTEXT_INSTRUCTIONS");
  assert.equal(messages[0].content, "important ".repeat(100));
});


test("request budget includes tool schemas, output reserve and safety margin", () => {
  const messages = [{ role: "user", content: "hello" }];
  const tools = [{ type: "function", function: { name: "read_file", description: "x".repeat(2000) } }];
  const result = estimateRequestBudget({ messages, tools, contextLimit: 10000 });
  assert.equal(result.promptTokens, estimateMessagesTokens(messages) + estimateTokens(tools));
  assert.equal(result.responseReserve, 1000);
  assert.equal(result.safetyReserve, 1000);
  assert.equal(result.promptBudget, 8000);
  assert.equal(estimateRequestBudget({ messages, tools, contextLimit: 10000, extraBody: { max_tokens: 3000 } }).promptBudget, 6000);
  assert.equal(estimateRequestBudget({ messages, tools, contextLimit: 10000, extraBody: { max_completion_tokens: 12000 } }).promptBudget, 0);
});
