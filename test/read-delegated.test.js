import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { createAgent } from "../src/agent.js";
import { resolveConfig } from "../src/config.js";
import { ConfigError } from "../src/errors.js";
import { chunkLines, DEFAULT_READ_PROMPT } from "../src/tools/read-delegated.js";
import { startMockLlm, textResponse, toolCallsResponse } from "../test-support/mock-llm.js";

async function makeTempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tca-read-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function makeConfig(t, llmUrl, extra = {}, dir) {
  const workspace = dir ?? (await makeTempDir(t));
  return resolveConfig(
    { llm: { url: llmUrl, model: "mock-model", stream: false, timeoutMs: 5_000 }, workspace, projectMap: { enabled: false }, cache: { enabled: false }, ...extra },
    { baseDir: workspace },
  );
}

const isReaderRequest = (body) => !body.tools || body.tools.length === 0;
const readTool = (agent) => agent.tools.find((tool) => tool.name === "read_file");

test("top-level read_file goes through a reader subagent that returns only purpose-relevant details", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "instr.md"), "MAIN RULES", "utf8");
  await fs.writeFile(
    path.join(dir, "db.py"),
    ["import os", "", "def connect(url):", "    return Driver(url)", "", "def close(conn):", "    conn.close()", ""].join("\n"),
    "utf8",
  );
  const server = await startMockLlm((body) => {
    if (isReaderRequest(body)) {
      return textResponse("connect(url) is defined at line 3 and returns Driver(url) (line 4).");
    }
    const toolMessages = body.messages.filter((m) => m.role === "tool");
    if (toolMessages.length === 0) {
      return toolCallsResponse([
        { id: "r1", name: "read_file", arguments: { path: "db.py", purpose: "What does connect() return? Cite the line." } },
      ]);
    }
    return textResponse(`answer: ${toolMessages[0].content}`);
  });
  t.after(() => server.close());

  const config = await makeConfig(t, server.url, { instructions: ["instr.md"] }, dir);
  const events = [];
  const agent = createAgent({ config, onEvent: (e) => events.push(e) });
  assert.equal(readTool(agent).delegated, true);
  assert.deepEqual(readTool(agent).parameters.required, []);
  assert.deepEqual(Object.keys(readTool(agent).parameters.properties), ["path", "offset", "limit", "paths", "purpose"]);

  const answer = await agent.run("inspect db");
  assert.equal(answer, "answer: connect(url) is defined at line 3 and returns Driver(url) (line 4).");

  // The reader request: system = the (sub)agent instructions, user = prompt + numbered file; no tools offered.
  const reader = server.requests.find((r) => isReaderRequest(r.body)).body;
  assert.equal(reader.messages[0].role, "system");
  assert.equal(reader.messages[0].content, "MAIN RULES");
  const prompt = reader.messages[1].content;
  assert.ok(prompt.startsWith(DEFAULT_READ_PROMPT.replace("{path}", "db.py").replace("{range}", "").replace("{purpose}", "What does connect() return? Cite the line.")));
  assert.match(prompt, /\n1: import os\n2: \n3: def connect\(url\):\n4: {5}return Driver\(url\)\n/);
  assert.match(prompt, /7: {5}conn\.close\(\)$/);
  assert.equal(reader.stream, false);

  // The main agent never saw raw file content, only the report.
  const main = server.requests.filter((r) => !isReaderRequest(r.body)).at(-1).body;
  const toolMsg = main.messages.find((m) => m.role === "tool");
  assert.equal(toolMsg.content, "connect(url) is defined at line 3 and returns Driver(url) (line 4).");
  assert.ok(!JSON.stringify(main.messages).includes("Driver(url)\\n"), "raw content must not reach the main agent");

  // Lifecycle events are those of a subagent, flagged as a read.
  const start = events.find((e) => e.type === "subagent_start");
  assert.equal(start.kind, "read");
  assert.equal(start.subagentId, "sub-1");
  assert.equal(start.depth, 1);
  assert.equal(start.task, "read db.py: What does connect() return? Cite the line.");
  const end = events.find((e) => e.type === "subagent_end");
  assert.equal(end.ok, true);
  assert.equal(end.kind, "read");
  assert.ok(events.some((e) => e.type === "llm_request" && e.subagentId === "sub-1" && e.tools.length === 0));
});

