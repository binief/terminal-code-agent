import { ToolError } from "../errors.js";

/**
 * Delegate a self-contained task to a subagent.
 *
 * The tool factory receives `runSubagent` from the Agent so delegation shares
 * the same tool set, configuration, and LLM client. `maxDepth` prevents
 * unbounded recursion; `depth` is the current agent's delegation depth.
 *
 * @param {{ config: object, depth: number, runSubagent: (task: string, depth: number) => Promise<string> }} options
 */
export function createDelegateTool({ config, depth, runSubagent }) {
  const maxDepth = config.subagent.maxDepth;
  return {
    name: "delegate_to_subagent",
    parallelSafe: true,
    description:
      "Delegate a self-contained task to a subagent that has the same workspace tools (read, edit, search, execute commands). " +
      "The subagent runs independently until it finishes and returns a concise report. " +
      "Use it for parallelizable or self-contained subtasks such as investigating code or drafting a change.",
    parameters: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description: "A clear, self-contained description of the work for the subagent, including expected output.",
        },
      },
      required: ["task"],
      additionalProperties: false,
    },
    async execute(args) {
      if (typeof args?.task !== "string" || args.task.trim().length === 0) {
        throw new ToolError("Invalid task: expected a non-empty string describing the delegated work.");
      }
      if (depth >= maxDepth) {
        throw new ToolError(
          `Delegation limit reached: subagent.maxDepth is ${maxDepth}, so a subagent at depth ${depth} cannot delegate further.`,
        );
      }
      const report = await runSubagent(args.task.trim(), depth + 1);
      return typeof report === "string" && report.length > 0 ? report : "(subagent returned no output)";
    },
  };
}
