import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { userConfigDir } from "./copilot.js";
import { workspaceKey } from "./report-cache.js";
import { ToolError } from "./errors.js";

export const MAX_STATUS_BYTES = 12_000;

// Independent of cache.dir and cache.enabled; scoped by workspace and session.
export function taskStatusPath(workspace, env = process.env, sessionId) {
  if (typeof sessionId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(sessionId) || sessionId === "." || sessionId === "..") {
    throw new Error("A valid session id is required for task status.");
  }
  return path.join(userConfigDir(env), "task-status", workspaceKey(workspace), sessionId, "TASK_STATUS.md");
}

const CHECKPOINT_START = "<!-- terminal-code-agent:checkpoint:start -->";
const CHECKPOINT_END = "<!-- terminal-code-agent:checkpoint:end -->";

function splitCheckpoint(text) {
  const start = text.indexOf(CHECKPOINT_START);
  if (start < 0) return { manual: text.trim(), checkpoint: "" };
  const end = text.indexOf(CHECKPOINT_END, start + CHECKPOINT_START.length);
  if (end < 0 || text.indexOf(CHECKPOINT_START, start + CHECKPOINT_START.length) >= 0) {
    throw new Error("Malformed task status checkpoint markers; edit the status file to repair them.");
  }
  return {
    manual: `${text.slice(0, start)}\n${text.slice(end + CHECKPOINT_END.length)}`.trim(),
    checkpoint: text.slice(start, end + CHECKPOINT_END.length),
  };
}

// Carry forward an unadopted checklist across sessions without treating it as
// the new session's active plan. Explicit update_todos replaces or clears it.
export function previousCheckpointChecklist(text) {
  const { checkpoint } = splitCheckpoint(text ?? "");
  const match = checkpoint.match(/^(?:Checklist \(model-reported; verify against the workspace\)|Previous checklist \(unconfirmed; verify relevance and state\)):\n([\s\S]*?)\nRecent tool activity/m);
  return match && match[1] !== "No todos." ? match[1] : "";
}

export function previousCheckpointActivities(text) {
  const { checkpoint } = splitCheckpoint(text ?? "");
  const match = checkpoint.match(/^Recent tool activity \(tool success does not establish task or test success\):\n([\s\S]*?)\n<!-- terminal-code-agent:checkpoint:end -->/m);
  return match ? match[1].split("\n").filter((line) => line.startsWith("- ")).slice(-12) : [];
}

export function previousCheckpointRequest(text) {
  const { checkpoint } = splitCheckpoint(text ?? "");
  const previous = checkpoint.match(/^Previous user request \(unconfirmed\): (.*)$/m);
  const current = checkpoint.match(/^Current user request \(may be truncated\): (.*)$/m);
  try { const value = JSON.parse((previous ?? current)?.[1] ?? '""'); return typeof value === "string" ? value.slice(0, 600) : ""; }
  catch { return ""; }
}

export function createTaskStatusStore(workspace, env = process.env, sessionId = randomUUID()) {
  const file = taskStatusPath(workspace, env, sessionId);
  let chain = Promise.resolve();
  const serial = (operation) => {
    const next = chain.then(operation);
    chain = next.catch(() => {});
    return next;
  };
  async function read() {
    let handle;
    try {
      handle = await fs.open(file, "r");
      const stat = await handle.stat();
      if (stat.size > MAX_STATUS_BYTES) throw new Error(`Task status exceeds ${MAX_STATUS_BYTES} bytes; edit it before resuming.`);
      return await handle.readFile("utf8");
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    } finally { await handle?.close(); }
  }
  async function replace(content) {
    if (typeof content !== "string" || !content.trim() || Buffer.byteLength(content.trimEnd() + "\n", "utf8") > MAX_STATUS_BYTES) {
      throw new ToolError(`Status must be non-empty text of at most ${MAX_STATUS_BYTES} UTF-8 bytes.`);
    }
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temp, content.trimEnd() + "\n", { mode: 0o600, flag: "wx" });
      await fs.rename(temp, file);
    } finally { await fs.rm(temp, { force: true }); }
  }
  return {
    file, read,
    restoreSnapshot(content) { return serial(() => replace(content)); },
    // A model-authored handoff cannot accidentally erase the automatic checkpoint.
    write(content) {
      return serial(async () => {
        if (typeof content !== "string" || !content.trim()) throw new ToolError("Status must be non-empty text.");
        const manual = splitCheckpoint(content).manual;
        if (!manual) throw new ToolError("Status must include a non-empty handoff outside checkpoint markers.");
        const { checkpoint } = splitCheckpoint((await read()) ?? "");
        await replace([manual, checkpoint].filter(Boolean).join("\n\n"));
      });
    },
    checkpoint(content) {
      return serial(async () => {
        const { manual } = splitCheckpoint((await read()) ?? "");
        const block = `${CHECKPOINT_START}\n${content}\n${CHECKPOINT_END}`;
        await replace([manual, block].filter(Boolean).join("\n\n"));
      });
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
