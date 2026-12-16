/**
 * Permission rules: path- and command-level allow / ask / deny decisions
 * that refine the per-tool `approval` setting.
 *
 * Rules are strings of the form `Action(pattern)`:
 *
 *   Read(.env)                    Read(./secrets/**)      Read(./.env.*)
 *   Edit(src/**)                  Edit(./deploy/config/prod/**)
 *   Delete(./tmp/**)
 *   Bash(npm run test *)          Bash(git commit *)      Bash(git push *)
 *
 * Actions map to tools: `Read` → read_file, search, list_files (and files
 * read through the shell); `Edit` → create_or_edit_file (and shell writes);
 * `Delete` → delete_path (and shell deletions); `Bash` → execute_command.
 *
 * Path patterns are globs relative to the workspace (`*` within a segment,
 * `**` across segments, `?` one character). A pattern without a slash
 * (`.env`, `*.pem`) matches that name at any depth; one with a slash is
 * anchored at the workspace root (a leading `./` or `/` is optional). A
 * pattern that matches a directory covers everything inside it.
 *
 * Command patterns match the whole command string with `*` standing for
 * any text (a trailing ` *` also matches the bare command). Commands joined
 * with `&&`, `||`, `;` or `|` are checked part by part, so `cd x && git push`
 * is still caught by `Bash(git push *)`.
 *
 * Decision: deny → ask → allow, first match within a tier wins. A call that
 * matches no rule falls back to `approval.<tool>`. `deny` is a hard refusal
 * (the model is told the target is off-limits) and denied paths are hidden
 * from the project map, list_files and search.
 */

import path from "node:path";

import { classifyCommand } from "./command-policy.js";
import { relativeToWorkspace, resolveWorkspacePath } from "./tools/paths.js";

export const PERMISSION_ACTIONS = ["Read", "Edit", "Delete", "Bash"];
export const PERMISSION_TIERS = ["deny", "ask", "allow"];

const RULE_RE = /^(Read|Edit|Delete|Bash)\((.*)\)$/s;
const SEVERITY = { deny: 3, ask: 2, allow: 1 };

/** Tool name → the permission action its target is checked against. */
export const TOOL_ACTIONS = Object.freeze({
  read_file: "Read",
  search: "Read",
  list_files: "Read",
  create_or_edit_file: "Edit",
  delete_path: "Delete",
  execute_command: "Bash",
});

const SHELL_KIND_ACTIONS = { fileReads: "Read", fileWrites: "Edit", deletes: "Delete" };

function escapeRegExp(text) {
  return text.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

function pathGlobToRegExp(glob) {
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
      re += escapeRegExp(ch);
    }
  }
  return new RegExp(`^${re}$`);
}

function commandGlobToRegExp(glob) {
  const normalized = glob.trim().replace(/\s+/g, " ");
  const parts = normalized.split("*");
  let re = parts.map((part) => escapeRegExp(part).replace(/\\\?/g, ".").replace(/\?/g, ".")).join(".*");
  // "npm run test *" also matches the bare "npm run test".
  if (normalized.endsWith(" *")) re = `${re.slice(0, -" .*".length)}(?: .*)?`;
  return new RegExp(`^${re}$`, "s");
}

/**
 * Parse one rule string.
 * @returns {{ ok: true, rule: object } | { ok: false, error: string }}
 */
export function parseRule(text) {
  if (typeof text !== "string") return { ok: false, error: `expected a string like "Read(.env)", received ${JSON.stringify(text)}` };
  const match = RULE_RE.exec(text.trim());
  if (!match) {
    return { ok: false, error: `${JSON.stringify(text)} is not of the form Action(pattern) with Action one of ${PERMISSION_ACTIONS.join(", ")}` };
  }
  const action = match[1];
  let pattern = match[2].trim();
  if (pattern.length === 0) return { ok: false, error: `${JSON.stringify(text)} has an empty pattern` };
  if (action === "Bash") {
    return { ok: true, rule: { text: text.trim(), action, pattern, regex: commandGlobToRegExp(pattern) } };
  }
  pattern = pattern.replace(/\\/g, "/");
  const explicitRoot = pattern.startsWith("./") || pattern.startsWith("/");
  pattern = pattern.replace(/^(\.\/|\/)+/, "").replace(/\/+$/, "");
  if (pattern.length === 0) pattern = "**";
  const anchored = explicitRoot || pattern.includes("/");
  return { ok: true, rule: { text: text.trim(), action, pattern, anchored, regex: pathGlobToRegExp(pattern) } };
}

