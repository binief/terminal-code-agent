/**
 * Loop guard: spots two kinds of wasted tool calls while a run is in
 * progress and appends a short, factual note to the tool result so the model
 * can correct course on its next step. Nothing is ever blocked or altered —
 * the notes are advisory and sit after the real output.
 *
 *   1. Identical repeats: the same tool called with the same arguments
 *      producing the same output again (a classic stuck loop).
 *   2. Reading files through the shell: `cat`, `sed -n`, `head`, `type`,
 *      `Get-Content`, `python -c "print(open(f).read()[a:b])"`… instead of
 *      `read_file`. Such reads bypass read_file's line addressing, overlap
 *      tracking and dedup, which is how an agent ends up re-reading the same
 *      region of a file over and over in slightly different slices.
 *
 * The ledger also owns the run's read coverage (src/read-coverage.js), which
 * the read_file tools use to refuse ranges already in context, and it counts
 * the streak of consecutive *unproductive* calls — repeats and refused
 * re-reads — so the agent can stop a run that is only looping
 * (`loopGuard.maxUnproductiveCalls`).
 */
import { createReadCoverage } from "./read-coverage.js";
import { summarizeToolCall } from "./format.js";

// Warn on the second consecutive identical call with the same result.
export const IDENTICAL_CALL_THRESHOLD = 1;
// Shell reads of the same file before the hint becomes an explicit warning.
export const SHELL_READ_WARN_THRESHOLD = 3;

const FILE_TOKEN = String.raw`(?:"[^"]+"|'[^']+'|[^\s;&|<>"']+)`;
const SHELL_READERS = String.raw`(?:cat|bat|tac|nl|head|tail|more|less|type|sed|strings)`;
const POWERSHELL_READERS = String.raw`(?:Get-Content|gc)`;