test("delegated reads reject duplicate purpose on an unchanged file, allow new purposes, and reset after edits", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "a.txt"), "alpha\nbeta\n", "utf8");
  let readerCalls = 0;
  const server = await startMockLlm((body) => {
    if (isReaderRequest(body)) {
      readerCalls += 1;
      const purpose = body.messages.at(-1).content.match(/nothing else:\n\n(.*)\n\nRules/s)[1];
      return textResponse(`report#${readerCalls} for "${purpose}"`);
    }
    return textResponse("unused");
  });
  t.after(() => server.close());
  const agent = createAgent({ config: await makeConfig(t, server.url, {}, dir) });
  const read = readTool(agent);

  assert.equal(await read.execute({ path: "a.txt", purpose: "list words" }), 'report#1 for "list words"');
  await assert.rejects(
    () => read.execute({ path: "a.txt", purpose: "list words" }),
    /Duplicate read of a\.txt: the file is unchanged and was already read for this exact purpose; reuse that earlier result/,
  );
  assert.equal(readerCalls, 1, "no second reader call for the duplicate");

  // A different purpose is a new extraction (file served from the in-memory cache).
  assert.equal(await read.execute({ path: "a.txt", purpose: "count lines" }), 'report#2 for "count lines"');

  // Editing the file invalidates both caches.
  await new Promise((resolve) => setTimeout(resolve, 20));
  await fs.writeFile(path.join(dir, "a.txt"), "alpha\nbeta\ngamma\n", "utf8");
  assert.equal(await read.execute({ path: "a.txt", purpose: "list words" }), 'report#3 for "list words"');
  const last = server.requests.at(-1).body.messages.at(-1).content;
  assert.match(last, /3: gamma$/);

  // Argument validation.
  await assert.rejects(() => read.execute({ path: "a.txt" }), /Invalid purpose/);
  await assert.rejects(() => read.execute({ purpose: "x" }), /Invalid path/);
  await assert.rejects(() => read.execute({ path: "a.txt", paths: ["a.txt"], purpose: "x" }), /either `path`.*or `paths`/);
  await assert.rejects(() => read.execute({ paths: [], purpose: "x" }), /Invalid paths/);
  await assert.rejects(() => read.execute({ path: "nope.txt", purpose: "x" }), /File not found: nope\.txt/);
  await assert.rejects(() => read.execute({ path: "../outside", purpose: "x" }), /outside|workspace/i);
});

