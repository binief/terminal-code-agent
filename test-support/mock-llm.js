import http from "node:http";

/**
 * Start a local OpenAI-compatible mock server.
 *
 * `responder(requestBody, callIndex, req)` returns one of:
 *   - { status?, body } for a JSON response
 *   - { raw: string } for a raw text response
 *   - { sse: string[] | object[], delayMs? } to stream Server-Sent Events
 *     (strings are sent as-is after "data: "; objects are JSON-encoded;
 *     "[DONE]" is sent automatically when not included)
 *   - { sseRaw: string, delayMs? } to stream arbitrary pre-formatted SSE text
 * Requests are recorded with their parsed bodies and headers.
 */
export async function startMockLlm(responder) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let body;
    try {
      body = JSON.parse(rawBody);
    } catch {
      body = rawBody;
    }
    const record = { method: req.method, url: req.url, headers: req.headers, body, rawBody };
    requests.push(record);

    const callIndex = requests.length - 1;
    const result = await responder(body, callIndex, record);

    if (result.sseRaw !== undefined || result.sse !== undefined) {
      res.writeHead(result.status ?? 200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const pieces =
        result.sseRaw !== undefined
          ? [result.sseRaw]
          : result.sse.map((item) => `data: ${typeof item === "string" ? item : JSON.stringify(item)}\n\n`);
      let all = pieces.join("");
      if (result.sse !== undefined && !all.includes("data: [DONE]")) all += "data: [DONE]\n\n";
      if (result.delayMs) {
        const parts = all.match(/data: .*?\n\n/g) ?? [all];
        for (const part of parts) {
          res.write(part);
          await new Promise((resolve) => setTimeout(resolve, result.delayMs));
        }
        res.end();
      } else {
        res.end(all);
      }
      return;
    }

    const status = result.status ?? 200;
    res.writeHead(status, { "content-type": "application/json" });
    if (result.raw !== undefined) {
      res.end(result.raw);
    } else {
      res.end(JSON.stringify(result.body));
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/v1/chat/completions`,
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      }),
  };
}

export function textResponse(content, extra = {}) {
  return {
    body: {
      id: "chatcmpl-mock",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      ...extra,
    },
  };
}

export function toolCallsResponse(toolCalls, content = null) {
  return {
    body: {
      id: "chatcmpl-mock",
      object: "chat.completion",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content,
            tool_calls: toolCalls.map((call, i) => ({
              id: call.id ?? `call_${i + 1}`,
              type: "function",
              function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
            })),
          },
          finish_reason: "tool_calls",
        },
      ],
    },
  };
}

/**
 * Build SSE events that stream `text` in the given chunks followed by a
 * finish_reason chunk.
 */
export function sseTextEvents(text, chunkSize = 4) {
  const events = [];
  for (let i = 0; i < text.length; i += chunkSize) {
    events.push({ choices: [{ index: 0, delta: { content: text.slice(i, i + chunkSize) }, finish_reason: null }] });
  }
  events.push({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
  return events;
}

/**
 * Build SSE events that stream one or more tool calls in fragments.
 * `toolCalls`: [{ id?, name, arguments }] where arguments may be object or string.
 */
export function sseToolCallEvents(toolCalls, content = null) {
  const events = [];
  if (content) {
    events.push({ choices: [{ index: 0, delta: { content }, finish_reason: null }] });
  }
  toolCalls.forEach((call, index) => {
    const id = call.id ?? `call_${index + 1}`;
    const args = typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.arguments ?? {});
    // First fragment carries id + name + first half of arguments.
    events.push({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              { index, id, type: "function", function: { name: call.name, arguments: args.slice(0, Math.ceil(args.length / 2)) } },
            ],
          },
          finish_reason: null,
        },
      ],
    });
    // Second fragment carries the rest of the arguments.
    events.push({
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index, function: { arguments: args.slice(Math.ceil(args.length / 2)) } }] },
          finish_reason: null,
        },
      ],
    });
  });
  events.push({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
  return events;
}
