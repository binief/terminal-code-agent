/**
 * Context-window accounting.
 *
 * Units: TOKENS. This project intentionally has no tokenizer dependency, so
 * token counts are deterministic estimates: one token per four UTF-8 bytes,
 * rounded up, plus a small fixed overhead per message. The estimate is
 * approximate but conservative enough for budgeting a request.
 *
 * The context limit is applied to the list of messages sent to the LLM:
 *   - system messages are always kept intact;
 *   - the newest non-system "units" (a plain message, or an assistant tool
 *     call message together with its tool results) are kept, oldest first
 *     dropped, until the estimate fits `contextLimit - contextReserveTokens`;
 *   - if even the newest unit does not fit, the largest text content in the
 *     kept messages is truncated until the estimate fits.
 */

export const CHARS_PER_TOKEN = 4;
export const MESSAGE_OVERHEAD_TOKENS = 4;

// Bounded memo for string token estimates. A message list is re-estimated
// several times per step (group sizing, budget pass, truncation loop); long
// tool outputs would otherwise be byte-counted repeatedly.
const ESTIMATE_CACHE_MAX = 2048;
const estimateCache = new Map();

function cachedEstimate(text) {
  const cached = estimateCache.get(text);
  if (cached !== undefined) {
    // Refresh recency so frequently re-counted messages stay cached.
    estimateCache.delete(text);
    estimateCache.set(text, cached);
    return cached;
  }
  const tokens = Math.ceil(Buffer.byteLength(text, "utf8") / CHARS_PER_TOKEN);
  if (estimateCache.size >= ESTIMATE_CACHE_MAX) {
    estimateCache.delete(estimateCache.keys().next().value);
  }
  estimateCache.set(text, tokens);
  return tokens;
}

/**
 * Estimate the token count of a string (or a JSON-serializable value).
 * @param {unknown} value
 * @returns {number}
 */
export function estimateTokens(value) {
  if (value === undefined || value === null) return 0;
  if (typeof value === "string") return value.length === 0 ? 0 : cachedEstimate(value);
  const text = JSON.stringify(value) ?? "";
  if (text.length === 0) return 0;
  return Math.ceil(Buffer.byteLength(text, "utf8") / CHARS_PER_TOKEN);
}

/**
 * Estimate the token count of one chat message (OpenAI-style shape).
 * @param {object} message
 * @returns {number}
 */
export function estimateMessageTokens(message) {
  let total = MESSAGE_OVERHEAD_TOKENS;
  total += estimateTokens(message?.content ?? "");
  if (message?.tool_calls) total += estimateTokens(message.tool_calls);
  if (message?.role === "tool") {
    total += estimateTokens(message.name ?? "");
    total += estimateTokens(message.tool_call_id ?? "");
  }
  return total;
}

/**
 * Estimate the token count of a message list.
 * @param {Array<object>} messages
 * @returns {number}
 */
export function estimateMessagesTokens(messages) {
  if (!Array.isArray(messages)) return 0;
  let total = 0;
  for (const message of messages) total += estimateMessageTokens(message);
  return total;
}

/**
 * Truncate a string so that its UTF-8 encoding is at most `maxBytes`,
 * without leaving a broken multi-byte character at the end.
 *
 * @param {string} text
 * @param {number} maxBytes
 * @returns {string}
 */
export function truncateUtf8(text, maxBytes) {
  if (typeof text !== "string") text = String(text ?? "");
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  if (maxBytes <= 0) return "";
  let end = maxBytes;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  while (end > 0) {
    try {
      return decoder.decode(buf.subarray(0, end));
    } catch {
      end -= 1;
    }
  }
  return "";
}

const TRUNCATION_MARKER = "\n[truncated to fit context limit]";

function truncateContentToBytes(text, maxBytes) {
  const markerBytes = Buffer.byteLength(TRUNCATION_MARKER, "utf8");
  if (maxBytes > markerBytes + 1) {
    return truncateUtf8(text, maxBytes - markerBytes) + TRUNCATION_MARKER;
  }
  return truncateUtf8(text, maxBytes);
}

