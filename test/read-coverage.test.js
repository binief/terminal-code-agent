import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { createAgent, summarizeDroppedWork } from "../src/agent.js";
import { resolveConfig } from "../src/config.js";
import { AgentError } from "../src/errors.js";
import { createCallLedger } from "../src/loop-guard.js";
import { createReadCoverage, mergeRanges, subtractRanges, formatRanges } from "../src/read-coverage.js";
import { createTools, runTool } from "../src/tools/index.js";
import { startMockLlm, textResponse, toolCallsResponse } from "../test-support/mock-llm.js";

async function makeTempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tca-coverage-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function toolConfig(workspace, overrides = {}) {
  return { workspace, maxToolOutputChars: 24_000, commandTimeoutMs: 5_000, subagent: { maxDepth: 1, maxSteps: 3 }, ...overrides };
}

const numbered = (n) => Array.from({ length: n }, (_, i) => `line ${String(i + 1).padStart(3, "0")}`).join("\n") + "\n";

test("read coverage: ranges merge, subtract, plan, and are released per tool call id", () => {
  assert.deepEqual(mergeRanges([[10, 20], [5, 8], [21, 25], [15, 18]]), [[5, 8], [10, 25]]);
  assert.deepEqual(subtractRanges(1, 30, [[5, 8], [10, 25]]), [[1, 4], [9, 9], [26, 30]]);
  assert.deepEqual(subtractRanges(12, 20, [[10, 25]]), []);
  assert.equal(formatRanges([[108, 153], [218, 275], [42, 42]]), "108-153, 218-275, 42");

  const coverage = createReadCoverage();
  coverage.record({ fileKey: "app", first: 108, last: 153, callId: "c1" });
  coverage.record({ fileKey: "app", first: 218, last: 275, callId: "c2" });
  assert.deepEqual(coverage.plan("app", 108, 125), { fresh: [], seen: [[108, 125]], shown: [[108, 153]].concat([[218, 275]]) });
  assert.deepEqual(coverage.plan("app", 100, 160).fresh, [[100, 107], [154, 160]]);
  assert.deepEqual(coverage.plan("app", 100, 160).seen, [[108, 153]]);
  assert.deepEqual(coverage.plan("other", 1, 5), { fresh: [[1, 5]], seen: [], shown: [] });
  assert.equal(coverage.refused("app"), 1);
  assert.equal(coverage.refused("app"), 2);
  // Trimming dropped c1 from the request: only c2's lines stay covered.
  coverage.retain(new Set(["c2"]));
  assert.deepEqual(coverage.ranges("app"), [[218, 275]]);
  assert.deepEqual(coverage.plan("app", 108, 125).fresh, [[108, 125]]);
});

for (const delegated of [false, true]) {
  test(`read coverage preserves overlapping ranges (${delegated ? "delegated" : "direct"})`, async (t) => {
    const workspace = await makeTempDir(t);
    const text = numbered(60).split("\n");
    await fs.writeFile(path.join(workspace, "app.py"), numbered(60));
    const tools = createTools({ config: toolConfig(workspace, { contextLimit: 50000, instructionsText: "", subagent: { enabled: delegated, delegateReads: delegated, maxDepth: 1, maxSteps: 3, contextLimit: 50000 } }), runSubagent: async () => "", readWithSubagent: async () => "report" });
    const coverage = createReadCoverage();
    const read = (offset, limit, callId) => runTool(tools, "read_file", { path: "app.py", offset, limit }, { coverage, callId });
    for (const [offset, limit, id] of [[10, 10, "a"], [12, 5, "b"], [15, 10, "c"], [40, 3, "d"]]) {
      const result = await read(offset, limit, id);
      assert.equal(result.ok, true);
      assert.ok(result.output.includes(text.slice(offset - 1, offset - 1 + limit).join("\n")), result.output);
      assert.doesNotMatch(result.output, /omitted|truncated/);
    }
    const again = await read(10, 10, "e");
    assert.match(again.output, /requested lines were returned earlier/);
  });
}

