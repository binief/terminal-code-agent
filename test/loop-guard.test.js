import { test } from "node:test";
import assert from "node:assert/strict";

import { createCallLedger, detectShellFileRead, IDENTICAL_CALL_THRESHOLD, SHELL_READ_WARN_THRESHOLD } from "../src/loop-guard.js";

test("detectShellFileRead recognizes file-dump commands and ignores real work", () => {
  const reads = {
    [`python -c "print(open('app.py',encoding='utf-8').read()[5000:12000])"`]: { paths: ["app.py"], via: "python" },
    [`python -c "d=open('database.py',encoding='utf-8').read(); print(len(d)); print(repr(d[:1200]))"`]: { paths: ["database.py"], via: "python" },
    [`python3 -c "lines=open('app.py').read().split('\\n')\nprint('\\n'.join(f'{i+1}: {l}' for i,l in enumerate(lines)))"`]: { paths: ["app.py"], via: "python" },
    "cat src/app.py": { paths: ["src/app.py"], via: "cat" },
    "cat -n src/app.py | head -50": { paths: ["src/app.py"], via: "cat" },
    "cat file1.py file2.py": { paths: ["file1.py", "file2.py"], via: "cat" },
    "sed -n '120,180p' app.py": { paths: ["app.py"], via: "sed" },
    "sed -n 1,40p app.py; sed -n '200,$p' b.py": { paths: ["app.py", "b.py"], via: "sed" },
    "head -n 20 README.md": { paths: ["README.md"], via: "head" },
    "tail -5 log.txt": { paths: ["log.txt"], via: "tail" },
    "type app.py": { paths: ["app.py"], via: "type" },
    "Get-Content app.py | Select-Object -First 40": { paths: ["app.py"], via: "powershell" },
    "gc .\\src\\app.py": { paths: [".\\src\\app.py"], via: "powershell" },
  };
  for (const [command, expected] of Object.entries(reads)) {
    assert.deepEqual(detectShellFileRead(command), expected, command);
  }
  const notReads = [
    "npm test",
    "python manage.py test",
    "ls -la",
    "cat app.py | grep def",
    "cat package.json | jq .name",
    "sed -i 's/a/b/' app.py",
    `python -c "import json; print(json.load(open('package.json'))['name'])"`,
    `python -c "open('x.py','w').write('hi')"`,
    "git log --oneline",
    "",
  ];
  for (const command of notReads) assert.equal(detectShellFileRead(command), null, command);
  assert.equal(detectShellFileRead(undefined), null);
});

test("call ledger flags identical repeated calls with identical output, but not changing output", () => {
  const ledger = createCallLedger();
  const call = { name: "search", arguments: { pattern: "foo", path: "src" }, ok: true, output: "no matches" };
  assert.deepEqual(ledger.record(call), []);
  const second = ledger.record(call);
  assert.match(second[0], /^\[loop guard: this is call #2 of search with identical arguments in this run, and the result is identical to the previous 1/);
  const third = ledger.record({ ...call, arguments: { path: "src", pattern: "foo" } }); // key order does not matter
  assert.equal(third.length, 1);
  assert.match(third[0], /Reassess before retrying/);
  assert.equal(IDENTICAL_CALL_THRESHOLD, 1);

  // Intervening work can make a repeat legitimate even if the output matches.
  ledger.record({ name: "create_or_edit_file", arguments: { path: "x" }, ok: true, output: "changed" });
  assert.deepEqual(ledger.record(call), []);

  // Re-running a command whose output changes (tests after an edit) is fine.
  const fresh = createCallLedger();
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(fresh.record({ name: "execute_command", arguments: { command: "npm test" }, ok: false, output: `fail ${i}` }), []);
  }
  // Different arguments are different calls.
  assert.deepEqual(fresh.record({ name: "search", arguments: { pattern: "a" }, ok: true, output: "x" }), []);
  assert.deepEqual(fresh.record({ name: "search", arguments: { pattern: "b" }, ok: true, output: "x" }), []);
  assert.deepEqual(fresh.record({ name: "search", arguments: { pattern: "c" }, ok: true, output: "x" }), []);
});

test("call ledger hints on shell file reads and warns after repeated reads of the same file", () => {
  const ledger = createCallLedger({ delegatedReads: false });
  const read = (command) => ledger.record({ name: "execute_command", arguments: { command }, ok: true, output: "…" });
  const first = read(`python -c "print(open('app.py',encoding='utf-8').read()[0:3000])"`);
  assert.equal(first.length, 1);
  assert.match(first[0], /^\[hint: reading files via python wastes steps and loses line addressing\. read_file with `path`, `offset` and `limit` returns exactly those lines verbatim and untruncated\.\]$/);
  const second = read(`python -c "print(open('app.py',encoding='utf-8').read()[3000:6000])"`);
  assert.match(second[0], /^\[hint:/);
  const third = read("sed -n '10,40p' ./app.py");
  assert.equal(SHELL_READ_WARN_THRESHOLD, 3);
  assert.match(third[0], /^\[loop guard: \.\/app\.py has now been read 3 times through shell commands \(sed\)/);
  assert.match(third[0], /Stop paging through it this way/);
  assert.deepEqual(ledger.stats().shellReads, { "app.py": 3 });

  // A failed command gets no hint; a non-read command gets nothing.
  assert.deepEqual(ledger.record({ name: "execute_command", arguments: { command: "cat nope.py" }, ok: false, output: "No such file" }), []);
  assert.deepEqual(ledger.record({ name: "execute_command", arguments: { command: "npm test" }, ok: true, output: "ok" }), []);

  // With delegated reads the hint mentions both modes of read_file.
  const delegated = createCallLedger({ delegatedReads: true });
  const note = delegated.record({ name: "execute_command", arguments: { command: "cat a.py" }, ok: true, output: "" });
  assert.match(note[0], /\(no `purpose` needed\), or with a `purpose` returns a focused report of the whole file\./);
});
