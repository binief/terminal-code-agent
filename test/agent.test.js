import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { Agent, createAgent } from "../src/agent.js";
import { resolveConfig } from "../src/config.js";
import { AgentError, LlmError } from "../src/errors.js";
import { startMockLlm, textResponse, toolCallsResponse, sseTextEvents, sseToolCallEvents } from "../test-support/mock-llm.js";

async function makeTempDir(t, prefix = "tca-agent-") {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function makeConfig(t, llmUrl, extra = {}, workspace) {
  const dir = await makeTempDir(t);
  const config = {
    llm: { url: llmUrl, model: "mock-model", timeoutMs: 5_000 },
    workspace: workspace ?? dir,
    // Tests assert exact message layouts and fresh reads: no pinned project
    // map and no persistent report cache unless a test asks for them.
    projectMap: { enabled: false },
    cache: { enabled: false },
    ...extra,
  };
  // Relative paths in `extra.instructions` resolve against `baseDir`; pass the
  // workspace as baseDir as well so both resolve to the same place.
  return resolveConfig(config, { baseDir: workspace ?? dir });
}

test("agent sends configured instruction files verbatim in order alongside runtime guidance", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "first.md"), "FIRST INSTRUCTIONS", "utf8");
  await fs.writeFile(path.join(dir, "second.md"), "SECOND INSTRUCTIONS", "utf8");

  const server = await startMockLlm(() => textResponse("done"));
  t.after(() => server.close());

  const config = await resolveConfig(
    {
      instructions: ["first.md", "second.md"],
      projectMap: { enabled: false },
      cache: { enabled: false },
      llm: { url: server.url, model: "mock-model" },
      workspace: dir,
    },
    { baseDir: dir },
  );
  const agent = createAgent({ config });
  const answer = await agent.run("do the thing");
  assert.equal(answer, "done");

  const sentMessages = server.requests[0].body.messages;
  assert.equal(sentMessages[0].role, "system");
  assert.match(sentMessages[0].content, /^FIRST INSTRUCTIONS\n\nSECOND INSTRUCTIONS\n\nHost OS:/);
  assert.deepEqual(sentMessages[1], { role: "user", content: "do the thing" });
  // Tool definitions carry no hidden instructions.
  for (const tool of server.requests[0].body.tools) {
    assert.equal(tool.type, "function");
  }
});

test("agent sends runtime guidance when no instruction files are configured", async (t) => {
  const server = await startMockLlm(() => textResponse("ok"));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url);
  const agent = createAgent({ config });
  await agent.run("hello");

  const messages = server.requests[0].body.messages;
  assert.equal(messages.length, 2);
  assert.match(messages[0].content, /^Host OS:/);
  assert.deepEqual(messages[1], { role: "user", content: "hello" });
});

test("agent runs a full tool loop: search, read, create/edit, command, final answer", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "input.txt"), "alpha\nbeta\ngamma\n", "utf8");
  const server = await startMockLlm((body, index) => {
    const toolMessages = body.messages.filter((m) => m.role === "tool");
    if (index === 0) {
      return toolCallsResponse([{ id: "c1", name: "search", arguments: { pattern: "beta" } }]);
    }
    if (index === 1) {
      assert.match(toolMessages[0].content, /input\.txt:2: beta/);
      assert.equal(toolMessages[0].name, "search");
      return toolCallsResponse([{ id: "c2", name: "read_file", arguments: { path: "input.txt" } }]);
    }
    if (index === 2) {
      assert.equal(toolMessages[1].role, "tool");
      assert.equal(toolMessages[1].content, "alpha\nbeta\ngamma\n");
      return toolCallsResponse([
        { id: "c3", name: "create_or_edit_file", arguments: { path: "out.txt", content: "beta replaced\n" } },
        { id: "c4", name: "execute_command", arguments: { command: "node -e \"console.log(require('fs').readFileSync('out.txt','utf8').trim())\"" } },
      ]);
    }
    assert.equal(toolMessages.length, 4);
    assert.equal(toolMessages[2].name, "create_or_edit_file");
    assert.equal(toolMessages[3].name, "execute_command");
    assert.match(toolMessages[3].content, /exit_code: 0/);
    assert.match(toolMessages[3].content, /stdout:\nbeta replaced/);
    return textResponse("All done: wrote out.txt");
  });
  t.after(() => server.close());

  const config = await makeConfig(t, server.url, { subagent: { delegateReads: false } }, dir);
  const agent = createAgent({ config });
  const answer = await agent.run("find beta and write it to out.txt");
  assert.equal(answer, "All done: wrote out.txt");
  assert.equal(server.requests.length, 4);
  assert.equal(await fs.readFile(path.join(dir, "out.txt"), "utf8"), "beta replaced\n");

  // Second request must include the assistant tool call + tool result pair.
  const secondMessages = server.requests[1].body.messages;
  const assistantCall = secondMessages.find((m) => m.role === "assistant");
  assert.equal(assistantCall.tool_calls[0].id, "c1");
  assert.equal(assistantCall.tool_calls[0].function.name, "search");
  assert.equal(assistantCall.tool_calls[0].function.arguments, '{"pattern":"beta"}');
  const toolResult = secondMessages.find((m) => m.role === "tool");
  assert.equal(toolResult.tool_call_id, "c1");
});

test("agent surfaces tool errors to the model and recovers", async (t) => {
  const server = await startMockLlm((body, index) => {
    if (index === 0) {
      return toolCallsResponse([
        { id: "c1", name: "read_file", arguments: { path: "missing.txt" } },
        { id: "c2", name: "no_such_tool", arguments: {} },
      ]);
    }
    const toolMessages = body.messages.filter((m) => m.role === "tool");
    assert.match(toolMessages[0].content, /^Error: File not found/);
    assert.equal(toolMessages[0].tool_call_id, "c1");
    assert.match(toolMessages[1].content, /Unknown tool "no_such_tool"/);
    return textResponse("recovered");
  });
  t.after(() => server.close());

  const config = await makeConfig(t, server.url, { subagent: { delegateReads: false } });
  const answer = await createAgent({ config }).run("read missing");
  assert.equal(answer, "recovered");
});

test("agent passes malformed tool argument JSON back to the model as an error result", async (t) => {
  const server = await startMockLlm((body, index) => {
    if (index === 0) {
      return {
        body: {
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{oops" } }],
              },
              finish_reason: "tool_calls",
            },
          ],
        },
      };
    }
    const toolMessage = body.messages.find((m) => m.role === "tool");
    assert.match(toolMessage.content, /Invalid JSON in tool arguments/);
    return textResponse("fixed");
  });
  t.after(() => server.close());

  const config = await makeConfig(t, server.url);
  assert.equal(await createAgent({ config }).run("x"), "fixed");
});

test("agent enforces maxSteps with a clear error", async (t) => {
  const server = await startMockLlm(() => toolCallsResponse([{ id: "c1", name: "search", arguments: {} }]));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { maxSteps: 2 });
  await assert.rejects(
    () => createAgent({ config }).run("loop forever"),
    (e) => e instanceof AgentError && /exceeded maxSteps \(2\)/.test(e.message),
  );
  assert.equal(server.requests.length, 2);
});

test("agent stops at the context limit without sending pruned content", async (t) => {
  const dir = await makeTempDir(t);
  const content = "z".repeat(20_000);
  await fs.writeFile(path.join(dir, "huge.txt"), content);
  const server = await startMockLlm(() => toolCallsResponse([{ id: "c", name: "read_file", arguments: { path: "huge.txt" } }]));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { contextLimit: 2000, subagent: { delegateReads: false } }, dir);
  const agent = createAgent({ config });
  await assert.rejects(() => agent.run("read the huge file"), (e) => e.code === "ERR_CONTEXT_INSTRUCTIONS" && /No content was pruned or sent/.test(e.message));
  assert.equal(server.requests.length, 1);
  assert.equal(agent.messages.find((m) => m.role === "tool").content, content);
  assert.equal(agent.canContinue, true);
});

test("delegation runs a subagent with its own step budget and shares the workspace", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "notes.md"), "secret notes", "utf8");

  let mainCalls = 0;
  const server = await startMockLlm((body, index) => {
    // Distinguish subagent calls by their user message.
    const userMessage = body.messages.find((m) => m.role === "user")?.content ?? "";
    if (userMessage.includes("SUBAGENT TASK")) {
      if (!body.messages.some((m) => m.role === "tool")) {
        return toolCallsResponse([{ id: "sub1", name: "read_file", arguments: { path: "notes.md" } }]);
      }
      const toolResult = body.messages.find((m) => m.role === "tool").content;
      return textResponse(`subagent saw: ${toolResult}`);
    }
    mainCalls += 1;
    if (mainCalls === 1) {
      return toolCallsResponse([
        { id: "main1", name: "delegate_to_subagent", arguments: { task: "SUBAGENT TASK: read notes" } },
      ]);
    }
    const toolResult = body.messages.find((m) => m.role === "tool").content;
    assert.match(toolResult, /subagent saw: secret notes/);
    return textResponse("main done");
  });
  t.after(() => server.close());

  const config = await makeConfig(t, server.url, { subagent: { maxDepth: 2, maxSteps: 5, delegateReads: false } }, dir);
  const events = [];
  const agent = createAgent({ config, onEvent: (event) => events.push(event) });
  assert.equal(await agent.run("delegate reading notes"), "main done");
  assert.ok(events.some((e) => e.type === "subagent_start" && e.depth === 1));
  assert.ok(events.some((e) => e.type === "subagent_end" && e.ok === true));

  // Subagent received its own instruction context (none here) and the task text.
  const subagentRequest = server.requests.find((r) =>
    (r.body.messages.find((m) => m.role === "user")?.content ?? "").includes("SUBAGENT TASK"),
  );
  assert.ok(subagentRequest);
  assert.match(subagentRequest.body.messages.find((m) => m.role === "system").content, /Host OS:/);
  assert.ok(subagentRequest.body.tools.some((tool) => tool.function.name === "delegate_to_subagent"));
});

test("run() with the delegate option fans tasks out to subagents before consulting the model", async (t) => {
  const server = await startMockLlm((body) => {
    const userMessage = body.messages.find((m) => m.role === "user")?.content ?? "";
    if (userMessage.startsWith("PART")) return textResponse(`report for ${userMessage}`);
    return textResponse("integrated");
  });
  t.after(() => server.close());

  const config = await makeConfig(t, server.url, { subagent: { maxSteps: 3, maxConcurrency: 2 } });
  const events = [];
  const agent = createAgent({ config, onEvent: (e) => events.push(e) });
  assert.equal(await agent.run("do both parts", { delegate: ["PART A", "PART B"] }), "integrated");

  // Two subagent requests ran first; the main model was consulted once, with
  // the delegation call and its reports already in the history.
  const mainRequests = server.requests.filter((r) => r.body.messages.some((m) => m.role === "tool"));
  assert.equal(mainRequests.length, 1);
  assert.equal(server.requests.length, 3);
  const sent = mainRequests[0].body.messages.filter((m) => m.role !== "system");
  assert.deepEqual(
    sent.map((m) => m.role),
    ["user", "assistant", "tool"],
  );
  assert.equal(sent[0].content, "do both parts");
  assert.equal(sent[1].tool_calls[0].function.name, "delegate_to_subagent");
  assert.deepEqual(JSON.parse(sent[1].tool_calls[0].function.arguments), { tasks: ["PART A", "PART B"] });
  assert.equal(sent[2].tool_call_id, sent[1].tool_calls[0].id);
  assert.match(sent[2].content, /## Subagent 1\/2 \(ok\)\nTask: PART A\n\nreport for PART A/);
  assert.match(sent[2].content, /## Subagent 2\/2 \(ok\)\nTask: PART B\n\nreport for PART B/);

  // Events: explicit-delegation marker, the usual tool_call/tool_result pair, and subagent lifecycle.
  assert.deepEqual(events.find((e) => e.type === "delegate_explicit")?.tasks, ["PART A", "PART B"]);
  assert.ok(events.some((e) => e.type === "tool_call" && e.name === "delegate_to_subagent" && e.agentDepth === undefined));
  assert.equal(events.filter((e) => e.type === "subagent_end" && e.ok).length, 2);
  // The llm_request event lists the tools offered, so users can verify delegation is available.
  const request = events.find((e) => e.type === "llm_request" && e.agentDepth === undefined);
  assert.ok(request.tools.includes("delegate_to_subagent"));

  // A single string delegates one task via `task`.
  assert.equal(await agent.run("one part", { delegate: "PART C" }), "integrated");
  const single = server.requests.at(-1).body.messages.filter((m) => m.role === "assistant" && m.tool_calls).at(-1);
  assert.deepEqual(JSON.parse(single.tool_calls[0].function.arguments), { task: "PART C" });

  // Validation.
  await assert.rejects(() => agent.run("x", { delegate: [] }), /non-empty task string or an array/);
  await assert.rejects(() => agent.run("x", { delegate: ["ok", "  "] }), /only non-empty task strings/);
  await assert.rejects(() => agent.run("x", { delegate: Array.from({ length: 9 }, (_, i) => `t${i}`) }), /at most 8 tasks/);
  const disabled = createAgent({ config: await makeConfig(t, server.url, { subagent: { enabled: false } }) });
  await assert.rejects(() => disabled.run("x", { delegate: ["a"] }), /subagents are disabled/);
});

test("subagent maxDepth 0 disables further delegation with a clear tool error", async (t) => {
  const server = await startMockLlm((body, index) => {
    const toolMessages = body.messages.filter((m) => m.role === "tool");
    if (index === 0) {
      return toolCallsResponse([{ id: "c1", name: "delegate_to_subagent", arguments: { task: "nested" } }]);
    }
    assert.match(toolMessages[0].content, /Delegation limit reached: subagent\.maxDepth is 0/);
    return textResponse("could not delegate");
  });
  t.after(() => server.close());

  const config = await makeConfig(t, server.url, { subagent: { maxDepth: 0, maxSteps: 3 } });
  assert.equal(await createAgent({ config }).run("try to delegate"), "could not delegate");
  assert.equal(server.requests.length, 2, "no subagent request was made");
});

test("agent reports LLM errors and validates the task", async (t) => {
  const server = await startMockLlm(() => ({ status: 500, body: { error: "boom" } }));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url);
  const agent = createAgent({ config });
  await assert.rejects(() => agent.run("hello"), (e) => e instanceof LlmError && /HTTP 500/.test(e.message));
  await assert.rejects(() => agent.run(""), (e) => e instanceof AgentError && /non-empty string/.test(e.message));
  await assert.rejects(() => agent.run("   "), (e) => e instanceof AgentError);
  assert.throws(() => new Agent(), /requires a resolved config/);
});

test("agent passes tool definitions with the available tools on every request", async (t) => {
  const server = await startMockLlm(() => textResponse("ok"));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url);
  await createAgent({ config }).run("hi");
  const toolNames = server.requests[0].body.tools.map((tool) => tool.function.name).sort();
  assert.deepEqual(toolNames, [
    "create_or_edit_file",
    "delegate_to_subagent",
    "delete_path",
    "execute_command",
    "list_files",
    "manage_process",
    "read_file",
    "search",
    "update_task_status",
    "update_todos",
  ]);
});

// ---------------------------------------------------------------------------
// Streaming
// ---------------------------------------------------------------------------

