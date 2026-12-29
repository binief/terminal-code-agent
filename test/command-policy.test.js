import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { applyCommandPolicy, classifyCommand, DEFAULT_COMMAND_POLICY } from "../src/command-policy.js";
import { resolveConfig } from "../src/config.js";
import { ConfigError } from "../src/errors.js";
import { createTools } from "../src/tools/index.js";

test("classifyCommand sorts shell commands into file reads, file writes, searches, and real work", () => {
  const expect = (command, kind, paths) => {
    const result = classifyCommand(command);
    if (kind === null) assert.equal(result, null, command);
    else {
      assert.ok(result, `expected ${kind} for: ${command}`);
      assert.equal(result.kind, kind, command);
      if (paths) assert.deepEqual(result.paths, paths, command);
    }
  };
  // writes / edits
  expect(`echo "hello" > notes.txt`, "fileWrites", ["notes.txt"]);
  expect(`printf 'a\\nb' >> log.md`, "fileWrites", ["log.md"]);
  expect("cat <<'EOF' > app.py\nprint(1)\nEOF", "fileWrites", ["app.py"]);
  expect(`sed -i 's/a/b/' app.py`, "fileWrites", ["app.py"]);
  expect(`sed -i.bak -e 's/x/y/' src/a.js`, "fileWrites", ["src/a.js"]);
  expect(`perl -pi -e 's/a/b/' f.txt`, "fileWrites");
  expect(`Set-Content -Path app.py -Value "x"`, "fileWrites", ["app.py"]);
  expect(`"x" | Out-File app.py`, "fileWrites", ["app.py"]);
  expect(`Add-Content app.py "line"`, "fileWrites", ["app.py"]);
  expect(`New-Item -ItemType File -Path a.txt`, "fileWrites");
  expect(`python -c "open('x.py','w').write('hi')"`, "fileWrites", ["x.py"]);
  expect(`python -c "from pathlib import Path; Path('a.txt').write_text('x')"`, "fileWrites", ["a.txt"]);
  expect(`node -e "require('fs').writeFileSync('a.json', '{}')"`, "fileWrites", ["a.json"]);
  expect(`echo hi | tee out.txt`, "fileWrites", ["out.txt"]);
  // searches
  expect(`grep -rn "def connect" .`, "search");
  expect(`rg "TODO" src`, "search");
  expect(`cat app.py | grep def`, "search");
  expect(`findstr /s /i "connect" *.py`, "search");
  expect(`Select-String -Path *.py -Pattern "import"`, "search");
  expect(`git grep -n foo`, "search");
  expect(`find . -name "*.py"`, "search");
  // reads
  expect("cat app.py", "fileReads", ["app.py"]);
  expect("type app.py", "fileReads", ["app.py"]);
  expect("Get-Content app.py", "fileReads", ["app.py"]);
  expect(`python -c "print(open('app.py',encoding='utf-8').read()[5000:12000])"`, "fileReads", ["app.py"]);
  expect("sed -n '1,40p' app.py", "fileReads", ["app.py"]);
  // real work: untouched
  for (const command of [
    "npm test",
    "npm test 2>&1",
    "npm test > out.log 2>&1",
    "pytest -q > /dev/null 2>&1",
    "dir > NUL",
    "npm run build 2>&1 | tail -20",
    `python -c "print(1+1)"`,
    `python -c "import json; d=json.load(open('package.json')); print(d['name'])"`,
    `node -e "console.log(require('./package.json').version)"`,
    "git status",
    "git diff HEAD~1 -- app.py",
    "lsof -i :3000",
    "python manage.py migrate",
    "pip install -r requirements.txt",
    "echo $PATH",
    "mkdir -p build && cp -r assets build/",
  ]) {
    expect(command, null);
  }
});