function unquote(token) {
  return token.replace(/^["']|["']$/g, "");
}

function looksLikeSourceFile(token) {
  const name = unquote(token);
  if (!name || name.startsWith("-")) return false;
  if (/^(\/dev\/|https?:)/i.test(name)) return false;
  return /[./\\]/.test(name) || /\.[A-Za-z0-9]{1,8}$/.test(name);
}

/**
 * Detect a shell command whose only job is to print file contents.
 *
 * @param {string} command
 * @returns {{ paths: string[], via: string } | null} the files it reads and
 *   how ("cat", "sed", "python", "powershell"), or null when the command does
 *   anything else (runs tests, writes, pipes into another program, …).
 */
export function detectShellFileRead(command) {
  if (typeof command !== "string") return null;
  const text = command.trim();
  if (text.length === 0) return null;

  // Python one-liners: python -c "...open('x.py', encoding=...).read()[a:b]..."
  const py = /^(?:python3?|py)\s+-c\s+(["'])([\s\S]*)\1\s*$/.exec(text);
  if (py) {
    const code = py[2];
    const reads = /\.(?:read|readlines|readline)\s*\(/.test(code) || /\bfor\s+\w+\s+in\s+open\(/.test(code);
    const prints = /\bprint\s*\(/.test(code) || /sys\.stdout\.write/.test(code);
    const writes = /open\([^)]*['"][wax]b?['"]/.test(code) || /\.write\s*\(/.test(code) && !/sys\.stdout\.write/.test(code);
    if (!reads || !prints || writes) return null;
    const paths = [];
    for (const match of code.matchAll(/open\(\s*(?:r|u)?(["'])([^"']+)\1/g)) paths.push(match[2]);
    if (paths.length === 0) return null;
    return { paths: [...new Set(paths)], via: "python" };
  }

  // PowerShell: Get-Content x.py | Select-Object -First 50 / gc x.py
  const ps = new RegExp(String.raw`^${POWERSHELL_READERS}\s+(?:-Path\s+)?(${FILE_TOKEN})(?:\s+-\w+\s+\S+)*(?:\s*\|\s*Select-Object\b[^|]*)?\s*$`, "i").exec(text);
  if (ps && looksLikeSourceFile(ps[1])) return { paths: [unquote(ps[1])], via: "powershell" };

  // One or more POSIX readers chained with ";" or "&&" (cat a.py; cat b.py),
  // each possibly piped into a pager/line-numberer (| nl, | head -50).
  const segments = text.split(/\s*(?:;|&&)\s*/);
  const paths = [];
  let via = null;
  for (const segment of segments) {
    if (segment.length === 0) continue;
    const stages = segment.split(/\s*\|\s*/);
    const first = stages[0];
    const rest = stages.slice(1);
    // Later stages may only be viewers/line-numberers, not transformations
    // that compute something (grep, wc, sort…) — those are not "reads".
    if (!rest.every((stage) => /^(?:nl|cat\s*-n|head|tail|less|more)\b/.test(stage))) return null;
    const match = new RegExp(String.raw`^${SHELL_READERS}\b(.*)$`).exec(first);
    if (!match) return null;
    const reader = first.split(/\s+/)[0];
    const args = match[1].trim();
    if (reader === "sed" && !/^-n\s+(["']?)\d+(?:,\d+|,\$)?p\1\s+/.test(args) && !/^-n\s+(["']?)\d+(?:,\d+|,\$)?p\1$/.test(args)) return null;
    const tokens = args.match(new RegExp(FILE_TOKEN, "g")) ?? [];
    const files = tokens.filter((token, i) => {
      if (!looksLikeSourceFile(token)) return false;
      // Skip option values such as `-n 20` and sed/awk scripts.
      const prev = tokens[i - 1];
      if (prev && /^-[a-zA-Z]$/.test(prev) && /^\d+$/.test(unquote(token))) return false;
      if (/^["'].*p["']$/.test(token)) return false;
      return true;
    });
    if (files.length === 0) return null;
    for (const file of files) paths.push(unquote(file));
    via = via ?? reader;
  }
  if (paths.length === 0) return null;
  return { paths: [...new Set(paths)], via };
}

function canonicalArguments(args) {
  const sort = (value) => {
    if (Array.isArray(value)) return value.map(sort);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, sort(value[key])]),
      );
    }
    return value;
  };
  try {
    return JSON.stringify(sort(args ?? {}));
  } catch {
    return String(args);
  }
}

/**
 * Per-run ledger of tool calls. `record()` returns the notes to append to
 * the tool's output (empty when the call looks fine).
 *
 * @param {{ delegatedReads?: boolean, coverage?: object }} [options]
 *   `delegatedReads`: whether `read_file` is the delegated (purpose-based)
 *   variant — only changes the wording of the hint. `coverage`: an existing
 *   read-coverage ledger to continue (the agent keeps one per session so
 *   repeats across prompts are caught too); a fresh one by default.
 */
export function createCallLedger({ delegatedReads = false, coverage = createReadCoverage() } = {}) {
  const calls = new Map(); // name + canonical args -> { count, lastOutput, sameOutput }
  const shellReads = new Map(); // normalized path -> count
  // Search results are safe to compare across intervening searches and reads,
  // but not across workspace mutations or context trimming.
  const searches = new Map(); // canonical arguments -> { output, callId }
  let unproductiveStreak = 0;
  let lastKey = null;
  let lastUnproductive = null; // { name, summary, reason }

  const readFileHint = delegatedReads
    ? "read_file with `path`, `offset` and `limit` returns exactly those lines verbatim and untruncated (no `purpose` needed), " +
      "or with a `purpose` returns a focused report of the whole file."
    : "read_file with `path`, `offset` and `limit` returns exactly those lines verbatim and untruncated.";

  return {
    /**
     * @param {{ name: string, arguments: object, ok: boolean, output: string }} call
     * @returns {string[]} notes (each a bracketed one-liner)
     */
    record({ name, arguments: args, ok, output, code, parallel = false, callId = null }) {
      const notes = [];

      const key = `${name}\u0000${canonicalArguments(args)}`;
      // Commands and mutation tools may change the workspace even on failure.
      // A repeated exact-match failure is known to happen before any write;
      // preserving search evidence here detects edit/search cycles.
      const knownNoWrite = name === "create_or_edit_file" && !ok && code === "edit_mismatch_repeat";
      if (!knownNoWrite && ["execute_command", "create_or_edit_file", "delete_path", "manage_process"].includes(name)) searches.clear();
      const repeatedSearch = name === "search" && ok && searches.get(key)?.output === output;
      if (name === "search") {
        if (ok) searches.set(key, { output, callId });
        else searches.delete(key);
      }
      const entry = calls.get(key) ?? { count: 0, lastOutput: null, sameOutput: 0 };
      entry.count += 1;
      if (!parallel && lastKey === key && entry.lastOutput !== null && entry.lastOutput === output) entry.sameOutput += 1;
      else entry.sameOutput = 0;
      entry.lastOutput = output;
      calls.set(key, entry);
      lastKey = parallel ? null : key;

      // Unproductive = repeated work: identical calls/results, refused reads,
      // or repeated failed exact-match edits on the same unchanged file.
      const repeatedCall = entry.sameOutput >= 1;
      const refusedRepeat = !ok && (code === "repeat" || /^Error: Duplicate read of /.test(output ?? ""));
      const repeatedEditMismatch = !ok && code === "edit_mismatch_repeat";
      const repeatedRead = name === "read_file" && ok && (output ?? "").endsWith("[read_file: requested lines were returned earlier; reassess if repeated reads are not helping.]");
      if (repeatedCall || repeatedSearch || refusedRepeat || repeatedEditMismatch || repeatedRead) {
        unproductiveStreak += 1;
        lastUnproductive = {
          name,
          summary: summarizeToolCall(name, args),
          reason: refusedRepeat ? "refused: already in context" : repeatedEditMismatch ? "repeated edit mismatch" : repeatedRead ? "repeated read" : repeatedCall ? "identical call and result" : "repeated search with unchanged result",
        };
      } else if (ok) {
        // A productive call resets the streak, but a failed one does not:
        // retrying after errors is legitimate behavior, and only counting
        // failures would stop runs that merely hit a few tool errors.
        unproductiveStreak = 0;
        lastUnproductive = null;
      }

      if (entry.sameOutput >= IDENTICAL_CALL_THRESHOLD) {
        notes.push(
          `[loop guard: this is call #${entry.count} of ${name} with identical arguments in this run, and the result is identical to the previous ${entry.sameOutput} — ` +
            "the result has not changed. Reassess before retrying; use the output you already have or take a different action.]",
        );
      }

      if (repeatedSearch && !repeatedCall) {
        notes.push("[loop guard: this search already returned the same result earlier. Reassess and use the evidence already found rather than cycling through searches.]");
      }

      if (name === "execute_command" && ok) {
        const read = detectShellFileRead(args?.command);
        if (read) {
          const counts = read.paths.map((p) => {
            const norm = p.replace(/\\/g, "/").replace(/^\.\//, "");
            const n = (shellReads.get(norm) ?? 0) + 1;
            shellReads.set(norm, n);
            return { path: p, n };
          });
          const worst = counts.reduce((a, b) => (b.n > a.n ? b : a));
          if (worst.n >= SHELL_READ_WARN_THRESHOLD) {
            notes.push(
              `[loop guard: ${worst.path} has now been read ${worst.n} times through shell commands (${read.via}), in overlapping or repeated slices. ` +
                `Stop paging through it this way: ${readFileHint} Decide what to do with what you have already seen.]`,
            );
          } else if (!/\[policy note: /.test(output)) {
            notes.push(`[hint: reading files via ${read.via} wastes steps and loses line addressing. ${readFileHint}]`);
          }
        }
      }
      return notes;
    },
    /** Run-wide read coverage, handed to the read_file tools. */
    coverage,
    /**
     * Forget read coverage of tool results that are no longer in the request
     * (context trimming dropped them): the model cannot see those lines any
     * more, so reading them again is legitimate.
     * @param {Set<string>} keptToolCallIds
     */
    retainContext(keptToolCallIds) {
      coverage.retain(keptToolCallIds);
      // Forget only results that are no longer fully visible to the model.
      for (const [key, search] of searches) {
        if (search.callId !== null && !keptToolCallIds.has(search.callId)) searches.delete(key);
      }
    },
    /** Consecutive unproductive calls so far and what the last one was. */
    unproductive() {
      return { streak: unproductiveStreak, last: lastUnproductive };
    },
    /** Counters, for tests and diagnostics. */
    stats() {
      return {
        distinctCalls: calls.size,
        shellReads: Object.fromEntries(shellReads),
        unproductiveStreak,
        coverage: coverage.stats(),
      };
    },
  };
}
