import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { createAgent, repairToolName, describesUnperformedToolCall } from "../src/agent.js";
import { parseToolArguments } from "../src/llm.js";
import { resolveConfig, DEFAULT_CONFIG, TOOL_DESCRIPTION_MODES } from "../src/config.js";
import { ConfigError } from "../src/errors.js";
import { shellEnvironmentGuidance } from "../src/command-policy.js";
import { createTools, toOpenAiTools } from "../src/tools/index.js";
import { estimateTokens } from "../src/context.js";
import { startMockLlm, textResponse, toolCallsResponse } from "../test-support/mock-llm.js";

async function makeTempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tca-small-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function makeConfig(t, llmUrl, extra = {}, workspace) {
  const dir = workspace ?? (await makeTempDir(t));
  return resolveConfig(
    {
      llm: { url: llmUrl, model: "mock-model", timeoutMs: 5_000 },
      workspace: dir,
      projectMap: { enabled: false },
      cache: { enabled: false },
      subagent: { delegateReads: false },
      ...extra,
    },
    { baseDir: dir },
  );
}

/** A raw chat-completions response with the tool call arguments given verbatim. */
function rawToolCall(name, rawArguments, id = "c1") {
  return {
    body: {
      choices: [
        {
          message: { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: rawArguments } }] },
          finish_reason: "tool_calls",
        },
      ],
    },
  };
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

test("toolDescriptions and toolCallReminder: defaults and validation", async (t) => {
  const dir = await makeTempDir(t);
  assert.equal(DEFAULT_CONFIG.toolDescriptions, "full");
  assert.equal(DEFAULT_CONFIG.toolCallReminder, true);
  assert.deepEqual([...TOOL_DESCRIPTION_MODES], ["full", "compact"]);
  const base = { llm: { url: "http://127.0.0.1:1/v1", model: "m" }, workspace: dir };

  const defaults = await resolveConfig(base, { baseDir: dir });
  assert.equal(defaults.toolDescriptions, "full");
  assert.equal(defaults.toolCallReminder, true);

  const set = await resolveConfig({ ...base, toolDescriptions: "compact", toolCallReminder: false }, { baseDir: dir });
  assert.equal(set.toolDescriptions, "compact");
  assert.equal(set.toolCallReminder, false);

  await assert.rejects(
    () => resolveConfig({ ...base, toolDescriptions: "short" }, { baseDir: dir }),
    (error) => error instanceof ConfigError && /toolDescriptions must be "full" or "compact"\. Received "short"/.test(error.message),
  );
  await assert.rejects(
    () => resolveConfig({ ...base, toolCallReminder: "yes" }, { baseDir: dir }),
    (error) => error instanceof ConfigError && /toolCallReminder must be a boolean\. Received "yes"/.test(error.message),
  );
});

// ---------------------------------------------------------------------------
// Compact tool descriptions
// ---------------------------------------------------------------------------

