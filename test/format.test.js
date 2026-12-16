import { test } from "node:test";
import assert from "node:assert/strict";

import { summarizeToolCall, summarizeToolError } from "../src/format.js";

test("summarizeToolCall describes read_file calls", () => {
  assert.equal(summarizeToolCall("read_file", { path: "src/agent.js" }), "src/agent.js");
  assert.equal(summarizeToolCall("read_file", { path: "a.txt", offset: 10, limit: 20 }), "a.txt (lines 10-29)");
  assert.equal(summarizeToolCall("read_file", { path: "a.txt", offset: 5 }), "a.txt (lines 5+)");
  assert.equal(summarizeToolCall("read_file", { path: "a.txt", limit: 3 }), "a.txt (lines 1-3)");
});

test("summarizeToolCall describes create_or_edit_file calls", () => {
  assert.equal(
    summarizeToolCall("create_or_edit_file", { path: "note.txt", content: "hello" }),
    "note.txt (write, 5 chars)",
  );
  assert.equal(
    summarizeToolCall("create_or_edit_file", { path: "a.js", old_text: "foo", new_text: "bar" }),
    'a.js (replace "foo")',
  );
  assert.equal(
    summarizeToolCall("create_or_edit_file", { path: "a.js", old_text: "foo", new_text: "bar", replace_all: true }),
    'a.js (replace "foo", all)',
  );
  assert.equal(summarizeToolCall("create_or_edit_file", { path: "a.js" }), "a.js");
});

test("summarizeToolCall describes search calls", () => {
  assert.equal(summarizeToolCall("search", { pattern: "TODO" }), '"TODO"');
  assert.equal(summarizeToolCall("search", { pattern: "a+", regex: true }), "/a+/");
  assert.equal(
    summarizeToolCall("search", { pattern: "TODO", path: "src", glob: "*.js" }),
    '"TODO" in src glob=*.js',
  );
  assert.equal(summarizeToolCall("search", { glob: "*.md" }), "list files glob=*.md");
  assert.equal(summarizeToolCall("search", {}), "list files");
});

test("summarizeToolCall describes execute_command, delegate, and unknown tools", () => {
  assert.equal(summarizeToolCall("execute_command", { command: "npm test" }), "npm test");
  assert.equal(
    summarizeToolCall("execute_command", { command: "echo " + "x".repeat(200) }).length,
    100,
  );
  assert.equal(summarizeToolCall("delegate_to_subagent", { task: "inspect tests" }), "inspect tests");
  assert.equal(summarizeToolCall("delegate_to_subagent", { task: "a\nb" }), "a b");
  assert.equal(summarizeToolCall("other_tool", { a: 1 }), '{"a":1}');
  assert.equal(summarizeToolCall("other_tool", {}), "");
  assert.equal(summarizeToolCall("read_file", undefined), "");
});

test("summarizeToolError strips the Error: prefix and clips long messages", () => {
  assert.equal(summarizeToolError("Error: File not found: x.txt"), "File not found: x.txt");
  assert.equal(summarizeToolError("line1\nline2"), "line1 line2");
  assert.equal(summarizeToolError("Error: " + "y".repeat(300)).length, 200);
  assert.equal(summarizeToolError("Error: " + "y".repeat(300)).endsWith("…"), true);
});

test("summarizeToolCall describes delegate_to_subagent fan-out", () => {
  assert.equal(summarizeToolCall("delegate_to_subagent", { tasks: ["a", "b", "c"] }), "3 subagents: a | b | c");
  assert.equal(summarizeToolCall("delegate_to_subagent", { tasks: ["a", "b"], parallel: false }), "2 subagents (sequential): a | b");
});

test("summarizeToolCall describes list_files calls", () => {
  assert.equal(summarizeToolCall("list_files", {}), "workspace");
  assert.equal(summarizeToolCall("list_files", { path: "src", depth: 3, glob: "**/*.js" }), "src depth=3 glob=**/*.js");
});

test("summarizeToolCall describes delete_path calls", () => {
  assert.equal(summarizeToolCall("delete_path", { path: "build" }), "build");
  assert.equal(summarizeToolCall("delete_path", { path: "build", recursive: true }), "build (recursive)");
});
