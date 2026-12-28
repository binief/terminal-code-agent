import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { ToolError } from "../errors.js";
import { coveredReadMessage, fileVersionKey, formatRanges } from "../read-coverage.js";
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
export function formatReadOutput(contentLines, { firstLineNo, totalLines, maxChars }) {
  const fullBody = contentLines.join("\n");
  if (!Number.isFinite(maxChars) || fullBody.length <= maxChars) {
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
  const clippedMarker = `\n\n[read_file: line ${lineNo} of ${totalLines} is ${line.length} chars and was clipped; use offset=${lineNo} and limit=1 to read it in full${lineNo < totalLines ? `; then continue with offset=${lineNo + 1}` : ""}]`;
  const room = Math.max(0, maxChars - clippedMarker.length);
  return {
    text: line.slice(0, room) + clippedMarker,
    truncated: true,
    clipped: true,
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
      "Read a text file inside the workspace. This is the ONLY way to read files (never cat, type, head, tail, sed -n, " +
      "Get-Content, or python -c print(open(...).read()) through execute_command). Omit offset and limit to read the " +
      "whole file in one call; that is the normal way to inspect a file. Pass offset and limit to get exactly that line " +
      "range, verbatim and never truncated — use it with line numbers from search results or earlier reads, e.g. to get " +
      "the exact text of a function before editing it. Read each file or range once and work from what is already in the " +
      "conversation; do not page through a file in slices or re-read ranges you have seen. A read without limit that is " +
      "too large for one call ends with a marker stating which lines were shown and the exact `offset` to pass next; " +
      "always continue from that offset, never from a guessed one, and never request overlapping ranges. A range whose lines " +
      "were already returned in this conversation is refused (they are still in your context); a partly overlapping range returns only the new lines.",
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
          description:
            "Optional maximum number of lines to return. With offset, the lines offset..offset+limit-1 are returned exactly, without truncation. Omit to read through the end of the file.",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
    async execute(args, options = {}) {
      const absolutePath = resolveWorkspacePath(config.workspace, args?.path, "path");
      const { stats, text, allLines, endsWithNewline, totalLines } = await loadTextFile(absolutePath, args.path);
      // Run-wide coverage (which lines are already in the model's context),
      // supplied by the agent; absent when the tool is used standalone.
      const coverage = options?.coverage ?? null;
      const fileKey = fileVersionKey(absolutePath, stats);
      const relPath = relativeToWorkspace(config.workspace, absolutePath);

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
      let overlapNote = "";
      // Exact range with run-wide coverage: refuse what is fully in context
      // already, and omit the already-seen part of a partial overlap.
      let plan = null;
      if (coverage && limitRaw !== undefined) {
        const reqFirst = start + 1;
        const reqLast = Math.min(start + limitRaw, totalLines);
        plan = coverage.plan(fileKey, reqFirst, reqLast);
        if (plan.seen.length > 0 && coverage.takeEditRecovery(fileKey, reqFirst, reqLast)) {
          plan = null;
          overlapNote = "\n\n[One-time re-read after an exact-match edit failure; copy the exact text before retrying.]";
        }
        if (plan && plan.fresh.length === 0) {
          const refusals = coverage.refused(fileKey);
          throw new ToolError(coveredReadMessage({ relPath, first: reqFirst, last: reqLast, shown: plan.shown, refusals }) + coverage.editRecoveryHint(fileKey), {
            code: "repeat",
          });
        }
      }
      if (hasWindow && state.last && !coverage && !(state.last.clipped && limitRaw !== undefined)) {
        const reqFirst = start + 1;
        const reqLast = limitRaw !== undefined ? Math.min(start + limitRaw, totalLines) : totalLines;
        const { first, last, next, truncated } = state.last;
        if (reqFirst <= last && reqLast >= first && limitRaw !== undefined && !truncated) {
          // An explicit range overlapping an earlier *complete* window is a
          // deliberate re-read (e.g. checking lines before an edit): allowed,
          // with a reminder of what was already returned.
          overlapNote = `\n\n[note: lines ${Math.max(reqFirst, first)}-${Math.min(reqLast, last)} were already returned by the previous read_file call (lines ${first}-${last}); avoid re-reading ranges you have seen.]`;
        } else if (reqFirst <= last && reqLast >= first) {
          // Guessing an offset inside a truncated read's range (or re-paging
          // an open-ended read) duplicates lines: point at the exact offset.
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

      // An explicit line range is what the caller asked for: return it in
      // full. Only open-ended reads (whole file, or offset to the end) are
      // capped, with a marker giving the exact offset to continue from.
      const formatted = formatReadOutput(contentLines, {
        firstLineNo,
        totalLines,
        maxChars: limitRaw !== undefined ? Infinity : config.maxToolOutputChars,
      });
      const shownLines = Math.max(0, formatted.lines);
      const shownFirst = firstLineNo;
      const shownLast = firstLineNo + shownLines - 1;

      if (!hasWindow) {
        // A whole-file read satisfies the file; a follow-up windowed read is
        // not an overlap error (it may re-check a region). A truncated
        // whole-file read leaves a continuation point.
        state.last = formatted.truncated && formatted.nextOffset !== null
          ? { first: shownFirst, last: shownLast, next: formatted.nextOffset, truncated: true, clipped: formatted.clipped === true }
          : null;
      } else {
        state.last = shownLines > 0
          ? { first: shownFirst, last: shownLast, next: formatted.nextOffset, truncated: formatted.truncated, clipped: formatted.clipped === true }
          : null;
      }

      if (coverage) {
        if (plan && plan.seen.length > 0) {
          // Partial overlap: return only the lines not yet in context, with
          // the omitted parts marked in place.
          const pieces = [];
          const all = [...plan.fresh.map((r) => ({ r, fresh: true })), ...plan.seen.map((r) => ({ r, fresh: false }))].sort(
            (a, b) => a.r[0] - b.r[0],
          );
          for (const { r, fresh } of all) {
            if (fresh) {
              pieces.push(allLines.slice(r[0] - 1, r[1]).join("\n"));
              coverage.record({ fileKey, first: r[0], last: r[1], callId: options?.callId });
            } else {
              pieces.push(`[lines ${formatRanges([r])} omitted: already returned earlier in this conversation]`);
            }
          }
          return pieces.join("\n") + coverageNote(coverage.ranges(fileKey), all[0].r[0], all.at(-1).r[1]) + coverage.editRecoveryHint(fileKey);
        }
        if (shownLines > 0 && !formatted.clipped) coverage.record({ fileKey, first: shownFirst, last: shownLast, callId: options?.callId });
        const note = hasWindow && shownLines > 0 && !formatted.clipped ? coverageNote(coverage.ranges(fileKey), shownFirst, shownLast) : "";
        if (!formatted.truncated && !hasWindow) return text;
        return formatted.text + note + overlapNote;
      }

      // Preserve an exact trailing newline for untruncated whole-file reads.
      if (!formatted.truncated && !hasWindow) return text;
      return formatted.text + overlapNote;
    },
  };
}

/**
 * Trailing note listing what else of the file is already in context, so the
 * model has the coverage picture on every windowed read. Empty when nothing
 * beyond the lines just returned has been shown.
 */
export function coverageNote(allRanges, reqFirst, reqLast) {
  if (allRanges.length === 1 && allRanges[0][0] === reqFirst && allRanges[0][1] === reqLast) return "";
  return `\n\n[already in your context from earlier reads of this file: lines ${formatRanges(allRanges)}]`;
}

/**
 * Line-ending helpers. Models almost always produce "\n"; files on Windows
 * (or checked out with autocrlf) use "\r\n". Edits therefore match and write
 * in the *file's* existing convention, and new files use the convention
 * selected by `lineEndings` ("auto" = the OS default).
 */
export function detectLineEnding(text) {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/(?<!\r)\n/g) ?? []).length;
  const cr = (text.match(/\r(?!\n)/g) ?? []).length;
  if (crlf === 0 && lf === 0 && cr === 0) return null;
  if (crlf >= lf && crlf >= cr) return "\r\n";
  if (cr > lf) return "\r";
  return "\n";
}

export function normalizeLineEndings(text, eol) {
  const normalized = text.replace(/\r\n|\r|\n/g, "\n");
  return eol === "\n" ? normalized : normalized.split("\n").join(eol);
}

function configuredEol(config) {
  switch (config?.lineEndings) {
    case "lf":
      return "\n";
    case "crlf":
      return "\r\n";
    default:
      return os.EOL;
  }
}

function eolName(eol) {
  return eol === "\r\n" ? "CRLF" : eol === "\r" ? "CR" : "LF";
}

/** 1-based line number of a character offset. */
function lineNumberAt(text, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

/**
 * Find `needle` in `haystack` ignoring differences in whitespace (indentation,
 * tabs vs spaces, trailing spaces). Used only to explain a failed exact match.
 * @returns {number|null} 1-based line of the near match, or null.
 */
function findIgnoringWhitespace(haystack, needle) {
  const tokens = needle.split(/\s+/).filter((t) => t.length > 0);
  if (tokens.length === 0) return null;
  const pattern = tokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s*");
  const match = new RegExp(pattern).exec(haystack);
  return match ? lineNumberAt(haystack, match.index) : null;
}

export function createCreateOrEditFileTool({ config }) {
  return {
    name: "create_or_edit_file",
    parallelSafe: false,
    description:
      "Create a new file or edit an existing file inside the workspace. This is the ONLY way to write or change files " +
      "(never echo > file, tee, sed -i, Set-Content, Out-File, or python/node one-liners through execute_command). " +
      "Provide `content` to write the entire file (creating parent directories as needed), " +
      "or provide `old_text` and `new_text` to replace an exact occurrence of text in an existing file; prefer a targeted " +
      "old_text/new_text edit over rewriting a whole file, and copy old_text verbatim from a read_file result. " +
      "Keep old_text short but unique, including only the necessary surrounding lines; avoid large unchanged blocks. " +
      "Line endings are handled for you: old_text is matched regardless of LF/CRLF, and edits keep the file's existing " +
      "line-ending style; new files use the configured style (default: the operating system's). Indentation and other " +
      "whitespace must still match exactly.",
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
    async execute(args, options = {}) {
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
        // Overwrites keep the file's existing line endings; new files use the
        // configured convention (OS default unless lineEndings is set).
        let eol = configuredEol(config);
        if (existingStats) {
          try {
            eol = detectLineEnding(await fs.readFile(absolutePath, "utf8")) ?? eol;
          } catch {
            // Unreadable existing file: fall back to the configured convention.
          }
        }
        const content = normalizeLineEndings(args.content, eol);
        try {
          await fs.mkdir(path.dirname(absolutePath), { recursive: true });
          await fs.writeFile(absolutePath, content, "utf8");
        } catch (error) {
          throw new ToolError(`Could not write ${relPath}: ${error?.message ?? error}`);
        }
        const action = existingStats ? "Wrote" : "Created";
        const eolNote = content.includes(eol) && eol !== "\n" ? `, ${eolName(eol)} line endings` : "";
        return `${action} ${relPath} (${Buffer.byteLength(content, "utf8")} bytes${eolNote}).`;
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

        // Match in the file's own line-ending convention: a model-supplied
        // "\n" old_text must find "\r\n" text (and vice versa), and the
        // replacement is written in the same convention.
        const fileEol = detectLineEnding(text) ?? configuredEol(config);
        let oldText = args.old_text;
        let newText = args.new_text;
        let occurrences = countOccurrences(text, oldText);
        if (occurrences === 0 && /\r|\n/.test(oldText + text)) {
          const converted = normalizeLineEndings(oldText, fileEol);
          if (converted !== oldText && countOccurrences(text, converted) > 0) {
            oldText = converted;
            occurrences = countOccurrences(text, oldText);
          }
        }
        if (occurrences === 0) {
          const near = findIgnoringWhitespace(text, args.old_text);
          const eolHint = fileEol !== "\n" ? ` The file uses ${eolName(fileEol)} line endings (matched automatically).` : "";
          const coverage = options.coverage;
          const fileKey = fileVersionKey(absolutePath, existingStats);
          const offered = coverage?.offerEditRecovery(fileKey, near);
          const pendingRecovery = coverage && !offered ? coverage.editRecoveryHint(fileKey) : "";
          const recoveryHint = !coverage ? "" : offered
            ? " One previously seen window of at most 100 lines may be re-read once for this unchanged file" + (near === null ? "." : `; include line ${near}.`)
            : pendingRecovery || " A recovery re-read was already used for this unchanged file. Do not repeat failed edits; use the available text or ask for help.";
          throw new ToolError(
            (near === null
              ? `old_text was not found in ${relPath}. ${coverage && !offered ? "Use the exact text already available." : "Read the file and use an exact substring."}${eolHint}`
              : `old_text was not found in ${relPath}, but text that differs only in whitespace or indentation starts at line ${near}. ` +
                  `${coverage && !offered ? "Copy the available text exactly" : "Re-read that region and copy it exactly"} (tabs vs spaces, trailing spaces).${eolHint}`) + recoveryHint,
            { code: coverage && !offered ? "edit_mismatch_repeat" : "ERR_TOOL" },
          );
        }
        if (occurrences > 1 && args.replace_all !== true) {
          throw new ToolError(
            `old_text matches ${occurrences} locations in ${relPath}. Provide more surrounding context or set replace_all to true.`,
          );
        }
        if (/\r|\n/.test(newText)) newText = normalizeLineEndings(newText, fileEol);
        const replacementCount = args.replace_all === true ? occurrences : 1;
        const updated =
          args.replace_all === true ? text.split(oldText).join(newText) : replaceFirst(text, oldText, newText);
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
