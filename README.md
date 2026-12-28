# terminal-code-agent

A minimal, configurable Node.js coding agent. The core contains **no built-in agent instructions** — everything the model is told comes from instruction files named in configuration. The agent exposes nine tools:

| Tool | Purpose |
| --- | --- |
| `read_file` | Read a text file inside the workspace. For the top-level agent a **reader subagent** reads the whole file and returns only the details relevant to a stated `purpose` (see [Reads through subagents](#reads-through-subagents)); subagents read directly — whole file by default, gap-free `offset` continuation for files too large for one call. |
| `create_or_edit_file` | Create a file, overwrite it with full `content`, or apply an exact `old_text`/`new_text` edit. |
| `delete_path` | Delete a file or directory — **after you approve it** at the prompt (configurable per tool with `approval`). |
| `search` | Search file contents (literal text or regex) and list files matching a glob. |
| `list_files` | Show a directory as an indented tree with file sizes — the replacement for `ls`/`dir`/`tree`/`find` in the shell. |
| `execute_command` | Run a shell command in the workspace with a timeout. |
| `delegate_to_subagent` | Hand a self-contained task to a subagent that shares the same config, workspace, instructions, and core tools. |
| `update_todos` | Maintain an advisory session plan with pending, in-progress and done statuses. |
| `manage_process` | List, inspect, and stop managed background processes started by this agent. |

Requires Node.js 20 or newer. There are no runtime dependencies; the LLM is called over HTTP using the built-in `fetch`.

## Quick start

1. Copy the checked-in [`config.json`](./config.json) example to **`config.local.json`** and edit that (see [Configuration](#configuration)). `*.local.json` is git-ignored and is picked up automatically when present, so your server URL, API key and workspace path survive `git pull` and never land in a commit. Editing `config.json` itself works too, but it is a tracked file: a pull that touches it will conflict with (or ask you to discard) your local changes.
2. Point `llm.url` at any OpenAI-compatible `/chat/completions` endpoint and set `llm.model`.
3. Put your agent instructions in files and list their paths in `instructions`. The shipped examples live in [`instructions_examples/`](./instructions_examples/); copy that folder to **`instructions/`** (git-ignored, like `config.local.json`) and edit the copies, so your own rules survive `git pull` too:

   ```sh
   cp -r instructions_examples instructions      # Windows: xcopy /E /I instructions_examples instructions
   ```

   and in `config.local.json`: `"instructions": ["instructions/base.md", "instructions/project.md"]`. The example `config.json` lists the `instructions_examples/` files so that a fresh clone works unchanged.
4. Run the agent. On a terminal it opens an interactive chat session that stays open for continuous follow-up messages, and responses stream to the terminal as they are generated:

```sh
$ node bin/terminal-code-agent.js --config config.json "List the files in this project and summarize what it does"
# …streamed answer…
> now create a README section for the new tool
# …streamed answer, with the previous turn still in context…
> /exit
```

You can also pass the initial task as an argument or start chatting right away with no argument:

```sh
node bin/terminal-code-agent.js --config config.json
```

For scripts and pipelines, pipe the task on stdin (or pass `--once`); the process runs the single task, prints the answer, and exits:

```sh
echo "Run the test suite and fix any failures" | node bin/terminal-code-agent.js -v
node bin/terminal-code-agent.js --once "Summarize README.md"
```

Try it against a local Ollama server with an OpenAI-compatible endpoint:

```jsonc
// config.json
{
  "instructions": ["instructions_examples/base.md", "instructions_examples/project.md"],
  "llm": { "url": "http://localhost:11434/v1/chat/completions", "model": "qwen2.5-coder:7b" },
  "contextLimit": 32000
}
```

```sh
node bin/terminal-code-agent.js "Summarize README.md"
```

Or use your GitHub Copilot subscription — sign in once and the login writes a `config.local.json` with `"llm": { "provider": "copilot" }` for you (no URL or API key needed; see [GitHub Copilot](#github-copilot)):

```sh
node bin/terminal-code-agent.js copilot login
node bin/terminal-code-agent.js "Summarize README.md"
```

### CLI options

| Option | Meaning |
| --- | --- |
| `-c, --config <file>` | Path to a JSON configuration file. Default: `config.local.json` when it exists in the current directory, else `config.json`; the `TERMINAL_CODE_AGENT_CONFIG` environment variable overrides the default. |
| `-w, --workspace <dir>` | Override `workspace` from the config file (resolved against the current directory). |
| `-v, --verbose` | Print LLM requests, context trimming, full tool-call arguments and results to stderr (instead of the short per-tool summaries). |
| `--sub-lines <n\|all>` | How many lines of each subagent thinking/answer block the chat view shows before summarizing the rest as `… (N more lines; …)`. `all` shows every line while keeping the normal (non-verbose) view. Overrides `subagent.showLines` (default 20). |
| `-s, --stream` / `--no-stream` | Force streaming on/off for this run (default comes from `llm.stream`, which defaults to `true`). |
| `--no-thinking` | Hide the model's thinking (reasoning) blocks; they are shown by default. See [Thinking and answer blocks](#thinking-and-answer-blocks). |
| `copilot <login\|status\|logout\|models>` | GitHub Copilot sign-in and account commands; see [GitHub Copilot](#github-copilot). |
| `--color[=auto\|always\|never]`, `--no-color` | Colored output. Default: the `color` config setting, then `auto` (on when stderr is a terminal, off when piped or when `NO_COLOR` is set). `--no-color` gives plain, uncolored text. See [Colors and separators](#colors-and-separators). |
| `--markdown` / `--no-markdown` | Render the model's Markdown (bold, inline code, fenced code, headings, bullets, quotes) in the terminal, or show it raw. Default: the `markdown` config setting (`true`), which renders on terminals only. See [Markdown rendering](#markdown-rendering). |
| `--timeout <ms>` / `--connect-timeout <ms>` | Override `llm.timeoutMs` / `llm.connectTimeoutMs` for this run (see [Timeouts and unavailable servers](#timeouts-and-unavailable-servers)). |
| `--once` | Single-run mode: run the task (or piped stdin) once, print the answer, and exit — even on a terminal. |
| `--chat` | Stay in chat mode after the task even when stdin is not a terminal (useful for scripted multi-turn tests). |
| `-y, --yes` | Approve every tool call that would otherwise wait for your confirmation (`approval` in config; by default `delete_path`). For scripts and CI — see [Approval](#approval). |
| `--cache` / `--no-cache` | Enable / disable the reader-report cache for this run (off by default). See [Report cache](#report-cache). |
| `--resume[=<id>]` | Restore a saved session before starting: the latest one for this workspace, or the given id. In chat mode you then continue the restored conversation (`/continue` if it was interrupted); with `--once` and no task it continues the interrupted work, with a task it sends the task as a follow-up. See [Saved sessions](#saved-sessions). |
| `--no-session` | Do not save or restore sessions for this run (`session.enabled` in config). |
| `--no-config` | With `copilot login` only: sign in without creating or updating `config.local.json`. See [GitHub Copilot](#github-copilot). |
| `--map` / `--no-map` | Enable / disable the project map for this run (off by default). See [Project map](#project-map). |
| `cache <status\|clear>` | Show where reader reports are cached and how much is stored, or delete them all; see [Report cache](#report-cache). |
| `--delegate` | Run the task through subagents explicitly instead of letting the model decide: `terminal-code-agent --delegate "Summarize src/db/ | Run npm test and report failures"` fans out one subagent per ` \| `-separated part, then the model integrates the reports. See [Making the model delegate](#making-the-model-delegate). |
| `-h, --help` / `-V, --version` | Help / version. |

Exit codes: `2` configuration error, `3` LLM error (including unreachable servers and timeouts), `4` agent error (e.g. step limit reached), `1` unexpected, `130` interrupted.

### Modes: chat vs single-run

- **Terminal (stdin is a TTY): chat mode.** The agent starts an interactive session and stays open. If a task argument was given it runs first, then the `> ` prompt accepts follow-up messages. History is kept across turns, so later messages can refer back to earlier ones and to files/commands from previous turns (older messages are dropped only when `contextLimit` requires it; see [Context limit](#context-limit)). Type `/exit` (or `/quit`, or press Ctrl-D) to leave. Ctrl-C while a task is running interrupts just that task and returns you to the prompt without exiting; Ctrl-C at an idle prompt exits the chat. An interrupted (or failed) task is **resumable**: its progress so far stays in the history, the status line says `Type /continue to resume, or /new to start over.`, and `/continue` (or simply your next message) picks up where it stopped instead of starting over. The conversation is also [saved to disk after every turn](#saved-sessions), so `/continue` (or `--resume`) still works after you close and reopen the CLI.
- **Not a terminal (piped/redirected stdin): single-run mode.** The task is taken from the task argument or read from stdin, run once, the answer is written to stdout, and the process exits. This keeps `echo "..." | terminal-code-agent` and CI usage simple. Pass `--chat` to force the persistent chat loop with piped input, or `--once` to force single-run on a terminal.

Chat commands (in chat mode):

| Command | Meaning |
| --- | --- |
| `/help` | Show chat command help. |
| `/paste` | Enter a multiline instruction; finish with `/end` on a line by itself. |
| `/compact` | Preserve user instructions and summarize the conversation into a new session, keeping the original saved. |
| `/handoff` | Show the compacted user instructions and AI-generated handoff. |
| `/goal` | Show preserved user instructions verbatim, excluding automatic continuations and model-authored plans. Later messages may clarify earlier ones. |
| `/new` (also `/reset`, `/clear`) | Start a new conversation; history is cleared and the next message begins fresh with your configured instructions. |
| `/continue` (also `/resume`) | Resume the last interrupted or failed task from where it stopped. In a fresh chat it restores the last saved session that was interrupted — so it still works after closing and reopening the CLI (see [Continuing after an interruption](#continuing-after-an-interruption)). |
| `/steer <text>` | In an interactive terminal chat while a turn is running, queue direction for the next safe boundary. In-flight tools finish; calls not yet started are skipped. Approval prompts still take priority: answer the prompt before steering. |
| `/sessions` | List the sessions saved for this workspace (id, age, turns, last task, whether it was interrupted). See [Saved sessions](#saved-sessions). |
| `/load [id]` | Restore a saved session (the latest when no id is given) and continue it; the current conversation stays saved under its own id. |
| `/delegate <task> [ \| <task> …]` | Run the task(s) through subagents explicitly — one subagent per ` \| `-separated part, in parallel — and let the model integrate the reports (see [Making the model delegate](#making-the-model-delegate)). |
| `/tools` | List the tools offered to the model and whether subagents are enabled (also printed in the chat banner). |
| `/todo` (also `/todos`) | Show the current session todo list. |
| `/processes` | List managed processes and their status. |
| `/stop_process <id>` | Stop a managed process. |
| `/approve [tool]` | Show which tools ask for your approval and which you have already allowed for this session; `/approve delete_path` stops asking for that tool until `/exit`. See [Approval](#approval). |
| `/map` | Print the project map the model sees pinned at the top of every request (built on demand before the first message). See [Project map](#project-map). |
| `/notes` | Show persistent task notes and their location when enabled. See [Task notes](#task-notes). |
| `/notes-skip` | Explicitly discard pending automatic notes after a save failure. |
| `/permissions` | Print the `permissions` rules in effect (deny / ask / allow). See [Permissions](#permissions). |
| `/stream [on\|off]` | Show or toggle streaming for subsequent requests. |
| `/thinking [on\|off]` | Show or hide the model's thinking blocks (also `/think`). |
| `/exit` (also `/quit`) | Leave the chat. Ctrl-D also exits. |

For multiline instructions, paste directly in a terminal that supports bracketed paste, then press Enter to submit the whole message. In other terminals, type `/paste` and press Enter, paste or type your text, then enter `/end` on a separate line. Lines inside `/paste` are treated as text, not commands; Ctrl-D cancels an unfinished instruction. Piped `--chat` input remains one message per line unless you use `/paste`.

Structured output (streamed content, final answers, and the text a model says alongside its tool calls) goes to stdout; thinking blocks, tool-call notices, errors, and (with `--verbose`) progress events go to stderr. At the end of each turn, stderr also shows the last top-level model request's output throughput in tokens/s and the configured context budget in tokens. Throughput is provider-reported output tokens divided by full request elapsed time, including network/prompt latency and retries; it is not a pure model decoding speed. It shows `unavailable` if the provider did not report output tokens or no request completed. Some streaming endpoints omit usage; where supported, configure `llm.extraBody.stream_options` to request it. The configured context budget is not proof of the model server's actual context capacity. In chat mode an error on one turn (LLM failure, step limit, etc.) is printed and the session continues with the next message.

While the agent works, each tool call prints a one-line summary to stderr so you can see what is happening without `--verbose`:

```text
· read_file: src/agent.js (lines 1-80)
· search: "TODO" in src glob=*.js
· create_or_edit_file: note.txt (write, 128 chars)
· create_or_edit_file: src/app.js (replace "oldFn")
· execute_command: npm test
· delegate_to_subagent: inspect the failing tests
  ✗ File not found: missing.txt          ← shown indented under a failed tool call
```

When work is delegated to subagents, each subagent gets an id (`sub-1`, `sub-2`, …) and lines show its lifecycle — queued (waiting for a concurrency slot), started, and finished with duration — and its nested tool calls are attributed to it behind a `│` rail:

```text
· delegate_to_subagent: 4 subagents: INVESTIGATE auth | INVESTIGATE db | INVESTIGATE ui | INVESTIGATE api
▶ sub-1 (1/4) started (1 running): INVESTIGATE auth
▶ sub-2 (2/4) started (2 running): INVESTIGATE db
… sub-3 (3/4) queued: INVESTIGATE ui (waiting for a free slot, max 2)
… sub-4 (4/4) queued: INVESTIGATE api (waiting for a free slot, max 2)
    │ sub-1 · search: "auth"
    │ sub-2 · search: "db"
✓ sub-1 (1/4) finished in 819ms: INVESTIGATE auth
▶ sub-3 (3/4) started (2 running): INVESTIGATE ui
✓ sub-2 (2/4) finished in 822ms: INVESTIGATE db
▶ sub-4 (4/4) started (2 running): INVESTIGATE api
    │ sub-3 · search: "ui"
    │ sub-4 · search: "api"
✓ sub-3 (3/4) finished in 810ms: INVESTIGATE ui
✓ sub-4 (4/4) finished in 810ms: INVESTIGATE api
```

The `(i/n)` is the task's position in the `tasks` list, `running` is how many subagents are active at that moment, and `queued` lines appear only when a task has to wait for `subagent.maxConcurrency`. Tasks run **in parallel** up to the concurrency limit and start in order as slots free up; with `parallel: false` (or single `task`) the lifecycle lines appear one after another (`▶ sub-1 started` → `✓ sub-1 finished` → `▶ sub-2 started` …), and the delegation summary reads `N subagents (sequential): …`. Single delegations (`task`) show `▶ sub-1 started (1 running): …` / `✓ sub-1 finished in 10ms: …`. A failed subagent shows `✗ sub-2 failed: <reason> …`.

`--verbose` replaces these with the full bracketed events, tagged with the subagent id when emitted from a subagent: `[subagent] sub-1 start (depth 1, 1 running): …`, `[tool] [sub-1] read_file {…}`, `[llm] [sub-1] request …`, `[context] [sub-1] trimmed …`. The summaries are produced by `summarizeToolCall(name, args)` from `src/format.js`, which is also exported for programmatic use.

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

const agent = createAgent({
  config,
  onEvent: (event) => {
    if (event.type === "llm_delta") process.stdout.write(event.text); // streamed tokens
  },
});
const answer = await agent.run("List every TODO comment in src/ and summarize them");
console.log(answer);

// The same agent keeps the conversation, so follow-ups see earlier turns:
const followUp = await agent.run("Now turn those into a checklist in TODO.md");
agent.reset(); // start a fresh conversation if needed
await agent.close(); // stop any managed background processes when done
```

- **Streaming:** `createAgent({ stream })` overrides `config.llm.stream` (default `true`). Streamed content is emitted as `llm_delta` events (`{ type: "llm_delta", step, text }`) and the completed answer is still returned by `run()`. Streamed reasoning arrives as `llm_thinking_delta` events, and every step with reasoning also emits one `llm_thinking` event (`{ step, content, streamed }`) after the response — see [Thinking and answer blocks](#thinking-and-answer-blocks). With `stream: false`, one non-streaming request is made per step and no `llm_delta` events fire. `run(message, { stream, signal })` can override both per call; `signal` is an `AbortSignal` that aborts the request or kills a running `execute_command` process group and rejects with an `AgentError`.
- **Multi-turn:** `agent.messages` is the persistent conversation history (OpenAI message shape). Each `run(message)` appends the user message and the assistant/tool messages for that turn; `agent.reset()` clears it. A turn that fails before any assistant output is recorded is rolled back, leaving earlier turns intact. Subagents started via `delegate_to_subagent` always get a fresh conversation.
- **Continuing after an interruption:** when a `run()` is aborted or fails after it made progress, `agent.canContinue` becomes `true` and `agent.continueRun({ stream, signal, message })` resumes it (default message: `Continue the interrupted work from where it stopped.`; rejects with `AgentError` when there is nothing to continue). Details in [Continuing after an interruption](#continuing-after-an-interruption).
- `createAgent` also accepts `approve` — an `async ({ name, arguments, summary, agentDepth, subagentId?, signal }) => boolean` handler asked before every call of a tool whose `approval[name]` is `"ask"` (return `true` to run it; without a handler such calls are refused and the model is told the run cannot ask; see [Approval](#approval)) — `fetchImpl` (custom `fetch`, e.g. for tests or proxies) and `onEvent` (receiving `llm_request`, `llm_delta`, `llm_thinking_delta`, `llm_thinking`, `llm_response`, `llm_retry`, `tool_call`, `tool_result`, `approval_request`, `approval_result`, `permission_denied`, `loop_guard`, `tool_call_repaired`, `tool_call_reminder`, `context_trimmed`, `project_map`, `report_cache`, `subagent_queued`, `subagent_start`, `subagent_end`, `assistant`, and `final` events; `tool_call`/`tool_result` events carry `parallel: true` when the call is part of a concurrent batch, and every event emitted from inside a subagent carries `agentDepth` and a `subagentId` such as `sub-1`). `subagent_queued`/`subagent_start`/`subagent_end` also carry `subagentId`, `depth`, `task`, `index`/`total` (position in a `tasks` fan-out), and `subagent_start` carries `running` (active subagent count); `subagent_end` carries `ok`, `durationMs`, and `reportChars` or `error`. `groupToolCalls(toolCalls, tools, parallelEnabled)` is exported for inspecting how a turn's calls will be batched.

Subagents are controlled by the `subagent` config section: `agent.runSubagent(task, depth)` runs one, and `agent.runSubagents(tasks, depth)` fans out several through the concurrency limiter (`subagent.maxConcurrency`). With `subagent.enabled: false` both reject and `delegate_to_subagent` is absent from `agent.tools`. To delegate **without** relying on the model to choose it, pass `run(message, { delegate: ["task A", "task B"] })` (or a single string): the agent records a `delegate_to_subagent` call with those tasks, runs the subagents first, and only then asks the model, which continues from the reports (a `delegate_explicit` event is emitted; `AgentError` if subagents are disabled, more than 8 tasks, or an empty task). `llm_request` events carry `tools` (the tool names offered), so you can verify `delegate_to_subagent` is being sent. `llm_response` events include provider `usage` (when available) and full request `durationMs` for consumers that want to calculate throughput.

Lower-level pieces are exported too: `resolveConfig`, `trimMessages`, `estimateTokens`, `chatCompletion`, `streamChatCompletion`, `createTools`, and the error classes.

## Configuration

Configuration is a JSON object, supplied as a file (`loadConfig({ configFile })`) or as a JS object (`loadConfig({ config })`). Unknown keys are rejected with an error, so typos don't silently fall back to defaults.

### Schema

| Key | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `instructions` | `string[]` | no | `[]` | Array of instruction-file paths, loaded **in the given order** and concatenated (with one blank line between files) into the system message. Relative paths resolve against the directory containing `config.json` (or `baseDir` for programmatic config). |
| `llm` | `object` | **yes** | — | LLM endpoint settings (see below). |
| `llm.provider` | `"openai" \| "copilot"` | no | `"openai"` | `"openai"`: any OpenAI-compatible endpoint given by `llm.url`. `"copilot"`: GitHub Copilot, authenticated with `terminal-code-agent copilot login` — see [GitHub Copilot](#github-copilot). |
| `llm.url` | `string` (URL) | **yes** unless `provider` is `"copilot"` | — (Copilot: endpoint from the token exchange) | Absolute `http://` or `https://` URL of an OpenAI-compatible chat-completions endpoint, e.g. `https://api.openai.com/v1/chat/completions`. With `provider: "copilot"` it is optional and overrides the Copilot API URL (e.g. for a proxy). |
| `llm.model` | `string` | no | — (omitted from request); `"gpt-4.1"` for Copilot | Model name sent as `model` in the request body. |
| `llm.apiKey` | `string` | no | — | Literal API key, sent as `Authorization: Bearer <key>`. Avoid committing secrets. Not allowed with `provider: "copilot"`. |
| `llm.apiKeyEnv` | `string` | no | — | Name of an environment variable to read the API key from. If set but missing/empty at load time, config loading fails. Mutually exclusive with `apiKey`. Not allowed with `provider: "copilot"`. |
| `llm.headers` | `object<string,string>` | no | `{}` | Extra request headers. `Authorization` is only added from the key if not already present (case-insensitive). |
| `llm.timeoutMs` | `integer ≥ 1` | no | `120000` | Response timeout in milliseconds: time allowed for the server to start answering (non-streaming: the whole response; streaming: inactivity between chunks). Reported as `no response within …ms (llm.timeoutMs)`. |
| `llm.connectTimeoutMs` | `integer ≥ 0` | no | `10000` | TCP connect timeout in milliseconds, checked before every request so an unreachable or down server fails in seconds instead of after `timeoutMs`. `0` disables the check. |
| `llm.maxRetries` | `integer 0–10` | no | `0` | Retries for network errors and retryable HTTP statuses (408, 409, 425, 429, 5xx) with exponential backoff. |
| `llm.stream` | `boolean` | no | `true` | Stream responses with `"stream": true` and Server-Sent Events. Set to `false` to wait for the full JSON response. The CLI `--stream`/`--no-stream` flags and `createAgent({ stream })` override this. |
| `llm.temperature` | `number 0–2` or `null` | no | `null` | Sampling temperature sent with every request (top-level agent, subagents and reader subagents). `null`/absent sends none, so the server's default applies. Coding work is usually best at `0`–`0.3`; the example `config.json` uses `0.2`. Setting it here and in `llm.extraBody` is a configuration error. |
| `llm.extraBody` | `object` | no | — | Extra JSON fields merged into every chat-completions request body, for server-specific options such as Ollama's `think`/`options` or `reasoning_effort`. May not set `messages`, `model`, `stream`, `tools`, or `tool_choice`. |
| `llm.promptCache` | `object` | no | `{ "enabled": false, "ttl": "provider" }` | Opt-in native prompt-cache controls for supported models and endpoints. `ttl` is `"provider"` or `"30m"`; provider retention is not controlled locally. See [Native prompt caching](#native-prompt-caching). |
| `contextLimit` | `integer ≥ 1` | no | `128000` | Context budget in **tokens** (see [Context limit](#context-limit)). |
| `workspace` | `string` | no | `"."` | Directory the tools operate in and `execute_command` runs in. Relative to the config file's directory (or `baseDir`). Must exist. |
| `maxSteps` | `integer ≥ 1` | no | `100` | Maximum LLM calls for the top-level agent in one run before failing with an agent error (the [loop guard](#loop-guard) stops genuinely stuck runs much earlier). |
| `commandTimeoutMs` | `integer ≥ 1` | no | `30000` | Default timeout for `execute_command` (a tool call may override it per command, up to 600000 ms). |
| `maxToolOutputChars` | `integer 100–10000000` | no | `24000` | Maximum characters returned to the model from a single open-ended tool result (command output, search, whole-file reads); longer output is truncated with a marker. For `read_file` the marker names the exact `offset` to continue from (see [Tools](#tools)). It does **not** apply to `read_file` calls with an explicit `offset` + `limit`: a requested line range is always returned in full. Raise it if whole files you expect to be read in one call are being split. |
| `parallelToolCalls` | `boolean` | no | `true` | Run independent tool calls from the same assistant turn concurrently (see [Parallel execution](#parallel-execution)). Set to `false` to force every tool call to run one at a time. |
| `color` | `"auto" \| "always" \| "never" \| "plain"` | no | `"auto"` | Terminal colors. `auto`: on when stderr is a terminal (unless `NO_COLOR` is set); `always`: also on pipes; `never` (alias `plain`): colorless output in the terminal's default color — no escape codes at all. `--color` / `--no-color` on the command line override it. See [Colors and separators](#colors-and-separators). |
| `markdown` | `boolean` | no | `true` | Render Markdown in answers, thinking and subagent blocks when the output is a terminal (or colors are forced). `false` shows the model's text verbatim. `--markdown` / `--no-markdown` override it. See [Markdown rendering](#markdown-rendering). |
| `toolDescriptions` | `"full" \| "compact"` | no | `"full"` | `"compact"` sends terse tool descriptions (same tools, parameters and behaviour; roughly half the tokens). For small models and short context windows. See [Small models](#small-models). |
| `toolCallReminder` | `boolean` | no | `true` | When a reply contains no tool call but describes one (`I'll start by reading app.js`, a tool call written as text), remind the model once per run to call the tool. See [Small models](#small-models). |
| `projectMap` | `object` | no | `{ "enabled": false, "maxTokens": 3000, "depth": 3 }` | A compact snapshot of the workspace (manifest facts + directory tree) included in the initial system message after the instructions and rebuilt at the start of every prompt. `maxTokens` (100–100000) is the budget — the tree depth shrinks until it fits; `depth` (1–32) the maximum tree depth. See [Project map](#project-map). |
| `session` | `object` | no | `{ "enabled": true, "dir": null, "keep": 20 }` | Saved chat sessions, stored **outside the workspace** so `/continue`, `/load` and `--resume` work after the CLI was closed. `dir`: `null` = `<user config dir>/sessions` (resolved like `cache.dir`); `keep` (1–10000) is the number of sessions kept per workspace. See [Saved sessions](#saved-sessions). |
| `taskNotes` | `object` | no | `{ "enabled": false, "batchSize": 1, "maxBytes": 6000 }` | Enable automatic session-specific notes. `batchSize` sets the number of milestones per summary; `maxBytes` limits the saved UTF-8 notes (256–65536). See [Task notes](#task-notes). |
| `cache` | `object` | no | `{ "enabled": false, "dir": null, "maxBytes": 52428800, "maxAgeDays": 30 }` | Persistent cache of reader-subagent reports, stored **outside the workspace**. `dir`: `null` = `<user config dir>/cache` (`~/.config/terminal-code-agent/cache`, `%APPDATA%\\terminal-code-agent\\cache` on Windows, or `$TERMINAL_CODE_AGENT_CONFIG_DIR/cache`); a relative path resolves against the config file's directory and `~/` against the home directory. `maxBytes` (≥ 1024) and `maxAgeDays` (1–36500) bound the cache; the least recently used reports are evicted first. See [Report cache](#report-cache). |
| `loopGuard` | `object` | no | `{ "maxUnproductiveCalls": 10 }` | `maxUnproductiveCalls`: end a run (with a resumable error) after this many consecutive unproductive calls, including repeated edit mismatches or refused re-reads. `0` disables the stop. See [Loop guard](#loop-guard). |
| `approval` | `object` | no | `{ "delete_path": "ask" }` | Which tools must be confirmed by you before each call. Keys are tool names (`read_file`, `create_or_edit_file`, `delete_path`, `search`, `list_files`, `execute_command`, `delegate_to_subagent`, `update_todos`, `manage_process`), values `"ask"` (every call is shown and waits for y/n) or `"never"`. Unknown tool names are rejected. See [Approval](#approval). |
| `permissions` | `object` | no | `{ "allow": [], "ask": [], "deny": [] }` | Path- and command-level rules that refine `approval`: strings of the form `Read(pattern)`, `Edit(pattern)`, `Delete(pattern)` (workspace-relative globs) or `Bash(pattern)` (command glob). Checked deny → ask → allow before every matching tool call; `deny` is a hard refusal and denied paths are hidden from the project map, `list_files` and `search`. Invalid rules are a configuration error. See [Permissions](#permissions). |
| `commandPolicy` | `object` | no | `{ "fileReads": "block", "fileWrites": "block", "deletes": "block", "search": "warn", "listing": "block" }` | What `execute_command` may be used for. Each of `fileReads`, `fileWrites`, `deletes`, `search`, `listing` is `"block"` (the command is refused with the right tool named), `"warn"` (it runs, with a `[policy note: …]` appended), or `"allow"`. See [Command policy](#command-policy). |
| `lineEndings` | `"auto" \| "lf" \| "crlf"` | no | `"auto"` | Line-ending convention for files **created** by `create_or_edit_file` (`auto` = the operating system's, i.e. CRLF on Windows, LF elsewhere). Edits and overwrites always keep the existing file's convention. |
| `subagent.enabled` | `boolean` | no | `true` | Enable subagents. When `false`, `delegate_to_subagent` is not registered at all (the agent exposes the six file/delete/search/listing/command tools and the todo tool) and `runSubagent`/`runSubagents` reject. |
| `subagent.maxDepth` | `integer 0–5` | no | `2` | Maximum delegation depth (how many levels of subagents may nest). `0` disables delegation with a clear tool error. |
| `subagent.maxSteps` | `integer ≥ 1` | no | `12` | Maximum LLM calls for a subagent run. Also the step budget for fan-out subagents. |
| `subagent.maxConcurrency` | `integer 1–16` | no | `4` | Maximum subagents running at the same time during a `tasks` fan-out. Extra tasks wait in a queue. |
| `subagent.contextLimit` | `integer ≥ 1` | no | inherits `contextLimit` | Context budget (tokens, same estimation as `contextLimit`) for each subagent. Subagents trim their own history to this limit, so subagent exploration does not consume the parent's context. |
| `subagent.instructions` | `string[]` | no | inherits `instructions` | Optional instruction-file array used only by subagents (same ordering/validation rules as top-level `instructions`). Omit to have subagents use the top-level instructions. |
| `subagent.maxReportChars` | `integer 100–1000000` | no | `4000` | Maximum characters of a subagent report returned to the parent (including each reader-subagent report per file). Longer reports are truncated with a marker, so fan-out results cannot flood the parent's context. |
| `subagent.delegateReads` | `boolean` | no | `true` | Route the top-level agent's `read_file` through reader subagents that return only purpose-relevant details (see [Reads through subagents](#reads-through-subagents)). `false` restores direct reads that return file content. |
| `subagent.showLines` | `integer 1–100000` or `"all"` | no | `20` | CLI only: lines of each subagent thinking/answer block shown in the chat view before the rest is summarized; `"all"` shows every line without switching to `--verbose`. The `--sub-lines` option overrides it per run. |
| `subagent.readPrompt` | `string` | no | built-in | Prompt sent to reader subagents ahead of the line-numbered file content. Must contain `{purpose}`; may use `{path}` and `{range}`. The default is exported as `DEFAULT_READ_PROMPT` and shown below. |

`llm` accepts `apiKey` **or** `apiKeyEnv`, not both. No other keys are allowed at any level.

### Instruction files

`instructions` is an array of file paths loaded in order:

```json
{
  "instructions": ["instructions/base.md", "instructions/project.md"]
}
```

- Paths are resolved against the directory of the config file (for programmatic configs, against `baseDir`, which defaults to `process.cwd()`).
- **Where to keep your files.** `instructions_examples/` holds the tracked examples and is updated by `git pull`; do not edit it in place. `instructions/` is git-ignored: copy the examples there (`cp -r instructions_examples instructions`), edit the copies, and list them in `config.local.json`. Pulling never touches `instructions/`, and nothing in it can be committed by accident.
- Each path must exist, be a readable regular file, and be readable as UTF-8 text. Missing files, directories, and permission errors fail configuration loading with a `ConfigError` naming the path and array index.
- File contents are concatenated in array order with a blank line between files. Files are used verbatim — no headers, separators, or built-in text are injected.
- If the array is empty or omitted, no instruction-file text is sent. The agent may still send a system message for the project map or temporary notes (such as a resume reminder or context note). For compatibility with strict chat templates, all system text is combined into a single system message at the beginning of each request; conversation history is not changed.
- **Keep instruction files about how to work, not about tools.** Everything the model needs to know to use a tool correctly — which tool is the only way to read, write or search; `read_file`'s `offset`/`limit` and `purpose` modes; what `execute_command` must not be used for; how to write `delegate_to_subagent` tasks — is in the tool descriptions the model receives with every request, and is kept current by the code (e.g. `execute_command` lists the exclusions of the active `commandPolicy`). The shipped [`instructions_examples/base.md`](./instructions_examples/base.md) therefore contains only execution and flow rules: understand before changing, plan and parallelize first, minimal edits, verify, react to failures and notes, resume after interruptions, summarize at the end. Put project conventions (style, test command, files to avoid) in your own file such as `instructions/project.md`.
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

and expects a standard chat-completions response: `{"choices":[{"message":{"role":"assistant","content":null,"tool_calls":[…]}}]}`. Both string `content` and content-part arrays are accepted; tool arguments may be a JSON string or object.

**Streaming:** with `llm.stream: true` (the default) requests set `"stream": true` and the client reads `text/event-stream` Server-Sent Events — `data: {"choices":[{"delta":{…}}]}` chunks terminated by `data: [DONE]`. Content deltas are emitted as they arrive; tool-call fragments are reassembled per index into complete tool calls (`id`, `name`, `arguments`). Comments (`: keep-alive`), `event:`/`id:` lines, and missing `[DONE]` markers are tolerated. If a server ignores `stream: true` and answers with a plain JSON completion, that response is accepted and emitted as a single delta. With `stream: false`, requests send `"stream": false` and expect a single JSON body. `llm.timeoutMs` bounds the whole request when non-streaming and the connection setup plus inactivity between chunks when streaming. Tests can pass any `fetchImpl` to `chatCompletion`/`streamChatCompletion`/`createAgent`.

## GitHub Copilot

The agent can use a GitHub Copilot subscription instead of a self-hosted or API-key endpoint. Setup is one step and no secret ever goes into a config file:

```bash
terminal-code-agent copilot login     # sign in to GitHub and authorize Copilot (one time)
```

A successful login also switches your personal configuration to Copilot: it creates `config.local.json` (git-ignored, seeded from `config.json` when that exists) or updates the one you already have — or the file named with `-c`/`TERMINAL_CODE_AGENT_CONFIG` — so that it contains

```json
{ "llm": { "provider": "copilot", "model": "gpt-4.1" } }
```

Everything else in the file (`workspace`, `maxSteps`, `permissions`, `llm.temperature`, …) is kept; `llm.url`, `llm.apiKey` and `llm.apiKeyEnv` are removed because Copilot does not use them, and the previous version is saved as `config.local.json.bak` (also git-ignored). Your `llm.model` is kept when your Copilot plan offers it, otherwise `gpt-4.1` is used (`copilot models` lists the options). Nothing is written when the file already uses `provider: "copilot"`, when it is not valid JSON (a hint tells you what to set), or when you pass `--no-config` — then set `"llm": { "provider": "copilot" }` yourself.

With that, `llm.url` and `llm.apiKey` are not needed (and `apiKey`/`apiKeyEnv` are rejected). `llm.model` defaults to `gpt-4.1`; everything else (`stream`, `timeoutMs`, `maxRetries`, `headers`, `extraBody`, subagents, …) works as with any other endpoint. See `examples/config.copilot.json`.

### Subcommands

| Command | What it does | Exit code |
| --- | --- | --- |
| `copilot login [--no-config]` | Runs GitHub's **device flow**: prints a URL (`https://github.com/login/device`) and a short code, waits while you approve the *GitHub Copilot* app in a browser (Ctrl-C cancels), stores the resulting GitHub token, verifies Copilot access, then writes `llm.provider "copilot"` into `config.local.json` (or the `-c` file) as described above — `--no-config` skips that last step. Works without a `config.json`. | `0` signed in with Copilot access; `3` sign-in failed / no Copilot access (the GitHub sign-in is kept so `status` can explain); `130` cancelled |
| `copilot status` | Shows the signed-in account, where the credentials come from, whether Copilot access works (API endpoint, plan, remaining session-token lifetime), and the configured model. Never prints tokens. | `0` access OK; `3` not signed in or Copilot unavailable |
| `copilot logout` | Deletes the stored credentials file. The authorization on GitHub's side stays until you revoke it under [Settings → Applications](https://github.com/settings/applications). | `0` |
| `copilot models` | Lists the chat models available to your account (`id`, name, vendor, and flags such as `[current]`, `[no tool calls]`, `[disabled by policy]`). Use an `id` as `llm.model`. | `0` |

```text
$ terminal-code-agent copilot login

To sign in, open https://github.com/login/device in a browser and enter the code:

    ABCD-1234

Waiting for you to authorize GitHub Copilot… (code valid for 15 min, Ctrl-C to cancel)
✓ Signed in as octocat. Copilot access confirmed (plan: copilot_for_individual).
  Credentials stored in ~/.config/terminal-code-agent/copilot.json (readable only by you); they are never written to a config file.
  Updated config.local.json: "llm": { "provider": "copilot", "model": "gpt-4.1" } (other settings kept).
  Removed from llm: url "http://localhost:11434/v1/chat/completions" (not used with Copilot).
  Model "qwen2.5-coder:7b" is not offered by your Copilot plan; using gpt-4.1 (`terminal-code-agent copilot models` lists the options).
  Previous version saved as config.local.json.bak.

$ terminal-code-agent copilot status
GitHub Copilot
  Signed in:  yes, as octocat, since 2026-12-15 — credentials in ~/.config/terminal-code-agent/copilot.json
  Copilot:    access OK — API https://api.individual.githubcopilot.com, plan copilot_for_individual, session token valid for 28 more min (renewed automatically)
  Config:     llm.provider "copilot", model gpt-4.1 (config.local.json)
```

### How authentication works

1. **Sign-in (once).** `copilot login` asks GitHub for a device code using the public client id of GitHub Copilot's editor integration and the minimal `read:user` scope, polls `https://github.com/login/oauth/access_token` at the interval GitHub requests (honoring `slow_down`), and receives a long-lived GitHub OAuth token. Expired codes, denied requests, and cancellation each produce a specific message and store nothing.
2. **Storage.** Only that GitHub token is persisted, as JSON in `copilot.json` under the user config directory — `$TERMINAL_CODE_AGENT_CONFIG_DIR`, else `$XDG_CONFIG_HOME/terminal-code-agent`, else `%APPDATA%\terminal-code-agent` (Windows), else `~/.config/terminal-code-agent`. The file is created with mode `0600` inside a `0700` directory, written atomically (temp file + rename), and lives outside any repository, so it cannot be committed by accident. It is never copied into `config.json` or `config.local.json` — the config file only gets `"provider": "copilot"`.
3. **Per request.** Before each LLM call the agent exchanges the GitHub token for a short-lived **Copilot session token** (`GET https://api.github.com/copilot_internal/v2/token`, ~30 minutes), caches it in memory, renews it two minutes before expiry, and sends it as `Authorization: Bearer …` to the Copilot API endpoint GitHub returns (`https://api.githubcopilot.com` or your plan's regional/business endpoint) together with the client headers Copilot expects (`Editor-Version`, `Copilot-Integration-Id: vscode-chat`, `X-Initiator: user|agent`). If the API answers `401` the cached token is dropped and the request repeated once with a fresh one. The root agent and all subagents share one session cache.
4. **Headless machines / CI.** Set `COPILOT_GITHUB_TOKEN` to a GitHub OAuth token obtained with `copilot login` elsewhere; it takes precedence over the file and is never written to disk. `copilot status` shows which source is in use and `copilot logout` reminds you if the variable is still set.

### Errors you may see

| Message | Meaning / fix |
| --- | --- |
| `Not signed in to GitHub Copilot. Run \`terminal-code-agent copilot login\` …` | No credentials file and no `COPILOT_GITHUB_TOKEN`. |
| `This GitHub account does not have access to GitHub Copilot (HTTP 403/404) …` | Signed in, but the account has no active Copilot plan (or the organization has not enabled it). Activate it at <https://github.com/settings/copilot>, or `copilot logout` and sign in with another account. |
| `GitHub rejected the GitHub token (HTTP 401): it is invalid or was revoked …` | The stored token no longer works (revoked in GitHub settings, or a stale `COPILOT_GITHUB_TOKEN`). Run `copilot login` again. |
| `Copilot token request failed: … HTTP 5xx` | GitHub-side problem; retry later. |
| `LLM endpoint https://api.githubcopilot.com/chat/completions returned HTTP 400: … model …` | The configured `llm.model` is not available to your account; pick one from `copilot models`. |
| `llm.apiKey/llm.apiKeyEnv cannot be used with llm.provider "copilot"` | Remove the key fields; Copilot authenticates through the stored sign-in. |

Credential-handling guarantees: tokens are never written to stdout/stderr (including `--verbose` event lines, which carry only sizes and names), every error message passes through a redaction step that masks `gho_…`/`ghp_…`/`github_pat_…` and Copilot `tid=…` tokens even if a server echoes them, `copilot status` reports sources and paths but never values, and the credentials file is outside the workspace and the repository. Note that Copilot's `/chat/completions` endpoint is OpenAI-compatible, so tool calls, streaming, and thinking blocks behave as described elsewhere in this README; GitHub counts requests according to your plan.

## Timeouts and unavailable servers

A run never hangs silently on a missing or stuck LLM server. Three mechanisms, all per request (top-level, subagent, and reader-subagent calls alike):

| Situation | What happens | Controlled by |
| --- | --- | --- |
| Nothing listening (`ECONNREFUSED`), unknown host, TLS error | Fails immediately: `Could not reach LLM endpoint <url>: connection refused (connect ECONNREFUSED 127.0.0.1:11434). Is the LLM server running and llm.url correct?` | — |
| Host does not answer the TCP handshake (firewall, wrong IP, machine off) | Fails after the connect timeout: `connection timed out after 10000ms (llm.connectTimeoutMs). Is the LLM server running and llm.url correct?` | `llm.connectTimeoutMs` (default 10 s), `--connect-timeout` |
| Server accepts but never answers (model still loading, overloaded, stuck proxy) | Fails after the response timeout: `no response within 120000ms (llm.timeoutMs). The server accepted the connection but did not answer in time: it may still be loading the model or be overloaded. Increase llm.timeoutMs if the model is slow to start.` While streaming, the same timer applies to inactivity between chunks (`no data for …ms`). | `llm.timeoutMs` (default 120 s), `--timeout` |

While a request is outstanding the CLI shows that it is alive: on a terminal a single dimmed line on stderr is updated every second — `⏳ waiting for qwen2.5-coder:7b… 12s (timeout 120s)` — and erased as soon as the first token, thinking, tool call, or error arrives; when stderr is not a terminal (logs, CI) one plain line is printed after 5 s and then every 30 s. Ctrl-C aborts the pending request at any time. When the run ends the process exits immediately, even if a half-open connection to an unreachable host is still pending.

`llm.timeoutMs` is the only client-side limit. Node's built-in fetch would otherwise give up after 300 s without response headers (`Headers Timeout Error`, `UND_ERR_HEADERS_TIMEOUT`) or 300 s without body data, whatever the AbortSignal says; the agent sends its LLM requests through a dispatcher with those limits disabled, so a CPU-bound model that needs ten minutes before its first token works with `"timeoutMs": 900000` (make sure every proxy in between — e.g. nginx `proxy_read_timeout` — allows it too). Should the limit ever apply (a runtime without undici's dispatcher), the error says so instead of printing the raw `Headers Timeout Error`.

Tips: a local model's first request after startup may take longer than later ones because the server loads weights — keep `llm.timeoutMs` generous (the default 120 s is usually fine) and let the short `connectTimeoutMs` catch the "server is simply not running" case. `llm.maxRetries` retries connection failures and retryable HTTP statuses with backoff (never after streamed output has started). Exit code `3` signals an LLM error in single-run mode; in chat mode the error is printed and the session continues.

## Thinking and answer blocks

Reasoning models ("thinking" models such as Qwen3, DeepSeek-R1, gpt-oss, or any model that emits `<think>` tags) return their reasoning separately from the answer. The agent understands all the common shapes:

- a `reasoning`, `reasoning_content`, or `thinking` field on the message (non-streaming) or on each delta (streaming) — Ollama, DeepSeek, vLLM, llama.cpp, LM Studio;
- inline `<think>…</think>` blocks in the content, including when a tag is split across streamed chunks. They are removed from the content, so the answer and the conversation history never contain the tags.

Reasoning is **never sent back to the model**: `agent.messages` holds only the answer content (and tool calls), exactly as before.

**CLI.** Thinking is shown by default as a dimmed rail block on stderr, streamed live when streaming is on, followed by the answer on stdout:

```text
┌ thinking
│ The user wants the connect() signature. I should read db.py
│ with a precise purpose rather than guessing.
└ thought for 4.2s
· read_file: db.py — exact signature of connect()
┌ thinking
│ I have what I need; answer concisely.
└ thought for 1.1s
connect(url: str, *, timeout: float = 5.0) -> Driver
```

The text a model says *alongside* its tool calls ("Let me check the file first.") is part of the answer and is printed on stdout as well — streamed as it arrives, or as a block per step with `--no-stream` (previously it was dropped in non-streaming mode). Because thinking goes to stderr, `terminal-code-agent "…" > answer.txt` still captures only the answer.

**Subagents** (task subagents and reader subagents) show their thinking and their answers too, **live while they stream**, on stderr with the same rail prefix as their tool lines. Because several subagents run at once, their output is line-buffered: each line is printed as soon as it is complete (a long line without a newline is flushed early at a word boundary after ~100 characters), so lines from different subagents never interleave mid-sentence. With `--no-stream` the same blocks appear whole at the end of each step.

```text
▶ sub-1 started (1 running): SUB one
    │ sub-1 ┌ thinking
    │ sub-1 │ Subtask: inspect db.py. Use read_file.
    │ sub-1 └
    │ sub-1 ▸ I will check the file.
    │ sub-1 · read_file: db.py
    │ sub-1 ▸ Report: db.py defines connect(url) returning Driver(url).
✓ sub-1 finished in 1.2s: SUB one
```

`▸` lines are what the subagent said in that step (text alongside its tool calls) and its final report; a reader subagent's `▸` line is the report it returned to the main agent. In normal mode a block longer than `subagent.showLines` lines (default 20) is cut with `… (N more lines; --sub-lines all or "subagent.showLines": "all" shows all)` (while streaming, lines beyond the cap are counted and the note is printed when the block closes). Set `"subagent": { "showLines": "all" }` in your config — or pass `--sub-lines all` / `--sub-lines 60` for one run — to see the whole blocks in the normal chat view; `--verbose` always shows every line but also switches to the full event log. `--no-thinking` (or `/thinking off` in chat) hides thinking blocks everywhere (answers stay); `--verbose` additionally logs `[llm] [sub-2] thinking (N chars): …`, `[llm] [sub-2] says …`, and `[llm] [sub-2] report …` summary lines.

**Programmatic.** `llm_thinking_delta` (`{ step, text }`) fires as reasoning streams; `llm_thinking` (`{ step, content, streamed }`) fires once per step with the complete reasoning, after `llm_response` and before that step's `tool_call` events. `streamChatCompletion` accepts `onReasoning(text)` next to `onDelta(text)`, and both `chatCompletion` and `streamChatCompletion` return `reasoning` next to `content`. `createThinkTagSplitter()` / `splitThinkTags()` are exported.

**Enabling thinking on the server.** Some servers need a flag: Ollama's `think` or `reasoning_effort`, OpenAI's `reasoning_effort`, vLLM/llama.cpp `chat_template_kwargs`. Use `llm.extraBody` to pass such fields verbatim, e.g.

```json
"llm": { "url": "http://localhost:11434/v1/chat/completions", "model": "qwen3:8b", "extraBody": { "think": true } }
```

## Markdown rendering

Models write Markdown, and raw markers (`**bold**`, `` `code` ``, ```` ``` ```` fences, `#`, `-`) are noise in a terminal. On a terminal the agent renders them as it streams, in the answer, in thinking blocks and in subagent `│ sub-1` lines alike:

| Markdown | Shown as |
| --- | --- |
| `**bold**` | **bold** (ANSI bold) |
| `` `code` `` | `code` in the tool color (soft aqua) |
| `# Heading` … `###### Heading` | bold line, markers removed |
| `- item`, `* item`, `+ item` | `• item` (nesting kept) |
| `> quote` | `│ quote` in gray |
| `---` / `***` | a gray rule |
| ```` ```python … ``` ```` | `── python ──…` rule, lines with a gray `│` rail, closing rule — the code itself is left untouched |

Numbered lists, links, tables, italics and underscores pass through unchanged (so `snake_case`, `a*b` and `2 ** 3` are never mangled). Rendering is streaming-safe: prose is printed the moment it arrives, only an open `**` or backtick holds the few characters that follow until its closing marker shows up (or the line ends — an unmatched marker is printed literally, so nothing is lost). Inside a thinking block the styled spans keep the block's color around them.

Markdown is rendered only when the output is a terminal (or colors are forced on with `--color` / `FORCE_COLOR`), so `terminal-code-agent "…" > answer.md` and piped output stay **byte-for-byte what the model wrote**. `--markdown` forces rendering on a pipe (without colors it still tidies bullets, headings and fences and drops the markers), `--no-markdown` or `"markdown": false` in the config shows the raw text everywhere.

## Colors and separators

Each kind of activity has one color and one glyph, used the same way everywhere it appears — at the top level, inside subagents, and in `--verbose` event lines — so a conversation can be followed at a glance:

| Activity | Glyph | Color (256-color terminals) | Fallback (16 colors) |
| --- | --- | --- | --- |
| Model thinking | `┌ thinking` / `│ …` / `└ thought for 1.2s` | light steel blue (`110`) | bright blue |
| Tool calls | `· read_file: db.py` | soft aqua (`80`) | bright cyan |
| Tool failures, LLM/agent errors, failed subagents | `✗ …`, `LLM error: …` | light coral (`210`) | bright red |
| Subagent lifecycle | `▶ sub-1 started`, `✓ sub-1 finished` | soft green (`114`) | bright green |
| Subagent rail, queued subagents, waiting indicator, hints, banner | `│ sub-1 …`, `… queued`, `⏳ waiting…`, `(interrupted)` | gray (`245`) | bright black |
| Chat text (the model's answer, text alongside tool calls, `▸` subagent answers) | — | terminal default | terminal default |
| Chat prompt | `> ` | bold soft green | bold bright green |

A dim rule (`──────…`) separates a stretch of progress lines (thinking, tool calls, subagents) from the chat text that follows it, so a turn reads as *thinking → tools → answer*; in chat mode a blank line separates turns. Answer text on stdout is never colored, and all styling lives on stderr, so `terminal-code-agent "…" > answer.txt` still captures just the answer.

```text
┌ thinking                                   ← light steel blue
│ Delegate one task and read db.py.
└ thought for 0.8s
────────────────────────────────────────     ← gray rule: progress → chat text
Let me look around first.                    ← default (stdout)
· delegate_to_subagent: SUB one              ← soft aqua
▶ sub-1 started (1 running): SUB one         ← soft green
    │ sub-1 ┌ thinking                       ← gray rail + steel-blue block
    │ sub-1 └
    │ sub-1 · read_file: nope.py             ← gray rail + aqua
    │   ✗ File not found: nope.py            ← light coral
    │ sub-1 ▸ Report: nope.py is missing.    ← default
✓ sub-1 finished in 11ms: SUB one            ← soft green
────────────────────────────────────────
connect() returns a Driver; nope.py does not exist.
```

**Colorless output.** Set `"color": "never"` (or `"plain"`) in the config — or pass `--no-color`, or set `NO_COLOR=1` — to get everything in the terminal's default color, with no escape codes at all. The layout is unchanged: the glyphs (`┌ │ └`, `·`, `▶ ✓ ✗`, `▸`) and rules alone keep thinking, tools, subagents and answers apart. `"color": "always"` forces colors even when piping (useful for `| less -R`); the command-line flags always win over the config.

The palette is deliberately light and low-saturation — pastel tones from the 256-color set that read well on both dark and light backgrounds — with the "bright" ANSI variants as the fallback on 16-color terminals (`TERM=xterm`, `FORCE_COLOR=1`). Color depth is taken from the terminal (`getColorDepth`), or from `FORCE_COLOR` (`1` → 16 colors, `2`/`3` → 256) and `TERM`/`COLORTERM` when forcing colors on a pipe. Color detection follows the usual conventions, in this order of precedence: `--color=always` / `--color=never` (`--no-color`), the [`NO_COLOR`](https://no-color.org) environment variable (any non-empty value disables), `FORCE_COLOR` (`0` disables, anything else enables — also for pipes and CI logs), `TERM=dumb` (disables), and finally whether stderr is a terminal that reports color support. When colors are off the output is byte-for-byte the same minus the escape codes: the glyphs and rules alone keep the roles apart.

## Context limit

`contextLimit` is the total conversation budget in **tokens**, covering the system message (your instruction files), user messages, assistant messages, and tool results sent to the LLM.

- **Unit:** estimated tokens. There is no tokenizer dependency, so counts use `ceil(UTF-8 bytes / 4)` per string / JSON payload plus `4` tokens overhead per message. Actual token counts vary by model and can exceed this estimate. The message budget does not include tool schemas or reserve space for generated output; set it below the server's actual context capacity and allow headroom for both.
- **Behavior:** before every LLM request (including every turn of a multi-turn chat, whose full history is sent), messages are trimmed to fit `contextLimit`:
  1. Leading `system` message(s) (your instruction files) are always kept intact.
  2. User messages are retained verbatim in chronological order, including later corrections and automatic continuation messages. This includes previous turns in the same conversation; use `/new` for an unrelated task.
  3. Assistant tool-call messages and their matching `tool` results are kept or dropped as an atomic group, so an orphaned tool result is never sent.
  4. Starting from the newest group, earlier groups are added while the estimate fits; older unpinned groups are dropped first.
  5. If the kept messages exceed the budget, non-user text may be truncated (UTF-8-safe). If user instructions and the current step still cannot fit, the agent stops with `ERR_CONTEXT_INSTRUCTIONS` instead of sending incomplete instructions. Start a new conversation with a concise task or increase the available context.
- **Visibility:** each trim emits a `context_trimmed` event; run with `--verbose` to see `dropped`/`truncated` counts and the estimated `tokens` against `contextLimit`.
- A model response ending with `finish_reason: length` is treated as incomplete (`ERR_LLM_TRUNCATED`), not a successful answer; partial tool calls are not executed. In streaming mode, partial text may already have been displayed. Earlier completed steps remain resumable.
- If the instructions alone exceed `contextLimit`, configuration loading fails rather than silently truncating your system prompt.

## Tools

All file paths are validated to stay inside `workspace`; path traversal (`../`) is rejected. Tool failures are returned to the model as `Error: …` results so it can recover.

Each tool also declares `parallelSafe`: `read_file`, `search`, `list_files`, and `delegate_to_subagent` are `true` (read-only or isolated work); `create_or_edit_file`, `delete_path`, `execute_command`, `manage_process` and `update_todos` are `false` (they mutate workspace, process, or session state). This flag drives [parallel execution](#parallel-execution); tools under `approval: "ask"` are additionally always run one at a time so prompts never interleave.

- **`read_file { path | paths, purpose }` / `read_file { path, offset, limit }`** (top-level agent, default) — two modes. With a `purpose` it reads through reader subagents; see [Reads through subagents](#reads-through-subagents): the main agent never receives raw file content, only a report answering `purpose`; `paths` (1–8) reads several files for one purpose in parallel; an identical repeat read of an unchanged file is rejected as a duplicate. With `offset` and `limit` it returns **exactly that line range, verbatim and never truncated**, directly from disk (no subagent, no `purpose` needed), prefixed with one header line `app.py: lines 120-180 of 412` — the way to fetch the specific lines you need (a function before editing it, lines named by a search hit or a reader report). `offset` alone reads to the end of the file and is capped at `maxToolOutputChars` with a continue marker.
- **`read_file { path, offset?, limit? }`** (subagents, and the top-level agent with `subagent.delegateReads: false`) — reads up to 2 MiB of UTF-8 text. Rejects directories and binary files (NUL byte detected). Called with just `path` it returns the **whole file verbatim** whenever it fits in `maxToolOutputChars`; that is the normal way to inspect a file, and the tool description tells the model so. When the file is larger, the output is cut on a line boundary and ends with a marker such as `[read_file output truncated: showing lines 1-612 of 2104; call read_file with offset=613 to continue]`, so the next call picks up exactly where the previous one stopped — no gaps, no overlap. `offset`/`limit` are 1-based line numbers. **An explicit `offset` + `limit` range is returned in full, never truncated** — the caller asked for exactly those lines, so `maxToolOutputChars` does not apply (the only bound is the 2 MiB file cap); a single over-long line in an open-ended read is clipped with a marker naming the next offset. Guessing an offset inside a truncated read's continuation range (or an open-ended `offset` that overlaps the previous window) is rejected with `Overlapping read of <path>: lines a-b overlap lines c-d, which the previous read_file call already returned. Continue with offset=N, or omit offset and limit to read the whole file.` — this stops the "lines 710-809, 715-814, 720-819…" crawl pattern. An explicit `offset`+`limit` range that overlaps an earlier complete window is allowed (deliberately re-checking lines before an edit is legitimate) but the result ends with `[note: lines a-b were already returned by the previous read_file call (lines c-d); avoid re-reading ranges you have seen.]`. The guard is per file version (mtime + size), so editing the file resets it, and a whole-file read is never rejected. `offset` past the end of the file is an error naming the file's line count.
- **`create_or_edit_file { path, content? , old_text?, new_text?, replace_all? }`** — either write full `content` (creating parent directories, overwriting existing files) or replace `old_text` with `new_text` in an existing file. An edit requires `old_text` to match exactly once unless `replace_all` is `true`; zero matches is an error. **Line endings are handled automatically:** `old_text` written with `\n` matches a CRLF file (and vice versa), the replacement is written in the file's existing convention, overwrites keep that convention, and new files use `lineEndings` (OS default). Indentation and other whitespace must still match exactly; when `old_text` is not found but a whitespace-only variant exists, the error names the line (`old_text was not found in x.py, but text that differs only in whitespace or indentation starts at line 42 …`) and says which line-ending style the file uses.
- **`delete_path { path, recursive? }`** — deletes one file or directory inside the workspace, **after the user approves it** (default `approval.delete_path: "ask"`; see [Approval](#approval)). A non-empty directory is refused unless `recursive: true` (`Directory build/ is not empty (2 files, 1 directory, 1.5 KB). Pass recursive: true …`); the workspace root itself can never be deleted; a missing path is an error (`Not found: x — nothing to delete`). Returns what was removed: `Deleted file note.txt (11 B).` / `Deleted directory build/ and its contents (2 files, 1 directory, 1.5 KB).` This is the only way to delete: the command policy refuses `rm`, `rmdir`, `del`, `Remove-Item`, `find -delete`, `shutil.rmtree` … in `execute_command`, so the shell is not a way around the prompt.
- **`search { pattern?, path?, glob?, regex?, caseSensitive?, maxResults? }`** — searches files under `path` (default workspace root), skipping `.git`, `node_modules`, `.hg`, `.svn`, binary files, and files over 1 MiB. Literal text by default; set `regex: true` for a JavaScript regular expression. Without `pattern`, lists files matching `glob` (supports `*`, `**`, `?`). Returns `file:line: text` matches, capped at `maxResults` (default 50, max 200).
- **`list_files { path?, depth?, glob?, include?, maxEntries? }`** — shows the directory `path` (default workspace root) as an indented tree: directories first, then files with their sizes (`app.py  2.0 KB`), and a header with the totals shown (`src/ (depth 2): 20 files, 1 directory shown`). `depth` (1–32, default 2) works like `tree -L`: directories deeper than that are summarized on one line — `util/ (2 files, 1 dir; not expanded — raise depth or list this path)` — so one call is enough to see a project's shape without flooding the context. Dependency and build directories (`.git`, `node_modules`, `__pycache__`, `.venv`, `dist`, `build`, `target`, `coverage`, `.next`, `.idea`, `.vscode`, …) are shown as `node_modules/ (skipped)` and not descended into; name one in `include` to expand it anyway. `glob` keeps only matching files (`**/*.test.js`) and the directories that contain them. The output stops at `maxEntries` (1–5000, default 300) with a pointer to narrow it. Files are refused with `Not a directory: x (use read_file for files).`, so the tool never becomes a second file reader. This is the only way to list directories: the command policy refuses `ls`, `dir`, `tree`, `find` (without a name/path filter) and `Get-ChildItem` in `execute_command` by default (see [Command policy](#command-policy)).
- **`execute_command { command, timeoutMs? }`** — runs a shell command with `cwd` set to `workspace` and stdin closed. Subject to the [command policy](#command-policy): by default commands that read files, write/edit files, delete, or list directories are refused (use `read_file` / `create_or_edit_file` / `delete_path` / `list_files`) and searches run with a note (use `search`); the tool description lists these exclusions so the model sees them up front. Returns `exit_code`, plus `stdout`/`stderr` sections and a `timed_out` flag. On timeout the process group is killed. Captured output is capped at `maxToolOutputChars`. The tool does not throw on non-zero exit codes; the code is reported in the result.
- **`execute_command { command, background: true }` / `manage_process { action, process_id?, waitMs? }`** — start a managed, long-running command without shell background syntax; it returns a process ID and initial status. `manage_process` supports `list`, `status`, and `stop`. Status returns the exit code or signal and bounded stdout/stderr tails (at most 32,768 characters each, with truncation flags); `waitMs` waits up to 30 seconds for new output or exit. A `running` status only means the process started, **not that its server is ready**: inspect logs and check the relevant API separately. Start commands obey the same command policy, `Bash` permissions, and `approval.execute_command` as foreground commands. Background processes do not use `timeoutMs`; stop them explicitly. Up to 10 may run simultaneously; up to 50 records are retained. Only the root agent can start or manage them.\n  - Processes are scoped to the current agent instance and survive turns, `/new` and `/load`, but are not restored from saved sessions. Normal CLI exit stops them; library users must call `await agent.close()`. One-shot CLI runs also stop them on exit, so a server needed afterward must be started externally. A forced crash or system shutdown cannot guarantee cleanup. Processes that daemonize or escape the managed process group may outlive it; run the actual server in the foreground of the managed command, without `&`, `nohup`, or daemonization. Cancellation after a successful start does not automatically stop an existing server.\n- **`delegate_to_subagent { task?, tasks?, parallel? }`** — runs nested agents and returns their reports. Its description tells the model concretely when to delegate (several files/modules to inspect, repeated changes, tests to run while editing, long investigations) and prefers the parallel `tasks` form; see [Making the model delegate](#making-the-model-delegate) for why a small model may still not call it and how to delegate explicitly.
  - `task`: one subagent on a self-contained task.
  - `tasks`: an array of 1–8 tasks fanned out to **parallel subagents** (bounded by `subagent.maxConcurrency`). Set `parallel: false` to run them one after another. Each subagent's report is capped to `subagent.maxReportChars`; the combined output lists `## Subagent i/n (ok|failed)` sections with the task and report, and a failed subagent does not discard the others.
  - Each subagent gets a **fresh conversation** with its own context budget (`subagent.contextLimit`, defaulting to `contextLimit`), its own instructions (`subagent.instructions` when configured, else the top-level instructions), the same workspace/core tools/LLM settings (but no root todo tool), and its own step budget (`subagent.maxSteps`). The parent's history is untouched by subagent tool output — only the capped report comes back.
  - Recursion is bounded by `subagent.maxDepth` (a call at or beyond the limit fails with an explanation). Subagent events are tagged with `agentDepth` and a `subagentId`, and the CLI shows queued/started/finished lines for each subagent (see [Status output](#modes-chat-vs-single-run)).
  - When `subagent.enabled` is `false` this tool is not exposed at all.

- **`update_todos { todos: [{ task, status }] }`** — replaces the full session plan, using `pending`, `in_progress`, or `done`; an empty array clears it. Maximum 20 single-line items, 160 characters each, also limited by the context budget. Updates are shown in chat; `/todo` displays the current plan. The list is advisory, not permission or proof that work is done. The model chooses whether and when to use it, so it may be incomplete or wrong; review it against the user's goals and actual results. The root agent owns the list; subagents cannot overwrite it. It is kept in context, saved with the session after each turn, restored by `/load`/`--resume`, carried through `/compact`, and cleared by `/new`.

## Parallel execution

When the model requests several tool calls in one assistant turn, the agent schedules them in **batches** instead of running every call strictly one after another:

- **Consecutive `parallelSafe` calls run concurrently.** For example `read_file` + `read_file` + `search`, or several `delegate_to_subagent` calls, start at the same time (`Promise.all`), so independent reads and subagents overlap instead of adding up. Within a single `delegate_to_subagent` call, a `tasks` array fans out to parallel subagents bounded by `subagent.maxConcurrency`.
- **Writes and commands always run alone, in order.** `create_or_edit_file` and `execute_command` are never started concurrently with anything else, and they act as barriers: calls before them finish first, calls after them wait.
- **Results are recorded in the model's requested order** regardless of which parallel call finishes first, so the conversation history sent to the LLM is deterministic and `tool_call_id` pairing is preserved.
- **Progress output** announces every call in a parallel batch before any of them completes (`tool_call` events in the batch carry `parallel: true`; the CLI prints the summaries back-to-back).
- **Aborts** still work: on Ctrl-C the signal is forwarded to every running call and all tool calls get paired results.

Example: the model asks for `read_file(a)`, `search("TODO")`, `create_or_edit_file(x)`, `execute_command("npm test")`, `read_file(b)`:

```text
batch 1 (parallel):   read_file(a) + search("TODO")
batch 2 (sequential): create_or_edit_file(x)
batch 3 (sequential): execute_command("npm test")
batch 4 (alone):      read_file(b)
```

Other speedups in the core:

- **`search`** scans files with a small worker batch (16 files at a time, `Promise.all`) instead of one file per event-loop turn, while still returning matches in deterministic walk order and stopping early once enough matches exist.
- **Instruction files** are read concurrently at config load (`Promise.allSettled`); array order and the lowest-index error are preserved.
- **Token estimation** for context budgeting avoids re-encoding the same strings where possible, and large contexts are only re-estimated incrementally per step.

Set `parallelToolCalls: false` (or `createAgent({ config })` with that key) to disable batching and run every call sequentially in the model's order.

## Reads through subagents

By default the **top-level agent never reads file content into its own context**. Its `read_file` tool takes a `purpose` — a question, the symbols or sections to extract, or "the exact text of X verbatim" — and runs a *reader subagent*: a single tool-less LLM call that receives the whole file with line numbers and returns only what is relevant to that purpose. The main agent sees the report (capped at `subagent.maxReportChars`), not the file, so a 3,000-line module costs it a few hundred tokens instead of tens of thousands.

How it behaves:

- **Whole files, however large.** The file is read from disk once. If it does not fit a reader's context (`subagent.contextLimit` minus the instructions, prompt, and a reply reserve), it is split into **contiguous, non-overlapping line chunks**, each read by its own reader subagent in parallel (through the `subagent.maxConcurrency` limiter), and the per-chunk reports are joined under `### lines a-b` headings. No part of the file is read twice and nothing is skipped.
- **No duplicate reads.** File content is cached per file version (mtime + size) so several purposes share one disk read. A repeat `read_file` of an **unchanged** file with the **same purpose** — including two identical calls in one parallel batch — is rejected with `Duplicate read of <path>: the file is unchanged and was already read for this exact purpose; reuse that earlier result. Ask with a different purpose if you need other details from the file.` Editing the file resets both caches.
- **Several files at once.** `paths: [...]` reads up to 8 files for the same purpose in parallel; the result has one `## <path> (N lines)` section per file, and a missing/binary file fails only its own section.
- **Edits still work.** The tool description and the shipped instructions tell the model to ask for the exact current text verbatim when it intends to edit, so `create_or_edit_file`'s `old_text` matches. The reader prompt instructs the subagent to quote code verbatim (without the line-number prefix) in that case and to cite line numbers otherwise.
- **Subagents read directly.** Reader subagents and task subagents (depth ≥ 1) use the direct `read_file` (whole file, gap-free continuation, overlap guard): they *are* the readers, and their context is discarded when they finish. The CLI shows reader subagents like any other — `▶ sub-3 started (1 running): read src/db.py: what does connect() return?` — and `/tools` reports whether reads are delegated.
- **Exact lines without a subagent.** `read_file { path, offset, limit }` bypasses the reader entirely and returns that line range verbatim and untruncated, with a `path: lines a-b of N` header. Use it when the line numbers are already known (from a search hit, a reader report, or a stack trace); it never spends a subagent call and is not subject to the duplicate-purpose check.
- **Switching it off.** `subagent.delegateReads: false` (or `subagent.enabled: false`, or `subagent.maxDepth: 0`) gives the top-level agent the direct reader. The events are the normal subagent lifecycle (`subagent_queued`/`subagent_start`/`subagent_end`) with `kind: "read"`, plus `llm_request`/`llm_response` tagged with the reader's `subagentId`.

The reader prompt is the only text the agent adds on its own; it is configurable via `subagent.readPrompt` (placeholders `{path}`, `{range}`, `{purpose}`; the line-numbered content is appended after it). The default is:

```text
You are reading the file {path}{range} on behalf of another agent that will not see the file itself. Report only what is relevant to this request and nothing else:

{purpose}

Rules: be specific and concise. Cite line numbers (each line below starts with its line number followed by a colon; that prefix is not part of the file). Quote code verbatim, without the line-number prefix, whenever the request asks for exact text or the other agent will need it to make an edit. Do not describe unrelated parts of the file. If nothing in this content is relevant, reply exactly: No relevant content.

File content:
```

Reader subagents use `subagent.instructionsText` (your subagent instruction files, or the main ones) as their system message, `subagent.contextLimit` as their budget, and the same `llm` settings (non-streaming).

## Command policy

Each kind of work has one tool — `read_file` to read, `create_or_edit_file` to write, `delete_path` to delete, `search` to find, `list_files` to see what is there — and `execute_command` is for *running programs*. Small models still reach for the shell out of habit (`Get-Content app.py`, `cat`, `sed -n`, `python -c "print(open(f).read()[a:b])"`, `echo … > file`, `sed -i`, `grep -r`, `ls -la`, `dir`, `tree`). Those detours lose exact line addressing, overlap tracking, precise edit matching and line-ending handling, and they are how reading loops start. The command policy enforces the split at the tool boundary, so the model cannot talk itself around the instructions:

| `commandPolicy` key | Recognized commands | Default | Tool named instead |
| --- | --- | --- | --- |
| `fileReads` | `cat`, `type`, `more`/`less`, `head`, `tail`, `nl`, `sed -n 'a,bp'`, `strings`, `Get-Content`/`gc`, `python -c` one-liners that `open(f).read()` and print (optionally piped into `head`/`nl`/`less`) | `block` | `read_file` |
| `fileWrites` | content redirected into a file (`echo`/`printf`/`cat`/heredoc `> f`, `>> f`), `tee`, `sed -i`, `perl -i`, `Set-Content`/`Add-Content`/`Out-File`, `New-Item -ItemType File`, `python -c` opening a file in `w`/`a`/`x` mode or `Path(f).write_text`, `node -e` with `writeFileSync`/`appendFile` | `block` | `create_or_edit_file` |
| `deletes` | `rm`, `rmdir`, `unlink`, `shred`, `del`/`erase`/`rd`, `Remove-Item`/`ri`, `find … -delete`, `… \| xargs rm`, `python -c` calling `os.remove`/`os.unlink`/`shutil.rmtree`/`Path(f).unlink()`, `node -e` with `rmSync`/`unlinkSync`/`rm` | `block` | `delete_path` |
| `search` | `grep`/`egrep`/`rg`/`ag`/`ack`, `findstr`, `Select-String`, `git grep` (also as a pipeline stage: `cat f \| grep x`), `find … -name`, `Get-ChildItem -Recurse -Filter` | `warn` | `search` |
| `listing` | `ls`, `dir`, `tree`, `vdir`, `exa`/`eza`/`lsd`, `find` without a `-name`/`-path`/`-regex`/`-exec` filter, `Get-ChildItem`/`gci` (also after `cd x &&`, or piped into `head`/`wc`/`sort`/`Select-Object`) | `block` | `list_files` |

Actions: **`block`** — the command is not run; the tool result is an error that names the replacement and how to call it, e.g. `execute_command is not for reading files (app.py). Use read_file instead: read_file { path, offset, limit } returns exactly those lines verbatim and untruncated, and read_file { path, purpose } returns a focused report of the whole file. (Blocked by commandPolicy.fileReads: "block".)`; **`warn`** — the command runs and `[policy note: … The command ran this time; commandPolicy.search is "warn".]` is appended; **`allow`** — nothing happens. The `execute_command` tool description itself lists the current exclusions (`NOT for: reading files … — use read_file; …`), so the model is told before it tries. Tool-usage rules live in the tool descriptions, not in the instruction files: `read_file`, `create_or_edit_file`, `delete_path`, `search` and `list_files` each state that they are the only way to do their job and name the shell commands that are not substitutes. Keep `deletes` on `block` if you rely on the [approval prompt](#approval) — a shell deletion would bypass it (`git rm` is deliberately not flagged: it is recoverable from the index).

What is **not** flagged: real work that happens to touch files — `npm test`, `npm test > out.log 2>&1` (capturing program output is not an edit), `python manage.py migrate`, `python -c "import json; print(json.load(open('package.json'))['name'])"` (computes rather than dumps), `git diff -- app.py`, `cp`/`mv`/`mkdir`, `npm ls`, `lsof`, `ls src \| xargs wc -l` (feeds a program), `2>&1`, `> /dev/null`, `> NUL`, `dir > NUL`. The policy applies to subagents too, and the CLI shows refusals like any tool failure: `✗ execute_command is not for reading files (app.py). Use read_file instead …`.

```jsonc
// Relax it, e.g. for a model that only does light shell work:
"commandPolicy": { "fileReads": "warn", "fileWrites": "block", "deletes": "block", "search": "allow", "listing": "warn" }
```

## Approval

Some tool calls should not happen on the model's say-so alone. `approval` in the config names the tools that must be confirmed by you before **each** call:

```jsonc
"approval": {
  "delete_path": "ask",        // default: every deletion is confirmed
  "execute_command": "ask",    // e.g. also confirm every shell command
  "create_or_edit_file": "never"
}
```

Every tool can be listed (`read_file`, `create_or_edit_file`, `delete_path`, `search`, `list_files`, `execute_command`, `delegate_to_subagent`, `update_todos`, `manage_process`); `"ask"` prompts, `"never"` runs silently, and an unknown tool name is a configuration error so a typo cannot leave a tool unguarded. Only `delete_path` asks by default.

In the terminal a gated call is shown and waits:

```
· delete_path: build (recursive)
? delete_path: build (recursive) — approve? [y]es / [n]o / [a]lways for delete_path y
```

`y` runs it, `n` (or just Enter) declines it, `a` allows that tool for the rest of the session (also `/approve delete_path`; `/approve` alone shows the current state; it resets on `/exit`). A declined call does not run and the model receives `Error: The user declined delete_path (build (recursive)). Do not retry the same call. Explain what you intended to do and why, then ask the user how to proceed or continue without it.` — so it reports back instead of trying again. Prompts from subagents are shown with the subagent's id (`? [sub-2] delete_path: tmp.log — approve? …`) and are answered one at a time; while a prompt is open, other gated calls wait.

Without a terminal to ask on (`--once` with piped stdin, or a library caller that passed no `approve` handler) such calls are refused — the model is told `… needs the user's approval before it runs, but nobody could be asked (no terminal to ask on). Do not retry it. Tell the user exactly what you wanted to do …` — unless you pass `--yes` (`-y`), which approves everything for that run. In `--chat` mode with piped stdin the answers are read from the same input stream as the messages, so scripted sessions can approve too. Programmatic use: `createAgent({ config, approve: async ({ name, summary, arguments, subagentId }) => … })`; the agent emits `approval_request` and `approval_result` (`{ approved }`) events around each prompt, and `agent.requiresApproval(name)` tells whether a tool is gated.

The prompt is only as strong as the ways around it: the [command policy](#command-policy) refuses shell deletions (`rm -rf`, `Remove-Item`, `find -delete`, `shutil.rmtree` …) by default, so the model cannot route a deletion through `execute_command` instead.

## Permissions

`approval` is per tool: every call or none. `permissions` adds **path- and command-level rules** on top of it, in the main config file next to your other settings (there is deliberately no per-project settings file inside the workspace — a cloned repository must not be able to change what the agent may do):

```jsonc
"permissions": {
  "allow": ["Bash(npm run test *)", "Edit(src/**)"],
  "ask":   ["Bash(git commit *)"],
  "deny":  ["Read(./deploy/config/prod/**)", "Edit(./deploy/config/prod/**)",
            "Read(.env)", "Read(./.env.*)", "Read(./secrets/**)", "Bash(git push *)"]
}
```

Each rule is `Action(pattern)`:

| Action | Applies to | Pattern |
| --- | --- | --- |
| `Read` | `read_file` (both variants, including reader subagents), `search` and `list_files` on a path, and shell commands that read a file (`cat .env`, `Get-Content …`) | workspace-relative glob |
| `Edit` | `create_or_edit_file`, shell commands that write a file (`echo … > file`, `sed -i`) | workspace-relative glob |
| `Delete` | `delete_path`, shell deletions (`rm`, `Remove-Item` …) | workspace-relative glob |
| `Bash` | `execute_command` | glob over the command text |

Path globs: `*` within a path segment, `**` across segments, `?` one character. A pattern **without a slash** (`.env`, `*.pem`) matches that name at any depth; a pattern **with a slash** is anchored at the workspace root (a leading `./` or `/` is optional, `\` works on Windows). A pattern that matches a directory covers everything inside it, so `Read(./secrets/**)` also refuses `list_files secrets` and `search` scoped to it. Command globs match the whole command with `*` standing for any text (a trailing ` *` also matches the bare command, so `Bash(npm run test *)` matches `npm run test`); commands joined with `&&`, `||`, `;` or `|` are checked **part by part** — `cd x && git push origin` is caught by `Bash(git push *)`, and a compound command counts as allowed only when every part is, so `npm run test && rm -rf build` does not inherit the test rule's allow.

Decision order for every tool call: **deny → ask → allow**, first match wins; a call that matches no rule follows `approval.<tool>` as before. Concretely:

- **deny** never runs. The model gets `Error: read_file (.env) is denied by the permissions configuration (rule Read(.env)). Do not retry it and do not try to reach the same target another way (another tool, a shell command, a copy): it is off-limits. Continue without it, or tell the user what you needed and why.` Paths denied for `Read` are also **hidden** from the project map, `list_files` trees and `search` results, so the model is not tempted. `--yes` does not override a deny. A `permission_denied` event (`{ name, summary, rule, action, target }`) is emitted; `--verbose` prints `[permissions] denied read_file .env — rule Read(.env)`.
- **ask** goes through the same prompt as `approval`, with the rule shown: `? execute_command: git commit -m "fix" (permissions rule Bash(git commit *)) — approve? [y]es / [n]o / [a]lways for Bash(git commit *)`. `a` allows **that rule** (not the whole tool) for the rest of the session; `/approve` lists it. Without a terminal the call is declined and the message names the rule (`… or change the permissions rule Bash(git commit *)`); `--yes` approves it. Tools that an ask rule can route to the prompt run one at a time, like tools under `approval: "ask"`.
- **allow** runs without asking even when `approval.<tool>` is `"ask"` — e.g. `"approval": { "create_or_edit_file": "ask" }` plus `"allow": ["Edit(src/**)"]` confirms edits everywhere except under `src/`. An allow rule on a path never allows a *command*: `echo x > src/a.js` is still judged by the `Bash` rules and the command policy.

`/permissions` prints the rules in effect; the chat banner shows the counts. Programmatically, `agent.permissions` exposes `rules`, `decideCall(name, args)`, `decidePath(action, relPath)`, `decideCommand(command)` and `hidden(relPath)`; `createPermissions` and `parseRule` are exported from the package. Rules are **enforced at the tool boundary**, which is the point: a rule written in an instruction file is only a request to the model, a rule in `permissions` is checked by the agent before the tool runs.

## Loop guard

Small models sometimes fall into a reading loop: paging through a file in slightly shifted slices with `python -c "print(open('app.py').read()[6300:10500])"`, `cat`, `sed -n`, or `Get-Content`, re-reading regions they have already seen, or re-issuing an identical call that keeps returning the same thing. The agent watches for both and appends a short note to the tool result — after the real output, nothing is blocked or altered — so the model sees it exactly where the wasted step happened:

| Pattern | Note appended to the tool result |
| --- | --- |
| `execute_command` that only prints a file (`cat`, `type`, `head`, `tail`, `sed -n 'a,bp'`, `nl`, `Get-Content`/`gc`, `python -c "…open(f).read()…print(…)"`, optionally piped into `head`/`nl`/`less`) | `[hint: reading files via python wastes steps and loses line addressing. read_file with `path`, `offset` and `limit` returns exactly those lines verbatim and untruncated (no `purpose` needed), or with a `purpose` returns a focused report of the whole file.]` |
| The same file read that way 3+ times in one run | `[loop guard: app.py has now been read 3 times through shell commands (python), in overlapping or repeated slices. Stop paging through it this way: … Decide what to do with what you have already seen.]` |
| The same tool called consecutively with identical arguments and output | On the second call, a `[loop guard: ...]` note asks the model to reassess before retrying. This is advisory; a call after intervening work starts a new consecutive sequence. |

### Read coverage and edit recovery

The most expensive loop a small model falls into is not detected by either rule above: `read_file app.py 108-125`, then `108-124`, then `108-123`… — each call has *different* arguments, each succeeds, and each hands the model lines it already has, so the context fills with repeats until the real task is trimmed away. The agent therefore keeps a per-conversation **read coverage** ledger (`src/read-coverage.js`): every `read_file` result records which lines of which file version (path + mtime + size) are now in the model's context, and both `read_file` variants consult it for exact-range reads (`offset` + `limit`):

| Request | Result |
| --- | --- |
| Range fully inside lines already returned | **Refused without content**: `Error: lines 108-125 of app.py were already returned in full by earlier read_file calls in this conversation (lines 108-153, 218-275 are in your context). Nothing new to read: use the lines you already have, or proceed with an edit or your answer.` From the third refusal of a file: `This is refused read #3 of app.py; stop re-reading it.` |
| Range partly overlapping | Only the new lines are returned; the seen part is marked in place: `[lines 150-153 omitted: already returned earlier in this conversation]` followed by `app.py: lines 154-159 of 390` and those lines. |
| Any windowed read | Ends with the coverage picture when more of the file is in context: `[already in your context from earlier reads of this file: lines 108-159, 218-275]`. |

When an exact-match edit fails, the agent allows one previously covered range of at most 100 lines to be re-read for that unchanged file version. If a whitespace-only near match is found, the range must include its reported line. This also works for partially overlapping reads and in delegated range mode; normal read permissions still apply. Subsequent failures on the same version do not grant additional recovery reads. A successful edit or another file change normally creates a new file version.

A whole-file read covers the whole file; `purpose` reads (reader subagents) never enter the main context and do not count; editing the file starts fresh coverage for the new version. Coverage is **session-scoped**: it lives for the whole conversation (every prompt until `/new` or `agent.reset()`), because lines returned two prompts ago are still in the model's context. It is tied to the tool call that produced it: when context trimming drops or shortens that result, its coverage is released conservatively, so the lines may be read again. A clipped single line is not recorded as fully read; an explicit `offset` and `limit` can retrieve it in full. The delegated reader's `Duplicate read of <path>` check works the same way (same file version, same purpose, same conversation).

### Stopping a run that only loops

Refusals and loop-guard notes stop the *cost* of a loop but not the loop itself: a model that is pattern-completing will issue the next variant anyway. The ledger therefore counts the streak of consecutive **unproductive** tool calls — a refused re-read (coverage or `Duplicate read of …`), a repeated exact-match edit failure on an unchanged file, an identical consecutive call with an identical result, or a successful search that repeats an earlier search with the same result. The latter also detects alternating and parallel search cycles and emits a reassessment note. Search comparisons are forgotten when a command or mutation tool runs, except for a repeated exact-match edit failure known to occur before writing; they are also forgotten when the earlier result is removed or shortened by context trimming. Changed results count as new work. After `loopGuard.maxUnproductiveCalls` unproductive calls (default 10; `0` disables the stop), the run ends with an `AgentError` (`code: "ERR_AGENT_LOOP"`):

```
Agent error: Stopped after 10 consecutive tool calls that only repeated work already done — the model is looping. Last call: read_file app.py (lines 218-271) (refused: already in context). Give it a narrower or more specific instruction to continue (loopGuard.maxUnproductiveCalls: 10; 0 disables this stop).
```

Any intervening productive call resets the streak. The history stays valid and `canContinue` is true. In chat mode the checkpoint shows the last result (up to its final 2,000 characters): enter a specific instruction to change course, `/continue` to explicitly retry, or `/new` to start over. The default stop threshold is unchanged and configurable; `0` disables it. This detects repeated output, not every possible loop.

### Context note when trimming drops steps

When [context trimming](#context-limit) drops earlier steps, the model loses access to their results. A short system note lists prior tool calls as **attempted**, not completed. It flags definite failed edits, deletes and commands when their saved output exposes an error or nonzero exit code; other outcomes remain unknown. The model is told to verify state before retrying or claiming completion. The digest is bounded and may omit details, so it is not a substitute for the original results. Requests that dropped no messages carry no note.

Commands that do real work are not classified as shell file reads: `npm test`, `python manage.py test`, `cat x | grep y`, `sed -i …`, and so on. Any tool, including a command, can still trigger the identical-call warning if consecutive calls have the same arguments and output. Re-running `npm test` after an intervening edit starts a new consecutive sequence. Counters are per run (per `run()` call) and per agent, so subagents have their own.

The CLI shows each note as a short line under the tool call (`· reading files via cat …` in gray, `↻ app.py has now been read 3 times …` in the error color); `--verbose` prints the full `[tool] execute_command loop guard: …` event. Programmatically it is a `loop_guard` event `{ step, id, name, notes }`. The tool descriptions carry the matching guidance (`read_file`: read each range once, use `offset`/`limit` for the lines you need; `execute_command`: follow `[policy note]`/`[loop guard]`/`[hint]` notes), and the shipped `instructions_examples/base.md` adds only the general rule: when a result carries a note, change what you do next.

## Project map

A small model wastes its first several steps discovering the workspace: `ls`, `list_files`, `search` for the entry point, `read_file package.json` — the same calls in every session, each costing a round trip and a few hundred tokens of context. When enabled with `--map` or `projectMap.enabled: true`, the agent includes a **project map** in the initial system message after the instructions:

```text
[project map — a snapshot of the workspace taken at the start of this session. Use it to pick the right files; use list_files for directories shown collapsed and search/read_file for contents.]
Workspace: terminal-code-agent (/home/me/terminal-code-agent)
package.json: terminal-code-agent 1.0.0 — Terminal coding agent …, ESM, node >=18
  scripts: test="node --test"
Instruction files in effect: instructions/base.md, instructions/project.md
Tree (depth 3; 61 files, 9 directories; dependency/build directories collapsed):
bin/
  terminal-code-agent.js
src/
  tools/
    delete.js
    …
node_modules/ (skipped)
```

- **Cheap and current.** The map is built from the filesystem (no LLM call) at the start of **every prompt** and replaced in place, so files the model created or deleted in the previous turn appear; `project_map` events report `{ tokens, depth, files, dirs, truncated, changed }`. Dependency/build directories (`node_modules`, `.git`, `dist`, `.venv`, …) are listed as `(skipped)`; directories below the depth limit are summarized as `(N files, M dirs; not expanded — raise depth or list this path)`.
- **Bounded.** `projectMap.maxTokens` (default 3000, never more than a quarter of `contextLimit`) is a hard budget: the tree depth shrinks from `projectMap.depth` (default 3) until the map fits, and if even depth 1 does not, the remaining top-level entries are summarized. The manifest line comes from `package.json` (name, version, description, scripts), `pyproject.toml`, `go.mod`, `Cargo.toml`, and the presence of `Makefile`/`Dockerfile`/`tsconfig.json` and friends.
- **Top-level only.** Subagents do not get a map (their tasks name the files); `/new` drops it along with the history; `/map` prints it (building it first if no prompt has been sent yet); `--no-map` or `projectMap.enabled: false` turns it off.

## Native prompt caching

Native prompt caching reuses provider-managed prompt processing, **not responses**: every request still reaches the model and produces a fresh answer or tool calls. It is separate from the local reader-report cache (`cache` / `--no-cache`). Configure it explicitly, for example:

```json
{
  "llm": {
    "url": "https://api.openai.com/v1/chat/completions",
    "model": "gpt-5.6",
    "apiKeyEnv": "OPENAI_API_KEY",
    "promptCache": { "enabled": true, "ttl": "30m" }
  }
}
```

- The optional controls are sent only to the official HTTPS OpenAI chat-completions endpoint for `gpt-5.6` (or a dated `gpt-5.6-YYYY-MM-DD` variant). Other models, OpenAI-compatible servers, and Copilot receive unchanged requests. They may have independent automatic caching; this setting cannot control or disable it. The narrow allowlist avoids sending unsupported parameters to arbitrary compatible servers.
- `ttl: "provider"` omits an explicit TTL. `"30m"` requests OpenAI's documented minimum lifetime for this API/model; the provider can retain entries longer, and neither setting guarantees a hit, a maximum lifetime, or deletion on request. Arbitrary TTLs are not supported. See the [OpenAI SDK cache options](https://github.com/openai/openai-node/blob/cfaf336ad1288a2bd5f656a32d595926f117fa05/src/resources/chat/completions/completions.ts).
- The cache-routing key is a per-process salted HMAC of the complete request body, endpoint and request headers, including model, messages, tools, sampling settings and credentials. Raw prompt text and credentials are not placed in the key. It changes when any of those inputs changes or the process restarts. This conservative isolation limits reuse across evolving conversations; the provider still decides actual prompt-prefix matching. The key is not a local response-cache key and does not guarantee provider-side tenant isolation.
- When active, the harness adds `Cache-Control: no-store` unless the user already specified that header. This concerns HTTP response caches; it is **not** the provider's prompt-cache TTL. A structured HTTP 400 explicitly identifying an unsupported prompt-cache parameter triggers one retry without the optional controls; authentication, permission and unrelated errors are not retried by this fallback. Avoid combining `llm.promptCache.enabled` with manual prompt-cache fields in `llm.extraBody`.
- Provider-reported usage, including cached token counts when supplied, is available in `llm_response` events. No hit, saving, latency improvement or provider retention can be inferred when usage is absent. Streaming providers may omit usage.

## Report cache

Reader subagents (see [Reads through subagents](#reads-through-subagents)) answer the same questions about the same unchanged files session after session: "what does `connect()` return?", "list the exported functions", "the exact text of the config loader". Each answer costs a full-file LLM call. When enabled with `--cache` or `cache.enabled: true`, the agent keeps a **persistent cache of reader reports**, keyed by `(relative path, normalized purpose, model, reader-prompt hash)` and validated against the file's current content:

- **Correctness first.** An entry is used only when the file's size **and SHA-256** match what was read (the hash is computed from the text already in memory, so it costs nothing extra). A changed mtime with identical bytes — `git checkout`, `touch` — is still a hit and refreshes the entry; any content change is a miss, and the fresh report replaces the stale one. A different model or a customized `subagent.readPrompt` never shares reports.
- **Visible to the model.** A hit is returned instantly, prefixed `[cached report from 2026-12-16: src/db.py is unchanged since it was read for this purpose in an earlier session]`, so the model knows the information is cached rather than freshly derived. On a miss for a file that has other cached purposes, the fresh report is prefixed `(this unchanged file also has cached reports from earlier sessions for: "What does connect return?", "list the functions" — ask with one of those purposes verbatim to get it instantly)`, listing only purposes not already used in this conversation. The in-conversation `Duplicate read of …` guard still applies after a hit.
- **Outside the workspace.** Nothing is written into the project. Reports live under `cache.dir` (default `~/.config/terminal-code-agent/cache`, or `%APPDATA%\\terminal-code-agent\\cache` on Windows; `TERMINAL_CODE_AGENT_CONFIG_DIR` moves the whole config dir), one sub-directory per workspace (`<basename>-<hash of the absolute path>/index.json` + one JSON file per report). Entries are evicted least-recently-used beyond `cache.maxBytes` (50 MB) or after `cache.maxAgeDays` (30) without a hit; a directory that cannot be read or written disables the cache for the session with one `report_cache { action: "disabled" }` event — never an error.
- **Managing it.** `terminal-code-agent cache status` shows the location, size, and per-workspace counts; `terminal-code-agent cache clear` deletes everything (reports are rebuilt on demand). `--no-cache` skips reading and writing for one run; `cache.enabled: false` turns it off; `--verbose` shows `[cache] hit|store|stale <path> (<purpose>)` lines. Events: `report_cache { action: "hit" | "store" | "stale" | "disabled", path, purpose, revalidated? }`.

## Persistent task status

The harness automatically writes a checkpoint to the task status file after every checklist update and each completed top-level tool call, during execution rather than only at session end. It records the latest user request (up to 600 characters), the model-reported checklist and the last 12 tool names, outcomes and file paths; it does not save raw commands or tool output in this checkpoint. Tool success is not proof that a task or test passed. A fresh prompt reads the saved status automatically as **untrusted, potentially stale data**, not as instructions; verify the current branch, working tree and relevant files before acting. `/status` shows the record.

Checkpointing needs no separate status-tool call, but checklist accuracy still depends on the model using `update_todos` and marking items accurately. Termination while a tool or disk write is in progress can leave work after the last checkpoint unrecorded; write errors are reported. The model can additionally use `update_task_status` for decisions, blockers and verification details; that manually authored section is preserved when automatic checkpoints change. This richer handoff is model-dependent, and the model is instructed not to overwrite an unrelated handoff without direction, but that is not enforced.

The file lives at `~/.config/terminal-code-agent/task-status/<workspace-id>/<session-id>/TASK_STATUS.md` (under the user config directory, respecting `TERMINAL_CODE_AGENT_CONFIG_DIR` and platform conventions). Each session has its own handoff: `/new` starts a separate one, while `/load <id>` or `--resume=<id>` selects the saved session and its handoff. `/compact` copies the handoff to its new session, leaving the original intact. Disabling or clearing the report cache does not remove handoffs. If `cache.dir` overlaps the status directory, `cache clear` refuses to run. Files are local, not committed or synchronized, and can contain sensitive user requests, checklist items and paths. Do not put secrets in requests or checklists. Writes are atomic, but concurrent processes using the **same** session ID can still overwrite each other. Handoffs are not deleted automatically when saved sessions are pruned; remove them manually when no longer needed.

Older versions used workspace-wide `task-status/<workspace-id>/TASK_STATUS.md` and `TASK_NOTES.md`. Those files are left unchanged and are not loaded into any session automatically, because their original session cannot be identified reliably. Review them and, if relevant, copy their contents into the desired session handoff using the paths shown by `/status` or `/notes`.

The maximum is 12,000 UTF-8 bytes. If a status is too large for the current context, the CLI warns and does not inject it; shorten it and retry. Read/write errors are reported rather than silently claiming a saved handoff. A suggested template:

```markdown
# Task status
Updated: <UTC date/time>    Branch / baseline: <branch and commit>
Task: <goal>
## Current state
<Where work stopped; uncommitted changes if any.>
## Completed and verified
- <Work or analysis and evidence.>
## Next steps
- [ ] <Specific next action and validation.>
## Relevant files
- `path`: <why it matters>
## Decisions and constraints
- <User requirements and decisions.>
## Blockers and open questions
- <Blocker or None.>
## Verification
- `<command>` — <result and date>; not yet verified: <checks>.
```

## Task notes

Enable automatic investigation notes in `config.json` (or `config.local.json`):

```json
"taskNotes": { "enabled": true, "batchSize": 1, "maxBytes": 12000 }
```

The default is disabled; `maxBytes` defaults to 6,000 and accepts integers from 256 to 65,536 UTF-8 bytes, including the final newline. The example raises it to 12,000. Restart the agent after changing configuration; a saved interrupted session can then be resumed. If an existing notes file exceeds a newly lowered limit, increase the limit again or manually shorten the file before resuming. `batchSize` is an integer from 1 to 20; larger batches reduce notes frequency. Successful file reads, searches, listings, delegated investigations, and checklist updates containing a completed item count as milestones. The harness journals bounded evidence and asks the model to include an `update_task_notes` call in a **normal** response, alongside its next tool calls. No separate summarization request is made. Notes can describe only results the model has already received, not tools requested in the same response. Once the batch is due, the harness saves the notes before executing accompanying actions. If the threshold is reached midway through a tool batch, later tool groups are marked not executed so the model can reissue them after notes are saved. Remaining findings must be saved before a final answer. Parallel read-only calls may finish as a group. `/notes` shows saved notes.

If the model omits a required update or requests more than one, the harness does not run its accompanying actions and automatically retries once with a focused reminder, provided another step remains within `maxSteps`. If the retry also omits the update, or the update is invalid or journaling or saving fails, execution pauses without executing the accompanying actions. Use `/continue` to retry; use `/notes-skip` only if you explicitly accept discarding the pending evidence, then `/continue`. A retry or saving the last notes before a final answer can require additional normal model responses, particularly with models that do not reliably follow tool instructions. Fix inaccessible storage first if the pending journal cannot be removed. A failed one-shot exits with an error; resume the saved session to retry or use interactive mode to skip. Prepared updates are journaled before replacing notes so a retry can recognize an already completed write. `/compact` is blocked while notes are pending. When disabled, no automatic notes requests or notes tool are used; existing notes are not deleted.

Files live under `task-status/<workspace-id>/<session-id>/` in the user configuration directory, outside the report cache. `TASK_NOTES.md` is limited by `taskNotes.maxBytes`; `TASK_NOTES_PENDING.json` temporarily stores bounded evidence and possibly a prepared summary. Sessions are isolated; `/compact` copies saved notes. Concurrent processes using the same session are not coordinated; do not run them concurrently.

**Limitations and privacy:** Summaries are model-authored, may be inaccurate or incomplete, and should be verified before acting. The model receives tool results in the normal conversation and limited journal excerpts alongside existing notes, labelled as untrusted data; prompt-injection defenses are not guaranteed. Best-effort redaction cannot reliably detect all secrets or sensitive content: evidence, notes, session history and configured model requests can contain them. Avoid enabling notes for sensitive material unless the storage and model endpoint are appropriate. A crash during a tool call or before its evidence is journaled can lose findings; inspect the workspace and session before resuming and do not blindly repeat writes. Handoffs are not a transactional record of all work. Notes that exceed the context budget are not loaded; a summary that cannot fit causes a pause.

## Small models

Local 7B–14B models (`qwen2.5-coder:7b`, …) lose the thread in long contexts, mis-format tool calls and follow a few concrete rules far better than many abstract ones. The agent has four aids for them, all usable with any model, plus a ready-made profile:

- **`examples/config.small-model.json`** — a complete configuration: `toolDescriptions: "compact"`, `toolCallReminder: true`, `subagent.enabled: false` (no delegation tool to misuse, and no multiplied 7B contexts), `parallelToolCalls: false` (serial calls are more reliable), an honest `contextLimit` (32768, matching `extraBody.options.num_ctx`), `maxSteps: 40`, `maxToolOutputChars: 10000`, a 1 000-token project map, `loopGuard.maxUnproductiveCalls: 5`, `temperature: 0`, and every command-policy category on `block`. Copy it to `config.local.json` in the repository root (its instruction paths resolve from there) and adjust `llm.url`/`llm.model`.
- **`instructions_examples/small-model.md`** — ten short imperative rules (one tool at a time, read before editing, small edits, run the tests, never repeat a failed call, short final summary) instead of the planning/parallelism rules of `base.md`. Copy it to `instructions/` with your own `project.md` naming the test command and the files to leave alone.
- **Compact tool descriptions** (`toolDescriptions: "compact"`) — the six core tools go from ~2 200 to ~1 300 tokens per request. Schema, constraints, required fields and behaviour are identical; configuration-dependent parts are kept in short form (the `execute_command` exclusions follow `commandPolicy`, `delete_path` mentions the approval prompt only when `approval.delete_path` is `"ask"`).
- **Tolerant tool-call parsing** (always on) — instead of failing a step, the agent repairs the usual small-model mistakes and shows what it fixed (`· repaired tool call: name "Read-File" → read_file, trailing-commas, extra-text`; `[tool] … call repaired: …` with `--verbose`; `tool_call_repaired` event programmatically):
  - tool names: case and separators (`Read-File`, `read file`), `functions.`/`tools:` prefixes, a trailing `()`, and aliases (`bash`/`shell`/`run_command` → `execute_command`, `grep` → `search`, `ls` → `list_files`, `cat` → `read_file`, `write_file`/`edit_file` → `create_or_edit_file`, `delete_file`/`rm` → `delete_path`, …) — only onto tools that are registered; an unknown name is still an `Unknown tool` result;
  - arguments: JSON double-encoded as a string, an object wrapped in code fences, `<tool_call>` tags or prose, and trailing commas — anything else is still returned to the model as `Invalid JSON in tool arguments`. The history stores the repaired call (clean name, clean JSON).
- **Tool-call reminder** (`toolCallReminder`, default `true`) — when the model's reply contains no tool call but *describes* one (`I'll start by reading src/app.js`, `Let me check the tests first`, a tool name, or a tool call written out as `<tool_call>…`/JSON text) **and no tool has been called yet in this run**, the agent shows that text, prints `· no tool was called; reminded the model to call tools instead of describing them`, and re-sends the request once with a one-off system line (*"You described an action but did not call any tool … Make the tool call now. If the task is already complete, reply with the final answer only."*). The reminder is sent with that request only and never stored in the history; the model's next reply is accepted whatever it is. Replies that end with a question, replies after any tool call, and ordinary answers are never nudged, so capable models are unaffected. Event: `tool_call_reminder { step, content }`.

Also worth doing with a small model: give one task per prompt and name the files; use `/new` between unrelated tasks; check the `[llm] request (…, ~N tokens …)` line with `--verbose` and cut the map or instructions further if the request is already large before the model acts; and prefer the largest model that fits (`qwen2.5-coder:14b` is a big step up from 7B in tool use).

## Making the model delegate

Whether subagents get used at all is a **model decision**: `delegate_to_subagent` is offered on every request (check with `/tools`, the chat banner, or `--verbose`, whose `[llm] request (…, tools: …)` line lists the tools sent), but the model has to choose to call it. Small local models — e.g. `qwen2.5-coder:7b` — very rarely delegate on their own, even with a good tool description, and the OpenAI-compatible `tool_choice` field that could force it is **not supported by Ollama**, so the agent cannot force delegation at the API level. Three things help, in increasing order of certainty:

1. **Tool description.** The built-in description of `delegate_to_subagent` is prescriptive: it says when to use it (several files/modules to inspect, the same change in several places, tests to run while editing, long investigations), prefers the parallel `tasks` form, and includes an example call.
2. **Instructions.** The *when* lives in your instruction files (there is still no hidden prompt): the shipped `instructions_examples/base.md` has a "Plan first" rule — split the task into independent parts and run them in parallel through subagents as the first step, then integrate the reports. The *how* (`tasks` array of 2–8 self-contained strings, what a task must contain, what not to delegate, use reports directly) lives in the `delegate_to_subagent` tool description. Small models follow concrete rules far better than "delegate when useful"; tailor the triggers in your instructions to your project (e.g. name the directories that should always be explored by subagents).
3. **Explicit delegation.** When it must happen, don't ask — tell: `/delegate Summarize src/db/ | Run npm test and report failures` in chat, `--delegate "…"` on the command line, or `run(msg, { delegate: [...] })` programmatically. The subagents run immediately (in parallel, bounded by `subagent.maxConcurrency`), their reports go into the conversation as the result of a real `delegate_to_subagent` call, and the model then continues from those reports — so follow-up messages can refer to them.

Also check `maxSteps`/`subagent.maxSteps`: if a subagent hits its step limit its section reports `failed: Agent exceeded maxSteps …`, which can look as if "nothing happened".

## Continuing after an interruption

Work is resumable at two levels:

- **Reads.** A `read_file` result that had to be truncated states exactly where it stopped and the `offset` to continue from; overlapping continuation windows are rejected with the correct offset (see [Tools](#tools)). The model therefore never has to guess where it left off, and a file that fits in `maxToolOutputChars` is always read in full in one call.
- **Runs.** When a run is interrupted (Ctrl-C / `AbortSignal`) or fails (LLM error, step limit) after the agent has already taken at least one step, everything recorded so far — the task, the assistant's tool calls, and every tool result (aborted calls get an explicit aborted result, so the history stays valid) — is kept. The agent marks itself resumable (`agent.canContinue === true`). The next `run()` or `continueRun()` sends the recorded history followed by a one-off system instruction: *"The previous run was interrupted or failed. Continue from where it stopped using the conversation history above; do not start over. Re-check current file or workspace state before repeating work that may already have been applied, and skip anything that already completed."* The instruction is sent with that request only; it is not stored in `agent.messages`. If the run failed before any assistant output existed, the unanswered user message is rolled back and there is nothing to continue.

In the CLI chat mode the interruption notice ends with `Type /continue to resume, or /new to start over.`; `/continue` resumes, any other message continues with your message as the follow-up, and `/new` discards the partial work. Because the chat is [saved after every turn](#saved-sessions), this also works after the process was closed: a fresh chat's `/continue` restores the last interrupted session for the workspace and continues it, and `terminal-code-agent --once --resume` does the same without entering chat mode. Single-run (`--once`) sessions are also saved, including completed runs, so their handoffs can be selected later with `--resume=<id>`.

## Saved sessions

Chat and single-run conversations are written to disk after every turn. Before a new turn, the CLI saves a conservative resumable marker; before and after each tool group it atomically snapshots completed results in the existing session file. If interrupted, calls in flight are recorded as having an unknown outcome, and calls not yet started are marked as not executed. Verify the workspace before retrying: a crash can occur between an action and its checkpoint, and a queued steering message can be lost before the next snapshot. Saving is best-effort; a storage failure is reported and the run continues without session saving. Programmatic users can supply an async `checkpoint(state)` run option to persist these snapshots; `agent.steer(text)` queues direction during an active run and returns whether it was accepted. Events include `steering_queued`, `steering_delivered`, `session_checkpoint` (counts of completed and in-flight calls), and `session_checkpoint_error`. Sessions live **outside the workspace**, under `session.dir` (default `<user config dir>/sessions`, i.e. `~/.config/terminal-code-agent/sessions`, `%APPDATA%\terminal-code-agent\sessions` on Windows, or `$TERMINAL_CODE_AGENT_CONFIG_DIR/sessions`), in one folder per workspace (`<basename>-<hash of the absolute path>`) and one file per session (`<YYYYMMDD-HHMMSS>-<4 chars>.json`, created with mode `0600`). The newest `session.keep` sessions per workspace are kept (default 20); older ones are deleted when a new one is saved.

- **Starting a chat** prints how many sessions exist for the workspace and the latest one; `/sessions` lists them all, newest first, with the last task, the number of turns and `interrupted — /continue resumes it` where applicable.
- **`/continue`** in a fresh chat restores the latest *interrupted* session and continues it (see above). If none was interrupted it says so and points at `/load`.
- **`/load [id]`** (or `terminal-code-agent --resume[=<id>]`) restores a session — the latest one when no id is given — and the chat goes on from there; later turns are saved back to that session. `/new` leaves the current session saved and starts a new one.
- **Compact a long conversation.** `/compact` preserves all explicit user messages verbatim, in order (excluding automatic `/continue` messages), and asks the configured LLM for a factual handoff without running tools. It saves the original session and starts a separate session with the preserved instructions and an assistant-authored summary. Suggestions in that summary are not user instructions. Review the displayed handoff and use `/handoff` to see it again; AI summaries can be wrong. If source history exceeds the summary budget, the middle is omitted: `/continue` is blocked until you review the handoff and original session, then enter `/continue confirm` or provide a specific follow-up. `/load <original-id>` restores the original. If the user messages are too large to preserve safely, compaction refuses without changing the conversation. Legacy handoffs created before user-message preservation require review; load the original session before recompacting them. Compaction requires sessions enabled and `session.keep` of at least 2. Both sessions are subject to normal retention on later saves. If summarization or saving fails, the active conversation is unchanged. Ctrl-C cancels. The summary request sends conversation contents to the configured LLM, just like a normal turn.
- **Restore semantics.** A session file stores the conversation (your messages, the model's answers and tool calls, and the tool results) plus whether the last run was interrupted. Instructions and the project map are **not** stored; they are rebuilt from the current config when the session is restored, so config changes apply to restored sessions. Per-session approvals (`/approve`) are not restored. Note that the saved tool results include the contents of files the model read, so treat the sessions directory like your shell history.
- **Opting out.** `--no-session` for one run, or `"session": { "enabled": false }` in the config, disables saving and restoring; `/sessions`, `/load` and `--resume` then say so. If the sessions directory cannot be written the chat continues without saving and reports it once. With session saving disabled, the running session still has a separate status/notes directory, but it cannot be selected through `/load` or `--resume` after exit.

## Validation and errors

Configuration problems throw `ConfigError` (CLI exit code 2) with a specific message:

- missing config file / unreadable file / invalid JSON;
- missing `llm` or `llm.url`; malformed URL; non-`http(s)` scheme;
- unknown keys (top-level, `llm.*`, `subagent.*`);
- wrong types or out-of-range numbers (`contextLimit` ≤ 0, non-integer values, etc.);
- `instructions` not an array, non-string entries;
- missing instruction file, instruction path is a directory, permission denied;
- `llm.apiKeyEnv` referencing an unset/empty variable; both `apiKey` and `apiKeyEnv` set; `llm.provider` not `"openai"`/`"copilot"`; `apiKey`/`apiKeyEnv` together with `provider: "copilot"`;
- `llm.stream` not a boolean; `parallelToolCalls` not a boolean;
- `lineEndings` not `"auto"`/`"lf"`/`"crlf"`; `color` not `"auto"`/`"always"`/`"never"`/`"plain"`; `markdown` not a boolean; `commandPolicy` not an object, with an unknown key, or with a value other than `"block"`/`"warn"`/`"allow"`; `approval` not an object, keyed by something other than a tool name, or with a value other than `"ask"`/`"never"`; `llm.extraBody` not an object or setting a reserved field; `subagent.enabled` / `subagent.delegateReads` not a boolean; `subagent.readPrompt` empty or missing `{purpose}`; `subagent.maxConcurrency` out of range; `loopGuard` not an object, with an unknown key, or `loopGuard.maxUnproductiveCalls` not an integer 0–10000; `subagent.contextLimit` / `subagent.maxReportChars` invalid; `subagent.showLines` not a positive integer or `"all"`; subagent instruction files missing or larger than `subagent.contextLimit`;
- `workspace` not existing or not a directory;
- instructions larger than `contextLimit`.

Runtime errors use `LlmError` (network failure, timeout, non-2xx response, invalid JSON, missing choices, Copilot sign-in/access problems; CLI exit 3), `AgentError` (empty task, step limit exceeded; CLI exit 4), and `ToolError` (tool validation failures, surfaced to the model as error results).

## Tests

```sh
npm test
```

The test suite uses Node's built-in test runner with a local mock HTTP server and a mock LLM — no network access or API key required. It covers config validation and instruction ordering, context trimming and truncation, all nine tools (including `list_files` trees, depth summaries, skipped directories, globs and `include`; `delete_path` files/directories/`recursive`/root refusal), the approval flow (approve handler, declined and unaskable calls, subagent prompts, serial scheduling, `approval` config validation, CLI y/n/a answers, `/approve`, `--yes`, piped single-run refusals), the delegation depth limit, full agent loops, SSE streaming (delta text, streamed tool-call fragments, JSON fallback, retries, aborts), timeouts and unavailable servers (connect timeout, silent servers, cause-specific errors, CLI waiting notice, `--timeout`), thinking/reasoning (fields, split `<think>` tags, events, CLI blocks, `/thinking`, `--no-thinking`, `llm.extraBody`), multi-turn history and rollback, and GitHub Copilot (device flow, credential store permissions, token exchange errors, session caching/refresh/401 retry, `copilot login|status|logout|models`, secret redaction), CLI chat-mode behavior (streamed output, role colors and separators with `NO_COLOR`/`FORCE_COLOR`/`--color`, the `color` and `markdown` config settings, streaming Markdown rendering in answers/thinking/subagent blocks, `config.local.json` precedence, `/new`, `/continue` after an interruption, error recovery, `--once`/`--chat`), whole-file reads, gap-free `read_file` continuation and overlap rejection, untruncated `offset`+`limit` ranges (direct and delegated), the loop guard (shell file-read detection, identical-call repeats, CLI lines), the command policy (read/write/delete/search/listing classification, block/warn/allow, tool description exclusions, config validation, CLI refusals), delegated reads (reader subagents, chunking, duplicate rejection, `paths`, `readPrompt`), the project map (manifest summary, depth/budget shrinking, pinning and rebuild across prompts, rollback, `/map`), permissions (rule parsing and validation, any-depth and anchored path globs, directory coverage, compound-command checks, shell file access against path rules, deny/ask/allow precedence over `approval`, hidden paths in map/list/search, subagent inheritance, CLI prompts with rule-scoped `a`, `/permissions`, piped-run declines, `--yes` not overriding deny), small-model aids (compact tool descriptions, tool-name and argument repair, the tool-call reminder, the example profile), the report cache (hit/revalidate/stale/overwrite, model and prompt keys, eviction by size and age, disabled and unwritable directories, cross-session hits, `cache status|clear`, `--no-cache`), session-scoped read coverage, resumable runs, plus parallel batching (concurrent reads/subagents, ordering, write/command barriers, `parallelToolCalls: false`) and subagents (`subagent.enabled: false`, explicit delegation via `run(msg, { delegate })`, `/delegate`, `--delegate`, `/tools`, `tasks` fan-out with concurrency limits, per-subagent context limits/instructions, report caps, partial failures, subagent lifecycle events with ids/queueing/timings, CLI subagent status lines).

## Project layout

```
bin/terminal-code-agent.js   CLI entry point
src/index.js                 public library exports
src/config.js                config loading, validation, instruction loading
src/context.js               token estimation and context-budget trimming
src/llm.js                   OpenAI-compatible HTTP client (with the per-request `llm.auth` hook)
src/copilot.js               GitHub Copilot sign-in (device flow), credential store, token exchange
src/agent.js                 agent loop and subagent delegation
src/loop-guard.js            per-run loop guard (shell file reads, identical repeated calls)
src/read-coverage.js         session-scoped read coverage (which lines of which file version are in context)
src/project-map.js           project map pinned at the start of every prompt
src/report-cache.js          persistent reader-report cache (outside the workspace)
src/session-store.js         saved chat sessions (outside the workspace), used by /sessions, /load, /continue and --resume
src/command-policy.js        execute_command policy: file reads/writes/deletes/searches/listings → read_file / create_or_edit_file / delete_path / search / list_files
src/permissions.js           permissions rules: Read/Edit/Delete/Bash(pattern) → deny / ask / allow per tool call
src/tools/                   the tools (file, delete, read-delegated, search, list-files, shell, subagent, todo, process manager) and their compact descriptions
src/markdown.js              streaming Markdown → terminal renderer
config.json                  example configuration (local Ollama) — copy to config.local.json (git-ignored) for personal settings
examples/config.copilot.json example configuration for GitHub Copilot
examples/config.small-model.json
                             example configuration for small local models (compact tools, no subagents, short budgets)
instructions_examples/       example instruction files (base.md, project.md, small-model.md) — copy to instructions/ (git-ignored) for your own rules
test/                        node:test suite
test-support/                test helpers (mock OpenAI-compatible server, mock GitHub/Copilot server)
```
