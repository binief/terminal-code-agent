/**
 * Persistent cache of reader-subagent reports, so a new session does not
 * pay an LLM call to re-read a file that has not changed since an earlier
 * session read it for the same purpose.
 *
 * Layout (outside the workspace, `cache.dir` — default
 * `<user config dir>/cache`):
 *
 *   <dir>/<workspace hash>/index.json      one index per workspace
 *   <dir>/<workspace hash>/<entry key>.json the report itself
 *
 * An entry is keyed by (relative path, normalized purpose, model, reader
 * prompt hash) and remembers the file's size, mtime and SHA-256. A lookup
 * is a hit only when the current content has the same size and the same
 * SHA-256 (the hash is always checked — it is computed from text that is
 * already in memory); a changed mtime alone, e.g. after `git checkout`
 * touched the file, keeps the entry and refreshes the mtime. Any content
 * change is a miss and the entry is overwritten by the fresh report.
 * Eviction: entries older than `maxAgeDays` or beyond `maxBytes` (least
 * recently hit first).
 *
 * The cache never throws into the agent: an unreadable or unwritable
 * directory disables it for the session and is reported once through
 * `onEvent`.
 */

import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

export const CACHE_FORMAT = 1;

export function hashText(text) {
  return createHash("sha256").update(text).digest("hex");
}

export function normalizePurpose(purpose) {
  return String(purpose ?? "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[\s.!?;:,]+$/g, "")
    .trim();
}

export function workspaceKey(workspace) {
  const root = path.resolve(workspace);
  return `${path.basename(root).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 32) || "ws"}-${createHash("sha1").update(root).digest("hex").slice(0, 12)}`;
}

async function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, data, "utf8");
  await fs.rename(tmp, file);
}

/**
 * @param {{
 *   dir: string, workspace: string, model?: string, promptHash?: string,
 *   maxBytes?: number, maxAgeDays?: number, enabled?: boolean,
 *   onEvent?: (event: object) => void, now?: () => number,
 * }} options
 */
