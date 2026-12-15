#!/usr/bin/env node
import process from "node:process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";

import { loadConfig } from "../src/config.js";
import { createAgent } from "../src/agent.js";
import { ConfigError, LlmError, AgentError } from "../src/errors.js";
import { summarizeToolCall, summarizeToolError } from "../src/format.js";

const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

const CHAT_HELP = `Commands:
  /help            Show this help
  /new             Start a new conversation (clears history; also /reset, /clear)
  /stream [on|off] Show or set streaming mode
  /exit            Leave the chat (also /quit; Ctrl-D also exits)
Ctrl-C interrupts a running task; at an idle prompt it exits the chat.`;

function printUsage(stream) {
  stream.write(
    [
      `terminal-code-agent ${VERSION}`,
      "",
      "Usage: terminal-code-agent [options] [task]",
      "",
      "Options:",
      "  -c, --config <file>    Path to a JSON configuration file (default: config.json)",
      "  -w, --workspace <dir>  Override the workspace directory from the config",
      "  -v, --verbose          Print full tool arguments/results, LLM requests and progress events to stderr",
      "  -s, --stream           Stream the model's response as it is generated (default: from llm.stream)",
      "      --no-stream        Wait for the full response instead of streaming",
      "      --once             Single-run mode: run the task (or piped stdin) once, print the answer, and exit",
      "      --chat             Stay in chat mode after the task even when stdin is not a TTY",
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
      "",
    ].join("\n"),
  );
}

function parseArgv(argv) {
  const options = {
    configFile: "config.json",
    verbose: false,
    task: null,
    help: false,
    version: false,
    workspace: undefined,
    stream: undefined,
    once: false,
    chat: false,
  };
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--version" || arg === "-V") options.version = true;
    else if (arg === "--verbose" || arg === "-v") options.verbose = true;
    else if (arg === "--stream" || arg === "-s") options.stream = true;
    else if (arg === "--no-stream") options.stream = false;
    else if (arg === "--once") options.once = true;
    else if (arg === "--chat") options.chat = true;
    else if (arg === "--config" || arg === "-c") {
      const value = argv[++i];
      if (value === undefined) throw new ConfigError(`Option ${arg} requires a file path.`);
      options.configFile = value;
    } else if (arg.startsWith("--config=")) options.configFile = arg.slice("--config=".length);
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
  if (positionals.length > 0) options.task = positionals.join(" ");
  return options;
}

async function readAllStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function readTaskFromTerminal() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question("Task> ")).trim();
  } finally {
    rl.close();
  }
}

function createOutput() {
  let atLineStart = true;
  return {
    writeText(text) {
      if (typeof text !== "string" || text.length === 0) return;
      process.stdout.write(text);
      atLineStart = text.endsWith("\n");
    },
    endLine() {
      if (!atLineStart) {
        process.stdout.write("\n");
        atLineStart = true;
      }
    },
    statusLine(text) {
      if (!atLineStart) {
        process.stdout.write("\n");
        atLineStart = true;
      }
      process.stderr.write(`${text}\n`);
    },
  };
}

function formatEvent(event) {
  switch (event.type) {
    case "context_trimmed":
      return `[context] trimmed ${event.dropped} message(s)${event.truncated ? " and truncated content" : ""}; ~${event.tokens}/${event.contextLimit} tokens`;
    case "llm_request":
      return `[llm] request (step ${event.step}/${event.maxSteps}, ~${event.tokens} tokens${event.stream ? ", streaming" : ""})`;
    case "llm_retry":
      return `[llm] retry ${event.attempt} in ${event.delayMs}ms: ${event.reason}`;
    case "tool_call":
      return `[tool] ${event.name} ${JSON.stringify(event.arguments)}`;
    case "tool_result":
      return `[tool] ${event.name} ${event.ok ? "ok" : "error"} (${event.output.length} chars)`;
    case "subagent_start":
      return `[subagent] start (depth ${event.depth}): ${event.task}`;
    case "subagent_end":
      return `[subagent] end (depth ${event.depth}, ${event.ok ? "ok" : "failed"})`;
    default:
      return null;
  }
}

function handleEvent(event, { verbose, output, session }) {
  if (event.type === "llm_delta") {
    // Only the top-level agent's streamed text is written to stdout; subagent
    // text is internal and surfaces through the delegated report.
    if (event.agentDepth === undefined) {
      session.streamed = true;
      output.writeText(event.text);
    }
    return;
  }
  if (verbose) {
    const line = formatEvent(event);
    if (line) output.statusLine(line);
    return;
  }
  const indent = "  ".repeat(event.agentDepth ?? 0);
  if (event.type === "tool_call") {
    const detail = summarizeToolCall(event.name, event.arguments);
    output.statusLine(`${indent}· ${event.name}${detail ? `: ${detail}` : ""}`);
  } else if (event.type === "tool_result" && !event.ok) {
    output.statusLine(`${indent}  ✗ ${summarizeToolError(event.output)}`);
  }
}

