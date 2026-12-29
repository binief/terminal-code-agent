import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";

import { ConfigError } from "./errors.js";
import { estimateMessagesTokens } from "./context.js";
import { COMMAND_POLICY_ACTIONS, COMMAND_POLICY_KINDS, DEFAULT_COMMAND_POLICY } from "./command-policy.js";
import { TOOL_NAMES } from "./tools/index.js";
import { PERMISSION_TIERS, parseRule } from "./permissions.js";
import { userConfigDir } from "./copilot.js";
import { MAX_TASK_NOTES_BYTES, MIN_CONFIG_TASK_NOTES_BYTES, MAX_CONFIG_TASK_NOTES_BYTES } from "./task-notes.js";

/**
 * `approval` modes per tool: `ask` — every call is shown to the user, who
 * must approve it before it runs (declined calls return an error to the
 * model); `never` — the tool runs without asking.
 */
export const APPROVAL_MODES = Object.freeze(["ask", "never"]);
/** Default `approval`: only deletions need the user's approval. */
export const DEFAULT_APPROVAL = Object.freeze({ delete_path: "ask" });

export const DEFAULT_CONFIG = Object.freeze({
  contextLimit: 128_000,
  autoCompact: Object.freeze({ enabled: false, thresholdPercent: 90 }),
  workspace: ".",
  maxSteps: 100,
  commandTimeoutMs: 30_000,
  maxToolOutputChars: 24_000,
  parallelToolCalls: true,
  lineEndings: "auto",
  color: "auto",
  markdown: true,
  // "full": the detailed tool descriptions; "compact": terse descriptions
  // (roughly half the tokens) for small models and short contexts.
  toolDescriptions: "full",
  // Re-prompt once per run when the model describes a tool action in prose
  // (or writes a tool call as text) instead of calling a tool.
  toolCallReminder: true,
  appendOnlyContext: false,
  commandPolicy: DEFAULT_COMMAND_POLICY,
  approval: DEFAULT_APPROVAL,
  permissions: { allow: [], ask: [], deny: [] },
  // Compact workspace snapshot pinned as a system message at session start
  // (top-level agent only). `maxTokens` is a hard budget; `depth` the
  // starting tree depth, reduced until the map fits.
  projectMap: Object.freeze({ enabled: false, maxTokens: 3000, depth: 3 }),
  // Persistent cache of reader-subagent reports, outside the workspace.
  // `dir: null` = <user config dir>/cache. Entries are keyed by file
  // content (size + mtime, verified by SHA-256) so a changed file is a miss.
  cache: Object.freeze({ enabled: false, dir: null, maxBytes: 50 * 1024 * 1024, maxAgeDays: 30 }),
  // Saved chat sessions (conversation history), so a chat can be resumed
  // after the process ended. `dir: null` = <user config dir>/sessions; one
  // subfolder per workspace; `keep` newest sessions per workspace are kept.
  session: Object.freeze({ enabled: true, dir: null, keep: 20 }),
  // Optional model-authored investigation notes, independent of checkpoints.
  taskNotes: Object.freeze({ enabled: false, batchSize: 1, maxBytes: MAX_TASK_NOTES_BYTES }),
  loopGuard: Object.freeze({
    // End a run after this many consecutive tool calls that only repeated
    // work already done (identical call+result, or a read refused because
    // its lines were already in context). 0 disables the stop.
    maxUnproductiveCalls: 10,
  }),
  subagent: Object.freeze({
    enabled: true,
    maxDepth: 2,
    maxSteps: 12,
    maxConcurrency: 4,
    contextLimit: undefined, // inherits top-level contextLimit when unset
    maxReportChars: 4_000, // legacy setting retained for config compatibility; reports are not clipped
    delegateReads: true,
    readPrompt: null, // null = built-in DEFAULT_READ_PROMPT
    showLines: "all", // legacy compatibility setting; subagent output is always shown
  }),
  llm: Object.freeze({ timeoutMs: 120_000, connectTimeoutMs: 10_000, maxRetries: 0, stream: true }),
});

const TOP_LEVEL_KEYS = new Set([
  "instructions",
  "llm",
  "contextLimit",
  "autoCompact",
  "workspace",
  "maxSteps",
  "commandTimeoutMs",
  "maxToolOutputChars",
  "parallelToolCalls",
  "lineEndings",
  "color",
  "markdown",
  "toolDescriptions",
  "toolCallReminder",
  "appendOnlyContext",
  "commandPolicy",
  "approval",
  "permissions",
  "projectMap",
  "cache",
  "session",
  "taskNotes",
  "loopGuard",
  "subagent",
]);
const SESSION_KEYS = new Set(["enabled", "dir", "keep"]);
const LOOP_GUARD_KEYS = new Set(["maxUnproductiveCalls"]);
const PERMISSION_KEYS = new Set(PERMISSION_TIERS);
const PROJECT_MAP_KEYS = new Set(["enabled", "maxTokens", "depth"]);
const CACHE_KEYS = new Set(["enabled", "dir", "maxBytes", "maxAgeDays"]);

/**
 * Supported `color` values: `auto` (colors on a terminal unless NO_COLOR is
 * set), `always`, `never` (plain, uncolored text — same as --no-color), and
 * `plain` (an alias of `never`).
 */
export const COLOR_MODES = Object.freeze(["auto", "always", "never", "plain"]);

/** Supported `toolDescriptions` values. */
export const TOOL_DESCRIPTION_MODES = Object.freeze(["full", "compact"]);