test("call ledger counts consecutive unproductive calls (repeats and refused re-reads) and resets on real work", () => {
  const ledger = createCallLedger();
  const call = (name, args, ok, output, code) => ledger.record({ name, arguments: args, ok, output, code });
  call("read_file", { path: "a.py", offset: 1, limit: 5 }, true, "lines");
  assert.equal(ledger.unproductive().streak, 0);
  call("read_file", { path: "a.py", offset: 1, limit: 4 }, false, "Error: lines 1-4 of a.py were already returned…", "repeat");
  call("read_file", { path: "a.py", offset: 1, limit: 3 }, false, "Error: lines 1-3 of a.py were already returned…", "repeat");
  assert.deepEqual(ledger.unproductive(), {
    streak: 2,
    last: { name: "read_file", summary: "a.py (lines 1-3)", reason: "refused: already in context" },
  });
  // A failed search (bad arguments) does not count as unproductive work, but
  // neither does it reset the streak — only productive calls do.
  call("search", { pattern: "" }, false, "Error: Invalid pattern");
  assert.equal(ledger.unproductive().streak, 2);
  call("search", { pattern: "x" }, true, "No matches");
  call("search", { pattern: "x" }, true, "No matches");
  assert.equal(ledger.unproductive().streak, 1);
  assert.equal(ledger.unproductive().last.reason, "identical call and result");
  call("read_file", { path: "a.py", purpose: "p" }, false, "Error: Duplicate read of a.py: the file is unchanged…");
  assert.equal(ledger.unproductive().streak, 2);
  call("create_or_edit_file", { path: "a.py", content: "x" }, true, "Wrote a.py");
  assert.equal(ledger.unproductive().streak, 0);
  assert.equal(ledger.unproductive().last, null);
  assert.equal(ledger.stats().unproductiveStreak, 0);
});

test("search cycles count unchanged results and preserve legitimate retries", () => {
  const ledger = createCallLedger();
  const search = (pattern, output = "No matches", callId = null, parallel = false) =>
    ledger.record({ name: "search", arguments: { pattern }, ok: true, output, callId, parallel });
  search("a", "No matches", "a1", true);
  search("b", "No matches", "b1", true);
  assert.match(search("a", "No matches", "a2", true)[0], /already returned the same result/);
  search("b", "No matches", "b2", true);
  assert.equal(ledger.unproductive().streak, 2);
  search("a", "new match", "a3");
  assert.equal(ledger.unproductive().streak, 0);
  // A potentially mutating action invalidates earlier search comparisons.
  ledger.record({ name: "execute_command", arguments: { command: "test" }, ok: false, output: "failed" });
  search("b", "No matches", "b3");
  assert.equal(ledger.unproductive().streak, 0);
  // Context trimming invalidates only search results no longer present.
  search("a", "new match", "a4");
  ledger.retainContext(new Set(["a4"]));
  search("b", "No matches", "b4");
  assert.equal(ledger.unproductive().streak, 0);
  search("a", "new match", "a5");
  assert.equal(ledger.unproductive().streak, 1);
  ledger.record({ name: "create_or_edit_file", arguments: { path: "a.py" }, ok: true, output: "edited" });
  search("a", "new match", "a6");
  assert.equal(ledger.unproductive().streak, 0);
});

test("agent stops alternating repeated searches before maxSteps and remains resumable", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "app.py"), "print('hello')\n");
  const server = await startMockLlm((body, i) => i < 20
    ? toolCallsResponse([{ id: `c${i}`, name: "search", arguments: { path: "app.py", pattern: i % 2 ? "missing_b" : "missing_a" } }])
    : textResponse("done"));
  t.after(() => server.close());
  const config = await resolveConfig({ llm: { url: server.url, model: "m", stream: false }, workspace: dir, maxSteps: 100, loopGuard: { maxUnproductiveCalls: 4 }, subagent: { enabled: false } }, { baseDir: dir });
  const agent = createAgent({ config });
  await assert.rejects(() => agent.run("investigate"), (error) => error.code === "ERR_AGENT_LOOP" && /repeated search with unchanged result/.test(error.message));
  assert.equal(server.requests.length, 6);
  assert.equal(agent.canContinue, true);
});

