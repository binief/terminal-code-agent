import { promises as fs } from "node:fs";
import path from "node:path";

import { ToolError } from "../errors.js";
import { relativeToWorkspace, resolveWorkspacePath, truncateOutput } from "./paths.js";

const MAX_READ_BYTES = 2 * 1024 * 1024;

function isProbablyBinary(buffer) {
  const sampleLength = Math.min(buffer.length, 4096);
  for (let i = 0; i < sampleLength; i++) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

export function createReadFileTool({ config }) {
  return {
    name: "read_file",
    parallelSafe: true,
    description:
      "Read the contents of a text file inside the workspace. Optionally read a slice using 1-based line numbers.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the file, relative to the workspace root or absolute inside it." },
        offset: { type: "integer", minimum: 1, description: "Optional 1-based line number to start reading from." },
        limit: { type: "integer", minimum: 1, description: "Optional maximum number of lines to return." },
      },
      required: ["path"],
      additionalProperties: false,
    },
    async execute(args) {
      const absolutePath = resolveWorkspacePath(config.workspace, args?.path, "path");
      let stats;
      try {
        stats = await fs.stat(absolutePath);
      } catch (error) {
        if (error?.code === "ENOENT") throw new ToolError(`File not found: ${args.path}`);
        if (error?.code === "EACCES") throw new ToolError(`Permission denied reading file: ${args.path}`);
        throw new ToolError(`Could not access file ${args.path}: ${error?.message ?? error}`);
      }
      if (stats.isDirectory()) throw new ToolError(`Path is a directory, not a file: ${args.path}`);
      if (!stats.isFile()) throw new ToolError(`Path is not a regular file: ${args.path}`);
      if (stats.size > MAX_READ_BYTES) {
        throw new ToolError(
          `File is too large to read (${stats.size} bytes; maximum ${MAX_READ_BYTES}). Use search or read a smaller file.`,
        );
      }

      let buffer;
      try {
        buffer = await fs.readFile(absolutePath);
      } catch (error) {
        throw new ToolError(`Could not read file ${args.path}: ${error?.message ?? error}`);
      }
      if (isProbablyBinary(buffer)) {
        throw new ToolError(`File appears to be binary and cannot be read as text: ${args.path}`);
      }

      const text = buffer.toString("utf8");
      let lines = text.split(/\r?\n/);
      const offsetRaw = args?.offset;
      const limitRaw = args?.limit;
      if (offsetRaw !== undefined && (!Number.isInteger(offsetRaw) || offsetRaw < 1)) {
        throw new ToolError("Invalid offset: expected a positive integer (1-based line number).");
      }
      if (limitRaw !== undefined && (!Number.isInteger(limitRaw) || limitRaw < 1)) {
        throw new ToolError("Invalid limit: expected a positive integer.");
      }
      if (offsetRaw !== undefined || limitRaw !== undefined) {
        const start = (offsetRaw ?? 1) - 1;
        const end = limitRaw !== undefined ? start + limitRaw : lines.length;
        lines = lines.slice(start, end);
      }

      const result = lines.join("\n");
      return truncateOutput(result, config.maxToolOutputChars).text;
    },
  };
}

