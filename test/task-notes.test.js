import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTaskNotesStore, createTaskNotesTool, MAX_TASK_NOTES_BYTES } from "../src/task-notes.js";
import { createTaskStatusStore } from "../src/task-status.js";
import { clearCacheDir } from "../src/report-cache.js";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tca-notes-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const env = { TERMINAL_CODE_AGENT_CONFIG_DIR: root };
  return { root, env, workspace: path.join(root, "workspace") };
}

test("notes persist and allow append, replace and clear without touching checkpoints or cache", async (t) => {
  const { root, env, workspace } = await fixture(t);
  const notes = createTaskNotesStore(workspace, env, "session-a");
  const status = createTaskStatusStore(workspace, env, "session-a");
  await status.checkpoint("checkpoint stays");
  const tool = createTaskNotesTool(notes);
  await tool.execute({ action: "append", content: "llm.py: unrelated to FAQ routing for this task." });
  await tool.execute({ action: "append", content: "Revisit app.py:42 after inspecting the FAQ handler." });
  assert.match(await notes.read(), /llm\.py.*unrelated/);
  assert.match(await createTaskNotesStore(workspace, env, "session-a").read(), /app\.py:42/);
  const other = createTaskNotesStore(path.join(root, "other"), env);
  assert.equal(await other.read(), "");
  await clearCacheDir(path.join(root, "cache"));
  assert.match(await notes.read(), /app\.py:42/);
  await tool.execute({ action: "replace", content: "Recheck app.py:50; lines may have shifted." });
  assert.doesNotMatch(await notes.read(), /llm\.py/);
  await tool.execute({ action: "clear" });
  assert.equal(await notes.read(), "");
  assert.match(await status.read(), /checkpoint stays/);
});

test("invalid or oversized notes fail without changing the existing file", async (t) => {
  const { env, workspace } = await fixture(t);
  const store = createTaskNotesStore(workspace, env, "session-a");
  await store.update({ action: "append", content: "First finding" });
  const original = await store.read();
  await assert.rejects(() => store.update({ action: "append", content: "x".repeat(MAX_TASK_NOTES_BYTES) }), /exceed/);
  await assert.rejects(() => store.update({ action: "replace", content: " " }), /non-empty/);
  await assert.rejects(() => store.update({ action: "clear", content: "unexpected" }), /Do not provide/);
  assert.equal(await store.read(), original);
  await fs.writeFile(store.file, "x".repeat(MAX_TASK_NOTES_BYTES + 1));
  await assert.rejects(() => store.read(), /shorten/);
});

test("notes report filesystem write failures", async (t) => {
  const { root, workspace } = await fixture(t);
  const notDirectory = path.join(root, "file");
  await fs.writeFile(notDirectory, "x");
  const store = createTaskNotesStore(workspace, { TERMINAL_CODE_AGENT_CONFIG_DIR: notDirectory });
  await assert.rejects(() => store.update({ action: "append", content: "not saved" }), (error) => error.code === "ENOTDIR");
});

test("notes are isolated by session in the same workspace", async (t) => {
  const { env, workspace } = await fixture(t);
  const first = createTaskNotesStore(workspace, env, "first");
  const second = createTaskNotesStore(workspace, env, "second");
  await Promise.all([first.update({ action: "append", content: "one" }), second.update({ action: "append", content: "two" })]);
  assert.equal(await createTaskNotesStore(workspace, env, "first").read(), "one\n");
  assert.equal(await second.read(), "two\n");
  assert.throws(() => createTaskNotesStore(workspace, env, "../escape"), /valid session id/);
});

test("configured note limit applies to UTF-8 bytes, descriptions, reads, and session stores", async (t) => {
  const { env, workspace } = await fixture(t);
  const small = createTaskNotesStore(workspace, env, "session-a", { maxBytes: 256 });
  const tool = createTaskNotesTool(small);
  assert.match(tool.description, /Limit 256 UTF-8 bytes/);
  await small.update({ action: "replace", content: "é".repeat(127) });
  assert.equal(Buffer.byteLength(await small.read()), 255);
  await assert.rejects(() => small.update({ action: "append", content: "a" }), /exceed 256/);
  assert.equal(Buffer.byteLength(await small.read()), 255);
  const larger = createTaskNotesStore(workspace, env, "session-a", { maxBytes: 12000 });
  await larger.update({ action: "replace", content: "x".repeat(9000) });
  assert.equal(Buffer.byteLength(await larger.read()), 9001);
  await assert.rejects(() => small.read(), /exceed 256.*increase taskNotes.maxBytes/);
  assert.throws(() => createTaskNotesStore(workspace, env, "session-a", { maxBytes: 65537 }), /maxBytes/);
});

test("pending journal preserves large escaped notes and complete evidence", async (t) => {
  const { env, workspace } = await fixture(t);
  const store = createTaskNotesStore(workspace, env, "session-a", { maxBytes: 65536 });
  const data = { version: 1, task: "test", evidence: "evidence", count: 1, base: "\u0001".repeat(40000), prepared: "\u0001".repeat(40000) };
  assert.ok(Buffer.byteLength(JSON.stringify(data)) > 200000);
  await store.writePending(data);
  assert.deepEqual(await store.readPending(), data);
  const large = { ...data, evidence: "x".repeat(1_000_001) + "END" };
  await store.writePending(large);
  assert.deepEqual(await store.readPending(), large);
});