test("toolDescriptions \"compact\" keeps every tool, schema and behaviour but roughly halves the description tokens", async (t) => {
  const dir = await makeTempDir(t);
  const base = { llm: { url: "http://127.0.0.1:1/v1", model: "m" }, workspace: dir, projectMap: { enabled: false }, cache: { enabled: false } };
  const noop = { runSubagent: async () => "", runSubagents: async () => [], readWithSubagent: async () => "" };
  const sizeOf = (tools) => toOpenAiTools(tools).reduce((sum, tool) => sum + estimateTokens(JSON.stringify(tool)), 0);

  for (const subagentEnabled of [true, false]) {
    const full = createTools({ config: await resolveConfig({ ...base, subagent: { enabled: subagentEnabled } }, { baseDir: dir }), ...noop });
    const compact = createTools({
      config: await resolveConfig({ ...base, subagent: { enabled: subagentEnabled }, toolDescriptions: "compact" }, { baseDir: dir }),
      ...noop,
    });
    assert.deepEqual(
      compact.map((tool) => tool.name),
      full.map((tool) => tool.name),
      "same tools in the same order",
    );
    for (let i = 0; i < full.length; i++) {
      const f = full[i];
      const c = compact[i];
      assert.equal(c.parallelSafe, f.parallelSafe);
      assert.equal(c.delegated, f.delegated);
      assert.equal(typeof c.execute, "function");
      assert.deepEqual(Object.keys(c.parameters.properties), Object.keys(f.parameters.properties), `${f.name}: same parameters`);
      assert.deepEqual(c.parameters.required, f.parameters.required);
      for (const key of Object.keys(f.parameters.properties)) {
        const { description: _fd, ...fullSchema } = f.parameters.properties[key];
        const { description: _cd, ...compactSchema } = c.parameters.properties[key];
        assert.deepEqual(compactSchema, fullSchema, `${f.name}.${key}: same type and constraints`);
        assert.ok(typeof c.parameters.properties[key].description === "string" && c.parameters.properties[key].description.length > 0);
      }
      assert.ok(c.description.length < f.description.length * (f.name === "execute_command" ? 0.9 : 0.6), `${f.name}: compact description is much shorter (${c.description.length} vs ${f.description.length})`);
      assert.match(c.description, f.name === "execute_command" || f.name === "delegate_to_subagent" || f.name === "update_todos" || f.name === "manage_process" ? /./ : /the only way to/);
    }
    const ratio = sizeOf(compact) / sizeOf(full);
    assert.ok(ratio < 0.70, `compact tool payload is ${Math.round(ratio * 100)}% of the full one`);
  }

  // The delegated read_file flavour keeps its purpose/paths wording; the
  // direct flavour talks about whole-file reads.
  const delegated = createTools({ config: await resolveConfig({ ...base, toolDescriptions: "compact" }, { baseDir: dir }), ...noop });
  assert.match(delegated[0].description, /purpose/);
  const direct = createTools({ config: await resolveConfig({ ...base, toolDescriptions: "compact", subagent: { delegateReads: false } }, { baseDir: dir }), ...noop });
  assert.match(direct[0].description, /Omit offset and limit to read the whole file/);
  assert.doesNotMatch(direct[0].description, /purpose/);

  // Config-dependent parts survive in short form.
  const open = createTools({
    config: await resolveConfig(
      { ...base, toolDescriptions: "compact", commandPolicy: { fileReads: "allow", fileWrites: "allow", deletes: "allow", search: "allow", listing: "allow" }, approval: { delete_path: "never" } },
      { baseDir: dir },
    ),
    ...noop,
  });
  const shell = open.find((tool) => tool.name === "execute_command");
  assert.doesNotMatch(shell.description, /Not for/);
  assert.doesNotMatch(open.find((tool) => tool.name === "delete_path").description, /approve/);
  const warnOnly = createTools({
    config: await resolveConfig({ ...base, toolDescriptions: "compact", commandPolicy: { fileReads: "warn", fileWrites: "allow", deletes: "allow", search: "allow", listing: "allow" } }, { baseDir: dir }),
    ...noop,
  });
  const warnShell = warnOnly.find((tool) => tool.name === "execute_command").description;
  assert.match(warnShell, /Prefer dedicated tools.*reading files \(use read_file\).*run with a warning/);
  assert.doesNotMatch(warnShell, /blocked/);
  assert.match(shell.parameters.properties.timeoutMs.description, /defaults to 30000/, "configured values stay in parameter texts");
});

test("compact descriptions are what the model receives and the tools still work", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "a.txt"), "hello\n", "utf8");
  const server = await startMockLlm((body, index) => {
    if (index === 0) {
      const readTool = body.tools.find((tool) => tool.function.name === "read_file");
      assert.match(readTool.function.description, /^Read a text file in the workspace \(the only way to read files/);
      assert.equal(readTool.function.parameters.properties.path.description, "File path relative to the workspace.");
      return toolCallsResponse([{ id: "c1", name: "read_file", arguments: { path: "a.txt" } }]);
    }
    assert.equal(body.messages.find((m) => m.role === "tool").content, "hello\n");
    return textResponse("ok");
  });
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { toolDescriptions: "compact" }, dir);
  assert.equal(await createAgent({ config }).run("read a.txt"), "ok");
});

