import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { createAgent, CONTINUE_MESSAGE } from "../src/agent.js";
import { resolveConfig, DEFAULT_CONFIG } from "../src/config.js";
import { AgentError, ConfigError } from "../src/errors.js";
import { createSessionStore, sessionIdFor, formatAge, SESSION_FORMAT } from "../src/session-store.js";
import { startMockLlm, textResponse, toolCallsResponse } from "../test-support/mock-llm.js";

async function makeTempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tca-session-"));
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
      subagent: { enabled: false },
      ...extra,
    },
    { baseDir: dir },
  );
}

test("session config: defaults, validation and directory resolution", async (t) => {
  const dir = await makeTempDir(t);
  const base = { llm: { url: "http://127.0.0.1:1/v1", model: "m" }, workspace: dir };
  assert.deepEqual(DEFAULT_CONFIG.session, { enabled: true, dir: null, keep: 20 });

  const defaults = await resolveConfig(base, { baseDir: dir, env: {} });
  assert.equal(defaults.session.enabled, true);
  assert.equal(defaults.session.keep, 20);
  assert.ok(defaults.session.dir.endsWith(path.join("terminal-code-agent", "sessions")) || defaults.session.dir.endsWith("sessions"));

  const custom = await resolveConfig({ ...base, session: { enabled: false, dir: "my-sessions", keep: 3 } }, { baseDir: dir });
  assert.equal(custom.session.enabled, false);
  assert.equal(custom.session.dir, path.join(dir, "my-sessions"), "relative dir resolves against the config directory");
  assert.equal(custom.session.keep, 3);

  for (const [bad, pattern] of [
    [{ session: "yes" }, /session must be an object/],
    [{ session: { enabled: "yes" } }, /session\.enabled must be a boolean/],
    [{ session: { dir: "" } }, /session\.dir must be a non-empty string path or null/],
    [{ session: { keep: 0 } }, /session\.keep/],
    [{ session: { bogus: 1 } }, /unknown key "session\.bogus"/],
  ]) {
    await assert.rejects(
      () => resolveConfig({ ...base, ...bad }, { baseDir: dir }),
      (error) => error instanceof ConfigError && pattern.test(error.message),
      JSON.stringify(bad),
    );
  }
});

test("agent.exportState/importState round-trip the conversation without instructions or project map, and keep canContinue", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "notes.md"), "INSTRUCTIONS", "utf8");
  await fs.writeFile(path.join(dir, "a.txt"), "hello\n", "utf8");
  let fail = true;
  const server = await startMockLlm((body) => {
    const tools = body.messages.filter((m) => m.role === "tool").length;
    if (tools === 0) return toolCallsResponse([{ id: "c1", name: "read_file", arguments: { path: "a.txt" } }]);
    if (fail) return { status: 500, body: { error: "boom" } };
    return textResponse("finished");
  });
  t.after(() => server.close());

  const config = await resolveConfig(
    { llm: { url: server.url, model: "m", timeoutMs: 5_000 }, workspace: dir, instructions: ["notes.md"], projectMap: { enabled: true }, cache: { enabled: false }, subagent: { enabled: false } },
    { baseDir: dir },
  );
  const first = createAgent({ config });
  await assert.rejects(() => first.run("read it"));
  assert.equal(first.canContinue, true);

  const state = first.exportState();
  assert.equal(state.version, 1);
  assert.equal(state.pendingNudge, true);
  assert.deepEqual(
    state.messages.map((m) => m.role),
    ["user", "assistant", "tool"],
    "no system messages (instructions, project map) in the snapshot",
  );
  assert.equal(state.messages[0].content, "read it");
  assert.equal(state.messages[2].content, "hello\n");
  // The snapshot is detached from the live history.
  state.messages[0].content = "changed";
  assert.equal(first.messages.find((m) => m.role === "user").content, "read it");
  assert.equal(JSON.stringify(first.exportState()), JSON.stringify(first.exportState()), "deterministic");

  // A fresh agent (new process) restores it and can continue the interrupted run.
  const second = createAgent({ config });
  second.importState(JSON.parse(JSON.stringify(first.exportState())));
  assert.equal(second.canContinue, true);
  assert.equal(second.messages[0].role, "system");
  assert.equal(second.messages[0].content, "INSTRUCTIONS", "instructions come from the current config");
  assert.deepEqual(second.messages.slice(1).map((m) => m.role), ["user", "assistant", "tool"]);
  fail = false;
  assert.equal(await second.continueRun(), "finished");
  assert.equal(second.canContinue, false);
  const sent = server.requests.at(-1).body.messages;
  assert.equal(sent.filter((m) => m.role === "system").length, 1);
  assert.match(sent[0].content, /INSTRUCTIONS/);
  assert.match(sent[0].content, /\[project map/);
  assert.match(sent[0].content, /previous run was interrupted or failed/);
  assert.equal(sent.find((m) => m.role === "tool").content, "hello\n", "the restored tool result is what the model sees");
  assert.equal(sent.filter((m) => m.role === "user").at(-1).content, CONTINUE_MESSAGE);

  // pendingNudge is only honoured when there is an assistant step to continue from.
  const third = createAgent({ config });
  third.importState({ version: 1, messages: [{ role: "user", content: "x" }], pendingNudge: true });
  assert.equal(third.canContinue, false);

  // Bad input is rejected and leaves the agent untouched.
  assert.throws(() => third.importState(null), (error) => error instanceof AgentError && /messages array/.test(error.message));
  assert.throws(() => third.importState({ messages: [{ role: "system", content: "no" }] }), /messages\[0\] must be a user, assistant or tool message/);
  assert.equal(third.messages.filter((m) => m.role === "user").length, 1);
});