test("agent streams by default and emits llm_delta events", async (t) => {
  const server = await startMockLlm(() => ({
    sse: [
      { choices: [{ index: 0, delta: { content: "Hello " }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: "streamed " }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: "world" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ],
  }));
  t.after(() => server.close());

  const config = await makeConfig(t, server.url);
  const events = [];
  const agent = createAgent({ config, onEvent: (e) => events.push(e) });
  const answer = await agent.run("say hi");
  assert.equal(answer, "Hello streamed world");
  assert.equal(server.requests[0].body.stream, true);
  const deltas = events.filter((e) => e.type === "llm_delta").map((e) => e.text);
  assert.deepEqual(deltas, ["Hello ", "streamed ", "world"]);
  assert.equal(events.find((e) => e.type === "llm_request").stream, true);
  // History stores the completed assistant message, not the raw deltas.
  assert.equal(agent.messages.at(-1).role, "assistant");
  assert.equal(agent.messages.at(-1).content, "Hello streamed world");
});

test("agent can disable streaming and honors config.llm.stream=false", async (t) => {
  const server = await startMockLlm(() => textResponse("non-streamed"));
  t.after(() => server.close());

  const config = await makeConfig(t, server.url);
  assert.equal(config.llm.stream, true, "streaming is on by default");
  const events = [];
  const agent = createAgent({ config, stream: false, onEvent: (e) => events.push(e) });
  assert.equal(await agent.run("hi"), "non-streamed");
  assert.equal(server.requests[0].body.stream, false);
  assert.equal(events.filter((e) => e.type === "llm_delta").length, 0);

  const configOff = await resolveConfig(
    { llm: { url: server.url, model: "m", stream: false }, workspace: config.workspace },
    { baseDir: config.workspace },
  );
  const agentOff = createAgent({ config: configOff });
  assert.equal(agentOff.stream, false);
  await agentOff.run("hi again");
  assert.equal(server.requests[1].body.stream, false);
});

test("agent executes tool calls received as streamed fragments", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm((body, index) => {
    if (index === 0) {
      return {
        sse: sseToolCallEvents([
          { id: "c1", name: "create_or_edit_file", arguments: { path: "streamed.txt", content: "from stream" } },
        ]),
      };
    }
    return { sse: sseTextEvents("done streaming", 4) };
  });
  t.after(() => server.close());

  const config = await makeConfig(t, server.url, {}, dir);
  const events = [];
  const answer = await createAgent({ config, onEvent: (e) => events.push(e) }).run("write file");
  assert.equal(answer, "done streaming");
  assert.equal(await fs.readFile(path.join(dir, "streamed.txt"), "utf8"), "from stream");
  assert.ok(events.some((e) => e.type === "tool_call" && e.name === "create_or_edit_file"));
  assert.ok(events.some((e) => e.type === "llm_delta" && e.text.includes("done")));
});

test("agent can be aborted mid-stream and history stays valid for the next run", async (t) => {
  const server = await startMockLlm((body, index) => {
    if (index === 0) {
      return {
        sse: [
          { choices: [{ index: 0, delta: { content: "partial " }, finish_reason: null }] },
          { choices: [{ index: 0, delta: { content: "answer" }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        ],
        delayMs: 200,
      };
    }
    return textResponse("second answer");
  });
  t.after(() => server.close());

  const config = await makeConfig(t, server.url);
  const events = [];
  const agent = createAgent({ config, onEvent: (e) => events.push(e) });
  const controller = new AbortController();
  agent.onEvent = (e) => {
    events.push(e);
    if (e.type === "llm_delta") controller.abort();
  };
  await assert.rejects(() => agent.run("first", { signal: controller.signal }), /aborted/);
  // The unanswered user message was rolled back.
  assert.deepEqual(
    agent.messages.map((m) => m.role),
    [],
  );
  assert.equal(await agent.run("second"), "second answer");
  const sent = server.requests[1].body.messages.filter((m) => m.role !== "system");
  assert.deepEqual(sent, [{ role: "user", content: "second" }]);
});

test("aborting during tool execution pairs every tool call with a result", async (t) => {
  const server = await startMockLlm((body, index) => {
    if (index === 0) {
      return toolCallsResponse([
        { id: "c1", name: "execute_command", arguments: { command: "sleep 5" } },
        { id: "c2", name: "search", arguments: { pattern: "x" } },
      ]);
    }
    return textResponse("after abort");
  });
  t.after(() => server.close());

  const config = await makeConfig(t, server.url, { commandTimeoutMs: 10_000 });
  const agent = createAgent({ config });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(() => agent.run("run sleep", { signal: controller.signal }), /aborted/);
  const toolMessages = agent.messages.filter((m) => m.role === "tool");
  assert.equal(toolMessages.length, 2);
  assert.equal(toolMessages[0].tool_call_id, "c1");
  assert.equal(toolMessages[1].tool_call_id, "c2");
  assert.match(toolMessages[1].content, /aborted by the user/);
  // The next turn works on the same history.
  assert.equal(await agent.run("continue"), "after abort");
});

test("an interrupted run can be continued: the next request carries a resume nudge, fresh runs do not", async (t) => {
  const server = await startMockLlm((body, index) => {
    if (index === 0) {
      return toolCallsResponse([{ id: "c1", name: "execute_command", arguments: { command: "sleep 5" } }]);
    }
    return textResponse(`answer ${index}`);
  });
  t.after(() => server.close());

  const config = await makeConfig(t, server.url, { commandTimeoutMs: 10_000 });
  const agent = createAgent({ config });
  assert.equal(agent.canContinue, false);
  await assert.rejects(() => agent.continueRun(), /Nothing to continue/);

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(() => agent.run("do the work", { signal: controller.signal }), /aborted/);
  assert.equal(agent.canContinue, true);

  assert.equal(await agent.continueRun(), "answer 1");
  assert.equal(agent.canContinue, false);
  const resumed = server.requests[1].body.messages;
  // History is intact (task, assistant tool call, aborted tool result) and the
  // resume instruction is combined into the initial system message.
  assert.deepEqual(
    resumed.map((m) => m.role),
    ["system", "user", "assistant", "tool", "user"],
  );
  assert.equal(resumed[1].content, "do the work");
  assert.match(resumed[3].content, /aborted: true/);
  assert.equal(resumed[4].content, "Continue the interrupted work from where it stopped.");
  assert.match(resumed[0].content, /interrupted or failed\. Continue from where it stopped/);
  // The nudge is request-only; it is not persisted in the history.
  assert.ok(!agent.messages.some((m) => m.role === "system" && /interrupted or failed/.test(m.content)));

  // Subsequent runs are normal: no nudge.
  assert.equal(await agent.run("next"), "answer 2");
  assert.ok(!server.requests[2].body.messages.some((m) => m.role === "system" && /interrupted or failed\. Continue from where it stopped/.test(m.content)));

  // A failure that made progress is also resumable via a plain follow-up run,
  // and a custom continue message is honoured.
  const failing = await startMockLlm((body, index) => {
    if (index === 0) return toolCallsResponse([{ id: "x1", name: "search", arguments: { pattern: "nothing" } }]);
    if (index === 1) return { status: 500, body: { error: "boom" } };
    return textResponse("recovered");
  });
  t.after(() => failing.close());
  const config2 = await makeConfig(t, failing.url, { llm: { url: failing.url, model: "m", stream: false, maxRetries: 0 } });
  const agent2 = createAgent({ config: config2 });
  await assert.rejects(() => agent2.run("search then fail"), /HTTP 500/);
  assert.equal(agent2.canContinue, true);
  assert.equal(await agent2.continueRun({ message: "keep going" }), "recovered");
  const req = failing.requests.at(-1).body.messages;
  assert.equal(req.at(-1).content, "keep going");
  assert.equal(req[0].role, "system");

  // reset() discards the resumable state.
  agent2._pendingNudge = true;
  agent2.reset();
  assert.equal(agent2.canContinue, false);
});

test("agent emits llm_thinking_delta while streaming and llm_thinking per step; reasoning stays out of history", async (t) => {
  const event = (delta, finish = null) => ({ choices: [{ index: 0, delta, finish_reason: finish }] });
  const server = await startMockLlm((body) => {
    const toolMessages = body.messages.filter((m) => m.role === "tool");
    if (!body.stream) {
      if (toolMessages.length === 0) {
        return {
          status: 200,
          body: {
            choices: [{ index: 0, message: { role: "assistant", content: "Checking.", reasoning: "plan A", tool_calls: [{ id: "c1", type: "function", function: { name: "search", arguments: JSON.stringify({ pattern: "zz" }) } }] }, finish_reason: "tool_calls" }],
          },
        };
      }
      return { status: 200, body: { choices: [{ index: 0, message: { role: "assistant", content: "<think>wrap up</think>\n\nfinal" }, finish_reason: "stop" }] } };
    }
    if (toolMessages.length === 0) {
      return {
        sse: [
          event({ reasoning: "plan " }),
          event({ reasoning: "A" }),
          event({ content: "Checking." }),
          event({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "search", arguments: JSON.stringify({ pattern: "zz" }) } }] }),
          event({}, "tool_calls"),
        ],
      };
    }
    return { sse: [event({ content: "<think>wrap up</think>" }), event({ content: "\n\nfinal" }), event({}, "stop")] };
  });
  t.after(() => server.close());

  for (const stream of [true, false]) {
    const config = await makeConfig(t, server.url, { llm: { url: server.url, model: "m", stream } });
    const events = [];
    const agent = createAgent({ config, onEvent: (e) => events.push(e) });
    assert.equal(await agent.run("go"), "final");

    const thinking = events.filter((e) => e.type === "llm_thinking");
    assert.deepEqual(
      thinking.map((e) => [e.step, e.content, e.streamed]),
      [[1, "plan A", stream], [2, "wrap up", stream]],
    );
    const deltas = events.filter((e) => e.type === "llm_thinking_delta");
    if (stream) {
      assert.equal(deltas.filter((e) => e.step === 1).map((e) => e.text).join(""), "plan A");
      assert.equal(deltas.filter((e) => e.step === 2).map((e) => e.text).join(""), "wrap up");
      // Content deltas never contain the think tags.
      assert.ok(events.filter((e) => e.type === "llm_delta").every((e) => !e.text.includes("think")));
    } else {
      assert.equal(deltas.length, 0);
    }
    // Order within a step: thinking is reported before the tool calls of that step.
    const idxThinking = events.findIndex((e) => e.type === "llm_thinking" && e.step === 1);
    const idxTool = events.findIndex((e) => e.type === "tool_call");
    assert.ok(idxThinking < idxTool);
    // Reasoning and think tags are not persisted or sent back.
    assert.ok(agent.messages.every((m) => m.reasoning === undefined && !String(m.content ?? "").includes("<think>")));
    const sentBack = server.requests.at(-1).body.messages;
    assert.equal(sentBack.find((m) => m.role === "assistant").content, "Checking.");
    assert.ok(!JSON.stringify(sentBack).includes("plan A"));
  }
});

// ---------------------------------------------------------------------------
// Multi-turn conversations
// ---------------------------------------------------------------------------

test("agent keeps conversation history across run() calls for continuous chats", async (t) => {
  const server = await startMockLlm((body, index) => textResponse(`answer ${index + 1}`));
  t.after(() => server.close());

  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "prefs.md"), "BE CONCISE", "utf8");
  const config = await resolveConfig(
    {
      instructions: ["prefs.md"],
      projectMap: { enabled: false },
      cache: { enabled: false },
      llm: { url: server.url, model: "m", stream: false },
      workspace: dir,
    },
    { baseDir: dir },
  );
  const agent = createAgent({ config });

  assert.equal(await agent.run("first question"), "answer 1");
  assert.equal(await agent.run("follow-up question"), "answer 2");
  assert.equal(await agent.run("third question"), "answer 3");
  assert.equal(server.requests.length, 3);

  // Second request includes the whole first turn.
  const second = server.requests[1].body.messages;
  assert.match(second[0].content, /^BE CONCISE\n\nHost OS:/);
  assert.deepEqual(second.slice(1), [
    { role: "user", content: "first question" },
    { role: "assistant", content: "answer 1" },
    { role: "user", content: "follow-up question" },
  ]);
  // Third request includes both turns; system message is not duplicated.
  const third = server.requests[2].body.messages;
  assert.deepEqual(
    third.map((m) => m.role),
    ["system", "user", "assistant", "user", "assistant", "user"],
  );
  assert.equal(third.filter((m) => m.role === "system").length, 1);

  // reset() clears history; the next run starts fresh with the instructions.
  agent.reset();
  assert.equal(await agent.run("fresh start"), "answer 4");
  assert.deepEqual(
    server.requests[3].body.messages.filter((m) => m.role !== "system").map((m) => m.content),
    ["fresh start"],
  );
});

test("a failed turn rolls back only the unanswered message, preserving earlier turns", async (t) => {
  const server = await startMockLlm((body, index) => {
    if (index === 1) return { status: 400, body: { error: "bad request" } };
    return textResponse(`ok ${index}`);
  });
  t.after(() => server.close());

  const config = await makeConfig(t, server.url, { llm: { url: server.url, model: "m", stream: false, maxRetries: 0 } });
  const agent = createAgent({ config });
  assert.equal(await agent.run("turn one"), "ok 0");
  await assert.rejects(() => agent.run("turn two"), /HTTP 400/);
  assert.deepEqual(
    agent.messages.map((m) => `${m.role}:${m.content}`),
    ["user:turn one", "assistant:ok 0"],
  );
  assert.equal(await agent.run("turn two retry"), "ok 2");
  const lastRequest = server.requests.at(-1).body.messages;
  assert.deepEqual(
    lastRequest.filter((m) => m.role !== "system").map((m) => m.content),
    ["turn one", "ok 0", "turn two retry"],
  );
});

// ---------------------------------------------------------------------------
// Parallel tool execution
// ---------------------------------------------------------------------------

import { groupToolCalls } from "../src/agent.js";

test("groupToolCalls batches consecutive parallel-safe calls and isolates writes/commands", async (t) => {
  const config = await makeConfig(t, "http://127.0.0.1:9/unused");
  const agent = createAgent({ config });
  const calls = [
    { id: "1", name: "read_file" },
    { id: "2", name: "search" },
    { id: "3", name: "create_or_edit_file" },
    { id: "4", name: "read_file" },
    { id: "5", name: "execute_command" },
    { id: "6", name: "delegate_to_subagent" },
    { id: "7", name: "read_file" },
    { id: "8", name: "unknown_tool" },
  ];
  const groups = groupToolCalls(calls, agent.tools, true);
  assert.deepEqual(
    groups.map((g) => ({ parallel: g.parallel, ids: g.calls.map((c) => c.id) })),
    [
      { parallel: true, ids: ["1", "2"] },
      { parallel: false, ids: ["3"] },
      { parallel: true, ids: ["4"] }, // lone read-only call: safe group, runs alone
      { parallel: false, ids: ["5"] },
      { parallel: true, ids: ["6", "7"] },
      { parallel: false, ids: ["8"] }, // unknown tools are treated as unsafe
    ],
  );
  // Disabled: every call runs sequentially in order.
  const serial = groupToolCalls(calls, agent.tools, false);
  assert.deepEqual(
    serial.map((g) => g.calls.map((c) => c.id)),
    [["1"], ["2"], ["3"], ["4"], ["5"], ["6"], ["7"], ["8"]],
  );
  assert.ok(serial.every((g) => g.parallel === false));
});

test("agent runs independent read/search/delegate calls in parallel and keeps result order", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "a.txt"), "needle a\n", "utf8");
  await fs.writeFile(path.join(dir, "b.txt"), "needle b\n", "utf8");

  let subagentRequests = 0;
  let releaseBoth;
  const bothStarted = new Promise((resolve) => (releaseBoth = resolve));
  const server = await startMockLlm(async (body, index) => {
    const userMessage = body.messages.find((m) => m.role === "user")?.content ?? "";
    if (userMessage === "SUB A" || userMessage === "SUB B") {
      subagentRequests += 1;
      if (subagentRequests === 2) releaseBoth();
      // If the two subagents do not run concurrently, the first one blocks
      // here until this timeout and the test fails.
      const waited = await Promise.race([
        bothStarted.then(() => true),
        new Promise((resolve) => setTimeout(() => resolve(false), 1500)),
      ]);
      if (!waited) return { status: 500, body: { error: "subagents did not run concurrently" } };
      if (userMessage === "SUB A") await new Promise((resolve) => setTimeout(resolve, 120));
      return textResponse(`report ${userMessage}`);
    }
    if (index === 0) {
      return toolCallsResponse([
        { id: "c1", name: "read_file", arguments: { path: "a.txt" } },
        { id: "c2", name: "search", arguments: { pattern: "needle" } },
        { id: "c3", name: "delegate_to_subagent", arguments: { task: "SUB A" } },
        { id: "c4", name: "delegate_to_subagent", arguments: { task: "SUB B" } },
      ]);
    }
    const toolMessages = body.messages.filter((m) => m.role === "tool");
    assert.equal(toolMessages.length, 4);
    assert.equal(toolMessages[0].tool_call_id, "c1");
    assert.equal(toolMessages[0].content, "needle a\n");
    return textResponse("parallel done");
  });
  t.after(() => server.close());

  const config = await makeConfig(t, server.url, { subagent: { maxDepth: 1, maxSteps: 3, delegateReads: false } }, dir);
  const events = [];
  const agent = createAgent({ config, onEvent: (e) => events.push(e) });
  const answer = await agent.run("read both and delegate");
  assert.equal(answer, "parallel done");

  const toolEvents = events.filter((e) => e.type === "tool_call" && e.agentDepth === undefined);
  assert.equal(toolEvents.length, 4);
  assert.ok(toolEvents.every((e) => e.parallel === true), "all four calls are marked parallel");
  // All calls were announced before any top-level result arrived.
  const firstResultIndex = events.findIndex((e) => e.type === "tool_result" && e.agentDepth === undefined);
  const lastCallIndex = events.map((e) => e.type === "tool_call" && e.agentDepth === undefined).lastIndexOf(true);
  assert.ok(lastCallIndex < firstResultIndex, "calls are announced up-front in a parallel batch");

  // Results are stored in the model's requested order even though SUB B
  // finished before SUB A.
  const toolMessages = agent.messages.filter((m) => m.role === "tool");
  assert.deepEqual(
    toolMessages.map((m) => m.tool_call_id),
    ["c1", "c2", "c3", "c4"],
  );
  assert.equal(toolMessages[0].content, "needle a\n");
  assert.match(toolMessages[1].content, /needle/);
  assert.equal(toolMessages[2].content, "report SUB A");
  assert.equal(toolMessages[3].content, "report SUB B");
});

