import { ToolError } from "../errors.js";

const MAX_TODOS = 20;
const MAX_TEXT = 160;
const STATUSES = ["pending", "in_progress", "done"];

/** Validate the whole list before replacing it, so failed updates are atomic. */
export function validateTodos(value) {
  if (!Array.isArray(value) || value.length > MAX_TODOS) throw new ToolError(`todos must be an array of at most ${MAX_TODOS} items.`);
  return value.map((item, i) => {
    if (!item || typeof item !== "object" || Array.isArray(item) || typeof item.task !== "string" || !item.task.trim() || item.task.length > MAX_TEXT || /[\x00-\x1f\x7f-\x9f]/.test(item.task)) {
      throw new ToolError(`todos[${i}].task must be a non-empty single-line string of at most ${MAX_TEXT} characters.`);
    }
    if (!STATUSES.includes(item.status)) throw new ToolError(`todos[${i}].status must be pending, in_progress, or done.`);
    return { task: item.task.trim(), status: item.status };
  });
}

export function formatTodos(todos) {
  return todos.length ? todos.map((item, i) => `${i + 1}. [${item.status}] ${item.task}`).join("\n") : "No todos.";
}

export function createTodoTool({ getTodos, setTodos } = {}) {
  let local = [];
  const get = getTodos ?? (() => local);
  const set = setTodos ?? ((todos) => { local = todos; });
  return {
    name: "update_todos",
    parallelSafe: false,
    description: "Track the user's requested goals for multi-step work. Send the COMPLETE current todo list each time, preserving relevant items, and update statuses as work progresses. Use pending, in_progress, or done. Mark done only when actually completed and verified where appropriate; do not invent goals or mark unfinished work done. An empty list clears it. This is an advisory plan, not permission for actions beyond the user's request.",
    parameters: {
      type: "object", properties: {
        todos: { type: "array", maxItems: MAX_TODOS, description: "Complete replacement list, in priority order.", items: { type: "object", properties: { task: { type: "string", minLength: 1, maxLength: MAX_TEXT }, status: { type: "string", enum: STATUSES } }, required: ["task", "status"], additionalProperties: false } },
      }, required: ["todos"], additionalProperties: false,
    },
    async execute(args) {
      const todos = validateTodos(args?.todos);
      await set(todos);
      return `Todo list updated:\n${formatTodos(get())}`;
    },
  };
}