/** Supported `llm.provider` values: plain OpenAI-compatible endpoint, or GitHub Copilot. */
export const LLM_PROVIDERS = Object.freeze(["openai", "copilot"]);
/** Default model for `llm.provider: "copilot"` (mirrors src/copilot.js). */
const DEFAULT_COPILOT_MODEL = "gpt-4.1";

const LLM_KEYS = new Set([
  "provider",
  "url",
  "model",
  "apiKey",
  "apiKeyEnv",
  "headers",
  "timeoutMs",
  "connectTimeoutMs",
  "maxRetries",
  "stream",
  "temperature",
  "extraBody",
  "promptCache",
]);
const SUBAGENT_KEYS = new Set([
  "enabled",
  "maxDepth",
  "maxSteps",
  "maxConcurrency",
  "contextLimit",
  "instructions",
  "maxReportChars",
  "delegateReads",
  "readPrompt",
  "showLines",
]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertKnownKeys(value, allowed, label) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new ConfigError(
        `Invalid configuration: unknown key "${label ? `${label}.${key}` : key}". ` +
          `Allowed keys: ${[...allowed].join(", ")}.`,
      );
    }
  }
}

function requireNonEmptyString(value, label) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ConfigError(`Invalid configuration: ${label} must be a non-empty string.`);
  }
  return value;
}

function optionalPositiveInteger(value, label, fallback) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1) {
    throw new ConfigError(`Invalid configuration: ${label} must be a positive integer. Received ${JSON.stringify(value)}.`);
  }
  return value;
}

function optionalInteger(value, label, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError(
      `Invalid configuration: ${label} must be an integer between ${min} and ${max}. Received ${JSON.stringify(value)}.`,
    );
  }
  return value;
}

/**
 * `subagent.showLines`: a positive integer (lines of a subagent block shown
 * in the chat view before the rest is summarized) or "all" (show every line).
 * Shared by the config loader and the `--sub-lines` CLI option.
 */
export function parseShowLines(value, label, fallback) {
  if (value === undefined) return fallback;
  if (value === "all" || value === Infinity) return "all";
  if (typeof value === "string" && /^\d+$/.test(value.trim())) value = Number(value.trim());
  if (Number.isInteger(value) && value >= 1 && value <= 100_000) return value;
  throw new ConfigError(
    `Invalid configuration: ${label} must be a positive integer (1-100000) or "all". Received ${JSON.stringify(value)}.`,
  );
}

/**
 * Validate and normalize the LLM section.
 * @param {unknown} rawLlm
 * @param {NodeJS.ProcessEnv} env
 * @param {string} sourceLabel
 */
