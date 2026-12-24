import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { taskStatusPath } from "./task-status.js";
import { ToolError } from "./errors.js";

export const MAX_TASK_NOTES_BYTES = 6000;

// Notes are independent of both the report cache and the existing checkpoint.
export function createTaskNotesStore(workspace, env = process.env, sessionId = randomUUID()) {
  const file = path.join(path.dirname(taskStatusPath(workspace, env, sessionId)), "TASK_NOTES.md");
  let chain = Promise.resolve();
  async function read() {
    let handle;
    try {
      handle = await fs.open(file, "r");
      const stat = await handle.stat();
      if (stat.size > MAX_TASK_NOTES_BYTES) throw new Error(`Task notes exceed ${MAX_TASK_NOTES_BYTES} bytes; shorten them before resuming.`);
      return await handle.readFile("utf8");
    } catch (error) {
      if (error.code === "ENOENT") return "";
      throw error;
    } finally { await handle?.close(); }
  }
  async function update({ action, content }) {
    if (!["append", "replace", "clear"].includes(action)) throw new ToolError("action must be append, replace, or clear.");
    if (action !== "clear" && (typeof content !== "string" || !content.trim())) throw new ToolError("content must be non-empty for append or replace.");
    if (action === "clear" && content !== undefined) throw new ToolError("Do not provide content when clearing notes.");
    const operation = chain.then(async () => {
      const existing = await read();
      const text = action === "clear" ? "" : action === "append" ? [existing.trimEnd(), content.trim()].filter(Boolean).join("\n\n") + "\n" : content.trim() + "\n";
      if (Buffer.byteLength(text, "utf8") > MAX_TASK_NOTES_BYTES) throw new ToolError(`Task notes exceed ${MAX_TASK_NOTES_BYTES} UTF-8 bytes; replace them with a concise summary.`);
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const temp = `${file}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(temp, text, { mode: 0o600, flag: "wx" });
        await fs.rename(temp, file);
      } finally { await fs.rm(temp, { force: true }); }
      return text;
    });
    chain = operation.catch(() => {});
    return operation;
  }
  return { file, read, update };
}

export function createTaskNotesTool(store, onUpdate = () => {}) {
  return {
    name: "update_task_notes",
    parallelSafe: false,
    description: "During multi-step investigation, save concise useful findings as they are established, without waiting for the end. Include task context, relevant file paths and line numbers, why inspected files were irrelevant to this task, decisions, uncertainty, and deferred checks as appropriate. Distinguish verified observations from hypotheses and follow-ups; do not record secrets or raw file contents. Append new findings; replace only to consolidate or update the same task; clear or replace unrelated task notes only on user direction. Saved notes are advisory and may become stale. Limit 6000 UTF-8 bytes.",
    parameters: { type: "object", properties: {
      action: { type: "string", enum: ["append", "replace", "clear"], description: "Append findings, replace with a concise updated summary, or clear." },
      content: { type: "string", description: "Concise task findings or follow-up reminders; omitted for clear." },
    }, required: ["action"], additionalProperties: false },
    async execute(args) {
      const text = await store.update(args ?? {});
      onUpdate(text);
      return "Task notes saved outside the workspace.";
    },
  };
}
