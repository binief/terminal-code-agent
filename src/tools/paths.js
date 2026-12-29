import path from "node:path";
import { ToolError } from "../errors.js";

/**
 * Resolve a user/agent-supplied path against the workspace and refuse to
 * escape it. Absolute paths inside the workspace are accepted; relative
 * paths are resolved from the workspace root.
 *
 * @param {string} workspace Absolute workspace root.
 * @param {string} input Path supplied in a tool call.
 * @param {string} label Argument name for error messages.
 * @returns {string} Absolute path inside the workspace.
 */
export function resolveWorkspacePath(workspace, input, label = "path") {
  if (typeof input !== "string" || input.trim().length === 0) {
    throw new ToolError(`Invalid ${label}: expected a non-empty string path.`);
  }
  if (input.includes("\0")) {
    throw new ToolError(`Invalid ${label}: path must not contain NUL bytes.`);
  }
  const root = path.resolve(workspace);
  const resolved = path.resolve(root, input);
  const relative = path.relative(root, resolved);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new ToolError(`Access denied: ${label} ${JSON.stringify(input)} resolves outside the workspace (${root}).`);
  }
  return resolved;
}

/**
 * Return a workspace-relative path with forward slashes for display.
 * @param {string} workspace
 * @param {string} absolutePath
 */
export function relativeToWorkspace(workspace, absolutePath) {
  const rel = path.relative(path.resolve(workspace), absolutePath);
  return (rel || ".").split(path.sep).join("/");
}

/** Compatibility helper: tool outputs are returned in full. */
export function truncateOutput(text) {
  return { text: typeof text === "string" ? text : String(text ?? ""), truncated: false };
}
