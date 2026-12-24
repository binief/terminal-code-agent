import { ToolError } from "../errors.js";
import { estimateTokens, CHARS_PER_TOKEN } from "../context.js";
import { coverageNote, formatReadOutput, loadTextFile } from "./file-tools.js";
import { coveredReadMessage, fileVersionKey, formatRanges } from "../read-coverage.js";
import { relativeToWorkspace, resolveWorkspacePath, truncateOutput } from "./paths.js";

const MAX_PATHS = 8;
// Tokens kept free in a reader subagent's context for its answer and for
// request framing, on top of the instructions and the prompt itself.
const READER_REPLY_RESERVE_TOKENS = 1024;
const READER_OVERHEAD_TOKENS = 64;

/**
 * Prompt given to a reader subagent together with the (line-numbered) file
 * content. `{path}` is the workspace-relative path, `{range}` is empty or
 * " (lines a-b of N)" for a chunk of a large file, and `{purpose}` is the
 * requesting agent's stated purpose. Overridable via `subagent.readPrompt`.
 */
export const DEFAULT_READ_PROMPT =
  "You are reading the file {path}{range} on behalf of another agent that will not see the file itself. " +
  "Report only what is relevant to this request and nothing else:\n\n{purpose}\n\n" +
  "Rules: be specific and concise. Cite line numbers (each line below starts with its line number followed by a colon; " +
  "that prefix is not part of the file). Quote code verbatim, without the line-number prefix, whenever the request asks for " +
  "exact text or the other agent will need it to make an edit. Do not describe unrelated parts of the file. " +
  'If nothing in this content is relevant, reply exactly: No relevant content.\n\nFile content:\n';

function renderPrompt(template, { path, range, purpose }) {
  return template.replace(/\{path\}/g, path).replace(/\{range\}/g, range).replace(/\{purpose\}/g, purpose);
}

function numberLines(lines, firstLineNo) {
  return lines.map((line, i) => `${firstLineNo + i}: ${line}`);
}

/**
 * Split a file's lines into chunks whose numbered text fits `maxChunkBytes`.
 * Chunks never overlap and together cover every line exactly once.
 * @returns {Array<{ first: number, last: number, lines: string[] }>}
 */
export function chunkLines(lines, maxChunkBytes) {
  const chunks = [];
  let current = [];
  let currentBytes = 0;
  let first = 1;
  for (let i = 0; i < lines.length; i++) {
    const numbered = `${i + 1}: ${lines[i]}`;
    const bytes = Buffer.byteLength(numbered, "utf8") + 1;
    if (current.length > 0 && currentBytes + bytes > maxChunkBytes) {
      chunks.push({ first, last: i, lines: current });
      current = [];
      currentBytes = 0;
      first = i + 1;
    }
    current.push(lines[i]);
    currentBytes += bytes;
  }
  if (current.length > 0 || chunks.length === 0) {
    chunks.push({ first, last: lines.length, lines: current });
  }
  return chunks;
}

function normalizePaths(args) {
  const hasPath = args?.path !== undefined;
  const hasPaths = args?.paths !== undefined;
  if (hasPath && hasPaths) {
    throw new ToolError("Provide either `path` (one file) or `paths` (several files), not both.");
  }
  let list;
  if (hasPaths) {
    if (!Array.isArray(args.paths) || args.paths.length === 0) {
      throw new ToolError("Invalid paths: expected a non-empty array of file paths.");
    }
    if (args.paths.length > MAX_PATHS) {
      throw new ToolError(`Too many paths: ${args.paths.length} given, maximum ${MAX_PATHS} per read_file call.`);
    }
    list = args.paths;
  } else {
    list = [args?.path];
  }
  const paths = list.map((p, i) => {
    if (typeof p !== "string" || p.trim().length === 0) {
      throw new ToolError(hasPaths ? `Invalid paths[${i}]: expected a non-empty file path.` : "Invalid path: expected a non-empty file path.");
    }
    return p.trim();
  });
  return { paths, multiple: hasPaths };
}

/**
 * `read_file` as used by the top-level agent when `subagent.delegateReads`
 * is on: every read happens in a reader subagent that sees the whole file
 * (chunked when it does not fit the subagent context) and returns only the
 * details relevant to the caller's stated `purpose`. The caller never
 * receives raw file content, so large files cost the main context only
 * their report.
 *
 * Duplicate work is avoided at two levels: file content is cached per file
 * version (mtime + size) so one disk read serves several purposes, and a
 * repeat request for the same unchanged file with the same purpose is
 * rejected with a pointer to the earlier result instead of being re-run.
 *
 * @param {{
 *   config: object,
 *   readWithSubagent: (spec: {
 *     path: string, purpose: string, prompt: string,
 *     firstLine: number, lastLine: number, totalLines: number,
 *     index: number, total: number, signal?: AbortSignal,
 *   }) => Promise<string>,
 * }} options
 */
