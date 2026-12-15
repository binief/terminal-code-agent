import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { Agent, createAgent } from "../src/agent.js";
import { resolveConfig } from "../src/config.js";
import { AgentError, LlmError } from "../src/errors.js";
import { startMockLlm, textResponse, toolCallsResponse } from "../test-support/mock-llm.js";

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
    ...extra,
  };
  // Relative paths in `extra.instructions` resolve against `baseDir`; pass the
  // workspace as baseDir as well so both resolve to the same place.
  return resolveConfig(config, { baseDir: workspace ?? dir });
}

test("agent uses configured instruction files verbatim as the system message, in order", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "first.md"), "FIRST INSTRUCTIONS", "utf8");
  await fs.writeFile(path.join(dir, "second.md"), "SECOND INSTRUCTIONS", "utf8");

  const server = await startMockLlm(() => textResponse("done"));
  t.after(() => server.close());

  const config = await resolveConfig(
    {
      instructions: ["first.md", "second.md"],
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
  assert.equal(sentMessages[0].content, "FIRST INSTRUCTIONS\n\nSECOND INSTRUCTIONS");
  assert.deepEqual(sentMessages[1], { role: "user", content: "do the thing" });
  // Tool definitions carry no hidden instructions.
  for (const tool of server.requests[0].body.tools) {
    assert.equal(tool.type, "function");
  }
});

test("agent sends no system message when no instruction files are configured", async (t) => {
  const server = await startMockLlm(() => textResponse("ok"));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url);
  const agent = createAgent({ config });
  await agent.run("hello");

  const messages = server.requests[0].body.messages;
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0], { role: "user", content: "hello" });
  assert.ok(!messages.some((m) => m.role === "system"));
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

  const config = await makeConfig(t, server.url, {}, dir);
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

  const config = await makeConfig(t, server.url);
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

test("agent trims the conversation to contextLimit before each request", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "huge.txt"), "z".repeat(20_000), "utf8");

  const server = await startMockLlm((body, index) => {
    if (index < 3) {
      return toolCallsResponse([{ id: `c${index}`, name: "read_file", arguments: { path: "huge.txt" } }]);
    }
    return textResponse("done");
  });
  t.after(() => server.close());

  const config = await makeConfig(t, server.url, { contextLimit: 2000 }, dir);
  const events = [];
  const agent = createAgent({ config, onEvent: (event) => events.push(event) });
  assert.equal(await agent.run("read the huge file"), "done");

  // Every request respects the budget (estimated as bytes/4 + overhead).
  for (const request of server.requests) {
    const messages = request.body.messages;
    let tokens = 0;
    for (const m of messages) {
      tokens += 4;
      if (m.content) tokens += Math.ceil(Buffer.byteLength(m.content, "utf8") / 4);
      if (m.tool_calls) tokens += Math.ceil(Buffer.byteLength(JSON.stringify(m.tool_calls), "utf8") / 4);
    }
    assert.ok(tokens <= 2000, `request used ~${tokens} tokens (limit 2000)`);
  }
  const trimEvents = events.filter((e) => e.type === "context_trimmed");
  assert.ok(trimEvents.length > 0, "expected context_trimmed events");
  assert.equal(trimEvents[0].contextLimit, 2000);
  // Earlier tool results were dropped or truncated; the conversation still progressed.
  const lastMessages = server.requests.at(-1).body.messages;
  const toolResults = lastMessages.filter((m) => m.role === "tool");
  assert.ok(toolResults.length >= 1, "newest tool result is kept");
  assert.ok(lastMessages.some((m) => m.role === "user" && m.content === "read the huge file"));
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

  const config = await makeConfig(t, server.url, { subagent: { maxDepth: 2, maxSteps: 5 } }, dir);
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
  assert.equal(subagentRequest.body.messages.filter((m) => m.role === "system").length, 0);
  assert.ok(subagentRequest.body.tools.some((tool) => tool.function.name === "delegate_to_subagent"));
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

test("agent passes tool definitions with the five requested tools on every request", async (t) => {
  const server = await startMockLlm(() => textResponse("ok"));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url);
  await createAgent({ config }).run("hi");
  const toolNames = server.requests[0].body.tools.map((tool) => tool.function.name).sort();
  assert.deepEqual(toolNames, [
    "create_or_edit_file",
    "delegate_to_subagent",
    "execute_command",
    "read_file",
    "search",
  ]);
});
