import { LlmError } from "./errors.js";
import { preparePromptCache, isUnsupportedPromptCacheResponse } from "./prompt-cache.js";

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504]);

/**
 * Wait for `ms`, but return early on abort so a cancelled run is not held up
 * by retry backoff. The next loop iteration notices the aborted signal.
 */
function sleep(ms, signal) {
  if (!(ms > 0) || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener?.("abort", finish, { once: true });
  });
}

export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

/**
 * Fail fast when the LLM server cannot be reached at all. Opens a plain TCP
 * connection to the endpoint's host:port with its own short timeout
 * (`llm.connectTimeoutMs`), independent of the (long) response timeout, so
 * an unreachable or down server is reported in seconds rather than after
 * `llm.timeoutMs`. The connection is closed immediately; the real request
 * follows. Skipped for `connectTimeoutMs <= 0`.
 */
export async function assertReachable(url, connectTimeoutMs, signal) {
  if (!(connectTimeoutMs > 0)) return;
  let target;
  try {
    target = new URL(url);
  } catch {
    return; // Let fetch report the malformed URL.
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") return;
  const port = Number(target.port) || (target.protocol === "https:" ? 443 : 80);
  const host = target.hostname.replace(/^\[|\]$/g, "");
  const { connect } = await import("node:net");
  await new Promise((resolve, reject) => {
    const socket = connect({ host, port });
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      socket.destroy();
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => {
      const error = new Error(`Connect timeout: no TCP connection to ${host}:${port} within ${connectTimeoutMs}ms`);
      error.code = "UND_ERR_CONNECT_TIMEOUT";
      finish(error);
    }, connectTimeoutMs);
    const onAbort = () => {
      const error = new Error("The operation was aborted");
      error.name = "AbortError";
      error.code = "ABORT_ERR";
      finish(error);
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener?.("abort", onAbort, { once: true });
    socket.once("connect", () => finish());
    socket.once("error", (error) => finish(error));
  });
}

function retryDelayMs(attempt) {
  return Math.min(500 * 2 ** attempt, 8_000);
}

/**
 * Node's built-in fetch (undici) gives up waiting for the response headers
 * after 300 s (`UND_ERR_HEADERS_TIMEOUT`) and for the next body chunk after
 * 300 s (`UND_ERR_BODY_TIMEOUT`) — regardless of the AbortSignal — so a slow
 * model that needs more than five minutes before its first byte failed even
 * with a large `llm.timeoutMs`. The agent enforces its own limits
 * (`llm.connectTimeoutMs`, `llm.timeoutMs`), so LLM requests go through a
 * dispatcher with those built-in limits disabled. Node does not export
 * undici's `Agent` class; it is reached through the global dispatcher that
 * fetch installs. Where that is not available (other runtimes, a custom
 * `fetchImpl`) fetch's defaults apply and the error message explains them.
 */
const UNDICI_GLOBAL_DISPATCHER = Symbol.for("undici.globalDispatcher.1");
let longRequestDispatcher;

export async function getLongRequestDispatcher(fetchImpl = globalThis.fetch) {
  if (fetchImpl !== globalThis.fetch || typeof fetchImpl !== "function") return undefined;
  if (longRequestDispatcher !== undefined) return longRequestDispatcher ?? undefined;
  try {
    if (!globalThis[UNDICI_GLOBAL_DISPATCHER]) {
      // fetch installs its global dispatcher on first use; a data: URL does not touch the network.
      await fetchImpl("data:,").then((response) => response.body?.cancel()).catch(() => {});
    }
    const Agent = globalThis[UNDICI_GLOBAL_DISPATCHER]?.constructor;
    longRequestDispatcher = typeof Agent === "function" ? new Agent({ headersTimeout: 0, bodyTimeout: 0 }) : null;
  } catch {
    longRequestDispatcher = null;
  }
  return longRequestDispatcher ?? undefined;
}

/** Test hook: forget the cached dispatcher so the next request builds a new one. */
export function resetLongRequestDispatcher() {
  longRequestDispatcher = undefined;
}

/**
 * Forward an external AbortSignal to an internal controller.
 * Returns a cleanup function that removes the listener.
 */
function linkExternalSignal(externalSignal, controller) {
  if (!externalSignal || typeof externalSignal.addEventListener !== "function") {
    return () => {};
  }
  if (externalSignal.aborted) {
    controller.abort();
    return () => {};
  }
  const onAbort = () => controller.abort();
  externalSignal.addEventListener("abort", onAbort, { once: true });
  return () => externalSignal.removeEventListener("abort", onAbort);
}

function buildHeaders(llm, accept = "application/json", authHeaders = {}) {
  const headers = {
    "content-type": "application/json",
    accept,
    ...authHeaders,
    ...(llm.headers ?? {}),
  };
  if (llm.apiKey) {
    if (!Object.keys(headers).some((key) => key.toLowerCase() === "authorization")) {
      headers.authorization = `Bearer ${llm.apiKey}`;
    }
  }
  return headers;
}

/**
 * Work out the URL and headers for one request attempt.
 *
 * `llm.auth` is an optional provider hook (`{ resolve({ signal, messages }),
 * invalidate() }`, see src/copilot.js) for endpoints whose credentials are
 * short-lived and must never sit in the config: `resolve` returns `{ url?,
 * headers? }` freshly for every attempt, so a retried request picks up a
 * refreshed token. An explicit `llm.url` still wins over the provider's URL.
 */
async function resolveRequestTarget(llm, accept, { signal, messages, stream }) {
  if (!llm.auth || typeof llm.auth.resolve !== "function") {
    return { url: llm.url, headers: buildHeaders(llm, accept) };
  }
  let resolved;
  try {
    resolved = await llm.auth.resolve({ signal, messages, stream });
  } catch (error) {
    if (error instanceof LlmError) throw error;
    throw new LlmError(`Could not prepare LLM credentials: ${error?.message ?? error}`, { cause: error });
  }
  const url = typeof llm.url === "string" && llm.url.length > 0 ? llm.url : resolved?.url;
  if (typeof url !== "string" || url.length === 0) {
    throw new LlmError("LLM configuration is missing a URL (neither llm.url nor the provider supplied one).");
  }
  return { url, headers: buildHeaders(llm, accept, resolved?.headers ?? {}) };
}

/**
 * After an HTTP 401 with a provider hook, drop its cached credentials once
 * and signal that the attempt should be repeated with fresh ones.
 */
function shouldRetryUnauthorized(llm, response, state) {
  if (response.status !== 401 || state.authRetried) return false;
  if (!llm.auth || typeof llm.auth.invalidate !== "function") return false;
  state.authRetried = true;
  llm.auth.invalidate();
  return true;
}

/**
 * Turn a failed `fetch` into a precise, actionable reason. Node's fetch
 * reports every network failure as "fetch failed" with the real cause nested
 * underneath (ECONNREFUSED, ENOTFOUND, undici connect timeout, TLS errors…).
 */
export function describeFetchFailure(error, { url, timeoutMs, connectTimeoutMs, timedOut = false } = {}) {
  if (timedOut) {
    return (
      `no response within ${timeoutMs}ms (llm.timeoutMs). The server accepted the connection but did not answer in time: ` +
      "it may still be loading the model or be overloaded. Increase llm.timeoutMs if the model is slow to start."
    );
  }
  const chain = [];
  let current = error;
  while (current && chain.length < 5) {
    chain.push(current);
    current = current.cause;
  }
  const codes = chain.map((e) => e?.code).filter((code) => typeof code === "string");
  const code = codes.at(-1) ?? codes[0];
  const detail = chain.map((e) => e?.message).filter((m) => typeof m === "string" && m !== "fetch failed").at(-1);
  const hint = "Is the LLM server running and llm.url correct?";
  switch (code) {
    case "ECONNREFUSED":
      return `connection refused${detail ? ` (${detail})` : ""}. ${hint}`;
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return `host not found${detail ? ` (${detail})` : ""}. Check the hostname in llm.url.`;
    case "UND_ERR_CONNECT_TIMEOUT":
    case "ETIMEDOUT": {
      const extra = detail && !/^Connect timeout/i.test(detail) ? ` (${detail})` : "";
      return `connection timed out${connectTimeoutMs ? ` after ${connectTimeoutMs}ms (llm.connectTimeoutMs)` : ""}${extra}. ${hint}`;
    }
    case "UND_ERR_HEADERS_TIMEOUT":
      return (
        `the HTTP client stopped waiting for the response headers (${detail ?? code}) before llm.timeoutMs (${timeoutMs}ms) expired. ` +
        "Node's fetch waits at most 300 s for the first byte unless the agent's long-request dispatcher is available (Node.js 18+). " +
        "Update Node.js, or make the server answer sooner (llm.stream: true, a smaller prompt or a faster model)."
      );
    case "UND_ERR_BODY_TIMEOUT":
      return (
        `the HTTP client stopped waiting for response data (${detail ?? code}) before llm.timeoutMs (${timeoutMs}ms) expired. ` +
        "Node's fetch waits at most 300 s between chunks unless the agent's long-request dispatcher is available (Node.js 18+)."
      );
    case "ECONNRESET":
    case "EPIPE":
    case "UND_ERR_SOCKET":
      return `connection closed by the server${detail ? ` (${detail})` : ""}. The server may have crashed or restarted.`;
    case "ERR_TLS_CERT_ALTNAME_INVALID":
    case "DEPTH_ZERO_SELF_SIGNED_CERT":
    case "SELF_SIGNED_CERT_IN_CHAIN":
    case "CERT_HAS_EXPIRED":
    case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
      return `TLS certificate error (${code}${detail ? `: ${detail}` : ""}).`;
    default:
      if (error?.name === "AbortError" || code === "ABORT_ERR") {
        return `connection aborted${connectTimeoutMs ? ` after ${connectTimeoutMs}ms without connecting (llm.connectTimeoutMs). ${hint}` : "."}`;
      }
      return `${detail ?? error?.message ?? String(error)}${code ? ` (${code})` : ""}. ${hint}`;
  }
}

// Only classify explicit context-window rejections; other 400s must not retry.
function isContextWindowError(status, text) {
  return status === 400 && /(?:context[_ -](?:length|window)|maximum context|context window|too many tokens)/i.test(text) &&
    /(?:exceed|maximum|too (?:long|many)|limit|no room|larger than)/i.test(text);
}

function httpErrorFromResponse(url, response, responseText) {
  const snippet = responseText.length > 1_000 ? `${responseText.slice(0, 1_000)}…` : responseText;
  return new LlmError(
    `LLM endpoint ${url} returned HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}` +
      `${snippet.trim() ? `: ${snippet.trim()}` : ""}`,
    { status: response.status, ...(isContextWindowError(response.status, responseText) ? { code: "ERR_LLM_CONTEXT_LIMIT" } : {}) },
  );
}

const THINK_OPEN = "<think>";
const THINK_CLOSE = "</think>";

/**
 * Incrementally separate inline `<think>…</think>` reasoning from answer
 * text in streamed content. Tags may be split across chunks: text that could
 * be the start of a tag is held back until it is resolved. `push(chunk)`
 * returns the pieces that became definite; `flush()` releases anything held.
 *
 * @returns {{ push: (chunk: string) => Array<{ kind: "reasoning"|"content", text: string }>, flush: () => Array<{ kind: "reasoning"|"content", text: string }> }}
 */
export function createThinkTagSplitter() {
  let inside = false;
  let pending = "";
  const drain = () => {
    const out = [];
    while (pending.length > 0) {
      const tag = inside ? THINK_CLOSE : THINK_OPEN;
      const at = pending.indexOf(tag);
      if (at !== -1) {
        if (at > 0) out.push({ kind: inside ? "reasoning" : "content", text: pending.slice(0, at) });
        pending = pending.slice(at + tag.length);
        inside = !inside;
        continue;
      }
      // Hold back a tail that could still grow into the tag we are waiting for.
      let hold = 0;
      for (let len = Math.min(tag.length - 1, pending.length); len > 0; len--) {
        if (tag.startsWith(pending.slice(pending.length - len))) {
          hold = len;
          break;
        }
      }
      // A lone "<" could also start the other tag; keep it too.
      if (hold === 0 && pending.endsWith("<")) hold = 1;
      const emitText = pending.slice(0, pending.length - hold);
      if (emitText.length > 0) out.push({ kind: inside ? "reasoning" : "content", text: emitText });
      pending = pending.slice(pending.length - hold);
      break;
    }
    return out;
  };
  return {
    push(chunk) {
      if (typeof chunk !== "string" || chunk.length === 0) return [];
      pending += chunk;
      return drain();
    },
    flush() {
      const out = pending.length > 0 ? [{ kind: inside ? "reasoning" : "content", text: pending }] : [];
      pending = "";
      return out;
    },
  };
}

/**
 * Split a complete content string into inline `<think>` reasoning and the
 * remaining answer text.
 * @returns {{ content: string, reasoning: string }}
 */
export function splitThinkTags(text) {
  if (typeof text !== "string" || !text.includes("<")) return { content: text ?? "", reasoning: "" };
  const splitter = createThinkTagSplitter();
  const pieces = [...splitter.push(text), ...splitter.flush()];
  return {
    content: pieces.filter((p) => p.kind === "content").map((p) => p.text).join(""),
    reasoning: pieces.filter((p) => p.kind === "reasoning").map((p) => p.text).join(""),
  };
}

/** Reasoning text from the dedicated fields used by OpenAI-compatible servers. */
function reasoningField(message) {
  for (const key of ["reasoning", "reasoning_content", "thinking"]) {
    const value = message?.[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return "";
}

/**
 * Parse the `arguments` string of a tool call. Well-formed JSON objects are
 * used as-is. Common mistakes of small models are repaired instead of
 * failing the step, and each repair is named so the agent can report it:
 *   - "double-encoded": the arguments are a JSON string containing the object
 *     (`"{\"path\": \"a.js\"}"`);
 *   - "extra-text": text, code fences or `<tool_call>` tags around the object
 *     (```json {…} ``` or `{…} I will now read the file`);
 *   - "trailing-commas": `{"a": 1,}` / `[1, 2,]`.
 * Anything else is left to the model with the usual parse error result.
 *
 * @param {string} rawArguments
 * @returns {{ args: object, repairs: string[] }}
 */
export function parseToolArguments(rawArguments) {
  const repairs = [];
  const text = typeof rawArguments === "string" ? rawArguments : "";
  if (text.trim() === "") return { args: {}, repairs };

  let value = tryParseJson(text);
  if (value === undefined) {
    const extracted = extractJsonObject(text);
    if (extracted !== null) {
      value = tryParseJson(extracted);
      if (value === undefined) {
        value = tryParseJson(stripTrailingCommas(extracted));
        if (value !== undefined) repairs.push("trailing-commas");
      }
      if (value !== undefined && extracted.trim() !== text.trim()) repairs.push("extra-text");
    }
    if (value === undefined) {
      const relaxed = tryParseJson(stripTrailingCommas(text));
      if (relaxed !== undefined) {
        value = relaxed;
        repairs.push("trailing-commas");
      }
    }
  }
  // Arguments serialized twice: a JSON string that itself holds the object.
  for (let depth = 0; typeof value === "string" && depth < 2; depth++) {
    const inner = tryParseJson(value.trim());
    if (inner === undefined) break;
    value = inner;
    if (!repairs.includes("double-encoded")) repairs.push("double-encoded");
  }

  if (value === undefined) {
    return { args: { __parseError: `Invalid JSON in tool arguments: ${text.slice(0, 200)}` }, repairs: [] };
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { args: { __parseError: "Tool arguments must be a JSON object." }, repairs: [] };
  }
  return { args: value, repairs };
}

function tryParseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Return the first balanced `{ … }` block of `text` (string-aware), or null.
 * Used to recover an arguments object surrounded by prose or code fences.
 */
function extractJsonObject(text) {
  const start = text.indexOf("{");
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i += 1;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/** Remove `,` before `}` / `]` outside of strings. */
function stripTrailingCommas(text) {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === "\\" && i + 1 < text.length) out += text[++i];
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j += 1;
      if (text[j] === "}" || text[j] === "]") continue;
      out += ch;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Normalize a chat-completions assistant message into the internal shape:
 *   { role: "assistant", content: string|null, tool_calls?: [{id, name, arguments}] }
 *
 * Reasoning ("thinking") is returned separately: from a `reasoning`,
 * `reasoning_content`, or `thinking` field, and/or from inline
 * `<think>…</think>` blocks, which are removed from `content`.
 *
 * @param {any} message
 * @returns {{ content: string|null, reasoning: string, toolCalls: Array<{id: string, name: string, arguments: object, rawArguments: string, repairs?: string[]}> }}
 *   `repairs` lists the fixes parseToolArguments applied to malformed arguments.
 */
export function normalizeAssistantMessage(message) {
  if (!message || typeof message !== "object") {
    throw new LlmError("LLM response is missing the assistant message.");
  }

  let content = null;
  if (typeof message.content === "string") {
    content = message.content;
  } else if (Array.isArray(message.content)) {
    // Some OpenAI-compatible servers return content as an array of parts.
    content = message.content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part.text === "string") return part.text;
        return "";
      })
      .join("");
  }

  let reasoning = reasoningField(message);
  if (typeof content === "string" && content.includes(THINK_OPEN)) {
    const split = splitThinkTags(content);
    content = split.content;
    reasoning = reasoning.length > 0 ? `${reasoning}${split.reasoning}` : split.reasoning;
  }

  const toolCalls = [];
  const rawToolCalls = message.tool_calls ?? message.function_call;
  if (Array.isArray(rawToolCalls)) {
    for (let i = 0; i < rawToolCalls.length; i++) {
      const call = rawToolCalls[i];
      const fn = call?.function ?? call;
      const name = fn?.name;
      if (typeof name !== "string" || name.length === 0) {
        throw new LlmError(`LLM response contains a tool call without a function name at index ${i}.`);
      }
      const rawArguments = typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {});
      const { args, repairs } = parseToolArguments(rawArguments);
      toolCalls.push({
        id: typeof call?.id === "string" && call.id.length > 0 ? call.id : `call_${i + 1}`,
        name,
        arguments: args,
        rawArguments,
        ...(repairs.length > 0 ? { repairs } : {}),
      });
    }
  } else if (rawToolCalls && typeof rawToolCalls === "object" && typeof rawToolCalls.name === "string") {
    // Legacy single `function_call` shape.
    return normalizeAssistantMessage({ ...message, content, tool_calls: [{ ...rawToolCalls }], function_call: undefined });
  }

  return { content, reasoning, toolCalls };
}

