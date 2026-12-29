import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadConfig, resolveConfig, combineInstructions, DEFAULT_CONFIG } from "../src/config.js";
import { ConfigError } from "../src/errors.js";

async function makeTempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tca-config-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeJson(dir, name, value) {
  const file = path.join(dir, name);
  await fs.writeFile(file, JSON.stringify(value, null, 2), "utf8");
  return file;
}

const validConfig = () => ({
  llm: { url: "https://example.test/v1/chat/completions", model: "test-model" },
});

test("loadConfig loads a JSON config file and resolves paths relative to it", async (t) => {
  const dir = await makeTempDir(t);
  await fs.mkdir(path.join(dir, "instr"), { recursive: true });
  await fs.mkdir(path.join(dir, "work"), { recursive: true });
  await fs.writeFile(path.join(dir, "instr", "a.md"), "first instructions", "utf8");
  await fs.writeFile(path.join(dir, "instr", "b.md"), "second instructions", "utf8");
  const file = await writeJson(dir, "config.json", {
    instructions: ["instr/a.md", "instr/b.md"],
    llm: { url: "https://example.test/v1/chat/completions", model: "m" },
    contextLimit: 1234,
    workspace: "work",
  });

  const config = await loadConfig({ configFile: file });
  assert.equal(config.llm.url, "https://example.test/v1/chat/completions");
  assert.equal(config.llm.model, "m");
  assert.equal(config.contextLimit, 1234);
  assert.equal(config.workspace, path.join(dir, "work"));
  assert.equal(config.instructions.length, 2);
  assert.equal(config.instructions[0].path, "instr/a.md");
  assert.equal(config.instructions[1].path, "instr/b.md");
  assert.equal(config.instructionsText, "first instructions\n\nsecond instructions");
});

test("instructions are concatenated strictly in array order and files are used verbatim", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "1.md"), "ALPHA", "utf8");
  await fs.writeFile(path.join(dir, "2.md"), "BETA", "utf8");
  await fs.writeFile(path.join(dir, "3.md"), "", "utf8");
  await fs.writeFile(path.join(dir, "4.md"), "\nGAMMA\n", "utf8");

  const config = await loadConfig({
    config: {
      instructions: ["4.md", "1.md", "3.md", "2.md"],
      llm: { url: "https://example.test/chat" },
    },
    baseDir: dir,
  });
  assert.deepEqual(
    config.instructions.map((i) => i.path),
    ["4.md", "1.md", "3.md", "2.md"],
  );
  // Empty file contributes nothing; one blank line joins the rest, in order.
  // File contents are used verbatim (including their own leading/trailing newlines).
  assert.equal(config.instructionsText, "\nGAMMA\n\n\nALPHA\n\nBETA");
});

test("programmatic config works with defaults and no instructions", async (t) => {
  const dir = await makeTempDir(t);
  const config = await loadConfig({ config: validConfig(), baseDir: dir });
  assert.equal(config.instructions.length, 0);
  assert.equal(config.instructionsText, "");
  assert.equal(config.contextLimit, DEFAULT_CONFIG.contextLimit);
  assert.equal(config.maxSteps, DEFAULT_CONFIG.maxSteps);
  assert.equal(DEFAULT_CONFIG.maxSteps, 100);
  assert.equal(config.llm.temperature, null);
  assert.equal(config.subagent.maxDepth, DEFAULT_CONFIG.subagent.maxDepth);
  assert.deepEqual(config.llm.headers, {});
  assert.equal(config.llm.timeoutMs, DEFAULT_CONFIG.llm.timeoutMs);
  assert.equal(config.llm.maxRetries, 0);
  assert.equal(config.workspace, dir);
});

test("missing config options produce clear errors", async () => {
  await assert.rejects(() => loadConfig(), (e) => e instanceof ConfigError && /Missing configuration/.test(e.message));
  await assert.rejects(
    () => loadConfig({ configFile: "x.json", config: {} }),
    (e) => e instanceof ConfigError && /either configFile or config, not both/.test(e.message),
  );
  await assert.rejects(
    () => loadConfig({ configFile: "" }),
    (e) => e instanceof ConfigError && /configFile must be a non-empty string/.test(e.message),
  );
});

