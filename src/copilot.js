/**
 * GitHub Copilot provider: sign-in, credential storage, and per-request
 * authentication for the agent's chat-completions calls.
 *
 * How it fits together:
 *
 *   1. `login()` runs the GitHub *device flow*: the user opens
 *      https://github.com/login/device, types a short code, and GitHub hands
 *      back an OAuth token for the Copilot app (scope `read:user`). That
 *      long-lived token is the only thing persisted, in a 0600 file under the
 *      user's config directory (never in config.json or the repository).
 *   2. Before each LLM request `createCopilotAuth().resolve()` exchanges the
 *      GitHub token for a short-lived Copilot API token (about 30 minutes),
 *      caches it in memory, refreshes it before it expires, and returns the
 *      Copilot endpoint plus the headers the API requires.
 *   3. `status()` / `logout()` back the matching CLI subcommands.
 *
 * Nothing in this module ever prints or logs a token.
 */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { LlmError } from "./errors.js";
import { describeFetchFailure } from "./llm.js";

/** OAuth app id of GitHub Copilot's editor integration (public, not a secret). */
export const COPILOT_CLIENT_ID = "Iv1.b507a08c87ecfe98";
export const COPILOT_SCOPE = "read:user";
export const DEFAULT_COPILOT_MODEL = "gpt-4.1";
export const DEFAULT_COPILOT_API = "https://api.githubcopilot.com";
export const COPILOT_GITHUB_TOKEN_ENV = "COPILOT_GITHUB_TOKEN";
export const CREDENTIALS_FILE = "copilot.json";

/** Refresh the Copilot token this long before GitHub says it expires. */
const REFRESH_MARGIN_MS = 2 * 60_000;
const CONNECT_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Headers the Copilot API expects from a client. They identify this agent
 * as a Copilot Chat-compatible editor integration.
 */
export const COPILOT_HEADERS = Object.freeze({
  "user-agent": "GitHubCopilotChat/0.26.7",
  "editor-version": "vscode/1.99.3",
  "editor-plugin-version": "copilot-chat/0.26.7",
  "copilot-integration-id": "vscode-chat",
  "openai-intent": "conversation-panel",
});

/**
 * GitHub endpoints. Overridable through the environment for tests and for
 * GitHub Enterprise deployments.
 */
export function githubEndpoints(env = process.env) {
  const web = (env.TERMINAL_CODE_AGENT_GITHUB_URL || "https://github.com").replace(/\/+$/, "");
  const api = (env.TERMINAL_CODE_AGENT_GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, "");
  return {
    deviceCode: `${web}/login/device/code`,
    accessToken: `${web}/login/oauth/access_token`,
    verification: `${web}/login/device`,
    user: `${api}/user`,
    copilotToken: `${api}/copilot_internal/v2/token`,
  };
}

/**
 * Directory for the agent's user-level state (credentials). Precedence:
 * `TERMINAL_CODE_AGENT_CONFIG_DIR`, then `$XDG_CONFIG_HOME/terminal-code-agent`,
 * then `%APPDATA%\terminal-code-agent` on Windows, else
 * `~/.config/terminal-code-agent`.
 */
export function userConfigDir(env = process.env) {
  if (env.TERMINAL_CODE_AGENT_CONFIG_DIR) return path.resolve(env.TERMINAL_CODE_AGENT_CONFIG_DIR);
  if (env.XDG_CONFIG_HOME) return path.join(env.XDG_CONFIG_HOME, "terminal-code-agent");
  if (process.platform === "win32" && env.APPDATA) return path.join(env.APPDATA, "terminal-code-agent");
  return path.join(os.homedir(), ".config", "terminal-code-agent");
}