test("agent serializes writes and commands between parallel read batches", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "x.txt"), "one\n", "utf8");

  const server = await startMockLlm((body, index) => {
    if (index === 0) {
      return toolCallsResponse([
        { id: "c1", name: "read_file", arguments: { path: "x.txt" } },
        { id: "c2", name: "create_or_edit_file", arguments: { path: "x.txt", content: "two\n" } },
        { id: "c3", name: "read_file", arguments: { path: "x.txt" } },
        { id: "c4", name: "execute_command", arguments: { command: "cat x.txt" } },
        { id: "c5", name: "read_file", arguments: { path: "x.txt" } },
      ]);
    }
    const toolMessages = body.messages.filter((m) => m.role === "tool");
    assert.deepEqual(
      toolMessages.map((m) => m.tool_call_id),
      ["c1", "c2", "c3", "c4", "c5"],
    );
    assert.equal(toolMessages[0].content, "one\n");
    assert.equal(toolMessages[2].content, "two\n");
    assert.match(toolMessages[3].content, /stdout:\ntwo/);
    assert.equal(toolMessages[4].content, "two\n");
    return textResponse("ordered");
  });
  t.after(() => server.close());

  const config = await makeConfig(t, server.url, { subagent: { delegateReads: false }, commandPolicy: { fileReads: "allow" } }, dir);
  const events = [];
  const agent = createAgent({ config, onEvent: (e) => events.push(e) });
  assert.equal(await agent.run("edit with reads around it"), "ordered");

  // Each call is its own group here (lone read, write, read, command, read),
  // so everything runs sequentially in the model's requested order.
  const top = events.filter((e) => e.agentDepth === undefined && (e.type === "tool_call" || e.type === "tool_result"));
  assert.deepEqual(
    top.map((e) => `${e.type}:${e.id}:${e.parallel}`),
    [
      "tool_call:c1:false",
      "tool_result:c1:false",
      "tool_call:c2:false",
      "tool_result:c2:false",
      "tool_call:c3:false",
      "tool_result:c3:false",
      "tool_call:c4:false",
      "tool_result:c4:false",
      "tool_call:c5:false",
      "tool_result:c5:false",
    ],
  );
});

test("parallelToolCalls: false in config forces fully sequential execution", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "a.txt"), "A\n", "utf8");
  await fs.writeFile(path.join(dir, "b.txt"), "B\n", "utf8");
  const server = await startMockLlm((body, index) => {
    if (index === 0) {
      return toolCallsResponse([
        { id: "c1", name: "read_file", arguments: { path: "a.txt" } },
        { id: "c2", name: "read_file", arguments: { path: "b.txt" } },
      ]);
    }
    return textResponse("serial done");
  });
  t.after(() => server.close());

  const config = await makeConfig(t, server.url, { parallelToolCalls: false }, dir);
  assert.equal(config.parallelToolCalls, false);
  const events = [];
  const agent = createAgent({ config, onEvent: (e) => events.push(e) });
  assert.equal(await agent.run("read both"), "serial done");
  const top = events.filter((e) => e.agentDepth === undefined && (e.type === "tool_call" || e.type === "tool_result"));
  assert.deepEqual(
    top.map((e) => `${e.type}:${e.id}:${e.parallel}`),
    ["tool_call:c1:false", "tool_result:c1:false", "tool_call:c2:false", "tool_result:c2:false"],
  );
});

// ---------------------------------------------------------------------------
// Subagent configuration, parallelism, and context management
// ---------------------------------------------------------------------------

test("subagent.enabled: false removes the delegation tool and disables runSubagent", async (t) => {
  const server = await startMockLlm(() => textResponse("ok"));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { subagent: { enabled: false } });
  assert.equal(config.subagent.enabled, false);

  const agent = createAgent({ config });
  assert.deepEqual(
    agent.tools.map((tool) => tool.name),
    ["read_file", "create_or_edit_file", "delete_path", "search", "list_files", "execute_command", "update_todos", "manage_process", "update_task_status"],
  );
  await agent.run("hello");
  assert.deepEqual(
    server.requests[0].body.tools.map((tool) => tool.function.name).sort(),
    ["create_or_edit_file", "delete_path", "execute_command", "list_files", "manage_process", "read_file", "search", "update_task_status", "update_todos"],
  );
  await assert.rejects(() => agent.runSubagent("task", 1), /Subagents are disabled/);
  await assert.rejects(() => agent.runSubagents(["a"], 1), /Subagents are disabled/);
});

test("subagent.enabled defaults to true and the tool is exposed", async (t) => {
  const server = await startMockLlm(() => textResponse("ok"));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url);
  assert.equal(config.subagent.enabled, true);
  assert.equal(config.subagent.maxConcurrency, 4);
  assert.equal(config.subagent.contextLimit, config.contextLimit);
  assert.equal(config.subagent.maxReportChars, 4000);
  const agent = createAgent({ config });
  assert.ok(agent.tools.some((tool) => tool.name === "delegate_to_subagent"));
});

test("delegate_to_subagent tasks fan-out runs subagents in parallel and caps concurrency", async (t) => {
  const dir = await makeTempDir(t);
  let active = 0;
  let peak = 0;
  const server = await startMockLlm(async (body) => {
    const userMessage = body.messages.find((m) => m.role === "user")?.content ?? "";
    const match = /^FANOUT (\d+)/.exec(userMessage);
    if (match) {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 60));
      active -= 1;
      return textResponse(`report ${match[1]}`);
    }
    const toolMessages = body.messages.filter((m) => m.role === "tool");
    if (toolMessages.length === 0) {
      return toolCallsResponse([
        {
          id: "fan1",
          name: "delegate_to_subagent",
          arguments: { tasks: ["FANOUT 1", "FANOUT 2", "FANOUT 3", "FANOUT 4", "FANOUT 5"] },
        },
      ]);
    }
    const output = toolMessages[0].content;
    assert.match(output, /## Subagent 1\/5 \(ok\)/);
    assert.match(output, /## Subagent 5\/5 \(ok\)/);
    assert.match(output, /report 1/);
    assert.match(output, /report 5/);
    return textResponse("fanout done");
  });
  t.after(() => server.close());

  // 5 tasks, concurrency limit 2 => at most 2 subagents active at once.
  const config = await makeConfig(t, server.url, { subagent: { maxConcurrency: 2, maxSteps: 3 } }, dir);
  const events = [];
  const agent = createAgent({ config, onEvent: (e) => events.push(e) });
  assert.equal(await agent.run("fan out"), "fanout done");
  assert.equal(peak, 2, "concurrency limit should cap parallel subagents at 2");
  assert.equal(events.filter((e) => e.type === "subagent_start" && e.depth === 1).length, 5);
  assert.equal(events.filter((e) => e.type === "subagent_end" && e.depth === 1 && e.ok).length, 5);
});

test("delegate_to_subagent tasks with parallel:false runs one after another", async (t) => {
  const dir = await makeTempDir(t);
  let active = 0;
  let peak = 0;
  const order = [];
  const server = await startMockLlm(async (body) => {
    const userMessage = body.messages.find((m) => m.role === "user")?.content ?? "";
    if (userMessage.startsWith("SEQ ")) {
      active += 1;
      peak = Math.max(peak, active);
      order.push(userMessage);
      await new Promise((resolve) => setTimeout(resolve, 30));
      active -= 1;
      return textResponse(`done ${userMessage}`);
    }
    const toolMessages = body.messages.filter((m) => m.role === "tool");
    if (toolMessages.length === 0) {
      return toolCallsResponse([
        {
          id: "seq1",
          name: "delegate_to_subagent",
          arguments: { tasks: ["SEQ A", "SEQ B", "SEQ C"], parallel: false },
        },
      ]);
    }
    assert.match(toolMessages[0].content, /done SEQ A[\s\S]*done SEQ B[\s\S]*done SEQ C/);
    return textResponse("seq done");
  });
  t.after(() => server.close());

  const config = await makeConfig(t, server.url, { subagent: { maxConcurrency: 4, maxSteps: 3 } }, dir);
  const agent = createAgent({ config });
  assert.equal(await agent.run("sequential fanout"), "seq done");
  assert.equal(peak, 1, "parallel:false must not overlap subagents");
  assert.deepEqual(order, ["SEQ A", "SEQ B", "SEQ C"]);
});

test("one failing subagent in a fan-out does not discard the others' reports", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm((body) => {
    const userMessage = body.messages.find((m) => m.role === "user")?.content ?? "";
    if (userMessage === "BAD TASK") {
      return { status: 400, body: { error: "bad task" } };
    }
    if (userMessage === "GOOD TASK") {
      return textResponse("good report");
    }
    const toolMessages = body.messages.filter((m) => m.role === "tool");
    if (toolMessages.length === 0) {
      return toolCallsResponse([
        { id: "f1", name: "delegate_to_subagent", arguments: { tasks: ["GOOD TASK", "BAD TASK"] } },
      ]);
    }
    const output = toolMessages[0].content;
    assert.match(output, /## Subagent 1\/2 \(ok\)[\s\S]*good report/);
    assert.match(output, /## Subagent 2\/2 \(failed: LLM endpoint .* HTTP 400/);
    return textResponse("mixed done");
  });
  t.after(() => server.close());

  const config = await makeConfig(t, server.url, { subagent: { maxConcurrency: 2, maxSteps: 3 } }, dir);
  const agent = createAgent({ config });
  assert.equal(await agent.run("mixed fanout"), "mixed done");
});

test("subagent context management: separate contextLimit and instructions, overflow fails without trimming", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "main.md"), "MAIN INSTRUCTIONS", "utf8");
  await fs.writeFile(path.join(dir, "sub.md"), "SUBAGENT INSTRUCTIONS", "utf8");
  await fs.writeFile(path.join(dir, "big.txt"), "z".repeat(20_000), "utf8");

  const server = await startMockLlm((body) => {
    const userMessage = body.messages.find((m) => m.role === "user")?.content ?? "";
    if (userMessage === "READ BIG") {
      if (!body.messages.some((m) => m.role === "tool")) {
        return toolCallsResponse([{ id: "s1", name: "read_file", arguments: { path: "big.txt" } }]);
      }
      return textResponse("sub report: done");
    }
    const toolMessages = body.messages.filter((m) => m.role === "tool");
    if (toolMessages.length === 0) {
      return toolCallsResponse([
        { id: "m1", name: "delegate_to_subagent", arguments: { task: "READ BIG" } },
        { id: "m2", name: "delegate_to_subagent", arguments: { task: "READ BIG" } },
      ]);
    }
    return textResponse("main done");
  });
  t.after(() => server.close());

  const config = await resolveConfig(
    {
      instructions: ["main.md"],
      projectMap: { enabled: false },
      cache: { enabled: false },
      llm: { url: server.url, model: "m", stream: false },
      workspace: dir,
      contextLimit: 10_000,
      subagent: {
        instructions: ["sub.md"],
        contextLimit: 1200,
        maxConcurrency: 2,
        maxSteps: 3,
        maxReportChars: 500,
        delegateReads: false,
      },
    },
    { baseDir: dir },
  );
  assert.equal(config.subagent.contextLimit, 1200);
  assert.equal(config.subagent.instructions[0].path, "sub.md");
  assert.equal(config.subagent.instructionsText, "SUBAGENT INSTRUCTIONS");

  const events = [];
  assert.equal(await createAgent({ config, onEvent: (e) => events.push(e) }).run("go"), "main done");

  // Subagent requests use their own instructions and their own context limit.
  const subRequests = server.requests.filter(
    (r) => (r.body.messages.find((m) => m.role === "user")?.content ?? "") === "READ BIG",
  );
  assert.ok(subRequests.length >= 2);
  for (const request of subRequests) {
    assert.equal(request.body.messages[0].role, "system");
    assert.match(request.body.messages[0].content, /^SUBAGENT INSTRUCTIONS\n\nHost OS:/);
  }
  assert.ok(!events.some((e) => e.type === "context_trimmed"), "subagent history must not be trimmed");
  // The parent's own context is untouched by the subagent's big tool result.
  assert.ok(!events.some((e) => e.type === "context_trimmed" && e.agentDepth === undefined));

  // Main agent request still uses main instructions and receives the
  // subagent reports without the subagent's large tool output.
  const mainRequests = server.requests.filter(
    (r) => (r.body.messages.find((m) => m.role === "user")?.content ?? "") === "go",
  );
  const mainRequest = mainRequests.at(-1);
  assert.match(mainRequest.body.messages[0].content, /^MAIN INSTRUCTIONS\n\nHost OS:/);
  const parentToolMessages = mainRequest.body.messages.filter((m) => m.role === "tool");
  assert.equal(parentToolMessages.length, 2);
  for (const message of parentToolMessages) {
    assert.match(message.content, /exceeds contextLimit.*No content was pruned or sent/);
  }
});

test("subagent reports are returned in full even above maxReportChars", async (t) => {
  const dir = await makeTempDir(t);
  const longReport = "R".repeat(3000);
  const server = await startMockLlm((body) => {
    const userMessage = body.messages.find((m) => m.role === "user")?.content ?? "";
    if (userMessage === "SUB") {
      return textResponse(longReport);
    }
    const toolMessages = body.messages.filter((m) => m.role === "tool");
    if (toolMessages.length === 0) {
      return toolCallsResponse([{ id: "c1", name: "delegate_to_subagent", arguments: { task: "SUB" } }]);
    }
    const output = toolMessages[0].content;
    assert.equal(output, longReport);
    return textResponse("capped");
  });
  t.after(() => server.close());

  const config = await makeConfig(t, server.url, { subagent: { maxSteps: 3, maxReportChars: 500 } }, dir);
  assert.equal(await createAgent({ config }).run("go"), "capped");
});

test("subagents inherit top-level instructions and contextLimit when not overridden", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "main.md"), "SHARED INSTRUCTIONS", "utf8");
  const server = await startMockLlm((body) => {
    const userMessage = body.messages.find((m) => m.role === "user")?.content ?? "";
    if (userMessage === "SUB") {
      return textResponse("sub ok");
    }
    const toolMessages = body.messages.filter((m) => m.role === "tool");
    if (toolMessages.length === 0) {
      return toolCallsResponse([{ id: "c1", name: "delegate_to_subagent", arguments: { task: "SUB" } }]);
    }
    return textResponse("main ok");
  });
  t.after(() => server.close());

  const config = await resolveConfig(
    {
      instructions: ["main.md"],
      projectMap: { enabled: false },
      cache: { enabled: false },
      llm: { url: server.url, model: "m", stream: false },
      workspace: dir,
      contextLimit: 4321,
    },
    { baseDir: dir },
  );
  assert.equal(config.subagent.contextLimit, 4321);
  assert.equal(config.subagent.instructionsText, "SHARED INSTRUCTIONS");
  const agent = createAgent({ config });
  assert.equal(await agent.run("go"), "main ok");
  const subRequest = server.requests.find(
    (r) => (r.body.messages.find((m) => m.role === "user")?.content ?? "") === "SUB",
  );
  assert.match(subRequest.body.messages[0].content, /^SHARED INSTRUCTIONS\n\nHost OS:/);
});

test("delegate_to_subagent validates task/tasks arguments", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm((body, index) => {
    if (index === 0) {
      return toolCallsResponse([
        { id: "v1", name: "delegate_to_subagent", arguments: {} },
        { id: "v2", name: "delegate_to_subagent", arguments: { task: "a", tasks: ["b"] } },
        { id: "v3", name: "delegate_to_subagent", arguments: { tasks: [] } },
        { id: "v4", name: "delegate_to_subagent", arguments: { tasks: ["ok", ""] } },
        { id: "v5", name: "delegate_to_subagent", arguments: { tasks: ["a", "b", "c", "d", "e", "f", "g", "h", "i"] } },
      ]);
    }
    const outputs = body.messages.filter((m) => m.role === "tool").map((m) => m.content);
    assert.match(outputs[0], /Invalid task/);
    assert.match(outputs[1], /not both/);
    assert.match(outputs[2], /at least one task/);
    assert.match(outputs[3], /tasks\[1\]/);
    assert.match(outputs[4], /Too many tasks: 9 given, maximum 8/);
    return textResponse("validated");
  });
  t.after(() => server.close());

  const config = await makeConfig(t, server.url, { subagent: { maxConcurrency: 2 } }, dir);
  assert.equal(await createAgent({ config }).run("validate"), "validated");
  // Validation failures never started a subagent request.
  assert.equal(server.requests.length, 2);
});

// ---------------------------------------------------------------------------
// Subagent progress events
// ---------------------------------------------------------------------------

