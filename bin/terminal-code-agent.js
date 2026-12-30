#!/usr/bin/env node
import process from "node:process";
import { existsSync, readFileSync, promises as fsp } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";

import { loadConfig, parseShowLines } from "../src/config.js";
import { createAgent } from "../src/agent.js";
import { formatTodos } from "../src/tools/todo.js";
import { ConfigError, LlmError, AgentError, ApprovalInterruptedError } from "../src/errors.js";
import { summarizeToolCall } from "../src/format.js";
import { createMarkdownStream, renderMarkdown } from "../src/markdown.js";
import { clearCacheDir, inspectCacheDir } from "../src/report-cache.js";
import { assertCacheSeparate } from "../src/task-status.js";
import {
  createCopilotAuth,
  createCredentialStore,
  login as copilotLogin,
  logout as copilotLogout,
  redactSecrets,
  COPILOT_GITHUB_TOKEN_ENV,
  DEFAULT_COPILOT_MODEL,
} from "../src/copilot.js";

import { createSessionStore, formatAge } from "../src/session-store.js";

const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

const CHAT_HELP = `Commands:
  /help            Show this help
  /paste           Enter multiline text; finish with /end on its own line
  /compact         Summarize this conversation into a new saved session
  /handoff         Show the compacted instructions and handoff for review
  /status          Show this session's persistent task status and its path
  /notes           Show this session's task notes (when taskNotes.enabled is true)
  /notes-skip      Explicitly discard a pending automatic notes summary
  /new             Start a new conversation (clears history; also /reset, /clear)
  /continue [confirm] Resume interrupted work (confirm after reviewing an incomplete compaction)
  /steer <text>    During a running terminal chat turn, give new direction at the next safe boundary
  /sessions        List the saved sessions of this workspace (chats are saved after every turn)
  /load [id]       Restore a saved session (default: the most recent one) and continue chatting in it
  /delegate <task> Run the task through subagents explicitly; separate parallel tasks with " | "
  /tools           List the tools offered to the model (shows whether subagents are enabled)
  /goal            Show verbatim user instructions for this conversation
  /todo            Show the advisory session todo list
  /processes       List managed background processes
  /stop_process <id> Stop a managed background process
  /approve [tool]  Show which tools need your approval, or stop asking for one tool this session
  /map             Show the project map pinned for the model (workspace snapshot, rebuilt every prompt)
  /permissions     Show the permissions rules (deny / ask / allow) from the config
  /stream [on|off] Show or set streaming mode
  /thinking [on|off] Show or hide the model's thinking (reasoning) blocks
  /exit            Leave the chat (also /quit; Ctrl-D also exits)
Ctrl-C interrupts a running task; at an idle prompt it exits the chat.
When a tool needs approval (by default delete_path), answer y (yes), n (no) or a (always allow this tool for the session).
After an interruption, /continue (or any follow-up message) resumes the work; /new discards it.
Sessions are saved automatically ("session" in config); start with --resume to pick up the last one.`;

function printUsage(stream) {
  stream.write(
    [
      `terminal-code-agent ${VERSION}`,
      "",
      "Usage: terminal-code-agent [options] [task]",
      "       terminal-code-agent copilot <login|status|logout|models>",
      "       terminal-code-agent cache <status|clear>",
      "",
      "Options:",
      "  -c, --config <file>    Path to a JSON configuration file (default: config.local.json if present, else config.json;",
      "                         or the TERMINAL_CODE_AGENT_CONFIG environment variable)",
      "  -w, --workspace <dir>  Override the workspace directory from the config",
      "  -v, --verbose          Print tool arguments/results (except file-read contents), LLM requests and progress events to stderr",
      "      --sub-lines <n|all>  Accepted for compatibility; task-subagent output is shown in full",
      "  -s, --stream           Stream the model's response as it is generated (default: from llm.stream)",
      "      --no-stream        Wait for the full response instead of streaming",
      "      --no-thinking      Hide the model's thinking (reasoning) blocks; they are shown by default",
      "      --color[=auto|always|never]  Color output (default: \"color\" in config, then auto: on a terminal unless NO_COLOR is set)",
      "      --no-color         Plain, uncolored output (same as --color=never, \"color\": \"never\" in config, or NO_COLOR=1)",
      "      --markdown / --no-markdown  Render Markdown (bold, code, lists, fences) in the terminal; default: \"markdown\" in config (on, terminals only)",
      "      --timeout <ms>     Override llm.timeoutMs (response/inactivity timeout) for this run",
      "      --connect-timeout <ms>  Override llm.connectTimeoutMs (TCP connect timeout) for this run",
      "      --once             Single-run mode: run the task (or piped stdin) once, print the answer, and exit",
      "      --chat             Stay in chat mode after the task even when stdin is not a TTY",
      "      --delegate         Run the task through subagents explicitly (split parallel tasks with \" | \")",
      "  -y, --yes              Approve every tool call that would otherwise ask for confirmation (\"approval\" in config)",
      "      --cache / --no-cache  Enable / disable the persistent reader-report cache for this run (default off)",
      "      --map / --no-map      Enable / disable the project map for this run (default off)",
      "      --resume[=<id>]    Restore the last saved session of this workspace (or the given id) before starting; with",
      "                         --once and no task, continue its interrupted work",
      "      --no-session       Do not save this chat (\"session\" in config; sessions are saved after every turn)",
      "  -h, --help             Show this help",
      "  -V, --version          Show the version",
      "",
      "Modes:",
      "  • On a terminal, the agent stays open for continuous chats: a task argument is run",
      "    first, then follow-up messages are read from the prompt. Without a task argument,",
      "    the chat starts immediately. Type /exit, press Ctrl-D, or use --once to leave.",
      "  • When stdin is not a TTY (piped/redirected), the task is read from stdin (or the",
      "    task argument), run once, and the process exits.",
      "  • Use --once in scripts/CI even when stdin is a terminal.",
      "  • Tools listed under \"approval\": \"ask\" in config (default: delete_path) wait for your y/n at the",
      "    prompt; without a terminal they are refused unless --yes is given.",
      "",
      "GitHub Copilot:",
      "  copilot login      Sign in to GitHub (device flow) and authorize Copilot; stores the token",
      "                     in your user config directory, readable only by you, then writes",
      "                     \"llm\": { \"provider\": \"copilot\" } to config.local.json (git-ignored) so the",
      "                     next run uses Copilot. --no-config skips that step; -c <file> updates that file instead.",
      "  copilot status     Show the signed-in account and whether Copilot access works",
      "  copilot logout     Remove the stored credentials",
      "  copilot models     List the chat models available to your Copilot account",
      "",
      "Report cache:",
      "  cache status       Show where reader reports are cached (\"cache.dir\" in config) and how much is stored",
      "  cache clear        Delete every cached report (they are rebuilt on demand; nothing in the workspace is touched)",
      "",
    ].join("\n"),
  );
}

function parseArgv(argv) {
  const options = {
    configFile: null, // null → config.local.json when present, else config.json
    verbose: false,
    task: null,
    help: false,
    version: false,
    workspace: undefined,
    stream: undefined,
    once: false,
    chat: false,
    delegate: false,
    thinking: true,
    color: undefined, // undefined → config "color" (default auto)
    markdown: undefined, // undefined → config "markdown" (default on, terminals only)
    timeoutMs: undefined,
    connectTimeoutMs: undefined,
  };
  const parseMs = (arg, value) => {
    const ms = Number(value);
    if (value === undefined || !Number.isInteger(ms) || ms < 0) {
      throw new ConfigError(`Option ${arg} requires a non-negative integer number of milliseconds.`);
    }
    return ms;
  };
  const parseSubLines = (value) => {
    if (value === undefined || String(value).trim().length === 0) {
      throw new ConfigError('Option --sub-lines requires a positive integer or "all".');
    }
    try {
      return parseShowLines(value, "--sub-lines");
    } catch {
      throw new ConfigError(`Option --sub-lines accepts a positive integer or "all" (received ${JSON.stringify(value)}).`);
    }
  };
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--version" || arg === "-V") options.version = true;
    else if (arg === "--verbose" || arg === "-v") options.verbose = true;
    else if (arg === "--sub-lines") options.subLines = parseSubLines(argv[++i]);
    else if (arg.startsWith("--sub-lines=")) options.subLines = parseSubLines(arg.slice("--sub-lines=".length));
    else if (arg === "--stream" || arg === "-s") options.stream = true;
    else if (arg === "--no-stream") options.stream = false;
    else if (arg === "--once") options.once = true;
    else if (arg === "--chat") options.chat = true;
    else if (arg === "--delegate") options.delegate = true;
    else if (arg === "--yes" || arg === "-y") options.yes = true;
    else if (arg === "--no-cache") options.noCache = true;
    else if (arg === "--cache") options.noCache = false;
    else if (arg === "--no-config") options.noConfig = true;
    else if (arg === "--no-map") options.noMap = true;
    else if (arg === "--map") options.noMap = false;
    else if (arg === "--no-session") options.noSession = true;
    else if (arg === "--resume") options.resume = "latest";
    else if (arg.startsWith("--resume=")) {
      const value = arg.slice("--resume=".length).trim();
      if (value.length === 0) throw new ConfigError("Option --resume= requires a session id (or use --resume for the latest).");
      options.resume = value;
    }
    else if (arg === "--timeout") options.timeoutMs = Math.max(1, parseMs(arg, argv[++i]));
    else if (arg.startsWith("--timeout=")) options.timeoutMs = Math.max(1, parseMs("--timeout", arg.slice("--timeout=".length)));
    else if (arg === "--connect-timeout") options.connectTimeoutMs = parseMs(arg, argv[++i]);
    else if (arg.startsWith("--connect-timeout=")) options.connectTimeoutMs = parseMs("--connect-timeout", arg.slice("--connect-timeout=".length));
    else if (arg === "--no-color") options.color = "never";
    else if (arg === "--color") options.color = "always";
    else if (arg.startsWith("--color=")) {
      const value = arg.slice("--color=".length);
      if (!["auto", "always", "never"].includes(value)) {
        throw new ConfigError(`Option --color accepts auto, always, or never (received "${value}").`);
      }
      options.color = value;
    }
    else if (arg === "--no-thinking") options.thinking = false;
    else if (arg === "--thinking") options.thinking = true;
    else if (arg === "--no-markdown") options.markdown = false;
    else if (arg === "--markdown") options.markdown = true;
    else if (arg === "--config" || arg === "-c") {
      const value = argv[++i];
      if (value === undefined) throw new ConfigError(`Option ${arg} requires a file path.`);
      options.configFile = value;
      options.configFileExplicit = true;
    } else if (arg.startsWith("--config=")) {
      options.configFile = arg.slice("--config=".length);
      options.configFileExplicit = true;
    }
    else if (arg === "--workspace" || arg === "-w") {
      const value = argv[++i];
      if (value === undefined) throw new ConfigError(`Option ${arg} requires a directory path.`);
      options.workspace = value;
    } else if (arg.startsWith("--workspace=")) options.workspace = arg.slice("--workspace=".length);
    else if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    } else if (arg.startsWith("-") && arg !== "-") {
      throw new ConfigError(`Unknown option: ${arg}`);
    } else positionals.push(arg);
  }
  if (options.once && options.chat) {
    throw new ConfigError("Options --once and --chat cannot be combined.");
  }
  if (options.configFile === null) {
    options.configFile = defaultConfigFile();
    options.configFileExplicit = Boolean(process.env.TERMINAL_CODE_AGENT_CONFIG);
  }
  if (positionals[0] === "copilot") {
    const sub = positionals[1];
    if (!COPILOT_SUBCOMMANDS.includes(sub)) {
      throw new ConfigError(
        `Usage: terminal-code-agent copilot <${COPILOT_SUBCOMMANDS.join("|")}>${sub ? ` (unknown subcommand "${sub}")` : ""}.`,
      );
    }
    if (positionals.length > 2) {
      throw new ConfigError(`Unexpected arguments after "copilot ${sub}": ${positionals.slice(2).join(" ")}`);
    }
    options.command = { name: "copilot", action: sub };
    return options;
  }
  if (positionals[0] === "cache") {
    const sub = positionals[1];
    if (!CACHE_SUBCOMMANDS.includes(sub)) {
      throw new ConfigError(`Usage: terminal-code-agent cache <${CACHE_SUBCOMMANDS.join("|")}>${sub ? ` (unknown subcommand "${sub}")` : ""}.`);
    }
    if (positionals.length > 2) {
      throw new ConfigError(`Unexpected arguments after "cache ${sub}": ${positionals.slice(2).join(" ")}`);
    }
    options.command = { name: "cache", action: sub };
    return options;
  }
  if (positionals.length > 0) options.task = positionals.join(" ");
  return options;
}

const COPILOT_SUBCOMMANDS = ["login", "status", "logout", "models"];
const CACHE_SUBCOMMANDS = ["status", "clear"];