test("missing config file and invalid JSON produce clear errors", async (t) => {
  const dir = await makeTempDir(t);
  await assert.rejects(
    () => loadConfig({ configFile: path.join(dir, "nope.json") }),
    (e) => e instanceof ConfigError && /Configuration file not found/.test(e.message) && e.message.includes("nope.json"),
  );
  const bad = path.join(dir, "bad.json");
  await fs.writeFile(bad, "{ not json", "utf8");
  await assert.rejects(
    () => loadConfig({ configFile: bad }),
    (e) => e instanceof ConfigError && /Invalid JSON in configuration file/.test(e.message) && e.message.includes("bad.json"),
  );
  await assert.rejects(
    () => loadConfig({ configFile: dir }),
    (e) => e instanceof ConfigError,
  );
});

test("invalid LLM configuration is rejected with specific messages", async (t) => {
  const dir = await makeTempDir(t);
  const load = (config) => resolveConfig(config, { baseDir: dir });

  await assert.rejects(load({}), (e) => e instanceof ConfigError && /llm\.url is required/.test(e.message));
  await assert.rejects(
    load({ llm: {} }),
    (e) => e instanceof ConfigError && /llm\.url is required/.test(e.message),
  );
  await assert.rejects(
    load({ llm: { url: "" } }),
    (e) => e instanceof ConfigError && /llm\.url must be a non-empty string/.test(e.message),
  );
  await assert.rejects(
    load({ llm: { url: "not a url" } }),
    (e) => e instanceof ConfigError && /is not a valid URL/.test(e.message) && /http:\/\/ or https:\/\//.test(e.message),
  );
  await assert.rejects(
    load({ llm: { url: "/relative/path" } }),
    (e) => e instanceof ConfigError && /is not a valid URL/.test(e.message),
  );
  await assert.rejects(
    load({ llm: { url: "ftp://example.test/chat" } }),
    (e) => e instanceof ConfigError && /must use http:\/\/ or https:\/\//.test(e.message),
  );
  await assert.rejects(
    load({ llm: "https://example.test/chat" }),
    (e) => e instanceof ConfigError && /llm must be an object/.test(e.message),
  );
  await assert.rejects(
    load({ llm: { url: "https://example.test/chat", model: 123 } }),
    (e) => e instanceof ConfigError && /llm\.model must be a non-empty string/.test(e.message),
  );
  await assert.rejects(
    load({ llm: { url: "https://example.test/chat", unknown: true } }),
    (e) => e instanceof ConfigError && /unknown key "llm\.unknown"/.test(e.message),
  );
});

test("apiKey and apiKeyEnv handling", async (t) => {
  const dir = await makeTempDir(t);
  const base = { llm: { url: "https://example.test/chat" } };

  const withLiteral = await resolveConfig({ ...base, llm: { ...base.llm, apiKey: "secret" } }, { baseDir: dir });
  assert.equal(withLiteral.llm.apiKey, "secret");

  const withEnv = await resolveConfig(
    { ...base, llm: { ...base.llm, apiKeyEnv: "MY_KEY" } },
    { baseDir: dir, env: { MY_KEY: "from-env" } },
  );
  assert.equal(withEnv.llm.apiKey, "from-env");

  await assert.rejects(
    resolveConfig({ ...base, llm: { ...base.llm, apiKeyEnv: "MY_KEY" } }, { baseDir: dir, env: {} }),
    (e) => e instanceof ConfigError && /environment variable "MY_KEY"/.test(e.message),
  );
  await assert.rejects(
    resolveConfig({ ...base, llm: { ...base.llm, apiKey: "a", apiKeyEnv: "B" } }, { baseDir: dir, env: { B: "b" } }),
    (e) => e instanceof ConfigError && /either llm\.apiKey or llm\.apiKeyEnv, not both/.test(e.message),
  );
  await assert.rejects(
    resolveConfig({ ...base, llm: { ...base.llm, apiKey: "" } }, { baseDir: dir }),
    (e) => e instanceof ConfigError && /apiKey must not be an empty string/.test(e.message),
  );
  await assert.rejects(
    resolveConfig({ ...base, llm: { ...base.llm, headers: { "x-a": 1 } } }, { baseDir: dir }),
    (e) => e instanceof ConfigError && /llm\.headers\.x-a must be a string/.test(e.message),
  );
});

