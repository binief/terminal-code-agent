import { LlmError } from "./errors.js";

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function buildRequestBody({ model, messages, tools, temperature }) {
  const body = {
    messages,
    stream: false,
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
 * Call an OpenAI-compatible chat completions endpoint.
 *
 * @param {{
 *   llm: { url: string, model?: string, apiKey?: string, headers?: Record<string,string>, timeoutMs?: number, maxRetries?: number },
 *   messages: Array<object>,
 *   tools?: Array<object>,
 *   temperature?: number,
 *   fetchImpl?: typeof fetch,
 *   onRetry?: (info: { attempt: number, delayMs: number, reason: string }) => void,
 * }} options
 */
export async function chatCompletion(options) {
  const { llm, messages, tools, temperature, onRetry } = options;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new LlmError("No fetch implementation available. Use Node.js 18+ or pass fetchImpl.");
  }
  if (!llm || typeof llm.url !== "string") {
    throw new LlmError("LLM configuration is missing a URL.");
  }

  const headers = {
    "content-type": "application/json",
    accept: "application/json",
    ...(llm.headers ?? {}),
  };
  if (llm.apiKey) {
    if (!Object.keys(headers).some((key) => key.toLowerCase() === "authorization")) {
      headers.authorization = `Bearer ${llm.apiKey}`;
    }
  }

  const body = JSON.stringify(buildRequestBody({ model: llm.model, messages, tools, temperature }));
  const timeoutMs = llm.timeoutMs ?? 120_000;
  const maxRetries = llm.maxRetries ?? 0;

  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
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
        const reason = error?.name === "AbortError" ? `request timed out after ${timeoutMs}ms` : error?.message ?? String(error);
        lastError = new LlmError(`Could not reach LLM endpoint ${llm.url}: ${reason}`, { cause: error });
        if (attempt < maxRetries) {
          const delayMs = Math.min(500 * 2 ** attempt, 8_000);
          onRetry?.({ attempt: attempt + 1, delayMs, reason: lastError.message });
          await sleep(delayMs);
          continue;
        }
        throw lastError;
      }

      const responseText = await response.text();

      if (!response.ok) {
        const retryable = RETRYABLE_STATUS.has(response.status);
        const snippet = responseText.length > 1_000 ? `${responseText.slice(0, 1_000)}…` : responseText;
        lastError = new LlmError(
          `LLM endpoint ${llm.url} returned HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}` +
            `${snippet.trim() ? `: ${snippet.trim()}` : ""}`,
          { status: response.status },
        );
        if (retryable && attempt < maxRetries) {
          const delayMs = Math.min(500 * 2 ** attempt, 8_000);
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
    }
  }

  throw lastError ?? new LlmError("LLM request failed for an unknown reason.");
}