/**
 * Default config file: `config.local.json` when it exists (git-ignored, so
 * personal settings — server URL, API key, workspace — survive pulls and
 * never end up in a commit), otherwise the tracked `config.json`.
 */
export function defaultConfigFile(cwd = process.cwd(), env = process.env) {
  if (env.TERMINAL_CODE_AGENT_CONFIG) return env.TERMINAL_CODE_AGENT_CONFIG;
  return existsSync(path.join(cwd, "config.local.json")) ? "config.local.json" : "config.json";
}

async function readAllStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function readTaskFromTerminal() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    // Ctrl-D / Ctrl-C at the prompt produce an empty task, not an unexpected
    // error. The caller reports "no task provided" and exits cleanly.
    const answer = await Promise.race([
      rl.question("Task> "),
      new Promise((resolve) => {
        rl.once("close", () => resolve(""));
        rl.once("SIGINT", () => resolve(""));
      }),
    ]);
    return String(answer ?? "").trim();
  } finally {
    rl.close();
  }
}

/** Abort the active turn on Ctrl-C, or use `onIdle` when no turn is running. */
function installSigintHandler(session, onIdle = () => process.exit(130)) {
  const onSigint = () => {
    if (session.activeAbort) session.activeAbort.abort();
    else onIdle();
  };
  process.on("SIGINT", onSigint);
  return () => process.off("SIGINT", onSigint);
}

/**
 * Decide whether to emit ANSI colors on `stream`.
 *
 * Precedence: `--color=always|never` → `NO_COLOR` (any non-empty value
 * disables, per no-color.org) → `FORCE_COLOR` (`0` disables, anything else
 * enables, also for pipes) → `TERM=dumb` disables → on only for a terminal.
 * An explicit `--color` / `"color": "always"` outranks the environment
 * variables, which only apply under `auto`.
 */
export function shouldUseColor(stream, { mode = "auto", env = process.env } = {}) {
  if (mode === "always") return true;
  if (mode === "never") return false;
  if (typeof env.NO_COLOR === "string" && env.NO_COLOR !== "") return false;
  if (typeof env.FORCE_COLOR === "string") return !(env.FORCE_COLOR === "0" || env.FORCE_COLOR === "false");
  if (env.TERM === "dumb") return false;
  if (!stream?.isTTY) return false;
  return typeof stream.hasColors === "function" ? stream.hasColors() : true;
}

/**
 * How many colors to use on `stream` once color is enabled: 256 on modern
 * terminals (soft pastel palette), otherwise the 16-color "bright" palette.
 * `FORCE_COLOR=1` → 16, `FORCE_COLOR=2|3` → 256 (Node's convention).
 */
export function colorDepth(stream, { mode = "auto", env = process.env } = {}) {
  if (!shouldUseColor(stream, { mode, env })) return 1;
  if (typeof env.FORCE_COLOR === "string" && env.FORCE_COLOR !== "") {
    if (env.FORCE_COLOR === "2" || env.FORCE_COLOR === "3") return 256;
    if (env.FORCE_COLOR === "1" || env.FORCE_COLOR === "true") return 16;
  }
  if (stream?.isTTY && typeof stream.getColorDepth === "function") return stream.getColorDepth(env) >= 8 ? 256 : 16;
  return /256color|truecolor/i.test(env.TERM ?? "") || env.COLORTERM ? 256 : 16;
}

/**
 * One role, one color — the same wherever that kind of output appears
 * (top-level, inside subagents, and in --verbose event lines):
 *
 *   thinking   soft steel blue   ┌ │ └ reasoning blocks
 *   tool       soft aqua         · tool calls
 *   error      soft coral        ✗ tool failures, LLM/agent errors, failed subagents
 *   subagent   soft green        ▶ ✓ subagent lifecycle lines
 *   rail       gray              │ sub-1 prefixes, separators, waiting indicator, hints
 *   answer     default           the model's chat text (stdout) and ▸ subagent answers
 *   prompt     bold soft green   the chat prompt
 *
 * The 256-color palette uses light, low-saturation tones that read well on
 * both dark and light backgrounds; the 16-color fallback uses the "bright"
 * ANSI variants, which are the lightest tones those terminals offer. Without
 * color support the glyph prefixes alone keep the roles apart.
 */
const PALETTE_256 = Object.freeze({
  thinking: "38;5;110", // light steel blue
  tool: "38;5;80", // soft aqua
  error: "38;5;210", // light coral
  subagent: "38;5;114", // soft green
  rail: "38;5;245", // mid gray
  prompt: "1;38;5;114",
});
const PALETTE_16 = Object.freeze({
  thinking: "94", // bright blue
  tool: "96", // bright cyan
  error: "91", // bright red
  subagent: "92", // bright green
  rail: "90", // bright black (gray)
  prompt: "1;92",
});

export function createPalette(enabled, depth = 256) {
  const codes = depth >= 256 ? PALETTE_256 : PALETTE_16;
  const wrap = (open, close = "\x1b[39m") =>
    enabled ? (text) => (text === "" ? "" : `${open}${text}${close}`) : (text) => text;
  return Object.freeze({
    enabled,
    depth: enabled ? depth : 1,
    thinking: wrap(`\x1b[${codes.thinking}m`),
    tool: wrap(`\x1b[${codes.tool}m`),
    error: wrap(`\x1b[${codes.error}m`),
    subagent: wrap(`\x1b[${codes.subagent}m`),
    rail: wrap(`\x1b[${codes.rail}m`),
    bold: wrap("\x1b[1m", "\x1b[22m"),
    prompt: wrap(`\x1b[${codes.prompt}m`, "\x1b[0m"),
    /** Raw open/close pairs for the Markdown renderer (empty when colors are off). */
    md: Object.freeze(
      enabled
        ? {
            bold: { open: "\x1b[1m", close: "\x1b[22m" },
            code: { open: `\x1b[${codes.tool}m`, close: "\x1b[39m" },
            rail: { open: `\x1b[${codes.rail}m`, close: "\x1b[39m" },
            heading: { open: "\x1b[1m", close: "\x1b[22m" },
            thinkingBase: `\x1b[${codes.thinking}m`,
          }
        : { bold: null, code: null, rail: null, heading: null, thinkingBase: "" },
    ),
  });
}

/**
 * Whether to render Markdown on `stream`: when asked explicitly (`--markdown`
 * / `--no-markdown`), otherwise per config, and only on a terminal (or when
 * colors are forced on), so piped output stays exactly what the model wrote.
 */
export function shouldRenderMarkdown(stream, { mode, configEnabled = true, colorEnabled = false } = {}) {
  if (mode === true || mode === false) return mode;
  if (!configEnabled) return false;
  return Boolean(stream?.isTTY) || colorEnabled;
}

function createOutput({ color = "auto", markdown = undefined, markdownDefault = true } = {}) {
  let atLineStart = true;
  const c = createPalette(shouldUseColor(process.stderr, { mode: color }), colorDepth(process.stderr, { mode: color }));
  const dim = c.rail;
  // Answers (stdout) and thinking (stderr) are rendered through a streaming
  // Markdown formatter when the output is a terminal; piped output is raw.
  const mdStdout = shouldRenderMarkdown(process.stdout, {
    mode: markdown,
    configEnabled: markdownDefault,
    colorEnabled: shouldUseColor(process.stdout, { mode: color }),
  });
  const mdStderr = shouldRenderMarkdown(process.stderr, { mode: markdown, configEnabled: markdownDefault, colorEnabled: c.enabled });
  const stdoutPalette = createPalette(shouldUseColor(process.stdout, { mode: color }), colorDepth(process.stdout, { mode: color }));
  // Code-fence rules: as wide as the answer separator on stdout, narrower in
  // thinking/subagent blocks, which already carry prefixes.
  const mdWidth = (stream = process.stdout, max = 60) => {
    const columns = stream.isTTY ? stream.columns || 60 : 40;
    return Math.max(8, Math.min(columns - 8, max));
  };
  const markdownStyles = (palette) => ({
    bold: palette.md.bold ?? undefined,
    code: palette.md.code ?? undefined,
    rail: palette.md.rail ?? undefined,
    heading: palette.md.heading ?? undefined,
  });
  let answerMd = null; // streaming Markdown renderer for the current answer
  let thinkMd = null; // streaming Markdown renderer for the current thinking block
  // Thinking blocks go to stderr (like all progress output) so stdout stays
  // the answer only; each reasoning line is prefixed with a rail.
  let think = null; // { startedAt, lineStart }
  let waiting = null; // { tty, timer, shown }
  // What was written last: "status" (progress on stderr) or "text" (answer
  // on stdout). A separator is drawn when answer text follows progress lines
  // so the conversation reads as thinking → tools → answer.
  let lastKind = null;
  const THINK_PREFIX = "│ ";
  const ensureStdoutLineStart = () => {
    if (!atLineStart) {
      process.stdout.write("\n");
      atLineStart = true;
    }
  };
  const clearWaitingLine = () => {
    if (waiting?.tty && waiting.shown) {
      process.stderr.write("\r\x1b[K");
      waiting.shown = false;
    }
  };
  const separatorLine = () => {
    const columns = process.stderr.isTTY ? process.stderr.columns || 60 : 40;
    return "─".repeat(Math.max(8, Math.min(columns, 60)));
  };
  return {
    c,
    /** Forget the previous turn's output so no stray separator carries over. */
    turnStart() {
      lastKind = null;
    },
    /** Whether anything was written since the last turnStart(). */
    lastKindIsSet() {
      return lastKind !== null;
    },
    writeText(text) {
      if (typeof text !== "string" || text.length === 0) return;
      clearWaitingLine();
      if (lastKind === "status" && !/^\s*$/.test(text)) {
        ensureStdoutLineStart();
        process.stderr.write(`${dim(separatorLine())}\n`);
      }
      process.stdout.write(text);
      atLineStart = text.endsWith("\n");
      lastKind = "text";
    },
    endLine() {
      ensureStdoutLineStart();
    },
    /** Whether the answer is rendered as Markdown (terminal) or passed through raw. */
    markdownEnabled: { stdout: mdStdout, stderr: mdStderr },
    /**
     * Streamed answer text from the model: Markdown is rendered on the fly
     * (bold, inline code, fences, headings, bullets) when enabled; call
     * answerEnd() once the message is complete to flush held-back markers.
     */
    answerText(text) {
      if (typeof text !== "string" || text.length === 0) return;
      if (!mdStdout) {
        this.writeText(text);
        return;
      }
      if (!answerMd) {
        answerMd = createMarkdownStream({
          write: (chunk) => this.writeText(chunk),
          styles: markdownStyles(stdoutPalette),
          ruleWidth: mdWidth(),
        });
      }
      answerMd.push(text);
    },
    answerEnd() {
      if (!answerMd) return;
      answerMd.end();
      answerMd = null;
    },
    /** Render a complete Markdown text for the terminal (no-op when disabled). */
    renderMarkdown(text, { thinking = false } = {}) {
      if (!mdStderr) return text;
      return renderMarkdown(text, {
        styles: markdownStyles(c),
        base: thinking ? c.md.thinkingBase : "",
        ruleWidth: mdWidth(process.stderr, 40),
      });
    },
    /** A streaming Markdown renderer writing to `write` (stderr styling); null when disabled. */
    markdownStream(write, { thinking = false } = {}) {
      if (!mdStderr) return null;
      return createMarkdownStream({
        write,
        styles: markdownStyles(c),
        base: thinking ? c.md.thinkingBase : "",
        ruleWidth: mdWidth(process.stderr, 40),
      });
    },
    statusLine(text) {
      clearWaitingLine();
      ensureStdoutLineStart();
      process.stderr.write(`${text}\n`);
      lastKind = "status";
    },
    /** A prompt that waits for input on the same line (no trailing newline). */
    question(text) {
      clearWaitingLine();
      ensureStdoutLineStart();
      process.stderr.write(text);
      lastKind = "status";
    },
    /** Informational line in the "rail" style (banner, hints, confirmations). */
    infoLine(text) {
      this.statusLine(dim(text));
    },
    /** Error line (LLM/agent/config failures); red when colors are on. */
    errorLine(text) {
      this.statusLine(c.error(text));
    },
    /**
     * Live "waiting for the LLM" indicator. On a terminal it is a single
     * line on stderr rewritten every second (and erased before any other
     * output); otherwise one plain line is printed after a few seconds and
     * then every 30 seconds, so logs still show that the run is alive.
     */
    waitingStart(label, { timeoutMs } = {}) {
      this.waitingStop();
      const startedAt = Date.now();
      const render = () => {
        const elapsed = Math.round((Date.now() - startedAt) / 1000);
        const budget = timeoutMs ? ` (timeout ${Math.round(timeoutMs / 1000)}s)` : "";
        return `⏳ waiting for ${label}… ${elapsed}s${budget}`;
      };
      if (process.stderr.isTTY) {
        waiting = {
          tty: true,
          timer: setInterval(() => {
            ensureStdoutLineStart();
            process.stderr.write(`\r\x1b[K${dim(render())}`);
            waiting.shown = true;
          }, 1000),
        };
      } else {
        let ticks = 0;
        waiting = {
          tty: false,
          timer: setInterval(() => {
            ticks += 1;
            if (ticks === 5 || (ticks > 5 && ticks % 30 === 0)) {
              ensureStdoutLineStart();
              process.stderr.write(`${render()}\n`);
            }
          }, 1000),
        };
      }
      waiting.timer.unref?.();
    },
    waitingStop() {
      if (!waiting) return;
      clearInterval(waiting.timer);
      if (waiting.tty && waiting.shown) process.stderr.write("\r\x1b[K");
      waiting = null;
    },
    thinkingActive() {
      return think !== null;
    },
    thinkStart() {
      if (think) return;
      clearWaitingLine();
      ensureStdoutLineStart();
      think = { startedAt: Date.now(), lineStart: true };
      process.stderr.write(`${c.thinking("┌ thinking")}\n`);
      lastKind = "status";
    },
    thinkText(text) {
      if (typeof text !== "string" || text.length === 0) return;
      if (!think) this.thinkStart();
      if (!mdStderr) {
        this.thinkRaw(text);
        return;
      }
      if (!thinkMd) thinkMd = this.markdownStream((chunk) => this.thinkRaw(chunk), { thinking: true });
      thinkMd.push(text);
    },
    thinkRaw(text) {
      if (typeof text !== "string" || text.length === 0) return;
      if (!think) this.thinkStart();
      // Each line is colored as a unit: the color opens with the rail prefix
      // and closes at the newline, so a partially streamed line never leaks
      // color into what follows and styled spans inside stay intact.
      const open = c.md.thinkingBase;
      const close = c.enabled ? "\x1b[39m" : "";
      const parts = text.split("\n");
      let out = "";
      for (let i = 0; i < parts.length; i++) {
        const segment = parts[i];
        const last = i === parts.length - 1;
        if (segment.length > 0) {
          if (think.lineStart) {
            out += `${open}${THINK_PREFIX}`;
            think.lineStart = false;
          }
          out += segment;
        }
        if (!last) {
          out += think.lineStart ? `${open}${THINK_PREFIX.trimEnd()}${close}\n` : `${close}\n`;
          think.lineStart = true;
        }
      }
      if (out.length > 0) {
        clearWaitingLine();
        process.stderr.write(out);
      }
    },
    thinkEnd({ duration = true } = {}) {
      if (!think) return;
      if (thinkMd) {
        thinkMd.end();
        thinkMd = null;
      }
      let out = think.lineStart ? "" : `${c.enabled ? "\x1b[39m" : ""}\n`;
      out += c.thinking(duration ? `└ thought for ${formatDuration(Date.now() - think.startedAt)}` : "└");
      process.stderr.write(`${out}\n`);
      think = null;
      lastKind = "status";
    },
    thinkBlock(text) {
      this.thinkStart();
      this.thinkText(text.endsWith("\n") ? text : `${text}\n`);
      this.thinkEnd({ duration: false });
    },
  };
}