test("unknown top-level keys and bad numeric settings are rejected", async (t) => {
  const dir = await makeTempDir(t);
  const base = validConfig();

  await assert.rejects(
    resolveConfig({ ...base, instruction: ["a.md"] }, { baseDir: dir }),
    (e) => e instanceof ConfigError && /unknown key "instruction"/.test(e.message),
  );
  await assert.rejects(
    resolveConfig({ ...base, contextLimit: 0 }, { baseDir: dir }),
    (e) => e instanceof ConfigError && /contextLimit must be a positive integer/.test(e.message),
  );
  await assert.rejects(
    resolveConfig({ ...base, contextLimit: "100" }, { baseDir: dir }),
    (e) => e instanceof ConfigError && /contextLimit must be a positive integer/.test(e.message),
  );
  await assert.rejects(
    resolveConfig({ ...base, contextLimit: 1.5 }, { baseDir: dir }),
    (e) => e instanceof ConfigError && /contextLimit must be a positive integer/.test(e.message),
  );
  await assert.rejects(
    resolveConfig({ ...base, maxSteps: -1 }, { baseDir: dir }),
    (e) => e instanceof ConfigError && /maxSteps must be a positive integer/.test(e.message),
  );
  await assert.rejects(
    resolveConfig({ ...base, maxToolOutputChars: 5 }, { baseDir: dir }),
    (e) => e instanceof ConfigError && /maxToolOutputChars must be an integer between/.test(e.message),
  );
  await assert.rejects(
    resolveConfig({ ...base, subagent: { maxDepth: 99 } }, { baseDir: dir }),
    (e) => e instanceof ConfigError && /subagent\.maxDepth must be an integer between/.test(e.message),
  );
  await assert.rejects(
    resolveConfig({ ...base, subagent: [] }, { baseDir: dir }),
    (e) => e instanceof ConfigError && /subagent must be an object/.test(e.message),
  );
  await assert.rejects(resolveConfig([], { baseDir: dir }), (e) => e instanceof ConfigError && /top level/.test(e.message));
  await assert.rejects(resolveConfig(null, { baseDir: dir }), (e) => e instanceof ConfigError);
});

test("instructions validation: not an array, bad entries, missing file, directory", async (t) => {
  const dir = await makeTempDir(t);
  const base = validConfig();

  await assert.rejects(
    resolveConfig({ ...base, instructions: "a.md" }, { baseDir: dir }),
    (e) => e instanceof ConfigError && /instructions must be an array/.test(e.message),
  );
  await assert.rejects(
    resolveConfig({ ...base, instructions: ["ok.md", 42] }, { baseDir: dir }),
    (e) => e instanceof ConfigError && /instructions\[1\] must be a non-empty string/.test(e.message),
  );
  await assert.rejects(
    resolveConfig({ ...base, instructions: ["  "] }, { baseDir: dir }),
    (e) => e instanceof ConfigError && /instructions\[0\] must be a non-empty string/.test(e.message),
  );
  await assert.rejects(
    resolveConfig({ ...base, instructions: ["missing.md"] }, { baseDir: dir }),
    (e) =>
      e instanceof ConfigError &&
      /Instruction file not found/.test(e.message) &&
      e.message.includes("missing.md") &&
      e.message.includes("instructions[0]"),
  );
  await assert.rejects(
    resolveConfig({ ...base, instructions: [dir] }, { baseDir: dir }),
    (e) => e instanceof ConfigError && /directory, not a file/.test(e.message),
  );
  await assert.rejects(
    resolveConfig({ ...base, instructions: [path.join(dir, "missing2.md")] }, { baseDir: dir }),
    (e) => e instanceof ConfigError && /Instruction file not found/.test(e.message),
  );
});

test("instructions larger than contextLimit are rejected", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "big.md"), "x".repeat(4000), "utf8");
  await assert.rejects(
    resolveConfig({ ...validConfig(), contextLimit: 100, instructions: ["big.md"] }, { baseDir: dir }),
    (e) => e instanceof ConfigError && /exceeds contextLimit \(100 tokens\)/.test(e.message),
  );
});