function normalizeLlm(rawLlm, env, sourceLabel) {
  if (rawLlm === undefined) {
    throw new ConfigError(`Missing required configuration: llm.url${sourceLabel} is required.`);
  }
  if (!isPlainObject(rawLlm)) {
    throw new ConfigError(`Invalid configuration: llm must be an object with at least a "url" property.`);
  }
  assertKnownKeys(rawLlm, LLM_KEYS, "llm");

  let provider = "openai";
  if (rawLlm.provider !== undefined) {
    if (!LLM_PROVIDERS.includes(rawLlm.provider)) {
      throw new ConfigError(
        `Invalid configuration: llm.provider must be one of ${LLM_PROVIDERS.map((p) => JSON.stringify(p)).join(", ")}. Received ${JSON.stringify(rawLlm.provider)}.`,
      );
    }
    provider = rawLlm.provider;
  }

  if (provider === "copilot") {
    // Credentials come from `terminal-code-agent copilot login`, never from
    // the config file; the endpoint comes from the Copilot token exchange.
    if (rawLlm.apiKey !== undefined || rawLlm.apiKeyEnv !== undefined) {
      throw new ConfigError(
        'Invalid configuration: llm.apiKey/llm.apiKeyEnv cannot be used with llm.provider "copilot". ' +
          "Sign in with `terminal-code-agent copilot login` instead; the token is stored outside the config file.",
      );
    }
  } else if (rawLlm.url === undefined) {
    throw new ConfigError(`Missing required configuration: llm.url is required${sourceLabel}.`);
  }
  if (rawLlm.url !== undefined && (typeof rawLlm.url !== "string" || rawLlm.url.trim().length === 0)) {
    throw new ConfigError(`Invalid configuration: llm.url must be a non-empty string.`);
  }
  let parsed = null;
  try {
    if (rawLlm.url !== undefined) parsed = new URL(rawLlm.url);
  } catch {
    throw new ConfigError(
      `Invalid configuration: llm.url ${JSON.stringify(rawLlm.url)} is not a valid URL. ` +
        `Use an absolute http:// or https:// URL, e.g. "https://api.openai.com/v1/chat/completions".`,
    );
  }
  if (parsed && parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError(
      `Invalid configuration: llm.url must use http:// or https://. Received protocol "${parsed.protocol}".`,
    );
  }

  let model;
  if (rawLlm.model !== undefined) {
    model = requireNonEmptyString(rawLlm.model, "llm.model");
  }

  if (rawLlm.apiKey !== undefined && rawLlm.apiKeyEnv !== undefined) {
    throw new ConfigError(`Invalid configuration: specify either llm.apiKey or llm.apiKeyEnv, not both.`);
  }
  let apiKey;
  if (rawLlm.apiKey !== undefined) {
    if (typeof rawLlm.apiKey !== "string") {
      throw new ConfigError("Invalid configuration: llm.apiKey must be a string.");
    }
    apiKey = rawLlm.apiKey;
  } else if (rawLlm.apiKeyEnv !== undefined) {
    requireNonEmptyString(rawLlm.apiKeyEnv, "llm.apiKeyEnv");
    const value = env[rawLlm.apiKeyEnv];
    if (typeof value !== "string" || value.length === 0) {
      throw new ConfigError(
        `Invalid configuration: llm.apiKeyEnv refers to environment variable ${JSON.stringify(rawLlm.apiKeyEnv)}, ` +
          `but it is not set or is empty.`,
      );
    }
    apiKey = value;
  }
  if (apiKey === "") {
    throw new ConfigError("Invalid configuration: llm.apiKey must not be an empty string.");
  }

  let headers = {};
  if (rawLlm.headers !== undefined) {
    if (!isPlainObject(rawLlm.headers)) {
      throw new ConfigError("Invalid configuration: llm.headers must be an object mapping header names to string values.");
    }
    for (const [key, value] of Object.entries(rawLlm.headers)) {
      if (typeof value !== "string") {
        throw new ConfigError(`Invalid configuration: llm.headers.${key} must be a string.`);
      }
    }
    headers = { ...rawLlm.headers };
  }

  const timeoutMs = optionalInteger(rawLlm.timeoutMs, "llm.timeoutMs", DEFAULT_CONFIG.llm.timeoutMs, { min: 1 });
  const connectTimeoutMs = optionalInteger(
    rawLlm.connectTimeoutMs,
    "llm.connectTimeoutMs",
    DEFAULT_CONFIG.llm.connectTimeoutMs,
    { min: 0 },
  );
  const maxRetries = optionalInteger(rawLlm.maxRetries, "llm.maxRetries", DEFAULT_CONFIG.llm.maxRetries, {
    min: 0,
    max: 10,
  });

  let stream = DEFAULT_CONFIG.llm.stream;
  if (rawLlm.stream !== undefined) {
    if (typeof rawLlm.stream !== "boolean") {
      throw new ConfigError(
        `Invalid configuration: llm.stream must be a boolean. Received ${JSON.stringify(rawLlm.stream)}.`,
      );
    }
    stream = rawLlm.stream;
  }

  // Sampling temperature. `null`/absent: not sent, the server's default
  // applies. Coding work is usually best at 0–0.3.
  let temperature = null;
  if (rawLlm.temperature !== undefined && rawLlm.temperature !== null) {
    if (typeof rawLlm.temperature !== "number" || !Number.isFinite(rawLlm.temperature) || rawLlm.temperature < 0 || rawLlm.temperature > 2) {
      throw new ConfigError(
        `Invalid configuration: llm.temperature must be a number between 0 and 2 (or null to use the server's default). Received ${JSON.stringify(rawLlm.temperature)}.`,
      );
    }
    temperature = rawLlm.temperature;
  }

  let extraBody = null;
  if (rawLlm.extraBody !== undefined && rawLlm.extraBody !== null) {
    if (!isPlainObject(rawLlm.extraBody)) {
      throw new ConfigError("Invalid configuration: llm.extraBody must be an object of extra JSON fields for the request body.");
    }
    const reserved = ["messages", "model", "stream", "tools", "tool_choice", ...(temperature !== null ? ["temperature"] : [])].filter((key) => key in rawLlm.extraBody);
    if (reserved.length > 0) {
      throw new ConfigError(
        `Invalid configuration: llm.extraBody must not set ${reserved.join(", ")}; ${reserved.includes("temperature") ? "use llm.temperature instead of extraBody.temperature" : "these are controlled by the agent"}.`,
      );
    }
    extraBody = { ...rawLlm.extraBody };
  }

  const promptCache = { enabled: false, ttl: "provider" };
  if (rawLlm.promptCache !== undefined) {
    if (!isPlainObject(rawLlm.promptCache)) throw new ConfigError("Invalid configuration: llm.promptCache must be an object.");
    assertKnownKeys(rawLlm.promptCache, new Set(["enabled", "ttl"]), "llm.promptCache");
    if (rawLlm.promptCache.enabled !== undefined) {
      if (typeof rawLlm.promptCache.enabled !== "boolean") throw new ConfigError("Invalid configuration: llm.promptCache.enabled must be a boolean.");
      promptCache.enabled = rawLlm.promptCache.enabled;
    }
    if (rawLlm.promptCache.ttl !== undefined) {
      if (!["provider", "30m"].includes(rawLlm.promptCache.ttl)) throw new ConfigError('Invalid configuration: llm.promptCache.ttl must be "provider" or "30m".');
      promptCache.ttl = rawLlm.promptCache.ttl;
    }
    if (promptCache.enabled && extraBody && ["prompt_cache_key", "prompt_cache_options", "prompt_cache_retention"].some((key) => key in extraBody)) {
      throw new ConfigError("Invalid configuration: llm.promptCache cannot be combined with prompt cache fields in llm.extraBody.");
    }
  }

  return {
    provider,
    url: rawLlm.url,
    model: model ?? (provider === "copilot" ? DEFAULT_COPILOT_MODEL : undefined),
    apiKey,
    headers,
    timeoutMs,
    connectTimeoutMs,
    maxRetries,
    stream,
    temperature,
    extraBody,
    promptCache: Object.freeze(promptCache),
  };
}

