/**
 * Command policy: keeps `execute_command` for running programs, and sends
 * file reads, file writes/edits and code search back to the tools built for
 * them (`read_file`, `create_or_edit_file`, `search`). Those tools return
 * exact lines, track what was already read, match edits precisely and keep
 * line endings intact; a shell detour (`cat`, `sed -n`, `Get-Content`,
 * `python -c "print(open(f).read()[a:b])"`, `echo … > f`, `sed -i`,
 * `Set-Content`, `grep -r` …) loses all of that and is how reading loops
 * start.
 *
 * `classifyCommand()` recognizes such commands; `applyCommandPolicy()`
 * turns the classification into a decision according to the configured
 * `commandPolicy` (`block` → refuse with the right tool named, `warn` → run
 * and append a note, `allow` → silent).
 */

import { detectShellFileRead } from "./loop-guard.js";

export const COMMAND_POLICY_ACTIONS = Object.freeze(["block", "warn", "allow"]);
export const COMMAND_POLICY_KINDS = Object.freeze(["fileReads", "fileWrites", "deletes", "search", "listing"]);
export const DEFAULT_COMMAND_POLICY = Object.freeze({ fileReads: "block", fileWrites: "block", deletes: "block", search: "warn", listing: "block" });

// Shared by tool descriptions and request guidance so mixed policies stay accurate.
export function commandPolicyGuidance(policy = {}) {
  const categories = [
    ["fileReads", "reading files", "read_file"],
    ["fileWrites", "writing or editing files", "create_or_edit_file"],
    ["deletes", "deleting files or directories", "delete_path"],
    ["search", "searching files", "search"],
    ["listing", "listing directories", "list_files"],
  ];
  const parts = [];
  for (const action of ["block", "warn"]) {
    const items = categories.filter(([key]) => policy[key] === action).map(([, label, tool]) => `${label} (use ${tool})`);
    if (items.length) parts.push(action === "block"
      ? `Do not use execute_command for ${items.join(", ")}; classified commands are blocked.`
      : `Prefer dedicated tools over execute_command for ${items.join(", ")}; classified commands run with a warning.`);
  }
  return parts.join(" ");
}

export function shellEnvironmentGuidance(platform = process.platform) {
  if (platform === "win32") return "Host OS: Windows. execute_command uses the Windows command processor (ComSpec, normally cmd.exe), not necessarily PowerShell or a Unix shell. Use compatible syntax and do not assume Unix commands are installed.";
  return `Host OS: ${platform}. execute_command uses /bin/sh by default; use compatible shell syntax.`;
}

const FILE_TOKEN = String.raw`(?:"[^"]+"|'[^']+'|[^\s;&|<>"']+)`;
const NULL_SINKS = /^(?:\/dev\/null|nul|\$null)$/i;

