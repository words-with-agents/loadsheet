import type { WrappedData } from "@loadsheet/core";
import type { ShareInput } from "./share-modal.ts";

type SpanWords = Record<
  "year" | "years" | "month" | "months" | "day" | "days" | "hour" | "hours",
  string
>;

/** Hours as "4 months", "12 days" or "30 hours", in the unit words given. */
export function fmtSpan(hours: number, words: SpanWords): string {
  const u = (n: number, one: keyof SpanWords, many: keyof SpanWords) =>
      `${n} ${n === 1 ? words[one] : words[many]}`,
    d = hours / 24;
  if (d < 2) return u(Math.round(hours), "hour", "hours");
  if (d < 30.44) return u(Math.round(d), "day", "days");
  const mo = Math.round(d / 30.44);
  if (mo < 12) return u(mo, "month", "months");
  const y = Math.floor(mo / 12),
    m = mo % 12;
  return u(y, "year", "years") + (m ? " " + u(m, "month", "months") : "");
}

const cap = (w: string) => w.charAt(0).toUpperCase() + w.slice(1);
const CLAUDE_ID = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/;
const GPT_ID = /^gpt-([\d.]+)-([a-z]+)$/;

/** A model id as a display name: claude-opus-5-5 and claude-opus-5-5-20261001 are "Opus 5.5", gpt-5.5-codex is "GPT-5.5 Codex". */
export function modelName(id: string): string {
  if (CLAUDE_ID.test(id))
    return id.replace(
      CLAUDE_ID,
      (_, family: string, major: string, minor: string | undefined) =>
        `${cap(family)} ${major}${minor ? "." + minor : ""}`,
    );
  if (GPT_ID.test(id))
    return id.replace(GPT_ID, (_, version: string, tier: string) => `GPT-${version} ${cap(tier)}`);
  return id
    .split("-")
    .map((w) => (/^[a-z]/.test(w) ? cap(w) : w))
    .join(" ");
}

export const HARNESS_NAMES: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  grok: "Grok",
  copilot: "Copilot CLI",
  "copilot-chat": "Copilot Chat",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  cursor: "Cursor",
  gemini: "Gemini CLI",
  kiro: "Kiro",
  pi: "Pi",
  windsurf: "Windsurf",
};

/** The provider whose logo a model gets. */
export const provider = (id: string): string | null =>
  id.startsWith("claude-")
    ? "anthropic"
    : /^(gpt-|o\d)/.test(id)
      ? "openai"
      : id.startsWith("grok-")
        ? "xai"
        : id.startsWith("gemini-")
          ? "google"
          : null;

export interface ShareInputOptions {
  /** The headline harness's display name. */
  harness?: string;
  /** Unit words for fmtSpan. */
  span?: SpanWords;
  modelName?: (id: string) => string;
  /** A provider's monochrome SVG, or null. */
  logo?: (provider: string | null) => string | null;
}

/**
 * The plain object mountShareModal takes, with optional figures for Setup and Rhythm.
 */
export function shareInputFromWrapped(d: WrappedData, opt: ShareInputOptions = {}): ShareInput {
  const name = opt.modelName ?? modelName;
  const logo = opt.logo ?? ((k: string | null) => (k && d.icons?.[k]) || null);
  const harness = d.derived.headlineHarness;
  const setup = harness ? d.derived.perHarness[harness] : undefined;
  const top = [...d.models].sort((a, b) => b.share - a.share)[0];
  const act = Object.values(d.rhythm?.activeHoursPerDay ?? {});
  const favorite = setup?.topUsedSkills.find((s) => s.uses > 0);
  return {
    days: d.window.days,
    tokens: d.totals.tokens,
    usd: d.dollars?.unpricedTokens === 0 && d.dollars.usd > 0 ? d.dollars.usd : null,
    topModel: top
      ? { name: name(top.model), share: top.share, logo: logo(provider(top.model)) }
      : null,
    setup:
      harness && setup?.usesMeasured
        ? {
            harness: opt.harness || HARNESS_NAMES[harness] || harness,
            unusedSkills: setup.neverUsed.count,
            installedSkills: setup.installed,
            backPerChat: setup.contextBack.tokensPerChat,
            favoriteSkill: favorite ? { name: favorite.name, uses: favorite.uses } : null,
          }
        : null,
    heat: d.rhythm?.requests ?? null,
    hoursPerDay: act.length ? Math.round(act.reduce((a, b) => a + b, 0) / act.length) : null,
    agentTime:
      d.agentTime && d.agentTime.hours >= 0.5 && opt.span
        ? fmtSpan(d.agentTime.hours, opt.span)
        : null,
  };
}
