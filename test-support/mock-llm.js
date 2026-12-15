import http from "node:http";

/**
 * Start a local OpenAI-compatible mock server.
 *
 * `responder(requestBody, callIndex, req)` returns:
 *   - { status?, body } for a JSON response, or { raw: string } for raw text.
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