// ---------------------------------------------------------------------------
// Tool-call repair
// ---------------------------------------------------------------------------

test("parseToolArguments repairs double-encoded JSON, surrounding text/fences and trailing commas, and names each repair", () => {
  assert.deepEqual(parseToolArguments('{"path":"a.js"}'), { args: { path: "a.js" }, repairs: [] });
  assert.deepEqual(parseToolArguments(""), { args: {}, repairs: [] });
  assert.deepEqual(parseToolArguments('"{\\"path\\":\\"a.js\\"}"'), { args: { path: "a.js" }, repairs: ["double-encoded"] });
  assert.deepEqual(parseToolArguments('```json\n{"path": "a.js"}\n```'), { args: { path: "a.js" }, repairs: ["extra-text"] });
  assert.deepEqual(parseToolArguments('<tool_call>{"path":"a.js"}</tool_call>'), { args: { path: "a.js" }, repairs: ["extra-text"] });
  assert.deepEqual(parseToolArguments('{"path":"a.js"} I will now read the file.'), { args: { path: "a.js" }, repairs: ["extra-text"] });
  assert.deepEqual(parseToolArguments('{"pattern": "x",}'), { args: { pattern: "x" }, repairs: ["trailing-commas"] });
  assert.deepEqual(parseToolArguments('```json\n{"paths": ["a", "b",],}\n```'), { args: { paths: ["a", "b"] }, repairs: ["trailing-commas", "extra-text"] });
  // Commas and braces inside strings are untouched.
  assert.deepEqual(parseToolArguments('{"content":"a,}\\"b", "x": [1,],}'), { args: { content: 'a,}"b', x: [1] }, repairs: ["trailing-commas"] });
  assert.deepEqual(parseToolArguments('{"content":"x}"} trailing'), { args: { content: "x}" }, repairs: ["extra-text"] });
  // Still invalid → the usual error result, nothing invented.
  assert.deepEqual(parseToolArguments("{oops"), { args: { __parseError: "Invalid JSON in tool arguments: {oops" }, repairs: [] });
  assert.deepEqual(parseToolArguments('{"path":"a.js"'), { args: { __parseError: 'Invalid JSON in tool arguments: {"path":"a.js"' }, repairs: [] });
  assert.deepEqual(parseToolArguments("[1,2]"), { args: { __parseError: "Tool arguments must be a JSON object." }, repairs: [] });
  assert.deepEqual(parseToolArguments('"just a string"'), { args: { __parseError: "Tool arguments must be a JSON object." }, repairs: [] });
});

test("repairToolName tolerates case, separators, prefixes, () and common aliases, never inventing tools", () => {
  const names = ["read_file", "create_or_edit_file", "delete_path", "search", "list_files", "execute_command"];
  assert.equal(repairToolName("read_file", names), "read_file");
  assert.equal(repairToolName("Read_File", names), "read_file");
  assert.equal(repairToolName("read-file", names), "read_file");
  assert.equal(repairToolName("read file", names), "read_file");
  assert.equal(repairToolName("functions.read_file", names), "read_file");
  assert.equal(repairToolName("tools:search", names), "search");
  assert.equal(repairToolName("list_files()", names), "list_files");
  assert.equal(repairToolName("bash", names), "execute_command");
  assert.equal(repairToolName("shell", names), "execute_command");
  assert.equal(repairToolName("grep", names), "search");
  assert.equal(repairToolName("ls", names), "list_files");
  assert.equal(repairToolName("write_file", names), "create_or_edit_file");
  assert.equal(repairToolName("edit_file", names), "create_or_edit_file");
  assert.equal(repairToolName("delete_file", names), "delete_path");
  assert.equal(repairToolName("cat", names), "read_file");
  assert.equal(repairToolName("delegate", names), null, "alias of a tool that is not registered");
  assert.equal(repairToolName("delegate", [...names, "delegate_to_subagent"]), "delegate_to_subagent");
  assert.equal(repairToolName("no_such_tool", names), null);
  assert.equal(repairToolName("", names), null);
  assert.equal(repairToolName("   ", names), null);
});

