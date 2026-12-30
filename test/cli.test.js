import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { startMockGithub } from "../test-support/mock-github.js";
import { createSessionStore } from "../src/session-store.js";
import { workspaceKey } from "../src/report-cache.js";
import { startMockLlm, textResponse, toolCallsResponse } from "../test-support/mock-llm.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "bin", "terminal-code-agent.js");

async function makeTempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tca-cli-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  t.after(() => fs.rm(`${dir}-cfg`, { recursive: true, force: true }));
  return dir;
}

function runCli(args, { cwd, input, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      // Keep the user config directory (credentials, report cache) per test
      // and outside the workspace, unless a test sets its own.
      env: { ...process.env, TERMINAL_CODE_AGENT_CONFIG_DIR: `${cwd}-cfg`, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

test("CLI runs a task from arguments and prints the agent's final answer", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm((body, index) => {
    if (index === 0) {
      return toolCallsResponse([{ id: "c1", name: "create_or_edit_file", arguments: { path: "note.txt", content: "hello" } }]);
    }
    return textResponse("Created note.txt");
  });
  t.after(() => server.close());

  await fs.writeFile(path.join(dir, "agent.md"), "TEST INSTRUCTIONS", "utf8");
  await fs.writeFile(
    path.join(dir, "config.json"),
    JSON.stringify({
      instructions: ["agent.md"],
      projectMap: { enabled: true },
      llm: { url: server.url, model: "mock-model" },
      contextLimit: 8000,
    }),
    "utf8",
  );

  const result = await runCli(["--config", "config.json", "create note.txt"], { cwd: dir });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.trim(), "Created note.txt");
  assert.equal(await fs.readFile(path.join(dir, "note.txt"), "utf8"), "hello");
  // The instruction file is sent verbatim as the system message; no hidden text.
  assert.equal(server.requests[0].body.messages[0].role, "system");
  assert.match(server.requests[0].body.messages[0].content, /^TEST INSTRUCTIONS\n\n\[project map/);
  // Default config file is config.json when -c is omitted.
  const viaDefault = await runCli(["create note.txt"], { cwd: dir });
  assert.equal(viaDefault.code, 0, viaDefault.stderr);
});

test("CLI reads the task from stdin and supports --verbose", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm(() => textResponse("stdin answer"));
  t.after(() => server.close());
  await fs.writeFile(
    path.join(dir, "config.json"),
    JSON.stringify({ llm: { url: server.url, model: "m" } }),
    "utf8",
  );

  const result = await runCli(["--verbose"], { cwd: dir, input: "task from stdin\n" });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.trim(), "stdin answer");
  assert.match(result.stderr, /\[llm\] request \(step 1\/\d+, ~\d+ tokens/);
  assert.equal(server.requests[0].body.messages.at(-1).content, "task from stdin");
});

test("CLI reports configuration errors with exit code 2 and a clear message", async (t) => {
  const dir = await makeTempDir(t);

  const missing = await runCli(["--config", "nope.json", "task"], { cwd: dir });
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /Configuration error: Configuration file not found/);

  await fs.writeFile(path.join(dir, "bad-url.json"), JSON.stringify({ llm: { url: "not-a-url" } }), "utf8");
  const badUrl = await runCli(["--config", "bad-url.json", "task"], { cwd: dir });
  assert.equal(badUrl.code, 2);
  assert.match(badUrl.stderr, /Configuration error: Invalid configuration: llm\.url "not-a-url" is not a valid URL/);

  await fs.writeFile(
    path.join(dir, "bad-instr.json"),
    JSON.stringify({ instructions: ["a.md", "missing.md"], llm: { url: "http://127.0.0.1:9/chat" } }),
    "utf8",
  );
  await fs.writeFile(path.join(dir, "a.md"), "ok", "utf8");
  const badInstr = await runCli(["--config", "bad-instr.json", "task"], { cwd: dir });
  assert.equal(badInstr.code, 2);
  assert.match(badInstr.stderr, /Configuration error: Instruction file not found: .*missing\.md.*instructions\[1\]/);

  const noTask = await runCli(["--config", "bad-url.json"], { cwd: dir });
  assert.equal(noTask.code, 2);

  await fs.writeFile(
    path.join(dir, "valid.json"),
    JSON.stringify({ llm: { url: "http://127.0.0.1:9/chat" } }),
    "utf8",
  );
  const emptyTask = await runCli(["--config", "valid.json"], { cwd: dir, input: "" });
  assert.equal(emptyTask.code, 2);
  assert.match(emptyTask.stderr, /Error: no task provided/);
});

test("CLI -w overrides the workspace from the config file", async (t) => {
  const dir = await makeTempDir(t);
  const work = path.join(dir, "work");
  await fs.mkdir(work);
  const server = await startMockLlm((body, index) => {
    if (index === 0) {
      return toolCallsResponse([{ id: "c1", name: "create_or_edit_file", arguments: { path: "made-here.txt", content: "x" } }]);
    }
    return textResponse("done");
  });
  t.after(() => server.close());
  await fs.writeFile(
    path.join(dir, "config.json"),
    JSON.stringify({ llm: { url: server.url, model: "m" }, workspace: "does-not-exist" }),
    "utf8",
  );

  const result = await runCli(["-c", "config.json", "-w", "work", "make a file"], { cwd: dir });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.trim(), "done");
  assert.equal(await fs.readFile(path.join(work, "made-here.txt"), "utf8"), "x");
});

test("CLI reports LLM errors with exit code 3", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm(() => ({ status: 502, body: { error: "upstream down" } }));
  t.after(() => server.close());
  await fs.writeFile(
    path.join(dir, "config.json"),
    JSON.stringify({ llm: { url: server.url, model: "m", timeoutMs: 2000 } }),
    "utf8",
  );
  const result = await runCli(["do something"], { cwd: dir });
  assert.equal(result.code, 3);
  assert.match(result.stderr, /LLM error: LLM endpoint .* returned HTTP 502/);
});

test("CLI shows help and version", async () => {
  const help = await runCli(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /Usage: terminal-code-agent/);
  assert.match(help.stdout, /--config <file>/);
  const version = await runCli(["--version"]);
  assert.equal(version.code, 0);
  assert.match(version.stdout, /^\d+\.\d+\.\d+/);
  const unknown = await runCli(["--bogus"]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /Unknown option: --bogus/);
});

test("CLI --once streams streamed content to stdout", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm(() => ({
    sse: [
      { choices: [{ index: 0, delta: { content: "Hello, " }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: "streamed world" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ],
  }));
  t.after(() => server.close());
  await fs.writeFile(
    path.join(dir, "config.json"),
    JSON.stringify({ llm: { url: server.url, model: "m" } }),
    "utf8",
  );
  const result = await runCli(["--once", "say hi"], { cwd: dir });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "Hello, streamed world\n");
  assert.equal(server.requests[0].body.stream, true);
});

test("CLI --no-stream requests a non-streaming completion and prints it", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm(() => textResponse("plain answer"));
  t.after(() => server.close());
  await fs.writeFile(
    path.join(dir, "config.json"),
    JSON.stringify({ llm: { url: server.url, model: "m" } }),
    "utf8",
  );
  const result = await runCli(["--no-stream", "say hi"], { cwd: dir });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "plain answer\n");
  assert.equal(server.requests[0].body.stream, false);
});

test("CLI --chat keeps the session open for continuous multi-turn chats", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm((body, index) => textResponse(`reply ${index + 1}`));
  t.after(() => server.close());
  await fs.writeFile(
    path.join(dir, "config.json"),
    JSON.stringify({ projectMap: { enabled: false }, llm: { url: server.url, model: "m", stream: false } }),
    "utf8",
  );

  // First line is the initial task; the rest are follow-up messages, then /exit.
  const input = "first task\nsecond message\nthird message\n/exit\nnever read\n";
  const result = await runCli(["--chat", "--no-stream"], { cwd: dir, input });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /reply 1\n/);
  assert.match(result.stdout, /reply 2\n/);
  assert.match(result.stdout, /reply 3\n/);
  assert.ok(!result.stdout.includes("reply 4"), "/exit stopped the loop");
  assert.equal(server.requests.length, 3, "one LLM request per chat message");

  // Each request carries the accumulating conversation.
  assert.deepEqual(
    server.requests[1].body.messages.filter((m) => m.role !== "system").map((m) => m.content),
    ["first task", "reply 1", "second message"],
  );
  assert.deepEqual(
    server.requests[2].body.messages.filter((m) => m.role !== "system").map((m) => m.content),
    ["first task", "reply 1", "second message", "reply 2", "third message"],
  );
});

test("CLI chat mode supports /new, /help, unknown commands, and continues after errors", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm((body, index) => {
    if (index === 1) return { status: 500, body: { error: "temporary failure" } };
    return textResponse(`answer ${index + 1}`);
  });
  t.after(() => server.close());
  await fs.writeFile(
    path.join(dir, "config.json"),
    JSON.stringify({ projectMap: { enabled: false }, llm: { url: server.url, model: "m", stream: false, maxRetries: 0 } }),
    "utf8",
  );

  const input = ["/help", "hello", "broken turn", "/new", "after reset", "/nope", "/stream off", "/quit"].join("\n") + "\n";
  const result = await runCli(["--chat", "--no-stream"], { cwd: dir, input });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Commands:/);
  assert.match(result.stdout, /answer 1/);
  assert.match(result.stderr, /LLM error: LLM endpoint .* returned HTTP 500/);
  assert.match(result.stderr, /Started a new conversation/);
  assert.match(result.stdout, /answer 3/);
  assert.match(result.stderr, /Unknown command: \/nope/);
  assert.match(result.stderr, /Streaming: off/);

  // "broken turn" failed; /new cleared history; the reset request starts fresh.
  const afterReset = server.requests.at(-1).body.messages;
  assert.deepEqual(afterReset.filter((m) => m.role !== "system"), [{ role: "user", content: "after reset" }]);
});

test("CLI chat mode resumes an interrupted or failed task with /continue", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm((body, index) => {
    if (index === 0) return toolCallsResponse([{ id: "c1", name: "search", arguments: { pattern: "zzz" } }]);
    if (index === 1) return { status: 500, body: { error: "temporary failure" } };
    return textResponse(`done ${index + 1}`);
  });
  t.after(() => server.close());
  await fs.writeFile(
    path.join(dir, "config.json"),
    JSON.stringify({ projectMap: { enabled: false }, llm: { url: server.url, model: "m", stream: false, maxRetries: 0 } }),
    "utf8",
  );

  const input = ["/continue", "long task", "/continue", "/continue", "/exit"].join("\n") + "\n";
  const result = await runCli(["--chat", "--no-stream"], { cwd: dir, input });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /Nothing to continue: the last task finished/);
  assert.match(result.stderr, /HTTP 500.*Type \/continue to resume, or \/new to start over\./);
  assert.match(result.stdout, /done 3/);
  // The resume request keeps the recorded progress and appends the continue message.
  const resumed = server.requests[2].body.messages;
  assert.deepEqual(
    resumed.map((m) => m.role),
    ["system", "user", "assistant", "tool", "user"],
  );
  assert.equal(resumed[1].content, "long task");
  assert.equal(resumed[4].content, "Continue the interrupted work from where it stopped.");
  // After a successful resume there is nothing left to continue.
  assert.equal((result.stderr.match(/Nothing to continue/g) ?? []).length, 2);
  assert.equal(server.requests.length, 3);
});

test("CLI chat mode with a task argument runs the task then reads follow-ups", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm((body, index) => textResponse(`turn ${index + 1}`));
  t.after(() => server.close());
  await fs.writeFile(
    path.join(dir, "config.json"),
    JSON.stringify({ projectMap: { enabled: false }, llm: { url: server.url, model: "m", stream: false } }),
    "utf8",
  );
  const result = await runCli(["--chat", "--no-stream", "initial task"], { cwd: dir, input: "follow up\n/exit\n" });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /turn 1/);
  assert.match(result.stdout, /turn 2/);
  assert.deepEqual(
    server.requests[1].body.messages.filter((m) => m.role !== "system").map((m) => m.content),
    ["initial task", "turn 1", "follow up"],
  );

  // --once and --chat are mutually exclusive.
  const both = await runCli(["--once", "--chat", "x"], { cwd: dir });
  assert.equal(both.code, 2);
  assert.match(both.stderr, /--once and --chat cannot be combined/);
});

test("CLI chat mode streams deltas to stdout in order", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm((body, index) => ({
    sse: [
      { choices: [{ index: 0, delta: { content: `stream ${index + 1} ` }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: "part" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ],
  }));
  t.after(() => server.close());
  await fs.writeFile(
    path.join(dir, "config.json"),
    JSON.stringify({ llm: { url: server.url, model: "m" } }),
    "utf8",
  );
  const result = await runCli(["--chat", "first"], { cwd: dir, input: "second\n/exit\n" });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "stream 1 part\nstream 2 part\n");
  assert.equal(server.requests[0].body.stream, true);
});

test("CLI status lines summarize tool calls and flag failed tools (non-verbose)", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "data.txt"), "hello world\n", "utf8");
  const server = await startMockLlm((body, index) => {
    if (index === 0) {
      return toolCallsResponse([
        { id: "c1", name: "read_file", arguments: { path: "data.txt", offset: 1, limit: 5 } },
        { id: "c2", name: "search", arguments: { pattern: "hello", glob: "*.txt" } },
      ]);
    }
    if (index === 1) {
      return toolCallsResponse([
        { id: "c3", name: "read_file", arguments: { path: "missing.txt" } },
        { id: "c4", name: "execute_command", arguments: { command: "echo ok" } },
      ]);
    }
    return textResponse("all done");
  });
  t.after(() => server.close());
  await fs.writeFile(
    path.join(dir, "config.json"),
    JSON.stringify({ llm: { url: server.url, model: "m", stream: false }, subagent: { delegateReads: false } }),
    "utf8",
  );

  const result = await runCli(["all done"], { cwd: dir });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.trim(), "all done");
  // Successful tool calls show their arguments.
  assert.match(result.stderr, /· read_file: data\.txt \(lines 1-5\)/);
  assert.match(result.stderr, /· search: "hello" glob=\*\.txt/);
  assert.match(result.stderr, /· execute_command: echo ok/);
  // A failed tool call shows the error inline, indented under the call.
  assert.match(result.stderr, /· read_file: missing\.txt\n {2}✗ read_file result:\nError: File not found: missing\.txt/);
  // No verbose-only lines in normal mode.
  assert.ok(!result.stderr.includes("[tool]"));
});

test("CLI prints parallel batch tool calls up-front and still handles them in order", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "one.txt"), "1\n", "utf8");
  await fs.writeFile(path.join(dir, "two.txt"), "2\n", "utf8");
  const server = await startMockLlm((body, index) => {
    if (index === 0) {
      return toolCallsResponse([
        { id: "c1", name: "read_file", arguments: { path: "one.txt" } },
        { id: "c2", name: "read_file", arguments: { path: "two.txt" } },
        { id: "c3", name: "search", arguments: { pattern: "2", glob: "*.txt" } },
      ]);
    }
    const toolMessages = body.messages.filter((m) => m.role === "tool");
    assert.deepEqual(toolMessages.map((m) => m.tool_call_id), ["c1", "c2", "c3"]);
    return textResponse("read all");
  });
  t.after(() => server.close());
  await fs.writeFile(
    path.join(dir, "config.json"),
    JSON.stringify({ llm: { url: server.url, model: "m", stream: false } }),
    "utf8",
  );
  const result = await runCli(["read both"], { cwd: dir });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.trim(), "read all");
  const stderr = result.stderr;
  // All three summaries are printed before the answer, in requested order.
  const i1 = stderr.indexOf("· read_file: one.txt");
  const i2 = stderr.indexOf("· read_file: two.txt");
  const i3 = stderr.indexOf('· search: "2" glob=*.txt');
  assert.ok(i1 !== -1 && i2 !== -1 && i3 !== -1, stderr);
  assert.ok(i1 < i2 && i2 < i3);
});

test("CLI shows subagent lifecycle lines and tags nested tool calls with the subagent id", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "x.txt"), "hello\n", "utf8");
  const server = await startMockLlm((body) => {
    const userMessage = body.messages.find((m) => m.role === "user")?.content ?? "";
    const tools = body.messages.filter((m) => m.role === "tool");
    if (userMessage === "SINGLE SUB") {
      if (tools.length === 0) {
        return toolCallsResponse([{ id: "s1", name: "read_file", arguments: { path: "x.txt" } }]);
      }
      return textResponse("single report");
    }
    if (tools.length === 0) {
      return toolCallsResponse([
        { id: "f1", name: "delegate_to_subagent", arguments: { task: "SINGLE SUB" } },
      ]);
    }
    return textResponse("parent done");
  });
  t.after(() => server.close());
  await fs.writeFile(
    path.join(dir, "config.json"),
    JSON.stringify({ llm: { url: server.url, model: "m", stream: false } }),
    "utf8",
  );

  const result = await runCli(["go"], { cwd: dir });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.trim(), "parent done");
  const stderr = result.stderr;
  // Delegation summary line, then lifecycle with id and timings.
  assert.match(stderr, /· delegate_to_subagent: SINGLE SUB/);
  assert.match(stderr, /▶ sub-1 started \(1 running\): SINGLE SUB/);
  assert.match(stderr, /✓ sub-1 finished in \d+(ms|\.\d+s): SINGLE SUB/);
  // The subagent's tool call is visually attributed to sub-1 via a rail.
  assert.match(stderr, /│ sub-1 · read_file: x\.txt/);
});

test("CLI shows queued/started/finished lines for parallel subagent fan-out", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm(async (body) => {
    const userMessage = body.messages.find((m) => m.role === "user")?.content ?? "";
    if (userMessage.startsWith("PT")) {
      await new Promise((resolve) => setTimeout(resolve, 80));
      return textResponse(`report ${userMessage}`);
    }
    const tools = body.messages.filter((m) => m.role === "tool");
    if (tools.length === 0) {
      return toolCallsResponse([
        { id: "f1", name: "delegate_to_subagent", arguments: { tasks: ["PT 1", "PT 2", "PT 3"] } },
      ]);
    }
    return textResponse("all done");
  });
  t.after(() => server.close());
  await fs.writeFile(
    path.join(dir, "config.json"),
    JSON.stringify({ llm: { url: server.url, model: "m", stream: false }, subagent: { maxConcurrency: 2, maxSteps: 3 } }),
    "utf8",
  );

  const result = await runCli(["fan out"], { cwd: dir });
  assert.equal(result.code, 0, result.stderr);
  const stderr = result.stderr;
  assert.match(stderr, /… sub-3 \(3\/3\) queued: PT 3 \(waiting for a free slot, max 2\)/);
  assert.match(stderr, /▶ sub-1 \(1\/3\) started \(1 running\): PT 1/);
  assert.match(stderr, /▶ sub-2 \(2\/3\) started \(2 running\): PT 2/);
  assert.match(stderr, /✓ sub-1 \(1\/3\) finished in .*: PT 1/);
  // Third starts only after one of the first two finished.
  const firstFinish = stderr.search(/✓ sub-\d/);
  const thirdStart = stderr.indexOf("▶ sub-3 (3/3) started");
  assert.ok(firstFinish !== -1 && thirdStart > firstFinish);
  assert.equal(result.stdout, "all done\n");
});

