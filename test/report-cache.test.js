import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { clearCacheDir, createReportCache, hashText, inspectCacheDir, normalizePurpose } from "../src/report-cache.js";

async function makeTempDir(t, prefix = "tca-cache-") {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

const fileVersion = (relPath, purpose, text, mtimeMs = 1_000) => ({ relPath, purpose, size: Buffer.byteLength(text), mtimeMs, text });

test("report cache: hit on unchanged content, revalidation by hash when only mtime changed, miss and overwrite when content changed", async (t) => {
  const dir = await makeTempDir(t);
  const workspace = await makeTempDir(t, "tca-ws-");
  const events = [];
  const cache = createReportCache({ dir, workspace, model: "m1", promptHash: "p1", onEvent: (e) => events.push(e) });
  const v1 = fileVersion("src/db.py", "What does connect return?", "def connect(url):\n    return Driver(url)\n");

  assert.equal(await cache.get(v1), null);
  assert.equal(await cache.set({ ...v1, report: "connect returns Driver(url)" }), true);
  const hit = await cache.get(v1);
  assert.equal(hit.report, "connect returns Driver(url)");
  assert.equal(hit.revalidated, false);
  // Purpose matching is normalized (case, whitespace, trailing punctuation).
  assert.equal((await cache.get({ ...v1, purpose: "  what does CONNECT return " })).report, "connect returns Driver(url)");
  assert.equal(normalizePurpose("  What does CONNECT return?! "), "what does connect return");

  // Same content, different mtime (git checkout / touch): hit via SHA-256.
  const touched = { ...v1, mtimeMs: 2_000 };
  const revalidated = await cache.get(touched);
  assert.equal(revalidated.report, "connect returns Driver(url)");
  assert.equal(revalidated.revalidated, true);
  assert.equal((await cache.get(touched)).revalidated, false, "the index now carries the new mtime");

  // Changed content: miss (same size, same mtime, different bytes) and the new report replaces the old one.
  const edited = { ...touched, text: "def connect(url):\n    return Client(url)\n" };
  assert.equal(edited.size, touched.size);
  assert.equal(await cache.get(edited), null);
  await cache.set({ ...edited, report: "connect returns Client(url)" });
  assert.equal((await cache.get(edited)).report, "connect returns Client(url)");
  assert.equal(await cache.get(touched), null, "the old content no longer has a report");

  // Other keys: a different model or reader prompt never shares reports.
  const otherModel = createReportCache({ dir, workspace, model: "m2", promptHash: "p1" });
  assert.equal(await otherModel.get(edited), null);
  const otherPrompt = createReportCache({ dir, workspace, model: "m1", promptHash: "p2" });
  assert.equal(await otherPrompt.get(edited), null);

  // purposesFor lists purposes with reports for the current content only.
  await cache.set({ ...edited, purpose: "list the functions", report: "connect" });
  assert.deepEqual((await cache.purposesFor(edited)).sort(), ["What does connect return?", "list the functions"]);
  assert.deepEqual(await cache.purposesFor({ ...edited, text: "changed again", size: 13 }), []);

  const stats = await cache.stats();
  assert.equal(stats.entries, 2);
  assert.equal(stats.files, 1);
  assert.ok(stats.bytes > 0);
  assert.ok(events.some((e) => e.type === "report_cache" && e.action === "store"));
  assert.ok(events.some((e) => e.type === "report_cache" && e.action === "hit" && e.revalidated === true));
  assert.ok(events.some((e) => e.type === "report_cache" && e.action === "stale"));

  // A second instance (new session) reads the same entries from disk.
  const later = createReportCache({ dir, workspace, model: "m1", promptHash: "p1" });
  assert.equal((await later.get(edited)).report, "connect returns Client(url)");
  assert.equal(hashText("a"), hashText("a"));
});

test("report cache: eviction by age and size, clear, inspection across workspaces, disabled and unwritable directories", async (t) => {
  const dir = await makeTempDir(t);
  const wsA = await makeTempDir(t, "tca-ws-a-");
  const wsB = await makeTempDir(t, "tca-ws-b-");
  let clock = 1_000_000;
  const cacheA = createReportCache({ dir, workspace: wsA, maxBytes: 800, maxAgeDays: 1, now: () => clock });
  await cacheA.set({ ...fileVersion("a.py", "p1", "aaa"), report: "r".repeat(100) });
  clock += 1_000;
  await cacheA.set({ ...fileVersion("b.py", "p1", "bbb"), report: "r".repeat(100) });
  clock += 1_000;
  await cacheA.set({ ...fileVersion("c.py", "p1", "ccc"), report: "r".repeat(100) });
  let stats = await cacheA.stats();
  assert.ok(stats.entries < 3, `size cap evicts the least recently used entry (entries: ${stats.entries}, bytes: ${stats.bytes})`);
  assert.ok(stats.bytes <= 800);
  assert.equal(await cacheA.get(fileVersion("c.py", "p1", "ccc")) !== null, true, "the newest entry survives");
  assert.equal(await cacheA.get(fileVersion("a.py", "p1", "aaa")), null, "the oldest entry was evicted");

  // Age: entries not hit for maxAgeDays are dropped on the next store.
  clock += 2 * 86_400_000;
  await cacheA.set({ ...fileVersion("d.py", "p1", "ddd"), report: "fresh" });
  stats = await cacheA.stats();
  assert.equal(stats.entries, 1);
  assert.equal((await cacheA.get(fileVersion("d.py", "p1", "ddd"))).report, "fresh");

  const cacheB = createReportCache({ dir, workspace: wsB });
  await cacheB.set({ ...fileVersion("x.js", "p", "xx"), report: "x" });
  const info = await inspectCacheDir(dir);
  assert.equal(info.workspaces.length, 2);
  assert.equal(info.entries, 2);
  assert.deepEqual(info.workspaces.map((w) => w.workspace).sort(), [wsA, wsB].sort());
  assert.deepEqual(await inspectCacheDir(path.join(dir, "missing")), { dir: path.join(dir, "missing"), workspaces: [], entries: 0, bytes: 0 });

  await cacheB.clear();
  assert.equal((await inspectCacheDir(dir)).workspaces.length, 1);
  const cleared = await clearCacheDir(dir);
  assert.equal(cleared.entries, 1);
  assert.equal((await inspectCacheDir(dir)).entries, 0);

  // Disabled: never touches disk.
  const off = createReportCache({ dir: path.join(dir, "never"), workspace: wsA, enabled: false });
  assert.equal(off.enabled, false);
  assert.equal(await off.set({ ...fileVersion("a.py", "p", "a"), report: "r" }), false);
  assert.equal(await off.get(fileVersion("a.py", "p", "a")), null);
  await assert.rejects(() => fs.access(path.join(dir, "never")));

  // Unwritable directory (a file where the directory should be): disabled with one event, no throw.
  const blocked = path.join(dir, "blocked");
  await fs.writeFile(blocked, "not a directory", "utf8");
  const events = [];
  const broken = createReportCache({ dir: blocked, workspace: wsA, onEvent: (e) => events.push(e) });
  assert.equal(await broken.set({ ...fileVersion("a.py", "p", "a"), report: "r" }), false);
  assert.equal(broken.enabled, false);
  assert.match(broken.disabledReason, /cannot (read|write)/);
  assert.equal(events.filter((e) => e.action === "disabled").length, 1);
  assert.equal(await broken.get(fileVersion("a.py", "p", "a")), null);
});