test("agent stops a looping run after loopGuard.maxUnproductiveCalls refused re-reads, keeping the history resumable", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "app.py"), numbered(390), "utf8");
  // The real trace: a few genuine reads, then the "shrink by one" loop.
  const trace = [[108, 119], [120, 128], [128, 137], [134, 153], [108, 153], [218, 275], [108, 127], [218, 247], [108, 126], [218, 274], [108, 125], [218, 273], [108, 124], [218, 272], [108, 123], [218, 271], [108, 122], [218, 270], [108, 121]];
  const server = await startMockLlm((body, i) => {
    if (i < trace.length) {
      const [a, b] = trace[i];
      return toolCallsResponse([{ id: `c${i}`, name: "read_file", arguments: { path: "app.py", offset: a, limit: b - a + 1 } }]);
    }
    return textResponse("done");
  });
  t.after(() => server.close());
  const config = await resolveConfig({ llm: { url: server.url, model: "m", stream: false }, workspace: dir, maxSteps: 100, projectMap: { enabled: false }, cache: { enabled: false } }, { baseDir: dir });
  assert.equal(config.loopGuard.maxUnproductiveCalls, 10);
  const results = [];
  const agent = createAgent({ config, onEvent: (e) => e.type === "tool_result" && results.push(e) });
  await assert.rejects(
    () => agent.run("fix app.py"),
    (error) =>
      error instanceof AgentError &&
      error.code === "ERR_AGENT_LOOP" &&
      /^Stopped after 10 consecutive tool calls that only repeated work already done — the model is looping\. Last call: read_file app\.py \(lines 218-271\) \(repeated read\)\. Give it a narrower or more specific instruction to continue \(loopGuard\.maxUnproductiveCalls: 10; 0 disables this stop\)\.$/.test(error.message),
  );
  // 16 LLM calls instead of running to maxSteps: calls 5 and 7-16 were refused, 3 and 4 trimmed to new lines only.
  assert.equal(server.requests.length, 16);
  assert.equal(results.filter((r) => !r.ok).length, 0);
  assert.match(results[2].output, /^app\.py: lines 128-137 of 390\n/);
  assert.match(results[4].output, /requested lines were returned earlier/);
  // Every tool call has its result; the run can be continued.
  const calls = agent.messages.filter((m) => m.role === "assistant").flatMap((m) => m.tool_calls ?? []).map((c) => c.id);
  const answered = new Set(agent.messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id));
  assert.ok(calls.every((id) => answered.has(id)));
  assert.equal(agent.canContinue, true);
  assert.equal(await agent.continueRun(), "done");

  // loopGuard.maxUnproductiveCalls: 0 disables the stop (the refusals still happen).
  const lenient = await resolveConfig(
    { llm: { url: server.url, model: "m", stream: false }, workspace: dir, maxSteps: 100, loopGuard: { maxUnproductiveCalls: 0 }, projectMap: { enabled: false }, cache: { enabled: false } },
    { baseDir: dir },
  );
  server.requests.length = 0;
  const agent2 = createAgent({ config: lenient });
  assert.equal(await agent2.run("fix app.py"), "done");
  assert.equal(server.requests.length, trace.length + 1);
});