/**
 * Parse the JSON body of a chat-completions response.
 * Supports the standard OpenAI shape (`choices[0].message`).
 *
 * @param {any} data
 */
export function parseChatCompletion(data) {
  if (!data || typeof data !== "object") {
    throw new LlmError("LLM endpoint returned a non-object JSON response.");
  }
  const choices = data.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    const apiError = data.error?.message ?? data.error ?? data.detail ?? data.message;
    throw new LlmError(
      `LLM response did not contain any choices${apiError ? `: ${typeof apiError === "string" ? apiError : JSON.stringify(apiError)}` : "."}`,
    );
  }
  const choice = choices[0];
  const message = choice?.message ?? choice?.delta;
  const normalized = normalizeAssistantMessage(message);
  return {
    content: normalized.content,
    reasoning: normalized.reasoning,
    toolCalls: normalized.toolCalls,
    finishReason: choice?.finish_reason ?? null,
    usage: data.usage ?? null,
    raw: data,
  };
}

function buildRequestBody({ model, messages, tools, temperature, stream = false, extraBody }) {
  const body = {
    messages,
    stream,
  };
  if (model !== undefined) body.model = model;
  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = "auto";
  }
  // Per-call `temperature` wins, then `llm.temperature`; absent/null means
  // the server's default.
  if (typeof temperature === "number" && Number.isFinite(temperature)) body.temperature = temperature;
  // Server-specific fields (e.g. `think`, `reasoning_effort`, `options`)
  // configured via `llm.extraBody`; they never override the core fields.
  if (extraBody && typeof extraBody === "object") {
    for (const [key, value] of Object.entries(extraBody)) {
      if (!(key in body)) body[key] = value;
    }
  }
  return body;
}

