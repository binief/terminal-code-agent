import { ToolError } from "../errors.js";
import { createReadFileTool, createCreateOrEditFileTool } from "./file-tools.js";
import { createSearchTool } from "./search.js";
import { createListFilesTool } from "./list-files.js";
import { createDeletePathTool } from "./delete.js";
import { createExecuteCommandTool } from "./shell.js";
import { createDelegateTool } from "./subagent.js";
import { createDelegatedReadFileTool } from "./read-delegated.js";
import { compactTool } from "./compact.js";
import { createTodoTool } from "./todo.js";
import { createProcessManager, createManageProcessTool } from "./process-manager.js";
import { createTaskStatusTool } from "../task-status.js";
import { createTaskNotesTool } from "../task-notes.js";

export { resolveWorkspacePath, relativeToWorkspace, truncateOutput } from "./paths.js";

/** Names of every tool the agent can expose, in registration order. */
export const TOOL_NAMES = Object.freeze([
  "read_file",
  "create_or_edit_file",
  "delete_path",
  "search",
  "list_files",
  "execute_command",
  "delegate_to_subagent",
  "update_todos",
  "manage_process",
  "update_task_status",
  "update_task_notes",
]);

/**
 * Create the agent's tool set: file operations, search, commands, delegation,
 * todos, process management, and (when a store is supplied) task handoffs.
 *
 * `delegate_to_subagent` is only registered when `config.subagent.enabled` is
 * not `false`; with subagents disabled the root agent exposes the eight remaining
 * tools and the model never sees a delegation tool.
 *
 * `read_file` comes in two flavours. When subagents are enabled,
 * `subagent.delegateReads` is not `false`, `subagent.maxDepth` allows at
 * least one level and a `readWithSubagent` callback is given, the top-level
 * agent (depth 0) gets the *delegated* reader: a reader subagent reads the
 * whole file and returns only the details relevant to the stated `purpose`.
 * Subagents themselves (depth >= 1) always read directly — they are the
 * readers, and their context is discarded when they finish — as does the
 * top-level agent when delegated reads are switched off.
 *
 * With `config.toolDescriptions: "compact"` every tool gets the terse
 * descriptions of ./compact.js (same schema and behaviour, roughly half
 * the tokens) — meant for small models.
 *
 * Each tool carries a `parallelSafe` flag used by the agent to schedule
 * independent calls from the same assistant turn concurrently:
 *   - `read_file`, `search`, `list_files`, `delegate_to_subagent` are
 *     read-only / isolated and may run in parallel;
 *   - `create_or_edit_file`, `delete_path` and `execute_command` mutate the
 *     workspace and always run one at a time, in the model's requested order.
 *   - `update_todos` and `manage_process` are serialized and root-only.
 *
 * @param {{
 *   config: object,
 *   depth?: number,
 *   runSubagent: (task: string, depth: number, options?: { signal?: AbortSignal }) => Promise<string>,
 *   runSubagents?: (tasks: string[], depth: number, options?: { signal?: AbortSignal }) => Promise<Array<object>>,
 *   readWithSubagent?: (spec: object) => Promise<string>,
 *   reportCache?: object | null,
 * }} options  `reportCache`: persistent cache of reader reports (see
 *   src/report-cache.js), used by the delegated read_file only.
 */
export function createTools({ config, depth = 0, runSubagent, runSubagents, readWithSubagent, reportCache = null, permissions = null, getTodos, setTodos, processManager, taskStatus, taskNotes, onTaskNotesUpdate }) {
  const managed = depth === 0 ? (processManager ?? createProcessManager({ workspace: config.workspace })) : null;
  const subagentsEnabled = config.subagent?.enabled !== false;
  const delegateReads =
    subagentsEnabled &&
    config.subagent?.delegateReads !== false &&
    depth === 0 &&
    (config.subagent?.maxDepth ?? 0) >= 1 &&
    typeof readWithSubagent === "function";
  const tools = [
    delegateReads ? createDelegatedReadFileTool({ config, readWithSubagent, reportCache }) : createReadFileTool({ config }),
    createCreateOrEditFileTool({ config }),
    createDeletePathTool({ config }),
    createSearchTool({ config, permissions }),
    createListFilesTool({ config, permissions }),
    createExecuteCommandTool({ config, delegatedReads: delegateReads, processManager: managed }),
  ];
  if (subagentsEnabled) {
    tools.push(createDelegateTool({ config, depth, runSubagent, runSubagents }));
  }
  if (depth === 0) {
    tools.push(createTodoTool({ getTodos, setTodos }));
    tools.push(createManageProcessTool(managed));
    if (taskStatus) tools.push(createTaskStatusTool(taskStatus));
    if (taskNotes) tools.push(createTaskNotesTool(taskNotes, onTaskNotesUpdate));
  }
  return config.toolDescriptions === "compact" ? tools.map((tool) => compactTool(tool, config)) : tools;
}

/**
 * Convert tools to the OpenAI-compatible `tools` request payload.
 * @param {Array<{name: string, description: string, parameters: object}>} tools
 */
export function toOpenAiTools(tools) {
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

/**
 * Execute a tool by name and return a string result. Tool errors are caught
 * and returned as a structured failure message so the model can recover.
 *
 * @param {Array<{name: string, execute: (args: object, options?: object) => Promise<string>}>} tools
 * @param {string} name
 * @param {object} args
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<{ ok: boolean, output: string, code?: string }>} `code` is the
 *   ToolError code of a failed call (e.g. "repeat" for a read refused because
 *   the lines are already in context).
 */
export async function runTool(tools, name, args, options = {}) {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) {
    return {
      ok: false,
      output: `Unknown tool "${name}". Available tools: ${tools.map((t) => t.name).join(", ")}.`,
    };
  }
  if (args && typeof args === "object" && Object.prototype.hasOwnProperty.call(args, "__parseError")) {
    return { ok: false, output: args.__parseError };
  }
  try {
    const output = await tool.execute(args ?? {}, options);
    return { ok: true, output: typeof output === "string" ? output : JSON.stringify(output) };
  } catch (error) {
    if (error instanceof ToolError) {
      return { ok: false, output: `Error: ${error.message}`, code: error.code };
    }
    return { ok: false, output: `Error: ${error?.message ?? String(error)}` };
  }
}