test("context overflow preserves results without dropping messages", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "app.py"), Array.from({ length: 390 }, (_, i) => `line ${i + 1}: ${"code ".repeat(12)}`).join("\n") + "\n", "utf8");
  await fs.writeFile(path.join(dir, "db.py"), "x\n".repeat(50), "utf8");
  const steps = [
    [{ id: "c0", name: "read_file", arguments: { path: "app.py", offset: 120, limit: 9 } }],
    [{ id: "c1", name: "read_file", arguments: { path: "app.py", offset: 128, limit: 10 } }],
    [{ id: "c2", name: "read_file", arguments: { path: "db.py", offset: 1, limit: 20 } }],
    [{ id: "c3", name: "create_or_edit_file", arguments: { path: "db.py", old_text: "x\n", new_text: "y\n", replace_all: true } }],
    [{ id: "c4", name: "execute_command", arguments: { command: "echo hi" } }],
    [{ id: "c5", name: "read_file", arguments: { path: "app.py", offset: 200, limit: 60 } }],
    [{ id: "c6", name: "read_file", arguments: { path: "app.py", offset: 260, limit: 60 } }],
    // By now c0's result has been trimmed away: re-reading those lines is legitimate again.
    [{ id: "c7", name: "read_file", arguments: { path: "app.py", offset: 120, limit: 9 } }],
  ];
  const server = await startMockLlm((body, i) => (i < steps.length ? toolCallsResponse(steps[i]) : textResponse("done")));
  t.after(() => server.close());
  const config = await resolveConfig(
    { llm: { url: server.url, model: "m", stream: false }, workspace: dir, maxSteps: 50, contextLimit: 1800, instructions: [], projectMap: { enabled: false }, cache: { enabled: false } },
    { baseDir: dir },
  );
  const results = [];
  const agent = createAgent({ config, onEvent: (e) => e.type === "tool_result" && results.push(e) });
  await assert.rejects(() => agent.run("fix app.py"), (error) => error.code === "ERR_CONTEXT_INSTRUCTIONS");
  assert.ok(results.every((r) => r.ok));
  for (const result of results) {
    const stored = agent.messages.find((m) => m.role === "tool" && m.content === result.output);
    assert.ok(stored, "complete tool results remain in history");
  }
  assert.ok(!server.requests.some((r) => r.body.messages.some((m) => m.content?.includes("earlier messages were dropped"))));

  // The digest helper on its own.
  const digest = summarizeDroppedWork([
    { role: "assistant", tool_calls: [{ id: "a", function: { name: "read_file", arguments: JSON.stringify({ path: "x.py", offset: 5, limit: 5 }) } }] },
    { role: "assistant", tool_calls: [{ id: "b", function: { name: "read_file", arguments: JSON.stringify({ path: "x.py", offset: 10, limit: 5 }) } }, { id: "c", function: { name: "read_file", arguments: JSON.stringify({ path: "y.py", purpose: "q" }) } }] },
    { role: "assistant", tool_calls: [{ id: "d", function: { name: "search", arguments: "{not json" } }] },
    { role: "assistant", tool_calls: [{ id: "e", function: { name: "create_or_edit_file", arguments: JSON.stringify({ path: "x.py", content: "" }) } }, { id: "f", function: { name: "create_or_edit_file", arguments: JSON.stringify({ path: "x.py", old_text: "a", new_text: "b" }) } }] },
  ]);
  assert.equal(digest, "read_file x.py (lines 5-14), y.py; create_or_edit_file x.py ×2; search");
});

test("loopGuard configuration is validated", async (t) => {
  const dir = await makeTempDir(t);
  const base = { llm: { url: "http://127.0.0.1:1/v1", model: "m" }, workspace: dir };
  const load = (loopGuard) => resolveConfig({ ...base, loopGuard }, { baseDir: dir });
  assert.equal((await load(undefined)).loopGuard.maxUnproductiveCalls, 10);
  assert.equal((await load({ maxUnproductiveCalls: 3 })).loopGuard.maxUnproductiveCalls, 3);
  assert.equal((await load({})).loopGuard.maxUnproductiveCalls, 10);
  assert.ok(Object.isFrozen((await load({})).loopGuard));
  await assert.rejects(load("no"), /loopGuard must be an object/);
  await assert.rejects(load({ bogus: 1 }), /unknown key "loopGuard\.bogus"\. Allowed keys: maxUnproductiveCalls/);
  await assert.rejects(load({ maxUnproductiveCalls: -1 }), /loopGuard\.maxUnproductiveCalls must be an integer between 0 and 10000/);
  await assert.rejects(load({ maxUnproductiveCalls: "5" }), /loopGuard\.maxUnproductiveCalls must be an integer/);
});

test("context overflow preserves an oversized read without sending a shortened result", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "long.txt"), `first ${"x".repeat(5000)}\nsecond ${"y".repeat(5000)}\n`, "utf8");
  const steps = [
    [{ id: "read", name: "read_file", arguments: { path: "long.txt", offset: 1, limit: 2 } }],
    [{ id: "again", name: "read_file", arguments: { path: "long.txt", offset: 2, limit: 1 } }],
  ];
  const server = await startMockLlm((body, i) => i < steps.length ? toolCallsResponse(steps[i]) : textResponse("done"));
  t.after(() => server.close());
  const config = await resolveConfig(
    { llm: { url: server.url, model: "m", stream: false }, workspace: dir, contextLimit: 500, instructions: [], projectMap: { enabled: false }, cache: { enabled: false } },
    { baseDir: dir },
  );
  const results = [];
  const trims = [];
  const agent = createAgent({ config, onEvent: (e) => { if (e.type === "tool_result") results.push(e); if (e.type === "context_trimmed") trims.push(e); } });
  await assert.rejects(() => agent.run("inspect long.txt"), (error) => error.code === "ERR_CONTEXT_INSTRUCTIONS");
  assert.equal(trims.length, 0);
  assert.equal(results.length, 1);
  assert.match(results[0].output, /second y+/);
  assert.equal(agent.messages.find((m) => m.role === "tool").content, results[0].output);
  assert.equal(server.requests.length, 1);
});

