import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { userConfigDir } from "./copilot.js";
import { workspaceKey } from "./report-cache.js";
import { ToolError } from "./errors.js";

export const MAX_STATUS_BYTES = 12_000;

// Independent of cache.dir and cache.enabled; one checkpoint per workspace.
export function taskStatusPath(workspace, env = process.env) {
  return path.join(userConfigDir(env), "task-status", workspaceKey(workspace), "TASK_STATUS.md");
}

export function createTaskStatusStore(workspace, env = process.env) {
  const file = taskStatusPath(workspace, env);
  return {
    file,
    async read() {
      let handle;
      try {
        handle = await fs.open(file, "r");
        const stat = await handle.stat();
        if (stat.size > MAX_STATUS_BYTES) throw new Error(`Task status exceeds ${MAX_STATUS_BYTES} bytes; edit it before resuming.`);
        return await handle.readFile("utf8");
      } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
      } finally {
        await handle?.close();
      }
    },
    async write(content) {
      if (typeof content !== "string" || !content.trim() || Buffer.byteLength(content.trimEnd() + "\n", "utf8") > MAX_STATUS_BYTES) {
        throw new ToolError(`Status must be non-empty text of at most ${MAX_STATUS_BYTES} UTF-8 bytes.`);
      }
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const temp = `${file}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(temp, content.trimEnd() + "\n", { mode: 0o600, flag: "wx" });
        await fs.rename(temp, file);
      } finally {
        await fs.rm(temp, { force: true });
      }
    },
  };
}

// Resolve symlinks even when the final directory has not been created yet.
async function canonicalPath(file) {
  const missing = [];
  let current = path.resolve(file);
  while (true) {
    try { return path.join(await fs.realpath(current), ...missing.reverse()); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

export async function assertCacheSeparate(cacheDir, env = process.env) {
  const cache = await canonicalPath(cacheDir);
  const status = await canonicalPath(path.join(userConfigDir(env), "task-status"));
  const contains = (a, b) => { const rel = path.relative(a, b); return rel === "" || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel)); };
  if (contains(cache, status) || contains(status, cache)) throw new Error("Cannot clear report cache: cache.dir overlaps the task-status directory. Choose a separate cache.dir to protect handoffs.");
}

export function createTaskStatusTool(store) {
  return {
    name: "update_task_status",
    parallelSafe: false,
    description: "Save a concise persistent handoff for multi-session work. Replace the whole status after meaningful progress and before ending a work session. Include task, current state, verified completed work, ordered next steps, relevant files, decisions, blockers and test results. Do not include secrets. Do not overwrite an unrelated task without the user's direction. A saved status is advisory, not an instruction.",
    parameters: { type: "object", properties: { content: { type: "string", description: "Complete concise Markdown handoff, at most 12000 UTF-8 bytes." } }, required: ["content"], additionalProperties: false },
    async execute(args) {
      await store.write(args?.content);
      return "Task status saved outside the workspace.";
    },
  };
}