test("CLI /delegate, --delegate and /tools make subagent use explicit and visible", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm((body) => {
    const userMessage = body.messages.find((m) => m.role === "user")?.content ?? "";
    const toolMessages = body.messages.filter((m) => m.role === "tool");
    // Subagent requests carry exactly one task and no tool history yet.
    if (/^SUB \w+$/.test(userMessage) && toolMessages.length === 0) return textResponse(`report ${userMessage}`);
    return textResponse(toolMessages.length > 0 ? `summary of ${toolMessages.at(-1).content.match(/report SUB \w+/g).join(",")}` : "plain answer");
  });
  t.after(() => server.close());
  await fs.writeFile(
    path.join(dir, "config.json"),
    JSON.stringify({ projectMap: { enabled: false }, llm: { url: server.url, model: "m", stream: false }, subagent: { maxSteps: 3, maxConcurrency: 4 } }),
    "utf8",
  );

  const input = ["/tools", "/delegate", "/delegate SUB one | SUB two", "/delegate SUB three", "/exit"].join("\n") + "\n";
  const result = await runCli(["--chat", "--no-stream"], { cwd: dir, input });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /Tools: read_file, create_or_edit_file, delete_path, search, list_files, execute_command, delegate_to_subagent, update_todos, manage_process, update_task_status — subagents enabled \(maxDepth 2, maxConcurrency 4, maxSteps 3\); file reads go through reader subagents\./);
  assert.match(result.stderr, /Usage: \/delegate <task>/);
  assert.match(result.stderr, /· delegate_to_subagent: 2 tasks in parallel|· delegate_to_subagent: .*SUB one/);
  assert.match(result.stderr, /▶ sub-1 \(1\/2\) started .*: SUB one/);
  assert.match(result.stderr, /▶ sub-2 \(2\/2\) started .*: SUB two/);
  assert.match(result.stderr, /▶ sub-3 started .*: SUB three/);
  assert.match(result.stdout, /summary of report SUB one,report SUB two/);
  assert.match(result.stdout, /summary of report SUB three/);
  // The main model was never asked whether to delegate: the history it saw
  // already contained the delegation call and reports.
  const mainRequests = server.requests.filter((r) => r.body.messages.some((m) => m.role === "tool"));
  assert.equal(mainRequests.length, 2);
  const mainHistory = mainRequests[0].body.messages.filter((m) => m.role !== "system");
  assert.equal(mainHistory[0].content, "SUB one | SUB two");
  assert.equal(mainHistory[1].tool_calls[0].function.name, "delegate_to_subagent");

  // --delegate in single-run mode.
  const once = await runCli(["--once", "--no-stream", "--delegate", "SUB four | SUB five"], { cwd: dir });
  assert.equal(once.code, 0, once.stderr);
  assert.match(once.stdout, /summary of report SUB four,report SUB five/);

  // With subagents disabled the command explains why it cannot run, and /tools says so.
  await fs.writeFile(
    path.join(dir, "config.json"),
    JSON.stringify({ llm: { url: server.url, model: "m", stream: false }, subagent: { enabled: false } }),
    "utf8",
  );
  const disabled = await runCli(["--chat", "--no-stream"], { cwd: dir, input: "/tools\n/delegate SUB x\n/exit\n" });
  assert.equal(disabled.code, 0, disabled.stderr);
  assert.match(disabled.stderr, /Tools: read_file, create_or_edit_file, delete_path, search, list_files, execute_command, update_todos, manage_process, update_task_status — subagents disabled/);
  assert.match(disabled.stderr, /Cannot delegate: subagents are disabled/);
});

test("CLI shows delegated reads as reader subagents with the stated purpose", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "svc.py"), "def handle(req):\n    return 200\n", "utf8");
  const server = await startMockLlm((body) => {
    if (!body.tools || body.tools.length === 0) return textResponse("handle(req) at line 1 returns 200 (line 2).");
    const toolMessages = body.messages.filter((m) => m.role === "tool");
    if (toolMessages.length === 0) {
      return toolCallsResponse([
        { id: "r1", name: "read_file", arguments: { path: "svc.py", purpose: "what does handle return?" } },
        { id: "r2", name: "read_file", arguments: { path: "svc.py", purpose: "what does handle return?" } },
      ]);
    }
    return textResponse(`final: ${toolMessages[0].content} / ${toolMessages[1].content}`);
  });
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false } }), "utf8");

  const result = await runCli(["inspect"], { cwd: dir });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /· read_file: svc\.py — what does handle return\?/);
  assert.match(result.stderr, /▶ sub-1 started \(1 running\): read svc\.py: what does handle return\?/);
  assert.match(result.stderr, /✓ sub-1 finished in .*: read svc\.py: what does handle return\?/);
  // The second, identical read was rejected without a second reader subagent.
  assert.match(result.stderr, /✗ read_file result:\nError: Duplicate read of svc\.py: the file is unchanged/);
  assert.ok(!result.stderr.includes("sub-2"));
  assert.match(result.stdout, /final: handle\(req\) at line 1 returns 200 \(line 2\)\. \/ Error: Duplicate read/);
});

test("CLI shows thinking blocks on stderr and answer text on stdout, streaming and not", async (t) => {
  const dir = await makeTempDir(t);
  const event = (delta, finish = null) => ({ choices: [{ index: 0, delta, finish_reason: finish }] });
  const server = await startMockLlm((body) => {
    const toolMessages = body.messages.filter((m) => m.role === "tool");
    if (!body.stream) {
      if (toolMessages.length === 0) {
        return {
          status: 200,
          body: {
            choices: [{ index: 0, message: { role: "assistant", content: "Let me check.", reasoning: "The user wants X.\nI should run a command.", tool_calls: [{ id: "c1", type: "function", function: { name: "execute_command", arguments: JSON.stringify({ command: "echo hi" }) } }] }, finish_reason: "tool_calls" }],
          },
        };
      }
      return { status: 200, body: { choices: [{ index: 0, message: { role: "assistant", content: "<think>Summarize.</think>\n\nDone: hi" }, finish_reason: "stop" }] } };
    }
    if (toolMessages.length === 0) {
      return {
        sse: [
          event({ reasoning: "The user wants X.\n" }),
          event({ reasoning: "I should run a command." }),
          event({ content: "Let me check." }),
          event({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "execute_command", arguments: JSON.stringify({ command: "echo hi" }) } }] }),
          event({}, "tool_calls"),
        ],
      };
    }
    return { sse: [event({ content: "<thi" }), event({ content: "nk>Summarize.</think>\n\nDone: " }), event({ content: "hi" }), event({}, "stop")] };
  });
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m" } }), "utf8");

  // Streaming: reasoning streams into a rail block, answer text goes to stdout without the think tags.
  const streamed = await runCli(["--once", "go"], { cwd: dir });
  assert.equal(streamed.code, 0, streamed.stderr);
  assert.equal(streamed.stdout, "Let me check.\nDone: hi\n");
  // A rule separates progress lines from the chat text that follows them.
  assert.match(streamed.stderr, /┌ thinking\n│ The user wants X\.\n│ I should run a command\.\n└ thought for \d+m?s\n─{8,}\n· execute_command: echo hi\n  ✓ execute_command result:\nexit_code: 0\nstdout:\nhi\n\n┌ thinking\n│ Summarize\.\n└ thought for \d+m?s\n─{8,}\n/);

  // Non-streaming: the complete block is printed per step, and the answer text
  // that accompanied the tool call ("answering block") is shown too.
  const plain = await runCli(["--once", "--no-stream", "go"], { cwd: dir });
  assert.equal(plain.code, 0, plain.stderr);
  assert.equal(plain.stdout, "Let me check.\nDone: hi\n");
  assert.match(plain.stderr, /┌ thinking\n│ The user wants X\.\n│ I should run a command\.\n└\n─{8,}\n· execute_command: echo hi\n  ✓ execute_command result:\nexit_code: 0\nstdout:\nhi\n\n┌ thinking\n│ Summarize\.\n└\n─{8,}\n/);

  // --no-thinking hides the blocks; stdout is unchanged (no stray blank lines).
  const hidden = await runCli(["--once", "--no-thinking", "go"], { cwd: dir });
  assert.equal(hidden.code, 0, hidden.stderr);
  assert.equal(hidden.stdout, "Let me check.\nDone: hi\n");
  assert.ok(!hidden.stderr.includes("thinking"));

  // --verbose adds a one-line summary per step.
  const verbose = await runCli(["--once", "--no-stream", "-v", "go"], { cwd: dir });
  assert.match(verbose.stderr, /\[llm\] thinking \(41 chars\): The user wants X\. I should run a command\./);
  assert.match(verbose.stderr, /\[llm\] thinking \(10 chars\): Summarize\./);

  // Chat: /thinking toggles display.
  const chat = await runCli(["--chat", "--no-stream"], { cwd: dir, input: "/thinking off\ngo\n/thinking on\n/thinking\n/exit\n" });
  assert.equal(chat.code, 0, chat.stderr);
  assert.match(chat.stderr, /Thinking blocks: hidden/);
  assert.match(chat.stderr, /Thinking blocks: shown/);
  assert.ok(!chat.stderr.includes("┌ thinking"));
});

test("CLI reports unavailable or silent LLM servers promptly, shows a waiting notice, and honours --timeout", async (t) => {
  const dir = await makeTempDir(t);
  const net = await import("node:net");
  const silent = net.createServer(() => {});
  await new Promise((resolve) => silent.listen(0, "127.0.0.1", resolve));
  t.after(() => silent.close());
  const silentUrl = `http://127.0.0.1:${silent.address().port}/v1/chat/completions`;

  // Server accepts but never answers: the configured timeout ends the run with
  // guidance, and a plain waiting line appears after 5s when not on a TTY.
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: silentUrl, model: "slow-model", timeoutMs: 6500 } }), "utf8");
  let started = Date.now();
  const silentRun = await runCli(["--once", "hi"], { cwd: dir });
  assert.equal(silentRun.code, 3);
  assert.ok(Date.now() - started < 9000, "exits right after the timeout, no lingering sockets");
  assert.match(silentRun.stderr, /⏳ waiting for slow-model… 5s \(timeout 7s\)/);
  assert.match(silentRun.stderr, /LLM error: Could not reach LLM endpoint .*: no response within 6500ms \(llm\.timeoutMs\)\. The server accepted the connection but did not answer in time/);

  // --timeout overrides llm.timeoutMs for the run.
  started = Date.now();
  const quick = await runCli(["--once", "--timeout", "800", "hi"], { cwd: dir });
  assert.equal(quick.code, 3);
  assert.ok(Date.now() - started < 4000);
  assert.match(quick.stderr, /no response within 800ms/);
  assert.ok(!quick.stderr.includes("waiting for"), "no waiting line before 5s");

  // Nothing listening: refused immediately, with a clear cause and hint.
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: "http://127.0.0.1:1/v1/chat/completions", model: "m" } }), "utf8");
  const refused = await runCli(["--once", "hi"], { cwd: dir });
  assert.equal(refused.code, 3);
  assert.match(refused.stderr, /connection refused \(connect ECONNREFUSED 127\.0\.0\.1:1\)\. Is the LLM server running and llm\.url correct\?/);

  // Invalid flag values are configuration errors.
  const bad = await runCli(["--once", "--timeout", "soon", "hi"], { cwd: dir });
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /--timeout requires a non-negative integer number of milliseconds/);

  // In chat mode the failure is reported and the session continues.
  const chat = await runCli(["--chat", "--no-stream"], { cwd: dir, input: "hi\n/exit\n" });
  assert.equal(chat.code, 0, chat.stderr);
  assert.match(chat.stderr, /connection refused/);
});

test("CLI shows task-subagent output but hides reader-subagent responses", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "db.py"), "def connect(url):\n    return Driver(url)\n", "utf8");
  const msg = (m, finish) => ({ status: 200, body: { choices: [{ index: 0, message: { role: "assistant", ...m }, finish_reason: finish }] } });
  const server = await startMockLlm((body) => {
    const user = body.messages.find((m) => m.role === "user")?.content ?? "";
    const toolMessages = body.messages.filter((m) => m.role === "tool");
    if (!body.tools || body.tools.length === 0) {
      return msg({ content: "connect(url) at line 1 returns Driver(url).", reasoning: "Scan for connect." }, "stop");
    }
    if (user.startsWith("SUB")) {
      if (toolMessages.length === 0) {
        return msg({ content: "I will check the file.", reasoning: "Subtask: inspect db.py.\nUse read_file.", tool_calls: [{ id: "s1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "db.py" }) } }] }, "tool_calls");
      }
      return msg({ content: Array.from({ length: 25 }, (_, i) => `report line ${i + 1}`).join("\n"), reasoning: "Done." }, "stop");
    }
    if (toolMessages.length === 0) {
      return msg({ content: "Delegating.", reasoning: "Main: split work.", tool_calls: [
        { id: "m1", type: "function", function: { name: "delegate_to_subagent", arguments: JSON.stringify({ task: "SUB one" }) } },
        { id: "m2", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "db.py", purpose: "what does connect return" }) } },
      ] }, "tool_calls");
    }
    return msg({ content: "All done.", reasoning: "Wrap up." }, "stop");
  });
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ cache: { enabled: false }, llm: { url: server.url, model: "m", stream: false }, subagent: { maxSteps: 3 } }), "utf8");

  const result = await runCli(["--once", "go"], { cwd: dir });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "Delegating.\nAll done.\n");
  const err = result.stderr;
  // Top-level blocks as before.
  assert.match(err, /^┌ thinking\n│ Main: split work\.\n└\n/);
  // Task subagent: thinking block, answer line, tool line, all with the same rail prefix.
  assert.match(err, /    │ sub-1 ┌ thinking\n    │ sub-1 │ Subtask: inspect db\.py\.\n    │ sub-1 │ Use read_file\.\n    │ sub-1 └\n    │ sub-1 ▸ I will check the file\.\n    │ sub-1 · read_file: db\.py\n/);
  // Long final reports are capped in normal mode.
  assert.match(err, /    │ sub-1 ▸ report line 1\n    │ sub-1   report line 2\n/);
  assert.match(err, /    │ sub-1   report line 25\n✓ sub-1 finished/);
  // Reader progress is visible, but its thinking and report are hidden.
  assert.match(err, /✓ sub-2 finished/);
  assert.doesNotMatch(err, /Scan for connect|connect\(url\) at line 1 returns Driver|def connect\(url\):/);

  // --verbose shows every line; --no-thinking hides thinking everywhere but keeps answers.
  const verbose = await runCli(["--once", "-v", "go"], { cwd: dir });
  assert.match(verbose.stderr, /    │ sub-1   report line 25\n/);
  assert.match(verbose.stderr, /\[llm\] \[sub-1\] says \(22 chars\): I will check the file\./);
  assert.doesNotMatch(verbose.stderr, /Scan for connect|connect\(url\) at line 1 returns Driver|def connect\(url\):/);
  const quiet = await runCli(["--once", "--no-thinking", "go"], { cwd: dir });
  assert.ok(!quiet.stderr.includes("thinking"));
  assert.match(quiet.stderr, /    │ sub-1 ▸ I will check the file\./);

  // subagent.showLines in the config lifts the cap without --verbose (no [llm]/[tool] event lines appear).
  const base = JSON.parse(await fs.readFile(path.join(dir, "config.json"), "utf8"));
  await fs.writeFile(path.join(dir, "all.json"), JSON.stringify({ ...base, subagent: { ...base.subagent, showLines: "all" } }), "utf8");
  const all = await runCli(["--once", "-c", "all.json", "go"], { cwd: dir });
  assert.equal(all.code, 0, all.stderr);
  assert.match(all.stderr, /    │ sub-1   report line 25\n✓ sub-1 finished/);
  assert.ok(!all.stderr.includes("more line"));
  assert.ok(!all.stderr.includes("[llm]"));
  // A number shows exactly that many lines; --sub-lines overrides the config.
  await fs.writeFile(path.join(dir, "five.json"), JSON.stringify({ ...base, subagent: { ...base.subagent, showLines: 5 } }), "utf8");
  const five = await runCli(["--once", "-c", "five.json", "go"], { cwd: dir });
  assert.match(five.stderr, /    │ sub-1   report line 25\n/);
  const override = await runCli(["--once", "-c", "five.json", "--sub-lines", "all", "go"], { cwd: dir });
  assert.match(override.stderr, /    │ sub-1   report line 25\n✓ sub-1 finished/);
  const eq = await runCli(["--once", "--sub-lines=24", "go"], { cwd: dir });
  assert.match(eq.stderr, /    │ sub-1   report line 25\n/);
  const bad = await runCli(["--once", "--sub-lines", "lots", "go"], { cwd: dir });
  assert.notEqual(bad.code, 0);
  assert.match(bad.stderr, /Option --sub-lines accepts a positive integer or "all" \(received "lots"\)/);
  assert.match((await runCli(["--help"], { cwd: dir })).stdout, /--sub-lines <n\|all>/);
});

