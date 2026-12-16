import { AgentError } from "./errors.js";
import { chatCompletion, streamChatCompletion } from "./llm.js";
import { createCopilotAuth } from "./copilot.js";
import { estimateMessagesTokens, trimMessages } from "./context.js";
import { createTools, runTool, toOpenAiTools } from "./tools/index.js";
import { createCallLedger } from "./loop-guard.js";

/**
 * Validate the `delegate` option of `run()`: `true` is not allowed (tasks are
 * required), a string is one task, an array is several.
 * @returns {string[] | null}
 */
function normalizeDelegateOption(value) {
  if (value === undefined || value === null || value === false) return null;
  const list = typeof value === "string" ? [value] : value;
  if (!Array.isArray(list) || list.length === 0) {
    throw new AgentError("run() option `delegate` must be a non-empty task string or an array of task strings.");
  }
  if (list.length > 8) {
    throw new AgentError(`run() option \`delegate\` accepts at most 8 tasks (received ${list.length}).`);
  }
  const tasks = list.map((task) => (typeof task === "string" ? task.trim() : ""));
  if (tasks.some((task) => task.length === 0)) {
    throw new AgentError("run() option `delegate` must contain only non-empty task strings.");
  }
  return tasks;
}

function normalizeRawArguments(rawArguments, args) {
  if (typeof rawArguments === "string" && rawArguments.trim().length > 0) {
    try {
      const parsed = JSON.parse(rawArguments);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return rawArguments;
    } catch {
      // Fall through and re-serialize valid arguments below.
    }
  }
  return JSON.stringify(args ?? {});
}

/**
 * Group tool calls from one assistant turn into execution batches.
 *
 * Consecutive parallel-safe calls (tools marked `parallelSafe: true`, i.e.
 * read_file, search, delegate_to_subagent) share one concurrent batch.
 * Non-parallel-safe tools (writes, shell commands) always run alone, in the
 * order the model requested them.
 *
 * @param {Array<{id: string, name: string}>} toolCalls
 * @param {Array<{name: string, parallelSafe?: boolean}>} tools
 * @param {boolean} parallelEnabled
 * @returns {Array<{ parallel: boolean, calls: Array<object> }>}
 */
export function groupToolCalls(toolCalls, tools, parallelEnabled = true) {
  const toolByName = new Map(tools.map((tool) => [tool.name, tool]));
  const groups = [];
  let current = null;
  for (const call of toolCalls) {
    const safe = parallelEnabled && toolByName.get(call.name)?.parallelSafe === true;
    if (safe) {
      if (current && current.parallel) {
        current.calls.push(call);
      } else {
        current = { parallel: true, calls: [call] };
        groups.push(current);
      }
    } else {
      current = { parallel: false, calls: [call] };
      groups.push(current);
    }
  }
  return groups;
}

/**
 * A coding agent backed by an OpenAI-compatible chat completions endpoint.
 *
 * The agent has NO built-in system instructions: `config.instructionsText`
 * (assembled from the configured instruction files, in order) is used as the
 * system message verbatim. If no instruction files are configured, no system
 * message is sent.
 *
 * Conversation history persists across `run()` calls on the same instance,
 * which is what enables continuous multi-turn chats. Call `reset()` to start
 * a fresh conversation.
 */
/**
 * Build the effective configuration for a subagent: its own context budget
 * (`subagent.contextLimit`) and its own instructions (`subagent.instructions`
 * when configured, otherwise the parent's), plus `subagent.maxSteps` as the
 * step budget. Subagents never inherit the parent's conversation history.
 *
 * @param {object} config Resolved configuration.
 * @returns {object} An effective config object for the nested Agent.
 */
export function buildSubagentConfig(config) {
  const sub = config.subagent ?? {};
  const contextLimit = sub.contextLimit ?? config.contextLimit;
  const instructionsText = sub.instructionsText ?? config.instructionsText;
  return {
    ...config,
    contextLimit,
    instructionsText,
    instructions: sub.instructions ?? config.instructions,
    maxSteps: sub.maxSteps,
    // Subagents share the same workspace, LLM settings, and sub-agent policy.
  };
}