test("subagent events carry ids, progress, running count, and durations in order", async (t) => {
  const dir = await makeTempDir(t);
  let releaseFirst;
  const firstStarted = new Promise((resolve) => (releaseFirst = resolve));
  let startedCount = 0;
  const server = await startMockLlm(async (body) => {
    const userMessage = body.messages.find((m) => m.role === "user")?.content ?? "";
    if (userMessage.startsWith("IDTASK")) {
      startedCount += 1;
      if (startedCount === 2) releaseFirst();
      await Promise.race([firstStarted, new Promise((resolve) => setTimeout(resolve, 1500))]);
      return textResponse(`report ${userMessage}`);
    }
    const tools = body.messages.filter((m) => m.role === "tool");
    if (tools.length === 0) {
      return toolCallsResponse([
        { id: "f1", name: "delegate_to_subagent", arguments: { tasks: ["IDTASK one", "IDTASK two", "IDTASK three"] } },
      ]);
    }
    return textResponse("done");
  });
  t.after(() => server.close());

  const config = await makeConfig(t, server.url, { subagent: { maxConcurrency: 2, maxSteps: 3 } }, dir);
  const events = [];
  const agent = createAgent({ config, onEvent: (e) => events.push(e) });
  assert.equal(await agent.run("go"), "done");

  const starts = events.filter((e) => e.type === "subagent_start");
  const queued = events.filter((e) => e.type === "subagent_queued");
  const ends = events.filter((e) => e.type === "subagent_end");
  assert.equal(starts.length, 3);
  assert.equal(ends.length, 3);
  assert.equal(queued.length, 1, "the third task waits for a slot");
  assert.equal(queued[0].subagentId, "sub-3");
  assert.equal(queued[0].index, 3);
  assert.equal(queued[0].total, 3);
  assert.equal(queued[0].maxConcurrency, 2);
  assert.deepEqual(
    starts.map((e) => [e.subagentId, e.index, e.total, e.task]),
    [
      ["sub-1", 1, 3, "IDTASK one"],
      ["sub-2", 2, 3, "IDTASK two"],
      ["sub-3", 3, 3, "IDTASK three"],
    ],
  );
  // First two start immediately; the third starts after one finishes.
  assert.equal(starts[0].running, 1);
  assert.equal(starts[1].running, 2);
  assert.equal(starts[2].running, 2);
  const firstEnd = events.findIndex((e) => e.type === "subagent_end");
  const thirdStart = events.findIndex((e) => e.type === "subagent_start" && e.subagentId === "sub-3");
  assert.ok(firstEnd < thirdStart, "third subagent starts only after a slot frees up");
  for (const end of ends) {
    assert.equal(end.ok, true);
    assert.ok(Number.isFinite(end.durationMs) && end.durationMs >= 0);
    assert.equal(typeof end.task, "string");
    assert.ok(end.reportChars > 0);
  }
  assert.deepEqual(ends.map((e) => e.subagentId).sort(), ["sub-1", "sub-2", "sub-3"]);

  // Events emitted from inside a subagent are tagged with its id.
  const inner = events.find((e) => e.type === "llm_request" && e.agentDepth === 1);
  assert.ok(inner);
  assert.match(inner.subagentId, /^sub-[123]$/);
});

test("sequential tasks (parallel:false) emit start/end back-to-back with no queuing", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm((body) => {
    const userMessage = body.messages.find((m) => m.role === "user")?.content ?? "";
    if (userMessage.startsWith("SEQTASK")) return textResponse(`r ${userMessage}`);
    const tools = body.messages.filter((m) => m.role === "tool");
    if (tools.length === 0) {
      return toolCallsResponse([
        {
          id: "f1",
          name: "delegate_to_subagent",
          arguments: { tasks: ["SEQTASK a", "SEQTASK b"], parallel: false },
        },
      ]);
    }
    return textResponse("done");
  });
  t.after(() => server.close());

  const config = await makeConfig(t, server.url, { subagent: { maxConcurrency: 4, maxSteps: 3 } }, dir);
  const events = [];
  assert.equal(await createAgent({ config, onEvent: (e) => events.push(e) }).run("go"), "done");
  const lifecycle = events
    .filter((e) => ["subagent_queued", "subagent_start", "subagent_end"].includes(e.type) && e.agentDepth === undefined)
    .map((e) => `${e.type}:${e.subagentId}`);
  assert.deepEqual(lifecycle, ["subagent_start:sub-1", "subagent_end:sub-1", "subagent_start:sub-2", "subagent_end:sub-2"]);
});

test("agent appends loop-guard notes to tool results: shell file reads and identical repeated calls", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "app.py"), "def main():\n    return 1\n", "utf8");
  const steps = [
    toolCallsResponse([{ id: "c1", name: "execute_command", arguments: { command: "cat app.py" } }]),
    toolCallsResponse([{ id: "c2", name: "execute_command", arguments: { command: "head -n 1 app.py" } }]),
    toolCallsResponse([{ id: "c3", name: "execute_command", arguments: { command: "cat app.py" } }]),
    toolCallsResponse([{ id: "c4", name: "search", arguments: { pattern: "nothing_here" } }]),
    toolCallsResponse([{ id: "c5", name: "search", arguments: { pattern: "nothing_here" } }]),
    toolCallsResponse([{ id: "c6", name: "search", arguments: { pattern: "nothing_here" } }]),
  ];
  let requests = [];
  const server = await startMockLlm((body, index) => {
    requests.push(body);
    return index < steps.length ? steps[index] : textResponse("done");
  });
  t.after(() => server.close());

  // fileReads "allow": the loop guard alone handles shell reads here.
  const config = await makeConfig(t, server.url, { subagent: { enabled: false }, commandPolicy: { fileReads: "allow" } }, dir);
  const events = [];
  const agent = createAgent({ config, onEvent: (e) => events.push(e) });
  assert.equal(await agent.run("look"), "done");

  const toolMessages = agent.messages.filter((m) => m.role === "tool").map((m) => m.content);
  // 1st and 2nd shell reads: the real output, then a hint.
  assert.match(toolMessages[0], /^exit_code: 0\nstdout:\ndef main\(\):\n {4}return 1\n\n\n\[hint: reading files via cat wastes steps and loses line addressing\. read_file with `path`, `offset` and `limit` returns exactly those lines verbatim and untruncated\.\]$/);
  assert.match(toolMessages[1], /\[hint: reading files via head/);
  // 3rd read of the same file: explicit warning.
  assert.match(toolMessages[2], /\[loop guard: app\.py has now been read 3 times through shell commands \(cat\)[^\]]*Stop paging through it this way/);
  // Identical consecutive searches with identical results: the second is flagged.
  assert.ok(!toolMessages[3].includes("[loop guard"));
  assert.match(toolMessages[4], /\[loop guard: this is call #2 of search/);
  assert.match(toolMessages[5], /\[loop guard: this is call #3 of search with identical arguments in this run, and the result is identical to the previous 2/);
  // The model sees the notes in its next request.
  const lastRequest = requests.at(-1);
  assert.ok(lastRequest.messages.some((m) => m.role === "tool" && /loop guard: this is call #3 of search/.test(m.content)));
  // Events let the CLI show what happened.
  const guard = events.filter((e) => e.type === "loop_guard");
  assert.deepEqual(guard.map((e) => e.name), ["execute_command", "execute_command", "execute_command", "search", "search"]);
  assert.equal(guard.at(-1).step, 6);

  // The ledger is per run: a new run starts counting afresh.
  requests = [];
  assert.equal(await agent.run("again"), "done");
  const secondRun = agent.messages.filter((m) => m.role === "tool").map((m) => m.content).slice(6);
  assert.ok(secondRun.every((content) => !content.includes("[loop guard")), secondRun.join("\n---\n"));
});

test("tools under approval: \"ask\" wait for the approve handler; declined calls never run and the model is told not to retry", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "old.txt"), "old", "utf8");
  await fs.writeFile(path.join(dir, "keep.txt"), "keep", "utf8");
  let calls = 0;
  const server = await startMockLlm(() => {
    calls += 1;
    if (calls === 1) {
      return toolCallsResponse([
        { id: "d1", name: "delete_path", arguments: { path: "old.txt" } },
        { id: "d2", name: "delete_path", arguments: { path: "keep.txt" } },
        { id: "e1", name: "execute_command", arguments: { command: "echo ran" } },
      ]);
    }
    return textResponse("done");
  });
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { approval: { execute_command: "ask" } }, dir);
  const asked = [];
  const events = [];
  const agent = createAgent({
    config,
    onEvent: (event) => events.push(event),
    approve: async (request) => {
      asked.push(request);
      return request.arguments.path === "old.txt";
    },
  });
  assert.equal(agent.requiresApproval("delete_path"), true);
  assert.equal(agent.requiresApproval("execute_command"), true);
  assert.equal(agent.requiresApproval("read_file"), false);
  assert.equal(await agent.run("clean up"), "done");

  assert.deepEqual(
    asked.map((r) => [r.name, r.summary, r.agentDepth]),
    [["delete_path", "old.txt", 0], ["delete_path", "keep.txt", 0], ["execute_command", "echo ran", 0]],
  );
  await assert.rejects(() => fs.access(path.join(dir, "old.txt")), "approved delete ran");
  assert.equal(await fs.readFile(path.join(dir, "keep.txt"), "utf8"), "keep", "declined delete did not run");

  const toolMessages = server.requests[1].body.messages.filter((m) => m.role === "tool");
  assert.equal(toolMessages[0].content, "Deleted file old.txt (3 B).");
  assert.equal(
    toolMessages[1].content,
    "Error: The user declined delete_path (keep.txt). Do not retry the same call. Explain what you intended to do and why, then ask the user how to proceed or continue without it.",
  );
  assert.match(toolMessages[2].content, /^Error: The user declined execute_command \(echo ran\)\./);

  const requests = events.filter((e) => e.type === "approval_request");
  const results = events.filter((e) => e.type === "approval_result");
  assert.deepEqual(requests.map((e) => e.id), ["d1", "d2", "e1"]);
  assert.deepEqual(results.map((e) => [e.id, e.approved]), [["d1", true], ["d2", false], ["e1", false]]);
  assert.ok(events.filter((e) => e.type === "tool_result").every((e) => e.parallel === false), "approval-gated calls run one at a time");
});

test("without an approve handler, calls that need approval are refused with an explanation; approval: never skips the prompt", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "old.txt"), "old", "utf8");
  const server = await startMockLlm((body) =>
    body.messages.some((m) => m.role === "tool")
      ? textResponse("done")
      : toolCallsResponse([{ id: "d1", name: "delete_path", arguments: { path: "old.txt" } }]),
  );
  t.after(() => server.close());

  const strict = createAgent({ config: await makeConfig(t, server.url, {}, dir) });
  assert.equal(await strict.run("delete old.txt"), "done");
  assert.equal(await fs.readFile(path.join(dir, "old.txt"), "utf8"), "old");
  assert.equal(
    server.requests[1].body.messages.find((m) => m.role === "tool").content,
    "Error: delete_path (old.txt) needs the user's approval before it runs, but nobody could be asked (this run has no approval handler). " +
      "Do not retry it. Tell the user exactly what you wanted to do so they can approve it in an interactive run, allow it with --yes, or set approval.delete_path to \"never\".",
  );

  const open = createAgent({ config: await makeConfig(t, server.url, { approval: { delete_path: "never" } }, dir), approve: () => assert.fail("must not ask") });
  assert.equal(open.requiresApproval("delete_path"), false);
  assert.equal(await open.run("delete old.txt"), "done");
  await assert.rejects(() => fs.access(path.join(dir, "old.txt")));
});

test("approval requests from subagents reach the root handler tagged with the subagent id", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "tmp.log"), "x", "utf8");
  const server = await startMockLlm((body) => {
    const user = body.messages.find((m) => m.role === "user")?.content ?? "";
    const done = body.messages.some((m) => m.role === "tool");
    if (user.includes("SUB:")) {
      return done ? textResponse(`sub result: ${body.messages.find((m) => m.role === "tool").content}`) : toolCallsResponse([{ id: "s1", name: "delete_path", arguments: { path: "tmp.log" } }]);
    }
    return done ? textResponse("main done") : toolCallsResponse([{ id: "m1", name: "delegate_to_subagent", arguments: { task: "SUB: remove tmp.log" } }]);
  });
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { subagent: { maxDepth: 2, maxSteps: 4, delegateReads: false } }, dir);
  const asked = [];
  const agent = createAgent({
    config,
    approve: (request) => {
      asked.push(request);
      return true;
    },
  });
  assert.equal(await agent.run("tidy"), "main done");
  assert.equal(asked.length, 1);
  assert.equal(asked[0].name, "delete_path");
  assert.equal(asked[0].subagentId, "sub-1");
  assert.equal(asked[0].agentDepth, 1);
  await assert.rejects(() => fs.access(path.join(dir, "tmp.log")));
});

test("project map: pinned after the instructions, rebuilt from disk on every run, dropped by reset() and failed first runs", async (t) => {
  const dir = await makeTempDir(t);
  await fs.mkdir(path.join(dir, "src"));
  await fs.writeFile(path.join(dir, "src/a.js"), "export {};\n", "utf8");
  await fs.writeFile(path.join(dir, "rules.md"), "RULES", "utf8");
  let fail = false;
  const server = await startMockLlm((body) => {
    if (fail) return { status: 500, body: { error: { message: "boom" } } };
    const user = body.messages.filter((m) => m.role === "user").at(-1).content;
    if (user === "create") {
      const tools = body.messages.filter((m) => m.role === "tool");
      if (tools.length === 0) return toolCallsResponse([{ id: "w1", name: "create_or_edit_file", arguments: { path: "src/b.js", content: "export {};\n" } }]);
    }
    return textResponse(`ok: ${user}`);
  });
  t.after(() => server.close());

  const config = await makeConfig(t, server.url, { instructions: ["rules.md"], projectMap: { enabled: true, maxTokens: 500 } }, dir);
  const events = [];
  const agent = createAgent({ config, onEvent: (e) => events.push(e) });
  assert.equal(agent.projectMap, null);

  assert.equal(await agent.run("first"), "ok: first");
  const first = server.requests[0].body.messages;
  assert.equal(first[0].role, "system");
  assert.match(first[0].content, /^RULES\n\n\[project map — a snapshot of the workspace/);
  assert.match(first[0].content, /Instruction files in effect: rules\.md/);
  assert.match(first[0].content, /src\/\n  a\.js/);
  assert.doesNotMatch(first[0].content, /b\.js/);
  assert.equal(first[1].role, "user");
  assert.equal(first[1].content, "first");
  assert.ok(agent.projectMap.tokens <= 500);
  let mapEvents = events.filter((e) => e.type === "project_map");
  assert.equal(mapEvents.length, 1);
  assert.equal(mapEvents[0].ok, true);
  assert.equal(mapEvents[0].changed, true);
  assert.equal(mapEvents[0].files, 2);

  // Second run: the file created by the model shows up; the pinned message is
  // replaced in place (still exactly one map, right after the instructions).
  assert.equal(await agent.run("create"), "ok: create");
  assert.equal(await agent.run("third"), "ok: third");
  const third = server.requests.at(-1).body.messages;
  assert.equal(third.filter((m) => m.role === "system" && m.content.includes("[project map")).length, 1);
  assert.match(third[0].content, /src\/\n  a\.js\n  b\.js/);
  assert.equal(third.filter((m) => m.role === "user").length, 3, "history is kept across runs");
  mapEvents = events.filter((e) => e.type === "project_map");
  assert.deepEqual(mapEvents.map((e) => e.changed), [true, false, true]);

  // reset() drops the map; a failed first run rolls it back too.
  agent.reset();
  assert.equal(agent.projectMap, null);
  fail = true;
  await assert.rejects(() => agent.run("fails"), LlmError);
  assert.deepEqual(agent.messages, []);
  assert.equal(agent.projectMap, null);
  fail = false;
  assert.equal(await agent.run("again"), "ok: again");
  const again = server.requests.at(-1).body.messages;
  assert.equal(again[0].role, "system");
  assert.match(again[0].content, /\[project map/);
  assert.equal(again.filter((m) => m.role === "user").length, 1);

  // Disabled: no system message, no event. Nested agents never pin a map.
  const offConfig = await makeConfig(t, server.url, {}, dir);
  const offEvents = [];
  const off = createAgent({ config: offConfig, onEvent: (e) => offEvents.push(e) });
  await off.run("plain");
  assert.ok(server.requests.at(-1).body.messages.every((m) => !String(m.content).startsWith("[project map")));
  assert.equal(offEvents.filter((e) => e.type === "project_map").length, 0);
  const nested = createAgent({ config, depth: 1, onEvent: (e) => offEvents.push(e) });
  await nested.run("sub");
  assert.ok(server.requests.at(-1).body.messages.every((m) => !String(m.content).startsWith("[project map")));
});

test("session-scoped reads return requested lines even when read earlier", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "notes.txt"), "line one\nline two\n");
  const server = await startMockLlm((body) => {
    const lastUser = body.messages.findLastIndex((m) => m.role === "user");
    const tools = body.messages.slice(lastUser).filter((m) => m.role === "tool");
    return tools.length ? textResponse(tools[0].content) : toolCallsResponse([{ id: `c-${lastUser}`, name: "read_file", arguments: { path: "notes.txt", offset: 1, limit: 2 } }]);
  });
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { subagent: { delegateReads: false } }, dir);
  const agent = createAgent({ config });
  assert.equal(await agent.run("one"), "line one\nline two");
  assert.match(await agent.run("two"), /^line one\nline two\n\n\[read_file: requested lines were returned earlier/);
  agent.reset();
  assert.equal(await agent.run("three"), "line one\nline two");
});