test("agent repairs aliased tool names and malformed arguments, runs the tool, records the clean call and emits tool_call_repaired", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "a.txt"), "hello\n", "utf8");
  const server = await startMockLlm((body, index) => {
    if (index === 0) return rawToolCall("Read-File", '```json\n{"path": "a.txt",}\n```');
    if (index === 1) {
      const toolMessage = body.messages.find((m) => m.role === "tool");
      assert.equal(toolMessage.name, "read_file");
      assert.equal(toolMessage.content, "hello\n");
      const assistant = body.messages.find((m) => m.role === "assistant");
      assert.equal(assistant.tool_calls[0].function.name, "read_file", "history holds the repaired name");
      assert.equal(assistant.tool_calls[0].function.arguments, '{"path":"a.txt"}', "history holds clean JSON");
      return rawToolCall("bash", '"{\\"command\\":\\"echo hi\\"}"', "c2");
    }
    const toolMessages = body.messages.filter((m) => m.role === "tool");
    assert.equal(toolMessages[1].name, "execute_command");
    assert.match(toolMessages[1].content, /stdout:\nhi/);
    return textResponse("done");
  });
  t.after(() => server.close());

  const events = [];
  const config = await makeConfig(t, server.url, {}, dir);
  const agent = createAgent({ config, onEvent: (event) => events.push(event) });
  assert.equal(await agent.run("go"), "done");

  const repaired = events.filter((event) => event.type === "tool_call_repaired");
  assert.deepEqual(
    repaired.map((event) => ({ step: event.step, id: event.id, name: event.name, from: event.from, repairs: event.repairs })),
    [
      { step: 1, id: "c1", name: "read_file", from: "Read-File", repairs: ['name "Read-File" → read_file', "trailing-commas", "extra-text"] },
      { step: 2, id: "c2", name: "execute_command", from: "bash", repairs: ['name "bash" → execute_command', "double-encoded"] },
    ],
  );
  const calls = events.filter((event) => event.type === "tool_call");
  assert.deepEqual(
    calls.map((event) => [event.name, event.arguments]),
    [
      ["read_file", { path: "a.txt" }],
      ["execute_command", { command: "echo hi" }],
    ],
  );
});

