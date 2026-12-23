/**
 * Human-readable formatting helpers for CLI status output.
 */

function clip(text, max = 80) {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1)}…`;
}

/**
 * Build a short human-readable description of a tool call for the CLI's
 * non-verbose status line, e.g.:
 *
 *   read_file: src/agent.js (lines 1-80)
 *   search: "TODO" glob=*.js
 *   execute_command: npm test
 *
 * @param {string} name Tool name.
 * @param {object} [args] Tool arguments.
 * @returns {string} Empty string when there is nothing useful to show.
 */
export function summarizeToolCall(name, args = {}) {
  const a = args && typeof args === "object" ? args : {};
  switch (name) {
    case "read_file": {
      if (typeof a.purpose === "string") {
        const target = Array.isArray(a.paths)
          ? `${a.paths.length} file${a.paths.length === 1 ? "" : "s"}: ${clip(a.paths.join(", "), 60)}`
          : clip(a.path, 60);
        return `${target} — ${clip(a.purpose, 70)}`;
      }
      const path = clip(a.path, 70);
      if (Number.isInteger(a.offset) || Number.isInteger(a.limit)) {
        const start = Number.isInteger(a.offset) ? a.offset : 1;
        const end = Number.isInteger(a.limit) ? start + a.limit - 1 : null;
        return `${path} (lines ${start}${end !== null ? `-${end}` : "+"})`;
      }
      return path;
    }
    case "list_files": {
      const where = typeof a.path === "string" && a.path !== "." ? clip(a.path, 60) : "workspace";
      const depth = Number.isInteger(a.depth) ? ` depth=${a.depth}` : "";
      const glob = a.glob ? ` glob=${clip(a.glob, 30)}` : "";
      return `${where}${depth}${glob}`;
    }
    case "delete_path":
      return `${clip(a.path ?? "", 80)}${a.recursive === true ? " (recursive)" : ""}`;
    case "create_or_edit_file": {
      const path = clip(a.path, 60);
      if (typeof a.content === "string") {
        return `${path} (write, ${a.content.length} chars)`;
      }
      if (typeof a.old_text === "string") {
        return `${path} (replace ${clip(JSON.stringify(a.old_text), 40)}${a.replace_all === true ? ", all" : ""})`;
      }
      return path;
    }
    case "search": {
      const scope = typeof a.path === "string" && a.path !== "." ? ` in ${clip(a.path, 40)}` : "";
      const glob = a.glob ? ` glob=${clip(a.glob, 30)}` : "";
      if (typeof a.pattern === "string" && a.pattern.length > 0) {
        const pattern = a.regex === true ? `/${clip(a.pattern, 60)}/` : JSON.stringify(clip(a.pattern, 60));
        return `${pattern}${scope}${glob}`;
      }
      return `list files${glob}${scope}`;
    }
    case "execute_command":
      return `${clip(a.command, 100)}${a.background === true ? " (background)" : ""}`;
    case "manage_process":
      return `${clip(a.action, 20)}${a.process_id ? ` ${clip(a.process_id, 40)}` : ""}`;
    case "delegate_to_subagent": {
      if (Array.isArray(a.tasks) && a.tasks.length > 0) {
        const labels = a.tasks.map((t) => clip(t, 40)).join(" | ");
        const mode = a.parallel === false ? " (sequential)" : "";
        return `${a.tasks.length} subagent${a.tasks.length === 1 ? "" : "s"}${mode}: ${clip(labels, 120)}`;
      }
      return clip(a.task, 100);
    }
    default: {
      const json = JSON.stringify(a);
      return json === "{}" ? "" : clip(json, 100);
    }
  }
}

/**
 * Shorten an error message from a failed tool result for a status line.
 * @param {string} output
 * @param {number} [max]
 */
export function summarizeToolError(output, max = 200) {
  return clip(String(output ?? "").replace(/^Error:\s*/i, ""), max);
}