/**
 * Call an OpenAI-compatible chat completions endpoint (non-streaming).
 *
 * @param {{
 *   llm: { url: string, model?: string, apiKey?: string, headers?: Record<string,string>, timeoutMs?: number, maxRetries?: number },
 *   messages: Array<object>,
 *   tools?: Array<object>,
 *   temperature?: number,
 *   fetchImpl?: typeof fetch,
 *   onRetry?: (info: { attempt: number, delayMs: number, reason: string }) => void,
 *   signal?: AbortSignal,
 * }} options
 */
export async function chatCompletion(options) {
  const { llm, messages, tools, temperature, onRetry, signal } = options;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new LlmError("No fetch implementation available. Use Node.js 18+ or pass fetchImpl.");
  }
  if (!llm || (typeof llm.url !== "string" && !llm.auth)) {
    throw new LlmError("LLM configuration is missing a URL.");
  }

  const requestBody = buildRequestBody({ model: llm.model, messages, tools, temperature: temperature ?? llm.temperature, stream: false, extraBody: llm.extraBody });
  let cacheDisabled = false;
  const timeoutMs = llm.timeoutMs ?? 120_000;
  const connectTimeoutMs = llm.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const maxRetries = llm.maxRetries ?? 0;
  const authState = { authRetried: false };

  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (signal?.aborted) throw new LlmError("LLM request was aborted.");
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const unlink = linkExternalSignal(signal, controller);
    let url = llm.url;
    try {
      // Credentials/endpoint first (provider errors such as "not signed in"
      // are final and never retried), then the request itself.
      let target;
      try {
        target = await resolveRequestTarget(llm, "application/json", { signal: controller.signal, messages, stream: false });
      } catch (error) {
        if (signal?.aborted) throw new LlmError("LLM request was aborted.", { cause: error });
        throw error;
      }
      url = target.url;
      const cache = cacheDisabled ? null : preparePromptCache({ llm, url, headers: target.headers, body: requestBody });
      let response;
      try {
        await assertReachable(url, connectTimeoutMs, controller.signal);
        response = await fetchImpl(url, {
          method: "POST",
          headers: cache?.headers ?? target.headers,
          body: JSON.stringify(cache?.body ?? requestBody),
          signal: controller.signal,
          dispatcher: await getLongRequestDispatcher(fetchImpl),
        });
      } catch (error) {
        if (signal?.aborted) {
          throw new LlmError("LLM request was aborted.", { cause: error });
        }
        const reason = describeFetchFailure(error, { url, timeoutMs, connectTimeoutMs, timedOut });
        lastError = new LlmError(`Could not reach LLM endpoint ${url}: ${reason}`, { cause: error });
        if (attempt < maxRetries) {
          const delayMs = retryDelayMs(attempt);
          onRetry?.({ attempt: attempt + 1, delayMs, reason: lastError.message });
          await sleep(delayMs, signal);
          continue;
        }
        throw lastError;
      }

      let responseText;
      try {
        responseText = await response.text();
      } catch (error) {
        if (signal?.aborted) throw new LlmError("LLM request was aborted.", { cause: error });
        const reason = timedOut
          ? `response body did not complete within ${timeoutMs}ms (llm.timeoutMs)`
          : describeFetchFailure(error, { url, timeoutMs, connectTimeoutMs });
        throw new LlmError(`LLM endpoint ${url} failed while sending its response: ${reason}`, { cause: error });
      }

      if (!response.ok) {
        if (cache && isUnsupportedPromptCacheResponse(response.status, responseText)) {
          cacheDisabled = true;
          onRetry?.({ attempt: 1, delayMs: 0, reason: "Provider rejected optional prompt caching; retrying without it." });
          attempt -= 1; // one bounded compatibility fallback, independent of transport retries
          continue;
        }
        lastError = httpErrorFromResponse(url, response, responseText);
        if (shouldRetryUnauthorized(llm, response, authState)) {
          attempt -= 1; // does not consume a retry
          continue;
        }
        if (RETRYABLE_STATUS.has(response.status) && attempt < maxRetries) {
          const delayMs = retryDelayMs(attempt);
          onRetry?.({ attempt: attempt + 1, delayMs, reason: lastError.message });
          await sleep(delayMs, signal);
          continue;
        }
        throw lastError;
      }

      let data;
      try {
        data = JSON.parse(responseText);
      } catch (error) {
        const snippet = responseText.length > 300 ? `${responseText.slice(0, 300)}…` : responseText;
        throw new LlmError(
          `LLM endpoint ${url} returned invalid JSON: ${error.message}` +
            `${snippet.trim() ? ` (body starts with: ${snippet.trim()})` : ""}`,
          { cause: error },
        );
      }

      return parseChatCompletion(data);
    } finally {
      clearTimeout(timer);
      unlink();
    }
  }

  throw lastError ?? new LlmError("LLM request failed for an unknown reason.");
}