test("unknown tool names and unrepairable arguments still reach the model as error results (no repair event)", async (t) => {
  const server = await startMockLlm((body, index) => {
    if (index === 0) {
      return {
        body: {
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  { id: "c1", type: "function", function: { name: "frobnicate", arguments: "{}" } },
                  { id: "c2", type: "function", function: { name: "read_file", arguments: "{oops" } },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        },
      };
    }
    const toolMessages = body.messages.filter((m) => m.role === "tool");
    assert.match(toolMessages[0].content, /Unknown tool "frobnicate"\. Available tools: read_file, create_or_edit_file/);
    assert.match(toolMessages[1].content, /Invalid JSON in tool arguments: \{oops/);
    return textResponse("recovered");
  });
  t.after(() => server.close());
  const events = [];
  const config = await makeConfig(t, server.url);
  assert.equal(await createAgent({ config, onEvent: (event) => events.push(event) }).run("x"), "recovered");
  assert.equal(events.filter((event) => event.type === "tool_call_repaired").length, 0);
});

// ---------------------------------------------------------------------------
// Tool-call reminder
// ---------------------------------------------------------------------------

test("describesUnperformedToolCall flags textual tool calls and announced actions, not answers or questions", () => {
  const names = ["read_file", "create_or_edit_file", "delete_path", "search", "list_files", "execute_command"];
  const yes = [
    "I'll start by reading src/app.js to understand the structure.",
    "Let me check the tests first.",
    "First, I will look at package.json.",
    "I need to read the file before editing it.",
    '<tool_call>{"name": "read_file", "arguments": {"path": "a.js"}}</tool_call>',
    '```json\n{"name": "search", "arguments": {"pattern": "foo"}}\n```',
    "I would use read_file on src/app.js.",
    'search("TODO")',
  ];
  const no = [
    "",
    "   ",
    "ok",
    "The project is a CLI coding agent written in Node.js with no runtime dependencies.",
    "Done: added the null check in parse() and the tests pass.",
    "I'll leave the formatting as it is since the linter is happy.",
    "Should I also update the README?",
    "I'm going to read it now — shall I proceed?",
    "Let me know if you want more detail.",
    "There are 3 TODO comments; the search found them in app.js and db.js.",
  ];
  for (const text of yes) assert.equal(describesUnperformedToolCall(text, names), true, `should flag: ${text}`);
  for (const text of no) assert.equal(describesUnperformedToolCall(text, names), false, `should not flag: ${text}`);
  assert.equal(describesUnperformedToolCall('search("x")', ["read_file"]), false, "search( only counts when a search tool exists");
});

test("agent reminds the model once when it describes a tool action without calling a tool, then accepts its answer", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "a.txt"), "hello\n", "utf8");
  const server = await startMockLlm((body, index) => {
    if (index === 0) return textResponse("I'll start by reading a.txt.");
    if (index === 1) {
      assert.equal(body.messages[0].role, "system");
      assert.match(body.messages[0].content, /did not call any tool.*Make the tool call now/);
      assert.equal(body.messages.at(-1).role, "assistant");
      assert.equal(body.messages.at(-1).content, "I'll start by reading a.txt.");
      return toolCallsResponse([{ id: "c1", name: "read_file", arguments: { path: "a.txt" } }]);
    }
    // The reminder was transient: it is not part of the later history.
    assert.equal(body.messages.filter((m) => m.role === "system" && /did not call any tool/.test(m.content)).length, 0);
    return textResponse("a.txt says hello");
  });
  t.after(() => server.close());

  const events = [];
  const config = await makeConfig(t, server.url, {}, dir);
  const agent = createAgent({ config, onEvent: (event) => events.push(event) });
  assert.equal(await agent.run("what is in a.txt?"), "a.txt says hello");
  assert.equal(server.requests.length, 3);
  assert.deepEqual(
    events.filter((event) => ["assistant", "tool_call_reminder", "final"].includes(event.type)).map((event) => [event.type, event.step, event.content]),
    [
      ["assistant", 1, "I'll start by reading a.txt."],
      ["tool_call_reminder", 1, "I'll start by reading a.txt."],
      ["final", 3, "a.txt says hello"],
    ],
  );
  // History: user, prose assistant, assistant tool call, tool result, final — no stray system message.
  assert.deepEqual(
    agent.messages.map((m) => m.role),
    ["user", "assistant", "assistant", "tool", "assistant"],
  );
});

test("the reminder fires at most once per run and never after a tool call, a question, or with toolCallReminder false", async (t) => {
  const mock = async (responder) => {
    const server = await startMockLlm(responder);
    t.after(() => server.close());
    return server;
  };

  // 1. Two prose replies in a row: the second is accepted as final.
  let server = await mock((body, index) => textResponse(index === 0 ? "Let me check the file first." : "I will read it later."));
  let config = await makeConfig(t, server.url);
  assert.equal(await createAgent({ config }).run("x"), "I will read it later.");
  assert.equal(server.requests.length, 2);

  // 2. After a tool call a prose reply is the normal end, whatever it says.
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "a.txt"), "x\n", "utf8");
  server = await mock((body, index) =>
    index === 0 ? toolCallsResponse([{ id: "c1", name: "read_file", arguments: { path: "a.txt" } }]) : textResponse("I'll now check the other file."),
  );
  config = await makeConfig(t, server.url, {}, dir);
  assert.equal(await createAgent({ config }).run("x"), "I'll now check the other file.");
  assert.equal(server.requests.length, 2);

  // 3. A question to the user is final.
  server = await mock(() => textResponse("I'll need to read config.json — is that okay?"));
  config = await makeConfig(t, server.url);
  assert.equal(await createAgent({ config }).run("x"), "I'll need to read config.json — is that okay?");
  assert.equal(server.requests.length, 1);

  // 4. Disabled by configuration.
  server = await mock(() => textResponse("I'll start by reading a.txt."));
  config = await makeConfig(t, server.url, { toolCallReminder: false });
  const events = [];
  assert.equal(await createAgent({ config, onEvent: (event) => events.push(event) }).run("x"), "I'll start by reading a.txt.");
  assert.equal(server.requests.length, 1);
  assert.equal(events.filter((event) => event.type === "tool_call_reminder").length, 0);

  // 5. A second run of the same agent gets its own reminder.
  server = await mock((body, index) => textResponse(index % 2 === 0 ? "I'll start by listing files." : "final"));
  config = await makeConfig(t, server.url);
  const agent = createAgent({ config });
  assert.equal(await agent.run("one"), "final");
  assert.equal(await agent.run("two"), "final");
  assert.equal(server.requests.length, 4);
});