test("applyCommandPolicy blocks, warns, or allows per kind and names the right tool", () => {
  assert.deepEqual(DEFAULT_COMMAND_POLICY, { fileReads: "block", fileWrites: "block", deletes: "block", search: "warn", listing: "block" });
  assert.deepEqual(applyCommandPolicy("npm test", DEFAULT_COMMAND_POLICY), { action: "allow" });

  const read = applyCommandPolicy("cat app.py", DEFAULT_COMMAND_POLICY, { delegatedReads: true });
  assert.equal(read.action, "block");
  assert.equal(read.tool, "read_file");
  assert.match(read.message, /^execute_command is not for reading files \(app\.py\)\. Use read_file instead: read_file \{ path, offset, limit \} returns exactly those lines verbatim and untruncated, and read_file \{ path, purpose \} returns a focused report of the whole file\. \(Blocked by commandPolicy\.fileReads: "block"\.\)$/);
  const directRead = applyCommandPolicy("cat app.py", DEFAULT_COMMAND_POLICY, { delegatedReads: false });
  assert.match(directRead.message, /read_file \{ path \} for the whole file, or read_file \{ path, offset, limit \}/);

  const write = applyCommandPolicy(`echo "x" > a.txt`, DEFAULT_COMMAND_POLICY);
  assert.equal(write.action, "block");
  assert.equal(write.tool, "create_or_edit_file");
  assert.match(write.message, /not for writing or editing files \(a\.txt\)\. Use create_or_edit_file instead: \{ path, content \}.*\{ path, old_text, new_text \}/);

  const search = applyCommandPolicy(`grep -rn "connect" src`, DEFAULT_COMMAND_POLICY);
  assert.equal(search.action, "warn");
  assert.equal(search.tool, "search");
  assert.match(search.message, /^\[policy note: execute_command is not for searching files \("connect"\)\. Use search instead: search \{ pattern, path\?, glob\? \}.*commandPolicy\.search is "warn"\.\]$/);

  assert.deepEqual(applyCommandPolicy("cat app.py", { fileReads: "allow" }), { action: "allow" });
  assert.equal(applyCommandPolicy("cat app.py", { fileReads: "warn" }).action, "warn");
  assert.equal(applyCommandPolicy(`grep x y`, { search: "block" }).action, "block");
  // Missing keys fall back to the defaults.
  assert.equal(applyCommandPolicy("cat app.py", {}).action, "block");
  assert.equal(applyCommandPolicy("cat app.py", undefined).action, "block");
});

