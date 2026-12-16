import { promises as fs } from "node:fs";
import path from "node:path";

import { ToolError } from "../errors.js";
import { matchGlob } from "./search.js";
import { relativeToWorkspace, resolveWorkspacePath, truncateOutput } from "./paths.js";

/**
 * Directories that are never descended into: version control metadata,
 * dependency caches and build output. They are shown collapsed as
 * `name/ (skipped)` so the model knows they exist. Expand one anyway with
 * the `include` argument.
 */
export const DEFAULT_SKIP_DIRS = Object.freeze([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "__pycache__",
  ".venv",
  "venv",
  ".tox",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  "dist",
  "build",
  "target",
  "coverage",
  ".next",
  ".nuxt",
  ".cache",
  ".idea",
  ".vscode",
]);

const DEFAULT_DEPTH = 2;
const MAX_DEPTH = 32;
const DEFAULT_MAX_ENTRIES = 300;
const MAX_ENTRIES = 5_000;

function formatSize(bytes) {
  if (!Number.isFinite(bytes)) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Count files and directories below `dir` (bounded), for the one-line
 * summary of a directory that lies beyond the requested depth or was skipped.
 */
async function countBelow(dir, skip, budget) {
  let files = 0;
  let dirs = 0;
  const stack = [dir];
  while (stack.length > 0 && files + dirs < budget) {
    const current = stack.pop();
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        dirs += 1;
        if (!skip.has(entry.name)) stack.push(path.join(current, entry.name));
      } else if (entry.isFile()) {
        files += 1;
      }
      if (files + dirs >= budget) break;
    }
  }
  const more = files + dirs >= budget ? "+" : "";
  return `${files}${more} file${files === 1 && !more ? "" : "s"}${dirs > 0 ? `, ${dirs}${more} dir${dirs === 1 && !more ? "" : "s"}` : ""}`;
}

/**
 * Build the tree lines. Directories first, then files, each group sorted by
 * name. Returns when `maxEntries` lines have been produced; the caller adds
 * the "more" note.
 */
export async function renderTree({ root, dir, depth, maxDepth, skip, glob, maxEntries, lines, totals, includeSizes, exclude = null }) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    lines.push(`${"  ".repeat(depth)}(unreadable: ${error?.code ?? error?.message ?? error})`);
    return;
  }
  const dirs = entries.filter((e) => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name));
  const files = entries.filter((e) => e.isFile()).sort((a, b) => a.name.localeCompare(b.name));
  const indent = "  ".repeat(depth);

  for (const entry of dirs) {
    if (lines.length >= maxEntries) return;
    const full = path.join(dir, entry.name);
    // Directories denied by a permissions rule are left out entirely.
    if (exclude && exclude(`${relativeToWorkspace(root, full)}/`)) continue;
    if (skip.has(entry.name)) {
      if (!glob) {
        totals.dirs += 1;
        lines.push(`${indent}${entry.name}/ (skipped)`);
      }
      continue;
    }
    if (depth + 1 >= maxDepth) {
      // Beyond the requested depth: one line with what is inside.
      if (!glob) {
        totals.dirs += 1;
        lines.push(`${indent}${entry.name}/ (${await countBelow(full, skip, 2_000)}; not expanded — raise depth or list this path)`);
      }
      continue;
    }
    const mark = lines.length;
    lines.push(`${indent}${entry.name}/`);
    totals.dirs += 1;
    await renderTree({ root, dir: full, depth: depth + 1, maxDepth, skip, glob, maxEntries, lines, totals, includeSizes, exclude });
    // With a glob filter, drop directories that contained no match.
    if (glob && lines.length === mark + 1) {
      lines.splice(mark, 1);
      totals.dirs -= 1;
    }
  }

  for (const entry of files) {
    if (lines.length >= maxEntries) return;
    const full = path.join(dir, entry.name);
    const rel = relativeToWorkspace(root, full);
    if (exclude && exclude(rel)) continue;
    if (glob && !matchGlob(glob, rel, entry.name)) continue;
    totals.files += 1;
    let size = "";
    if (includeSizes) {
      try {
        size = `  ${formatSize((await fs.stat(full)).size)}`;
      } catch {
        size = "";
      }
    }
    lines.push(`${indent}${entry.name}${size}`);
  }
}

