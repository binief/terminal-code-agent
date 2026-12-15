import { AgentError } from "./errors.js";
import { chatCompletion, streamChatCompletion } from "./llm.js";
import { trimMessages } from "./context.js";
import { createTools, runTool, toOpenAiTools } from "./tools/index.js";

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
    const { config, depth = 0, fetchImpl, onEvent, stream } = options ?? {};
    if (!config || typeof config !== "object") {
      throw new AgentError("Agent requires a resolved config object. Use loadConfig() first.");
    }
    this.config = config;
    this.depth = depth;
    this.fetchImpl = fetchImpl;
    this.onEvent = onEvent;
    this.stream = typeof stream === "boolean" ? stream : config.llm?.stream ?? true;
    /** @type {Array<object>} Persistent conversation history (OpenAI message shape). */
    this.messages = [];
    this._initialized = false;
    this.tools = createTools({
      config,
      depth,
      runSubagent: (task, nextDepth) => this.runSubagent(task, nextDepth),
    });
    this.openAiTools = toOpenAiTools(this.tools);
  }

  /**
   * Clear the conversation history. The next `run()` starts a fresh
   * conversation (the configured instructions are re-added as system message).
   */
  reset() {
    this.messages = [];
    this._initialized = false;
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
   * @param {{ stream?: boolean, signal?: AbortSignal }} [options]
   * @returns {Promise<string>}
   */
  async run(task, options = {}) {
    if (typeof task !== "string" || task.trim().length === 0) {
      throw new AgentError("Task must be a non-empty string.");
    }
    const signal = options.signal;
    const stream = typeof options.stream === "boolean" ? options.stream : this.stream;

    const startIndex = this.messages.length;
    const wasInitialized = this._initialized;
    if (!this._initialized) {
      if (this.config.instructionsText.length > 0) {
        this.messages.push({ role: "system", content: this.config.instructionsText });
      }
      this._initialized = true;
    }
    this.messages.push({ role: "user", content: task });

    try {
      return await this._runLoop({ stream, signal });
    } catch (error) {
      // If the turn failed before any assistant response was recorded, drop
      // the unanswered user message so history stays valid for follow-ups.
      if (this.messages.length > startIndex && this.messages[this.messages.length - 1]?.role === "user") {
        this.messages.splice(startIndex);
        if (!wasInitialized) this._initialized = false;
      }
      throw error;
    }
  }

  /**
   * @param {{ stream: boolean, signal?: AbortSignal }} options
   * @returns {Promise<string>}
   */
  async _runLoop({ stream, signal }) {
    const maxSteps = this.depth === 0 ? this.config.maxSteps : this.config.subagent.maxSteps;

    for (let step = 0; step < maxSteps; step++) {
      if (signal?.aborted) {
        throw new AgentError("Agent run was aborted.");
      }

      const trimmed = trimMessages(this.messages, { maxTokens: this.config.contextLimit });
      if (trimmed.dropped > 0 || trimmed.truncated) {
        this.emit({
          type: "context_trimmed",
          dropped: trimmed.dropped,
          truncated: trimmed.truncated,
          tokens: trimmed.tokens,
          contextLimit: this.config.contextLimit,
        });
      }

      this.emit({ type: "llm_request", step: step + 1, maxSteps, messages: trimmed.messages.length, tokens: trimmed.tokens, stream });
      const onRetry = (info) => this.emit({ type: "llm_retry", ...info });
      let response;
      if (stream) {
        response = await streamChatCompletion({
          llm: this.config.llm,
          messages: trimmed.messages,
          tools: this.openAiTools,
          fetchImpl: this.fetchImpl,
          signal,
          onRetry,
          onDelta: (text) => this.emit({ type: "llm_delta", step: step + 1, text }),
        });
      } else {
        response = await chatCompletion({
          llm: this.config.llm,
          messages: trimmed.messages,
          tools: this.openAiTools,
          fetchImpl: this.fetchImpl,
          signal,
          onRetry,
        });
      }
      this.emit({ type: "llm_response", step: step + 1, usage: response.usage, finishReason: response.finishReason });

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

      let aborted = false;
      for (const call of toolCalls) {
        if (aborted || signal?.aborted) {
          // Keep every tool_call_id paired with a tool result so the
          // conversation history stays valid for the next turn.
          aborted = true;
          this.messages.push({
            role: "tool",
            tool_call_id: call.id,
            name: call.name,
            content: "Error: Command aborted by the user.",
          });
          continue;
        }
        this.emit({ type: "tool_call", step: step + 1, id: call.id, name: call.name, arguments: call.arguments });
        const result = await runTool(this.tools, call.name, call.arguments, { signal });
        if (signal?.aborted) aborted = true;
        this.emit({
          type: "tool_result",
          step: step + 1,
          id: call.id,
          name: call.name,
          ok: result.ok,
          output: result.output,
        });
        this.messages.push({
          role: "tool",
          tool_call_id: call.id,
          name: call.name,
          content: result.output,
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
   * Run a delegated task in a fresh subagent that shares this agent's
   * configuration, workspace, and configured instructions.
   *
   * @param {string} task
   * @param {number} depth
   * @returns {Promise<string>}
   */
  async runSubagent(task, depth) {
    if (depth > this.config.subagent.maxDepth) {
      throw new AgentError(`Subagent depth ${depth} exceeds subagent.maxDepth (${this.config.subagent.maxDepth}).`);
    }
    this.emit({ type: "subagent_start", depth, task });
    const subagent = new Agent({
      config: this.config,
      depth,
      fetchImpl: this.fetchImpl,
      stream: this.stream,
      onEvent: (event) => this.emit({ ...event, agentDepth: depth }),
    });
    try {
      const result = await subagent.run(task);
      this.emit({ type: "subagent_end", depth, ok: true });
      return result;
    } catch (error) {
      this.emit({ type: "subagent_end", depth, ok: false, error: error?.message ?? String(error) });
      throw error;
    }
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