function createLimiter(maxConcurrency) {
  const limit = Math.max(1, Number.isInteger(maxConcurrency) ? maxConcurrency : 1);
  let active = 0;
  const queue = [];
  const pump = () => {
    while (active < limit && queue.length > 0) {
      const { fn, resolve, reject } = queue.shift();
      active += 1;
      // Invoke fn synchronously so a task that starts immediately emits its
      // "start" event before later callers emit "queued" events.
      let promise;
      try {
        promise = Promise.resolve(fn());
      } catch (error) {
        promise = Promise.reject(error);
      }
      promise.then(resolve, reject).finally(() => {
        active -= 1;
        pump();
      });
    }
  };
  const run = (fn) =>
    new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject });
      pump();
    });
  run.limit = limit;
  run.activeCount = () => active;
  run.pendingCount = () => queue.length;
  return run;
}

export class Agent {
  /**
   * @param {object} options
   * @param {object} options.config Resolved configuration from loadConfig().
   * @param {number} [options.depth] Delegation depth (0 for the root agent).
   * @param {typeof fetch} [options.fetchImpl] Optional fetch override (for tests/proxies).
   * @param {(event: object) => void} [options.onEvent] Optional progress callback.
   * @param {boolean} [options.stream] Stream responses (defaults to config.llm.stream, which defaults to true).
   */
  constructor(options = {}) {
    let { config } = options ?? {};
    const { depth = 0, fetchImpl, onEvent, stream, subagentIds } = options ?? {};
    if (!config || typeof config !== "object") {
      throw new AgentError("Agent requires a resolved config object. Use loadConfig() first.");
    }
    // Providers with short-lived credentials get an `llm.auth` hook (see
    // src/llm.js). Built once for the root agent and inherited by subagents
    // through buildSubagentConfig, so the whole tree shares one token cache.
    if (config.llm?.provider === "copilot" && !config.llm.auth) {
      config = { ...config, llm: { ...config.llm, auth: createCopilotAuth({ fetchImpl, env: options.env }) } };
    }
    this.config = config;
    this.depth = depth;
    this.fetchImpl = fetchImpl;
    this.onEvent = onEvent;
    this.stream = typeof stream === "boolean" ? stream : config.llm?.stream ?? true;
    // Sequence shared by an agent and all of its nested subagents, used to
    // label subagent events (`sub-1`, `sub-2`, ...).
    this._subagentIds = subagentIds ?? { next: 1 };
    // Set when the previous run was interrupted/failed, so the next run is
    // nudged to continue from the recorded history instead of starting over.
    this._pendingNudge = false;
    /** @type {Array<object>} Persistent conversation history (OpenAI message shape). */
    this.messages = [];
    this._initialized = false;
    this.maxSubagentConcurrency = Math.max(
      1,
      Number.isInteger(config.subagent?.maxConcurrency) ? config.subagent.maxConcurrency : 1,
    );
    this._subagentLimiter = createLimiter(this.maxSubagentConcurrency);
    this.tools = createTools({
      config,
      depth,
      runSubagent: (task, nextDepth) => this.runSubagent(task, nextDepth),
      runSubagents: (tasks, nextDepth) => this.runSubagents(tasks, nextDepth),
      readWithSubagent: (spec) => this.readWithSubagent(spec),
    });
    this.openAiTools = toOpenAiTools(this.tools);
    // Per-run loop guard (identical repeated calls, files read via the shell).
    this._ledger = null;
  }

  /**
   * Clear the conversation history. The next `run()` starts a fresh
   * conversation (the configured instructions are re-added as system message).
   */
  reset() {
    this.messages = [];
    this._initialized = false;
    this._pendingNudge = false;
  }

  /**
   * True when the previous `run()` was interrupted or failed after it had
   * already made progress (at least one assistant step is recorded). The next
   * `run()` or `continueRun()` then resumes from that history instead of
   * starting over.
   */
  get canContinue() {
    return this._pendingNudge;
  }

