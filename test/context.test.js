import { test } from "node:test";
import assert from "node:assert/strict";

import {
  estimateTokens,
  estimateMessageTokens,
  estimateMessagesTokens,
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

test("trimMessages drops oldest messages first and pins the system message and task prompt", () => {
  const messages = [{ role: "system", content: "system prompt" }];
  for (let i = 0; i < 10; i++) {
    messages.push({ role: "user", content: `message ${i} ${"x".repeat(80)}` });
  }
  const maxTokens = 120;
  const result = trimMessages(messages, { maxTokens });
  assert.equal(result.messages[0].role, "system");
  assert.equal(result.messages[0].content, "system prompt");
  // The first user message (the task prompt) is pinned so the task is never lost.
  assert.equal(result.messages[1].content, messages[1].content);
  assert.ok(result.dropped > 0);
  assert.ok(result.tokens <= maxTokens, `expected ${result.tokens} <= ${maxTokens}`);
  assert.ok(result.messages.some((m) => m.content.includes("message 9")));
  // Middle messages are dropped oldest-first.
  assert.ok(!result.messages.some((m) => m.content.includes("message 4 ")));
  assert.ok(!result.messages.some((m) => m.content.includes("message 5 ")));
});

test("trimMessages keeps assistant tool_call and its tool results together", () => {
  const system = { role: "system", content: "sys" };
  const user = { role: "user", content: "u".repeat(4000) };
  const assistant = {
    role: "assistant",
    content: "",
    tool_calls: [
      { id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } },
      { id: "c2", type: "function", function: { name: "read_file", arguments: '{"path":"b"}' } },
    ],
  };
  const tool1 = { role: "tool", tool_call_id: "c1", name: "read_file", content: "A".repeat(400) };
  const tool2 = { role: "tool", tool_call_id: "c2", name: "read_file", content: "B".repeat(400) };
  const messages = [system, user, assistant, tool1, tool2];

  // Budget fits the assistant group + system, but not the large user message.
  const groupTokens = estimateMessagesTokens([system, assistant, tool1, tool2]);
  const result = trimMessages(messages, { maxTokens: groupTokens + 1 });
  assert.equal(result.truncated, false);
  assert.deepEqual(
    result.messages.map((m) => m.role),
    ["system", "assistant", "tool", "tool"],
  );
  assert.equal(result.messages[2].tool_call_id, "c1");
  assert.equal(result.messages[3].tool_call_id, "c2");
  assert.equal(result.messages[0].content, "sys");
  assert.equal(result.dropped, 1);
  assert.ok(result.tokens <= groupTokens + 1);
});

test("trimMessages never leaves a leading orphaned tool result", () => {
  const messages = [
    { role: "system", content: "sys" },
    { role: "user", content: "u " + "x".repeat(100) },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "c1", type: "function", function: { name: "search", arguments: "{}" } }],
    },
    { role: "tool", tool_call_id: "c1", name: "search", content: "t " + "y".repeat(100) },
  ];
  // Budget fits the tool group but not the user message that preceded it.
  const groupTokens =
    estimateMessageTokens(messages[2]) + estimateMessageTokens(messages[3]) + estimateMessageTokens(messages[0]);
  const result = trimMessages(messages, { maxTokens: groupTokens + 1 });
  // A tool result is never sent without its assistant tool call ahead of it.
  const roles = result.messages.map((m) => m.role);
  assert.equal(roles[0], "system");
  assert.ok(!roles.includes("tool") || roles[roles.indexOf("tool") - 1] === "assistant");
  assert.ok(result.messages.every((m, i) => i === 0 || m.role !== "tool" || result.messages[i - 1].role !== "user"));
  assert.ok(result.tokens <= groupTokens + 1);
});

test("trimMessages does not duplicate the pinned task when it already fits", () => {
  const messages = [
    { role: "system", content: "sys" },
    { role: "user", content: "task" },
    { role: "assistant", content: "working" },
  ];
  const result = trimMessages(messages, { maxTokens: 1000 });
  assert.deepEqual(
    result.messages.map((m) => m.content),
    ["sys", "task", "working"],
  );
  assert.equal(result.dropped, 0);
  assert.equal(result.truncated, false);
});

test("trimMessages truncates oversized newest content to fit, UTF-8 safe", () => {
  const messages = [
    { role: "system", content: "S" },
    { role: "user", content: "😀".repeat(500) }, // 2000 bytes
  ];
  const result = trimMessages(messages, { maxTokens: 60 });
  assert.ok(result.truncated);
  assert.equal(result.messages[0].content, "S");
  assert.ok(result.tokens <= 60, `expected ${result.tokens} <= 60`);
  assert.ok(result.messages[1].content.includes("[truncated to fit context limit]") || Buffer.byteLength(result.messages[1].content) <= 60 * 4);
  assert.ok(!result.messages[1].content.includes("\uFFFD"), "no broken characters");

  // Very small limit: only system message survives.
  const tiny = trimMessages(messages, { maxTokens: 1 });
  assert.equal(tiny.messages.length, 1);
  assert.equal(tiny.messages[0].content, "S");
  assert.ok(tiny.dropped >= 1);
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

test("instruction-preserving trim retains every user correction in chronological order", () => {
  const messages = [
    { role: "system", content: "rules" },
    { role: "user", content: "Build the feature" },
    { role: "assistant", content: "old work ".repeat(120) },
    { role: "user", content: "Do not change the database" },
    { role: "assistant", content: "more old work ".repeat(120) },
    { role: "user", content: "Keep the existing API" },
    { role: "assistant", content: "recent" },
  ];
  const result = trimMessages(messages, { maxTokens: 120, preserveUserMessages: true });
  assert.ok(result.dropped > 0);
  assert.deepEqual(result.messages.filter((m) => m.role === "user").map((m) => m.content), ["Build the feature", "Do not change the database", "Keep the existing API"]);
  assert.ok(result.tokens <= 120);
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