test("large files are split into non-overlapping chunks that each get their own reader subagent", async (t) => {
  const dir = await makeTempDir(t);
  const lines = Array.from({ length: 400 }, (_, i) => `line ${String(i + 1).padStart(3, "0")} ${"x".repeat(40)}`);
  await fs.writeFile(path.join(dir, "big.log"), lines.join("\n") + "\n", "utf8");
  const server = await startMockLlm(async (body) => {
    if (isReaderRequest(body)) {
      const content = body.messages.at(-1).content;
      const range = content.match(/\(lines (\d+)-(\d+) of (\d+)\)/);
      await new Promise((resolve) => setTimeout(resolve, 30));
      return textResponse(`chunk ${range[1]}-${range[2]}/${range[3]} ok`);
    }
    return textResponse("unused");
  });
  t.after(() => server.close());

  // ~400 lines * ~60 bytes = ~24k bytes = ~6k tokens; a 3000-token reader
  // context forces several chunks.
  const config = await makeConfig(t, server.url, { subagent: { contextLimit: 3000, maxConcurrency: 2 } }, dir);
  const events = [];
  const agent = createAgent({ config, onEvent: (e) => events.push(e) });
  const report = await readTool(agent).execute({ path: "big.log", purpose: "find errors" });

  const ranges = [...report.matchAll(/### lines (\d+)-(\d+)\nchunk \1-\2\/400 ok/g)].map((m) => [Number(m[1]), Number(m[2])]);
  assert.ok(ranges.length >= 2, `expected multiple chunks, got ${ranges.length}`);
  assert.equal(ranges[0][0], 1);
  assert.equal(ranges.at(-1)[1], 400);
  for (let i = 1; i < ranges.length; i++) {
    assert.equal(ranges[i][0], ranges[i - 1][1] + 1, "chunks must be contiguous and non-overlapping");
  }

  // Every chunk's prompt stays within the reader budget and the numbered
  // lines are contiguous across chunk boundaries.
  const readerBodies = server.requests.filter((r) => isReaderRequest(r.body)).map((r) => r.body.messages.at(-1).content);
  assert.equal(readerBodies.length, ranges.length);
  for (const body of readerBodies) assert.ok(Buffer.byteLength(body) < 3000 * 4);

  // Chunks ran through the subagent limiter (maxConcurrency 2) with (i/n) labels.
  const starts = events.filter((e) => e.type === "subagent_start" && e.kind === "read");
  assert.equal(starts.length, ranges.length);
  assert.ok(starts.every((e) => e.total === ranges.length));
  assert.ok(events.some((e) => e.type === "subagent_queued" && e.kind === "read"));
  assert.ok(starts.every((e) => e.running <= 2));
});

test("paths reads several files in parallel for one purpose, isolating per-file failures", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "one.js"), "export const one = 1;\n", "utf8");
  await fs.writeFile(path.join(dir, "two.js"), "export const two = 2;\n", "utf8");
  await fs.writeFile(path.join(dir, "empty.js"), "", "utf8");
  const server = await startMockLlm((body) => {
    const content = body.messages.at(-1).content;
    const file = content.match(/reading the file (\S+)/)[1];
    return textResponse(`exports in ${file}`);
  });
  t.after(() => server.close());
  const agent = createAgent({ config: await makeConfig(t, server.url, {}, dir) });

  const out = await readTool(agent).execute({
    paths: ["one.js", "two.js", "two.js", "missing.js", "empty.js"],
    purpose: "list exports",
  });
  assert.match(out, /^## one\.js \(1 lines\)\nexports in one\.js/m);
  assert.match(out, /^## two\.js \(1 lines\)\nexports in two\.js/m);
  assert.match(out, /^## missing\.js \(failed\)\nFile not found: missing\.js/m);
  assert.match(out, /^## empty\.js \(0 lines\)\nempty\.js is empty \(0 lines\)\./m);
  // Duplicate path in the same call is read once; empty files need no reader.
  assert.equal(server.requests.length, 2);
});

test("subagents read directly; delegateReads=false or disabled subagents restore the direct reader everywhere", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "n.txt"), "note\n", "utf8");
  const server = await startMockLlm(() => textResponse("unused"));
  t.after(() => server.close());

  const main = createAgent({ config: await makeConfig(t, server.url, {}, dir) });
  assert.equal(readTool(main).delegated, true);
  // A subagent (depth 1 of maxDepth 2) reads directly: it is the reader.
  const { buildSubagentConfig, Agent } = await import("../src/agent.js");
  const sub = new Agent({ config: buildSubagentConfig(main.config), depth: 1 });
  assert.notEqual(readTool(sub).delegated, true);
  assert.equal(await readTool(sub).execute({ path: "n.txt" }), "note\n");

  const off = createAgent({ config: await makeConfig(t, server.url, { subagent: { delegateReads: false } }, dir) });
  assert.notEqual(readTool(off).delegated, true);
  assert.equal(await readTool(off).execute({ path: "n.txt" }), "note\n");

  const disabled = createAgent({ config: await makeConfig(t, server.url, { subagent: { enabled: false } }, dir) });
  assert.notEqual(readTool(disabled).delegated, true);

  const noDepth = createAgent({ config: await makeConfig(t, server.url, { subagent: { maxDepth: 0 } }, dir) });
  assert.notEqual(readTool(noDepth).delegated, true);
  assert.equal(server.requests.length, 0);
});