test("permissions: deny refuses without running (and hides paths from map/list/search), ask routes to the approve handler with the rule, allow skips the per-tool approval", async (t) => {
  const dir = await makeTempDir(t);
  await fs.mkdir(path.join(dir, "src"));
  await fs.mkdir(path.join(dir, "secrets"));
  await fs.mkdir(path.join(dir, "deploy/config/prod"), { recursive: true });
  await fs.writeFile(path.join(dir, ".env"), "SECRET=1\n", "utf8");
  await fs.writeFile(path.join(dir, "secrets/key.pem"), "KEY\n", "utf8");
  await fs.writeFile(path.join(dir, "deploy/config/prod/app.yml"), "prod: true\n", "utf8");
  await fs.writeFile(path.join(dir, "src/index.js"), "export const SECRET = 1;\n", "utf8");
  await fs.writeFile(path.join(dir, "README.md"), "SECRET docs\n", "utf8");
  let calls = 0;
  const server = await startMockLlm(() => {
    calls += 1;
    if (calls === 1) {
      return toolCallsResponse([
        { id: "r1", name: "read_file", arguments: { path: ".env" } },
        { id: "r2", name: "read_file", arguments: { path: "secrets/key.pem", offset: 1, limit: 1 } },
        { id: "r3", name: "read_file", arguments: { path: "README.md" } },
        { id: "l1", name: "list_files", arguments: { depth: 4 } },
        { id: "l2", name: "list_files", arguments: { path: "secrets" } },
        { id: "s1", name: "search", arguments: { pattern: "SECRET" } },
        { id: "s2", name: "search", arguments: { path: "deploy/config/prod", pattern: "prod" } },
      ]);
    }
    if (calls === 2) {
      return toolCallsResponse([
        { id: "w1", name: "create_or_edit_file", arguments: { path: "src/new.js", content: "ok\n" } },
        { id: "w2", name: "create_or_edit_file", arguments: { path: "deploy/config/prod/app.yml", content: "hacked\n" } },
        { id: "w3", name: "create_or_edit_file", arguments: { path: "notes.md", content: "asked\n" } },
        { id: "c1", name: "execute_command", arguments: { command: "echo npm run test" } },
        { id: "c2", name: "execute_command", arguments: { command: "echo git commit -m x" } },
        { id: "c3", name: "execute_command", arguments: { command: "cd src && git push origin main" } },
        { id: "c4", name: "execute_command", arguments: { command: "cat .env" } },
      ]);
    }
    return textResponse("done");
  });
  t.after(() => server.close());

  const config = await makeConfig(
    t,
    server.url,
    {
      subagent: { delegateReads: false },
      approval: { create_or_edit_file: "ask", execute_command: "never" },
      commandPolicy: { fileReads: "allow" },
      projectMap: { enabled: true },
      permissions: {
        allow: ["Bash(echo npm run test *)", "Edit(src/**)"],
        ask: ["Bash(echo git commit *)"],
        deny: ["Read(.env)", "Read(./secrets/**)", "Read(./deploy/config/prod/**)", "Edit(./deploy/config/prod/**)", "Bash(git push *)"],
      },
    },
    dir,
  );
  const asked = [];
  const events = [];
  const agent = createAgent({
    config,
    onEvent: (e) => events.push(e),
    approve: async (request) => {
      asked.push(request);
      return request.name === "execute_command";
    },
  });
  assert.equal(agent.permissions.count, 8);
  assert.equal(await agent.run("go"), "done");

  // Pinned map: denied paths are absent.
  const map = server.requests[0].body.messages.find((m) => m.role === "system" && m.content.startsWith("[project map")).content;
  assert.doesNotMatch(map, /\.env|secrets|prod/);
  assert.match(map, /deploy\/\n  config\/\n/);
  assert.match(map, /src\/\n  index\.js\nREADME\.md/);

  const results1 = Object.fromEntries(server.requests[1].body.messages.filter((m) => m.role === "tool").map((m) => [m.tool_call_id, m.content]));
  assert.equal(
    results1.r1,
    "Error: read_file (.env) is denied by the permissions configuration (rule Read(.env)). Do not retry it and do not try to reach the same target another way (another tool, a shell command, a copy): it is off-limits. Continue without it, or tell the user what you needed and why.",
  );
  assert.match(results1.r2, /^Error: read_file \(secrets\/key\.pem \(lines 1-1\)\) is denied by the permissions configuration \(rule Read\(\.\/secrets\/\*\*\)\)/);
  assert.equal(results1.r3, "SECRET docs\n");
  assert.doesNotMatch(results1.l1, /\.env|secrets|prod/);
  assert.match(results1.l1, /deploy\/\n  config\/\nsrc\/\n  index\.js/);
  assert.match(results1.l2, /^Error: list_files \(secrets\) is denied by the permissions configuration \(rule Read\(\.\/secrets\/\*\*\)\)/);
  assert.match(results1.s1, /README\.md:1/);
  assert.match(results1.s1, /src\/index\.js:1/);
  assert.doesNotMatch(results1.s1, /\.env|key\.pem/);
  assert.match(results1.s2, /^Error: search \(.*deploy\/config\/prod.*\) is denied by the permissions configuration \(rule Read\(\.\/deploy\/config\/prod\/\*\*\)\)/);

  const results2 = Object.fromEntries(server.requests[2].body.messages.filter((m) => m.role === "tool").map((m) => [m.tool_call_id, m.content]));
  assert.equal(results2.w1, "Created src/new.js (3 bytes).", "Edit(src/**) allow skips approval.create_or_edit_file: ask");
  assert.match(results2.w2, /^Error: create_or_edit_file \(deploy\/config\/prod\/app\.yml .*\) is denied by the permissions configuration \(rule Edit\(\.\/deploy\/config\/prod\/\*\*\)\)/);
  assert.match(results2.w3, /^Error: The user declined create_or_edit_file \(notes\.md/, "unmatched edits still follow approval.create_or_edit_file");
  assert.match(results2.c1, /stdout:\nnpm run test/);
  assert.match(results2.c2, /stdout:\ngit commit -m x/, "ask rule: approved by the handler");
  assert.match(results2.c3, /^Error: execute_command \(cd src && git push origin main\) is denied by the permissions configuration \(rule Bash\(git push \*\)\)/);
  assert.match(results2.c4, /^Error: execute_command \(cat \.env\) is denied by the permissions configuration \(rule Read\(\.env\)\)/);
  assert.equal(await fs.readFile(path.join(dir, "deploy/config/prod/app.yml"), "utf8"), "prod: true\n");
  await assert.rejects(() => fs.access(path.join(dir, "notes.md")));

  // Only two prompts: the ask rule (with its rule) and the per-tool approval.
  assert.deepEqual(asked.map((r) => [r.name, r.summary, r.rule ?? null]), [
    ["create_or_edit_file", "notes.md (write, 6 chars)", null],
    ["execute_command", "echo git commit -m x", "Bash(echo git commit *)"],
  ]);
  const denied = events.filter((e) => e.type === "permission_denied");
  assert.deepEqual(
    denied.map((e) => [e.name, e.rule, e.action, e.target]),
    [
      ["read_file", "Read(.env)", "Read", ".env"],
      ["read_file", "Read(./secrets/**)", "Read", "secrets/key.pem"],
      ["list_files", "Read(./secrets/**)", "Read", "secrets/"],
      ["search", "Read(./deploy/config/prod/**)", "Read", "deploy/config/prod/"],
      ["create_or_edit_file", "Edit(./deploy/config/prod/**)", "Edit", "deploy/config/prod/app.yml"],
      ["execute_command", "Bash(git push *)", "Bash", "git push origin main"],
      ["execute_command", "Read(.env)", "Read", ".env"],
    ],
  );
  const askEvents = events.filter((e) => e.type === "approval_request");
  assert.equal(askEvents.find((e) => e.name === "execute_command").rule, "Bash(echo git commit *)");
  assert.equal(events.find((e) => e.type === "approval_result" && e.name === "execute_command").rule, "Bash(echo git commit *)");
  // Tools an ask rule may route to the prompt run serially; read_file stays parallel.
  const toolCalls = events.filter((e) => e.type === "tool_call");
  assert.equal(toolCalls.find((e) => e.id === "r3").parallel, true);
  assert.equal(toolCalls.find((e) => e.id === "c1").parallel, false);
});

test("permissions: subagents inherit the rules; without an approve handler ask rules decline with the rule named", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, ".env"), "SECRET=1\n", "utf8");
  await fs.writeFile(path.join(dir, "a.txt"), "a\n", "utf8");
  const server = await startMockLlm((body) => {
    const user = body.messages.filter((m) => m.role === "user").at(-1)?.content ?? "";
    const tools = body.messages.filter((m) => m.role === "tool");
    if (user.includes("SUBAGENT TASK") || user.includes("read the env")) {
      if (tools.length === 0) {
        return toolCallsResponse([
          { id: "s1", name: "read_file", arguments: { path: ".env" } },
          { id: "s2", name: "execute_command", arguments: { command: "echo deploy now" } },
        ]);
      }
      return textResponse(`sub: ${tools.map((m) => m.content.slice(0, 90)).join(" | ")}`);
    }
    if (tools.length === 0) return toolCallsResponse([{ id: "d1", name: "delegate_to_subagent", arguments: { task: "read the env" } }]);
    return textResponse(tools[0].content);
  });
  t.after(() => server.close());
  const config = await makeConfig(
    t,
    server.url,
    { permissions: { deny: ["Read(.env)"], ask: ["Bash(echo deploy *)"] } },
    dir,
  );
  const agent = createAgent({ config });
  const answer = await agent.run("go");
  assert.match(answer, /sub: Error: read_file \(\.env\) is denied by the permissions configuration/);
  assert.match(answer, /Error: execute_command \(echo deploy now\) needs the user's approval before/);
  const subResult = server.requests.find((r) => r.body.messages.some((m) => m.role === "tool" && m.tool_call_id === "s2")).body.messages.find((m) => m.tool_call_id === "s2").content;
  assert.match(subResult, /nobody could be asked \(this run has no approval handler\)\. Do not retry it\. .* allow it with --yes, or change the permissions rule Bash\(echo deploy \*\)\.$/);
});

test("llm.temperature is sent with every request: top-level agent, task subagents and reader subagents", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "a.txt"), "alpha\n", "utf8");
  const server = await startMockLlm((body) => {
    if (!body.tools || body.tools.length === 0) return textResponse("reader report");
    const user = body.messages.filter((m) => m.role === "user").at(-1)?.content ?? "";
    const tools = body.messages.filter((m) => m.role === "tool");
    if (user.includes("SUBAGENT TASK")) {
      return tools.length === 0 ? toolCallsResponse([{ id: "s1", name: "read_file", arguments: { path: "a.txt" } }]) : textResponse("sub done");
    }
    if (tools.length === 0) {
      return toolCallsResponse([
        { id: "r1", name: "read_file", arguments: { path: "a.txt", purpose: "what is in it" } },
        { id: "d1", name: "delegate_to_subagent", arguments: { task: "look at a.txt" } },
      ]);
    }
    return textResponse("done");
  });
  t.after(() => server.close());

  const config = await makeConfig(t, server.url, { llm: { url: server.url, model: "mock-model", stream: false, temperature: 0.2 } }, dir);
  const agent = createAgent({ config });
  assert.equal(await agent.run("go"), "done");
  assert.ok(server.requests.length >= 4, `${server.requests.length} requests`);
  for (const request of server.requests) assert.equal(request.body.temperature, 0.2, JSON.stringify(request.body).slice(0, 120));

  // Unset: the field is absent so the server's default applies.
  server.requests.length = 0;
  const plain = createAgent({ config: await makeConfig(t, server.url, {}, dir) });
  assert.equal(await plain.run("go"), "done");
  for (const request of server.requests) assert.equal("temperature" in request.body, false);
});

test("strict chat templates accept instructions, map, reminder and resume in streaming and non-streaming requests", async (t) => {
  for (const stream of [false, true]) {
    const dir = await makeTempDir(t);
    await fs.writeFile(path.join(dir, "rules.md"), "PROJECT RULES");
    const server = await startMockLlm((body, index) => {
      const systems = body.messages.map((m, i) => m.role === "system" ? i : -1).filter((i) => i >= 0);
      if (systems.length > 1 || (systems.length === 1 && systems[0] !== 0)) {
        return { status: 500, body: { error: { message: "System message must be at the beginning" } } };
      }
      if (index === 0) return textResponse("I'll start by searching the project.");
      if (index === 1) return toolCallsResponse([{ id: "search1", name: "search", arguments: { pattern: "nonexistent" } }]);
      if (index === 2) return { status: 500, body: { error: "temporary failure" } };
      return textResponse("resumed");
    });
    t.after(() => server.close());
    const config = await makeConfig(t, server.url, { instructions: ["rules.md"], projectMap: { enabled: true }, llm: { url: server.url, model: "m", stream, maxRetries: 0 } }, dir);
    const agent = createAgent({ config });
    await assert.rejects(() => agent.run("find the missing text"), /temporary failure/);
    assert.equal(await agent.continueRun(), "resumed");
    assert.equal(server.requests.length, 4);
    const reminder = server.requests[1].body.messages;
    assert.match(reminder[0].content, /PROJECT RULES/);
    assert.match(reminder[0].content, /\[project map/);
    assert.match(reminder[0].content, /did not call any tool/);
    const resumed = server.requests[3].body.messages;
    assert.match(resumed[0].content, /previous run was interrupted or failed/);
    assert.equal(resumed.find((m) => m.role === "assistant" && m.tool_calls)?.tool_calls[0].id, "search1");
    assert.equal(resumed.find((m) => m.role === "tool")?.tool_call_id, "search1");
    assert.ok(!agent.messages.some((m) => m.role === "system" && /did not call any tool|previous run was interrupted/.test(m.content)));
  }
});

test("compaction submits every oversized source fragment in order without changing history", async (t) => {
  const server = await startMockLlm(() => textResponse("Brief summary."));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { contextLimit: 2000 });
  const agent = createAgent({ config });
  agent.importState({ version: 1, messages: [{ role: "user", content: "start task" }, { role: "assistant", content: "😀unfinished " + "x".repeat(20000) }], pendingNudge: true });
  const before = agent.exportState();
  const result = await agent.compactSummary();
  assert.equal(result.omitted, false);
  assert.equal(result.summary, "Brief summary.");
  const parts = server.requests.filter(({ body }) => body.messages[1].content.startsWith("Summarize part "));
  assert.ok(parts.length > 1);
  const reconstructed = parts.map(({ body }) => body.messages[1].content.split("\n\n").slice(1).join("\n\n")).join("");
  assert.equal(reconstructed, JSON.stringify(before.messages, null, 2));
  assert.ok(server.requests.every(({ body }) => !body.tools));
  assert.deepEqual(agent.exportState(), before);
});

test("compaction rejects empty or truncated summaries without changing history", async (t) => {
  let truncated = false;
  const server = await startMockLlm(() => truncated
    ? { body: { choices: [{ message: { role: "assistant", content: "incomplete" }, finish_reason: "length" }] } }
    : textResponse(""));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url);
  const agent = createAgent({ config });
  agent.importState({ version: 1, messages: [{ role: "user", content: "task" }], pendingNudge: false });
  const before = agent.exportState();
  await assert.rejects(() => agent.compactSummary(), /did not produce a complete/);
  truncated = true;
  await assert.rejects(() => agent.compactSummary(), /did not produce a complete/);
  assert.deepEqual(agent.exportState(), before);
});