function groupMessages(messages) {
  const groups = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message?.role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      const group = [message];
      while (i + 1 < messages.length && messages[i + 1]?.role === "tool") {
        i += 1;
        group.push(messages[i]);
      }
      groups.push(group);
    } else {
      groups.push([message]);
    }
  }
  return groups;
}

function groupTokens(group) {
  return group.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
}

/** Preserve user messages verbatim, or fail rather than silently lose a requirement. */
function trimWithUserInstructions(messages, maxTokens) {
  let systemCount = 0;
  while (systemCount < messages.length && messages[systemCount]?.role === "system") systemCount += 1;
  const system = messages.slice(0, systemCount).map((m) => ({ ...m }));
  const groups = groupMessages(messages.slice(systemCount));
  const chosen = new Set();
  for (let i = 0; i < groups.length; i++) {
    if (groups[i].some((m) => m.role === "user")) chosen.add(i);
  }
  // Preserve the newest complete tool group or conversational message.
  if (groups.length && groups.at(-1)[0]?.role !== "tool") chosen.add(groups.length - 1);
  let used = estimateMessagesTokens(system) + [...chosen].reduce((n, i) => n + groupTokens(groups[i]), 0);
  // Apart from pinned user messages, retain a contiguous newest suffix.
  for (let i = groups.length - 1; i >= 0; i--) {
    if (chosen.has(i)) continue;
    if (groups[i][0]?.role === "tool" || used + groupTokens(groups[i]) > maxTokens) break;
    chosen.add(i);
    used += groupTokens(groups[i]);
  }
  const result = [...system, ...groups.flatMap((group, i) => chosen.has(i) ? group.map((m) => ({ ...m })) : [])];
  let tokens = estimateMessagesTokens(result);
  let truncated = false;
  while (tokens > maxTokens) {
    let best = -1;
    let bytes = 0;
    for (let i = system.length; i < result.length; i++) {
      if (result[i].role === "user") continue;
      const size = Buffer.byteLength(result[i].content ?? "", "utf8");
      if (size > bytes) { best = i; bytes = size; }
    }
    if (best < 0) {
      const error = new RangeError("User instructions and the current step cannot fit safely in the context limit. Start a new conversation with a concise task or increase the available context.");
      error.code = "ERR_CONTEXT_INSTRUCTIONS";
      throw error;
    }
    const message = result[best];
    const current = estimateTokens(message.content ?? "");
    const maxBytes = Math.max(0, Math.min(current - 1, current - (tokens - maxTokens)) * CHARS_PER_TOKEN);
    result[best] = { ...message, content: truncateContentToBytes(message.content ?? "", maxBytes) };
    truncated = true;
    tokens = estimateMessagesTokens(result);
  }
  return { messages: result, dropped: messages.length - result.length, truncated, tokens };
}

/**
 * Trim a message list so the estimated token count fits `maxTokens`.
 *
 * The input array is not mutated. Returns a new array of shallow-copied
 * messages. Leading system messages are pinned. The first user message (the
 * task prompt) is pinned as well when there is room for it, so a huge tool
 * output cannot push the original task out of context. Other messages are
 * kept newest-first; tool-call groups are kept atomic so a tool result is
 * never sent without its assistant call. If the kept messages still exceed
 * the budget, their largest text content is truncated.
 *
 * @param {Array<object>} messages
 * @param {{ maxTokens: number, preserveUserMessages?: boolean }} options
 *   When true, preserve all user messages verbatim or throw ERR_CONTEXT_INSTRUCTIONS.
 * @returns {{ messages: Array<object>, dropped: number, truncated: boolean, tokens: number }}
 */
