import { promises as fs } from "node:fs";
import path from "node:path";

import { ToolError } from "../errors.js";
import { relativeToWorkspace, resolveWorkspacePath, truncateOutput } from "./paths.js";

const SKIP_DIRS = new Set([".git", "node_modules", ".hg", ".svn"]);
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_MATCHES = 200;

async function walk(root, startDir, files, visited, options) {
  if (files.length >= options.maxFiles || visited.count >= options.maxVisited) return;
  let entries;
  try {
    entries = await fs.readdir(startDir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (files.length >= options.maxFiles || visited.count >= options.maxVisited) return;
    if (entry.name === "." || entry.name === "..") continue;
    const fullPath = path.join(startDir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      if (options.exclude && options.exclude(`${relativeToWorkspace(root, fullPath)}/`)) continue;
      await walk(root, fullPath, files, visited, options);
    } else if (entry.isFile()) {
      visited.count += 1;
      const rel = relativeToWorkspace(root, fullPath);
      if (options.exclude && options.exclude(rel)) continue;
      if (options.glob && !matchGlob(options.glob, rel, entry.name)) continue;
      files.push(fullPath);
    }
  }
}

function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        i += 1;
        if (glob[i + 1] === "/") {
          i += 1;
          re += "(?:.*/)?";
        } else {
          re += ".*";
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

export function matchGlob(glob, relPath, baseName) {
  const regex = globToRegExp(glob);
  if (regex.test(relPath)) return true;
  if (!glob.includes("/") && regex.test(baseName)) return true;
  return false;
}

export function createSearchTool({ config, permissions = null }) {
  return {
    name: "search",
    parallelSafe: true,
    description:
      "Search files inside the workspace. This is the ONLY way to find text or files (never grep, rg, findstr, Select-String, " +
      "git grep, or find -name through execute_command). With `pattern`, performs a text or regular-expression content search " +
      "and returns matching lines with file paths and line numbers (use those numbers with read_file offset/limit). " +
      "Without `pattern`, lists files matching an optional `glob` (for example \"*.js\" or \"src/**/*.ts\").",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Text or regular expression to search for in file contents." },
        path: { type: "string", description: "Optional directory or file to search in, relative to the workspace root." },
        glob: { type: "string", description: "Optional glob filter for file paths, for example \"*.js\" or \"src/**/*.ts\"." },
        regex: { type: "boolean", description: "Treat pattern as a JavaScript regular expression. Defaults to false (literal text)." },
        caseSensitive: { type: "boolean", description: "Case-sensitive matching. Defaults to false." },
        maxResults: { type: "integer", minimum: 1, maximum: 200, description: "Maximum number of results to return. Defaults to 50." },
      },
      required: [],
      additionalProperties: false,
    },
    async execute(args) {
      const input = args ?? {};
      const maxResults = input.maxResults === undefined ? 50 : input.maxResults;
      if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > MAX_MATCHES) {
        throw new ToolError(`Invalid maxResults: expected an integer between 1 and ${MAX_MATCHES}.`);
      }

      const startPath = resolveWorkspacePath(config.workspace, input.path ?? ".", "path");
      let stats;
      try {
        stats = await fs.stat(startPath);
      } catch (error) {
        if (error?.code === "ENOENT") throw new ToolError(`Search path not found: ${input.path ?? "."}`);
        throw new ToolError(`Could not access search path ${input.path ?? "."}: ${error?.message ?? error}`);
      }

      const files = [];
      if (stats.isFile()) {
        files.push(startPath);
      } else {
        await walk(config.workspace, startPath, files, { count: 0 }, {
          glob: typeof input.glob === "string" && input.glob.length > 0 ? input.glob : undefined,
          maxFiles: 20_000,
          maxVisited: 100_000,
          exclude: permissions ? (rel) => permissions.hidden(rel) : null,
        });
      }

      const hasPattern = typeof input.pattern === "string" && input.pattern.length > 0;
      if (input.pattern !== undefined && typeof input.pattern !== "string") {
        throw new ToolError("Invalid pattern: expected a string.");
      }

      if (!hasPattern) {
        const listed = files.slice(0, maxResults).map((file) => relativeToWorkspace(config.workspace, file));
        return truncateOutput(
          listed.length > 0
            ? `${listed.join("\n")}\n\n(${listed.length} of ${files.length} file${files.length === 1 ? "" : "s"} shown)`
            : "No files found.",
          config.maxToolOutputChars,
        ).text;
      }

      let matcher;
      if (input.regex === true) {
        try {
          matcher = new RegExp(input.pattern, input.caseSensitive === true ? "" : "i");
        } catch (error) {
          throw new ToolError(`Invalid regular expression in pattern: ${error.message}`);
        }
      } else {
        const needle = input.caseSensitive === true ? input.pattern : input.pattern.toLowerCase();
        matcher = (line) => (input.caseSensitive === true ? line : line.toLowerCase()).includes(needle);
      }

      // Scan files with bounded concurrency, but assemble matches in walk
      // order so output stays deterministic. Stops scheduling new files once
      // enough matches are found.
      const scanOne = async (file) => {
        let fileStats;
        try {
          fileStats = await fs.stat(file);
        } catch {
          return null;
        }
        if (fileStats.size > MAX_FILE_BYTES) return null;
        let buffer;
        try {
          buffer = await fs.readFile(file);
        } catch {
          return null;
        }
        if (buffer.includes(0)) return null;
        const lines = buffer.toString("utf8").split(/\r?\n/);
        const rel = relativeToWorkspace(config.workspace, file);
        const hits = [];
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          const matched = typeof matcher === "function" ? matcher(line) : matcher.test(line);
          if (!matched) continue;
          const clipped = line.length > 300 ? `${line.slice(0, 300)}…` : line;
          hits.push(`${rel}:${i + 1}: ${clipped}`);
        }
        return { hits };
      };

      const CONCURRENCY = 16;
      const results = [];
      const allHits = []; // per-file hit lists in walk order
      let matchCount = 0;
      let filesScanned = 0;
      let stopped = false;

      for (let batchStart = 0; batchStart < files.length && !stopped; batchStart += CONCURRENCY) {
        const batch = files.slice(batchStart, batchStart + CONCURRENCY);
        const batchResults = await Promise.all(batch.map((file) => scanOne(file)));
        for (const entry of batchResults) {
          if (!entry) continue;
          filesScanned += 1;
          if (entry.hits.length === 0) continue;
          allHits.push(entry.hits);
          matchCount += entry.hits.length;
          if (matchCount > maxResults) {
            stopped = true;
            break;
          }
        }
      }

      outer: for (const hits of allHits) {
        for (const hit of hits) {
          if (results.length >= maxResults) break outer;
          results.push(hit);
        }
      }

      const header =
        results.length === 0
          ? `No matches for ${JSON.stringify(input.pattern)} across ${filesScanned} file${filesScanned === 1 ? "" : "s"}.`
          : `${results.join("\n")}\n\n(${results.length} match${results.length === 1 ? "" : "es"} shown${
              matchCount > results.length ? `, ${matchCount - results.length} more` : ""
            }; scanned ${filesScanned} file${filesScanned === 1 ? "" : "s"})`;
      return truncateOutput(header, config.maxToolOutputChars).text;
    },
  };
}
