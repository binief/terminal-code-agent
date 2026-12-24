/**
 * Read coverage: which lines of which file version have already been
 * returned to the model during the current run, and are therefore still in
 * its context.
 *
 * Both `read_file` variants consult it for exact-range reads
 * (`offset` + `limit`): a range that is already covered in full is refused
 * without content, and a partially covered range returns only the lines not
 * seen yet. This is what breaks the "read 108-125, then 108-124, then
 * 108-123…" pattern a small model falls into once its context is full of
 * its own earlier reads — every such call used to succeed and hand back the
 * same lines again.
 *
 * Entries are tagged with the tool call id that produced them, so the agent
 * can drop the coverage of tool results that context trimming removed from
 * the request: lines the model can no longer see may legitimately be read
 * again.
 */

/** Merge a list of inclusive [first, last] ranges into sorted, disjoint ranges. */
export function mergeRanges(ranges) {
  const sorted = ranges
    .filter((r) => Array.isArray(r) && Number.isInteger(r[0]) && Number.isInteger(r[1]) && r[1] >= r[0])
    .map((r) => [r[0], r[1]])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  for (const range of sorted) {
    const last = merged.at(-1);
    if (last && range[0] <= last[1] + 1) {
      if (range[1] > last[1]) last[1] = range[1];
    } else {
      merged.push(range);
    }
  }
  return merged;
}

/** Parts of [first, last] that are NOT inside any of the (merged) ranges. */
export function subtractRanges(first, last, merged) {
  const out = [];
  let cursor = first;
  for (const [a, b] of merged) {
    if (b < cursor) continue;
    if (a > last) break;
    if (a > cursor) out.push([cursor, a - 1]);
    cursor = Math.max(cursor, b + 1);
    if (cursor > last) break;
  }
  if (cursor <= last) out.push([cursor, last]);
  return out;
}

/** "108-153, 218-275" (a one-line range prints as "42"). */
export function formatRanges(ranges) {
  return ranges.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(", ");
}

/**
 * Key identifying one version of one file; coverage of an edited file is
 * naturally forgotten because its key changes.
 */
export function fileVersionKey(absolutePath, stats) {
  return `${absolutePath}\u0000${stats?.mtimeMs ?? ""}\u0000${stats?.size ?? ""}`;
}

export function createReadCoverage() {
  const files = new Map(); // fileKey -> { entries: Array<{ first, last, callId }>, refusals: number }
  // One recovery read per unchanged file version, even if the edit fails repeatedly.
  const editRecovery = new Map();

  function entry(fileKey) {
    let file = files.get(fileKey);
    if (!file) {
      file = { entries: [], refusals: 0 };
      files.set(fileKey, file);
    }
    return file;
  }

  return {
    /** Offer one targeted recovery read after an exact-match failure; returns false on later failures. */
    offerEditRecovery(fileKey, nearLine) {
      if (!fileKey || editRecovery.has(fileKey)) return false;
      editRecovery.set(fileKey, { nearLine, available: true });
      return true;
    },
    /** Consume the offer only for a bounded window containing the near match, if known. */
    takeEditRecovery(fileKey, first, last) {
      const offer = editRecovery.get(fileKey);
      if (!offer?.available || last < first || last - first + 1 > 100) return false;
      if (Number.isInteger(offer.nearLine) && (offer.nearLine < first || offer.nearLine > last)) return false;
      offer.available = false;
      return true;
    },
    editRecoveryHint(fileKey) {
      const offer = editRecovery.get(fileKey);
      if (!offer?.available) return "";
      return ` A one-time recovery read is available: request at most 100 lines${Number.isInteger(offer.nearLine) ? ` including line ${offer.nearLine}` : ""}.`;
    },
    /** Remember that lines first..last of this file version were returned by tool call `callId`. */
    record({ fileKey, first, last, callId }) {
      if (!fileKey || !Number.isInteger(first) || !Number.isInteger(last) || last < first) return;
      entry(fileKey).entries.push({ first, last, callId: callId ?? null });
    },
    /** Merged ranges of this file version that are currently in context. */
    ranges(fileKey) {
      const file = files.get(fileKey);
      return file ? mergeRanges(file.entries.map((e) => [e.first, e.last])) : [];
    },
    /**
     * Split a requested range into what is new and what was already shown.
     * @returns {{ fresh: number[][], seen: number[][], shown: number[][] }}
     *   `fresh`: sub-ranges to return; `seen`: sub-ranges to omit; `shown`:
     *   everything of this file already in context (for the note).
     */
    plan(fileKey, first, last) {
      const shown = this.ranges(fileKey);
      const fresh = subtractRanges(first, last, shown);
      const seen = shown.map(([a, b]) => [Math.max(a, first), Math.min(b, last)]).filter(([a, b]) => a <= b);
      return { fresh, seen, shown };
    },
    /** Count a refused (fully covered) read of this file; returns the new count. */
    refused(fileKey) {
      const file = entry(fileKey);
      file.refusals += 1;
      return file.refusals;
    },
    /**
     * Forget coverage produced by tool calls that are no longer in the
     * request (context trimming dropped them). Entries without a call id
     * are kept.
     */
    retain(keptCallIds) {
      if (!(keptCallIds instanceof Set)) return;
      for (const [key, file] of files) {
        file.entries = file.entries.filter((e) => e.callId === null || keptCallIds.has(e.callId));
        if (file.entries.length === 0 && file.refusals === 0) files.delete(key);
      }
    },
    /** For tests and diagnostics. */
    stats() {
      return Object.fromEntries([...files].map(([key, file]) => [key, { ranges: this.ranges(key), refusals: file.refusals }]));
    },
  };
}

/**
 * Message for a read whose every line is already in context. Shared by both
 * readers so the model sees one consistent instruction.
 */
export function coveredReadMessage({ relPath, first, last, shown, refusals }) {
  const range = first === last ? `line ${first}` : `lines ${first}-${last}`;
  let message =
    `${range} of ${relPath} ${first === last ? "was" : "were"} already returned in full by earlier read_file calls in this conversation ` +
    `(lines ${formatRanges(shown)} are in your context). Nothing new to read: use the lines you already have, ` +
    "or proceed with an edit or your answer.";
  if (refusals >= 3) {
    message += ` This is refused read #${refusals} of ${relPath}; stop re-reading it.`;
  }
  return message;
}