test("execute_command enforces the command policy and describes its exclusions", async (t) => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "tca-policy-"));
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  await fs.writeFile(path.join(workspace, "app.py"), "x = 1\n", "utf8");
  const base = { llm: { url: "http://127.0.0.1:1/v1", model: "m" }, workspace, subagent: { enabled: false } };
  const toolsFor = async (commandPolicy) => {
    const config = await resolveConfig(commandPolicy ? { ...base, commandPolicy } : base, { baseDir: workspace });
    return createTools({ config, runSubagent: async () => "" }).find((tool) => tool.name === "execute_command");
  };

  // Defaults: reads and writes are refused with the right tool named; searches run with a note.
  const strict = await toolsFor();
  assert.match(strict.description, /NOT for: reading files \(cat, type, head.*— use read_file; writing or editing files .*— use create_or_edit_file; deleting files or directories \(rm, rmdir, del, Remove-Item, find -delete, shutil\.rmtree …\) — use delete_path; searching file contents or names .*— use search; listing directories \(ls, dir, tree, find, Get-ChildItem …\) — use list_files\. Such commands are refused/);
  await assert.rejects(() => strict.execute({ command: "rm -rf app.py" }), /not for deleting files or directories \(app\.py\)\. Use delete_path instead: delete_path \{ path, recursive\? \} removes one file or directory after the user approves it\. \(Blocked by commandPolicy\.deletes: "block"\.\)/);
  assert.equal(await fs.readFile(path.join(workspace, "app.py"), "utf8"), "x = 1\n", "a blocked delete must not touch the file");
  await assert.rejects(() => strict.execute({ command: "ls -la" }), /not for listing directories\. Use list_files instead: list_files \{ path\?, depth\?, glob\? \} returns an indented tree.*Blocked by commandPolicy\.listing: "block"/);
  await assert.rejects(() => strict.execute({ command: "cat app.py" }), /not for reading files \(app\.py\)\. Use read_file instead.*Blocked by commandPolicy\.fileReads/);
  await assert.rejects(() => strict.execute({ command: `echo "y = 2" >> app.py` }), /not for writing or editing files \(app\.py\)\. Use create_or_edit_file/);
  assert.equal(await fs.readFile(path.join(workspace, "app.py"), "utf8"), "x = 1\n", "a blocked write must not touch the file");
  const searched = await strict.execute({ command: "grep -n x app.py" });
  assert.match(searched, /^exit_code: 0\nstdout:\n1:x = 1\n\n\n\[policy note: execute_command is not for searching files\. Use search instead/);
  const ran = await strict.execute({ command: "echo hello" });
  assert.match(ran, /^exit_code: 0\nstdout:\nhello\n$/);

  // warn: runs, note appended. allow: silent, description drops the exclusion.
  const lenient = await toolsFor({ fileReads: "warn", fileWrites: "allow", deletes: "allow", search: "allow", listing: "warn" });
  assert.match(lenient.description, /NOT for: reading files/);
  assert.ok(!/create_or_edit_file|use search/.test(lenient.description));
  assert.match(await lenient.execute({ command: "ls" }), /^exit_code: 0\nstdout:\napp\.py\n\n\n\[policy note: execute_command is not for listing directories\. Use list_files instead.*commandPolicy\.listing is "warn"\.\]$/);
  assert.ok(!/refused/.test(lenient.description));
  const warned = await lenient.execute({ command: "cat app.py" });
  assert.match(warned, /^exit_code: 0\nstdout:\nx = 1\n\n\n\[policy note: execute_command is not for reading files \(app\.py\)\..*commandPolicy\.fileReads is "warn"\.\]$/);
  const open = await toolsFor({ fileReads: "allow", fileWrites: "allow", deletes: "allow", search: "allow", listing: "allow" });
  assert.match(await open.execute({ command: "ls" }), /^exit_code: 0\nstdout:\napp\.py\n$/);
  assert.ok(!/NOT for/.test(open.description));
  assert.match(await open.execute({ command: "cat app.py" }), /^exit_code: 0\nstdout:\nx = 1\n$/);
});

test("commandPolicy config is validated", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tca-policy-cfg-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const base = { llm: { url: "http://127.0.0.1:1/v1", model: "m" }, workspace: dir };
  const resolved = await resolveConfig(base, { baseDir: dir });
  assert.deepEqual(resolved.commandPolicy, { fileReads: "block", fileWrites: "block", deletes: "block", search: "warn", listing: "block" });
  const partial = await resolveConfig({ ...base, commandPolicy: { search: "block", listing: "warn", deletes: "warn" } }, { baseDir: dir });
  assert.deepEqual(partial.commandPolicy, { fileReads: "block", fileWrites: "block", deletes: "warn", search: "block", listing: "warn" });
  await assert.rejects(
    () => resolveConfig({ ...base, commandPolicy: "strict" }, { baseDir: dir }),
    (e) => e instanceof ConfigError && /commandPolicy must be an object/.test(e.message),
  );
  await assert.rejects(
    () => resolveConfig({ ...base, commandPolicy: { reads: "block" } }, { baseDir: dir }),
    (e) => e instanceof ConfigError && /unknown key "commandPolicy\.reads"\. Allowed keys: fileReads, fileWrites, deletes, search, listing/.test(e.message),
  );
  await assert.rejects(
    () => resolveConfig({ ...base, commandPolicy: { fileReads: "deny" } }, { baseDir: dir }),
    (e) => e instanceof ConfigError && /commandPolicy\.fileReads must be "block", "warn", or "allow"\. Received "deny"/.test(e.message),
  );
});