/** Mask anything that looks like a GitHub or Copilot token in free text. */
export function redactSecrets(text) {
  return String(text ?? "")
    .replace(/\b(gh[opusr]|github_pat)_[A-Za-z0-9_]{6,}/g, (m) => `${m.slice(0, 4)}…[redacted]`)
    .replace(/\btid=[^;\s"'}]+/g, "tid=[redacted]")
    .replace(/\b(Bearer|token)\s+[A-Za-z0-9._\-=;]{12,}/gi, "$1 [redacted]");
}

/**
 * Persistent store for the GitHub OAuth token.
 *
 * The file is created with mode 0600 inside a 0700 directory (on Windows the
 * directory inherits the user's profile ACL). A token in the
 * `COPILOT_GITHUB_TOKEN` environment variable takes precedence over the file
 * (useful for headless machines) and is never written to disk.
 */
export function createCredentialStore({ env = process.env } = {}) {
  const dir = userConfigDir(env);
  const file = path.join(dir, CREDENTIALS_FILE);
  return {
    path: file,
    /** @returns {Promise<{ token: string, user: string|null, createdAt: string|null, source: "env"|"file" } | null>} */
    async load() {
      const fromEnv = env[COPILOT_GITHUB_TOKEN_ENV];
      if (typeof fromEnv === "string" && fromEnv.trim().length > 0) {
        return { token: fromEnv.trim(), user: null, createdAt: null, source: "env" };
      }
      let text;
      try {
        text = await fs.readFile(file, "utf8");
      } catch (error) {
        if (error?.code === "ENOENT") return null;
        throw new LlmError(`Could not read Copilot credentials at ${file}: ${error?.message ?? error}`, { cause: error });
      }
      let data;
      try {
        data = JSON.parse(text);
      } catch (error) {
        throw new LlmError(
          `Copilot credentials file ${file} is not valid JSON. Run \`terminal-code-agent copilot logout\` and sign in again.`,
          { cause: error },
        );
      }
      const token = data?.github?.oauthToken;
      if (typeof token !== "string" || token.length === 0) return null;
      return {
        token,
        user: typeof data.github.user === "string" ? data.github.user : null,
        createdAt: typeof data.github.createdAt === "string" ? data.github.createdAt : null,
        source: "file",
      };
    },
    async save({ token, user }) {
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      const payload = JSON.stringify(
        { version: 1, github: { oauthToken: token, user: user ?? null, createdAt: new Date().toISOString() } },
        null,
        2,
      );
      // Write to a temp file first so a crash never leaves a half-written or
      // world-readable credentials file, then move it into place.
      const tmp = `${file}.${process.pid}.tmp`;
      await fs.writeFile(tmp, `${payload}\n`, { encoding: "utf8", mode: 0o600 });
      try {
        await fs.chmod(tmp, 0o600);
      } catch {
        // Not supported on this platform (e.g. Windows); the directory ACL applies.
      }
      await fs.rename(tmp, file);
      return file;
    },
    /** @returns {Promise<boolean>} whether a file was removed */
    async clear() {
      try {
        await fs.unlink(file);
        return true;
      } catch (error) {
        if (error?.code === "ENOENT") return false;
        throw new LlmError(`Could not remove Copilot credentials at ${file}: ${error?.message ?? error}`, { cause: error });
      }
    },
  };
}

function getFetch(fetchImpl) {
  const impl = fetchImpl ?? globalThis.fetch;
  if (typeof impl !== "function") throw new LlmError("No fetch implementation available. Use Node.js 18+ or pass fetchImpl.");
  return impl;
}

/** fetch with a timeout and a readable failure message; returns { response, text }. */
async function request(fetchImpl, url, { method = "GET", headers = {}, body, signal, timeoutMs = REQUEST_TIMEOUT_MS } = {}, what) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onAbort = () => controller.abort();
  signal?.addEventListener?.("abort", onAbort, { once: true });
  try {
    const response = await fetchImpl(url, {
      method,
      headers: { accept: "application/json", ...headers },
      body,
      signal: controller.signal,
    });
    const text = await response.text();
    return { response, text };
  } catch (error) {
    if (signal?.aborted) throw new LlmError(`${what} was cancelled.`, { cause: error });
    const reason = describeFetchFailure(error, { url, timeoutMs, connectTimeoutMs: CONNECT_TIMEOUT_MS, timedOut })
      .replace(" Is the LLM server running and llm.url correct?", "")
      .replace(" Check the hostname in llm.url.", "");
    throw new LlmError(`${what} failed: could not reach ${url}: ${reason} Check your network connection.`, { cause: error });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.("abort", onAbort);
  }
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function snippet(text, max = 300) {
  const clean = redactSecrets(text).replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/**
 * Step 1 of the device flow: ask GitHub for a user code.
 * @returns {Promise<{ deviceCode: string, userCode: string, verificationUri: string, expiresIn: number, interval: number }>}
 */
export async function requestDeviceCode({ env = process.env, fetchImpl, signal } = {}) {
  const endpoints = githubEndpoints(env);
  const { response, text } = await request(
    getFetch(fetchImpl),
    endpoints.deviceCode,
    {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": COPILOT_HEADERS["user-agent"] },
      body: JSON.stringify({ client_id: COPILOT_CLIENT_ID, scope: COPILOT_SCOPE }),
      signal,
    },
    "GitHub sign-in",
  );
  const data = parseJson(text);
  if (!response.ok || !data?.device_code || !data?.user_code) {
    throw new LlmError(
      `GitHub sign-in failed: ${endpoints.deviceCode} returned HTTP ${response.status}${snippet(text) ? ` (${snippet(text)})` : ""}. Try again in a moment.`,
    );
  }
  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: data.verification_uri || endpoints.verification,
    expiresIn: Number.isFinite(data.expires_in) ? data.expires_in : 900,
    interval: Number.isFinite(data.interval) ? data.interval : 5,
  };
}

/**
 * Step 2 of the device flow: poll until the user approves (or the code
 * expires / is denied). Honors GitHub's `interval` and `slow_down` backoff.
 * @returns {Promise<string>} the GitHub OAuth token
 */
export async function pollForAccessToken({ deviceCode, interval = 5, expiresIn = 900, env = process.env, fetchImpl, signal, sleep = defaultSleep, onPoll } = {}) {
  const endpoints = githubEndpoints(env);
  const fetchFn = getFetch(fetchImpl);
  const deadline = Date.now() + expiresIn * 1000;
  let waitSeconds = Math.max(1, interval);
  while (true) {
    if (signal?.aborted) throw new LlmError("GitHub sign-in was cancelled.");
    if (Date.now() > deadline) {
      throw new LlmError("GitHub sign-in timed out: the code expired before it was entered. Run `terminal-code-agent copilot login` again.");
    }
    await sleep(waitSeconds * 1000, signal);
    if (signal?.aborted) throw new LlmError("GitHub sign-in was cancelled.");
    const { response, text } = await request(
      fetchFn,
      endpoints.accessToken,
      {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": COPILOT_HEADERS["user-agent"] },
        body: JSON.stringify({
          client_id: COPILOT_CLIENT_ID,
          device_code: deviceCode,
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        }),
        signal,
      },
      "GitHub sign-in",
    );
    const data = parseJson(text) ?? {};
    if (typeof data.access_token === "string" && data.access_token.length > 0) return data.access_token;
    onPoll?.(data.error ?? `http_${response.status}`);
    switch (data.error) {
      case "authorization_pending":
        continue;
      case "slow_down":
        waitSeconds += 5;
        continue;
      case "expired_token":
        throw new LlmError("GitHub sign-in timed out: the code expired before it was entered. Run `terminal-code-agent copilot login` again.");
      case "access_denied":
        throw new LlmError("GitHub sign-in was denied: the authorization request was cancelled on GitHub. Nothing was stored.");
      default:
        throw new LlmError(
          `GitHub sign-in failed: ${endpoints.accessToken} returned HTTP ${response.status}${data.error ? ` (${data.error}${data.error_description ? `: ${data.error_description}` : ""})` : snippet(text) ? ` (${snippet(text)})` : ""}.`,
        );
    }
  }
}

function defaultSleep(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      signal?.removeEventListener?.("abort", done);
      resolve();
    }
    signal?.addEventListener?.("abort", () => {
      clearTimeout(timer);
      done();
    }, { once: true });
  });
}

