import { LlmError } from "./errors.js";

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryDelayMs(attempt) {
  return Math.min(500 * 2 ** attempt, 8_000);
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

function buildHeaders(llm, accept = "application/json") {
  const headers = {
    "content-type": "application/json",
    accept,
    ...(llm.headers ?? {}),
  };
  if (llm.apiKey) {
    if (!Object.keys(headers).some((key) => key.toLowerCase() === "authorization")) {
      headers.authorization = `Bearer ${llm.apiKey}`;
    }
  }
  return headers;
}

function httpErrorFromResponse(url, response, responseText) {
  const snippet = responseText.length > 1_000 ? `${responseText.slice(0, 1_000)}…` : responseText;
  return new LlmError(
    `LLM endpoint ${url} returned HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}` +
      `${snippet.trim() ? `: ${snippet.trim()}` : ""}`,
    { status: response.status },
  );
}

/**
 * Normalize a chat-completions assistant message into the internal shape:
 *   { role: "assistant", content: string|null, tool_calls?: [{id, name, arguments}] }
 *
 * @param {any} message
 * @returns {{ content: string|null, toolCalls: Array<{id: string, name: string, arguments: object, rawArguments: string}> }}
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
      let args;
      try {
        args = rawArguments.trim() === "" ? {} : JSON.parse(rawArguments);
      } catch {
        args = { __parseError: `Invalid JSON in tool arguments: ${rawArguments.slice(0, 200)}` };
      }
      if (args === null || typeof args !== "object" || Array.isArray(args)) {
        args = { __parseError: "Tool arguments must be a JSON object." };
      }
      toolCalls.push({
        id: typeof call?.id === "string" && call.id.length > 0 ? call.id : `call_${i + 1}`,
        name,
        arguments: args,
        rawArguments,
      });
    }
  } else if (rawToolCalls && typeof rawToolCalls === "object" && typeof rawToolCalls.name === "string") {
    // Legacy single `function_call` shape.
    return normalizeAssistantMessage({ content, tool_calls: [{ ...rawToolCalls }] });
  }

  return { content, toolCalls };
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
    toolCalls: normalized.toolCalls,
    finishReason: choice?.finish_reason ?? null,
    usage: data.usage ?? null,
    raw: data,
  };
}

function buildRequestBody({ model, messages, tools, temperature, stream = false }) {
  const body = {
    messages,
    stream,
  };
  if (model !== undefined) body.model = model;
  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = "auto";
  }
  if (typeof temperature === "number") body.temperature = temperature;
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
  if (!llm || typeof llm.url !== "string") {
    throw new LlmError("LLM configuration is missing a URL.");
  }

  const headers = buildHeaders(llm, "application/json");
  const body = JSON.stringify(buildRequestBody({ model: llm.model, messages, tools, temperature, stream: false }));
  const timeoutMs = llm.timeoutMs ?? 120_000;
  const maxRetries = llm.maxRetries ?? 0;

  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const unlink = linkExternalSignal(signal, controller);
    try {
      let response;
      try {
        response = await fetchImpl(llm.url, {
          method: "POST",
          headers,
          body,
          signal: controller.signal,
        });
      } catch (error) {
        if (signal?.aborted) {
          throw new LlmError("LLM request was aborted.", { cause: error });
        }
        const reason = error?.name === "AbortError" ? `request timed out after ${timeoutMs}ms` : error?.message ?? String(error);
        lastError = new LlmError(`Could not reach LLM endpoint ${llm.url}: ${reason}`, { cause: error });
        if (attempt < maxRetries) {
          const delayMs = retryDelayMs(attempt);
          onRetry?.({ attempt: attempt + 1, delayMs, reason: lastError.message });
          await sleep(delayMs);
          continue;
        }
        throw lastError;
      }

      const responseText = await response.text();

      if (!response.ok) {
        lastError = httpErrorFromResponse(llm.url, response, responseText);
        if (RETRYABLE_STATUS.has(response.status) && attempt < maxRetries) {
          const delayMs = retryDelayMs(attempt);
          onRetry?.({ attempt: attempt + 1, delayMs, reason: lastError.message });
          await sleep(delayMs);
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
          `LLM endpoint ${llm.url} returned invalid JSON: ${error.message}` +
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
 * and calls `onDelta(text)` as content arrives. Streamed tool-call fragments
 * are reassembled per index. If the endpoint ignores streaming and answers
 * with a normal JSON completion, the JSON response is parsed instead and
 * `onDelta` is called once with the whole content.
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
 *   onRetry?: (info: { attempt: number, delayMs: number, reason: string }) => void,
 *   signal?: AbortSignal,
 * }} options
 */
export async function streamChatCompletion(options) {
  const { llm, messages, tools, temperature, onDelta, onRetry, signal } = options;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new LlmError("No fetch implementation available. Use Node.js 18+ or pass fetchImpl.");
  }
  if (!llm || typeof llm.url !== "string") {
    throw new LlmError("LLM configuration is missing a URL.");
  }

  const headers = buildHeaders(llm, "text/event-stream, application/json");
  const body = JSON.stringify(buildRequestBody({ model: llm.model, messages, tools, temperature, stream: true }));
  const timeoutMs = llm.timeoutMs ?? 120_000;
  const maxRetries = llm.maxRetries ?? 0;

  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const unlink = linkExternalSignal(signal, controller);
    let timer = null;
    let timedOut = false;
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

    // Retry only when nothing has been streamed to the caller yet.
    const retryOrThrow = async (error) => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (!emittedAny && attempt < maxRetries) {
        const delayMs = retryDelayMs(attempt);
        onRetry?.({ attempt: attempt + 1, delayMs, reason: error.message });
        await sleep(delayMs);
        return true;
      }
      return false;
    };

    try {
      let response;
      try {
        response = await fetchImpl(llm.url, {
          method: "POST",
          headers,
          body,
          signal: controller.signal,
        });
      } catch (error) {
        if (signal?.aborted) {
          throw new LlmError("LLM request was aborted.", { cause: error });
        }
        const reason = timedOut ? `request timed out after ${timeoutMs}ms` : error?.message ?? String(error);
        lastError = new LlmError(`Could not reach LLM endpoint ${llm.url}: ${reason}`, { cause: error });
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
        lastError = httpErrorFromResponse(llm.url, response, responseText);
        if (RETRYABLE_STATUS.has(response.status) && (await retryOrThrow(lastError))) continue;
        throw lastError;
      }

      const contentType = (response.headers?.get?.("content-type") ?? "").toLowerCase();
      let mode = contentType.includes("text/event-stream") ? "sse" : contentType.includes("json") ? "json" : "auto";

      // `state` accumulates content and streamed tool-call fragments into the
      // same shape as a non-streaming completion.
      const state = {
        content: "",
        toolCalls: new Map(),
        finishReason: null,
        usage: null,
        eventCount: 0,
      };
      let sawDone = false;

      const processEvent = (obj) => {
        if (!obj || typeof obj !== "object") return;
        state.eventCount += 1;
        if (obj.error) {
          const message = typeof obj.error === "string" ? obj.error : obj.error?.message ?? JSON.stringify(obj.error);
          throw new LlmError(`LLM stream error from ${llm.url}: ${message}`);
        }
        if (obj.usage) state.usage = obj.usage;
        const choice = Array.isArray(obj.choices) ? obj.choices[0] : undefined;
        if (!choice || typeof choice !== "object") return;
        if (choice.finish_reason) state.finishReason = choice.finish_reason;
        const delta = choice.delta ?? choice.message;
        if (!delta || typeof delta !== "object") return;

        if (typeof delta.content === "string") {
          if (delta.content.length > 0) {
            state.content += delta.content;
            emit(delta.content);
          }
        } else if (Array.isArray(delta.content)) {
          for (const part of delta.content) {
            const text = typeof part === "string" ? part : part?.text;
            if (typeof text === "string" && text.length > 0) {
              state.content += text;
              emit(text);
            }
          }
        }

        const toolCallDeltas = Array.isArray(delta.tool_calls)
          ? delta.tool_calls
          : delta.function_call && typeof delta.function_call === "object"
            ? [{ index: 0, function: delta.function_call }]
            : [];
        for (const toolCallDelta of toolCallDeltas) {
          if (!toolCallDelta || typeof toolCallDelta !== "object") continue;
          const index = Number.isInteger(toolCallDelta.index) ? toolCallDelta.index : 0;
          let entry = state.toolCalls.get(index);
          if (!entry) {
            entry = { id: undefined, name: "", arguments: "" };
            state.toolCalls.set(index, entry);
          }
          if (typeof toolCallDelta.id === "string" && toolCallDelta.id.length > 0) entry.id = toolCallDelta.id;
          const fn = toolCallDelta.function ?? toolCallDelta;
          if (typeof fn.name === "string" && fn.name.length > 0) entry.name += fn.name;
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
            `LLM endpoint ${llm.url} sent invalid JSON in its SSE stream: ${error.message}` +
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
              try {
                if (sawDone) await reader.cancel();
                else reader.releaseLock();
              } catch {
                // Stream is already closed.
              }
            }
          } else if (bodyStream && typeof bodyStream[Symbol.asyncIterator] === "function") {
            const decoder = new TextDecoder();
            for await (const chunk of bodyStream) {
              if (sawDone) break;
              armTimer();
              pushText(typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true }));
            }
            if (!sawDone) {
              const tail = decoder.decode();
              if (tail) pushText(tail);
              flushSseBuffer();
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
        const reason = timedOut ? `stream timed out after ${timeoutMs}ms of inactivity` : error?.message ?? String(error);
        lastError = new LlmError(`LLM stream from ${llm.url} failed: ${reason}`, { cause: error });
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
          lastError = new LlmError(`LLM endpoint ${llm.url} returned an empty event stream.`);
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
        const message = { role: "assistant", content: state.content.length > 0 ? state.content : null };
        if (rawToolCalls.length > 0) message.tool_calls = rawToolCalls;
        const normalized = normalizeAssistantMessage(message);
        return {
          content: normalized.content,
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
          `LLM endpoint ${llm.url} returned invalid JSON: ${error.message}` +
            `${snippet.trim() ? ` (body starts with: ${snippet.trim()})` : ""}`,
          { cause: error },
        );
      }
      const parsed = parseChatCompletion(data);
      if (typeof parsed.content === "string" && parsed.content.length > 0) emit(parsed.content);
      return parsed;
    } finally {
      if (timer) clearTimeout(timer);
      unlink();
    }
  }

  throw lastError ?? new LlmError("LLM request failed for an unknown reason.");
}
