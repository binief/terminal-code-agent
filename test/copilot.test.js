import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { startMockGithub } from "../test-support/mock-github.js";
import {
  createCredentialStore,
  createCopilotAuth,
  requestDeviceCode,
  pollForAccessToken,
  exchangeCopilotToken,
  login,
  logout,
  redactSecrets,
  userConfigDir,
  CopilotNotSignedInError,
  COPILOT_HEADERS,
} from "../src/copilot.js";
import { chatCompletion, streamChatCompletion } from "../src/llm.js";
import { resolveConfig } from "../src/config.js";
import { createAgent } from "../src/agent.js";
import { ConfigError, LlmError } from "../src/errors.js";

async function tempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tca-copilot-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

const noSleep = async () => {};

test("userConfigDir follows TERMINAL_CODE_AGENT_CONFIG_DIR, XDG_CONFIG_HOME, then ~/.config", () => {
  assert.equal(userConfigDir({ TERMINAL_CODE_AGENT_CONFIG_DIR: "/x/y" }), path.resolve("/x/y"));
  assert.equal(userConfigDir({ XDG_CONFIG_HOME: "/xdg" }), path.join("/xdg", "terminal-code-agent"));
  assert.equal(userConfigDir({}), path.join(os.homedir(), ".config", "terminal-code-agent"));
});

test("redactSecrets masks GitHub and Copilot tokens", () => {
  assert.equal(redactSecrets("token gho_ABCdef1234567890 leaked"), "token gho_…[redacted] leaked");
  assert.equal(redactSecrets("x github_pat_11AAAAAAA_bbbbbbbb y"), "x gith…[redacted] y");
  assert.equal(redactSecrets('{"token":"tid=abc123;exp=1700000000"}'), '{"token":"tid=[redacted];exp=1700000000"}');
  assert.equal(redactSecrets("Authorization: Bearer sk-abcdefghijklmnop"), "Authorization: Bearer [redacted]");
  assert.equal(redactSecrets("nothing here"), "nothing here");
});