test("coverage retains complete results and distinguishes reused tool call ids", async (t) => {
  const dir = await makeTempDir(t);
  const config = await resolveConfig({ llm: { url: "http://127.0.0.1:1/v1", model: "m" }, workspace: dir, projectMap: { enabled: false }, cache: { enabled: false } }, { baseDir: dir });
  const agent = createAgent({ config });
  agent.messages = [
    { role: "tool", tool_call_id: "same", content: "older complete" },
    { role: "tool", tool_call_id: "same", content: "newer complete" },
  ];
  agent._toolCallKeys = [{ id: "same", key: "older" }, { id: "same", key: "newer" }];
  assert.deepEqual([...agent._coverageKeysFor(agent.messages)], ["newer", "older"]);
  assert.deepEqual([...agent._coverageKeysFor([{ role: "tool", tool_call_id: "same", content: "newer clipped" }])], []);
  assert.deepEqual([...agent._coverageKeysFor([agent.messages[1]])], ["newer"]);
});

test("oversized open reads fail and exact ranges remain readable in both reader modes", async (t) => {
  const workspace = await makeTempDir(t);
  const line = "x".repeat(800);
  await fs.writeFile(path.join(workspace, "long.txt"), `${line}\nnext\n`, "utf8");
  for (const delegated of [false, true]) {
    const tools = createTools({
      config: toolConfig(workspace, { maxToolOutputChars: 200, contextLimit: 50000, instructionsText: "", subagent: { maxDepth: 1, maxSteps: 3, contextLimit: 50000, enabled: delegated, delegateReads: delegated } }),
      ...(delegated ? { runSubagent: async () => "", readWithSubagent: async () => "report" } : {}),
    });
    assert.equal(Boolean(tools.find((tool) => tool.name === "read_file").delegated), delegated);
    const coverage = createReadCoverage();
    const open = await runTool(tools, "read_file", { path: "long.txt", offset: 1 }, { coverage, callId: "open" });
    assert.equal(open.ok, false);
    assert.match(open.output, /No file content was returned/);
    const exact = await runTool(tools, "read_file", { path: "long.txt", offset: 1, limit: 1 }, { coverage, callId: "exact" });
    assert.ok(exact.ok, exact.output);
    assert.ok(exact.output.includes(line));
    const repeat = await runTool(tools, "read_file", { path: "long.txt", offset: 1, limit: 1 }, { coverage, callId: "repeat" });
    assert.equal(repeat.ok, true);
    assert.ok(repeat.output.includes(line));
  }
});

test("user instructions exclude model handoffs and automatic continuations, including after compaction", async (t) => {
  const dir = await makeTempDir(t);
  const config = await resolveConfig({ llm: { url: "http://127.0.0.1:1/v1", model: "m" }, workspace: dir, projectMap: { enabled: false }, cache: { enabled: false } }, { baseDir: dir });
  const agent = createAgent({ config });
  agent.importState({ version: 1, messages: [
    { role: "user", content: "Preserved original instructions" },
    { role: "assistant", content: "Unapproved suggestion: rewrite everything" },
    { role: "user", content: "Continue the interrupted work from where it stopped." },
    { role: "user", content: "Do not change the API" },
  ], compactionGoals: { instructions: ["Fix cancellation", "Preserve the database"] } });
  assert.deepEqual(agent.userInstructions, ["Fix cancellation", "Preserve the database", "Do not change the API"]);
});

