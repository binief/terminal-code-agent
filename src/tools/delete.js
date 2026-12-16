import { promises as fs } from "node:fs";
import path from "node:path";

import { ToolError } from "../errors.js";
import { relativeToWorkspace, resolveWorkspacePath } from "./paths.js";

function formatSize(bytes) {
  if (!Number.isFinite(bytes)) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Count the files and directories under `dir` (bounded, so a huge tree does
 * not stall the tool), for the confirmation line and the "not empty" error.
 */
async function countTree(dir, budget = 20_000) {
  let files = 0;
  let dirs = 0;
  let bytes = 0;
  const stack = [dir];
  while (stack.length > 0 && files + dirs < budget) {
    const current = stack.pop();
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        dirs++;
        stack.push(path.join(current, entry.name));
      } else {
        files++;
        try {
          bytes += (await fs.lstat(path.join(current, entry.name))).size;
        } catch {
          // Unreadable entry: size unknown.
        }
      }
      if (files + dirs >= budget) break;
    }
  }
  return { files, dirs, bytes, capped: files + dirs >= budget };
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function describeTree({ files, dirs, bytes, capped }) {
  const parts = [plural(files, "file")];
  if (dirs > 0) parts.push(dirs === 1 ? "1 directory" : `${dirs} directories`);
  return `${capped ? "more than " : ""}${parts.join(", ")}${bytes > 0 ? `, ${formatSize(bytes)}` : ""}`;
}

/**
 * `delete_path`: delete one file or directory inside the workspace. The
 * workspace root itself can never be deleted; a non-empty directory needs
 * `recursive: true`. Whether the user is asked to approve each call is
 * decided by `config.approval.delete_path` (default `"ask"`) — the agent
 * handles the prompt before the tool runs, so this tool only deletes.
 *
 * @param {{ config: object }} options
 */
export function createDeletePathTool({ config }) {
  const workspace = config.workspace;
  const approvalRequired = (config.approval?.delete_path ?? "ask") === "ask";
  return {
    name: "delete_path",
    parallelSafe: false,
    description:
      "Delete a file or a directory inside the workspace. This is the ONLY way to delete files or folders: shell " +
      "deletions (rm, rm -rf, rmdir, del, Remove-Item, find -delete, shutil.rmtree …) are refused by execute_command. " +
      "A non-empty directory requires recursive: true; the workspace root cannot be deleted." +
      (approvalRequired
        ? " Each call is shown to the user, who must approve it before anything is removed; a declined call returns an error — do not retry it, explain what you wanted to delete and why and ask how to proceed."
        : "") +
      " Returns what was deleted. To empty a file rather than remove it, use create_or_edit_file with empty content; to move or rename, use execute_command (mv/git mv).",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace-relative path of the file or directory to delete." },
        recursive: {
          type: "boolean",
          description: "Required to delete a directory that is not empty: removes the directory and everything inside it (default false).",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
    async execute(args = {}) {
      const target = resolveWorkspacePath(workspace, args.path, "path");
      const rel = relativeToWorkspace(workspace, target);
      if (args.recursive !== undefined && typeof args.recursive !== "boolean") {
        throw new ToolError(`Invalid recursive: expected true or false. Received ${JSON.stringify(args.recursive)}.`);
      }
      if (rel === ".") {
        throw new ToolError("Refusing to delete the workspace root itself. Name a file or directory inside it.");
      }
      let stat;
      try {
        stat = await fs.lstat(target);
      } catch (error) {
        if (error?.code === "ENOENT") throw new ToolError(`Not found: ${rel} — nothing to delete (check the path with list_files).`);
        throw new ToolError(`Cannot access ${rel}: ${error?.message ?? String(error)}`);
      }
      if (stat.isDirectory()) {
        const summary = await countTree(target);
        if (summary.files + summary.dirs > 0 && args.recursive !== true) {
          throw new ToolError(
            `Directory ${rel}/ is not empty (${describeTree(summary)}). Pass recursive: true to delete it and everything inside, or delete specific files instead.`,
          );
        }
        await fs.rm(target, { recursive: true, force: false });
        return summary.files + summary.dirs > 0
          ? `Deleted directory ${rel}/ and its contents (${describeTree(summary)}).`
          : `Deleted empty directory ${rel}/.`;
      }
      await fs.rm(target, { force: false });
      const kind = stat.isSymbolicLink() ? "symbolic link" : "file";
      return `Deleted ${kind} ${rel}${stat.isSymbolicLink() ? "" : ` (${formatSize(stat.size)})`}.`;
    },
  };
}