/** Normalize a workspace-relative path for matching. */
function normalizeRel(relPath) {
  return String(relPath).replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/^\/+/, "");
}

/** Does a path rule match `relPath` (a file, or a directory when it ends with "/")? */
function matchesPath(rule, relPath) {
  const rel = normalizeRel(relPath);
  if (rel === "" || rel === ".") return rule.pattern === "**";
  const isDir = rel.endsWith("/");
  const segments = rel.replace(/\/+$/, "").split("/").filter(Boolean);
  // Every ancestor (as a directory, with a trailing slash so `dir/**` covers
  // it) and the path itself.
  for (let i = 1; i <= segments.length; i++) {
    const prefix = segments.slice(0, i).join("/");
    const last = i === segments.length;
    const candidates = last && !isDir ? [prefix] : [prefix, `${prefix}/`];
    for (const candidate of candidates) {
      if (rule.regex.test(candidate)) return true;
    }
    if (!rule.anchored && rule.regex.test(segments[i - 1])) return true;
  }
  return false;
}

function strongest(verdicts) {
  let best = null;
  for (const verdict of verdicts) {
    if (!verdict) continue;
    if (!best || SEVERITY[verdict.decision] > SEVERITY[best.decision]) best = verdict;
  }
  return best;
}

/**
 * Compile the `permissions` config into a decision helper.
 *
 * @param {{ rules?: { allow?: string[], ask?: string[], deny?: string[] }, workspace?: string }} options
 */