export function createDelegatedReadFileTool({ config, readWithSubagent, reportCache = null }) {
  const files = new Map(); // absolutePath -> { mtimeMs, size, totalLines, lines, text }
  const reports = new Map(); // absolutePath -> Map(purpose -> { mtimeMs, size, report })
  const inflight = new Map(); // `${absolutePath}\0${purpose}` -> Promise (dedups concurrent identical reads)
  const template = config.subagent?.readPrompt ?? DEFAULT_READ_PROMPT;

  async function loadCached(absolutePath, displayPath) {
    const loaded = await loadTextFile(absolutePath, displayPath);
    const cached = files.get(absolutePath);
    if (cached && cached.mtimeMs === loaded.stats.mtimeMs && cached.size === loaded.stats.size) {
      return cached;
    }
    const entry = {
      mtimeMs: loaded.stats.mtimeMs,
      size: loaded.stats.size,
      totalLines: loaded.totalLines,
      lines: loaded.allLines.slice(0, loaded.totalLines),
      text: loaded.text,
    };
    files.set(absolutePath, entry);
    return entry;
  }

  function chunkBudgetBytes(relPath, purpose) {
    const contextLimit = config.subagent?.contextLimit ?? config.contextLimit;
    const instructions = config.subagent?.instructionsText ?? config.instructionsText ?? "";
    const promptTokens = estimateTokens(renderPrompt(template, { path: relPath, range: " (lines 00000-00000 of 00000)", purpose }));
    const budgetTokens =
      contextLimit - estimateTokens(instructions) - promptTokens - READER_REPLY_RESERVE_TOKENS - READER_OVERHEAD_TOKENS;
    if (budgetTokens < 64) {
      throw new ToolError(
        `subagent.contextLimit (${contextLimit} tokens) leaves no room for file content after the instructions and read prompt; increase it.`,
      );
    }
    return budgetTokens * CHARS_PER_TOKEN;
  }

  async function readOne(rawPath, purpose, signal) {
    const absolutePath = resolveWorkspacePath(config.workspace, rawPath, "path");
    const key = `${absolutePath}\0${purpose}`;
    // An identical read already running (e.g. two calls in one parallel
    // batch) is awaited rather than duplicated; the follow-up then hits the
    // duplicate check below instead of spending a second reader subagent.
    while (inflight.has(key)) {
      await inflight.get(key).catch(() => {});
    }
    const promise = readOneNow(absolutePath, rawPath, purpose, signal);
    inflight.set(key, promise);
    try {
      return await promise;
    } finally {
      if (inflight.get(key) === promise) inflight.delete(key);
    }
  }

  async function readOneNow(absolutePath, rawPath, purpose, signal) {
    const relPath = relativeToWorkspace(config.workspace, absolutePath);
    const file = await loadCached(absolutePath, rawPath);

    const previous = reports.get(absolutePath)?.get(purpose);
    if (previous && previous.mtimeMs === file.mtimeMs && previous.size === file.size) {
      throw new ToolError(
        `Duplicate read of ${relPath}: the file is unchanged and was already read for this exact purpose; ` +
          "reuse that earlier result. Ask with a different purpose if you need other details from the file.",
      );
    }

    if (file.totalLines === 0) {
      return { relPath, totalLines: 0, report: `${relPath} is empty (0 lines).` };
    }

    // A report from an earlier session for this exact file content and
    // purpose is served without a reader subagent.
    const version = { relPath, purpose, size: file.size, mtimeMs: file.mtimeMs, text: file.text };
    const cached = reportCache ? await reportCache.get(version) : null;
    if (cached) {
      if (!reports.has(absolutePath)) reports.set(absolutePath, new Map());
      reports.get(absolutePath).set(purpose, { mtimeMs: file.mtimeMs, size: file.size, report: cached.report });
      const when = new Date(cached.createdAt).toISOString().slice(0, 10);
      return {
        relPath,
        totalLines: file.totalLines,
        report: `[cached report from ${when}: ${relPath} is unchanged since it was read for this purpose in an earlier session]\n${cached.report}`,
        cached: true,
      };
    }
    // Purposes other sessions already answered for this exact content (ones
    // from this session are in the model's context already).
    const otherPurposes = reportCache
      ? (await reportCache.purposesFor(version)).filter((p) => !reports.get(absolutePath)?.has(p))
      : [];

    const chunks = chunkLines(file.lines, chunkBudgetBytes(relPath, purpose));
    const total = chunks.length;
    const parts = await Promise.all(
      chunks.map((chunk, i) => {
        const range = total > 1 ? ` (lines ${chunk.first}-${chunk.last} of ${file.totalLines})` : "";
        const prompt =
          renderPrompt(template, { path: relPath, range, purpose }) + numberLines(chunk.lines, chunk.first).join("\n");
        return readWithSubagent({
          path: relPath,
          purpose,
          prompt,
          firstLine: chunk.first,
          lastLine: chunk.last,
          totalLines: file.totalLines,
          index: i + 1,
          total,
          signal,
        });
      }),
    );

    const maxReportChars = config.subagent?.maxReportChars ?? config.maxToolOutputChars;
    let report;
    if (total === 1) {
      report = (parts[0] ?? "").trim() || "(reader subagent returned no output)";
    } else {
      report = parts
        .map((part, i) => `### lines ${chunks[i].first}-${chunks[i].last}\n${(part ?? "").trim() || "(no output)"}`)
        .join("\n\n");
    }
    report = truncateOutput(report, maxReportChars).text;

    if (!reports.has(absolutePath)) reports.set(absolutePath, new Map());
    reports.get(absolutePath).set(purpose, { mtimeMs: file.mtimeMs, size: file.size, report });
    if (reportCache) await reportCache.set({ ...version, report });
    if (otherPurposes.length > 0) {
      const shown = otherPurposes.slice(0, 3).map((p) => JSON.stringify(p));
      report = `(this unchanged file also has cached reports from earlier sessions for: ${shown.join(", ")}${otherPurposes.length > 3 ? `, +${otherPurposes.length - 3} more` : ""} — ask with one of those purposes verbatim to get it instantly)\n${report}`;
    }
    return { relPath, totalLines: file.totalLines, report };
  }

  /**
   * Exact line range, read directly (no subagent): the caller said precisely
   * which lines it needs, so it gets them verbatim and untruncated. Only an
   * open-ended range (offset without limit) is capped with a continue marker.
   */
  async function readRange(rawPath, offsetRaw, limitRaw, { coverage = null, callId } = {}) {
    if (offsetRaw !== undefined && (!Number.isInteger(offsetRaw) || offsetRaw < 1)) {
      throw new ToolError("Invalid offset: expected a positive integer (1-based line number).");
    }
    if (limitRaw !== undefined && (!Number.isInteger(limitRaw) || limitRaw < 1)) {
      throw new ToolError("Invalid limit: expected a positive integer.");
    }
    const absolutePath = resolveWorkspacePath(config.workspace, rawPath, "path");
    const relPath = relativeToWorkspace(config.workspace, absolutePath);
    const file = await loadCached(absolutePath, rawPath);
    const start = (offsetRaw ?? 1) - 1;
    if (start >= file.totalLines) {
      throw new ToolError(
        file.totalLines === 0
          ? `offset ${offsetRaw} is past the end of file: ${relPath} is empty.`
          : `offset ${offsetRaw} is past the end of file: ${relPath} has ${file.totalLines} line${file.totalLines === 1 ? "" : "s"}.`,
      );
    }
    const end = limitRaw !== undefined ? Math.min(start + limitRaw, file.totalLines) : file.totalLines;
    const fileKey = fileVersionKey(absolutePath, file);
    const header = (a, b) => `${relPath}: lines ${a}-${b} of ${file.totalLines}`;

    if (coverage && limitRaw !== undefined) {
      // Exact range: refuse what the model already has, omit the seen part
      // of a partial overlap, and show the coverage picture.
      const plan = coverage.plan(fileKey, start + 1, end);
      if (plan.seen.length > 0 && coverage.takeEditRecovery(fileKey, start + 1, end)) {
        coverage.record({ fileKey, first: start + 1, last: end, callId });
        return `${header(start + 1, end)}\n${file.lines.slice(start, end).join("\n")}\n\n[One-time re-read after an exact-match edit failure; copy the exact text before retrying.]`;
      }
      if (plan.fresh.length === 0) {
        const refusals = coverage.refused(fileKey);
        throw new ToolError(coveredReadMessage({ relPath, first: start + 1, last: end, shown: plan.shown, refusals }) + coverage.editRecoveryHint(fileKey), {
          code: "repeat",
        });
      }
      const pieces = [];
      const all = [...plan.fresh.map((r) => ({ r, fresh: true })), ...plan.seen.map((r) => ({ r, fresh: false }))].sort(
        (a, b) => a.r[0] - b.r[0],
      );
      for (const { r, fresh } of all) {
        if (fresh) {
          pieces.push(`${header(r[0], r[1])}\n${file.lines.slice(r[0] - 1, r[1]).join("\n")}`);
          coverage.record({ fileKey, first: r[0], last: r[1], callId });
        } else {
          pieces.push(`[lines ${formatRanges([r])} omitted: already returned earlier in this conversation]`);
        }
      }
      return pieces.join("\n") + coverageNote(coverage.ranges(fileKey), start + 1, end) + coverage.editRecoveryHint(fileKey);
    }

    const lines = file.lines.slice(start, end);
    const formatted = formatReadOutput(lines, {
      firstLineNo: start + 1,
      totalLines: file.totalLines,
      maxChars: limitRaw !== undefined ? Infinity : config.maxToolOutputChars,
    });
    const last = start + formatted.lines;
    let note = "";
    if (coverage && formatted.lines > 0 && !formatted.clipped) {
      coverage.record({ fileKey, first: start + 1, last, callId });
      note = coverageNote(coverage.ranges(fileKey), start + 1, last);
    }
    return `${header(start + 1, last)}\n${formatted.text}${note}`;
  }

  return {
    name: "read_file",
    parallelSafe: true,
    delegated: true,
    description:
      "Read text files inside the workspace. This is the ONLY way to read files (never cat, type, head, tail, sed -n, " +
      "Get-Content, or python -c print(open(...).read()) through execute_command). Two modes. (1) With `offset` and `limit`: " +
      "returns exactly those lines of one file, verbatim and never truncated — use this for the specific lines you need " +
      "(e.g. a function before editing it; line numbers come from search results or earlier reports). (2) With a `purpose`: " +
      "a reader subagent reads the whole file (however large) and returns ONLY the details relevant to that purpose, with " +
      "line numbers, so the file does not enter your context. State the purpose precisely: a question to answer, the symbols " +
      "or sections to extract, or \"the exact text of X verbatim\" when you intend to edit it, so old_text matches. " +
      "Pass `paths` to read several files for the same purpose in parallel. Each file is read once per purpose: never ask " +
      "for the same file with the same purpose twice — reuse the earlier result — and do not re-read line ranges you have seen: " +
      "a range already returned in this conversation is refused (it is still in your context), and a partly overlapping range returns only the new lines.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the file, relative to the workspace root or absolute inside it." },
        offset: {
          type: "integer",
          minimum: 1,
          description: "1-based first line to return. With `limit`, the exact range is returned verbatim (no subagent, no truncation).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          description: "Number of lines to return starting at `offset`. Omit to read from `offset` to the end of the file.",
        },
        paths: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: MAX_PATHS,
          description: `Several files (1-${MAX_PATHS}) to read for the same purpose, in parallel.`,
        },
        purpose: {
          type: "string",
          description:
            "What you need from the file(s): a question to answer, the symbols/sections to extract, or the exact text to quote verbatim. Required unless offset/limit are given.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    async execute(args, options = {}) {
      const purpose = typeof args?.purpose === "string" ? args.purpose.trim() : "";
      const hasRange = args?.offset !== undefined || args?.limit !== undefined;
      if (hasRange) {
        if (args?.paths !== undefined) throw new ToolError("offset/limit read one file: pass `path`, not `paths`.");
        const { paths } = normalizePaths(args);
        return readRange(paths[0], args.offset, args.limit, { coverage: options.coverage ?? null, callId: options.callId });
      }
      if (purpose.length === 0) {
        throw new ToolError(
          "Invalid purpose: say what you need from the file (a question, the symbols to extract, or the exact text to quote), " +
            "or pass offset and limit to get an exact line range.",
        );
      }
      const { paths, multiple } = normalizePaths(args);
      const unique = [...new Set(paths)];

      if (!multiple) {
        const { report } = await readOne(unique[0], purpose, options.signal);
        return report;
      }

      const outcomes = await Promise.all(
        unique.map((p) =>
          readOne(p, purpose, options.signal).then(
            (result) => ({ ok: true, ...result }),
            (error) => ({ ok: false, relPath: p, error: error?.message ?? String(error) }),
          ),
        ),
      );
      const sections = outcomes.map((outcome) =>
        outcome.ok
          ? `## ${outcome.relPath} (${outcome.totalLines} lines)\n${outcome.report}`
          : `## ${outcome.relPath} (failed)\n${outcome.error}`,
      );
      return truncateOutput(sections.join("\n\n"), config.maxToolOutputChars).text;
    },
  };
}