export function createReportCache({ dir, workspace, model = "", promptHash = "", maxBytes = 50 * 1024 * 1024, maxAgeDays = 30, enabled = true, onEvent, now = Date.now }) {
  const root = path.resolve(workspace);
  const wsDir = path.join(path.resolve(dir), workspaceKey(root));
  const indexFile = path.join(wsDir, "index.json");
  let index = null; // { format, workspace, entries: { [key]: meta } }
  let disabledReason = enabled ? null : "cache.enabled is false";
  let loading = null;

  const emit = (event) => {
    try {
      onEvent?.(event);
    } catch {
      // Observers must not break reads.
    }
  };
  const disable = (reason, error) => {
    if (!disabledReason) {
      disabledReason = `${reason}${error?.code ? ` (${error.code})` : ""}`;
      emit({ type: "report_cache", action: "disabled", reason: disabledReason, dir: wsDir });
    }
  };

  async function load() {
    if (index) return index;
    if (!loading) {
      loading = (async () => {
        try {
          const parsed = JSON.parse(await fs.readFile(indexFile, "utf8"));
          index = parsed && parsed.format === CACHE_FORMAT && parsed.entries ? parsed : { format: CACHE_FORMAT, workspace: root, entries: {} };
        } catch (error) {
          if (error?.code !== "ENOENT") disable(`cannot read ${indexFile}`, error);
          index = { format: CACHE_FORMAT, workspace: root, entries: {} };
        }
        return index;
      })();
    }
    return loading;
  }

  async function save() {
    try {
      await fs.mkdir(wsDir, { recursive: true });
      await writeAtomic(indexFile, JSON.stringify(index));
    } catch (error) {
      disable(`cannot write ${indexFile}`, error);
    }
  }

  const entryKey = (relPath, purpose) => hashText(`${relPath}\0${normalizePurpose(purpose)}\0${model}\0${promptHash}`).slice(0, 32);

  async function evict() {
    const entries = Object.entries(index.entries);
    const cutoff = now() - maxAgeDays * 86_400_000;
    const removed = [];
    for (const [key, meta] of entries) {
      if ((meta.lastHitAt ?? meta.createdAt ?? 0) < cutoff) removed.push(key);
    }
    let bytes = entries.reduce((sum, [key, meta]) => (removed.includes(key) ? sum : sum + (meta.bytes ?? 0)), 0);
    if (bytes > maxBytes) {
      const byAge = entries.filter(([key]) => !removed.includes(key)).sort((a, b) => (a[1].lastHitAt ?? 0) - (b[1].lastHitAt ?? 0));
      for (const [key, meta] of byAge) {
        if (bytes <= maxBytes) break;
        removed.push(key);
        bytes -= meta.bytes ?? 0;
      }
    }
    for (const key of removed) {
      const file = path.join(wsDir, `${key}.json`);
      delete index.entries[key];
      await fs.rm(file, { force: true }).catch(() => {});
    }
    return removed.length;
  }

  return {
    dir: wsDir,
    get enabled() {
      return !disabledReason;
    },
    get disabledReason() {
      return disabledReason;
    },
    /**
     * Look up a report for the current version of a file.
     * @param {{ relPath: string, purpose: string, size: number, mtimeMs: number, text: string }} file
     * @returns {Promise<{ report: string, createdAt: number, revalidated: boolean } | null>}
     */
    async get({ relPath, purpose, size, mtimeMs, text }) {
      if (disabledReason) return null;
      await load();
      if (disabledReason) return null;
      const key = entryKey(relPath, purpose);
      const meta = index.entries[key];
      if (!meta) return null;
      if (meta.size !== size || meta.sha256 !== hashText(text)) {
        emit({ type: "report_cache", action: "stale", path: relPath, purpose });
        return null;
      }
      // Same content, new mtime (checkout, touch): keep the entry current.
      const revalidated = meta.mtimeMs !== mtimeMs;
      meta.mtimeMs = mtimeMs;
      let stored;
      try {
        stored = JSON.parse(await fs.readFile(path.join(wsDir, `${key}.json`), "utf8"));
      } catch {
        delete index.entries[key];
        await save();
        return null;
      }
      meta.lastHitAt = now();
      meta.hits = (meta.hits ?? 0) + 1;
      await save();
      emit({ type: "report_cache", action: "hit", path: relPath, purpose, createdAt: stored.createdAt, revalidated });
      return { report: stored.report, createdAt: stored.createdAt, revalidated };
    },
    /** Store a fresh report for this file version. */
    async set({ relPath, purpose, size, mtimeMs, text, report }) {
      if (disabledReason) return false;
      await load();
      if (disabledReason) return false;
      const key = entryKey(relPath, purpose);
      const createdAt = now();
      const record = { format: CACHE_FORMAT, path: relPath, purpose, model, promptHash, size, mtimeMs, sha256: hashText(text), createdAt, report };
      const data = JSON.stringify(record);
      try {
        await fs.mkdir(wsDir, { recursive: true });
        await writeAtomic(path.join(wsDir, `${key}.json`), data);
      } catch (error) {
        disable(`cannot write ${wsDir}`, error);
        return false;
      }
      index.entries[key] = {
        path: relPath,
        purpose,
        model,
        promptHash,
        size,
        mtimeMs,
        sha256: record.sha256,
        bytes: Buffer.byteLength(data, "utf8"),
        createdAt,
        lastHitAt: createdAt,
        hits: 0,
      };
      const evicted = await evict();
      await save();
      emit({ type: "report_cache", action: "store", path: relPath, purpose, evicted });
      return !disabledReason;
    },
    /**
     * Purposes for which the current version of a file already has a cached
     * report (used to tell the model what exists on a miss).
     * @returns {Promise<string[]>}
     */
    async purposesFor({ relPath, size, mtimeMs, text }) {
      if (disabledReason) return [];
      await load();
      const purposes = [];
      let hash = null;
      for (const meta of Object.values(index.entries)) {
        // Only reports this very agent (model + reader prompt) could get back.
        if (meta.path !== relPath || meta.size !== size || meta.model !== model || meta.promptHash !== promptHash) continue;
        hash ??= hashText(text);
        if (meta.sha256 !== hash) continue;
        purposes.push(meta.purpose);
      }
      return purposes;
    },
    /** Entries and bytes for this workspace. */
    async stats() {
      await load();
      const entries = Object.values(index.entries);
      return {
        dir: wsDir,
        entries: entries.length,
        bytes: entries.reduce((sum, meta) => sum + (meta.bytes ?? 0), 0),
        hits: entries.reduce((sum, meta) => sum + (meta.hits ?? 0), 0),
        files: new Set(entries.map((meta) => meta.path)).size,
        disabledReason,
      };
    },
    /** Remove every entry of this workspace. */
    async clear() {
      index = { format: CACHE_FORMAT, workspace: root, entries: {} };
      await fs.rm(wsDir, { recursive: true, force: true });
    },
  };
}

/**
 * Summarize every workspace cache under `dir` (for `cache status`), and
 * delete them all (for `cache clear`).
 */
export async function inspectCacheDir(dir) {
  const result = { dir: path.resolve(dir), workspaces: [], entries: 0, bytes: 0 };
  let names;
  try {
    names = await fs.readdir(result.dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return result;
    throw error;
  }
  for (const entry of names) {
    if (!entry.isDirectory()) continue;
    try {
      const index = JSON.parse(await fs.readFile(path.join(result.dir, entry.name, "index.json"), "utf8"));
      const metas = Object.values(index.entries ?? {});
      const bytes = metas.reduce((sum, meta) => sum + (meta.bytes ?? 0), 0);
      const lastHitAt = metas.reduce((max, meta) => Math.max(max, meta.lastHitAt ?? 0), 0);
      result.workspaces.push({ name: entry.name, workspace: index.workspace, entries: metas.length, bytes, lastHitAt });
      result.entries += metas.length;
      result.bytes += bytes;
    } catch {
      result.workspaces.push({ name: entry.name, workspace: null, entries: 0, bytes: 0, lastHitAt: 0, unreadable: true });
    }
  }
  return result;
}

export async function clearCacheDir(dir) {
  const before = await inspectCacheDir(dir);
  for (const ws of before.workspaces) {
    await fs.rm(path.join(before.dir, ws.name), { recursive: true, force: true });
  }
  return before;
}