test("CLI colors thinking, tool calls, errors and subagent lines distinctly, and keeps plain glyphs without color", async (t) => {
  const dir = await makeTempDir(t);
  const msg = (m, finish) => ({ status: 200, body: { choices: [{ index: 0, message: { role: "assistant", ...m }, finish_reason: finish }] } });
  const server = await startMockLlm((body) => {
    const user = body.messages.find((m) => m.role === "user")?.content ?? "";
    const toolMessages = body.messages.filter((m) => m.role === "tool");
    if (user.startsWith("SUB")) {
      if (toolMessages.length === 0) {
        return msg({ content: "Checking.", reasoning: "Sub plan.", tool_calls: [{ id: "s1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "missing.txt" }) } }] }, "tool_calls");
      }
      return msg({ content: "Sub report." }, "stop");
    }
    if (toolMessages.length === 0) {
      return msg({ content: "Working on it.", reasoning: "Main plan.", tool_calls: [
        { id: "m1", type: "function", function: { name: "execute_command", arguments: JSON.stringify({ command: "echo hi" }) } },
        { id: "m2", type: "function", function: { name: "delegate_to_subagent", arguments: JSON.stringify({ task: "SUB one" }) } },
      ] }, "tool_calls");
    }
    return msg({ content: "All done." }, "stop");
  });
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false }, subagent: { maxSteps: 3, delegateReads: false } }), "utf8");

  // FORCE_COLOR=1 selects the 16-color fallback palette (bright ANSI tones).
  const MAGENTA = "\x1b[94m"; // thinking (bright blue in the 16-color palette)
  const CYAN = "\x1b[96m"; // tool calls
  const RED = "\x1b[91m"; // errors
  const GREEN = "\x1b[92m"; // subagent lifecycle
  const DIM = "\x1b[90m"; // rail / separators (gray)

  // Not a terminal: no escape codes at all, roles are told apart by glyphs and rules.
  const plain = await runCli(["--once", "go"], { cwd: dir, env: { NO_COLOR: "", FORCE_COLOR: undefined } });
  assert.equal(plain.code, 0, plain.stderr);
  assert.equal(plain.stdout, "Working on it.\nAll done.\n");
  assert.ok(!plain.stderr.includes("\x1b["), plain.stderr);
  assert.match(plain.stderr, /^┌ thinking\n│ Main plan\.\n└\n─{8,}\n· execute_command: echo hi\n  ✓ execute_command result:\nexit_code: 0\nstdout:\nhi\n\n· delegate_to_subagent: SUB one\n▶ sub-1 started/);
  assert.match(plain.stderr, /    │ sub-1 ┌ thinking\n    │ sub-1 │ Sub plan\.\n    │ sub-1 └\n    │ sub-1 ▸ Checking\.\n    │ sub-1 · read_file: missing\.txt\n    │ sub-1   ✗ read_file result:\nError: File not found: missing\.txt\n    │ sub-1 ▸ Sub report\.\n✓ sub-1 finished in \d+m?s: SUB one\n  ✓ delegate_to_subagent result:\nSub report\.\n─{8,}\n/);

  // FORCE_COLOR turns colors on even for a pipe: each role has its own color.
  const colored = await runCli(["--once", "go"], { cwd: dir, env: { FORCE_COLOR: "1", NO_COLOR: undefined } });
  assert.equal(colored.code, 0, colored.stderr);
  assert.equal(colored.stdout, "Working on it.\nAll done.\n", "answer text on stdout is never colored");
  const err = colored.stderr;
  assert.ok(err.includes(`${MAGENTA}┌ thinking\x1b[39m\n${MAGENTA}│ Main plan.\x1b[39m`), err);
  assert.ok(err.includes(`${CYAN}· execute_command: echo hi\x1b[39m`), err);
  assert.ok(err.includes(`${GREEN}▶ sub-1 started`), err);
  assert.ok(err.includes(`${GREEN}✓ sub-1 finished`), err);
  assert.ok(err.includes(`${DIM}    │ sub-1 \x1b[39m${MAGENTA}┌ thinking\x1b[39m`), err);
  assert.ok(err.includes(`${DIM}    │ sub-1 \x1b[39m${CYAN}· read_file: missing.txt\x1b[39m`), err);
  assert.ok(err.includes(`${RED}  ✗ `), err);
  assert.ok(err.includes(`${DIM}────`), err);
  // Stripping the escape codes yields exactly the plain rendering.
  const stripTimes = (text) => text.replace(/\x1b\[[0-9;]*m/g, "").replace(/in \d+m?s/g, "in Ns").replace(/\d+\.\d+ tokens\/s/g, "RATE tokens/s");
  assert.equal(stripTimes(err), stripTimes(plain.stderr));

  // FORCE_COLOR=2 (or a 256-color terminal) selects the soft pastel palette.
  const pastel = await runCli(["--once", "go"], { cwd: dir, env: { FORCE_COLOR: "2", NO_COLOR: undefined } });
  assert.ok(pastel.stderr.includes("\x1b[38;5;110m┌ thinking\x1b[39m"), pastel.stderr);
  assert.ok(pastel.stderr.includes("\x1b[38;5;80m· execute_command: echo hi\x1b[39m"), pastel.stderr);
  assert.ok(pastel.stderr.includes("\x1b[38;5;114m▶ sub-1 started"), pastel.stderr);
  assert.ok(pastel.stderr.includes("\x1b[38;5;210m  ✗ "), pastel.stderr);
  assert.ok(pastel.stderr.includes("\x1b[38;5;245m────"), pastel.stderr);
  assert.ok(!pastel.stderr.includes("\x1b[35m") && !pastel.stderr.includes("\x1b[31m"), "no saturated 16-color codes");
  assert.equal(stripTimes(pastel.stderr), stripTimes(plain.stderr));

  // NO_COLOR wins over FORCE_COLOR; --color=never and --no-color disable too; --color forces.
  const noColor = await runCli(["--once", "go"], { cwd: dir, env: { FORCE_COLOR: "1", NO_COLOR: "1" } });
  assert.ok(!noColor.stderr.includes("\x1b["));
  const flagOff = await runCli(["--once", "--no-color", "go"], { cwd: dir, env: { FORCE_COLOR: "1" } });
  assert.ok(!flagOff.stderr.includes("\x1b["));
  const flagOn = await runCli(["--once", "--color", "go"], { cwd: dir, env: { NO_COLOR: "1", FORCE_COLOR: undefined } });
  assert.ok(flagOn.stderr.includes(`${CYAN}· execute_command`));
  const bad = await runCli(["--once", "--color=sometimes", "go"], { cwd: dir });
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /--color accepts auto, always, or never/);

  // --verbose tags are colored by role.
  const verbose = await runCli(["--once", "-v", "go"], { cwd: dir, env: { FORCE_COLOR: "1", NO_COLOR: undefined } });
  assert.ok(verbose.stderr.includes(`${CYAN}[tool]\x1b[39m execute_command`), verbose.stderr);
  assert.ok(verbose.stderr.includes(`${MAGENTA}[llm]\x1b[39m thinking`), verbose.stderr);
  assert.ok(verbose.stderr.includes(`${GREEN}[subagent]\x1b[39m sub-1`), verbose.stderr);
});

test("CLI prints LLM errors in red when colors are on", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: "http://127.0.0.1:1/v1/chat/completions", model: "m" } }), "utf8");
  const result = await runCli(["--once", "--color", "go"], { cwd: dir, env: { NO_COLOR: undefined } });
  assert.equal(result.code, 3);
  assert.match(result.stderr, /\x1b\[(91|38;5;210)mLLM error: Could not reach LLM endpoint .*connection refused.*\x1b\[39m\n/);
});

test("CLI copilot login/status/models/logout and llm.provider copilot runs, never printing tokens", async (t) => {
  const dir = await makeTempDir(t);
  const credDir = path.join(dir, "user-config");
  const gh = await startMockGithub({
    pendingPolls: 1,
    completions: (body, index) =>
      index === 0
        ? { status: 200, body: { choices: [{ index: 0, message: { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "execute_command", arguments: JSON.stringify({ command: "echo hi" }) } }] }, finish_reason: "tool_calls" }] } }
        : { status: 200, body: { choices: [{ index: 0, message: { role: "assistant", content: `Done via Copilot (${body.model})` }, finish_reason: "stop" }] } },
  });
  t.after(() => gh.close());
  const env = { ...gh.env(), TERMINAL_CODE_AGENT_CONFIG_DIR: credDir, COPILOT_GITHUB_TOKEN: undefined, HOME: dir };
  const secrets = /gho_|tid=mock-session/;
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { provider: "copilot", stream: false } }), "utf8");

  // Not signed in: the run fails fast with the login hint (exit 3), status says so.
  const before = await runCli(["--once", "go"], { cwd: dir, env });
  assert.equal(before.code, 3);
  assert.match(before.stderr, /LLM error: Not signed in to GitHub Copilot\. Run `terminal-code-agent copilot login`/);
  const statusBefore = await runCli(["copilot", "status"], { cwd: dir, env });
  assert.equal(statusBefore.code, 3);
  assert.match(statusBefore.stdout, /Signed in:  no \(no credentials at .*copilot\.json, COPILOT_GITHUB_TOKEN not set\)\n  Next:       run `terminal-code-agent copilot login`/);

  // Login: shows the code + URL, waits, stores the token with restrictive permissions.
  const login = await runCli(["copilot", "login"], { cwd: dir, env });
  assert.equal(login.code, 0, login.stderr);
  assert.match(login.stdout, new RegExp(`To sign in, open ${gh.url}/login/device in a browser and enter the code:\\n\\n    ABCD-1234\\n`));
  assert.match(login.stderr, /Waiting for you to authorize GitHub Copilot… \(code valid for 15 min, Ctrl-C to cancel\)\n✓ Signed in as octocat\. Copilot access confirmed \(plan: copilot_for_individual\)\.\n  Credentials stored in ~\/user-config\/copilot\.json \(readable only by you\); they are never written to a config file\.\n  Created config\.local\.json: "llm": \{ "provider": "copilot", "model": "gpt-4\.1" \} \(other settings copied from config\.json\)\.\n  config\.local\.json takes precedence over config\.json from now on; delete it to go back\./);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, "config.local.json"), "utf8")), { llm: { provider: "copilot", stream: false, model: "gpt-4.1" } });
  assert.ok(!secrets.test(login.stdout + login.stderr), "login output must not contain tokens");
  const credFile = path.join(credDir, "copilot.json");
  if (process.platform !== "win32") assert.equal((await fs.stat(credFile)).mode & 0o777, 0o600);
  assert.equal(JSON.parse(await fs.readFile(credFile, "utf8")).github.oauthToken, "gho_mockGitHubToken1234567890");

  // Status: account, Copilot access, configured model; no tokens.
  const status = await runCli(["copilot", "status"], { cwd: dir, env });
  assert.equal(status.code, 0, status.stderr);
  assert.match(status.stdout, /^GitHub Copilot\n  Signed in:  yes, as octocat, since \d{4}-\d{2}-\d{2} — credentials in ~\/user-config\/copilot\.json\n  Copilot:    access OK — API http:\/\/127\.0\.0\.1:\d+, plan copilot_for_individual, session token valid for \d+ more min \(renewed automatically\)\n  Config:     llm\.provider "copilot", model gpt-4\.1 \(config\.local\.json\)\n$/);
  assert.ok(!secrets.test(status.stdout + status.stderr));

  // Models: chat models only, current one flagged, tool-call capability noted.
  const models = await runCli(["copilot", "models"], { cwd: dir, env });
  assert.equal(models.code, 0, models.stderr);
  assert.equal(models.stdout, "gpt-4.1  GPT-4.1 (OpenAI)  [current]\no-mini   Mini (OpenAI)  [no tool calls]\n");

  // A real run goes through the Copilot API with the session token; verbose output stays secret-free.
  const run = await runCli(["--once", "-v", "go"], { cwd: dir, env });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout, "Done via Copilot (gpt-4.1)\n");
  assert.match(run.stderr, /\[tool\] execute_command/);
  assert.ok(!secrets.test(run.stdout + run.stderr), "verbose run must not leak tokens");
  const chat = gh.requests.filter((r) => r.path === "/chat/completions");
  assert.equal(chat.length, 2);
  assert.match(chat[0].headers.authorization, /^Bearer tid=mock-session-/);
  assert.equal(chat[0].headers["x-initiator"], "user");
  assert.equal(chat[1].headers["x-initiator"], "agent");
  assert.equal(chat[0].body.model, "gpt-4.1");

  // Logout removes the file; a run afterwards asks to log in again.
  const logout = await runCli(["copilot", "logout"], { cwd: dir, env });
  assert.equal(logout.code, 0, logout.stderr);
  assert.match(logout.stderr, /^✓ Signed out: removed ~\/user-config\/copilot\.json\.\nThe GitHub-side authorization stays active until you revoke it at https:\/\/github\.com\/settings\/applications\.\n$/);
  await assert.rejects(() => fs.stat(credFile));
  const logoutAgain = await runCli(["copilot", "logout"], { cwd: dir, env });
  assert.match(logoutAgain.stderr, /^Not signed in: no stored credentials at /);
  const after = await runCli(["--once", "go"], { cwd: dir, env });
  assert.equal(after.code, 3);
  assert.match(after.stderr, /Not signed in to GitHub Copilot/);

  // Bad usage and config conflicts are configuration errors (exit 2).
  const bad = await runCli(["copilot", "frobnicate"], { cwd: dir, env });
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /Usage: terminal-code-agent copilot <login\|status\|logout\|models> \(unknown subcommand "frobnicate"\)/);
  await fs.rm(path.join(dir, "config.local.json")); // written by login above; it would take precedence
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { provider: "copilot", apiKey: "sk-no" } }), "utf8");
  const conflict = await runCli(["--once", "go"], { cwd: dir, env });
  assert.equal(conflict.code, 2);
  assert.match(conflict.stderr, /llm\.apiKey\/llm\.apiKeyEnv cannot be used with llm\.provider "copilot"/);
  // Login still works without a usable config; with -c the named file is created.
  const loginNoConfig = await runCli(["copilot", "login", "-c", "missing.json"], { cwd: dir, env });
  assert.equal(loginNoConfig.code, 0, loginNoConfig.stderr);
  assert.match(loginNoConfig.stderr, /Created missing\.json: "llm": \{ "provider": "copilot", "model": "gpt-4\.1" \} \(other settings copied from config\.json\)\.\n  Removed from llm: apiKey \(not used with Copilot\)\./);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, "missing.json"), "utf8")), { llm: { provider: "copilot", model: "gpt-4.1" } });
  const loginSkip = await runCli(["copilot", "login", "-c", "other.json", "--no-config"], { cwd: dir, env });
  assert.match(loginSkip.stderr, /Set "llm": \{ "provider": "copilot" \} in other\.json to use it/);
  await assert.rejects(() => fs.access(path.join(dir, "other.json")));
});

test("CLI copilot: accounts without Copilot access and revoked tokens get actionable errors", async (t) => {
  const dir = await makeTempDir(t);
  const credDir = path.join(dir, "user-config");
  const gh = await startMockGithub({ pendingPolls: 0, copilotStatus: 403 });
  t.after(() => gh.close());
  const env = { ...gh.env(), TERMINAL_CODE_AGENT_CONFIG_DIR: credDir, COPILOT_GITHUB_TOKEN: undefined, HOME: dir };
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { provider: "copilot" } }), "utf8");

  const login = await runCli(["copilot", "login"], { cwd: dir, env });
  assert.equal(login.code, 3);
  assert.match(login.stderr, /LLM error: This GitHub account does not have access to GitHub Copilot \(HTTP 403\)\. GitHub said: "Copilot is not available for this account"\. Make sure a Copilot plan is active for the account at https:\/\/github\.com\/settings\/copilot/);
  const status = await runCli(["copilot", "status"], { cwd: dir, env });
  assert.equal(status.code, 3);
  assert.match(status.stdout, /Signed in:  yes, as octocat.*\n  Copilot:    not available — This GitHub account does not have access to GitHub Copilot/);
  const run = await runCli(["--once", "go"], { cwd: dir, env });
  assert.equal(run.code, 3);
  assert.match(run.stderr, /does not have access to GitHub Copilot/);

  // Revoked GitHub token (e.g. via an env var) → 401 with a re-login hint; nothing leaks.
  const revoked = await runCli(["copilot", "status"], { cwd: dir, env: { ...env, COPILOT_GITHUB_TOKEN: "gho_revokedTokenValue000" } });
  assert.equal(revoked.code, 3);
  assert.match(revoked.stdout, /Signed in:  yes — from COPILOT_GITHUB_TOKEN \(environment\)\n  Copilot:    not available — GitHub rejected the GitHub token \(HTTP 401\): it is invalid or was revoked\. GitHub said: "Bad credentials"\. Run `terminal-code-agent copilot login`/);
  assert.ok(!revoked.stdout.includes("gho_revoked"));
  const logout = await runCli(["copilot", "logout"], { cwd: dir, env: { ...env, COPILOT_GITHUB_TOKEN: "gho_revokedTokenValue000" } });
  assert.match(logout.stderr, /✓ Signed out.*\nNote: COPILOT_GITHUB_TOKEN is still set in this environment/);
});

