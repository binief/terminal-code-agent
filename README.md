# terminal-code-agent

A minimal, configurable Node.js coding agent. The core contains **no built-in agent instructions** — everything the model is told comes from instruction files named in configuration. The agent exposes exactly five tool categories:

| Tool | Purpose |
| --- | --- |
| `read_file` | Read a text file (optionally a 1-based line slice) inside the workspace. |
| `create_or_edit_file` | Create a file, overwrite it with full `content`, or apply an exact `old_text`/`new_text` edit. |
| `search` | Search file contents (literal text or regex) and list files matching a glob. |
| `execute_command` | Run a shell command in the workspace with a timeout. |
| `delegate_to_subagent` | Hand a self-contained task to a subagent that shares the same config, workspace, instructions, and tools. |

Requires Node.js 20 or newer. There are no runtime dependencies; the LLM is called over HTTP using the built-in `fetch`.

## Quick start

1. Create or edit `config.json` (see [Configuration](#configuration) and the checked-in [`config.json`](./config.json) example).
2. Point `llm.url` at any OpenAI-compatible `/chat/completions` endpoint and set `llm.model`.
3. Put your agent instructions in files and list their paths in `instructions` (see [`instructions/base.md`](./instructions/base.md)).
4. Run the agent with a task:

```sh
node bin/terminal-code-agent.js --config config.json "List the files in this project and summarize what it does"
```

Or pipe the task on stdin / omit it for an interactive prompt:

```sh
echo "Run the test suite and fix any failures" | node bin/terminal-code-agent.js -v
```

Try it against a local Ollama server with an OpenAI-compatible endpoint:

```jsonc
// config.json
{
  "instructions": ["instructions/base.md", "instructions/project.md"],
  "llm": { "url": "http://localhost:11434/v1/chat/completions", "model": "qwen2.5-coder:7b" },
  "contextLimit": 32000
}
```

```sh
node bin/terminal-code-agent.js "Summarize README.md"
```

### CLI options

| Option | Meaning |
| --- | --- |
| `-c, --config <file>` | Path to a JSON configuration file (default: `config.json`). |
| `-w, --workspace <dir>` | Override `workspace` from the config file (resolved against the current directory). |
| `-v, --verbose` | Print LLM requests, context trimming, tool calls and results to stderr. |
| `-h, --help` / `-V, --version` | Help / version. |

Exit codes: `2` configuration error, `3` LLM error, `4` agent error (e.g. step limit reached), `1` unexpected.

## Programmatic use

Configuration can come from a file **or** an object — the result is the same resolved config:

```js
import { loadConfig, createAgent } from "terminal-code-agent";

// From a file:
const config = await loadConfig({ configFile: "config.json" });

// Or programmatically:
const config = await loadConfig({
  config: {
    instructions: ["instructions/base.md", "instructions/project.md"],
    llm: { url: "http://localhost:11434/v1/chat/completions", model: "qwen2.5-coder:7b" },
    contextLimit: 32000,
    workspace: process.cwd(),
  },
});

const agent = createAgent({ config });
const answer = await agent.run("List every TODO comment in src/ and summarize them");
console.log(answer);
```

`createAgent` also accepts `fetchImpl` (custom `fetch`, e.g. for tests or proxies) and `onEvent` (a callback receiving `llm_request`, `llm_retry`, `tool_call`, `tool_result`, `context_trimmed`, `subagent_start`, `subagent_end`, and `final` events).

Lower-level pieces are exported too: `resolveConfig`, `trimMessages`, `estimateTokens`, `chatCompletion`, `createTools`, and the error classes.

## Configuration

Configuration is a JSON object, supplied as a file (`loadConfig({ configFile })`) or as a JS object (`loadConfig({ config })`). Unknown keys are rejected with an error, so typos don't silently fall back to defaults.

### Schema

| Key | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `instructions` | `string[]` | no | `[]` | Array of instruction-file paths, loaded **in the given order** and concatenated (with one blank line between files) into the system message. Relative paths resolve against the directory containing `config.json` (or `baseDir` for programmatic config). |
| `llm` | `object` | **yes** | — | LLM endpoint settings (see below). |
| `llm.url` | `string` (URL) | **yes** | — | Absolute `http://` or `https://` URL of an OpenAI-compatible chat-completions endpoint, e.g. `https://api.openai.com/v1/chat/completions`. |
| `llm.model` | `string` | no | — (omitted from request) | Model name sent as `model` in the request body. |
| `llm.apiKey` | `string` | no | — | Literal API key, sent as `Authorization: Bearer <key>`. Avoid committing secrets. |
| `llm.apiKeyEnv` | `string` | no | — | Name of an environment variable to read the API key from. If set but missing/empty at load time, config loading fails. Mutually exclusive with `apiKey`. |
| `llm.headers` | `object<string,string>` | no | `{}` | Extra request headers. `Authorization` is only added from the key if not already present (case-insensitive). |
| `llm.timeoutMs` | `integer ≥ 1` | no | `120000` | Per-request timeout in milliseconds. |
| `llm.maxRetries` | `integer 0–10` | no | `0` | Retries for network errors and retryable HTTP statuses (408, 409, 425, 429, 5xx) with exponential backoff. |
| `contextLimit` | `integer ≥ 1` | no | `128000` | Context budget in **tokens** (see [Context limit](#context-limit)). |
| `workspace` | `string` | no | `"."` | Directory the tools operate in and `execute_command` runs in. Relative to the config file's directory (or `baseDir`). Must exist. |
| `maxSteps` | `integer ≥ 1` | no | `24` | Maximum LLM calls for the top-level agent before failing with an agent error. |
| `commandTimeoutMs` | `integer ≥ 1` | no | `30000` | Default timeout for `execute_command` (a tool call may override it per command, up to 600000 ms). |
| `maxToolOutputChars` | `integer 100–10000000` | no | `24000` | Maximum characters returned to the model from a single tool result; longer output is truncated with a marker. |
| `subagent.maxDepth` | `integer 0–5` | no | `2` | Maximum delegation depth. `0` disables delegation (the tool returns a clear error). |
| `subagent.maxSteps` | `integer ≥ 1` | no | `12` | Maximum LLM calls for a subagent run. |

`llm` accepts `apiKey` **or** `apiKeyEnv`, not both. No other keys are allowed at any level.

### Instruction files

`instructions` is an array of file paths loaded in order:

```json
{
  "instructions": ["instructions/base.md", "instructions/project.md"]
}
```

- Paths are resolved against the directory of the config file (for programmatic configs, against `baseDir`, which defaults to `process.cwd()`).
- Each path must exist, be a readable regular file, and be readable as UTF-8 text. Missing files, directories, and permission errors fail configuration loading with a `ConfigError` naming the path and array index.
- File contents are concatenated in array order with a blank line between files. Files are used verbatim — no headers, separators, or built-in text are injected.
- If the array is empty or omitted, **no system message is sent at all**. The agent never adds instructions of its own.
- If the combined instructions alone exceed `contextLimit`, config loading fails with an error describing the sizes involved.

### LLM endpoint

`llm.url` must be an absolute `http://` or `https://` URL; anything else (relative path, `ftp://`, malformed string) fails at config load time. The agent POSTs a standard OpenAI-compatible JSON body:

```json
{
  "model": "…",
  "messages": [
    { "role": "system", "content": "…" },
    { "role": "user", "content": "…" },
    { "role": "assistant", "content": "", "tool_calls": [{ "id": "call_1", "type": "function", "function": { "name": "search", "arguments": "{\"pattern\":\"foo\"}" } }] },
    { "role": "tool", "tool_call_id": "call_1", "name": "search", "content": "…" }
  ],
  "tools": [{ "type": "function", "function": { "name": "read_file", "description": "…", "parameters": { "type": "object", "…": "…" } } }],
  "tool_choice": "auto"
}
```

and expects a standard chat-completions response: `{"choices":[{"message":{"role":"assistant","content":null,"tool_calls":[…]}}]}`. Both string `content` and content-part arrays are accepted; tool arguments may be a JSON string or object. Requests are **non-streaming** (`"stream": false`). Tests can pass any `fetchImpl` to `chatCompletion`/`createAgent`.

## Context limit

`contextLimit` is the total conversation budget in **tokens**, covering the system message (your instruction files), user messages, assistant messages, and tool results sent to the LLM.

- **Unit:** tokens. There is no tokenizer dependency, so counts are deterministic estimates: `ceil(UTF-8 bytes / 4)` (`CHARS_PER_TOKEN = 4`) per string / JSON payload, plus `4` tokens overhead per message. This is the usual rule of thumb and errs on the safe side for English prose and source code.
- **Behavior:** before every LLM request, messages are trimmed to fit `contextLimit`:
  1. Leading `system` message(s) (your instruction files) are always kept intact.
  2. The first user message (the task prompt) is pinned when it fits alongside the system message, so a large tool result can never push the original task out of context.
  3. Assistant tool-call messages and their matching `tool` results are kept or dropped as an atomic group, so an orphaned tool result is never sent.
  4. Starting from the newest group, earlier groups are added while the estimate fits; the oldest un-pinned groups are dropped first.
  5. If even the newest kept group exceeds the budget, the largest text content among kept non-system messages is truncated (UTF-8-safe, with a `[truncated to fit context limit]` marker) until the estimate fits. If only overhead remains, non-system messages are dropped and the system message alone is sent.
- **Visibility:** each trim emits a `context_trimmed` event; run with `--verbose` to see `dropped`/`truncated` counts and the estimated `tokens` against `contextLimit`.
- If the instructions alone exceed `contextLimit`, configuration loading fails rather than silently truncating your system prompt.

## Tools

All file paths are validated to stay inside `workspace`; path traversal (`../`) is rejected. Tool failures are returned to the model as `Error: …` results so it can recover.

- **`read_file { path, offset?, limit? }`** — reads up to 2 MiB of UTF-8 text. Rejects directories and binary files (NUL byte detected). `offset`/`limit` are 1-based line numbers. Output is capped at `maxToolOutputChars`.
- **`create_or_edit_file { path, content? , old_text?, new_text?, replace_all? }`** — either write full `content` (creating parent directories, overwriting existing files) or replace `old_text` with `new_text` in an existing file. An edit requires `old_text` to match exactly once unless `replace_all` is `true`; zero matches is an error.
- **`search { pattern?, path?, glob?, regex?, caseSensitive?, maxResults? }`** — searches files under `path` (default workspace root), skipping `.git`, `node_modules`, `.hg`, `.svn`, binary files, and files over 1 MiB. Literal text by default; set `regex: true` for a JavaScript regular expression. Without `pattern`, lists files matching `glob` (supports `*`, `**`, `?`). Returns `file:line: text` matches, capped at `maxResults` (default 50, max 200).
- **`execute_command { command, timeoutMs? }`** — runs a shell command with `cwd` set to `workspace` and stdin closed. Returns `exit_code`, plus `stdout`/`stderr` sections and a `timed_out` flag. On timeout the process group is killed. Captured output is capped at `maxToolOutputChars`. The tool does not throw on non-zero exit codes; the code is reported in the result.
- **`delegate_to_subagent { task }`** — runs a nested agent on `task` with a fresh conversation, the same workspace/tools/config/instructions, and its own step budget (`subagent.maxSteps`). Returns the subagent's final answer. Recursion is bounded by `subagent.maxDepth` (a tool call at or beyond the limit fails with an explanation). Subagent events are tagged with `agentDepth`.

## Validation and errors

Configuration problems throw `ConfigError` (CLI exit code 2) with a specific message:

- missing config file / unreadable file / invalid JSON;
- missing `llm` or `llm.url`; malformed URL; non-`http(s)` scheme;
- unknown keys (top-level, `llm.*`, `subagent.*`);
- wrong types or out-of-range numbers (`contextLimit` ≤ 0, non-integer values, etc.);
- `instructions` not an array, non-string entries;
- missing instruction file, instruction path is a directory, permission denied;
- `llm.apiKeyEnv` referencing an unset/empty variable; both `apiKey` and `apiKeyEnv` set;
- `workspace` not existing or not a directory;
- instructions larger than `contextLimit`.

Runtime errors use `LlmError` (network failure, timeout, non-2xx response, invalid JSON, missing choices; CLI exit 3), `AgentError` (empty task, step limit exceeded; CLI exit 4), and `ToolError` (tool validation failures, surfaced to the model as error results).

## Tests

```sh
npm test
```

The test suite uses Node's built-in test runner with a local mock HTTP server and a mock LLM — no network access or API key required. It covers config validation and instruction ordering, context trimming and truncation, all five tools, the delegation depth limit, and a full agent loop.

## Project layout

```
bin/terminal-code-agent.js   CLI entry point
src/index.js                 public library exports
src/config.js                config loading, validation, instruction loading
src/context.js               token estimation and context-budget trimming
src/llm.js                   OpenAI-compatible HTTP client
src/agent.js                 agent loop and subagent delegation
src/tools/                   the five tools (file, search, shell, subagent)
config.json                  example configuration
instructions/                example instruction files
test/                        node:test suite
test-support/                test helpers (mock OpenAI-compatible server)
```
