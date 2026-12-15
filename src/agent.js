import { AgentError } from "./errors.js";
import { chatCompletion } from "./llm.js";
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
 */
export class Agent {
  /**
   * @param {object} options
   * @param {object} options.config Resolved configuration from loadConfig().
   * @param {number} [options.depth] Delegation depth (0 for the root agent).
   * @param {typeof fetch} [options.fetchImpl] Optional fetch override (for tests/proxies).
   * @param {(event: object) => void} [options.onEvent] Optional progress callback.
   */
  constructor(options = {}) {
    const { config, depth = 0, fetchImpl, onEvent } = options ?? {};
    if (!config || typeof config !== "object") {
      throw new AgentError("Agent requires a resolved config object. Use loadConfig() first.");
    }
    this.config = config;
    this.depth = depth;
    this.fetchImpl = fetchImpl;
    this.onEvent = onEvent;
    this.tools = createTools({
      config,
      depth,
      runSubagent: (task, nextDepth) => this.runSubagent(task, nextDepth),
    });
    this.openAiTools = toOpenAiTools(this.tools);
  }

  emit(event) {
    try {
      this.onEvent?.(event);
    } catch {
      // Progress callbacks must not break the agent loop.
    }
  }

  /**
   * Run the agent on a user task until the model returns a final answer or
   * the configured step limit is reached.
   *
   * @param {string} task
   * @returns {Promise<string>}
   */
  async run(task) {
    if (typeof task !== "string" || task.trim().length === 0) {
      throw new AgentError("Task must be a non-empty string.");
    }

    const maxSteps = this.depth === 0 ? this.config.maxSteps : this.config.subagent.maxSteps;
    const messages = [];
    if (this.config.instructionsText.length > 0) {
      messages.push({ role: "system", content: this.config.instructionsText });
    }
    messages.push({ role: "user", content: task });

    for (let step = 0; step < maxSteps; step++) {
      const trimmed = trimMessages(messages, { maxTokens: this.config.contextLimit });
      if (trimmed.dropped > 0 || trimmed.truncated) {
        this.emit({
          type: "context_trimmed",
          dropped: trimmed.dropped,
          truncated: trimmed.truncated,
          tokens: trimmed.tokens,
          contextLimit: this.config.contextLimit,
        });
      }

      this.emit({ type: "llm_request", step: step + 1, maxSteps, messages: trimmed.messages.length, tokens: trimmed.tokens });
      const response = await chatCompletion({
        llm: this.config.llm,
        messages: trimmed.messages,
        tools: this.openAiTools,
        fetchImpl: this.fetchImpl,
        onRetry: (info) => this.emit({ type: "llm_retry", ...info }),
      });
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
      messages.push(assistantMessage);

      if (toolCalls.length === 0) {
        const finalText = (response.content ?? "").trim();
        this.emit({ type: "final", step: step + 1, content: finalText });
        return finalText;
      }

      if (response.content && response.content.trim().length > 0) {
        this.emit({ type: "assistant", step: step + 1, content: response.content });
      }

      for (const call of toolCalls) {
        this.emit({ type: "tool_call", step: step + 1, id: call.id, name: call.name, arguments: call.arguments });
        const result = await runTool(this.tools, call.name, call.arguments);
        this.emit({
          type: "tool_result",
          step: step + 1,
          id: call.id,
          name: call.name,
          ok: result.ok,
          output: result.output,
        });
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          name: call.name,
          content: result.output,
        });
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