test("credential store writes a 0600 file in a 0700 directory, prefers the env token, and clears", async (t) => {
  const dir = path.join(await tempDir(t), "nested", "cfg");
  const env = { TERMINAL_CODE_AGENT_CONFIG_DIR: dir };
  const store = createCredentialStore({ env });
  assert.equal(await store.load(), null);

  const file = await store.save({ token: "gho_secret123456", user: "octocat" });
  assert.equal(file, path.join(dir, "copilot.json"));
  if (process.platform !== "win32") {
    assert.equal((await fs.stat(dir)).mode & 0o777, 0o700);
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  }
  const loaded = await store.load();
  assert.equal(loaded.token, "gho_secret123456");
  assert.equal(loaded.user, "octocat");
  assert.equal(loaded.source, "file");
  assert.match(loaded.createdAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(Object.keys(JSON.parse(await fs.readFile(file, "utf8")).github).sort(), ["createdAt", "oauthToken", "user"]);

  // Environment token wins and is never written.
  const envStore = createCredentialStore({ env: { ...env, COPILOT_GITHUB_TOKEN: " gho_fromEnv0000000 " } });
  assert.deepEqual(await envStore.load(), { token: "gho_fromEnv0000000", user: null, createdAt: null, source: "env" });

  // Corrupt file: actionable error, no crash.
  await fs.writeFile(file, "{not json", "utf8");
  await assert.rejects(() => store.load(), (error) => error instanceof LlmError && /not valid JSON.*copilot logout/.test(error.message));

  assert.equal(await store.clear(), true);
  assert.equal(await store.clear(), false);
  assert.equal(await store.load(), null);
});

test("device flow: requests a code, tolerates pending/slow_down polls, and returns the token", async (t) => {
  const gh = await startMockGithub({ pendingPolls: 2, slowDownPolls: 1 });
  t.after(() => gh.close());
  const env = gh.env();

  const code = await requestDeviceCode({ env });
  assert.equal(code.userCode, "ABCD-1234");
  assert.equal(code.verificationUri, `${gh.url}/login/device`);
  assert.equal(code.deviceCode, "device-code-xyz");
  const deviceReq = gh.requests.find((r) => r.path === "/login/device/code");
  assert.deepEqual(deviceReq.body, { client_id: "Iv1.b507a08c87ecfe98", scope: "read:user" });
  assert.equal(deviceReq.headers.accept, "application/json");

  const waits = [];
  const polls = [];
  const token = await pollForAccessToken({
    deviceCode: code.deviceCode,
    interval: 5,
    expiresIn: 900,
    env,
    sleep: async (ms) => waits.push(ms),
    onPoll: (status) => polls.push(status),
  });
  assert.equal(token, "gho_mockGitHubToken1234567890");
  assert.deepEqual(polls, ["slow_down", "authorization_pending", "authorization_pending"]);
  // slow_down adds 5 s to the interval for every later poll.
  assert.deepEqual(waits, [5000, 10000, 10000, 10000]);
  const tokenReq = gh.requests.find((r) => r.path === "/login/oauth/access_token");
  assert.equal(tokenReq.body.grant_type, "urn:ietf:params:oauth:grant-type:device_code");
});

test("device flow: expired, denied, cancelled, and timed-out codes produce clear errors", async (t) => {
  const expired = await startMockGithub({ expired: true });
  t.after(() => expired.close());
  await assert.rejects(
    () => pollForAccessToken({ deviceCode: "device-code-xyz", env: expired.env(), sleep: noSleep }),
    /GitHub sign-in timed out: the code expired.*copilot login/,
  );
  const denied = await startMockGithub({ denied: true });
  t.after(() => denied.close());
  await assert.rejects(
    () => pollForAccessToken({ deviceCode: "device-code-xyz", env: denied.env(), sleep: noSleep }),
    /GitHub sign-in was denied.*Nothing was stored/,
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => pollForAccessToken({ deviceCode: "device-code-xyz", env: denied.env(), sleep: noSleep, signal: controller.signal }),
    /GitHub sign-in was cancelled/,
  );
  await assert.rejects(
    () => pollForAccessToken({ deviceCode: "device-code-xyz", env: denied.env(), sleep: noSleep, expiresIn: -1 }),
    /GitHub sign-in timed out/,
  );
  // Unknown device code → GitHub's error is surfaced.
  await assert.rejects(
    () => pollForAccessToken({ deviceCode: "other", env: denied.env(), sleep: noSleep }),
    /GitHub sign-in failed: .*incorrect_device_code/,
  );
});

test("exchangeCopilotToken sends the Copilot client headers and maps failures to actionable errors", async (t) => {
  const ok = await startMockGithub();
  t.after(() => ok.close());
  const session = await exchangeCopilotToken("gho_mockGitHubToken1234567890", { env: ok.env() });
  assert.match(session.token, /^tid=mock-session-1;/);
  assert.equal(session.apiBase, ok.url);
  assert.equal(session.plan, "copilot_for_individual");
  assert.ok(session.expiresAt > Date.now() + 25 * 60_000);
  const req = ok.requests.find((r) => r.path === "/copilot_internal/v2/token");
  assert.equal(req.headers.authorization, "token gho_mockGitHubToken1234567890");
  assert.equal(req.headers["editor-version"], COPILOT_HEADERS["editor-version"]);
  assert.equal(req.headers["copilot-integration-id"], "vscode-chat");

  await assert.rejects(
    () => exchangeCopilotToken("gho_wrong", { env: ok.env() }),
    (e) => e instanceof LlmError && e.status === 401 && /invalid or was revoked.*GitHub said: "Bad credentials".*copilot login/.test(e.message),
  );
  for (const status of [403, 404]) {
    const noAccess = await startMockGithub({ copilotStatus: status });
    t.after(() => noAccess.close());
    await assert.rejects(
      () => exchangeCopilotToken("gho_mockGitHubToken1234567890", { env: noAccess.env() }),
      (e) => e.status === status && /does not have access to GitHub Copilot.*settings\/copilot.*copilot logout/.test(e.message),
    );
  }
  const broken = await startMockGithub({ copilotStatus: 500 });
  t.after(() => broken.close());
  await assert.rejects(
    () => exchangeCopilotToken("gho_mockGitHubToken1234567890", { env: broken.env() }),
    /Copilot token request failed: .*HTTP 500.*GitHub said: "boom".*try again shortly/,
  );
  // Error bodies that echo tokens are redacted.
  const leaky = await startMockGithub({ copilotStatus: 500, copilotBody: { message: "bad token gho_leakedLeakedLeaked" } });
  t.after(() => leaky.close());
  await assert.rejects(
    () => exchangeCopilotToken("gho_mockGitHubToken1234567890", { env: leaky.env() }),
    (e) => !e.message.includes("gho_leaked") && e.message.includes("gho_…[redacted]"),
  );
  // Unreachable GitHub: network failure explained without llm.url hints.
  const closed = await startMockGithub();
  await closed.close();
  await assert.rejects(
    () => exchangeCopilotToken("gho_x", { env: { TERMINAL_CODE_AGENT_GITHUB_API_URL: closed.url } }),
    (e) => new RegExp(`Copilot token request failed: could not reach ${closed.url}/copilot_internal/v2/token: connection refused`).test(e.message) && !/llm\.url/.test(e.message),
  );
});

test("createCopilotAuth: caches the session token, refreshes before expiry, invalidates on demand, sets x-initiator", async (t) => {
  const gh = await startMockGithub({ tokenTtlSeconds: 1800 });
  t.after(() => gh.close());
  const dir = await tempDir(t);
  const env = { ...gh.env(), TERMINAL_CODE_AGENT_CONFIG_DIR: dir };
  const store = createCredentialStore({ env });

  // Not signed in → specific error class with the login hint.
  const anonymous = createCopilotAuth({ env, store });
  await assert.rejects(() => anonymous.resolve({ messages: [] }), (e) => e instanceof CopilotNotSignedInError && /copilot login/.test(e.message));

  await store.save({ token: "gho_mockGitHubToken1234567890", user: "octocat" });
  let clock = Date.now();
  const auth = createCopilotAuth({ env, store, now: () => clock });
  const first = await auth.resolve({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(first.url, `${gh.url}/chat/completions`);
  assert.match(first.headers.authorization, /^Bearer tid=mock-session-1;/);
  assert.equal(first.headers["x-initiator"], "user");
  assert.equal(first.headers["copilot-integration-id"], "vscode-chat");

  // Cached: no second exchange; tool-result follow-ups are "agent" initiated.
  const second = await auth.resolve({ messages: [{ role: "tool", content: "out" }] });
  assert.equal(second.headers.authorization, first.headers.authorization);
  assert.equal(second.headers["x-initiator"], "agent");
  assert.equal(gh.tokenCounter, 1);

  // Concurrent callers share one exchange.
  auth.invalidate();
  const [a, b] = await Promise.all([auth.resolve({ messages: [] }), auth.resolve({ messages: [] })]);
  assert.equal(a.headers.authorization, b.headers.authorization);
  assert.equal(gh.tokenCounter, 2);

  // Within 2 minutes of expiry the token is renewed proactively.
  clock += (1800 - 90) * 1000;
  const third = await auth.resolve({ messages: [] });
  assert.match(third.headers.authorization, /mock-session-3;/);
  assert.equal(gh.tokenCounter, 3);

  const status = await auth.status();
  assert.equal(status.signedIn, true);
  assert.equal(status.user, "octocat");
  assert.equal(status.copilot.ok, true);
  assert.equal(status.copilot.apiBase, gh.url);
  assert.ok(!JSON.stringify(status).includes("gho_"), "status never exposes the GitHub token");
  assert.ok(!JSON.stringify(status).includes("tid="), "status never exposes the Copilot token");

  const models = await auth.listModels();
  assert.deepEqual(
    models.map((m) => [m.id, m.toolCalls]),
    [
      ["gpt-4.1", true],
      ["o-mini", false],
    ],
    "embedding models are filtered out",
  );
});

test("chatCompletion/streamChatCompletion use llm.auth per attempt and refresh once after HTTP 401", async (t) => {
  const gh = await startMockGithub({
    completions: (body, index) => ({
      status: 200,
      body: { choices: [{ index: 0, message: { role: "assistant", content: `reply ${index} via ${body.model}` }, finish_reason: "stop" }] },
    }),
  });
  t.after(() => gh.close());
  const dir = await tempDir(t);
  const env = { ...gh.env(), TERMINAL_CODE_AGENT_CONFIG_DIR: dir };
  const store = createCredentialStore({ env });
  await store.save({ token: "gho_mockGitHubToken1234567890", user: "octocat" });
  const auth = createCopilotAuth({ env, store });
  const llm = { provider: "copilot", model: "gpt-4.1", auth, timeoutMs: 5000, maxRetries: 0 };
  const messages = [{ role: "user", content: "hello" }];

  const result = await chatCompletion({ llm, messages });
  assert.equal(result.content, "reply 0 via gpt-4.1");
  const chat = gh.requests.filter((r) => r.path === "/chat/completions");
  assert.equal(chat.length, 1);
  assert.match(chat[0].headers.authorization, /^Bearer tid=mock-session-1;/);
  assert.equal(chat[0].headers["x-initiator"], "user");
  assert.equal(chat[0].headers["editor-plugin-version"], COPILOT_HEADERS["editor-plugin-version"]);

  // Server rejects the cached session (expired on their side): one transparent
  // refresh + retry even with maxRetries 0, then success with a new token.
  gh.rejectCopilotTokens.add(chat[0].headers.authorization.slice(7));
  const again = await chatCompletion({ llm, messages });
  assert.equal(again.content, "reply 1 via gpt-4.1");
  const afterRefresh = gh.requests.filter((r) => r.path === "/chat/completions");
  assert.equal(afterRefresh.length, 3);
  assert.match(afterRefresh[2].headers.authorization, /mock-session-2;/);

  // A second consecutive 401 is reported, not retried forever: exactly one
  // refresh (new session token) and one more request, then the error.
  gh.rejectAllSessions = true;
  const countBefore = gh.requests.filter((r) => r.path === "/chat/completions").length;
  const tokensBefore = gh.tokenCounter;
  await assert.rejects(() => chatCompletion({ llm: { ...llm, maxRetries: 3 }, messages }), (e) => e instanceof LlmError && e.status === 401 && /HTTP 401/.test(e.message));
  assert.equal(gh.requests.filter((r) => r.path === "/chat/completions").length, countBefore + 2);
  assert.equal(gh.tokenCounter, tokensBefore + 1);
  gh.rejectAllSessions = false;

  // Streaming path: same hook, "agent" initiator after a tool message.
  gh.completions = () => ({ sse: [{ choices: [{ index: 0, delta: { content: "streamed" }, finish_reason: null }] }, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }] });
  const deltas = [];
  const freshAuth = createCopilotAuth({ env, store });
  const streamed = await streamChatCompletion({ llm: { ...llm, auth: freshAuth }, messages: [...messages, { role: "assistant", content: "x" }, { role: "tool", content: "y", tool_call_id: "1" }], onDelta: (d) => deltas.push(d) });
  assert.equal(streamed.content, "streamed");
  assert.deepEqual(deltas, ["streamed"]);
  const last = gh.requests.filter((r) => r.path === "/chat/completions").at(-1);
  assert.equal(last.headers["x-initiator"], "agent");

  // Provider errors (not signed in) are final: no network attempt, no retry.
  await store.clear();
  const signedOut = createCopilotAuth({ env, store });
  const before = gh.requests.length;
  await assert.rejects(() => chatCompletion({ llm: { ...llm, auth: signedOut, maxRetries: 3 }, messages }), CopilotNotSignedInError);
  await assert.rejects(() => streamChatCompletion({ llm: { ...llm, auth: signedOut, maxRetries: 3 }, messages }), CopilotNotSignedInError);
  assert.equal(gh.requests.length, before);

  // An explicit llm.url still overrides the provider's endpoint.
  gh.completions = () => ({ status: 200, body: { choices: [{ index: 0, message: { role: "assistant", content: "reply via proxy" }, finish_reason: "stop" }] } });
  await store.save({ token: "gho_mockGitHubToken1234567890", user: "octocat" });
  const proxied = await chatCompletion({ llm: { ...llm, auth: createCopilotAuth({ env, store }), url: `${gh.url}/chat/completions?via=proxy` }, messages });
  assert.equal(proxied.content, "reply via proxy");
  assert.ok(gh.requests.at(-1).headers.authorization.startsWith("Bearer tid="));
});

test("config: llm.provider copilot makes url optional, defaults the model, and rejects api keys", async () => {
  const load = (llm) => resolveConfig({ llm }, { baseDir: "/tmp" });
  const cfg = await load({ provider: "copilot" });
  assert.equal(cfg.llm.provider, "copilot");
  assert.equal(cfg.llm.url, undefined);
  assert.equal(cfg.llm.model, "gpt-4.1");
  assert.equal((await load({ provider: "copilot", model: "claude-sonnet-4" })).llm.model, "claude-sonnet-4");
  assert.equal((await load({ url: "http://x/v1/chat/completions" })).llm.provider, "openai");
  assert.equal((await load({ provider: "openai", url: "http://x/v1/chat/completions" })).llm.model, undefined);
  await assert.rejects(() => load({ provider: "copilot", apiKey: "sk-x" }), (e) => e instanceof ConfigError && /cannot be used with llm\.provider "copilot".*copilot login/.test(e.message));
  await assert.rejects(() => load({ provider: "copilot", apiKeyEnv: "X" }), ConfigError);
  await assert.rejects(() => load({ provider: "bard" }), /llm\.provider must be one of "openai", "copilot"/);
  await assert.rejects(() => load({ provider: "openai" }), /llm\.url is required/);
  await assert.rejects(() => load({ provider: "copilot", url: "ftp://x" }), /must use http/);
});

test("createAgent attaches the Copilot auth hook once and subagents share it", async (t) => {
  const gh = await startMockGithub({
    completions: (body) => {
      const user = body.messages.find((m) => m.role === "user")?.content ?? "";
      const tools = body.messages.filter((m) => m.role === "tool");
      if (user.startsWith("SUB")) return { status: 200, body: { choices: [{ index: 0, message: { role: "assistant", content: "sub done" }, finish_reason: "stop" }] } };
      if (tools.length === 0) {
        return { status: 200, body: { choices: [{ index: 0, message: { role: "assistant", content: "", tool_calls: [{ id: "d1", type: "function", function: { name: "delegate_to_subagent", arguments: JSON.stringify({ task: "SUB x" }) } }] }, finish_reason: "tool_calls" }] } };
      }
      return { status: 200, body: { choices: [{ index: 0, message: { role: "assistant", content: "main done" }, finish_reason: "stop" }] } };
    },
  });
  t.after(() => gh.close());
  const dir = await tempDir(t);
  const env = { ...gh.env(), TERMINAL_CODE_AGENT_CONFIG_DIR: dir };
  await createCredentialStore({ env }).save({ token: "gho_mockGitHubToken1234567890", user: "octocat" });
  const config = await resolveConfig({ llm: { provider: "copilot", stream: false }, workspace: dir, subagent: { maxSteps: 2 } }, { baseDir: dir });
  const agent = createAgent({ config, env });
  assert.equal(agent.config.llm.auth.provider, "copilot");
  assert.equal(await agent.run("go"), "main done");
  assert.equal(gh.tokenCounter, 1, "root agent and subagent share one Copilot session");
  const chats = gh.requests.filter((r) => r.path === "/chat/completions");
  assert.equal(chats.length, 3);
  assert.ok(chats.every((r) => r.headers.authorization.startsWith("Bearer tid=mock-session-1;")));
  // Config object stays a plain description: the hook is attached to the agent's copy.
  assert.equal(config.llm.auth, undefined);
});

test("login stores the token and verifies Copilot; without Copilot access the error is actionable and the sign-in is kept", async (t) => {
  const gh = await startMockGithub({ pendingPolls: 1 });
  t.after(() => gh.close());
  const dir = await tempDir(t);
  const env = { ...gh.env(), TERMINAL_CODE_AGENT_CONFIG_DIR: dir };
  const store = createCredentialStore({ env });
  const codes = [];
  const result = await login({ env, store, sleep: noSleep, onCode: (c) => codes.push(c.userCode) });
  assert.deepEqual(codes, ["ABCD-1234"]);
  assert.equal(result.user, "octocat");
  assert.equal(result.credentialsPath, path.join(dir, "copilot.json"));
  assert.equal(result.copilot.plan, "copilot_for_individual");
  assert.equal((await store.load()).token, "gho_mockGitHubToken1234567890");

  const noAccess = await startMockGithub({ copilotStatus: 404 });
  t.after(() => noAccess.close());
  const dir2 = await tempDir(t);
  const env2 = { ...noAccess.env(), TERMINAL_CODE_AGENT_CONFIG_DIR: dir2 };
  const store2 = createCredentialStore({ env: env2 });
  await assert.rejects(() => login({ env: env2, store: store2, sleep: noSleep }), /does not have access to GitHub Copilot \(HTTP 404\)/);
  assert.ok(await store2.load(), "GitHub sign-in is kept so `copilot status` can explain");

  const out = await logout({ env: env2, store: store2 });
  assert.deepEqual(out, { removed: true, credentialsPath: path.join(dir2, "copilot.json"), envTokenSet: false });
  assert.equal(await store2.load(), null);
  assert.equal((await logout({ env: { ...env2, COPILOT_GITHUB_TOKEN: "gho_x" }, store: store2 })).envTokenSet, true);
});