export function createCreateOrEditFileTool({ config }) {
  return {
    name: "create_or_edit_file",
    parallelSafe: false,
    description:
      "Create a new file or edit an existing file inside the workspace. " +
      "Provide `content` to write the entire file (creating parent directories as needed), " +
      "or provide `old_text` and `new_text` to replace an exact occurrence of text in an existing file.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the file, relative to the workspace root or absolute inside it." },
        content: { type: "string", description: "Full file content to write. Creates the file if missing, overwrites if present." },
        old_text: { type: "string", description: "Exact text to find in an existing file (must match exactly once unless replace_all is true)." },
        new_text: { type: "string", description: "Replacement text for old_text. May be empty to delete the matched text." },
        replace_all: { type: "boolean", description: "When editing with old_text/new_text, replace every occurrence instead of exactly one." },
      },
      required: ["path"],
      additionalProperties: false,
    },
    async execute(args) {
      const absolutePath = resolveWorkspacePath(config.workspace, args?.path, "path");
      const relPath = relativeToWorkspace(config.workspace, absolutePath);

      if (absolutePath === path.resolve(config.workspace)) {
        throw new ToolError("Path refers to the workspace directory itself, not a file.");
      }

      let existingStats;
      try {
        existingStats = await fs.stat(absolutePath);
      } catch (error) {
        if (error?.code !== "ENOENT") {
          throw new ToolError(`Could not access ${relPath}: ${error?.message ?? error}`);
        }
      }
      if (existingStats?.isDirectory()) {
        throw new ToolError(`Path is a directory, not a file: ${relPath}`);
      }

      const hasContent = Object.prototype.hasOwnProperty.call(args ?? {}, "content");
      const hasOld = Object.prototype.hasOwnProperty.call(args ?? {}, "old_text");
      const hasNew = Object.prototype.hasOwnProperty.call(args ?? {}, "new_text");

      if (hasContent && (hasOld || hasNew)) {
        throw new ToolError("Provide either `content` (full file write) or `old_text`/`new_text` (targeted edit), not both.");
      }

      if (hasContent) {
        if (typeof args.content !== "string") throw new ToolError("Invalid content: expected a string.");
        try {
          await fs.mkdir(path.dirname(absolutePath), { recursive: true });
          await fs.writeFile(absolutePath, args.content, "utf8");
        } catch (error) {
          throw new ToolError(`Could not write ${relPath}: ${error?.message ?? error}`);
        }
        const action = existingStats ? "Wrote" : "Created";
        return `${action} ${relPath} (${Buffer.byteLength(args.content, "utf8")} bytes).`;
      }

      if (hasOld || hasNew) {
        if (!hasOld || typeof args.old_text !== "string" || args.old_text.length === 0) {
          throw new ToolError("Invalid old_text: provide a non-empty string to search for.");
        }
        if (!hasNew || typeof args.new_text !== "string") {
          throw new ToolError("Invalid new_text: provide a string (may be empty) to replace old_text with.");
        }
        if (!existingStats) {
          throw new ToolError(`Cannot edit ${relPath}: file does not exist. Use \`content\` to create it.`);
        }
        let text;
        try {
          text = await fs.readFile(absolutePath, "utf8");
        } catch (error) {
          throw new ToolError(`Could not read ${relPath}: ${error?.message ?? error}`);
        }

        const occurrences = countOccurrences(text, args.old_text);
        if (occurrences === 0) {
          throw new ToolError(`old_text was not found in ${relPath}. Read the file and use an exact substring.`);
        }
        if (occurrences > 1 && args.replace_all !== true) {
          throw new ToolError(
            `old_text matches ${occurrences} locations in ${relPath}. Provide more surrounding context or set replace_all to true.`,
          );
        }
        const replacementCount = args.replace_all === true ? occurrences : 1;
        const updated =
          args.replace_all === true
            ? text.split(args.old_text).join(args.new_text)
            : replaceFirst(text, args.old_text, args.new_text);
        try {
          await fs.writeFile(absolutePath, updated, "utf8");
        } catch (error) {
          throw new ToolError(`Could not write ${relPath}: ${error?.message ?? error}`);
        }
        return `Edited ${relPath} (${replacementCount} replacement${replacementCount === 1 ? "" : "s"}).`;
      }

      throw new ToolError("Nothing to do: provide `content` to write the file, or `old_text` and `new_text` to edit it.");
    },
  };
}

function countOccurrences(haystack, needle) {
  let count = 0;
  let index = 0;
  while (true) {
    const found = haystack.indexOf(needle, index);
    if (found === -1) return count;
    count += 1;
    index = found + needle.length;
  }
}

function replaceFirst(haystack, needle, replacement) {
  const index = haystack.indexOf(needle);
  return haystack.slice(0, index) + replacement + haystack.slice(index + needle.length);
}