test("CLI streams task subagents but hides streamed reader output", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "db.py"), "def connect(url):\n    return Driver(url)\n", "utf8");
  const ev = (delta, finish = null) => ({ choices: [{ index: 0, delta, finish_reason: finish }] });
  const toolCall = (id, name, args) => ev({ tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
  const longThought = Array.from({ length: 30 }, (_, i) => `word${i + 1}`).join(" "); // > 100 chars, no newline
  // With --no-stream the same script is answered as one JSON completion.
  const reply = (body, sse) => {
    if (body.stream !== false) return { sse };
    const message = { role: "assistant", content: "", reasoning: "", tool_calls: [] };
    let finish = "stop";
    for (const event of sse) {
      const delta = event.choices[0].delta;
      if (delta.content) message.content += delta.content;
      if (delta.reasoning) message.reasoning += delta.reasoning;
      if (delta.tool_calls) message.tool_calls.push(...delta.tool_calls.map(({ index, ...call }) => call));
      if (event.choices[0].finish_reason) finish = event.choices[0].finish_reason;
    }
    if (message.tool_calls.length === 0) delete message.tool_calls;
    return { status: 200, body: { choices: [{ index: 0, message, finish_reason: finish }] } };
  };
  const server = await startMockLlm((body) => {
    const user = body.messages.find((m) => m.role === "user")?.content ?? "";
    const toolMessages = body.messages.filter((m) => m.role === "tool");
    if (!body.tools || body.tools.length === 0) {
      // Reader subagent: streamed too.
      return reply(body, [ev({ reasoning: "Scan for connect.\n" }), ev({ content: "connect returns Driver(url)." }), ev({}, "stop")]);
    }
    if (user.startsWith("SUB")) {
      if (toolMessages.length === 0) {
        return reply(body, [
            ev({ reasoning: "Sub: first " }),
            ev({ reasoning: `thought.\nSub: ${longThought}` }), // long partial line: flushed early at a word boundary
            ev({ reasoning: " tail.\n" }),
            ev({ reasoning: Array.from({ length: 25 }, (_, i) => `line ${i + 1}`).join("\n") }),
            ev({ content: "Checking." }),
            toolCall("s1", "execute_command", { command: "echo hi" }),
            ev({}, "tool_calls"),
        ]);
      }
      return reply(body, [ev({ reasoning: "Sub: done.\n" }), ev({ content: "Report: " }), ev({ content: "Driver.\n" }), ev({}, "stop")]);
    }
    if (toolMessages.length === 0) {
      return reply(body, [
        ev({ reasoning: "Main.\n" }),
        toolCall("d1", "delegate_to_subagent", { task: "SUB one" }),
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: "r1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "db.py", purpose: "what connect returns" }) } }] }, finish_reason: null }] },
        ev({}, "tool_calls"),
      ]);
    }
    return reply(body, [ev({ content: "All done." }), ev({}, "stop")]);
  });
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ cache: { enabled: false }, llm: { url: server.url, model: "m" }, subagent: { maxSteps: 3 } }), "utf8");

  const result = await runCli(["--once", "go"], { cwd: dir });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "All done.\n");
  const err = result.stderr;
  // The task subagent's thinking: complete lines as they arrive, a long line
  // flushed early at a word boundary, the 20-line cap, then the answer line
  // and its tool call — and no duplicate block afterwards.
  assert.match(err, /    │ sub-1 ┌ thinking\n    │ sub-1 │ Sub: first thought\.\n    │ sub-1 │ Sub: word1 word2 .* tail\.\n    │ sub-1 │ line 1\n/);
  assert.match(err, /    │ sub-1 │ line 25\n    │ sub-1 └\n    │ sub-1 ▸ Checking\.\n    │ sub-1 · execute_command: echo hi\n/);
  assert.equal(err.match(/│ sub-1 ┌ thinking/g).length, 2, "one thinking block per step, never re-printed from the complete event");
  assert.equal(err.match(/Sub: first thought\./g).length, 1);
  // Reader thinking and answers stay out of the chat view even when streamed.
  assert.match(err, /✓ sub-2 finished/);
  assert.doesNotMatch(err, /Scan for connect|connect returns Driver\(url\)/);
  // Final step of the task subagent, then its report.
  assert.match(err, /    │ sub-1 ┌ thinking\n    │ sub-1 │ Sub: done\.\n    │ sub-1 └\n    │ sub-1 ▸ Report: Driver\.\n✓ sub-1 finished/);

  // --verbose lifts the cap; --no-thinking hides thinking but keeps the live answers.
  const verbose = await runCli(["--once", "-v", "go"], { cwd: dir });
  assert.match(verbose.stderr, /    │ sub-1 │ line 25\n/);
  const quiet = await runCli(["--once", "--no-thinking", "go"], { cwd: dir });
  assert.ok(!quiet.stderr.includes("thinking"), quiet.stderr);
  assert.match(quiet.stderr, /    │ sub-1 ▸ Checking\./);
  // --no-stream falls back to complete blocks per step with identical text.
  const plain = await runCli(["--once", "--no-stream", "go"], { cwd: dir });
  assert.match(plain.stderr, /✓ sub-2 finished/);
  assert.doesNotMatch(plain.stderr, /Scan for connect|connect returns Driver\(url\)/);
  assert.doesNotMatch(verbose.stderr, /Scan for connect|connect returns Driver\(url\)/);
});

test("CLI --verbose includes subagent ids in bracketed events", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm((body) => {
    const userMessage = body.messages.find((m) => m.role === "user")?.content ?? "";
    if (userMessage === "SUB") return textResponse("sub ok");
    const tools = body.messages.filter((m) => m.role === "tool");
    if (tools.length === 0) {
      return toolCallsResponse([{ id: "f1", name: "delegate_to_subagent", arguments: { task: "SUB" } }]);
    }
    return textResponse("verbose done");
  });
  t.after(() => server.close());
  await fs.writeFile(
    path.join(dir, "config.json"),
    JSON.stringify({ llm: { url: server.url, model: "m", stream: false } }),
    "utf8",
  );
  const result = await runCli(["--verbose", "go"], { cwd: dir });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /\[subagent\] sub-1 queued|\[subagent\] sub-1 start/);
  assert.match(result.stderr, /\[subagent\] sub-1 start \(depth 1, \d+ running\): SUB/);
  assert.match(result.stderr, /\[llm\] \[sub-1\] request \(step 1\/\d+, ~\d+ tokens/);
  assert.match(result.stderr, /\[subagent\] sub-1 end \(depth 1, ok, \d+(ms|\.\d+s)\): SUB/);
});

test("CLI renders Markdown in answers, thinking and subagent blocks on terminals (or with --markdown), raw when piped", async (t) => {
  const dir = await makeTempDir(t);
  const event = (delta, finish = null) => ({ choices: [{ index: 0, delta, finish_reason: finish }] });
  const msg = (m, finish) => ({ status: 200, body: { choices: [{ index: 0, message: { role: "assistant", ...m }, finish_reason: finish }] } });
  const answer = "## Summary\n\nEdit **two files**:\n- `src/a.js`\n- `src/b.js`\n\n```js\nconst x = **y**;\n```\n";
  const server = await startMockLlm((body) => {
    const user = body.messages.filter((m) => m.role === "user").at(-1)?.content ?? "";
    const toolMessages = body.messages.filter((m) => m.role === "tool");
    if (user.startsWith("SUB")) {
      return body.stream
        ? { sse: [event({ reasoning: "Check **this** `now`.\n" }), event({ content: "Report: **ok** and\n- `done`" }), event({}, "stop")] }
        : msg({ content: "Report: **ok** and\n- `done`", reasoning: "Check **this** `now`." }, "stop");
    }
    if (toolMessages.length === 0) {
      const call = { id: "m1", type: "function", function: { name: "delegate_to_subagent", arguments: JSON.stringify({ task: "SUB one" }) } };
      return body.stream
        ? { sse: [event({ reasoning: "Plan: run `npm test` **first**.\n" }), event({ tool_calls: [{ index: 0, ...call }] }), event({}, "tool_calls")] }
        : msg({ reasoning: "Plan: run `npm test` **first**.", tool_calls: [call] }, "tool_calls");
    }
    if (!body.stream) return msg({ content: answer }, "stop");
    const chunks = [];
    for (let i = 0; i < answer.length; i += 5) chunks.push(event({ content: answer.slice(i, i + 5) }));
    return { sse: [...chunks, event({}, "stop")] };
  });
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m" }, subagent: { maxSteps: 3, delegateReads: false } }), "utf8");

  const BOLD = "\x1b[1m";
  const UNBOLD = "\x1b[22m";
  const CODE = "\x1b[96m"; // inline code uses the tool color (16-color palette)
  const GRAY = "\x1b[90m";
  const THINK = "\x1b[94m";
  const OFF = "\x1b[39m";

  // Piped output without --markdown: the model's text, byte for byte.
  const raw = await runCli(["--once", "go"], { cwd: dir, env: { NO_COLOR: "1", FORCE_COLOR: undefined } });
  assert.equal(raw.code, 0, raw.stderr);
  assert.equal(raw.stdout, answer);
  assert.match(raw.stderr, /│ Plan: run `npm test` \*\*first\*\*\.\n/);
  assert.match(raw.stderr, /│ sub-1 ▸ Report: \*\*ok\*\* and\n/);

  // Colors forced on a pipe (as on a terminal): Markdown is rendered while streaming.
  const colored = await runCli(["--once", "go"], { cwd: dir, env: { FORCE_COLOR: "1", NO_COLOR: undefined } });
  assert.equal(colored.code, 0, colored.stderr);
  assert.equal(
    colored.stdout,
    `${BOLD}Summary${UNBOLD}\n\nEdit ${BOLD}two files${UNBOLD}:\n• ${CODE}src/a.js${OFF}\n• ${CODE}src/b.js${OFF}\n\n` +
      `${GRAY}── js ──────────────────────────${OFF}\n${GRAY}│ ${OFF}const x = **y**;\n${GRAY}────────────────────────────────${OFF}\n`,
  );
  // Thinking keeps its own color around styled spans; subagent lines are rendered too.
  assert.ok(colored.stderr.includes(`${THINK}│ Plan: run ${CODE}npm test${OFF}${THINK} ${BOLD}first${UNBOLD}${THINK}.${OFF}`), colored.stderr);
  assert.ok(colored.stderr.includes(`${THINK}│ Check ${BOLD}this${UNBOLD}${THINK} ${CODE}now${OFF}${THINK}.${OFF}`), colored.stderr);
  assert.ok(colored.stderr.includes(`${BOLD}▸ ${UNBOLD}Report: ${BOLD}ok${UNBOLD} and\n`), colored.stderr);
  assert.ok(colored.stderr.includes(`  • ${CODE}done${OFF}\n`), colored.stderr);

  // --no-markdown keeps the raw text even with colors on.
  const noMd = await runCli(["--once", "--no-markdown", "go"], { cwd: dir, env: { FORCE_COLOR: "1", NO_COLOR: undefined } });
  assert.equal(noMd.stdout, answer);

  // --markdown on a plain pipe: tidied text (bullets, fence rules, markers dropped) without escape codes.
  const plainMd = await runCli(["--once", "--markdown", "--no-stream", "go"], { cwd: dir, env: { NO_COLOR: "1", FORCE_COLOR: undefined } });
  assert.equal(plainMd.code, 0, plainMd.stderr);
  assert.equal(plainMd.stdout, "Summary\n\nEdit two files:\n• src/a.js\n• src/b.js\n\n── js ──────────────────────────\n│ const x = **y**;\n────────────────────────────────\n");
  assert.match(plainMd.stderr, /│ Plan: run npm test first\.\n/);
  assert.match(plainMd.stderr, /│ sub-1 │ Check this now\.\n/);
  assert.match(plainMd.stderr, /│ sub-1 ▸ Report: ok and\n\s*│ sub-1   • done\n/);
  assert.ok(!/\x1b\[/.test(plainMd.stdout + plainMd.stderr));

  // "markdown": false in the config turns rendering off (the flag still wins).
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m" }, markdown: false, subagent: { maxSteps: 3, delegateReads: false } }), "utf8");
  const cfgOff = await runCli(["--once", "go"], { cwd: dir, env: { FORCE_COLOR: "1", NO_COLOR: undefined } });
  assert.equal(cfgOff.stdout, answer);
  const flagWins = await runCli(["--once", "--markdown", "go"], { cwd: dir, env: { NO_COLOR: "1", FORCE_COLOR: undefined } });
  assert.match(flagWins.stdout, /^Summary\n\nEdit two files:\n• src\/a\.js\n/);
});

test("CLI \"color\" config setting gives plain uncolored output and is overridden by --color flags", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm(() => textResponse("Done."));
  t.after(() => server.close());
  const write = (extra) => fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false }, ...extra }), "utf8");

  // color: "never" → no escape codes, even where FORCE_COLOR would have enabled them.
  await write({ color: "never" });
  const plain = await runCli(["--once", "-v", "go"], { cwd: dir, env: { FORCE_COLOR: "1", NO_COLOR: undefined } });
  assert.equal(plain.code, 0, plain.stderr);
  assert.ok(!/\x1b\[/.test(plain.stdout + plain.stderr), plain.stderr);
  assert.match(plain.stderr, /\[llm\] request/);
  // "plain" is an alias of "never".
  await write({ color: "plain" });
  const alias = await runCli(["--once", "-v", "go"], { cwd: dir, env: { FORCE_COLOR: "1", NO_COLOR: undefined } });
  assert.ok(!/\x1b\[/.test(alias.stdout + alias.stderr), alias.stderr);
  // --color (always) on the command line beats the config.
  const forced = await runCli(["--once", "-v", "--color", "go"], { cwd: dir, env: { NO_COLOR: "1", FORCE_COLOR: undefined } });
  assert.match(forced.stderr, /\x1b\[1m\[llm\]\x1b\[22m request/);

  // color: "always" colors even a pipe; --no-color still turns it off.
  await write({ color: "always" });
  const always = await runCli(["--once", "-v", "go"], { cwd: dir, env: { NO_COLOR: undefined, FORCE_COLOR: undefined } });
  assert.match(always.stderr, /\x1b\[1m\[llm\]\x1b\[22m request/);
  const flagOff = await runCli(["--once", "-v", "--no-color", "go"], { cwd: dir, env: { NO_COLOR: undefined, FORCE_COLOR: undefined } });
  assert.ok(!/\x1b\[/.test(flagOff.stdout + flagOff.stderr));

  // Invalid values are rejected up-front.
  await write({ color: "rainbow" });
  const bad = await runCli(["--once", "go"], { cwd: dir });
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /color must be "auto", "always", "never", or "plain"\. Received "rainbow"/);
  await write({ markdown: "yes" });
  const badMd = await runCli(["--once", "go"], { cwd: dir });
  assert.equal(badMd.code, 2);
  assert.match(badMd.stderr, /markdown must be a boolean/);
});

test("CLI prefers config.local.json (git-ignored) over config.json when no --config is given", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm((body) => textResponse(`model=${body.model}`));
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "shared", stream: false } }), "utf8");

  const shared = await runCli(["--once", "go"], { cwd: dir, env: { TERMINAL_CODE_AGENT_CONFIG: undefined } });
  assert.equal(shared.stdout, "model=shared\n");

  await fs.writeFile(path.join(dir, "config.local.json"), JSON.stringify({ llm: { url: server.url, model: "personal", stream: false } }), "utf8");
  const local = await runCli(["--once", "go"], { cwd: dir, env: { TERMINAL_CODE_AGENT_CONFIG: undefined } });
  assert.equal(local.stdout, "model=personal\n");

  // An explicit --config, or TERMINAL_CODE_AGENT_CONFIG, still wins.
  const explicit = await runCli(["--once", "-c", "config.json", "go"], { cwd: dir });
  assert.equal(explicit.stdout, "model=shared\n");
  await fs.writeFile(path.join(dir, "other.json"), JSON.stringify({ llm: { url: server.url, model: "env", stream: false } }), "utf8");
  const viaEnv = await runCli(["--once", "go"], { cwd: dir, env: { TERMINAL_CODE_AGENT_CONFIG: "other.json" } });
  assert.equal(viaEnv.stdout, "model=env\n");
});

