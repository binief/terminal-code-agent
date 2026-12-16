/**
 * Project map: a compact, deterministic snapshot of the workspace that the
 * top-level agent pins as a system message at the start of every session, so
 * the model does not spend its first steps discovering the project layout
 * (list_files calls, reading package.json to find the test command, …).
 *
 * The map is rebuilt from disk in milliseconds at the start of every run, so
 * it never goes stale and needs no cache. It is sized to a token budget
 * (`projectMap.maxTokens`): the tree starts at `projectMap.depth` and is
 * made shallower until it fits; if even depth 1 is too large it is cut.
 */

import { promises as fs } from "node:fs";
import path from "node:path";

import { estimateTokens } from "./context.js";
import { DEFAULT_SKIP_DIRS, renderTree } from "./tools/list-files.js";

const MAP_HEADER =
  "[project map — a snapshot of the workspace taken at the start of this session. Use it to pick the right files; " +
  "use list_files for directories shown collapsed and search/read_file for contents.]";
const SCRIPT_KEYS = ["test", "build", "lint", "typecheck", "start", "dev", "format"];
const MAX_TREE_ENTRIES = 2_000;

async function readIfExists(file, maxBytes = 256 * 1024) {
  try {
    const stats = await fs.stat(file);
    if (!stats.isFile() || stats.size > maxBytes) return null;
    return await fs.readFile(file, "utf8");
  } catch {
    return null;
  }
}