test("subagent.readPrompt overrides the reader prompt and is validated", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "f.txt"), "x\n", "utf8");
  const server = await startMockLlm(() => textResponse("custom report"));
  t.after(() => server.close());

  const config = await makeConfig(
    t,
    server.url,
    { subagent: { readPrompt: "FILE {path}{range} PURPOSE {purpose}\n" } },
    dir,
  );
  assert.equal(config.subagent.delegateReads, true);
  const agent = createAgent({ config });
  assert.equal(await readTool(agent).execute({ path: "f.txt", purpose: "why" }), "custom report");
  assert.equal(server.requests[0].body.messages.at(-1).content, "FILE f.txt PURPOSE why\n1: x");

  await assert.rejects(
    makeConfig(t, server.url, { subagent: { readPrompt: "no placeholder" } }, dir),
    (e) => e instanceof ConfigError && /readPrompt must contain the \{purpose\} placeholder/.test(e.message),
  );
  await assert.rejects(
    makeConfig(t, server.url, { subagent: { readPrompt: "" } }, dir),
    (e) => e instanceof ConfigError && /readPrompt must be a non-empty string/.test(e.message),
  );
  await assert.rejects(
    makeConfig(t, server.url, { subagent: { delegateReads: "yes" } }, dir),
    (e) => e instanceof ConfigError && /delegateReads must be a boolean/.test(e.message),
  );
  const defaults = await makeConfig(t, server.url, {}, dir);
  assert.equal(defaults.subagent.readPrompt, null);
});

test("chunkLines covers every line exactly once within the byte budget", () => {
  const lines = Array.from({ length: 50 }, (_, i) => `l${i}`);
  const chunks = chunkLines(lines, 40);
  assert.equal(chunks[0].first, 1);
  assert.equal(chunks.at(-1).last, 50);
  let expectedFirst = 1;
  let covered = 0;
  for (const chunk of chunks) {
    assert.equal(chunk.first, expectedFirst);
    assert.equal(chunk.lines.length, chunk.last - chunk.first + 1);
    const bytes = chunk.lines.reduce((sum, line, i) => sum + Buffer.byteLength(`${chunk.first + i}: ${line}`) + 1, 0);
    assert.ok(bytes <= 40 || chunk.lines.length === 1);
    covered += chunk.lines.length;
    expectedFirst = chunk.last + 1;
  }
  assert.equal(covered, 50);
  assert.deepEqual(chunkLines([], 100), [{ first: 1, last: 0, lines: [] }]);
});

test("delegated read_file with offset/limit returns the exact lines directly, untruncated and without a subagent", async (t) => {
  const dir = await makeTempDir(t);
  const lines = Array.from({ length: 300 }, (_, i) => `line ${i + 1}: ${"x".repeat(60)}`);
  await fs.writeFile(path.join(dir, "big.py"), lines.join("\n") + "\n", "utf8");
  let readerCalls = 0;
  const server = await startMockLlm((body) => {
    if (isReaderRequest(body)) {
      readerCalls += 1;
      return textResponse("report");
    }
    return textResponse("done");
  });
  t.after(() => server.close());
  // maxToolOutputChars is far smaller than the 120 requested lines (~8 KB).
  const config = await makeConfig(t, server.url, { maxToolOutputChars: 1000 }, dir);
  const agent = createAgent({ config });
  const read = readTool(agent);

  const exact = await read.execute({ path: "big.py", offset: 101, limit: 120 });
  assert.equal(exact.split("\n")[0], "big.py: lines 101-220 of 300");
  assert.deepEqual(exact.split("\n").slice(1), lines.slice(100, 220));
  assert.ok(!exact.includes("truncated"));
  assert.equal(readerCalls, 0, "an exact range must not spend a reader subagent");

  // The same range again is fine (it is the caller's explicit request, not a duplicate purpose).
  assert.equal(await read.execute({ path: "big.py", offset: 101, limit: 120 }), exact);
  // No purpose is needed; offset alone reads to the end when it fits.
  const open = await read.execute({ path: "big.py", offset: 290 });
  assert.match(open, /^big\.py: lines 290-300 of 300\n/);
  await assert.rejects(() => read.execute({ path: "big.py", offset: 1 }), /No file content was returned.*offset=1.*limit/);

  await assert.rejects(() => read.execute({ path: "big.py", offset: 301, limit: 5 }), /past the end of file: big\.py has 300 lines/);
  await assert.rejects(() => read.execute({ path: "big.py", offset: 0, limit: 5 }), /positive integer/);
  await assert.rejects(() => read.execute({ paths: ["big.py"], offset: 1, limit: 5 }), /pass `path`, not `paths`/);
  await assert.rejects(() => read.execute({ path: "big.py" }), /Invalid purpose.*or pass offset and limit/);
  await assert.rejects(() => read.execute({ path: "nope.py", offset: 1, limit: 5 }), /File not found/);
});

