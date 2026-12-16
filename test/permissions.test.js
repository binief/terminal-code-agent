import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { createPermissions, deniedMessage, parseRule, PERMISSION_ACTIONS } from "../src/permissions.js";
import { resolveConfig } from "../src/config.js";
import { ConfigError } from "../src/errors.js";

const RULES = {
  allow: ["Bash(npm run test *)", "Edit(src/**)"],
  ask: ["Bash(git commit *)", "Delete(./tmp/**)"],
  deny: ["Read(./deploy/config/prod/**)", "Edit(./deploy/config/prod/**)", "Read(.env)", "Read(./.env.*)", "Read(./secrets/**)", "Bash(git push *)"],
};

test("permissions: rule parsing", () => {
  assert.deepEqual(PERMISSION_ACTIONS, ["Read", "Edit", "Delete", "Bash"]);
  const read = parseRule(" Read(./secrets/**) ");
  assert.equal(read.ok, true);
  assert.equal(read.rule.text, "Read(./secrets/**)");
  assert.equal(read.rule.action, "Read");
  assert.equal(read.rule.pattern, "secrets/**");
  assert.equal(read.rule.anchored, true);
  assert.equal(parseRule("Read(.env)").rule.anchored, false, "no slash: matches at any depth");
  assert.equal(parseRule("Edit(src\\lib\\**)").rule.pattern, "src/lib/**", "backslashes are normalized");
  assert.equal(parseRule("Bash(git push *)").rule.action, "Bash");
  assert.match(parseRule("Foo(x)").error, /not of the form Action\(pattern\)/);
  assert.match(parseRule("Read()").error, /empty pattern/);
  assert.match(parseRule("Read .env").error, /not of the form/);
  assert.match(parseRule(42).error, /expected a string/);
});

test("permissions: path rules — any-depth names, anchored globs, directories cover their contents, first match in deny → ask → allow order", () => {
  const p = createPermissions({ rules: RULES, workspace: "/ws" });
  assert.equal(p.count, 10);
  const decide = (action, rel) => p.decidePath(action, rel)?.decision ?? null;
  assert.equal(decide("Read", ".env"), "deny");
  assert.equal(decide("Read", "packages/api/.env"), "deny");
  assert.equal(decide("Read", ".env.local"), "deny");
  assert.equal(decide("Read", ".envrc"), null);
  assert.equal(decide("Read", "secrets/key.pem"), "deny");
  assert.equal(decide("Read", "secrets/"), "deny", "the directory itself");
  assert.equal(decide("Read", "secrets/nested/deep.txt"), "deny");
  assert.equal(decide("Read", "deploy/config/prod/app.yml"), "deny");
  assert.equal(decide("Read", "deploy/config/dev/app.yml"), null);
  assert.equal(decide("Read", "deploy/config/"), null, "a parent directory is not hidden");
  assert.equal(decide("Edit", "src/a/b.js"), "allow");
  assert.equal(decide("Edit", "src/.env"), "allow", "Edit rules do not see Read rules");
  assert.equal(decide("Edit", "README.md"), null);
  assert.equal(decide("Delete", "tmp/x"), "ask");
  assert.equal(decide("Delete", "src/x"), null);
  assert.equal(p.decidePath("Read", "secrets/x").rule, "Read(./secrets/**)");

  // Windows-style and ./-prefixed inputs normalize the same way.
  assert.equal(decide("Read", ".\\secrets\\key.pem"), "deny");
  assert.equal(decide("Read", "./.env"), "deny");

  // hidden() only looks at Read deny rules.
  assert.equal(p.hidden(".env"), true);
  assert.equal(p.hidden("secrets/"), true);
  assert.equal(p.hidden("secrets/key.pem"), true);
  assert.equal(p.hidden("deploy/config/prod/"), true);
  assert.equal(p.hidden("deploy/config/"), false);
  assert.equal(p.hidden("src/index.js"), false);
  assert.equal(createPermissions({ rules: { ask: ["Read(.env)"] } }).hidden(".env"), false, "ask rules do not hide");

  // Edge patterns.
  const all = createPermissions({ rules: { deny: ["Read(**)"] } });
  assert.equal(all.decidePath("Read", "anything/at/all")?.decision, "deny");
  assert.equal(all.decidePath("Read", ".")?.decision, "deny");
  const ext = createPermissions({ rules: { deny: ["Read(*.pem)"] } });
  assert.equal(ext.decidePath("Read", "certs/server.pem")?.decision, "deny");
  assert.equal(ext.decidePath("Read", "certs/server.pem.txt"), null);
  const q = createPermissions({ rules: { deny: ["Read(./log?.txt)"] } });
  assert.equal(q.decidePath("Read", "log1.txt")?.decision, "deny");
  assert.equal(q.decidePath("Read", "log12.txt"), null);
  assert.equal(q.decidePath("Read", "sub/log1.txt"), null, "anchored by the leading ./");
});