export function trimMessages(messages, options = {}) {
  if (!Array.isArray(messages)) {
    throw new TypeError("trimMessages: messages must be an array.");
  }
  const { maxTokens } = options;
  if (!Number.isInteger(maxTokens) || maxTokens <= 0) {
    throw new TypeError("trimMessages: maxTokens must be a positive integer.");
  }
  if (messages.length === 0) {
    return { messages: [], dropped: 0, truncated: false, tokens: 0 };
  }
  if (options.preserveUserMessages === true) return trimWithUserInstructions(messages, maxTokens);

  // Pin leading system messages.
  let systemCount = 0;
  while (systemCount < messages.length && messages[systemCount]?.role === "system") {
    systemCount += 1;
  }
  const systemMessages = messages.slice(0, systemCount).map((m) => ({ ...m }));
  const rest = messages.slice(systemCount);
  const systemTokens = estimateMessagesTokens(systemMessages);

  const groups = groupMessages(rest);

  // Decide whether the first user message ("task prompt") can be pinned.
  let pinnedUser;
  let pinnedUserGroupIndex = -1;
  if (groups.length > 1 && groups[0].length === 1 && groups[0][0]?.role === "user") {
    const pinnedTokens = estimateMessagesTokens(groups[0]);
    // Pin only when it leaves at least some room for the newest group.
    if (systemTokens + pinnedTokens < maxTokens) {
      pinnedUser = { ...groups[0][0] };
      pinnedUserGroupIndex = 0;
    }
  }

  const pinnedTokens = pinnedUser ? estimateMessagesTokens([pinnedUser]) : 0;
  const firstCandidateGroup = pinnedUser ? 1 : 0;
  let startGroup = groups.length;

  if (groups.length > firstCandidateGroup) {
    // Start with the newest group, then extend backwards while it fits.
    startGroup = groups.length - 1;
    let used = groupTokens(groups[startGroup]);
    for (let g = groups.length - 2; g >= firstCandidateGroup; g--) {
      const candidate = groupTokens(groups[g]);
      if (systemTokens + pinnedTokens + used + candidate <= maxTokens) {
        startGroup = g;
        used += candidate;
      } else {
        break;
      }
    }
    // Never keep an orphaned tool result at the front of the kept suffix.
    while (startGroup < groups.length && groups[startGroup][0]?.role === "tool") {
      startGroup += 1;
    }
  } else if (groups.length === 0) {
    startGroup = 0;
  }

  const keptMessages = groups.slice(startGroup).flat().map((m) => ({ ...m }));
  const keptIndices = new Set();
  // Track which original rest positions were kept so the pinned user message
  // is not duplicated when it is already part of the kept suffix.
  let cursor = 0;
  groups.forEach((group, groupIndex) => {
    if (groupIndex >= startGroup) {
      for (let i = 0; i < group.length; i++) keptIndices.add(cursor + i);
    }
    cursor += group.length;
  });
  const includePinnedUser = pinnedUser && pinnedUserGroupIndex !== -1 && !keptIndices.has(0);

  let dropped = rest.length - keptMessages.length - (includePinnedUser ? 1 : 0);
  let truncated = false;

  let result = [...systemMessages];
  if (includePinnedUser) result.push(pinnedUser);
  result.push(...keptMessages);
  let tokens = estimateMessagesTokens(result);
  let guard = 0;

  while (tokens > maxTokens && guard < 1000) {
    guard += 1;

    // Shrink the largest text content among non-system messages.
    let bestIndex = -1;
    let bestBytes = 0;
    for (let i = systemMessages.length; i < result.length; i++) {
      const bytes = Buffer.byteLength(result[i].content ?? "", "utf8");
      if (bytes > bestBytes) {
        bestBytes = bytes;
        bestIndex = i;
      }
    }

    if (bestIndex === -1) {
      // Nothing left to shrink (only message overhead / tool call payloads remain).
      // Drop all non-system messages so the system prompt alone is sent.
      if (result.length > systemMessages.length) {
        dropped += result.length - systemMessages.length;
        result = [...systemMessages];
        truncated = true;
        tokens = estimateMessagesTokens(result);
      }
      break;
    }

    const message = result[bestIndex];
    const contentTokens = estimateTokens(message.content ?? "");
    const excess = tokens - maxTokens;
    const targetTokens = Math.max(0, contentTokens - excess);
    // Keep strictly below the current byte length to guarantee progress.
    const maxBytes = Math.max(0, Math.min(contentTokens - 1, targetTokens) * CHARS_PER_TOKEN);
    const nextContent = truncateContentToBytes(message.content ?? "", maxBytes);
    result[bestIndex] = { ...message, content: nextContent };
    truncated = true;
    tokens = estimateMessagesTokens(result);
  }

  return { messages: result, dropped, truncated, tokens };
}