async function loadInstructionFiles(rawInstructions, baseDir) {
  if (rawInstructions === undefined) return [];
  if (!Array.isArray(rawInstructions)) {
    throw new ConfigError(
      `Invalid configuration: instructions must be an array of file paths, e.g. ["instructions/base.md"].`,
    );
  }

  // Validate every entry's type before touching the file system, so a bad
  // entry later in the array is reported even if earlier files are missing.
  for (let i = 0; i < rawInstructions.length; i++) {
    const entry = rawInstructions[i];
    if (typeof entry !== "string" || entry.trim().length === 0) {
      throw new ConfigError(`Invalid configuration: instructions[${i}] must be a non-empty string file path.`);
    }
  }

  // Load instruction files concurrently; results keep array order and the
  // error reported is always the one for the lowest array index.
  const settled = await Promise.allSettled(
    rawInstructions.map(async (entry, i) => {
      const label = `instructions[${i}]`;
      const resolvedPath = path.resolve(baseDir, entry);

      let stats;
      try {
        stats = await fs.stat(resolvedPath);
      } catch (error) {
        if (error?.code === "ENOENT") {
          throw new ConfigError(
            `Instruction file not found: ${resolvedPath} (from ${label} = ${JSON.stringify(entry)}). ` +
              `Relative paths are resolved against ${baseDir}.`,
            { cause: error },
          );
        }
        if (error?.code === "EACCES") {
          throw new ConfigError(`Instruction file is not accessible: ${resolvedPath} (permission denied).`, {
            cause: error,
          });
        }
        throw new ConfigError(`Instruction file could not be accessed: ${resolvedPath} (${error?.message ?? error}).`, {
          cause: error,
        });
      }

      if (stats.isDirectory()) {
        throw new ConfigError(`Instruction path is a directory, not a file: ${resolvedPath} (from ${label}).`);
      }
      if (!stats.isFile()) {
        throw new ConfigError(`Instruction path is not a regular file: ${resolvedPath} (from ${label}).`);
      }

      let content;
      try {
        content = await fs.readFile(resolvedPath, "utf8");
      } catch (error) {
        throw new ConfigError(
          `Instruction file could not be read: ${resolvedPath} (${error?.code ?? error?.message ?? error}).`,
          { cause: error },
        );
      }

      return { path: entry, resolvedPath, content };
    }),
  );
  for (const outcome of settled) {
    if (outcome.status === "rejected") throw outcome.reason;
  }
  return settled.map((outcome) => outcome.value);
}

/**
 * Build the instructions text from the loaded files, preserving array order.
 * Files are concatenated with one blank line between them; no built-in text
 * is ever added.
 *
 * @param {Array<{content: string}>} instructionFiles
 * @returns {string}
 */
export function combineInstructions(instructionFiles) {
  const parts = instructionFiles.map((file) => file.content).filter((content) => content.length > 0);
  return parts.join("\n\n");
}

/**
 * Validate a raw configuration object and resolve it against `baseDir`.
 *
 * `cwd` is an explicit workspace override (e.g. from the CLI `--workspace`
 * flag). It takes precedence over `raw.workspace` and is resolved against
 * `cwdBaseDir` (defaulting to `baseDir`, or `process.cwd()`).
 *
 * @param {unknown} raw
 * @param {{
 *   baseDir?: string,
 *   env?: NodeJS.ProcessEnv,
 *   source?: { type: string, path?: string },
 *   cwd?: string,
 *   cwdBaseDir?: string,
 * }} [options]
 */