test("compaction preserves every explicit user instruction, including middle turns, across repeated compactions", async (t) => {
  const server = await startMockLlm(() => textResponse("Suggested: update docs (not requested)."));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { contextLimit: 2000 });
  const agent = createAgent({ config });
  const original = ["Analyze the project", "The chatbot must answer varied user questions.\nDo not invent booking data.", "Use the specified LLM endpoint."];
  agent.importState({ messages: [
    { role: "user", content: original[0] }, { role: "assistant", content: "x".repeat(500) },
    { role: "user", content: original[1] }, { role: "assistant", content: "y".repeat(500) },
    { role: "user", content: original[2] }, { role: "assistant", content: "unfinished" },
    { role: "user", content: "Continue the interrupted work from where it stopped." },
  ], pendingNudge: true });
  const first = await agent.compactSummary();
  assert.equal(first.omitted, false);
  assert.deepEqual(first.goals.instructions, original);
  agent.importState({ messages: [
    { role: "user", content: "synthetic compacted context" },
    { role: "assistant", content: first.summary },
    { role: "user", content: "Do not change unrelated files." },
    { role: "assistant", content: "unfinished" },
  ], compactionGoals: first.goals, compactionReviewRequired: true, pendingNudge: true });
  const restored = createAgent({ config });
  restored.importState(agent.exportState());
  assert.equal(restored.compactionReviewRequired, true);
  await assert.rejects(() => restored.continueRun(), /Review the compacted handoff/);
  const second = await restored.compactSummary();
  assert.deepEqual(second.goals.instructions, [...original, "Do not change unrelated files."]);
});

test("compaction refuses oversized user instructions and old handoffs rather than losing the original task", async (t) => {
  const server = await startMockLlm(() => textResponse("summary"));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { contextLimit: 2000 });
  const agent = createAgent({ config });
  agent.importState({ messages: [{ role: "user", content: "a".repeat(20000) }], pendingNudge: false });
  await assert.rejects(() => agent.compactSummary(), /too large to preserve/);
  agent.importState({ messages: [{ role: "user", content: "[Conversation handoff generated by /compact; verify details against the workspace or original session abc.]\n\nsummary" }], pendingNudge: false });
  await assert.rejects(() => agent.compactSummary(), /Load the original session/);
  assert.equal(server.requests.length, 0);
});

test("legacy compacted sessions require review and cannot be silently continued", async (t) => {
  const server = await startMockLlm(() => textResponse("done"));
  t.after(() => server.close());
  const agent = createAgent({ config: await makeConfig(t, server.url) });
  agent.importState({ messages: [
    { role: "user", content: "[Conversation handoff generated by /compact; verify details against the workspace or original session old-id.]\n\nSummary" },
    { role: "assistant", content: "ready" },
  ], pendingNudge: true });
  assert.equal(agent.compactionReviewRequired, true);
  await assert.rejects(() => agent.continueRun(), /Review/);
  await assert.rejects(() => agent.run("Continue the interrupted work from where it stopped."), /Review/);
  assert.equal(server.requests.length, 0);
});

test("todo updates are visible, persisted, restored, and sent as advisory context", async (t) => {
  const server = await startMockLlm((body, index) => {
    if (index === 0) return toolCallsResponse([{ id: "todo1", name: "update_todos", arguments: { todos: [{ task: "Inspect requirements", status: "in_progress" }, { task: "Run tests", status: "pending" }] } }]);
    if (index === 1) {
      assert.match(body.messages[0].content, /Current session todo list \(advisory; user instructions take precedence\)/);
      assert.match(body.messages[0].content, /\[in_progress\] Inspect requirements/);
      return toolCallsResponse([{ id: "todo2", name: "update_todos", arguments: { todos: [{ task: "Inspect requirements", status: "done" }, { task: "Run tests", status: "in_progress" }] } }]);
    }
    if (index === 2) return { status: 500, body: { error: "fail after plan" } };
    assert.match(body.messages[0].content, /\[done\] Inspect requirements/);
    assert.match(body.messages[0].content, /\[in_progress\] Run tests/);
    return textResponse("resumed");
  });
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { llm: { url: server.url, model: "m", stream: false, maxRetries: 0 } });
  const events = [];
  const agent = createAgent({ config, onEvent: (e) => events.push(e) });
  await assert.rejects(() => agent.run("implement feature"), /fail after plan/);
  assert.equal(events.filter((e) => e.type === "todo_update").length, 2);
  const snapshot = agent.exportState();
  assert.deepEqual(snapshot.todos, [{ task: "Inspect requirements", status: "done" }, { task: "Run tests", status: "in_progress" }]);
  snapshot.todos[0].task = "mutated copy";
  assert.equal(agent.todos[0].task, "Inspect requirements");
  const restored = createAgent({ config });
  restored.importState(agent.exportState());
  assert.equal(await restored.continueRun(), "resumed");
  const before = restored.exportState();
  assert.throws(() => restored.importState({ messages: [], todos: [{ task: "x", status: "fake" }] }), /invalid todos/);
  assert.deepEqual(restored.exportState(), before);
  restored.reset();
  assert.deepEqual(restored.todos, []);
});

test("todo list respects the context budget without modifying existing todos", async (t) => {
  const server = await startMockLlm(() => textResponse("ok"));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { contextLimit: 1200 });
  const agent = createAgent({ config });
  const todo = agent.tools.find((t) => t.name === "update_todos");
  await todo.execute({ todos: [{ task: "real goal", status: "pending" }] });
  await assert.rejects(() => todo.execute({ todos: Array.from({ length: 20 }, (_, i) => ({ task: `${i} ${"x".repeat(150)}`, status: "pending" })) }), /too large/);
  assert.deepEqual(agent.todos, [{ task: "real goal", status: "pending" }]);
});

test("agent stops without pruning history or user corrections when context is full", async (t) => {
  const server = await startMockLlm(() => textResponse("done"));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { contextLimit: 700 });
  const agent = createAgent({ config });
  const history = [
    { role: "user", content: "Implement cancellation" },
    { role: "assistant", content: "old ".repeat(1200) },
    { role: "user", content: "Do not change the database" },
    { role: "assistant", content: "old ".repeat(1200) },
  ];
  agent.importState({ version: 1, messages: history });
  await assert.rejects(() => agent.run("Preserve the API"), (e) => e.code === "ERR_CONTEXT_INSTRUCTIONS" && /No content was pruned or sent/.test(e.message));
  assert.equal(server.requests.length, 0);
  assert.deepEqual(agent.exportState().messages.slice(0, 4), history);
  const oversized = createAgent({ config });
  await assert.rejects(() => oversized.run("Important detail ".repeat(1000)), (e) => e.code === "ERR_CONTEXT_INSTRUCTIONS");
  assert.equal(server.requests.length, 0);
});

test("agent rejects length-truncated responses without executing partial tool calls", async (t) => {
  let mode = "text";
  const server = await startMockLlm(() => {
    if (mode === "tool") {
      const response = toolCallsResponse([{ id: "c", name: "create_or_edit_file", arguments: { path: "unsafe.txt", content: "partial" } }]);
      response.body.choices[0].finish_reason = "length";
      return response;
    }
    if (mode === "stream") return { sse: [
      { choices: [{ index: 0, delta: { content: "partial answer" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "length" }] },
    ] };
    return { body: { choices: [{ message: { role: "assistant", content: "partial answer" }, finish_reason: "length" }] } };
  });
  t.after(() => server.close());
  const dir = await makeTempDir(t);
  const config = await makeConfig(t, server.url, {}, dir);
  for (mode of ["text", "tool", "stream"]) {
    const agent = createAgent({ config });
    await assert.rejects(() => agent.run("do work", { stream: mode === "stream" }), (e) => e.code === "ERR_LLM_TRUNCATED");
    assert.equal(agent.messages.some((m) => m.role === "assistant"), false);
  }
  await assert.rejects(() => fs.access(path.join(dir, "unsafe.txt")), /ENOENT/);
});

test("dropped-work note reports definite failed commands and edits without claiming success", async (t) => {
  const config = await makeConfig(t, "http://127.0.0.1:1/v1");
  const agent = createAgent({ config });
  agent.messages = [
    { role: "user", content: "fix the bug" },
    { role: "assistant", content: "", tool_calls: [{ id: "a", function: { name: "execute_command", arguments: JSON.stringify({ command: "npm test" }) } }] },
    { role: "tool", tool_call_id: "a", name: "execute_command", content: "exit_code: 1\nstdout:\nfailed" },
    { role: "assistant", content: "", tool_calls: [{ id: "b", function: { name: "create_or_edit_file", arguments: JSON.stringify({ path: "app.js" }) } }] },
    { role: "tool", tool_call_id: "b", name: "create_or_edit_file", content: "Error: could not find match" },
    { role: "assistant", content: "", tool_calls: [{ id: "c", function: { name: "execute_command", arguments: JSON.stringify({ command: "npm test" }) } }] },
    { role: "tool", tool_call_id: "c", name: "execute_command", content: "exit_code: 0\nstdout:\nok" },
  ];
  const note = agent._contextNote([agent.messages[0]]).message.content;
  assert.match(note, /Prior calls were attempted/);
  assert.match(note, /Known failures: create_or_edit_file app.js; execute_command/);
  assert.match(note, /Other outcomes are unknown here/);
  assert.doesNotMatch(note, /already done|do not redo/);
});

test("truncated response after a tool result leaves completed steps resumable", async (t) => {
  const server = await startMockLlm((body, i) => {
    if (i === 0) return toolCallsResponse([{ id: "c1", name: "search", arguments: { pattern: "notfound" } }]);
    if (i === 1) return { body: { choices: [{ message: { role: "assistant", content: "incomplete" }, finish_reason: "length" }] } };
    return textResponse("continued");
  });
  t.after(() => server.close());
  const config = await makeConfig(t, server.url);
  const agent = createAgent({ config });
  await assert.rejects(() => agent.run("inspect"), (e) => e.code === "ERR_LLM_TRUNCATED");
  assert.equal(agent.canContinue, true);
  assert.equal(await agent.continueRun(), "continued");
  assert.ok(!server.requests[2].body.messages.some((m) => m.role === "assistant" && m.content === "incomplete"));
});

test("llm_response includes elapsed request time alongside provider token usage", async (t) => {
  const server = await startMockLlm(() => textResponse("done", { usage: { completion_tokens: 12 } }));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url);
  const events = [];
  const agent = createAgent({ config, onEvent: (event) => events.push(event) });
  assert.equal(await agent.run("go", { stream: false }), "done");
  const response = events.find((event) => event.type === "llm_response");
  assert.equal(response.usage.completion_tokens, 12);
  assert.ok(Number.isFinite(response.durationMs) && response.durationMs > 0);
});


test("notes piggyback on a normal response and are saved before accompanying writes", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "source.txt"), "FAQ uses handler A\n");
  let calls = 0;
  const server = await startMockLlm((body) => {
    assert.ok(body.tools, "no separate summary request");
    calls++;
    if (calls === 1) return toolCallsResponse([{ id: "read", name: "read_file", arguments: { path: "source.txt" } }]);
    if (calls === 2) {
      assert.match(JSON.stringify(body.messages), /notes update is required/);
      return toolCallsResponse([
        { id: "write", name: "create_or_edit_file", arguments: { path: "out.txt", content: "done" } },
        { id: "notes", name: "update_task_notes", arguments: { action: "append", content: "source.txt:1 uses handler A; verify routing." } },
      ]);
    }
    return textResponse("done");
  });
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { taskNotes: { enabled: true }, subagent: { enabled: false }, llm: { url: server.url, model: "m", stream: false } }, dir);
  const agent = createAgent({ config });
  t.after(() => fs.rm(path.dirname(agent.taskNotes.file), { recursive: true, force: true }));
  assert.equal(await agent.run("inspect then edit"), "done");
  assert.equal(calls, 3);
  assert.match(await agent.taskNotes.read(), /source.txt:1/);
  assert.equal(await fs.readFile(path.join(dir, "out.txt"), "utf8"), "done");
  assert.equal(await agent.taskNotes.readPending(), null);
});

test("missing notes are retried automatically without executing the rejected actions", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "source.txt"), "important\n");
  let calls = 0;
  const server = await startMockLlm((body) => {
    calls++;
    if (calls === 1) return toolCallsResponse([{ id: "read", name: "read_file", arguments: { path: "source.txt" } }]);
    if (calls === 2) return toolCallsResponse([{ id: "write", name: "create_or_edit_file", arguments: { path: "out.txt", content: "bad" } }]);
    if (calls === 3) {
      assert.match(JSON.stringify(body.messages), /previous response did not contain exactly one update_task_notes/);
      return toolCallsResponse([{ id: "note", name: "update_task_notes", arguments: { action: "append", content: "source.txt contains important information" } }]);
    }
    return textResponse("continued");
  });
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { taskNotes: { enabled: true }, subagent: { enabled: false }, llm: { url: server.url, model: "m", stream: false } }, dir);
  const agent = createAgent({ config });
  t.after(() => fs.rm(path.dirname(agent.taskNotes.file), { recursive: true, force: true }));
  assert.equal(await agent.run("inspect"), "continued");
  assert.equal(await fs.stat(path.join(dir, "out.txt")).then(() => true, () => false), false);
  assert.match(agent.messages.find((m) => m.tool_call_id === "write").content, /Not executed/);
  assert.equal(await agent.taskNotes.readPending(), null);
  assert.match(await agent.taskNotes.read(), /important/);
  assert.equal(calls, 4);
});

test("milestone in a tool batch defers later actions until notes can describe its results", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "source.txt"), "important\n");
  let calls = 0;
  const server = await startMockLlm(() => {
    calls++;
    if (calls === 1) return toolCallsResponse([{ id: "read", name: "read_file", arguments: { path: "source.txt" } }, { id: "write", name: "create_or_edit_file", arguments: { path: "out.txt", content: "bad" } }]);
    if (calls === 2) return toolCallsResponse([{ id: "note", name: "update_task_notes", arguments: { action: "append", content: "source.txt contains important" } }]);
    return textResponse("done");
  });
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { taskNotes: { enabled: true }, subagent: { enabled: false }, llm: { url: server.url, model: "m", stream: false } }, dir);
  const agent = createAgent({ config });
  t.after(() => fs.rm(path.dirname(agent.taskNotes.file), { recursive: true, force: true }));
  assert.equal(await agent.run("inspect"), "done");
  assert.equal(await fs.stat(path.join(dir, "out.txt")).then(() => true, () => false), false);
  assert.match(agent.messages.find((m) => m.tool_call_id === "write").content, /Not executed/);
});

test("batching allows actions before threshold but requires notes before a final answer", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "a.txt"), "alpha\n");
  let calls = 0;
  const server = await startMockLlm(() => {
    calls++;
    if (calls === 1) return toolCallsResponse([{ id: "read", name: "read_file", arguments: { path: "a.txt" } }]);
    if (calls === 2) return textResponse("premature final");
    if (calls === 3) return toolCallsResponse([{ id: "note", name: "update_task_notes", arguments: { action: "append", content: "a.txt: alpha" } }]);
    return textResponse("done");
  });
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { taskNotes: { enabled: true, batchSize: 3 }, subagent: { enabled: false }, llm: { url: server.url, model: "m", stream: false } }, dir);
  const agent = createAgent({ config });
  t.after(() => fs.rm(path.dirname(agent.taskNotes.file), { recursive: true, force: true }));
  assert.equal(await agent.run("inspect"), "done");
  assert.match(await agent.taskNotes.read(), /alpha/);
  assert.equal(calls, 4);
});

test("prepared notes recover idempotently without a model call after interrupted commit", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm(() => { throw new Error("unexpected model call"); });
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { taskNotes: { enabled: true }, subagent: { enabled: false } }, dir);
  const agent = createAgent({ config });
  t.after(() => fs.rm(path.dirname(agent.taskNotes.file), { recursive: true, force: true }));
  await agent.taskNotes.update({ action: "replace", content: "prepared finding" });
  await agent.taskNotes.writePending({ version: 1, task: "inspect", evidence: "evidence", count: 1, base: "", prepared: "prepared finding\n" });
  await agent._flushTaskNotes();
  assert.equal(await agent.taskNotes.read(), "prepared finding\n");
  assert.equal(await agent.taskNotes.readPending(), null);
  assert.equal(server.requests.length, 0);
});

test("failed notes save blocks accompanying action and recovers prepared update on resume", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "a.txt"), "alpha\n");
  let calls = 0;
  const server = await startMockLlm(() => {
    calls++;
    if (calls === 1) return toolCallsResponse([{ id: "read", name: "read_file", arguments: { path: "a.txt" } }]);
    if (calls === 2) return toolCallsResponse([
      { id: "write", name: "create_or_edit_file", arguments: { path: "out.txt", content: "unsafe" } },
      { id: "note", name: "update_task_notes", arguments: { action: "append", content: "a.txt: alpha" } },
    ]);
    return textResponse("continued");
  });
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { taskNotes: { enabled: true }, subagent: { enabled: false }, llm: { url: server.url, model: "m", stream: false } }, dir);
  const agent = createAgent({ config });
  t.after(() => fs.rm(path.dirname(agent.taskNotes.file), { recursive: true, force: true }));
  const update = agent.taskNotes.update;
  agent.taskNotes.update = async () => { throw new Error("disk failure"); };
  await assert.rejects(() => agent.run("inspect"), /notes could not be saved/i);
  assert.equal(await fs.stat(path.join(dir, "out.txt")).then(() => true, () => false), false);
  assert.equal((await agent.taskNotes.readPending()).prepared, "a.txt: alpha\n");
  agent.taskNotes.update = update;
  assert.equal(await agent.continueRun(), "continued");
  assert.match(await agent.taskNotes.read(), /alpha/);
  assert.equal(await agent.taskNotes.readPending(), null);
});