/**
 * Call an OpenAI-compatible chat completions endpoint with `"stream": true`.
 *
 * Reads Server-Sent Events (`data: {...}` lines, terminated by `data: [DONE]`)
 * and calls `onDelta(text)` as answer content arrives and `onReasoning(text)`
 * as reasoning ("thinking") arrives — from `reasoning`/`reasoning_content`/
 * `thinking` delta fields or inline `<think>…</think>` blocks, which are
 * stripped from the content. Streamed tool-call fragments are reassembled
 * per index. If the endpoint ignores streaming and answers with a normal
 * JSON completion, the JSON response is parsed instead and the callbacks are
 * each called once with the whole text.
 *
 * `llm.timeoutMs` applies to connection setup and, while streaming, to
 * inactivity between chunks (the timer resets whenever data arrives).
 *
 * @param {{
 *   llm: { url: string, model?: string, apiKey?: string, headers?: Record<string,string>, timeoutMs?: number, maxRetries?: number },
 *   messages: Array<object>,
 *   tools?: Array<object>,
 *   temperature?: number,
 *   fetchImpl?: typeof fetch,
 *   onDelta?: (text: string) => void,
 *   onReasoning?: (text: string) => void,
 *   onRetry?: (info: { attempt: number, delayMs: number, reason: string }) => void,
 *   signal?: AbortSignal,
 * }} options
 */