test("CLI shows loop-guard notes (shell file reads, repeated identical calls) as short status lines", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "app.py"), "x = 1\n", "utf8");
  const steps = [
    toolCallsResponse([{ id: "c1", name: "execute_command", arguments: { command: "cat app.py" } }]),
    toolCallsResponse([{ id: "c2", name: "execute_command", arguments: { command: "sed -n '1,1p' app.py" } }]),
    toolCallsResponse([{ id: "c3", name: "execute_command", arguments: { command: "cat app.py" } }]),
  ];
  const server = await startMockLlm((body) => {
    const done = body.messages.filter((m) => m.role === "tool").length;
    return done < steps.length ? steps[done] : textResponse("done");
  });
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false }, subagent: { enabled: false }, commandPolicy: { fileReads: "allow" } }), "utf8");

  const result = await runCli(["--once", "go"], { cwd: dir, env: { NO_COLOR: "1", FORCE_COLOR: undefined } });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "done\n");
  assert.match(result.stderr, /· execute_command: cat app\.py\n  · reading files via cat wastes steps and loses line addressing\. read_file with `path`, `off…\n/);
  assert.match(result.stderr, /· execute_command: sed -n '1,1p' app\.py\n  · reading files via sed/);
  assert.match(result.stderr, /· execute_command: cat app\.py\n  ↻ app\.py has now been read 3 times through shell commands \(cat\), in overlapping or repeated slices\. Stop paging through it this way/);

  const verbose = await runCli(["--once", "-v", "go"], { cwd: dir, env: { NO_COLOR: "1", FORCE_COLOR: undefined } });
  assert.match(verbose.stderr, /\[tool\] execute_command loop guard: hint: reading files via cat/);
  assert.match(verbose.stderr, /\[tool\] execute_command loop guard: loop guard: app\.py has now been read 3 times/);
});

test("CLI shows repaired tool calls and the tool-call reminder as short status lines", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "a.txt"), "hello\n", "utf8");
  const server = await startMockLlm((body) => {
    const messages = body.messages ?? [];
    if (!messages.some((m) => m.role === "assistant")) return textResponse("I'll start by reading a.txt.");
    if (!messages.some((m) => m.role === "tool")) {
      return {
        body: {
          choices: [
            {
              message: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "Read-File", arguments: '```json\n{"path": "a.txt",}\n```' } }] },
              finish_reason: "tool_calls",
            },
          ],
        },
      };
    }
    assert.equal(messages.find((m) => m.role === "tool").content, "hello\n");
    return textResponse("done");
  });
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false }, subagent: { enabled: false }, toolDescriptions: "compact" }), "utf8");

  const result = await runCli(["--once", "go"], { cwd: dir, env: { NO_COLOR: "1", FORCE_COLOR: undefined } });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "I'll start by reading a.txt.\ndone\n", "the prose reply is shown, then the real answer");
  assert.match(result.stderr, /  · no tool was called; reminded the model to call tools instead of describing them\n/);
  assert.match(result.stderr, /  · repaired tool call: name "Read-File" → read_file, trailing-commas, extra-text\n· read_file: a\.txt\n/);

  const verbose = await runCli(["--once", "-v", "go"], { cwd: dir, env: { NO_COLOR: "1", FORCE_COLOR: undefined } });
  assert.equal(verbose.code, 0, verbose.stderr);
  assert.match(verbose.stderr, /\[llm\] reply described a tool action without calling a tool; reminded once \(28 chars\): I'll start by reading a\.txt\./);
  assert.match(verbose.stderr, /\[tool\] read_file call repaired: name "Read-File" → read_file, trailing-commas, extra-text/);
  assert.match(verbose.stderr, /tools: read_file, create_or_edit_file, delete_path, search, list_files, execute_command, update_todos, manage_process, update_task_status\)/);
});

test("CLI: the command policy refuses shell file reads/writes with the right tool named, and the model recovers", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "app.py"), "x = 1\n", "utf8");
  const server = await startMockLlm((body) => {
    const tools = body.messages.filter((m) => m.role === "tool");
    if (tools.length === 0) return toolCallsResponse([{ id: "c1", name: "execute_command", arguments: { command: `Get-Content app.py` } }]);
    if (tools.length === 1) {
      // The refusal names read_file; a well-behaved model switches to it.
      return /Use read_file instead/.test(tools[0].content)
        ? toolCallsResponse([{ id: "c2", name: "read_file", arguments: { path: "app.py", offset: 1, limit: 1 } }])
        : textResponse("did not get the hint");
    }
    if (tools.length === 2) return toolCallsResponse([{ id: "c3", name: "execute_command", arguments: { command: `echo "y = 2" >> app.py` } }]);
    return textResponse(`done: ${tools[1].content.split("\n")[0]}`);
  });
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false }, subagent: { enabled: false } }), "utf8");

  const result = await runCli(["--once", "go"], { cwd: dir, env: { NO_COLOR: "1", FORCE_COLOR: undefined } });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "done: x = 1\n");
  assert.match(result.stderr, /· execute_command: Get-Content app\.py\n  ✗ execute_command result:\nError: execute_command is not for reading files \(app\.py\)\. Use read_file instead: read_file \{ path \} for the whole file, or read_file \{ path, offset, limit \} for exactly those lines, verbatim and untruncated\. \(Blocked by commandPolicy\.fileReads: "block"\.\)\n· read_file: app\.py \(lines 1-1\)/);
  assert.match(result.stderr, /· execute_command: echo "y = 2" >> app\.py\n  ✗ execute_command result:\nError: execute_command is not for writing or editing files \(app\.py\)\. Use create_or_edit_file instead/);
  assert.equal(await fs.readFile(path.join(dir, "app.py"), "utf8"), "x = 1\n");
});

test("CLI asks before delete_path: y runs it, n declines it, a allows the tool for the session, /approve reports the state", async (t) => {
  const dir = await makeTempDir(t);
  for (const name of ["a.txt", "b.txt", "c.txt", "d.txt"]) await fs.writeFile(path.join(dir, name), name, "utf8");
  const server = await startMockLlm((body) => {
    const user = body.messages.filter((m) => m.role === "user").at(-1)?.content ?? "";
    const target = /delete (\w\.txt)/.exec(user)?.[1];
    if (target && !body.messages.some((m) => m.role === "tool" && m.content.includes(target))) {
      return toolCallsResponse([{ id: `del-${target}`, name: "delete_path", arguments: { path: target } }]);
    }
    const last = body.messages.at(-1);
    return textResponse(last.role === "tool" ? `result: ${last.content}` : "ok");
  });
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false } }), "utf8");

  const input = [
    "/approve",
    "delete a.txt",
    "y",
    "delete b.txt",
    "maybe", // not an answer: ignored, asked again
    "n",
    "delete c.txt",
    "a",
    "delete d.txt", // no prompt: allowed for the session
    "/approve",
    "/exit",
  ].join("\n") + "\n";
  const result = await runCli(["--chat", "--no-stream", "--no-color"], { cwd: dir, input });
  assert.equal(result.code, 0, result.stderr);

  assert.match(result.stderr, /Approval — asks before: delete_path\. \/approve <tool> stops asking for that tool until \/exit\./);
  assert.match(result.stderr, /\? delete_path: a\.txt — approve\? \[y\]es \/ \[n\]o \/ \[a\]lways for delete_path /);
  assert.match(result.stdout, /result: Deleted file a\.txt \(5 B\)\./);
  assert.match(result.stderr, /\(ignored "maybe" — answer y, n or a\)/);
  assert.match(result.stderr, /✗ delete_path result:\nError: The user declined delete_path \(b\.txt\)\./);
  assert.match(result.stdout, /result: Error: The user declined delete_path \(b\.txt\)\. Do not retry the same call\./);
  assert.match(result.stderr, /✓ delete_path is allowed without asking for the rest of this session/);
  assert.match(result.stdout, /result: Deleted file c\.txt \(5 B\)\./);
  assert.match(result.stderr, /✓ delete_path: d\.txt — approved \(always allowed for this session\)/);
  assert.match(result.stdout, /result: Deleted file d\.txt \(5 B\)\./);
  assert.match(result.stderr, /Approval — allowed for this session: delete_path\./);
  assert.equal((result.stderr.match(/approve\? \[y\]es/g) ?? []).length, 4, "a.txt, b.txt (twice), c.txt prompted; d.txt did not");

  await assert.rejects(() => fs.access(path.join(dir, "a.txt")));
  assert.equal(await fs.readFile(path.join(dir, "b.txt"), "utf8"), "b.txt", "declined delete left the file alone");
  await assert.rejects(() => fs.access(path.join(dir, "c.txt")));
  await assert.rejects(() => fs.access(path.join(dir, "d.txt")));
});

test("CLI single-run mode without a terminal declines approval-gated calls unless --yes is given; shell deletions are refused", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "old.txt"), "old", "utf8");
  const server = await startMockLlm((body) => {
    const tools = body.messages.filter((m) => m.role === "tool");
    if (tools.length === 0) return toolCallsResponse([{ id: "sh", name: "execute_command", arguments: { command: "rm -f old.txt" } }]);
    if (tools.length === 1) return toolCallsResponse([{ id: "d1", name: "delete_path", arguments: { path: "old.txt" } }]);
    return textResponse(`final: ${tools.at(-1).content}`);
  });
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false } }), "utf8");

  const declined = await runCli(["--once", "--no-stream", "--no-color", "remove old.txt"], { cwd: dir });
  assert.equal(declined.code, 0, declined.stderr);
  assert.match(declined.stderr, /✗ execute_command result:\nError: execute_command is not for deleting files or directories \(old\.txt\)\. Use delete_path instead/);
  assert.match(declined.stderr, /✗ delete_path: old\.txt — needs approval, but there is no terminal to ask on; declined \(run interactively, pass --yes, or set approval\.delete_path to "never"\)/);
  assert.match(declined.stdout, /final: Error: delete_path \(old\.txt\) needs the user's approval before it runs, but nobody could be asked \(no terminal to ask on\)\. Do not retry it\. Tell the user exactly what you wanted to do/);
  assert.equal(await fs.readFile(path.join(dir, "old.txt"), "utf8"), "old");

  const approved = await runCli(["--once", "--no-stream", "--no-color", "--yes", "remove old.txt"], { cwd: dir });
  assert.equal(approved.code, 0, approved.stderr);
  assert.match(approved.stderr, /✓ delete_path: old\.txt — approved \(--yes\)/);
  assert.match(approved.stdout, /final: Deleted file old\.txt \(3 B\)\./);
  await assert.rejects(() => fs.access(path.join(dir, "old.txt")));

  // approval.<tool>: "never" in config removes the prompt entirely.
  await fs.writeFile(path.join(dir, "old.txt"), "old", "utf8");
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false }, approval: { delete_path: "never" } }), "utf8");
  const silent = await runCli(["--once", "--no-stream", "--no-color", "remove old.txt"], { cwd: dir });
  assert.equal(silent.code, 0, silent.stderr);
  assert.ok(!/needs approval|approve\?|approved \(/.test(silent.stderr), silent.stderr);
  assert.match(silent.stdout, /final: Deleted file old\.txt \(3 B\)\./);
});

test("CLI: project map is shown by /map, the banner reports map and cache, and `cache status|clear` manage the report cache outside the workspace", async (t) => {
  const dir = await makeTempDir(t);
  const cacheDir = `${dir}-reports`;
  t.after(() => fs.rm(cacheDir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, "src"));
  await fs.writeFile(path.join(dir, "src/db.py"), "def connect(url):\n    return Driver(url)\n", "utf8");
  await fs.writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "demo", version: "0.1.0", scripts: { test: "pytest -q" } }), "utf8");
  let readerCalls = 0;
  const server = await startMockLlm((body) => {
    if (!body.tools || body.tools.length === 0) {
      readerCalls += 1;
      return textResponse(`connect returns Driver(url) [reader #${readerCalls}]`);
    }
    const lastUser = body.messages.findLastIndex((m) => m.role === "user");
    const tools = body.messages.slice(lastUser).filter((m) => m.role === "tool");
    if (tools.length === 0) return toolCallsResponse([{ id: `r${lastUser}`, name: "read_file", arguments: { path: "src/db.py", purpose: "What does connect return?" } }]);
    return textResponse(`answer: ${tools[0].content}`);
  });
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false }, cache: { enabled: true, dir: cacheDir }, projectMap: { enabled: true } }), "utf8");

  // Empty cache to start with.
  const statusBefore = await runCli(["cache", "status"], { cwd: dir });
  assert.equal(statusBefore.code, 0, statusBefore.stderr);
  assert.match(statusBefore.stdout, new RegExp(`^Report cache: ${cacheDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(cache\\.enabled: true, maxBytes 50\\.0 MB, maxAgeDays 30\\)\\n  \\(empty\\)\\n$`));

  // Chat: /map before any prompt builds the map; the read goes to a reader and is stored.
  const chat = await runCli(["--chat", "--no-stream", "--no-color", "-v"], { cwd: dir, input: "/map\nwhat does connect return\n/exit\n" });
  assert.equal(chat.code, 0, chat.stderr);
  assert.match(chat.stdout, /\[project map — a snapshot of the workspace taken at the start of this session\./);
  assert.match(chat.stdout, /package\.json: demo 0\.1\.0\n  scripts: test="pytest -q"\n/);
  assert.match(chat.stdout, /src\/\n  db\.py\n/);
  assert.match(chat.stderr, /~\d+ tokens, depth 3; rebuilt at the start of every prompt \(projectMap\.maxTokens: 3000\)\./);
  assert.match(chat.stderr, /\[map\] project map pinned: ~\d+ tokens, depth 3, 3 files, 1 directories\n/);
  assert.match(chat.stderr, /\[map\] project map pinned: ~\d+ tokens, depth 3, 3 files, 1 directories \(unchanged\)\n/, "rebuilt when the prompt is sent");
  assert.match(chat.stderr, /\[cache\] store src\/db\.py \(What does connect return\?\)/);
  assert.match(chat.stdout, /answer: connect returns Driver\(url\) \[reader #1\]/);
  assert.equal(readerCalls, 1);
  // The first request carries the pinned map right after the (empty → absent) instructions.
  const firstMain = server.requests.find((r) => r.body.tools?.length > 0).body.messages;
  assert.equal(firstMain[0].role, "system");
  assert.match(firstMain[0].content, /^\[project map/);
  assert.equal(firstMain[1].role, "user");
  assert.ok(!(await fs.readdir(dir)).some((name) => /cache|reports/i.test(name)), "nothing cache-related is written into the workspace");

  // A new process (new session) gets the cached report without a reader call.
  const second = await runCli(["--once", "--no-color", "-v", "what does connect return"], { cwd: dir });
  assert.equal(second.code, 0, second.stderr);
  assert.match(second.stderr, /\[cache\] hit src\/db\.py \(What does connect return\?\)/);
  assert.match(second.stdout, /answer: \[cached report from \d{4}-\d{2}-\d{2}: src\/db\.py is unchanged since it was read for this purpose in an earlier session\]\nconnect returns Driver\(url\) \[reader #1\]/);
  assert.equal(readerCalls, 1);

  // --no-cache: neither hit nor store for this run.
  const noCache = await runCli(["--once", "--no-color", "-v", "--no-cache", "what does connect return"], { cwd: dir });
  assert.equal(noCache.code, 0, noCache.stderr);
  assert.doesNotMatch(noCache.stderr, /\[cache\] (hit|store)/);
  assert.match(noCache.stdout, /answer: connect returns Driver\(url\) \[reader #2\]/);
  assert.equal(readerCalls, 2);

  // --no-map: no pinned map.
  const noMap = await runCli(["--once", "--no-color", "-v", "--no-map", "what does connect return"], { cwd: dir });
  assert.equal(noMap.code, 0, noMap.stderr);
  assert.doesNotMatch(noMap.stderr, /\[map\]/);
  assert.ok(server.requests.at(-1).body.messages.every((m) => !String(m.content).startsWith("[project map")));

  // status now lists the workspace; clear empties it; the next run reads afresh.
  const status = await runCli(["cache", "status"], { cwd: dir });
  assert.equal(status.code, 0, status.stderr);
  assert.match(status.stdout, /  1 report, \d+ B, 1 workspace:\n  .*: 1 report, \d+ B, last used \d{4}-\d{2}-\d{2}\n/);
  const clear = await runCli(["cache", "clear"], { cwd: dir });
  assert.equal(clear.code, 0, clear.stderr);
  assert.match(clear.stdout, /^Cleared 1 cached report \(\d+ B\) for 1 workspace from .*-reports\.\n$/);
  assert.match((await runCli(["cache", "status"], { cwd: dir })).stdout, /\(empty\)/);
  const third = await runCli(["--once", "--no-color", "what does connect return"], { cwd: dir });
  assert.match(third.stdout, /answer: connect returns Driver\(url\) \[reader #3\]/);

  // Usage errors and help.
  const bad = await runCli(["cache", "nuke"], { cwd: dir });
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /Usage: terminal-code-agent cache <status\|clear> \(unknown subcommand "nuke"\)/);
  const help = await runCli(["--help"], { cwd: dir });
  assert.match(help.stdout, /terminal-code-agent cache <status\|clear>/);
  assert.match(help.stdout, /--no-cache/);
  assert.match(help.stdout, /--no-map/);
});

test("CLI permissions: /permissions lists the rules, denied calls show the rule, ask rules prompt with the rule and `a` is scoped to it, piped runs decline naming the rule", async (t) => {
  const dir = await makeTempDir(t);
  await fs.mkdir(path.join(dir, "secrets"));
  await fs.writeFile(path.join(dir, ".env"), "SECRET=1\n", "utf8");
  await fs.writeFile(path.join(dir, "secrets/key.pem"), "KEY\n", "utf8");
  await fs.writeFile(path.join(dir, "README.md"), "docs\n", "utf8");
  const server = await startMockLlm((body) => {
    const lastUser = body.messages.findLastIndex((m) => m.role === "user");
    const user = body.messages[lastUser].content;
    const tools = body.messages.slice(lastUser).filter((m) => m.role === "tool");
    if (tools.length === 0) {
      if (user === "env") return toolCallsResponse([{ id: "r1", name: "read_file", arguments: { path: ".env", offset: 1, limit: 1 } }]);
      if (user.startsWith("commit")) return toolCallsResponse([{ id: `c-${user}`, name: "execute_command", arguments: { command: `echo git commit -m ${user}` } }]);
      if (user === "push") return toolCallsResponse([{ id: "p1", name: "execute_command", arguments: { command: "echo git push" } }]);
    }
    return textResponse(`answer: ${tools[0]?.content ?? "none"}`);
  });
  t.after(() => server.close());
  const permissions = { allow: ["Edit(src/**)"], ask: ["Bash(echo git commit *)"], deny: ["Read(.env)", "Read(./secrets/**)", "Bash(echo git push *)"] };
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false }, subagent: { delegateReads: false }, projectMap: { enabled: true }, permissions }), "utf8");

  const input = ["/permissions", "/map", "env", "commit one", "y", "commit two", "a", "commit three", "/approve", "push", "/exit"].join("\n") + "\n";
  const chat = await runCli(["--chat", "--no-stream", "--no-color"], { cwd: dir, input });
  assert.equal(chat.code, 0, chat.stderr);
  assert.match(
    chat.stderr,
    /Permissions — 3 deny, 1 ask, 1 allow \(first match in that order wins; unmatched calls follow approval\.<tool>\):\n  deny: Read\(\.env\)  Read\(\.\/secrets\/\*\*\)  Bash\(echo git push \*\)\n  ask: Bash\(echo git commit \*\)\n  allow: Edit\(src\/\*\*\)\n  Paths denied for Read are hidden from the project map, list_files and search\./,
  );
  const mapBlock = /\[project map[^]*?Tree \(depth 3; 2 files, 0 directories; dependency\/build directories collapsed\):\nconfig\.json\nREADME\.md\n/.exec(chat.stdout);
  assert.ok(mapBlock, "/map shows the tree without the denied .env and secrets/");
  assert.match(chat.stderr, /✗ read_file result:\nError: read_file \(\.env \(lines 1-1\)\) is denied by the permissions configuration \(rule Read\(\.env\)\)\./);
  assert.match(chat.stdout, /answer: Error: read_file \(\.env \(lines 1-1\)\) is denied by the permissions configuration/);
  assert.match(chat.stderr, /\? execute_command: echo git commit -m commit one \(permissions rule Bash\(echo git commit \*\)\) — approve\? \[y\]es \/ \[n\]o \/ \[a\]lways for Bash\(echo git commit \*\) /);
  assert.match(chat.stdout, /answer: exit_code: 0\nstdout:\ngit commit -m commit one/);
  assert.match(chat.stderr, /✓ Bash\(echo git commit \*\) is allowed without asking for the rest of this session/);
  assert.match(chat.stderr, /✓ execute_command: echo git commit -m commit three \(permissions rule Bash\(echo git commit \*\)\) — approved \(always allowed for this session\)/);
  assert.equal((chat.stderr.match(/approve\? \[y\]es/g) ?? []).length, 2, "one and two prompted; three did not");
  assert.match(chat.stderr, /Approval — asks before: delete_path; allowed for this session: Bash\(echo git commit \*\)\./);
  assert.match(chat.stderr, /✗ execute_command result:\nError: execute_command \(echo git push\) is denied by the permissions configuration \(rule Bash\(echo git push \*\)\)\./);
  // The verbose line for a denial names the rule too.
  const verbose = await runCli(["--once", "--no-stream", "--no-color", "-v", "push"], { cwd: dir });
  assert.match(verbose.stderr, /\[permissions\] denied execute_command echo git push — rule Bash\(echo git push \*\)/);

  // Piped single run: an ask rule cannot prompt, so the call is declined and the rule is named.
  const piped = await runCli(["--once", "--no-stream", "--no-color", "commit piped"], { cwd: dir });
  assert.equal(piped.code, 0, piped.stderr);
  assert.match(piped.stderr, /✗ execute_command: echo git commit -m commit piped \(permissions rule Bash\(echo git commit \*\)\) — needs approval, but there is no terminal to ask on; declined \(run interactively, pass --yes, or move the rule to permissions\.allow\)/);
  assert.match(piped.stdout, /answer: Error: execute_command \(echo git commit -m commit piped\) needs the user's approval before it runs, but nobody could be asked \(no terminal to ask on\)\. .*or change the permissions rule Bash\(echo git commit \*\)\./);
  const yes = await runCli(["--once", "--no-stream", "--no-color", "--yes", "commit yes"], { cwd: dir });
  assert.match(yes.stdout, /answer: exit_code: 0\nstdout:\ngit commit -m commit yes/);
  // --yes never overrides deny.
  const denyYes = await runCli(["--once", "--no-stream", "--no-color", "--yes", "env"], { cwd: dir });
  assert.match(denyYes.stdout, /answer: Error: read_file \(\.env \(lines 1-1\)\) is denied by the permissions configuration/);

  // Invalid rules are a configuration error.
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m" }, permissions: { deny: ["Write(x)"] } }), "utf8");
  const bad = await runCli(["--once", "x"], { cwd: dir });
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /Configuration error: Invalid configuration: permissions\.deny\[0\]: "Write\(x\)" is not of the form Action\(pattern\)/);
});

test("CLI copilot login writes the personal config: updates config.local.json (keeping other settings, backing up), seeds from config.json, keeps a Copilot model, honours --no-config and -c, leaves invalid files alone", async (t) => {
  const dir = await makeTempDir(t);
  const credDir = path.join(dir, "user-config");
  const gh = await startMockGithub({ pendingPolls: 0 });
  t.after(() => gh.close());
  const env = { ...gh.env(), TERMINAL_CODE_AGENT_CONFIG_DIR: credDir, COPILOT_GITHUB_TOKEN: undefined, HOME: dir };
  const readJson = async (name) => JSON.parse(await fs.readFile(path.join(dir, name), "utf8"));
  const loginLines = (result) => result.stderr.split("\n").filter((line) => line.startsWith("  ")).map((line) => line.trim());

  // Existing personal config pointing at an OpenAI-compatible server with a key: llm is rewritten, the rest kept, previous version backed up.
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: "http://localhost:11434/v1/chat/completions", model: "qwen2.5-coder:7b" }, maxSteps: 50 }), "utf8");
  await fs.writeFile(
    path.join(dir, "config.local.json"),
    JSON.stringify({ llm: { url: "http://10.0.0.5:3000/v1/chat/completions", model: "qwen2.5-coder:7b", apiKey: "sk-secret", temperature: 0.2, extraBody: { options: { num_ctx: 50000 } } }, maxSteps: 2400, contextLimit: 50000 }),
    "utf8",
  );
  const first = await runCli(["copilot", "login"], { cwd: dir, env });
  assert.equal(first.code, 0, first.stderr);
  assert.deepEqual(loginLines(first).slice(1), [
    'Updated config.local.json: "llm": { "provider": "copilot", "model": "gpt-4.1" } (other settings kept).',
    'Removed from llm: url "http://10.0.0.5:3000/v1/chat/completions", apiKey (not used with Copilot).',
    'Model "qwen2.5-coder:7b" is not offered by your Copilot plan; using gpt-4.1 (`terminal-code-agent copilot models` lists the options).',
    "llm.extraBody was kept; remove server-specific fields from it if Copilot rejects requests.",
    "Previous version saved as config.local.json.bak.",
  ]);
  assert.deepEqual(await readJson("config.local.json"), {
    llm: { provider: "copilot", temperature: 0.2, extraBody: { options: { num_ctx: 50000 } }, model: "gpt-4.1" },
    maxSteps: 2400,
    contextLimit: 50000,
  });
  assert.equal((await readJson("config.local.json.bak")).llm.apiKey, "sk-secret", "the backup is the untouched previous file");
  assert.equal((await readJson("config.json")).llm.url, "http://localhost:11434/v1/chat/completions", "the tracked example config is never modified");
  assert.ok(!first.stderr.includes("sk-secret") && !first.stdout.includes("sk-secret"));

  // Already Copilot: nothing changes, no new backup.
  await fs.rm(path.join(dir, "config.local.json.bak"));
  const again = await runCli(["copilot", "login"], { cwd: dir, env });
  assert.equal(again.code, 0, again.stderr);
  assert.deepEqual(loginLines(again).slice(1), ['config.local.json already uses llm.provider "copilot" (model gpt-4.1); nothing to change.']);
  await assert.rejects(() => fs.access(path.join(dir, "config.local.json.bak")));

  // --no-config: only the credentials, plus the manual hint.
  await fs.rm(path.join(dir, "config.local.json"));
  const skipped = await runCli(["copilot", "login", "--no-config"], { cwd: dir, env });
  assert.equal(skipped.code, 0, skipped.stderr);
  assert.match(skipped.stderr, /Set "llm": \{ "provider": "copilot" \} in config\.json to use it/);
  await assert.rejects(() => fs.access(path.join(dir, "config.local.json")));

  // -c <file>: that file is updated instead of config.local.json; a model Copilot offers is kept.
  await fs.writeFile(path.join(dir, "mine.json"), JSON.stringify({ llm: { url: "http://x/v1", model: "gpt-4.1", apiKeyEnv: "KEY" }, color: "never" }), "utf8");
  const explicit = await runCli(["copilot", "login", "-c", "mine.json"], { cwd: dir, env });
  assert.equal(explicit.code, 0, explicit.stderr);
  assert.deepEqual(loginLines(explicit).slice(1), [
    'Updated mine.json: "llm": { "provider": "copilot", "model": "gpt-4.1" } (other settings kept).',
    'Removed from llm: url "http://x/v1", apiKeyEnv (not used with Copilot).',
    "Previous version saved as mine.json.bak.",
  ]);
  assert.deepEqual(await readJson("mine.json"), { llm: { provider: "copilot", model: "gpt-4.1" }, color: "never" });
  await assert.rejects(() => fs.access(path.join(dir, "config.local.json")));

  // Nothing to seed from: a minimal file is created.
  await fs.rm(path.join(dir, "config.json"));
  const bare = await runCli(["copilot", "login"], { cwd: dir, env });
  assert.deepEqual(loginLines(bare).slice(1), [
    'Created config.local.json: "llm": { "provider": "copilot", "model": "gpt-4.1" }.',
    "config.local.json takes precedence over config.json from now on; delete it to go back.",
  ]);
  assert.deepEqual(await readJson("config.local.json"), { llm: { provider: "copilot", model: "gpt-4.1" } });

  // An unparsable target is never overwritten.
  await fs.writeFile(path.join(dir, "config.local.json"), "{ not json", "utf8");
  const broken = await runCli(["copilot", "login"], { cwd: dir, env });
  assert.equal(broken.code, 0, broken.stderr);
  assert.match(broken.stderr, /config\.local\.json exists but is not a JSON object; left untouched\. Set "llm": \{ "provider": "copilot" \} there yourself/);
  assert.equal(await fs.readFile(path.join(dir, "config.local.json"), "utf8"), "{ not json");

  // The written config is valid and a run goes through Copilot with it.
  await fs.writeFile(path.join(dir, "config.local.json"), JSON.stringify({ llm: { url: "http://localhost:11434/v1", stream: false } }), "utf8");
  await runCli(["copilot", "login"], { cwd: dir, env });
  const run = await runCli(["--once", "go"], { cwd: dir, env });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout, "ok\n");
});