for (const delegated of [false, true]) {
  test(`exact-match failure permits complete recovery reads (${delegated ? "delegated" : "direct"})`, async (t) => {
    const workspace = await makeTempDir(t);
    const lines = Array.from({ length: 150 }, (_, i) => i === 42 ? "    target = 'value'" : `line ${i + 1}`);
    const original = lines.join("\r\n") + "\r\n";
    await fs.writeFile(path.join(workspace, "app.py"), original);
    await fs.writeFile(path.join(workspace, "other.py"), original);
    const tools = createTools({
      config: toolConfig(workspace, delegated ? { subagent: { maxDepth: 1, maxSteps: 3 } } : { subagent: { enabled: false } }),
      runSubagent: async () => "", readWithSubagent: async () => "report",
    });
    const coverage = createReadCoverage();
    const run = (name, args, id) => runTool(tools, name, args, { coverage, callId: id });
    assert.equal((await run("read_file", { path: "app.py", offset: 1, limit: 120 }, "r1")).ok, true);
    assert.equal((await run("read_file", { path: "other.py", offset: 1, limit: 120 }, "r2")).ok, true);
    const edit = await run("create_or_edit_file", { path: "app.py", old_text: "    target  = 'value'", new_text: "    target = 'updated'" }, "e1");
    assert.equal(edit.ok, false);
    assert.match(edit.output, /including line 43/);
    const unrelated = await run("read_file", { path: "other.py", offset: 40, limit: 10 }, "r3");
    assert.equal(unrelated.ok, true);
    const recovery = await run("read_file", { path: "app.py", offset: 40, limit: 10 }, "r6");
    assert.equal(recovery.ok, true);
    assert.match(recovery.output, /    target = 'value'/);
    const again = await run("read_file", { path: "app.py", offset: 40, limit: 10 }, "r7");
    assert.equal(again.ok, true);
    assert.match(again.output, /    target = 'value'/);
    const failedAgain = await run("create_or_edit_file", { path: "app.py", old_text: "    target  = 'value'", new_text: "x" }, "e2");
    assert.equal(failedAgain.code, "edit_mismatch_repeat");
    const fixed = await run("create_or_edit_file", { path: "app.py", old_text: "    target = 'value'", new_text: "    target = 'updated'" }, "e3");
    assert.equal(fixed.ok, true);
    assert.equal(await fs.readFile(path.join(workspace, "app.py"), "utf8"), original.replace("    target = 'value'", "    target = 'updated'"));
  });
}

test("edit mismatch without a near match allows repeated partial-overlap reads", async (t) => {
  const workspace = await makeTempDir(t);
  await fs.writeFile(path.join(workspace, "app.py"), numbered(150));
  const tools = createTools({ config: toolConfig(workspace, { subagent: { enabled: false } }), runSubagent: async () => "" });
  const coverage = createReadCoverage();
  const run = (name, args, id) => runTool(tools, name, args, { coverage, callId: id });
  await run("read_file", { path: "app.py", offset: 1, limit: 50 }, "a");
  const mismatch = await run("create_or_edit_file", { path: "app.py", old_text: "missing", new_text: "replacement" }, "b");
  assert.match(mismatch.output, /offset and limit/);
  const partial = await run("read_file", { path: "app.py", offset: 45, limit: 10 }, "c");
  assert.equal(partial.ok, true);
  assert.match(partial.output, /line 045\nline 046/);
  assert.match(partial.output, /line 054/);
  assert.doesNotMatch(partial.output, /omitted/);
  assert.equal((await run("read_file", { path: "app.py", offset: 45, limit: 10 }, "d")).ok, true);
});

test("loop guard counts repeated edit mismatches interleaved with refused reads", () => {
  const ledger = createCallLedger();
  ledger.record({ name: "create_or_edit_file", arguments: { path: "app.py", old_text: "a", new_text: "b" }, ok: false, code: "edit_mismatch_repeat" });
  ledger.record({ name: "read_file", arguments: { path: "app.py", offset: 1, limit: 5 }, ok: false, code: "repeat" });
  ledger.record({ name: "create_or_edit_file", arguments: { path: "app.py", old_text: "c", new_text: "d" }, ok: false, code: "edit_mismatch_repeat" });
  assert.equal(ledger.unproductive().streak, 3);
  assert.equal(ledger.unproductive().last.reason, "repeated edit mismatch");
  ledger.record({ name: "create_or_edit_file", arguments: { path: "app.py", old_text: "correct", new_text: "fixed" }, ok: true, output: "Edited" });
  assert.equal(ledger.unproductive().streak, 0);
});

