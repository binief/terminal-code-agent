import { promises as fs } from "node:fs";
import path from "node:path";

import { ToolError } from "../errors.js";
import { relativeToWorkspace, resolveWorkspacePath } from "./paths.js";

const MAX_READ_BYTES = 2 * 1024 * 1024;

function isProbablyBinary(buffer) {
  const sampleLength = Math.min(buffer.length, 4096);
  for (let i = 0; i < sampleLength; i++) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

/**
 * Render the selected lines as text, truncating on line boundaries when they
 * exceed `maxChars`. A truncated result ends with a marker that states which
 * lines were shown and the exact `offset` to pass next, so reads can be
 * chained without gaps or overlap.
 */
function formatReadOutput(contentLines, { firstLineNo, totalLines, maxChars }) {
  const fullBody = contentLines.join("\n");
  if (fullBody.length <= maxChars) {
    const lastShown = firstLineNo + contentLines.length - 1;
    const nextOffset = contentLines.length > 0 && lastShown < totalLines ? lastShown + 1 : null;
    return { text: fullBody, truncated: false, lines: contentLines.length, nextOffset };
  }

  const nextHint = (lastLineNo) =>
    lastLineNo < totalLines ? `call read_file with offset=${lastLineNo + 1} to continue` : "end of file";
  const marker = (lastLineNo, extra = "") =>
    `\n\n[read_file output truncated${extra}: showing lines ${firstLineNo}-${lastLineNo} of ${totalLines}; ${nextHint(lastLineNo)}]`;

  let body = "";
  let shown = 0;
  for (let i = 0; i < contentLines.length; i++) {
    const candidate = (i > 0 ? "\n" : "") + contentLines[i];
    const lastLineNo = firstLineNo + i;
    if (body.length + candidate.length + marker(lastLineNo).length > maxChars) break;
    body += candidate;
    shown = i + 1;
  }

  if (shown > 0) {
    const lastLineNo = firstLineNo + shown - 1;
    return {
      text: body + marker(lastLineNo),
      truncated: true,
      lines: shown,
      nextOffset: lastLineNo < totalLines ? lastLineNo + 1 : null,
    };
  }

  // Even the first line plus the marker does not fit: clip the first line and say so.
  const lineNo = firstLineNo;
  const line = contentLines[0] ?? "";
  const clippedMarker = `\n\n[read_file: line ${lineNo} of ${totalLines} is ${line.length} chars and was clipped; ${nextHint(lineNo)}]`;
  const room = Math.max(0, maxChars - clippedMarker.length);
  return {
    text: line.slice(0, room) + clippedMarker,
    truncated: true,
    lines: 1,
    nextOffset: lineNo < totalLines ? lineNo + 1 : null,
  };
}

/**
 * Read a workspace text file with the same validation every read path uses
 * (existence, regular file, size cap, binary detection). Returns the text and
 * its line structure; `totalLines` excludes the phantom empty segment after a
 * trailing newline.
 *
 * @param {string} absolutePath
 * @param {string} displayPath Path as the caller gave it (for messages).
 */
export async function loadTextFile(absolutePath, displayPath) {
  let stats;
  try {
    stats = await fs.stat(absolutePath);
  } catch (error) {
    if (error?.code === "ENOENT") throw new ToolError(`File not found: ${displayPath}`);
    if (error?.code === "EACCES") throw new ToolError(`Permission denied reading file: ${displayPath}`);
    throw new ToolError(`Could not access file ${displayPath}: ${error?.message ?? error}`);
  }
  if (stats.isDirectory()) throw new ToolError(`Path is a directory, not a file: ${displayPath}`);
  if (!stats.isFile()) throw new ToolError(`Path is not a regular file: ${displayPath}`);
  if (stats.size > MAX_READ_BYTES) {
    throw new ToolError(
      `File is too large to read (${stats.size} bytes; maximum ${MAX_READ_BYTES}). Use search or read a smaller file.`,
    );
  }

  let buffer;
  try {
    buffer = await fs.readFile(absolutePath);
  } catch (error) {
    throw new ToolError(`Could not read file ${displayPath}: ${error?.message ?? error}`);
  }
  if (isProbablyBinary(buffer)) {
    throw new ToolError(`File appears to be binary and cannot be read as text: ${displayPath}`);
  }

  const text = buffer.toString("utf8");
  const allLines = text.split(/\r?\n/);
  const endsWithNewline = /\r?\n$/.test(text);
  const totalLines = text.length === 0 ? 0 : endsWithNewline ? allLines.length - 1 : allLines.length;
  return { stats, text, allLines, endsWithNewline, totalLines };
}

export function createReadFileTool({ config }) {
  // Per-file state for the current version of each file (keyed on mtime and
  // size). It records the range of lines the previous windowed read actually
  // returned, so an overlapping follow-up read is rejected with the exact
  // offset to continue from instead of silently duplicating lines.
  const fileState = new Map();

  function stateFor(absolutePath, stats) {
    const existing = fileState.get(absolutePath);
    if (existing && existing.mtimeMs === stats.mtimeMs && existing.size === stats.size) {
      return existing;
    }
    const fresh = { mtimeMs: stats.mtimeMs, size: stats.size, last: null };
    fileState.set(absolutePath, fresh);
    return fresh;
  }

  return {
    name: "read_file",
    parallelSafe: true,
    description:
      "Read a text file inside the workspace. Omit offset and limit to read the whole file in one call; that is " +
      "the normal way to inspect a file. Use offset/limit only to continue a file too large for one call: a " +
      "truncated result ends with a marker stating which lines were shown and the exact `offset` to pass next. " +
      "Always continue from that reported offset; never request overlapping ranges.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the file, relative to the workspace root or absolute inside it." },
        offset: {
          type: "integer",
          minimum: 1,
          description:
            "Optional 1-based line number to start from. Omit to read the whole file. When a previous read was truncated, pass the offset reported by its marker.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          description: "Optional maximum number of lines to return. Omit to read through the end of the file.",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
    async execute(args) {
      const absolutePath = resolveWorkspacePath(config.workspace, args?.path, "path");
      const { stats, text, allLines, endsWithNewline, totalLines } = await loadTextFile(absolutePath, args.path);

      const offsetRaw = args?.offset;
      const limitRaw = args?.limit;
      if (offsetRaw !== undefined && (!Number.isInteger(offsetRaw) || offsetRaw < 1)) {
        throw new ToolError("Invalid offset: expected a positive integer (1-based line number).");
      }
      if (limitRaw !== undefined && (!Number.isInteger(limitRaw) || limitRaw < 1)) {
        throw new ToolError("Invalid limit: expected a positive integer.");
      }

      const hasWindow = offsetRaw !== undefined || limitRaw !== undefined;
      const start = (offsetRaw ?? 1) - 1;
      if (offsetRaw !== undefined && start >= totalLines) {
        throw new ToolError(
          totalLines === 0
            ? `offset ${offsetRaw} is past the end of file: ${args.path} is empty.`
            : `offset ${offsetRaw} is past the end of file: ${args.path} has ${totalLines} line${totalLines === 1 ? "" : "s"}.`,
        );
      }

      const state = stateFor(absolutePath, stats);
      if (hasWindow && state.last) {
        const reqFirst = start + 1;
        const reqLast = limitRaw !== undefined ? Math.min(start + limitRaw, totalLines) : totalLines;
        const { first, last, next } = state.last;
        if (reqFirst <= last && reqLast >= first) {
          const continueHint =
            next === null
              ? `The file has ${totalLines} line${totalLines === 1 ? "" : "s"}; omit offset and limit to read the whole file again.`
              : next > totalLines
                ? `The file has ${totalLines} line${totalLines === 1 ? "" : "s"}; omit offset and limit to read the whole file.`
                : `Continue with offset=${next}, or omit offset and limit to read the whole file.`;
          throw new ToolError(
            `Overlapping read of ${args.path}: lines ${reqFirst}-${reqLast} overlap lines ${first}-${last}, which ` +
              `the previous read_file call already returned. ${continueHint}`,
          );
        }
      }

      let contentLines;
      let firstLineNo;
      if (!hasWindow) {
        // Whole-file read: the entire file when it fits, otherwise a prefix
        // that ends with the exact offset for the next call.
        contentLines = allLines.slice(0, totalLines);
        firstLineNo = 1;
      } else {
        const end = limitRaw !== undefined ? start + limitRaw : allLines.length;
        const selectedRaw = allLines.slice(start, end);
        // A final newline leaves a trailing empty segment; it is not a line of its own.
        const phantom = endsWithNewline && start + selectedRaw.length === allLines.length ? 1 : 0;
        contentLines = selectedRaw.slice(0, selectedRaw.length - phantom);
        firstLineNo = start + 1;
      }

      const formatted = formatReadOutput(contentLines, {
        firstLineNo,
        totalLines,
        maxChars: config.maxToolOutputChars,
      });
      const shownLines = Math.max(0, formatted.lines);
      const shownFirst = firstLineNo;
      const shownLast = firstLineNo + shownLines - 1;

      if (!hasWindow) {
        // A whole-file read satisfies the file; a follow-up windowed read is
        // not an overlap error (it may re-check a region). A truncated
        // whole-file read leaves a continuation point.
        state.last = formatted.truncated && formatted.nextOffset !== null
          ? { first: shownFirst, last: shownLast, next: formatted.nextOffset }
          : null;
      } else {
        state.last = shownLines > 0 ? { first: shownFirst, last: shownLast, next: formatted.nextOffset } : null;
      }

      // Preserve an exact trailing newline for untruncated whole-file reads.
      if (!formatted.truncated && !hasWindow) return text;
      return formatted.text;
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