test("classifyCommand recognizes directory listings and leaves searches, reads and programs alone", () => {
  const listing = (command) => classifyCommand(command);
  assert.deepEqual(listing("ls -la src"), { kind: "listing", paths: ["src"], via: "ls" });
  assert.deepEqual(listing("dir /b"), { kind: "listing", paths: [], via: "dir" });
  assert.deepEqual(listing("tree src | head -50"), { kind: "listing", paths: ["src"], via: "tree" });
  assert.deepEqual(listing("find . -type f"), { kind: "listing", paths: ["."], via: "find" });
  assert.deepEqual(listing("Get-ChildItem -Recurse src"), { kind: "listing", paths: ["src"], via: "Get-ChildItem" });
  assert.deepEqual(listing("gci"), { kind: "listing", paths: [], via: "Get-ChildItem" });
  assert.deepEqual(listing("cd src && ls"), { kind: "listing", paths: [], via: "ls" });
  assert.equal(listing("ls | wc -l").kind, "listing");
  // Searches stay searches; real programs are not listings.
  assert.equal(listing("find . -name '*.py'").kind, "search");
  assert.equal(listing("Get-ChildItem -Recurse -Filter *.py").kind, "search");
  assert.equal(listing("npm ls"), null);
  assert.equal(listing("ls src | xargs wc -l"), null);
  assert.equal(listing("lsof -i :3000"), null);
  assert.equal(listing("dirname foo/bar"), null);
  assert.equal(classifyCommand("cat app.py").kind, "fileReads");
  assert.equal(DEFAULT_COMMAND_POLICY.listing, "block");
  const decision = applyCommandPolicy("ls -la", undefined);
  assert.equal(decision.action, "block");
  assert.equal(decision.tool, "list_files");
});

test("classifyCommand recognizes shell deletions on every platform and sends them to delete_path", () => {
  const expectDelete = (command, paths, via) => assert.deepEqual(classifyCommand(command), { kind: "deletes", paths, via }, command);
  expectDelete("rm -rf dist", ["dist"], "rm");
  expectDelete("rm src/a.js src/b.js", ["src/a.js", "src/b.js"], "rm");
  expectDelete("sudo rm -f x", ["x"], "rm");
  expectDelete("cd build && rm -rf *", ["*"], "rm");
  expectDelete("rmdir build", ["build"], "rmdir");
  expectDelete("del /q out.txt", ["out.txt"], "del");
  expectDelete("rd /s /q build", ["build"], "rd");
  expectDelete("Remove-Item -Recurse -Force node_modules", ["node_modules"], "Remove-Item");
  expectDelete("ri -Path x.txt", ["x.txt"], "Remove-Item");
  expectDelete("find . -name '*.pyc' -delete", ["."], "find -delete");
  expectDelete("find . -name '*.pyc' | xargs rm -f", [], "rm");
  expectDelete("shred -u secret.txt", ["secret.txt"], "shred");
  expectDelete(`python -c "import shutil; shutil.rmtree('build')"`, ["build"], "python");
  expectDelete(`python -c "import os; os.remove('a.txt')"`, ["a.txt"], "python");
  expectDelete(`node -e "require('fs').rmSync('dist', { recursive: true })"`, ["dist"], "node");
  // Not deletions.
  for (const command of ["npm run clean", "git rm old.txt", "echo rm", "grep rm app.py", `python -c "print(1)"`, "cat app.py", "ls -la"]) {
    assert.notEqual(classifyCommand(command)?.kind, "deletes", command);
  }
  assert.equal(DEFAULT_COMMAND_POLICY.deletes, "block");
  const decision = applyCommandPolicy("rm -rf dist", undefined);
  assert.equal(decision.action, "block");
  assert.equal(decision.tool, "delete_path");
  assert.match(decision.message, /^execute_command is not for deleting files or directories \(dist\)\. Use delete_path instead/);
});