export async function resolveConfig(raw, options = {}) {
  if (!isPlainObject(raw)) {
    throw new ConfigError("Invalid configuration: expected a JSON object at the top level.");
  }
  assertKnownKeys(raw, TOP_LEVEL_KEYS, "");

  const baseDir = path.resolve(options.baseDir ?? process.cwd());
  const env = options.env ?? process.env;
  const source = options.source ?? { type: "object" };
  const sourceLabel = source.type === "file" && source.path ? ` (in ${source.path})` : "";
  const cwdBaseDir = options.cwdBaseDir ?? options.baseDir ?? process.cwd();

  const llm = normalizeLlm(raw.llm, env, sourceLabel);
  if (raw.appendOnlyContext !== undefined && typeof raw.appendOnlyContext !== "boolean") {
    throw new ConfigError("Invalid configuration: appendOnlyContext must be a boolean.");
  }
  const appendOnlyContext = raw.appendOnlyContext ?? DEFAULT_CONFIG.appendOnlyContext;
  const contextLimit = optionalPositiveInteger(raw.contextLimit, "contextLimit", DEFAULT_CONFIG.contextLimit);
  const autoCompact = { ...DEFAULT_CONFIG.autoCompact };
  if (raw.autoCompact !== undefined) {
    if (!isPlainObject(raw.autoCompact)) throw new ConfigError("Invalid configuration: autoCompact must be an object.");
    assertKnownKeys(raw.autoCompact, new Set(["enabled", "thresholdPercent"]), "autoCompact");
    if (raw.autoCompact.enabled !== undefined) {
      if (typeof raw.autoCompact.enabled !== "boolean") throw new ConfigError("Invalid configuration: autoCompact.enabled must be a boolean.");
      autoCompact.enabled = raw.autoCompact.enabled;
    }
    autoCompact.thresholdPercent = optionalInteger(raw.autoCompact.thresholdPercent, "autoCompact.thresholdPercent", 90, { min: 1, max: 100 });
  }

  let workspace;
  if (options.cwd !== undefined) {
    requireNonEmptyString(options.cwd, "workspace (override)");
    // An explicit CLI/programmatic workspace override is resolved against the
    // caller's working directory, not the configuration file's directory.
    workspace = path.resolve(cwdBaseDir, options.cwd);
  } else {
    if (raw.workspace !== undefined) {
      requireNonEmptyString(raw.workspace, "workspace");
    }
    workspace = path.resolve(baseDir, raw.workspace ?? DEFAULT_CONFIG.workspace);
  }
  let workspaceStats;
  try {
    workspaceStats = await fs.stat(workspace);
  } catch (error) {
    throw new ConfigError(`Invalid configuration: workspace directory does not exist: ${workspace}`, { cause: error });
  }
  if (!workspaceStats.isDirectory()) {
    throw new ConfigError(`Invalid configuration: workspace path is not a directory: ${workspace}`);
  }

  const maxSteps = optionalPositiveInteger(raw.maxSteps, "maxSteps", DEFAULT_CONFIG.maxSteps);
  const commandTimeoutMs = optionalPositiveInteger(
    raw.commandTimeoutMs,
    "commandTimeoutMs",
    DEFAULT_CONFIG.commandTimeoutMs,
  );
  const maxToolOutputChars = optionalInteger(
    raw.maxToolOutputChars,
    "maxToolOutputChars",
    DEFAULT_CONFIG.maxToolOutputChars,
    { min: 100, max: 10_000_000 },
  );

  let parallelToolCalls = DEFAULT_CONFIG.parallelToolCalls;
  if (raw.parallelToolCalls !== undefined) {
    if (typeof raw.parallelToolCalls !== "boolean") {
      throw new ConfigError(
        `Invalid configuration: parallelToolCalls must be a boolean. Received ${JSON.stringify(raw.parallelToolCalls)}.`,
      );
    }
    parallelToolCalls = raw.parallelToolCalls;
  }

  let lineEndings = DEFAULT_CONFIG.lineEndings;
  if (raw.lineEndings !== undefined) {
    if (!["auto", "lf", "crlf"].includes(raw.lineEndings)) {
      throw new ConfigError(
        `Invalid configuration: lineEndings must be "auto", "lf", or "crlf". Received ${JSON.stringify(raw.lineEndings)}.`,
      );
    }
    lineEndings = raw.lineEndings;
  }

  let color = DEFAULT_CONFIG.color;
  if (raw.color !== undefined) {
    if (!COLOR_MODES.includes(raw.color)) {
      throw new ConfigError(
        `Invalid configuration: color must be "auto", "always", "never", or "plain". Received ${JSON.stringify(raw.color)}.`,
      );
    }
    color = raw.color === "plain" ? "never" : raw.color;
  }

  let commandPolicy = { ...DEFAULT_COMMAND_POLICY };
  if (raw.commandPolicy !== undefined) {
    if (!isPlainObject(raw.commandPolicy)) {
      throw new ConfigError(`Invalid configuration: commandPolicy must be an object. Received ${JSON.stringify(raw.commandPolicy)}.`);
    }
    for (const key of Object.keys(raw.commandPolicy)) {
      if (!COMMAND_POLICY_KINDS.includes(key)) {
        throw new ConfigError(
          `Invalid configuration: unknown key "commandPolicy.${key}". Allowed keys: ${COMMAND_POLICY_KINDS.join(", ")}.`,
        );
      }
      const value = raw.commandPolicy[key];
      if (!COMMAND_POLICY_ACTIONS.includes(value)) {
        throw new ConfigError(
          `Invalid configuration: commandPolicy.${key} must be "block", "warn", or "allow". Received ${JSON.stringify(value)}.`,
        );
      }
      commandPolicy[key] = value;
    }
  }
  commandPolicy = Object.freeze(commandPolicy);

  // Per-tool approval: which tools must be confirmed by the user before each
  // call. Keys are tool names; unknown names are rejected so a typo cannot
  // silently leave a tool unguarded.
  const approval = {};
  for (const name of TOOL_NAMES) approval[name] = DEFAULT_APPROVAL[name] ?? "never";
  if (raw.approval !== undefined) {
    if (!isPlainObject(raw.approval)) {
      throw new ConfigError(`Invalid configuration: approval must be an object mapping tool names to "ask" or "never". Received ${JSON.stringify(raw.approval)}.`);
    }
    for (const key of Object.keys(raw.approval)) {
      if (!TOOL_NAMES.includes(key)) {
        throw new ConfigError(`Invalid configuration: unknown key "approval.${key}". Allowed keys (tool names): ${TOOL_NAMES.join(", ")}.`);
      }
      const value = raw.approval[key];
      if (!APPROVAL_MODES.includes(value)) {
        throw new ConfigError(`Invalid configuration: approval.${key} must be "ask" or "never". Received ${JSON.stringify(value)}.`);
      }
      approval[key] = value;
    }
  }

  // Permission rules: `Action(pattern)` strings per tier (see src/permissions.js).
  const permissions = { allow: [], ask: [], deny: [] };
  if (raw.permissions !== undefined) {
    if (!isPlainObject(raw.permissions)) {
      throw new ConfigError(`Invalid configuration: permissions must be an object with "allow", "ask" and/or "deny" arrays of rules such as "Read(.env)". Received ${JSON.stringify(raw.permissions)}.`);
    }
    assertKnownKeys(raw.permissions, PERMISSION_KEYS, "permissions");
    for (const tier of PERMISSION_TIERS) {
      const list = raw.permissions[tier];
      if (list === undefined) continue;
      if (!Array.isArray(list)) {
        throw new ConfigError(`Invalid configuration: permissions.${tier} must be an array of rule strings such as "Bash(git push *)". Received ${JSON.stringify(list)}.`);
      }
      list.forEach((entry, i) => {
        const parsed = parseRule(entry);
        if (!parsed.ok) {
          throw new ConfigError(`Invalid configuration: permissions.${tier}[${i}]: ${parsed.error}. Rules look like Read(./secrets/**), Edit(src/**), Delete(./tmp/**) or Bash(git push *).`);
        }
        permissions[tier].push(parsed.rule.text);
      });
    }
  }

  const projectMap = { ...DEFAULT_CONFIG.projectMap };
  if (raw.projectMap !== undefined) {
    if (!isPlainObject(raw.projectMap)) {
      throw new ConfigError(`Invalid configuration: projectMap must be an object. Received ${JSON.stringify(raw.projectMap)}.`);
    }
    assertKnownKeys(raw.projectMap, PROJECT_MAP_KEYS, "projectMap");
    if (raw.projectMap.enabled !== undefined) {
      if (typeof raw.projectMap.enabled !== "boolean") {
        throw new ConfigError(`Invalid configuration: projectMap.enabled must be a boolean. Received ${JSON.stringify(raw.projectMap.enabled)}.`);
      }
      projectMap.enabled = raw.projectMap.enabled;
    }
    projectMap.maxTokens = optionalInteger(raw.projectMap.maxTokens, "projectMap.maxTokens", DEFAULT_CONFIG.projectMap.maxTokens, { min: 100, max: 100_000 });
    projectMap.depth = optionalInteger(raw.projectMap.depth, "projectMap.depth", DEFAULT_CONFIG.projectMap.depth, { min: 1, max: 32 });
  }

  const cache = { ...DEFAULT_CONFIG.cache };
  if (raw.cache !== undefined) {
    if (!isPlainObject(raw.cache)) {
      throw new ConfigError(`Invalid configuration: cache must be an object. Received ${JSON.stringify(raw.cache)}.`);
    }
    assertKnownKeys(raw.cache, CACHE_KEYS, "cache");
    if (raw.cache.enabled !== undefined) {
      if (typeof raw.cache.enabled !== "boolean") {
        throw new ConfigError(`Invalid configuration: cache.enabled must be a boolean. Received ${JSON.stringify(raw.cache.enabled)}.`);
      }
      cache.enabled = raw.cache.enabled;
    }
    if (raw.cache.dir !== undefined && raw.cache.dir !== null) {
      if (typeof raw.cache.dir !== "string" || raw.cache.dir.trim().length === 0) {
        throw new ConfigError(`Invalid configuration: cache.dir must be a non-empty string path or null. Received ${JSON.stringify(raw.cache.dir)}.`);
      }
      cache.dir = raw.cache.dir;
    }
    cache.maxBytes = optionalInteger(raw.cache.maxBytes, "cache.maxBytes", DEFAULT_CONFIG.cache.maxBytes, { min: 1024, max: Number.MAX_SAFE_INTEGER });
    cache.maxAgeDays = optionalInteger(raw.cache.maxAgeDays, "cache.maxAgeDays", DEFAULT_CONFIG.cache.maxAgeDays, { min: 1, max: 36_500 });
  }
  // Relative `cache.dir` is resolved against the config file's directory;
  // `~/` against the home directory; null against the user config directory.
  cache.dir =
    cache.dir === null
      ? path.join(userConfigDir(), "cache")
      : path.resolve(baseDir, cache.dir.replace(/^~(?=$|[\\/])/, os.homedir()));

  const taskNotes = { ...DEFAULT_CONFIG.taskNotes };
  if (raw.taskNotes !== undefined) {
    if (!isPlainObject(raw.taskNotes)) throw new ConfigError(`Invalid configuration: taskNotes must be an object. Received ${JSON.stringify(raw.taskNotes)}.`);
    assertKnownKeys(raw.taskNotes, new Set(["enabled", "batchSize", "maxBytes"]), "taskNotes");
    taskNotes.batchSize = optionalInteger(raw.taskNotes.batchSize, "taskNotes.batchSize", DEFAULT_CONFIG.taskNotes.batchSize, { min: 1, max: 20 });
    taskNotes.maxBytes = optionalInteger(raw.taskNotes.maxBytes, "taskNotes.maxBytes", DEFAULT_CONFIG.taskNotes.maxBytes, { min: MIN_CONFIG_TASK_NOTES_BYTES, max: MAX_CONFIG_TASK_NOTES_BYTES });
    if (raw.taskNotes.enabled !== undefined) {
      if (typeof raw.taskNotes.enabled !== "boolean") throw new ConfigError(`Invalid configuration: taskNotes.enabled must be a boolean. Received ${JSON.stringify(raw.taskNotes.enabled)}.`);
      taskNotes.enabled = raw.taskNotes.enabled;
    }
  }

  const session = { ...DEFAULT_CONFIG.session };
  if (raw.session !== undefined) {
    if (!isPlainObject(raw.session)) {
      throw new ConfigError(`Invalid configuration: session must be an object. Received ${JSON.stringify(raw.session)}.`);
    }
    assertKnownKeys(raw.session, SESSION_KEYS, "session");
    if (raw.session.enabled !== undefined) {
      if (typeof raw.session.enabled !== "boolean") {
        throw new ConfigError(`Invalid configuration: session.enabled must be a boolean. Received ${JSON.stringify(raw.session.enabled)}.`);
      }
      session.enabled = raw.session.enabled;
    }
    if (raw.session.dir !== undefined && raw.session.dir !== null) {
      if (typeof raw.session.dir !== "string" || raw.session.dir.trim().length === 0) {
        throw new ConfigError(`Invalid configuration: session.dir must be a non-empty string path or null. Received ${JSON.stringify(raw.session.dir)}.`);
      }
      session.dir = raw.session.dir;
    }
    session.keep = optionalInteger(raw.session.keep, "session.keep", DEFAULT_CONFIG.session.keep, { min: 1, max: 10_000 });
  }
  session.dir =
    session.dir === null
      ? path.join(userConfigDir(), "sessions")
      : path.resolve(baseDir, session.dir.replace(/^~(?=$|[\\/])/, os.homedir()));

  let loopGuard = { ...DEFAULT_CONFIG.loopGuard };
  if (raw.loopGuard !== undefined) {
    if (!isPlainObject(raw.loopGuard)) {
      throw new ConfigError(`Invalid configuration: loopGuard must be an object. Received ${JSON.stringify(raw.loopGuard)}.`);
    }
    assertKnownKeys(raw.loopGuard, LOOP_GUARD_KEYS, "loopGuard");
    loopGuard.maxUnproductiveCalls = optionalInteger(
      raw.loopGuard.maxUnproductiveCalls,
      "loopGuard.maxUnproductiveCalls",
      DEFAULT_CONFIG.loopGuard.maxUnproductiveCalls,
      { min: 0, max: 10_000 },
    );
  }
  loopGuard = Object.freeze(loopGuard);

  let markdown = DEFAULT_CONFIG.markdown;
  if (raw.markdown !== undefined) {
    if (typeof raw.markdown !== "boolean") {
      throw new ConfigError(`Invalid configuration: markdown must be a boolean. Received ${JSON.stringify(raw.markdown)}.`);
    }
    markdown = raw.markdown;
  }

  let toolDescriptions = DEFAULT_CONFIG.toolDescriptions;
  if (raw.toolDescriptions !== undefined) {
    if (!TOOL_DESCRIPTION_MODES.includes(raw.toolDescriptions)) {
      throw new ConfigError(
        `Invalid configuration: toolDescriptions must be "full" or "compact". Received ${JSON.stringify(raw.toolDescriptions)}.`,
      );
    }
    toolDescriptions = raw.toolDescriptions;
  }

  let toolCallReminder = DEFAULT_CONFIG.toolCallReminder;
  if (raw.toolCallReminder !== undefined) {
    if (typeof raw.toolCallReminder !== "boolean") {
      throw new ConfigError(
        `Invalid configuration: toolCallReminder must be a boolean. Received ${JSON.stringify(raw.toolCallReminder)}.`,
      );
    }
    toolCallReminder = raw.toolCallReminder;
  }

  let subagentRaw = raw.subagent ?? {};
  if (!isPlainObject(subagentRaw)) {
    throw new ConfigError("Invalid configuration: subagent must be an object.");
  }
  assertKnownKeys(subagentRaw, SUBAGENT_KEYS, "subagent");

  let subagentEnabled = DEFAULT_CONFIG.subagent.enabled;
  if (subagentRaw.enabled !== undefined) {
    if (typeof subagentRaw.enabled !== "boolean") {
      throw new ConfigError(
        `Invalid configuration: subagent.enabled must be a boolean. Received ${JSON.stringify(subagentRaw.enabled)}.`,
      );
    }
    subagentEnabled = subagentRaw.enabled;
  }
  let delegateReads = DEFAULT_CONFIG.subagent.delegateReads;
  if (subagentRaw.delegateReads !== undefined) {
    if (typeof subagentRaw.delegateReads !== "boolean") {
      throw new ConfigError(
        `Invalid configuration: subagent.delegateReads must be a boolean. Received ${JSON.stringify(subagentRaw.delegateReads)}.`,
      );
    }
    delegateReads = subagentRaw.delegateReads;
  }
  let readPrompt = DEFAULT_CONFIG.subagent.readPrompt;
  if (subagentRaw.readPrompt !== undefined && subagentRaw.readPrompt !== null) {
    if (typeof subagentRaw.readPrompt !== "string" || subagentRaw.readPrompt.trim().length === 0) {
      throw new ConfigError("Invalid configuration: subagent.readPrompt must be a non-empty string.");
    }
    if (!subagentRaw.readPrompt.includes("{purpose}")) {
      throw new ConfigError(
        "Invalid configuration: subagent.readPrompt must contain the {purpose} placeholder (optional: {path}, {range}).",
      );
    }
    readPrompt = subagentRaw.readPrompt;
  }
  const showLines = parseShowLines(subagentRaw.showLines, "subagent.showLines", DEFAULT_CONFIG.subagent.showLines);
  const subagentContextLimit =
    subagentRaw.contextLimit === undefined
      ? contextLimit
      : optionalPositiveInteger(subagentRaw.contextLimit, "subagent.contextLimit", contextLimit);
  const subagent = {
    enabled: subagentEnabled,
    maxDepth: optionalInteger(subagentRaw.maxDepth, "subagent.maxDepth", DEFAULT_CONFIG.subagent.maxDepth, {
      min: 0,
      max: 5,
    }),
    maxSteps: optionalPositiveInteger(subagentRaw.maxSteps, "subagent.maxSteps", DEFAULT_CONFIG.subagent.maxSteps),
    maxConcurrency: optionalInteger(
      subagentRaw.maxConcurrency,
      "subagent.maxConcurrency",
      DEFAULT_CONFIG.subagent.maxConcurrency,
      { min: 1, max: 16 },
    ),
    contextLimit: subagentContextLimit,
    maxReportChars: optionalInteger(
      subagentRaw.maxReportChars,
      "subagent.maxReportChars",
      DEFAULT_CONFIG.subagent.maxReportChars,
      { min: 100, max: 1_000_000 },
    ),
    delegateReads,
    readPrompt,
    showLines,
  };

  const instructionFiles = await loadInstructionFiles(raw.instructions, baseDir);
  const instructionsText = combineInstructions(instructionFiles);

  if (instructionsText.length > 0) {
    const instructionTokens = estimateMessagesTokens([{ role: "system", content: instructionsText }]);
    if (instructionTokens > contextLimit) {
      throw new ConfigError(
        `Invalid configuration: instruction files require an estimated ${instructionTokens} tokens, ` +
          `which exceeds contextLimit (${contextLimit} tokens). Increase contextLimit or reduce the instructions.`,
      );
    }
  }

  // Optional instruction files used only by subagents. When omitted,
  // subagents inherit the top-level instructions.
  const subagentInstructionFiles =
    subagentRaw.instructions !== undefined
      ? await loadInstructionFiles(subagentRaw.instructions, baseDir)
      : null;
  const subagentInstructionsText =
    subagentInstructionFiles === null ? instructionsText : combineInstructions(subagentInstructionFiles);
  subagent.instructions = subagentInstructionFiles;
  subagent.instructionsText = subagentInstructionsText;
  if (subagentInstructionsText.length > 0) {
    const subInstructionTokens = estimateMessagesTokens([{ role: "system", content: subagentInstructionsText }]);
    if (subInstructionTokens > subagentContextLimit) {
      throw new ConfigError(
        `Invalid configuration: subagent instruction files require an estimated ${subInstructionTokens} tokens, ` +
          `which exceeds subagent.contextLimit (${subagentContextLimit} tokens). ` +
          `Increase subagent.contextLimit or reduce the instructions.`,
      );
    }
  }

  return {
    instructions: instructionFiles,
    instructionsText,
    llm,
    contextLimit,
    autoCompact: Object.freeze(autoCompact),
    workspace,
    maxSteps,
    commandTimeoutMs,
    maxToolOutputChars,
    parallelToolCalls,
    lineEndings,
    color,
    markdown,
    toolDescriptions,
    toolCallReminder,
    appendOnlyContext,
    commandPolicy,
    approval: Object.freeze(approval),
    permissions: Object.freeze({ allow: Object.freeze(permissions.allow), ask: Object.freeze(permissions.ask), deny: Object.freeze(permissions.deny) }),
    projectMap: Object.freeze(projectMap),
    cache: Object.freeze(cache),
    session: Object.freeze(session),
    taskNotes: Object.freeze(taskNotes),
    loopGuard,
    subagent,
    source,
  };
}