  /**
   * Resume an interrupted or failed run from the recorded history.
   *
   * @param {{ stream?: boolean, signal?: AbortSignal, message?: string }} [options]
   * @returns {Promise<string>}
   */
  async continueRun(options = {}) {
    if (!this._pendingNudge) {
      throw new AgentError("Nothing to continue: the previous run finished (or was rolled back before it made progress).");
    }
    const { message, ...rest } = options;
    return this.run(
      typeof message === "string" && message.trim().length > 0
        ? message
        : "Continue the interrupted work from where it stopped.",
      rest,
    );
  }

  emit(event) {
    try {
      this.onEvent?.(event);
    } catch {
      // Progress callbacks must not break the agent loop.
    }
  }

  /**
   * Run the agent on a user message until the model returns a final answer or
   * the configured step limit is reached. Prior turns stay in `this.messages`,
   * so calling `run()` again continues the same conversation.
   *
   * @param {string} task
   * @param {{ stream?: boolean, signal?: AbortSignal, delegate?: string[] }} [options]
   *   `delegate`: explicitly fan the listed tasks out to subagents *before* the
   *   model is consulted (as if it had called `delegate_to_subagent` with
   *   them). The reports are added to the history and the model then
   *   continues normally. Use this when the model should not get to choose
   *   whether to delegate.
   * @returns {Promise<string>}
   */
  async run(task, options = {}) {
    if (typeof task !== "string" || task.trim().length === 0) {
      throw new AgentError("Task must be a non-empty string.");
    }
    const signal = options.signal;
    const stream = typeof options.stream === "boolean" ? options.stream : this.stream;
    const delegate = normalizeDelegateOption(options.delegate);
    if (delegate && !this.tools.some((tool) => tool.name === "delegate_to_subagent")) {
      throw new AgentError("Cannot delegate: subagents are disabled by configuration (subagent.enabled is false).");
    }

    const startIndex = this.messages.length;
    const wasInitialized = this._initialized;
    if (!this._initialized) {
      const instructionsText =
        this.depth === 0 ? this.config.instructionsText : this.config.subagent.instructionsText ?? this.config.instructionsText;
      if (instructionsText.length > 0) {
        this.messages.push({ role: "system", content: instructionsText });
      }
      this._initialized = true;
    }
    this.messages.push({ role: "user", content: task });
    this._ledger = createCallLedger({ delegatedReads: this.tools.some((tool) => tool.name === "read_file" && tool.delegated === true) });

    try {
      return await this._runLoop({ stream, signal, delegate });
    } catch (error) {
      // If the turn failed before any assistant response was recorded, drop
      // the unanswered user message so history stays valid for follow-ups.
      if (this.messages.length > startIndex && this.messages[this.messages.length - 1]?.role === "user") {
        this.messages.splice(startIndex);
        if (!wasInitialized) this._initialized = false;
      }
      // Keep failed/interrupted runs resumable: remember that the next run()
      // should continue from the history that was recorded instead of redoing
      // completed work, then surface the error as before.
      this._pendingNudge = this.messages.slice(startIndex).some((message) => message.role === "assistant");
      throw error;
    }
  }

  /**
   * @param {{ stream: boolean, signal?: AbortSignal }} options
   * @returns {Promise<string>}
   */
  _effectiveContextLimit() {
    return this.depth === 0 ? this.config.contextLimit : this.config.subagent.contextLimit ?? this.config.contextLimit;
  }