test("report cache: a second session gets the stored report without a reader call; misses mention other cached purposes; edits invalidate", async (t) => {
  const dir = await makeTempDir(t);
  const cacheDir = path.join(dir, "..", `${path.basename(dir)}-cache`);
  t.after(() => fs.rm(cacheDir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, "db.py"), "def connect(url):\n    return Driver(url)\n", "utf8");
  let readerCalls = 0;
  const server = await startMockLlm((body) => {
    if (isReaderRequest(body)) {
      readerCalls += 1;
      const purpose = body.messages.at(-1).content.match(/nothing else:\n\n(.*)\n\nRules/s)[1];
      return textResponse(`report#${readerCalls} for "${purpose}"`);
    }
    return textResponse("unused");
  });
  t.after(() => server.close());
  const makeSession = async (events = []) => {
    const config = await makeConfig(t, server.url, { cache: { enabled: true, dir: cacheDir } }, dir);
    assert.equal(config.cache.dir, path.resolve(cacheDir));
    return createAgent({ config, onEvent: (e) => events.push(e) });
  };

  // Session 1: fresh read, stored.
  const events1 = [];
  const first = readTool(await makeSession(events1));
  assert.equal(await first.execute({ path: "db.py", purpose: "What does connect return?" }), 'report#1 for "What does connect return?"');
  assert.deepEqual(events1.filter((e) => e.type === "report_cache").map((e) => e.action), ["store"]);
  assert.ok((await fs.readdir(cacheDir)).length === 1, "one workspace directory in the cache");
  assert.ok(!(await fs.readdir(dir)).some((name) => /cache/i.test(name)), "nothing is written into the workspace");

  // Session 2 (new agent, same cache dir): hit, no reader call, prefixed so the model knows it is cached.
  const events2 = [];
  const second = readTool(await makeSession(events2));
  const hit = await second.execute({ path: "db.py", purpose: "what does connect return" });
  assert.match(hit, /^\[cached report from \d{4}-\d{2}-\d{2}: db\.py is unchanged since it was read for this purpose in an earlier session\]\nreport#1 for "What does connect return\?"$/);
  assert.equal(readerCalls, 1);
  assert.deepEqual(events2.filter((e) => e.type === "report_cache").map((e) => e.action), ["hit"]);
  // The in-session duplicate guard still applies after a cached hit.
  await assert.rejects(() => second.execute({ path: "db.py", purpose: "what does connect return" }), /Duplicate read of db\.py/);

  // A new purpose on the same unchanged file: reader runs, and the model is told what else is cached.
  const other = await second.execute({ path: "db.py", purpose: "list the functions" });
  assert.equal(readerCalls, 2);
  assert.match(other, /^\(this unchanged file also has cached reports from earlier sessions for: "What does connect return\?" — ask with one of those purposes verbatim to get it instantly\)\nreport#2 for "list the functions"$/);

  // Session 3: the note only lists purposes not already used in this session.
  const third = readTool(await makeSession());
  const plain = await third.execute({ path: "db.py", purpose: "count the lines" });
  assert.equal(readerCalls, 3);
  assert.match(plain, /cached reports from earlier sessions for: "What does connect return\?", "list the functions"/);
  assert.equal(await third.execute({ path: "db.py", purpose: "list the functions" }), '[cached report from ' + new Date().toISOString().slice(0, 10) + ': db.py is unchanged since it was read for this purpose in an earlier session]\nreport#2 for "list the functions"');

  // Edit the file: all cached reports for it are stale; the fresh read replaces one of them.
  await new Promise((resolve) => setTimeout(resolve, 20));
  await fs.writeFile(path.join(dir, "db.py"), "def connect(url):\n    return Client(url)\n", "utf8");
  const events4 = [];
  const fourth = readTool(await makeSession(events4));
  assert.equal(await fourth.execute({ path: "db.py", purpose: "What does connect return?" }), 'report#4 for "What does connect return?"');
  assert.deepEqual(events4.filter((e) => e.type === "report_cache").map((e) => e.action), ["stale", "store"]);

  // Disabled cache: never a hit, never a store.
  const offConfig = await makeConfig(t, server.url, { cache: { enabled: false, dir: cacheDir } }, dir);
  const offEvents = [];
  const off = readTool(createAgent({ config: offConfig, onEvent: (e) => offEvents.push(e) }));
  assert.equal(await off.execute({ path: "db.py", purpose: "What does connect return?" }), 'report#5 for "What does connect return?"');
  assert.equal(offEvents.filter((e) => e.type === "report_cache").length, 0);
});

test("report cache: the model is part of the key, and subagents (which read directly) do not use the cache", async (t) => {
  const dir = await makeTempDir(t);
  const cacheDir = path.join(dir, "..", `${path.basename(dir)}-cache2`);
  t.after(() => fs.rm(cacheDir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, "a.txt"), "alpha\n", "utf8");
  let readerCalls = 0;
  const server = await startMockLlm((body) => {
    if (isReaderRequest(body)) {
      readerCalls += 1;
      return textResponse(`report#${readerCalls}`);
    }
    return textResponse("unused");
  });
  t.after(() => server.close());

  const config = await makeConfig(t, server.url, { cache: { enabled: true, dir: cacheDir } }, dir);
  const root = createAgent({ config });
  assert.equal(await readTool(root).execute({ path: "a.txt", purpose: "p" }), "report#1");

  const nested = createAgent({ config, depth: 1, reportCache: root.reportCache });
  assert.equal(nested.reportCache, root.reportCache, "nested agents reuse the root instance (one index per process)");
  assert.equal(readTool(nested).delegated, undefined);
  assert.equal(await readTool(nested).execute({ path: "a.txt" }), "alpha\n");
  assert.equal(readerCalls, 1);

  const otherModel = createAgent({ config: await makeConfig(t, server.url, { llm: { url: server.url, model: "other-model", stream: false }, cache: { enabled: true, dir: cacheDir } }, dir) });
  assert.equal(await readTool(otherModel).execute({ path: "a.txt", purpose: "p" }), "report#2");
});

test("delegated multi-file reports are returned fully without output caps", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "a.txt"), "a");
  await fs.writeFile(path.join(dir, "b.txt"), "b");
  const report = ` ${"z".repeat(2000)} END `;
  const server = await startMockLlm(() => textResponse(report));
  t.after(() => server.close());
  const agent = createAgent({ config: await makeConfig(t, server.url, { maxToolOutputChars: 100, subagent: { maxReportChars: 100 } }, dir) });
  const result = await readTool(agent).execute({ paths: ["a.txt", "b.txt"], purpose: "report everything" });
  assert.equal(result, `## a.txt (1 lines)\n${report}\n\n## b.txt (1 lines)\n${report}`);
});