test("workspace validation and CLI override", async (t) => {
  const dir = await makeTempDir(t);
  const base = validConfig();

  await assert.rejects(
    resolveConfig({ ...base, workspace: "does-not-exist" }, { baseDir: dir }),
    (e) => e instanceof ConfigError && /workspace directory does not exist/.test(e.message),
  );
  const file = path.join(dir, "afile");
  await fs.writeFile(file, "x", "utf8");
  await assert.rejects(
    resolveConfig({ ...base, workspace: "afile" }, { baseDir: dir }),
    (e) => e instanceof ConfigError && /not a directory/.test(e.message),
  );

  const overrideDir = path.join(dir, "override");
  await fs.mkdir(overrideDir);
  const cfg = await resolveConfig({ ...base, workspace: "missing-dir" }, { baseDir: dir, cwd: "override", cwdBaseDir: dir });
  assert.equal(cfg.workspace, overrideDir);
});

test("loadConfig accepts a config object directly and does not mutate it", async (t) => {
  const dir = await makeTempDir(t);
  const raw = validConfig();
  const snapshot = JSON.stringify(raw);
  const config = await loadConfig({ config: raw, baseDir: dir });
  assert.equal(config.llm.url, raw.llm.url);
  assert.equal(JSON.stringify(raw), snapshot);
});

test("combineInstructions preserves order and skips empty files", () => {
  assert.equal(combineInstructions([]), "");
  assert.equal(combineInstructions([{ content: "" }]), "");
  assert.equal(combineInstructions([{ content: "A" }, { content: "" }, { content: "B" }]), "A\n\nB");
  assert.equal(combineInstructions([{ content: "a" }, { content: "b" }, { content: "c" }]), "a\n\nb\n\nc");
});

test("llm.stream is validated and defaults to true", async (t) => {
  const dir = await makeTempDir(t);
  const base = { llm: { url: "https://example.test/chat" } };
  const defaulted = await resolveConfig(base, { baseDir: dir });
  assert.equal(defaulted.llm.stream, true);

  const off = await resolveConfig({ ...base, llm: { ...base.llm, stream: false } }, { baseDir: dir });
  assert.equal(off.llm.stream, false);

  await assert.rejects(
    resolveConfig({ ...base, llm: { ...base.llm, stream: "yes" } }, { baseDir: dir }),
    (e) => e instanceof ConfigError && /llm\.stream must be a boolean/.test(e.message),
  );
});

test("parallelToolCalls is validated and defaults to true", async (t) => {
  const dir = await makeTempDir(t);
  const base = { llm: { url: "https://example.test/chat" } };
  const defaulted = await resolveConfig(base, { baseDir: dir });
  assert.equal(defaulted.parallelToolCalls, true);
  const off = await resolveConfig({ ...base, parallelToolCalls: false }, { baseDir: dir });
  assert.equal(off.parallelToolCalls, false);
  await assert.rejects(
    resolveConfig({ ...base, parallelToolCalls: "yes" }, { baseDir: dir }),
    (e) => e instanceof ConfigError && /parallelToolCalls must be a boolean/.test(e.message),
  );
});

test("llm.extraBody is passed through as an object and may not override core request fields", async (t) => {
  const dir = await makeTempDir(t);
  const base = { llm: { url: "https://example.test/chat" } };
  const defaulted = await resolveConfig(base, { baseDir: dir });
  assert.equal(defaulted.llm.extraBody, null);
  const withExtra = await resolveConfig({ llm: { ...base.llm, extraBody: { think: true, options: { num_ctx: 32768 } } } }, { baseDir: dir });
  assert.deepEqual(withExtra.llm.extraBody, { think: true, options: { num_ctx: 32768 } });
  await assert.rejects(
    resolveConfig({ llm: { ...base.llm, extraBody: "think" } }, { baseDir: dir }),
    (e) => e instanceof ConfigError && /llm\.extraBody must be an object/.test(e.message),
  );
  await assert.rejects(
    resolveConfig({ llm: { ...base.llm, extraBody: { messages: [], tools: [] } } }, { baseDir: dir }),
    (e) => e instanceof ConfigError && /llm\.extraBody must not set messages, tools/.test(e.message),
  );
});

