import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { startMockLlm, textResponse, toolCallsResponse } from "../test-support/mock-llm.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "bin", "terminal-code-agent.js");

async function makeTempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tca-cli-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function runCli(args, { cwd, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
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
  assert.equal(server.requests[0].body.messages[0].content, "TEST INSTRUCTIONS");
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
  assert.match(result.stderr, /\[llm\] request \(step 1\/\d+, ~\d+ tokens\)/);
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