test("permissions: command rules — prefix globs, compound commands, shell file access checked against path rules", () => {
  const p = createPermissions({ rules: RULES, workspace: "/ws" });
  const decide = (cmd) => p.decideCommand(cmd)?.decision ?? null;
  assert.equal(decide("npm run test"), "allow", "trailing ' *' also matches the bare command");
  assert.equal(decide("npm   run test -- --grep x"), "allow");
  assert.equal(decide("npm run tests"), null);
  assert.equal(decide("git commit -m 'x'"), "ask");
  assert.equal(decide("git push"), "deny");
  assert.equal(decide("git push origin main"), "deny");
  assert.equal(decide("cd src && git push origin main"), "deny", "every part of a compound command is checked");
  assert.equal(decide("git commit -m x; git push"), "deny", "deny beats ask");
  assert.equal(decide("npm run test && git commit -m x"), "ask", "ask beats allow");
  assert.equal(decide("npm run test && ls"), null, "a compound command is allowed only when every part is");
  assert.equal(decide("npm run test | tail -n 5"), null);
  assert.equal(decide("ls"), null);
  assert.equal(decide(""), null);
  assert.equal(decide(undefined), null);
  assert.equal(p.decideCommand("cd x && git push").rule, "Bash(git push *)");

  // Shell commands that read/write/delete files hit the path rules (tightening only).
  assert.equal(decide("cat .env"), "deny");
  assert.equal(p.decideCommand("cat secrets/key.pem").rule, "Read(./secrets/**)");
  assert.equal(decide("type deploy\\config\\prod\\app.yml"), "deny");
  assert.equal(decide("echo x > deploy/config/prod/app.yml"), "deny");
  assert.equal(decide("rm -rf tmp/build"), "ask");
  assert.equal(decide("echo x > src/generated.js"), null, "a path allow never allows a command by itself");
  assert.equal(decide("cat README.md"), null);

  const both = createPermissions({ rules: { allow: ["Bash(npm *)", "Bash(git status)"] } });
  assert.equal(both.decideCommand("npm test && git status")?.decision, "allow");
  assert.equal(both.decideCommand("npm test && git statusx"), null);
});

