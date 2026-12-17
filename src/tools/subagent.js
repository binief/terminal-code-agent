import { ToolError } from "../errors.js";
import { truncateOutput } from "./paths.js";

const MAX_PARALLEL_TASKS = 8;

function normalizeTaskList(args) {
  const hasTask = typeof args?.task === "string";
  const hasTasks = Array.isArray(args?.tasks);
  if (hasTask && hasTasks) {
    throw new ToolError("Provide either `task` (one subagent) or `tasks` (several subagents), not both.");
  }
  if (args?.tasks !== undefined && !hasTasks) {
    throw new ToolError("Invalid tasks: expected an array of non-empty task strings.");
  }
  if (hasTasks) {
    if (args.tasks.length === 0) {
      throw new ToolError("Invalid tasks: provide at least one task.");
    }
    if (args.tasks.length > MAX_PARALLEL_TASKS) {
      throw new ToolError(
        `Too many tasks: ${args.tasks.length} given, maximum ${MAX_PARALLEL_TASKS} per delegation call.`,
      );
    }
    const tasks = args.tasks.map((task, i) => {
      if (typeof task !== "string" || task.trim().length === 0) {
        throw new ToolError(`Invalid tasks[${i}]: expected a non-empty task string.`);
      }
      return task.trim();
    });
    return { tasks, parallel: args.parallel !== false };
  }
  if (!hasTask || args.task.trim().length === 0) {
    throw new ToolError("Invalid task: expected a non-empty string describing the delegated work.");
  }
  return { tasks: [args.task.trim()], parallel: false };
}

/**
 * Delegate one or more self-contained tasks to subagents.
 *
 * `task` runs a single subagent. `tasks` fans out to several subagents that
 * run in parallel (bounded by `subagent.maxConcurrency`); set `parallel:
 * false` to run them one after another. Each subagent gets a fresh,
 * independently budgeted context (`subagent.contextLimit`, optionally
 * separate `subagent.instructions`) and its report is capped to
 * `subagent.maxReportChars` so subagent work does not flood the parent's
 * context.
 *
 * When `subagent.enabled` is false the tool is not registered at all (see
 * `createTools`), and this factory still guards direct use.
 *
 * @param {{
 *   config: object,
 *   depth: number,
 *   runSubagent: (task: string, depth: number) => Promise<string>,
 *   runSubagents?: (tasks: string[], depth: number) => Promise<Array<{ task: string, ok: boolean, output: string, error?: string }>>,
 * }} options
 */
export function createDelegateTool({ config, depth, runSubagent, runSubagents }) {
  const maxDepth = config.subagent.maxDepth;
  const maxDepthLabel = `${maxDepth}`;
  return {
    name: "delegate_to_subagent",
    parallelSafe: true,
    description:
      "Delegate work to subagents: independent coding agents with the same workspace tools (read_file, create_or_edit_file, delete_path, search, list_files, execute_command). " +
      "Each subagent starts with a fresh context, works until done, and returns a concise report; only the report enters your context. " +
      "USE THIS TOOL whenever a task splits into independent parts, for example: investigating or summarizing several files/modules/directories, " +
      "making the same kind of change in several places, running tests or builds while you keep working, or any exploration that would otherwise " +
      "take many read_file/search calls. Prefer one call with `tasks` (an array of 2-8 self-contained task strings) so the subagents run in parallel; " +
      "use `task` (a single string) for one subagent. Write every task so it can be done without your conversation: name the files or directories, " +
      "say what to do, and say what to report back. Example: " +
      '{"tasks": ["Read src/db/ and report every public function with a one-line purpose", "Run `npm test` and report failing tests with their error messages"]}.' +
      " Do not delegate trivial work (a single quick read, one small edit, one command). When the reports come back, use them directly; do not redo the subagents' work yourself.",
    parameters: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description: "One self-contained task for a single subagent: which files/directories, what to do, and what to report back.",
        },
        tasks: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: MAX_PARALLEL_TASKS,
          description: `Several self-contained tasks (1-${MAX_PARALLEL_TASKS}), one per subagent, run in parallel. Preferred form when the work has independent parts.`,
        },
        parallel: {
          type: "boolean",
          description: "When using `tasks`, run them in parallel (default true) or one after another (false).",
        },
      },
      required: [],
      additionalProperties: false,
    },
    async execute(args, options = {}) {
      const signal = options?.signal;
      if (config.subagent.enabled === false) {
        throw new ToolError("Subagents are disabled by configuration (subagent.enabled is false).");
      }
      if (depth >= maxDepth) {
        throw new ToolError(
          `Delegation limit reached: subagent.maxDepth is ${maxDepthLabel}, so a subagent at depth ${depth} cannot delegate further.`,
        );
      }

      const { tasks, parallel } = normalizeTaskList(args);
      const maxReportChars = config.subagent.maxReportChars;

      if (tasks.length === 1 && !parallel) {
        const report = await runSubagent(tasks[0], depth + 1, { signal });
        const text = typeof report === "string" && report.length > 0 ? report : "(subagent returned no output)";
        return truncateReport(text, maxReportChars);
      }

      // Fan-out: parallel tasks go through the agent's concurrency limiter;
      // `parallel: false` runs them strictly one after another.
      let settled;
      if (parallel && runSubagents) {
        settled = await runSubagents(tasks, depth + 1, { signal });
      } else if (parallel) {
        const outcomes = await Promise.allSettled(tasks.map((task) => runSubagent(task, depth + 1, { signal })));
        settled = outcomes.map((outcome, i) => ({
          task: tasks[i],
          ok: outcome.status === "fulfilled",
          output: outcome.status === "fulfilled" ? outcome.value : "",
          error: outcome.status === "rejected" ? outcome.reason?.message ?? String(outcome.reason) : undefined,
        }));
      } else {
        settled = [];
        for (const task of tasks) {
          try {
            settled.push({ task, ok: true, output: await runSubagent(task, depth + 1, { signal }) });
          } catch (error) {
            settled.push({ task, ok: false, output: "", error: error?.message ?? String(error) });
          }
        }
      }
      const sections = settled.map((entry, i) => {
        const status = entry.ok ? "ok" : `failed: ${entry.error ?? "unknown error"}`;
        const report = entry.ok
          ? typeof entry.output === "string" && entry.output.length > 0
            ? entry.output
            : "(subagent returned no output)"
          : entry.error ?? "unknown error";
        return `## Subagent ${i + 1}/${tasks.length} (${status})\nTask: ${entry.task}\n\n${report}`;
      });
      // Per-subagent reports are capped so parallel fan-out cannot blow up the
      // parent's context window.
      const joined = sections
        .map((section) => truncateReport(section, maxReportChars))
        .join("\n\n");
      return truncateOutput(joined, config.maxToolOutputChars).text;
    },
  };
}

function truncateReport(text, maxChars) {
  return truncateOutput(text, maxChars).text;
}