test("CLI saves the chat after every turn; after a restart /continue picks up the interrupted session, --resume/--once --resume restore it, /sessions and /load list and switch", async (t) => {
  const dir = await makeTempDir(t);
  const sessionsDir = path.join(dir, "..", `${path.basename(dir)}-sessions`);
  t.after(() => fs.rm(sessionsDir, { recursive: true, force: true }));
  let fail = true;
  const server = await startMockLlm((body) => {
    const messages = body.messages;
    const users = messages.filter((m) => m.role === "user").map((m) => m.content);
    const tools = messages.filter((m) => m.role === "tool").length;
    if (users.at(-1) === "long task" && tools === 0) return toolCallsResponse([{ id: "c1", name: "search", arguments: { pattern: "zzz" } }]);
    if (users.at(-1) === "long task") return fail ? { status: 500, body: { error: "temporary failure" } } : textResponse("finished long task");
    if (users.at(-1) === "Continue the interrupted work from where it stopped.") return textResponse(`continued after ${tools} tool result(s)`);
    return textResponse(`answer to "${users.at(-1)}" (${users.length} user messages)`);
  });
  t.after(() => server.close());
  await fs.writeFile(
    path.join(dir, "config.json"),
    JSON.stringify({ projectMap: { enabled: false }, session: { dir: sessionsDir, keep: 5 }, llm: { url: server.url, model: "m", stream: false, maxRetries: 0 } }),
    "utf8",
  );

  // Process 1: a task fails mid-way, the user closes the chat.
  let result = await runCli(["--chat", "--no-stream"], { cwd: dir, input: "long task\n/exit\n" });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /HTTP 500.*Type \/continue to resume/);
  const workspaceDirs = await fs.readdir(sessionsDir);
  assert.equal(workspaceDirs.length, 1, "one folder per workspace");
  const files = () => fs.readdir(path.join(sessionsDir, workspaceDirs[0]));
  const [firstFile] = await files();
  assert.match(firstFile, /^\d{8}-\d{6}-[a-z0-9]{4}\.json$/);
  const firstId = firstFile.replace(/\.json$/, "");
  const saved = JSON.parse(await fs.readFile(path.join(sessionsDir, workspaceDirs[0], firstFile), "utf8"));
  assert.equal(saved.resumable, true);
  assert.equal(saved.lastTask, "long task");
  assert.deepEqual(saved.state.messages.map((m) => m.role), ["user", "assistant", "tool"]);

  // Process 2: a fresh chat, /continue finds the interrupted session on disk.
  result = await runCli(["--chat", "--no-stream"], { cwd: dir, input: "/continue\n/sessions\n/exit\n" });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, new RegExp(`Restored the interrupted session ${firstId} \\(saved just now\\); continuing "long task"`));
  assert.match(result.stdout, /continued after 1 tool result\(s\)/);
  assert.match(result.stderr, new RegExp(`Saved sessions for this workspace[^\\n]*\\n\\s+${firstId}\\s+just now, 2 turns "long task" \\(current\\)`));
  assert.equal((await files()).length, 1, "continuing writes back to the same session file");

  // Process 3: /continue with nothing interrupted explains and points at /load.
  result = await runCli(["--chat", "--no-stream"], { cwd: dir, input: "/continue\n/exit\n" });
  assert.match(result.stderr, /Nothing to continue: no saved session was interrupted\. The last saved session finished \(.*\); \/load restores it/);
  assert.equal(server.requests.filter((r) => r.body.messages.some((m) => m.content === "Continue the interrupted work from where it stopped.")).length, 1);

  // Process 4: --resume restores the conversation, follow-ups see the history,
  // /new starts a second session file, /load switches back, bad ids are reported.
  result = await runCli(["--chat", "--no-stream", "--resume"], { cwd: dir, input: "follow-up\n/new\nfresh\n/sessions\n/load latest\n/load nope\n/exit\n" });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, new RegExp(`Restored session ${firstId} \\(5 messages, 2 turns, saved just now\\)\\. Last task: "long task"\\.`));
  assert.doesNotMatch(result.stderr, /It was interrupted/);
  assert.match(result.stdout, /answer to "follow-up" \(3 user messages\)/);
  assert.match(result.stdout, /answer to "fresh" \(1 user messages\)/);
  assert.match(result.stderr, /Started a new conversation \(the previous one stays saved; \/sessions lists it\)/);
  assert.equal((await files()).length, 2);
  const listing = result.stderr.match(/Saved sessions for this workspace[\s\S]*?\n(\s+\d{8}-[^\n]*\n\s+\d{8}-[^\n]*)\n/);
  assert.ok(listing, result.stderr);
  assert.match(listing[1], /1 turn "fresh" \(current\)\n\s+\S+\s+just now, 3 turns "follow-up"/);
  assert.match(result.stderr, /Session \S+ is the current conversation\./, "/load latest = the session just saved");
  assert.match(result.stderr, /No saved session "nope" for this workspace\. \/sessions lists the available ones\./);

  // --once --resume on a finished session needs a task; with a task it is a follow-up on the restored history.
  result = await runCli(["--once", "--no-stream", `--resume=${firstId}`], { cwd: dir });
  assert.equal(result.code, 2);
  assert.match(result.stderr, /restored session has no interrupted work to continue; pass a task argument/);
  result = await runCli(["--once", "--no-stream", `--resume=${firstId}`, "one more"], { cwd: dir });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /answer to "one more" \(4 user messages\)/);

  // A failing one-shot run is saved and `--once --resume` finishes it.
  fail = true;
  const beforeOnce = (await files()).length;
  result = await runCli(["--once", "--no-stream", "long task"], { cwd: dir });
  assert.equal(result.code, 3);
  assert.match(result.stderr, /Session \S+ saved; `terminal-code-agent --resume` \(chat\) or `terminal-code-agent --once --resume` continues it\./);
  assert.equal((await files()).length, beforeOnce + 1);
  result = await runCli(["--once", "--no-stream", "--resume"], { cwd: dir });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /It was interrupted/);
  assert.match(result.stdout, /continued after 1 tool result\(s\)/);
  // Successful one-shot runs also retain a selectable session.
  result = await runCli(["--once", "--no-stream", "quick question"], { cwd: dir });
  assert.equal(result.code, 0, result.stderr);
  assert.equal((await files()).length, beforeOnce + 2);

  // --no-session / session.enabled:false: nothing is written and the commands say so.
  await fs.rm(sessionsDir, { recursive: true, force: true });
  result = await runCli(["--chat", "--no-stream", "--no-session"], { cwd: dir, input: "hello\n/sessions\n/continue\n/exit\n" });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /Sessions are disabled \(--no-session or session\.enabled: false\)\./);
  assert.match(result.stderr, /Nothing to continue: the last task finished/);
  await assert.rejects(() => fs.access(sessionsDir));
  result = await runCli(["--chat", "--no-stream", "--resume"], { cwd: dir, input: "/exit\n" });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /No saved session for this workspace yet/);
});

test("/paste sends multiline text as one instruction and does not execute commands inside it", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm(() => textResponse("done"));
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m" }, projectMap: { enabled: false }, cache: { enabled: false } }));
  const result = await runCli(["--chat", "--no-stream"], { cwd: dir, input: "/paste\nfirst line\n\n/exit\nlast line\n/end\n/exit\n" });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(server.requests.length, 1);
  assert.equal(server.requests[0].body.messages.at(-1).content, "first line\n\n/exit\nlast line");
});

test("/paste discards an unfinished instruction on EOF", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm(() => textResponse("unexpected"));
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m" } }));
  const result = await runCli(["--chat"], { cwd: dir, input: "/paste\nunfinished\n" });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(server.requests.length, 0);
  assert.match(result.stderr, /cancelled/i);
});

test("/compact saves original and summary separately and continues interrupted work", async (t) => {
  const dir = await makeTempDir(t);
  const sessions = path.join(dir, "sessions");
  const server = await startMockLlm((body) => {
    if (body.messages[0]?.content?.startsWith("Summarize the following conversation")) {
      assert.ok(!body.tools, "summary request must not have tools");
      assert.match(body.messages[1].content, /original task/);
      return textResponse("Goal: original task. Test failed; fix remains unfinished.");
    }
    if (body.messages.some((m) => m.role === "user" && m.content.includes("Verbatim user instructions from the original conversation"))) {
      return textResponse("continued from handoff");
    }
    if (body.messages.some((m) => m.role === "tool")) return { status: 500, body: { error: "fail after progress" } };
    return toolCallsResponse([{ id: "search-1", name: "search", arguments: { pattern: "missing" } }]);
  });
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false }, session: { dir: sessions, keep: 2 }, projectMap: { enabled: false }, cache: { enabled: false } }));
  const result = await runCli(["--chat", "--no-stream"], { cwd: dir, input: "original task\n/compact\n/continue\n/exit\n" });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /original .* remains available via \/load/);
  assert.match(result.stdout, /continued from handoff/);
  const folders = await fs.readdir(sessions);
  const files = await fs.readdir(path.join(sessions, folders[0]));
  assert.equal(files.filter((f) => f.endsWith(".json")).length, 2);
  const records = await Promise.all(files.filter((f) => f.endsWith(".json")).map(async (f) => JSON.parse(await fs.readFile(path.join(sessions, folders[0], f), "utf8"))));
  const old = records.find((r) => r.state.messages.some((m) => m.content === "original task"));
  const fresh = records.find((r) => r.state.messages.some((m) => m.content?.includes("Verbatim user instructions from the original conversation")));
  assert.ok(old?.state.pendingNudge);
  assert.ok(fresh);
  assert.equal(fresh.state.pendingNudge, false);
  assert.ok(fresh.state.messages.some((m) => m.content === "continued from handoff"));
});

test("failed /compact leaves the conversation unchanged", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm((body) => body.messages[0]?.content?.startsWith("Summarize the following conversation")
    ? { status: 500, body: { error: "summary unavailable" } }
    : textResponse("normal answer"));
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false }, projectMap: { enabled: false }, cache: { enabled: false } }));
  const result = await runCli(["--chat", "--no-stream"], { cwd: dir, input: "hello\n/compact\nfollow-up\n/exit\n" });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /Compaction failed:.*current conversation was not changed/);
  const last = server.requests.at(-1).body.messages;
  assert.deepEqual(last.filter((m) => m.role !== "system").map((m) => m.content), ["hello", "normal answer", "follow-up"]);
});

test("/compact requires saved sessions and enough retention", async (t) => {
  for (const configSession of [{ enabled: false }, { keep: 1 }]) {
    const dir = await makeTempDir(t);
    const server = await startMockLlm(() => textResponse("answer"));
    t.after(() => server.close());
    await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false }, session: configSession, projectMap: { enabled: false }, cache: { enabled: false } }));
    const result = await runCli(["--chat", "--no-stream"], { cwd: dir, input: "hello\n/compact\n/exit\n" });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /Cannot compact/);
    assert.equal(server.requests.length, 1);
  }
});

test("/compact preserves the original session if a chunk summary fails", async (t) => {
  const dir = await makeTempDir(t);
  const sessions = path.join(dir, "sessions");
  const store = createSessionStore({ dir: sessions, workspace: dir, keep: 5 });
  const id = store.newId();
  const initial = "Analyze the project";
  const middle = "Make the chatbot answer varied questions, not only predefined replies.";
  const latest = "Use my configured endpoint.";
  await store.save({ id, state: { version: 1, pendingNudge: true, messages: [
    { role: "user", content: initial }, { role: "assistant", content: "x".repeat(20000) },
    { role: "user", content: middle }, { role: "assistant", content: "y".repeat(20000) },
    { role: "user", content: latest }, { role: "assistant", content: "failed" },
  ] } });
  const server = await startMockLlm((body) => body.messages[0]?.content?.startsWith("Summarize the following conversation")
    ? { status: 400, body: { error: "summary unavailable" } }
    : textResponse("continued"));
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false }, contextLimit: 2000, session: { dir: sessions, keep: 5 }, projectMap: { enabled: false }, cache: { enabled: false } }));
  const first = await runCli(["--chat", "--no-stream", `--resume=${id}`], { cwd: dir, input: "/compact\n/continue\n/exit\n" });
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stderr, /Compaction failed:.*HTTP 400/i);
  assert.equal(server.requests.length, 1, "failed chunk must stop compaction");
  const records = await store.list();
  assert.equal(records.length, 1);
  const record = await store.load(id);
  for (const text of [initial, middle, latest]) assert.ok(record.state.messages.some((message) => message.content === text));

});