test("llm.temperature: number 0-2 or null, rejected when also set in extraBody", async (t) => {
  const dir = await makeTempDir(t);
  const base = { llm: { url: "https://example.test/chat" } };
  assert.equal((await resolveConfig({ llm: { ...base.llm, temperature: 0 } }, { baseDir: dir })).llm.temperature, 0);
  assert.equal((await resolveConfig({ llm: { ...base.llm, temperature: 0.2 } }, { baseDir: dir })).llm.temperature, 0.2);
  assert.equal((await resolveConfig({ llm: { ...base.llm, temperature: null } }, { baseDir: dir })).llm.temperature, null);
  for (const bad of ["0.2", -0.1, 2.5, Number.NaN, true]) {
    await assert.rejects(
      resolveConfig({ llm: { ...base.llm, temperature: bad } }, { baseDir: dir }),
      (e) => e instanceof ConfigError && /llm\.temperature must be a number between 0 and 2/.test(e.message),
      `temperature ${String(bad)}`,
    );
  }
  await assert.rejects(
    resolveConfig({ llm: { ...base.llm, temperature: 0.2, extraBody: { temperature: 0.9 } } }, { baseDir: dir }),
    (e) => e instanceof ConfigError && /llm\.extraBody must not set temperature; use llm\.temperature instead/.test(e.message),
  );
  // extraBody.temperature alone is still accepted (older configs).
  assert.deepEqual((await resolveConfig({ llm: { ...base.llm, extraBody: { temperature: 0.9 } } }, { baseDir: dir })).llm.extraBody, { temperature: 0.9 });
});

test("subagent configuration: enabled, maxConcurrency, contextLimit, instructions, maxReportChars", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "main.md"), "MAIN", "utf8");
  await fs.writeFile(path.join(dir, "sub.md"), "SUB", "utf8");
  const base = { llm: { url: "https://example.test/chat" }, instructions: ["main.md"] };
  const load = (subagent, extra = {}) => resolveConfig({ ...base, subagent, ...extra }, { baseDir: dir });

  const defaults = await load(undefined);
  assert.equal(defaults.subagent.enabled, true);
  assert.equal(defaults.subagent.maxConcurrency, 4);
  assert.equal(defaults.subagent.contextLimit, defaults.contextLimit);
  assert.equal(defaults.subagent.instructions, null);
  assert.equal(defaults.subagent.instructionsText, "MAIN");
  assert.equal(defaults.subagent.maxReportChars, 4000);

  const off = await load({ enabled: false });
  assert.equal(off.subagent.enabled, false);

  const custom = await load(
    { enabled: true, maxConcurrency: 3, contextLimit: 2000, instructions: ["sub.md"], maxReportChars: 1000 },
    { contextLimit: 9000 },
  );
  assert.equal(custom.subagent.maxConcurrency, 3);
  assert.equal(custom.subagent.contextLimit, 2000);
  assert.equal(custom.contextLimit, 9000);
  assert.deepEqual(custom.subagent.instructions.map((f) => f.path), ["sub.md"]);
  assert.equal(custom.subagent.instructionsText, "SUB");
  assert.equal(custom.subagent.maxReportChars, 1000);

  await assert.rejects(load({ enabled: "yes" }), /subagent\.enabled must be a boolean/);
  await assert.rejects(load({ maxConcurrency: 0 }), /subagent\.maxConcurrency must be an integer between 1 and 16/);
  await assert.rejects(load({ maxConcurrency: 17 }), /subagent\.maxConcurrency must be an integer between 1 and 16/);
  await assert.rejects(load({ contextLimit: 0 }), /subagent\.contextLimit must be a positive integer/);
  await assert.rejects(load({ maxReportChars: 50 }), /subagent\.maxReportChars must be an integer between/);
  // showLines: lines of each subagent block the CLI shows; "all" lifts the cap.
  assert.equal(defaults.subagent.showLines, "all");
  assert.equal((await load({ showLines: "all" })).subagent.showLines, "all");
  assert.equal((await load({ showLines: 7 })).subagent.showLines, 7);
  await assert.rejects(load({ showLines: 0 }), /subagent\.showLines must be a positive integer \(1-100000\) or "all"\. Received 0\./);
  await assert.rejects(load({ showLines: "many" }), /subagent\.showLines must be a positive integer/);
  await assert.rejects(load({ showLines: true }), /subagent\.showLines must be a positive integer/);
  await assert.rejects(load({ instructions: "sub.md" }), /instructions must be an array/);
  await assert.rejects(load({ instructions: ["missing.md"] }), /Instruction file not found/);
  await assert.rejects(load({ unknownKey: true }), /unknown key "subagent\.unknownKey"/);
});

