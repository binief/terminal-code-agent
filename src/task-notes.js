import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { taskStatusPath } from "./task-status.js";
import { ToolError } from "./errors.js";

export const MAX_TASK_NOTES_BYTES = 6000; // Default, kept for existing callers.
export const MIN_CONFIG_TASK_NOTES_BYTES = 256;
export const MAX_CONFIG_TASK_NOTES_BYTES = 65536;
// Includes JSON escaping for two maximum-sized notes plus bounded evidence.
export const MAX_PENDING_TASK_NOTES_BYTES = 1_000_000;

// Notes are independent of both the report cache and the existing checkpoint.
export function createTaskNotesStore(workspace, env = process.env, sessionId = randomUUID(), { maxBytes = MAX_TASK_NOTES_BYTES } = {}) {
  if (!Number.isInteger(maxBytes) || maxBytes < MIN_CONFIG_TASK_NOTES_BYTES || maxBytes > MAX_CONFIG_TASK_NOTES_BYTES) throw new RangeError(`Task notes maxBytes must be an integer between ${MIN_CONFIG_TASK_NOTES_BYTES} and ${MAX_CONFIG_TASK_NOTES_BYTES}.`);
  const file = path.join(path.dirname(taskStatusPath(workspace, env, sessionId)), "TASK_NOTES.md");
  const pendingFile = path.join(path.dirname(file), "TASK_NOTES_PENDING.json");
  let chain = Promise.resolve();
  const serial = (operation) => { const next = chain.then(operation); chain = next.catch(() => {}); return next; };
  async function atomicWrite(target, text) {
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const temp = `${target}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temp, text, { mode: 0o600, flag: "wx" });
      await fs.rename(temp, target);
    } finally { await fs.rm(temp, { force: true }); }
  }
  async function read() {
    let handle;
    try {
      handle = await fs.open(file, "r");
      const stat = await handle.stat();
      if (stat.size > maxBytes) throw new Error(`Task notes exceed ${maxBytes} bytes; shorten them before resuming or increase taskNotes.maxBytes.`);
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
    return serial(async () => {
      const existing = await read();
      const text = action === "clear" ? "" : action === "append" ? [existing.trimEnd(), content.trim()].filter(Boolean).join("\n\n") + "\n" : content.trim() + "\n";
      if (Buffer.byteLength(text, "utf8") > maxBytes) throw new ToolError(`Task notes exceed ${maxBytes} UTF-8 bytes; replace them with a concise summary.`);
      await atomicWrite(file, text);
      return text;
    });
  }
  async function readPending() {
    let handle;
    try {
      handle = await fs.open(pendingFile, "r");
      if ((await handle.stat()).size > MAX_PENDING_TASK_NOTES_BYTES) throw new Error("Pending notes are too large; review the pending file manually.");
      const value = JSON.parse(await handle.readFile("utf8"));
      if (!value || value.version !== 1 || typeof value.task !== "string" || typeof value.evidence !== "string" || !Number.isInteger(value.count) || value.count < 1 || (value.prepared !== null && typeof value.prepared !== "string") || (value.base !== null && typeof value.base !== "string")) throw new Error("Invalid pending notes; review the pending file manually.");
      return value;
    } catch (error) { if (error.code === "ENOENT") return null; throw error; }
    finally { await handle?.close(); }
  }
  return {
    file, pendingFile, maxBytes, read, update, readPending,
    writePending(value) {
      const data = JSON.stringify(value);
      if (Buffer.byteLength(data, "utf8") > MAX_PENDING_TASK_NOTES_BYTES) throw new ToolError("Pending notes exceed the storage limit.");
      return serial(() => atomicWrite(pendingFile, data));
    },
    clearPending() { return serial(() => fs.rm(pendingFile, { force: true })); },
  };
}

export function createTaskNotesTool(store, onUpdate = () => {}) {
  return {
    name: "update_task_notes",
    parallelSafe: false,
    description: `During multi-step investigation, save concise useful findings as they are established, without waiting for the end. Include task context, relevant file paths and line numbers, why inspected files were irrelevant to this task, decisions, uncertainty, and deferred checks as appropriate. Distinguish verified observations from hypotheses and follow-ups; do not record secrets or raw file contents. Append new findings; replace only to consolidate or update the same task; clear or replace unrelated task notes only on user direction. Saved notes are advisory and may become stale. Limit ${store.maxBytes ?? MAX_TASK_NOTES_BYTES} UTF-8 bytes.`,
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