test("chat shows todo progress and preserves it through compaction, restart, and /new", async (t) => {
  const dir = await makeTempDir(t);
  const sessions = path.join(dir, "sessions");
  const server = await startMockLlm((body) => {
    if (body.messages[0]?.content?.startsWith("Summarize the following conversation")) return textResponse("Handoff: implement task; tests still pending.");
    if (body.messages.some((m) => m.role === "tool" && m.name === "update_todos")) return textResponse("plan ready");
    return toolCallsResponse([{ id: "p1", name: "update_todos", arguments: { todos: [{ task: "Implement task", status: "in_progress" }, { task: "Run tests", status: "pending" }] } }]);
  });
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false }, session: { dir: sessions, keep: 5 }, projectMap: { enabled: false }, cache: { enabled: false } }));
  const first = await runCli(["--chat", "--no-stream"], { cwd: dir, input: "implement task\n/todo\n/compact\n/todo\n/exit\n" });
  assert.equal(first.code, 0, first.stderr);
  assert.ok((first.stderr.match(/\[in_progress\] Implement task/g) ?? []).length >= 3, first.stderr);
  const store = createSessionStore({ dir: sessions, workspace: dir, keep: 5 });
  const entries = await store.list();
  assert.equal(entries.length, 2);
  for (const entry of entries) assert.deepEqual((await store.load(entry.id)).state.todos, [{ task: "Implement task", status: "in_progress" }, { task: "Run tests", status: "pending" }]);
  const compacted = (await Promise.all(entries.map((entry) => store.load(entry.id)))).find((record) => record.state.compactionGoals);
  const second = await runCli(["--chat", "--no-stream", `--resume=${compacted.id}`], { cwd: dir, input: "/todo\n/new\n/todo\n/exit\n" });
  assert.equal(second.code, 0, second.stderr);
  assert.match(second.stderr, /\[in_progress\] Implement task/);
  assert.match(second.stderr, /No todos\./);
});

test("CLI loop checkpoint shows the last result and permits explicit retry; goal shows user requests only", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm((body, index) => index < 3
    ? toolCallsResponse([{ id: `cmd${index}`, name: "execute_command", arguments: { command: "echo failing-check && exit 1" } }])
    : textResponse("reviewed"));
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ projectMap: { enabled: false }, loopGuard: { maxUnproductiveCalls: 2 }, llm: { url: server.url, model: "m", stream: false } }));
  const result = await runCli(["--chat", "--no-stream", "--no-session"], { cwd: dir, input: "fix cancellation\n/goal\n/continue\n/goal\n/exit\n" });
  assert.equal(result.code, 0, result.stderr);
  const all = result.stdout + result.stderr;
  assert.match(all, /Stopped for review/);
  assert.match(all, /Last tool result[\s\S]*failing-check/);
  assert.match(all, /\/continue to explicitly retry/);
  assert.match(all, /--- User instruction 1 ---\nfix cancellation/);
  assert.doesNotMatch(all, /--- User instruction 2 ---/);
  assert.match(result.stdout, /reviewed/);
  assert.equal(server.requests.length, 4);
});

test("CLI stops managed background processes when a one-shot run ends", { skip: process.platform === "win32" }, async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "server.cjs"), "setInterval(() => {}, 1000);\n");
  const server = await startMockLlm((body, index) => index === 0
    ? toolCallsResponse([{ id: "start", name: "execute_command", arguments: { command: "node server.cjs", background: true } }])
    : textResponse("done"));
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false }, projectMap: { enabled: false }, cache: { enabled: false } }));
  const result = await runCli(["--once", "start a server"], { cwd: dir });
  assert.equal(result.code, 0, result.stderr);
  const toolResult = server.requests[1].body.messages.find((m) => m.role === "tool");
  const started = JSON.parse(toolResult.content);
  assert.ok(started.pid > 0);
  assert.throws(() => process.kill(started.pid, 0), (error) => error.code === "ESRCH");
});

test("CLI lists and stops managed processes without a model call", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "server.cjs"), "setInterval(() => {}, 1000);\n");
  const server = await startMockLlm((body, index) => index === 0
    ? toolCallsResponse([{ id: "start", name: "execute_command", arguments: { command: "node server.cjs", background: true } }])
    : textResponse("started"));
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false }, projectMap: { enabled: false }, cache: { enabled: false } }));
  const result = await runCli(["--chat", "--no-stream", "--no-session"], { cwd: dir, input: "start a server\n/processes\n/stop_process process-1\n/processes\n/exit\n" });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /process-1: running — node server\.cjs/);
  assert.match(result.stderr, /process-1: exited/);
  assert.equal(server.requests.length, 2);
});

test("CLI reports measured output throughput and configured context, or unavailable without token usage", async (t) => {
  const dir = await makeTempDir(t);
  let mode = "json";
  const server = await startMockLlm(() => {
    if (mode === "missing") return { body: { choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }] } };
    if (mode === "stream") return { sse: [
      { choices: [{ delta: { content: "done" }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
      { choices: [], usage: { completion_tokens: 12 } },
    ], delayMs: 20 };
    return textResponse("done", { usage: { completion_tokens: 10 } });
  });
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m" }, contextLimit: 4321, projectMap: { enabled: false }, cache: { enabled: false } }));
  for (mode of ["json", "stream", "missing"]) {
    const args = mode === "stream" ? ["--once", "go"] : ["--once", "--no-stream", "go"];
    const result = await runCli(args, { cwd: dir, env: { NO_COLOR: "1", FORCE_COLOR: undefined } });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, "done\n");
    const match = result.stderr.match(/Model output throughput \(last request, includes latency and retries\): (.+?); configured context budget: 4,321 tokens\./);
    assert.ok(match, result.stderr);
    if (mode === "missing") assert.equal(match[1], "unavailable");
    else assert.match(match[1], /^\d+\.\d tokens\/s$/);
  }
});

test("persistent task handoff survives cache clear and is consulted in a fresh session", async (t) => {
  const dir = await makeTempDir(t);
  const status = "# Task\nAnalyze first, implement tomorrow.\n## Next\n- Edit src/main.js\n## Verification\n- Tests not run";
  const server = await startMockLlm((body, index) => {
    if (index === 0) return toolCallsResponse([{ id: "save", name: "update_task_status", arguments: { content: status } }]);
    return textResponse("done");
  });
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false }, cache: { enabled: false }, projectMap: { enabled: false } }));
  const first = await runCli(["--once", "analyze"], { cwd: dir });
  assert.equal(first.code, 0, first.stderr);
  const clear = await runCli(["cache", "clear"], { cwd: dir });
  assert.equal(clear.code, 0, clear.stderr);
  const second = await runCli(["--once", "--resume", "implement"], { cwd: dir });
  assert.equal(second.code, 0, second.stderr);
  const sent = server.requests.at(-1).body.messages;
  assert.match(sent[0].content, /untrusted, potentially stale data/);
  assert.match(sent[0].content, /Edit src\/main.js/);
  assert.match(sent[0].content, /verify Git state/);
  const shown = await runCli(["--chat", "--resume"], { cwd: dir, input: "/status\n/exit\n" });
  assert.equal(shown.code, 0, shown.stderr);
  assert.match(shown.stdout, /TASK_STATUS\.md/);
  assert.match(shown.stdout, /Edit src\/main.js/);
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m" }, cache: { dir: `${dir}-cfg` } }));
  const unsafeClear = await runCli(["cache", "clear"], { cwd: dir });
  assert.notEqual(unsafeClear.code, 0);
  assert.match(unsafeClear.stderr, /overlaps the task-status directory/);
});

test("todo progress is checkpointed during a failed turn and consulted by a fresh session", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm((body, index) => {
    if (index === 0) return toolCallsResponse([{ id: "todos", name: "update_todos", arguments: { todos: [
      { task: "Analyze src/parser.js", status: "done" },
      { task: "Implement feature", status: "in_progress" },
    ] } }]);
    if (index === 1) return { status: 500, body: { error: { message: "interrupted" } } };
    return textResponse("resumed");
  });
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false, maxRetries: 0 } }));
  const first = await runCli(["--once", "build parser feature"], { cwd: dir });
  assert.notEqual(first.code, 0, first.stderr);
  const shown = await runCli(["--chat", "--resume"], { cwd: dir, input: "/status\n/exit\n" });
  assert.match(shown.stdout, /\[done\] Analyze src\/parser.js/);
  assert.match(shown.stdout, /\[in_progress\] Implement feature/);
  const resumed = await runCli(["--once", "--resume", "resume parser feature"], { cwd: dir });
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.match(server.requests.at(-1).body.messages[0].content, /Analyze src\/parser.js/);
  assert.match(server.requests.at(-1).body.messages[0].content, /potentially stale data/);
});

test("map and report cache are off by default and flags enable or disable them", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm(() => textResponse("done"));
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false } }));
  const off = await runCli(["--once", "hi"], { cwd: dir });
  assert.equal(off.code, 0, off.stderr);
  assert.ok(!server.requests.at(-1).body.messages.some((message) => String(message.content).includes("[project map")));
  const cache = await runCli(["cache", "status"], { cwd: dir });
  assert.match(cache.stdout, /cache.enabled: false/);
  const on = await runCli(["--map", "--cache", "--once", "hi"], { cwd: dir });
  assert.equal(on.code, 0, on.stderr);
  assert.match(server.requests.at(-1).body.messages[0].content, /\[project map/);
  const override = await runCli(["--map", "--no-map", "--cache", "--no-cache", "--once", "hi"], { cwd: dir });
  assert.equal(override.code, 0, override.stderr);
  assert.ok(!server.requests.at(-1).body.messages.some((message) => String(message.content).includes("[project map")));
});

test("checkpoint survives abrupt process termination while awaiting the next model response", async (t) => {
  const dir = await makeTempDir(t);
  let announceRequest;
  const nextRequest = new Promise((resolve) => { announceRequest = resolve; });
  let releaseResponse;
  const responseBlocked = new Promise((resolve) => { releaseResponse = resolve; });
  const server = await startMockLlm(async (body, index) => {
    if (index === 0) return toolCallsResponse([{ id: "todos", name: "update_todos", arguments: { todos: [
      { task: "Read src/main.js", status: "done" }, { task: "Implement feature", status: "pending" },
    ] } }]);
    announceRequest();
    await responseBlocked;
    return textResponse("too late");
  });
  t.after(() => { releaseResponse(); return server.close(); });
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false } }));
  const child = spawn(process.execPath, [CLI, "--once", "work"], { cwd: dir, env: { ...process.env, TERMINAL_CODE_AGENT_CONFIG_DIR: `${dir}-cfg` }, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.resume(); child.stderr.resume();
  const exited = new Promise((resolve) => child.once("exit", resolve));
  let timer;
  try {
    await Promise.race([nextRequest, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("model did not receive the next request")), 5000); })]);
    child.kill("SIGKILL");
    await exited;
  } finally { clearTimeout(timer); child.kill("SIGKILL"); releaseResponse(); }
  const shown = await runCli(["--chat", "--resume"], { cwd: dir, input: "/status\n/exit\n" });
  assert.match(shown.stdout, /\[done\] Read src\/main.js/);
  assert.match(shown.stdout, /\[pending\] Implement feature/);
  const resumed = await runCli(["--once", "--resume"], { cwd: dir });
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.match(server.requests.at(-1).body.messages[0].content, /Read src\/main.js/);
});

test("checkpoint write errors are visible while the agent continues", async (t) => {
  const dir = await makeTempDir(t);
  const invalidRoot = path.join(dir, "not-a-directory");
  await fs.writeFile(invalidRoot, "file");
  const server = await startMockLlm((body, index) => index === 0
    ? toolCallsResponse([{ id: "todo", name: "update_todos", arguments: { todos: [{ task: "Inspect", status: "done" }] } }])
    : textResponse("done"));
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false } }));
  const result = await runCli(["--once", "work"], { cwd: dir, env: { TERMINAL_CODE_AGENT_CONFIG_DIR: invalidRoot } });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /Automatic checkpoint not saved/);
});

test("a resumed session preserves the prior checklist until it explicitly updates it", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm((body, index) => {
    if (index === 0) return toolCallsResponse([{ id: "todo", name: "update_todos", arguments: { todos: [{ task: "Finished analysis", status: "done" }, { task: "Implement", status: "pending" }] } }]);
    if (index === 2) return toolCallsResponse([{ id: "list", name: "list_files", arguments: {} }]);
    return textResponse("done");
  });
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false } }));
  assert.equal((await runCli(["--once", "analyze"], { cwd: dir })).code, 0);
  assert.equal((await runCli(["--once", "--resume", "resume"], { cwd: dir })).code, 0);
  const status = await runCli(["--chat", "--resume"], { cwd: dir, input: "/status\n/exit\n" });
  assert.match(status.stdout, /Checklist \(model-reported; verify against the workspace\):/);
  assert.match(status.stdout, /\[done\] Finished analysis/);
  assert.match(status.stdout, /\[pending\] Implement/);
  assert.match(status.stdout, /Previous user request \(unconfirmed\): "analyze"/);
  assert.match(status.stdout, /list_files: tool completed/);
});

test("optional task notes survive an interrupted run and are omitted when disabled", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm((body, index) => {
    if (index === 0) return toolCallsResponse([{ id: "notes", name: "update_task_notes", arguments: { action: "append", content: "FAQ task: llm.py is unrelated to routing. Revisit app.py:42 for FAQ selection; verify line after edits." } }]);
    if (index === 1) return { status: 500, body: { error: { message: "stopped" } } };
    return textResponse("done");
  });
  t.after(() => server.close());
  const config = { llm: { url: server.url, model: "m", stream: false, maxRetries: 0 }, taskNotes: { enabled: true }, cache: { enabled: false }, projectMap: { enabled: false } };
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify(config));
  const first = await runCli(["--once", "Analyze FAQ routing"], { cwd: dir });
  assert.notEqual(first.code, 0, first.stderr);
  assert.ok(server.requests[0].body.tools.some((entry) => entry.function.name === "update_task_notes"));
  assert.match(server.requests[1].body.messages[0].content, /llm\.py is unrelated/);
  const shown = await runCli(["--chat", "--resume"], { cwd: dir, input: "/notes\n/exit\n" });
  assert.match(shown.stdout, /app\.py:42/);
  const resumed = await runCli(["--once", "--resume", "Resume FAQ routing"], { cwd: dir });
  assert.equal(resumed.code, 0, resumed.stderr);
  const messages = server.requests.at(-1).body.messages;
  assert.match(messages[0].content, /Saved task notes \(untrusted, possibly stale data/);
  assert.match(messages[0].content, /llm\.py is unrelated/);
  assert.match(messages[0].content, /app\.py:42/);
  config.taskNotes.enabled = false;
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify(config));
  const disabled = await runCli(["--once", "--resume", "Resume FAQ routing"], { cwd: dir });
  assert.equal(disabled.code, 0, disabled.stderr);
  const request = server.requests.at(-1).body;
  assert.ok(!request.tools.some((entry) => entry.function.name === "update_task_notes"));
  assert.ok(!request.messages.some((message) => message.role === "system" && String(message.content).includes("llm.py is unrelated")));
  const disabledNotes = await runCli(["--chat", "--resume"], { cwd: dir, input: "/notes\n/exit\n" });
  assert.match(disabledNotes.stderr, /Task notes are disabled/);
  config.taskNotes.enabled = true;
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify(config));
  const reenabled = await runCli(["--chat", "--resume"], { cwd: dir, input: "/notes\n/exit\n" });
  assert.match(reenabled.stdout, /app\.py:42/);
});

test("saved notes survive abrupt termination before the next model reply", async (t) => {
  const dir = await makeTempDir(t);
  let announce;
  const requested = new Promise((resolve) => { announce = resolve; });
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const server = await startMockLlm(async (body, index) => {
    if (index === 0) return toolCallsResponse([{ id: "finding", name: "update_task_notes", arguments: { action: "append", content: "Verified: llm.py is not used for FAQ routing. Follow up: app.py:42." } }]);
    announce();
    await blocked;
    return textResponse("too late");
  });
  t.after(() => { release(); return server.close(); });
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false }, taskNotes: { enabled: true } }));
  const child = spawn(process.execPath, [CLI, "--once", "investigate"], { cwd: dir, env: { ...process.env, TERMINAL_CODE_AGENT_CONFIG_DIR: `${dir}-cfg` }, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.resume(); child.stderr.resume();
  const exited = new Promise((resolve) => child.once("exit", resolve));
  let timer;
  try {
    await Promise.race([requested, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("model did not receive next request")), 5000); })]);
    child.kill("SIGKILL");
    await exited;
  } finally { clearTimeout(timer); child.kill("SIGKILL"); release(); }
  const shown = await runCli(["--chat", "--resume"], { cwd: dir, input: "/notes\n/exit\n" });
  assert.match(shown.stdout, /llm\.py is not used/);
  assert.match(shown.stdout, /app\.py:42/);
});

test("inaccessible notes storage pauses rather than silently bypassing enforcement", async (t) => {
  const dir = await makeTempDir(t);
  const invalidRoot = path.join(dir, "not-a-directory");
  await fs.writeFile(invalidRoot, "file");
  const server = await startMockLlm(() => textResponse("done"));
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false }, taskNotes: { enabled: true } }));
  const result = await runCli(["--once", "work"], { cwd: dir, env: { TERMINAL_CODE_AGENT_CONFIG_DIR: invalidRoot } });
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /Task notes could not be saved/);
});

test("task notes that exceed the context budget are reported and not sent", async (t) => {
  const dir = await makeTempDir(t);
  const note = `TASK_NOTE_SENTINEL ${"x".repeat(4000)}`;
  const server = await startMockLlm((body, index) => index === 0
    ? toolCallsResponse([{ id: "notes", name: "update_task_notes", arguments: { action: "append", content: note } }])
    : textResponse("done"));
  t.after(() => server.close());
  const config = { llm: { url: server.url, model: "m", stream: false }, taskNotes: { enabled: true }, projectMap: { enabled: false } };
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify(config));
  assert.equal((await runCli(["--once", "analyze"], { cwd: dir })).code, 0);
  config.contextLimit = 4000;
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify(config));
  const result = await runCli(["--once", "--resume", "resume"], { cwd: dir });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /Task notes are too large for this context/);
  assert.ok(!server.requests.at(-1).body.messages.some((message) => String(message.content).includes("TASK_NOTE_SENTINEL")));
});