test("pending journal survives restart and can be explicitly skipped", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "a.txt"), "alpha\n");
  let calls = 0;
  const server = await startMockLlm(() => ++calls === 1
    ? toolCallsResponse([{ id: "read", name: "read_file", arguments: { path: "a.txt" } }])
    : textResponse("done"));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { taskNotes: { enabled: true }, subagent: { enabled: false }, llm: { url: server.url, model: "m", stream: false } }, dir);
  const first = createAgent({ config });
  t.after(() => fs.rm(path.dirname(first.taskNotes.file), { recursive: true, force: true }));
  await assert.rejects(() => first.run("inspect"), /notes update was missing/);
  const resumed = createAgent({ config });
  resumed.importState(first.exportState());
  assert.equal(await resumed.hasPendingTaskNotes(), true);
  await resumed.skipPendingTaskNotes();
  assert.equal(await resumed.continueRun(), "done");
  assert.equal(await resumed.taskNotes.readPending(), null);
});

test("batch threshold groups separate reads before requiring a notes update", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "a.txt"), "alpha\n");
  await fs.writeFile(path.join(dir, "b.txt"), "beta\n");
  let calls = 0;
  const server = await startMockLlm((body) => {
    calls++;
    const prompt = JSON.stringify(body.messages);
    if (calls === 1) return toolCallsResponse([{ id: "a", name: "read_file", arguments: { path: "a.txt" } }]);
    if (calls === 2) {
      assert.match(prompt, /required before a final answer/);
      return toolCallsResponse([{ id: "b", name: "read_file", arguments: { path: "b.txt" } }]);
    }
    if (calls === 3) {
      assert.match(prompt, /required in this response/);
      return toolCallsResponse([{ id: "notes", name: "update_task_notes", arguments: { action: "append", content: "a.txt has alpha; b.txt has beta." } }]);
    }
    return textResponse("done");
  });
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { taskNotes: { enabled: true, batchSize: 2 }, subagent: { enabled: false }, llm: { url: server.url, model: "m", stream: false } }, dir);
  const agent = createAgent({ config });
  t.after(() => fs.rm(path.dirname(agent.taskNotes.file), { recursive: true, force: true }));
  assert.equal(await agent.run("inspect"), "done");
  assert.match(await agent.taskNotes.read(), /alpha.*beta/);
  assert.equal(calls, 4);
});

test("ambiguous notes get one retry then pause without executing any rejected calls", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "a.txt"), "alpha\n");
  let calls = 0;
  const server = await startMockLlm(() => {
    calls++;
    if (calls === 1) return toolCallsResponse([{ id: "read", name: "read_file", arguments: { path: "a.txt" } }]);
    return toolCallsResponse([
      { id: `write${calls}`, name: "create_or_edit_file", arguments: { path: "out.txt", content: "unsafe" } },
      { id: `noteA${calls}`, name: "update_task_notes", arguments: { action: "append", content: "first" } },
      { id: `noteB${calls}`, name: "update_task_notes", arguments: { action: "append", content: "second" } },
    ]);
  });
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { taskNotes: { enabled: true }, subagent: { enabled: false }, llm: { url: server.url, model: "m", stream: false } }, dir);
  const events = [];
  const agent = createAgent({ config, onEvent: (event) => events.push(event) });
  t.after(() => fs.rm(path.dirname(agent.taskNotes.file), { recursive: true, force: true }));
  await assert.rejects(() => agent.run("inspect"), (error) => error.code === "ERR_TASK_NOTES");
  assert.equal(calls, 3);
  assert.equal(events.filter((event) => event.type === "task_notes_retry").length, 1);
  assert.equal(await fs.stat(path.join(dir, "out.txt")).then(() => true, () => false), false);
  assert.equal(await agent.taskNotes.read(), "");
  assert.ok(await agent.taskNotes.readPending());
  assert.equal(agent.canContinue, true);
  for (const id of ["write2", "noteA2", "noteB2", "write3", "noteA3", "noteB3"]) {
    assert.match(agent.messages.find((m) => m.tool_call_id === id).content, /Not executed/);
  }
});

test("automatic notes reminder resets for each successfully saved batch", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "a.txt"), "alpha\n");
  await fs.writeFile(path.join(dir, "b.txt"), "beta\n");
  let calls = 0;
  const server = await startMockLlm(() => {
    calls++;
    if (calls === 1 || calls === 4) return toolCallsResponse([{ id: `read${calls}`, name: "read_file", arguments: { path: calls === 1 ? "a.txt" : "b.txt" } }]);
    if (calls === 2 || calls === 5) return textResponse("premature");
    if (calls === 3 || calls === 6) return toolCallsResponse([{ id: `note${calls}`, name: "update_task_notes", arguments: { action: "append", content: calls === 3 ? "alpha" : "beta" } }]);
    return textResponse("done");
  });
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { taskNotes: { enabled: true }, subagent: { enabled: false }, llm: { url: server.url, model: "m", stream: false } }, dir);
  const events = [];
  const agent = createAgent({ config, onEvent: (event) => events.push(event) });
  t.after(() => fs.rm(path.dirname(agent.taskNotes.file), { recursive: true, force: true }));
  assert.equal(await agent.run("inspect"), "done");
  assert.equal(calls, 7);
  assert.equal(events.filter((event) => event.type === "task_notes_retry").length, 2);
  assert.match(await agent.taskNotes.read(), /alpha[\s\S]*beta/);
});

test("notes reminder does not exceed the configured step limit", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "a.txt"), "alpha\n");
  let calls = 0;
  const server = await startMockLlm(() => ++calls === 1
    ? toolCallsResponse([{ id: "read", name: "read_file", arguments: { path: "a.txt" } }])
    : textResponse("premature"));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { maxSteps: 2, taskNotes: { enabled: true }, subagent: { enabled: false }, llm: { url: server.url, model: "m", stream: false } }, dir);
  const agent = createAgent({ config });
  t.after(() => fs.rm(path.dirname(agent.taskNotes.file), { recursive: true, force: true }));
  await assert.rejects(() => agent.run("inspect"), (error) => error.code === "ERR_TASK_NOTES");
  assert.equal(calls, 2);
  assert.ok(await agent.taskNotes.readPending());
});

test("automatic notes honor configured limits across session recovery", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "source.txt"), "finding\n");
  let calls = 0;
  const large = "x".repeat(7000);
  const server = await startMockLlm((body) => {
    calls++;
    if (calls === 1) return toolCallsResponse([{ id: "read", name: "read_file", arguments: { path: "source.txt" } }]);
    if (calls === 2 || calls === 3) {
      const description = body.tools.find((tool) => tool.function.name === "update_task_notes").function.description;
      assert.match(description, calls === 2 ? /Limit 6000 UTF-8 bytes/ : /Limit 12000 UTF-8 bytes/);
      return toolCallsResponse([{ id: `note${calls}`, name: "update_task_notes", arguments: { action: "replace", content: large } }]);
    }
    return textResponse("done");
  });
  t.after(() => server.close());
  const common = { subagent: { enabled: false }, llm: { url: server.url, model: "m", stream: false } };
  const initial = createAgent({ config: await makeConfig(t, server.url, { ...common, taskNotes: { enabled: true } }, dir) });
  t.after(() => fs.rm(path.dirname(initial.taskNotes.file), { recursive: true, force: true }));
  await assert.rejects(() => initial.run("inspect"), (error) => error.code === "ERR_TASK_NOTES");
  assert.ok(await initial.taskNotes.readPending());
  const resumed = createAgent({ config: await makeConfig(t, server.url, { ...common, taskNotes: { enabled: true, maxBytes: 12000 } }, dir) });
  resumed.importState(initial.exportState());
  assert.equal(resumed.taskNotes.maxBytes, 12000);
  assert.equal(await resumed.continueRun(), "done");
  assert.equal(await resumed.taskNotes.read(), large + "\n");
  assert.equal(await resumed.taskNotes.readPending(), null);
  const otherSession = resumed.sessionId;
  resumed.setSessionId("different-session");
  assert.equal(resumed.taskNotes.maxBytes, 12000);
  resumed.setSessionId(otherSession);
  assert.equal(await resumed.taskNotes.read(), large + "\n");
});

test("raised byte limit does not bypass the notes context budget", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "a.txt"), "finding\n");
  let calls = 0;
  const server = await startMockLlm(() => ++calls === 1
    ? toolCallsResponse([{ id: "read", name: "read_file", arguments: { path: "a.txt" } }])
    : toolCallsResponse([{ id: "note", name: "update_task_notes", arguments: { action: "replace", content: "x".repeat(7000) } }]));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { contextLimit: 8000, taskNotes: { enabled: true, maxBytes: 12000 }, subagent: { enabled: false }, llm: { url: server.url, model: "m", stream: false } }, dir);
  const events = [];
  const agent = createAgent({ config, onEvent: (event) => events.push(event) });
  t.after(() => fs.rm(path.dirname(agent.taskNotes.file), { recursive: true, force: true }));
  await assert.rejects(() => agent.run("inspect"), (error) => error.code === "ERR_TASK_NOTES");
  assert.ok(events.some((event) => event.type === "tool_result" && /too large for the context budget/.test(event.output)));
  assert.equal(await agent.taskNotes.read(), "");
  assert.ok(await agent.taskNotes.readPending());
});

test("large unpersisted pending notes survive session state export and import", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm(() => textResponse("done"));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { taskNotes: { enabled: true, maxBytes: 65536 }, subagent: { enabled: false } }, dir);
  const agent = createAgent({ config });
  t.after(() => fs.rm(path.dirname(agent.taskNotes.file), { recursive: true, force: true }));
  const pending = { version: 1, task: "inspect", evidence: "finding", count: 1, base: "\u0001".repeat(40000), prepared: "\u0001".repeat(40000) };
  agent._pendingNotes = pending;
  agent._pendingNotesUnpersisted = true;
  const state = agent.exportState();
  assert.ok(Buffer.byteLength(JSON.stringify(state.pendingNotes)) > 200000);
  const restored = createAgent({ config });
  restored.importState(state);
  assert.deepEqual(restored.exportState().pendingNotes, pending);
});

test("steering waits for the current tool, skips pending calls, and reaches the next request", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm((_, i) => i === 0 ? toolCallsResponse([
    { id: "one", name: "create_or_edit_file", arguments: { path: "one.txt", content: "done" } },
    { id: "two", name: "create_or_edit_file", arguments: { path: "two.txt", content: "do not write" } },
  ]) : textResponse("adjusted"));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { subagent: { enabled: false } }, dir);
  const snapshots = [];
  let agent;
  agent = createAgent({ config, onEvent: (event) => {
    if (event.type === "tool_result" && event.id === "one") assert.equal(agent.steer("Only write the first file."), true);
  } });
  assert.equal(agent.steer("not running"), false);
  assert.equal(await agent.run("make files", { checkpoint: async (state) => snapshots.push(state) }), "adjusted");
  assert.equal(await fs.readFile(path.join(dir, "one.txt"), "utf8"), "done");
  await assert.rejects(fs.access(path.join(dir, "two.txt")), { code: "ENOENT" });
  const sent = server.requests[1].body.messages;
  assert.ok(sent.some((m) => m.role === "tool" && m.tool_call_id === "two" && /Not executed.*new direction/.test(m.content)));
  assert.ok(sent.some((m) => m.role === "user" && m.content === "Only write the first file."));
  const pre = snapshots.find((s) => s.messages.some((m) => m.role === "tool" && m.tool_call_id === "one" && /outcome is unknown/.test(m.content)));
  assert.ok(pre?.pendingNudge);
  assert.ok(pre.messages.some((m) => m.role === "tool" && m.tool_call_id === "two" && /Not executed before interruption/.test(m.content)));
  const completed = snapshots.find((s) => s.messages.some((m) => m.role === "tool" && m.tool_call_id === "one" && /Created/.test(m.content)));
  assert.ok(completed?.pendingNudge);
  assert.ok(completed.messages.some((m) => m.role === "tool" && m.tool_call_id === "two"));
});

test("steering received during a model request prevents stale tool calls", async (t) => {
  const dir = await makeTempDir(t);
  let release;
  let requested;
  const gotRequest = new Promise((resolve) => { requested = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const server = await startMockLlm(async (_, i) => {
    if (i === 0) { requested(); await gate; return toolCallsResponse([{ id: "stale", name: "create_or_edit_file", arguments: { path: "stale.txt", content: "bad" } }]); }
    return textResponse("understood");
  });
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { subagent: { enabled: false } }, dir);
  const agent = createAgent({ config });
  const run = agent.run("initial request");
  await gotRequest;
  assert.equal(agent.steer("Do not write files."), true);
  release();
  assert.equal(await run, "understood");
  await assert.rejects(fs.access(path.join(dir, "stale.txt")), { code: "ENOENT" });
  assert.ok(server.requests[1].body.messages.some((m) => m.role === "user" && m.content === "Do not write files."));
});

test("steering during approval prevents the approved call from starting", async (t) => {
  const dir = await makeTempDir(t);
  let approve, requested;
  const awaitingApproval = new Promise((resolve) => { requested = resolve; });
  const server = await startMockLlm((_, i) => i === 0 ? toolCallsResponse([{ id: "write", name: "create_or_edit_file", arguments: { path: "file.txt", content: "x" } }]) : textResponse("ok"));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { approval: { create_or_edit_file: "ask" }, subagent: { enabled: false } }, dir);
  const agent = createAgent({ config, approve: () => new Promise((resolve) => { approve = resolve; requested(); }) });
  const run = agent.run("write a file");
  await awaitingApproval;
  assert.equal(agent.steer("Do not write anything."), true);
  approve(true);
  assert.equal(await run, "ok");
  await assert.rejects(fs.access(path.join(dir, "file.txt")), { code: "ENOENT" });
});

test("automatic compaction preserves the latest complete tool result and the original snapshot", async (t) => {
  const dir = await makeTempDir(t);
  const text = "x".repeat(10000);
  await fs.writeFile(path.join(dir, "big.txt"), text);
  const server = await startMockLlm((body) => {
    if (body.messages[0]?.content?.startsWith("Summarize the following conversation")) return textResponse("Verified previous work.");
    const tools = body.messages.filter((m) => m.role === "tool");
    return tools.length ? textResponse("done") : toolCallsResponse([{ id: "read", name: "read_file", arguments: { path: "big.txt", offset: 1, limit: 1 } }]);
  });
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { contextLimit: 10000, autoCompact: { enabled: true, thresholdPercent: 90 }, subagent: { delegateReads: false } }, dir);
  const agent = createAgent({ config });
  agent.importState({ version: 1, messages: [{ role: "user", content: "Old request" }, { role: "assistant", content: "A".repeat(8000) }] });
  let saved;
  assert.equal(await agent.run("Read the file", { saveCompaction: async (value) => { saved = value; return "new-session"; } }), "done");
  assert.equal(saved.original.messages.at(-1).content, text);
  assert.equal(saved.compacted.messages.at(-1).content, text);
  assert.equal(server.requests.at(-1).body.messages.find((m) => m.role === "tool").content, text);
  assert.equal(agent.sessionId, "new-session");
});

test("automatic compaction fails safely if history cannot be fully summarized", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm(() => ({ body: { choices: [{ message: { role: "assistant", content: "incomplete" }, finish_reason: "length" }] } }));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { contextLimit: 2000, autoCompact: { enabled: true, thresholdPercent: 90 } }, dir);
  const agent = createAgent({ config });
  const messages = [{ role: "user", content: "request" }, { role: "assistant", content: "x".repeat(9000) }];
  agent.importState({ version: 1, messages });
  let saved = false;
  await assert.rejects(agent.run("continue", { saveCompaction: async () => { saved = true; } }), (e) => e.code === "ERR_AUTO_COMPACT");
  assert.equal(saved, false);
  assert.deepEqual(agent.exportState().messages.slice(0, 2), messages);
  assert.equal(server.requests.length, 1);
});

test("autoCompact configuration validates threshold and defaults", async (t) => {
  const dir = await makeTempDir(t);
  const base = { llm: { url: "http://127.0.0.1:1/v1", model: "m" }, workspace: dir };
  assert.deepEqual((await resolveConfig(base, { baseDir: dir })).autoCompact, { enabled: false, thresholdPercent: 90 });
  assert.deepEqual((await resolveConfig({ ...base, autoCompact: { enabled: true, thresholdPercent: 75 } }, { baseDir: dir })).autoCompact, { enabled: true, thresholdPercent: 75 });
  for (const autoCompact of [{ enabled: "yes" }, { thresholdPercent: 0 }, { thresholdPercent: 101 }, { thresholdPercent: 50.5 }, { extra: true }]) {
    await assert.rejects(resolveConfig({ ...base, autoCompact }, { baseDir: dir }), /autoCompact/);
  }
});

