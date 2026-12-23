import { spawn } from "node:child_process";

import { ToolError } from "../errors.js";
import { applyCommandPolicy } from "../command-policy.js";
import { truncateOutput } from "./paths.js";

const MAX_CAPTURED_CHARS = 512 * 1024;
const MAX_TIMEOUT_MS = 600_000;

function killTree(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  try {
    if (process.platform === "win32") {
      // `shell: true` runs the command through cmd.exe, which does not pass
      // termination on to its children. Kill the whole tree explicitly.
      try {
        const killer = spawn("taskkill", ["/T", "/F", "/PID", String(child.pid)], {
          stdio: "ignore",
          windowsHide: true,
        });
        killer.on("error", () => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Process may already have exited.
          }
        });
      } catch {
        child.kill("SIGKILL");
      }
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

export function createExecuteCommandTool({ config, delegatedReads = false, processManager = null }) {
  const policy = config.commandPolicy ?? {};
  const excluded = [];
  if (policy.fileReads !== "allow") excluded.push("reading files (cat, type, head, tail, sed -n, Get-Content, python -c \"print(open(f).read())\" …) — use read_file");
  if (policy.fileWrites !== "allow") excluded.push("writing or editing files (echo > f, tee, sed -i, Set-Content, Out-File, python/node one-liners that open files for writing …) — use create_or_edit_file");
  if (policy.deletes !== "allow") excluded.push("deleting files or directories (rm, rmdir, del, Remove-Item, find -delete, shutil.rmtree …) — use delete_path");
  if (policy.search !== "allow") excluded.push("searching file contents or names (grep, rg, findstr, Select-String, git grep, find -name …) — use search");
  if (policy.listing !== "allow") excluded.push("listing directories (ls, dir, tree, find, Get-ChildItem …) — use list_files");
  const blocked = Object.entries(policy).filter(([, action]) => action === "block").map(([kind]) => kind);
  return {
    name: "execute_command",
    parallelSafe: false,
    description:
      "Execute a shell command in the workspace directory: run tests, builds, linters, formatters, git, package managers, " +
      "scripts, and other programs. Returns exit code, stdout, and stderr. Commands are non-interactive and time out after " +
      "the configured limit." +
      (processManager ? " For a long-running server, set background=true and use manage_process to inspect logs or stop it; do not use shell background operators. A running process is not necessarily ready: check its API separately." : "") +
      (excluded.length > 0
        ? ` NOT for: ${excluded.join("; ")}.${blocked.length > 0 ? " Such commands are refused; when that happens, do the same thing with the named tool instead of rephrasing the command." : ""}` +
          " If a result ends with a [policy note: …], [loop guard: …] or [hint: …], follow it."
        : ""),
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to execute." },
        ...(processManager ? { background: { type: "boolean", description: "Start a managed long-running process; returns an ID immediately. Use manage_process to inspect or stop it. timeoutMs does not apply." } } : {}),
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
      const decision = applyCommandPolicy(args.command, policy, { delegatedReads });
      if (decision.action === "block") {
        throw new ToolError(decision.message);
      }
      if (args.background !== undefined && typeof args.background !== "boolean") throw new ToolError("background must be a boolean.");
      if (args.background === true) {
        if (!processManager) throw new ToolError("Managed background processes are only available to the root agent.");
        if (args.timeoutMs !== undefined) throw new ToolError("timeoutMs does not apply to background processes; use manage_process to stop them.");
        const started = await processManager.start(args.command, signal);
        return JSON.stringify(started) + (decision.action === "warn" ? `\n\n${decision.message}` : "");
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

          const output = truncateOutput(sections.join("\n"), config.maxToolOutputChars).text;
          resolve(decision.action === "warn" ? `${output}\n\n${decision.message}` : output);
        });
      });
    },
  };
}