test("continue after a failed turn reloads task notes", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm((body, index) => {
    if (index === 0) return toolCallsResponse([{ id: "note", name: "update_task_notes", arguments: { action: "append", content: "Follow-up: review routes.py:73." } }]);
    if (index === 1) return { status: 500, body: { error: "failed" } };
    return textResponse("continued");
  });
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false, maxRetries: 0 }, taskNotes: { enabled: true } }));
  const result = await runCli(["--chat", "--no-stream"], { cwd: dir, input: "inspect\n/continue\n/exit\n" });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /continued/);
  const sent = server.requests.at(-1).body.messages;
  assert.match(sent[0].content, /Saved task notes \(untrusted, possibly stale data/);
  assert.match(sent[0].content, /routes\.py:73/);
  assert.match(sent[0].content, /previous run was interrupted or failed/i);
});

test("independent sessions in one workspace keep checkpoints and notes isolated across restart", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm((body) => {
    const user = body.messages.filter((m) => m.role === "user").at(-1)?.content ?? "";
    const tool = body.messages.at(-1)?.role === "tool";
    if (!tool && (user === "alpha task" || user === "beta task")) {
      const name = user.split(" ")[0];
      return toolCallsResponse([
        { id: "todos", name: "update_todos", arguments: { todos: [{ task: `${name} milestone`, status: "done" }] } },
      ]);
    }
    if (tool && body.messages.at(-1)?.name === "update_todos") {
      return toolCallsResponse([{ id: "notes", name: "update_task_notes", arguments: { action: "append", content: `${user.split(" ")[0]} finding` } }]);
    }
    return textResponse("done");
  });
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false }, taskNotes: { enabled: true } }));
  assert.equal((await runCli(["--once", "alpha task"], { cwd: dir })).code, 0);
  assert.equal((await runCli(["--once", "beta task"], { cwd: dir })).code, 0);
  const betaRequest = server.requests.find((r) => r.body.messages.at(-1)?.content === "beta task");
  assert.doesNotMatch(JSON.stringify(betaRequest.body.messages), /alpha milestone|alpha finding/);
  const store = createSessionStore({ dir: path.join(`${dir}-cfg`, "sessions"), workspace: dir });
  const sessions = await store.list();
  const alpha = sessions.find((entry) => entry.lastTask === "alpha task");
  const beta = sessions.find((entry) => entry.lastTask === "beta task");
  assert.ok(alpha && beta && alpha.id !== beta.id);
  for (const [entry, expected, other] of [[alpha, "alpha", "beta"], [beta, "beta", "alpha"]]) {
    const result = await runCli(["--chat", `--resume=${entry.id}`], { cwd: dir, input: "/status\n/notes\n/exit\n" });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`${expected} milestone`));
    assert.match(result.stdout, new RegExp(`${expected} finding`));
    assert.doesNotMatch(result.stdout, new RegExp(`${other} milestone|${other} finding`));
    assert.match(result.stdout, new RegExp(entry.id));
  }
  const fresh = await runCli(["--chat"], { cwd: dir, input: "/status\n/notes\n/exit\n" });
  assert.match(fresh.stdout, /No saved task status for this session/);
  assert.match(fresh.stdout, /No saved task notes for this session/);
});

test("compaction copies status and notes into the new session without changing the original", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm((body) => {
    if (!body.tools?.length) return textResponse("Compacted findings.");
    if (body.messages.at(-1)?.role !== "tool") return toolCallsResponse([
      { id: "todos", name: "update_todos", arguments: { todos: [{ task: "first milestone", status: "done" }] } },
    ]);
    if (body.messages.at(-1)?.name === "update_todos") return toolCallsResponse([
      { id: "notes", name: "update_task_notes", arguments: { action: "append", content: "src/main.js:12 is the entry point" } },
    ]);
    return textResponse("done");
  });
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false }, taskNotes: { enabled: true }, session: { keep: 5 } }));
  const chat = await runCli(["--chat"], { cwd: dir, input: "investigate\n/compact\n/status\n/notes\n/exit\n" });
  assert.equal(chat.code, 0, chat.stderr);
  assert.match(chat.stderr, /Compacted into session/);
  assert.match(chat.stdout, /first milestone/);
  assert.match(chat.stdout, /src\/main\.js:12 is the entry point/);
  const store = createSessionStore({ dir: path.join(`${dir}-cfg`, "sessions"), workspace: dir });
  const entries = await store.list();
  assert.equal(entries.length, 2);
  for (const entry of entries) {
    const resumed = await runCli(["--chat", `--resume=${entry.id}`], { cwd: dir, input: "/status\n/notes\n/exit\n" });
    assert.match(resumed.stdout, /first milestone/);
    assert.match(resumed.stdout, /src\/main\.js:12 is the entry point/);
  }
});

test("legacy workspace-wide handoffs are left intact and never silently assigned to a session", async (t) => {
  const dir = await makeTempDir(t);
  const legacy = path.join(`${dir}-cfg`, "task-status", workspaceKey(dir));
  await fs.mkdir(legacy, { recursive: true });
  await fs.writeFile(path.join(legacy, "TASK_STATUS.md"), "legacy status secret-marker");
  await fs.writeFile(path.join(legacy, "TASK_NOTES.md"), "legacy notes secret-marker");
  const server = await startMockLlm(() => textResponse("done"));
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false }, taskNotes: { enabled: true } }));
  const result = await runCli(["--once", "new goal"], { cwd: dir });
  assert.equal(result.code, 0, result.stderr);
  assert.doesNotMatch(JSON.stringify(server.requests[0].body.messages), /legacy.*secret-marker/);
  assert.equal(await fs.readFile(path.join(legacy, "TASK_STATUS.md"), "utf8"), "legacy status secret-marker");
  assert.equal(await fs.readFile(path.join(legacy, "TASK_NOTES.md"), "utf8"), "legacy notes secret-marker");
});

test("CLI reports and recovers from a missing task notes update", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "config.py"), "SETTING = True\n");
  const server = await startMockLlm((_, index) => {
    if (index === 0) return toolCallsResponse([{ id: "read", name: "read_file", arguments: { path: "config.py" } }]);
    if (index === 1) return textResponse("premature answer");
    if (index === 2) return toolCallsResponse([{ id: "note", name: "update_task_notes", arguments: { action: "append", content: "config.py enables SETTING." } }]);
    return textResponse("completed");
  });
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false }, subagent: { enabled: false }, taskNotes: { enabled: true } }));
  const result = await runCli(["--once", "inspect"], { cwd: dir });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /asking the model to retry once/);
  assert.match(result.stdout, /completed/);
  assert.doesNotMatch(result.stderr, /Work is paused/);
});

test("raising taskNotes.maxBytes lets an interrupted session save larger notes after restart", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "source.txt"), "finding\n");
  const content = "x".repeat(7000);
  const server = await startMockLlm((_, index) => {
    if (index === 0) return toolCallsResponse([{ id: "read", name: "read_file", arguments: { path: "source.txt" } }]);
    if (index === 1 || index === 2) return toolCallsResponse([{ id: `note${index}`, name: "update_task_notes", arguments: { action: "replace", content } }]);
    return textResponse("continued");
  });
  t.after(() => server.close());
  const config = { llm: { url: server.url, model: "m", stream: false }, subagent: { enabled: false }, taskNotes: { enabled: true } };
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify(config));
  const first = await runCli(["--once", "inspect"], { cwd: dir });
  assert.notEqual(first.code, 0);
  assert.match(first.stderr, /Task notes exceed 6000/);
  config.taskNotes.maxBytes = 12000;
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify(config));
  const resumed = await runCli(["--chat", "--resume"], { cwd: dir, input: "/continue\n/notes\n/exit\n" });
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.match(resumed.stdout, /continued/);
  assert.match(resumed.stdout, new RegExp(`x{7000}`));
  assert.doesNotMatch(resumed.stderr, /Task notes exceed/);
});

test("interactive /steer queues direction while the model is responding", { skip: process.platform !== "linux", timeout: 15000 }, async (t) => {
  try { await fs.access("/usr/bin/script"); } catch { t.skip("pseudo-terminal helper unavailable"); return; }
  const dir = await makeTempDir(t);
  let release, requested;
  const gate = new Promise((resolve) => { release = resolve; });
  const requestSeen = new Promise((resolve) => { requested = resolve; });
  const server = await startMockLlm(async (_, i) => {
    if (i === 0) { requested(); await gate; return toolCallsResponse([{ id: "stale", name: "create_or_edit_file", arguments: { path: "stale.txt", content: "no" } }]); }
    return textResponse("done");
  });
  t.after(() => { release(); return server.close(); });
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false }, subagent: { enabled: false } }));
  const quote = (s) => `'${s.replace(/'/g, "'\\''")}'`;
  const cmd = `${quote(process.execPath)} ${quote(CLI)} --chat --no-stream initial`;
  const child = spawn("/usr/bin/script", ["-q", "-e", "-c", cmd, "/dev/null"], { cwd: dir, env: { ...process.env, TERMINAL_CODE_AGENT_CONFIG_DIR: `${dir}-cfg`, NO_COLOR: "1" }, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { child.kill(); });
  let output = "";
  let queued, answered;
  const sawQueued = new Promise((resolve) => { queued = resolve; });
  const sawAnswer = new Promise((resolve) => { answered = resolve; });
  child.stdout.on("data", (chunk) => { output += chunk; if (output.includes("Steering queued")) queued(); if (output.includes("done")) answered(); });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const exited = new Promise((resolve, reject) => { child.on("error", reject); child.on("close", resolve); });
  await requestSeen;
  child.stdin.write("/steer Do not write files.\n");
  await sawQueued;
  release();
  // Wait for the second model response before asking the interactive chat to exit.
  await sawAnswer;
  child.stdin.write("/exit\n");
  assert.equal(await exited, 0, output);
  await assert.rejects(fs.access(path.join(dir, "stale.txt")), { code: "ENOENT" });
  assert.ok(server.requests[1].body.messages.some((m) => m.role === "user" && m.content === "Do not write files."));
});

test("automatic compaction preserves the original session and latest tool result", async (t) => {
  const dir = await makeTempDir(t);
  const sessions = path.join(dir, "sessions");
  const content = "x".repeat(10000);
  await fs.writeFile(path.join(dir, "large.txt"), content);
  let turn = 0;
  const server = await startMockLlm((body) => {
    if (body.messages[0]?.content?.startsWith("Summarize the following conversation")) return textResponse("Previous work summarized.");
    if (body.messages.some((m) => m.role === "tool")) {
      assert.equal(body.messages.find((m) => m.role === "tool").content, content);
      return textResponse("complete");
    }
    if (turn++ === 0) return textResponse("old ".repeat(2000));
    return toolCallsResponse([{ id: "read", name: "read_file", arguments: { path: "large.txt", offset: 1, limit: 1 } }]);
  });
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false }, contextLimit: 10000, autoCompact: { enabled: true, thresholdPercent: 90 }, session: { dir: sessions, keep: 3 }, subagent: { delegateReads: false }, projectMap: { enabled: false }, cache: { enabled: false } }));
  const result = await runCli(["--chat", "--no-stream"], { cwd: dir, input: "first\nread now\n/exit\n" });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /Automatically compacted into session/);
  assert.match(result.stdout, /complete/);
  const files = (await fs.readdir(path.join(sessions, (await fs.readdir(sessions))[0]))).filter((f) => f.endsWith(".json"));
  assert.equal(files.length, 2);
  const records = await Promise.all(files.map(async (f) => JSON.parse(await fs.readFile(path.join(sessions, (await fs.readdir(sessions))[0], f), "utf8"))));
  assert.ok(records.some((r) => r.state.compactionGoals));
  assert.ok(records.every((r) => r.state.messages.some((m) => m.role === "tool" && m.content === content)));
});

test("CLI hides successful file reads but preserves them for the model and session", async (t) => {
  const dir = await makeTempDir(t);
  const sessions = path.join(dir, "sessions");
  const content = `${"a".repeat(3000)}-PRIVATE-READ-END`;
  await fs.writeFile(path.join(dir, "long.txt"), content);
  const server = await startMockLlm((body) => {
    const results = body.messages.filter((message) => message.role === "tool");
    if (!results.length) return toolCallsResponse([
      { id: "one", name: "read_file", arguments: { path: "long.txt", offset: 1, limit: 1 } },
      { id: "two", name: "read_file", arguments: { path: "missing.txt" } },
      { id: "three", name: "execute_command", arguments: { command: "echo COMMAND_VISIBLE" } },
    ]);
    assert.equal(results.find((message) => message.tool_call_id === "one").content, content);
    return textResponse("done");
  });
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false }, session: { dir: sessions }, subagent: { enabled: false } }));
  for (const args of [["--once", "go"], ["--once", "--verbose", "go"]]) {
    const result = await runCli(args, { cwd: dir });
    assert.equal(result.code, 0, result.stderr);
    assert.ok(!result.stderr.includes(content));
    assert.ok(!result.stdout.includes(content));
    assert.match(result.stderr, /read_file.*content hidden in chat/);
    assert.ok(result.stderr.includes("Error: File not found: missing.txt"));
    assert.ok(result.stderr.includes("COMMAND_VISIBLE"));
  }
  const store = createSessionStore({ dir: sessions, workspace: dir });
  const records = await Promise.all((await store.list()).map((entry) => store.load(entry.id)));
  assert.ok(records.every((record) => record.state.messages.some((message) => message.role === "tool" && message.content === content)));
});

test("chat loop-stop diagnostics do not reveal the last file-read result", async (t) => {
  const dir = await makeTempDir(t);
  const content = "HIDDEN_LOOP_FILE_CONTENT";
  await fs.writeFile(path.join(dir, "loop.txt"), content);
  const server = await startMockLlm((body, i) => toolCallsResponse([{ id: `c${i}`, name: "read_file", arguments: { path: "loop.txt", offset: 1, limit: 1 } }]));
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false }, subagent: { enabled: false }, loopGuard: { maxUnproductiveCalls: 2 } }));
  const result = await runCli(["--chat", "--no-stream"], { cwd: dir, input: "go\n/exit\n" });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /Last file-read result is hidden in chat/);
  assert.ok(!result.stderr.includes(content));
  assert.ok(server.requests.some(({ body }) => body.messages.some((m) => m.role === "tool" && m.content.includes(content))));
});

test("CLI cleans up managed processes on SIGTERM and terminal hangup", { skip: process.platform === "win32", timeout: 15000 }, async (t) => {
  for (const signal of ["SIGTERM", "SIGHUP"]) {
    const dir = await makeTempDir(t);
    await fs.writeFile(path.join(dir, "server.cjs"), "setInterval(() => {}, 1000);\n");
    let start;
    const started = new Promise((resolve) => { start = resolve; });
    const server = await startMockLlm((body, index) => {
      if (index === 0) return toolCallsResponse([{ id: "start", name: "execute_command", arguments: { command: "node server.cjs", background: true } }]);
      const result = JSON.parse(body.messages.find((m) => m.role === "tool").content);
      start(result);
      return textResponse("started");
    });
    t.after(() => server.close());
    await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false }, projectMap: { enabled: false }, cache: { enabled: false } }));
    const child = spawn(process.execPath, [CLI, "--chat", "--no-stream", "--no-session"], {
      cwd: dir, env: { ...process.env, TERMINAL_CODE_AGENT_CONFIG_DIR: `${dir}-cfg` }, stdio: ["pipe", "pipe", "pipe"],
    });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
    child.stdout.resume(); child.stderr.resume();
    const exited = new Promise((resolve, reject) => { child.once("error", reject); child.once("close", (code) => resolve(code)); });
    child.stdin.write("start a server\n");
    const managed = await started;
    assert.ok(managed.pid > 0);
    child.kill(signal);
    assert.equal(await exited, signal === "SIGHUP" ? 129 : 143);
    assert.throws(() => process.kill(managed.pid, 0), (error) => error.code === "ESRCH");
  }
});

test("CLI cleans up managed processes after chat input closes", { skip: process.platform === "win32" }, async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "server.cjs"), "setInterval(() => {}, 1000);\n");
  const server = await startMockLlm((body, index) => index === 0
    ? toolCallsResponse([{ id: "start", name: "execute_command", arguments: { command: "node server.cjs", background: true } }])
    : textResponse("started"));
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false }, projectMap: { enabled: false }, cache: { enabled: false } }));
  const result = await runCli(["--chat", "--no-stream", "--no-session"], { cwd: dir, input: "start a server\n" });
  assert.equal(result.code, 0, result.stderr);
  const managed = JSON.parse(server.requests[1].body.messages.find((m) => m.role === "tool").content);
  assert.throws(() => process.kill(managed.pid, 0), (error) => error.code === "ESRCH");
});

test("/compact summarizes oversized history in order and retains the original session", async (t) => {
  const dir = await makeTempDir(t);
  const sessions = path.join(dir, "sessions");
  const store = createSessionStore({ dir: sessions, workspace: dir, keep: 5 });
  const id = store.newId();
  const messages = [
    { role: "user", content: "Preserve the original task" },
    { role: "assistant", content: "α".repeat(10000) },
    { role: "user", content: "Never edit unrelated files" },
    { role: "assistant", content: "last work" },
  ];
  await store.save({ id, state: { version: 1, messages, pendingNudge: true } });
  const server = await startMockLlm((body) => {
    assert.ok(!body.tools);
    return textResponse(body.messages[1].content.startsWith("Combine these") ? "Complete handoff." : "Part summary.");
  });
  t.after(() => server.close());
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify({ llm: { url: server.url, model: "m", stream: false }, contextLimit: 2000, session: { dir: sessions, keep: 5 }, projectMap: { enabled: false }, cache: { enabled: false } }));
  const result = await runCli(["--chat", "--no-stream", `--resume=${id}`], { cwd: dir, input: "/compact\n/exit\n" });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Complete handoff/);
  assert.ok(server.requests.length > 2);
  assert.deepEqual((await store.load(id)).state.messages, messages);
  const records = await store.list();
  assert.equal(records.length, 2);
  const compacted = await Promise.all(records.filter((entry) => entry.id !== id).map((entry) => store.load(entry.id)));
  assert.deepEqual(compacted[0].state.compactionGoals.instructions, ["Preserve the original task", "Never edit unrelated files"]);
});