test("automatic compaction leaves history intact when saving fails", async (t) => {
  const server = await startMockLlm(() => textResponse("short summary"));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { contextLimit: 3000, autoCompact: { enabled: true, thresholdPercent: 20 } });
  const agent = createAgent({ config });
  const history = [{ role: "user", content: "request" }, { role: "assistant", content: "x".repeat(3000) }];
  agent.importState({ messages: history });
  await assert.rejects(() => agent.run("follow up", { saveCompaction: async () => { throw new Error("storage failed"); } }), /storage failed/);
  assert.deepEqual(agent.exportState().messages.slice(0, 2), history);
  assert.equal(server.requests.length, 1);
});

test("autoCompact disabled does not summarize or require persistence", async (t) => {
  const server = await startMockLlm(() => textResponse("done"));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { contextLimit: 3000, autoCompact: { enabled: false, thresholdPercent: 1 } });
  assert.equal(await createAgent({ config }).run("hello"), "done");
  assert.equal(server.requests.length, 1);
  assert.ok(!server.requests[0].body.messages[0]?.content?.startsWith("Summarize the following conversation"));
});

test("task note evidence retains complete tool results", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm(() => textResponse("unused"));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { taskNotes: { enabled: true } }, dir);
  const agent = createAgent({ config });
  t.after(() => fs.rm(path.dirname(agent.taskNotes.file), { recursive: true, force: true }));
  const output = `${"x".repeat(12000)}-END`;
  await agent._recordTaskNotes([{ call: { name: "read_file", arguments: { paths: ["one", "two", "three", "four"] } }, result: { ok: true, output } }]);
  const pending = await agent.taskNotes.readPending();
  const evidence = JSON.parse(pending.evidence);
  assert.equal(evidence.output, output);
  assert.deepEqual(evidence.paths, ["one", "two", "three", "four"]);
  assert.doesNotMatch(pending.evidence, /omitted|truncated/);
});


test("provider context rejection triggers one safe compaction and retry", async (t) => {
  for (const stream of [false, true]) {
    const server = await startMockLlm((body, index) => {
      if (index === 0) return { status: 400, body: { error: { message: "request exceeds the context window: prompt leaves no room to answer" } } };
      if (index === 1) return textResponse("Summary of work.");
      return stream ? { sse: [{ choices: [{ index: 0, delta: { content: "done" }, finish_reason: null }] }, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }] } : textResponse("done");
    });
    t.after(() => server.close());
    const config = await makeConfig(t, server.url, { contextLimit: 50000, autoCompact: { enabled: true, thresholdPercent: 90 }, subagent: { enabled: false } });
    const agent = createAgent({ config });
    agent.importState({ messages: [{ role: "user", content: "Original task" }, { role: "assistant", content: "Prior work ".repeat(400) }] });
    let saved;
    assert.equal(await agent.run("continue", { stream, saveCompaction: async (value) => { saved = value; return "new-session"; } }), "done");
    assert.equal(server.requests.length, 3);
    assert.equal(saved.original.messages[0].content, "Original task");
    assert.match(saved.compacted.messages[1].content, /Summary of work/);
    assert.ok(server.requests[2].body.messages.some((message) => message.role === "user" && message.content.includes("continue")));
  }
});

test("provider rejection recovery is bounded and ignores unrelated errors", async (t) => {
  for (const kind of ["context", "other", "disabled"]) {
    const server = await startMockLlm((body) => body.messages[0]?.content?.startsWith("Summarize the following conversation")
      ? textResponse("brief")
      : { status: 400, body: { error: { message: kind === "other" ? "invalid model parameter" : "request exceeds the context window" } } });
    t.after(() => server.close());
    const config = await makeConfig(t, server.url, { contextLimit: 50000, autoCompact: { enabled: kind !== "disabled", thresholdPercent: 90 }, subagent: { enabled: false } });
    const agent = createAgent({ config });
    agent.importState({ messages: [{ role: "user", content: "original" }, { role: "assistant", content: "previous ".repeat(300) }] });
    let saves = 0;
    await assert.rejects(agent.run("continue", { saveCompaction: async () => { saves++; return "new-session"; } }), /HTTP 400/);
    assert.equal(saves, kind === "context" ? 1 : 0);
    assert.equal(server.requests.length, kind === "context" ? 3 : 1);
  }
});

test("provider overflow preserves latest tool group through recovery", async (t) => {
  const server = await startMockLlm((body, index) => {
    if (index === 0) return { status: 400, body: { error: { message: "request exceeds the context window" } } };
    if (index === 1) return textResponse("Prior work summarized.");
    assert.equal(body.messages.find((m) => m.role === "tool").content, "complete tool output");
    return textResponse("done");
  });
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { contextLimit: 50000, autoCompact: { enabled: true }, subagent: { enabled: false } });
  const agent = createAgent({ config });
  const tail = [
    { role: "assistant", content: "", tool_calls: [{ id: "read", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }] },
    { role: "tool", tool_call_id: "read", name: "read_file", content: "complete tool output" },
  ];
  agent.importState({ messages: [{ role: "user", content: "original" }, { role: "assistant", content: "previous ".repeat(300) }, ...tail] });
  let snapshot;
  assert.equal(await agent.run("continue", { saveCompaction: async (saved) => { snapshot = saved; return "new"; } }), "done");
  assert.deepEqual(snapshot.original.messages.slice(-3, -1), tail);
  assert.deepEqual(snapshot.compacted.messages.slice(-3, -1), tail);
});

test("provider overflow recovery stops without saving if summary fails", async (t) => {
  const server = await startMockLlm((body, index) => index === 0
    ? { status: 400, body: { error: { message: "request exceeds the context window" } } }
    : { status: 400, body: { error: { message: "summary request exceeds the context window" } } });
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { contextLimit: 50000, autoCompact: { enabled: true }, subagent: { enabled: false } });
  const agent = createAgent({ config });
  const history = [{ role: "user", content: "original" }, { role: "assistant", content: "previous ".repeat(300) }];
  agent.importState({ messages: history });
  let saved = false;
  await assert.rejects(agent.run("continue", { saveCompaction: async () => { saved = true; } }), /HTTP 400/);
  assert.equal(saved, false);
  assert.deepEqual(agent.exportState().messages.slice(0, 2), history);
  assert.equal(server.requests.length, 2);
});

test("append-only context preserves prior request messages across tool calls and restored sessions", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm((body, index) => {
    if (index === 0) return toolCallsResponse([{ id: "todo1", name: "update_todos", arguments: { todos: [{ task: "Inspect", status: "in_progress" }] } }]);
    if (index === 1) return toolCallsResponse([{ id: "todo2", name: "update_todos", arguments: { todos: [{ task: "Inspect", status: "done" }] } }]);
    return textResponse(`answer ${index}`);
  });
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { appendOnlyContext: true, subagent: { enabled: false } }, dir);
  const agent = createAgent({ config });
  assert.equal(await agent.run("Inspect"), "answer 2");
  const requests = server.requests.map((entry) => entry.body);
  for (let i = 1; i < requests.length; i++) {
    assert.deepEqual(requests[i].tools, requests[0].tools);
    assert.deepEqual(requests[i].messages.slice(0, requests[i - 1].messages.length), requests[i - 1].messages);
  }
  assert.match(requests[1].messages.at(-1).content, /\[in_progress\] Inspect/);
  assert.match(requests[2].messages.at(-1).content, /\[done\] Inspect/);
  for (const body of requests) {
    for (let i = 0; i < body.messages.length; i++) {
      if (body.messages[i].role === "assistant" && body.messages[i].tool_calls) {
        assert.equal(body.messages[i + 1]?.role, "tool");
      }
    }
  }
  const state = agent.exportState();
  assert.ok(state.appendContext);
  const restored = createAgent({ config });
  restored.importState(JSON.parse(JSON.stringify(state)));
  assert.equal(await restored.run("What next?"), "answer 3");
  const next = server.requests.at(-1).body;
  assert.deepEqual(next.messages.slice(0, requests[2].messages.length), requests[2].messages);
  assert.deepEqual(next.tools, requests[2].tools);
  assert.ok(next.messages.some((m) => m.role === "user" && m.content === "What next?"));
});

test("append-only mode starts a new lineage if instructions change on restore", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "rules.md"), "FIRST RULE");
  const server = await startMockLlm(() => textResponse("ok"));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { instructions: ["rules.md"], appendOnlyContext: true, subagent: { enabled: false } }, dir);
  const agent = createAgent({ config });
  await agent.run("first");
  const saved = agent.exportState();
  await fs.writeFile(path.join(dir, "rules.md"), "SECOND RULE");
  const changed = createAgent({ config: await makeConfig(t, server.url, { instructions: ["rules.md"], appendOnlyContext: true, subagent: { enabled: false } }, dir) });
  changed.importState(saved);
  await changed.run("second");
  assert.match(server.requests[1].body.messages[0].content, /SECOND RULE/);
  assert.ok(!server.requests[1].body.messages[0].content.includes("FIRST RULE"));
  assert.ok(server.requests[1].body.messages.some((m) => m.role === "user" && m.content === "first"));
});

test("appendOnlyContext is opt-in and validates its type", async (t) => {
  const config = await makeConfig(t, "http://127.0.0.1:1");
  assert.equal(config.appendOnlyContext, false);
  await assert.rejects(makeConfig(t, "http://127.0.0.1:1", { appendOnlyContext: "yes" }), /appendOnlyContext must be a boolean/);
});

test("append-only context retains interrupted-request notes when resuming", async (t) => {
  const server = await startMockLlm((body, index) => {
    if (index === 0) return toolCallsResponse([{ id: "search1", name: "search", arguments: { pattern: "missing" } }]);
    if (index === 1) return { status: 500, body: { error: "temporary failure" } };
    return textResponse("resumed");
  });
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { appendOnlyContext: true, subagent: { enabled: false }, llm: { url: server.url, model: "m", maxRetries: 0 } });
  const agent = createAgent({ config });
  await assert.rejects(agent.run("find missing"), /HTTP 500/);
  assert.equal(await agent.continueRun(), "resumed");
  const before = server.requests[1].body.messages;
  const after = server.requests[2].body.messages;
  assert.deepEqual(after.slice(0, before.length), before);
  assert.match(after.at(-1).content, /previous run was interrupted or failed/);
  const callIndex = after.findIndex((m) => m.role === "assistant" && m.tool_calls);
  assert.equal(after[callIndex + 1].role, "tool");
});

test("append-only context recovery includes note snapshots in the complete compaction source", async (t) => {
  const server = await startMockLlm((body, index) => {
    if (index === 0) return { status: 400, body: { error: { message: "request exceeds the context window" } } };
    if (index === 1) {
      assert.match(body.messages[1].content, /Current harness state snapshot/);
      return textResponse("Summarized work");
    }
    return textResponse("done");
  });
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { appendOnlyContext: true, contextLimit: 50000, autoCompact: { enabled: true }, subagent: { enabled: false } });
  const agent = createAgent({ config });
  agent.importState({ messages: [{ role: "user", content: "original" }, { role: "assistant", content: "prior ".repeat(500) }] });
  let saved;
  assert.equal(await agent.run("continue", { saveCompaction: async (snapshots) => { saved = snapshots; return "new-session"; } }), "done");
  assert.ok(saved.original.appendContext.messages.some((m) => m.content?.includes("Current harness state snapshot")));
  assert.equal(saved.compacted.appendContext, undefined);
});

test("append-only streaming keeps prefix while a refreshed project map changes", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "first.txt"), "first");
  const server = await startMockLlm(() => ({ sse: sseTextEvents("done") }));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { appendOnlyContext: true, projectMap: { enabled: true }, subagent: { enabled: false } }, dir);
  const agent = createAgent({ config });
  assert.equal(await agent.run("first", { stream: true }), "done");
  await fs.writeFile(path.join(dir, "second.txt"), "second");
  assert.equal(await agent.run("second", { stream: true }), "done");
  const first = server.requests[0].body.messages;
  const second = server.requests[1].body.messages;
  assert.deepEqual(second.slice(0, first.length), first);
  assert.match(second.at(-1).content, /second\.txt/);
  assert.match(second.at(-1).content, /supersedes older maps/);
});

test("append-only context starts a new lineage on tool schema change", async (t) => {
  const server = await startMockLlm(() => textResponse("ok"));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { appendOnlyContext: true, subagent: { enabled: false } });
  const agent = createAgent({ config });
  await agent.run("first");
  const old = server.requests[0].body.messages;
  agent.openAiTools[0].function.description += " Changed schema.";
  await agent.run("second");
  const next = server.requests[1].body.messages;
  assert.deepEqual(next.slice(0, old.length), old);
  assert.notDeepEqual(server.requests[1].body.tools, server.requests[0].body.tools);
  assert.ok(next.some((m) => m.role === "user" && m.content === "first"));
  assert.ok(next.some((m) => m.role === "user" && m.content === "second"));
});

test("new sessions never reuse a prior append-only request lineage", async (t) => {
  const server = await startMockLlm(() => textResponse("answer"));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { appendOnlyContext: true, subagent: { enabled: false } });
  const agent = createAgent({ config });
  await agent.run("same task");
  await agent.run("private follow-up");
  agent.reset();
  await agent.run("same task");
  assert.ok(!JSON.stringify(server.requests[2].body.messages).includes("private follow-up"));
  assert.equal(server.requests[2].body.messages.filter((m) => m.role === "user").length, 1);
});

test("append-only snapshots preserve required task-notes workflow", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "a.txt"), "alpha\n");
  const server = await startMockLlm((body, index) => {
    if (index === 0) return toolCallsResponse([{ id: "read", name: "read_file", arguments: { path: "a.txt" } }]);
    if (index === 1) {
      assert.match(body.messages.at(-1).content, /notes update is required/);
      return toolCallsResponse([{ id: "note", name: "update_task_notes", arguments: { action: "append", content: "a.txt contains alpha" } }]);
    }
    return textResponse("done");
  });
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { appendOnlyContext: true, taskNotes: { enabled: true }, subagent: { enabled: false } }, dir);
  const agent = createAgent({ config });
  t.after(() => fs.rm(path.dirname(agent.taskNotes.file), { recursive: true, force: true }));
  assert.equal(await agent.run("inspect"), "done");
  assert.match(await agent.taskNotes.read(), /a\.txt contains alpha/);
  const requests = server.requests.map((entry) => entry.body.messages);
  assert.deepEqual(requests[1].slice(0, requests[0].length), requests[0]);
  assert.deepEqual(requests[2].slice(0, requests[1].length), requests[1]);
  assert.match(requests[2].at(-1).content, /supersedes previous snapshots/);
});

test("chunked compaction combines every ordered partial summary across multiple levels", async (t) => {
  let request = 0;
  const server = await startMockLlm((body) => {
    const text = body.messages[1].content;
    if (text.startsWith("Summarize part")) return textResponse(`PART-${++request}-` + "z".repeat(590));
    assert.match(text, /^Combine these ordered, AI-generated partial summaries/);
    return textResponse("Final handoff.");
  });
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { contextLimit: 2000 });
  const agent = createAgent({ config });
  agent.importState({ messages: [{ role: "user", content: "task" }, { role: "assistant", content: "a".repeat(20000) }] });
  const result = await agent.compactSummary();
  assert.equal(result.summary, "Final handoff.");
  assert.ok(server.requests.some(({ body }) => body.messages[1].content.includes("ordered partial summaries")));
  assert.ok(server.requests.at(-1).body.messages[1].content.includes("PART-"));
});

test("failed later compaction chunk leaves complete history untouched", async (t) => {
  const server = await startMockLlm((_, index) => index === 1
    ? { status: 500, body: { error: "chunk failed" } }
    : textResponse("first chunk summary"));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { contextLimit: 2000, llm: { url: server.url, model: "m", maxRetries: 0 } });
  const agent = createAgent({ config });
  agent.importState({ messages: [{ role: "user", content: "task" }, { role: "assistant", content: "x".repeat(20000) }] });
  const before = agent.exportState();
  await assert.rejects(agent.compactSummary(), /HTTP 500/);
  assert.deepEqual(agent.exportState(), before);
  assert.equal(server.requests.length, 2);
});

test("compaction stops if partial summaries do not shrink the complete source", async (t) => {
  const server = await startMockLlm(() => textResponse("s".repeat(3900)));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { contextLimit: 2000 });
  const agent = createAgent({ config });
  agent.importState({ messages: [{ role: "user", content: "task" }, { role: "assistant", content: "x".repeat(4000) }] });
  const before = agent.exportState();
  await assert.rejects(agent.compactSummary(), /did not reduce/);
  assert.deepEqual(agent.exportState(), before);
});
