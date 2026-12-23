import { spawn, spawnSync } from "node:child_process";
import { ToolError } from "../errors.js";

const OUTPUT_LIMIT = 32_768;
const MAX_RUNNING = 10;
const MAX_RECORDS = 50;

/** Managed children belong to one agent instance; they are never restored from sessions. */
export function createProcessManager({ workspace }) {
  const entries = new Map();
  let nextId = 0;
  let closing = false;

  function snapshot(entry) {
    return { id: entry.id, pid: entry.child.pid, command: entry.command, status: entry.exit ? "exited" : "running",
      ...(entry.exit ?? {}), stdout: entry.stdout, stderr: entry.stderr,
      stdoutTruncated: entry.stdoutTruncated, stderrTruncated: entry.stderrTruncated };
  }
  function get(id) {
    const entry = entries.get(id);
    if (!entry) throw new ToolError(`Unknown managed process ${JSON.stringify(id)}. Processes are scoped to the current agent instance.`);
    return entry;
  }
  function signalGroup(entry, signal) {
    if (process.platform === "win32") {
      // taskkill /T terminates the tree; /F is needed to handle non-console children.
      spawnSync("taskkill", ["/PID", String(entry.child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 5000 });
    } else {
      try { process.kill(-entry.child.pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; }
    }
  }
  async function waitForExit(entry, ms) {
    let timer;
    try { await Promise.race([entry.done, new Promise((resolve) => { timer = setTimeout(resolve, ms); })]); }
    finally { clearTimeout(timer); }
  }
  function groupAlive(entry) {
    if (process.platform === "win32") return !entry.exit;
    try { process.kill(-entry.child.pid, 0); return true; }
    catch (error) { return error.code === "EPERM"; }
  }
  async function stop(id) {
    const entry = get(id);
    if (entry.exit) return snapshot(entry);
    signalGroup(entry, "SIGTERM");
    await waitForExit(entry, 1000);
    // The shell may exit before a descendant that ignored SIGTERM. Give the
    // group a brief grace period, then terminate remaining members as well.
    if (groupAlive(entry)) {
      if (entry.exit) await new Promise((resolve) => setTimeout(resolve, 250));
      if (groupAlive(entry)) signalGroup(entry, "SIGKILL");
      if (!entry.exit) await waitForExit(entry, 1000);
    }
    return snapshot(entry);
  }
  return {
    async start(command, signal) {
      if (closing) throw new ToolError("Process manager is closed.");
      if (signal?.aborted) throw new ToolError("Command aborted by the user.");
      if ([...entries.values()].filter((e) => !e.exit).length >= MAX_RUNNING) throw new ToolError(`At most ${MAX_RUNNING} managed processes may run at once.`);
      while (entries.size >= MAX_RECORDS) {
        const old = [...entries.values()].find((e) => e.exit);
        if (!old) throw new ToolError("Managed process limit reached.");
        entries.delete(old.id);
      }
      let child;
      try {
        child = spawn(command, { cwd: workspace, shell: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env }, windowsHide: true });
      } catch (error) { throw new ToolError(`Could not start command: ${error.message}`); }
      const entry = { id: `process-${++nextId}`, child, command, stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false, exit: null };
      entry.done = new Promise((resolve) => { entry.resolveDone = resolve; });
      entries.set(entry.id, entry);
      const append = (key, chunk) => {
        const next = entry[key] + chunk.toString("utf8");
        if (next.length > OUTPUT_LIMIT) entry[`${key}Truncated`] = true;
        entry[key] = next.slice(-OUTPUT_LIMIT);
      };
      child.stdout.on("data", (chunk) => append("stdout", chunk));
      child.stderr.on("data", (chunk) => append("stderr", chunk));
      child.on("exit", (code, exitSignal) => { entry.exit = { exitCode: code, signal: exitSignal }; entry.resolveDone(); });
      child.on("error", (error) => { entry.exit = { error: error.message }; entry.resolveDone(); });
      const started = await new Promise((resolve) => {
        child.once("spawn", () => resolve(true));
        child.once("error", () => resolve(false));
      });
      if (!started) throw new ToolError(`Could not start command: ${entry.exit?.error ?? "spawn failed"}`);
      if (signal?.aborted) { await stop(entry.id); throw new ToolError("Command aborted by the user."); }
      return snapshot(entry);
    },
    list() { return [...entries.values()].map(snapshot); },
    async status(id, waitMs = 0, signal) {
      const entry = get(id);
      if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > 30_000) throw new ToolError("waitMs must be an integer from 0 to 30000.");
      if (signal?.aborted) throw new ToolError("Command aborted by the user.");
      if (waitMs && !entry.exit) {
        await new Promise((resolve) => {
          let timer;
          const done = () => { clearTimeout(timer); entry.child.removeListener("exit", done); entry.child.removeListener("error", done); entry.child.stdout.removeListener("data", done); entry.child.stderr.removeListener("data", done); signal?.removeEventListener("abort", done); resolve(); };
          timer = setTimeout(done, waitMs);
          entry.child.once("exit", done);
          entry.child.once("error", done);
          entry.child.stdout.once("data", done);
          entry.child.stderr.once("data", done);
          signal?.addEventListener("abort", done, { once: true });
          if (entry.exit || signal?.aborted) done();
        });
      }
      if (signal?.aborted) throw new ToolError("Command aborted by the user.");
      return snapshot(entry);
    },
    stop,
    async close() { closing = true; await Promise.all([...entries.values()].filter((e) => !e.exit).map((e) => stop(e.id))); },
  };
}

export function createManageProcessTool(manager) {
  return {
    name: "manage_process", parallelSafe: false,
    description: "List, inspect, or stop managed background processes started by execute_command in this agent. Status includes bounded stdout/stderr, liveness and exit status. Running does not prove readiness; check the relevant API separately. Processes are stopped when the CLI exits.",
    parameters: { type: "object", properties: {
      action: { type: "string", enum: ["list", "status", "stop"], description: "Action to perform." },
      process_id: { type: "string", description: "ID returned by execute_command; required for status or stop." },
      waitMs: { type: "integer", minimum: 0, maximum: 30000, description: "For status, wait up to this many milliseconds for new output or exit before returning the log tail." },
    }, required: ["action"], additionalProperties: false },
    async execute(args, { signal } = {}) {
      if (args.action === "list") return JSON.stringify(manager.list());
      if (!["status", "stop"].includes(args.action)) throw new ToolError("action must be list, status, or stop.");
      if (typeof args.process_id !== "string" || !args.process_id) throw new ToolError("process_id is required for status or stop.");
      return JSON.stringify(args.action === "status" ? await manager.status(args.process_id, args.waitMs ?? 0, signal) : await manager.stop(args.process_id));
    },
  };
}
