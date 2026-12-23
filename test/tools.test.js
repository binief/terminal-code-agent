import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { createTools, runTool, toOpenAiTools } from "../src/tools/index.js";

function makeConfig(workspace, overrides = {}) {
  return {
    workspace,
    maxToolOutputChars: 24_000,
    commandTimeoutMs: 5_000,
    subagent: { maxDepth: 1, maxSteps: 3 },
    ...overrides,
  };
}

async function makeWorkspace(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tca-tools-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function toolByName(tools, name) {
  return tools.find((tool) => tool.name === name);
}

test("nine tools are exposed with OpenAI-compatible schemas", async (t) => {
  const workspace = await makeWorkspace(t);
  const tools = createTools({ config: makeConfig(workspace), runSubagent: async () => "ok" });
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["read_file", "create_or_edit_file", "delete_path", "search", "list_files", "execute_command", "delegate_to_subagent", "update_todos", "manage_process"],
  );
  const openAi = toOpenAiTools(tools);
  assert.equal(openAi.length, 9);
  for (const entry of openAi) {
    assert.equal(entry.type, "function");
    assert.equal(typeof entry.function.description, "string");
    assert.equal(entry.function.parameters.type, "object");
  }
});

test("read_file reads text, supports offset/limit, and rejects bad paths", async (t) => {
  const workspace = await makeWorkspace(t);
  await fs.writeFile(path.join(workspace, "hello.txt"), "one\ntwo\nthree\nfour\n", "utf8");
  await fs.mkdir(path.join(workspace, "sub"));
  await fs.writeFile(path.join(workspace, "sub", "nested.txt"), "nested content", "utf8");
  await fs.writeFile(path.join(workspace, "bin.dat"), Buffer.from([0x00, 0x01, 0x02, 0x41]));

  const tools = createTools({ config: makeConfig(workspace), runSubagent: async () => "" });
  const read = toolByName(tools, "read_file");

  assert.equal(await read.execute({ path: "hello.txt" }), "one\ntwo\nthree\nfour\n");
  assert.equal(await read.execute({ path: "sub/nested.txt" }), "nested content");
  assert.equal(await read.execute({ path: path.join(workspace, "hello.txt") }), "one\ntwo\nthree\nfour\n");
  assert.equal(await read.execute({ path: "hello.txt", offset: 2, limit: 2 }), "two\nthree");

  await assert.rejects(() => read.execute({ path: "nope.txt" }), /File not found/);
  await assert.rejects(() => read.execute({ path: "sub" }), /is a directory/);
  await assert.rejects(() => read.execute({ path: "../outside.txt" }), /outside the workspace/);
  await assert.rejects(() => read.execute({ path: "/etc/passwd" }), /outside the workspace/);
  await assert.rejects(() => read.execute({ path: "bin.dat" }), /binary/);
  await assert.rejects(() => read.execute({ path: "" }), /non-empty string path/);
  await assert.rejects(() => read.execute({ path: "hello.txt", offset: 0 }), /positive integer/);
  await assert.rejects(() => read.execute({ path: "hello.txt", limit: -2 }), /positive integer/);
});