/** GitHub login of the token's owner (best effort; null when unavailable). */
export async function fetchGithubUser(token, { env = process.env, fetchImpl, signal } = {}) {
  const endpoints = githubEndpoints(env);
  try {
    const { response, text } = await request(
      getFetch(fetchImpl),
      endpoints.user,
      { headers: { authorization: `Bearer ${token}`, "user-agent": COPILOT_HEADERS["user-agent"] }, signal },
      "GitHub user lookup",
    );
    if (!response.ok) return null;
    const login = parseJson(text)?.login;
    return typeof login === "string" ? login : null;
  } catch {
    return null;
  }
}

/**
 * Exchange the GitHub OAuth token for a short-lived Copilot API token.
 * @returns {Promise<{ token: string, expiresAt: number, apiBase: string, plan: string|null, chatEnabled: boolean|null }>}
 */
export async function exchangeCopilotToken(githubToken, { env = process.env, fetchImpl, signal } = {}) {
  const endpoints = githubEndpoints(env);
  const { response, text } = await request(
    getFetch(fetchImpl),
    endpoints.copilotToken,
    { headers: { authorization: `token ${githubToken}`, ...COPILOT_HEADERS }, signal },
    "Copilot token request",
  );
  const data = parseJson(text);
  if (!response.ok) {
    const detail = snippet(data?.message ?? data?.error_details?.message ?? text, 200);
    const extra = detail ? ` GitHub said: "${detail}".` : "";
    switch (response.status) {
      case 401:
        throw new LlmError(
          `GitHub rejected the GitHub token (HTTP 401): it is invalid or was revoked.${extra} Run \`terminal-code-agent copilot login\` to sign in again.`,
          { status: 401 },
        );
      case 403:
      case 404:
        throw new LlmError(
          `This GitHub account does not have access to GitHub Copilot (HTTP ${response.status}).${extra} ` +
            "Make sure a Copilot plan is active for the account at https://github.com/settings/copilot (or that your organization has enabled Copilot for you), then try again. " +
            "To use a different account, run `terminal-code-agent copilot logout` and `terminal-code-agent copilot login`.",
          { status: response.status },
        );
      default:
        throw new LlmError(
          `Copilot token request failed: ${endpoints.copilotToken} returned HTTP ${response.status}.${extra}${response.status >= 500 ? " GitHub may be having issues; try again shortly." : ""}`,
          { status: response.status },
        );
    }
  }
  if (typeof data?.token !== "string" || data.token.length === 0) {
    throw new LlmError(`Copilot token request failed: ${endpoints.copilotToken} returned no token${snippet(text) ? ` (${snippet(text)})` : ""}.`);
  }
  const expiresAt = Number.isFinite(data.expires_at) ? data.expires_at * 1000 : Date.now() + 25 * 60_000;
  const apiBase = (typeof data.endpoints?.api === "string" && data.endpoints.api ? data.endpoints.api : DEFAULT_COPILOT_API).replace(/\/+$/, "");
  return {
    token: data.token,
    expiresAt,
    apiBase,
    plan: typeof data.sku === "string" ? data.sku : null,
    chatEnabled: typeof data.chat_enabled === "boolean" ? data.chat_enabled : null,
  };
}