function formatDuration(ms) {
  if (!Number.isFinite(ms)) return "";
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(2)}s`;
}

function subagentProgress(event) {
  return Number.isInteger(event.index) && Number.isInteger(event.total) ? ` (${event.index}/${event.total})` : "";
}

/** Color the leading `[kind]` tag of a --verbose event line by its role. */
function colorVerboseLine(line, c) {
  const match = /^\[(llm|tool|subagent|context)\]/.exec(line);
  if (!match) return line;
  const rest = line.slice(match[0].length);
  switch (match[1]) {
    case "tool":
      return c.tool(match[0]) + rest;
    case "llm":
      return (/^\[llm\]( \[[^\]]+\])? thinking/.test(line) ? c.thinking(match[0]) : c.bold(match[0])) + rest;
    case "subagent":
      return c.subagent(match[0]) + rest;
    default:
      return c.rail(match[0]) + rest;
  }
}

function formatEvent(event) {
  const tag = event.subagentId ? ` [${event.subagentId}]` : "";
  switch (event.type) {
    case "auto_compact_start":
      return `[context] auto-compacting at ~${event.tokens}/${event.contextLimit} estimated tokens`;
    case "context_trimmed":
      return `[context]${tag} trimmed ${event.dropped} message(s)${event.truncated ? " and truncated content" : ""}; ~${event.tokens}/${event.contextLimit} tokens`;
    case "llm_request":
      return `[llm]${tag} request (step ${event.step}/${event.maxSteps}, ~${event.tokens} tokens${event.stream ? ", streaming" : ""}${Array.isArray(event.tools) ? `, tools: ${event.tools.length > 0 ? event.tools.join(", ") : "none"}` : ""})`;
    case "llm_thinking":
      return `[llm]${tag} thinking (${event.content.length} chars${event.streamed ? ", streamed" : ""}): ${clip(event.content, 160)}`;
    case "assistant":
      return `[llm]${tag} says (${event.content.length} chars): ${clip(event.content, 160)}`;
    case "final":
      return event.subagentId ? `[llm]${tag} report (${event.content.length} chars): ${clip(event.content, 160)}` : null;
    case "delegate_explicit":
      return `[subagent] explicit delegation of ${event.tasks.length} task(s): ${event.tasks.join(" | ")}`;
    case "llm_retry":
      return `[llm]${tag} retry ${event.attempt} in ${event.delayMs}ms: ${event.reason}`;
    case "tool_call":
      return `[tool]${tag} ${event.name} ${JSON.stringify(event.arguments)}`;
    case "tool_result":
      return event.name === "read_file" && event.ok
        ? `[tool]${tag} read_file ok (content hidden in chat)`
        : `[tool]${tag} ${event.name} ${event.ok ? "ok" : "error"} (${event.output.length} chars)\n${event.output}`;
    case "project_map":
      return event.ok
        ? `[map] project map pinned: ~${event.tokens} tokens, depth ${event.depth}, ${event.files} files, ${event.dirs} directories${event.truncated ? " (truncated)" : ""}${event.changed ? "" : " (unchanged)"}`
        : `[map] project map skipped: ${event.error}`;
    case "report_cache":
      return event.action === "disabled"
        ? `[cache] disabled: ${event.reason}`
        : `[cache]${tag} ${event.action} ${event.path} (${clip(event.purpose, 60)})${event.action === "hit" && event.revalidated ? " — content unchanged, mtime refreshed" : ""}`;
    case "permission_denied":
      return `[permissions]${tag} denied ${event.name} ${event.summary ?? ""} — rule ${event.rule}`;
    case "approval_request":
      return `[approval]${tag} ${event.name} ${event.summary ? `${event.summary} ` : ""}${event.rule ? `(rule ${event.rule}) ` : ""}— waiting for the user`;
    case "approval_result":
      return `[approval]${tag} ${event.name} ${event.approved ? "approved" : `declined${event.reason ? ` (${event.reason})` : ""}`}`;
    case "loop_guard":
      return `[tool]${tag} ${event.name} loop guard: ${event.notes.map((note) => clip(note.replace(/^\[|\]$/g, ""), 200)).join(" | ")}`;
    case "tool_call_repaired":
      return `[tool]${tag} ${event.name} call repaired: ${event.repairs.join(", ")}`;
    case "tool_call_reminder":
      return `[llm]${tag} reply described a tool action without calling a tool; reminded once (${event.content.length} chars): ${clip(event.content, 160)}`;
    case "subagent_queued":
      return `[subagent] ${event.subagentId}${subagentProgress(event)} queued (depth ${event.depth}, max concurrency ${event.maxConcurrency}): ${event.task}`;
    case "subagent_start":
      return `[subagent] ${event.subagentId}${subagentProgress(event)} start (depth ${event.depth}, ${event.running ?? 1} running): ${event.task}`;
    case "subagent_end":
      return `[subagent] ${event.subagentId}${subagentProgress(event)} end (depth ${event.depth}, ${event.ok ? "ok" : "failed"}${Number.isFinite(event.durationMs) ? `, ${formatDuration(event.durationMs)}` : ""})${event.task ? `: ${event.task}` : ""}`;
    default:
      return null;
  }
}

function handleEvent(event, { verbose, output, session }) {
  const topLevel = event.agentDepth === undefined;
  // Reader-subagent responses can quote the file verbatim. Suppress their
  // answer and thinking displays without modifying events or stored results.
  if (event.type === "subagent_start" && event.kind === "read" && event.subagentId) session.readerSubagents.add(event.subagentId);
  const isReader = event.subagentId && session.readerSubagents.has(event.subagentId);
  if (event.type === "task_status_error") output.errorLine(`Task status: ${event.error}`);
  if (event.type === "task_notes_retry") output.infoLine("Task notes update was missing or ambiguous; asking the model to retry once.");
  if (event.type === "task_notes_saved") output.infoLine("Task notes saved.");
  // Waiting indicator: from the moment a request is sent until the first
  // byte of its answer (delta, reasoning, response, or retry notice).
  if (event.type === "llm_request") {
    const label = event.subagentId ? `LLM (${event.subagentId})` : session.llmLabel;
    output.waitingStart(label, { timeoutMs: session.timeoutMs });
  } else if (
    event.type === "llm_delta" ||
    event.type === "llm_thinking_delta" ||
    event.type === "llm_response" ||
    event.type === "llm_retry"
  ) {
    output.waitingStop();
  }
  if (isReader && ["llm_delta", "llm_thinking_delta", "llm_thinking", "assistant", "final"].includes(event.type)) return;
  if (!topLevel && (event.type === "llm_delta" || event.type === "llm_thinking_delta")) {
    // Subagent streaming: shown live, one complete line at a time, so the
    // output of concurrently running subagents never interleaves mid-line.
    if (event.type === "llm_thinking_delta" && !session.thinking) return;
    if (event.type === "llm_delta") {
      // Answer text starting means the reasoning is over: close its block first.
      const thinking = session.subStreams.get(subagentStreamKey(event, "thinking"));
      if (thinking && !thinking.done) thinking.finish();
    }
    subagentStream(event, { verbose, output, session }).push(event.text);
    return;
  }
  if (event.type === "llm_delta") {
    // Only the top-level agent's streamed text is written to stdout; subagent
    // text is internal and surfaces through the delegated report.
    if (topLevel) {
      let text = event.text;
      if (output.thinkingActive()) {
        // Reasoning is done: close the block before the answer starts.
        output.thinkEnd();
        session.trimAnswerStart = true;
      }
      if (session.trimAnswerStart) {
        text = text.replace(/^\s+/, "");
        if (text.length === 0) return;
        session.trimAnswerStart = false;
      }
      session.streamed = true;
      session.deltaStep = event.step;
      output.answerText(text);
    }
    return;
  }
  if (event.type === "llm_thinking_delta") {
    // Streamed reasoning of the top-level agent, shown as it arrives. The
    // answer that follows usually starts with blank lines; drop them.
    if (topLevel) {
      session.trimAnswerStart = true;
      if (session.thinking) {
        output.thinkText(event.text);
        session.thinkingShownStep = event.step;
      }
    }
    return;
  }
  if (event.type === "llm_response" && topLevel) {
    session.lastModelMetrics = { usage: event.usage, durationMs: event.durationMs };
    // The step is over: flush the answer's Markdown renderer, and close the
    // thinking block if the step ended with tool calls (or nothing).
    output.answerEnd();
    if (output.thinkingActive()) {
      output.thinkEnd();
      session.trimAnswerStart = true;
    }
  }
  if (!topLevel && (event.type === "llm_thinking" || event.type === "assistant" || event.type === "final")) {
    // Subagents run concurrently, so their reasoning and answers are shown
    // as complete per-step blocks (not streamed), each line tagged with the
    // subagent id, like their tool lines.
    // Same prefix as the subagent's tool lines: indent + rail + id.
    const prefix = subagentPrefix(event, output);
    const kind = event.type === "llm_thinking" ? "thinking" : "answer";
    const live = session.subStreams.get(subagentStreamKey(event, kind));
    if (live) {
      // Already shown line by line while it streamed: just close the block.
      if (!live.done) live.finish();
      session.subStreams.delete(subagentStreamKey(event, kind));
    } else if (event.type === "llm_thinking") {
      if (session.thinking) printSubagentBlock(output, prefix, event.content, { kind: "thinking" });
    } else {
      const text = event.content ?? "";
      if (text.length > 0) printSubagentBlock(output, prefix, text, { kind: "answer" });
    }
    if (!verbose) return;
  }
  if (!topLevel && event.type === "llm_response") {
    // A streamed subagent step is over: close any block still open for it
    // (e.g. thinking that ended without a complete reasoning event).
    const live = session.subStreams.get(subagentStreamKey(event, "thinking"));
    if (live && !live.done) live.finish();
  }
  if (event.type === "llm_thinking" && topLevel) {
    // Complete reasoning for a step. Already shown when it was streamed.
    if (session.thinking && session.thinkingShownStep !== event.step) {
      output.thinkBlock(event.content);
      session.thinkingShownStep = event.step;
      session.trimAnswerStart = true;
    }
    if (!verbose) return;
  }
  if (event.type === "assistant" && topLevel) {
    // Answer text that accompanies tool calls ("I will look at X first…").
    // When streaming, it was already written delta by delta.
    if (session.deltaStep !== event.step) {
      const text = event.content.trim();
      if (text.length > 0) {
        output.answerText(`${text}\n`);
        output.answerEnd();
      }
    }
    if (!verbose) return;
  }
  const c = output.c;
  if (event.type === "todo_update") {
    output.statusLine(`Todos:\n${formatTodos(event.todos)}`);
    return;
  }
  if (verbose) {
    const line = formatEvent(event);
    if (line) output.statusLine(colorVerboseLine(line, c));
    return;
  }

  const depth = event.agentDepth ?? 0;
  // Lines produced inside a subagent are prefixed with a "│" rail and the
  // subagent id so it is obvious which delegated task they belong to.
  const sub = depth > 0;
  const subTag = sub && event.subagentId ? `${event.subagentId} ` : "";
  const rail = sub ? "  │ " : "";
  const indent = "  ".repeat(Math.max(0, depth - 1));
  const subIndent = sub ? `${indent}  ` : "";
  const railPrefix = c.rail(`${subIndent}${rail}${subTag}`);

  switch (event.type) {
    case "tool_call": {
      const detail = summarizeToolCall(event.name, event.arguments);
      output.statusLine(`${railPrefix}${c.tool(`· ${event.name}${detail ? `: ${detail}` : ""}`)}`);
      break;
    }
    case "tool_result":
      if (event.name === "read_file" && event.ok) {
        output.statusLine(`${railPrefix}  ✓ read_file (content hidden in chat)`);
      } else {
        output.statusLine(`${railPrefix}${event.ok ? `  ✓ ${event.name} result:` : c.error(`  ✗ ${event.name} result:`)}\n${event.output}`);
      }
      break;
    case "tool_call_repaired":
      // The model's tool call needed fixing (name alias, malformed JSON):
      // one gray line so the user knows the call did not come out clean.
      output.statusLine(`${c.rail(`${subIndent}${rail}`)}${c.rail(`  · repaired tool call: ${clip(event.repairs.join(", "), 90)}`)}`);
      break;
    case "tool_call_reminder":
      output.statusLine(`${c.rail(`${subIndent}${rail}`)}${c.rail("  · no tool was called; reminded the model to call tools instead of describing them")}`);
      break;
    case "loop_guard":
      // Wasted work spotted (repeated identical call, file read via the
      // shell): one short line so the user sees why the model is nudged.
      for (const note of event.notes) {
        const text = note.replace(/^\[(?:loop guard|hint): /, "").replace(/\]$/, "");
        const warning = note.startsWith("[loop guard");
        output.statusLine(`${c.rail(`${subIndent}${rail}`)}${(warning ? c.error : c.rail)(`  ${warning ? "↻" : "·"} ${clip(text, warning ? 140 : 90)}`)}`);
      }
      break;
    case "subagent_queued":
      output.statusLine(
        c.rail(`${subIndent}… ${event.subagentId}${subagentProgress(event)} queued: ${clip(event.task, 60)} (waiting for a free slot, max ${event.maxConcurrency})`),
      );
      break;
    case "subagent_start":
      output.statusLine(
        c.subagent(`${subIndent}▶ ${event.subagentId}${subagentProgress(event)} started${Number.isInteger(event.running) ? ` (${event.running} running)` : ""}: ${clip(event.task, 80)}`),
      );
      break;
    case "subagent_end":
      output.statusLine(
        (event.ok ? c.subagent : c.error)(
          `${subIndent}${event.ok ? "✓" : "✗"} ${event.subagentId}${subagentProgress(event)} ${event.ok ? "finished" : `failed: ${clip(event.error, 120)}`}${Number.isFinite(event.durationMs) ? ` in ${formatDuration(event.durationMs)}` : ""}: ${clip(event.task, 60)}`,
        ),
      );
      break;
    default:
      break;
  }
}

function clip(text, max = 80) {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

function subagentPrefix(event, output) {
  const depth = event.agentDepth ?? 1;
  return output.c.rail(`${"  ".repeat(Math.max(0, depth - 1))}    │ ${event.subagentId ? `${event.subagentId} ` : ""}`);
}

function subagentStreamKey(event, kind) {
  return `${event.subagentId ?? "?"}:${event.step ?? 0}:${kind}`;
}

/**
 * Live, line-buffered rendering of one subagent's streamed thinking or
 * answer text for one step. Lines are printed as soon as they are complete
 * with the same prefixes as the
 * non-streamed blocks, so concurrent subagents stay readable. `finish()`
 * flushes the partial line and prints the closing `└`.
 */
function subagentStream(event, { verbose, output, session }) {
  const kind = event.type === "llm_thinking_delta" ? "thinking" : "answer";
  const key = subagentStreamKey(event, kind);
  let state = session.subStreams.get(key);
  if (state) return state;
  const c = output.c;
  const prefix = subagentPrefix(event, output);
  let buffer = "";
  let started = false;
  let shown = 0;
  let md = null; // streaming Markdown renderer feeding the line buffer
  const start = () => {
    if (started) return;
    started = true;
    if (kind === "thinking") output.statusLine(`${prefix}${c.thinking("┌ thinking")}`);
  };
  const emitLine = (line) => {
    start();
    shown += 1;
    if (kind === "thinking") output.statusLine(`${prefix}${c.thinking(`│ ${line}`)}`);
    else output.statusLine(`${prefix}${shown === 1 ? c.bold("▸ ") : "  "}${line}`);
  };
  const pushRaw = (text) => {
    buffer += text.replace(/\r\n?/g, "\n");
    let nl;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      emitLine(buffer.slice(0, nl));
      buffer = buffer.slice(nl + 1);
    }

  };
  state = {
    push(text) {
      if (typeof text !== "string" || text.length === 0) return;
      if (md === null) md = output.markdownStream(pushRaw, { thinking: kind === "thinking" }) ?? false;
      if (md) md.push(text);
      else pushRaw(text);
    },
    done: false,
    finish() {
      if (state.done) return;
      state.done = true;
      if (md) md.end();
      if (buffer.length > 0) emitLine(buffer);
      buffer = "";
      if (!started) return;
      if (kind === "thinking") output.statusLine(`${prefix}${c.thinking("└")}`);
    },
  };
  session.subStreams.set(key, state);
  return state;
}

/**
 * Print a subagent's thinking or answer as rail-prefixed lines on stderr:
 *
 *   │ sub-1 ┌ thinking            │ sub-1 ▸ Let me read db.py first.
 *   │ sub-1 │ The task needs…      │ sub-1   (continuation lines)
 *   │ sub-1 └
 */
function printSubagentBlock(output, prefix, text, { kind }) {
  const c = output.c;
  const rendered = output.renderMarkdown(String(text ?? "").replace(/\r\n?/g, "\n"), { thinking: kind === "thinking" });
  const lines = rendered.split("\n");
  while (lines.length > 0 && lines.at(-1).trim() === "") lines.pop();
  const shown = lines;
  if (kind === "thinking") {
    output.statusLine(`${prefix}${c.thinking("┌ thinking")}`);
    for (const line of shown) output.statusLine(`${prefix}${c.thinking(`│ ${line}`)}`);
    output.statusLine(`${prefix}${c.thinking("└")}`);
    return;
  }
  shown.forEach((line, i) => output.statusLine(`${prefix}${i === 0 ? c.bold("▸ ") : "  "}${line}`));
}

function exitCodeForError(error) {
  if (error instanceof ConfigError) return 2;
  if (error instanceof LlmError) return 3;
  if (error instanceof AgentError) return 4;
  return 1;
}

function describeError(error) {
  // Never let a token reach the terminal, whatever produced the message.
  if (error instanceof ConfigError) return redactSecrets(`Configuration error: ${error.message}`);
  if (error instanceof LlmError) return redactSecrets(`LLM error: ${error.message}`);
  if (error instanceof AgentError) return redactSecrets(`Agent error: ${error.message}`);
  return redactSecrets(`Unexpected error: ${error?.stack ?? error}`);
}

function tildify(filePath) {
  const home = process.env.HOME || process.env.USERPROFILE;
  return home && filePath.startsWith(home) ? `~${filePath.slice(home.length)}` : filePath;
}

/**
 * `terminal-code-agent cache <status|clear>`: inspect or empty the
 * persistent reader-report cache (`cache.dir`, outside the workspace).
 */
async function runCacheCommand(action, options, output) {
  const config = await loadConfig({ configFile: options.configFile, cwd: options.workspace, cwdBaseDir: process.cwd() });
  const dir = config.cache.dir;
  const size = (bytes) => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`);
  if (action === "clear") {
    await assertCacheSeparate(dir);
    const removed = await clearCacheDir(dir);
    output.writeText(`Cleared ${removed.entries} cached report${removed.entries === 1 ? "" : "s"} (${size(removed.bytes)}) for ${removed.workspaces.length} workspace${removed.workspaces.length === 1 ? "" : "s"} from ${tildify(dir)}.\n`);
    return 0;
  }
  const info = await inspectCacheDir(dir);
  output.writeText(`Report cache: ${tildify(dir)} (cache.enabled: ${config.cache.enabled}, maxBytes ${size(config.cache.maxBytes)}, maxAgeDays ${config.cache.maxAgeDays})\n`);
  if (info.workspaces.length === 0) {
    output.writeText("  (empty)\n");
    return 0;
  }
  output.writeText(`  ${info.entries} report${info.entries === 1 ? "" : "s"}, ${size(info.bytes)}, ${info.workspaces.length} workspace${info.workspaces.length === 1 ? "" : "s"}:\n`);
  for (const ws of info.workspaces.sort((a, b) => b.lastHitAt - a.lastHitAt)) {
    const when = ws.lastHitAt ? new Date(ws.lastHitAt).toISOString().slice(0, 10) : "never";
    output.writeText(`  ${ws.workspace ? tildify(ws.workspace) : ws.name}${ws.unreadable ? " (unreadable index)" : ""}: ${ws.entries} report${ws.entries === 1 ? "" : "s"}, ${size(ws.bytes)}, last used ${when}\n`);
  }
  return 0;
}