export function createPermissions({ rules = {}, workspace = "." } = {}) {
  const compiled = { deny: [], ask: [], allow: [] };
  for (const tier of PERMISSION_TIERS) {
    for (const text of rules[tier] ?? []) {
      const parsed = parseRule(text);
      if (!parsed.ok) throw new Error(`Invalid permissions.${tier} rule: ${parsed.error}`);
      compiled[tier].push(parsed.rule);
    }
  }
  const root = path.resolve(workspace);
  const count = compiled.deny.length + compiled.ask.length + compiled.allow.length;

  /** First matching rule in deny → ask → allow order. */
  function decidePath(action, relPath) {
    for (const tier of PERMISSION_TIERS) {
      for (const rule of compiled[tier]) {
        if (rule.action === action && matchesPath(rule, relPath)) return { decision: tier, rule: rule.text, action, target: normalizeRel(relPath) };
      }
    }
    return null;
  }

  function decideCommandText(command) {
    for (const tier of PERMISSION_TIERS) {
      for (const rule of compiled[tier]) {
        if (rule.action === "Bash" && rule.regex.test(command)) return { decision: tier, rule: rule.text, action: "Bash", target: command };
      }
    }
    return null;
  }

  /** Workspace-relative form of a tool path argument, or null when outside. */
  function toRel(input, { dir = false } = {}) {
    try {
      const abs = resolveWorkspacePath(root, input);
      const rel = relativeToWorkspace(root, abs);
      if (rel === ".") return dir ? "." : ".";
      return dir ? `${rel}/` : rel;
    } catch {
      return null;
    }
  }

  function decideTargets(action, targets, { dir = false } = {}) {
    const verdicts = [];
    for (const target of targets) {
      const rel = toRel(target, { dir });
      if (rel === null) continue;
      verdicts.push(decidePath(action, rel));
    }
    return combine(verdicts);
  }

  /** deny if any denies; ask if any asks; allow only when every target allows. */
  function combine(verdicts) {
    if (verdicts.length === 0) return null;
    const top = strongest(verdicts);
    if (!top) return null;
    if (top.decision === "allow" && verdicts.some((v) => !v)) return null;
    return top;
  }

  function decideCommand(command) {
    if (typeof command !== "string") return null;
    const text = command.trim().replace(/\s+/g, " ");
    if (text.length === 0) return null;
    const segments = text
      .split(/\s*(?:&&|\|\||;|\|)\s*/)
      .map((s) => s.trim())
      .filter(Boolean);
    const whole = decideCommandText(text);
    const parts = segments.length > 1 ? segments.map((s) => decideCommandText(s)) : [];
    const verdicts = [whole, ...parts];
    // Files the command would read / write / delete are checked against the
    // path rules too (only to tighten: a path "allow" never allows a command).
    const shell = classifyCommand(command);
    const pathAction = shell ? SHELL_KIND_ACTIONS[shell.kind] : null;
    if (pathAction && Array.isArray(shell.paths)) {
      for (const p of shell.paths) {
        const rel = toRel(p);
        if (rel === null) continue;
        const verdict = decidePath(pathAction, rel);
        if (verdict && verdict.decision !== "allow") verdicts.push(verdict);
      }
    }
    const top = strongest(verdicts);
    if (!top) return null;
    if (top.decision !== "allow") return top;
    // allow: a single command matched an allow rule; a compound command is
    // allowed only when every part is (so `npm run test *` cannot smuggle
    // `&& rm -rf x` past the prompt).
    if (parts.length === 0 ? whole?.decision === "allow" : parts.every((v) => v?.decision === "allow")) return top;
    return null;
  }

  /**
   * Decide one tool call. Returns null when no rule applies (the caller
   * falls back to `approval.<tool>`).
   */
  function decideCall(name, args) {
    if (count === 0 || !args || typeof args !== "object") return null;
    switch (name) {
      case "read_file": {
        const targets = Array.isArray(args.paths) ? args.paths : typeof args.path === "string" ? [args.path] : [];
        return decideTargets("Read", targets);
      }
      case "search":
      case "list_files":
        return decideTargets("Read", [typeof args.path === "string" ? args.path : "."], { dir: true });
      case "create_or_edit_file":
        return typeof args.path === "string" ? decideTargets("Edit", [args.path]) : null;
      case "delete_path":
        return typeof args.path === "string" ? decideTargets("Delete", [args.path]) : null;
      case "execute_command":
        return decideCommand(args.command);
      default:
        return null;
    }
  }

  /** True when a Read deny rule covers `relPath` (hide it from listings). */
  function hidden(relPath) {
    if (compiled.deny.length === 0) return false;
    for (const rule of compiled.deny) {
      if (rule.action === "Read" && matchesPath(rule, relPath)) return true;
    }
    return false;
  }

  /** Whether calls of this tool may be routed to the approval prompt by an ask rule. */
  function mayAsk(toolName) {
    const action = TOOL_ACTIONS[toolName];
    if (!action) return false;
    if (compiled.ask.some((rule) => rule.action === action)) return true;
    // Shell commands that read/write/delete are checked against path rules too.
    return action === "Bash" && compiled.ask.length > 0;
  }

  return {
    count,
    rules: Object.freeze({
      deny: compiled.deny.map((r) => r.text),
      ask: compiled.ask.map((r) => r.text),
      allow: compiled.allow.map((r) => r.text),
    }),
    decidePath,
    decideCommand,
    decideCall,
    hidden,
    mayAsk,
  };
}

/** Text returned to the model for a denied call. */
export function deniedMessage({ name, summary, rule }) {
  const what = summary ? `${name} (${summary})` : name;
  return (
    `Error: ${what} is denied by the permissions configuration (rule ${rule}). ` +
    `Do not retry it and do not try to reach the same target another way (another tool, a shell command, a copy): it is off-limits. ` +
    `Continue without it, or tell the user what you needed and why.`
  );
}