test("session store: save/list/load/latest/remove, per-workspace folders, 0600 files, pruning to keep, corrupt files ignored", async (t) => {
  const root = await makeTempDir(t);
  const wsA = path.join(root, "projA");
  const wsB = path.join(root, "projB");
  await fs.mkdir(wsA);
  await fs.mkdir(wsB);
  let tick = Date.parse("2026-12-17T10:00:00Z");
  const now = () => new Date((tick += 60_000));
  const storeA = createSessionStore({ dir: path.join(root, "sessions"), workspace: wsA, keep: 3, now });
  const storeB = createSessionStore({ dir: path.join(root, "sessions"), workspace: wsB, keep: 3, now });
  assert.notEqual(storeA.dir, storeB.dir);
  assert.match(path.basename(storeA.dir), /^projA-[0-9a-f]{12}$/);

  assert.deepEqual(await storeA.list(), []);
  assert.equal(await storeA.latest(), null);
  assert.equal(await storeA.load("missing"), null);

  const state = (task, pendingNudge = false) => ({
    version: 1,
    messages: [{ role: "user", content: task }, { role: "assistant", content: "ok" }],
    pendingNudge,
  });
  const r1 = await storeA.save({ id: "s1", state: state("first task"), model: "m", turns: 1 });
  assert.equal(r1.format, SESSION_FORMAT);
  assert.equal(r1.createdAt, r1.updatedAt);
  assert.equal(r1.lastTask, "first task");
  assert.equal(r1.resumable, false);
  if (process.platform !== "win32") {
    const mode = (await fs.stat(path.join(storeA.dir, "s1.json"))).mode & 0o777;
    assert.equal(mode, 0o600);
  }
  const r1b = await storeA.save({ id: "s1", state: state("first task, more"), createdAt: r1.createdAt, turns: 2 });
  assert.equal(r1b.createdAt, r1.createdAt, "createdAt survives re-saves");
  assert.ok(r1b.updatedAt > r1.updatedAt);
  await storeA.save({ id: "s2", state: state("second", true), turns: 1 });
  await storeB.save({ id: "other", state: state("in B"), turns: 1 });

  const listA = await storeA.list();
  assert.deepEqual(listA.map((e) => [e.id, e.turns, e.lastTask, e.resumable, e.messages]), [
    ["s2", 1, "second", true, 2],
    ["s1", 2, "first task, more", false, 2],
  ]);
  assert.equal((await storeB.list()).length, 1, "workspaces do not see each other's sessions");
  assert.equal((await storeA.latest()).id, "s2");
  assert.equal((await storeA.latest({ resumableOnly: true })).id, "s2");
  assert.equal((await storeA.load("s1")).state.messages[0].content, "first task, more");

  // The /continue placeholder is not reported as the last task.
  await storeA.save({ id: "s3", state: { version: 1, messages: [...state("real task").messages, { role: "user", content: CONTINUE_MESSAGE }, { role: "assistant", content: "done" }] }, turns: 2 });
  assert.equal((await storeA.load("s3")).lastTask, "real task");

  // keep: 3 → saving a 4th drops the oldest (s1).
  await storeA.save({ id: "s4", state: state("fourth"), turns: 1 });
  assert.deepEqual((await storeA.list()).map((e) => e.id), ["s4", "s3", "s2"]);
  assert.equal(await storeA.load("s1"), null);

  // Corrupt / foreign files are ignored, not fatal.
  await fs.writeFile(path.join(storeA.dir, "broken.json"), "{ nope", "utf8");
  await fs.writeFile(path.join(storeA.dir, "old-format.json"), JSON.stringify({ format: 99, state: { messages: [] } }), "utf8");
  await fs.writeFile(path.join(storeA.dir, "readme.txt"), "x", "utf8");
  assert.deepEqual((await storeA.list()).map((e) => e.id), ["s4", "s3", "s2"]);

  assert.equal(await storeA.remove("s4"), true);
  assert.equal(await storeA.remove("s4"), false);
  assert.equal(await storeA.remove("../escape"), false);
  await assert.rejects(() => storeA.save({ id: "../escape", state: state("x") }), /Invalid session id/);
  assert.equal(await storeA.load("../escape"), null);

  // Disabled store never writes.
  const off = createSessionStore({ dir: path.join(root, "off"), workspace: wsA, enabled: false });
  assert.equal(off.enabled, false);
  assert.equal(await off.save({ id: "x", state: state("x") }), null);
  await assert.rejects(() => fs.access(path.join(root, "off")));

  assert.match(sessionIdFor(new Date(2026, 11, 17, 9, 30, 12)), /^20261217-093012-[a-z0-9]{4}$/);
  assert.notEqual(sessionIdFor(), sessionIdFor());
  const t0 = Date.parse("2026-12-17T12:00:00Z");
  assert.equal(formatAge("2026-12-17T11:59:50Z", t0), "just now");
  assert.equal(formatAge("2026-12-17T11:55:00Z", t0), "5 min ago");
  assert.equal(formatAge("2026-12-17T09:00:00Z", t0), "3 h ago");
  assert.equal(formatAge("2026-12-14T12:00:00Z", t0), "3 days ago");
  assert.equal(formatAge("garbage", t0), "unknown time");
});

