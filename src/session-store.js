import { promises as fs } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";

import { workspaceKey } from "./report-cache.js";
import { CONTINUE_MESSAGE } from "./agent.js";

/**
 * Saved chat sessions: the conversation history of a chat, written to disk
 * after every turn so it survives the end of the process and can be resumed
 * (`terminal-code-agent --resume`, `/load`, or `/continue` after an
 * interrupted run).
 *
 * Layout: `<dir>/<workspace key>/<session id>.json`, one subfolder per
 * workspace (same key scheme as the report cache: `<basename>-<12 hex>`), so
 * sessions of different projects never mix. Files are written atomically
 * (temp file + rename) with mode 0600 — they contain file contents the
 * model read. Only the `keep` newest sessions of a workspace are retained.
 *
 * A session record:
 *   { format, id, workspace, model, createdAt, updatedAt, turns, lastTask,
 *     resumable, state: { version, messages, pendingNudge } }
 */

export const SESSION_FORMAT = 1;

function pad(n, width = 2) {
  return String(n).padStart(width, "0");
}

/**
 * `20261217-093012-k3f9` style id: local time (sortable, readable) plus a
 * short random suffix so two chats started in the same second never share
 * a file.
 */
export function sessionIdFor(date = new Date()) {
  const stamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  return `${stamp}-${randomBytes(3).toString("base64url").replace(/[^a-z0-9]/gi, "x").slice(0, 4).toLowerCase()}`;
}

function isValidId(id) {
  return typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id);
}

/** First user message of a saved history, or null. */
function firstTask(messages) {
  const first = messages.find((message) => message.role === "user" && typeof message.content === "string");
  return first ? first.content : null;
}

/** Last real user message of a saved history (not the /continue placeholder), or null. */
function lastTask(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === "user" && typeof message.content === "string" && message.content !== CONTINUE_MESSAGE) return message.content;
  }
  return null;
}

/**
 * @param {{ dir: string, workspace: string, keep?: number, enabled?: boolean, now?: () => Date }} options
 */
export function createSessionStore({ dir, workspace, keep = 20, enabled = true, now = () => new Date() }) {
  const folder = path.join(dir, workspaceKey(workspace));
  const fileFor = (id) => path.join(folder, `${id}.json`);

  async function readRecord(file) {
    let record;
    try {
      record = JSON.parse(await fs.readFile(file, "utf8"));
    } catch {
      return null;
    }
    if (!record || typeof record !== "object" || record.format !== SESSION_FORMAT || !record.state || !Array.isArray(record.state.messages)) {
      return null;
    }
    return record;
  }

  /** Drop the oldest sessions beyond `keep`. Never throws. */
  async function prune(protectId = null, preserveIds = []) {
    try {
      const all = await list();
      const protectedIds = new Set([protectId, ...preserveIds].filter(Boolean));
      const excess = all.filter((entry) => !protectedIds.has(entry.id)).slice(Math.max(0, keep - protectedIds.size));
      for (const entry of excess) {
        await fs.rm(fileFor(entry.id), { force: true });
      }
    } catch {
      // Pruning is best effort.
    }
  }

  /**
   * Summaries of the saved sessions of this workspace, newest first.
   * @returns {Promise<Array<{ id: string, updatedAt: string, createdAt: string, turns: number, messages: number, firstTask: string|null, lastTask: string|null, resumable: boolean, model: string|null }>>}
   */
  async function list() {
    let names;
    try {
      names = await fs.readdir(folder);
    } catch {
      return [];
    }
    const entries = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const record = await readRecord(path.join(folder, name));
      if (!record) continue;
      entries.push({
        id: record.id ?? name.slice(0, -5),
        updatedAt: record.updatedAt,
        createdAt: record.createdAt,
        turns: record.turns ?? 0,
        messages: record.state.messages.length,
        firstTask: firstTask(record.state.messages),
        lastTask: record.lastTask ?? lastTask(record.state.messages),
        resumable: record.state.pendingNudge === true,
        model: record.model ?? null,
      });
    }
    entries.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)) || b.id.localeCompare(a.id));
    return entries;
  }

  return {
    enabled: enabled !== false,
    dir: folder,
    newId: () => sessionIdFor(now()),
    isValidId,
    list,

    /** The newest session (or the newest resumable one when `resumableOnly`). */
    async latest({ resumableOnly = false } = {}) {
      const entries = await list();
      return entries.find((entry) => !resumableOnly || entry.resumable) ?? null;
    },

    /** Full record of one session, or null when it does not exist / is unreadable. */
    async load(id) {
      if (!isValidId(id)) return null;
      return readRecord(fileFor(id));
    },

    /**
     * Save a session. `turns` counts the user messages sent in this chat.
     * Returns the record written, or null when the store is disabled.
     *
     * @param {{ id: string, state: { version: number, messages: Array<object>, pendingNudge: boolean }, model?: string|null, createdAt?: string, turns?: number }} session
     */
    async save({ id, state, model = null, createdAt, turns, preserveIds = [] }) {
      if (enabled === false) return null;
      if (!isValidId(id)) throw new Error(`Invalid session id "${id}".`);
      const timestamp = now().toISOString();
      const record = {
        format: SESSION_FORMAT,
        id,
        workspace: path.resolve(workspace),
        model,
        createdAt: createdAt ?? timestamp,
        updatedAt: timestamp,
        turns: Number.isInteger(turns) ? turns : state.messages.filter((message) => message.role === "user").length,
        lastTask: lastTask(state.messages),
        resumable: state.pendingNudge === true,
        state,
      };
      await fs.mkdir(folder, { recursive: true, mode: 0o700 });
      const file = fileFor(id);
      const tmp = `${file}.${process.pid}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(record), { encoding: "utf8", mode: 0o600 });
      await fs.rename(tmp, file);
      await prune(id, preserveIds);
      return record;
    },

    /** Delete one session. Resolves to true when a file was removed. */
    async remove(id) {
      if (!isValidId(id)) return false;
      try {
        await fs.rm(fileFor(id));
        return true;
      } catch {
        return false;
      }
    },
  };
}

/** Human-readable age: "just now", "5 min ago", "3 h ago", "2 days ago". */
export function formatAge(isoDate, now = Date.now()) {
  const then = Date.parse(isoDate);
  if (!Number.isFinite(then)) return "unknown time";
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}