/**
 * Load configuration from a JSON file or from a programmatic object.
 *
 * Provide exactly one of `configFile` or `config`.
 *
 * - `configFile`: path to a JSON config file. Relative paths resolve against
 *   `baseDir` (default `process.cwd()`).
 * - `config`: a plain object with the same shape as the JSON file.
 * - `baseDir`: base directory for the config file, relative instruction
 *   paths, and a relative `workspace`. Defaults to `process.cwd()`.
 * - `cwd` / `cwdBaseDir`: explicit workspace override (see `resolveConfig`).
 * - `env`: environment used to resolve `llm.apiKeyEnv` (default `process.env`).
 *
 * @param {{
 *   configFile?: string,
 *   config?: object,
 *   baseDir?: string,
 *   env?: NodeJS.ProcessEnv,
 *   cwd?: string,
 *   cwdBaseDir?: string,
 * }} [options]
 * @returns {Promise<ReturnType<typeof resolveConfig>>}
 */
export async function loadConfig(options = {}) {
  const { configFile, config, env = process.env, cwd, cwdBaseDir } = options;
  if (configFile !== undefined && config !== undefined) {
    throw new ConfigError("Invalid options: provide either configFile or config, not both.");
  }
  if (configFile === undefined && config === undefined) {
    throw new ConfigError("Missing configuration: provide a configFile path or a config object.");
  }

  if (configFile !== undefined) {
    if (typeof configFile !== "string" || configFile.trim().length === 0) {
      throw new ConfigError("Invalid options: configFile must be a non-empty string path.");
    }
    const resolvedConfigFile = path.resolve(options.baseDir ?? process.cwd(), configFile);
    let text;
    try {
      text = await fs.readFile(resolvedConfigFile, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") {
        throw new ConfigError(`Configuration file not found: ${resolvedConfigFile}`, { cause: error });
      }
      if (error?.code === "EISDIR") {
        throw new ConfigError(`Configuration path is a directory, not a file: ${resolvedConfigFile}`, {
          cause: error,
        });
      }
      if (error?.code === "EACCES") {
        throw new ConfigError(`Configuration file is not readable (permission denied): ${resolvedConfigFile}`, {
          cause: error,
        });
      }
      throw new ConfigError(`Configuration file could not be read: ${resolvedConfigFile} (${error?.message ?? error}).`, {
        cause: error,
      });
    }

    let raw;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      throw new ConfigError(`Invalid JSON in configuration file ${resolvedConfigFile}: ${error.message}`, {
        cause: error,
      });
    }

    return resolveConfig(raw, {
      baseDir: path.dirname(resolvedConfigFile),
      env,
      cwd,
      cwdBaseDir,
      source: { type: "file", path: resolvedConfigFile },
    });
  }

  return resolveConfig(config, {
    baseDir: options.baseDir ?? process.cwd(),
    env,
    cwd,
    cwdBaseDir,
    source: { type: "object" },
  });
}