test("incremental checkpoints persist completed and unknown tool outcomes in existing sessions", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm((_, i) => i === 0 ? toolCallsResponse([
    { id: "first", name: "create_or_edit_file", arguments: { path: "first.txt", content: "saved" } },
    { id: "second", name: "create_or_edit_file", arguments: { path: "second.txt", content: "second" } },
  ]) : textResponse("done"));
  t.after(() => server.close());
  const config = await makeConfig(t, server.url, {}, dir);
  const store = createSessionStore({ dir: path.join(dir, "sessions"), workspace: dir });
  const id = store.newId();
  const saved = [];
  const agent = createAgent({ config });
  await agent.run("create files", { checkpoint: async (state) => {
    await store.save({ id, state });
    saved.push(await store.load(id));
  } });
  const duringSecond = saved.find((r) => r.state.messages.some((m) => m.role === "tool" && m.tool_call_id === "second" && /outcome is unknown/.test(m.content)));
  assert.ok(duringSecond?.resumable);
  assert.ok(duringSecond.state.messages.some((m) => m.role === "tool" && m.tool_call_id === "first" && /Created/.test(m.content)));
  const restored = createAgent({ config });
  restored.importState(duringSecond.state);
  assert.equal(restored.canContinue, true);
  assert.equal((await store.load(id)).format, SESSION_FORMAT);
});
