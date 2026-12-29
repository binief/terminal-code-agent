/**
 * Context-window accounting.
 *
 * Units: TOKENS. This project intentionally has no tokenizer dependency, so
 * token counts are deterministic estimates: one token per four UTF-8 bytes,
 * rounded up, plus a small fixed overhead per message. The estimate is
 * approximate and may undercount; provider tokenization can differ.
 *
 * The agent sends complete messages or stops when its estimated budget is
 * exceeded. Automatic compaction is handled explicitly by the agent.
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

/** Approximate prompt and usable budget for auto-compaction, including schemas.
 * The margin is heuristic, not a provider token count. Honor explicit output
 * limits when set; otherwise reserve 10% for the response, plus 10% safety.
 */
export function estimateRequestBudget({ messages, tools, contextLimit, extraBody }) {
  const promptTokens = estimateMessagesTokens(messages) + estimateTokens(tools ?? []);
  const outputValues = [extraBody?.max_tokens, extraBody?.max_completion_tokens, extraBody?.max_output_tokens]
    .filter((value) => Number.isInteger(value) && value > 0);
  const responseReserve = outputValues.length ? Math.max(...outputValues) : Math.ceil(contextLimit * 0.10);
  const safetyReserve = Math.ceil(contextLimit * 0.10);
  return { promptTokens, responseReserve, safetyReserve, promptBudget: Math.max(0, contextLimit - responseReserve - safetyReserve) };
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

/** Compatibility helper: return the complete conversation or fail on overflow. */
export function trimMessages(messages, options = {}) {
  if (!Array.isArray(messages)) throw new TypeError("trimMessages: messages must be an array.");
  const { maxTokens } = options;
  if (!Number.isInteger(maxTokens) || maxTokens <= 0) throw new TypeError("trimMessages: maxTokens must be a positive integer.");
  const tokens = estimateMessagesTokens(messages);
  if (tokens > maxTokens) {
    const error = new RangeError(`Conversation exceeds the context limit (estimated ${tokens} tokens; limit ${maxTokens}). No content was pruned.`);
    error.code = "ERR_CONTEXT_INSTRUCTIONS";
    throw error;
  }
  return { messages: messages.map((message) => ({ ...message })), dropped: 0, truncated: false, tokens };
}