test("subagent instructions larger than subagent.contextLimit are rejected", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "sub.md"), "s".repeat(4000), "utf8");
  await assert.rejects(
    resolveConfig(
      {
        llm: { url: "https://example.test/chat" },
        contextLimit: 5000,
        subagent: { instructions: ["sub.md"], contextLimit: 200 },
      },
      { baseDir: dir },
    ),
    (e) => e instanceof ConfigError && /subagent instruction files require an estimated .* exceeds subagent\.contextLimit \(200 tokens\)/.test(e.message),
  );
});

test("approval config: defaults to asking only for delete_path, validates tool names and modes", async (t) => {
  const dir = await makeTempDir(t);
  const resolved = await resolveConfig(validConfig(), { baseDir: dir });
  assert.deepEqual(resolved.approval, {
    read_file: "never",
    create_or_edit_file: "never",
    delete_path: "ask",
    search: "never",
    list_files: "never",
    execute_command: "never",
    delegate_to_subagent: "never",
    update_todos: "never",
    manage_process: "never",
    update_task_status: "never",
    update_task_notes: "never",
  });
  assert.ok(Object.isFrozen(resolved.approval));

  const custom = await resolveConfig({ ...validConfig(), approval: { delete_path: "never", execute_command: "ask" } }, { baseDir: dir });
  assert.equal(custom.approval.delete_path, "never");
  assert.equal(custom.approval.execute_command, "ask");
  assert.equal(custom.approval.read_file, "never");

  await assert.rejects(
    () => resolveConfig({ ...validConfig(), approval: "ask" }, { baseDir: dir }),
    (e) => e instanceof ConfigError && /approval must be an object mapping tool names to "ask" or "never"/.test(e.message),
  );
  await assert.rejects(
    () => resolveConfig({ ...validConfig(), approval: { delete: "ask" } }, { baseDir: dir }),
    (e) => e instanceof ConfigError && /unknown key "approval\.delete"\. Allowed keys \(tool names\): read_file, create_or_edit_file, delete_path, search, list_files, execute_command, delegate_to_subagent/.test(e.message),
  );
  await assert.rejects(
    () => resolveConfig({ ...validConfig(), approval: { delete_path: true } }, { baseDir: dir }),
    (e) => e instanceof ConfigError && /approval\.delete_path must be "ask" or "never"\. Received true/.test(e.message),
  );
});

test("taskNotes configuration is optional, boolean and disabled by default", async (t) => {
  const dir = await makeTempDir(t);
  const basic = await resolveConfig(validConfig(), { baseDir: dir });
  assert.deepEqual(basic.taskNotes, { enabled: false, batchSize: 1, maxBytes: 6000 });
  const file = await writeJson(dir, "notes.json", { ...validConfig(), taskNotes: { enabled: true } });
  const enabled = await loadConfig({ configFile: file });
  assert.deepEqual(enabled.taskNotes, { enabled: true, batchSize: 1, maxBytes: 6000 });
  const batched = await resolveConfig({ ...validConfig(), taskNotes: { enabled: true, batchSize: 3 } }, { baseDir: dir });
  assert.equal(batched.taskNotes.batchSize, 3);
  for (const maxBytes of [256, 12000, 65536]) {
    const configured = await resolveConfig({ ...validConfig(), taskNotes: { maxBytes } }, { baseDir: dir });
    assert.equal(configured.taskNotes.maxBytes, maxBytes);
  }
  for (const maxBytes of [0, 255, 65537, 1.5, "12000", null]) {
    await assert.rejects(() => resolveConfig({ ...validConfig(), taskNotes: { maxBytes } }, { baseDir: dir }), /taskNotes.maxBytes/);
  }
  await assert.rejects(() => resolveConfig({ ...validConfig(), taskNotes: { batchSize: 0 } }, { baseDir: dir }), /taskNotes.batchSize/);
  assert.ok(Object.isFrozen(enabled.taskNotes));
  await assert.rejects(() => resolveConfig({ ...validConfig(), taskNotes: { enabled: "true" } }, { baseDir: dir }), /taskNotes.enabled must be a boolean/);
  await assert.rejects(() => resolveConfig({ ...validConfig(), taskNotes: { unknown: true } }, { baseDir: dir }), /taskNotes/);
  await assert.rejects(() => resolveConfig({ ...validConfig(), taskNotes: true }, { baseDir: dir }), /taskNotes must be an object/);
});
