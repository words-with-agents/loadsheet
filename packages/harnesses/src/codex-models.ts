import type { CodexConfig } from "./codex-toml.ts";

interface CodexModel {
  context_window?: number | null;
  max_context_window?: number | null;
  effective_context_window_percent?: number;
  auto_compact_token_limit?: number | null;
  truncation_policy?: { mode: string; limit: number };
  default_reasoning_level?: string | null;
  default_verbosity?: string | null;
  support_verbosity?: boolean;
}

interface CodexOverrides {
  model_context_window?: number;
  model_auto_compact_token_limit?: number;
  tool_output_token_limit?: number;
  model_reasoning_effort?: string;
  model_verbosity?: string;
}

export function codexConfigOverrides(
  config: Pick<
    CodexConfig,
    "modelContextWindow" | "autoCompactTokenLimit" | "toolOutputTokenLimit"
  >,
): CodexOverrides {
  return {
    model_context_window: config.modelContextWindow,
    model_auto_compact_token_limit: config.autoCompactTokenLimit,
    tool_output_token_limit: config.toolOutputTokenLimit,
  };
}

// Codex applies config overrides before ModelInfo::usable_context_window and auto_compact_token_limit.
export function codexModelSettings(model: CodexModel, config: CodexOverrides = {}) {
  const max = model.max_context_window;
  const requested = config.model_context_window ?? model.context_window ?? max;
  const contextWindow = requested == null ? undefined : Math.min(requested, max ?? requested);
  const limit = config.model_auto_compact_token_limit ?? model.auto_compact_token_limit;
  const ceiling = contextWindow && Math.floor((contextWindow * 9) / 10);
  const policy = model.truncation_policy;
  return {
    contextWindow,
    usableTokens:
      contextWindow &&
      Math.floor((contextWindow * (model.effective_context_window_percent ?? 95)) / 100),
    autoCompact: ceiling === undefined ? (limit ?? undefined) : Math.min(limit ?? ceiling, ceiling),
    toolOutput:
      config.tool_output_token_limit ?? (policy?.mode === "tokens" ? policy.limit : undefined),
    ...(config.tool_output_token_limit == null && policy?.mode === "bytes"
      ? { toolOutputBytes: policy.limit }
      : {}),
    reasoning: config.model_reasoning_effort ?? model.default_reasoning_level ?? undefined,
    verbosity: model.support_verbosity
      ? (config.model_verbosity ?? model.default_verbosity ?? undefined)
      : undefined,
  };
}