function unquote(token) {
  return token.replace(/^["']|["']$/g, "");
}

function stripNonFileRedirects(text) {
  // 2>&1, >&2, 1>&2 … are stream merges, not file writes; so are redirects
  // to the null device (used to silence output).
  return text.replace(/\d?>&\d/g, "").replace(/\d?>>?\s*(?:\/dev\/null|nul|\$null)\b/gi, "");
}

function redirectTargets(text) {
  const targets = [];
  const cleaned = stripNonFileRedirects(text);
  for (const match of cleaned.matchAll(new RegExp(String.raw`(?:^|[^<>\d])\d?>>?\s*(${FILE_TOKEN})`, "g"))) {
    const target = unquote(match[1]);
    if (!NULL_SINKS.test(target)) targets.push(target);
  }
  return targets;
}

/**
 * Detect a shell command that writes or edits a file's content.
 * @returns {{ paths: string[], via: string } | null}
 */
export function detectShellFileWrite(command) {
  if (typeof command !== "string") return null;
  const text = command.trim();
  if (text.length === 0) return null;

  // Redirecting *content* into a file: echo … > f, printf … >> f,
  // cat <<EOF > f, type a > b. Capturing a program's output
  // (`npm test > out.log`) is not an edit and is left alone.
  const redirected = redirectTargets(text);
  if (redirected.length > 0) {
    const producers = text.split(/\s*(?:;|&&|\|\|)\s*/).filter((segment) => redirectTargets(segment).length > 0);
    const contentWrite = producers.some((segment) => /^(?:echo|printf|cat|type|print)\b/.test(segment.trim()) || /<<-?\s*["']?\w+/.test(segment));
    if (contentWrite) return { paths: [...new Set(redirected)], via: "redirect" };
  }

  // tee f (writes stdin to f)
  const tee = /(?:^|\|\s*)tee\s+(?:-a\s+)?(?:--append\s+)?(["']?[^\s"'|;&]+["']?)/.exec(text);
  if (tee) return { paths: [unquote(tee[1])], via: "tee" };

  // In-place editors: sed -i, perl -pi/-i, awk -i inplace
  const sed = /^sed\s+(?:-[a-zA-Z]*i|--in-place)\b/.exec(text) || /\bsed\s+-i\b/.exec(text);
  if (sed) {
    const tokens = text.match(new RegExp(FILE_TOKEN, "g")) ?? [];
    const files = tokens.filter((token, i) => i > 0 && !token.startsWith("-") && !/^["'].*["']$/.test(token) && /[.\\/]/.test(token));
    return { paths: files.length > 0 ? [...new Set(files.map(unquote))] : [], via: "sed -i" };
  }
  if (/^perl\s+(?:-[a-zA-Z]*i|-pi|-i)\b/.test(text)) return { paths: [], via: "perl -i" };

  // PowerShell writers
  const ps = /^(?:Set-Content|Add-Content|Out-File|sc|ac)\b[^|]*?(?:-Path\s+)?(["']?[^\s"'|;&]+\.[A-Za-z0-9]{1,8}["']?)/i.exec(text)
    || /\|\s*(?:Set-Content|Add-Content|Out-File|sc|ac)\s+(?:-Path\s+)?(["']?[^\s"'|;&]+["']?)/i.exec(text);
  if (ps) return { paths: [unquote(ps[1])], via: "powershell" };
  if (/\bNew-Item\b[^|]*-ItemType\s+File/i.test(text)) return { paths: [], via: "powershell" };

  // Python / Node one-liners that open a file for writing
  const py = /^(?:python3?|py)\s+-c\s+(["'])([\s\S]*)\1\s*$/.exec(text);
  if (py) {
    const code = py[2];
    const opens = [...code.matchAll(/open\(\s*(?:r|u)?(["'])([^"']+)\1\s*,\s*(?:mode\s*=\s*)?(["'])([rwaxb+t]*)\3/g)];
    const writing = opens.filter((m) => /[wax+]/.test(m[4]));
    if (writing.length > 0) return { paths: [...new Set(writing.map((m) => m[2]))], via: "python" };
    const pathWrite = /Path\(\s*(["'])([^"']+)\1\s*\)\.write_(?:text|bytes)\(/.exec(code);
    if (pathWrite) return { paths: [pathWrite[2]], via: "python" };
    return null;
  }
  const node = /^node\s+(?:-e|--eval|-p)\s+(["'])([\s\S]*)\1\s*$/.exec(text);
  if (node) {
    const code = node[2];
    const write = /\b(?:writeFileSync|writeFile|appendFileSync|appendFile)\(\s*(["'`])([^"'`]+)\1/.exec(code);
    if (write) return { paths: [write[2]], via: "node" };
    return null;
  }
  return null;
}

/**
 * Detect a shell command that searches file contents or names.
 * @returns {{ pattern: string | null, via: string } | null}
 */
export function detectShellSearch(command) {
  if (typeof command !== "string") return null;
  const text = command.trim();
  if (text.length === 0) return null;
  // Pipelines like `cat f | grep x` are searches, not reads.
  const head = text.split(/\s*(?:;|&&|\|\|)\s*/)[0];
  const stages = head.split(/\s*\|\s*/);
  const search = stages.find((stage) => /^(?:grep|egrep|fgrep|rg|ag|ack|findstr|git\s+grep)\b/.test(stage) || /^Select-String\b/i.test(stage) || /^(?:sls)\b/.test(stage));
  if (search) {
    const via = search.split(/\s+/).slice(0, /^git\s/.test(search) ? 2 : 1).join(" ");
    const quoted = /(["'])((?:(?!\1).)+)\1/.exec(search);
    return { pattern: quoted ? quoted[2] : null, via: /^Select-String|^sls/i.test(via) ? "Select-String" : via };
  }
  if (/^find\s+\S+.*\s-(?:i?name|path|regex)\s+/.test(head)) return { pattern: null, via: "find" };
  if (/^(?:Get-ChildItem|gci|ls)\b.*-Recurse\b.*-Filter\b/i.test(head)) return { pattern: null, via: "Get-ChildItem" };
  return null;
}

/**
 * Detect a shell command whose job is to list a directory: `ls`, `dir`,
 * `tree`, `find <dir>` without a name/path test, `Get-ChildItem`/`gci`
 * (without the -Recurse -Filter form, which is a search). Anything piped
 * into a real program other than a pager/counter/sorter is left alone.
 * @returns {{ paths: string[], via: string } | null}
 */
export function detectShellListing(command) {
  if (typeof command !== "string") return null;
  const text = command.trim();
  if (text.length === 0) return null;
  const segments = text.split(/\s*(?:;|&&|\|\|)\s*/);
  const paths = [];
  let via = null;
  for (const segment of segments) {
    if (/^cd\s/.test(segment) || segment.length === 0) continue;
    // Output redirected into a file or the null device is not a listing
    // the model is going to read (`dir > NUL` is a common no-op).
    if (/(?:^|[^<>\d])\d?>>?\s*\S/.test(segment)) return null;
    const stages = segment.split(/\s*\|\s*/);
    const first = stages[0].trim();
    if (!stages.slice(1).every((stage) => /^(?:head|tail|less|more|wc|sort|cat|Select-Object|Format-Table|ft|Out-String|Measure-Object)\b/i.test(stage.trim()))) return null;
    let match;
    if ((match = /^(?:ls|dir|tree|vdir|exa|eza|lsd)\b(.*)$/.exec(first))) {
      via = via ?? first.split(/\s+/)[0];
    } else if ((match = /^(?:Get-ChildItem|gci)\b(.*)$/i.exec(first))) {
      via = via ?? "Get-ChildItem";
    } else if ((match = /^find\b(.*)$/.exec(first)) && !/\s-(?:i?name|i?path|i?regex|exec|delete|newer)\b/.test(first)) {
      via = via ?? "find";
    } else {
      return null;
    }
    const tokens = match[1].match(new RegExp(FILE_TOKEN, "g")) ?? [];
    for (const token of tokens) {
      const name = unquote(token);
      if (!name.startsWith("-") && !/^\/[a-z]+$/i.test(name) && !/^(?:f|d|l)$/.test(name) && !/^\d+$/.test(name)) {
        paths.push(name);
      }
    }
  }
  if (!via) return null;
  return { paths: [...new Set(paths)], via };
}

/**
 * Detect a shell command that deletes files or directories: `rm`, `rmdir`,
 * `del`/`erase`/`rd`, `Remove-Item`/`ri`, `unlink`, `shred`, `find … -delete`,
 * `… | xargs rm`, and Python/Node one-liners calling os.remove, shutil.rmtree,
 * fs.rmSync and friends. Deletions go through `delete_path`, which the user
 * approves; the shell must not be a way around that prompt.
 * @returns {{ paths: string[], via: string } | null}
 */
export function detectShellDelete(command) {
  if (typeof command !== "string") return null;
  const text = command.trim();
  if (text.length === 0) return null;

  const py = /^(?:python3?|py)\s+-c\s+(["'])([\s\S]*)\1\s*$/.exec(text);
  if (py) {
    const call = /\b(?:os\.(?:remove|unlink|rmdir|removedirs)|shutil\.rmtree|rmtree|Path\([^)]*\)\.(?:unlink|rmdir))\s*\(/.exec(py[2]);
    if (!call) return null;
    const arg = /\(\s*(?:r|u)?(["'])([^"']+)\1/.exec(py[2].slice(call.index));
    return { paths: arg ? [arg[2]] : [], via: "python" };
  }
  const node = /^node\s+(?:-e|--eval|-p)\s+(["'])([\s\S]*)\1\s*$/.exec(text);
  if (node) {
    const call = /\b(?:rmSync|rmdirSync|unlinkSync|rm|rmdir|unlink)\(\s*(["'`])([^"'`]+)\1/.exec(node[2]);
    return call ? { paths: [call[2]], via: "node" } : null;
  }

  const segments = text.split(/\s*(?:;|&&|\|\|)\s*/);
  const paths = [];
  let via = null;
  for (const segment of segments) {
    const stages = segment.split(/\s*\|\s*/).map((stage) => stage.trim());
    for (let i = 0; i < stages.length; i++) {
      let stage = stages[i];
      if (i > 0) {
        // `find … | xargs rm`, `ls *.tmp | xargs -0 rm -f`
        const xargs = /^xargs\b(?:\s+-\S+)*\s+(.*)$/.exec(stage);
        if (!xargs) continue;
        stage = xargs[1];
      }
      let match;
      let rest = null;
      if ((match = /^(?:sudo\s+)?(rm|rmdir|unlink|shred)\b(.*)$/.exec(stage))) {
        via = via ?? match[1];
        rest = match[2];
      } else if ((match = /^(del|erase|rd)\b(.*)$/i.exec(stage))) {
        via = via ?? match[1].toLowerCase();
        rest = match[2];
      } else if ((match = /^(?:Remove-Item|ri)\b(.*)$/i.exec(stage))) {
        via = via ?? "Remove-Item";
        rest = match[1];
      } else if (/^find\b.*\s-delete\b/.test(stage)) {
        via = via ?? "find -delete";
        const dir = /^find\s+(\S+)/.exec(stage);
        if (dir && !dir[1].startsWith("-")) paths.push(unquote(dir[1]));
        continue;
      } else {
        continue;
      }
      const tokens = rest.match(new RegExp(FILE_TOKEN, "g")) ?? [];
      let skipNext = false;
      for (const token of tokens) {
        const name = unquote(token);
        if (skipNext) {
          skipNext = false;
          continue;
        }
        if (/^-(?:Path|LiteralPath)$/i.test(name)) continue;
        if (/^-(?:Filter|Include|Exclude)$/i.test(name)) {
          skipNext = true;
          continue;
        }
        if (name.startsWith("-") || /^\/[a-z]+$/i.test(name)) continue;
        paths.push(name);
      }
    }
  }
  if (!via) return null;
  return { paths: [...new Set(paths)], via };
}

/**
 * @returns {{ kind: "fileWrites" | "deletes" | "fileReads" | "search" | "listing", paths: string[], via: string } | null}
 */
export function classifyCommand(command) {
  const deletion = detectShellDelete(command);
  if (deletion) return { kind: "deletes", paths: deletion.paths, via: deletion.via };
  const write = detectShellFileWrite(command);
  if (write) return { kind: "fileWrites", paths: write.paths, via: write.via };
  const search = detectShellSearch(command);
  if (search) return { kind: "search", paths: [], via: search.via, pattern: search.pattern };
  const listing = detectShellListing(command);
  if (listing) return { kind: "listing", paths: listing.paths, via: listing.via };
  const read = detectShellFileRead(command);
  if (read) return { kind: "fileReads", paths: read.paths, via: read.via };
  return null;
}

const TOOL_FOR_KIND = {
  fileReads: "read_file",
  fileWrites: "create_or_edit_file",
  deletes: "delete_path",
  search: "search",
  listing: "list_files",
};

function adviceFor(kind, classification, { delegatedReads }) {
  const files = classification.paths.length > 0 ? ` (${classification.paths.join(", ")})` : "";
  switch (kind) {
    case "fileReads":
      return (
        `execute_command is not for reading files${files}. Use read_file instead: ` +
        (delegatedReads
          ? "read_file { path, offset, limit } returns exactly those lines verbatim and untruncated, and read_file { path, purpose } returns a focused report of the whole file."
          : "read_file { path } for the whole file, or read_file { path, offset, limit } for exactly those lines, verbatim and untruncated.")
      );
    case "fileWrites":
      return (
        `execute_command is not for writing or editing files${files}. Use create_or_edit_file instead: ` +
        "{ path, content } to create or overwrite a file, or { path, old_text, new_text } to make an exact edit (it keeps the file's line endings and reports mismatches precisely)."
      );
    case "deletes":
      return (
        `execute_command is not for deleting files or directories${files}. Use delete_path instead: ` +
        "delete_path { path, recursive? } removes one file or directory after the user approves it."
      );
    case "search":
      return (
        `execute_command is not for searching files${classification.pattern ? ` ("${classification.pattern}")` : ""}. Use search instead: ` +
        "search { pattern, path?, glob? } returns matching lines with file paths and line numbers across the workspace."
      );
    case "listing":
      return (
        `execute_command is not for listing directories${files}. Use list_files instead: ` +
        "list_files { path?, depth?, glob? } returns an indented tree with file sizes, skipping node_modules, .git and build output."
      );
    default:
      return "";
  }
}

/**
 * Decide what to do with a command under the configured policy.
 *
 * @param {string} command
 * @param {{ fileReads?: string, fileWrites?: string, deletes?: string, search?: string, listing?: string } | undefined} policy
 * @param {{ delegatedReads?: boolean }} [context]
 * @returns {{ action: "allow" } | { action: "warn" | "block", kind: string, tool: string, message: string, via: string, paths: string[] }}
 */
export function applyCommandPolicy(command, policy, context = {}) {
  const classification = classifyCommand(command);
  if (!classification) return { action: "allow" };
  const action = policy?.[classification.kind] ?? DEFAULT_COMMAND_POLICY[classification.kind];
  if (action === "allow") return { action: "allow" };
  const advice = adviceFor(classification.kind, classification, context);
  const message =
    action === "block"
      ? `${advice} (Blocked by commandPolicy.${classification.kind}: "block".)`
      : `[policy note: ${advice} The command ran this time; commandPolicy.${classification.kind} is "warn".]`;
  return {
    action,
    kind: classification.kind,
    tool: TOOL_FOR_KIND[classification.kind],
    via: classification.via,
    paths: classification.paths,
    message,
  };
}