function clip(text, max) {
  const value = String(text).replace(/\s+/g, " ").trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/**
 * Facts that are free to compute from the manifests at the workspace root:
 * project name/version, declared scripts (so the model knows the test
 * command without reading package.json), package manager hints.
 * @returns {Promise<string[]>} lines
 */
export async function describeManifests(workspace) {
  const lines = [];
  const pkgText = await readIfExists(path.join(workspace, "package.json"));
  if (pkgText) {
    try {
      const pkg = JSON.parse(pkgText);
      const bits = [];
      if (pkg.name) bits.push(`${pkg.name}${pkg.version ? ` ${pkg.version}` : ""}`);
      if (typeof pkg.description === "string" && pkg.description.trim()) bits.push(`— ${clip(pkg.description.trim(), 80)}`);
      if (pkg.type === "module") bits.push("ESM");
      if (pkg.engines?.node) bits.push(`node ${pkg.engines.node}`);
      const deps = Object.keys(pkg.dependencies ?? {}).length;
      const devDeps = Object.keys(pkg.devDependencies ?? {}).length;
      if (deps + devDeps > 0) bits.push(`${deps} dependenc${deps === 1 ? "y" : "ies"}, ${devDeps} dev`);
      lines.push(`package.json: ${bits.length > 0 ? bits.join(", ").replace(", — ", " — ") : "present"}`);
      const scripts = pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
      const shown = SCRIPT_KEYS.filter((key) => typeof scripts[key] === "string").map((key) => `${key}="${clip(scripts[key], 60)}"`);
      const others = Object.keys(scripts).filter((key) => !SCRIPT_KEYS.includes(key));
      if (shown.length > 0 || others.length > 0) {
        lines.push(`  scripts: ${shown.join(", ")}${others.length > 0 ? `${shown.length > 0 ? ", " : ""}+${others.length} more (${others.slice(0, 6).join(", ")}${others.length > 6 ? ", …" : ""})` : ""}`);
      }
    } catch {
      lines.push("package.json: present (not valid JSON)");
    }
  }
  const pyproject = await readIfExists(path.join(workspace, "pyproject.toml"));
  if (pyproject) {
    const name = /^\s*name\s*=\s*["']([^"']+)["']/m.exec(pyproject)?.[1];
    const tools = [...pyproject.matchAll(/^\[tool\.([A-Za-z0-9_-]+)/gm)].map((m) => m[1]);
    lines.push(`pyproject.toml: ${name ? `${name}` : "present"}${tools.length > 0 ? ` (tools: ${[...new Set(tools)].slice(0, 6).join(", ")})` : ""}`);
  }
  for (const file of ["requirements.txt", "setup.py", "Pipfile"]) {
    if (!pyproject && (await fs.stat(path.join(workspace, file)).then((s) => s.isFile(), () => false))) lines.push(`${file}: present`);
  }
  const goMod = await readIfExists(path.join(workspace, "go.mod"));
  if (goMod) {
    const module = /^module\s+(\S+)/m.exec(goMod)?.[1];
    lines.push(`go.mod: ${module ?? "present"}`);
  }
  const cargo = await readIfExists(path.join(workspace, "Cargo.toml"));
  if (cargo) {
    const name = /^\s*name\s*=\s*["']([^"']+)["']/m.exec(cargo)?.[1];
    lines.push(`Cargo.toml: ${name ?? "present"}`);
  }
  for (const [file, label] of [
    ["pom.xml", "Maven (pom.xml)"],
    ["build.gradle", "Gradle (build.gradle)"],
    ["build.gradle.kts", "Gradle (build.gradle.kts)"],
    ["Makefile", "Makefile"],
    ["Dockerfile", "Dockerfile"],
    ["docker-compose.yml", "docker-compose.yml"],
    ["tsconfig.json", "tsconfig.json"],
  ]) {
    if (await fs.stat(path.join(workspace, file)).then((s) => s.isFile(), () => false)) lines.push(`${label}: present`);
  }
  return lines;
}

/**
 * Build the project map text within `maxTokens`.
 *
 * @param {{
 *   workspace: string,
 *   maxTokens?: number,
 *   depth?: number,
 *   instructions?: string[],
 *   skip?: string[],
 * }} options
 * @returns {Promise<{ text: string, tokens: number, depth: number, files: number, dirs: number, truncated: boolean }>}
 *   `truncated` is true when the map shows less than the requested depth
 *   (or fewer top-level entries) because of the token budget.
 */
export async function buildProjectMap({ workspace, maxTokens = 3000, depth = 3, instructions = [], skip = DEFAULT_SKIP_DIRS, exclude = null }) {
  const root = path.resolve(workspace);
  // Fail loudly for a missing/unreadable workspace instead of pinning an empty map.
  await fs.readdir(root);
  const head = [MAP_HEADER, `Workspace: ${path.basename(root) || root} (${root})`];
  const manifest = await describeManifests(root);
  head.push(...manifest);
  if (instructions.length > 0) {
    head.push(`Instruction files in effect: ${instructions.map((file) => path.relative(root, file).split(path.sep).join("/") || file).join(", ")}`);
  }
  const headText = head.join("\n");
  const headTokens = estimateTokens(headText);
  const skipSet = new Set(skip);

  let best = null;
  for (let d = Math.max(1, depth); d >= 1; d--) {
    const lines = [];
    const totals = { files: 0, dirs: 0 };
    await renderTree({ root, dir: root, depth: 0, maxDepth: d, skip: skipSet, glob: undefined, maxEntries: MAX_TREE_ENTRIES, lines, totals, includeSizes: false, exclude });
    const treeHeader = `Tree (depth ${d}; ${totals.files} files, ${totals.dirs} directories; dependency/build directories collapsed):`;
    const text = `${headText}\n${treeHeader}\n${lines.join("\n")}`;
    const tokens = estimateTokens(text);
    best = { text, tokens, depth: d, files: totals.files, dirs: totals.dirs, lines, treeHeader, truncated: false };
    if (tokens <= maxTokens) return { text, tokens, depth: d, files: totals.files, dirs: totals.dirs, truncated: d < Math.max(1, depth) };
  }

  // Even depth 1 does not fit: keep as many top-level lines as the budget allows.
  const budgetChars = Math.max(0, (maxTokens - headTokens - estimateTokens(best.treeHeader) - 16) * 4);
  const kept = [];
  let used = 0;
  for (const line of best.lines) {
    if (used + line.length + 1 > budgetChars) break;
    kept.push(line);
    used += line.length + 1;
  }
  const omitted = best.lines.length - kept.length;
  const text = `${headText}\n${best.treeHeader}\n${kept.join("\n")}${omitted > 0 ? `\n… (${omitted} more top-level entries; call list_files to see them)` : ""}`;
  return { text, tokens: estimateTokens(text), depth: 1, files: best.files, dirs: best.dirs, truncated: true };
}
