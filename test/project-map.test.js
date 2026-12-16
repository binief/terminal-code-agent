import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildProjectMap, describeManifests } from "../src/project-map.js";

async function makeTempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tca-map-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function seed(dir) {
  await fs.mkdir(path.join(dir, "src/tools"), { recursive: true });
  await fs.mkdir(path.join(dir, "node_modules/left-pad"), { recursive: true });
  await fs.mkdir(path.join(dir, "docs/deep/deeper/deepest"), { recursive: true });
  await fs.writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "demo", version: "1.2.3", description: "A demo app", scripts: { test: "node --test", start: "node bin/x.js" } }));
  await fs.writeFile(path.join(dir, "src/index.js"), "export {};\n");
  await fs.writeFile(path.join(dir, "src/tools/a.js"), "export {};\n");
  await fs.writeFile(path.join(dir, "node_modules/left-pad/index.js"), "x");
  await fs.writeFile(path.join(dir, "docs/deep/deeper/deepest/note.md"), "x");
  await fs.writeFile(path.join(dir, "README.md"), "x");
  await fs.writeFile(path.join(dir, "AGENTS.md"), "x");
}

test("project map: header, manifest summary, instruction files, collapsed dependency dirs, depth and token accounting", async (t) => {
  const dir = await makeTempDir(t);
  await seed(dir);
  const map = await buildProjectMap({ workspace: dir, instructions: [path.join(dir, "AGENTS.md")] });
  assert.match(map.text, /^\[project map — a snapshot of the workspace taken at the start of this session\./);
  assert.match(map.text, new RegExp(`Workspace: ${path.basename(dir)} \\(`));
  assert.match(map.text, /package\.json: demo 1\.2\.3 — A demo app/);
  assert.match(map.text, /scripts: test="node --test", start="node bin\/x\.js"/);
  assert.match(map.text, /Instruction files in effect: AGENTS\.md/);
  assert.match(map.text, /Tree \(depth 3; \d+ files, \d+ directories; dependency\/build directories collapsed\):/);
  assert.match(map.text, /src\/\n  tools\/\n    a\.js\n  index\.js/, "directories first, then files");
  assert.match(map.text, /node_modules\/ \(skipped\)/);
  assert.doesNotMatch(map.text, /left-pad/);
  assert.match(map.text, /deeper\/ \(1 file, 1 dir; not expanded/, "directories beyond the depth limit are marked as collapsed");
  assert.doesNotMatch(map.text, /deepest/);
  assert.doesNotMatch(map.text, /note\.md/);
  assert.equal(map.depth, 3);
  assert.equal(map.truncated, false);
  assert.ok(map.tokens > 0 && map.tokens <= 3000);
  assert.ok(map.files >= 4 && map.dirs >= 3, `${map.files} files, ${map.dirs} dirs`);

  const manifest = await describeManifests(dir);
  assert.match(manifest[0], /^package\.json: demo 1\.2\.3/);
  assert.deepEqual(await describeManifests(await makeTempDir(t)), []);
});

test("project map: shrinks depth to meet the token budget and reports truncation", async (t) => {
  const dir = await makeTempDir(t);
  await fs.mkdir(path.join(dir, "pkg"), { recursive: true });
  for (let i = 0; i < 80; i += 1) {
    await fs.mkdir(path.join(dir, "pkg", `module-${String(i).padStart(2, "0")}`), { recursive: true });
    await fs.writeFile(path.join(dir, "pkg", `module-${String(i).padStart(2, "0")}`, "impl.js"), "x");
  }
  const full = await buildProjectMap({ workspace: dir, maxTokens: 10_000 });
  assert.equal(full.depth, 3);
  assert.equal(full.truncated, false);
  assert.match(full.text, /module-79\/\n    impl\.js/);

  const small = await buildProjectMap({ workspace: dir, maxTokens: 150 });
  assert.ok(small.depth < full.depth, `depth shrank to ${small.depth}`);
  assert.equal(small.truncated, true);
  assert.ok(small.tokens <= 150 || small.depth === 1, `tokens ${small.tokens} at depth ${small.depth}`);
  assert.match(small.text, /truncated to fit the budget|more entries|\(\+\d+ more\)|not expanded/, "the text says something was left out");
  assert.doesNotMatch(small.text, /impl\.js/);

  // depth can be configured explicitly.
  const shallow = await buildProjectMap({ workspace: dir, depth: 1, maxTokens: 10_000 });
  assert.equal(shallow.depth, 1);
  assert.match(shallow.text, /pkg\/ \(80 files, 80 dirs; not expanded/);
});

test("project map: an unreadable workspace rejects instead of producing a partial map", async (t) => {
  const dir = await makeTempDir(t);
  await assert.rejects(() => buildProjectMap({ workspace: path.join(dir, "missing") }), /ENOENT|not found|no such/i);
});