test("permissions: tool-call decisions, multi-target reads, mayAsk, denied message", () => {
  const p = createPermissions({ rules: RULES, workspace: "/ws" });
  const call = (name, args) => p.decideCall(name, args);
  assert.equal(call("read_file", { path: ".env" }).decision, "deny");
  assert.equal(call("read_file", { path: ".env", offset: 1, limit: 5 }).decision, "deny");
  assert.equal(call("read_file", { paths: ["README.md", "secrets/x"], purpose: "p" }).decision, "deny");
  assert.equal(call("read_file", { path: "README.md" }), null);
  assert.equal(call("read_file", { path: "../outside" }), null, "outside the workspace: left to the tool's own refusal");
  assert.equal(call("list_files", { path: "secrets" }).decision, "deny");
  assert.equal(call("list_files", {}), null);
  assert.equal(call("search", { path: "deploy/config/prod", pattern: "x" }).decision, "deny");
  assert.equal(call("search", { pattern: "x" }), null);
  assert.equal(call("create_or_edit_file", { path: "src/a.js", content: "" }).decision, "allow");
  assert.equal(call("create_or_edit_file", { path: "deploy/config/prod/a.yml", content: "" }).decision, "deny");
  assert.equal(call("delete_path", { path: "tmp/x" }).decision, "ask");
  assert.equal(call("delete_path", { path: "src/x" }), null);
  assert.equal(call("execute_command", { command: "git push" }).decision, "deny");
  assert.equal(call("delegate_to_subagent", { task: "git push" }), null);
  assert.equal(call("read_file", null), null);
  assert.equal(createPermissions({}).decideCall("read_file", { path: ".env" }), null);

  // Which tools may be routed to the prompt by an ask rule (scheduled serially).
  assert.equal(p.mayAsk("execute_command"), true);
  assert.equal(p.mayAsk("delete_path"), true);
  assert.equal(p.mayAsk("read_file"), false);
  assert.equal(p.mayAsk("create_or_edit_file"), false);
  assert.equal(p.mayAsk("delegate_to_subagent"), false);
  const askRead = createPermissions({ rules: { ask: ["Read(./vendor/**)"] } });
  assert.equal(askRead.mayAsk("read_file"), true);
  assert.equal(askRead.mayAsk("search"), true);
  assert.equal(askRead.mayAsk("execute_command"), true, "shell reads are checked against Read rules");

  assert.equal(
    deniedMessage({ name: "read_file", summary: ".env", rule: "Read(.env)" }),
    "Error: read_file (.env) is denied by the permissions configuration (rule Read(.env)). Do not retry it and do not try to reach the same target another way (another tool, a shell command, a copy): it is off-limits. Continue without it, or tell the user what you needed and why.",
  );
  assert.throws(() => createPermissions({ rules: { deny: ["Nope(x)"] } }), /Invalid permissions\.deny rule/);
});

test("permissions: config validation and defaults", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tca-perm-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const base = { llm: { url: "http://127.0.0.1:9/v1/chat/completions", model: "m" }, workspace: dir };
  const resolve = (extra) => resolveConfig({ ...base, ...extra }, { baseDir: dir });

  const defaults = await resolve({});
  assert.deepEqual(defaults.permissions, { allow: [], ask: [], deny: [] });
  assert.ok(Object.isFrozen(defaults.permissions) && Object.isFrozen(defaults.permissions.deny));

  const config = await resolve({ permissions: { deny: [" Read(.env) "], allow: ["Bash(npm test *)"] } });
  assert.deepEqual(config.permissions, { allow: ["Bash(npm test *)"], ask: [], deny: ["Read(.env)"] });

  await assert.rejects(() => resolve({ permissions: ["Read(.env)"] }), (e) => e instanceof ConfigError && /permissions must be an object with "allow", "ask" and\/or "deny"/.test(e.message));
  await assert.rejects(() => resolve({ permissions: { block: ["Read(.env)"] } }), /unknown key "permissions\.block"/);
  await assert.rejects(() => resolve({ permissions: { deny: "Read(.env)" } }), /permissions\.deny must be an array of rule strings/);
  await assert.rejects(() => resolve({ permissions: { ask: ["Read(.env)", "Write(x)"] } }), /permissions\.ask\[1\]: "Write\(x\)" is not of the form Action\(pattern\) with Action one of Read, Edit, Delete, Bash\. Rules look like/);
  await assert.rejects(() => resolve({ permissions: { deny: ["Bash()"] } }), /permissions\.deny\[0\]: "Bash\(\)" has an empty pattern/);
});
