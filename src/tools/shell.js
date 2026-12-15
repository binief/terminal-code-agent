import { spawn } from "node:child_process";

import { ToolError } from "../errors.js";
import { truncateOutput } from "./paths.js";

const MAX_CAPTURED_CHARS = 512 * 1024;
const MAX_TIMEOUT_MS = 600_000;

function killTree(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  try {
    if (process.platform === "win32") {
      child.kill("SIGKILL");
    } else {
      // Negative PID targets the process group created via `detached: true`.
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }
  } catch {
    // Process may already have exited.
  }
}

export function createExecuteCommandTool({ config }) {
  return {
    name: "execute_command",
    parallelSafe: false,
    description:
      "Execute a shell command in the workspace directory. Returns exit code, stdout, and stderr. " +
      "Commands are non-interactive and time out after the configured limit.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to execute." },
        timeoutMs: {
          type: "integer",
          minimum: 1,
          maximum: MAX_TIMEOUT_MS,
          description: `Optional timeout in milliseconds (defaults to ${config.commandTimeoutMs}).`,
        },
      },
      required: ["command"],
      additionalProperties: false,
    },
    async execute(args, options = {}) {
      const signal = options?.signal;
      if (typeof args?.command !== "string" || args.command.trim().length === 0) {
        throw new ToolError("Invalid command: expected a non-empty string.");
      }
      if (signal?.aborted) {
        throw new ToolError("Command aborted by the user.");
      }
      let timeoutMs = config.commandTimeoutMs;
      if (args.timeoutMs !== undefined) {
        if (!Number.isInteger(args.timeoutMs) || args.timeoutMs < 1 || args.timeoutMs > MAX_TIMEOUT_MS) {
          throw new ToolError(`Invalid timeoutMs: expected an integer between 1 and ${MAX_TIMEOUT_MS}.`);
        }
        timeoutMs = args.timeoutMs;
      }

      return await new Promise((resolve, reject) => {
        let child;
        try {
          child = spawn(args.command, {
            cwd: config.workspace,
            shell: true,
            detached: process.platform !== "win32",
            stdio: ["ignore", "pipe", "pipe"],
            env: { ...process.env },
          });
        } catch (error) {
          reject(new ToolError(`Could not start command: ${error?.message ?? error}`));
          return;
        }

        let stdout = "";
        let stderr = "";
        let capturedStdout = 0;
        let capturedStderr = 0;
        let timedOut = false;
        let aborted = false;
        let settled = false;

        const timer = setTimeout(() => {
          timedOut = true;
          killTree(child);
        }, timeoutMs);

        const onAbort = () => {
          aborted = true;
          killTree(child);
        };
        if (signal) {
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        }
        const detachAbort = () => signal?.removeEventListener?.("abort", onAbort);

        child.stdout?.on("data", (chunk) => {
          if (capturedStdout >= MAX_CAPTURED_CHARS) return;
          const text = chunk.toString("utf8");
          const remaining = MAX_CAPTURED_CHARS - capturedStdout;
          stdout += text.slice(0, remaining);
          capturedStdout += Math.min(text.length, remaining);
        });
        child.stderr?.on("data", (chunk) => {
          if (capturedStderr >= MAX_CAPTURED_CHARS) return;
          const text = chunk.toString("utf8");
          const remaining = MAX_CAPTURED_CHARS - capturedStderr;
          stderr += text.slice(0, remaining);
          capturedStderr += Math.min(text.length, remaining);
        });

        child.on("error", (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          detachAbort();
          reject(new ToolError(`Failed to execute command: ${error?.message ?? error}`));
        });

        child.on("close", (code, exitSignal) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          detachAbort();

          const sections = [];
          sections.push(`exit_code: ${code === null ? "null" : code}${exitSignal ? ` (signal ${exitSignal})` : ""}`);
          if (aborted) sections.push("aborted: true (killed by the user)");
          if (timedOut) sections.push(`timed_out: true (killed after ${timeoutMs}ms)`);
          if (stdout.length > 0) sections.push(`stdout:\n${stdout.replace(/\s+$/, "")}`);
          if (stderr.length > 0) sections.push(`stderr:\n${stderr.replace(/\s+$/, "")}`);
          if (stdout.length === 0 && stderr.length === 0) sections.push("(no output)");

          resolve(truncateOutput(sections.join("\n"), config.maxToolOutputChars).text);
        });
      });
    },
  };
}