export function createListFilesTool({ config, permissions = null }) {
  return {
    name: "list_files",
    parallelSafe: true,
    description:
      "List the files and directories of the workspace (or of one directory) as an indented tree with file sizes. " +
      "This is the ONLY way to list or explore directory structure (never ls, dir, tree, find, or Get-ChildItem through " +
      "execute_command). Version-control, dependency and build directories (" +
      `${DEFAULT_SKIP_DIRS.slice(0, 4).join(", ")}, …) are shown collapsed as "name/ (skipped)". Directories deeper than ` +
      "`depth` (default 2) are summarized on one line with their file count; list that path or raise `depth` to expand them. " +
      "Use `glob` (e.g. \"**/*.py\") to show only matching files. Call it once per directory you need: the result does not change " +
      "unless files are created, deleted or moved.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory to list, relative to the workspace root. Defaults to the workspace root." },
        depth: {
          type: "integer",
          minimum: 1,
          maximum: MAX_DEPTH,
          description: `How many directory levels to show, like tree -L (default ${DEFAULT_DEPTH}: the directory's entries and the contents of its subdirectories). Deeper directories are summarized on one line.`,
        },
        glob: { type: "string", description: 'Optional glob filter for files, e.g. "*.py" or "src/**/*.ts". Directories without matches are omitted.' },
        include: {
          type: "array",
          items: { type: "string" },
          description: 'Names of normally skipped directories to expand anyway, e.g. ["dist"].',
        },
        maxEntries: {
          type: "integer",
          minimum: 1,
          maximum: MAX_ENTRIES,
          description: `Maximum number of lines to return (default ${DEFAULT_MAX_ENTRIES}).`,
        },
      },
      required: [],
      additionalProperties: false,
    },
    async execute(args) {
      const input = args ?? {};
      const maxDepth = input.depth === undefined ? DEFAULT_DEPTH : input.depth;
      if (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > MAX_DEPTH) {
        throw new ToolError(`Invalid depth: expected an integer between 1 and ${MAX_DEPTH}.`);
      }
      const maxEntries = input.maxEntries === undefined ? DEFAULT_MAX_ENTRIES : input.maxEntries;
      if (!Number.isInteger(maxEntries) || maxEntries < 1 || maxEntries > MAX_ENTRIES) {
        throw new ToolError(`Invalid maxEntries: expected an integer between 1 and ${MAX_ENTRIES}.`);
      }
      if (input.glob !== undefined && (typeof input.glob !== "string" || input.glob.length === 0)) {
        throw new ToolError("Invalid glob: expected a non-empty string.");
      }
      if (input.include !== undefined && (!Array.isArray(input.include) || input.include.some((n) => typeof n !== "string"))) {
        throw new ToolError("Invalid include: expected an array of directory names.");
      }
      const skip = new Set(DEFAULT_SKIP_DIRS);
      for (const name of input.include ?? []) skip.delete(name);

      const root = path.resolve(config.workspace);
      const startPath = resolveWorkspacePath(config.workspace, input.path ?? ".", "path");
      let stats;
      try {
        stats = await fs.stat(startPath);
      } catch (error) {
        if (error?.code === "ENOENT") throw new ToolError(`Directory not found: ${input.path ?? "."}`);
        throw new ToolError(`Could not access ${input.path ?? "."}: ${error?.message ?? error}`);
      }
      if (!stats.isDirectory()) {
        throw new ToolError(`Not a directory: ${input.path ?? "."} (use read_file for files).`);
      }

      const rel = relativeToWorkspace(root, startPath);
      const lines = [];
      const totals = { files: 0, dirs: 0 };
      await renderTree({
        root,
        dir: startPath,
        depth: 0,
        maxDepth,
        skip,
        glob: input.glob,
        maxEntries,
        lines,
        totals,
        includeSizes: true,
        exclude: permissions ? (rel) => permissions.hidden(rel) : null,
      });

      const header = `${rel === "." ? "workspace root" : `${rel}/`} (depth ${maxDepth}${input.glob ? `, glob ${JSON.stringify(input.glob)}` : ""}): ` +
        `${totals.files} file${totals.files === 1 ? "" : "s"}, ${totals.dirs} director${totals.dirs === 1 ? "y" : "ies"} shown`;
      let body = lines.join("\n");
      if (lines.length >= maxEntries) {
        body += `\n… (listing stopped at ${maxEntries} entries; narrow with path, glob or depth, or raise maxEntries)`;
      }
      if (lines.length === 0) body = input.glob ? "(no files match)" : "(empty directory)";
      return truncateOutput(`${header}\n${body}`, config.maxToolOutputChars).text;
    },
  };
}