test("agent stops alternating edit mismatches and refused re-reads", async (t) => {
  const workspace = await makeTempDir(t);
  await fs.writeFile(path.join(workspace, "app.py"), "    value = 1\n");
  const trace = [
    { name: "read_file", arguments: { path: "app.py", offset: 1, limit: 1 } },
    { name: "create_or_edit_file", arguments: { path: "app.py", old_text: "value  = 1", new_text: "value = 2" } },
    { name: "read_file", arguments: { path: "app.py", offset: 1, limit: 1 } },
    { name: "create_or_edit_file", arguments: { path: "app.py", old_text: "value   = 1", new_text: "value = 2" } },
    { name: "read_file", arguments: { path: "app.py", offset: 1, limit: 1 } },
    { name: "create_or_edit_file", arguments: { path: "app.py", old_text: "value    = 1", new_text: "value = 2" } },
  ];
  const server = await startMockLlm((_, index) => toolCallsResponse([{ id: `c${index}`, ...trace[Math.min(index, trace.length - 1)] }]));
  t.after(() => server.close());
  const config = await resolveConfig({ llm: { url: server.url, model: "m", stream: false }, workspace, maxSteps: 20, subagent: { enabled: false }, loopGuard: { maxUnproductiveCalls: 3 } }, { baseDir: workspace });
  const agent = createAgent({ config });
  await assert.rejects(() => agent.run("edit app.py"), (error) => error.code === "ERR_AGENT_LOOP" && /repeated (read|edit mismatch)/.test(error.message));
  assert.equal(server.requests.length, 5);
  assert.equal(await fs.readFile(path.join(workspace, "app.py"), "utf8"), "    value = 1\n");
  assert.equal(agent.canContinue, true);
});

test("agent stops repeated edit mismatches interleaved with the same search", async (t) => {
  const workspace = await makeTempDir(t);
  await fs.writeFile(path.join(workspace, "app.py"), "    value = 1\n");
  const server = await startMockLlm((_, i) => toolCallsResponse([{ id: `c${i}`, ...(i % 2 === 0
    ? { name: "create_or_edit_file", arguments: { path: "app.py", old_text: "value  = 1", new_text: "value = 2" } }
    : { name: "search", arguments: { path: "app.py", pattern: "value" } }) }]));
  t.after(() => server.close());
  const config = await resolveConfig({ llm: { url: server.url, model: "m", stream: false }, workspace, maxSteps: 20, subagent: { enabled: false }, loopGuard: { maxUnproductiveCalls: 3 } }, { baseDir: workspace });
  const agent = createAgent({ config });
  await assert.rejects(() => agent.run("edit app.py"), (error) => error.code === "ERR_AGENT_LOOP");
  assert.ok(server.requests.length < 20);
  assert.equal(await fs.readFile(path.join(workspace, "app.py"), "utf8"), "    value = 1\n");
  assert.equal(agent.canContinue, true);
});

test("recovery read still obeys read permissions", async (t) => {
  const workspace = await makeTempDir(t);
  await fs.writeFile(path.join(workspace, "app.py"), "    value = 1\n");
  const server = await startMockLlm((_, index) => index === 0
    ? toolCallsResponse([{ id: "edit", name: "create_or_edit_file", arguments: { path: "app.py", old_text: "value  = 1", new_text: "value = 2" } }])
    : index === 1 ? toolCallsResponse([{ id: "read", name: "read_file", arguments: { path: "app.py", offset: 1, limit: 1 } }]) : textResponse("done"));
  t.after(() => server.close());
  const config = await resolveConfig({ llm: { url: server.url, model: "m", stream: false }, workspace, subagent: { enabled: false }, permissions: { deny: ["Read(app.py)"] } }, { baseDir: workspace });
  const agent = createAgent({ config });
  assert.equal(await agent.run("edit app.py"), "done");
  const result = agent.messages.find((message) => message.tool_call_id === "read");
  assert.match(result.content, /denied/i);
  assert.doesNotMatch(result.content, /value = 1/);
});
