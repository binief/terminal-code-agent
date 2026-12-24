import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTaskStatusStore, createTaskStatusTool, assertCacheSeparate, MAX_STATUS_BYTES } from "../src/task-status.js";
import { clearCacheDir } from "../src/report-cache.js";

test("task status persists per workspace separately from report cache and is bounded", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tca-status-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const env = { TERMINAL_CODE_AGENT_CONFIG_DIR: root };
  const store = createTaskStatusStore(path.join(root, "project"), env);
  const other = createTaskStatusStore(path.join(root, "other", "project"), env);
  assert.equal(await store.read(), null);
  const tool = createTaskStatusTool(store);
  await tool.execute({ content: "# Task\nNext: implement src/a.js" });
  assert.match(await store.read(), /Next: implement/);
  assert.equal(await other.read(), null);
  await assert.rejects(() => tool.execute({ content: "x".repeat(MAX_STATUS_BYTES) }), /at most/);
  assert.match(await store.read(), /Next: implement/);
  const cache = path.join(root, "cache");
  await fs.mkdir(path.join(cache, "project-key"), { recursive: true });
  await fs.writeFile(path.join(cache, "project-key", "index.json"), JSON.stringify({ entries: {} }));
  await assertCacheSeparate(cache, env);
  await clearCacheDir(cache);
  assert.match(await store.read(), /Next: implement/);
  await assert.rejects(() => assertCacheSeparate(root, env), /overlaps/);
  await fs.symlink(path.join(root, "task-status"), path.join(root, "alias"));
  await assert.rejects(() => assertCacheSeparate(path.join(root, "alias"), env), /overlaps/);
});

test("automatic checkpoints preserve manual handoffs and model writes preserve checkpoints", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tca-checkpoint-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = createTaskStatusStore(path.join(root, "workspace"), { TERMINAL_CODE_AGENT_CONFIG_DIR: root });
  await store.write("# Manual\nDecision: use parser");
  await store.checkpoint("## Automatic progress checkpoint\n- [done] inspect parser");
  await store.checkpoint("## Automatic progress checkpoint\n- [done] implement parser");
  let content = await store.read();
  assert.match(content, /Decision: use parser/);
  assert.match(content, /implement parser/);
  assert.doesNotMatch(content, /inspect parser/);
  await store.write("# Manual\nDecision: retain parser");
  content = await store.read();
  assert.match(content, /retain parser/);
  assert.match(content, /implement parser/);
  await assert.rejects(() => store.checkpoint("x".repeat(MAX_STATUS_BYTES)), /at most/);
  assert.equal(await store.read(), content);
});

test("status is isolated per session and rejects unsafe session ids", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tca-status-session-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const env = { TERMINAL_CODE_AGENT_CONFIG_DIR: root };
  const workspace = path.join(root, "workspace");
  const first = createTaskStatusStore(workspace, env, "first");
  const second = createTaskStatusStore(workspace, env, "second");
  await Promise.all([first.checkpoint("first progress"), second.checkpoint("second progress")]);
  assert.match(await createTaskStatusStore(workspace, env, "first").read(), /first progress/);
  assert.doesNotMatch(await second.read(), /first progress/);
  assert.throws(() => createTaskStatusStore(workspace, env, "../escape"), /valid session id/);
});