export class CopilotNotSignedInError extends LlmError {
  constructor() {
    super(
      "Not signed in to GitHub Copilot. Run `terminal-code-agent copilot login` to sign in with your GitHub account " +
        `(or set ${COPILOT_GITHUB_TOKEN_ENV} to a GitHub OAuth token for the Copilot app).`,
    );
    this.name = "CopilotNotSignedInError";
  }
}

/**
 * Per-request authentication for `llm.provider: "copilot"`. Implements the
 * `llm.auth` hook consumed by src/llm.js: `resolve()` returns the endpoint
 * and headers for one request, `invalidate()` drops the cached Copilot token
 * (called after an HTTP 401 so the next attempt gets a fresh one).
 */
export function createCopilotAuth({ env = process.env, fetchImpl, store = createCredentialStore({ env }), now = Date.now } = {}) {
  let github = null; // { token, user, source }
  let copilot = null; // { token, expiresAt, apiBase, plan, chatEnabled }
  let pending = null;
  let generation = 0;
  const abortError = () => Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR" });

  async function githubToken(signal) {
    if (!github) {
      github = await store.load();
      if (!github) throw new CopilotNotSignedInError();
    }
    return github.token;
  }

  async function copilotToken({ signal } = {}) {
    if (copilot && copilot.expiresAt - REFRESH_MARGIN_MS > now()) return copilot;
    if (!pending) {
      const startedAtGeneration = generation;
      // One token exchange is shared by every concurrent caller. It must not
      // be bound to the first caller's signal: others would be cancelled by
      // an abort they never requested. Each caller applies its own below.
      pending = (async () => {
        const token = await githubToken();
        const session = await exchangeCopilotToken(token, { env, fetchImpl });
        // An invalidate/reset during the exchange must not install a token
        // that has just been discarded.
        if (startedAtGeneration === generation) copilot = session;
        return session;
      })().finally(() => {
        pending = null;
      });
      pending.catch(() => {}); // a caller that aborts still leaves a consumer
    }
    if (!signal) return pending;
    if (signal.aborted) throw abortError();
    let onAbort;
    const cancelled = new Promise((_, reject) => {
      onAbort = () => reject(abortError());
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([pending, cancelled]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  return {
    provider: "copilot",
    store,
    async resolve({ signal, messages } = {}) {
      const session = await copilotToken({ signal });
      const lastRole = Array.isArray(messages) && messages.length > 0 ? messages.at(-1)?.role : "user";
      return {
        url: `${session.apiBase}/chat/completions`,
        headers: {
          ...COPILOT_HEADERS,
          authorization: `Bearer ${session.token}`,
          // "user" for a request that answers the user directly, "agent" for
          // follow-ups driven by tool results (what Copilot editors send).
          "x-initiator": lastRole === "user" ? "user" : "agent",
        },
      };
    },
    invalidate() {
      generation += 1;
      copilot = null;
    },
    /** Drop everything cached, e.g. after login/logout changed the store. */
    reset() {
      generation += 1;
      github = null;
      copilot = null;
    },
    /** Current session details for `copilot status` (never includes tokens). */
    async status({ signal } = {}) {
      const stored = await store.load();
      if (!stored) return { signedIn: false, credentialsPath: store.path };
      github = stored;
      let user = stored.user;
      if (!user) user = await fetchGithubUser(stored.token, { env, fetchImpl, signal });
      try {
        const session = await copilotToken({ signal });
        return {
          signedIn: true,
          source: stored.source,
          credentialsPath: store.path,
          user,
          createdAt: stored.createdAt,
          copilot: { ok: true, apiBase: session.apiBase, expiresAt: session.expiresAt, plan: session.plan, chatEnabled: session.chatEnabled },
        };
      } catch (error) {
        return {
          signedIn: true,
          source: stored.source,
          credentialsPath: store.path,
          user,
          createdAt: stored.createdAt,
          copilot: { ok: false, error: error instanceof LlmError ? error.message : String(error?.message ?? error) },
        };
      }
    },
    /** Chat models offered to this account, from the Copilot `/models` endpoint. */
    async listModels({ signal } = {}) {
      const session = await copilotToken({ signal });
      const url = `${session.apiBase}/models`;
      const { response, text } = await request(
        getFetch(fetchImpl),
        url,
        { headers: { ...COPILOT_HEADERS, authorization: `Bearer ${session.token}` }, signal },
        "Copilot model listing",
      );
      if (!response.ok) {
        throw new LlmError(`Copilot model listing failed: ${url} returned HTTP ${response.status}${snippet(text) ? ` (${snippet(text)})` : ""}.`, {
          status: response.status,
        });
      }
      const data = parseJson(text);
      const list = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
      return list
        .filter((m) => m && typeof m.id === "string" && (m.capabilities?.type === undefined || m.capabilities.type === "chat"))
        .map((m) => ({
          id: m.id,
          name: typeof m.name === "string" ? m.name : m.id,
          vendor: typeof m.vendor === "string" ? m.vendor : null,
          toolCalls: m.capabilities?.supports?.tool_calls ?? null,
          enabled: m.policy?.state === undefined ? null : m.policy.state === "enabled",
          picker: typeof m.model_picker_enabled === "boolean" ? m.model_picker_enabled : null,
        }));
    },
  };
}

/**
 * Full interactive sign-in: device code → user approval → store the GitHub
 * token → verify Copilot access. `onCode` is called with the code and URL
 * the user must visit; `onWaiting` after each unsuccessful poll.
 *
 * @returns {Promise<{ user: string|null, credentialsPath: string, copilot: { apiBase: string, plan: string|null } }>}
 *   Resolves when the token is stored and Copilot access is confirmed. If
 *   the sign-in succeeded but the account has no Copilot access, the token is
 *   still stored (so `status` can explain) and the Copilot error is thrown.
 */
export async function login({ env = process.env, fetchImpl, store = createCredentialStore({ env }), signal, sleep, onCode, onWaiting } = {}) {
  const code = await requestDeviceCode({ env, fetchImpl, signal });
  onCode?.(code);
  const token = await pollForAccessToken({
    deviceCode: code.deviceCode,
    interval: code.interval,
    expiresIn: code.expiresIn,
    env,
    fetchImpl,
    signal,
    sleep,
    onPoll: onWaiting,
  });
  const user = await fetchGithubUser(token, { env, fetchImpl, signal });
  const credentialsPath = await store.save({ token, user });
  const copilot = await exchangeCopilotToken(token, { env, fetchImpl, signal });
  return { user, credentialsPath, copilot: { apiBase: copilot.apiBase, plan: copilot.plan } };
}

/** Remove stored credentials. @returns {Promise<{ removed: boolean, credentialsPath: string, envTokenSet: boolean }>} */
export async function logout({ env = process.env, store = createCredentialStore({ env }) } = {}) {
  const removed = await store.clear();
  const envTokenSet = typeof env[COPILOT_GITHUB_TOKEN_ENV] === "string" && env[COPILOT_GITHUB_TOKEN_ENV].trim().length > 0;
  return { removed, credentialsPath: store.path, envTokenSet };
}