  async _runLoop({ stream, signal, delegate = null }) {
    const maxSteps = this.depth === 0 ? this.config.maxSteps : this.config.subagent.maxSteps;
    const contextLimit = this._effectiveContextLimit();

    if (delegate) {
      await this._delegateExplicitly(delegate, { signal });
    }

    for (let step = 0; step < maxSteps; step++) {
      if (signal?.aborted) {
        throw new AgentError("Agent run was aborted.");
      }

      const trimmed = trimMessages(this.messages, { maxTokens: contextLimit });
      if (trimmed.dropped > 0 || trimmed.truncated) {
        this.emit({
          type: "context_trimmed",
          dropped: trimmed.dropped,
          truncated: trimmed.truncated,
          tokens: trimmed.tokens,
          contextLimit,
        });
      }

      const requestMessages = this._pendingNudge
        ? [
            ...trimmed.messages,
            {
              role: "system",
              content:
                "The previous run was interrupted or failed. Continue from where it stopped using the conversation history above; " +
                "do not start over. Re-check current file or workspace state before repeating work that may already have been applied, " +
                "and skip anything that already completed.",
            },
          ]
        : trimmed.messages;
      this.emit({
        type: "llm_request",
        step: step + 1,
        maxSteps,
        messages: trimmed.messages.length,
        tokens: trimmed.tokens,
        stream,
        tools: this.openAiTools.map((tool) => tool.function.name),
      });
      const onRetry = (info) => this.emit({ type: "llm_retry", ...info });
      let response;
      if (stream) {
        response = await streamChatCompletion({
          llm: this.config.llm,
          messages: requestMessages,
          tools: this.openAiTools,
          fetchImpl: this.fetchImpl,
          signal,
          onRetry,
          onDelta: (text) => this.emit({ type: "llm_delta", step: step + 1, text }),
          onReasoning: (text) => this.emit({ type: "llm_thinking_delta", step: step + 1, text }),
        });
      } else {
        response = await chatCompletion({
          llm: this.config.llm,
          messages: requestMessages,
          tools: this.openAiTools,
          fetchImpl: this.fetchImpl,
          signal,
          onRetry,
        });
      }
      this._pendingNudge = false;
      this.emit({ type: "llm_response", step: step + 1, usage: response.usage, finishReason: response.finishReason });
      if (typeof response.reasoning === "string" && response.reasoning.length > 0) {
        // Full reasoning for this step (also emitted after streaming, so
        // non-streaming consumers and logs see one complete block). It is not
        // added to the conversation history sent back to the model.
        this.emit({ type: "llm_thinking", step: step + 1, content: response.reasoning, streamed: stream });
      }

      const toolCalls = response.toolCalls;
      const assistantMessage = {
        role: "assistant",
        content: response.content ?? "",
      };
      if (toolCalls.length > 0) {
        assistantMessage.tool_calls = toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: {
            name: call.name,
            arguments: normalizeRawArguments(call.rawArguments, call.arguments),
          },
        }));
      }
      this.messages.push(assistantMessage);

      if (toolCalls.length === 0) {
        const finalText = (response.content ?? "").trim();
        this.emit({ type: "final", step: step + 1, content: finalText });
        return finalText;
      }

      if (response.content && response.content.trim().length > 0) {
        this.emit({ type: "assistant", step: step + 1, content: response.content });
      }

      const { results, aborted } = await this._executeToolCalls(toolCalls, { step: step + 1, signal });
      // Always append tool results in the order the model requested the calls,
      // regardless of the order concurrent calls finished in.
      for (const { call, output } of results) {
        this.messages.push({
          role: "tool",
          tool_call_id: call.id,
          name: call.name,
          content: output,
        });
      }
      if (aborted) {
        throw new AgentError("Agent run was aborted.");
      }
    }

    throw new AgentError(
      `Agent exceeded maxSteps (${maxSteps}) without producing a final answer. ` +
        `Increase ${this.depth === 0 ? "maxSteps" : "subagent.maxSteps"} or narrow the task.`,
    );
  }

  /**
   * Run `delegate_to_subagent` for the given tasks without asking the model
   * first. The call and its result are recorded in the history exactly as a
   * model-initiated call would be, so the model picks up from the reports.
   *
   * @param {string[]} tasks
   * @param {{ signal?: AbortSignal }} options
   */
  async _delegateExplicitly(tasks, { signal }) {
    const args = tasks.length === 1 ? { task: tasks[0] } : { tasks };
    const call = { id: `delegate_${Date.now().toString(36)}_${this._subagentIds.next}`, name: "delegate_to_subagent", arguments: args };
    this.messages.push({
      role: "assistant",
      content: "",
      tool_calls: [{ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(args) } }],
    });
    this.emit({ type: "delegate_explicit", tasks: [...tasks] });
    const { results, aborted } = await this._executeToolCalls([call], { step: 0, signal });
    for (const { call: done, output } of results) {
      this.messages.push({ role: "tool", tool_call_id: done.id, name: done.name, content: output });
    }
    if (aborted) {
      throw new AgentError("Agent run was aborted.");
    }
  }

  /**
   * Execute all tool calls for one assistant turn, running independent
   * parallel-safe calls concurrently while preserving the model's call order
   * in the returned results.
   *
   * @param {Array<{id: string, name: string, arguments: object}>} toolCalls
   * @param {{ step: number, signal?: AbortSignal }} options
   * @returns {Promise<{ results: Array<{ call: object, ok: boolean, output: string }>, aborted: boolean }>}
   */
  async _executeToolCalls(toolCalls, { step, signal }) {
    const groups = groupToolCalls(toolCalls, this.tools, this.config.parallelToolCalls !== false);
    const results = new Array(toolCalls.length);
    let position = 0;
    let aborted = false;

    for (const group of groups) {
      const start = position;
      position += group.calls.length;

      if (aborted || signal?.aborted) {
        aborted = true;
        for (let i = 0; i < group.calls.length; i++) {
          // Keep every tool_call_id paired with a tool result so the
          // conversation history stays valid for the next turn.
          results[start + i] = {
            call: group.calls[i],
            ok: false,
            output: "Error: Command aborted by the user.",
          };
        }
        continue;
      }

      const concurrent = group.parallel && group.calls.length > 1;
      // Announce every call in the batch before starting it, so progress output
      // shows what is running in parallel.
      for (const call of group.calls) {
        this.emit({
          type: "tool_call",
          step,
          id: call.id,
          name: call.name,
          arguments: call.arguments,
          parallel: concurrent,
        });
      }

      const runOne = async (call, index) => {
        const result = await runTool(this.tools, call.name, call.arguments, { signal });
        // Loop guard notes ride along with the tool output so the model sees
        // them exactly where the wasted call happened.
        const notes = this._ledger?.record({ name: call.name, arguments: call.arguments, ok: result.ok, output: result.output }) ?? [];
        if (notes.length > 0) {
          result.output = `${result.output}\n\n${notes.join("\n")}`;
          this.emit({ type: "loop_guard", step, id: call.id, name: call.name, notes });
        }
        this.emit({
          type: "tool_result",
          step,
          id: call.id,
          name: call.name,
          ok: result.ok,
          output: result.output,
          parallel: concurrent,
        });
        results[start + index] = { call, ok: result.ok, output: result.output };
      };

      if (concurrent) {
        await Promise.all(group.calls.map((call, index) => runOne(call, index)));
      } else {
        for (let index = 0; index < group.calls.length; index++) {
          await runOne(group.calls[index], index);
        }
      }

      if (signal?.aborted) aborted = true;
    }

    return { results, aborted };
  }

  _allocateSubagentId() {
    return `sub-${this._subagentIds.next++}`;
  }

  /**
   * Run one delegated task in a fresh subagent (already holding a
   * concurrency slot). The subagent shares this agent's workspace, tools,
   * and LLM settings, but gets its own fresh conversation, its own context
   * budget (`subagent.contextLimit`), its own instructions
   * (`subagent.instructions` when configured, else the parent's), and its
   * own step budget (`subagent.maxSteps`).
   */
  async _runSubagentNow(task, depth, meta = {}) {
    if (depth > this.config.subagent.maxDepth) {
      throw new AgentError(`Subagent depth ${depth} exceeds subagent.maxDepth (${this.config.subagent.maxDepth}).`);
    }
    const id = meta.id ?? this._allocateSubagentId();
    const startedAt = Date.now();
    const running = Math.max(1, this._subagentLimiter.activeCount());
    this.emit({
      type: "subagent_start",
      subagentId: id,
      id,
      depth,
      task,
      index: meta.index,
      total: meta.total,
      running,
    });
    const subagent = new Agent({
      config: buildSubagentConfig(this.config),
      depth,
      fetchImpl: this.fetchImpl,
      stream: this.stream,
      subagentIds: this._subagentIds,
      onEvent: (event) =>
        this.emit({
          ...event,
          agentDepth: event.agentDepth ?? depth,
          subagentId: event.subagentId ?? id,
        }),
    });
    try {
      const result = await subagent.run(task);
      this.emit({
        type: "subagent_end",
        subagentId: id,
        id,
        depth,
        ok: true,
        task,
        index: meta.index,
        total: meta.total,
        durationMs: Date.now() - startedAt,
        reportChars: typeof result === "string" ? result.length : 0,
      });
      return result;
    } catch (error) {
      this.emit({
        type: "subagent_end",
        subagentId: id,
        id,
        depth,
        ok: false,
        task,
        index: meta.index,
        total: meta.total,
        durationMs: Date.now() - startedAt,
        error: error?.message ?? String(error),
      });
      throw error;
    }
  }

  /**
   * Queue and run a subagent through the concurrency limiter
   * (`subagent.maxConcurrency`). Emits `subagent_queued` when all slots are
   * busy so callers can show that the task is waiting its turn.
   */
  _launchSubagent(task, depth, meta = {}) {
    const id = meta.id ?? this._allocateSubagentId();
    const limiter = this._subagentLimiter;
    if (limiter.activeCount() >= limiter.limit) {
      this.emit({
        type: "subagent_queued",
        subagentId: id,
        id,
        depth,
        task,
        index: meta.index,
        total: meta.total,
        maxConcurrency: limiter.limit,
      });
    }
    return limiter(() => this._runSubagentNow(task, depth, { ...meta, id }));
  }

  /**
   * Run a delegated task in a fresh subagent. Runs concurrently with other
   * subagents up to `subagent.maxConcurrency` (queued otherwise); emits
   * `subagent_queued` (when waiting), `subagent_start`, and `subagent_end`
   * events tagged with a `subagentId` (`sub-1`, `sub-2`, ...).
   *
   * @param {string} task
   * @param {number} depth
   * @param {{ id?: string, index?: number, total?: number }} [meta]
   * @returns {Promise<string>}
   */
  async runSubagent(task, depth, meta = {}) {
    if (!this.config.subagent.enabled) {
      throw new AgentError("Subagents are disabled by configuration (subagent.enabled is false).");
    }
    if (depth > this.config.subagent.maxDepth) {
      throw new AgentError(`Subagent depth ${depth} exceeds subagent.maxDepth (${this.config.subagent.maxDepth}).`);
    }
    return this._launchSubagent(task, depth, meta);
  }

  /**
   * Run a *reader* subagent: a single tool-less LLM call that receives a file
   * (or a chunk of one) and returns only the details relevant to the stated
   * purpose. Used by the delegated `read_file` tool so raw file content
   * never enters this agent's context. Reader subagents share the
   * `subagent.maxConcurrency` limiter and the lifecycle events of regular
   * subagents (`subagent_queued`/`subagent_start`/`subagent_end` with
   * `kind: "read"`).
   *
   * @param {{
   *   path: string, purpose: string, prompt: string,
   *   firstLine: number, lastLine: number, totalLines: number,
   *   index: number, total: number, signal?: AbortSignal,
   * }} spec
   * @returns {Promise<string>}
   */
  async readWithSubagent(spec) {
    if (!this.config.subagent.enabled) {
      throw new AgentError("Subagents are disabled by configuration (subagent.enabled is false).");
    }
    const depth = this.depth + 1;
    if (depth > this.config.subagent.maxDepth) {
      throw new AgentError(`Subagent depth ${depth} exceeds subagent.maxDepth (${this.config.subagent.maxDepth}).`);
    }
    const id = this._allocateSubagentId();
    const range = spec.total > 1 ? ` lines ${spec.firstLine}-${spec.lastLine} of ${spec.totalLines}` : "";
    const task = `read ${spec.path}${range}: ${spec.purpose}`;
    const meta = spec.total > 1 ? { index: spec.index, total: spec.total } : {};
    const limiter = this._subagentLimiter;
    if (limiter.activeCount() >= limiter.limit) {
      this.emit({ type: "subagent_queued", subagentId: id, id, depth, kind: "read", task, ...meta, maxConcurrency: limiter.limit });
    }
    return limiter(async () => {
      const startedAt = Date.now();
      const running = Math.max(1, limiter.activeCount());
      this.emit({ type: "subagent_start", subagentId: id, id, depth, kind: "read", task, ...meta, running });
      const instructionsText = this.config.subagent.instructionsText ?? this.config.instructionsText ?? "";
      const messages = [];
      if (instructionsText.length > 0) messages.push({ role: "system", content: instructionsText });
      messages.push({ role: "user", content: spec.prompt });
      const tag = { agentDepth: depth, subagentId: id };
      try {
        this.emit({
          type: "llm_request",
          ...tag,
          step: 1,
          maxSteps: 1,
          messages: messages.length,
          tokens: estimateMessagesTokens(messages),
          stream: this.stream,
          tools: [],
        });
        const onRetry = (info) => this.emit({ type: "llm_retry", ...tag, ...info });
        const response = this.stream
          ? await streamChatCompletion({
              llm: this.config.llm,
              messages,
              fetchImpl: this.fetchImpl,
              signal: spec.signal,
              onRetry,
              onDelta: (text) => this.emit({ type: "llm_delta", ...tag, step: 1, text }),
              onReasoning: (text) => this.emit({ type: "llm_thinking_delta", ...tag, step: 1, text }),
            })
          : await chatCompletion({
              llm: this.config.llm,
              messages,
              fetchImpl: this.fetchImpl,
              signal: spec.signal,
              onRetry,
            });
        this.emit({ type: "llm_response", ...tag, step: 1, usage: response.usage, finishReason: response.finishReason });
        if (typeof response.reasoning === "string" && response.reasoning.length > 0) {
          this.emit({ type: "llm_thinking", ...tag, step: 1, content: response.reasoning, streamed: this.stream });
        }
        const report = (response.content ?? "").trim();
        this.emit({ type: "final", ...tag, step: 1, content: report });
        this.emit({
          type: "subagent_end",
          subagentId: id,
          id,
          depth,
          kind: "read",
          ok: true,
          task,
          ...meta,
          durationMs: Date.now() - startedAt,
          reportChars: report.length,
        });
        return report;
      } catch (error) {
        this.emit({
          type: "subagent_end",
          subagentId: id,
          id,
          depth,
          kind: "read",
          ok: false,
          task,
          ...meta,
          durationMs: Date.now() - startedAt,
          error: error?.message ?? String(error),
        });
        throw error;
      }
    });
  }

  /**
   * Run several delegated tasks as subagents in parallel, bounded by
   * `subagent.maxConcurrency`. Each task gets its own fresh subagent and
   * context; failures are isolated per task so one failed subagent does not
   * discard the others' reports. Tasks beyond the concurrency limit emit
   * `subagent_queued` and start as slots free up.
   *
   * @param {string[]} tasks
   * @param {number} depth
   * @returns {Promise<Array<{ task: string, ok: boolean, output: string, error?: string, id?: string }>>}
   */
  async runSubagents(tasks, depth) {
    if (!this.config.subagent.enabled) {
      throw new AgentError("Subagents are disabled by configuration (subagent.enabled is false).");
    }
    const total = tasks.length;
    return Promise.all(
      tasks.map((task, i) => {
        const index = i + 1;
        const id = this._allocateSubagentId();
        return this._launchSubagent(task, depth, { id, index, total }).then(
          (output) => ({ task, ok: true, output, id }),
          (error) => ({ task, ok: false, output: "", error: error?.message ?? String(error), id }),
        );
      }),
    );
  }
}

/**
 * Create an agent from resolved configuration.
 * @param {object} options
 * @returns {Agent}
 */
export function createAgent(options) {
  return new Agent(options);
}