test("read_file returns whole files and truncates on line boundaries with a continue offset", async (t) => {
  const workspace = await makeWorkspace(t);
  const big = Array.from({ length: 50 }, (_, i) => `line ${String(i + 1).padStart(2, "0")} ${"x".repeat(8)}`).join("\n") + "\n";
  await fs.writeFile(path.join(workspace, "big.txt"), big, "utf8");
  await fs.writeFile(path.join(workspace, "oneline.txt"), "a".repeat(500), "utf8");
  const tools = createTools({
    config: makeConfig(workspace, { maxToolOutputChars: 200 }),
    runSubagent: async () => "",
  });
  const read = toolByName(tools, "read_file");

  // A whole-file read fits or is truncated at a line boundary with the exact next offset.
  const first = await read.execute({ path: "big.txt" });
  const firstLines = first.split("\n");
  const markerIndex = firstLines.findIndex((line) => line.startsWith("[read_file output truncated"));
  assert.ok(markerIndex > 0, "truncated output must end with a marker");
  const shown = firstLines.slice(0, markerIndex - 1);
  assert.ok(first.length <= 200, `output should fit the budget, got ${first.length}`);
  assert.equal(firstLines[markerIndex - 1], "");
  assert.equal(shown[0], "line 01 xxxxxxxx");
  const nextOffset = Number(first.match(/offset=(\d+) to continue/)[1]);
  assert.equal(nextOffset, shown.length + 1);

  // Continuing from each reported offset covers the whole file with no gap and no overlap.
  let collected = shown.slice();
  let offset = nextOffset;
  let last;
  for (let i = 0; i < 20; i++) {
    const chunk = await read.execute({ path: "big.txt", offset });
    assert.ok(chunk.length <= 200);
    const lines = chunk.split("\n");
    const markerAt = lines.findIndex((line) => line.startsWith("[read_file output truncated"));
    if (markerAt === -1) {
      // Final chunk fits without truncation.
      collected = collected.concat(lines.filter((line) => line.length > 0));
      last = "end of file";
      break;
    }
    assert.ok(markerAt > 1, `expected a continuation marker, got: ${chunk}`);
    collected = collected.concat(lines.slice(0, markerAt - 1));
    assert.match(lines[markerAt], new RegExp(`showing lines ${offset}-${offset + markerAt - 2} of 50`));
    last = lines[markerAt];
    if (last.includes("end of file")) break;
    offset = Number(last.match(/offset=(\d+) to continue/)[1]);
    assert.equal(offset, Number(lines[markerAt].match(/showing lines \d+-(\d+)/)[1]) + 1);
  }
  assert.match(last, /end of file/);
  assert.equal(collected.join("\n") + "\n", big);

  // A single line longer than the budget is clipped and says how to continue.
  const clipped = await read.execute({ path: "oneline.txt" });
  assert.match(clipped, /line 1 of 1 is 500 chars and was clipped/);
  assert.ok(clipped.startsWith("a".repeat(50)));
  assert.equal(await read.execute({ path: "oneline.txt", offset: 1, limit: 1 }), "a".repeat(500));

  // Offset past the end of the file is a clear error.
  await assert.rejects(() => read.execute({ path: "big.txt", offset: 200 }), /past the end of file: big.txt has 50 lines/);

  // A windowed read that fits returns exactly those lines.
  assert.equal(await read.execute({ path: "big.txt", offset: 3, limit: 2 }), "line 03 xxxxxxxx\nline 04 xxxxxxxx");
  // An explicit offset+limit range is exactly what was asked for: it is
  // returned in full even when it exceeds maxToolOutputChars.
  const windowed = await read.execute({ path: "big.txt", offset: 10, limit: 40 });
  assert.ok(windowed.length > 200);
  assert.ok(!windowed.includes("truncated"));
  assert.deepEqual(windowed.split("\n"), big.split("\n").slice(9, 49));
  // A limit past the end simply stops at the last line (the overlap with the
  // previous window is pointed out, not rejected).
  const tail = await read.execute({ path: "big.txt", offset: 48, limit: 10 });
  assert.deepEqual(tail.split("\n").slice(0, 3), big.split("\n").slice(47, 50));
  assert.match(tail, /\[note: lines 48-49 were already returned/);
  // Offset without limit (continuation to the end of file) stays capped.
  const head = await read.execute({ path: "big.txt" }); // truncated whole-file read → continuation offset
  const cont = Number(head.match(/offset=(\d+) to continue/)[1]);
  const openEnded = await read.execute({ path: "big.txt", offset: cont });
  assert.ok(openEnded.length <= 200);
  assert.match(openEnded, new RegExp(`showing lines ${cont}-(\\d+) of 50; call read_file with offset=(\\d+) to continue`));
});

test("read_file rejects overlapping windowed reads and reports the exact continue offset", async (t) => {
  const workspace = await makeWorkspace(t);
  const big = Array.from({ length: 60 }, (_, i) => `row ${String(i + 1).padStart(2, "0")} ${"y".repeat(10)}`).join("\n") + "\n";
  await fs.writeFile(path.join(workspace, "big.txt"), big, "utf8");
  const tools = createTools({
    config: makeConfig(workspace, { maxToolOutputChars: 260 }),
    runSubagent: async () => "",
  });
  const read = toolByName(tools, "read_file");

  // Read a small window, then an overlapping explicit window: allowed (a
  // deliberate re-read), but the overlap is pointed out.
  const firstWindow = await read.execute({ path: "big.txt", offset: 10, limit: 5 });
  assert.match(firstWindow, /^row 10 /);
  assert.ok(!firstWindow.includes("[note:"));
  const overlapping = await read.execute({ path: "big.txt", offset: 12, limit: 5 });
  assert.match(overlapping, /^row 12 [y]+\nrow 13 /);
  assert.match(overlapping, /\[note: lines 12-14 were already returned by the previous read_file call \(lines 10-14\)/);
  // A disjoint window carries no note.
  const nextWindow = await read.execute({ path: "big.txt", offset: 17, limit: 5 });
  assert.match(nextWindow, /^row 17 /);
  assert.ok(!nextWindow.includes("[note:"));
  // An open-ended read (offset only) that overlaps the previous window is
  // rejected with the exact offset to continue from.
  await assert.rejects(
    () => read.execute({ path: "big.txt", offset: 19 }),
    /Overlapping read of big\.txt: lines 19-60 overlap lines 17-21.*Continue with offset=22/,
  );

  // A truncated whole-file read leaves the exact offset to continue from;
  // guessing a nearby overlapping window is rejected with that offset.
  const head = await read.execute({ path: "big.txt" });
  const offset = Number(head.match(/offset=(\d+) to continue/)[1]);
  await assert.rejects(
    () => read.execute({ path: "big.txt", offset: offset - 2 }),
    new RegExp(`Overlapping read of big\\.txt.*Continue with offset=${offset}`),
  );
  const rest = await read.execute({ path: "big.txt", offset });
  assert.match(rest, new RegExp(`^row ${String(offset).padStart(2, "0")} `));

  // Editing the file resets the overlap tracking.
  await fs.appendFile(path.join(workspace, "big.txt"), "appended\n", "utf8");
  const edited = await read.execute({ path: "big.txt", offset: 1, limit: 3 });
  assert.match(edited, /^row 01 /);
});

test("create_or_edit_file creates, overwrites, and edits files", async (t) => {
  const workspace = await makeWorkspace(t);
  const tools = createTools({ config: makeConfig(workspace), runSubagent: async () => "" });
  const edit = toolByName(tools, "create_or_edit_file");

  const created = await edit.execute({ path: "deep/dir/new.txt", content: "hello world" });
  assert.match(created, /^Created deep\/dir\/new\.txt/);
  assert.equal(await fs.readFile(path.join(workspace, "deep/dir/new.txt"), "utf8"), "hello world");

  const overwritten = await edit.execute({ path: "deep/dir/new.txt", content: "completely new" });
  assert.match(overwritten, /^Wrote deep\/dir\/new\.txt/);
  assert.equal(await fs.readFile(path.join(workspace, "deep/dir/new.txt"), "utf8"), "completely new");

  const edited = await edit.execute({ path: "deep/dir/new.txt", old_text: "completely", new_text: "brand" });
  assert.equal(edited, "Edited deep/dir/new.txt (1 replacement).");
  assert.equal(await fs.readFile(path.join(workspace, "deep/dir/new.txt"), "utf8"), "brand new");

  // Multiple occurrences require replace_all.
  await edit.execute({ path: "dup.txt", content: "x x x" });
  await assert.rejects(
    () => edit.execute({ path: "dup.txt", old_text: "x", new_text: "y" }),
    /matches 3 locations/,
  );
  await edit.execute({ path: "dup.txt", old_text: "x", new_text: "y", replace_all: true });
  assert.equal(await fs.readFile(path.join(workspace, "dup.txt"), "utf8"), "y y y");

  // Deleting matched text with an empty replacement.
  await edit.execute({ path: "dup.txt", old_text: " y", new_text: "", replace_all: true });
  assert.equal(await fs.readFile(path.join(workspace, "dup.txt"), "utf8"), "y");

  await assert.rejects(() => edit.execute({ path: "missing.txt", old_text: "a", new_text: "b" }), /does not exist/);
  await assert.rejects(() => edit.execute({ path: "dup.txt", old_text: "zzz", new_text: "b" }), /not found/);
  await assert.rejects(() => edit.execute({ path: "dup.txt" }), /Nothing to do/);
  await assert.rejects(
    () => edit.execute({ path: "dup.txt", content: "a", old_text: "y", new_text: "z" }),
    /not both/,
  );
  await assert.rejects(() => edit.execute({ path: "dup.txt", old_text: "", new_text: "z" }), /non-empty string/);
  await assert.rejects(() => edit.execute({ path: "../escape.txt", content: "x" }), /outside the workspace/);
  await assert.rejects(() => edit.execute({ path: ".", content: "x" }), /workspace directory itself/);
});

test("search finds content literally, case-insensitively, and by regex; lists by glob", async (t) => {
  const workspace = await makeWorkspace(t);
  await fs.mkdir(path.join(workspace, "src"), { recursive: true });
  await fs.mkdir(path.join(workspace, "node_modules", "pkg"), { recursive: true });
  await fs.writeFile(path.join(workspace, "README.md"), "Hello World\nsecond line\n", "utf8");
  await fs.writeFile(path.join(workspace, "src", "app.js"), "function hello() {}\nconst x = 42;\n", "utf8");
  await fs.writeFile(path.join(workspace, "src", "util.ts"), "export const helloWorld = 1;\n", "utf8");
  await fs.writeFile(path.join(workspace, "node_modules", "pkg", "index.js"), "hello from deps\n", "utf8");
  await fs.writeFile(path.join(workspace, "binary.bin"), Buffer.from([0, 104, 101, 108, 108, 111]));

  const tools = createTools({ config: makeConfig(workspace), runSubagent: async () => "" });
  const search = toolByName(tools, "search");

  const literal = await search.execute({ pattern: "hello" });
  assert.match(literal, /README\.md:1: Hello World/);
  assert.match(literal, /src\/app\.js:1: function hello/);
  assert.match(literal, /src\/util\.ts:1: export const helloWorld/);
  assert.ok(!literal.includes("node_modules"));
  assert.ok(!literal.includes("binary.bin"));

  const sensitive = await search.execute({ pattern: "Hello", caseSensitive: true });
  assert.match(sensitive, /README\.md:1/);
  assert.ok(!sensitive.includes("src/app.js"));

  const regex = await search.execute({ pattern: "x = \\d+", regex: true });
  assert.match(regex, /src\/app\.js:2: const x = 42;/);

  const scoped = await search.execute({ pattern: "hello", path: "src" });
  assert.ok(scoped.includes("src/app.js"));
  assert.ok(!scoped.includes("README.md"));

  const globbed = await search.execute({ pattern: "hello", glob: "*.ts" });
  assert.ok(globbed.includes("src/util.ts"));
  assert.ok(!globbed.includes("src/app.js"));

  const listing = await search.execute({ glob: "*.js" });
  assert.match(listing, /src\/app\.js/);
  assert.ok(!listing.includes("node_modules"));

  const listingAll = await search.execute({ glob: "src/*" });
  assert.match(listingAll, /src\/app\.js/);
  assert.match(listingAll, /src\/util\.ts/);

  const none = await search.execute({ pattern: "definitely-not-present" });
  assert.match(none, /No matches/);

  const noneListed = await search.execute({ glob: "*.nope" });
  assert.equal(noneListed, "No files found.");

  await assert.rejects(() => search.execute({ pattern: "(", regex: true }), /Invalid regular expression/);
  await assert.rejects(() => search.execute({ pattern: "x", maxResults: 0 }), /Invalid maxResults/);
  await assert.rejects(() => search.execute({ pattern: "x", path: "missing-dir" }), /Search path not found/);
  await assert.rejects(() => search.execute({ pattern: "x", path: "../" }), /outside the workspace/);

  const capped = await search.execute({ pattern: "hello", maxResults: 1 });
  assert.match(capped, /\(1 match shown, \d+ more;/);
});

test("execute_command runs in the workspace, reports exit codes, and enforces timeout", async (t) => {
  const workspace = await makeWorkspace(t);
  const tools = createTools({
    config: makeConfig(workspace, { commandTimeoutMs: 2000 }),
    runSubagent: async () => "",
  });
  const exec = toolByName(tools, "execute_command");

  const ok = await exec.execute({ command: "pwd && echo hi && echo err >&2" });
  assert.match(ok, /exit_code: 0/);
  assert.ok(ok.includes(path.resolve(workspace)), "cwd is the workspace");
  assert.match(ok, /stdout:\n.*\nhi/);
  assert.match(ok, /stderr:\nerr/);

  const failing = await exec.execute({ command: "exit 7" });
  assert.match(failing, /exit_code: 7/);
  assert.match(failing, /\(no output\)/);

  const silent = await exec.execute({ command: "true" });
  assert.match(silent, /exit_code: 0/);

  const timedOut = await exec.execute({ command: "sleep 5", timeoutMs: 150 });
  assert.match(timedOut, /timed_out: true \(killed after 150ms\)/);

  await assert.rejects(() => exec.execute({ command: "" }), /non-empty string/);
  await assert.rejects(() => exec.execute({ command: "true", timeoutMs: 0 }), /Invalid timeoutMs/);
  await assert.rejects(() => exec.execute({ command: "true", timeoutMs: 10_000_000 }), /Invalid timeoutMs/);
});

test("delegate_to_subagent forwards task, validates input, and enforces maxDepth", async (t) => {
  const workspace = await makeWorkspace(t);
  const calls = [];
  const tools = createTools({
    config: makeConfig(workspace, { subagent: { maxDepth: 1, maxSteps: 3 } }),
    depth: 0,
    runSubagent: async (task, depth) => {
      calls.push({ task, depth });
      return `report for: ${task}`;
    },
  });
  const delegate = toolByName(tools, "delegate_to_subagent");

  assert.equal(await delegate.execute({ task: "  investigate x  " }), "report for: investigate x");
  assert.deepEqual(calls, [{ task: "investigate x", depth: 1 }]);

  await assert.rejects(() => delegate.execute({ task: "   " }), /non-empty string/);
  await assert.rejects(() => delegate.execute({}), /non-empty string/);

  // A subagent at maxDepth cannot delegate further.
  const nestedTools = createTools({
    config: makeConfig(workspace, { subagent: { maxDepth: 1, maxSteps: 3 } }),
    depth: 1,
    runSubagent: async () => "should not run",
  });
  await assert.rejects(
    () => toolByName(nestedTools, "delegate_to_subagent").execute({ task: "more" }),
    /Delegation limit reached: subagent\.maxDepth is 1/,
  );
});

test("runTool wraps errors and validates tool arguments", async (t) => {
  const workspace = await makeWorkspace(t);
  const tools = createTools({ config: makeConfig(workspace), runSubagent: async () => "" });

  const unknown = await runTool(tools, "delete_everything", {});
  assert.equal(unknown.ok, false);
  assert.match(unknown.output, /Unknown tool "delete_everything".*read_file, create_or_edit_file, delete_path, search, list_files, execute_command, delegate_to_subagent/);

  const parseError = await runTool(tools, "read_file", { __parseError: "Invalid JSON in tool arguments: {" });
  assert.deepEqual(parseError, { ok: false, output: "Invalid JSON in tool arguments: {" });

  const missing = await runTool(tools, "read_file", {});
  assert.equal(missing.ok, false);
  assert.match(missing.output, /^Error: Invalid path/);

  const good = await runTool(tools, "create_or_edit_file", { path: "ok.txt", content: "ok" });
  assert.equal(good.ok, true);
});

import { detectLineEnding, normalizeLineEndings } from "../src/tools/file-tools.js";

test("create_or_edit_file matches old_text across LF/CRLF, keeps the file's line endings, and explains whitespace mismatches", async (t) => {
  const workspace = await makeWorkspace(t);
  const tools = createTools({ config: makeConfig(workspace), runSubagent: async () => "" });
  const edit = toolByName(tools, "create_or_edit_file");
  const crlfPath = path.join(workspace, "win.txt");
  await fs.writeFile(crlfPath, "line one\r\nline two\r\n\tindented\r\nline four\r\n", "utf8");

  // Model supplies LF text; the file is CRLF: matched and written as CRLF.
  assert.equal(await edit.execute({ path: "win.txt", old_text: "line one\nline two", new_text: "first\nsecond\nextra" }), "Edited win.txt (1 replacement).");
  assert.equal(await fs.readFile(crlfPath, "utf8"), "first\r\nsecond\r\nextra\r\n\tindented\r\nline four\r\n");
  // CRLF old_text against an LF file also works.
  const lfPath = path.join(workspace, "unix.txt");
  await fs.writeFile(lfPath, "a\nb\nc\n", "utf8");
  await edit.execute({ path: "unix.txt", old_text: "a\r\nb", new_text: "A\r\nB" });
  assert.equal(await fs.readFile(lfPath, "utf8"), "A\nB\nc\n");

  // Whitespace-only differences are reported with the line, not silently applied.
  await assert.rejects(
    () => edit.execute({ path: "win.txt", old_text: "    indented", new_text: "x" }),
    /old_text was not found in win\.txt, but text that differs only in whitespace or indentation starts at line 4\. Re-read that region.*The file uses CRLF line endings/,
  );
  await assert.rejects(
    () => edit.execute({ path: "unix.txt", old_text: "nope", new_text: "x" }),
    /^ToolError: old_text was not found in unix\.txt\. Read the file and use an exact substring\.$/,
  );

  // Overwriting an existing CRLF file keeps CRLF; new files follow lineEndings.
  await edit.execute({ path: "win.txt", content: "fresh\nfile\n" });
  assert.equal(await fs.readFile(crlfPath, "utf8"), "fresh\r\nfile\r\n");
  const crlfTools = createTools({ config: makeConfig(workspace, { lineEndings: "crlf" }), runSubagent: async () => "" });
  assert.equal(
    await toolByName(crlfTools, "create_or_edit_file").execute({ path: "new.txt", content: "x\ny\n" }),
    "Created new.txt (6 bytes, CRLF line endings).",
  );
  assert.equal(await fs.readFile(path.join(workspace, "new.txt"), "utf8"), "x\r\ny\r\n");
  const lfTools = createTools({ config: makeConfig(workspace, { lineEndings: "lf" }), runSubagent: async () => "" });
  await toolByName(lfTools, "create_or_edit_file").execute({ path: "new2.txt", content: "x\r\ny\r\n" });
  assert.equal(await fs.readFile(path.join(workspace, "new2.txt"), "utf8"), "x\ny\n");
  // "auto" (default) uses the OS convention for new files.
  await edit.execute({ path: "auto.txt", content: "p\nq\n" });
  assert.equal(await fs.readFile(path.join(workspace, "auto.txt"), "utf8"), `p${os.EOL}q${os.EOL}`);

  assert.equal(detectLineEnding("a\r\nb\r\nc\n"), "\r\n");
  assert.equal(detectLineEnding("a\nb"), "\n");
  assert.equal(detectLineEnding("plain"), null);
  assert.equal(normalizeLineEndings("a\r\nb\rc\nd", "\r\n"), "a\r\nb\r\nc\r\nd");
});

test("list_files renders an indented tree with sizes, skips dependency dirs, honors depth/glob/include/maxEntries, and refuses files", async (t) => {
  const workspace = await makeWorkspace(t);
  const write = (rel, content = "x") => fs.mkdir(path.dirname(path.join(workspace, rel)), { recursive: true }).then(() => fs.writeFile(path.join(workspace, rel), content, "utf8"));
  await write("README.md", "hello");
  await write("src/app.py", "a".repeat(2048));
  await write("src/util/helpers.py", "b".repeat(100));
  await write("src/util/deep/inner.py");
  await write("tests/test_app.py");
  await write("node_modules/pkg/index.js");
  await write(".git/HEAD");
  const tools = createTools({ config: makeConfig(workspace), runSubagent: async () => "" });
  const list = toolByName(tools, "list_files");
  assert.equal(list.parallelSafe, true);

  assert.equal(
    await list.execute({}),
    [
      "workspace root (depth 2): 3 files, 5 directories shown",
      ".git/ (skipped)",
      "node_modules/ (skipped)",
      "src/",
      "  util/ (2 files, 1 dir; not expanded — raise depth or list this path)",
      "  app.py  2.0 KB",
      "tests/",
      "  test_app.py  1 B",
      "README.md  5 B",
    ].join("\n"),
  );
  // depth 1: only the directory's own entries; depth 3 expands util/ too.
  assert.match(await list.execute({ path: "src", depth: 1 }), /^src\/ \(depth 1\): 1 file, 1 directory shown\nutil\/ \(2 files, 1 dir; not expanded[^\n]*\napp\.py  2\.0 KB$/);
  assert.match(await list.execute({ path: "src", depth: 3 }), /^src\/ \(depth 3\): 3 files, 2 directories shown\nutil\/\n  deep\/\n    inner\.py  1 B\n  helpers\.py  100 B\napp\.py  2\.0 KB$/);
  // glob keeps only matching files and the directories that contain them.
  assert.equal(
    await list.execute({ glob: "**/*.py", depth: 5 }),
    "workspace root (depth 5, glob \"**/*.py\"): 4 files, 4 directories shown\nsrc/\n  util/\n    deep/\n      inner.py  1 B\n    helpers.py  100 B\n  app.py  2.0 KB\ntests/\n  test_app.py  1 B",
  );
  assert.equal(await list.execute({ glob: "*.rs" }), "workspace root (depth 2, glob \"*.rs\"): 0 files, 0 directories shown\n(no files match)");
  // include expands a normally skipped directory.
  assert.match(await list.execute({ include: ["node_modules"] }), /\nnode_modules\/\n  pkg\/ \(1 file; not expanded/);
  // maxEntries caps the listing with a pointer.
  assert.match(await list.execute({ maxEntries: 3 }), /^workspace root[^\n]*\n\.git\/ \(skipped\)\nnode_modules\/ \(skipped\)\nsrc\/\n… \(listing stopped at 3 entries; narrow with path, glob or depth, or raise maxEntries\)$/);
  // Validation.
  await assert.rejects(() => list.execute({ path: "README.md" }), /Not a directory: README\.md \(use read_file for files\)/);
  await assert.rejects(() => list.execute({ path: "missing" }), /Directory not found: missing/);
  await assert.rejects(() => list.execute({ path: "../" }), /outside the workspace/);
  await assert.rejects(() => list.execute({ depth: 0 }), /Invalid depth/);
  await assert.rejects(() => list.execute({ glob: "" }), /Invalid glob/);
  await assert.rejects(() => list.execute({ include: "dist" }), /Invalid include/);
  await fs.mkdir(path.join(workspace, "empty"));
  assert.equal(await list.execute({ path: "empty" }), "empty/ (depth 2): 0 files, 0 directories shown\n(empty directory)");
});

test("delete_path removes files and directories inside the workspace, needs recursive for non-empty dirs, and refuses the root", async (t) => {
  const workspace = await makeWorkspace(t);
  const write = (rel, content = "x") => fs.mkdir(path.dirname(path.join(workspace, rel)), { recursive: true }).then(() => fs.writeFile(path.join(workspace, rel), content, "utf8"));
  await write("note.txt", "hello world");
  await write("build/out/a.js", "a".repeat(1500));
  await write("build/b.txt");
  await fs.mkdir(path.join(workspace, "empty"));
  const tools = createTools({ config: makeConfig(workspace), runSubagent: async () => "" });
  const del = toolByName(tools, "delete_path");
  assert.equal(del.parallelSafe, false);
  assert.match(del.description, /ONLY way to delete files or folders.*must approve it before anything is removed/);

  assert.equal(await del.execute({ path: "note.txt" }), "Deleted file note.txt (11 B).");
  await assert.rejects(() => fs.access(path.join(workspace, "note.txt")));
  assert.equal(await del.execute({ path: "empty" }), "Deleted empty directory empty/.");
  await assert.rejects(
    () => del.execute({ path: "build" }),
    /Directory build\/ is not empty \(2 files, 1 directory, 1\.5 KB\)\. Pass recursive: true to delete it and everything inside/,
  );
  await fs.access(path.join(workspace, "build", "b.txt"));
  assert.equal(await del.execute({ path: "build", recursive: true }), "Deleted directory build/ and its contents (2 files, 1 directory, 1.5 KB).");
  await assert.rejects(() => fs.access(path.join(workspace, "build")));

  await assert.rejects(() => del.execute({ path: "missing.txt" }), /Not found: missing\.txt — nothing to delete/);
  await assert.rejects(() => del.execute({ path: "." }), /Refusing to delete the workspace root/);
  await assert.rejects(() => del.execute({ path: workspace }), /Refusing to delete the workspace root/);
  await assert.rejects(() => del.execute({ path: "../outside" }), /outside the workspace/);
  await assert.rejects(() => del.execute({}), /Invalid path/);
  await assert.rejects(() => del.execute({ path: "x", recursive: "yes" }), /Invalid recursive/);

  // Without approval configured the description does not promise a prompt.
  const silent = toolByName(createTools({ config: makeConfig(workspace, { approval: { delete_path: "never" } }), runSubagent: async () => "" }), "delete_path");
  assert.ok(!/approve/.test(silent.description));
});

test("update_todos validates atomically and can clear the list", async (t) => {
  const tools = createTools({ config: makeConfig(await makeWorkspace(t)) });
  const todo = toolByName(tools, "update_todos");
  assert.equal(todo.parallelSafe, false);
  assert.match(await todo.execute({ todos: [{ task: "Review requirements", status: "in_progress" }, { task: "Run tests", status: "pending" }] }), /\[in_progress\] Review requirements/);
  await assert.rejects(() => todo.execute({ todos: [{ task: "Injected\nline", status: "pending" }] }), /single-line/);
  await assert.rejects(() => todo.execute({ todos: [{ task: "Test", status: "completed" }] }), /status/);
  await assert.rejects(() => todo.execute({ todos: Array.from({ length: 21 }, () => ({ task: "test", status: "pending" })) }), /at most 20/);
  assert.equal(await todo.execute({ todos: [] }), "Todo list updated:\nNo todos.");
  const nested = createTools({ config: makeConfig(await makeWorkspace(t)), depth: 1 });
  assert.ok(!nested.some((t) => t.name === "update_todos"), "subagents cannot overwrite the root plan");
});
