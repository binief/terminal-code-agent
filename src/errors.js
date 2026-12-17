/**
 * Error types used across the agent.
 */

export class ConfigError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = "ConfigError";
    this.code = options.code ?? "ERR_CONFIG";
  }
}

export class LlmError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = "LlmError";
    this.code = options.code ?? "ERR_LLM";
    if (options.status !== undefined) this.status = options.status;
  }
}

export class ToolError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = "ToolError";
    this.code = options.code ?? "ERR_TOOL";
  }
}

export class AgentError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = "AgentError";
    this.code = options.code ?? "ERR_AGENT";
  }
}

/** Raised by an approval handler when its prompt was interrupted (abort/EOF). */
export class ApprovalInterruptedError extends Error {
  constructor(message = "Approval prompt was interrupted.") {
    super(message);
    this.name = "ApprovalInterruptedError";
  }
}