export async function streamChatCompletion(options) {
  const { llm, messages, tools, temperature, onDelta, onReasoning, onRetry, signal } = options;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new LlmError("No fetch implementation available. Use Node.js 18+ or pass fetchImpl.");
  }
  if (!llm || (typeof llm.url !== "string" && !llm.auth)) {
    throw new LlmError("LLM configuration is missing a URL.");
  }

  const requestBody = buildRequestBody({ model: llm.model, messages, tools, temperature: temperature ?? llm.temperature, stream: true, extraBody: llm.extraBody });
  let cacheDisabled = false;
  // Providers either stream a name once in fragments or repeat the complete
  // name on every fragment. Knowing the offered names lets us tell the two
  // cases apart without breaking names that legitimately repeat characters.
  const knownToolNames = new Set(
    (Array.isArray(tools) ? tools : [])
      .map((tool) => tool?.function?.name ?? tool?.name)
      .filter((name) => typeof name === "string" && name.length > 0),
  );
  const timeoutMs = llm.timeoutMs ?? 120_000;
  const connectTimeoutMs = llm.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const maxRetries = llm.maxRetries ?? 0;
  const authState = { authRetried: false };

  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (signal?.aborted) throw new LlmError("LLM request was aborted.");
    const controller = new AbortController();
    const unlink = linkExternalSignal(signal, controller);
    let timer = null;
    let timedOut = false;
    let url = llm.url;
    const armTimer = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
    };
    armTimer();

    let emittedAny = false;
    const emit = (text) => {
      if (typeof text !== "string" || text.length === 0) return;
      emittedAny = true;
      onDelta?.(text);
    };
    const emitReasoning = (text) => {
      if (typeof text !== "string" || text.length === 0) return;
      emittedAny = true;
      onReasoning?.(text);
    };

    // Retry only when nothing has been streamed to the caller yet.
    const retryOrThrow = async (error) => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (!emittedAny && attempt < maxRetries) {
        const delayMs = retryDelayMs(attempt);
        onRetry?.({ attempt: attempt + 1, delayMs, reason: error.message });
        await sleep(delayMs, signal);
        return true;
      }
      return false;
    };

    try {
      let target;
      try {
        target = await resolveRequestTarget(llm, "text/event-stream, application/json", {
          signal: controller.signal,
          messages,
          stream: true,
        });
      } catch (error) {
        if (timer) clearTimeout(timer);
        if (signal?.aborted) throw new LlmError("LLM request was aborted.", { cause: error });
        throw error;
      }
      url = target.url;
      const cache = cacheDisabled ? null : preparePromptCache({ llm, url, headers: target.headers, body: requestBody });
      let response;
      try {
        await assertReachable(url, connectTimeoutMs, controller.signal);
        response = await fetchImpl(url, {
          method: "POST",
          headers: cache?.headers ?? target.headers,
          body: JSON.stringify(cache?.body ?? requestBody),
          signal: controller.signal,
          dispatcher: await getLongRequestDispatcher(fetchImpl),
        });
      } catch (error) {
        if (signal?.aborted) {
          throw new LlmError("LLM request was aborted.", { cause: error });
        }
        const reason = describeFetchFailure(error, { url, timeoutMs, connectTimeoutMs, timedOut });
        lastError = new LlmError(`Could not reach LLM endpoint ${url}: ${reason}`, { cause: error });
        if (await retryOrThrow(lastError)) continue;
        throw lastError;
      }

      if (!response.ok) {
        let responseText = "";
        try {
          responseText = await response.text();
        } catch {
          // Body may be empty or already aborted; keep the status error.
        }
        if (cache && isUnsupportedPromptCacheResponse(response.status, responseText)) {
          cacheDisabled = true;
          onRetry?.({ attempt: 1, delayMs: 0, reason: "Provider rejected optional prompt caching; retrying without it." });
          attempt -= 1; // one bounded compatibility fallback, independent of transport retries
          continue;
        }
        lastError = httpErrorFromResponse(url, response, responseText);
        if (shouldRetryUnauthorized(llm, response, authState)) {
          if (timer) clearTimeout(timer);
          attempt -= 1; // does not consume a retry
          continue;
        }
        if (RETRYABLE_STATUS.has(response.status) && (await retryOrThrow(lastError))) continue;
        throw lastError;
      }

      const contentType = (response.headers?.get?.("content-type") ?? "").toLowerCase();
      let mode = contentType.includes("text/event-stream") ? "sse" : contentType.includes("json") ? "json" : "auto";

      // `state` accumulates content and streamed tool-call fragments into the
      // same shape as a non-streaming completion.
      const state = {
        content: "",
        reasoning: "",
        toolCalls: new Map(),
        finishReason: null,
        usage: null,
        eventCount: 0,
      };
      let sawDone = false;
      // Inline <think> tags are split as content streams in.
      const thinkSplitter = createThinkTagSplitter();
      const acceptPieces = (pieces) => {
        for (const piece of pieces) {
          if (piece.kind === "reasoning") {
            state.reasoning += piece.text;
            emitReasoning(piece.text);
          } else {
            state.content += piece.text;
            emit(piece.text);
          }
        }
      };
      const acceptContent = (text) => acceptPieces(thinkSplitter.push(text));

      const processEvent = (obj) => {
        if (!obj || typeof obj !== "object") return;
        state.eventCount += 1;
        if (obj.error) {
          const message = typeof obj.error === "string" ? obj.error : obj.error?.message ?? JSON.stringify(obj.error);
          throw new LlmError(`LLM stream error from ${url}: ${message}`);
        }
        if (obj.usage) state.usage = obj.usage;
        const choice = Array.isArray(obj.choices) ? obj.choices[0] : undefined;
        if (!choice || typeof choice !== "object") return;
        if (choice.finish_reason) {
          state.finishReason = choice.finish_reason;
          // The response is already complete; never replay it on a retry.
          emittedAny = true;
        }
        const delta = choice.delta ?? choice.message;
        if (!delta || typeof delta !== "object") return;

        const reasoningDelta = reasoningField(delta);
        if (reasoningDelta.length > 0) {
          state.reasoning += reasoningDelta;
          emitReasoning(reasoningDelta);
        }

        if (typeof delta.content === "string") {
          if (delta.content.length > 0) acceptContent(delta.content);
        } else if (Array.isArray(delta.content)) {
          for (const part of delta.content) {
            const text = typeof part === "string" ? part : part?.text;
            if (typeof text === "string" && text.length > 0) acceptContent(text);
          }
        }

        const toolCallDeltas = Array.isArray(delta.tool_calls)
          ? delta.tool_calls
          : delta.function_call && typeof delta.function_call === "object"
            ? [{ index: 0, function: delta.function_call }]
            : [];
        for (const toolCallDelta of toolCallDeltas) {
          if (!toolCallDelta || typeof toolCallDelta !== "object") continue;
          // Tool calls are real progress even without text deltas: a retry
          // after a dropped connection would reissue the whole request and
          // could return different calls.
          emittedAny = true;
          const index = Number.isInteger(toolCallDelta.index) ? toolCallDelta.index : 0;
          let entry = state.toolCalls.get(index);
          if (!entry) {
            entry = { id: undefined, name: "", arguments: "" };
            state.toolCalls.set(index, entry);
          }
          if (typeof toolCallDelta.id === "string" && toolCallDelta.id.length > 0) entry.id = toolCallDelta.id;
          const fn = toolCallDelta.function ?? toolCallDelta;
          if (typeof fn.name === "string" && fn.name.length > 0) {
            // A complete offered name replaces any partial accumulation;
            // anything else is another name fragment.
            if (knownToolNames.has(fn.name)) entry.name = fn.name;
            else entry.name += fn.name;
          }
          if (typeof fn.arguments === "string") entry.arguments += fn.arguments;
          else if (fn.arguments && typeof fn.arguments === "object") entry.arguments += JSON.stringify(fn.arguments);
        }
      };

      const handleSseLine = (rawLine) => {
        let line = rawLine;
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (line.length === 0 || line.startsWith(":")) return; // blank line or SSE comment
        if (!line.startsWith("data:")) return; // ignore event:, id:, retry:, etc.
        let payload = line.slice(5);
        if (payload.startsWith(" ")) payload = payload.slice(1);
        payload = payload.trim();
        if (payload === "") return;
        if (payload === "[DONE]") {
          sawDone = true;
          return;
        }
        let obj;
        try {
          obj = JSON.parse(payload);
        } catch (error) {
          throw new LlmError(
            `LLM endpoint ${url} sent invalid JSON in its SSE stream: ${error.message}` +
              ` (chunk starts with: ${payload.slice(0, 120)})`,
            { cause: error },
          );
        }
        processEvent(obj);
      };

      let fallbackText = null;
      try {
        if (mode === "sse") {
          const bodyStream = response.body;
          let sseBuffer = "";
          const pushText = (text) => {
            if (sawDone || text.length === 0) return;
            sseBuffer += text;
            let newlineIndex;
            while (!sawDone && (newlineIndex = sseBuffer.indexOf("\n")) !== -1) {
              const line = sseBuffer.slice(0, newlineIndex);
              sseBuffer = sseBuffer.slice(newlineIndex + 1);
              handleSseLine(line);
            }
          };
          const flushSseBuffer = () => {
            if (!sawDone && sseBuffer.length > 0) {
              handleSseLine(sseBuffer);
              sseBuffer = "";
            }
          };

          if (bodyStream && typeof bodyStream.getReader === "function") {
            const reader = bodyStream.getReader();
            const decoder = new TextDecoder();
            try {
              while (!sawDone) {
                const { done, value } = await reader.read();
                if (done) break;
                armTimer();
                if (value !== undefined) {
                  pushText(typeof value === "string" ? value : decoder.decode(value, { stream: true }));
                }
              }
              if (!sawDone) {
                const tail = decoder.decode();
                if (tail) pushText(tail);
                flushSseBuffer();
              }
            } finally {
              // Cancel on completion, [DONE] and error alike, so the HTTP body
              // is released even when the provider keeps streaming.
              try {
                await reader.cancel();
              } catch {
                try {
                  reader.releaseLock();
                } catch {
                  // Stream is already closed.
                }
              }
            }
          } else if (bodyStream && typeof bodyStream[Symbol.asyncIterator] === "function") {
            const decoder = new TextDecoder();
            const iterator = bodyStream[Symbol.asyncIterator]();
            try {
              // Pull the next chunk explicitly: `for await` would pull once
              // more after [DONE] and hang if the server keeps the body open.
              while (!sawDone) {
                const { done, value } = await iterator.next();
                if (done) break;
                armTimer();
                if (value !== undefined) {
                  pushText(typeof value === "string" ? value : decoder.decode(value, { stream: true }));
                }
              }
              if (!sawDone) {
                const tail = decoder.decode();
                if (tail) pushText(tail);
                flushSseBuffer();
              }
            } finally {
              try {
                await iterator.return?.();
              } catch {
                // Stream is already closed.
              }
            }
          } else if (typeof response.text === "function") {
            pushText(await response.text());
            flushSseBuffer();
          }
        } else {
          fallbackText = await response.text();
        }
      } catch (error) {
        if (signal?.aborted) {
          throw new LlmError("LLM request was aborted.", { cause: error });
        }
        if (error instanceof LlmError) throw error;
        const reason = timedOut
          ? `no data for ${timeoutMs}ms (llm.timeoutMs). The server stopped sending or is still loading the model; increase llm.timeoutMs if it is slow.`
          : describeFetchFailure(error, { url, timeoutMs, connectTimeoutMs });
        lastError = new LlmError(`LLM stream from ${url} failed: ${reason}`, { cause: error });
        if (await retryOrThrow(lastError)) continue;
        throw lastError;
      }

      // A server with a missing/generic content-type may still send SSE.
      if (mode === "auto" && fallbackText !== null) {
        const trimmed = fallbackText.trimStart();
        if (trimmed.startsWith("data:") || trimmed.startsWith(":") || trimmed.startsWith("event:")) {
          mode = "sse";
          for (const line of fallbackText.split("\n")) {
            handleSseLine(line);
            if (sawDone) break;
          }
        }
      }

      if (mode === "sse") {
        if (state.eventCount === 0) {
          lastError = new LlmError(`LLM endpoint ${url} returned an empty event stream.`);
          if (await retryOrThrow(lastError)) continue;
          throw lastError;
        }
        const rawToolCalls = [...state.toolCalls.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([, entry]) => ({
            id: entry.id,
            type: "function",
            function: { name: entry.name, arguments: entry.arguments.length > 0 ? entry.arguments : "{}" },
          }));
        acceptPieces(thinkSplitter.flush());
        const message = { role: "assistant", content: state.content.length > 0 ? state.content : null };
        if (rawToolCalls.length > 0) message.tool_calls = rawToolCalls;
        const normalized = normalizeAssistantMessage(message);
        return {
          content: normalized.content,
          reasoning: state.reasoning,
          toolCalls: normalized.toolCalls,
          finishReason: state.finishReason,
          usage: state.usage,
          raw: null,
        };
      }

      // Non-streaming JSON answer (the endpoint ignored `stream: true`).
      let data;
      try {
        data = JSON.parse(fallbackText ?? "");
      } catch (error) {
        const snippet = (fallbackText ?? "").slice(0, 300);
        throw new LlmError(
          `LLM endpoint ${url} returned invalid JSON: ${error.message}` +
            `${snippet.trim() ? ` (body starts with: ${snippet.trim()})` : ""}`,
          { cause: error },
        );
      }
      const parsed = parseChatCompletion(data);
      if (parsed.reasoning.length > 0) emitReasoning(parsed.reasoning);
      if (typeof parsed.content === "string" && parsed.content.length > 0) emit(parsed.content);
      return parsed;
    } finally {
      if (timer) clearTimeout(timer);
      unlink();
    }
  }

  throw lastError ?? new LlmError("LLM request failed for an unknown reason.");
}
