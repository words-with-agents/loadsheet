import { codexConfigOverrides, codexModelSettings } from "../src/codex-models.ts";
import { expect, it } from "vite-plus/test";
import { readCodexConfig } from "../src/index.ts";

it("reads context and tool budgets only from the root of config.toml", () => {
  expect(
    readCodexConfig(`model_context_window = 271_000
tool_output_token_limit = 8000
[other]
model_context_window = 1`),
  ).toMatchObject({ modelContextWindow: 271000, toolOutputTokenLimit: 8000 });
});

it("applies parsed TOML overrides to the model budgets", () => {
  const config = readCodexConfig(`model_context_window = 240_000
model_auto_compact_token_limit = 200_000
tool_output_token_limit = 8_000`);
  expect(
    codexModelSettings({ context_window: 271000 }, codexConfigOverrides(config)),
  ).toMatchObject({
    contextWindow: 240000,
    usableTokens: 228000,
    autoCompact: 200000,
    toolOutput: 8000,
  });
});

it("keeps byte-based tool budgets separate from token budgets", () => {
  const model = { truncation_policy: { mode: "bytes", limit: 10000 } };
  expect(codexModelSettings(model)).toMatchObject({
    toolOutput: undefined,
    toolOutputBytes: 10000,
  });
  const overridden = codexModelSettings(model, { tool_output_token_limit: 5000 });
  expect(overridden.toolOutput).toBe(5000);
  expect(overridden).not.toHaveProperty("toolOutputBytes");
});

it("caps local overrides and reserves model headroom independently of compaction", () => {
  const model = {
    context_window: 271000,
    max_context_window: 271000,
    auto_compact_token_limit: 230000,
    effective_context_window_percent: 95,
    default_reasoning_level: "low",
    support_verbosity: true,
    truncation_policy: { mode: "tokens", limit: 10000 },
  };
  expect(
    codexModelSettings(model, {
      model_context_window: 400000,
      model_auto_compact_token_limit: 300000,
      model_reasoning_effort: "high",
      model_verbosity: "low",
    }),
  ).toEqual({
    contextWindow: 271000,
    usableTokens: 257450,
    autoCompact: 243900,
    reasoning: "high",
    verbosity: "low",
    toolOutput: 10000,
  });
  expect(
    codexModelSettings(model, {
      model_auto_compact_token_limit: 200000,
      tool_output_token_limit: 5000,
    }),
  ).toMatchObject({ autoCompact: 200000, toolOutput: 5000 });
  expect(codexModelSettings({ context_window: 500000 })).toMatchObject({ autoCompact: 450000 });
});