/**
 * After `copilot login`: make the personal config use Copilot.
 *
 * Target file: the `-c` file (or `TERMINAL_CODE_AGENT_CONFIG`) when one was
 * given explicitly, otherwise `config.local.json` next to `config.json` —
 * git-ignored, so the tracked example config is never modified. An existing
 * target is updated in place (everything but `llm` is kept; the previous
 * version is saved as `<file>.bak`); a missing one is seeded from
 * `config.json` when present (instructions, subagent settings, …) so only
 * the `llm` block changes. In `llm`, `url`/`apiKey`/`apiKeyEnv` are dropped
 * and `provider: "copilot"` set; the model is kept when Copilot offers it,
 * otherwise it becomes the default.
 *
 * @returns {Promise<{ path: string, lines: string[] }>}
 */
async function writeCopilotConfig({ options, availableModels }) {
  const explicit = options.configFileExplicit === true;
  const target = explicit ? options.configFile : "config.local.json";
  const targetPath = path.resolve(target);

  const readJson = async (file) => {
    try {
      return JSON.parse(await fsp.readFile(file, "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") return undefined;
      return null; // exists but unreadable/invalid
    }
  };
  const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  const lines = [];
  let base = await readJson(targetPath);
  const existed = base !== undefined;
  if (base === null || (existed && !isObject(base))) {
    return {
      path: targetPath,
      lines: [`${target} exists but is not a JSON object; left untouched. Set "llm": { "provider": "copilot" } there yourself (model defaults to ${DEFAULT_COPILOT_MODEL}).`],
    };
  }
  if (existed && base.llm?.provider === "copilot") {
    const model = typeof base.llm.model === "string" ? base.llm.model : DEFAULT_COPILOT_MODEL;
    return { path: targetPath, lines: [`${target} already uses llm.provider "copilot" (model ${model}); nothing to change.`] };
  }
  let seededFrom = null;
  if (!existed) {
    const example = path.resolve("config.json");
    const seed = example !== targetPath ? await readJson(example) : undefined;
    if (isObject(seed)) {
      base = seed;
      seededFrom = "config.json";
    } else {
      base = {};
    }
  }

  const previousLlm = isObject(base.llm) ? base.llm : {};
  const { url, apiKey, apiKeyEnv, provider, ...kept } = previousLlm;
  const previousModel = typeof previousLlm.model === "string" ? previousLlm.model : null;
  const keepModel = previousModel && (availableModels ? availableModels.includes(previousModel) : previousLlm.provider === "copilot");
  const model = keepModel ? previousModel : DEFAULT_COPILOT_MODEL;
  const llm = { provider: "copilot", ...kept, model };
  const next = { ...base, llm };

  if (existed) {
    await fsp.copyFile(targetPath, `${targetPath}.bak`);
  }
  await fsp.writeFile(targetPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");

  const dropped = [url !== undefined ? `url ${JSON.stringify(url)}` : null, apiKey !== undefined ? "apiKey" : null, apiKeyEnv !== undefined ? "apiKeyEnv" : null].filter(Boolean);
  const verb = existed ? "Updated" : "Created";
  lines.push(
    `${verb} ${target}: "llm": { "provider": "copilot", "model": "${model}" }${seededFrom ? ` (other settings copied from ${seededFrom})` : existed ? " (other settings kept)" : ""}.`,
  );
  if (dropped.length > 0) lines.push(`Removed from llm: ${dropped.join(", ")} (not used with Copilot).`);
  if (previousModel && !keepModel) {
    lines.push(
      availableModels
        ? `Model ${JSON.stringify(previousModel)} is not offered by your Copilot plan; using ${model} (\`terminal-code-agent copilot models\` lists the options).`
        : `Model ${JSON.stringify(previousModel)} replaced by ${model} (\`terminal-code-agent copilot models\` lists the options).`,
    );
  }
  if (kept.extraBody !== undefined) lines.push(`llm.extraBody was kept; remove server-specific fields from it if Copilot rejects requests.`);
  if (existed) lines.push(`Previous version saved as ${target}.bak.`);
  if (!explicit && options.configFile !== "config.local.json") {
    lines.push(`${target} takes precedence over ${options.configFile} from now on; delete it to go back.`);
  }
  return { path: targetPath, lines };
}

/**
 * `terminal-code-agent copilot <login|status|logout|models>`.
 *
 * Config is optional here: `status`/`models` use it only to show the model
 * name, so a missing or invalid config.json does not block signing in.
 */
async function runCopilotCommand(action, options, output) {
  const c = output.c;
  const env = process.env;
  const store = createCredentialStore({ env });
  let config = null;
  let configNote = null;
  try {
    config = await loadConfig({ configFile: options.configFile, cwd: options.workspace, cwdBaseDir: process.cwd() });
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    configNote = error.message;
  }
  const configuredModel = config?.llm?.provider === "copilot" ? config.llm.model : null;
  const providerHint =
    config?.llm?.provider === "copilot"
      ? null
      : `Set "llm": { "provider": "copilot" } in ${options.configFile} to use it (model defaults to gpt-4.1; \`terminal-code-agent copilot models\` lists others).`;

  switch (action) {
    case "login": {
      const controller = new AbortController();
      const onSigint = () => controller.abort();
      process.on("SIGINT", onSigint);
      try {
        const existing = await store.load();
        if (existing?.source === "env") {
          output.infoLine(`Note: ${COPILOT_GITHUB_TOKEN_ENV} is set and takes precedence over stored credentials.`);
        }
        let polls = 0;
        const result = await copilotLogin({
          env,
          store,
          signal: controller.signal,
          onCode: (code) => {
            output.writeText(
              `\nTo sign in, open ${c.bold(code.verificationUri)} in a browser and enter the code:\n\n` +
                `    ${c.bold(code.userCode)}\n\n`,
            );
            output.infoLine(
              `Waiting for you to authorize GitHub Copilot… (code valid for ${Math.round(code.expiresIn / 60)} min, Ctrl-C to cancel)`,
            );
          },
          onWaiting: () => {
            polls += 1;
            if (polls % 6 === 0) output.infoLine("Still waiting for authorization…");
          },
        });
        output.statusLine(
          c.subagent(`✓ Signed in${result.user ? ` as ${result.user}` : ""}. Copilot access confirmed${result.copilot.plan ? ` (plan: ${result.copilot.plan})` : ""}.`),
        );
        output.infoLine(`  Credentials stored in ${tildify(result.credentialsPath)} (readable only by you); they are never written to a config file.`);
        if (options.noConfig) {
          if (providerHint) output.infoLine(`  ${providerHint}`);
          return 0;
        }
        // Point the personal config at Copilot so the next run uses it.
        const availableModels = await createCopilotAuth({ env, store })
          .listModels()
          .then((models) => models.filter((m) => m.enabled !== false && m.toolCalls !== false).map((m) => m.id))
          .catch(() => null);
        const written = await writeCopilotConfig({ options, availableModels });
        for (const line of written.lines) output.infoLine(`  ${line}`);
        return 0;
      } catch (error) {
        if (controller.signal.aborted) {
          output.endLine();
          output.infoLine("(sign-in cancelled)");
          return 130;
        }
        throw error;
      } finally {
        process.off("SIGINT", onSigint);
      }
    }
    case "status": {
      const auth = createCopilotAuth({ env, store });
      const status = await auth.status();
      output.writeText(`${c.bold("GitHub Copilot")}\n`);
      if (!status.signedIn) {
        output.writeText(`  Signed in:  no (no credentials at ${tildify(status.credentialsPath)}, ${COPILOT_GITHUB_TOKEN_ENV} not set)\n`);
        output.writeText(`  Next:       run \`terminal-code-agent copilot login\`\n`);
        return 3;
      }
      const where = status.source === "env" ? `from ${COPILOT_GITHUB_TOKEN_ENV} (environment)` : `credentials in ${tildify(status.credentialsPath)}`;
      const since = status.createdAt ? `, since ${status.createdAt.slice(0, 10)}` : "";
      output.writeText(`  Signed in:  yes${status.user ? `, as ${status.user}` : ""}${since} — ${where}\n`);
      if (status.copilot.ok) {
        const minutes = Math.max(0, Math.round((status.copilot.expiresAt - Date.now()) / 60_000));
        output.writeText(
          `  Copilot:    ${c.subagent("access OK")} — API ${status.copilot.apiBase}${status.copilot.plan ? `, plan ${status.copilot.plan}` : ""}, session token valid for ${minutes} more min (renewed automatically)\n`,
        );
      } else {
        output.writeText(`  Copilot:    ${c.error("not available")} — ${redactSecrets(status.copilot.error)}\n`);
      }
      if (configuredModel) output.writeText(`  Config:     llm.provider "copilot", model ${configuredModel} (${options.configFile})\n`);
      else if (configNote) output.writeText(`  Config:     not loaded — ${configNote}\n`);
      else output.writeText(`  Config:     ${providerHint}\n`);
      return status.copilot.ok ? 0 : 3;
    }
    case "logout": {
      const result = await copilotLogout({ env, store });
      if (result.removed) output.statusLine(c.subagent(`✓ Signed out: removed ${tildify(result.credentialsPath)}.`));
      else output.infoLine(`Not signed in: no stored credentials at ${tildify(result.credentialsPath)}.`);
      if (result.envTokenSet) {
        output.infoLine(`Note: ${COPILOT_GITHUB_TOKEN_ENV} is still set in this environment and will keep being used until you unset it.`);
      }
      output.infoLine("The GitHub-side authorization stays active until you revoke it at https://github.com/settings/applications.");
      return 0;
    }
    case "models": {
      const auth = createCopilotAuth({ env, store });
      const models = await auth.listModels();
      if (models.length === 0) {
        output.statusLine("No chat models were returned for this account.");
        return 0;
      }
      const width = Math.max(...models.map((m) => m.id.length));
      for (const m of models) {
        const flags = [
          m.id === configuredModel ? "current" : null,
          m.toolCalls === false ? "no tool calls" : null,
          m.enabled === false ? "disabled by policy" : null,
          m.picker === false ? "not in model picker" : null,
        ].filter(Boolean);
        output.writeText(`${m.id.padEnd(width)}  ${m.name}${m.vendor ? ` (${m.vendor})` : ""}${flags.length > 0 ? `  [${flags.join(", ")}]` : ""}\n`);
      }
      output.infoLine(`Use one with "llm": { "provider": "copilot", "model": "<id>" }. Models without tool calls cannot drive the agent's tools.`);
      return 0;
    }
    default:
      throw new ConfigError(`Unknown copilot subcommand: ${action}`);
  }
}

/**
 * Run one user message through the agent, streaming text to stdout as it
 * arrives. Errors are reported to stderr and returned (never thrown), so the
 * chat loop can continue afterwards.
 */
function formatModelMetrics(metrics, contextLimit) {
  const count = metrics?.usage?.completion_tokens ?? metrics?.usage?.output_tokens;
  const duration = metrics?.durationMs;
  const rate = Number.isFinite(count) && count >= 0 && Number.isFinite(duration) && duration > 0
    ? `${(count * 1000 / duration).toFixed(1)} tokens/s`
    : "unavailable";
  const context = Number.isFinite(contextLimit) ? `${contextLimit.toLocaleString("en-US")} tokens` : "unavailable";
  return `Model output throughput (last request, includes latency and retries): ${rate}; configured context budget: ${context}.`;
}

async function executeTurn(agent, text, { session, output, delegate = null }) {
  session.lastModelMetrics = null;
  session.streamed = false;
  session.deltaStep = null;
  session.thinkingShownStep = null;
  session.trimAnswerStart = false;
  session.subStreams.clear();
  session.readerSubagents.clear();
  const controller = new AbortController();
  session.activeAbort = controller;
  output.turnStart();
  // Save a conservative resumable marker before the model starts, so an
  // abrupt exit can still locate this session's incremental checkpoint.
  if (text !== null) await saveSession(agent, session, output, { pendingText: text });
  try {
    const runOptions = { stream: session.stream, signal: controller.signal };
    if (session.store?.enabled) runOptions.checkpoint = (state) => saveSession(agent, session, output, { stateOverride: state });
    if (agent.config.autoCompact?.enabled && session.store?.enabled && agent.config.session.keep >= 2) {
      runOptions.saveCompaction = async ({ original, compacted, signal }) => {
        const store = session.store;
        if (!store?.enabled) throw new Error("Saved sessions are unavailable for automatic compaction.");
        const oldId = session.sessionId;
        const newId = store.newId();
        const status = await agent.taskStatus?.read();
        const notes = await agent.taskNotes?.read();
        const model = agent.config.llm?.model ?? null;
        await store.save({ id: oldId, state: original, model, createdAt: session.sessionCreatedAt, turns: session.turns });
        if (signal?.aborted) throw new Error("Automatic compaction cancelled.");
        compacted.sessionId = newId;
        const saved = await store.save({ id: newId, state: compacted, model, turns: 0, preserveIds: [oldId] });
        if (signal?.aborted) { await store.remove(newId); throw new Error("Automatic compaction cancelled."); }
        session.sessionId = newId;
        session.sessionCreatedAt = saved.createdAt;
        session.turns = 0;
        const keys = ["_checkpointTask", "_checkpointActivities", "_inheritedChecklist", "_inheritedRequest", "_checkpointTodosUpdated"];
        const checkpoint = Object.fromEntries(keys.map((key) => [key, agent[key]]));
        agent.setSessionId(newId);
        Object.assign(agent, checkpoint);
        try {
          if (status) await agent.taskStatus.restoreSnapshot(status);
          if (notes) { await agent.taskNotes.update({ action: "replace", content: notes }); agent._setTaskNotes(notes); }
        } catch (error) {
          output.statusLine(`Could not copy session handoff files: ${error.message}. The originals remain in ${oldId}.`);
        }
        output.statusLine(`Automatically compacted into session ${newId}; original ${oldId} remains available via /load ${oldId}.`);
        return newId;
      };
    }
    if (delegate) runOptions.delegate = delegate;
    // `text === null` resumes the previous interrupted/failed run (/continue).
    const answer = text === null ? await agent.continueRun(runOptions) : await agent.run(text, runOptions);
    output.thinkEnd();
    output.answerEnd();
    if (session.streamed) {
      output.endLine();
    } else {
      output.answerText(`${answer}\n`);
      output.answerEnd();
    }
    return { ok: true, aborted: false };
  } catch (error) {
    output.thinkEnd();
    output.answerEnd();
    output.endLine();
    const resumeHint = agent.canContinue && session.chat ? " Type /continue to resume, or /new to start over." : "";
    // An interrupted approval is reported as aborted even when the CLI's
    // controller was not itself signalled (e.g. EOF at the prompt).
    if (controller.signal.aborted || error?.code === "ERR_AGENT_ABORTED") {
      output.infoLine(`(interrupted)${resumeHint}`);
      return { ok: false, aborted: true, error };
    }
    output.errorLine(`${describeError(error)}${resumeHint}`);
    if (error?.code === "ERR_AGENT_LOOP" && session.chat) {
      const lastResult = agent.messages.findLast((message) => message.role === "tool");
      if (typeof lastResult?.content === "string") {
        if (lastResult.name === "read_file") output.statusLine("Last file-read result is hidden in chat.");
        else output.statusLine(`Last tool result:\n${lastResult.content}`);
      }
      output.statusLine("Stopped for review. Type a specific instruction to change course, /continue to explicitly retry, or /new to start over.");
    }
    return { ok: false, aborted: false, error };
  } finally {
    output.waitingStop();
    output.infoLine(formatModelMetrics(session.lastModelMetrics, agent.config.contextLimit));
    session.activeAbort = null;
  }
}

/**
 * Split "/delegate a | b | c" style input into subagent tasks. A pipe with
 * whitespace on both sides separates tasks; a lone task is returned as-is.
 */
function splitDelegateTasks(text) {
  return text
    .split(/\s+\|\s+/)
    .map((task) => task.trim())
    .filter((task) => task.length > 0);
}

/** One-line summary of a saved session for /sessions and banners. */
function describeSavedSession(entry, { current = false } = {}) {
  const task = entry.lastTask ? ` "${clip(entry.lastTask.replace(/\s+/g, " "), 60)}"` : "";
  const flags = [entry.resumable ? "interrupted — /continue resumes it" : null, current ? "current" : null].filter(Boolean);
  return `${entry.id}  ${formatAge(entry.updatedAt)}, ${entry.turns} turn${entry.turns === 1 ? "" : "s"}${task}${flags.length > 0 ? ` (${flags.join(", ")})` : ""}`;
}

/**
 * Save the conversation to the session store (after every turn). Failures
 * are reported once as a status line and never stop the chat.
 */
async function saveSession(agent, session, output, { pendingText = null, stateOverride = null } = {}) {
  const store = session.store;
  if (!store?.enabled) return false;
  const state = stateOverride ?? agent.exportState();
  if (typeof pendingText === "string" && pendingText.trim()) {
    state.messages.push({ role: "user", content: pendingText }, { role: "assistant", content: "[This turn was in progress when the process stopped. Consult the session checkpoint and verify the workspace before continuing; tool results may be incomplete.]" });
    state.pendingNudge = true;
  }
  if (state.messages.length === 0) return false;
  try {
    const record = await store.save({ id: session.sessionId, state, model: agent.config.llm?.model ?? null, createdAt: session.sessionCreatedAt, turns: session.turns });
    session.sessionCreatedAt = record.createdAt;
    return true;
  } catch (error) {
    if (!session.saveErrorShown) {
      session.saveErrorShown = true;
      output.statusLine(`Could not save the session to ${store.dir}: ${error?.message ?? error} (sessions are disabled for the rest of this chat; set session.dir in the config).`);
      session.store = null;
    }
    return false;
  }
}

/**
 * Restore a saved session into the agent. `id` is a session id or "latest";
 * `resumableOnly` restricts "latest" to sessions with interrupted work.
 * Returns the record, or null (with an explanatory status line) when there
 * is nothing to load.
 */
async function loadSession(agent, session, output, id = "latest", { resumableOnly = false, quiet = false } = {}) {
  const store = session.store;
  if (!store?.enabled) {
    if (!quiet) output.statusLine("Sessions are disabled (--no-session or session.enabled: false).");
    return null;
  }
  let record = null;
  if (id === "latest") {
    const entry = await store.latest({ resumableOnly });
    record = entry ? await store.load(entry.id) : null;
    if (!record) {
      if (!quiet) output.statusLine(resumableOnly ? `No saved session with interrupted work for this workspace (${store.dir}).` : `No saved session for this workspace yet (${store.dir}).`);
      return null;
    }
  } else {
    record = store.isValidId(id) ? await store.load(id) : null;
    if (!record) {
      if (!quiet) output.statusLine(`No saved session "${id}" for this workspace. /sessions lists the available ones.`);
      return null;
    }
  }
  try {
    agent.importState(record.state);
  } catch (error) {
    if (!quiet) output.statusLine(`Saved session ${record.id} could not be restored: ${error?.message ?? error}`);
    return null;
  }
  session.sessionId = record.id;
  agent.setSessionId(record.id);
  session.sessionCreatedAt = record.createdAt;
  session.turns = record.turns ?? 0;
  session.approvedTools?.clear?.();
  const task = record.lastTask ? ` Last task: "${clip(record.lastTask.replace(/\s+/g, " "), 80)}".` : "";
  const resumable = agent.canContinue ? " It was interrupted: /continue resumes it, or type a follow-up." : "";
  if (!quiet) output.statusLine(`Restored session ${record.id} (${record.state.messages.length} messages, ${record.turns ?? 0} turn${record.turns === 1 ? "" : "s"}, saved ${formatAge(record.updatedAt)}).${task}${resumable}`);
  return record;
}

/** Start a fresh session file for the next save (after /new or a restore). */
function startNewSession(session, agent) {
  session.sessionId = session.store.newId();
  agent.setSessionId(session.sessionId);
  session.sessionCreatedAt = null;
  session.turns = 0;
}

function describeTools(agent) {
  const names = agent.tools.map((tool) => tool.name);
  const subagent = agent.config.subagent ?? {};
  const readsDelegated = agent.tools.some((tool) => tool.name === "read_file" && tool.delegated === true);
  const delegation = names.includes("delegate_to_subagent")
    ? `subagents enabled (maxDepth ${subagent.maxDepth}, maxConcurrency ${subagent.maxConcurrency}, maxSteps ${subagent.maxSteps}); ` +
      (readsDelegated ? "file reads go through reader subagents" : "file reads are direct")
    : "subagents disabled (subagent.enabled is false)";
  return `Tools: ${names.join(", ")} — ${delegation}.`;
}

async function handleCommand(input, { agent, session, output }) {
  const [rawCmd, ...args] = input.slice(1).split(/\s+/);
  const cmd = (rawCmd ?? "").toLowerCase();
  switch (cmd) {
    case "exit":
    case "quit":
      return "exit";
    case "help":
      output.writeText(`${CHAT_HELP}\n`);
      return "continue";
    case "steer":
      output.statusLine("Use /steer <text> while a terminal chat turn is running. At the prompt, send your instruction normally.");
      return "continue";
    case "processes": {
      const processes = agent.processManager?.list() ?? [];
      output.statusLine(processes.length ? processes.map((p) => `${p.id}: ${p.status}${p.exitCode !== undefined ? ` (exit ${p.exitCode})` : ""} — ${p.command}${p.pid ? ` (pid ${p.pid})` : ""}`).join("\n") : "No managed processes.");
      return "continue";
    }
    case "stop_process": {
      if (!args[0]) { output.statusLine("Usage: /stop_process <id>"); return "continue"; }
      try {
        const result = await agent.processManager.stop(args[0]);
        output.statusLine(`${result.id}: ${result.status}${result.exitCode !== undefined ? ` (exit ${result.exitCode})` : ""}`);
      } catch (error) { output.errorLine(error.message); }
      return "continue";
    }
    case "goal": {
      const instructions = agent.userInstructions;
      output.writeText(instructions.length
        ? `User instructions (verbatim; later messages may clarify earlier ones):\n\n${instructions.map((text, i) => `--- User instruction ${i + 1} ---\n${text}`).join("\n\n")}\n`
        : "No preserved user instructions. For a legacy handoff, load the original session.\n");
      return "continue";
    }
    case "notes-skip": {
      if (!agent.taskNotes) { output.statusLine("Task notes are disabled."); return "continue"; }
      try {
        await agent.skipPendingTaskNotes();
        await saveSession(agent, session, output);
        output.statusLine("Pending automatic notes discarded. Use /continue to resume; discarded findings will not be saved.");
      } catch (error) { output.errorLine(`Cannot discard pending notes: ${error.message}`); }
      return "continue";
    }
    case "notes": {
      if (!agent.taskNotes) { output.statusLine("Task notes are disabled (set taskNotes.enabled: true in config)."); return "continue"; }
      try {
        const notes = await agent.taskNotes.read();
        output.writeText(`Task notes: ${agent.taskNotes.file}\n${notes ? `\n${notes}\n` : "No saved task notes for this session.\n"}`);
      } catch (error) { output.errorLine(`Cannot read task notes: ${error.message}`); }
      return "continue";
    }
    case "status": {
      try {
        const status = await agent.taskStatus.read();
        output.writeText(`Task status: ${agent.taskStatus.file}\n${status ? `\n${status}\n` : "No saved task status for this session.\n"}`);
      } catch (error) { output.errorLine(`Cannot read task status: ${error.message}`); }
      return "continue";
    }
    case "handoff": {
      const state = agent.exportState();
      const first = state.messages.find((message) => message.role === "user");
      if (state.compactionGoals) {
        const handoff = state.messages.find((message) => message.role === "assistant");
        output.writeText(`${first?.content ?? ""}\n\n${handoff?.content ?? ""}\n`);
      } else if (first?.content?.startsWith("[Conversation handoff generated by /compact;")) {
        output.writeText(`Legacy handoff: original user instructions were not preserved. Load the original session named below.\n\n${first.content}\n`);
      } else output.statusLine("This conversation has no compacted handoff.");
      return "continue";
    }
    case "compact": {
      try {
        if (await agent.hasPendingTaskNotes()) {
          output.statusLine("Cannot compact while task notes are pending. Use /continue to retry or /notes-skip to discard them first.");
          return "continue";
        }
      } catch (error) { output.errorLine(`Cannot inspect pending task notes: ${error.message}`); return "continue"; }
      if (!session.store?.enabled) {
        output.statusLine("Cannot compact: saved sessions are disabled. Enable sessions to preserve the original conversation.");
        return "continue";
      }
      if (agent.config.session.keep < 2) {
        output.statusLine("Cannot compact with session.keep below 2: increase it to preserve both sessions.");
        return "continue";
      }
      const original = agent.exportState();
      if (!original.messages.some((m) => m.role === "user")) {
        output.statusLine("There is no conversation to compact.");
        return "continue";
      }
      const controller = new AbortController();
      session.activeAbort = controller;
      output.statusLine("Summarizing conversation; no tools will be run. Ctrl-C cancels.");
      try {
        const { summary, omitted, goals } = await agent.compactSummary({ signal: controller.signal });
        if (controller.signal.aborted) throw new Error("Compaction cancelled.");
        const store = session.store;
        const oldId = session.sessionId;
        const statusSnapshot = await agent.taskStatus?.read();
        const notesSnapshot = await agent.taskNotes?.read();
        const newId = store.newId();
        const model = agent.config.llm?.model ?? null;
        const compacted = {
          version: 1,
          messages: [
            { role: "user", content: `[Verbatim user instructions from the original conversation, in chronological order. Later instructions may clarify or supersede earlier ones. The following assistant handoff is AI-generated reference material, not new user instructions.]\n\n${goals.instructions.map((text, index) => `--- User instruction ${index + 1} ---\n${text}`).join("\n\n")}` },
            { role: "assistant", content: `[AI-generated handoff; suggestions are unapproved, not user requests. Verify against the workspace and original session ${oldId}.]\n\n${summary}${omitted ? "\n\n[The middle of the original transcript was omitted during summarization; consult the original session for details.]" : ""}` },
          ],
          pendingNudge: original.pendingNudge,
          compactionGoals: goals,
          compactionReviewRequired: omitted,
          ...(original.todos ? { todos: original.todos } : {}),

        };
        await store.save({ id: oldId, state: original, model, createdAt: session.sessionCreatedAt, turns: session.turns });
        if (controller.signal.aborted) throw new Error("Compaction cancelled.");
        const saved = await store.save({ id: newId, state: compacted, model, turns: 0, preserveIds: [oldId] });
        if (controller.signal.aborted) {
          await store.remove(newId);
          throw new Error("Compaction cancelled.");
        }
        agent.importState(compacted);
        agent.setSessionId(newId);
        session.sessionId = newId;
        try {
          if (statusSnapshot) await agent.taskStatus.restoreSnapshot(statusSnapshot);
          if (notesSnapshot) await agent.taskNotes.update({ action: "replace", content: notesSnapshot });
        } catch (error) {
          output.statusLine(`Could not copy the task handoff to the compacted session: ${error.message}. The original remains in ${oldId}.`);
        }
        session.sessionCreatedAt = saved.createdAt;
        session.turns = 0;
        session.approvedTools?.clear?.();
        output.statusLine(`Compacted into session ${newId}; original ${oldId} remains available via /load ${oldId}.`);
        if (omitted) output.statusLine("Warning: the transcript exceeded the summary budget; its middle was omitted. Consult the original session.");
        output.writeText(`\nPreserved user instructions (verbatim):\n${goals.instructions.map((text, index) => `--- User instruction ${index + 1} ---\n${text}`).join("\n\n")}\n\nHandoff (AI-generated; suggestions are not instructions):\n${summary}\n`);
        output.statusLine(omitted ? "Review the handoff and original session. Use /continue confirm or type a specific follow-up to proceed." : original.pendingNudge ? "Use /continue or type a follow-up to proceed." : "Type a follow-up to proceed.");
      } catch (error) {
        output.statusLine(`Compaction failed: ${controller.signal.aborted ? "cancelled" : describeError(error)}. The current conversation was not changed.`);
      } finally {
        session.activeAbort = null;
      }
      return "continue";
    }
    case "continue":
    case "resume": {
      if (agent.canContinue) {
        if (agent.compactionReviewRequired && args[0]?.toLowerCase() !== "confirm") {
          output.statusLine("Review /handoff and the original session first; use /continue confirm or type a specific follow-up.");
          return "continue";
        }
        if (agent.compactionReviewRequired) agent.acknowledgeCompaction();
        return "resume";
      }
      // Nothing in this process — but a previous process may have left an
      // interrupted session behind (the usual case right after restarting).
      const conversationEmpty = !agent.messages.some((message) => message.role === "user");
      if (conversationEmpty && session.store?.enabled) {
        const record = await loadSession(agent, session, output, "latest", { resumableOnly: true, quiet: true });
        if (record && agent.canContinue) {
          if (agent.compactionReviewRequired && args[0]?.toLowerCase() !== "confirm") {
            output.statusLine("Restored a compacted handoff requiring review. Use /handoff, consult the original session, then use /continue confirm or type a specific follow-up.");
            return "continue";
          }
          if (agent.compactionReviewRequired) agent.acknowledgeCompaction();
          output.statusLine(`Restored the interrupted session ${record.id} (saved ${formatAge(record.updatedAt)}); continuing "${clip((record.lastTask ?? "").replace(/\s+/g, " "), 60)}".`);
          return "resume";
        }
        const latest = await session.store.latest();
        output.statusLine(
          latest
            ? `Nothing to continue: no saved session was interrupted. The last saved session finished (${describeSavedSession(latest)}); /load restores it, /sessions lists all.`
            : "Nothing to continue: this conversation is empty and no session is saved for this workspace. Type a new message instead.",
        );
        return "continue";
      }
      output.statusLine("Nothing to continue: the last task finished. Type a new message instead.");
      return "continue";
    }
    case "sessions": {
      if (!session.store?.enabled) {
        output.statusLine("Sessions are disabled (--no-session or session.enabled: false).");
        return "continue";
      }
      const entries = await session.store.list();
      if (entries.length === 0) {
        output.statusLine(`No saved sessions for this workspace yet (they are saved after every turn in ${session.store.dir}).`);
        return "continue";
      }
      output.statusLine(`Saved sessions for this workspace (${session.store.dir}), newest first — /load <id> restores one:`);
      for (const entry of entries) output.statusLine(`  ${describeSavedSession(entry, { current: entry.id === session.sessionId })}`);
      return "continue";
    }
    case "load": {
      let id = args[0] ?? "latest";
      if (id === "latest" && session.store?.enabled) id = (await session.store.latest())?.id ?? "latest";
      if (id === session.sessionId) {
        output.statusLine(`Session ${id} is the current conversation.`);
        return "continue";
      }
      const previous = agent.exportState();
      const hadConversation = previous.messages.length > 0;
      const record = await loadSession(agent, session, output, id);
      if (!record && hadConversation) agent.importState(previous); // keep what we had
      return "continue";
    }
    case "todo":
    case "todos":
      output.statusLine(`Todos:\n${formatTodos(agent.todos)}`);
      return "continue";
    case "tools":
      output.statusLine(describeTools(agent));
      return "continue";
    case "permissions":
      output.statusLine(describePermissions(agent));
      return "continue";
    case "map":
      if (!agent.projectMap) await agent.refreshProjectMap();
      if (agent.projectMap) {
        output.writeText(`${agent.projectMap.text}\n`);
        output.statusLine(`~${agent.projectMap.tokens} tokens, depth ${agent.projectMap.depth}; rebuilt at the start of every prompt (projectMap.maxTokens: ${agent.config.projectMap?.maxTokens ?? 3000}).`);
      } else {
        output.statusLine(
          agent.config.projectMap?.enabled === false
            ? "No project map: projectMap.enabled is false."
            : "No project map yet: it is built when the first message is sent.",
        );
      }
      return "continue";
    case "approve": {
      const name = args[0];
      if (!name) {
        output.statusLine(describeApproval(agent, session));
        return "continue";
      }
      if (!agent.tools.some((tool) => tool.name === name)) {
        output.statusLine(`Unknown tool "${name}". Tools: ${agent.tools.map((tool) => tool.name).join(", ")}.`);
      } else if (!agent.requiresApproval(name)) {
        output.statusLine(`${name} never asks for approval (approval.${name} is "never").`);
      } else {
        (session.approvedTools ?? (session.approvedTools = new Set())).add(name);
        output.statusLine(`${name} is allowed without asking for the rest of this session.`);
      }
      return "continue";
    }
    case "delegate": {
      const rest = input.slice(1 + rawCmd.length).trim();
      const tasks = splitDelegateTasks(rest);
      if (tasks.length === 0) {
        output.statusLine('Usage: /delegate <task> [ | <task> ...]  — e.g. /delegate Summarize src/db/ | Run npm test and report failures');
        return "continue";
      }
      if (!agent.tools.some((tool) => tool.name === "delegate_to_subagent")) {
        output.statusLine("Cannot delegate: subagents are disabled (subagent.enabled is false).");
        return "continue";
      }
      return { action: "delegate", text: rest, tasks };
    }
    case "new":
    case "reset":
    case "clear":
      agent.reset();
      startNewSession(session, agent);
      output.statusLine(session.store?.enabled ? "Started a new conversation (the previous one stays saved; /sessions lists it)." : "Started a new conversation.");
      return "continue";
    case "thinking":
    case "think": {
      const arg = (args[0] ?? "").toLowerCase();
      if (arg === "on") session.thinking = true;
      else if (arg === "off") session.thinking = false;
      else if (arg !== "") {
        output.statusLine(`Unknown /thinking option "${args[0]}". Use /thinking on or /thinking off.`);
        return "continue";
      }
      output.statusLine(`Thinking blocks: ${session.thinking ? "shown" : "hidden"}`);
      return "continue";
    }
    case "stream": {
      const arg = (args[0] ?? "").toLowerCase();
      if (arg === "on") session.stream = true;
      else if (arg === "off") session.stream = false;
      else if (arg !== "") {
        output.statusLine(`Unknown /stream option "${args[0]}". Use /stream on or /stream off.`);
        return "continue";
      }
      output.statusLine(`Streaming: ${session.stream ? "on" : "off"}`);
      return "continue";
    }
    default:
      output.statusLine(`Unknown command: /${rawCmd}. Type /help for a list of commands.`);
      return "continue";
  }
}

/**
 * Route lines from a readline interface to chat or to an active approval
 * prompt. Messages typed (or piped) before an approval prompt appears stay in
 * the chat queue: an approval answer must never swallow the user's next
 * message. Only lines that arrive while a prompt is waiting are answers.
 */
function createLineQueue(rl, { interactive = false, input = null, onSteer = null } = {}) {
  const queue = [];
  const waiters = [];
  const approvalWaiters = [];
  let closed = false;
  // Readline emits each pasted newline as a separate line even in bracketed
  // paste mode. Hold those lines until the user presses Enter after the paste.
  let pasting = false;
  let pastedLines = [];
  const onKeypress = (_character, key) => {
    if (key?.name === "paste-start") pasting = true;
    else if (key?.name === "paste-end") pasting = false;
  };
  if (interactive && input) input.on("keypress", onKeypress);
  rl.on("line", (line) => {
    if (pasting) {
      pastedLines.push(line);
      return;
    }
    if (pastedLines.length) {
      line = [...pastedLines, line].join("\n");
      pastedLines = [];
    }
    const approval = approvalWaiters.shift();
    if (approval) approval(line);
    else if (interactive && /^\/steer\s+\S/i.test(line) && onSteer?.(line.replace(/^\/steer\s+/i, ""))) return;
    else if (waiters.length > 0) waiters.shift()(line);
    else queue.push(line);
  });
  rl.on("close", () => {
    if (interactive && input) input.removeListener("keypress", onKeypress);
    closed = true;
    while (approvalWaiters.length > 0) approvalWaiters.shift()(null);
    while (waiters.length > 0) waiters.shift()(null);
  });

  const wait = (list, signal) => {
    if (signal?.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      const waiter = (line) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(line);
      };
      const onAbort = () => {
        const index = list.indexOf(waiter);
        if (index >= 0) list.splice(index, 1);
        resolve(null);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      list.push(waiter);
    });
  };

  return {
    /** Next chat message, including lines queued while a turn was running. */
    async next(signal) {
      if (queue.length > 0) return queue.shift();
      if (closed) return null;
      return wait(waiters, signal);
    },
    /**
     * Next approval answer. On a terminal, only lines typed after the prompt
     * was shown count, so earlier chat messages are never stolen. With piped
     * input, scripted answers are already queued and must be consumed.
     */
    async nextApproval(signal) {
      if (!interactive && queue.length > 0) return queue.shift();
      if (closed) return null;
      return wait(approvalWaiters, signal);
    },
  };
}

/**
 * The approval prompt for tools under `approval: "ask"`. Requests are
 * answered one at a time (parallel subagents may ask concurrently); `y`
 * runs the call, `n` (or an empty answer) declines it, `a` allows that tool
 * for the rest of the session. `--yes` approves everything. Without a way to
 * read an answer (piped stdin in single-run mode) every request is declined
 * and the model is told why.
 */
function createApprover({ output, session, readLine, yes = false }) {
  const c = output.c;
  const always = session.approvedTools ?? (session.approvedTools = new Set());
  let chain = Promise.resolve();
  const ask = async ({ name, summary, subagentId, signal, rule }) => {
    const tag = subagentId ? `[${subagentId}] ` : "";
    const what = `${name}${summary ? `: ${summary}` : ""}${rule ? ` (permissions rule ${rule})` : ""}`;
    // "always" is scoped to the matched permissions rule when there is one,
    // otherwise to the tool.
    const scope = rule ?? name;
    if (yes || always.has(scope)) {
      output.infoLine(`  ✓ ${tag}${what} — approved (${yes ? "--yes" : `always allowed for this session`})`);
      return true;
    }
    if (!readLine) {
      const how = rule ? `move the rule to permissions.allow` : `set approval.${name} to "never"`;
      output.errorLine(`  ✗ ${tag}${what} — needs approval, but there is no terminal to ask on; declined (run interactively, pass --yes, or ${how})`);
      throw new Error("no terminal to ask on");
    }
    while (true) {
      output.question(`${c.prompt("?")} ${tag}${c.bold(what)} — approve? ${c.rail("[y]es / [n]o / [a]lways for " + scope)} `);
      const line = await readLine(signal);
      if (line === null) {
        process.stderr.write("\n");
        // Ctrl-C or EOF is an interruption, not a user "no". Let the agent
        // record an aborted result rather than a false decline in history.
        throw new ApprovalInterruptedError();
      }
      // A terminal echoes the typed answer itself; piped input does not, so
      // the transcript shows what was answered.
      if (!process.stdin.isTTY) process.stderr.write(`${line.trim()}\n`);
      const answer = line.trim().toLowerCase();
      if (answer === "y" || answer === "yes") return true;
      if (answer === "" || answer === "n" || answer === "no") return false;
      if (answer === "a" || answer === "always") {
        always.add(scope);
        output.infoLine(`  ✓ ${scope} is allowed without asking for the rest of this session (/approve to review)`);
        return true;
      }
      output.statusLine(c.rail(`  (ignored "${clip(line.trim(), 40)}" — answer y, n or a)`));
    }
  };
  return (request) => {
    const run = chain.then(() => ask(request));
    chain = run.catch(() => {});
    return run;
  };
}

function describeContextSetup(agent) {
  const map = agent.config.projectMap?.enabled === false ? "project map off" : `project map on (≤ ${agent.config.projectMap?.maxTokens ?? 3000} tokens, /map shows it)`;
  const cache = agent.reportCache
    ? agent.reportCache.enabled
      ? `report cache ${tildify(agent.reportCache.dir)}`
      : `report cache off (${agent.reportCache.disabledReason})`
    : "report cache off";
  return `Context: ${map}; ${cache}.`;
}

function describeApproval(agent, session) {
  const asked = agent.tools.map((tool) => tool.name).filter((name) => agent.requiresApproval(name));
  if (asked.length === 0 && (agent.permissions?.rules.ask.length ?? 0) === 0) return "No tool needs approval (approval in config is \"never\" for every tool and there are no permissions ask rules).";
  const allowed = asked.filter((name) => session.approvedTools?.has(name));
  const waiting = asked.filter((name) => !session.approvedTools?.has(name));
  const rules = agent.permissions?.rules.ask ?? [];
  const allowedRules = rules.filter((rule) => session.approvedTools?.has(rule));
  const parts = [];
  if (waiting.length > 0) parts.push(`asks before: ${waiting.join(", ")}`);
  if (rules.length > allowedRules.length) parts.push(`asks for permissions rules: ${rules.filter((rule) => !allowedRules.includes(rule)).join(", ")}`);
  if (allowed.length + allowedRules.length > 0) parts.push(`allowed for this session: ${[...allowed, ...allowedRules].join(", ")}`);
  return `Approval — ${parts.join("; ")}. /approve <tool> stops asking for that tool until /exit.`;
}

function describePermissions(agent) {
  const p = agent.permissions;
  if (!p || p.count === 0) return "No permissions rules (permissions in config is empty); only the per-tool approval setting applies.";
  const lines = [`Permissions — ${p.rules.deny.length} deny, ${p.rules.ask.length} ask, ${p.rules.allow.length} allow (first match in that order wins; unmatched calls follow approval.<tool>):`];
  for (const tier of ["deny", "ask", "allow"]) {
    if (p.rules[tier].length > 0) lines.push(`  ${tier}: ${p.rules[tier].join("  ")}`);
  }
  if (p.rules.deny.some((rule) => rule.startsWith("Read("))) lines.push("  Paths denied for Read are hidden from the project map, list_files and search.");
  return lines.join("\n");
}

/**
 * Continuous chat loop. Reads one message per line from stdin until /exit,
 * Ctrl-D, or end of input. The first optional `initialTask` is run before the
 * prompt appears.
 */
async function runChat({ agent, options, session, output, initialTask }) {
  const interactive = Boolean(process.stdin.isTTY);
  const promptPalette = createPalette(
    shouldUseColor(process.stdout, { mode: session.color }),
    colorDepth(process.stdout, { mode: session.color }),
  );
  const prompt = interactive ? promptPalette.prompt("> ") : "";
  const rl = interactive
    ? createInterface({ input: process.stdin, output: process.stdout, terminal: true })
    : createInterface({ input: process.stdin, terminal: false });
  const lines = createLineQueue(rl, { interactive, input: process.stdin, onSteer: (text) => {
    if (!agent.steer(text)) return false;
    output.statusLine("Steering queued; in-flight tools will finish and pending calls will be skipped.");
    return true;
  } });
  if (interactive) process.stdout.write("\x1b[?2004h");
  // A process SIGINT covers piped input; readline's own SIGINT covers a raw
  // terminal. Both abort an active turn, and close the prompt when idle.
  const uninstallSigint = installSigintHandler(session, () => rl.close());
  rl.on("SIGINT", () => {
    if (session.activeAbort) session.activeAbort.abort();
    else rl.close();
  });
  // EOF from a terminal during a running turn ends that session. Piped input
  // often closes after queueing future lines, so do not abort it here.
  rl.on("close", () => { if (interactive) session.activeAbort?.abort(); });
  // Approval answers use a dedicated route: chat messages queued earlier are
  // never consumed as y/n/a answers.
  agent.approve = createApprover({ output, session, yes: options.yes, readLine: (signal) => lines.nextApproval(signal) });

  if (interactive) {
    output.infoLine(
      `terminal-code-agent ${VERSION} — chat mode (streaming ${session.stream ? "on" : "off"}). /help for commands, /exit or Ctrl-D to quit.`,
    );
    output.infoLine(describeTools(agent));
    if (!options.yes && (agent.tools.some((tool) => agent.requiresApproval(tool.name)) || agent.permissions.rules.ask.length > 0)) output.infoLine(describeApproval(agent, session));
    if (agent.permissions.count > 0) output.infoLine(`Permissions: ${agent.permissions.rules.deny.length} deny, ${agent.permissions.rules.ask.length} ask, ${agent.permissions.rules.allow.length} allow rules (/permissions lists them).`);
    output.infoLine(describeContextSetup(agent));
    if (session.store?.enabled && !session.restored) {
      const entries = await session.store.list();
      if (entries.length > 0) {
        const latest = entries[0];
        output.infoLine(
          `Saved sessions: ${entries.length} for this workspace — latest ${describeSavedSession(latest)}. ` +
            `${latest.resumable ? "/continue picks it up" : "/load restores it"}; /sessions lists all. This chat is saved after every turn.`,
        );
      }
    }
  }

  if (initialTask) {
    await executeTurn(agent, initialTask, {
      session,
      output,
      delegate: options.delegate ? splitDelegateTasks(initialTask) : null,
    });
    session.turns += 1;
    await saveSession(agent, session, output);
  }

  while (true) {
    // On a terminal, a blank line separates turns so the next prompt does not
    // sit directly under the previous answer or progress lines.
    if (interactive) process.stdout.write(`${output.lastKindIsSet() ? "\n" : ""}${prompt}`);
    let line = await lines.next();
    if (line === null) break;
    let literal = false;
    if (line.trim().toLowerCase() === "/paste") {
      output.statusLine("Paste or type your instruction; finish with /end on its own line (Ctrl-D cancels).");
      const parts = [];
      let complete = false;
      while (true) {
        if (interactive) process.stdout.write("| ");
        const part = await lines.next();
        if (part === null) break;
        if (part.trim() === "/end") { complete = true; break; }
        parts.push(part);
      }
      if (!complete) {
        output.statusLine("Multiline instruction cancelled.");
        break;
      }
      line = parts.join("\n");
      literal = true;
    }
    const text = line.trim();
    if (text.length === 0) continue;
    output.turnStart();
    if (!literal && !text.includes("\n") && text.startsWith("/")) {
      const action = await handleCommand(text, { agent, session, output });
      if (action === "exit") {
        rl.close();
        break;
      }
      if (action === "resume") {
        await executeTurn(agent, null, { session, output });
        session.turns += 1;
        await saveSession(agent, session, output);
      } else if (action?.action === "delegate") {
        await executeTurn(agent, action.text, { session, output, delegate: action.tasks });
        session.turns += 1;
        await saveSession(agent, session, output);
      }
      continue;
    }
    await executeTurn(agent, text, { session, output });
    session.turns += 1;
    await saveSession(agent, session, output);
  }

  uninstallSigint();
  try {
    rl.close();
  } catch {
    // Already closed.
  }
  if (interactive) process.stdout.write("\x1b[?2004l\n");
}

async function main() {
  let options;
  try {
    options = parseArgv(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`Error: ${error.message}\n\n`);
    printUsage(process.stderr);
    process.exitCode = 2;
    return;
  }

  if (options.help) {
    printUsage(process.stdout);
    return;
  }
  if (options.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  if (options.command?.name === "cache") {
    const output = createOutput({ color: options.color ?? "auto", markdown: false });
    try {
      process.exitCode = await runCacheCommand(options.command.action, options, output);
    } catch (error) {
      output.endLine();
      output.errorLine(describeError(error));
      process.exitCode = exitCodeForError(error);
    }
    return;
  }

  if (options.command?.name === "copilot") {
    const output = createOutput({ color: options.color ?? "auto", markdown: false });
    try {
      process.exitCode = await runCopilotCommand(options.command.action, options, output);
    } catch (error) {
      output.endLine();
      output.errorLine(describeError(error));
      process.exitCode = exitCodeForError(error);
    }
    return;
  }

  let config;
  try {
    config = await loadConfig({
      configFile: options.configFile,
      cwd: options.workspace,
      cwdBaseDir: process.cwd(),
    });
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`Configuration error: ${error.message}\n`);
      process.exitCode = 2;
      return;
    }
    throw error;
  }

  const stdinIsTTY = Boolean(process.stdin.isTTY);
  const chatMode = !options.once && (stdinIsTTY || options.chat);

  let task = options.task;
  if (!task && !chatMode && options.resume === undefined) {
    // Single-run mode with no task argument: prompt on a terminal, otherwise
    // read the task from piped stdin.
    task = stdinIsTTY ? await readTaskFromTerminal() : await readAllStdin();
    if (!task) {
      process.stderr.write("Error: no task provided. Pass a task argument or pipe it on stdin.\n");
      process.exitCode = 2;
      return;
    }
  }

  if (options.timeoutMs !== undefined || options.connectTimeoutMs !== undefined) {
    config = {
      ...config,
      llm: {
        ...config.llm,
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.connectTimeoutMs !== undefined ? { connectTimeoutMs: options.connectTimeoutMs } : {}),
      },
    };
  }
  if (options.noCache !== undefined) config = { ...config, cache: { ...config.cache, enabled: !options.noCache } };
  if (options.noMap !== undefined) config = { ...config, projectMap: { ...config.projectMap, enabled: !options.noMap } };

  const color = options.color ?? config.color ?? "auto";
  const output = createOutput({ color, markdown: options.markdown, markdownDefault: config.markdown !== false });
  const session = {
    stream: true,
    streamed: false,
    activeAbort: null,
    chat: chatMode,
    color,
    thinking: options.thinking,

    timeoutMs: config.llm.timeoutMs,
    llmLabel: config.llm.model ? `${config.llm.model}` : "LLM",
    deltaStep: null,
    thinkingShownStep: null,
    trimAnswerStart: false,
    subStreams: new Map(),
    readerSubagents: new Set(),
    approvedTools: new Set(),
    // Saved sessions: the conversation is written to session.store after
    // every turn under session.sessionId (see src/session-store.js).
    store: null,
    sessionId: null,
    sessionCreatedAt: null,
    turns: 0,
    restored: false,
  };
  const agent = createAgent({
    config,
    stream: options.stream,
    onEvent: (event) => handleEvent(event, { verbose: options.verbose, output, session }),
  });
  // SIGTERM and terminal hangup bypass normal JavaScript finally blocks unless
  // handled. Stop only this instance's managed children before exiting.
  let signalShutdown = false;
  const shutdown = (signal) => {
    if (signalShutdown) return;
    signalShutdown = true;
    session.activeAbort?.abort();
    void agent.close().catch((error) => {
      try { process.stderr.write(`Process cleanup failed: ${error.message}\n`); } catch { /* terminal may be gone */ }
    }).finally(() => exitProcess(signal === "SIGHUP" ? 129 : signal === "SIGINT" ? 130 : 143));
  };
  const onTerm = () => shutdown("SIGTERM");
  const onHup = () => shutdown("SIGHUP");
  process.on("SIGTERM", onTerm);
  if (process.platform !== "win32") process.on("SIGHUP", onHup);
  try {
    session.stream = agent.stream;
    session.store = createSessionStore({
      dir: config.session.dir,
      workspace: config.workspace,
      keep: config.session.keep,
      enabled: config.session.enabled && !options.noSession,
    });
    startNewSession(session, agent);

    if (options.resume !== undefined) {
      const record = await loadSession(agent, session, output, options.resume);
      if (!record) {
        if (!chatMode) {
          process.exitCode = 2;
          return;
        }
      } else {
        session.restored = true;
      }
      if (!chatMode && !task) {
        if (!agent.canContinue) {
          process.stderr.write("Error: the restored session has no interrupted work to continue; pass a task argument to send a follow-up.\n");
          process.exitCode = 2;
          return;
        }
        task = null; // continueRun
      }
    }

    if (chatMode) {
      await runChat({ agent, options, session, output, initialTask: task });
      return;
    }
    const uninstallSigint = installSigintHandler(session, () => shutdown("SIGINT"));

    // Single-run mode: approval answers come from the terminal when there is
    // one; with piped stdin there is nobody to ask, so such calls are declined
    // unless --yes was given.
    let approvalInput = null;
    agent.approve = createApprover({
      output,
      session,
      yes: options.yes,
      readLine: stdinIsTTY
        ? (signal) => {
            approvalInput ??= createLineQueue(createInterface({ input: process.stdin, terminal: false }));
            return approvalInput.nextApproval(signal);
          }
        : null,
    });
    const result = await executeTurn(agent, task, {
      session,
      output,
      delegate: options.delegate && task ? splitDelegateTasks(task) : null,
    });
    session.turns += 1;
    // Save completed one-shot sessions too, so their session-scoped handoffs
    // remain selectable with --resume or /load.
    const saved = await saveSession(agent, session, output);
    if (saved && !result.ok && agent.canContinue) {
      output.infoLine(`Session ${session.sessionId} saved; \`terminal-code-agent --resume\` (chat) or \`terminal-code-agent --once --resume\` continues it.`);
    }
    uninstallSigint();
    if (!result.ok) {
      process.exitCode = result.aborted ? 130 : exitCodeForError(result.error);
    }
  } finally {
    try { await agent.close(); }
    finally {
      process.off("SIGTERM", onTerm);
      if (process.platform !== "win32") process.off("SIGHUP", onHup);
    }
  }
}

/**
 * Last-resort forced exit for rejected startup/commands. Pause stdin first:
 * on Windows a piped stdin torn down by libuv while process.exit() runs can
 * abort with UV_HANDLE_CLOSING.
 */
function exitProcess(code) {
  try {
    process.stdin.pause();
  } catch {
    // Nothing to clean up (e.g. stdin already closed).
  }
  process.exit(code);
}

// Run main() only when this file is executed directly, not when it is
// imported (e.g. by tests reusing the exported CLI helpers).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    () => {
      // Let Node exit naturally so stdio handles (notably a piped stdin on
      // Windows) are torn down in the right order. Forcing process.exit() here
      // can abort in libuv with UV_HANDLE_CLOSING; process.exitCode already
      // carries the outcome.
      process.exitCode ??= 0;
    },
    (error) => {
      process.stderr.write(`${describeError(error)}\n`);
      exitProcess(exitCodeForError(error));
    },
  );
}