test("the small-model example config loads and the example instructions exist", async (t) => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const raw = JSON.parse(await fs.readFile(path.join(root, "examples", "config.small-model.json"), "utf8"));
  const config = await resolveConfig({ ...raw, cache: { enabled: false } }, { baseDir: root });
  assert.equal(config.toolDescriptions, "compact");
  assert.equal(config.toolCallReminder, true);
  assert.equal(config.subagent.enabled, false);
  assert.equal(config.parallelToolCalls, false);
  assert.deepEqual(
    config.instructions.map((file) => file.path),
    ["instructions_examples/small-model.md", "instructions_examples/project.md"],
  );
  assert.match(config.instructionsText, /Call ONE tool at a time/);
  assert.ok(estimateTokens(config.instructionsText) < 500, "the small-model instructions stay short");
});


test("requests include OS and config-specific shell policy in full and compact schemas", async (t) => {
  const dir = await makeTempDir(t);
  const policy = { fileReads: "block", fileWrites: "allow", deletes: "allow", search: "warn", listing: "block" };
  for (const mode of ["full", "compact"]) {
    const server = await startMockLlm(() => textResponse("done"));
    t.after(() => server.close());
    const config = await makeConfig(t, server.url, { toolDescriptions: mode, commandPolicy: policy, subagent: { enabled: false }, toolCallReminder: false }, dir);
    await createAgent({ config }).run("hello");
    const body = server.requests[0].body;
    const shell = body.tools.find((tool) => tool.function.name === "execute_command").function.description;
    assert.match(shell, /^Do not use execute_command for reading files \(use read_file\), listing directories \(use list_files\); classified commands are blocked\./);
    assert.match(shell, /searching files \(use search\); classified commands run with a warning/);
    assert.doesNotMatch(shell, /writing or editing files|deleting files or directories/);
    const system = body.messages.find((message) => message.role === "system").content;
    assert.ok(system.includes(shellEnvironmentGuidance()));
    assert.match(system, /reading files \(use read_file\)/);
    assert.match(system, /searching files \(use search\); classified commands run with a warning/);
  }
});

test("shell environment guidance distinguishes Windows cmd from Unix", () => {
  assert.match(shellEnvironmentGuidance("win32"), /Windows.*ComSpec.*cmd\.exe.*not necessarily PowerShell or a Unix shell/);
  assert.match(shellEnvironmentGuidance("linux"), /linux.*\/bin\/sh/);
});


test("blocked shell reads still return a correction and the agent can use read_file", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "a.txt"), "content\n");
  const server = await startMockLlm((body, index) => {
    assert.match(body.messages.find((m) => m.role === "system").content, /reading files \(use read_file\)/);
    if (index === 0) return toolCallsResponse([{ id: "c1", name: "execute_command", arguments: { command: "cat a.txt" } }]);
    if (index === 1) {
      assert.match(body.messages.find((m) => m.role === "tool").content, /Blocked by commandPolicy\.fileReads/);
      return toolCallsResponse([{ id: "c2", name: "read_file", arguments: { path: "a.txt" } }]);
    }
    assert.equal(body.messages.filter((m) => m.role === "tool").at(-1).content, "content\n");
    return textResponse("done");
  });
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, { subagent: { enabled: false } }, dir);
  assert.equal(await createAgent({ config }).run("read a.txt"), "done");
});