function exitCodeForError(error) {
  if (error instanceof ConfigError) return 2;
  if (error instanceof LlmError) return 3;
  if (error instanceof AgentError) return 4;
  return 1;
}

function describeError(error) {
  if (error instanceof ConfigError) return `Configuration error: ${error.message}`;
  if (error instanceof LlmError) return `LLM error: ${error.message}`;
  if (error instanceof AgentError) return `Agent error: ${error.message}`;
  return `Unexpected error: ${error?.stack ?? error}`;
}

/**
 * Run one user message through the agent, streaming text to stdout as it
 * arrives. Errors are reported to stderr and returned (never thrown), so the
 * chat loop can continue afterwards.
 */
async function executeTurn(agent, text, { session, output }) {
  session.streamed = false;
  const controller = new AbortController();
  session.activeAbort = controller;
  try {
    const answer = await agent.run(text, { stream: session.stream, signal: controller.signal });
    if (session.streamed) {
      output.endLine();
    } else {
      output.writeText(`${answer}\n`);
    }
    return { ok: true, aborted: false };
  } catch (error) {
    output.endLine();
    if (controller.signal.aborted) {
      output.statusLine("(interrupted)");
      return { ok: false, aborted: true, error };
    }
    output.statusLine(describeError(error));
    return { ok: false, aborted: false, error };
  } finally {
    session.activeAbort = null;
  }
}

function handleCommand(input, { agent, session, output }) {
  const [rawCmd, ...args] = input.slice(1).split(/\s+/);
  const cmd = (rawCmd ?? "").toLowerCase();
  switch (cmd) {
    case "exit":
    case "quit":
      return "exit";
    case "help":
      output.writeText(`${CHAT_HELP}\n`);
      return "continue";
    case "new":
    case "reset":
    case "clear":
      agent.reset();
      output.statusLine("Started a new conversation.");
      return "continue";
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
 * Buffer lines from a readline interface so messages typed (or piped) while a
 * turn is still running are queued instead of dropped.
 */
function createLineQueue(rl) {
  const queue = [];
  const waiters = [];
  let closed = false;
  rl.on("line", (line) => {
    if (waiters.length > 0) waiters.shift()(line);
    else queue.push(line);
  });
  rl.on("close", () => {
    closed = true;
    while (waiters.length > 0) waiters.shift()(null);
  });
  return {
    async next() {
      if (queue.length > 0) return queue.shift();
      if (closed) return null;
      return new Promise((resolve) => waiters.push(resolve));
    },
  };
}

/**
 * Continuous chat loop. Reads one message per line from stdin until /exit,
 * Ctrl-D, or end of input. The first optional `initialTask` is run before the
 * prompt appears.
 */
async function runChat({ agent, options, session, output, initialTask }) {
  const interactive = Boolean(process.stdin.isTTY);
  const prompt = interactive ? "> " : "";
  const rl = interactive
    ? createInterface({ input: process.stdin, output: process.stdout, terminal: true })
    : createInterface({ input: process.stdin, terminal: false });
  const lines = createLineQueue(rl);
  rl.on("SIGINT", () => {
    if (session.activeAbort) session.activeAbort.abort();
    else rl.close();
  });

  if (interactive) {
    output.statusLine(
      `terminal-code-agent ${VERSION} — chat mode (streaming ${session.stream ? "on" : "off"}). /help for commands, /exit or Ctrl-D to quit.`,
    );
  }

  if (initialTask) {
    await executeTurn(agent, initialTask, { session, output });
  }

  while (true) {
    if (interactive) process.stdout.write(prompt);
    const line = await lines.next();
    if (line === null) break;
    const text = line.trim();
    if (text.length === 0) continue;
    if (text.startsWith("/")) {
      if (handleCommand(text, { agent, session, output }) === "exit") {
        rl.close();
        break;
      }
      continue;
    }
    await executeTurn(agent, text, { session, output });
  }

  try {
    rl.close();
  } catch {
    // Already closed.
  }
  if (interactive) process.stdout.write("\n");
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
  if (!task && !chatMode) {
    // Single-run mode with no task argument: prompt on a terminal, otherwise
    // read the task from piped stdin.
    task = stdinIsTTY ? await readTaskFromTerminal() : await readAllStdin();
    if (!task) {
      process.stderr.write("Error: no task provided. Pass a task argument or pipe it on stdin.\n");
      process.exitCode = 2;
      return;
    }
  }

  const output = createOutput();
  const session = { stream: true, streamed: false, activeAbort: null };
  const agent = createAgent({
    config,
    stream: options.stream,
    onEvent: (event) => handleEvent(event, { verbose: options.verbose, output, session }),
  });
  session.stream = agent.stream;

  if (chatMode) {
    await runChat({ agent, options, session, output, initialTask: task });
    return;
  }

  const result = await executeTurn(agent, task, { session, output });
  if (!result.ok) {
    process.exitCode = result.aborted ? 130 : exitCodeForError(result.error);
  }
}

main();
