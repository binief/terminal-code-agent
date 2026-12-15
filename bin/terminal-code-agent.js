#!/usr/bin/env node
import process from "node:process";
import { createInterface } from "node:readline/promises";

import { loadConfig } from "../src/config.js";
import { createAgent } from "../src/agent.js";
import { ConfigError, LlmError, AgentError } from "../src/errors.js";

function printUsage(stream) {
  stream.write(
    [
      "Usage: terminal-code-agent [options] [task]",
      "",
      "Options:",
      "  -c, --config <file>    Path to a JSON configuration file (default: config.json)",
      "  -w, --workspace <dir>  Override the workspace directory from the config",
      "  -v, --verbose          Print tool calls and progress to stderr",
      "  -h, --help             Show this help",
      "  -V, --version          Show the version",
      "",
      "If no task argument is given, the task is read from stdin (interactive prompt on a TTY).",
      "",
    ].join("\n"),
  );
}

function parseArgv(argv) {
  const options = { configFile: "config.json", verbose: false, task: null, help: false, version: false, workspace: undefined };
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--version" || arg === "-V") options.version = true;
    else if (arg === "--verbose" || arg === "-v") options.verbose = true;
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
  if (positionals.length > 0) options.task = positionals.join(" ");
  return options;
}

async function readTaskFromStdin() {
  if (process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await rl.question("Task> ")).trim();
    rl.close();
    return answer;
  }
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8").trim();
}

function formatEvent(event) {
  switch (event.type) {
    case "context_trimmed":
      return `[context] trimmed ${event.dropped} message(s)${event.truncated ? " and truncated content" : ""}; ~${event.tokens}/${event.contextLimit} tokens`;
    case "llm_request":
      return `[llm] request (step ${event.step}/${event.maxSteps}, ~${event.tokens} tokens)`;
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
    process.stdout.write("1.0.0\n");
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

  let task = options.task;
  if (!task) {
    task = await readTaskFromStdin();
  }
  if (!task) {
    process.stderr.write("Error: no task provided. Pass a task argument or pipe it on stdin.\n");
    process.exitCode = 2;
    return;
  }

  const agent = createAgent({
    config,
    onEvent: (event) => {
      if (options.verbose) {
        const line = formatEvent(event);
        if (line) process.stderr.write(`${line}\n`);
      } else if (event.type === "tool_call") {
        process.stderr.write(`· ${event.name}\n`);
      }
    },
  });

  try {
    const result = await agent.run(task);
    process.stdout.write(`${result}\n`);
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`Configuration error: ${error.message}\n`);
      process.exitCode = 2;
    } else if (error instanceof LlmError) {
      process.stderr.write(`LLM error: ${error.message}\n`);
      process.exitCode = 3;
    } else if (error instanceof AgentError) {
      process.stderr.write(`Agent error: ${error.message}\n`);
      process.exitCode = 4;
    } else {
      process.stderr.write(`Unexpected error: ${error?.stack ?? error}\n`);
      process.exitCode = 1;
    }
  }
}

main();
