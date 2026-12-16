/**
 * Mock of the GitHub endpoints used by the Copilot provider plus a Copilot
 * chat-completions API, for tests. One server plays all roles:
 *
 *   POST /login/device/code            → device + user code
 *   POST /login/oauth/access_token     → `authorization_pending` × pendingPolls, then the token
 *   GET  /user                         → { login }
 *   GET  /copilot_internal/v2/token    → Copilot session token (or the configured failure)
 *   GET  /models                       → model list
 *   POST /chat/completions             → `completions(body, index)` like test-support/mock-llm.js,
 *                                        after checking the Copilot token and headers
 *
 * Point the agent at it with TERMINAL_CODE_AGENT_GITHUB_URL and
 * TERMINAL_CODE_AGENT_GITHUB_API_URL (both = server.url).
 */
import http from "node:http";

export async function startMockGithub(options = {}) {
  const state = {
    pendingPolls: options.pendingPolls ?? 1,
    slowDownPolls: options.slowDownPolls ?? 0,
    denied: options.denied ?? false,
    expired: options.expired ?? false,
    githubToken: options.githubToken ?? "gho_mockGitHubToken1234567890",
    login: options.login ?? "octocat",
    copilotStatus: options.copilotStatus ?? 200, // 401 / 403 / 404 / 500 to simulate failures
    copilotBody: options.copilotBody,
    tokenTtlSeconds: options.tokenTtlSeconds ?? 1800,
    tokenCounter: 0,
    rejectCopilotTokens: new Set(), // tokens the chat endpoint answers 401 to
    rejectAllSessions: false, // when true, the chat endpoint answers 401 to every token
    completions: options.completions ?? (() => ({ status: 200, body: { choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] } })),
    models: options.models ?? [
      { id: "gpt-4.1", name: "GPT-4.1", vendor: "OpenAI", capabilities: { type: "chat", supports: { tool_calls: true } }, policy: { state: "enabled" }, model_picker_enabled: true },
      { id: "text-embedding-3-small", name: "Embedding", capabilities: { type: "embeddings" } },
      { id: "o-mini", name: "Mini", vendor: "OpenAI", capabilities: { type: "chat", supports: { tool_calls: false } } },
    ],
    requests: [], // { method, path, headers, body }
  };
  let completionIndex = 0;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      let body = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = text;
      }
      const url = new URL(req.url, "http://localhost");
      state.requests.push({ method: req.method, path: url.pathname, headers: { ...req.headers }, body });
      const json = (status, payload, headers = {}) => {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify(payload));
      };

      if (req.method === "POST" && url.pathname === "/login/device/code") {
        if (body?.client_id !== "Iv1.b507a08c87ecfe98") return json(400, { error: "bad_client" });
        return json(200, {
          device_code: "device-code-xyz",
          user_code: "ABCD-1234",
          verification_uri: `${state.url}/login/device`,
          expires_in: 900,
          interval: 0,
        });
      }
      if (req.method === "POST" && url.pathname === "/login/oauth/access_token") {
        if (body?.device_code !== "device-code-xyz") return json(200, { error: "incorrect_device_code" });
        if (state.expired) return json(200, { error: "expired_token" });
        if (state.denied) return json(200, { error: "access_denied" });
        if (state.slowDownPolls > 0) {
          state.slowDownPolls -= 1;
          return json(200, { error: "slow_down", interval: 10 });
        }
        if (state.pendingPolls > 0) {
          state.pendingPolls -= 1;
          return json(200, { error: "authorization_pending" });
        }
        return json(200, { access_token: state.githubToken, token_type: "bearer", scope: "read:user" });
      }
      if (req.method === "GET" && url.pathname === "/user") {
        if (req.headers.authorization !== `Bearer ${state.githubToken}`) return json(401, { message: "Bad credentials" });
        return json(200, { login: state.login });
      }
      if (req.method === "GET" && url.pathname === "/copilot_internal/v2/token") {
        if (req.headers.authorization !== `token ${state.githubToken}`) return json(401, { message: "Bad credentials" });
        if (state.copilotStatus !== 200) {
          return json(state.copilotStatus, state.copilotBody ?? { message: state.copilotStatus === 500 ? "boom" : "Copilot is not available for this account" });
        }
        state.tokenCounter += 1;
        const token = `tid=mock-session-${state.tokenCounter};exp=${Math.floor(Date.now() / 1000) + state.tokenTtlSeconds}`;
        return json(200, {
          token,
          expires_at: Math.floor(Date.now() / 1000) + state.tokenTtlSeconds,
          refresh_in: Math.max(1, state.tokenTtlSeconds - 300),
          endpoints: { api: state.url },
          sku: "copilot_for_individual",
          chat_enabled: true,
        });
      }

      // Copilot API (chat + models): requires a session token issued above.
      const auth = req.headers.authorization ?? "";
      const sessionToken = auth.startsWith("Bearer ") ? auth.slice(7) : null;
      const validSession =
        sessionToken && sessionToken.startsWith("tid=mock-session-") && !state.rejectCopilotTokens.has(sessionToken) && !state.rejectAllSessions;
      if (url.pathname === "/models" || url.pathname === "/chat/completions") {
        if (!validSession) return json(401, { error: { message: "unauthorized: token expired or invalid" } });
        if (req.headers["copilot-integration-id"] !== "vscode-chat" || !req.headers["editor-version"]) {
          return json(400, { error: { message: "missing copilot headers" } });
        }
      }
      if (req.method === "GET" && url.pathname === "/models") return json(200, { data: state.models });
      if (req.method === "POST" && url.pathname === "/chat/completions") {
        const reply = state.completions(body, completionIndex++);
        if (reply?.sse) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          for (const event of reply.sse) res.write(`data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`);
          res.write("data: [DONE]\n\n");
          return res.end();
        }
        return json(reply?.status ?? 200, reply?.body ?? reply);
      }
      return json(404, { message: `no mock for ${req.method} ${url.pathname}` });
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  state.url = `http://127.0.0.1:${server.address().port}`;
  state.server = server;
  state.close = () => new Promise((resolve) => server.close(() => resolve()));
  state.env = () => ({ TERMINAL_CODE_AGENT_GITHUB_URL: state.url, TERMINAL_CODE_AGENT_GITHUB_API_URL: state.url });
  return state;
}
