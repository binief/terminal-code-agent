/**
 * Compact tool descriptions (`toolDescriptions: "compact"`).
 *
 * The full descriptions in each tool module are detailed and example-rich
 * (about 2 200 tokens for the six core tools). Small models follow short,
 * concrete schemas better and have less context to spend on them, so this
 * module rewrites `description` and the parameter descriptions of each tool
 * to a terse form (roughly half the tokens) while keeping the schema —
 * types, constraints, required fields — and the tool behaviour unchanged.
 *
 * Parts that depend on configuration are preserved in short form: the
 * execute_command exclusions follow `commandPolicy`, delete_path mentions
 * the approval prompt only when `approval.delete_path` is "ask", and the
 * two read_file flavours (direct / delegated) keep their own wording.
 */

const ONLY = (what, never) => `the only way to ${what}; never ${never} through execute_command`;

const PARAM_DESCRIPTIONS = Object.freeze({
  read_file: {
    path: "File path relative to the workspace.",
    offset: "First line to return (1-based). Omit to read the whole file.",
    limit: "Number of lines to return from offset.",
    paths: "Up to 8 files to read for the same purpose.",
    purpose: "What you need from the file(s). Required unless offset and limit are given.",
  },
  create_or_edit_file: {
    path: "File path relative to the workspace.",
    content: "Whole file content; creates or overwrites the file.",
    old_text: "Exact existing text to replace (must occur once unless replace_all).",
    new_text: "Replacement for old_text (empty deletes it).",
    replace_all: "Replace every occurrence of old_text.",
  },
  delete_path: {
    path: "File or directory path relative to the workspace.",
    recursive: "Required to delete a non-empty directory.",
  },
  search: {
    pattern: "Text to find in file contents (a regular expression when regex is true).",
    path: "Directory or file to search in (default: whole workspace).",
    glob: 'Only files matching this glob, e.g. "*.js" or "src/**/*.ts".',
    regex: "Treat pattern as a regular expression (default false).",
    caseSensitive: "Case-sensitive matching (default false).",
    maxResults: "Maximum results (default 50).",
  },
  list_files: {
    path: "Directory to list (default: workspace root).",
    depth: "Directory levels to show (default 2).",
    glob: 'Only files matching this glob, e.g. "**/*.py".',
    include: "Normally skipped directories to expand anyway.",
    maxEntries: "Maximum lines (default 300).",
  },
  execute_command: {
    command: "Shell command to run.",
    background: "Start a managed background process; inspect or stop it with manage_process.",
    timeoutMs: null, // keeps the configured default from the full description
  },
  delegate_to_subagent: {
    task: "One self-contained task: files or directories, what to do, what to report.",
    tasks: "Up to 8 self-contained tasks, run in parallel (preferred for independent work).",
    parallel: "Run tasks in parallel (default true).",
  },
});

function describe(tool, config) {
  switch (tool.name) {
    case "manage_process":
      return "List, inspect or stop this agent's background processes. Check API readiness separately.";
    case "update_todos":
      return "For multi-step work, maintain the complete user-requested todo list. Statuses: pending, in_progress, done. Mark done only when verified; do not invent tasks. Empty list clears it.";
    case "read_file":
      return tool.delegated === true
        ? `Read files in the workspace (${ONLY("read files", "cat, type, sed -n or scripts")}). ` +
            "Either pass offset and limit to get exactly those lines of one file, or a purpose: a reader returns only what matters for it, " +
            "with line numbers, without the file entering your context. Never ask for the same file and purpose twice, and do not re-read lines you already have."
        : `Read a text file in the workspace (${ONLY("read files", "cat, type, sed -n or scripts")}). ` +
            "Omit offset and limit to read the whole file; pass both to get exactly those lines. " +
            "Read each file once and do not re-read lines you already have; if a result ends with a continuation marker, continue from the offset it names.";
    case "create_or_edit_file":
      return (
        `Create or change a file in the workspace (${ONLY("write files", "echo, sed -i or scripts")}). ` +
        "Pass content to write the whole file, or old_text and new_text to replace one exact occurrence — copy old_text verbatim from a read_file result; keep it short but unique and prefer this over rewriting a file. " +
        "Line endings are handled for you."
      );
    case "delete_path": {
      const approval = (config.approval?.delete_path ?? "ask") === "ask";
      return (
        `Delete a file or directory in the workspace (${ONLY("delete", "rm, del or rmdir")}). Non-empty directories need recursive: true; the workspace root cannot be deleted.` +
        (approval ? " The user must approve each call; if it is declined, do not retry — explain and ask how to proceed." : "")
      );
    }
    case "search":
      return (
        `Find text or files in the workspace (${ONLY("search", "grep, rg or find")}). ` +
        "With pattern: matching lines with file paths and line numbers (use them with read_file offset/limit). Without pattern: files matching glob."
      );
    case "list_files":
      return (
        `List files and directories as a tree with sizes (${ONLY("list directories", "ls, dir, tree or find")}). ` +
        "Dependency and version-control directories are skipped; levels deeper than depth are summarized. Call it once per directory."
      );
    case "execute_command": {
      const policy = config.commandPolicy ?? {};
      const notFor = [];
      if (policy.fileReads !== "allow") notFor.push("reading files (use read_file)");
      if (policy.fileWrites !== "allow") notFor.push("writing files (use create_or_edit_file)");
      if (policy.deletes !== "allow") notFor.push("deleting (use delete_path)");
      if (policy.search !== "allow") notFor.push("searching (use search)");
      if (policy.listing !== "allow") notFor.push("listing directories (use list_files)");
      const blocked = Object.values(policy).includes("block");
      return (
        "Run a shell command in the workspace: tests, builds, linters, git, package managers, scripts. Returns exit code, stdout and stderr; commands are non-interactive and time out." +
        (tool.parameters?.properties?.background ? " For servers set background=true; inspect or stop using manage_process and verify readiness separately." : "") +
        (notFor.length > 0
          ? ` Not for ${notFor.join(", ")}${blocked ? "; such commands are refused — use the named tool instead" : ""}. Follow any [policy note], [loop guard] or [hint] in a result.`
          : "")
      );
    }
    case "delegate_to_subagent":
      return (
        "Give independent parts of the work to subagents: fresh context, same tools, only their report comes back. " +
        "Use tasks (2-8 self-contained strings naming the files, what to do and what to report) to run them in parallel, or task for one. " +
        "Do not delegate trivial work; use the reports as they are."
      );
    default:
      return tool.description;
  }
}

/**
 * Return a copy of `tool` with compact descriptions. Everything else —
 * `execute`, `parallelSafe`, `delegated`, parameter schema — is unchanged.
 *
 * @param {{ name: string, description: string, parameters: object }} tool
 * @param {object} config resolved configuration
 */
export function compactTool(tool, config) {
  const paramTexts = PARAM_DESCRIPTIONS[tool.name] ?? {};
  const properties = {};
  for (const [key, schema] of Object.entries(tool.parameters?.properties ?? {})) {
    const text = paramTexts[key];
    properties[key] = typeof text === "string" ? { ...schema, description: text } : schema;
  }
  return {
    ...tool,
    description: describe(tool, config),
    parameters: { ...tool.parameters, properties },
  };
}
